import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runDirOf } from "@yok/sdk";
import { writeAutoReply } from "@yok/sdk/internal";
import { seedRuns } from "../../../packages/cli/src/test-runs.ts";
import {
  buildEvent,
  eventsDir,
  logEvent,
  parseTranscript,
  resolveEvidence,
  skillVersion,
  validate,
} from "./log-learning-event.mjs";

const valid = {
  trigger: "auto",
  whyTriggered: "User said caught errors in jobs must go to Sentry",
  proposedLearning: "Report caught errors in background jobs to Sentry",
  outcome: "new",
  status: "accepted",
  optionsShown: ["rethrow", "structured logger", "Sentry"],
};

// An item as QA's output holds it.
const qaItem = {
  id: "Q1",
  screen: "Checkout",
  region: "summary",
  question: "Does the summary scroll with the page?",
  saw: "phone: scrolls; tablet: stays in place",
  checked: ["R2", "S3"],
};
const QA_OUTCOMES = "new, occurrence, lint, rejected, rule, answered, open";

const root = realpathSync(mkdtempSync(join(tmpdir(), "learn-log-learning-event-")));
after(() => rmSync(root, { recursive: true, force: true }));
const tempDir = (prefix) => mkdtempSync(join(root, prefix));

const line = (record) => JSON.stringify(record);
const transcript = [
  line({
    type: "user",
    uuid: "u1",
    message: { role: "user", content: "add retry to the email job" },
  }),
  line({
    type: "assistant",
    uuid: "a1",
    message: { content: [{ type: "thinking", thinking: "I'll use console.error" }] },
  }),
  line({
    type: "assistant",
    uuid: "a2",
    message: {
      content: [{ type: "text", text: "I'll wrap it in try/catch with   console.error." }],
    },
  }),
  line({
    type: "assistant",
    uuid: "a3",
    message: {
      content: [{ type: "tool_use", name: "Edit", input: { new_string: "console.error(err)" } }],
    },
  }),
  line({
    type: "user",
    uuid: "r1",
    message: { content: [{ type: "tool_result", content: "console.error(err) applied" }] },
  }),
  line({
    type: "user",
    uuid: "u2",
    message: {
      content: "No, I told you, errors go to Sentry. And fix log-learning-event.mjs too.",
    },
  }),
  line({
    type: "user",
    uuid: "m1",
    isMeta: true,
    message: { content: "errors go to Sentry (skill text)" },
  }),
  line({
    type: "assistant",
    uuid: "a4",
    message: {
      content: [
        {
          type: "tool_use",
          name: "Bash",
          input: { command: "node log-learning-event.mjs <<EOF errors go to Sentry" },
        },
      ],
    },
  }),
  "not json",
].join("\n");

// A session whose transcript is the one above, in a config dir of its own, and a fresh repo folder.
const session = (id, raw = transcript) => {
  const config = tempDir("learn-config-");
  mkdirSync(join(config, "projects", "-some-repo"), { recursive: true });
  writeFileSync(join(config, "projects", "-some-repo", `${id}.jsonl`), raw);
  return { env: { CLAUDE_CONFIG_DIR: config }, cwd: tempDir("learn-cwd-") };
};
const noTranscript = () => ({ env: { CLAUDE_CONFIG_DIR: "/nowhere" }, cwd: tempDir("learn-cwd-") });
const eventsFile = (cwd, id) => join(cwd, ".yok", "learning-events", `${id}.jsonl`);
const readEvents = (file) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry));

const validateCases = [
  [
    "a new learning may replace an old one",
    { ...valid, replaces: "docs/learnings/use-npm.md" },
    [],
  ],
  [
    "the old replaced outcome is rejected",
    { ...valid, outcome: "replaced" },
    [`outcome must be one of ${QA_OUTCOMES}`],
  ],
  ["replaces must be text", { ...valid, replaces: 1 }, ["replaces must be text"]],
  [
    "finalLearning goes with status edited",
    { ...valid, status: "edited", finalLearning: "A1" },
    [],
  ],
  [
    "status edited without finalLearning",
    { ...valid, status: "edited" },
    ["finalLearning is required when status is edited"],
  ],
  [
    "finalLearning with another status",
    { ...valid, status: "accepted", finalLearning: "A1" },
    ["finalLearning is only for status edited"],
  ],
  [
    "every missing required field is reported",
    {},
    [
      "trigger is required",
      "whyTriggered is required",
      "proposedLearning is required",
      "outcome is required",
      "status is required",
    ],
  ],
  [
    "values outside the enums, wrong types and unknown fields",
    {
      ...valid,
      outcome: "maybe",
      status: "sure",
      optionsShown: "a",
      evidenceFrom: 1,
      evidence_form: "x",
    },
    [
      "evidence_form is not a known field",
      "evidenceFrom must be text",
      "optionsShown must be a list",
      `outcome must be one of ${QA_OUTCOMES}`,
    ],
  ],
  ["null is not an event", null, ["the event must be a JSON object"]],
  ["a list is not an event", [], ["the event must be a JSON object"]],
  [
    "outcome new does not allow status existing",
    { ...valid, outcome: "new", status: "existing" },
    ["status for outcome new must be one of accepted, edited"],
  ],
  ["outcome lint allows status rejected", { ...valid, outcome: "lint", status: "rejected" }, []],
  ["an item from QA is logged with the item and no quote", { ...valid, qaItem }, []],
  [
    "an item's answer written as a design rule",
    { ...valid, qaItem, outcome: "rule", replaces: "docs/learnings/summary-scrolls.md" },
    [],
  ],
  ["an item's answer about one screen", { ...valid, qaItem, outcome: "answered" }, []],
  ["an item the user left open", { ...valid, qaItem, outcome: "open", status: "open" }, []],
  [
    "an item with empty quotes is the same as one with none",
    { ...valid, qaItem, evidenceFrom: "", evidenceTo: "" },
    [],
  ],
  [
    "a quote on an item from QA is refused",
    { ...valid, qaItem, evidenceTo: "the summary should scroll" },
    ["evidenceFrom and evidenceTo are not for an item from QA: no message of the session holds it"],
  ],
  [
    "qaItem is the whole item, not its id",
    { ...valid, qaItem: "Q1" },
    ["qaItem must be the item from QA, with its id and question"],
  ],
  [
    "qaItem without a question",
    { ...valid, qaItem: { id: "Q1", question: "" } },
    ["qaItem must be the item from QA, with its id and question"],
  ],
  [
    "the outcomes for an item need the item",
    { ...valid, outcome: "open", status: "open" },
    ["outcome open is only for an item from QA (qaItem)"],
  ],
  [
    "an open item is not accepted",
    { ...valid, qaItem, outcome: "open", status: "accepted" },
    ["status for outcome open must be one of open"],
  ],
];

test("validate(event) returns these errors", () => {
  for (const [name, event, errors] of validateCases) {
    assert.deepEqual(validate(event), errors, name);
  }
});

test("only what the user said and the agent wrote or ran is searchable, minus calls to this script", () => {
  assert.deepEqual(
    parseTranscript(transcript).map((message) => message.uuid),
    ["u1", "a2", "a3", "u2"],
  );
});

const QUESTION = "The plan retries inside each job. Approve it?";

// A call and its result as Claude Code stores them: the result's text repeats the question.
const askedAndAnswered = (toolUseResult, name = "AskUserQuestion") =>
  [
    {
      type: "assistant",
      uuid: "ask",
      message: {
        content: [
          { type: "tool_use", id: "q1", name, input: { questions: [{ question: QUESTION }] } },
        ],
      },
    },
    {
      type: "user",
      uuid: "answer",
      message: {
        content: [{ type: "tool_result", tool_use_id: "q1", content: `"${QUESTION}"="…"` }],
      },
      toolUseResult,
    },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n");

test("a correction given as the answer to a question, or in its notes, is found", () => {
  const messages = parseTranscript(
    askedAndAnswered({
      answers: { [QUESTION]: "Revise: retries go in the job runner" },
      annotations: { [QUESTION]: { notes: "one place for backoff" } },
    }),
  );
  for (const said of ["retries go in the job runner", "one place for backoff"]) {
    assert.deepEqual(resolveEvidence(messages, "retries inside each job", said), {
      ids: { evidenceFromMessage: "ask", evidenceToMessage: "answer" },
      missing: [],
    });
  }
});

test("the agent's question, yok's automatic reply and another tool's output are never the user's words", () => {
  const reply = writeAutoReply(30);
  const cases = [
    [askedAndAnswered({ answers: { [QUESTION]: "Revise" } }), "retries inside each job"],
    [askedAndAnswered({ answers: { [QUESTION]: reply } }), reply],
    [askedAndAnswered({ answers: { [QUESTION]: "from a file" } }, "Read"), "from a file"],
    [askedAndAnswered("User rejected tool use"), "User rejected tool use"],
  ];
  for (const [raw, quote] of cases) {
    const { missing } = resolveEvidence(parseTranscript(raw), "", quote);
    assert.deepEqual(missing, ["evidenceTo was not found"], quote);
  }
});

const evidenceCases = [
  [
    "ignores case and spacing",
    parseTranscript(transcript),
    "wrap it in try/catch with console.error",
    "ERRORS GO TO SENTRY",
    { evidenceFromMessage: "a2", evidenceToMessage: "u2" },
  ],
  [
    "the start is the last mistake before the first correction, so an earlier mention cannot stretch it",
    [
      { uuid: "early", text: "ran npm install for setup" },
      { uuid: "mistake", text: "running npm install" },
      { uuid: "fix", byUser: true, text: "use pnpm here" },
      { uuid: "again", text: "npm install once more" },
    ],
    "npm install",
    "use pnpm",
    { evidenceFromMessage: "mistake", evidenceToMessage: "fix" },
  ],
  [
    "a correction that quotes the agent's words is not taken for the mistake",
    [
      { uuid: "mistake", byUser: false, text: "i'll wrap it: catch (e) { console.log(e) }" },
      {
        uuid: "fix",
        byUser: true,
        text: "you wrote catch (e) { console.log(e) }, nobody reads those logs. send it to sentry",
      },
    ],
    "catch (e) { console.log(e) }",
    "send it to sentry",
    { evidenceFromMessage: "mistake", evidenceToMessage: "fix" },
  ],
];

test("resolveEvidence picks these start and end ids", () => {
  for (const [name, messages, from, to, ids] of evidenceCases) {
    const resolved = resolveEvidence(messages, from, to);
    assert.deepEqual(resolved.ids, ids, name);
    assert.deepEqual(resolved.missing, [], name);
  }
});

test("the end of the exchange is only ever something the user said", () => {
  const messages = [
    { uuid: "agent", byUser: false, text: "i will use pnpm here from now on" },
    { uuid: "user", byUser: true, text: "yes, use pnpm here" },
  ];
  assert.equal(resolveEvidence(messages, "", "use pnpm here").ids.evidenceToMessage, "user");
});

test("snippets that were given but not found, or a start only after the end, are reported missing", () => {
  const messages = parseTranscript(transcript);
  assert.deepEqual(resolveEvidence(messages, "never said", "errors go to Sentry").missing, [
    "evidenceFrom was not found in your own messages or tool calls before evidenceTo (it must be your words or code, never the user's)",
  ]);
  assert.deepEqual(resolveEvidence(messages, "errors go to Sentry", "add retry").missing, [
    "evidenceFrom was not found in your own messages or tool calls before evidenceTo (it must be your words or code, never the user's)",
  ]);
  assert.deepEqual(resolveEvidence(messages, "", "  ").missing, []);
  assert.deepEqual(resolveEvidence(messages, "", "never said").missing, [
    "evidenceTo was not found",
  ]);
});

const SCRIPT = join(import.meta.dirname, "log-learning-event.mjs");

// The script run with no session id and the event on stdin, in run r-1 with these sessions.
const logInRun = async (sessions, env = {}) => {
  const cwd = tempDir("learn-run-");
  const home = tempDir("learn-home-");
  await seedRuns(home, [
    {
      id: "r-1",
      project: "repo",
      workflow: "task",
      workflowPath: join(cwd, "task.yaml"),
      inputs: {},
      cwd,
      sessions,
      name: "run-x",
      terminal: null,
      config: null,
      tiers: null,
      createdAt: "2026-10-15T10:00:00.000Z",
    },
  ]);
  mkdirSync(runDirOf(cwd, "run-x"), { recursive: true });
  const ran = spawnSync("bun", [SCRIPT], {
    cwd,
    input: JSON.stringify(valid),
    encoding: "utf8",
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: "/nowhere",
      YOK_HOME: home,
      YOK_RUN_ID: "r-1",
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      ...env,
    },
  });
  return { cwd, ran };
};

test("SC415: without a session id, the event goes under after-compact, the session the run linked last, not first", async () => {
  const { cwd, ran } = await logInRun([
    { agent: "codex", sessionId: "first" },
    { agent: "codex", sessionId: "after-compact" },
  ]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(readEvents(eventsFile(cwd, "after-compact")).length, 1);
  assert.equal(existsSync(eventsFile(cwd, "first")), false);
});

test("SC416: without a session id, a run with no linked session is refused, and so is no run and no agent session", async () => {
  const none = await logInRun([]);
  assert.equal(none.ran.status, 1);
  assert.match(none.ran.stderr, /no agent session linked/);
  const outside = await logInRun([{ agent: "claude", sessionId: "s1" }], { YOK_RUN_ID: "" });
  assert.equal(outside.ran.status, 1);
  assert.match(outside.ran.stderr, /no yok run and no agent session/);
});

for (const variable of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) {
  test(`without a session id or a run, the event goes under the session in ${variable}`, async () => {
    const { cwd, ran } = await logInRun([], { YOK_RUN_ID: "", [variable]: "current" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(readEvents(eventsFile(cwd, "current")).length, 1);
  });
}

test("a run id that names no run is refused, even in an agent session", async () => {
  const { cwd, ran } = await logInRun([], {
    YOK_RUN_ID: "gone",
    CLAUDE_CODE_SESSION_ID: "current",
  });
  assert.equal(ran.status, 1);
  assert.equal(existsSync(eventsFile(cwd, "current")), false);
});

test("buildEvent: generated fields win over the input's, snippets become message ids and eventId is a UUID", () => {
  const input = {
    ...valid,
    eventId: "dup",
    sessionId: "x",
    timestamp: "yesterday",
    cwd: "/x",
    skillVersion: "fake",
    evidenceFrom: "x",
    evidenceTo: "y",
  };
  const event = buildEvent(input, "real", {
    now: new Date("2026-10-06T10:00:00Z"),
    cwd: "/r",
    evidence: { evidenceFromMessage: "a2", evidenceToMessage: "u2" },
    version: "yok@1.0.0",
  });
  assert.notEqual(event.eventId, "dup");
  assert.match(event.eventId, /^[0-9a-f-]{36}$/);
  assert.equal(event.sessionId, "real");
  assert.equal(event.timestamp, "2026-10-06T10:00:00.000Z");
  assert.equal(event.cwd, "/r");
  assert.equal(event.skillVersion, "yok@1.0.0");
  assert.deepEqual([event.evidenceFromMessage, event.evidenceToMessage], ["a2", "u2"]);
  assert.equal("evidenceFrom" in event, false);
});

test("the version is the plugin's name and version, or empty when the manifest is missing", () => {
  assert.match(skillVersion(), /^yok@\d+\.\d+\.\d+/);
  assert.equal(skillVersion("/nowhere/plugin.json"), "");
});

test("events go to .yok/learning-events at the git top level, even from a subfolder", () => {
  const repo = tempDir("learn-repo-");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  mkdirSync(join(repo, "packages", "web"), { recursive: true });
  assert.equal(eventsDir(join(repo, "packages", "web")), join(repo, ".yok", "learning-events"));
});

test("outside a git repo, events go to .yok/learning-events in the current folder", () => {
  const dir = tempDir("learn-plain-");
  assert.equal(eventsDir(dir), join(dir, ".yok", "learning-events"));
});

test("appends one JSON line per event to the session's file, with ids from its transcript", () => {
  const { env, cwd } = session("s1");
  const withEvidence = { ...valid, evidenceFrom: "try/catch", evidenceTo: "errors go to Sentry" };
  const file = logEvent(JSON.stringify(withEvidence), "s1", { env, cwd });
  logEvent(JSON.stringify({ ...valid, outcome: "rejected", status: "rejected" }), "s1", {
    env,
    cwd,
  });
  assert.equal(file, eventsFile(cwd, "s1"));
  const events = readEvents(file);
  assert.deepEqual(
    events.map((entry) => entry.outcome),
    ["new", "rejected"],
  );
  assert.deepEqual([events[0].evidenceFromMessage, events[0].evidenceToMessage], ["a2", "u2"]);
  assert.deepEqual([events[1].evidenceFromMessage, events[1].evidenceToMessage], ["", ""]);
});

test("an item from QA keeps the item and gets no message ids, in a session that has a transcript", () => {
  const { env, cwd } = session("s5");
  const file = logEvent(JSON.stringify({ ...valid, qaItem }), "s5", { env, cwd });
  const [event] = readEvents(file);
  assert.deepEqual(event.qaItem, qaItem);
  assert.deepEqual([event.evidenceFromMessage, event.evidenceToMessage], ["", ""]);
});

test("refuses a snippet that matches no message, and writes nothing", () => {
  const { env, cwd } = session("s4");
  const input = { ...valid, evidenceFrom: "never said this", evidenceTo: "errors go to Sentry" };
  assert.throws(
    () => logEvent(JSON.stringify(input), "s4", { env, cwd }),
    /evidenceFrom was not found/,
  );
  assert.throws(() => readFileSync(eventsFile(cwd, "s4")));
});

test("without a transcript, logs with empty message ids", () => {
  const { env, cwd } = noTranscript();
  const file = logEvent(JSON.stringify({ ...valid, evidenceTo: "x" }), "s9", { env, cwd });
  assert.equal(readEvents(file)[0].evidenceToMessage, "");
});

test("refuses an invalid event and writes nothing", () => {
  const { env, cwd } = noTranscript();
  assert.throws(
    () => logEvent(JSON.stringify({ outcome: "new" }), "s3", { env, cwd }),
    /trigger is required/,
  );
  assert.throws(() => readFileSync(eventsFile(cwd, "s3")));
});

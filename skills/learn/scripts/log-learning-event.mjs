#!/usr/bin/env node
// Appends one learning event (JSON on stdin) to the session's events file.
// Usage: yok orchestrate skill run learn.log-learning-event [SESSION_ID] <<'EOF'
//        { ...event fields... }
//        EOF
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isAutoReply, pickRun, processEnv, readRunSessions } from "@yok/sdk";
import { PLUGIN, readPlugin } from "./plugin.mjs";
import { parseRecords } from "./transcript.mjs";

// What the skill may send. Every field is text unless it is a list or the item from QA.
const FIELDS = {
  trigger: { required: true, oneOf: ["manual", "auto"] },
  whyTriggered: { required: true },
  evidenceFrom: {},
  evidenceTo: {},
  optionsShown: { list: true },
  proposedLearning: { required: true },
  optionUserPicked: {},
  outcome: {
    required: true,
    oneOf: ["new", "occurrence", "lint", "rejected", "rule", "answered", "open"],
  },
  status: { required: true },
  finalLearning: {},
  rejectionReason: {},
  learningFile: {},
  replaces: {},
  qaItem: { item: true },
};
// Which statuses each outcome can have: the tables in SKILL.md step 7 and
// references/qa-items.md, enforced.
const STATUSES_BY_OUTCOME = {
  new: ["accepted", "edited"],
  occurrence: ["existing"],
  lint: ["accepted", "rejected"],
  rejected: ["rejected"],
  rule: ["accepted", "edited"],
  answered: ["accepted", "edited"],
  open: ["open"],
};
// What only an item from QA can end as.
const QA_OUTCOMES = ["rule", "answered", "open"];

// Events sit beside the plugin's other artifacts: in .<plugin>/ at the git top level.
export const eventsDir = (cwd) => {
  const root = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).stdout?.trim();
  return join(root || cwd, `.${PLUGIN.name}`, "learning-events");
};

export const skillVersion = (manifestPath) => {
  const { name, version } = manifestPath ? readPlugin(manifestPath) : PLUGIN;
  return version ? `${name}@${version}` : "";
};

// The run's current session is the last one linked to it: yok links each session the run starts
// and each one a context step replaces, for every agent. Outside a run it is the one the agent
// names in its environment.
const currentSessionId = async () => {
  const run = await pickRun({ cwd: process.cwd() });
  if (!run.ok) throw new Error(run.error);
  if (run.value === undefined) {
    const { CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID } = processEnv();
    const current = CLAUDE_CODE_SESSION_ID || CODEX_THREAD_ID;
    if (!current) throw new Error("no yok run and no agent session: pass SESSION_ID");
    return current;
  }
  const sessionId = (await readRunSessions(run.value)).at(-1)?.sessionId;
  if (sessionId === undefined) throw new Error("the run has no agent session linked");
  return sessionId;
};

const transcriptPath = (sessionId, env) => {
  const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  if (!existsSync(projects)) return null;
  return (
    readdirSync(projects)
      .map((dir) => join(projects, dir, `${sessionId}.jsonl`))
      .find((path) => existsSync(path)) ?? null
  );
};

const normalize = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();

const stringsIn = (value) => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
};

const blocksOf = (record, type) => {
  const content = record.message?.content;
  return Array.isArray(content) ? content.filter((block) => block.type === type) : [];
};

// What the user picked or wrote for each question, and their notes. It comes from the structured
// result, since the result's text repeats the agent's question beside the answer.
const answerTexts = (record, questionIds) => {
  if (!blocksOf(record, "tool_result").some((block) => questionIds.has(block.tool_use_id)))
    return [];
  const { answers, annotations } = record.toolUseResult ?? {};
  return stringsIn([
    answers,
    Object.values(annotations ?? {}).map((annotation) => annotation?.notes),
  ]).filter((text) => !isAutoReply(text));
};

// What the user said and what the agent wrote or ran. Thinking, tool output other than the
// user's answers, injected skill text and compaction summaries are left out, and so are calls to
// this script, whose heredoc repeats both snippets.
const searchableText = (record, questionIds) => {
  if (record.type !== "user" && record.type !== "assistant") return null;
  if (record.isMeta || record.isCompactSummary || !record.uuid) return null;
  const content = record.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const said = content.flatMap((block) => {
    if (block.type === "text") return [block.text];
    if (block.type !== "tool_use" || String(block.input?.command).includes("log-learning-event"))
      return [];
    return stringsIn(block.input);
  });
  return [...said, ...answerTexts(record, questionIds)].join("\n") || null;
};

export const parseTranscript = (raw) => {
  const records = parseRecords(raw);
  const questionIds = new Set(
    records
      .flatMap((record) => blocksOf(record, "tool_use"))
      .filter((block) => block.name === "AskUserQuestion")
      .map((block) => block.id),
  );
  return records.flatMap((record) => {
    const text = searchableText(record, questionIds);
    return text
      ? [{ uuid: record.uuid, byUser: record.type === "user", text: normalize(text) }]
      : [];
  });
};

// The exchange ends at the first message from the user with the `to` snippet (the correction) and
// starts at the agent's last message with the `from` snippet before it (the mistake it corrected).
// So a phrase that also appears earlier cannot stretch the range, and a correction that quotes the
// agent's words cannot be taken for the mistake. Missing lists the snippets given but not found.
export const resolveEvidence = (messages, from = "", to = "") => {
  const needles = { from: normalize(from), to: normalize(to) };
  const toIndex = needles.to
    ? messages.findIndex((message) => message.byUser && message.text.includes(needles.to))
    : -1;
  const before = toIndex === -1 ? messages : messages.slice(0, toIndex);
  const fromIndex = needles.from
    ? before.findLastIndex((message) => !message.byUser && message.text.includes(needles.from))
    : -1;
  return {
    ids: {
      evidenceFromMessage: messages[fromIndex]?.uuid ?? "",
      evidenceToMessage: messages[toIndex]?.uuid ?? "",
    },
    missing: [
      ...(needles.from && fromIndex === -1
        ? [
            `evidenceFrom was not found in your own messages or tool calls${toIndex === -1 ? "" : " before evidenceTo"} (it must be your words or code, never the user's)`,
          ]
        : []),
      ...(needles.to && toIndex === -1 ? ["evidenceTo was not found"] : []),
    ],
  };
};

const isFilledText = (value) => typeof value === "string" && value !== "";

const fieldErrors = (event, key, rule) => {
  const value = event[key];
  if (value === undefined) return rule.required ? [`${key} is required`] : [];
  if (rule.list) return Array.isArray(value) ? [] : [`${key} must be a list`];
  if (rule.item)
    return isFilledText(value?.id) && isFilledText(value?.question)
      ? []
      : [`${key} must be the item from QA, with its id and question`];
  if (typeof value !== "string") return [`${key} must be text`];
  if (rule.required && value === "") return [`${key} is required`];
  if (rule.oneOf && !rule.oneOf.includes(value))
    return [`${key} must be one of ${rule.oneOf.filter(Boolean).join(", ")}`];
  return [];
};

export const validate = (event) => {
  if (!event || typeof event !== "object" || Array.isArray(event))
    return ["the event must be a JSON object"];
  return [
    ...Object.keys(event)
      .filter((key) => !(key in FIELDS))
      .map((key) => `${key} is not a known field`),
    ...Object.entries(FIELDS).flatMap(([key, rule]) => fieldErrors(event, key, rule)),
    ...(STATUSES_BY_OUTCOME[event.outcome] &&
    typeof event.status === "string" &&
    event.status &&
    !STATUSES_BY_OUTCOME[event.outcome].includes(event.status)
      ? [
          `status for outcome ${event.outcome} must be one of ${STATUSES_BY_OUTCOME[event.outcome].join(", ")}`,
        ]
      : []),
    // An item from QA is evidence of its own: nothing the user said in the session lies behind it,
    // so a quote on its event could only be made up.
    ...(event.qaItem !== undefined && (event.evidenceFrom || event.evidenceTo)
      ? [
          "evidenceFrom and evidenceTo are not for an item from QA: no message of the session holds it",
        ]
      : []),
    ...(QA_OUTCOMES.includes(event.outcome) && event.qaItem === undefined
      ? [`outcome ${event.outcome} is only for an item from QA (qaItem)`]
      : []),
    ...(event.status === "edited" && !event.finalLearning
      ? ["finalLearning is required when status is edited"]
      : []),
    ...(event.status !== "edited" && event.finalLearning
      ? ["finalLearning is only for status edited"]
      : []),
  ];
};

// The snippets are only for finding the messages; the event keeps their ids. Generated fields come
// last, so nothing the model sends can override them.
export const buildEvent = (
  { evidenceFrom, evidenceTo, ...input },
  sessionId,
  { now = new Date(), cwd = process.cwd(), evidence = {}, version = skillVersion() } = {},
) => ({
  ...input,
  evidenceFromMessage: evidence.evidenceFromMessage ?? "",
  evidenceToMessage: evidence.evidenceToMessage ?? "",
  eventId: randomUUID(),
  sessionId,
  timestamp: now.toISOString(),
  cwd,
  skillVersion: version,
});

// Snippets are only checked against a transcript that was found: without one (Codex's, which this
// does not read) the event is logged with empty ids.
export const logEvent = (raw, sessionId, { env = process.env, cwd = process.cwd() } = {}) => {
  const input = JSON.parse(raw);
  const invalid = validate(input);
  if (invalid.length > 0) throw new Error(invalid.join("; "));
  const path = transcriptPath(sessionId, env);
  const messages = path ? parseTranscript(readFileSync(path, "utf8")) : [];
  const { ids, missing } = resolveEvidence(messages, input.evidenceFrom, input.evidenceTo);
  if (messages.length > 0 && missing.length > 0) {
    throw new Error(
      `${missing.join("; ")}; copy a few words exactly from one message of this session`,
    );
  }
  const event = buildEvent(input, sessionId, { cwd, evidence: ids });
  const dir = eventsDir(cwd);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  appendFileSync(file, `${JSON.stringify(event)}\n`);
  return file;
};

// `yok orchestrate skill run` imports this file and calls main. Run directly, it calls main itself;
// Node before 24.2 has no import.meta.main, so the file's own path decides there.
export const main = async (argv) => {
  try {
    const sessionId = argv[0] || (await currentSessionId());
    console.log(`logged to ${logEvent(readFileSync(0, "utf8"), sessionId)}`);
    return 0;
  } catch (error) {
    console.error(`log-learning-event: ${error.message}`);
    return 1;
  }
};

if (import.meta.main ?? import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2));
}

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionReaders, readSession } from "@yok/agent-sessions";
import { summarize, yokTerminalHost } from "@yok/core";
import type {
  IStorage,
  PRComment,
  PRDiscussion,
  PullRequest,
  Result,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { createGit, execWithTimeout, noopLogger } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import {
  type ISessionStore,
  memorySessionStore,
  memoryStorage,
  openStorage,
  type SessionRowsInput,
  withStorage,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import { websocket } from "hono/bun";
import { type Browser, chromium, type Page } from "playwright";
import type { Vars } from "./api.ts";
import { createApi } from "./app.ts";
import { stopDeliveries } from "./delivery.ts";
import {
  alphaOrigin,
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  fakePane,
  fakePullRequests,
  git,
  gitOrigin,
  seedPullRequestRun,
  seedRun,
  seedState,
  seedUser,
  writeTree,
} from "./fake-host.ts";
import { type Caller, sessionSecret, signValue } from "./identity.ts";
import { forgetFinishedRun } from "./overview.ts";
import { readPort } from "./protocol.ts";
import { type PullRequestDeps, pullRequestRoutes } from "./pull-request-routes.ts";
import { openPullRequestHost, startServer } from "./server.ts";
import { terminalRoutes } from "./terminal.ts";
import { viewerRoutes } from "./viewer.ts";

const ORCHESTRATE = [
  join(import.meta.dir, "..", "..", "cli", "src", "index.ts"),
  "orchestrate",
] as const;

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "yok-viewer-e2e-")));

// STATE blocked on step run n1 waiting for FILE's approval.
const awaitingApprovalOf = (state: State, file: string): State => ({
  ...state,
  status: "blocked",
  blockers: [
    {
      reason: "approval",
      node: "design",
      since: "2026-01-01T00:00:00.000Z",
      details: { nodeRunId: "n1", file },
    },
  ],
});
// The yok home a test's question call writes its shim into.
const QUESTION_HOME = tempDir();

const DESIGN = [
  "# Design",
  "",
  "Start small and grow.",
  "",
  "## Approach",
  "",
  "Keep one file per run so the page stays simple. A second sentence follows here.",
  "",
].join("\n");

const CODE = [
  "# Code",
  "",
  "1. Change the schema:",
  "",
  "   ```diff",
  "   -const old = 1;",
  `   +const replacement = "${"a long line that has to wrap inside the box ".repeat(6)}";`,
  "   ```",
  "",
  "> A note from the planner.",
  "",
  "| Requirement | Level | Strategy | Phase |",
  "|---|---|---|---|",
  "| R1 config hooks load and are validated (SC101, SC102, SC103) | unit | `loadConfig` on YAML text, data-driven bad blocks | 1 |",
  "| R3 failing hooks become failed calls (SC104) | unit | `callHook` over throw, missing module, exit code, two timeouts | 1 |",
  "| R2 return value becomes output (SC105) | unit | `callHook` with temp modules and `sh -c` commands | 1 |",
  "| R4 which hooks an event gets (SC106) | unit | `hooksFor` on hand-built states and events | 1 |",
  "| R6 notifier block and reserved name (SC201, SC202) | unit | `loadConfig` | 2 |",
  "| R7, R8 messages per moment (SC203, SC204, SC205) | unit | `noticeOf` and `slackText`, table-driven | 2 |",
  "| R7 Slack client (SC206) | unit | fake `fetch` recording requests | 2 |",
  "| R9 missing variables (SC207, SC208) | unit | temp `.env`; `compileWorkflow` on a temp workflow | 2 |",
  "| R7 thread reuse, uploads, nothing to post (SC210, SC212, SC217) | unit | `notify` with a fake opener | 2 |",
  "| R10 question parsing (SC301) | unit | `parsePreToolUseInput` with Claude-shaped JSON | 3 |",
  "| R12 answer parsing (SC307) | unit | PostToolUse parse on a payload captured from Claude Code (phase 3 step 1) | 3 |",
  "| R10, R11, R12 messages (SC302) | unit | `noticeOf` | 3 |",
  "| R10, R11, R12 Claude settings (SC303) | unit | `claudeSettings` hooks block | 3 |",
  "| R5 init freezes hooks (SC107, SC108, SC109) | integration | `initializeRun` in a temp git repo, as `runs.test.ts` does | 1 |",
  "| R2, R4 blocking hooks recorded before the append returns (SC110) | integration | `appendRunEvent` on a run built with `createState` | 1 |",
  "| R4 a repeated event id runs nothing (SC111) | integration | same run, same id | 1 |",
  "| R3 a failure does not stop the others (SC112) | integration | a throwing hook first | 1 |",
  "| R4 non-blocking runs detached (SC113) | integration | a sleeping command hook, timed append | 1 |",
  "| R4 one hook's detached calls never overlap (SC114) | integration | start/end markers in a file | 1 |",
  "| R4 a hook may store events (SC115) | integration | a module hook calling `emitRunEvent` | 1 |",
  "| R6 notifier frozen, workflow wins (SC209) | integration | `initializeRun` | 2 |",
  "| R7 the first thread lands in state (SC211) | integration | call records appended to a temp run | 2 |",
  "| R3, R9 notifier with no secrets (SC213) | integration | real frozen notifier hook through init and the detached runner, empty env | 2 |",
  "| R9 doctor row (SC214) | integration | `runDoctor` in a temp repo | 2 |",
  "| R10, R12 question and answer recorded and linked (SC304, SC305) | integration | Claude PreToolUse and PostToolUse adapters, temp registry and run | 3 |",
  "| R11 agent stop recorded (SC306) | integration | Claude StopFailure adapter | 3 |",
  "| R1, R4 a real run fires a config hook (SC116) | e2e | orchestrate script as processes | 1 |",
  "",
  "```ts",
  ...Array.from({ length: 50 }, (_, i) => `const line${i + 1} = ${i + 1};`),
  "```",
  "",
].join("\n");

const FILLER = "A paragraph that pushes the next heading further down the page. ".repeat(12);
const OUTLINE = [
  "# Outline",
  ...["One", "Two", "Three"].flatMap((name) => ["", `## ${name}`, "", FILLER, "", FILLER]),
  "",
  "### Three detail",
  "",
  ...Array.from({ length: 6 }, () => [FILLER, ""]).flat(),
].join("\n");

const SAMPLE = Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
const STEPS = [
  "# Steps",
  "",
  "See `src/sample.ts:5` for the first value.",
  "",
  "`src/sample.ts` — around line 20",
  "",
  "```diff",
  "@@",
  " export const v19 = 19;",
  "-export const v20 = 0;",
  "+export const v20 = 20;",
  " export const v21 = 21;",
  "```",
  "",
].join("\n");

const LIST = ["# List", "", "- First item", "- Second item", "- Third item", ""].join("\n");

const CHECKLIST = [
  "# Factors",
  "",
  "- [x] **F1 Coupon**: changes the total",
  "- [x] **F2 Threshold**: decides the discount",
  "- [ ] **F3 Quantity**: refuses a bad cart",
  "",
].join("\n");

const MOCKUP = `<!doctype html><html><body>
<div class="mk-card"><h2 class="mk-title">Sign in</h2><button id="go">Loading</button></div>
<script>document.getElementById("go").textContent = "Continue";</script>
</body></html>`;

const MODULE_PAGE = `<!doctype html><html><body>
<p id="mod">waiting</p><p id="data">waiting</p>
<script type="module" src="./module.js"></script>
<script>fetch("./module.json").then((r) => r.json()).then((d) => { document.getElementById("data").textContent = d.word; });</script>
</body></html>`;

// One browser for the file; every test gets its own context, so no tab, storage or viewport leaks
// from one test into the next.
let chrome: Browser;
let page: Page;

beforeAll(async () => {
  chrome = await chromium.launch();
}, 30000);
afterAll(() => chrome.close());
beforeEach(async () => {
  page = await (await chrome.newContext()).newPage();
});
afterEach(() => page.context().close());

const evaluate = (js: string): Promise<unknown> => page.evaluate<unknown>(js);

const until = async (js: string, ms = 5000): Promise<void> => {
  await page.waitForFunction(js, undefined, { timeout: ms }).catch(() => {
    throw new Error(`still false after ${ms}ms: ${js}`);
  });
};

const selectText = async (inFrame: boolean, text: string): Promise<void> => {
  const doc = inFrame ? "document.querySelector('#htmlFrame').contentDocument" : "document";
  const root = inFrame ? `${doc}.body` : "document.querySelector('#docRoot')";
  await evaluate(`(() => {
    const doc = ${doc}; const root = ${root};
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.data.indexOf(${JSON.stringify(text)});
      if (at === -1) continue;
      const range = doc.createRange();
      range.setStart(n, at); range.setEnd(n, at + ${text.length});
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      return true;
    }
    return false;
  })()`);
};

const gapBelowHead = (heading: string): string => `(() => {
  const head = document.querySelector('#docHead').getBoundingClientRect().bottom;
  const target = [...document.querySelectorAll('#docRoot h1, #docRoot h2, #docRoot h3')].find((h) => h.textContent === ${JSON.stringify(heading)});
  return target ? target.getBoundingClientRect().top - head : NaN;
})()`;

const untilBelowHead = async (heading: string): Promise<void> => {
  const gap = gapBelowHead(heading);
  await until(`${gap} >= 0 && ${gap} < 40`).catch(async () => {
    const pane = await evaluate(
      "(() => { const p = document.querySelector('#docPane'); return { scrollTop: p.scrollTop, maxScroll: p.scrollHeight - p.clientHeight, hash: location.hash, viewport: [innerWidth, innerHeight] }; })()",
    );
    throw new Error(
      `"${heading}" sits ${await evaluate(gap)}px below the header, not 0-39px: ${JSON.stringify(pane)}`,
    );
  });
};

const barShown = "!document.querySelector('#selbar').hidden";
const commenting = "document.querySelector('#docPane').classList.contains('commenting')";

const ensureCommentMode = async (): Promise<void> => {
  if ((await evaluate(commenting)) !== true) await page.click("#modeBtn");
  await until(commenting);
};

const ARTIFACTS: Readonly<Record<string, string>> = {
  "design.md": DESIGN,
  "mock.html": MOCKUP,
  "module.html": MODULE_PAGE,
  "module.js": 'document.getElementById("mod").textContent = "module ran";',
  "module.json": '{ "word": "fetched" }',
  "code.md": CODE,
  "outline.md": OUTLINE,
  "steps.md": STEPS,
  "list.md": LIST,
  "factors.md": CHECKLIST,
  "scenarios.md": CHECKLIST,
};

// Stores the run afresh, with STATE or none: a seeded state starts at event 0, so events left
// from another test would replay onto it.
const storeRun = async (storage: IStorage, run: WorkflowRun, state?: State): Promise<void> => {
  await storage.runs.removeRun(run.id);
  await seedRun(storage, run, state);
};

// Every test starts from the seeded files, no comments and no state: removing the run row takes
// its comments.
const resetRun = async (storage: IStorage, run: WorkflowRun, runDir: string): Promise<void> => {
  stopDeliveries();
  await storeRun(storage, run);
  for (const [name, text] of Object.entries(ARTIFACTS))
    writeFileSync(join(runDir, "artifacts", name), text);
};

// The first card holding TEXT: a Markdown file's card in its text, else the panel's.
const cardWith = (text: string): string =>
  `[...document.querySelectorAll('#docRoot .inline-threads .card, #threadsPanel .card')].find((c) => c.textContent.includes(${JSON.stringify(text)}))`;

describe("viewer in a browser", () => {
  let home: string;
  let cwd: string;
  let runDir: string;
  let viewer: Readonly<{ origin: string; stop: () => Promise<void> }>;
  let url: string;
  const opened: { file: string; line: number | null }[] = [];
  let typed: readonly string[] = [];
  // a file storage: the orchestrate commands this suite spawns open the same home's yok.db
  let storage: IStorage;
  let run: WorkflowRun;
  const putState = (state: State) => storeRun(storage, run, state);

  beforeAll(async () => {
    home = tempDir();
    storage = openStorage(home);
    cwd = tempDir();
    execFileSync("git", ["init", "-q"], { cwd });
    runDir = join(cwd, ".yok", "demo");
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "sample.ts"), `${SAMPLE.join("\n")}\n`);
    run = {
      id: "r1",
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name: "demo",
      terminal: "s1",
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const { host, calls } = fakeHost(EMPTY_BOX);
    typed = calls;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: viewerRoutes({
        providerFor: () => claudeOver(host),
        host,
        home: QUESTION_HOME,
        log: noopLogger,
        now: () => new Date(),
        storage,
        sessions: memorySessionStore(),
        stopping: new AbortController().signal,
        openInEditor: (target) => {
          opened.push(target);
          return { ok: true, value: null };
        },
      }).fetch,
    });
    viewer = { origin: `http://localhost:${server.port}`, stop: () => server.stop(true) };
    url = `${viewer.origin}/runs/r1`;
  });

  beforeEach(() => resetRun(storage, run, runDir));

  afterAll(async () => {
    stopDeliveries();
    await viewer.stop();
    await storage.close();
  });

  test("SC33, SC14: Comment mode gates the selection bar, Add to batch holds comments listed by place until Send 2, and both reach the agent's status", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    await evaluate("localStorage.setItem('yok-viewer:comment-mode','off')");
    await page.reload();
    await until("!!document.querySelector('#docRoot')");

    await selectText(false, "one file per run");
    await Bun.sleep(600);
    expect(await evaluate(barShown)).toBe(false);

    await page.click("#modeBtn");
    await selectText(false, "one file per run");
    await until(barShown);

    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Why only one file?");
    await page.click("#batchBtn");
    await until("document.querySelector('.batch') !== null");
    expect(await evaluate("document.querySelector('#docRoot mark.hl.is-draft') !== null")).toBe(
      true,
    );
    expect(await evaluate("document.querySelector('.batch .group-label').textContent")).toContain(
      "Not sent yet",
    );

    await selectText(false, "Start small");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "How small?");
    await page.click("#batchBtn");
    await until("document.querySelectorAll('.batch .card').length === 2");
    expect(
      await evaluate(
        "[...document.querySelectorAll('.batch .card')].map((c) => c.textContent.includes('How small?'))",
      ),
    ).toEqual([true, false]);
    const before = await (await fetch(`${viewer.origin}/runs/r1/comments`)).json();
    expect(before.comments).toEqual([]);

    expect(await evaluate("document.querySelector('#sendBtn').textContent")).toBe(
      "Send 2 to the agent",
    );
    await page.click("#sendBtn");
    await until("document.querySelector('.batch') === null");
    await until(
      "[...document.querySelectorAll('#docRoot .inline-threads .card .status')].filter((s) => s.textContent === 'With the agent').length === 2",
      5000,
    );
  }, 60000);

  test("the composer's To switch starts on Agent; Team changes the placeholder, the one send button and the border; ⌘↵ sends to the picked audience; and the delete kind is locked to Agent", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    await ensureCommentMode();
    const compose = async (kind: string, words: string): Promise<void> => {
      await selectText(false, words);
      await until(barShown);
      await page.click(`#selbar button[data-kind=${kind}]`);
    };
    const option = (name: string) => page.locator("#composerAudience").getByRole("radio", { name });
    const checked = async () => [
      await option("Agent").isChecked(),
      await option("Team").isChecked(),
    ];
    type Shown = Readonly<{
      placeholder: string;
      send: string;
      batch: boolean;
      border: string;
      sendColor: string;
      agentColor: string;
    }>;
    const shown = async (): Promise<Shown> =>
      (await evaluate(`(() => {
        const send = document.querySelector('#sendNowBtn');
        const agent = document.querySelector('#composerAudience input[value=agent] + span');
        return {
          placeholder: document.querySelector('#composerText').placeholder,
          send: send.textContent,
          batch: !document.querySelector('#batchBtn').hidden,
          border: getComputedStyle(document.querySelector('#composer')).borderTopColor,
          sendColor: getComputedStyle(send).backgroundColor,
          agentColor: getComputedStyle(agent).color,
        };
      })()`)) as Shown;

    await compose("comment", "Start small");
    expect(await checked()).toEqual([true, false]);
    const forAgent = await shown();
    expect(forAgent).toMatchObject({
      placeholder: "Ask or tell the agent…",
      send: "Send ⌘↵",
      batch: true,
    });
    expect([forAgent.border, forAgent.sendColor]).toEqual([
      forAgent.agentColor,
      forAgent.agentColor,
    ]);

    await option("Team").click();
    expect(await checked()).toEqual([false, true]);
    const forTeam = await shown();
    expect(forTeam).toMatchObject({
      placeholder: "Note for teammates. The agent won't see this.",
      send: "Post for team ⌘↵",
      batch: false,
    });
    expect(forTeam.border).not.toBe(forAgent.border);
    expect(forTeam.sendColor).not.toBe(forAgent.sendColor);
    expect(await page.locator("#composer button[type=submit]:visible").count()).toBe(1);

    await page.fill("#composerText", "For the team only");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=team] .count').textContent === '1'",
    );

    await compose("comment", "one file per run");
    expect(await checked()).toEqual([true, false]);
    await page.fill("#composerText", "For the agent only");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=agent] .count').textContent === '1'",
    );
    const stored = (await (await fetch(`${viewer.origin}/runs/r1/comments`)).json()) as {
      comments: { text: string; audience: string }[];
    };
    expect(stored.comments.map((c) => [c.text, c.audience])).toEqual([
      ["For the team only", "team"],
      ["For the agent only", "agent"],
    ]);

    await compose("delete", "A second sentence");
    expect(await checked()).toEqual([true, false]);
    expect(await option("Team").isDisabled()).toBe(true);
    expect(await evaluate("document.querySelector('#composerText').placeholder")).toBe(
      "Why? (optional)",
    );
  }, 60000);

  test("SC324 (SC34): a reply sent by the agent from another process and an edit by the agent appear without a reload", async () => {
    const anchor = {
      quote: "one file per run",
      before: "Keep ",
      after: " so the page stays simple.",
      lines: [7, 7],
      heading: "Approach",
    };
    const posted = await fetch(`${url}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        comments: [
          {
            place: { artifact: "artifacts/design.md" },
            audience: "agent",
            kind: "comment",
            text: "Why one?",
            anchor,
          },
        ],
      }),
    });
    expect(posted.status).toBe(201);
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#threadsPanel .card[data-cid=c1]')");

    // Not spawnSync: that would freeze this process, whose server may hold a run lock the command waits for.
    const reply = Bun.spawn(
      [
        "bun",
        ...ORCHESTRATE,
        "comments",
        "reply",
        "--run",
        "demo",
        "--id",
        "c1",
        "--status",
        "answered",
        "--text",
        "Simpler to review.",
      ],
      {
        cwd,
        env: { ...process.env, YOK_RUN_ID: undefined, YOK_HOME: home },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    expect(await reply.exited).toBe(0);
    await until(
      "document.querySelector('#docRoot .inline-threads .card[data-cid=c1]').textContent.includes('Simpler to review.') && document.querySelector('#docRoot .inline-threads .card[data-cid=c1] .status').textContent === 'Answered'",
      3500,
    );

    writeFileSync(
      join(runDir, "artifacts", "design.md"),
      DESIGN.replace("Keep one file per run so the page stays simple. ", ""),
    );
    await until(
      "document.querySelector('#toast').textContent === 'design.md changed' && !document.querySelector('#toast').hidden",
      3500,
    );
    await until(
      "[...document.querySelectorAll('#threadsPanel .group-label')].some((l) => l.textContent === 'Text no longer in the file')",
      3500,
    );
    const [c1] = await storage.comments.list("r1");
    expect(c1?.thread.at(-1)).toMatchObject({ by: "agent", text: "Simpler to review." });
  }, 30000);

  test("SC9002: a markdown agent reply shows paragraphs, bold, code and a list with its long code line scrolling inside the card, and a person's comment keeps its line break", async () => {
    const posted = await fetch(`${url}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        comments: [
          {
            place: { artifact: "artifacts/design.md" },
            audience: "agent",
            kind: "global",
            text: "first line\nsecond line",
          },
        ],
      }),
    });
    expect(posted.status).toBe(201);
    const [comment] = await storage.comments.list("r1");
    const text = `First paragraph.\n\nSecond with **bold** and \`code\`:\n\n- a\n- b\n\n\`\`\`\n${"x".repeat(400)}\n\`\`\``;
    await storage.comments.reply("r1", comment?.id ?? "", { status: "answered", text });
    await page.goto(`${url}#artifacts/design.md`);
    const reply = "#docRoot .inline-threads .card .msg.agent";
    await until(`!!document.querySelector(${JSON.stringify(`${reply} pre`)})`);

    // O12
    const reads = (selector: string): Promise<unknown> =>
      evaluate(
        `[...document.querySelectorAll(${JSON.stringify(`${reply} ${selector}`)})].map((e) => e.innerText)`,
      );
    expect(await reads("p")).toHaveLength(2);
    expect(await reads("strong")).toEqual(["bold"]);
    expect(await reads("p code")).toEqual(["code"]);
    expect(await reads("li")).toEqual(["a", "b"]);
    // O13
    expect(
      await evaluate(
        "document.querySelector('#docRoot .inline-threads .card .msg.user .md').innerText",
      ),
    ).toBe("first line\nsecond line");
    // O14
    const pre = `document.querySelector(${JSON.stringify(`${reply} pre`)})`;
    expect(await evaluate(`${pre}.scrollWidth > ${pre}.clientWidth`)).toBe(true);
    expect(
      await evaluate(
        "document.querySelector('#docRoot .inline-threads .card').offsetWidth <= document.querySelector('#docRoot .inline-threads').clientWidth",
      ),
    ).toBe(true);
  }, 30000);

  const inlineCard = (cid: string): string =>
    `document.querySelector('#docRoot .inline-threads .card[data-cid=${cid}]')`;
  const panelCard = (cid: string): string =>
    `document.querySelector('#threadsPanel .card[data-cid=${cid}]')`;
  const panelTab = (tab: string): string =>
    `document.querySelector('#threadsPanel [data-tab=${tab}]')`;

  const postAgentComment = async (text: string, anchor: Readonly<Record<string, unknown>>) => {
    const place = { artifact: "artifacts/design.md" };
    const posted = await fetch(`${url}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        comments: [{ place, audience: "agent", kind: "comment", text, anchor }],
      }),
    });
    expect(posted.status).toBe(201);
  };

  // A teammate's (bo's) team comment on design.md: on the quote, or on the whole file.
  const addTeammateComment = async (
    text: string,
    anchor?: Readonly<{ quote: string; before: string; after: string }>,
  ): Promise<void> => {
    await storage.users.importUser("u2", {
      name: "Bo",
      email: "",
      github: { id: 2, login: "bo" },
    });
    const { id: artifactId } = await storage.artifacts.ensureForPath("r1", "artifacts/design.md");
    const kind = anchor === undefined ? "global" : "comment";
    await storage.comments.add(
      "r1",
      [{ artifactId, audience: "team", kind, text, ...(anchor === undefined ? {} : { anchor }) }],
      { userId: "u2", runState: "running" },
    );
  };

  const ONE_FILE = {
    quote: "one file per run",
    before: "Keep ",
    after: " so the page stays simple.",
  };
  const START_SMALL = { quote: "Start small", before: "", after: " and grow." };

  test("SC9710: on a Markdown artifact each thread is a full card under its text and a compact entry in its tab, and Go to text rings the inline card", async () => {
    await postAgentComment("Why one?", ONE_FILE);
    await storage.comments.reply("r1", "c1", { status: "answered", text: "**Yes** — see `x`" });
    await addTeammateComment("Too vague.", START_SMALL);
    await addTeammateComment("Reads well overall.");
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.goto(`${url}#artifacts/design.md`);
    await until(`!!${inlineCard("c1")} && !!${inlineCard("c2")} && !!${inlineCard("c3")}`);

    // O22
    const cardsAfter = (words: string): Promise<unknown> =>
      evaluate(
        `[...[...document.querySelectorAll('#docRoot > p')].find((p) => p.textContent.includes(${JSON.stringify(words)})).nextElementSibling.querySelectorAll('.card')].map((c) => c.dataset.cid)`,
      );
    expect(await cardsAfter("one file per run")).toEqual(["c1"]);
    expect(await cardsAfter("Start small")).toEqual(["c2"]);
    expect(
      await evaluate(
        "[...document.querySelectorAll('#docRoot > :first-child.inline-threads .card')].map((c) => c.dataset.cid)",
      ),
    ).toEqual(["c3"]);
    for (const cid of ["c1", "c2", "c3"]) {
      expect(
        await evaluate(
          `['.card-head', '.avatar', '.who', '.when'].every((s) => !!${inlineCard(cid)}.querySelector(s))`,
        ),
      ).toBe(true);
    }
    expect(await evaluate(`${inlineCard("c2")}.querySelector('.who').textContent`)).toBe("bo");

    // O23
    expect(
      await evaluate(`${inlineCard("c1")}.querySelector('.msg.agent strong').textContent`),
    ).toBe("Yes");
    expect(await evaluate(`${inlineCard("c1")}.querySelector('.msg.agent code').textContent`)).toBe(
      "x",
    );

    // O24
    expect(await evaluate(`${panelTab("agent")}.textContent`)).toBe("Agent 1");
    expect(await evaluate(`${panelTab("team")}.textContent`)).toBe("Team 2");
    expect(await evaluate(`${panelTab("agent")}.getAttribute('aria-selected')`)).toBe("true");
    expect(await evaluate(`${panelCard("c1")}.classList.contains('compact')`)).toBe(true);
    expect(await evaluate(`${panelCard("c1")}.querySelector('.go').textContent`)).toBe(
      "Go to text",
    );
    expect(await evaluate("document.querySelector('#threadsPanel .tab-note').textContent")).toBe(
      "Between you and the run's agent. Never posted to GitHub.",
    );
    await page.click("#threadsPanel [data-tab=team]");
    await until(`${panelTab("team")}.getAttribute('aria-selected') === 'true'`);
    expect(await evaluate("document.querySelector('#threadsPanel .tab-note').textContent")).toBe(
      "Your team on yok. Stays here; never posted to GitHub.",
    );
    expect(
      await evaluate(
        "[...document.querySelectorAll('#threadsPanel .card.compact')].map((c) => c.dataset.cid).sort()",
      ),
    ).toEqual(["c2", "c3"]);
    await addTeammateComment("Was this cut?", {
      quote: "words no longer here",
      before: "",
      after: "",
    });
    await until(
      "[...document.querySelectorAll('#threadsPanel .group-label')].some((l) => l.textContent === 'Text no longer in the file')",
    );
    expect(await evaluate(`${panelCard("c4")}.classList.contains('inline')`)).toBe(true);
    expect(await evaluate(`${panelCard("c4")}.querySelector('.card-head').textContent`)).toContain(
      "was “words no longer here”",
    );
    expect(await evaluate(inlineCard("c4"))).toBeNull();

    // O25
    await evaluate(
      "document.querySelector('#docPane').scrollTop = document.querySelector('#docPane').scrollHeight",
    );
    await page.click("#threadsPanel .card[data-cid=c2] .go");
    await until(`${inlineCard("c2")}.classList.contains('focus')`);
    await until(`(() => {
      const card = ${inlineCard("c2")}.getBoundingClientRect();
      const pane = document.querySelector('#docPane').getBoundingClientRect();
      return card.top >= pane.top && card.bottom <= pane.bottom;
    })()`);
    expect(await evaluate(`${panelTab("team")}.getAttribute('aria-selected')`)).toBe("true");
    await page.click("#docRoot mark[data-cid=c1]");
    await until(`${panelTab("agent")}.getAttribute('aria-selected') === 'true'`);
    expect(await evaluate(`${panelCard("c1")}.classList.contains('focus')`)).toBe(true);
  }, 30000);

  test("SC9709: cards placed in the document leave highlights on their words, keep card words out of a new comment's anchor, and refuse a selection in or across a card", async () => {
    writeFileSync(
      join(runDir, "artifacts", "design.md"),
      [
        "# Design",
        "Alpha one opens.",
        "Bravo two holds the agent word.",
        "Charlie three.",
        "Delta four holds the team word.",
        "Echo five closes.",
        "",
      ].join("\n\n"),
    );
    await postAgentComment("Why this?", {
      quote: "agent word",
      before: "Bravo two holds the ",
      after: ".",
    });
    // tall enough that the fifth paragraph, below two cards, and its selection bar are on screen
    await page.setViewportSize({ width: 1280, height: 1400 });
    await page.goto(`${url}#artifacts/design.md`);
    await until(`!!${inlineCard("c1")}`);
    await addTeammateComment("And this?", {
      quote: "team word",
      before: "Delta four holds the ",
      after: ".",
    });
    await until(`!!${inlineCard("c2")}`);
    const blockAfter = (words: string): Promise<unknown> =>
      evaluate(
        `[...document.querySelectorAll('#docRoot > p')].find((p) => p.textContent.includes(${JSON.stringify(words)})).nextElementSibling.querySelector('.card')?.dataset.cid`,
      );
    expect([await blockAfter("Bravo two"), await blockAfter("Delta four")]).toEqual(["c1", "c2"]);

    // O19
    const marked = (cid: string): Promise<unknown> =>
      evaluate(
        `[...document.querySelectorAll('#docRoot mark[data-cid=${cid}]')].map((m) => m.textContent).join('')`,
      );
    expect([await marked("c1"), await marked("c2")]).toEqual(["agent word", "team word"]);

    // O20
    await ensureCommentMode();
    await selectText(false, "Echo five");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Close stronger.");
    await page.click("#sendNowBtn");
    await until(`!!${cardWith("Close stronger.")}`);
    const stored = (await storage.comments.list("r1")).find((c) => c.text === "Close stronger.");
    const anchor = stored?.anchor !== undefined && "quote" in stored.anchor ? stored.anchor : null;
    expect(anchor?.quote).toBe("Echo five");
    const docWords = await evaluate(`(() => {
      const copy = document.querySelector('#docRoot').cloneNode(true);
      for (const box of copy.querySelectorAll('.inline-threads')) box.remove();
      return copy.textContent;
    })()`);
    expect(docWords).toContain(`${anchor?.before}Echo five${anchor?.after}`);
    expect(anchor?.before).toContain("team word.");

    // O21
    const select = (js: string) =>
      evaluate(`(() => {
        const range = document.createRange();
        ${js}
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
        return true;
      })()`);
    const textIn = (selector: string): string =>
      `[...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => n.firstChild?.nodeType === 3).firstChild`;
    await select(`const t = ${textIn("#docRoot .inline-threads .card[data-cid=c1] .msg .md p")};
      range.setStart(t, 0); range.setEnd(t, 3);`);
    await Bun.sleep(600);
    expect(await evaluate(barShown)).toBe(false);
    await select(`const ps = [...document.querySelectorAll('#docRoot > p')];
      const from = ps.find((p) => p.textContent.includes('Bravo two')).firstChild;
      const to = ps.find((p) => p.textContent.includes('Charlie three')).firstChild;
      range.setStart(from, 0); range.setEnd(to, 7);`);
    await Bun.sleep(600);
    expect(await evaluate(barShown)).toBe(false);
  }, 30000);

  test("SC9711: a reply on an agent card is stored and typed to the agent, a reply on a team card is only stored, and a half-typed reply survives a redraw with its box still focused", async () => {
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    await postAgentComment("Why one?", ONE_FILE);
    await addTeammateComment("Too vague.", START_SMALL);
    await page.goto(`${url}#artifacts/design.md`);
    await until(`${inlineCard("c1")}?.querySelector('.status').textContent === 'With the agent'`);

    // O26
    await evaluate(`(() => {
      window.seen = [];
      const record = () => {
        const words = ${inlineCard("c1")}?.querySelector('.status')?.textContent;
        if (words && words !== window.seen.at(-1)) window.seen.push(words);
      };
      new MutationObserver(record).observe(document.querySelector('#docRoot'), { childList: true, subtree: true, characterData: true });
      return true;
    })()`);
    const typedBefore = typed.length;
    await page.fill("#docRoot .inline-threads .card[data-cid=c1] input", "And the tests?");
    await page.press("#docRoot .inline-threads .card[data-cid=c1] input", "Enter");
    await until("window.seen.at(-1) === 'With the agent' && window.seen.includes('Sending')");
    expect(await evaluate("window.seen.slice(window.seen.indexOf('Sending'))")).toEqual([
      "Sending",
      "With the agent",
    ]);
    const [c1] = await storage.comments.list("r1");
    expect(c1?.thread.at(-1)).toMatchObject({ by: "user", text: "And the tests?" });
    expect(typed.slice(typedBefore).some((call) => call.includes("And the tests?"))).toBe(true);

    // O27
    const typedBeforeTeam = typed.length;
    await page.fill("#docRoot .inline-threads .card[data-cid=c2] input", "Agreed, cut it.");
    await page.press("#docRoot .inline-threads .card[data-cid=c2] input", "Enter");
    await until(`${inlineCard("c2")}.textContent.includes('Agreed, cut it.')`);
    const c2 = (await storage.comments.list("r1")).find((c) => c.id === "c2");
    expect(c2?.thread.at(-1)).toMatchObject({ by: "user", text: "Agreed, cut it." });
    await Bun.sleep(500);
    expect(typed.slice(typedBeforeTeam)).toEqual([]);
    expect(posts.filter((path) => path.includes("/pull-requests"))).toEqual([]);
    expect(posts).toContain("/runs/r1/comments/c2/reply");

    // O28
    await page.fill("#docRoot .inline-threads .card[data-cid=c1] input", "half typed");
    await evaluate(`${inlineCard("c1")}.querySelector('input').dataset.old = 'yes', true`);
    await storage.comments.reply("r1", "c1", { status: "answered", text: "Covered by SC1." });
    await until(`${inlineCard("c1")}.textContent.includes('Covered by SC1.')`, 3500);
    const input = `${inlineCard("c1")}.querySelector('input')`;
    expect(await evaluate(`[${input}.dataset.old ?? null, ${input}.value]`)).toEqual([
      null,
      "half typed",
    ]);
    await until(`document.activeElement === ${input}`, 2000);
    await page.keyboard.type(" too");
    expect(await evaluate(`${input}.value`)).toBe("half typed too");
  }, 30000);

  test("SC9720 O43: Resolve on team c2's inline card folds it and fades its Team entry, a reload keeps both, and Unresolve brings back its reply and reply box", async () => {
    await postAgentComment("Why one?", ONE_FILE);
    await addTeammateComment("Too vague.", START_SMALL);
    await storage.comments.addUserReply("r1", "c2", "Agreed.", { runState: "running" });
    await page.goto(`${url}#artifacts/design.md`);
    await until(`${inlineCard("c2")}?.querySelectorAll('.msg').length === 2`);
    const card = `#docRoot .inline-threads .card[data-cid=c2]`;
    const looks = () =>
      evaluate(`(() => {
        const card = ${inlineCard("c2")}; const entry = ${panelCard("c2")};
        return {
          messages: card.querySelectorAll('.msg').length,
          replyBox: !!card.querySelector('.reply-box'),
          status: card.querySelector('.card-foot .status').textContent,
          button: card.querySelector('.card-foot button').textContent,
          entry: [entry.classList.contains('resolved'), getComputedStyle(entry).opacity, entry.querySelector('.status').textContent],
          highlight: document.querySelector('#docRoot mark[data-cid=c2]').classList.contains('is-done'),
        };
      })()`);
    const folded = {
      messages: 1,
      replyBox: false,
      status: "Resolved",
      button: "Unresolve",
      entry: [true, "0.6", "Resolved"],
      highlight: true,
    };

    await page.click(`${card} .card-foot button`);
    await until(`${inlineCard("c2")}?.classList.contains('resolved')`);
    await page.click("#threadsPanel [data-tab=team]");
    expect(await looks()).toEqual(folded);

    await page.reload();
    await until(`${inlineCard("c2")}?.classList.contains('resolved')`);
    await page.click("#threadsPanel [data-tab=team]");
    expect(await looks()).toEqual(folded);

    await page.click(`${card} .card-foot button`);
    await until(`${inlineCard("c2")}?.classList.contains('resolved') === false`);
    expect(await looks()).toEqual({
      messages: 2,
      replyBox: true,
      status: "For the team",
      button: "Resolve",
      entry: [false, "1", "1 reply · For the team"],
      highlight: false,
    });
  }, 30000);

  test("SC9712: an HTML artifact keeps its thread in the panel as a full card, none in its page, and clicking the card pulses the highlight", async () => {
    const posted = await fetch(`${url}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        comments: [
          {
            place: { artifact: "artifacts/mock.html" },
            audience: "agent",
            kind: "comment",
            text: "Make it bolder.",
            anchor: {
              quote: "Sign in",
              before: "",
              after: "",
              selector: "div.mk-card > h2.mk-title",
            },
          },
        ],
      }),
    });
    expect(posted.status).toBe(201);
    await page.goto(`${url}#artifacts/mock.html`);
    const frameDoc = "document.querySelector('#htmlFrame')?.contentDocument";
    await until(`!!${frameDoc}?.querySelector('mark[data-cid=c1]')`);
    await until(`!!${panelCard("c1")}`);

    // O29
    expect(await evaluate(`${frameDoc}.querySelectorAll('.inline-threads, .card').length`)).toBe(0);
    expect(await evaluate("document.querySelectorAll('.inline-threads').length")).toBe(0);
    expect(await evaluate(`${panelCard("c1")}.classList.contains('inline')`)).toBe(true);
    expect(await evaluate(`!!${panelCard("c1")}.querySelector('form.reply-box input')`)).toBe(true);
    await page.click("#threadsPanel .card[data-cid=c1] .card-head");
    await until(`${frameDoc}.querySelector('mark[data-cid=c1]').classList.contains('pulse')`);
  }, 30000);

  test("SC9713: with the card bundle answering 500, the artifact's text draws, the Workflow tab opens, and the panel says the comments could not load", async () => {
    await page.route("**/assets/comment-card.js", (route) =>
      route.fulfill({ status: 500, body: "broken" }),
    );
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.querySelector('#docRoot')?.textContent.includes('Start small') === true");
    await until(
      "document.querySelector('#threadsPanel').textContent === 'Could not load the comments. Reload the page to retry.'",
    );
    await page.click("#tabWorkflow");
    await until("!document.querySelector('#workflowPane').hidden");
  }, 30000);

  test("SC9004: dragging the comments panel's edge widens it within 280px and 60% of the window, the width survives a reload in a narrower window, and a double-click resets it", async () => {
    const width = (selector: string): string =>
      `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().width`;
    const untilWide = (px: number): Promise<void> =>
      until(`Math.abs(${width(".threads")} - ${px}) <= 2`);
    const grip = async (): Promise<Readonly<{ x: number; y: number }>> => {
      const box = await page.locator("#threadsGrip").boundingBox({ timeout: 5000 });
      if (box === null) throw new Error("#threadsGrip is not displayed");
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const dragTo = async (x: number): Promise<void> => {
      const from = await grip();
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(x, from.y, { steps: 5 });
      await page.mouse.up();
    };
    const dblclickGrip = async (): Promise<void> => {
      const at = await grip();
      await page.mouse.dblclick(at.x, at.y);
    };
    const docShown = "!!document.querySelector('#docRoot')";
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/design.md`);
    await until(docShown);
    await untilWide(360);
    const docBefore = Number(await evaluate(width(".doc-pane")));

    // O16
    await dragTo((await grip()).x - 200);
    await untilWide(560);
    expect(Number(await evaluate(width(".doc-pane")))).toBeCloseTo(docBefore - 200, 0);
    // O17
    await page.reload();
    await until(docShown);
    await untilWide(560);
    // O18
    await dblclickGrip();
    await untilWide(360);
    await page.reload();
    await until(docShown);
    await untilWide(360);
    // O19
    await dragTo(0);
    await untilWide(768);
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.reload();
    await until(docShown);
    await untilWide(600);
    await page.setViewportSize({ width: 1280, height: 800 });
    await untilWide(768);
    await dragTo(1280);
    await untilWide(280);
    // O20
    await dblclickGrip();
    await page.setViewportSize({ width: 1000, height: 800 });
    await untilWide(320);
    // O21
    await page.setViewportSize({ width: 800, height: 800 });
    await until("getComputedStyle(document.querySelector('#threadsGrip')).display === 'none'");
    expect(
      await evaluate(
        "document.querySelector('.threads').getBoundingClientRect().top >= document.querySelector('.doc-pane').getBoundingClientRect().bottom",
      ),
    ).toBe(true);
  }, 30000);

  const askMenuShown = "!document.querySelector('#askMenu').hidden";
  const wholeRunCard = (text: string): string =>
    `[...document.querySelectorAll('#threadsPanel .card')].find((c) => c.querySelector('.card-head').textContent === 'Whole run' && c.textContent.includes(${JSON.stringify(text)}))`;

  test("SC9606: a person asks about the whole run from the top bar of any view and reads the agent's answer under Whole run", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    for (const tab of ["#tabWorkflow", "#tabSessions", "#tabArtifacts"]) {
      await page.click(tab);
      expect(await page.locator("#askBtn").isVisible()).toBe(true);
    }

    await page.click("#askBtn");
    await until(askMenuShown);
    expect(await page.locator("#askAgentBtn").isEnabled()).toBe(true);
    expect(await page.locator("#askGitHubBtn").isVisible()).toBe(false);
    await page.keyboard.press("Escape");
    await until(`!(${askMenuShown})`);
    await page.click("#askBtn");
    await until(askMenuShown);
    await page.click("#docHost");
    await until(`!(${askMenuShown})`);
    await page.click("#askBtn");
    await until(askMenuShown);

    await page.click("#askAgentBtn");
    await page.fill("#askFormText", "What did this run change?");
    await page.keyboard.press("Control+Enter");
    await until("document.querySelector('#askForm').hidden");
    await until(`!!${wholeRunCard("What did this run change?")}`);
    expect(
      await evaluate(
        "document.querySelector('#threadsPanel [data-tab=agent]').getAttribute('aria-selected')",
      ),
    ).toBe("true");
    expect(
      await evaluate(
        "[...document.querySelectorAll('#threadsPanel .group-label')].map((l) => l.textContent)",
      ),
    ).toEqual(["Whole run"]);
    const card = wholeRunCard("What did this run change?");
    expect(await evaluate(`${card}.querySelector('.card-head').textContent`)).toBe("Whole run");
    expect(await evaluate(`!!${card}.querySelector('.reply-box input')`)).toBe(true);
    expect(
      await evaluate("document.querySelector('#threadsPanel [data-tab=agent] .count').textContent"),
    ).toBe("1");

    await until(`${card}.querySelector('.status').textContent === 'With the agent'`);
    const message = typed.find((call) => call.includes("What did this run change?")) ?? "";
    expect(message).toContain("c1 · whole run\n  What did this run change?");
    expect(message).not.toContain("This is a question");

    // Not spawnSync: that would freeze this process, whose server may hold a run lock the command waits for.
    const reply = Bun.spawn(
      [
        "bun",
        ...ORCHESTRATE,
        "comments",
        "reply",
        "--run",
        "demo",
        "--id",
        "c1",
        "--status",
        "answered",
        "--text",
        "It added the PR tab.",
      ],
      {
        cwd,
        env: { ...process.env, YOK_RUN_ID: undefined, YOK_HOME: home },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    expect(await reply.exited).toBe(0);
    await until(
      `${card}.textContent.includes('It added the PR tab.') && ${card}.querySelector('.status').textContent === 'Answered'`,
      3500,
    );
  }, 60000);

  const UNATTENDED = {
    values: { interaction: false, learning: true },
    sources: { interaction: "cli" as const },
  };
  test.each([
    [
      "a: a going run with interaction off",
      "this run takes no agent comments while it is going: its interaction policy is off",
    ],
    [
      "c: a finished run whose folder is gone",
      "asking after the run is off: this run's folder is gone",
    ],
  ])(
    "SC9607 %s: Ask agent in the top bar is disabled with the reason, and a whole-run reply box too",
    async (label, reason) => {
      const finished = {
        ...seedState(runDir, {}),
        runId: "r1",
        runName: "demo",
        status: "completed" as const,
      };
      if (label.startsWith("a")) await storeRun(storage, { ...run, policies: UNATTENDED });
      if (label.startsWith("c")) await putState(finished);
      await storage.comments.add(
        "r1",
        [{ artifactId: null, audience: "agent", kind: "global", text: "Asked before" }],
        { runState: "running" },
      );
      const away = `${runDir}-away`;
      if (label.startsWith("c")) renameSync(runDir, away);
      try {
        await page.goto(url);
        await until(`!!${wholeRunCard("Asked before")}`);
        await page.click("#askBtn");
        await until(askMenuShown);
        expect(await page.locator("#askAgentBtn").isDisabled()).toBe(true);
        expect(await page.locator("#askWhy").textContent()).toBe(reason);
        await page.locator("#askAgentBtn").click({ force: true });
        expect(await page.locator("#askForm").isHidden()).toBe(true);
        expect(
          await evaluate(
            `${wholeRunCard("Asked before")}.querySelector('.reply-box input').disabled`,
          ),
        ).toBe(true);
      } finally {
        if (label.startsWith("c")) renameSync(away, runDir);
        // the server keeps a finished run's state; the next test's run is going again
        forgetFinishedRun(runDir);
      }
    },
    30000,
  );

  test("SC35: text selected inside an HTML artifact becomes a comment with an element path", async () => {
    await page.goto(`${url}#artifacts/mock.html`);
    await until(
      "document.querySelector('#htmlFrame')?.contentDocument?.getElementById('go')?.textContent === 'Continue'",
    );
    await ensureCommentMode();
    await selectText(true, "Sign in");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Make the title bolder");
    await page.click("#batchBtn");
    await until("document.querySelector('.batch') !== null");
    await page.click("#sendBtn");
    await until("document.querySelector('.batch') === null");
    await until(
      "[...document.querySelectorAll('#threadsPanel .card-head')].some((l) => l.textContent.includes('div.mk-card > h2.mk-title'))",
    );
  }, 30000);

  test("an HTML artifact loads a sibling module script and fetches a sibling file, and the fetched text takes a comment", async () => {
    await page.goto(`${url}#artifacts/module.html`);
    const text = (id: string): string =>
      `document.querySelector('#htmlFrame')?.contentDocument?.getElementById('${id}')?.textContent`;
    await until(`${text("mod")} === 'module ran' && ${text("data")} === 'fetched'`);
    await ensureCommentMode();
    await selectText(true, "fetched");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Say where this came from");
    await page.click("#sendNowBtn");
    await until(
      "[...document.querySelectorAll('#threadsPanel .card-head')].some((l) => l.textContent.includes('module.html · p:nth-of-type(2)'))",
    );
    expect(
      await evaluate(
        "[...document.querySelectorAll('#threadsPanel .group-label')].some((l) => l.textContent === 'Text no longer in the file')",
      ),
    ).toBe(false);
  }, 30000);

  test("SC2: an mp4 artifact opens as a video player with controls on its raw URL, not the no-preview message", async () => {
    const clip = join(runDir, "artifacts", "clip.mp4");
    writeFileSync(clip, new Uint8Array([0, 0, 0, 24]));
    try {
      await page.goto(`${url}#artifacts/clip.mp4`);
      await until("document.querySelector('#docHost video') !== null");
      expect(
        await evaluate(
          "(() => { const v = document.querySelector('#docHost video'); return [v.controls, v.getAttribute('src').endsWith('/raw/artifacts/clip.mp4'), document.querySelector('#docHost').textContent.includes('No preview for this file type.')]; })()",
        ),
      ).toEqual([true, true, false]);
    } finally {
      rmSync(clip, { force: true });
    }
  }, 30000);

  test("a code block is one wrapped box with diff colors, not a stack of inline chips", async () => {
    await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`${url}#artifacts/code.md`);
    await until("!!document.querySelector('#docRoot pre .hljs-addition')");
    const look = await evaluate(`(() => {
      const pre = document.querySelector('#docRoot pre');
      const style = (sel) => getComputedStyle(document.querySelector(sel));
      return {
        boxed: style('#docRoot pre').backgroundColor !== 'rgba(0, 0, 0, 0)',
        chip: style('#docRoot pre code').backgroundColor,
        wraps: pre.scrollWidth <= pre.clientWidth,
        diffColored: style('#docRoot .hljs-addition').backgroundColor !== style('#docRoot .hljs-deletion').backgroundColor,
        quoteRule: style('#docRoot blockquote').borderLeftStyle,
        hangs: (() => {
          const line = [...document.querySelectorAll('#docRoot .hljs-addition')].find((l) => l.textContent.includes('long line'));
          const range = document.createRange();
          range.selectNodeContents(line);
          const lefts = new Map();
          for (const r of range.getClientRects()) lefts.set(Math.round(r.top), Math.min(lefts.get(Math.round(r.top)) ?? Infinity, r.left));
          const [first, second] = [...lefts.values()];
          return lefts.size > 1 && second > first;
        })(),
        cellWordWhole: [...document.querySelectorAll('#docRoot td')].every((td) => {
          const text = td.firstChild;
          if (text?.nodeType !== Node.TEXT_NODE) return true;
          const word = text.data.split(/\\s/)[0];
          const range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, word.length);
          return range.getClientRects().length <= 1;
        }),
      };
    })()`);
    expect(look).toEqual({
      boxed: true,
      chip: "rgba(0, 0, 0, 0)",
      wraps: true,
      diffColored: true,
      quoteRule: "solid",
      hangs: true,
      cellWordWhole: true,
    });
  }, 30000);

  test("the outline lists the file's headings, jumps to one on click, and marks the section in view", async () => {
    await page.goto(`${url}#artifacts/outline.md`);
    await until("document.querySelectorAll('#outline button').length > 0");
    expect(
      await evaluate("[...document.querySelectorAll('#outline button')].map((b) => b.textContent)"),
    ).toEqual(["Outline", "One", "Two", "Three", "Three detail"]);

    await page.setViewportSize({ width: 1000, height: 800 });
    await page.click("#outline li:nth-child(4) button");
    await untilBelowHead("Three");
    expect(await evaluate("location.hash")).toBe("#artifacts/outline.md#three");
    await until(
      "document.querySelector('#outline button[aria-current=\"true\"]')?.textContent === 'Three'",
    );
  }, 30000);

  test("a file whose name holds # opens from its link, keeps its address through a section jump and a reload, and opens on a hash change", async () => {
    mkdirSync(join(runDir, "artifacts", "notes"));
    writeFileSync(join(runDir, "artifacts", "notes", "round #2.md"), OUTLINE);
    writeFileSync(join(runDir, "artifacts", "release notes.md"), "# Release\n");
    const shown = (path: string): string =>
      `document.querySelector('#docPath').textContent === ${JSON.stringify(path)}`;
    try {
      await page.goto(`${url}#artifacts/notes/round%20%232.md`);
      await until(shown("artifacts/notes/round #2.md"));
      expect(await evaluate("location.hash")).toBe("#artifacts/notes/round%20%232.md");

      await until("document.querySelectorAll('#outline button').length > 0");
      await page.setViewportSize({ width: 1000, height: 800 });
      await page.click("#outline li:nth-child(4) button");
      await untilBelowHead("Three");
      expect(await evaluate("location.hash")).toBe("#artifacts/notes/round%20%232.md#three");
      await page.reload();
      await until(shown("artifacts/notes/round #2.md"));
      await untilBelowHead("Three");

      await page.goto(`${url}#artifacts/release%20notes.md`);
      await until(shown("artifacts/release notes.md"));
      await evaluate("location.hash = '#artifacts/notes/round%20%232.md'");
      await until(shown("artifacts/notes/round #2.md"));
    } finally {
      rmSync(join(runDir, "artifacts", "notes"), { recursive: true, force: true });
      rmSync(join(runDir, "artifacts", "release notes.md"), { force: true });
    }
  }, 30000);

  test("a code block copies its code, and one over 40 lines opens folded until asked", async () => {
    await page.goto(`${url}#artifacts/code.md`);
    await until("!!document.querySelector('#docRoot pre .copy-btn')");
    const fold =
      "document.querySelector('#docRoot pre.language-ts, #docRoot pre:has(code.language-ts)')";
    expect(
      await evaluate(
        `${fold}.classList.contains('folded') && ${fold}.clientHeight < ${fold}.scrollHeight`,
      ),
    ).toBe(true);
    expect(await evaluate("document.querySelector('#docRoot .fold-btn').dataset.more")).toBe("20");
    await page.click("#docRoot .fold-btn");
    expect(await evaluate(`${fold}.classList.contains('folded')`)).toBe(false);

    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.click("#docRoot pre:has(code.language-ts) .copy-btn");
    await until(
      "document.querySelector('#docRoot pre:has(code.language-ts) .copy-btn').dataset.state === 'copied'",
    );
    expect(await evaluate("navigator.clipboard.readText()")).toContain("const line50 = 50;");
  }, 30000);

  test("a diff shows more of its file above and below on request, until the file runs out", async () => {
    await page.goto(`${url}#artifacts/steps.md`);
    await until("!!document.querySelector('#docRoot .hunk .expand-btn')");
    const hunk = "document.querySelector('#docRoot .hunk')";
    const shown = `[${hunk}.dataset.from, ${hunk}.dataset.to].join('-')`;
    expect(await evaluate(shown)).toBe("19-21");

    await page.click("#docRoot .expand-btn[data-dir=up]");
    await until(`${shown} === '9-21'`);
    expect(await evaluate(`${hunk}.querySelector('.diff-line').textContent`)).toBe(
      " export const v9 = 9;",
    );
    expect(await evaluate(`!!${hunk}.querySelector('.diff-line .hljs-keyword')`)).toBe(true);

    await page.click("#docRoot .expand-btn[data-dir=up]");
    await until(`${shown} === '1-21'`);
    expect(await evaluate(`${hunk}.querySelector('.expand-btn[data-dir=up]').hidden`)).toBe(true);
    for (const expected of ["1-31", "1-40"]) {
      await page.click("#docRoot .expand-btn[data-dir=down]");
      await until(`${shown} === '${expected}'`);
    }
    expect(await evaluate(`${hunk}.querySelector('.expand-btn[data-dir=down]').hidden`)).toBe(true);
  }, 30000);

  test("a file path, a diff and the open artifact each open in the editor at their line", async () => {
    await page.goto(`${url}#artifacts/steps.md`);
    await until("!!document.querySelector('#docRoot code[data-path]')");
    opened.length = 0;
    await page.click("#docRoot code[data-path]");
    await until("!document.querySelector('#toast').hidden");
    await page.click("#docRoot pre[data-file] .open-btn");
    await page.click("#editBtn");
    const sample = join(cwd, "src", "sample.ts");
    for (let i = 0; i < 30 && opened.length < 3; i++) await Bun.sleep(100);
    expect(opened).toEqual([
      { file: sample, line: 5 },
      { file: sample, line: 19 },
      { file: join(runDir, "artifacts", "steps.md"), line: null },
    ]);
  }, 30000);

  test("SC11: Approve shows only on the waiting design.md, and a click sends one approve comment and hides it", async () => {
    const state = seedState(runDir, {
      design: {
        nodeRunId: "n1",
        nodeType: "agent",
        status: "running",
        startedAt: null,
        completedAt: null,
        artifacts: [],
      },
    });
    await putState(awaitingApprovalOf(state, "artifacts/design.md"));
    const typedBefore = typed.length;
    try {
      const approveHidden = "document.querySelector('#approveBtn').hidden";
      await page.goto(`${url}#artifacts/code.md`);
      await until("document.querySelector('#docPath').textContent === 'artifacts/code.md'");
      expect(await evaluate(approveHidden)).toBe(true);

      await page.goto(`${url}#artifacts/design.md`);
      await until(
        `document.querySelector('#docPath').textContent === 'artifacts/design.md' && !${approveHidden}`,
      );
      expect(await evaluate("document.querySelector('#docBadge').textContent")).toBe(
        "Waiting for your approval",
      );
      await page.click("#approveBtn");
      expect(await evaluate(approveHidden)).toBe(true);
      await until(
        "[...document.querySelectorAll('#threadsPanel .card .chip')].some((c) => c.textContent === 'Approved')",
      );
      expect(await evaluate(approveHidden)).toBe(true);
      const after = await storage.runs.readState("r1");
      expect(after?.blockers).toEqual([]);
      const typedNow = () => typed.slice(typedBefore);
      for (let i = 0; i < 50 && !typedNow().some((t) => t.includes("approved:")); i++)
        await Bun.sleep(100);
      expect(typedNow().filter((t) => t.includes("approved: finish the stage"))).toHaveLength(1);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC1: the browser tab is titled with the run's name, and marked with a dot while the run is blocked", async () => {
    const icon = "document.querySelector('#tabIcon').href";
    await putState(seedState(runDir, {}));
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.title === 'demo · yok'");
    const plain = await evaluate(icon);
    const blocker = {
      reason: "question" as const,
      since: "2026-01-01T00:01:00.000Z",
      details: { questions: [{ question: "Which store?", options: ["a", "b"] }] },
    };
    await putState({ ...seedState(runDir, {}), status: "blocked", blockers: [blocker] });
    await until("document.title === '● demo · yok'");
    expect(await evaluate(icon)).not.toBe(plain);
    await putState(seedState(runDir, {}));
    await until("document.title === 'demo · yok'");
    expect(await evaluate(icon)).toBe(plain);
  }, 30000);

  test("SC531: an unattended going run's page keeps Comment mode for team comments, with Delete and Replace off", async () => {
    const policies = {
      values: { interaction: false, learning: true },
      sources: { interaction: "cli" as const },
    };
    await putState({ ...seedState(runDir, {}), policies });
    try {
      await page.goto(`${url}#artifacts/design.md`);
      await until("!!document.querySelector('#docRoot')");
      expect(await evaluate("document.querySelector('#modeBtn').hidden")).toBe(false);
      await ensureCommentMode();
      await selectText(false, "Start small");
      await until(barShown);
      expect(
        await evaluate(
          "[...document.querySelectorAll('#selbar button')].map((b) => [b.dataset.kind, b.disabled])",
        ),
      ).toEqual([
        ["comment", false],
        ["delete", true],
        ["replace", true],
      ]);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC13: Send posts one comment at once, Control+Enter does the same, no batch appears, and stored anchors keep their lines", async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.querySelector('#docPath').textContent === 'artifacts/design.md'");
    await ensureCommentMode();
    await evaluate(`(() => {
      window.sawBatch = false;
      new MutationObserver(() => { if (document.querySelector('.batch')) window.sawBatch = true; })
        .observe(document.body, { childList: true, subtree: true });
      return true;
    })()`);

    await selectText(false, "Start small");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Say how small.");
    await page.click("#sendNowBtn");

    await selectText(false, "second sentence");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    await page.fill("#composerText", "Cut the second sentence.");
    await page.keyboard.press("Control+Enter");

    for (const text of ["Say how small.", "Cut the second sentence."])
      await until(`${cardWith(text)}?.querySelector('.status')?.textContent === 'With the agent'`);
    expect(await evaluate("window.sawBatch")).toBe(false);
    const stored = await storage.comments.list("r1");
    expect(
      stored
        .filter((c) => ["Say how small.", "Cut the second sentence."].includes(c.text))
        .map((c) => c.anchor !== undefined && "lines" in c.anchor && Array.isArray(c.anchor.lines)),
    ).toEqual([true, true]);
  }, 30000);

  test("SC15: at desktop width no block shows an L-number label and a card's location reads design.md · Approach with no line", async () => {
    const anchor = {
      quote: "A second sentence",
      before: "the page stays simple. ",
      after: " follows here.",
      lines: [7, 7],
      heading: "Approach",
    };
    const comment = {
      place: { artifact: "artifacts/design.md" },
      audience: "agent",
      kind: "comment",
      text: "Trim it.",
      anchor,
    };
    const posted = await fetch(`${url}/comments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comments: [comment] }),
    });
    expect(posted.status).toBe(201);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/design.md`);
    await until(`${cardWith("Trim it.")} !== undefined`);
    expect(
      await evaluate(
        "[...document.querySelectorAll('#docRoot [data-lines]')].map((b) => getComputedStyle(b, '::before').content).filter((c) => /L/.test(c))",
      ),
    ).toEqual([]);
    expect(await evaluate(`${cardWith("Trim it.")}.querySelector('.card-head').textContent`)).toBe(
      "design.md · Approach",
    );
  }, 30000);

  test("a failed Send leaves the comment under Not sent yet with the send error, and a failed Approve shows the button again", async () => {
    const state = seedState(runDir, {
      design: {
        nodeRunId: "n1",
        nodeType: "agent",
        status: "running",
        startedAt: null,
        completedAt: null,
        artifacts: [],
      },
    });
    await putState(awaitingApprovalOf(state, "artifacts/design.md"));
    const approveHidden = "document.querySelector('#approveBtn').hidden";
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`${url}#artifacts/design.md`);
      await until(
        `document.querySelector('#docPath').textContent === 'artifacts/design.md' && !${approveHidden}`,
      );
      await evaluate(`(() => {
        const real = window.fetch;
        window.fetch = (input, init) =>
          init?.method === 'POST' && String(input).endsWith('/comments')
            ? Promise.resolve(new Response('disk full', { status: 500 }))
            : real(input, init);
        return true;
      })()`);
      await ensureCommentMode();
      await selectText(false, "Start small");
      await until(barShown);
      await page.click("#selbar button[data-kind=comment]");
      await page.fill("#composerText", "Never sent.");
      await page.click("#sendNowBtn");

      await until(`!!${cardWith("Never sent.")}?.closest('.batch')`);
      expect(await evaluate("document.querySelector('.batch .group-label').textContent")).toBe(
        "Not sent yet · 1",
      );
      expect(
        await evaluate("document.querySelector('.batch > .send-error').textContent"),
      ).toContain("disk full");

      await page.click("#approveBtn");
      await until("!document.querySelector('#toast').hidden");
      expect(await evaluate("document.querySelector('#toast').textContent")).toContain("disk full");
      await until(`!${approveHidden}`);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC16: hovering the second bullet in comment mode marks that bullet, while the list and the other bullets stay transparent", async () => {
    await page.goto(`${url}#artifacts/list.md`);
    await until("document.querySelectorAll('#docRoot li').length === 3");
    await ensureCommentMode();
    await page.hover("#docRoot li:nth-child(2)");
    expect(
      await evaluate(
        "['ul', 'li:nth-child(1)', 'li:nth-child(2)', 'li:nth-child(3)'].map((s) => getComputedStyle(document.querySelector('#docRoot ' + s)).backgroundColor !== 'rgba(0, 0, 0, 0)')",
      ),
    ).toEqual([false, false, true, false]);
  }, 30000);
  const box = (n: number): string => `#docRoot li.task:nth-of-type(${n}) .task-box`;
  const awaiting = async (file: string): Promise<void> => {
    const state = seedState(runDir, {
      gate: {
        nodeRunId: "n1",
        nodeType: "agent",
        status: "running",
        startedAt: null,
        completedAt: null,
        artifacts: [],
      },
    });
    await putState(awaitingApprovalOf(state, `artifacts/${file}`));
  };
  const openFile = async (file: string): Promise<void> => {
    await page.goto(`${url}#artifacts/${file}`);
    await until(`document.querySelector('#docPath').textContent === 'artifacts/${file}'`);
    await until("!!document.querySelector('#docRoot .task-box')");
  };
  const batchLabel = "(document.querySelector('.batch .group-label')?.textContent ?? '')";

  test("SC40: a checklist's boxes can only be clicked while its file waits for approval", async () => {
    await openFile("factors.md");
    expect(await evaluate(`document.querySelector('${box(1)}').disabled`)).toBe(true);
    await awaiting("factors.md");
    try {
      await page.reload();
      await until("!document.querySelector('#approveBtn').hidden");
      await until(`!document.querySelector('${box(1)}').disabled`);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC41: each box changed from the file adds one draft, a box changed back removes it, and Send delivers them as one message", async () => {
    await awaiting("factors.md");
    try {
      await openFile("factors.md");
      await until(`!document.querySelector('${box(2)}').disabled`);
      await page.click(box(2));
      expect(await evaluate(`document.querySelector('${box(2)}').checked`)).toBe(false);
      await until(`${batchLabel} === 'Not sent yet · 1'`);
      expect(await evaluate(`!!${cardWith("Untick this")}`)).toBe(true);

      await page.click(box(2));
      await until("!document.querySelector('.batch')");
      expect(await evaluate(`document.querySelector('${box(2)}').checked`)).toBe(true);

      await page.click(box(2));
      await page.click(box(3));
      await until(`${batchLabel} === 'Not sent yet · 2'`);
      expect(await evaluate(`!!${cardWith("Tick this")}`)).toBe(true);
      const before = typed.length;
      await page.click("#sendBtn");
      await until("!document.querySelector('.batch')");
      for (let i = 0; i < 50 && typed.length === before; i++) await Bun.sleep(100);
      const message = typed.slice(before).join("\n");
      expect(message).toContain(
        'factors.md:4 on "F2 Threshold: decides the discount"\n  Untick this',
      );
      expect(message).toContain('factors.md:5 on "F3 Quantity: refuses a bad cart"\n  Tick this');
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("a checklist line in a comment card stays a disabled box while the file waits, and its words never drop the file's matching draft", async () => {
    await awaiting("factors.md");
    try {
      await openFile("factors.md");
      await until(`!document.querySelector('${box(2)}').disabled`);
      await page.click(box(2));
      await until(`${batchLabel} === 'Not sent yet · 1'`);
      await storage.users.importUser("u2", {
        name: "Bo",
        email: "",
        github: { id: 2, login: "bo" },
      });
      const { id: artifactId } = await storage.artifacts.ensureForPath(
        "r1",
        "artifacts/factors.md",
      );
      await storage.comments.add(
        "r1",
        [
          {
            artifactId,
            audience: "team",
            kind: "global",
            text: "- [ ] **F2 Threshold**: decides the discount",
          },
        ],
        { userId: "u2", runState: "running" },
      );
      const cardBox = "document.querySelector('#docRoot .inline-threads .task-box')";
      await until(`!!${cardBox}`);
      await page.click(box(3));
      await until(`!!${cardWith("Tick this")}`);
      expect(await evaluate(batchLabel)).toBe("Not sent yet · 2");
      expect(await evaluate(`${cardBox}.disabled`)).toBe(true);
      expect(await evaluate(`document.querySelector('${box(2)}').checked`)).toBe(false);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC42: Approve sends the waiting drafts with the approval, in one message with the approval last", async () => {
    await awaiting("scenarios.md");
    try {
      await openFile("scenarios.md");
      await until(`!document.querySelector('${box(1)}').disabled`);
      await page.click(box(1));
      await until(`${batchLabel} === 'Not sent yet · 1'`);
      const before = typed.length;
      await page.click("#approveBtn");
      await until("!document.querySelector('.batch')");
      for (let i = 0; i < 50 && !typed.slice(before).some((t) => t.includes("approved:")); i++)
        await Bun.sleep(100);
      const message = typed.slice(before).find((t) => t.includes("approved:")) ?? "";
      expect(message).toContain('scenarios.md:3 on "F1 Coupon: changes the total"\n  Untick this');
      expect(message.indexOf("Untick this")).toBeLessThan(message.indexOf("approved:"));
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);
  test("the file list groups files under the stage that delivered them, with folders, the rest after a divider, and a bare link opens the first stage's file", async () => {
    const delivered = (...paths: readonly string[]) => ({
      nodeRunId: "n",
      nodeType: "agent" as const,
      status: "completed" as const,
      startedAt: null,
      completedAt: null,
      artifacts: paths.map((path) => ({ type: "file", name: path, path })),
    });
    writeFileSync(
      join(runDir, "workflow.yaml"),
      [
        "name: w",
        "nodes:",
        "  - { id: design, type: agent, stage: design, input: {} }",
        "  - { id: plan, type: agent, stage: planning, dependsOn: [design], input: {} }",
        "  - { id: review, type: agent, stage: code-review, dependsOn: [plan], input: {} }",
        "",
      ].join("\n"),
    );
    mkdirSync(join(runDir, "artifacts", "ux"));
    writeFileSync(join(runDir, "artifacts", "ux", "flow.md"), "# Flow\n");
    mkdirSync(join(runDir, "artifacts", "notes"));
    writeFileSync(join(runDir, "artifacts", "notes", "todo.md"), "# Todo\n");
    const state = seedState(runDir, {
      design: delivered("artifacts/design.md"),
      plan: delivered("artifacts/outline.md", "artifacts/code.md"),
      review: delivered("artifacts/mock.html", "artifacts/ux/flow.md"),
    });
    await putState(state);
    try {
      await page.goto(`${url}#artifacts/design.md`);
      await until(
        "document.querySelectorAll('#fileList .stage').length === 3 && document.querySelectorAll('#fileList .folder').length === 2",
      );
      const tree = await evaluate(
        "(function walk(ul) { return [...ul.children].map((li) => { if (li.classList.contains('divider')) return '---'; const label = li.querySelector(':scope > .stage, :scope > .folder'); return label ? [label.textContent, walk(li.querySelector(':scope > ul'))] : li.querySelector('.name').textContent; }); })(document.querySelector('#fileList'))",
      );
      expect(tree).toEqual([
        ["design", ["design.md"]],
        ["planning", ["code.md", "outline.md"]],
        ["code-review", ["mock.html", ["ux/", ["flow.md"]]]],
        "---",
        "factors.md",
        "list.md",
        "module.html",
        "module.js",
        "module.json",
        "scenarios.md",
        "steps.md",
        ["notes/", ["todo.md"]],
      ]);
      expect(await evaluate("document.querySelectorAll('#fileList .draft-dot').length")).toBe(0);

      await page.goto(url);
      await until(
        "document.querySelector('#fileList [aria-current=\"true\"] .name')?.textContent === 'design.md'",
      );
    } finally {
      rmSync(join(runDir, "workflow.yaml"), { force: true });
      await storeRun(storage, run);
      rmSync(join(runDir, "artifacts", "ux"), { recursive: true, force: true });
      rmSync(join(runDir, "artifacts", "notes"), { recursive: true, force: true });
    }
  }, 30000);
});

// The runs page reads the run list from /stream, so this suite seeds the runs and the users
// and drives that page.
describe("asking after the run in a browser", () => {
  const ANSWER = "One file per run keeps the page simple.";
  // each headless call a question made: the agent type asked and its message
  const asked: { agent: string; prompt: string }[] = [];
  // while true, a headless call waits, as an agent at work would
  let holdAnswer = false;
  let home: string;
  let cwd: string;
  let origin: string;
  let stop: () => void;
  let storage: IStorage;
  let fake: ReturnType<typeof fakeHost>;

  const seedFinished = async (id: string, name: string, agent: "claude" | "codex") => {
    const runDir = join(cwd, ".yok", name);
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    writeFileSync(join(runDir, "artifacts", "design.md"), DESIGN);
    const run: WorkflowRun = {
      id,
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent, sessionId: "s1" }],
      name,
      terminal: "s1",
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const state: State = {
      ...seedState(runDir, {}),
      runId: id,
      runName: name,
      status: "completed",
    };
    await seedRun(storage, run, state);
  };

  beforeAll(async () => {
    home = tempDir();
    storage = openStorage(home);
    cwd = tempDir();
    execFileSync("git", ["init", "-q"], { cwd });
    await seedFinished("r-asked", "asked", "claude");
    await seedFinished("r-codex", "codex-run", "codex");
    // the runs' own sessions are gone
    fake = fakeHost(EMPTY_BOX, false);
    const answers = [{ id: "c1", status: "answered", text: ANSWER }];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: viewerRoutes({
        providerFor: (agent) =>
          claudeOver(fake.host, async (request) => {
            asked.push({ agent, prompt: request.prompt });
            while (holdAnswer) await Bun.sleep(20);
            return { ok: true, sessionId: "s-q", output: JSON.stringify({ answers }) };
          }),
        host: fake.host,
        home,
        sessions: memorySessionStore(),
        log: noopLogger,
        now: () => new Date(),
        storage,
        stopping: new AbortController().signal,
        openInEditor: () => ({ ok: true, value: null }),
      }).fetch,
    });
    origin = `http://localhost:${server.port}`;
    stop = () => server.stop(true);
  });

  afterAll(async () => {
    holdAnswer = false;
    stopDeliveries();
    stop();
    await storage.close();
  });

  const openComposer = async (runName: string) => {
    const runId = runName === "asked" ? "r-asked" : "r-codex";
    await page.goto(`${origin}/runs/${runId}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    await ensureCommentMode();
    await selectText(false, "one file per run");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
  };

  test("SC9516: after a Claude run ends, a person asks on an artifact, a headless call takes the question with no terminal opened, and its answer appears under the question", async () => {
    holdAnswer = true;
    await openComposer("asked");
    await page.fill("#composerText", "Why one file per run?");
    await page.click("#sendNowBtn");
    const card = cardWith("Why one file per run?");
    await until(`${card}?.querySelector('.status').textContent === 'With the agent'`);

    expect(asked.map((call) => call.agent)).toEqual(["claude"]);
    expect(asked[0]?.prompt).toContain("Why one file per run?");
    expect([fake.created, fake.typed]).toEqual([[], []]);

    holdAnswer = false;
    await until(
      `${card}.textContent.includes('${ANSWER}') && ${card}.querySelector('.status').textContent === 'Answered'`,
      3500,
    );
  }, 60000);

  test("SC9517: a finished Codex run's page leaves the composer's Agent option on and picked, and a question sent there is asked of Codex and answered", async () => {
    await openComposer("codex-run");
    expect(await evaluate("document.querySelector('#composerAgentOff').hidden")).toBe(true);
    const toAgent = page.locator("#composerAudience").getByRole("radio", { name: "Agent" });
    expect(await toAgent.isEnabled()).toBe(true);
    expect(await toAgent.isChecked()).toBe(true);

    await page.fill("#composerText", "And on Codex?");
    await page.click("#sendNowBtn");
    const card = cardWith("And on Codex?");
    await until(
      `${card}?.textContent.includes('${ANSWER}') && ${card}.querySelector('.status').textContent === 'Answered'`,
      3500,
    );
    expect(asked.at(-1)).toMatchObject({ agent: "codex" });
    expect(asked.at(-1)?.prompt).toContain("And on Codex?");
  }, 60000);
});

describe("runs page in a browser", () => {
  let viewer: Readonly<{ origin: string; stop: () => Promise<void> }>;
  const storage: IStorage = memoryStorage();
  let blockedRun: Readonly<{ run: WorkflowRun; state: State }>;

  beforeAll(async () => {
    const cwd = tempDir();
    const ritesh = await seedUser(storage, {
      name: "ritesh-gh",
      email: "ritesh@example.com",
      github: { id: 8675309, login: "ritesh-gh" },
    });
    const asha = await seedUser(storage, {
      name: "Asha",
      email: "asha@example.com",
      github: { id: 42, login: "asha-gh" },
    });
    const base = {
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [],
      name: null,
      terminal: null,
      config: null,
      tiers: null,
    };
    const owners = [
      ["r-1", ritesh],
      ["r-2", asha],
      ["r-3", ritesh],
      ["r-4", undefined],
    ] as const;
    for (const [n, [id, user]] of owners.entries()) {
      const createdAt = `2026-10-29T10:0${n}:00.000Z`;
      // ritesh-gh's runs are named with no run folder, so they read missing and land in the Recent table.
      const name = user === ritesh ? id : null;
      await seedRun(storage, {
        ...base,
        id,
        name,
        createdAt,
        ...(user === undefined ? {} : { user }),
      });
    }
    const runDir = join(cwd, ".yok", "stuck");
    mkdirSync(runDir, { recursive: true });
    const blocker = {
      reason: "question" as const,
      node: "planning",
      since: "2026-10-29T10:06:00.000Z",
      details: { questions: [{ question: "Which store for Asha?", options: ["a", "b"] }] },
    };
    const stuck = {
      ...seedState(runDir, {}),
      runName: "stuck",
      status: "blocked" as const,
      blockers: [blocker],
    };
    blockedRun = {
      run: {
        ...base,
        id: "r-5",
        name: "stuck",
        terminal: "s1",
        user: asha,
        createdAt: "2026-10-29T10:05:00.000Z",
      },
      state: stuck,
    };
    await seedRun(storage, blockedRun.run, blockedRun.state);
    const { host } = fakeHost(EMPTY_BOX);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: viewerRoutes({
        providerFor: () => claudeOver(host),
        host,
        home: QUESTION_HOME,
        log: noopLogger,
        now: () => new Date(),
        storage,
        sessions: memorySessionStore(),
        stopping: new AbortController().signal,
        openInEditor: () => ({ ok: true, value: null }),
      }).fetch,
    });
    viewer = { origin: `http://localhost:${server.port}`, stop: () => server.stop(true) };
  });

  afterAll(() => viewer.stop());

  const allCount = "document.querySelector('#tabs .tab .n').textContent";
  const shownIds =
    "[...document.querySelectorAll('#list .item a.open')].map((a) => a.getAttribute('href').split('/').pop())";
  const byCells =
    "[...document.querySelectorAll('#list .row.item .owner')].map((s) => s.textContent)";
  const bannerShown =
    "[...document.querySelectorAll('#list .banner')].map((b) => b.textContent.includes('Which store for Asha?'))";

  test("SC126 (SC41): picking ritesh-gh in Started by, or searching ritesh@, narrows All to ritesh-gh's 2 runs, and Asha's blocked run keeps its banner", async () => {
    await page.goto(viewer.origin);
    await until("document.querySelectorAll('#who option').length === 3");
    expect(
      await evaluate("[...document.querySelectorAll('#who option')].map((o) => o.textContent)"),
    ).toEqual(["Anyone", "Asha (asha-gh)", "ritesh-gh (ritesh-gh)"]);

    await page.selectOption("#who", { label: "ritesh-gh (ritesh-gh)" });
    await until(`${allCount} === "2"`);
    expect(await evaluate(shownIds)).toEqual(["r-3", "r-1"]);
    expect(await evaluate(byCells)).toEqual(["ritesh-gh (ritesh-gh)", "ritesh-gh (ritesh-gh)"]);
    expect(await evaluate(bannerShown)).toEqual([true]);

    await page.selectOption("#who", { label: "Anyone" });
    await until(`${allCount} === "5"`);
    await page.fill("#search", "ritesh@");
    await until(`${allCount} === "2"`);
    expect(await evaluate(shownIds)).toEqual(["r-3", "r-1"]);
    expect(await evaluate(byCells)).toEqual(["ritesh-gh (ritesh-gh)", "ritesh-gh (ritesh-gh)"]);
    expect(await evaluate(bannerShown)).toEqual([true]);
  }, 60000);

  test("SC317: a run waiting for approval of artifacts/design.md shows its banner and card as approve design.md", async () => {
    const blocker = {
      reason: "approval" as const,
      node: "design",
      since: "2026-10-29T10:06:00.000Z",
      details: { nodeRunId: "nr-design", file: "artifacts/design.md" },
    };
    await storeRun(storage, blockedRun.run, { ...blockedRun.state, blockers: [blocker] });
    try {
      await page.goto(viewer.origin);
      await until("document.querySelectorAll('#list .banner').length === 1");
      expect(await evaluate("document.querySelector('#list .banner').textContent")).toContain(
        "needs you — approve design.md · in design",
      );
      expect(await evaluate("document.querySelector('#list .blocker').textContent")).toBe(
        "approve design.md · in design",
      );
    } finally {
      await storeRun(storage, blockedRun.run, blockedRun.state);
    }
  }, 60000);

  test("the header stays at the top and the version footer at the bottom of the window on a long page at its top and at its end, and on a page too short to scroll", async () => {
    const edges =
      "(() => ({ header: document.querySelector('header.bar').getBoundingClientRect().top, footer: Math.round(document.querySelector('footer.foot').getBoundingClientRect().bottom), height: innerHeight }))()";
    await page.setViewportSize({ width: 393, height: 300 });
    await page.goto(viewer.origin);
    await until(`${allCount} === "5"`);
    expect(await evaluate("document.documentElement.scrollHeight > innerHeight + 100")).toBe(true);
    expect(await evaluate(edges)).toEqual({ header: 0, footer: 300, height: 300 });
    await evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
    expect(await evaluate(edges)).toEqual({ header: 0, footer: 300, height: 300 });

    await page.setViewportSize({ width: 1280, height: 2000 });
    expect(await evaluate(edges)).toEqual({ header: 0, footer: 2000, height: 2000 });
  }, 60000);

  test("focusing the search box or a status tab after scrolling down the list leaves the page where it was", async () => {
    await page.setViewportSize({ width: 393, height: 420 });
    await page.goto(viewer.origin);
    await until(`${allCount} === "5"`);
    await evaluate("window.scrollTo(0, 200)");
    expect(await evaluate("scrollY")).toBe(200);
    await page.keyboard.press("/");
    expect(await evaluate("[document.activeElement.id, scrollY]")).toEqual(["search", 200]);
    await evaluate("document.querySelector('#tabs .tab').focus()");
    expect(await evaluate("scrollY")).toBe(200);
  }, 60000);

  test.each([
    [1280, 240],
    [393, 420],
  ])(
    "at %ix%i, Tab and Shift+Tab through the runs list never leave the focused link under the pinned header or footer",
    async (width, height) => {
      // Each stop reads null outside the list, "ok" when the focused element is clear of both bars, else its text.
      const stop =
        "(() => { const el = document.activeElement; if (!document.querySelector('#list').contains(el)) return null; const r = el.getBoundingClientRect(); const clear = r.top >= document.querySelector('.top').getBoundingClientRect().bottom - 1 && r.bottom <= document.querySelector('footer.foot').getBoundingClientRect().top + 1; return clear ? 'ok' : el.textContent.trim().slice(0, 40); })()";
      await page.setViewportSize({ width, height });
      await page.goto(viewer.origin);
      await until(`${allCount} === "5"`);
      expect(await evaluate("document.documentElement.scrollHeight > innerHeight + 100")).toBe(
        true,
      );
      const stops: unknown[] = [];
      for (const key of [...Array(30).fill("Tab"), ...Array(30).fill("Shift+Tab")]) {
        await page.keyboard.press(key);
        stops.push(await evaluate(stop));
      }
      expect(stops.filter((s) => s === "ok").length).toBeGreaterThan(5);
      expect(stops.filter((s) => s !== null && s !== "ok")).toEqual([]);
    },
    60000,
  );

  test("a starter's name that is one long word wraps inside its card on a phone, so the page never scrolls sideways", async () => {
    const rename = (name: string) =>
      storage.users.saveGitHubUser({
        id: 42,
        login: "asha-gh",
        name,
        email: "asha@example.com",
        token: "gho_x",
      });
    const long = "A".repeat(80);
    await rename(long);
    try {
      await page.setViewportSize({ width: 393, height: 852 });
      await page.goto(viewer.origin);
      await until(
        `[...document.querySelectorAll('.card .owner')].some((s) => s.textContent.startsWith(${JSON.stringify(long)}))`,
      );
      expect(
        await evaluate(
          "document.documentElement.scrollWidth - document.documentElement.clientWidth",
        ),
      ).toBe(0);
    } finally {
      await rename("Asha");
    }
  }, 60000);
});

describe("terminal tab in a browser", () => {
  const pane = "term-e2e";
  const socket = `yok-test-${randomUUID()}`;
  let serve: (() => void) | null = null;
  let stop: () => Promise<void> = async () => {};
  let url: string;
  let upgrades = 0;

  const tmux = (...args: string[]) =>
    spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  const clientCount = (): number =>
    tmux("list-clients", "-t", `=${pane}:`, "-F", "#{client_name}")
      .stdout.split("\n")
      .filter((line) => line !== "").length;
  const windowWidth = (): number =>
    Number(tmux("display", "-p", "-t", `=${pane}:`, "#{window_width}").stdout.trim());
  const waitFor = async (check: () => boolean, ms = 10_000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await Bun.sleep(100);
    }
  };

  const screen = `(() => {
    const b = window.yokTerminal?.buffer.active;
    if (!b) return "";
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) ?? "").join("\\n");
  })()`;
  const stateText = "document.querySelector('#termStateText').textContent";
  const stateHidden = "document.querySelector('#termState').hidden";

  const openTerminal = async (): Promise<void> => {
    await page.goto(url);
    await until("!document.querySelector('#tabTerminal').hidden", 10_000);
    await page.click("#tabTerminal");
    await until(`${screen}.includes("pane-ready") && ${stateHidden}`, 20_000);
    await waitFor(() => clientCount() === 1);
  };

  beforeAll(async () => {
    const home = tempDir();
    const cwd = tempDir();
    mkdirSync(join(cwd, ".yok", "demo", "artifacts"), { recursive: true });
    writeFileSync(join(cwd, ".yok", "demo", "artifacts", "design.md"), DESIGN);
    const env = spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      YOK_HOME: home,
      YOK_TMUX_SOCKET: socket,
    });
    const host = yokTerminalHost();
    env.mockRestore();
    const created = await host.create({
      name: pane,
      cwd,
      argv: ["sh", "-c", "echo pane-ready; exec sh"],
      env: { PS1: "$ " },
    });
    if (!created.ok) throw new Error(created.error);
    const storage = memoryStorage();
    await seedRun(storage, {
      id: "r1",
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name: "demo",
      terminal: pane,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const app = new Hono()
      .use("/api/runs/*", async (_c, next) => {
        upgrades++;
        await next();
      })
      .route(
        "/api/runs",
        terminalRoutes({ storage, host, log: noopLogger, stopping: new AbortController().signal }),
      )
      .route(
        "/",
        viewerRoutes({
          providerFor: () => claudeOver(host),
          host,
          home: QUESTION_HOME,
          log: noopLogger,
          now: () => new Date(),
          storage,
          sessions: memorySessionStore(),
          stopping: new AbortController().signal,
          openInEditor: () => ({ ok: true, value: null }),
        }),
      );
    let port = 0;
    serve = () => {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port,
        idleTimeout: 0,
        fetch: app.fetch,
        websocket,
      });
      port = server.port as number;
      stop = () => server.stop(true);
    };
    serve();
    url = `http://localhost:${port}/runs/r1`;
  }, 30000);

  afterAll(async () => {
    stopDeliveries();
    await stop();
    tmux("kill-server");
  });

  test("SC13: the Terminal tab opens the live session's screen", async () => {
    await openTerminal();

    expect(await evaluate("document.querySelector('#tabTerminal').hidden")).toBe(false);
    expect(await evaluate(`${screen}.includes("pane-ready")`)).toBe(true);
    expect(await evaluate(stateHidden)).toBe(true);
    expect(
      await evaluate(
        "[...document.styleSheets].some((s) => s.href?.endsWith('xterm.css') && s.cssRules.length > 0)",
      ),
    ).toBe(true);
  }, 60000);

  test("SC13: two clicks while xterm.js loads open one terminal", async () => {
    await page.goto(url);
    await until("!document.querySelector('#tabTerminal').hidden", 10_000);

    await evaluate(
      "(() => { const tab = document.querySelector('#tabTerminal'); tab.click(); tab.click(); return true; })()",
    );
    await until(`${screen}.includes("pane-ready") && ${stateHidden}`, 20_000);
    await waitFor(() => clientCount() === 1);

    expect(await evaluate("document.querySelectorAll('#termHost .xterm').length")).toBe(1);
  }, 60000);

  const couldNotLoad = `${stateText}.startsWith("Could not load the terminal")`;
  const addonUrl =
    "https://cdn.jsdelivr.net/npm/@xterm/addon-unicode11@0.9.0/lib/addon-unicode11.js";

  test("SC13: a CDN file that is not the pinned one is refused", async () => {
    await page.route(addonUrl, (route) => route.fulfill({ body: JSON.stringify("tampered") }));
    try {
      await page.goto(url);
      await until("!document.querySelector('#tabTerminal').hidden", 10_000);
      await page.click("#tabTerminal");

      await until(couldNotLoad, 20_000);
    } finally {
      await page.unroute(addonUrl);
    }
  }, 60000);

  test("SC13: when the CDN cannot be reached it says so, and opening the tab again retries", async () => {
    await page.route(addonUrl, (route) => route.abort());
    try {
      await page.goto(url);
      await until("!document.querySelector('#tabTerminal').hidden", 10_000);
      await page.click("#tabTerminal");
      await until(couldNotLoad, 20_000);
    } finally {
      await page.unroute(addonUrl);
    }

    await page.click("#tabTerminal");

    await until(`${screen}.includes("pane-ready") && ${stateHidden}`, 20_000);
    await waitFor(() => clientCount() === 1);
  }, 60000);

  test("SC13: when xterm's stylesheet cannot be loaded it says so and opens no terminal", async () => {
    const cssUrl = "https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0/css/xterm.css";
    await page.route(cssUrl, (route) => route.abort());
    try {
      await page.goto(url);
      await until("!document.querySelector('#tabTerminal').hidden", 10_000);
      await page.click("#tabTerminal");

      await until(couldNotLoad, 20_000);
      expect(await evaluate("document.querySelectorAll('#termHost .xterm').length")).toBe(0);
    } finally {
      await page.unroute(cssUrl);
    }
  }, 60000);

  test("SC20: a hyperlink whose text hides its address opens only after the address is confirmed", async () => {
    await openTerminal();
    // A program in the pane prints the link, as an agent's command would.
    tmux(
      "send-keys",
      "-t",
      `=${pane}:`,
      "-l",
      "printf '\\e]8;;https://evil.example/\\agithub.com\\e]8;;\\a\\n'",
    );
    tmux("send-keys", "-t", `=${pane}:`, "Enter");
    await until(`${screen}.split("\\n").includes("github.com")`, 10_000);
    const at = (await evaluate(`(() => {
      const row = ${screen}.split("\\n").indexOf("github.com");
      const r = document.querySelector('#termHost .xterm-screen').getBoundingClientRect();
      return { x: Math.round(r.left + 2.5 * (r.width / window.yokTerminal.cols)), y: Math.round(r.top + (row + 0.5) * (r.height / window.yokTerminal.rows)) };
    })()`)) as { x: number; y: number };
    const clickLink = async (): Promise<void> => {
      // Move in from another row: xterm looks for a link only when the mouse enters a new cell.
      await page.mouse.move(at.x, at.y + 60);
      await page.mouse.move(at.x, at.y);
      await Bun.sleep(200);
      await page.mouse.down();
      await page.mouse.up();
    };
    const stub = (answer: boolean): Promise<unknown> =>
      evaluate(`(() => {
        window.asked = []; window.opened = [];
        window.confirm = (text) => { window.asked.push(text); return ${answer}; };
        window.open = (uri) => { window.opened.push(uri); return null; };
        return true;
      })()`);

    await stub(false);
    await clickLink();
    await until("window.asked.length + window.opened.length > 0");
    expect(await evaluate("window.opened")).toEqual([]);
    expect(await evaluate("window.asked[0]")).toContain("https://evil.example/");

    await stub(true);
    await clickLink();
    await until("window.opened.length === 1");
    expect(await evaluate("window.opened")).toEqual(["https://evil.example/"]);
  }, 60000);

  test("SC20: a program in the pane can copy to the browser's clipboard but not read it", async () => {
    await openTerminal();
    await evaluate(`(() => {
      window.copied = [];
      Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "secret-clip", writeText: async (text) => { window.copied.push(text); } } });
      window.sentFrames = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) { window.sentFrames.push(String(data)); return send.call(this, data); };
      window.yokTerminal.write("\\x1b]52;c;?\\x07");
      window.yokTerminal.write("\\x1b]52;c;${btoa("copied-out")}\\x07");
      return true;
    })()`);
    await Bun.sleep(500);

    const sent = (await evaluate("window.sentFrames.join('\\n')")) as string;
    expect(sent).not.toContain(btoa("secret-clip"));
    expect(await evaluate("window.copied")).toEqual(["copied-out"]);
  }, 60000);

  // tmux leaves the selection field of its OSC 52 empty, as a mouse-drag copy does.
  test("SC20: a tmux copy reaches the browser's clipboard", async () => {
    await openTerminal();
    await evaluate(`(() => {
      window.copied = [];
      Object.defineProperty(navigator, "clipboard", { value: { readText: async () => "", writeText: async (text) => { window.copied.push(text); } } });
      return true;
    })()`);
    const client = tmux("list-clients", "-t", `=${pane}:`, "-F", "#{client_name}").stdout.trim();

    tmux("set-buffer", "-w", "-t", client, "copied-by-tmux");

    await until(`window.copied.includes("copied-by-tmux")`);
  }, 60000);

  // The fitted terminal must fit the window both ways: a row or column too many hides Claude's
  // mode line or scrolls the page sideways.
  test.each([
    ["1280", "800"],
    ["900", "700"],
    ["600", "700"],
  ])(
    "SC15: at %sx%s the fitted terminal stays inside the window",
    async (width, height) => {
      await page.setViewportSize({ width: Number(width), height: Number(height) });
      await openTerminal();
      const deadline = Date.now() + 10_000;
      while ((await evaluate("window.yokTerminal.cols")) !== windowWidth()) {
        if (Date.now() > deadline) throw new Error("tmux never matched the terminal's width");
        await Bun.sleep(100);
      }

      const fit = (await evaluate(`(() => {
        const s = document.querySelector('#termHost .xterm-screen').getBoundingClientRect();
        const d = document.documentElement;
        return { bottom: s.bottom, right: s.right, tall: d.scrollHeight - innerHeight, wide: d.scrollWidth - d.clientWidth };
      })()`)) as { bottom: number; right: number; tall: number; wide: number };
      expect(fit.bottom).toBeLessThanOrEqual(Number(height));
      expect(fit.right).toBeLessThanOrEqual(Number(width));
      expect(fit.tall).toBeLessThanOrEqual(0);
      expect(fit.wide).toBe(0);
    },
    60000,
  );

  test("SC14: keys typed in the terminal reach the session", async () => {
    await openTerminal();

    await page.keyboard.type("echo typed-$((40+2))");
    await page.keyboard.press("Enter");

    await waitFor(() =>
      tmux("capture-pane", "-p", "-t", `=${pane}:`).stdout.split("\n").includes("typed-42"),
    );
    await until(`${screen}.split("\\n").includes("typed-42")`);
  }, 60000);

  test("SC15: the terminal follows the window's size", async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openTerminal();
    const sameWidth = async (): Promise<number> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const cols = await evaluate("window.yokTerminal.cols");
        if (cols === windowWidth()) return cols as number;
        await Bun.sleep(100);
      }
      throw new Error("tmux never matched the terminal's width");
    };
    const wide = await sameWidth();

    await page.setViewportSize({ width: 900, height: 700 });
    await until(`window.yokTerminal.cols < ${wide}`);
    const narrow = await sameWidth();

    expect(narrow).toBeLessThan(wide);
  }, 60000);

  test("SC16: Ctrl-\\ detaches to a Reattach button, and Reattach comes back", async () => {
    await openTerminal();

    await page.keyboard.press("Control+\\");
    await until(`${stateText} === "Detached from the run's session."`);
    expect(await evaluate("!document.querySelector('#reattachBtn').hidden")).toBe(true);
    const seen: number[] = [];
    for (let i = 0; i < 30; i++) {
      seen.push(clientCount());
      await Bun.sleep(100);
    }
    expect(Math.max(...seen)).toBe(0);

    await page.click("#reattachBtn");
    await until(stateHidden);
    await waitFor(() => clientCount() === 1);
  }, 60000);

  test("SC17: a dropped connection reconnects by itself", async () => {
    await openTerminal();

    await stop();
    await until(`${stateText}.startsWith("Connection lost. Reconnecting")`);
    serve?.();

    await until(stateHidden, 15_000);
    await waitFor(() => clientCount() === 1);
  }, 60000);

  // Last: it ends the session the other tests attach to.
  test("SC18: a session that ends shows the attach wording, with no reconnect loop, and the tab hides", async () => {
    await openTerminal();

    tmux("kill-session", "-t", `=${pane}`);
    await until(`${stateText} === "Detached from the run's session."`);
    await page.click("#reattachBtn");
    await until(
      `${stateText} === "Run demo has no running session. Resume it with: yok resume demo"`,
    );
    const before = upgrades;
    await Bun.sleep(3000);

    expect(upgrades).toBe(before);
    await until("document.querySelector('#pillText').textContent === 'Agent not running'", 10_000);
    expect(await evaluate("document.querySelector('#tabTerminal').hidden")).toBe(true);
  }, 60000);
});

describe("resume and retry buttons in a browser", () => {
  let runDir: string;
  const storage = memoryStorage();
  let run: WorkflowRun;
  let viewer: Readonly<{ stop: () => Promise<void> }>;
  let url: string;
  // what the pane reports; the page's stream reads it once a second
  let alive = false;
  // the stub's next answers, in order, and every request it saw
  let answers: (() => Response | Promise<Response>)[] = [];
  const posted: { path: string; body: unknown }[] = [];

  beforeAll(async () => {
    const cwd = tempDir();
    execFileSync("git", ["init", "-q"], { cwd });
    runDir = join(cwd, ".yok", "demo");
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    run = {
      id: "r1",
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name: "demo",
      terminal: "s1",
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await seedRun(storage, run);
    const fake = fakeHost(EMPTY_BOX).host;
    const host = { ...fake, find: () => ({ ...fakePane("s1"), isAlive: async () => alive }) };
    // The routes phase 1's tests cover; here only what the page does with their answers.
    const stub = new Hono().post("/api/runs/:action", async (c) => {
      posted.push({ path: c.req.path, body: await c.req.json() });
      const answer = answers.shift();
      return answer === undefined
        ? c.json({ error: { code: "conflict", message: "none" } }, 409)
        : answer();
    });
    const views = viewerRoutes({
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      log: noopLogger,
      now: () => new Date(),
      storage,
      sessions: memorySessionStore(),
      openInEditor: () => ({ ok: true, value: null }),
      stopping: new AbortController().signal,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (request) =>
        request.method === "POST" && new URL(request.url).pathname.startsWith("/api/runs/")
          ? stub.fetch(request)
          : views.fetch(request),
    });
    viewer = { stop: () => server.stop(true) };
    url = `http://localhost:${server.port}/runs/r1`;
  });

  beforeEach(() => {
    stopDeliveries();
    alive = false;
    answers = [];
    posted.length = 0;
  });

  afterAll(async () => {
    stopDeliveries();
    await viewer.stop();
  });

  // The server keeps a finished run's files, so a status another test wrote would stay.
  const seedStatus = async (status: State["status"]): Promise<void> => {
    await storeRun(storage, run, { ...seedState(runDir, {}), status });
    forgetFinishedRun(runDir);
  };

  const open = async (): Promise<void> => {
    await page.goto(url);
    await until("document.querySelector('#pillText').textContent !== 'Agent starting'", 10_000);
  };

  const hidden = (id: string) => evaluate(`document.querySelector('#${id}').hidden`);

  test.each([
    ["failed", false, { resume: true, retry: true }],
    ["blocked", false, { resume: true, retry: false }],
    ["completed", false, { resume: false, retry: false }],
    ["failed", true, { resume: false, retry: false }],
  ] as const)(
    "SC7115: a %s run whose agent is running=%p shows Resume and Retry as %o",
    async (status, running, shown) => {
      await seedStatus(status);
      alive = running;

      await open();
      await until(`!!document.querySelector('#runSummary').textContent`);

      expect({ resume: !(await hidden("resumeBtn")), retry: !(await hidden("retryBtn")) }).toEqual(
        shown,
      );
    },
    30000,
  );

  test("SC1: a blocked run whose agent has died shows as gone and keeps the tab's dot", async () => {
    const blocker = {
      reason: "question" as const,
      since: "2026-01-01T00:01:00.000Z",
      details: { questions: [{ question: "Which store?", options: ["a", "b"] }] },
    };
    await storeRun(storage, run, {
      ...seedState(runDir, {}),
      status: "blocked",
      blockers: [blocker],
    });
    forgetFinishedRun(runDir);

    await open();

    await until("document.title === '● demo · yok'");
  }, 30000);

  test("SC7116: Retry reads Retrying… with both buttons disabled while the request runs, then toasts and hands over to the running agent", async () => {
    await seedStatus("failed");
    const held = Promise.withResolvers<void>();
    answers = [
      async () => {
        await held.promise;
        return Response.json({ run: { id: "r1" }, attach: [], view: url });
      },
    ];
    await open();
    await until("!document.querySelector('#retryBtn').hidden");

    await page.click("#retryBtn");
    await until("document.querySelector('#retryBtn').textContent === 'Retrying…'");

    expect(await evaluate("document.querySelector('#retryBtn').disabled")).toBe(true);
    expect(await evaluate("document.querySelector('#resumeBtn').disabled")).toBe(true);
    expect(posted).toEqual([{ path: "/api/runs/retry", body: { run: { id: "r1" } } }]);

    held.resolve();
    await until(
      "document.querySelector('#toast').textContent === 'Run retried; the agent is starting'",
    );
    alive = true;
    await until("!document.querySelector('#tabTerminal').hidden", 10_000);
    expect(await hidden("retryBtn")).toBe(true);
    expect(await hidden("resumeBtn")).toBe(true);
  }, 30000);

  test("SC7117: a resume the doctor refuses keeps the message and the failing check with its fix on the page", async () => {
    await seedStatus("blocked");
    const report = {
      results: [
        {
          name: "LINEAR_API_KEY",
          status: "fail",
          optional: false,
          detail: "not set",
          fix: ["add it to .env"],
        },
      ],
      failed: ["LINEAR_API_KEY"],
      warned: [],
    };
    answers = [
      () =>
        Response.json(
          { error: { code: "bad-request", message: "BLOCKED LINEAR_API_KEY", details: report } },
          { status: 400 },
        ),
    ];
    await open();
    await until("!document.querySelector('#resumeBtn').hidden");

    await page.click("#resumeBtn");
    await until("!document.querySelector('#relaunchError').hidden");
    await Bun.sleep(4000);

    expect(await hidden("relaunchError")).toBe(false);
    expect(await evaluate("document.querySelector('#relaunchErrorText').textContent")).toBe(
      "BLOCKED LINEAR_API_KEY\nLINEAR_API_KEY: not set\n  fix: add it to .env",
    );
    expect(await hidden("answeredBtn")).toBe(true);
    expect(await evaluate("document.querySelector('#resumeBtn').disabled")).toBe(false);
  }, 30000);

  test("SC7118: a retry refused for a step waiting on an answer offers Retry as answered, which sends answered: true", async () => {
    await seedStatus("failed");
    const needsInput =
      "two failed needing a person's answer: Which database?\nOnce a person has dealt with it, retry with --answered";
    answers = [
      () => Response.json({ error: { code: "conflict", message: needsInput } }, { status: 409 }),
      () => Response.json({ run: { id: "r1" }, attach: [], view: url }),
    ];
    await open();
    await until("!document.querySelector('#retryBtn').hidden");

    await page.click("#retryBtn");
    await until("!document.querySelector('#answeredBtn').hidden");
    expect(await evaluate("document.querySelector('#relaunchErrorText').textContent")).toBe(
      needsInput,
    );

    await page.click("#answeredBtn");
    await until(
      "document.querySelector('#toast').textContent === 'Run retried; the agent is starting'",
    );

    expect(posted.map((call) => call.body)).toEqual([
      { run: { id: "r1" } },
      { run: { id: "r1" }, answered: true },
    ]);
    expect(await hidden("relaunchError")).toBe(true);
  }, 30000);

  test("on a 390px phone a failed run's Resume and Retry sit on one row with the agent pill", async () => {
    await seedStatus("failed");
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await open();
      await until("!document.querySelector('#retryBtn').hidden");

      const middles = await evaluate(
        "['resumeBtn', 'retryBtn', 'agentPill'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.top + r.height / 2); })",
      );

      const [resume, retry, pill] = middles as number[];
      expect(Math.abs((resume ?? 0) - (retry ?? 0))).toBeLessThanOrEqual(2);
      expect(Math.abs((retry ?? 0) - (pill ?? 0))).toBeLessThanOrEqual(2);
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  }, 30000);

  test("a refusal naming an 80-character key wraps inside a 390px phone, so the page never scrolls sideways", async () => {
    await seedStatus("failed");
    const key = "A_VERY_LONG_KEY_NAME_THAT_A_REAL_PROJECT_MIGHT_USE_FOR_ITS_STAGING_DATABASE_URL";
    answers = [
      () =>
        Response.json(
          { error: { code: "bad-request", message: `BLOCKED env:${key}` } },
          { status: 400 },
        ),
    ];
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await open();
      await until("!document.querySelector('#retryBtn').hidden");

      await page.click("#retryBtn");
      await until("!document.querySelector('#relaunchError').hidden");

      expect(
        await evaluate(
          "document.documentElement.scrollWidth - document.documentElement.clientWidth",
        ),
      ).toBe(0);
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  }, 30000);
});

describe("stop and delete in a browser", () => {
  // The copy of the workflow orchestrate init keeps in the run folder: one exec node, two.
  const RUN_WORKFLOW =
    'name: ok\nnodes:\n  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }\n';
  const TWO_STARTED: State["nodeRuns"] = {
    two: {
      nodeRunId: "nr-two",
      nodeType: "exec",
      status: "running",
      startedAt: "2026-01-01T00:00:03.000Z",
      completedAt: null,
      artifacts: [],
    },
  };

  type Env = Readonly<{
    storage: IStorage;
    origin: string;
    // every /api request, as "METHOD /api/path", in the order the server saw them
    requests: string[];
    killed: string[];
  }>;
  // PROJECT puts the run in a folder of that name registered as that project, in place of demo's.
  type Seeded = Readonly<{
    id: string;
    name: string | null;
    status?: State["status"];
    nodeRuns?: State["nodeRuns"];
    project?: string;
  }>;

  const open: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of open.splice(0)) await stop();
  });

  const runOf = (cwd: string, { id, name, project }: Seeded): WorkflowRun => ({
    id,
    project: project ?? "demo",
    workflow: "w",
    workflowPath: "/w.yaml",
    inputs: {},
    cwd,
    sessions: name === null ? [] : [{ agent: "claude", sessionId: `s-${id}` }],
    name,
    terminal: name === null ? null : `t-${id}`,
    config: null,
    tiers: null,
    createdAt: name === null ? new Date().toISOString() : "2026-01-01T00:00:00.000Z",
  });

  // A named running run has node two open; ALIVE names the runs whose pane is up until killed.
  const start = async (runs: readonly Seeded[], alive: readonly string[]): Promise<Env> => {
    const storage = memoryStorage();
    const cwd = tempDir();
    execFileSync("git", ["init", "-q"], { cwd });
    for (const seeded of runs) {
      const run = runOf(
        seeded.project === undefined ? cwd : join(tempDir(), seeded.project),
        seeded,
      );
      if (seeded.name === null) {
        await seedRun(storage, run);
        continue;
      }
      const runDir = join(run.cwd, ".yok", seeded.name);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "workflow.yaml"), RUN_WORKFLOW);
      const status = seeded.status ?? "running";
      const nodeRuns = seeded.nodeRuns ?? (status === "running" ? TWO_STARTED : {});
      const state = { ...seedState(runDir, nodeRuns), runId: run.id, runName: seeded.name };
      await seedRun(storage, run, { ...state, status });
    }
    const fake = fakeHost("");
    const host = {
      ...fake.host,
      find: (name: string) => ({
        ...fake.host.find(name),
        isAlive: async () => alive.some((id) => name === `t-${id}`) && !fake.killed.includes(name),
      }),
    };
    const requests: string[] = [];
    const api = createApi({
      providerFor: () => claudeOver(host),
      host,
      log: noopLogger,
      home: tempDir(),
      storage,
      sessions: memorySessionStore(),
      publicOrigin: "http://localhost:1",
      pid: 1,
      version: "test",
      startedAt: 0,
      stopping: new AbortController().signal,
      now: () => new Date(),
      git: createGit(),
      checkCheckout: async () => {
        throw new Error("unused");
      },
    });
    const app = new Hono()
      .use("/api/*", async (c, next) => {
        requests.push(`${c.req.method} ${c.req.path}`);
        await next();
      })
      .route("/api", api)
      .route(
        "/",
        viewerRoutes({
          providerFor: () => claudeOver(host),
          host,
          home: QUESTION_HOME,
          log: noopLogger,
          now: () => new Date(),
          storage,
          sessions: memorySessionStore(),
          stopping: new AbortController().signal,
          openInEditor: () => ({ ok: true, value: null }),
        }),
      );
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
    open.push(async () => {
      await server.stop(true);
      await storage.close();
    });
    return { storage, origin: `http://localhost:${server.port}`, requests, killed: fake.killed };
  };

  const openRun = async (env: Env, id: string): Promise<void> => {
    await page.goto(`${env.origin}/runs/${id}`);
    await until("document.querySelector('#pillText').textContent !== 'Agent starting'", 10_000);
    await until("!!document.querySelector('#runSummary').textContent");
  };

  const shown = async (id: string): Promise<boolean> =>
    !(await evaluate(`document.querySelector('#${id}').hidden`));

  const summaryStatus =
    "[...document.querySelectorAll('#runSummary > div')].find((cell) => cell.querySelector('.k')?.textContent === 'status')?.querySelector('.v')?.textContent";

  const refusal = (name: string) => ({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: {
        code: "conflict",
        message: `run ${name} is completed; only a run still going can be stopped`,
      },
    }),
  });

  test("SC9707 (a): Stop, confirmed, ends running run demo: the pane is killed and the page shows it cancelled with Resume and Delete", async () => {
    const env = await start([{ id: "r1", name: "demo" }], ["r1"]);
    await openRun(env, "r1");
    expect({
      stop: await shown("stopBtn"),
      delete: await shown("deleteBtn"),
      resume: await shown("resumeBtn"),
    }).toEqual({ stop: true, delete: true, resume: false });

    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#stopBtn");

    await until("document.querySelector('#toast').textContent === 'Run stopped'");
    await until(`${summaryStatus} === 'cancelled'`, 10_000);
    await until("!document.querySelector('#resumeBtn').hidden", 10_000);
    expect({
      stop: await shown("stopBtn"),
      delete: await shown("deleteBtn"),
      resume: await shown("resumeBtn"),
    }).toEqual({ stop: false, delete: true, resume: true });
    expect(env.killed).toEqual(["t-r1"]);
  }, 30000);

  test("SC9707 (b): Stop, dismissed, sends no stop and running run demo stays running", async () => {
    const env = await start([{ id: "r1", name: "demo" }], ["r1"]);
    await openRun(env, "r1");

    page.once("dialog", (dialog) => dialog.dismiss());
    await page.click("#stopBtn");
    await Bun.sleep(1500);

    expect(env.requests).not.toContain("POST /api/runs/r1/stop");
    expect(await evaluate(summaryStatus)).toBe("running");
    expect(env.killed).toEqual([]);
  }, 30000);

  test("SC9708 (a): Delete, confirmed, removes completed run done and lands on the runs list without it", async () => {
    const env = await start([{ id: "r2", name: "done", status: "completed" }], []);
    await openRun(env, "r2");
    expect(await shown("stopBtn")).toBe(false);

    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#deleteBtn");

    await page.waitForURL(`${env.origin}/`);
    await until("!document.querySelector('#list .empty')?.textContent.startsWith('Loading')");
    expect(await evaluate("!!document.querySelector('#list a[href=\"/runs/r2\"]')")).toBe(false);
    expect(await env.storage.runs.findRun("r2")).toBeUndefined();
  }, 30000);

  test("starting run r3, whose agent session has not opened, shows Stop and Delete, and Delete removes it and lands on the runs list", async () => {
    const env = await start([{ id: "r3", name: null }], []);
    await page.goto(`${env.origin}/runs/r3`);
    await until("!document.querySelector('#deleteBtn').hidden", 10_000);
    expect(await shown("stopBtn")).toBe(true);

    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#deleteBtn");

    await page.waitForURL(`${env.origin}/`);
    expect(env.requests.filter((r) => r.includes("/runs/r3/") || r.endsWith("/runs/r3"))).toEqual([
      "POST /api/runs/r3/stop",
      "DELETE /api/runs/r3",
    ]);
    expect(await env.storage.runs.findRun("r3")).toBeUndefined();
  }, 30000);

  test("SC9708 (b): a refused Stop shows the server's message in the page's error bar", async () => {
    const env = await start([{ id: "r1", name: "demo" }], ["r1"]);
    await page.route("**/api/runs/r1/stop", (route) => route.fulfill(refusal("demo")));
    await openRun(env, "r1");

    page.once("dialog", (dialog) => dialog.accept());
    await page.click("#stopBtn");

    await until("!document.querySelector('#relaunchError').hidden");
    expect(await evaluate("document.querySelector('#relaunchErrorText').textContent")).toBe(
      "run demo is completed; only a run still going can be stopped",
    );
  }, 30000);

  test("SC9709: the runs list offers stop and delete by status, and deleting a running run stops then removes it", async () => {
    const env = await start(
      [
        { id: "r1", name: "demo" },
        { id: "r2", name: "done", status: "completed" },
        { id: "r3", name: null },
        { id: "r4", name: "other" },
      ],
      ["r1", "r4"],
    );
    await page.route("**/api/runs/r4/stop", (route) => route.fulfill(refusal("r4")));
    const alerts: string[] = [];
    page.on("dialog", (dialog) => {
      if (dialog.type() === "alert") alerts.push(dialog.message());
      return dialog.accept();
    });
    const item = (id: string) =>
      `document.querySelector('#list a[href="/runs/${id}"]')?.closest('.item')`;
    const acts = (id: string) =>
      evaluate(
        `[...(${item(id)}?.querySelectorAll('[data-act]') ?? [])].map((b) => b.dataset.act)`,
      );
    const clickAct = (id: string, act: string) =>
      page.click(`#list .item:has(a[href="/runs/${id}"]) [data-act="${act}"]`);
    await page.goto(`${env.origin}/`);
    await until(`!!${item("r4")}`);

    // O22
    expect({
      r1: await acts("r1"),
      r2: await acts("r2"),
      r3: await acts("r3"),
    }).toEqual({ r1: ["stop", "delete"], r2: ["delete"], r3: ["stop", "delete"] });

    // O23
    await clickAct("r1", "delete");
    await until(`!${item("r1")}`, 10_000);
    expect(env.requests.filter((r) => r.includes("/runs/r1"))).toEqual([
      "POST /api/runs/r1/stop",
      "DELETE /api/runs/r1",
    ]);
    expect(env.killed).toEqual(["t-r1"]);
    expect(new URL(page.url()).pathname).toBe("/");

    // O24
    await clickAct("r2", "delete");
    await until(`!${item("r2")}`, 10_000);
    expect(await env.storage.runs.findRun("r2")).toBeUndefined();

    // r3 is still starting with no agent session: stop has nothing to stop, so the delete goes on
    await clickAct("r3", "delete");
    await until(`!${item("r3")}`, 10_000);
    expect(env.requests.filter((r) => r.includes("/runs/r3"))).toEqual([
      "POST /api/runs/r3/stop",
      "DELETE /api/runs/r3",
    ]);
    expect(await env.storage.runs.findRun("r3")).toBeUndefined();

    // O28
    await clickAct("r4", "delete");
    for (let i = 0; i < 50 && alerts.length === 0; i++) await Bun.sleep(100);
    // stop says r4 finished, so the delete goes on; the server still holds r4, so it refuses
    expect(alerts).toEqual(["run other is still going; stop it first with yok stop other"]);
    expect(env.requests).toContain("DELETE /api/runs/r4");
    expect(await evaluate(`!!${item("r4")}`)).toBe(true);
  }, 30000);

  // done (r2) is completed and other (r4) is gone, both Recent rows; demo (r1) is an Active card.
  const startMixed = (): Promise<Env> =>
    start(
      [
        { id: "r1", name: "demo" },
        { id: "r2", name: "done", status: "completed" },
        { id: "r4", name: "other" },
      ],
      ["r1"],
    );
  const listItem = (id: string) => `#list .item:has(a[href="/runs/${id}"])`;

  test("SC1: the Recent header and rows start every column within 1px at 1040px and 600px, the last column reads ACTIONS, and every action is a labelled icon button with no text", async () => {
    const env = await startMixed();
    await page.goto(`${env.origin}/`);
    await until(`!!document.querySelector('${listItem("r4")}')`);

    // the columns whose cells' left edges spread more than 1px across the header and the rows
    const misaligned = `(() => {
      const lines = [...document.querySelectorAll('.rows > .row')].map((row) =>
        [...row.children].filter((cell) => getComputedStyle(cell).display !== 'none').map((cell) => cell.getBoundingClientRect().left));
      return lines[0].map((_, i) => i).filter((i) => {
        const lefts = lines.map((line) => line[i]);
        return Math.max(...lefts) - Math.min(...lefts) > 1;
      });
    })()`;
    const shownColumns =
      "[...document.querySelector('.rows > .row').children].filter((cell) => getComputedStyle(cell).display !== 'none').length";
    for (const [width, columns] of [
      [1040, 9],
      [600, 4],
    ] as const) {
      // O1, O2
      await page.setViewportSize({ width, height: 800 });
      expect({
        width,
        columns: await evaluate(shownColumns),
        misaligned: await evaluate(misaligned),
      }).toEqual({
        width,
        columns,
        misaligned: [],
      });
    }

    // O3
    await page.setViewportSize({ width: 1040, height: 800 });
    expect(
      await evaluate("document.querySelector('.rows > .head').lastElementChild.innerText"),
    ).toBe("ACTIONS");

    // O4
    const buttons = (id: string) =>
      evaluate(
        `[...document.querySelector('${listItem(id)}').querySelectorAll('button')].map((b) => ({ svg: !!b.querySelector('svg'), label: b.getAttribute('aria-label'), title: b.title, text: b.textContent.trim() }))`,
      );
    const icon = (label: string, title = label) => ({ svg: true, label, title, text: "" });
    const stop = icon("Stop this run");
    const del = icon("Delete this run");
    expect({
      done: await buttons("r2"),
      other: await buttons("r4"),
      demo: await buttons("r1"),
    }).toEqual({
      done: [icon("Copy yok resume --run-id r2", "yok resume --run-id r2"), del],
      other: [icon("Copy yok attach --run-id r4", "yok attach --run-id r4"), stop, del],
      demo: [icon("Copy yok attach --run-id r1", "yok attach --run-id r1"), stop, del],
    });
  }, 30000);

  test("SC2: copy on done's row marks itself copied with the command on the clipboard, or failed when writeText rejects, and shows its copy icon again after 1.5 seconds", async () => {
    const env = await startMixed();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const copy = `${listItem("r2")} button[aria-label^="Copy"]`;
    const copyState = `document.querySelector('${copy}').dataset.state`;
    const copyIcon = `document.querySelector('${copy}').innerHTML`;
    for (const { name, rejects, state } of [
      { name: "granted", rejects: false, state: "copied" },
      { name: "rejected", rejects: true, state: "failed" },
    ]) {
      if (rejects) {
        await page.addInitScript(() => {
          navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
        });
      }
      await page.goto(`${env.origin}/`);
      await until(`!!document.querySelector('${copy}')`);
      const idle = await evaluate(copyIcon);
      await page.click(copy);
      // O5, O6
      await until(`${copyState} !== undefined`);
      expect({ name, state: await evaluate(copyState) }).toEqual({ name, state });
      if (!rejects) {
        expect(await evaluate("navigator.clipboard.readText()")).toBe("yok resume --run-id r2");
      }
      // O7
      await Bun.sleep(1500);
      expect({ name, state: await evaluate(copyState), icon: await evaluate(copyIcon) }).toEqual({
        name,
        state: undefined,
        icon: idle,
      });
    }
  }, 30000);

  test("SC5: rows read project demo or beta with the folder's path as title, broke reads PR #7 then failed · two, other its status with two, done no step, and searching demo hides elsewhere", async () => {
    const pr = "https://github.com/o/r/pull/7";
    const prThenTwoFailed: State["nodeRuns"] = {
      pr: {
        nodeRunId: "nr-pr",
        nodeType: "exec",
        status: "completed",
        startedAt: "2026-01-01T00:00:01.000Z",
        completedAt: "2026-01-01T00:00:02.000Z",
        artifacts: [{ type: "pull-request", name: "r", url: pr }],
      },
      two: {
        nodeRunId: "nr-two",
        nodeType: "exec",
        status: "failed",
        startedAt: "2026-01-01T00:00:03.000Z",
        completedAt: "2026-01-01T00:00:09.000Z",
        artifacts: [],
        output: { kind: "exit", message: "exit 1" },
      },
    };
    const env = await start(
      [
        { id: "r2", name: "done", status: "completed" },
        { id: "r3", name: "broke", status: "failed", nodeRuns: prThenTwoFailed },
        { id: "r4", name: "other" },
        { id: "r5", name: "elsewhere", status: "completed", project: "beta" },
      ],
      [],
    );
    const folders = Object.fromEntries(
      (await env.storage.runs.listRuns()).map((run) => [run.id, run.cwd]),
    );
    await page.setViewportSize({ width: 1040, height: 800 });
    await page.goto(`${env.origin}/`);
    await until(`!!document.querySelector('${listItem("r5")}')`);
    const cell = (id: string, column: number) =>
      `document.querySelector('${listItem(id)}').children[${column}]`;
    const projectCell = (id: string) =>
      evaluate(`({ text: ${cell(id, 2)}.textContent, title: ${cell(id, 2)}.title })`);
    const resultCell = (id: string) =>
      evaluate(
        `({ parts: [...${cell(id, 7)}.childNodes].map((n) => n.textContent).filter((t) => t.trim() !== ''), title: ${cell(id, 7)}.title })`,
      );

    // O15
    expect(await evaluate("document.querySelector('.rows > .head').children[2].innerText")).toBe(
      "PROJECT",
    );
    expect({
      done: await projectCell("r2"),
      broke: await projectCell("r3"),
      other: await projectCell("r4"),
      elsewhere: await projectCell("r5"),
    }).toEqual({
      done: { text: "demo", title: folders.r2 },
      broke: { text: "demo", title: folders.r3 },
      other: { text: "demo", title: folders.r4 },
      elsewhere: { text: "beta", title: folders.r5 },
    });

    // O16, O17, O18
    expect({
      broke: await resultCell("r3"),
      other: await resultCell("r4"),
      done: await resultCell("r2"),
    }).toEqual({
      broke: { parts: ["PR #7 ↗", "failed · two"], title: "failed · two" },
      other: { parts: ["agent gone · two"], title: "agent gone · two" },
      done: { parts: [], title: "" },
    });

    // O19
    await page.fill("#search", "demo");
    await until(`!document.querySelector('${listItem("r5")}')`);
    expect(
      await evaluate(
        "[...document.querySelectorAll('#list .item a.open')].map((a) => a.textContent)",
      ),
    ).toEqual(["done", "broke", "other"]);
  }, 30000);

  test("qa-2 06: at 1040px a run that failed inside its review loop reads failed · review-loop.code-review whole in its result", async () => {
    const step = (status: "completed" | "failed", extra: object = {}) => ({
      nodeRunId: `nr-${status}`,
      nodeType: "exec" as const,
      status,
      startedAt: "2026-01-01T00:00:03.000Z",
      completedAt: "2026-01-01T00:00:09.000Z",
      artifacts: [],
      ...extra,
    });
    const env = await start(
      [
        {
          id: "r3",
          name: "broke",
          status: "failed",
          nodeRuns: {
            "review-loop": step("failed", {
              nodeType: "loop",
              iteration: 1,
              output: { kind: "exit", message: "code-review failed" },
              nodes: {
                fix: step("completed"),
                "code-review": step("failed", { output: { kind: "exit", message: "exit 1" } }),
              },
            }),
          },
        },
      ],
      [],
    );
    await page.setViewportSize({ width: 1040, height: 800 });
    await page.goto(`${env.origin}/`);
    await until(`!!document.querySelector('${listItem("r3")}')`);
    // the result cell's text, and whether all of it shows with nothing cut off
    expect(
      await evaluate(
        `(() => { const cell = document.querySelector('${listItem("r3")}').children[7]; return { text: cell.innerText.trim(), whole: cell.scrollWidth <= cell.clientWidth }; })()`,
      ),
    ).toEqual({ text: "failed · review-loop.code-review", whole: true });
  }, 30000);
});

describe("a shared server's dashboard in a browser", () => {
  const readyCheckout = async () => ({
    env: { ok: true as const, value: {} },
    report: summarize([]),
  });

  // A started server with SERVER_DOMAIN set, holding run r-1 and the user Ada.
  const sharedServer = async () => {
    const home = tempDir();
    writeFileSync(join(home, ".env"), "SERVER_DOMAIN=yok.example.com\n");
    const cwd = tempDir();
    const userId = await withStorage(home, async (store) => {
      await seedRun(store, {
        id: "r-1",
        project: "demo",
        workflow: "w",
        workflowPath: join(cwd, "w.yaml"),
        inputs: {},
        cwd,
        sessions: [],
        name: null,
        terminal: null,
        config: null,
        tiers: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      return seedUser(store, { name: "Ada", github: { id: 1, login: "ada" } });
    });
    const { host } = fakeHost(EMPTY_BOX);
    const server = await startServer({
      home,
      runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
    });
    const session = signValue(await sessionSecret(home), {
      sub: userId,
      purpose: "session",
      exp: Date.now() + 60_000,
    });
    return { server, origin: `http://127.0.0.1:${readPort(home)}`, session };
  };

  // Opens a run's page signed in and waits until its own requests are done. The page names the
  // run before they go out (the files, then the live stream), so a cookie cleared on that cue
  // is missing from one of them, and its 401 sends the page to /login before the test acts.
  const openRunPage = async (origin: string, session: string): Promise<void> => {
    await page.context().addCookies([{ name: "yok_session", value: session, url: origin }]);
    const live = page.waitForResponse((res) => res.url().endsWith("/runs/r-1/stream"));
    await page.goto(`${origin}/runs/r-1`);
    await until("document.querySelector('#runId').textContent === 'r-1'");
    expect((await live).status()).toBe(200);
  };

  test("a button on a run's page, pressed after the cookie goes, sends the browser to /login and back to that run", async () => {
    const { server, origin, session } = await sharedServer();
    try {
      await openRunPage(origin, session);
      await page.context().clearCookies();
      await evaluate("document.querySelector('#retryBtn').hidden = false");

      await page.click("#retryBtn");

      await page.waitForURL(`${origin}/login?next=%2Fruns%2Fr-1`);
    } finally {
      await server.stop();
    }
  }, 30000);

  test("SC17, SC22: a CLI's login is approved on /device and its token is listed in /settings, and a CI token made there is shown once and revoked with one click", async () => {
    const { server, origin, session } = await sharedServer();
    try {
      const started = await fetch(`${origin}/api/auth/device`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hostname: "build-box" }),
      });
      const { deviceCode, userCode } = (await started.json()) as {
        deviceCode: string;
        userCode: string;
      };
      const poll = () =>
        fetch(`${origin}/api/auth/device/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceCode }),
        });
      expect(await (await poll()).json()).toEqual({ status: "pending" });

      await page.goto(`${origin}/device`);
      expect(new URL(page.url()).pathname).toBe("/login");
      await page.context().addCookies([{ name: "yok_session", value: session, url: origin }]);
      await page.goto(`${origin}/device`);
      await page.fill("input[name=code]", userCode);
      await page.click("text=Continue");
      await page.waitForSelector("text=Give the yok CLI on build-box access as Ada?");
      await page.click("button:has-text('Approve')");
      await page.waitForSelector("text=Go back to your terminal");
      const approved = (await (await poll()).json()) as { status: string; token: string };
      expect(approved.status).toBe("approved");
      expect(approved.token).toStartWith("yok_");
      expect((await poll()).status).toBe(404);

      await page.goto(`${origin}/settings`);
      await page.waitForSelector("text=CLI on build-box");
      await page.fill("input[name=name]", "github actions");
      await page.click("button:has-text('Create token')");
      const shown = (await page.locator("main p code").last().textContent()) ?? "";
      expect(shown).toMatch(/^yok_[A-Za-z0-9_-]{43}$/);
      const ciWorks = (token: string) =>
        fetch(`${origin}/api/me`, { headers: { authorization: `Bearer ${token}` } });
      expect((await ciWorks(shown)).status).toBe(200);

      await page.click("text=Settings");
      expect(await page.content()).not.toContain(shown);
      await page.locator(".token", { hasText: "github actions" }).locator("button").click();
      await page.waitForSelector(".token:has-text('github actions')", { state: "detached" });
      expect((await ciWorks(shown)).status).toBe(401);
      expect((await ciWorks(approved.token)).status).toBe(200);
    } finally {
      await server.stop();
    }
  }, 30000);
});

describe("sessions tab in a browser", () => {
  const FIXTURE = join(import.meta.dir, "../../agent-sessions/src/fixtures/claude");
  const FIXTURE_ID = "f147591e-1ac3-448d-9c41-e5b581e62bfa";
  const CODEX_FIXTURE = join(import.meta.dir, "../../agent-sessions/src/fixtures/codex");
  const CODEX_ID = "019aaaaa-0000-7000-8000-000000000001";
  const AGENT_CALL = "toolu_01JDVACRTY2DsJe3Tr6JvMTb";
  const SECOND = "sess-2";
  const THIRD = "sess-3";

  type EntryInput = SessionRowsInput["entries"][number];
  let lines = 0;
  const entry = (id: string, over: Partial<EntryInput>): EntryInput => {
    lines += 1;
    return {
      id,
      lineUuid: id,
      subIndex: 0,
      agentId: "main",
      lineNumber: lines,
      timestamp: `2026-11-24T10:${String(lines % 60).padStart(2, "0")}:00.000Z`,
      msgType: "message",
      role: "agent",
      model: "claude-opus-5-6",
      sourceSchemaVersion: 1,
      ...over,
    };
  };
  const say = (id: string, role: "user" | "agent", value: string): EntryInput =>
    entry(id, { role, content: { type: "text", value } });
  const rowsOf = (entries: readonly EntryInput[]): SessionRowsInput => ({
    // as the copy loop does: the newest line's time, so a save changes the session's summary
    log: { lastMessageAt: entries.at(-1)?.timestamp ?? undefined },
    entries,
    raw: [],
    toolCalls: [],
    toolResults: [],
    responses: [],
    subagents: [],
  });

  const SECOND_ENTRIES: readonly EntryInput[] = [
    say("s2-stop", "user", "Stop hook feedback: fix the lint errors"),
    { ...say("s2-syn", "agent", "No response requested."), model: "<synthetic>" },
    entry("s2-think-empty", { content: { type: "reasoning", value: "" } }),
    entry("s2-think", { content: { type: "reasoning", value: "pondering the plan" } }),
    entry("s2-image", { role: "user", model: null, content: { type: "image" } }),
    say("s2-html", "user", "<b onclick=alert(1)>x</b>\n```js\nconst fenced = 1;\n```\n**bold**"),
    say("s2-stage", "agent", "▶ plan (stage planning)"),
    say("s2-two", "agent", "▶ first line\nsecond line"),
    entry("s2-call", {
      msgType: "toolCall",
      role: "agent",
      content: null,
      details: { callId: "call-open", name: "Bash", input: { command: "ls" } },
    }),
  ];

  const logged = async (
    sessions: ISessionStore,
    id: string,
    entries: readonly EntryInput[],
    over: Partial<SessionRowsInput> = {},
  ): Promise<void> => {
    await sessions.linkLog({ id, runId: "r1", agent: "claude" });
    await sessions.save(id, { ...rowsOf(entries), ...over }, `cursor-${id}`);
  };

  // Session 1: the library's fixture, its subagent tied to the call that started it.
  const fixtureLog = async (sessions: ISessionStore): Promise<void> => {
    await sessions.linkLog({ id: FIXTURE_ID, runId: "r1", agent: "claude" });
    const { rows, cursor } = await readSession(
      { agent: "claude", sessionId: FIXTURE_ID },
      undefined,
      { claudeDir: FIXTURE },
    );
    const subagents = rows.subagents.map((s) => ({ ...s, spawnToolUseId: AGENT_CALL }));
    await sessions.save(FIXTURE_ID, { ...rows, subagents }, cursor ?? "");
  };

  type Env = Readonly<{
    sessions: ISessionStore;
    origin: string;
    cwd: string;
    requests: string[];
    failList: { on: boolean };
  }>;
  const open: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of open.splice(0)) await stop();
  });

  const runOf = (id: string, cwd: string): WorkflowRun => ({
    id,
    project: "demo",
    workflow: "w",
    workflowPath: "/w.yaml",
    inputs: {},
    cwd,
    sessions: [],
    name: id,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  const start = async (fill: (sessions: ISessionStore) => Promise<void>): Promise<Env> => {
    const storage = memoryStorage();
    const sessions = memorySessionStore();
    const cwd = tempDir();
    await seedRun(storage, runOf("r1", cwd));
    await seedRun(storage, runOf("r0", cwd));
    // still starting: live, with no session linked yet
    await seedRun(storage, { ...runOf("r2", cwd), name: null });
    // finished, its session not copied yet
    await seedRun(storage, runOf("r3", cwd), {
      ...seedState(join(cwd, ".yok", "r3"), {}),
      runId: "r3",
      runName: "r3",
      status: "completed",
    });
    await fill(sessions);
    const { host } = fakeHost("", false);
    const requests: string[] = [];
    const failList = { on: false };
    const api = createApi({
      providerFor: () => claudeOver(host),
      host,
      log: noopLogger,
      home: tempDir(),
      storage,
      sessions,
      publicOrigin: "http://localhost:1",
      pid: 1,
      version: "test",
      startedAt: 0,
      stopping: new AbortController().signal,
      now: () => new Date(),
      git: createGit(),
      checkCheckout: async () => {
        throw new Error("unused");
      },
    });
    const app = new Hono()
      .use("/api/*", async (c, next) => {
        requests.push(c.req.path);
        if (failList.on && c.req.path.includes("/sessions/")) return c.text("boom", 500);
        await next();
      })
      .route("/api", api)
      .route(
        "/",
        viewerRoutes({
          providerFor: () => claudeOver(host),
          host,
          home: QUESTION_HOME,
          log: noopLogger,
          now: () => new Date(),
          storage,
          sessions,
          stopping: new AbortController().signal,
          openInEditor: () => ({ ok: true, value: null }),
        }),
      );
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
    open.push(async () => {
      await server.stop(true);
      await storage.close();
    });
    return { sessions, origin: `http://localhost:${server.port}`, cwd, requests, failList };
  };

  const standard = async (sessions: ISessionStore): Promise<void> => {
    await fixtureLog(sessions);
    await sessions.end(FIXTURE_ID);
    await logged(sessions, SECOND, SECOND_ENTRIES);
  };

  const openTab = async (env: Env, runId = "r1"): Promise<void> => {
    await page.goto(`${env.origin}/runs/${runId}`);
    await page.click("#tabSessions");
  };
  const text = (selector: string): Promise<string> =>
    evaluate(
      `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`,
    ) as Promise<string>;
  const count = (selector: string): Promise<number> =>
    evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`) as Promise<number>;
  const card = (id: string): string => `.ses-agent[data-key="s:${id}"]`;
  const goTo = async (id: string): Promise<void> => {
    await page.click(card(id));
    await until(
      `document.querySelector(${JSON.stringify(card(id))}).getAttribute("aria-current") === "true"`,
    );
  };
  const waitPanel = (needle: string, ms = 5000): Promise<void> =>
    until(`document.querySelector("#sesPanel").innerText.includes(${JSON.stringify(needle)})`, ms);
  const pills = `[...document.querySelectorAll("details.ses-fold > summary")].map((s) => s.innerText)`;

  test("SC19: the rail lists both sessions with the subagent nested, Session 1 reads as records and one-line pills, Session 2 handles every odd entry", async () => {
    const env = await start(standard);
    await openTab(env);
    await until("document.querySelector('#sesRailLabel').innerText === 'SESSIONS · 2'");

    const rail = await text("#sesAgents");
    expect(rail).toContain("SUBAGENTS · 1");
    expect(rail).toContain("Plan test matrix: server-run");
    expect(await text(card(SECOND))).toContain("Started fresh after Session 1");
    expect(await text(card(FIXTURE_ID))).not.toContain("Started fresh");

    // O34 and O37
    await waitPanel("I want you to run");
    expect(await text("#sesPanel")).toContain("Tests pass: 119");
    const folded = (await evaluate(pills)) as string[];
    expect(folded.some((p) => p.includes("Hook · SessionStart added context"))).toBe(true);
    expect(folded.some((p) => p.includes("Instructions · context7.md"))).toBe(true);
    await page.click("details.ses-fold >> nth=0");
    expect(await count("details.ses-fold[open]")).toBe(1);
    // the skill listing is stored without its content, which stays only in the raw line
    const listing = (await env.sessions.readLog("r1", FIXTURE_ID))?.entries.find(
      (m) => m.subType === "skill_listing",
    );
    expect(listing).toBeDefined();
    expect(listing?.details).toBeNull();
    expect(await count(".ses-divider")).toBe(1);
    expect(await text(".ses-divider")).toBe("Context compacted");
    const summary = (await evaluate(
      `[...document.querySelectorAll("details.ses-fold")].find((d) => d.innerText.includes("Summary the agent wrote when compacting")).open`,
    )) as boolean;
    expect(summary).toBe(false);

    // O41 and O83
    const facts = await text("dl.ses-facts");
    for (const label of [
      "STARTED",
      "DURATION",
      "COST",
      "TOKENS IN",
      "TOKENS OUT",
      "TOOL CALLS",
      "MESSAGES",
      "SUBAGENTS",
    ]) {
      expect(facts).toContain(label);
    }
    expect(facts).toContain("$1.25");
    expect(facts).toContain("1 failed");
    expect(await text(".ses-h1")).toContain("Session 1 · Fixture session");
    await page.click("#sesUsageBtn");
    expect(await text(".ses-usage")).toContain("Input, read from cache");
    expect(await text(".ses-usage")).toContain("Input, written to cache");

    // O81, O82 and O41 for Session 2
    await goTo(SECOND);
    expect(await text("dl.ses-facts")).not.toContain("COST");
    const second = (await evaluate(pills)) as string[];
    expect(second.some((p) => p.includes("A stop hook sent the agent back to work"))).toBe(true);
    expect(second.filter((p) => p.includes("Thinking"))).toHaveLength(1);
    expect(await count("details.ses-fold[open]")).toBe(0);
    expect(await text(".ses-sysline")).toContain("Claude Code: No response requested.");
    expect(await text("#sesPanel")).toContain("[image]");
    expect(await count("#sesPanel [onclick]")).toBe(0);
    expect(await text("#sesPanel")).toContain("<b onclick=alert(1)>x</b>");
    expect((await text("#sesPanel .ses-body pre")).trim()).toBe("const fenced = 1;");
    expect(await text("#sesPanel .ses-body strong")).toBe("bold");
    expect(await count(".ses-stage")).toBe(1);
    expect(await text(".ses-stage")).toContain("runs here, skill planning");
    const reply = await text("#ses-s2-two");
    expect(reply).toContain("Agent");
    expect(reply).toContain("▶ first line");
  }, 30000);

  test("SC9001: an agent message's heading, list, table and link render as those elements, an <img onerror> in it shows as text, and the link opens in a new tab", async () => {
    const markdown =
      "## Plan\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee [docs](https://example.com) and <img src=x onerror=alert(1)>";
    const env = await start((sessions) =>
      logged(sessions, SECOND, [say("s9-md", "agent", markdown)]),
    );
    await openTab(env);
    await waitPanel("See docs");

    // O8
    expect(await text("#ses-s9-md h2")).toBe("Plan");
    expect(await count("#ses-s9-md li")).toBe(2);
    expect(
      await evaluate(`[...document.querySelectorAll("#ses-s9-md td")].map((td) => td.innerText)`),
    ).toEqual(["1", "2"]);
    expect(await evaluate(`document.querySelector("#ses-s9-md a").getAttribute("href")`)).toBe(
      "https://example.com",
    );
    // O9
    expect(await count("#sesPanel [onerror]")).toBe(0);
    expect(await text("#ses-s9-md")).toContain("<img src=x onerror=alert(1)>");

    await page.context().route("https://example.com/**", (route) => route.fulfill({ body: "ok" }));
    const viewer = page.url();
    const [opened] = await Promise.all([page.waitForEvent("popup"), page.click("#ses-s9-md a")]);
    expect([opened.url(), page.url()]).toEqual(["https://example.com/", viewer]);
  }, 30000);

  test("SC19, SC31: each kind of handed-in context folds under its own label, never as the person", async () => {
    const said = (id: string, value: string, over: Partial<EntryInput> = {}): EntryInput => ({
      ...say(id, "user", value),
      model: null,
      ...over,
    });
    // each entry, and the label exactly one record must show it under
    const cases: readonly (readonly [EntryInput, string])[] = [
      [
        said("f-skill", "Base directory for this skill: /p/skills/planning\nbody"),
        "Skill loaded · planning",
      ],
      [
        said(
          "f-task",
          '<task-notification><summary>Agent "Count exports in math.ts" finished</summary></task-notification>',
        ),
        'Background task finished · Agent "Count exports in math.ts" finished',
      ],
      [said("f-report", "Another Claude session sent a message: all green"), "Subagent report"],
      // current Claude Code queues a subagent's report as if the person typed it while busy
      [
        said(
          "f-handback",
          '<agent-message from="af2c2d9a993712830">\n[Subagent hand-back] The report follows:\n  2: add, sub\n</agent-message>',
          { details: { promptSource: "queued" } },
        ),
        "Subagent report",
      ],
      [
        said("f-remind", "<system-reminder>mind the tests</system-reminder>"),
        "Reminder added by Claude Code",
      ],
      [
        said("f-agents", "# AGENTS.md instructions for /repo\nbe brief"),
        "Instructions · AGENTS.md",
      ],
      // a hook's injection starts like a reminder, and must still read as the hook's
      [
        said("f-inject", "<system-reminder>from a hook</system-reminder>", {
          subType: "toolInjection",
        }),
        "Hook · added context",
      ],
      [
        entry("f-skills", {
          msgType: "custom",
          subType: "invoked_skills",
          role: "harness",
          content: null,
          details: { skills: [{ name: "tdd", content: "red first" }] },
        }),
        "Skills restored after compaction · tdd",
      ],
      [
        entry("f-block", {
          msgType: "hookCall",
          role: "harness",
          content: null,
          details: {
            phase: "result",
            type: "hook_blocking_error",
            status: "failure",
            reason: "lint failed",
          },
        }),
        "A stop hook sent the agent back to work",
      ],
      [
        said("f-queued", "also check the docs", { details: { promptSource: "queued" } }),
        "typed while the agent was busy",
      ],
      [
        entry("f-cmd", {
          msgType: "localCommand",
          role: "user",
          content: null,
          details: { command: "/clear" },
        }),
        "ran a command",
      ],
    ];
    const env = await start(async (sessions) => {
      await logged(
        sessions,
        THIRD,
        cases.map(([e]) => e),
      );
      await sessions.end(THIRD);
    });
    await openTab(env);
    await waitPanel("ran a command");

    const shown = (await evaluate(
      `[...document.querySelectorAll("#sesPanel .ses-rec")].map((r) => r.innerText)`,
    )) as string[];
    for (const [, label] of cases) {
      expect({ label, times: shown.filter((r) => r.includes(label)).length }).toEqual({
        label,
        times: cases.filter(([, l]) => l === label).length,
      });
    }
    expect(
      shown.filter(
        (r) => r.startsWith("Person") && !r.includes("ran a command") && !r.includes("typed while"),
      ),
    ).toEqual([]);

    // on a phone a long pill label wraps instead of widening the pane past the screen
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await evaluate(
        `(() => { const p = document.querySelector("#sessionsPane"); return p.scrollWidth - p.clientWidth; })()`,
      ),
    ).toBe(0);
    // and no label is squeezed into a column narrower than its words
    expect(
      await evaluate(
        `[...document.querySelectorAll("details.ses-fold > summary b")].filter((b) => b.getBoundingClientRect().width < 40).length`,
      ),
    ).toBe(0);
  }, 30000);

  test("SC20: tool calls hide until asked for, the subagent card always shows, and failures jump to their call", async () => {
    const env = await start(standard);
    await openTab(env);
    await waitPanel("I want you to run");

    expect(await count("details.ses-tool")).toBe(0);
    expect(await count(".ses-annex")).toBe(1);
    await page.check("#sesToolsT");
    expect(await count("details.ses-tool")).toBe(3);
    await page.click(".ses-abtn");
    await until(
      "document.querySelector('.ses-h1').innerText.includes('Plan test matrix: server-run')",
    );

    await goTo(FIXTURE_ID);
    expect(await text('[data-tab="tools"]')).toContain("4");
    expect(await text('[data-tab="failures"]')).toContain("1");
    await page.click('[data-tab="failures"]');
    await page.click("tr[data-jump]");
    await until(
      "document.querySelector('[data-tab=\"conversation\"]').getAttribute('aria-selected') === 'true'",
    );
    await until("!!document.querySelector('details.ses-tool[open]')");
    expect(await text("details.ses-tool[open]")).toContain("Edit");

    // O84
    await goTo(SECOND);
    await page.check("#sesToolsT");
    expect(await text(".ses-st.pending")).toBe("pending");
    expect(
      await evaluate(
        `document.querySelector("details.ses-tool").textContent.includes("No result yet")`,
      ),
    ).toBe(true);
    await page.click('[data-tab="failures"]');
    expect(await text("#sesPanel")).toBe("No tool call failed.");
  }, 30000);

  test("a question the agent asked shows with its options while tool calls are hidden, the picked options marked and each answer with its notes", async () => {
    const asked = {
      questions: [
        {
          header: "Scope",
          question: "Which **parts** should change?",
          multiSelect: true,
          options: [
            { label: "Server", description: "The Hono routes" },
            { label: "Viewer", description: "The run page" },
            { label: "CLI", description: "The <yok> binary" },
          ],
        },
        {
          header: "Tests",
          question: "How should it be tested?",
          multiSelect: false,
          options: [
            { label: "E2E", description: "In a browser" },
            { label: "Unit", description: "With bun test" },
          ],
        },
      ],
    };
    const openAsked = {
      questions: [
        {
          header: "Ship",
          question: "Open the PR now?",
          options: [{ label: "Yes", description: "Push and open it" }],
        },
      ],
    };
    // the answers the reader kept apart from the result's text, on the result's entry
    const answered = (
      callId: string,
      answers: Record<string, Record<string, string | string[]>>,
    ) => ({
      msgType: "toolResult" as const,
      role: "user" as const,
      content: null,
      details: { callId, output: "", status: "success", metadata: { type: "answers", answers } },
    });
    const parts = "Which **parts** should change?";
    const tested = "How should it be tested?";
    // a result read before the reader kept answers has only its text
    const unread = 'Your questions have been answered: "Which **parts** should change?"="CLI".';
    const refused =
      "PreToolUse:AskUserQuestion hook error: No one will answer in this run; record an assumption instead.";
    const commaAsked = {
      questions: [
        {
          question: "Ship it?",
          options: [{ label: "Yes, ship it" }, { label: "Wait" }],
        },
        { question: "Name it?", options: [{ label: "yok" }] },
        {
          question: "Labels?",
          multiSelect: true,
          options: [{ label: "Red, green" }, { label: "Blue" }, { label: "Grey" }],
        },
      ],
    };
    const env = await start(async (sessions) => {
      await logged(
        sessions,
        SECOND,
        [
          entry("q-call", { msgType: "toolCall", content: null }),
          entry(
            "q-result",
            answered("tu-q", {
              [parts]: { answer: ["Server", "Viewer"] },
              [tested]: { answer: "Both, please" },
            }),
          ),
          entry("q-noted", { msgType: "toolCall", content: null }),
          entry(
            "q-noted-result",
            answered("tu-noted", {
              [parts]: { answer: "Server", notes: "only the routes" },
              [tested]: { answer: "E2E", notes: "in Chromium" },
            }),
          ),
          entry("q-unread", { msgType: "toolCall", content: null }),
          entry("q-unread-result", { msgType: "toolResult", role: "user", content: null }),
          entry("q-open", { msgType: "toolCall", content: null }),
          entry("q-comma", { msgType: "toolCall", content: null }),
          entry(
            "q-comma-result",
            answered("tu-comma", {
              "Ship it?": { answer: "Yes, ship it" },
              "Name it?": { answer: 'Call it "yok", "y". Short.' },
              "Labels?": { answer: "Red, green, Blue" },
            }),
          ),
          entry("q-refused", { msgType: "toolCall", content: null }),
          entry("q-refused-result", { msgType: "toolResult", role: "user", content: null }),
          entry("q-null", { msgType: "toolCall", content: null }),
          entry("q-no-options", { msgType: "toolCall", content: null }),
        ],
        {
          toolCalls: [
            { toolId: "tu-q", entryId: "q-call", toolName: "AskUserQuestion", toolInput: asked },
            {
              toolId: "tu-noted",
              entryId: "q-noted",
              toolName: "AskUserQuestion",
              toolInput: asked,
            },
            {
              toolId: "tu-unread",
              entryId: "q-unread",
              toolName: "AskUserQuestion",
              toolInput: asked,
            },
            {
              toolId: "tu-open",
              entryId: "q-open",
              toolName: "AskUserQuestion",
              toolInput: openAsked,
            },
            {
              toolId: "tu-comma",
              entryId: "q-comma",
              toolName: "AskUserQuestion",
              toolInput: commaAsked,
            },
            {
              toolId: "tu-refused",
              entryId: "q-refused",
              toolName: "AskUserQuestion",
              toolInput: asked,
            },
            // the model's input is stored as it came, so it may not have the shape asked for
            {
              toolId: "tu-null",
              entryId: "q-null",
              toolName: "AskUserQuestion",
              toolInput: { questions: [null] },
            },
            {
              toolId: "tu-no-options",
              entryId: "q-no-options",
              toolName: "AskUserQuestion",
              toolInput: { questions: [{ question: "Malformed?", options: null }] },
            },
          ],
          toolResults: [
            { toolId: "tu-q", entryId: "q-result", status: "success", result: "text" },
            { toolId: "tu-noted", entryId: "q-noted-result", status: "success", result: "text" },
            { toolId: "tu-unread", entryId: "q-unread-result", status: "success", result: unread },
            { toolId: "tu-comma", entryId: "q-comma-result", status: "success", result: "text" },
            {
              toolId: "tu-refused",
              entryId: "q-refused-result",
              status: "failure",
              result: refused,
            },
          ],
        },
      );
    });
    await openTab(env);
    await waitPanel("Open the PR now?");

    expect(await count("details.ses-tool")).toBe(0);
    expect(await count(".ses-ask")).toBe(6);
    const first = "#ses-q-call";
    expect(await text(`${first} .ses-actor`)).toContain("asked");
    expect(
      await evaluate(
        `[...document.querySelectorAll("${first} .ses-qhead")].map((h) => h.textContent)`,
      ),
    ).toEqual(["Scope · pick any", "Tests"]);
    expect(await text(`${first} .ses-qtext b`)).toBe("parts");
    expect(
      await evaluate(
        `[...document.querySelectorAll("${first} .ses-opt")].map((o) => o.innerText.replace(/\\s+/g, " ").trim())`,
      ),
    ).toEqual([
      "Server The Hono routes",
      "Viewer The run page",
      "CLI The <yok> binary",
      "E2E In a browser",
      "Unit With bun test",
    ]);
    expect(
      await evaluate(
        `[...document.querySelectorAll("${first} .ses-opt.chosen b")].map((b) => b.textContent)`,
      ),
    ).toEqual(["Server", "Viewer"]);
    expect(
      await evaluate(
        `[...document.querySelectorAll("${first} .ses-answer")].map((a) => a.innerText)`,
      ),
    ).toEqual(["Answered: Server, Viewer", "Answered: Both, please"]);
    const shown = (card: string, what: string) =>
      evaluate(
        `[...document.querySelectorAll("${card} ${what}")].map((e) => e.innerText.replace(/\\s+/g, " ").trim())`,
      );
    expect(await shown("#ses-q-noted", ".ses-opt.chosen b")).toEqual(["Server", "E2E"]);
    expect(await shown("#ses-q-noted", ".ses-answer")).toEqual([
      "Answered: Server · only the routes",
      "Answered: E2E · in Chromium",
    ]);
    expect(await shown("#ses-q-unread", ".ses-opt.chosen")).toEqual([]);
    expect(await shown("#ses-q-unread", ".ses-answer")).toEqual([unread]);
    expect(await text("#ses-q-open .ses-answer")).toBe("Waiting for an answer");
    // a label holding ", " is marked whole, picked alone or among others
    expect(await shown("#ses-q-comma", ".ses-opt.chosen b")).toEqual([
      "Yes, ship it",
      "Red, green",
      "Blue",
    ]);
    // a refused call has no answer to read, so the card quotes the refusal and marks nothing
    expect(await shown("#ses-q-refused", ".ses-opt.chosen")).toEqual([]);
    expect(await shown("#ses-q-refused", ".ses-answer")).toEqual([`No answer: ${refused}`]);
    // an answer is shown whole, whatever quotes or commas it holds
    expect(await shown("#ses-q-comma", ".ses-answer")).toEqual([
      "Answered: Yes, ship it",
      'Answered: Call it "yok", "y". Short.',
      "Answered: Red, green, Blue",
    ]);

    // a malformed question is an ordinary tool call: hidden with the others, shown as one
    await page.check("#sesToolsT");
    await until(`document.querySelectorAll("details.ses-tool").length === 2`);
    expect(await count("#ses-q-null details.ses-tool")).toBe(1);
    expect(await count("#ses-q-no-options details.ses-tool")).toBe(1);
    expect(await count(".ses-ask")).toBe(6);

    await page.click('[data-tab="tools"]');
    expect(await text('[data-tab="tools"]')).toBe("Tool calls8");

    // once the session has ended, no one can answer the open question any more
    await page.click('[data-tab="conversation"]');
    await env.sessions.end(SECOND);
    await until(
      `document.querySelector("#ses-q-open .ses-answer")?.innerText === "No answer before the session ended"`,
      8000,
    );
  }, 30000);

  // codex-cli 0.162 sends no spawnAgent call: a subAgentActivity started item names the child.
  const SPAWN_ACTIVITY = {
    id: "s1",
    type: "subAgentActivity",
    kind: "started",
    agentThreadId: "019aaaaa-0000-7000-8000-000000000002",
    agentPath: "/root/scout",
  };
  test.each([
    ["a spawnAgent call", undefined],
    ["a subAgentActivity started item", SPAWN_ACTIVITY],
  ])(
    "SC31: a Codex session folds its injected context, summarises shell and edit calls, and links its subagent started by %s",
    async (_shape, spawn) => {
      const codexDir = tempDir();
      cpSync(CODEX_FIXTURE, codexDir, { recursive: true });
      const history = join(codexDir, "history.json");
      const fixture = JSON.parse(
        readFileSync(history, "utf8").replaceAll("__ROLLOUT_DIR__", codexDir),
      );
      const items: { item: { id: string } }[] = fixture.threads[CODEX_ID].items;
      const at = items.findIndex((entry) => entry.item.id === SPAWN_ACTIVITY.id);
      expect(at).toBeGreaterThan(-1);
      if (spawn) items.splice(at, 1, { ...items[at], item: spawn });
      writeFileSync(history, JSON.stringify(fixture));
      process.env.FAKE_CODEX_HISTORY = history;
      const env = await start(async (sessions) => {
        await sessions.linkLog({ id: CODEX_ID, runId: "r1", agent: "codex" });
        const { rows, cursor } = await readSession(
          { agent: "codex", sessionId: CODEX_ID },
          undefined,
          {
            codexHome: codexDir,
            codexCommand: ["bun", join(CODEX_FIXTURE, "..", "codex-app-server.ts")],
          },
        );
        await sessions.save(CODEX_ID, rows, cursor ?? "");
        await sessions.end(CODEX_ID);
      });
      await closeSessionReaders();
      delete process.env.FAKE_CODEX_HISTORY;
      await openTab(env);
      await waitPanel("run the checks");
      // the subagent card's pill reads on one line, not squeezed to a column of letters
      expect(
        await evaluate(
          `[...document.querySelectorAll(".ses-annex details.ses-fold > summary b")].map((b) => Math.round(b.getBoundingClientRect().width))`,
        ),
      ).toEqual([expect.any(Number)]);
      expect(
        await evaluate(
          `document.querySelector(".ses-annex details.ses-fold > summary b").getBoundingClientRect().width > 60`,
        ),
      ).toBe(true);

      const folded = (await evaluate(pills)) as string[];
      expect(folded.some((p) => p.includes("Hook · added context"))).toBe(true);
      expect(folded.some((p) => p.includes("Context · environment"))).toBe(true);
      expect(await text("#sesPanel")).not.toContain("Person\n<environment_context>");
      expect(folded.filter((p) => p.includes("Thinking"))).toHaveLength(1);
      expect(await text("dl.ses-facts")).not.toContain("COST");
      expect(await count(".ses-divider")).toBe(1);
      expect(await count(".ses-annex")).toBe(1);

      await page.check("#sesToolsT");
      const summaries = (await evaluate(
        `[...document.querySelectorAll("details.ses-tool .ses-tsum")].map((s) => s.innerText)`,
      )) as string[];
      expect(summaries).toContain("ls -la");
      expect(summaries).toContain("a.txt");

      await page.click(".ses-abtn");
      await until("document.querySelector('.ses-h1').innerText.includes('Scout')");
    },
    30000,
  );

  test("SC21: a log keeps its search, tab and scroll; nothing matching says so; long logs page by 150; a message is searched past 12,000 characters", async () => {
    const env = await start(async (sessions) => {
      await standard(sessions);
      await logged(
        sessions,
        THIRD,
        Array.from({ length: 400 }, (_, i) =>
          say(`s3-${i}`, "agent", i === 0 ? `${"x ".repeat(6001)}past-the-clip` : `reply ${i}`),
        ),
      );
    });
    await page.setViewportSize({ width: 1280, height: 300 });
    await openTab(env);
    await waitPanel("I want you to run");
    expect(await evaluate("document.querySelector('#sessionsPane').scrollTop")).toBe(0);

    await page.fill("#sesQ", "Tests");
    await until("document.querySelectorAll('#sesPanel .ses-rec').length === 1");
    await page.click('[data-tab="tools"]');
    await evaluate("document.querySelector('#sessionsPane').scrollTop = 30");
    const placed = (await evaluate("document.querySelector('#sessionsPane').scrollTop")) as number;
    expect(placed).toBeGreaterThan(0);
    await page.click(".ses-sub");
    await until("document.querySelector('.ses-h1').innerText.includes('Plan test matrix')");
    await goTo(FIXTURE_ID);
    expect(await evaluate("document.querySelector('#sesQ').value")).toBe("Tests");
    expect(
      await evaluate(
        "document.querySelector('[data-tab=\"tools\"]').getAttribute('aria-selected')",
      ),
    ).toBe("true");
    expect(await evaluate("document.querySelector('#sessionsPane').scrollTop")).toBe(placed);

    await page.click('[data-tab="conversation"]');
    await until("document.querySelectorAll('#sesPanel .ses-rec').length === 1");
    expect(await text("#sesPanel .ses-rec")).toContain("Tests pass");
    await page.fill("#sesQ", "zzz-none");
    await waitPanel("Nothing matches.");

    await goTo(THIRD);
    expect(await count("#sesPanel .ses-rec")).toBe(150);
    expect(await text("#sesMore")).toBe("Show more (250 left)");
    await page.click("#sesMore");
    expect(await count("#sesPanel .ses-rec")).toBe(300);
    expect(await text("#sesMore")).toBe("Show more (100 left)");
    await page.fill("#sesQ", "past-the-clip");
    await until("document.querySelectorAll('#sesPanel .ses-rec').length === 1");
  }, 30000);

  test("SC22: a live session fills in while open and keeps the search box; an ended one stops being fetched", async () => {
    const env = await start(async (sessions) => {
      await fixtureLog(sessions);
      await sessions.end(FIXTURE_ID);
      await logged(sessions, SECOND, SECOND_ENTRIES);
    });
    const detail = (id: string) => env.requests.filter((r) => r === `/api/runs/r1/sessions/${id}`);
    await openTab(env);
    await goTo(SECOND);
    await page.fill("#sesQ", "msg");
    await env.sessions.save(SECOND, rowsOf([say("s2-new", "agent", "msg-new-live")]), "cursor-2");
    await waitPanel("msg-new-live", 4500);
    expect(await evaluate("document.activeElement.id")).toBe("sesQ");
    expect(await evaluate("document.querySelector('#sesQ').value")).toBe("msg");

    await env.sessions.end(SECOND);
    await Bun.sleep(4500);
    const settled = detail(SECOND).length;
    await Bun.sleep(7000);
    expect(detail(SECOND).length).toBe(settled);
  }, 40000);

  test("SC3: an open live session fetches its log again and shows the tokens when a save adds only a call's token count", async () => {
    const reply = [{ ...say("s2-say", "agent", "there are 7"), responseId: "call-1" }];
    const env = await start((sessions) =>
      logged(sessions, SECOND, reply, { responses: [{ id: "call-1", agentId: "main" }] }),
    );
    const detail = () => env.requests.filter((r) => r === `/api/runs/r1/sessions/${SECOND}`);
    await openTab(env);
    await goTo(SECOND);
    await waitPanel("there are 7");
    expect(await text("#ses-s2-say")).not.toContain("out");
    const before = detail().length;

    const tokens = { input: 10, output: 42, cacheRead: 100, cacheWrite: 0, thinking: 0 };
    await env.sessions.save(
      SECOND,
      { ...rowsOf(reply), responses: [{ id: "call-1", agentId: "main", tokens }] },
      "cursor-tokens",
    );
    await until(
      `document.querySelector("#ses-s2-say")?.innerText.includes("110 in · 42 out")`,
      4500,
    );
    expect(detail().length).toBeGreaterThan(before);
  }, 30000);

  test("SC22: with every log ended each detail is requested once, and a tab left fetches nothing more", async () => {
    const ended = await start(async (sessions) => {
      await standard(sessions);
      await sessions.end(SECOND);
    });
    await openTab(ended);
    await Bun.sleep(7000);
    const detailsOf = (env: Env, id: string) =>
      env.requests.filter((r) => r === `/api/runs/r1/sessions/${id}`).length;
    expect(detailsOf(ended, FIXTURE_ID)).toBe(1);
    expect(detailsOf(ended, SECOND)).toBe(1);

    const live = await start(standard);
    await openTab(live);
    await until("document.querySelector('#sesRailLabel').innerText === 'SESSIONS · 2'");
    await page.click("#tabWorkflow");
    await Bun.sleep(500);
    const before = live.requests.length;
    await Bun.sleep(7000);
    expect(live.requests.length).toBe(before);
  }, 40000);

  test("SC22: a tab opened on a live run before its first session is linked fills in when it is", async () => {
    const env = await start(standard);
    await openTab(env, "r2");
    await waitPanel("a few seconds after its agent starts");
    await Bun.sleep(3500);

    await env.sessions.linkLog({ id: THIRD, runId: "r2", agent: "claude" });
    await env.sessions.save(THIRD, rowsOf([say("s3-first", "agent", "first-words")]), "c-3");

    await waitPanel("first-words", 8000);
  }, 30000);

  test("SC22: a finished run opened before its session is copied fills in when the copy lands", async () => {
    const env = await start(standard);
    await openTab(env, "r3");
    await waitPanel("a few seconds after its agent starts");
    await Bun.sleep(3500);

    await env.sessions.linkLog({ id: THIRD, runId: "r3", agent: "claude" });
    await env.sessions.save(THIRD, rowsOf([say("s3-late", "agent", "copied-late")]), "c-3");

    await waitPanel("copied-late", 8000);
  }, 30000);

  test("SC22: a log fetch that fails on the network is tried again on the next change", async () => {
    const env = await start(standard);
    let aborted = 0;
    await page.route("**/api/runs/r2/sessions/*", async (route) => {
      aborted += 1;
      await route.abort("connectionreset");
    });
    await openTab(env, "r2");
    await env.sessions.linkLog({ id: THIRD, runId: "r2", agent: "claude" });
    await env.sessions.save(THIRD, rowsOf([say("s3-first", "agent", "first-try")]), "c-3");
    await until("document.querySelector('#sesPanel').innerText.includes('Could not load')", 8000);
    await page.unroute("**/api/runs/r2/sessions/*");
    expect(aborted).toBeGreaterThan(0);

    await env.sessions.save(THIRD, rowsOf([say("s3-back", "agent", "back-online")]), "c-3");
    await waitPanel("back-online", 8000);
  }, 30000);

  test("SC9003: as records arrive an opened tool call stays open, a closed thinking block stays closed, the scroll holds, and a reader at the bottom stays there as the log passes 150 records", async () => {
    await page.setViewportSize({ width: 1280, height: 300 });
    const replies = Array.from({ length: 141 }, (_, i) => say(`s2-r${i}`, "agent", `reply ${i}`));
    const env = await start((sessions) =>
      logged(sessions, SECOND, [...SECOND_ENTRIES, ...replies]),
    );
    await openTab(env);
    await waitPanel("reply 39");
    await page.click("#sesToolsT");
    await page.click("#ses-s2-call summary");
    await page.click("#ses-s2-think summary");
    await page.click("#ses-s2-think summary");
    await evaluate("document.querySelector('#sessionsPane').scrollTop = 40");

    await env.sessions.save(SECOND, rowsOf([say("s2-new1", "agent", "new-one")]), "cursor-2");
    await waitPanel("new-one", 4000);
    expect(
      await evaluate(`[
        document.querySelector('#ses-s2-call details').open,
        document.querySelector('#ses-s2-think details').open,
        document.querySelector('#sessionsPane').scrollTop,
      ]`),
    ).toEqual([true, false, 40]);

    await evaluate(
      "(() => { const p = document.querySelector('#sessionsPane'); p.scrollTop = p.scrollHeight; })()",
    );
    await env.sessions.save(SECOND, rowsOf([say("s2-new2", "agent", "new-two")]), "cursor-2");
    await waitPanel("new-two", 4000);
    expect(
      await evaluate(`(() => {
        const p = document.querySelector('#sessionsPane');
        const pane = p.getBoundingClientRect();
        const newest = document.querySelector('#ses-s2-new2').getBoundingClientRect();
        return { atBottom: p.scrollHeight - p.scrollTop - p.clientHeight < 8, inView: newest.top >= pane.top && newest.bottom <= pane.bottom };
      })()`),
    ).toEqual({ atBottom: true, inView: true });
  }, 30000);

  const view = `(() => ({
    current: document.querySelector('.tab[aria-current="page"]').id,
    panes: ["workflowPane", "sessionsPane", "terminalPane"].filter((id) => !document.getElementById(id).hidden),
  }))()`;

  test("SC23: each tab shows only its own pane, and Sessions stays when the terminal is gone", async () => {
    const env = await start(standard);
    await page.goto(`${env.origin}/runs/r1`);
    expect(await evaluate("document.querySelector('#tabTerminal').hidden")).toBe(true);
    expect(await evaluate("document.querySelector('#tabSessions').hidden")).toBe(false);
    for (const [click, current, panes] of [
      ["#tabWorkflow", "tabWorkflow", ["workflowPane"]],
      ["#tabArtifacts", "tabArtifacts", []],
      ["#tabSessions", "tabSessions", ["sessionsPane"]],
      ["#tabWorkflow", "tabWorkflow", ["workflowPane"]],
    ] as const) {
      await page.click(click);
      expect(await evaluate(view)).toEqual({ current, panes });
    }
  }, 30000);

  test("SC6: /runs/r1 opens on Workflow, the first tab, with no # in the address and stays there on reload; an artifact address opens design.md on Artifacts, and an unknown run says so", async () => {
    const env = await start(standard);
    mkdirSync(join(env.cwd, ".yok", "r1", "artifacts"), { recursive: true });
    writeFileSync(join(env.cwd, ".yok", "r1", "artifacts", "design.md"), DESIGN);
    const designOpen = "document.querySelector('#docPath').textContent === 'artifacts/design.md'";

    await page.goto(`${env.origin}/runs/r1`);
    await until(designOpen);
    expect(await evaluate("document.querySelector('.tabs .tab').id")).toBe("tabWorkflow");
    expect(await evaluate(view)).toEqual({ current: "tabWorkflow", panes: ["workflowPane"] });
    expect(await evaluate("location.hash")).toBe("");

    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabWorkflow", panes: ["workflowPane"] });

    await evaluate("location.hash = '#artifacts/design.md'");
    await until("document.querySelector('.tab[aria-current=\"page\"]').id === 'tabArtifacts'");
    expect(await evaluate("document.querySelector('#docPath').textContent")).toBe(
      "artifacts/design.md",
    );

    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabArtifacts", panes: [] });

    await page.click("#tabWorkflow");
    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabWorkflow", panes: ["workflowPane"] });

    await page.goto(`${env.origin}/runs/none`);
    await until("document.body.innerText.includes('No run with this id.')");
  }, 30000);

  test("qa-1 01: a run's page opened on Workflow, then switched to Artifacts, marks design.md's first heading in the outline, the one at the top of the page", async () => {
    const env = await start(standard);
    mkdirSync(join(env.cwd, ".yok", "r1", "artifacts"), { recursive: true });
    writeFileSync(join(env.cwd, ".yok", "r1", "artifacts", "design.md"), DESIGN);

    await page.goto(`${env.origin}/runs/r1`);
    await until("document.querySelector('#docPath').textContent === 'artifacts/design.md'");
    await page.click("#tabArtifacts");
    await until("document.querySelectorAll('#outline button').length === 2");
    expect(
      await evaluate(
        "document.querySelector('#outline button[aria-current=\"true\"]').textContent",
      ),
    ).toBe("Design");
  }, 30000);

  test("SC19: a model call's tokens show once, on its first block; the head adds every call; a session whose tokens could not be read says so", async () => {
    const tokens = (output: number) => ({
      input: 10,
      output,
      cacheRead: 100,
      cacheWrite: 0,
      thinking: 0,
    });
    const env = await start(async (sessions) => {
      await logged(
        sessions,
        SECOND,
        [
          say("s2-ask", "user", "count the files"),
          {
            ...entry("s2-think", { content: { type: "reasoning", value: "listing" } }),
            responseId: "call-1",
          },
          { ...say("s2-say", "agent", "there are 7"), responseId: "call-1" },
        ],
        {
          responses: [
            { id: "call-1", agentId: "main", model: "claude-opus-5-6", tokens: tokens(42) },
            // a call no block points at, as a Codex record can be; it still counts
            { id: "call-2", agentId: "main", tokens: tokens(8) },
          ],
        },
      );
      await sessions.end(SECOND);
      await logged(sessions, THIRD, [say("s3-say", "agent", "old codex reply")], {
        log: { tokensUnavailable: "Codex too old: token counts need Codex 0.153 or later" },
      });
      await sessions.end(THIRD);
    });
    await openTab(env);
    await goTo(SECOND);
    await waitPanel("there are 7");
    expect(await text("#ses-s2-say")).toContain("110 in · 42 out");
    expect(await text("#ses-s2-think")).not.toContain("42 out");
    const facts = await text("dl.ses-facts");
    expect(facts).toContain("TOKENS OUT\n50");
    expect(facts).toContain("TOKENS IN\n220");

    await goTo(THIRD);
    await waitPanel("old codex reply");
    expect(await text("dl.ses-facts")).toContain("not available");
    expect(await text("dl.ses-facts")).toContain("Codex 0.153 or later");
    expect(await text("dl.ses-facts")).not.toContain("TOKENS OUT");
  }, 30000);

  test("SC26: a run with no sessions and a failing list each say so", async () => {
    const env = await start(standard);
    await openTab(env, "r0");
    await waitPanel("a few seconds after its agent starts");

    env.failList.on = true;
    await openTab(env);
    await waitPanel("Could not load this run's sessions");
  }, 30000);
});

describe("PR tab in a browser", () => {
  const ALPHA_URL = "https://github.com/o/alpha/pull/3";
  const BETA_URL = "https://github.com/o/beta/pull/9";
  const GONE_URL = "https://github.com/o/alpha/pull/5";
  const ALPHA_BODY = [
    "# Why this change",
    "",
    "<img src=x onerror=alert(1)>",
    "",
    "![a chart](https://images.example/chart.png)",
    "",
    "See [the plain page](http://example.com/plain) and [the secure page](https://example.com/secure).",
  ].join("\n");
  const pullRequest = (repo: string, url: string, head: string, body: string): PullRequest => ({
    repo: `o/${repo}`,
    number: Number(url.split("/").at(-1)),
    url,
    state: "open",
    title: `Change ${repo}`,
    body,
    branch: "feat",
    base: "main",
    head,
    draft: false,
    fromFork: false,
    author: "ann",
  });
  const THREADS_URL = "https://github.com/o/alpha/pull/7";
  const NO_DIFF_URL = "https://github.com/o/alpha/pull/15";
  const DEEP_URL = "https://github.com/o/deep/pull/17";
  const H0 = "0".repeat(40);
  let origin = "";
  let goneClone = "";
  let stop: () => Promise<void> = async () => {};
  const requests: string[] = [];
  let prs: PullRequest[] = [];
  let threadsOrigin: ReturnType<typeof alphaOrigin> | null = null;
  let discussion: PRDiscussion = { threads: [], comments: [], reviews: [] };
  let discussionReads = 0;
  let storage: IStorage;
  let postComment = async (_pr: string, _body: string): Promise<Result<PRComment>> => ({
    ok: false,
    error: "the fake host writes nothing",
  });

  const pullRequestRun = (id: string): WorkflowRun => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".yok", id, "artifacts"), { recursive: true });
    return {
      id,
      project: id,
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [],
      name: id,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
  };

  beforeAll(async () => {
    storage = memoryStorage();
    const alpha = alphaOrigin();
    const beta = gitOrigin(
      "beta",
      { "web/index.html": "<p>hi</p>\n" },
      { "web/page.css": "body { color: red; }\n" },
    );
    const gone = alphaOrigin();
    goneClone = gone.clone;
    threadsOrigin = alphaOrigin();
    const noDiff = alphaOrigin();
    rmSync(noDiff.clone, { recursive: true, force: true });
    const deep = gitOrigin(
      "deep",
      { "README.md": "# Deep\n" },
      {
        "packages/cli/src/a.ts": "export const a = 1;\n",
        "packages/core/src/index.ts": "export const i = 1;\n",
        "packages/core/src/workflow/done.ts": "export const d = 1;\n",
      },
    );
    const longBody = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i + 1} of the summary.`,
    ).join("\n\n");
    prs = [
      pullRequest("alpha", ALPHA_URL, alpha.featSha, ALPHA_BODY),
      pullRequest("beta", BETA_URL, beta.featSha, "Beta's change."),
      pullRequest("alpha", GONE_URL, gone.featSha, ALPHA_BODY),
      pullRequest("alpha", THREADS_URL, threadsOrigin.featSha, "Threads."),
      pullRequest("alpha", NO_DIFF_URL, noDiff.featSha, "No diff."),
      pullRequest("deep", DEEP_URL, deep.featSha, longBody),
    ];
    const repos = { alpha: alpha.clone, beta: beta.clone };
    await seedPullRequestRun(storage, pullRequestRun("none"), { alpha: alpha.clone }, []);
    await seedPullRequestRun(storage, pullRequestRun("two"), repos, [
      ["alpha", ALPHA_URL],
      ["beta", BETA_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("gone"), { alpha: gone.clone }, [
      ["alpha", GONE_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("threads"), { alpha: threadsOrigin.clone }, [
      ["alpha", THREADS_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("no-diff"), { alpha: noDiff.clone }, [
      ["alpha", NO_DIFF_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("deep"), { deep: deep.clone }, [
      ["deep", DEEP_URL],
    ]);
    // the threads PR again, with an agent question on src/a.ts:20 and its markdown answer
    await seedPullRequestRun(storage, pullRequestRun("asked"), { alpha: threadsOrigin.clone }, [
      ["alpha", THREADS_URL],
    ]);
    const askedRow = (await storage.artifacts.list("asked")).find(
      (row) => row.type === "pull-request",
    );
    const anchor = {
      repo: "alpha",
      path: "src/a.ts",
      side: "new",
      startLine: 20,
      endLine: 20,
      commit: threadsOrigin.featSha,
      snippet: "export const line20 = 2000;",
    } as const;
    await storage.comments.add(
      "asked",
      [
        {
          artifactId: askedRow?.id ?? null,
          audience: "agent",
          kind: "comment",
          text: "Why 2000?",
          anchor,
        },
      ],
      { runState: "finished" },
    );
    await storage.comments.reply("asked", "c1", {
      status: "answered",
      text: "**Bold** and `code`\n- one\n- two",
    });
    // a going run with interaction off and a whole-run question asked before it was turned off
    await seedPullRequestRun(
      storage,
      {
        ...pullRequestRun("whole"),
        sessions: [{ agent: "claude", sessionId: "s1" }],
        terminal: "s1",
        policies: {
          values: { interaction: false, learning: true },
          sources: { interaction: "cli" },
        },
      },
      repos,
      [
        ["alpha", ALPHA_URL],
        ["beta", BETA_URL],
      ],
    );
    await storage.comments.add(
      "whole",
      [{ artifactId: null, audience: "agent", kind: "global", text: "Why two repos?" }],
      { runState: "running" },
    );
    const { host } = fakeHost("");
    const deps: PullRequestDeps = {
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      sessions: memorySessionStore(),
      log: noopLogger,
      now: () => new Date(),
      storage,
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
      gitHost: async () => ({
        ok: true,
        value: {
          ...fakePullRequests(prs, "github", () => {
            discussionReads += 1;
            return discussion;
          }),
          post: (pr, body) => postComment(pr, body),
        },
      }),
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: false,
    };
    const app = new Hono()
      .use("*", async (c, next) => {
        requests.push(c.req.path);
        await next();
      })
      .route("/", viewerRoutes(deps))
      .route("/", pullRequestRoutes(deps));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
    origin = `http://localhost:${server.port}`;
    stop = async () => {
      await server.stop(true);
      await storage.close();
    };
  });

  afterAll(() => stop());

  const openTab = async (
    run: string,
    tab: "description" | "code" | "as-opened" = "code",
  ): Promise<void> => {
    await page.goto(`${origin}/runs/${run}`);
    await page.locator("#tabPr").click();
    if (tab !== "as-opened") await page.locator(`.pr-tab[data-tab="${tab}"]`).click();
  };

  const diffBox = (path: string) =>
    page.locator(".diffbox").filter({ has: page.locator(`[data-title] bdi:text-is("${path}")`) });

  const titles = () => page.locator(".diffbox [data-title]").allTextContents();

  test("each folder level of the PR's file tree sits further right than its parent, and an open long summary shows whole with no scrollbar of its own", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openTab("deep");
    await page.locator(".pr-files .file-btn").first().waitFor();
    const left = (text: string): Promise<number> =>
      page
        .locator(".pr-files :is(button.folder, .file-btn .name)", { hasText: text })
        .first()
        .evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return Math.round(range.getBoundingClientRect().left);
        });
    const packages = await left("packages");
    const coreSrc = await left("core/src");
    const workflow = await left("workflow");
    const index = await left("index.ts");
    const done = await left("done.ts");
    expect(coreSrc).toBeGreaterThan(packages);
    expect(workflow).toBeGreaterThan(coreSrc);
    expect(index).toBeGreaterThan(coreSrc);
    expect(done).toBeGreaterThan(workflow);

    await page.locator('.pr-tab[data-tab="description"]').click();
    const body = page.locator(".pr-desc-body");
    expect(await body.textContent()).toContain("Paragraph 60 of the summary.");
    const overflow = await body.evaluate((node) => node.scrollHeight - node.clientHeight);
    expect(overflow).toBeLessThanOrEqual(1);
  }, 30000);

  test("SC9113: the PR tab shows for a run with pull requests, and draws either PR's description, tree and side-by-side diff with no request off the server", async () => {
    const leaving: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(origin)) leaving.push(request.url());
    });

    const noneList = page.waitForResponse((res) => res.url().endsWith("/runs/none/pull-requests"));
    await page.goto(`${origin}/runs/none`);
    expect((await noneList).status()).toBe(200);
    expect(await page.locator("#tabPr").isHidden()).toBe(true);

    await openTab("two", "description");
    const picker = page.locator(".repo-pick");
    expect(await picker.locator("option").allTextContents()).toEqual([
      "alpha · #3 · feat → main",
      "beta · #9 · feat → main",
    ]);
    expect(await picker.inputValue()).toBe("alpha");

    const description = page.locator(".pr-desc-body");
    expect(await page.locator(".pr-title").textContent()).toBe("Change alpha");
    expect(await page.locator(".pr-about").textContent()).toBe("Openfeat → mainby ann#3 on GitHub");
    expect(await description.locator("h1").textContent()).toBe("Why this change");
    expect(await description.locator("img").count()).toBe(0);
    expect(await description.textContent()).toContain("<img src=x onerror=alert(1)>");
    const chart = description.locator("a", { hasText: "a chart" });
    expect(await chart.getAttribute("href")).toBe("https://images.example/chart.png");
    expect(await description.locator("a", { hasText: "the plain page" }).count()).toBe(0);
    expect(await description.textContent()).toContain("the plain page");
    const secure = description.locator("a", { hasText: "the secure page" });
    expect(await secure.getAttribute("href")).toBe("https://example.com/secure");
    expect(await secure.getAttribute("target")).toBe("_blank");

    await page.locator('.pr-tab[data-tab="code"]').click();
    const tree = page.locator(".pr-files");
    expect(await tree.locator("button.folder").allTextContents()).toEqual([
      "▾ docs",
      "▾ lib",
      "▾ src",
    ]);
    expect(await tree.locator('.file-btn[title="src/a.ts"]').textContent()).toBe("a.ts+2−1");
    expect(await tree.locator('.file-btn[title="docs/y.md"]').textContent()).toBe("y.md+0−0");
    const src = tree.locator("button.folder", { hasText: "src" });
    await src.click();
    expect(await tree.locator('.file-btn[title="src/a.ts"]').isHidden()).toBe(true);
    expect(await src.getAttribute("aria-expanded")).toBe("false");
    await src.click();
    expect(await tree.locator('.file-btn[title="src/a.ts"]').isVisible()).toBe(true);

    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await titles()).toEqual(["docs/y.md", "lib/tool.rb", "src/a.ts"]);
    const header = diffBox("src/a.ts").locator("[data-diffs-header]");
    expect(await header.evaluate((node) => getComputedStyle(node).position)).toBe("sticky");
    expect(await diffBox("src/a.ts").locator('pre[data-diff-type="split"] code').count()).toBe(2);
    const tokens = '[data-line] span[style*="--diffs-token"]';
    expect(await diffBox("src/a.ts").locator(tokens).count()).toBeGreaterThan(0);
    await diffBox("lib/tool.rb").locator("[data-line]").first().waitFor();
    expect(await diffBox("lib/tool.rb").locator(tokens).count()).toBe(0);

    await picker.selectOption("beta");
    await until("[...document.querySelectorAll('.diffbox')].length === 1");
    expect(await titles()).toEqual(["web/page.css"]);

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator(".diffbox").first().waitFor();
    expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
    expect(await evaluate("localStorage.getItem('yok-viewer:pull-request:two')")).toBe("beta");
    // the run page already loads its web fonts from Google; the PR tab adds no other origin
    expect(
      leaving.filter((url) => !/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(url)),
    ).toEqual([]);
  }, 30000);

  test("SC9114: one column is remembered, folding and the tree open files, the panel icons switch, unchanged lines load, and a refresh draws one tab", async () => {
    await openTab("two");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    const aTs = diffBox("src/a.ts");
    expect(await aTs.locator("pre").getAttribute("data-diff-type")).toBe("split");

    const unified = page.locator('button[data-style="unified"]');
    await unified.click();
    await until(
      "[...document.querySelectorAll('.diffbox diffs-container')].flatMap((box) => [...box.shadowRoot.querySelectorAll('pre')]).every((pre) => pre.dataset.diffType === 'single')",
    );
    expect(await unified.getAttribute("aria-pressed")).toBe("true");
    await page.reload();
    await page.locator("#tabPr").click();
    await aTs.locator("[data-line]").first().waitFor();
    expect(await aTs.locator("pre").getAttribute("data-diff-type")).toBe("single");
    expect(await page.locator('button[data-style="unified"]').getAttribute("aria-pressed")).toBe(
      "true",
    );

    const foldAll = page.locator(".fold-all");
    await foldAll.click();
    await until(
      "[...document.querySelectorAll('.diffbox')].every((box) => !box.querySelector('diffs-container').shadowRoot.querySelector('pre'))",
    );
    expect(await foldAll.getAttribute("aria-label")).toBe("Expand all");
    await page.locator('button[aria-label="Expand src/a.ts"]').click();
    await aTs.locator("pre").waitFor();
    expect(await diffBox("lib/tool.rb").locator("pre").count()).toBe(0);

    await page.locator('.file-btn[title="lib/tool.rb"]').click();
    await diffBox("lib/tool.rb").locator("pre").waitFor();
    await until(
      "(() => { const box = [...document.querySelectorAll('.diffbox')][1].getBoundingClientRect(); const pane = document.querySelector('.pr-body').getBoundingClientRect(); return box.top >= pane.top - 1 && box.top < pane.bottom; })()",
    );

    // the bar's own icons after the layout pair: comments in code, fold all, files, comments panel
    const barIcon = (index: number) => page.locator(".pr-code-only > .icon-btn").nth(index);
    for (const [index, name, panel] of [
      [2, "files", ".pr-files"],
      [3, "comments panel", ".pr-panel"],
    ] as const) {
      const button = barIcon(index);
      expect(await button.getAttribute("aria-label")).toBe(`Hide ${name}`);
      await button.click();
      expect(await page.locator(panel).isHidden()).toBe(true);
      expect(await button.getAttribute("aria-label")).toBe(`Show ${name}`);
      await button.click();
      expect(await page.locator(panel).isVisible()).toBe(true);
      expect(await button.getAttribute("aria-label")).toBe(`Hide ${name}`);
    }

    const codeComments = barIcon(0);
    expect(await codeComments.getAttribute("aria-label")).toBe("Hide comments in code");
    await codeComments.click();
    expect(await codeComments.getAttribute("aria-pressed")).toBe("true");
    expect(await codeComments.getAttribute("aria-label")).toBe("Show comments in code");

    requests.length = 0;
    expect(await aTs.locator('[data-line="16"]').count()).toBe(0);
    await aTs.locator("[data-expand-button]:visible").first().click();
    await aTs.locator('[data-line="16"]').waitFor();
    expect(requests.some((path) => path.startsWith("/runs/two/pull-requests/alpha/file"))).toBe(
      true,
    );

    await evaluate("import('/assets/pr-page.js').then((m) => m.refreshPullRequestTab())");
    await aTs.locator("[data-line]").first().waitFor();
    expect(await page.locator(".pr-bar").count()).toBe(1);
    expect(await page.locator(".repo-pick").inputValue()).toBe("alpha");
    expect(await titles()).toEqual(["docs/y.md", "lib/tool.rb", "src/a.ts"]);
  }, 30000);

  test("SC9115: with the checkout gone, the tab shows the description and says why there is no diff", async () => {
    await openTab("gone");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    rmSync(goneClone, { recursive: true, force: true });

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator(".pr-desc-body").waitFor();
    expect(await page.locator(".pr-desc-body h1").textContent()).toBe("Why this change");
    expect(await page.locator(".pr-diffs .empty").textContent()).toBe(
      "The checkout of alpha is gone, so its changes cannot be shown.",
    );
  }, 30000);

  test("the tab opens on Description with the code controls hidden, Code shows the tree, diffs, counts and controls, and Refresh keeps the tab", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.removeItem("yok-viewer:pr-tab"));
    await openTab("two", "as-opened");
    await page.locator(".pr-tabs").waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
    const tabs = page.locator(".pr-tabs .pr-tab");
    expect(await tabs.allTextContents()).toEqual(["Description", "Code 3 files +4 −1"]);
    expect(await page.locator(".pr-desc-body").isVisible()).toBe(true);
    expect(await page.locator(".pr-files").isHidden()).toBe(true);
    expect(await page.locator(".pr-code-only").isHidden()).toBe(true);
    expect(await page.locator(".pr-panel").isVisible()).toBe(true);

    await tabs.nth(1).click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await page.locator(".pr-desc-body").isHidden()).toBe(true);
    expect(await page.locator(".pr-files").isVisible()).toBe(true);
    expect(await page.locator(".pr-panel").isVisible()).toBe(true);
    expect(await page.locator('.pr-code-only [data-style="split"]').isVisible()).toBe(true);
    expect(await page.locator(".pr-code-only > .icon-btn").count()).toBe(4);

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await tabs.nth(1).getAttribute("aria-selected")).toBe("true");
    expect(await page.locator(".pr-desc-body").isHidden()).toBe(true);

    await page.locator(".repo-pick").selectOption("beta");
    await diffBox("web/page.css").waitFor();
    expect(await tabs.nth(1).getAttribute("aria-selected")).toBe("true");
    await page.locator(".repo-pick").selectOption("alpha");
  }, 30000);

  const prComment = (id: string, body: string, minutesAgo: number): PRComment => ({
    id,
    author: id === "IC_1" ? "eve" : "sam",
    trusted: true,
    byYok: false,
    body,
    url: `${THREADS_URL}#discussion_r${id}`,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  type Thread = PRDiscussion["threads"][number];
  const prThread = (fields: Partial<Thread>): Thread => ({
    id: "PRRT_RANGE",
    path: "src/a.ts",
    line: 20,
    startLine: 18,
    originalLine: 20,
    side: "new",
    onFile: false,
    originalCommit: threadsOrigin?.featSha ?? "",
    diffHunk:
      "@@ -17,4 +17,4 @@\n export const line17 = 17;\n export const line18 = 18;\n export const line19 = 19;\n-export const line20 = 20;\n+export const line20 = 2000;",
    outdated: false,
    resolved: false,
    comments: [prComment("11", "Why **2000**?", 90), prComment("12", "It is the new limit.", 30)],
    ...fields,
  });
  const rangeThread = () => prThread({});
  const cardIn = (slot: string) => diffBox("src/a.ts").locator(`[slot="${slot}"] .card.thread`);
  const teamCount = () => page.locator('.pr-panel button[data-tab="team"] .count');

  test("SC9608: Comment on GitHub from the top bar posts as typed to the picked repository's PR, which the open tab shows, and the whole-run question stays under Whole run", async () => {
    const posted: (readonly [string, string])[] = [];
    let refuse = true;
    postComment = async (pr, body) => {
      posted.push([pr, body]);
      if (refuse) return { ok: false, error: "Resource not accessible by integration" };
      const comment = { ...prComment("IC_9", body, 0), url: `${BETA_URL}#issuecomment-9` };
      discussion = { ...discussion, comments: [...discussion.comments, comment] };
      return { ok: true, value: comment };
    };
    discussion = { threads: [], comments: [], reviews: [] };
    await page.goto(`${origin}/runs/whole`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:whole", "beta"));
    await openTab("whole");
    await page.locator(".diffbox").first().waitFor();

    await page.locator("#askBtn").click();
    await page.locator("#askMenu").waitFor();
    expect(await page.locator("#askGitHubPr").textContent()).toBe("#9 · beta");
    expect(await page.locator("#askAgentBtn").isDisabled()).toBe(true);
    await page.locator("#askGitHubBtn").click();
    expect(await page.locator("#askFormTitle").textContent()).toBe("Comment on GitHub · #9 · beta");
    await page.locator("#askFormText").fill("Looks good overall.");
    await page.locator("#askForm button[type=submit]").click();
    await page
      .locator("#askFormError", { hasText: "Resource not accessible by integration" })
      .waitFor();
    expect(await page.locator("#askFormText").inputValue()).toBe("Looks good overall.");

    refuse = false;
    await page.locator("#askForm button[type=submit]").click();
    await page.locator("#askForm").waitFor({ state: "hidden" });
    expect(posted).toEqual([
      [BETA_URL, "Looks good overall."],
      [BETA_URL, "Looks good overall."],
    ]);
    expect((await storage.comments.list("whole")).map((c) => c.text)).toEqual(["Why two repos?"]);
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page
      .locator(".pr-desc-pane > .pr-threads .card.thread", { hasText: "Looks good overall." })
      .waitFor();

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await page.locator("#tabArtifacts").click();
    await page.locator("#threadsPanel .card", { hasText: "Why two repos?" }).waitFor();
    expect(await page.locator("#threadsPanel [data-tab=agent] .count").textContent()).toBe("1");
    expect(await page.locator("#threadsPanel details.outdated").count()).toBe(0);
  }, 30000);

  test("SC9705: on the PR tab a GitHub thread, a review and an agent question are the same card, the agent's markdown shows formatted, the panel's Agent and Team tabs list compact cards, and Go to line rings the inline card", async () => {
    discussion = {
      threads: [
        prThread({ id: "PRRT_LINE", startLine: null }),
        prThread({
          id: "PRRT_OLD",
          originalCommit: H0,
          outdated: true,
          comments: [prComment("41", "Old remark.", 300)],
        }),
      ],
      comments: [],
      reviews: [{ ...prComment("PRR_1", "Please split this.", 100), state: "CHANGES_REQUESTED" }],
    };
    await openTab("asked");

    // O9: one card shape under the line and above the changes
    const underLine = cardIn("annotation-additions-20");
    await underLine.nth(1).waitFor();
    expect(await underLine.evaluateAll((cards) => cards.map((card) => card.className))).toEqual([
      "card thread team inline",
      "card thread agent inline",
    ]);
    expect(await underLine.locator(".card-head").allTextContents()).toEqual([
      "src/a.ts:20",
      "src/a.ts:20",
    ]);
    const github = underLine.nth(0);
    expect(await github.locator(".avatar").allTextContents()).toEqual(["S", "S"]);
    expect(await github.locator(".who").allTextContents()).toEqual(["sam", "sam"]);
    expect(await github.locator(".when").first().textContent()).toBe("1h ago");
    expect(await github.locator(".replies .msg .md p").textContent()).toBe("It is the new limit.");
    const question = underLine.nth(1);
    expect(await question.locator(".who").allTextContents()).toEqual(["You", "Agent"]);
    expect(await question.locator(".when").allTextContents()).toEqual(["just now", "just now"]);
    expect(await question.locator(".replies .msg.agent .avatar.agent").textContent()).toBe("A");
    const review = page.locator(".pr-desc-pane > .pr-threads .card.thread.inline");
    expect(await review.locator(".card-head").textContent()).toBe("Whole PR");
    expect(await review.locator(".chip").textContent()).toBe("Changes requested");

    // O10: the agent's reply as formatted markdown
    const answer = question.locator(".replies .msg.agent .md");
    expect(await answer.locator("strong").textContent()).toBe("Bold");
    expect(await answer.locator("code").textContent()).toBe("code");
    expect(await answer.locator("li").allTextContents()).toEqual(["one", "two"]);

    // O11: Agent and Team tabs of compact cards, Outdated folded
    const panel = page.locator(".pr-panel");
    expect(await panel.locator(".threads-tabs button").allTextContents()).toEqual([
      "Agent 1",
      "Team 2",
    ]);
    const entries = panel.locator(".threads-body > .card.thread.compact");
    expect(await entries.locator(".card-head").allTextContents()).toEqual([
      "Whole PR",
      "src/a.ts:20",
    ]);
    expect(await entries.locator(".btn.go").allTextContents()).toEqual([
      "Go to comment",
      "Go to line",
    ]);
    const outdated = panel.locator("details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    expect(await outdated.getAttribute("open")).toBeNull();
    expect(await panel.locator(".tab-note").textContent()).toBe(
      "Posted on GitHub. Your team can read these.",
    );
    await panel.locator('button[data-tab="agent"]').click();
    expect(await panel.locator(".tab-note").textContent()).toBe(
      "Between you and the run's agent. Never posted to GitHub.",
    );
    expect(await entries.locator(".card-head").allTextContents()).toEqual(["src/a.ts:20"]);
    expect(await entries.locator(".status").textContent()).toBe("1 reply · Answered");
    await panel.locator('button[data-tab="team"]').click();

    // O12: Go to line scrolls the inline card into view and rings it
    await page.locator(".pr-body").evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
    await entries.filter({ hasText: "src/a.ts:20" }).locator(".btn.go").click();
    await until(
      "(() => { const card = document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card.thread.team'); const pane = document.querySelector('.pr-body').getBoundingClientRect(); const box = card.getBoundingClientRect(); return card.classList.contains('focus') && box.top >= pane.top && box.bottom <= pane.bottom; })()",
    );
  }, 30000);

  test("SC9720 O44: on the PR tab, Resolve on agent question c1's card folds it, the Agent tab's count drops by one, and a reload keeps it resolved", async () => {
    discussion = { threads: [], comments: [], reviews: [] };
    try {
      await openTab("asked");
      const question = cardIn("annotation-additions-20").and(page.locator(".agent"));
      await question.locator(".replies").waitFor();
      const agentCount = page.locator('.pr-panel button[data-tab="agent"] .count');
      expect(await agentCount.textContent()).toBe("1");

      await question.locator(".card-foot button", { hasText: "Resolve" }).click();
      const folded = cardIn("annotation-additions-20").and(page.locator(".agent.resolved"));
      await folded.waitFor();
      const looks = async () => ({
        messages: await folded.locator(".msg").count(),
        foot: await folded.locator(".card-foot").textContent(),
        agentCount: await agentCount.textContent(),
      });
      const resolved = { messages: 1, foot: "Resolved · AnsweredUnresolve", agentCount: "0" };
      expect(await looks()).toEqual(resolved);
      expect((await storage.comments.list("asked"))[0]?.status).toBe("answered");

      await page.reload();
      await openTab("asked");
      await folded.waitFor();
      expect(await looks()).toEqual(resolved);
    } finally {
      await storage.comments.setResolved("asked", "c1", false);
    }
  }, 30000);

  test("SC9707 (SC9208): GitHub threads sit under their lines and above their file, with whole-PR comments on Description, with an Agent/Team panel and a folded Outdated section", async () => {
    const imageRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://images.example/")) imageRequests.push(request.url());
    });
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    discussion = {
      threads: [
        rangeThread(),
        prThread({
          id: "PRRT_ONE",
          line: 41,
          startLine: null,
          originalLine: 41,
          resolved: true,
          comments: [prComment("21", "Fine.", 60)],
        }),
        prThread({
          id: "PRRT_FILE",
          path: "lib/tool.rb",
          line: null,
          startLine: null,
          originalLine: null,
          onFile: true,
          diffHunk: "",
          comments: [prComment("31", "Move this into src.", 50)],
        }),
        prThread({
          id: "PRRT_OLD",
          originalCommit: H0,
          outdated: true,
          comments: [prComment("41", "Old remark.", 300)],
        }),
      ],
      comments: [
        prComment(
          "IC_1",
          "<img src=x onerror=alert(1)> [bad](javascript:alert(1)) [good](https://example.com) ![a chart](https://images.example/chart.png) [![a shield](https://images.example/shield.svg)](https://ci.example/run)",
          120,
        ),
      ],
      reviews: [{ ...prComment("PRR_1", "Looks right.", 100), state: "APPROVED" }],
    };
    await openTab("threads");

    const range = cardIn("annotation-additions-20");
    await range.waitFor();
    expect(await range.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await range.locator(".avatar").first().textContent()).toBe("S");
    expect(await range.locator(".who").allTextContents()).toEqual(["sam", "sam"]);
    expect(await range.locator(".when").first().textContent()).toBe("1h ago");
    expect(await range.locator(".md strong").textContent()).toBe("2000");
    expect(await range.locator(".replies .md p").textContent()).toBe("It is the new limit.");
    expect(await range.locator(".card-foot button").textContent()).toBe("Resolve");

    const one = cardIn("annotation-additions-41");
    expect(await one.locator(".card-head").textContent()).toBe("src/a.ts:41");
    expect(await one.locator(".md p").allTextContents()).toEqual(["Fine."]);
    expect(await one.locator(".who").textContent()).toBe("sam");
    expect(await one.locator(".reply-box").count()).toBe(0);
    expect(await one.locator(".card-foot").textContent()).toBe("ResolvedUnresolve");

    const fileThread = page.locator(".file-threads .card.thread");
    expect(await fileThread.locator(".md p").textContent()).toBe("Move this into src.");
    const above = await diffBox("lib/tool.rb").evaluate(
      (box) => box.previousElementSibling?.querySelector(".card.thread .md")?.textContent ?? "",
    );
    expect(above.trim()).toBe("Move this into src.");

    const top = page.locator(".pr-desc-pane > .pr-threads .card.thread");
    expect(await top.count()).toBe(2);
    expect(await top.locator(".card-foot button").count()).toBe(0);
    const review = top.filter({ has: page.locator(".chip", { hasText: "Approved" }) });
    expect(await review.locator(".md p").textContent()).toBe("Looks right.");
    const unsafe = top.filter({ has: page.locator(".who", { hasText: "eve" }) });
    expect(await unsafe.locator("img").count()).toBe(0);
    expect(await unsafe.textContent()).toContain("<img src=x onerror=alert(1)>");
    expect(await unsafe.locator("a", { hasText: "a chart" }).getAttribute("href")).toBe(
      "https://images.example/chart.png",
    );
    expect(await unsafe.locator('a[href="https://ci.example/run"]').textContent()).toBe("a shield");
    expect(await unsafe.locator('a[href="https://images.example/shield.svg"]').count()).toBe(0);
    expect(imageRequests).toEqual([]);
    expect(await unsafe.locator("a", { hasText: "bad" }).count()).toBe(0);
    expect(await unsafe.textContent()).toContain("bad");
    expect(await unsafe.locator("a", { hasText: "good" }).getAttribute("href")).toBe(
      "https://example.com",
    );

    const panel = page.locator(".pr-panel");
    expect(await teamCount().textContent()).toBe("4");
    const entries = panel.locator(".threads-body > .card.thread.compact");
    expect(await entries.locator(".card-head").allTextContents()).toEqual([
      "Whole PR",
      "Whole PR",
      "lib/tool.rb · whole file",
      "src/a.ts:18-20",
      "src/a.ts:41",
    ]);
    const rangeEntry = entries.filter({ hasText: "src/a.ts:18-20" });
    expect(await rangeEntry.locator(".who").first().textContent()).toBe("sam");
    expect(await rangeEntry.locator(".md p").first().textContent()).toBe("Why 2000?");
    expect(await rangeEntry.locator(".status").textContent()).toBe("1 reply · On GitHub");
    expect(await entries.filter({ hasText: "src/a.ts:41" }).locator(".status").textContent()).toBe(
      "Resolved",
    );

    const outdated = panel.locator("details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    expect(await outdated.getAttribute("open")).toBeNull();
    await outdated.locator("summary").click();
    const old = outdated.locator(".card.thread");
    expect(await old.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${H0.slice(0, 7)}`,
    );
    expect(await old.locator(".snippet").textContent()).toContain("+export const line20 = 2000;");
    expect(await old.locator(".md p").textContent()).toBe("Old remark.");

    await panel.locator('button[data-tab="agent"]').click();
    expect(await panel.locator('button[data-tab="agent"] .count').textContent()).toBe("0");
    expect(await panel.locator(".threads-body .empty").textContent()).toBe(
      "Nothing current. Pick some code and press Ask agent.",
    );
    await panel.locator('button[data-tab="team"]').click();

    const toggle = page.locator(".pr-code-only > .icon-btn").nth(0);
    await toggle.click();
    await until("!document.querySelector('.diffbox [data-annotation-slot] .card.thread')");
    expect(await fileThread.isHidden()).toBe(true);
    expect(await teamCount().textContent()).toBe("4");
    // whole-PR comments sit on the Description tab, which hiding comments in code leaves alone
    await page.locator('.pr-tab[data-tab="description"]').click();
    expect(await top.first().isVisible()).toBe(true);

    // pressed from Description, Go to line brings the Code tab up
    await entries.filter({ hasText: "src/a.ts:18-20" }).locator(".btn.go").click();
    await range.waitFor();
    expect(await toggle.getAttribute("aria-label")).toBe("Hide comments in code");
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("code");
    await until(
      "(() => { const card = document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card'); const pane = document.querySelector('.pr-body').getBoundingClientRect(); const box = card.getBoundingClientRect(); return box.top >= pane.top && box.bottom <= pane.bottom; })()",
    );
    await entries.filter({ hasText: "Whole PR" }).first().locator(".btn.go").click();
    await top.first().waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
    expect(dialogs).toBe(0);
  }, 30000);

  test("with no checkout to diff, each current GitHub thread shows as a whole card on Description, with its place, GitHub's snippet, every reply and its Resolve button", async () => {
    discussion = {
      threads: [
        rangeThread(),
        prThread({
          id: "PRRT_FILE",
          path: "lib/tool.rb",
          line: null,
          startLine: null,
          originalLine: null,
          onFile: true,
          diffHunk: "",
          comments: [prComment("31", "Move this into src.", 50)],
        }),
      ],
      comments: [],
      reviews: [],
    };
    await openTab("no-diff");
    await page.locator(".pr-diffs .empty").waitFor();

    await page.locator('.pr-tab[data-tab="description"]').click();
    const cards = page.locator(".pr-desc-pane > .pr-threads .card.thread");
    await cards.first().waitFor();
    expect(await cards.locator(".card-head").allTextContents()).toEqual([
      "lib/tool.rb · whole file",
      "src/a.ts:18-20",
    ]);
    const range = cards.filter({ hasText: "src/a.ts:18-20" });
    expect(await range.locator(".snippet").textContent()).toContain("+export const line20 = 2000;");
    expect(await range.locator(".md strong").textContent()).toBe("2000");
    expect(await range.locator(".replies .md p").textContent()).toBe("It is the new limit.");
    expect(await range.locator(".card-foot button").textContent()).toBe("Resolve");

    // with no diff there is no line to show on Code, so Go to line stays on Description
    await page.locator('.pr-tab[data-tab="code"]').click();
    await page
      .locator(".pr-panel .threads-body > .card.thread.compact")
      .filter({ hasText: "src/a.ts:18-20" })
      .locator(".btn.go")
      .click();
    await cards.first().waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
  }, 30000);

  test("a review written in GitHub's HTML reads as on GitHub: its pictures are links named by their alt text, its details fold, and no raw tag shows", async () => {
    const imageRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://images.example/")) imageRequests.push(request.url());
    });
    discussion = {
      threads: [],
      comments: [
        prComment(
          "IC_X",
          [
            '<picture><img alt="Medium" src="https://images.example/medium.svg" align="absmiddle"></picture> **Runs are misreported**',
            "",
            "<details><summary>Commands</summary>",
            "",
            "Re-review: `@xhawk-ai review again`",
            "",
            "</details>",
            "",
            '<sub>Reviewed by <a href="https://xhawk.example">XHawk</a></sub>',
          ].join("\n"),
          30,
        ),
      ],
      reviews: [],
    };
    await openTab("threads", "description");
    const card = page.locator(".pr-desc-pane > .pr-threads .card.thread", {
      hasText: "Runs are misreported",
    });
    await card.waitFor();
    expect(await card.locator("a", { hasText: "Medium" }).getAttribute("href")).toBe(
      "https://images.example/medium.svg",
    );
    expect(await card.locator("details summary").textContent()).toBe("Commands");
    expect(await card.locator("sub a", { hasText: "XHawk" }).getAttribute("href")).toBe(
      "https://xhawk.example",
    );
    expect(await card.textContent()).not.toMatch(/<picture|<details|<sub/);
    expect(await card.locator("img").count()).toBe(0);
    expect(imageRequests).toEqual([]);
  }, 30000);

  test("the PR tab's header links to the pull request on GitHub, in a new tab, and follows the repository picked", async () => {
    const link = page.locator(".pr-about a", { hasText: "on GitHub" });
    await openTab("threads");
    expect(await link.getAttribute("href")).toBe(THREADS_URL);
    expect(await link.getAttribute("target")).toBe("_blank");
    expect(await link.getAttribute("rel")).toBe("noreferrer");

    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "beta"));
    await openTab("two");
    expect(await link.getAttribute("href")).toBe(BETA_URL);
  }, 30000);

  test("SC9209: Refresh reads GitHub again and never polls; after a new head a thread stays under its lines while GitHub calls it current, and moves to Outdated once GitHub says so", async () => {
    const source = threadsOrigin;
    if (source === null) throw new Error("no threads origin");
    discussion = { threads: [rangeThread()], comments: [], reviews: [] };
    await openTab("threads");
    discussionReads = 0;
    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await cardIn("annotation-additions-20").waitFor();
    expect(await teamCount().textContent()).toBe("1");
    await page.waitForTimeout(3000);
    expect(discussionReads).toBe(1);

    git(source.source, "checkout", "-q", "feat");
    writeTree(source.source, { "src/b.ts": "export const b = 1;\n" });
    git(source.source, "add", ".");
    git(source.source, "commit", "-qm", "more");
    git(source.source, "push", "-q", source.bare, "feat");
    const newHead = git(source.source, "rev-parse", "HEAD");
    prs = prs.map((pr) => (pr.url === THREADS_URL ? { ...pr, head: newHead } : pr));

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await diffBox("src/b.ts").waitFor();
    await cardIn("annotation-additions-20").waitFor();
    expect(discussionReads).toBe(2);
    expect(await teamCount().textContent()).toBe("1");
    expect(await page.locator(".pr-panel details.outdated").count()).toBe(0);

    discussion = { ...discussion, threads: [prThread({ line: null, outdated: true })] };
    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await until("document.querySelector('.pr-panel details.outdated') !== null");
    expect(await page.locator(".diffbox [data-annotation-slot] .card.thread").count()).toBe(0);
    expect(await teamCount().textContent()).toBe("0");
    const outdated = page.locator(".pr-panel details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    await outdated.locator("summary").click();
    expect(await outdated.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${source.featSha.slice(0, 7)}`,
    );
    expect(await outdated.locator(".snippet").textContent()).toContain(
      "+export const line20 = 2000;",
    );
  }, 30000);

  test("SC10: a question on the old side of a renamed file keeps the line as src/old.ts had it, filed under src/new.ts", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `export const n${i + 1} = ${i + 1};`);
    const renamed = gitOrigin(
      "renamed",
      { "src/old.ts": `${lines.join("\n")}\n` },
      {
        "src/old.ts": null,
        "src/new.ts": `${lines.map((l, i) => (i === 4 ? "export const n5 = 50;" : l)).join("\n")}\n`,
      },
    );
    const url = "https://github.com/o/alpha/pull/11";
    prs = [...prs, pullRequest("alpha", url, renamed.featSha, "Renames old.ts.")];
    const live = { sessions: [{ agent: "claude" as const, sessionId: "s1" }], terminal: "s1" };
    await seedPullRequestRun(
      storage,
      { ...pullRequestRun("renamed"), ...live },
      { alpha: renamed.clone },
      [["alpha", url]],
    );
    discussion = { threads: [], comments: [], reviews: [] };
    await openTab("renamed");
    const oldLine = diffBox("src/new.ts").locator('code[data-deletions] [data-column-number="5"]');
    await oldLine.waitFor();
    const box = await oldLine.boundingBox();
    if (box === null) throw new Error("the old line 5 is not on screen");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    const choices = page.locator("#prChoices");
    await choices.getByRole("menuitem", { name: "Ask agent" }).click();
    await page.locator("#prComposer textarea").fill("Why 5?");
    await page.keyboard.press("ControlOrMeta+Enter");

    for (let i = 0; i < 50 && (await storage.comments.list("renamed")).length === 0; i++) {
      await Bun.sleep(100);
    }
    const [asked] = await storage.comments.list("renamed");
    expect(asked?.anchor).toMatchObject({
      path: "src/new.ts",
      side: "old",
      snippet: "export const n5 = 5;",
    });
  }, 30000);

  test("SC10: when two loads of the PR tab overlap, only the one started last draws", async () => {
    const title = (text: string) => (pr: PullRequest) =>
      pr.url === ALPHA_URL ? { ...pr, title: text } : pr;
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const summary = page.locator(".pr-title");
    await summary.waitFor();

    // the first view answer after this is read at once but handed to the page only when released
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = () => {};
    const read = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    let delivered: Promise<void> = Promise.resolve();
    let holding = true;
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      if (!holding) return route.continue();
      holding = false;
      const response = await route.fetch();
      delivered = held.then(() => route.fulfill({ response }));
      fetched();
      await delivered;
    });
    postComment = async (_pr, body) => ({ ok: true, value: prComment("IC_10", body, 0) });
    try {
      await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
      await read;
      prs = prs.map(title("Change alpha, read again"));
      await page.locator("#askBtn").click();
      await page.locator("#askGitHubBtn").click();
      await page.locator("#askFormText").fill("Read it again.");
      await page.locator("#askForm button[type=submit]").click();
      await page.locator(".pr-title", { hasText: "read again" }).waitFor();

      release();
      await delivered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await summary.textContent()).toBe("Change alpha, read again");
    } finally {
      prs = prs.map(title("Change alpha"));
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC10: when two re-reads of the run's pull requests overlap, the older list draws nothing once it arrives", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    await page.locator(".pr-title").waitFor();

    // the list read the first post starts is read at once but handed to the page only when
    // released; the Ask menu reads the list too, so holding is switched on just before that post
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = () => {};
    const read = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    let delivered: Promise<void> = Promise.resolve();
    let holding = false;
    await page.route("**/runs/two/pull-requests", async (route) => {
      if (!holding) return route.continue();
      holding = false;
      const response = await route.fetch();
      delivered = held.then(() => route.fulfill({ response }));
      fetched();
      await delivered;
    });
    let views = 0;
    await page.route("**/runs/two/pull-requests/alpha", (route) => {
      views += 1;
      return route.continue();
    });
    postComment = async (_pr, body) => ({ ok: true, value: prComment("IC_11", body, 0) });
    const comment = async (text: string, hold: boolean) => {
      await page.locator("#askBtn").click();
      await page.locator("#askGitHubBtn").click();
      await page.locator("#askFormText").fill(text);
      holding = hold;
      await page.locator("#askForm button[type=submit]").click();
      await page.locator("#askForm").waitFor({ state: "hidden" });
    };
    try {
      await comment("First.", true);
      await read;
      await comment("Second.", false);
      for (let i = 0; i < 50 && views === 0; i++) await Bun.sleep(100);
      expect(views).toBe(1);

      release();
      await delivered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(views).toBe(1);
      expect(await page.locator(".pr-title").isVisible()).toBe(true);
    } finally {
      release();
      await page.unroute("**/runs/two/pull-requests");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC5: a merge of alpha that GitHub accepts after the person picked beta leaves beta on screen, unmarked, and alpha unread", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered: Promise<void> = Promise.resolve();
    await page.route("**/runs/two/pull-requests/alpha/merge", async (route) => {
      answered = held.then(() => route.fulfill({ status: 200, json: {} }));
      await answered;
    });
    let views = 0;
    await page.route("**/runs/two/pull-requests/alpha", (route) => {
      views += 1;
      return route.continue();
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await page.locator(".repo-pick").selectOption("beta");
      await diffBox("web/page.css").waitFor();
      const viewsBefore = views;

      release();
      await answered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await titles()).toEqual(["web/page.css"]);
      expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(0);
      expect(views).toBe(viewsBefore);
    } finally {
      release();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC6: a merge of alpha that GitHub accepts while a Refresh of alpha is still reading redraws alpha and says it is queued", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    const mergeHeld = Promise.withResolvers<void>();
    const mergeSent = Promise.withResolvers<void>();
    await page.route("**/runs/two/pull-requests/alpha/merge", async (route) => {
      mergeSent.resolve();
      await mergeHeld.promise;
      await route.fulfill({ status: 200, json: {} });
    });
    // only the Refresh's read is held; the redraw after the merge reads at once
    const readHeld = Promise.withResolvers<void>();
    const readSent = Promise.withResolvers<void>();
    let reads = 0;
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      reads += 1;
      if (reads > 1) return route.continue();
      const response = await route.fetch();
      readSent.resolve();
      await readHeld.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await mergeSent.promise;
      // the open confirm box covers Refresh while the merge is out
      await page.keyboard.press("Escape");
      await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
      await readSent.promise;

      mergeHeld.resolve();
      await page
        .locator(".pr-outcome", { hasText: "Queued. GitHub merges it" })
        .waitFor({ timeout: 5000 });
      readHeld.resolve();
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(1);
      expect(await page.locator(".repo-pick").inputValue()).toBe("alpha");
      expect(reads).toBe(2);
    } finally {
      mergeHeld.resolve();
      readHeld.resolve();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC7: picking beta while alpha's redraw after a queued merge still reads its threads leaves beta's card without the queued line", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    await page.route("**/runs/two/pull-requests/alpha/merge", (route) =>
      route.fulfill({ status: 200, json: {} }),
    );
    // alpha is redrawn with its checkout gone: a late threads read for drawn diffs throws once
    // beta's pick cleans them up, and that throw would end the merge before its last check
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), checkout: false } });
    });
    // the redraw draws alpha's card, then waits on its threads
    const threadsHeld = Promise.withResolvers<void>();
    const threadsSent = Promise.withResolvers<void>();
    let answered: Promise<void> = Promise.resolve();
    await page.route("**/runs/two/pull-requests/alpha/threads", async (route) => {
      const response = await route.fetch();
      threadsSent.resolve();
      answered = threadsHeld.promise.then(() => route.fulfill({ response }).catch(() => {}));
      await answered;
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await threadsSent.promise;
      await page.locator(".pr-diffs .empty", { hasText: "checkout of alpha is gone" }).waitFor();
      await page.locator(".repo-pick").selectOption("beta");
      await diffBox("web/page.css").waitFor();

      threadsHeld.resolve();
      await answered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(0);
    } finally {
      threadsHeld.resolve();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
      await page.unroute("**/runs/two/pull-requests/alpha/threads");
    }
  }, 30000);
});

// gh as the PR tab's posts reach it: a bun script that logs each call (and the body file it names)
// to calls.jsonl, answers reads from state.json in the shapes discussion() parses, and stores each
// post there. A fail-next file holding N makes the next N REST posts fail as GitHub refuses one,
// and a hold file keeps every REST post waiting until it is removed, as a slow GitHub does.
const GH_SHIM = `#!${process.execPath}
const fs = require("node:fs");
const dir = process.env.GH_SHIM_DIR;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const fields = {};
args.forEach((arg, i) => {
  if (args[i - 1] !== "-f" && args[i - 1] !== "-F") return;
  const at = arg.indexOf("=");
  fields[arg.slice(0, at)] = arg.slice(at + 1);
});
const body = fields.body?.startsWith("@") ? fs.readFileSync(fields.body.slice(1), "utf8") : null;
const tokens = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, fields, body, tokens }) + "\\n");
const say = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const save = () => fs.writeFileSync(dir + "/state.json", JSON.stringify(state));
const who = { author: { login: "pat" }, authorAssociation: "MEMBER" };
const url = state.pr.url;
if (args[0] === "pr" && args[1] === "merge") {
  if (state.merge === "refuse") {
    process.stderr.write("Pull request is not mergeable: the base branch policy prohibits the merge.");
    process.exit(1);
  }
  if (state.merge === "moved") {
    process.stderr.write("Head branch was modified. Review and try the merge again.");
    process.exit(1);
  }
  if (state.merge !== "queue") state.pr.state = "MERGED";
  save();
  process.exit(0);
}
if (args.includes("statusCheckRollup")) say({ statusCheckRollup: state.checks });
if (args[0] === "pr") {
  if (!args.includes("comments,reviews")) say(state.pr);
  say({ comments: state.comments.map((c) => ({ ...who, ...c, url: url + "#" + c.id })), reviews: [] });
}
if (args[1] === "graphql") {
  if (fields.query.startsWith("query")) {
    const nodes = state.threads.map((t) => ({
      ...t,
      isOutdated: false,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: t.comments.map((c) => ({ ...who, ...c, url: url + "#discussion_r" + c.databaseId })),
      },
    }));
    say({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
  }
  const thread = state.threads.find((t) => t.id === fields.id);
  thread.isResolved = !fields.query.includes("unresolveReviewThread");
  save();
  say({ data: {} });
}
while (fs.existsSync(dir + "/hold")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
if (fs.existsSync(dir + "/fail-next")) {
  const left = Number(fs.readFileSync(dir + "/fail-next", "utf8")) - 1;
  if (left > 0) fs.writeFileSync(dir + "/fail-next", String(left));
  else fs.rmSync(dir + "/fail-next");
  process.stderr.write("gh: Validation Failed (HTTP 422)");
  process.exit(1);
}
const id = state.next++;
const createdAt = new Date().toISOString();
const posted = { id, node_id: "IC_" + id, user: { login: "pat" }, author_association: "MEMBER", body, html_url: url + "#c" + id, created_at: createdAt };
const replyTo = /comments\\/(\\d+)\\/replies$/.exec(args[1]);
if (args[1].endsWith("/issues/7/comments")) {
  state.comments.push({ id: "IC_" + id, body, createdAt });
} else if (replyTo !== null) {
  state.threads.find((t) => t.comments[0].databaseId === Number(replyTo[1])).comments.push({ databaseId: id, body, createdAt, originalCommit: { oid: state.pr.headRefOid }, diffHunk: "" });
} else {
  const onFile = fields.subject_type === "file";
  const line = onFile ? null : Number(fields.line);
  state.threads.push({
    id: "PRRT_" + id, isResolved: false, path: fields.path, line,
    originalStartLine: fields.start_line === undefined ? null : Number(fields.start_line),
    originalLine: line, diffSide: fields.side ?? "RIGHT", subjectType: onFile ? "FILE" : "LINE",
    comments: [{ databaseId: id, body, createdAt, originalCommit: { oid: fields.commit_id }, diffHunk: "" }],
  });
}
save();
say(posted);
`;

describe("posting on the PR tab in a browser", () => {
  const PR_URL = "https://github.com/o/alpha/pull/7";
  type ShimCall = Readonly<{
    args: string[];
    fields: Record<string, string>;
    body: string | null;
    tokens: readonly (string | null)[];
  }>;
  const SERVER_GH = "server-gh-login";
  const PERSON_TOKEN = "tok-pat";
  const shellEnv = { ...process.env };
  type ShimThread = Readonly<{
    id: string;
    path: string;
    line: number;
    databaseId: number;
    body: string;
  }>;
  let origin = "";
  let shim = "";
  let featSha = "";
  let home = "";
  let alpha: ReturnType<typeof alphaOrigin>;
  let storage: IStorage;
  let typed: readonly string[] = [];
  let stop: () => Promise<void> = async () => {};

  // Resets GitHub as the shim holds it: PR 7 at feat's head with these threads and comments.
  const seedGitHub = (
    threads: readonly ShimThread[] = [],
    comments: readonly { id: string; body: string }[] = [],
    checks: readonly object[] = [],
    // pr's fields over PR 7's; merge "queue" leaves it open as a merge queue does, "refuse" fails,
    // "moved" fails the way GitHub does when the head moved after the merge was asked for
    {
      pr = {},
      merge = "merge",
    }: { pr?: object; merge?: "merge" | "queue" | "refuse" | "moved" } = {},
  ): void => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const state = {
      pr: {
        number: 7,
        url: PR_URL,
        state: "OPEN",
        title: "Posting",
        body: "",
        headRefName: "feat",
        baseRefName: "main",
        headRefOid: featSha,
        isDraft: false,
        isCrossRepository: false,
        author: { login: "ann" },
        ...pr,
      },
      threads: threads.map((t) => ({
        id: t.id,
        isResolved: false,
        path: t.path,
        line: t.line,
        originalStartLine: null,
        originalLine: t.line,
        diffSide: "RIGHT",
        subjectType: "LINE",
        comments: [
          {
            databaseId: t.databaseId,
            body: t.body,
            createdAt: at,
            originalCommit: { oid: featSha },
            diffHunk: "",
          },
        ],
      })),
      comments: comments.map((c) => ({ ...c, createdAt: at })),
      checks,
      merge,
      next: 1000,
    };
    writeFileSync(join(shim, "state.json"), JSON.stringify(state));
    writeFileSync(join(shim, "calls.jsonl"), "");
    rmSync(join(shim, "fail-next"), { force: true });
  };

  const shimCalls = (): readonly ShimCall[] =>
    readFileSync(join(shim, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as ShimCall);
  const posts = () => shimCalls().filter((call) => call.args[0] === "api");
  const lastMutation = () =>
    posts().findLast((call) => call.fields.query?.startsWith("mutation") === true)?.fields;

  beforeAll(async () => {
    // a file storage: the orchestrate command SC9416 spawns opens the same home's yok.db
    home = tempDir();
    storage = openStorage(home);
    alpha = alphaOrigin();
    featSha = alpha.featSha;
    shim = tempDir();
    writeFileSync(join(shim, "gh"), GH_SHIM, { mode: 0o755 });
    const cwd = tempDir();
    mkdirSync(join(cwd, ".yok", "posting", "artifacts"), { recursive: true });
    const run: WorkflowRun = {
      id: "posting",
      project: "posting",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [],
      name: "posting",
      terminal: null,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await seedPullRequestRun(storage, run, { alpha: alpha.clone }, [["alpha", PR_URL]]);
    // asking's agent is alive and takes comments; quiet's interaction policy is off
    const live = { sessions: [{ agent: "claude" as const, sessionId: "s1" }], terminal: "s1" };
    await seedPullRequestRun(
      storage,
      { ...run, ...live, id: "asking", name: "asking" },
      { alpha: alpha.clone },
      [["alpha", PR_URL]],
    );
    mkdirSync(join(cwd, ".yok", "asking"), { recursive: true });
    const quietDir = join(cwd, ".yok", "quiet", "artifacts");
    mkdirSync(quietDir, { recursive: true });
    writeFileSync(join(quietDir, "design.md"), DESIGN);
    const policies = {
      values: { interaction: false, learning: true },
      sources: { interaction: "cli" as const },
    };
    await seedPullRequestRun(
      storage,
      { ...run, ...live, id: "quiet", name: "quiet", policies },
      { alpha: alpha.clone },
      [["alpha", PR_URL]],
    );
    const { id: designRow } = await storage.artifacts.ensureForPath("quiet", "artifacts/design.md");
    await storage.comments.add(
      "quiet",
      [{ artifactId: designRow, audience: "agent", kind: "global", text: "Why so short?" }],
      { runState: "running" },
    );
    const { host, calls } = fakeHost(EMPTY_BOX);
    typed = calls;
    const deps: PullRequestDeps = {
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      sessions: memorySessionStore(),
      log: noopLogger,
      now: () => new Date(),
      storage,
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
      // the server's own gitHost, over a server env whose gh is the shim, signed in as SERVER_GH
      gitHost: (dir, env = {}) => openPullRequestHost(dir, env, storage),
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: true,
    };
    Object.assign(process.env, {
      PATH: `${shim}:${process.env.PATH ?? ""}`,
      GH_SHIM_DIR: shim,
      GH_TOKEN: SERVER_GH,
      GITHUB_TOKEN: SERVER_GH,
    });
    const caller: Caller = {
      userId: "u1",
      via: "cookie",
      user: {
        name: "Pat",
        email: "",
        accounts: { github: { id: 1, login: "pat", token: PERSON_TOKEN } },
      },
    };
    const app = new Hono<{ Variables: Vars }>()
      .use(async (c, next) => {
        c.set("caller", caller);
        await next();
      })
      .route("/", viewerRoutes(deps))
      .route("/", pullRequestRoutes(deps));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
    origin = `http://localhost:${server.port}`;
    stop = async () => {
      await server.stop(true);
      await storage.close();
    };
  });

  afterAll(() => {
    stopDeliveries();
    for (const key of ["PATH", "GH_SHIM_DIR", "GH_TOKEN", "GITHUB_TOKEN"]) {
      const value = shellEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return stop();
  });

  const openTab = async (
    runId = "posting",
    tab: "description" | "code" = "code",
  ): Promise<void> => {
    await page.goto(`${origin}/runs/${runId}`);
    // the threads read redraws every diff, which would drop a line selection made before it lands
    const threads = page.waitForResponse((res) => res.url().endsWith("/threads"));
    await page.locator("#tabPr").click();
    await page.locator(`.pr-tab[data-tab="${tab}"]`).click();
    await threads;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  };

  const aTs = () =>
    page.locator(".diffbox").filter({ has: page.locator('[data-title] bdi:text-is("src/a.ts")') });

  const lineNumber = (line: number) =>
    aTs().locator(`code[data-additions] [data-column-number="${line}"]`);

  const dragLines = async (from: number, to: number): Promise<void> => {
    const start = await lineNumber(from).boundingBox();
    const end = await lineNumber(to).boundingBox();
    if (start === null || end === null) throw new Error("line numbers are not on screen");
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 5 });
    await page.mouse.up();
  };

  const menu = () => page.locator("#prChoices");
  const composer = () => page.locator("#prComposer");
  const codeCommentsToggle = () => page.locator(".pr-code-only > .icon-btn").nth(0);

  test('SC9311: dragging line numbers or pressing a line\'s + offers "Comment on GitHub", which posts the words as typed against the head shown and draws the thread under the lines', async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    await codeCommentsToggle().click();
    expect(await codeCommentsToggle().getAttribute("aria-label")).toBe("Show comments in code");

    // with nothing picked yet, a line's + offers that one line
    const one = await lineNumber(19).boundingBox();
    if (one === null) throw new Error("line 19 is not on screen");
    await page.mouse.move(one.x + one.width / 2, one.y + one.height / 2);
    await aTs().locator("[data-utility-button]").click();
    expect(await menu().getAttribute("aria-label")).toBe("src/a.ts, line 19");
    await page.keyboard.press("Escape");

    await dragLines(18, 20);
    await menu().waitFor();
    expect(await menu().getByRole("menuitem").allTextContents()).toEqual([
      "Ask agent",
      "Comment on GitHub",
    ]);
    await page.keyboard.press("Escape");
    expect(await menu().count()).toBe(0);

    await dragLines(18, 20);
    await menu().waitFor();
    await page.locator(".pr-title").click();
    expect(await menu().count()).toBe(0);

    await dragLines(18, 20);
    await menu().getByRole("menuitem", { name: "Comment on GitHub" }).click();
    expect(await composer().locator(".hint").textContent()).toBe("src/a.ts, lines 18–20");
    await composer().locator("textarea").fill("Rename this");
    await page.keyboard.press("ControlOrMeta+Enter");

    const card = aTs().locator('[slot="annotation-additions-20"] .card.thread');
    await card.waitFor();
    expect(await composer().count()).toBe(0);
    expect(await card.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await card.locator(".md p").textContent()).toBe("Rename this");
    expect(await codeCommentsToggle().getAttribute("aria-label")).toBe("Hide comments in code");
    const threadPosts = posts().filter((call) => call.args[1] === "repos/o/alpha/pulls/7/comments");
    expect(threadPosts).toHaveLength(1);
    expect(threadPosts[0]?.fields).toMatchObject({
      commit_id: featSha,
      path: "src/a.ts",
      start_line: "18",
      line: "20",
      side: "RIGHT",
    });
    expect(threadPosts[0]?.body).toBe("Rename this");
    expect(threadPosts[0]?.tokens).toEqual([PERSON_TOKEN, PERSON_TOKEN]);
    const reads = shimCalls().filter((call) => call.args.includes("comments,reviews"));
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads.flatMap((call) => call.tokens))).toEqual(new Set([SERVER_GH]));
  }, 30000);

  test("SC9312: a refused post stays in the composer with GitHub's error, and sending again posts the file thread above its file", async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    // the file thread and the conversation comment it falls back to are both refused
    writeFileSync(join(shim, "fail-next"), "2");

    await aTs().locator("button", { hasText: "Comment on file" }).click();
    await menu().getByRole("menuitem", { name: "Comment on GitHub" }).click();
    expect(await composer().locator(".hint").textContent()).toBe("src/a.ts");
    await composer().locator("textarea").fill("Whole file note");
    await composer().locator("button", { hasText: "Send" }).click();
    await composer().locator(".send-error", { hasText: "HTTP 422" }).waitFor();
    expect(await composer().locator("textarea").inputValue()).toBe("Whole file note");
    expect(await page.locator(".file-threads .card.thread").count()).toBe(0);

    await composer().locator("button", { hasText: "Send" }).click();
    const fileCard = page.locator(".file-threads .card.thread");
    await fileCard.waitFor();
    expect(await composer().count()).toBe(0);
    expect(await fileCard.locator(".md p").textContent()).toBe("Whole file note");
    const above = await aTs().evaluate(
      (box) => box.previousElementSibling?.querySelector(".card.thread .md")?.textContent ?? "",
    );
    expect(above.trim()).toBe("Whole file note");
    const filePosts = posts().filter((call) => call.fields.subject_type === "file");
    expect(filePosts).toHaveLength(2);
    expect(filePosts.every((call) => call.fields.line === undefined)).toBe(true);
    const restPosts = posts().filter((call) => call.args[1] !== "graphql");
    expect(restPosts.at(-1)?.fields.subject_type).toBe("file");
  }, 30000);

  test("SC9706 (SC9313): a person replies to, resolves and unresolves a review thread from the shared card, which folds the card and fades its panel entry, and answers a whole-PR comment", async () => {
    seedGitHub(
      [{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }],
      [{ id: "IC_1", body: "Ship it?" }],
    );
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    const box = card.locator(".reply-box");
    const widths = await card.evaluate((node) => ({
      card: node.clientWidth,
      box: node.querySelector(".reply-box")?.getBoundingClientRect().width ?? 0,
    }));
    expect(Math.abs(widths.box - widths.card)).toBeLessThanOrEqual(1);

    const input = box.getByRole("textbox", { name: "Reply to PRRT_1" });
    expect(await input.getAttribute("placeholder")).toBe("Write a reply on GitHub");
    await input.fill("Because");
    await box.locator("button", { hasText: "Send" }).click();
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    const replies = posts().filter(
      (call) => call.args[1] === "repos/o/alpha/pulls/7/comments/55/replies",
    );
    expect(replies.map((call) => call.body)).toEqual(["Because"]);

    const entry = page.locator(".pr-panel .card.thread.compact", { hasText: "src/a.ts:18" });
    await card.locator(".card-foot button", { hasText: "Resolve" }).click();
    await card.locator(".card-foot button", { hasText: "Unresolve" }).waitFor();
    expect(lastMutation()?.id).toBe("PRRT_1");
    expect(lastMutation()?.query).toContain("resolveReviewThread");
    expect(lastMutation()?.query).not.toContain("unresolveReviewThread");
    expect(await card.locator(".md p").allTextContents()).toEqual(["Why?"]);
    expect(await card.locator(".replies").count()).toBe(0);
    expect(await card.locator(".reply-box").count()).toBe(0);
    expect(await card.locator(".card-foot .status").textContent()).toBe("Resolved");
    expect(await entry.evaluate((node) => getComputedStyle(node).opacity)).toBe("0.6");

    await card.locator(".card-foot button", { hasText: "Unresolve" }).click();
    await card.locator(".reply-box").waitFor();
    expect(lastMutation()?.query).toContain("unresolveReviewThread");
    expect(await card.locator(".md p").allTextContents()).toEqual(["Why?", "Because"]);
    expect(await entry.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");

    await page.locator('.pr-tab[data-tab="description"]').click();
    const shipIt = page.locator(".pr-desc-pane > .pr-threads .card.thread", {
      hasText: "Ship it?",
    });
    await shipIt.locator(".reply-box input").fill("Yes");
    await shipIt.locator(".reply-box input").press("Enter");
    const yes = page.locator(".pr-desc-pane > .pr-threads .card.thread", { hasText: "Yes" });
    await yes.waitFor();
    const issuePosts = posts().filter((call) => call.args[1] === "repos/o/alpha/issues/7/comments");
    expect(issuePosts.map((call) => call.body)).toEqual(["Yes"]);
    expect(
      await page.locator(".pr-desc-pane > .pr-threads .card.thread .card-foot button").count(),
    ).toBe(0);
  }, 30000);

  test("while a reply posts to GitHub its Send button reads Sending… and stays busy until the reply shows on the card", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    writeFileSync(join(shim, "hold"), "");
    try {
      await card.getByRole("textbox", { name: "Reply to PRRT_1" }).fill("Because");
      await card.locator(".reply-box button[type=submit]").click();
      await card.locator('.reply-box button[aria-busy="true"]', { hasText: "Sending…" }).waitFor();
      expect(await card.locator(".reply-box button[type=submit]").isDisabled()).toBe(true);
    } finally {
      rmSync(join(shim, "hold"), { force: true });
    }
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    expect(await card.locator(".reply-box button[type=submit]").textContent()).toBe("Send");
    expect(await card.locator('[aria-busy="true"]').count()).toBe(0);
  }, 30000);

  test("a refused reply shows GitHub's error until the person edits the reply, and a redraw does not bring the old error back", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    writeFileSync(join(shim, "fail-next"), "1");
    const input = card.getByRole("textbox", { name: "Reply to PRRT_1" });
    await input.fill("Because");
    await card.locator(".reply-box button", { hasText: "Send" }).click();
    const error = card.locator(".reply-box .send-error");
    await error.filter({ hasText: "HTTP 422" }).waitFor();

    await input.fill("Because it is");
    expect(await error.textContent()).toBe("");

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await card.getByRole("textbox", { name: "Reply to PRRT_1" }).waitFor();
    expect(await card.getByRole("textbox", { name: "Reply to PRRT_1" }).inputValue()).toBe(
      "Because it is",
    );
    expect(await card.locator(".reply-box .send-error").textContent()).toBe("");
  }, 30000);

  const agentTab = () => page.locator(".pr-panel .threads-tabs [data-tab=agent]");
  const AGENT_OFF =
    "this run takes no agent comments while it is going: its interaction policy is off";

  test("SC9706 (SC9416): a person asks the run's agent about picked lines, reads its formatted answer under them, and a follow-up from the card is stored and answered without a reload or a post to GitHub", async () => {
    seedGitHub();
    await openTab("asking");
    await lineNumber(20).waitFor();

    await dragLines(18, 20);
    await menu().waitFor();
    expect(await menu().getByRole("menuitem").allTextContents()).toEqual([
      "Ask agent",
      "Comment on GitHub",
    ]);
    await menu().getByRole("menuitem", { name: "Ask agent" }).click();
    expect(await composer().locator("h3").textContent()).toBe("Ask the agent");
    await composer().locator("textarea").fill("Why a loop?");
    await page.keyboard.press("ControlOrMeta+Enter");

    const card = aTs().locator('[slot="annotation-additions-20"] .card.thread.agent');
    await card.waitFor();
    expect(await card.locator(".md p").first().textContent()).toBe("Why a loop?");
    expect(await card.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await agentTab().locator(".count").textContent()).toBe("1");
    await agentTab().click();
    expect(
      await page.locator(".pr-panel .card.thread.agent.compact .card-head").textContent(),
    ).toBe("src/a.ts:18-20");
    expect(posts().filter((call) => call.args[1]?.endsWith("/comments"))).toEqual([]);

    await until(
      "document.querySelector('.card.thread.agent.inline .status')?.textContent === 'With the agent'",
    );
    const question = typed.find((call) => call.includes("Why a loop?")) ?? "";
    expect(question).toContain(`alpha:src/a.ts:18-20 (new side) at ${featSha}`);
    expect(question).toContain("    export const line20 = 2000;");
    expect(question).not.toContain("This is a question");

    const reply = Bun.spawn(
      [
        "bun",
        ...ORCHESTRATE,
        "comments",
        "reply",
        "--run-id",
        "asking",
        "--id",
        "c1",
        "--status",
        "answered",
        "--text",
        "Because.",
      ],
      {
        cwd: alpha.clone,
        env: { ...process.env, YOK_RUN_ID: undefined, YOK_HOME: home },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    expect(await reply.exited).toBe(0);
    const answer = card.locator(".replies .msg.agent");
    await answer.waitFor();
    expect(await answer.locator(".md p").textContent()).toBe("Because.");
    expect(await card.locator(".status").textContent()).toBe("Answered");

    const followUp = card.getByRole("textbox", { name: "Reply to c1" });
    await followUp.fill("And why not a map?");
    await followUp.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await until("document.querySelector('[aria-label=\"Reply to c1\"]')?.value === ''");
    const [asked] = await storage.comments.list("asking");
    const followUps = asked?.thread.filter((entry) => entry.text === "And why not a map?");
    expect(followUps).toHaveLength(1);

    await storage.comments.reply("asking", "c1", {
      status: "answered",
      text: "A map **allocates**.",
    });
    await card.locator(".replies .msg.agent strong", { hasText: "allocates" }).waitFor();
    expect(await card.locator(".replies .msg .md p").allTextContents()).toEqual([
      "Because.",
      "And why not a map?",
      "A map allocates.",
    ]);
    expect(posts().filter((call) => /\/(comments|replies)$/.test(call.args[1] ?? ""))).toEqual([]);
  }, 60000);

  test("SC9417: on an unattended going run, asking and commenting to the agent are off with the reason, the composer opens on Team with its Agent option struck out, and team and GitHub comments work", async () => {
    seedGitHub();
    await openTab("quiet");
    await lineNumber(20).waitFor();
    await dragLines(18, 20);
    await menu().waitFor();
    const ask = menu().getByRole("menuitem", { name: "Ask agent" });
    expect(await ask.isDisabled()).toBe(true);
    expect(await menu().locator(".selbar-why").textContent()).toBe(AGENT_OFF);
    expect(await menu().getByRole("menuitem", { name: "Comment on GitHub" }).isEnabled()).toBe(
      true,
    );
    await page.keyboard.press("Escape");

    // the same page with another hash stays on the PR view, so the Artifacts tab is pressed
    await page.goto(`${origin}/runs/quiet#artifacts/design.md`);
    await page.locator("#tabArtifacts").click();
    await until("!!document.querySelector('#docRoot')");
    await ensureCommentMode();
    await selectText(false, "Start small");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    const option = (name: string) => page.locator("#composerAudience").getByRole("radio", { name });
    expect(await option("Agent").isDisabled()).toBe(true);
    const struck = page.locator("#composerAudience label", { hasText: "Agent" });
    expect(await struck.getAttribute("title")).toBe(AGENT_OFF);
    expect(
      await struck.locator("span").evaluate((el) => getComputedStyle(el).textDecorationLine),
    ).toBe("line-through");
    expect(await option("Team").isChecked()).toBe(true);
    const why = page.locator("#composerAgentOff");
    expect(await why.isVisible()).toBe(true);
    expect(await why.locator("svg").count()).toBe(1);
    expect((await why.textContent())?.trim()).toBe(
      "The agent isn't taking comments: its interaction policy is off",
    );
    expect(await page.locator("#batchBtn").isHidden()).toBe(true);
    expect(await page.locator("#sendNowBtn").textContent()).toBe("Post for team ⌘↵");

    await page.fill("#composerText", "Looks right");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=team]').getAttribute('aria-selected') === 'true'",
    );
    await until(
      "document.querySelector('#threadsPanel [data-tab=team] .count').textContent === '1'",
    );
    const team = page.locator("#docRoot .inline-threads .card", { hasText: "Looks right" });
    expect(await team.getAttribute("class")).toContain("team");
    expect(await team.getAttribute("class")).not.toContain("agent");
    expect(await team.locator(".status").textContent()).toBe("For the team");

    await page.click("#threadsPanel [data-tab=agent]");
    const agentCard = page.locator("#docRoot .inline-threads .card", { hasText: "Why so short?" });
    expect(await agentCard.locator(".reply-box input").isDisabled()).toBe(true);
  }, 60000);

  test("SC9: a teammate's words show their login and the viewer's show You; the top-bar form sends once while a send is out, and stays open after a failed one", async () => {
    seedGitHub();
    const cwd = tempDir();
    const artifacts = join(cwd, ".yok", "names", "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "design.md"), DESIGN);
    const run: WorkflowRun = {
      id: "names",
      project: "names",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name: "names",
      terminal: "s1",
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await seedPullRequestRun(storage, run, { alpha: alpha.clone }, [["alpha", PR_URL]]);
    await storage.users.importUser("u2", {
      name: "Bo",
      email: "",
      github: { id: 2, login: "bo" },
    });
    const { id: artifactId } = await storage.artifacts.ensureForPath(
      "names",
      "artifacts/design.md",
    );
    const teamNote = { artifactId, audience: "team", kind: "global", text: "Ship it?" } as const;
    await storage.comments.add("names", [teamNote], { userId: "u2", runState: "running" });
    await storage.comments.addUserReply("names", "c1", "Yes, today.", {
      userId: "u1",
      runState: "running",
    });

    await page.goto(`${origin}/runs/names#artifacts/design.md`);
    await page.locator("#tabArtifacts").click();
    await until("!!document.querySelector('#docRoot')");
    await page.click("#threadsPanel [data-tab=team]");
    const card = page.locator("#threadsPanel .card", { hasText: "Ship it?" });
    await card.waitFor();
    expect(await card.locator(".msg .who").allTextContents()).toEqual(["bo", "You"]);

    // every POST to the run's comments is counted, and the first is held until released
    let posted = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/runs/names/comments", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posted += 1;
      await held;
      return route.continue();
    });
    const send = page.locator("#askForm button[type=submit]");
    await page.click("#askBtn");
    await page.click("#askAgentBtn");
    await page.fill("#askFormText", "Why ship today?");
    await send.click();
    await until("document.querySelector('#askForm button[type=submit]').disabled");
    await send.click({ force: true });
    await page.locator("#askFormText").press("Control+Enter");
    release();
    await page.locator("#askForm").waitFor({ state: "hidden" });
    expect(posted).toBe(1);

    await page.unroute("**/runs/names/comments");
    await page.route("**/runs/names/comments", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, body: "the store is down" })
        : route.continue(),
    );
    await page.click("#askBtn");
    await page.click("#askAgentBtn");
    await page.fill("#askFormText", "And tomorrow?");
    await send.click();
    await page.locator("#askFormError", { hasText: "the store is down" }).waitFor();
    expect(await page.locator("#askForm").isVisible()).toBe(true);
    expect(await page.locator("#askFormText").inputValue()).toBe("And tomorrow?");
    expect(await send.isEnabled()).toBe(true);
    await page.unroute("**/runs/names/comments");
  }, 60000);

  test("SC9: on the PR tab, a teammate's question on a line shows their login and the viewer's own shows You", async () => {
    seedGitHub();
    await storage.users.importUser("u3", {
      name: "Cy",
      email: "",
      github: { id: 3, login: "cy" },
    });
    const { id: prRow } = (await storage.artifacts.list("asking")).find(
      (row) => row.type === "pull-request",
    ) ?? { id: null };
    const ask = (text: string) =>
      ({
        artifactId: prRow,
        audience: "agent",
        kind: "comment",
        text,
        anchor: {
          repo: "alpha",
          path: "src/a.ts",
          side: "new",
          startLine: 20,
          endLine: 20,
          commit: featSha,
          snippet: "export const line20 = 2000;",
        },
      }) as const;
    await storage.comments.add("asking", [ask("Who wrote this?")], {
      userId: "u3",
      runState: "finished",
    });
    await storage.comments.add("asking", [ask("Is it tested?")], {
      userId: "u1",
      runState: "finished",
    });
    await openTab("asking");
    const card = (text: string) =>
      aTs().locator(".card.thread.agent", { hasText: text }).locator(".byline .who").first();
    await card("Who wrote this?").waitFor();
    expect(await card("Who wrote this?").textContent()).toBe("cy");
    expect(await card("Is it tested?").textContent()).toBe("You");
  }, 60000);

  // Last in the suite: it pushes new heads to feat in the origin every test here reads.
  test("SC9418: a question stays under its lines after a commit that leaves them alone, a whole-file question stays above its file, and a commit that changes the lines moves the first to the Agent tab's Outdated with the code as asked", async () => {
    seedGitHub();
    const { id: prRow } = (await storage.artifacts.list("asking")).find(
      (row) => row.type === "pull-request",
    ) ?? { id: null };
    const snippet = git(alpha.source, "show", `${featSha}:src/a.ts`)
      .split("\n")
      .slice(17, 20)
      .join("\n");
    const at = { repo: "alpha", path: "src/a.ts", commit: featSha };
    await storage.comments.add(
      "asking",
      [
        {
          artifactId: prRow,
          audience: "agent",
          kind: "comment",
          text: "Is this needed?",
          anchor: { ...at, side: "new", startLine: 18, endLine: 20, snippet },
        },
        {
          artifactId: prRow,
          audience: "agent",
          kind: "global",
          text: "Who owns this?",
          anchor: at,
        },
      ],
      { runState: "finished" },
    );
    await openTab("asking");
    const onLine = aTs().locator('[slot="annotation-additions-20"] .card.thread.agent', {
      hasText: "Is this needed?",
    });
    const onFile = page.locator(".file-threads .card.thread.agent", { hasText: "Who owns this?" });
    await onLine.waitFor();
    await onFile.waitFor();

    const pushHead = (files: Readonly<Record<string, string>>) => {
      git(alpha.source, "checkout", "-q", "feat");
      writeTree(alpha.source, files);
      git(alpha.source, "add", ".");
      git(alpha.source, "commit", "-qm", "more");
      git(alpha.source, "push", "-q", alpha.bare, "feat");
      const state = JSON.parse(readFileSync(join(shim, "state.json"), "utf8"));
      state.pr.headRefOid = git(alpha.source, "rev-parse", "HEAD");
      writeFileSync(join(shim, "state.json"), JSON.stringify(state));
    };
    const refresh = () => page.locator(".pr-bar button", { hasText: "Refresh" }).click();

    pushHead({ "src/b.ts": "export const b = 1;\n" });
    await refresh();
    await page
      .locator(".diffbox")
      .filter({ has: page.locator('[data-title] bdi:text-is("src/b.ts")') })
      .waitFor();
    await onLine.waitFor();
    await onFile.waitFor();
    await agentTab().click();
    const outdated = page.locator(".pr-panel details.outdated");
    const outdatedCard = outdated.locator(".card.thread.agent", { hasText: "Is this needed?" });
    expect(await outdatedCard.count()).toBe(0);

    const edited = git(alpha.source, "show", `${featSha}:src/a.ts`).replace(
      "line20 = 2000",
      "line20 = 3",
    );
    pushHead({ "src/a.ts": `${edited}\n` });
    await refresh();
    await until(
      "!document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card.thread.agent')",
    );
    await onFile.waitFor();
    await agentTab().click();
    await outdated.locator("summary").click();
    await outdatedCard.waitFor();
    expect(await outdatedCard.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${featSha.slice(0, 7)}`,
    );
    expect(await outdatedCard.locator(".snippet").textContent()).toBe(snippet);
    expect(
      await outdated.locator(".card.thread.agent", { hasText: "Who owns this?" }).count(),
    ).toBe(0);
  }, 60000);

  const mergeMain = () => page.locator(".pr-merge-main");
  const confirmBox = () => page.locator('.pr-confirm[aria-label="Confirm merge"]');
  const refusal = () => page.locator('.pr-head [role="alert"]');

  test("the header lists each CI check with a link to its run, and the merge button merges as the person after the in-page confirm, pinned to the head shown", async () => {
    const run = (name: string, conclusion: string, job: number) => ({
      __typename: "CheckRun",
      name,
      workflowName: "CI",
      status: "COMPLETED",
      conclusion,
      detailsUrl: `https://github.com/o/alpha/actions/runs/1/job/${job}`,
    });
    seedGitHub([], [], [run("test", "FAILURE", 2), run("lint", "SUCCESS", 3)]);
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await openTab();
    await page.locator(".pr-checks-btn").waitFor();
    expect(await page.locator(".pr-checks-sum").textContent()).toBe("1 failed");

    await page.locator(".pr-checks-btn").click();
    const checks = page.locator(".pr-pop.pr-checks .pr-check");
    expect(await checks.allTextContents()).toEqual([
      "FailedCI / testDetails",
      "PassedCI / lintDetails",
    ]);
    const details = checks.first().locator("a");
    expect(await details.getAttribute("href")).toBe(
      "https://github.com/o/alpha/actions/runs/1/job/2",
    );
    expect(await details.getAttribute("target")).toBe("_blank");
    await page.keyboard.press("Escape");
    expect(await page.locator(".pr-pop").count()).toBe(0);

    // a failed check keeps the button but names the risk
    expect(await mergeMain().textContent()).toBe("Merge anyway");
    const mergeCalls = () => shimCalls().filter((call) => call.args[1] === "merge");

    await mergeMain().click();
    expect(await confirmBox().locator(".title").textContent()).toBe("Merge #7 into main?");
    expect(await confirmBox().locator(".hint").textContent()).toBe(
      "All commits become one commit on main. It goes out under your GitHub name.",
    );
    await confirmBox().locator("button", { hasText: "Cancel" }).click();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(mergeCalls()).toEqual([]);

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();
    await page.locator('.pr-state[data-state="merged"]').waitFor();
    expect(await page.locator(".pr-state").textContent()).toBe("Merged");
    expect(await page.locator(".pr-outcome").textContent()).toBe("Merged into main");
    expect(await page.locator(".pr-split").count()).toBe(0);
    expect(dialogs).toEqual([]);
    expect(mergeCalls().map((call) => [call.args, call.tokens])).toEqual([
      [
        ["pr", "merge", "--squash", "--match-head-commit", featSha, "--", PR_URL],
        [PERSON_TOKEN, PERSON_TOKEN],
      ],
    ]);
  }, 30000);

  test("at phone and tablet widths the header wraps and the checks list, method menu and confirm box stay inside the window", async () => {
    for (const width of [768, 375]) {
      await page.setViewportSize({ width, height: 800 });
      seedGitHub(
        [],
        [],
        [
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/o/alpha/actions/runs/1/job/2",
          },
        ],
      );
      await openTab("posting", "description");
      const inside = async (selector: string): Promise<boolean> => {
        const box = await page.locator(selector).boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= width;
      };
      const arrow = page.locator(".pr-merge-arrow");
      await page.locator(".pr-checks-btn").waitFor();
      await arrow.click();
      expect(await inside(".pr-pop")).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".pr-merge-main").click();
      await page.locator(".pr-confirm").waitFor();
      expect(await inside(".pr-confirm")).toBe(true);
      expect(await inside(".pr-confirm .primary")).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".pr-checks-btn").click();
      expect(await inside(".pr-checks")).toBe(true);
      await page.keyboard.press("Escape");
    }
  }, 30000);

  test("the arrow lists the three methods with their hints, the pick labels the button and is remembered, and Rebase merges with --rebase", async () => {
    seedGitHub();
    await openTab();
    await mergeMain().waitFor();
    expect(await mergeMain().textContent()).toBe("Squash and merge");

    await page.locator(".pr-merge-arrow").click();
    expect(await page.locator(".pr-method").allTextContents()).toEqual([
      "Squash and mergeAll commits become one commit on main.",
      "Create a merge commitEvery commit is kept, plus a merge commit.",
      "Rebase and mergeEvery commit is replayed on top of main.",
    ]);
    await page.locator(".pr-method", { hasText: "Rebase and merge" }).click();
    expect(await page.locator(".pr-pop").count()).toBe(0);
    expect(await mergeMain().textContent()).toBe("Rebase and merge");

    await page.reload();
    await page.locator("#tabPr").click();
    expect(await mergeMain().textContent()).toBe("Rebase and merge");

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Rebase and merge" }).click();
    await page.locator('.pr-state[data-state="merged"]').waitFor();
    expect(
      shimCalls()
        .filter((call) => call.args[1] === "merge")
        .map((call) => call.args[2]),
    ).toEqual(["--rebase"]);
    await page.evaluate(() => localStorage.removeItem("yok-viewer:merge-method"));
  }, 30000);

  test("a merge GitHub queues says so in the merge button's place, since the pull request stays open", async () => {
    seedGitHub([], [], [], { merge: "queue" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await page.locator(".pr-outcome").waitFor();
    expect(await page.locator(".pr-outcome").textContent()).toBe(
      "Queued. GitHub merges it when the queue's checks pass",
    );
    expect(await page.locator(".pr-state").textContent()).toBe("Open");
    expect(await page.locator(".pr-split").count()).toBe(0);
  }, 30000);

  test("CI checks that cannot be fetched say so instead of reading for good", async () => {
    seedGitHub();
    await page.route("**/pull-requests/alpha/checks", (route) => route.abort());
    try {
      await openTab();
      const sum = page.locator(".pr-checks-sum");
      await sum.filter({ hasText: "could not be read" }).waitFor();
      expect(await sum.textContent()).toStartWith("CI checks could not be read: ");
    } finally {
      await page.unroute("**/pull-requests/alpha/checks");
    }
  }, 30000);

  test("until CI checks load, the summary reads 'Reading CI checks…' and the merge button is drawn quiet", async () => {
    seedGitHub();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/pull-requests/alpha/checks", async (route) => {
      await held;
      await route.continue();
    });
    try {
      await openTab();
      expect(await page.locator(".pr-checks-sum").textContent()).toBe("Reading CI checks…");
      expect(await mergeMain().getAttribute("class")).toContain("quiet");
      expect(await mergeMain().textContent()).toBe("Squash and merge");
      release();
      await page.locator(".pr-checks-sum").filter({ hasText: "No CI checks" }).waitFor();
      expect(await mergeMain().getAttribute("class")).toContain("primary");
    } finally {
      release();
      await page.unroute("**/pull-requests/alpha/checks");
    }
  }, 30000);

  test("a running check quiets the merge button, which stays pressable", async () => {
    seedGitHub(
      [],
      [],
      [
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "CI",
          status: "IN_PROGRESS",
          conclusion: "",
          detailsUrl: "https://github.com/o/alpha/actions/runs/1/job/2",
        },
      ],
    );
    await openTab();
    await page.locator(".pr-checks-sum").filter({ hasText: "running" }).waitFor();
    expect(await page.locator(".pr-checks-sum").textContent()).toBe("1 check running");
    expect(await mergeMain().getAttribute("class")).toContain("quiet");
    expect(await mergeMain().isEnabled()).toBe(true);
  }, 30000);

  test.each([
    ["a closed", { state: "CLOSED" }],
    ["a closed draft", { state: "CLOSED", isDraft: true }],
  ])(
    "%s pull request is badged Closed, says it closed without merging, and has no merge button",
    async (_label, pr) => {
      seedGitHub([], [], [], { pr });
      await openTab();
      await page.locator(".pr-outcome").waitFor();

      expect(await page.locator(".pr-state").getAttribute("data-state")).toBe("closed");
      expect(await page.locator(".pr-state").textContent()).toBe("Closed");
      expect(await page.locator(".pr-outcome").textContent()).toBe("Closed without merging");
      expect(await page.locator(".pr-split").count()).toBe(0);
    },
    30000,
  );

  test("an open draft pull request is badged Draft and says to mark it ready on GitHub", async () => {
    seedGitHub([], [], [], { pr: { isDraft: true } });
    await openTab();
    await page.locator(".pr-outcome").waitFor();

    expect(await page.locator(".pr-state").getAttribute("data-state")).toBe("draft");
    expect(await page.locator(".pr-state").textContent()).toBe("Draft");
    expect(await page.locator(".pr-outcome").textContent()).toBe(
      "Mark it ready on GitHub to merge",
    );
    expect(await page.locator(".pr-split").count()).toBe(0);
  }, 30000);

  test("a merge GitHub refuses shows 'Not merged.' and GitHub's words in the header and gives the button back", async () => {
    seedGitHub([], [], [], { merge: "refuse" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "base branch policy" }).waitFor();
    expect(await refusal().textContent()).toBe(
      "Not merged. Pull request is not mergeable: the base branch policy prohibits the merge.",
    );
    expect(await mergeMain().isEnabled()).toBe(true);
    expect(await page.locator(".pr-state").textContent()).toBe("Open");
  }, 30000);

  test("a merge refused because the head moved tells the person to refresh and look again", async () => {
    seedGitHub([], [], [], { merge: "moved" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "Not merged" }).waitFor();
    expect(await refusal().textContent()).toBe(
      "Not merged. New commits were pushed after you opened this page. Refresh, look again, then merge.",
    );
    expect(await mergeMain().isEnabled()).toBe(true);
  }, 30000);
});

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildPlanPage, repoFiles, summarize } from "@yok/core";
import type { IStorage, JsonValue, NodeRun, State, WorkflowRun } from "@yok/sdk";
import { execWithTimeout, noopLogger } from "@yok/sdk";
import {
  appendRunEvent,
  memorySessionStore,
  memoryStorage,
  openStorage,
  withStorage,
} from "@yok/sdk/internal";
import { websocket } from "hono/bun";
import type { Locator, Route } from "playwright";
import { stopDeliveries } from "./delivery.ts";
import { claudeOver, EMPTY_BOX, fakeHost, seedRun, seedState, seedUser } from "./fake-host.ts";
import { sessionSecret, signValue } from "./identity.ts";
import { readPort } from "./protocol.ts";
import { startServer } from "./server.ts";
import {
  becomes,
  DESIGN,
  evaluate,
  expectPage,
  ORCHESTRATE,
  openBrowser,
  openPhone,
  page,
  QUESTION_HOME,
  selectText,
  serveMermaid,
  storeRun,
  tempDir,
  until,
  waitFor,
  wordsPlus,
} from "./test-browser.ts";
import { agentPanel, colours, filePage, shownButtons } from "./test-pages.ts";
import { viewerRoutes } from "./viewer.ts";

openBrowser();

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

const DIAGRAM = [
  "# Flow",
  "",
  "Before the diagram.",
  "",
  "```mermaid",
  "flowchart LR",
  "  Browser --> Server",
  "```",
  "",
  "After the diagram.",
  "",
  "- Outer item",
  "  - Inner item",
  "",
].join("\n");

const DRAWN_PAGE = `<!doctype html><html><body style="margin:40px"><p>Read this first.</p><div id="host"></div>
<script>setTimeout(() => { document.getElementById("host").innerHTML = '<svg width="300" height="120"><text x="20" y="40">Browser</text><text x="180" y="40">Server</text></svg>'; }, 300);</script>
</body></html>`;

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

const ARTIFACTS: Readonly<Record<string, string>> = {
  "design.md": DESIGN,
  "mock.html": MOCKUP,
  "module.html": MODULE_PAGE,
  "diagram.md": DIAGRAM,
  "drawn.html": DRAWN_PAGE,
  "module.js": 'document.getElementById("mod").textContent = "module ran";',
  "module.json": '{ "word": "fetched" }',
  "code.md": CODE,
  "outline.md": OUTLINE,
  "steps.md": STEPS,
  "list.md": LIST,
  "factors.md": CHECKLIST,
  "scenarios.md": CHECKLIST,
};

const ALL_FILES = Object.keys(ARTIFACTS).map((name) => `artifacts/${name}`);

// Every test starts from the seeded files, no comments and no state: removing the run row takes
// its comments.
const resetRun = async (storage: IStorage, run: WorkflowRun, runDir: string): Promise<void> => {
  stopDeliveries();
  await storeRun(storage, run, seedState(runDir, {}), ALL_FILES);
  for (const [name, text] of Object.entries(ARTIFACTS))
    writeFileSync(join(runDir, "artifacts", name), text);
};

// The first card in the panel holding TEXT.
const cardWith = (text: string): string =>
  `[...document.querySelectorAll('#threadsPanel .card')].find((c) => c.textContent.includes(${JSON.stringify(text)}))`;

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
  const putState = (state: State) => storeRun(storage, run, state, ALL_FILES);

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
        gitExec: execWithTimeout(60_000),
        providerFor: () => claudeOver(host),
        host,
        home: QUESTION_HOME,
        gated: false,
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
      websocket,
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

  test("SC33, SC14: selecting words offers the + alone, and each sent comment stands in the panel in the order it was sent, with its quote and number, and reaches the agent's status", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");

    const comment = async (words: string, text: string): Promise<void> => {
      await selectText(false, words);
      await wordsPlus().click();
      await page.fill("#composerText", text);
      await page.click("#sendNowBtn");
      await page.locator("#threadsPanel .card.focus", { hasText: text }).waitFor();
      await expectPage(page.locator("#composer")).toHaveCount(0);
    };
    await comment("one file per run", "Why just one file?");
    await comment("Start small", "How small?");
    const sent = page.locator("#threadsPanel .card");
    await page.locator("#docRoot mark[data-number='2']").waitFor();
    await expectPage(sent.locator(".card-number")).toHaveText(["1", "2"]);
    await becomes(
      () =>
        evaluate(
          "[...document.querySelectorAll('#docRoot mark[data-number]')].map((m) => [m.dataset.number, m.textContent])",
        ),
      [
        ["2", "Start small"],
        ["1", "one file per run"],
      ],
    );
    await until(
      "[...document.querySelectorAll('#threadsPanel .card .status')].filter((s) => s.textContent === 'Sent').length === 2",
      5000,
    );
    expect((await storage.comments.list("r1")).map((c) => c.text).toSorted()).toEqual([
      "How small?",
      "Why just one file?",
    ]);
    await expectPage(page.locator("#threadsPanel .card .quote")).toHaveText([
      "one file per run",
      "Start small",
    ]);
  }, 60000);

  test("the composer's To switch starts on Agent; Team changes the placeholder, the one send button and the border; and ⌘↵ sends to the picked audience and opens its side of the panel", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    const compose = async (words: string): Promise<void> => {
      await selectText(false, words);
      await wordsPlus().click();
    };
    const option = (name: string) => page.locator("#composerAudience").getByRole("radio", { name });
    const checked = async () => [
      await option("Agent").isChecked(),
      await option("Team").isChecked(),
    ];
    type Shown = Readonly<{
      placeholder: string;
      send: string;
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
          border: getComputedStyle(document.querySelector('#composer')).borderTopColor,
          sendColor: getComputedStyle(send).backgroundColor,
          agentColor: getComputedStyle(agent).color,
        };
      })()`)) as Shown;

    await compose("Start small");
    expect(await checked()).toEqual([true, false]);
    const forAgent = await shown();
    expect(forAgent).toMatchObject({
      placeholder: "Ask or tell the agent…",
      send: "Send ⌘↵",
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
    });
    expect(forTeam.border).not.toBe(forAgent.border);
    expect(forTeam.sendColor).not.toBe(forAgent.sendColor);
    await expectPage(page.locator("#composer button[type=submit]:visible")).toHaveCount(1);

    await page.fill("#composerText", "For the team only");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=team] .count')?.textContent === '1'",
    );

    await compose("one file per run");
    expect(await checked()).toEqual([true, false]);
    await page.fill("#composerText", "For the agent only");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=agent] .count').textContent === '1'",
    );
    await until(
      "document.querySelector('#threadsPanel [data-tab=agent]').getAttribute('aria-selected') === 'true'",
    );
    const stored = (await (await fetch(`${viewer.origin}/runs/r1/comments`)).json()) as {
      comments: { text: string; audience: string }[];
    };
    expect(stored.comments.map((c) => [c.text, c.audience])).toEqual([
      ["For the team only", "team"],
      ["For the agent only", "agent"],
    ]);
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
      "document.querySelector('#threadsPanel .card[data-cid=c1]').textContent.includes('Simpler to review.') && document.querySelector('#threadsPanel .card[data-cid=c1] .status').textContent === 'Sent'",
      3500,
    );

    writeFileSync(
      join(runDir, "artifacts", "design.md"),
      DESIGN.replace("Keep one file per run so the page stays simple. ", ""),
    );
    await page.locator(".notice", { hasText: "design.md changed" }).waitFor();
    await until("document.querySelector('#threadsPanel [data-fold=Outdated]') !== null", 3500);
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
    const reply = "#threadsPanel .card .msg.agent";
    await page.locator("#threadsPanel .fold-line").click();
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
    await becomes(
      () => evaluate("document.querySelector('#threadsPanel .card .msg.user .md').innerText"),
      "first line\nsecond line",
    );
    // O14
    const pre = `document.querySelector(${JSON.stringify(`${reply} pre`)})`;
    await becomes(() => evaluate(`${pre}.scrollWidth > ${pre}.clientWidth`), true);
    await becomes(
      () =>
        evaluate(
          "document.querySelector('#threadsPanel .card').offsetWidth <= document.querySelector('#threadsPanel').clientWidth",
        ),
      true,
    );
  }, 30000);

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

  const card = (cid: string) => page.locator(`#threadsPanel .card[data-cid="${cid}"]`);
  const isOpen = async (cid: string) =>
    (await card(cid).locator(".card-fold").getAttribute("aria-expanded")) === "true";
  const pressReply = (cid: string) =>
    card(cid).getByRole("button", { name: "Reply", exact: true }).click();
  const countOn = (tab: string) => page.locator(`#threadsPanel [data-tab=${tab}] .count`);

  test("a long comment shows its first lines until its button is pressed, a redraw keeps it as it was left, a short one has no button, and an answer that was waited for shows whole", async () => {
    const long = Array.from({ length: 30 }, (_, n) => `- point ${n + 1}`).join("\n");
    await addTeammateComment(long);
    await addTeammateComment("Short.");
    await page.goto(`${url}#artifacts/design.md`);
    await page.click("#threadsPanel [data-tab=team]");
    const moreOf = (cid: string) => card(cid).locator(".clip-btn").first();
    const sizes = (cid: string) =>
      card(cid)
        .locator(".clip")
        .last()
        .evaluate((clip) => [clip.clientHeight, clip.scrollHeight] as const);
    const isWhole = async (cid: string): Promise<boolean> => {
      const [shown, all] = await sizes(cid);
      return shown >= all;
    };

    await moreOf("c1").waitFor();
    expect(await isWhole("c1")).toBe(false);
    await becomes(async () => [await isWhole("c2"), await moreOf("c2").isVisible()], [true, false]);
    await moreOf("c1").click();
    expect(await isWhole("c1")).toBe(true);
    await addTeammateComment("Another one, which draws the panel again.");
    await card("c3").waitFor();
    expect(await isWhole("c1")).toBe(true);
    await moreOf("c1").click();
    expect(await isWhole("c1")).toBe(false);

    await postAgentComment("Why one?", ONE_FILE);
    await page.click("#threadsPanel [data-tab=agent]");
    await card("c4").locator(".awaited").waitFor();
    await storage.comments.reply("r1", "c4", { status: "answered", text: long });
    await card("c4").locator(".replies .clip").waitFor();
    expect(await isWhole("c4")).toBe(true);
    await page.reload();
    await card("c4").locator(".fold-line").click();
    expect(await isWhole("c4")).toBe(false);
  }, 30000);

  const FLOW = "```mermaid\nflowchart LR\n  Browser --> Server\n```";
  const answer = async (text: string): Promise<void> => {
    await postAgentComment("How does it work?", ONE_FILE);
    await storage.comments.reply("r1", "c1", { status: "answered", text });
  };

  test("a mermaid block in a comment is a drawn diagram in the panel and in Open large, no wider than the panel, and a new comment that redraws the panel never takes the drawing away", async () => {
    await serveMermaid();
    const chain = Array.from({ length: 12 }, (_, n) => `  Step${n} --> Step${n + 1}`).join("\n");
    await answer(`It goes so:\n\n\`\`\`mermaid\nflowchart LR\n${chain}\n\`\`\``);
    await addTeammateComment(FLOW);
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    const drawing = card("c1").locator(".msg.agent pre.mermaid svg");
    await drawing.waitFor();
    await expectPage(drawing).toContainText("Step12");
    const [svg, panel] = await Promise.all([
      drawing.boundingBox(),
      page.locator("#threadsPanel").boundingBox(),
    ]);
    expect(svg?.width ?? 0).toBeGreaterThan(100);
    expect(svg?.width ?? 0).toBeLessThan(panel?.width ?? 0);

    // a redraw swaps every card, so a diagram drawn anew would be missing right after it
    await page.evaluate(() => {
      const counts: number[] = [];
      Object.assign(window, { undrawnAfterRedraw: counts });
      const panel = document.querySelector("#threadsPanel");
      if (panel === null) return;
      new MutationObserver(() => {
        const undrawn = [...panel.querySelectorAll(".card pre.mermaid")].filter(
          (pre) => !pre.firstElementChild?.shadowRoot?.querySelector("svg"),
        );
        counts.push(undrawn.length);
      }).observe(panel, { childList: true });
    });
    await postAgentComment("And how small?", START_SMALL);
    await card("c3").waitFor();
    const counts = (await evaluate("window.undrawnAfterRedraw")) as number[];
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.filter((count) => count > 0)).toEqual([]);

    await card("c1").getByRole("button", { name: "Open large" }).click();
    await page.locator(".whole .msg.agent pre.mermaid svg", { hasText: "Step12" }).waitFor();
    await page.keyboard.press("Escape");

    // a short comment with no reply opens large too, once it holds a diagram
    await page.click("#threadsPanel [data-tab=team]");
    await card("c2").locator("pre.mermaid svg", { hasText: "Server" }).waitFor();
    await expectPage(card("c2").getByRole("button", { name: "Open large" })).toBeVisible();
  }, 30000);

  test("a press of Light mode draws the diagrams of an open document and of a comment again in light colours, and turns the page in the Artifacts frame light, with no reload", async () => {
    await serveMermaid();
    await page.emulateMedia({ colorScheme: "dark" });
    await answer(FLOW);
    const artifacts = join(runDir, "artifacts");
    writeFileSync(join(artifacts, "design.md"), `${DESIGN}\n${FLOW}\n`);
    writeFileSync(join(artifacts, "plan.md"), DIAGRAM);
    writeFileSync(join(artifacts, "mock.html"), await buildPlanPage(artifacts, repoFiles(cwd)));
    writeFileSync(
      join(artifacts, "drawn.html"),
      "<!doctype html><style>body { background: #eee } :root[data-theme=dark] body { background: #111 } @media (prefers-color-scheme: dark) { :root:not([data-theme=light]) body { background: #111 } }</style><p>A report</p>",
    );
    const nodeFill = (within: Locator): Promise<string> =>
      within
        .locator("svg .node rect")
        .first()
        .evaluate((node) => getComputedStyle(node).fill);
    const inDocument = page.locator("#docRoot pre.mermaid");
    const inComment = card("c1").locator(".msg.agent pre.mermaid");
    const inPlan = page.frameLocator("#htmlFrame").locator("pre.mermaid");
    const dark = "rgb(31, 32, 32)";
    const light = "rgb(236, 236, 255)";
    // the plan page draws its boxes in the page's own panel colour
    const planDark = "rgb(36, 36, 36)";
    const planLight = "rgb(255, 255, 255)";

    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    for (const diagram of [inDocument, inComment]) await becomes(() => nodeFill(diagram), dark);
    await colours.button("Light").click();
    for (const diagram of [inDocument, inComment]) await becomes(() => nodeFill(diagram), light);
    await expectPage(inDocument).toHaveAttribute("data-source", /Browser/);

    await page.goto(`${url}#artifacts/mock.html`);
    await becomes(() => nodeFill(inPlan), planLight);
    expect(await colours.inFrame()).toBe("light");
    await colours.button("Dark").click();
    await becomes(() => nodeFill(inPlan), planDark);
    await becomes(colours.inFrame, "dark");

    await page.goto(`${url}#artifacts/drawn.html`);
    await becomes(colours.inFrame, "dark");
    await colours.button("Light").click();
    await becomes(colours.inFrame, "light");
    await page.reload();
    await becomes(colours.inFrame, "light");
    await colours.button("Dark").click();
    await becomes(colours.inFrame, "dark");
  }, 30000);

  test("two quick presses leave a diagram in the first mode's colours, once the drawing for the mode between them is ready too", async () => {
    await serveMermaid();
    await page.emulateMedia({ colorScheme: "dark" });
    writeFileSync(join(runDir, "artifacts", "design.md"), `${DESIGN}\n${FLOW}\n`);
    await page.goto(`${url}#artifacts/design.md`);
    const node = page.locator("#docRoot pre.mermaid svg .node rect").first();
    const fill = (): Promise<string> => node.evaluate((rect) => getComputedStyle(rect).fill);
    const dark = "rgb(31, 32, 32)";
    await becomes(fill, dark);
    await colours.button("Light").evaluate((button: HTMLElement) => {
      button.click();
      button.click();
    });
    // a late drawing in light would land in this time
    await page.waitForTimeout(1000);
    await becomes(fill, dark, { ms: 0 });
    await expectPage(colours.button("Light")).toBeVisible();
  }, 30000);

  test("an HTML file that sets its own mode keeps it in the Artifacts frame when the page changes mode, when it opens with a choice saved, and when that choice is cleared", async () => {
    await page.emulateMedia({ colorScheme: "light" });
    writeFileSync(
      join(runDir, "artifacts", "mock.html"),
      "<!doctype html><html data-theme=light><style>body { background: #111 } :root[data-theme=light] body { background: #eee }</style><p>A mockup</p>",
    );
    await page.goto(`${url}#artifacts/mock.html`);
    await filePage.frameReady();
    expect(await colours.inFrame()).toBe("light");
    await colours.button("Dark").click();
    await becomes(colours.shown, "dark");
    expect(await colours.inFrame()).toBe("light");
    await page.reload();
    await filePage.frameReady();
    expect(await colours.inFrame()).toBe("light");
    await colours.button("Light").click();
    await becomes(colours.shown, "light");
    expect(await colours.inFrame()).toBe("light");
  }, 30000);

  test("with light saved on a computer set to dark, the QA report in the Artifacts frame is light from the moment its body starts, follows each press of the menu's button, and still has its own", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    const report = readFileSync(
      join(import.meta.dir, "../../../skills/qa/references/proof-report-template.html"),
      "utf8",
    );
    const probe =
      "<script>window.firstColour = getComputedStyle(document.body).backgroundColor</script>";
    writeFileSync(
      join(runDir, "artifacts", "mock.html"),
      report.replace("\n<body>\n", `\n<body>\n${probe}\n`),
    );
    await page.goto(`${url}#artifacts/design.md`);
    await colours.button("Light").click();
    await page.goto(`${url}#artifacts/mock.html`);
    const firstColour = "document.querySelector('#htmlFrame')?.contentWindow.firstColour";
    await becomes(() => evaluate(firstColour), "rgb(246, 246, 244)");
    await filePage.frameReady();
    await colours.button("Dark").click();
    await becomes(colours.inFrame, "dark");
    await colours.button("Light").click();
    await becomes(colours.inFrame, "light");
    await page.frameLocator("#htmlFrame").locator("#b-theme").click();
    await becomes(colours.inFrame, "dark");
  }, 30000);

  test("on a dark page, the Artifacts frame shows no white while an HTML file is on its way, and is white behind a file that sets no colours from its first words, before its last picture has come", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    writeFileSync(
      join(runDir, "artifacts", "mock.html"),
      "<!doctype html><p>A plain page</p><img src='https://pictures.example/late.png'>",
    );
    const [file, picture] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    await page.route(/mock\.html/, async (route) => {
      if (route.request().resourceType() === "document") await file.promise;
      await route.continue();
    });
    await page.route("https://pictures.example/**", async (route) => {
      await picture.promise;
      await route.abort();
    });
    await page.goto(`${url}#artifacts/design.md`);
    await filePage.isOpen("design.md");
    await page.goto(`${url}#artifacts/mock.html`);
    const opening = page.locator(".html-frame .opening");
    await opening.waitFor();
    await becomes(colours.seenInFrame, "dark", { ms: 1000 });
    file.resolve();
    await page.frameLocator("#htmlFrame").getByText("A plain page").waitFor();
    await becomes(colours.seenInFrame, "light");
    await expectPage(opening).toBeVisible();
    picture.resolve();
    await filePage.frameReady();
    await becomes(colours.seenInFrame, "light");
  }, 30000);

  const flowOf = (body: string): string => `flowchart LR\n  ${body}`;
  const styleOf = (css: string): string => `%%{init: {${css}}}%%\n${flowOf("A --> B")}`;
  // What each of these diagrams would ask an outside server for, were it drawn.
  const PICTURES: Readonly<Record<string, string>> = {
    "an image shape": flowOf('A@{ img: "https://pictures.example/1.png", label: "x" }'),
    "an image shape whose key is escaped": flowOf(
      'A@{ "\\x69mg": "https://pictures.example/2.png" }',
    ),
    "an img tag": flowOf("A[\"<img src='https://pictures.example/3.png'>\"]"),
    "another tag that loads": flowOf(
      "A[\"<video poster='https://pictures.example/4.png'></video>\"]",
    ),
    "a CSS address": "classDiagram\n  class A\n  style A fill:url(https://pictures.example/5.png)",
    "a CSS address with an escape":
      "classDiagram\n  class A\n  style A fill:u\\72l(https://pictures.example/6.png)",
    "a CSS address with a written-out bracket":
      "classDiagram\n  class A\n  style A fill:url#lpar;https://pictures.example/7.png#rpar;",
    "a CSS address behind a written-out escape":
      "sequenceDiagram\n  rect u#92;72l(https://pictures.example/8.png)\n  A->>B: hi\n  end",
    "a style of its own, with an escaped address": styleOf(
      '"themeCSS": ".label { background: u\\\\72l(https://pictures.example/10.png) }"',
    ),
    "a style of its own under an escaped name": styleOf(
      '"theme\\u0043SS": ".label { background: \\u0075rl(https://pictures.example/11.png) }"',
    ),
    "an image set in a style line":
      "classDiagram\n  class A\n  style A background:image-set('https://pictures.example/23.png' 1x)",
    "an image shape split by a setting": flowOf(
      'A@%%{init: {}}%%{ img: "https://pictures.example/13.png", label: "x" }',
    ),
    "an img tag with a stray bracket": flowOf(
      "A[\"<img < src='https://pictures.example/14.png'>\"]",
    ),
    "a CSS address after a line break in a setting":
      '%%{init: {"fontFamily": "x; background:\\nurl(https://pictures.example/15.png)"}}%%\nflowchart LR\n  A --> B',
    "a tag with a line break before its address": flowOf(
      'A@{ label: "<video\\nposter=https://pictures.example/16.png></video>" }',
    ),
    "a CSS address behind mermaid's own marks":
      "classDiagram\n  class A\n  style A fill:urlﬂ°°40¶ßhttps://pictures.example/17.pngﬂ°°41¶ß",
    "a CSS address split by a setting":
      "classDiagram\n  class A\n  style A fill:u%%{init: {}}%%rl(https://pictures.example/18.png)",
    "an actor's icon split by a setting":
      'sequenceDiagram\n  participant A\n  prop%%{init: {}}%%erties A: {"icon": "https://pictures.example/19.png"}\n  A->>B: hi',
    "a CSS address after a line break in front matter":
      '---\nconfig:\n  fontFamily: "x; background:\\nurl(https://pictures.example/20.png)"\n---\nflowchart LR\n  A --> B',
    "an actor's icon":
      'sequenceDiagram\n  participant A\n  properties A: {"icon": "https://pictures.example/12.png"}\n  A->>B: hi',
  };

  // Mermaid leaves these styles out itself, so the drawing names no picture.
  const LEFT_OUT: Readonly<Record<string, string>> = {
    "a CSS image set": styleOf(
      '"themeCSS": ".label { background: image-set(\'https://pictures.example/9.png\' 1x) }"',
    ),
    "a style sheet from another site": styleOf(
      '"themeCSS": "@import \'https://pictures.example/21.css\';"',
    ),
    "a style sheet under an escaped name in front matter":
      '---\nconfig:\n  "theme\\x43SS": "@import \'https://pictures.example/22.css\';"\n---\nflowchart LR\n  A --> B',
  };

  test("a comment's diagram that mermaid cannot draw, or that names an outside picture, shows its source as a code block and asks no other server for anything", async () => {
    await serveMermaid();
    const outside: string[] = [];
    // sees only what leaves the browser: a load the page's policy refuses never gets here
    await page.route("https://pictures.example/**", (route) => {
      outside.push(route.request().url());
      return route.abort();
    });
    const sources = [flowOf("A --> --> (("), ...Object.values(PICTURES)];
    const drawable = Object.values(LEFT_OUT);
    const blocks = [...sources, ...drawable].map((source) => `\`\`\`mermaid\n${source}\n\`\`\``);
    await answer([...blocks, FLOW].join("\n\n"));
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    const reply = card("c1").locator(".msg.agent");
    await reply.locator("pre.mermaid svg", { hasText: "Browser" }).waitFor();
    const drawn = reply.locator("pre.mermaid svg");
    await expectPage(drawn).toHaveCount(drawable.length + 1);
    await expectPage(drawn.filter({ hasText: "pictures.example" })).toHaveCount(0);
    await expectPage(reply.locator("pre:not(.mermaid) > code")).toHaveCount(sources.length);
    await expectPage(reply.locator("pre:not(.mermaid) > code")).toHaveText(sources);
    expect(outside).toEqual([]);
  }, 30000);

  // Diagrams that only look as if they might name a picture.
  const ORDINARY: Readonly<Record<string, string>> = {
    Manual: flowOf("A[/Manual step\\] --> B(Round)"),
    "Build img": flowOf("A[Build img] --> B"),
    "getUrl()": flowOf('A["getUrl()"] --> B'),
    "temp (old)": flowOf('A["C:\\temp (old)"] --> B'),
    "Two lines": flowOf('A["Two lines<br/>here"] --> B'),
    "More lines": flowOf('A["More lines\\nhere (draft)"] --> B'),
    Shape: "classDiagram\n  class Shape\n  <<interface>> Shape\n  Shape : +area() int",
    Themed: `%%{init: {"theme": "forest"}}%%\n${flowOf("A[/Themed\\] --> B")}`,
    Titled: `---\ntitle: Titled\n---\n${flowOf("A --> B")}`,
    "Titled step": `---\ntitle: Titled step\n---\n${flowOf("A[/Manual\\] --> B")}`,
    "(draft)": flowOf('A["Two\\n(draft)"] --> B'),
    "Read properties": flowOf("A[Read properties: x] --> B{Ok?}"),
    "PATCH /users": "sequenceDiagram\n  A->>B: PATCH /users properties: {name}",
    "Rounded start": flowOf('A@{ shape: rounded, label: "Rounded start" } --> B[/Build img\\]'),
  };

  test("an ordinary diagram in a comment is drawn, also when its words look like a picture's address", async () => {
    await serveMermaid();
    const blocks = Object.values(ORDINARY).map((source) => `\`\`\`mermaid\n${source}\n\`\`\``);
    await answer(blocks.join("\n\n"));
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    const drawn = card("c1").locator(".msg.agent pre.mermaid svg");
    await expectPage(drawn).toHaveCount(blocks.length);
    await expectPage(drawn).toContainText(Object.keys(ORDINARY));
  }, 30000);

  test("with no way to reach the diagram library, a comment and a document show a diagram's source as a code block", async () => {
    await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
    await answer(FLOW);
    await page.goto(`${url}#artifacts/diagram.md`);
    await expectPage(page.locator("#docRoot pre:not(.mermaid) > code")).toHaveText(
      /flowchart LR\s+Browser --> Server/,
    );
    await page.goto(`${url}#artifacts/design.md`);
    await page.reload();
    await card("c1").locator(".fold-line").click();
    await expectPage(card("c1").locator(".msg.agent pre:not(.mermaid) > code")).toHaveText(
      /flowchart LR\s+Browser --> Server/,
    );
  }, 30000);

  test("a diagram whose library failed to load is drawn the next time it shows, with no reload of the page", async () => {
    await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
    await page.goto(`${url}#artifacts/diagram.md`);
    await page.locator("#docRoot pre:not(.mermaid) > code").waitFor();
    await serveMermaid();
    // only the hash changes, so the page stays
    await page.goto(`${url}#artifacts/code.md`);
    await expectPage(page.locator("#docRoot")).not.toContainText("Before the diagram.");
    await page.goto(`${url}#artifacts/diagram.md`);
    await page.locator("#docRoot pre.mermaid svg", { hasText: "Browser" }).waitFor();
  }, 30000);

  test("a diagram library that is not the pinned file, byte for byte, never runs, and the diagram shows as a code block", async () => {
    await page.route("https://cdn.jsdelivr.net/**", (route) =>
      route.fulfill({
        body: "document.body.dataset.unpinned = true;",
        contentType: "text/javascript",
        headers: { "access-control-allow-origin": "*" },
      }),
    );
    await page.goto(`${url}#artifacts/diagram.md`);
    await expectPage(page.locator("#docRoot pre:not(.mermaid) > code")).toHaveCount(1);
    await expectPage(page.locator("body[data-unpinned]")).toHaveCount(0);
  }, 30000);

  test("a link in a comment's diagram opens in a new tab when it is https and goes nowhere otherwise, and pressing it is no press on the card", async () => {
    await serveMermaid();
    const links = [
      'click A href "https://docs.example/a"',
      'click B href "http://docs.example/b"',
    ].join("\n  ");
    await addTeammateComment(
      `\`\`\`mermaid\nflowchart LR\n  A --> B\n  ${links}\n\`\`\``,
      START_SMALL,
    );
    await page.context().route("https://docs.example/**", (route) => route.fulfill({ body: "" }));
    await page.goto(`${url}#artifacts/design.md`);
    await page.click("#threadsPanel [data-tab=team]");
    const drawn = card("c1").locator("pre.mermaid svg a");
    await expectPage(drawn).toHaveCount(2);
    const attributes = await drawn.evaluateAll((links) =>
      links.map((link) =>
        ["href", "xlink:href", "target", "rel"].flatMap((name) => link.getAttribute(name) ?? []),
      ),
    );
    expect(attributes).toEqual([["https://docs.example/a", "_blank", "noreferrer"], []]);
    const opening = page.context().waitForEvent("page");
    await drawn.first().click();
    await opening;
    await expectPage(card("c1")).not.toHaveClass(/focus/);
    await card("c1")
      .locator(".md")
      .click({ position: { x: 2, y: 2 } });
    await expectPage(card("c1")).toHaveClass(/focus/);
  }, 30000);

  test("a comment's diagram that asks for its full width, and a journey, shrink to the panel and keep their shape", async () => {
    await serveMermaid();
    const chain = Array.from({ length: 12 }, (_, n) => `  Step${n} --> Step${n + 1}`).join("\n");
    const wide = `%%{init: {"flowchart": {"useMaxWidth": false}}}%%\nflowchart LR\n${chain}`;
    const journey = "journey\n  title A day\n  section Work\n    Write the plan: 5: Me";
    await addTeammateComment(
      [wide, journey].map((source) => `\`\`\`mermaid\n${source}\n\`\`\``).join("\n\n"),
    );
    await page.goto(`${url}#artifacts/design.md`);
    await page.click("#threadsPanel [data-tab=team]");
    const drawn = card("c1").locator("pre.mermaid svg");
    await expectPage(drawn).toHaveCount(2);
    const shapes = await drawn.evaluateAll((all) =>
      all.map((svg) => {
        const { width, height } = svg.getBoundingClientRect();
        const [, , boxWidth = 0, boxHeight = 0] = (svg.getAttribute("viewBox") ?? "")
          .split(" ")
          .map(Number);
        const room = document.querySelector(".card[data-cid=c1] pre.mermaid")?.clientWidth ?? 0;
        return { fits: width <= room, stretch: height / width / (boxHeight / boxWidth) };
      }),
    );
    expect(shapes.map(({ fits }) => fits)).toEqual([true, true]);
    for (const { stretch } of shapes) expect(stretch).toBeCloseTo(1, 1);
  }, 30000);

  test("a thread whose question is only a diagram names it in its header once the question has scrolled away, also after a redraw", async () => {
    await serveMermaid();
    await postAgentComment(FLOW, ONE_FILE);
    const long = Array.from({ length: 60 }, (_, n) => `Line ${n}.`).join("\n\n");
    await storage.comments.reply("r1", "c1", { status: "answered", text: long });
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    await card("c1").locator("pre.mermaid svg").waitFor();
    await card("c1").locator(".clip-btn").last().click();
    await card("c1").getByText("Line 40.").scrollIntoViewIfNeeded();
    const asked = card("c1").locator(".card-asked");
    await expectPage(asked).toBeVisible();
    await expectPage(asked).toHaveText("Diagram");
    await addTeammateComment("Redraws the panel.");
    await page.locator("#threadsPanel [data-tab=team]").waitFor();
    await expectPage(asked).toHaveText("Diagram");
  }, 30000);

  test("a comment's diagram has no tooltip, so a commenter's words never become a box on the page", async () => {
    await serveMermaid();
    await addTeammateComment(
      '```mermaid\nflowchart LR\n  A --> B\n  click A href "https://docs.example/a" "#lt;b#gt;Over the page#lt;/b#gt;"\n```',
    );
    await page.goto(`${url}#artifacts/design.md`);
    await page.click("#threadsPanel [data-tab=team]");
    const drawn = card("c1").locator("pre.mermaid svg");
    await drawn.locator("a").hover();
    await expectPage(drawn.locator("[title]")).toHaveCount(0);
    await expectPage(page.locator(".mermaidTooltip")).toHaveCount(0);
  }, 30000);

  test("a table, headings and a quote in a comment are comment-sized in the panel, the table with borders and a scroll of its own", async () => {
    const row = Array.from({ length: 9 }, (_, n) => `column ${n}`);
    const table = [row, row.map(() => "---"), row].map((cells) => `| ${cells.join(" | ")} |`);
    await answer(["# Big", "", "### Small", "", "> Quoted words", "", ...table].join("\n"));
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".fold-line").click();
    const body = card("c1").locator(".msg.agent .md");
    await body.locator("table").waitFor();
    const shown = await body.evaluate((md) => {
      const styleOf = (selector: string): CSSStyleDeclaration =>
        getComputedStyle(md.querySelector(selector) ?? md);
      const table = md.querySelector("table") ?? md;
      return {
        text: Number.parseFloat(getComputedStyle(md).fontSize),
        headings: ["h1", "h3"].map((name) => Number.parseFloat(styleOf(name).fontSize)),
        headingMargin: styleOf("h1").marginTop,
        quoteLine: styleOf("blockquote").borderLeftWidth,
        cellBorder: styleOf("td").borderTopWidth,
        scrolls: table.scrollWidth > table.clientWidth,
        fits: table.getBoundingClientRect().right <= md.getBoundingClientRect().right + 1,
      };
    });
    const [h1 = 0, h3 = 0] = shown.headings;
    expect(h1).toBeGreaterThan(h3);
    expect(h1).toBeLessThanOrEqual(shown.text * 1.25);
    expect(h3).toBeGreaterThanOrEqual(shown.text);
    expect(shown).toMatchObject({
      headingMargin: "0px",
      quoteLine: "2px",
      cellBorder: "1px",
      scrolls: true,
      fits: true,
    });
  }, 30000);

  test("SC9710: a Markdown artifact holds the numbered marks of its threads and no card, each tab lists its own cards, and a thread ends at its first message until it is opened", async () => {
    await postAgentComment("Why one?", ONE_FILE);
    await storage.comments.reply("r1", "c1", { status: "answered", text: "**Yes** — see `x`" });
    await addTeammateComment("Too vague.", START_SMALL);
    await addTeammateComment("Reads well overall.");
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").waitFor();

    // O22
    await expectPage(page.locator("#docRoot .card")).toHaveCount(0);
    const marks = page.locator("#docRoot mark[data-number]");
    expect(await marks.evaluateAll((all) => all.map((m) => m.getAttribute("data-cid")))).toEqual([
      "c2",
      "c1",
    ]);

    // O23, O24
    await expectPage(countOn("agent")).toHaveText("1");
    await expectPage(countOn("team")).toHaveText("2");
    await expectPage(card("c1").locator(".card-head .status")).toHaveText("Sent");
    expect(await isOpen("c1")).toBe(false);
    await expectPage(card("c1").locator(".msg.agent, .card-foot")).toHaveCount(0);
    await card("c1").locator(".fold-line").click();
    expect(await isOpen("c1")).toBe(true);
    await expectPage(card("c1").locator(".msg.agent strong")).toHaveText("Yes");
    await expectPage(card("c1").locator(".msg.agent code")).toHaveText("x");
    await expectPage(card("c1").locator(".reply-box")).toHaveCount(0);
    await expectPage(card("c1").locator(".card-foot button")).toHaveText(["Reply", "Resolve"]);

    await page.click("#threadsPanel [data-tab=team]");
    await card("c2").waitFor();
    await expectPage(card("c2").locator(".who")).toHaveText("Bo");
    await addTeammateComment("Was this cut?", {
      quote: "words no longer here",
      before: "",
      after: "",
    });
    await page.locator("#threadsPanel [data-fold=Outdated]").waitFor();
    await expectPage(card("c4").locator(".quote")).toHaveText("words no longer here");

    // O25: a press on what a comment is on brings the words on screen, and a press on a mark opens its thread
    await page.click("#threadsPanel [data-tab=agent]");
    await card("c1").locator(".card-fold").click();
    expect(await isOpen("c1")).toBe(false);
    await page.click("#threadsPanel [data-tab=team]");
    const pane = page.locator("#docPane");
    await pane.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await card("c2").locator(".card-context").click();
    await until(`(() => {
      const mark = document.querySelector('#docRoot mark[data-cid=c2]').getBoundingClientRect();
      const pane = document.querySelector('#docPane').getBoundingClientRect();
      return mark.top >= pane.top && mark.bottom <= pane.bottom;
    })()`);
    await page.click("#docRoot mark[data-cid=c1]");
    await until(`${panelTab("agent")}.getAttribute('aria-selected') === 'true'`);
    await becomes(() => evaluate(`${panelCard("c1")}.classList.contains('focus')`), true);
    expect(await isOpen("c1")).toBe(true);
  }, 30000);

  test("SC9709: threads leave highlights on their words, and the words around a new comment are the file's own", async () => {
    writeFileSync(
      join(runDir, "artifacts", "design.md"),
      [
        "# Design",
        "Alpha one opens.",
        "Bravo two holds the agent word.",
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
    await addTeammateComment("And this?", {
      quote: "team word",
      before: "Delta four holds the ",
      after: ".",
    });
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").waitFor();

    // O19
    const marked = (cid: string) =>
      page.locator(`#docRoot mark[data-cid=${cid}]`).allTextContents();
    expect([await marked("c1"), await marked("c2")]).toEqual([["agent word"], ["team word"]]);

    // O20
    await selectText(false, "Echo five");
    await wordsPlus().click();
    await page.fill("#composerText", "Close stronger.");
    await page.click("#sendNowBtn");
    await until(`!!${cardWith("Close stronger.")}`);
    const stored = (await storage.comments.list("r1")).find((c) => c.text === "Close stronger.");
    const anchor = stored?.anchor !== undefined && "quote" in stored.anchor ? stored.anchor : null;
    expect(anchor?.quote).toBe("Echo five");
    const docWords = await page.locator("#docRoot").textContent();
    expect(docWords).toContain(`${anchor?.before}Echo five${anchor?.after}`);
    expect(anchor?.before).toContain("team word.");
  }, 30000);

  test("SC9711: a reply on an agent card is stored and typed to the agent, a reply on a team card is only stored, and a half-typed reply survives a redraw with its box still focused", async () => {
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    await postAgentComment("Why one?", ONE_FILE);
    await addTeammateComment("Too vague.", START_SMALL);
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").locator(".status", { hasText: "Sent" }).waitFor();

    // O26
    const typedBefore = typed.length;
    await pressReply("c1");
    await card("c1").getByRole("textbox").fill("And the tests?");
    await card("c1").getByRole("textbox").press("Enter");
    await card("c1").locator(".replies", { hasText: "And the tests?" }).waitFor();
    await waitFor(() => typed.slice(typedBefore).some((call) => call.includes("And the tests?")));
    await waitFor(() => typed.slice(typedBefore).includes("keys:Enter"));
    const [c1] = await storage.comments.list("r1");
    expect(c1?.thread.at(-1)).toMatchObject({ by: "user", text: "And the tests?" });

    // O27
    const typedBeforeTeam = typed.length;
    await page.click("#threadsPanel [data-tab=team]");
    await pressReply("c2");
    await card("c2").getByRole("textbox").fill("Agreed, cut it.");
    await card("c2").getByRole("textbox").press("Enter");
    await card("c2").locator(".replies", { hasText: "Agreed, cut it." }).waitFor();
    const c2 = (await storage.comments.list("r1")).find((c) => c.id === "c2");
    expect(c2?.thread.at(-1)).toMatchObject({ by: "user", text: "Agreed, cut it." });
    await Bun.sleep(500);
    expect(typed.slice(typedBeforeTeam)).toEqual([]);
    expect(posts.filter((path) => path.includes("/pull-requests"))).toEqual([]);
    expect(posts).toContain("/runs/r1/comments/c2/reply");

    // O28
    await page.click("#threadsPanel [data-tab=agent]");
    const box = card("c1").getByRole("textbox");
    await box.fill("half typed");
    await box.evaluate((input) => input.setAttribute("data-old", "yes"));
    await storage.comments.reply("r1", "c1", { status: "answered", text: "Covered by SC1." });
    await card("c1").locator(".replies", { hasText: "Covered by SC1." }).waitFor();
    await expectPage(box).not.toHaveAttribute("data-old");
    await expectPage(box).toHaveValue("half typed");
    await until(`document.activeElement === ${panelCard("c1")}.querySelector('input')`, 2000);
    await page.keyboard.type(" too");
    await expectPage(box).toHaveValue("half typed too");
  }, 30000);

  test("SC9720 O43: Resolve on team c2's card folds and fades it, a reload keeps both, and Unresolve brings back its reply", async () => {
    await postAgentComment("Why one?", ONE_FILE);
    await addTeammateComment("Too vague.", START_SMALL);
    await storage.comments.addUserReply("r1", "c2", "Agreed.", { runState: "running" });
    await page.goto(`${url}#artifacts/design.md`);
    await card("c1").waitFor();
    await page.click("#threadsPanel [data-tab=team]");
    const looks = async () => ({
      messages: await card("c2").locator(".msg").count(),
      opacity: await card("c2").evaluate((node) => getComputedStyle(node).opacity),
      status: await card("c2").locator(".status").allTextContents(),
      highlight: await evaluate(
        "document.querySelector('#docRoot mark[data-cid=c2]').classList.contains('is-done')",
      ),
    });
    const folded = { messages: 1, opacity: "0.6", status: ["Resolved"], highlight: true };

    await card("c2").locator(".card-fold").click();
    await card("c2").getByRole("button", { name: "Resolve" }).click();
    await until(`${panelCard("c2")}?.classList.contains('resolved')`);
    expect(await looks()).toEqual(folded);

    await page.reload();
    await card("c1").waitFor();
    await page.click("#threadsPanel [data-tab=team]");
    expect(await looks()).toEqual(folded);

    await page.click("#threadsPanel [data-fold=Resolved] summary");
    await card("c2").locator(".fold-line").click();
    await card("c2").getByRole("button", { name: "Unresolve" }).click();
    await until(`${panelCard("c2")}?.classList.contains('resolved') === false`);
    expect(await looks()).toEqual({ messages: 2, opacity: "1", status: [], highlight: false });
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
    await becomes(() => evaluate(`${frameDoc}.querySelectorAll('.card').length`), 0);
    await page.click("#threadsPanel .card[data-cid=c1] .card-head");
    await until(`${frameDoc}.querySelector('mark[data-cid=c1]').classList.contains('pulse')`);
  }, 30000);

  test("SC9713: with the card bundle answering 500, the artifact's text draws, the Activity tab opens, and the panel says the comments could not load", async () => {
    await page.route("**/assets/comment-card.js", (route) =>
      route.fulfill({ status: 500, body: "broken" }),
    );
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.querySelector('#docRoot')?.textContent.includes('Start small') === true");
    await until(
      "document.querySelector('#threadsPanel').textContent === 'Could not load the comments. Reload the page to retry.'",
    );
    await page.click("#tabActivity");
    await until("!document.querySelector('#activityPane').hidden");
  }, 30000);

  test("SC9004: dragging the comments panel's edge widens it until the page beside it is down to a readable width, which a width stored earlier and a narrower window leave it too; the width survives a reload and a double-click resets it", async () => {
    const width = async (selector: string): Promise<number> =>
      (await page.locator(selector).boundingBox({ timeout: 5000 }))?.width ?? 0;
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
    const openDesign = async (): Promise<void> => {
      await page.goto(`${url}#artifacts/design.md`);
      await page.reload();
      await page.locator("#docRoot").waitFor();
    };
    const [DOC, OTHER] = [480, 520];
    await page.setViewportSize({ width: 1500, height: 800 });
    await openDesign();
    const usual = await width(".threads");
    expect(await width(".doc-pane")).toBeGreaterThan(DOC);

    await dragTo((await grip()).x + 60);
    expect(await width(".threads")).toBeCloseTo(usual - 60, 0);
    await openDesign();
    expect(await width(".threads")).toBeCloseTo(usual - 60, 0);
    await dragTo(0);
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    // folded files leave the panel more room
    await page.locator("#filesBtn").click();
    await dragTo(0);
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    await page.locator("#filesBtn").click();
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    await page.click("#tabOverview");
    await dragTo(0);
    expect(await width(".work")).toBeCloseTo(OTHER, 0);

    await evaluate("localStorage.setItem('yok-viewer:comments-width', '1100')");
    await openDesign();
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    await page.setViewportSize({ width: 1100, height: 800 });
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await width(".doc-pane")).toBeCloseTo(DOC, 0);
    await page.click("#tabOverview");
    expect(await width(".work")).toBeCloseTo(OTHER, 0);

    await page.setViewportSize({ width: 1500, height: 800 });
    await page.click("#tabArtifacts");
    await dragTo(1500);
    expect(await width(".threads")).toBeCloseTo(280, 0);
    const at = await grip();
    await page.mouse.dblclick(at.x, at.y);
    expect(await width(".threads")).toBeCloseTo(usual, 0);
    await openDesign();
    expect(await width(".threads")).toBeCloseTo(usual, 0);
    await page.setViewportSize({ width: 800, height: 800 });
    await page.locator("#threadsGrip").waitFor({ state: "hidden" });
  }, 30000);

  const wholeRunCard = (text: string): string =>
    `[...document.querySelectorAll('#threadsPanel .card')].find((c) => c.querySelector('.card-place')?.textContent === 'Entire Run' && c.textContent.includes(${JSON.stringify(text)}))`;

  test("SC9606: the ask box stands beside every tab, and a person asks about the whole run there and reads the agent's answer there", async () => {
    await page.goto(`${url}#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    for (const tab of ["#tabArtifacts", "#tabSessions", "#tabActivity"]) {
      await page.click(tab);
      await expectPage(page.locator("#askText")).toBeVisible();
    }

    await page.fill("#askText", "What did this run change?");
    await page.keyboard.press("Control+Enter");
    await until(`!!${wholeRunCard("What did this run change?")}`);
    await until("document.querySelector('#askText').value === ''");
    await expectPage(page.locator("#threadsPanel [data-tab]")).toHaveCount(0);
    const asked = wholeRunCard("What did this run change?");
    await expectPage(page.locator("#threadsPanel .card")).toHaveCount(1);

    await until(
      `${asked}.querySelector('.awaited-words')?.textContent.startsWith('Waiting for a reply')`,
    );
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
      `${asked}.textContent.includes('It added the PR tab.') && ${asked}.querySelector('.status') === null`,
      3500,
    );
  }, 60000);

  test("SC9607: a going run with interaction off takes a question in the ask box and a reply to an earlier one", async () => {
    const policies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" as const },
    };
    await storeRun(storage, { ...run, policies });
    await storage.comments.add(
      "r1",
      [{ artifactId: null, audience: "agent", kind: "global", text: "Asked before" }],
      { runState: "running" },
    );
    await page.goto(url);
    await until(`!!${wholeRunCard("Asked before")}`);
    await expectPage(page.locator("#askNote")).toHaveText("");
    await page.fill("#askText", "And unattended?");
    await page.keyboard.press("Control+Enter");
    await until(`!!${wholeRunCard("And unattended?")}`);
    const asked = page.locator("#threadsPanel .card", { hasText: "Asked before" });
    await asked.getByRole("button", { name: "Reply", exact: true }).click();
    await expectPage(asked.getByRole("textbox")).toBeEnabled();
  }, 30000);

  // Hovers what is at the locator, moves to the + as a hand does, and presses it.
  const pressPlus = async (at: Locator): Promise<void> => {
    await at.hover();
    const plus = page.locator("#plusBtn");
    await plus.waitFor();
    const box = await plus.boundingBox();
    if (box === null) throw new Error("the + is not on screen");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
    await page.mouse.down();
    await page.mouse.up();
  };

  test("SC1: words selected in markdown show one + and no other button, which stays beside them while the pointer moves and the file scrolls, and opens the box quoting them while the ask box names the whole file", async () => {
    const words = "pushes the next heading";
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/outline.md`);
    await filePage.reads("Three detail");
    const heading = page.locator("#docRoot h2", { hasText: "One" });
    await heading.hover();
    const column = (await filePage.plus().boundingBox())?.x;
    await page.mouse.move(0, 0);
    await expectPage(filePage.plus()).toBeHidden();
    const before = await shownButtons().count();

    await filePage.select(words);
    await expectPage(shownButtons()).toHaveCount(before + 1);
    const besideWords = async () => [
      Math.abs(await filePage.plusBelowWords()) <= 4,
      (await filePage.plus().boundingBox())?.x,
    ];
    await becomes(besideWords, [true, column]);
    await heading.hover();
    await page.mouse.move(700, 500, { steps: 5 });
    expect(await besideWords()).toEqual([true, column]);
    await page.locator("#askAnchor").hover();
    await expectPage(filePage.plus()).toBeVisible();
    expect(await besideWords()).toEqual([true, column]);

    // with the words let go, the + is for the block under the pointer again
    await filePage.clearSelection();
    await expectPage(filePage.plus()).toBeHidden();
    await heading.hover();
    await expectPage(filePage.plus()).toHaveAccessibleName("Comment on this block");
    await filePage.select(words);

    const top = await filePage.scrollTop();
    await filePage.scrollTo(top - 40);
    await becomes(besideWords, [true, column]);
    // out of sight with its words, and back with them
    await filePage.scrollTo(100_000);
    await expectPage(filePage.plus()).toBeHidden();
    await filePage.scrollTo(top);
    await becomes(besideWords, [true, column]);
    // the text wraps anew when its column changes
    await page.setViewportSize({ width: 1000, height: 800 });
    await becomes(async () => (await besideWords())[0], true);

    await expectPage(agentPanel.askPlace()).toHaveText("outline.md");
    await filePage.plus().click();
    await expectPage(filePage.quote()).toHaveText(words);
    await expectPage(filePage.plus()).toBeHidden();
    await expectPage(agentPanel.askPlace()).toHaveText("outline.md");
  }, 30000);

  test("SC1: a + pressed right after words are selected, while it still stands by a hovered block or by older words, opens the box on the new words", async () => {
    await page.goto(`${url}#artifacts/outline.md`);
    await filePage.reads("Three detail");
    const pressAsSelected = async (words: string): Promise<void> => {
      await page.evaluate(() =>
        document.addEventListener(
          "selectionchange",
          () => document.querySelector<HTMLElement>("#plusBtn")?.click(),
          { once: true },
        ),
      );
      await selectText(false, words);
    };

    await page.locator("#docRoot h2", { hasText: "One" }).hover();
    await expectPage(filePage.plus()).toBeVisible();
    await pressAsSelected("pushes the next heading");
    await expectPage(filePage.quote()).toHaveText("pushes the next heading");
    await filePage.closeComposer();

    await filePage.select("pushes the next heading");
    await pressAsSelected("Three detail");
    await expectPage(filePage.quote()).toHaveText("Three detail");
  }, 30000);

  test("SC1: on a phone the + leaves with its words as they scroll under the run's tabs or the menu at the bottom, never standing over those, and comes back with them", async () => {
    await openPhone();
    await page.goto(`${url}#artifacts/outline.md`);
    await filePage.reads("Three detail");
    await filePage.select("pushes the next heading");
    const wordsTop = await page.evaluate(() => {
      const words = getSelection()?.getRangeAt(0).getBoundingClientRect();
      return (words?.top ?? 0) + scrollY;
    });
    for (const height of [40, 820]) {
      await page.evaluate((top) => scrollTo(0, top), wordsTop - height);
      await expectPage(filePage.plus()).toBeHidden();
      await page.evaluate((top) => scrollTo(0, top), wordsTop - 300);
      await becomes(async () => Math.abs(await filePage.plusBelowWords()) <= 4, true);
    }
    await wordsPlus().tap();
    await expectPage(filePage.quote()).toHaveText("pushes the next heading");
  }, 30000);

  test("SC2: words selected in an HTML artifact's frame show one + beside them, through a scroll of the frame, which opens the box quoting them, and Escape in the frame puts it away", async () => {
    await page.goto(`${url}#artifacts/mock.html`);
    const frame = page.frameLocator("#htmlFrame");
    await frame.getByText("Continue").waitFor();
    // room to scroll the frame's own page
    await frame.locator("body").evaluate((body) => {
      body.style.padding = "300px 40px 3000px";
    });
    const before = await shownButtons().count();
    await filePage.select("Sign in", { inFrame: true });
    await expectPage(shownButtons()).toHaveCount(before + 1);
    const isBeside = async () => Math.abs(await filePage.plusBelowWords()) <= 4;
    expect(await isBeside()).toBe(true);
    await frame.locator("body").evaluate(() => scrollBy(0, 50));
    await becomes(isBeside, true);

    await frame.locator("body").press("Escape");
    await expectPage(filePage.plus()).toBeHidden();

    await filePage.clearSelection();
    await filePage.select("Sign in", { inFrame: true });
    await expectPage(agentPanel.askPlace()).toHaveText("mock.html");
    await filePage.plus().click();
    await expectPage(filePage.quote()).toHaveText("Sign in");
  }, 30000);

  test("SC5: in an HTML artifact the + put away with Escape stays away when the person then clicks outside the file", async () => {
    await page.goto(`${url}#artifacts/mock.html`);
    await page.frameLocator("#htmlFrame").getByText("Continue").waitFor();
    await filePage.select("Sign in", { inFrame: true });
    await page.keyboard.press("Escape");
    await expectPage(filePage.plus()).toBeHidden();
    await agentPanel.box().click();
    // longer than the page waits before it follows a changed selection
    await page.waitForTimeout(500);
    await expectPage(filePage.plus()).toBeHidden();
  }, 30000);

  test("SC6: the + beside a block opens the box on that block's own words, a nested item's among them", async () => {
    // a diagram drawn meanwhile would move the blocks under it away from the pointer
    await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
    await page.goto(`${url}#artifacts/diagram.md`);
    const root = page.locator("#docRoot");
    const block = root.getByText("After the diagram.");
    await block.hover();
    const [plus, hovered] = await Promise.all([filePage.plus().boundingBox(), block.boundingBox()]);
    expect(Math.abs((plus?.y ?? 0) - (hovered?.y ?? 99))).toBeLessThanOrEqual(4);
    await pressPlus(block);
    await expectPage(page.locator("#composerQuote")).toHaveText("After the diagram.");
    await page.keyboard.press("Escape");

    await pressPlus(root.getByText("Inner item"));
    await expectPage(page.locator("#composerQuote")).toHaveText("Inner item");
    await page.fill("#composerText", "Is this one needed?");
    await page.click("#sendNowBtn");
    await page.locator("#docRoot mark.hl", { hasText: "Inner item" }).waitFor();
    await expectPage(page.locator("#plusBtn")).toBeHidden();
    const [stored] = await storage.comments.list("r1");
    expect(stored?.anchor).toMatchObject({ quote: "Inner item", lines: [13, 13] });
  }, 30000);

  test("a + pressed before the comments have loaded opens the box once they have", async () => {
    const { promise: isLoaded, resolve: load } = Promise.withResolvers<void>();
    await page.route("**/assets/comment-card.js", async (route) => {
      await isLoaded;
      await route.continue();
    });
    await page.goto(`${url}#artifacts/diagram.md`);
    await pressPlus(page.locator("#docRoot").getByText("Before the diagram."));
    await expectPage(page.locator("#composer")).toHaveCount(0);
    load();
    await expectPage(page.locator("#composerQuote")).toHaveText("Before the diagram.");
  }, 30000);

  test("a comment on a diagram is on the whole of it, outlines it, keeps its drawing, finds it after a reload and reaches the agent with the diagram's lines", async () => {
    await serveMermaid();
    // room for the whole box under the picture
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/diagram.md`);
    const diagram = page.locator("#docRoot pre.mermaid");
    await diagram.locator("svg").waitFor();
    const drawn = await diagram.locator("svg").innerHTML();
    expect(drawn).toContain("Browser");

    const before = typed.length;
    await pressPlus(diagram);
    await expectPage(page.locator("#composerQuote")).toHaveText("Diagram");
    const [picture, box] = await Promise.all([
      diagram.boundingBox(),
      page.locator("#composer").boundingBox(),
    ]);
    expect(box?.y ?? 0).toBeGreaterThanOrEqual((picture?.y ?? 0) + (picture?.height ?? 0));
    await page.fill("#composerText", "Where is the database?");
    await page.click("#sendNowBtn");
    const card = page.locator("#threadsPanel .card", { hasText: "Where is the database?" });
    const outlined = page.locator("#docRoot pre.mermaid[data-hl-picture]");
    await outlined.waitFor();
    await expectPage(card.locator(".quote")).toHaveText("Diagram");
    expect(await diagram.locator("svg").innerHTML()).toBe(drawn);
    await waitFor(() => typed.length > before);
    expect(typed.slice(before).join("\n")).toContain(
      'diagram.md:5-8 on "flowchart LR Browser --> Server"',
    );

    await page.reload();
    await outlined.locator("svg").waitFor();
    expect(await diagram.locator("svg").innerHTML()).toBe(drawn);
    await outlined.click();
    await page.locator("#threadsPanel .card.focus", { hasText: "Where is" }).waitFor();
    // the words beside the diagram still take a comment
    await selectText(false, "After the diagram");
    await wordsPlus().waitFor();
  }, 30000);

  const writeDiagram = (...lines: string[]): void =>
    writeFileSync(
      join(runDir, "artifacts", "diagram.md"),
      ["# Flow", "", "```mermaid", ...lines, "```", "", "After it.", ""].join("\n"),
    );

  test("in a document, a diagram's node shows its tooltip and a Gantt task goes where it links", async () => {
    await serveMermaid();
    writeDiagram(
      "flowchart LR",
      "  A[Start] --> B",
      '  click A href "https://docs.example/a" "Read the plan"',
    );
    await page.goto(`${url}#artifacts/diagram.md`);
    const drawn = page.locator("#docRoot pre.mermaid svg");
    await drawn.getByText("Start", { exact: true }).hover();
    await expectPage(page.locator(".mermaidTooltip")).toHaveText("Read the plan");

    await page.route("https://docs.example/**", (route) => route.fulfill({ body: "The plan" }));
    writeDiagram(
      "gantt",
      "  dateFormat YYYY-MM-DD",
      "  Write the plan :a1, 2026-01-01, 30d",
      '  click a1 href "https://docs.example/plan"',
    );
    await page.reload();
    await drawn.getByText("Write the plan", { exact: true }).click();
    await page.waitForURL("https://docs.example/plan");
  }, 30000);

  const ganttOf = (name: string): string =>
    `gantt\n  dateFormat YYYY-MM-DD\n  ${name} :a1, 2026-01-01, 30d\n  click a1 href "https://docs.example/${name}"`;

  test("in a document with two linked Gantt charts, a task of the first goes where it links", async () => {
    await serveMermaid();
    await page.route("https://docs.example/**", (route) => route.fulfill({ body: "The plan" }));
    writeDiagram(ganttOf("First"), "```", "", "```mermaid", ganttOf("Second"));
    await page.goto(`${url}#artifacts/diagram.md`);
    const drawn = page.locator("#docRoot pre.mermaid svg");
    await expectPage(drawn).toHaveCount(2);
    await drawn.getByText("First", { exact: true }).click();
    await page.waitForURL("https://docs.example/First");

    // also once another document's chart has been drawn and this one is put back
    await page.goto(`${url}#artifacts/diagram.md`);
    await expectPage(drawn).toHaveCount(2);
    writeFileSync(
      join(runDir, "artifacts", "steps.md"),
      `\`\`\`mermaid\n${ganttOf("Third")}\n\`\`\`\n`,
    );
    await page.goto(`${url}#artifacts/steps.md`);
    await drawn.filter({ hasText: "Third" }).waitFor();
    await page.goto(`${url}#artifacts/diagram.md`);
    await drawn.getByText("Second", { exact: true }).click();
    await page.waitForURL("https://docs.example/Second");
  }, 30000);

  test("a document's diagram that asks for its own width keeps it, and the page scrolls to the rest", async () => {
    await serveMermaid();
    const chain = Array.from({ length: 14 }, (_, n) => `  Step${n} --> Step${n + 1}`).join("\n");
    writeDiagram('%%{init: {"flowchart": {"useMaxWidth": false}}}%%', "flowchart LR", chain);
    await page.goto(`${url}#artifacts/diagram.md`);
    const drawn = page.locator("#docRoot pre.mermaid svg");
    await drawn.waitFor();
    const lost = () =>
      drawn.evaluate((svg) =>
        Math.round(Number(svg.getAttribute("width")) - svg.getBoundingClientRect().width),
      );
    await becomes(lost, 0);
  }, 30000);

  test("an edit elsewhere in a document does not flash a list that holds a diagram", async () => {
    await serveMermaid();
    const list =
      "# Flow\n\n- One\n\n  ```mermaid\n  flowchart LR\n    A --> B\n  ```\n\nAfter it.\n";
    const file = join(runDir, "artifacts", "diagram.md");
    writeFileSync(file, list);
    await page.goto(`${url}#artifacts/diagram.md`);
    await page.locator("#docRoot pre.mermaid svg").waitFor();
    writeFileSync(file, list.replace("After it.", "Edited since."));
    await page.locator("#docRoot", { hasText: "Edited since." }).waitFor();
    await expectPage(page.locator("#docRoot > .changed")).toHaveText(["Edited since."]);
  }, 30000);

  test("a link to another file of the run in a diagram's label opens that file", async () => {
    await serveMermaid();
    writeDiagram("flowchart LR", `  A["<a href='design.md'>The design</a>"] --> B`);
    await page.goto(`${url}#artifacts/diagram.md`);
    await page.locator("#docRoot pre.mermaid svg a", { hasText: "The design" }).click();
    await page.waitForURL(`${url}#artifacts/design.md`);
    await expectPage(page.locator("#docRoot")).toContainText("one file per run");
  }, 30000);

  test("the first edit to an open document flashes the block that changed and not its diagram", async () => {
    await serveMermaid();
    await page.goto(`${url}#artifacts/diagram.md`);
    await page.locator("#docRoot pre.mermaid svg").waitFor();
    writeFileSync(
      join(runDir, "artifacts", "diagram.md"),
      DIAGRAM.replace("After the diagram.", "Edited since."),
    );
    await page.locator("#docRoot", { hasText: "Edited since." }).waitFor();
    await expectPage(page.locator("#docRoot > .changed")).toHaveText(["Edited since."]);
  }, 30000);

  test("a comment on a document's diagram that cannot be drawn is on the whole of its code block, and is there after a reload", async () => {
    await serveMermaid();
    writeDiagram("flowchart LR", "  A --> --> ((");
    await page.goto(`${url}#artifacts/diagram.md`);
    const code = page.locator("#docRoot pre:not(.mermaid)", { hasText: "A --> --> ((" });
    await code.waitFor();
    await pressPlus(code);
    await expectPage(page.locator("#composerQuote")).toHaveText("Diagram");
    await page.fill("#composerText", "This one is broken.");
    await page.click("#sendNowBtn");
    const outlined = page.locator("#docRoot pre:not(.mermaid)[data-hl-picture]");
    await outlined.waitFor();
    await page.reload();
    await outlined.waitFor();
    await expectPage(outlined.locator("mark")).toHaveCount(0);
  }, 30000);

  test("a diagram an HTML artifact draws after it loads takes a comment as a whole, which finds it after a reload", async () => {
    await page.goto(`${url}#artifacts/drawn.html`);
    const frame = page.frameLocator("#htmlFrame");
    await pressPlus(frame.locator("svg"));
    await expectPage(page.locator("#composerQuote")).toHaveText("Diagram");
    await page.fill("#composerText", "Name the port.");
    await page.click("#sendNowBtn");
    const outlined = frame.locator("svg[data-hl-picture]");
    await outlined.waitFor();
    const [stored] = await storage.comments.list("r1");
    expect(stored?.anchor).toMatchObject({ quote: "Browser · Server", selector: "div > svg" });
    await page.reload();
    await outlined.waitFor();
    await expectPage(outlined.locator("text")).toHaveText(["Browser", "Server"]);

    await pressPlus(frame.getByText("Read this first."));
    await expectPage(page.locator("#composerQuote")).toHaveText("Read this first.");
  }, 30000);

  test("SC35: text selected inside an HTML artifact becomes a comment with an element path", async () => {
    await page.goto(`${url}#artifacts/mock.html`);
    await until(
      "document.querySelector('#htmlFrame')?.contentDocument?.getElementById('go')?.textContent === 'Continue'",
    );
    await selectText(true, "Sign in");
    await wordsPlus().click();
    await page.fill("#composerText", "Make the title bolder");
    await page.click("#sendNowBtn");
    await page.locator("#threadsPanel .card", { hasText: "Make the title" }).waitFor();
    const [stored] = await storage.comments.list("r1");
    expect(stored?.anchor).toMatchObject({ selector: "div.mk-card > h2.mk-title" });
  }, 30000);

  test("an HTML artifact loads a sibling module script and fetches a sibling file, and the fetched text takes a comment", async () => {
    await page.goto(`${url}#artifacts/module.html`);
    const text = (id: string): string =>
      `document.querySelector('#htmlFrame')?.contentDocument?.getElementById('${id}')?.textContent`;
    await until(`${text("mod")} === 'module ran' && ${text("data")} === 'fetched'`);
    await selectText(true, "fetched");
    await wordsPlus().click();
    await page.fill("#composerText", "Say where this came from");
    await page.click("#sendNowBtn");
    await page.locator("#threadsPanel .card", { hasText: "Say where this came from" }).waitFor();
    const [stored] = await storage.comments.list("r1");
    expect(stored?.anchor).toMatchObject({ selector: "p:nth-of-type(2)" });
    await expectPage(page.locator("#threadsPanel [data-fold=Outdated]")).toHaveCount(0);
  }, 30000);

  test("SC2: an mp4 artifact opens as a video player with controls on its raw URL, not the no-preview message", async () => {
    const clip = join(runDir, "artifacts", "clip.mp4");
    writeFileSync(clip, new Uint8Array([0, 0, 0, 24]));
    await storeRun(storage, run, seedState(runDir, {}), ["artifacts/clip.mp4"]);
    try {
      await page.goto(`${url}#artifacts/clip.mp4`);
      await until("document.querySelector('#docHost video') !== null");
      await becomes(
        () =>
          evaluate(
            "(() => { const v = document.querySelector('#docHost video'); return [v.controls, v.getAttribute('src').includes('/raw/artifacts/clip.mp4'), document.querySelector('#docHost').textContent.includes('No preview for this file type.')]; })()",
          ),
        [true, true, false],
      );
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

  test("the table of contents stands under the open file, jumps to a section and marks the one being read, and the files fold away and come back", async () => {
    await page.goto(`${url}#artifacts/outline.md`);
    await until("document.querySelectorAll('#outline button').length > 0");
    await expectPage(page.locator("#outline button")).toHaveText(["One", "Two", "Three"]);

    await page.setViewportSize({ width: 1000, height: 800 });
    await page.click("#outline li:nth-child(3) button");
    await untilBelowHead("Three");
    await expectPage(page).toHaveURL(({ hash }) => hash === "#artifacts/outline.md#three");
    // it stands under its file in the list, and marks the section being read
    const open = page.locator("#fileList li", {
      has: page.locator(".file-btn[aria-current=true]"),
    });
    const now = open.locator("#outline button[aria-current=true]");
    await now.filter({ hasText: "Three" }).waitFor();

    // sections near the end are all on screen at once, and the one pressed is still the one marked
    await page.setViewportSize({ width: 1400, height: 9000 });
    for (const name of ["Two", "Three", "One"]) {
      await open.locator("#outline button", { hasText: name }).click();
      await now.filter({ hasText: name }).waitFor({ timeout: 3000 });
    }
    // each press is a step, so Back goes to the section before
    await expectPage(page).toHaveURL(({ hash }) => hash === "#artifacts/outline.md#one");
    await page.goBack();
    await now.filter({ hasText: "Three" }).waitFor();
    await page.goBack();
    await now.filter({ hasText: "Two" }).waitFor();
    // until the reader scrolls on
    await page.setViewportSize({ width: 1400, height: 800 });
    await open.locator("#outline button", { hasText: "Three" }).click();
    await page.locator("#docPane").evaluate((pane) => pane.scrollTo(0, 0));
    // over the first section, that one is marked, as on opening a file
    await now.filter({ hasText: "One" }).waitFor();

    // a press on the open file folds them, and the next one brings them back
    const file = open.locator(".file-btn");
    await file.click();
    await expectPage(open.locator("#outline")).toBeHidden();
    await file.click();
    await expectPage(open.locator("#outline")).toBeVisible();

    // the files fold away to leave the room to the document, also after a reload
    const width = () => page.locator("#docPane").evaluate((pane) => pane.clientWidth);
    await page.setViewportSize({ width: 1400, height: 800 });
    const before = await width();
    await page.getByRole("button", { name: "Hide files" }).click();
    expect(await width()).toBeGreaterThan(before + 200);
    await page.reload();
    await page.getByRole("button", { name: "Show files" }).click();
    await open.waitFor();
    expect(await width()).toBe(before);
  }, 30000);

  test("a page shows its words while a picture in it still loads", async () => {
    await page.route("**/slow.png", () => {});
    await page.route("**/raw/artifacts/mock.html*", (route) =>
      route.fulfill({ contentType: "text/html", body: "<p>Read me now</p><img src='/slow.png'>" }),
    );
    await page.goto(`${url}#artifacts/mock.html`, { waitUntil: "commit" });
    await page.locator("#docHost [role=status]").waitFor();
    await page.frameLocator("#htmlFrame").getByText("Read me now").waitFor();
    expect((await page.locator("#htmlFrame").boundingBox())?.height).toBeGreaterThan(100);
  }, 30000);

  test("an open file stays on screen when reading its new version fails, and one that breaks off as it opens says so", async () => {
    await page.goto(`${url}#artifacts/outline.md`);
    await page.locator("#docRoot h1").waitFor();
    await page.route("**/file?path=*", (route) => route.abort());
    let failed = 0;
    page.on("requestfailed", (request) => {
      if (request.url().includes("/file?")) failed += 1;
    });
    // the page is told only of changes made after the server first looked at the files
    for (let n = 1; failed === 0 && n <= 50; n++) {
      writeFileSync(join(runDir, "artifacts", "outline.md"), `${OUTLINE}\nMore ${n}.`);
      await page.waitForTimeout(200);
    }
    expect(failed).toBeGreaterThan(0);
    await page.waitForTimeout(200);
    await expectPage(page.locator("#docRoot h1")).toHaveCount(1);

    await page.unroute("**/file?path=*");
    await page.route("**/file?path=*", async (route) => {
      await Bun.sleep(400);
      await route.fulfill({ status: 200, body: "{" });
    });
    await page.locator("#fileList .file-btn", { hasText: "design.md" }).first().click();
    await page.locator("#docHost .empty").waitFor();
    await expectPage(page.locator("#docHost [role=status]")).toHaveCount(0);
  }, 30000);

  test("a file that takes a moment shows a loader in place of the last one, a page until it has loaded, and one that never comes says so", async () => {
    const loader = page.locator("#docHost [role=status]");
    const fileOf = (name: string) => page.locator("#fileList .file-btn", { hasText: name }).first();
    const later = async (route: Route) => {
      await Bun.sleep(900);
      await route.continue();
    };
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.querySelector('#docRoot')?.textContent.includes('Start small') === true");

    await page.route("**/file?path=*outline.md", later);
    await fileOf("outline.md").click();
    await loader.filter({ hasText: "outline.md" }).waitFor();
    await expectPage(page.locator("#docRoot")).toHaveCount(0);
    await page.locator("#docRoot h1").waitFor();
    await expectPage(loader).toHaveCount(0);

    await page.route("**/raw/artifacts/mock.html*", later);
    await fileOf("mock.html").click();
    await loader.filter({ hasText: "mock.html" }).waitFor();
    await loader.waitFor({ state: "detached" });
    await expectPage(page.locator("#htmlFrame")).toBeVisible();

    await page.route("**/file?path=*design.md", (route) => route.abort());
    await fileOf("design.md").click();
    await page.locator("#docHost .empty").waitFor();
    await expectPage(loader).toHaveCount(0);
  }, 30000);

  test("a picture shows a loader until it has come, and takes a comment on the whole of it, which reaches the agent", async () => {
    const dot =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const picture = join(runDir, "artifacts", "shot.png");
    writeFileSync(picture, Buffer.from(dot, "base64"));
    const listed = ["artifacts/design.md", "artifacts/shot.png"];
    await storeRun(storage, run, seedState(runDir, {}), listed);
    try {
      await page.route("**/raw/artifacts/shot.png*", async (route) => {
        await Bun.sleep(700);
        await route.continue();
      });
      await page.goto(`${url}#artifacts/design.md`);
      await page.locator("#docRoot").waitFor();
      await page.locator("#fileList .file-btn", { hasText: "shot.png" }).click();
      const loader = page.locator("#docHost [role=status]");
      await loader.waitFor();
      await loader.waitFor({ state: "detached" });
      await expectPage(page.locator("#docHost img")).toBeVisible();

      await page.click("#globalBtn");
      await page.fill("#composerText", "Why is this grey?");
      await page.click("#sendNowBtn");
      const card = page.locator("#threadsPanel .card", { hasText: "Why is this grey?" });
      await card.waitFor();
      await expectPage(card.locator(".card-place")).toHaveText("shot.png");
      await waitFor(() => typed.some((call) => call.includes("shot.png")));
      await expectPage(page.locator("#threadsPanel [data-fold=Outdated]")).toHaveCount(0);
    } finally {
      rmSync(picture);
    }
  }, 30000);

  test("a file whose name holds # opens from its link, keeps its address through a section jump and a reload, and opens on a hash change", async () => {
    mkdirSync(join(runDir, "artifacts", "notes"));
    writeFileSync(join(runDir, "artifacts", "notes", "round #2.md"), OUTLINE);
    writeFileSync(join(runDir, "artifacts", "release notes.md"), "# Release\n");
    await storeRun(storage, run, seedState(runDir, {}), [
      "artifacts/notes/round #2.md",
      "artifacts/release notes.md",
    ]);
    const shown = (path: string): string =>
      `document.querySelector('#docPath').textContent === ${JSON.stringify(path)}`;
    try {
      await page.goto(`${url}#artifacts/notes/round%20%232.md`);
      await until(shown("artifacts/notes/round #2.md"));
      await expectPage(page).toHaveURL(({ hash }) => hash === "#artifacts/notes/round%20%232.md");

      await until("document.querySelectorAll('#outline button').length > 0");
      await page.setViewportSize({ width: 1000, height: 800 });
      await page.click("#outline li:nth-child(3) button");
      await untilBelowHead("Three");
      await expectPage(page).toHaveURL(
        ({ hash }) => hash === "#artifacts/notes/round%20%232.md#three",
      );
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
    await becomes(
      () =>
        evaluate(
          `${fold}.classList.contains('folded') && ${fold}.clientHeight < ${fold}.scrollHeight`,
        ),
      true,
    );
    await expectPage(page.locator("#docRoot .fold-btn").first()).toHaveAttribute("data-more", "20");
    await page.click("#docRoot .fold-btn");
    await expectPage(
      page.locator("#docRoot pre.language-ts, #docRoot pre:has(code.language-ts)").first(),
    ).not.toContainClass("folded");

    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.click("#docRoot pre:has(code.language-ts) .copy-btn");
    await until(
      "document.querySelector('#docRoot pre:has(code.language-ts) .copy-btn').dataset.state === 'copied'",
    );
    await becomes(
      async () =>
        (await page.evaluate(() => navigator.clipboard.readText())).includes("const line50 = 50;"),
      true,
    );
  }, 30000);

  test("a diff shows more of its file above and below on request, until the file runs out", async () => {
    await page.goto(`${url}#artifacts/steps.md`);
    await until("!!document.querySelector('#docRoot .hunk .expand-btn')");
    const hunk = "document.querySelector('#docRoot .hunk')";
    const shown = `[${hunk}.dataset.from, ${hunk}.dataset.to].join('-')`;
    await becomes(() => evaluate(shown), "19-21");

    await page.click("#docRoot .expand-btn[data-dir=up]");
    await until(`${shown} === '9-21'`);
    await becomes(
      () => evaluate(`${hunk}.querySelector('.diff-line').textContent`),
      " export const v9 = 9;",
    );
    await expectPage(page.locator("#docRoot .hunk .diff-line .hljs-keyword")).not.toHaveCount(0);

    await page.click("#docRoot .expand-btn[data-dir=up]");
    await until(`${shown} === '1-21'`);
    await expectPage(page.locator("#docRoot .hunk .expand-btn[data-dir=up]").first()).toBeHidden();
    for (const expected of ["1-31", "1-40"]) {
      await page.click("#docRoot .expand-btn[data-dir=down]");
      await until(`${shown} === '${expected}'`);
    }
    await expectPage(
      page.locator("#docRoot .hunk .expand-btn[data-dir=down]").first(),
    ).toBeHidden();
  }, 30000);

  test("a file path, a diff and the open artifact each open in the editor at their line", async () => {
    await page.goto(`${url}#artifacts/steps.md`);
    await until("!!document.querySelector('#docRoot code[data-path]')");
    opened.length = 0;
    await page.click("#docRoot code[data-path]");
    await page.locator(".notice").waitFor();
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
      await expectPage(page.locator("#approveBtn").first()).toBeHidden();

      await page.goto(`${url}#artifacts/design.md`);
      await until(
        `document.querySelector('#docPath').textContent === 'artifacts/design.md' && !${approveHidden}`,
      );
      await expectPage(page.locator("#docBadge").first()).toHaveText("Waiting for your approval");
      await page.click("#approveBtn");
      await expectPage(page.locator("#approveBtn").first()).toBeHidden();
      await until(
        "[...document.querySelectorAll('#threadsPanel .card .chip')].some((c) => c.textContent === 'Approved')",
      );
      await expectPage(page.locator("#approveBtn").first()).toBeHidden();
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
    await becomes(async () => (await evaluate(icon)) === plain, false);
    await putState(seedState(runDir, {}));
    await until("document.title === 'demo · yok'");
    await becomes(() => evaluate(icon), plain);
  }, 30000);

  test("a run whose agent hit an error shows the agent's own words under what it needs, as text", async () => {
    const blocker = {
      reason: "agent-error" as const,
      since: "2026-01-01T00:01:00.000Z",
      details: { error: "crash", message: "exit 1: <b>no space</b> left" },
    };
    await putState({ ...seedState(runDir, {}), status: "blocked", blockers: [blocker] });
    try {
      await page.goto(url);
      const need = page.locator("#nowBox");
      await need.getByText("The agent hit an error and stopped").waitFor();
      await expectPage(need.locator("small").first()).toHaveText(blocker.details.message);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC531: an unattended going run's page takes comments for its agent and for the team on selected words", async () => {
    const policies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" as const },
    };
    await putState({ ...seedState(runDir, {}), policies });
    try {
      await page.goto(`${url}#artifacts/design.md`);
      await until("!!document.querySelector('#docRoot')");
      await selectText(false, "Start small");
      await wordsPlus().click();
      const option = (name: string) =>
        page.locator("#composerAudience").getByRole("radio", { name });
      await expectPage(option("Agent")).toBeChecked();
      await expectPage(option("Team")).toBeEnabled();
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC13: Send posts one comment at once, Control+Enter does the same, no batch appears, and stored anchors keep their lines", async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${url}#artifacts/design.md`);
    await until("document.querySelector('#docPath').textContent === 'artifacts/design.md'");
    await evaluate(`(() => {
      window.sawBatch = false;
      new MutationObserver(() => { if (document.querySelector('.card.draft')) window.sawBatch = true; })
        .observe(document.body, { childList: true, subtree: true });
      return true;
    })()`);

    await selectText(false, "Start small");
    await wordsPlus().click();
    await page.fill("#composerText", "Say how small.");
    await page.click("#sendNowBtn");

    await selectText(false, "second sentence");
    await wordsPlus().click();
    await page.fill("#composerText", "Cut the second sentence.");
    await page.keyboard.press("Control+Enter");

    for (const text of ["Say how small.", "Cut the second sentence."])
      await until(`${cardWith(text)}?.querySelector('.status')?.textContent === 'Sent'`);
    await becomes(() => evaluate("window.sawBatch"), false);
    const stored = await storage.comments.list("r1");
    expect(
      stored
        .filter((c) => ["Say how small.", "Cut the second sentence."].includes(c.text))
        .map((c) => c.anchor !== undefined && "lines" in c.anchor && Array.isArray(c.anchor.lines)),
    ).toEqual([true, true]);
  }, 30000);

  test("SC15: at desktop width no block shows an L-number label", async () => {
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
    await becomes(
      () =>
        evaluate(
          "[...document.querySelectorAll('#docRoot [data-lines]')].map((b) => getComputedStyle(b, '::before').content).filter((c) => /L/.test(c))",
        ),
      [],
    );
  }, 30000);

  test("a failed Send keeps the box open with its words and the error, and a failed Approve shows the button again", async () => {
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
      await selectText(false, "Start small");
      await wordsPlus().click();
      await page.fill("#composerText", "Never sent.");
      await page.click("#sendNowBtn");

      await page.locator("#composer .send-error", { hasText: "disk full" }).waitFor();
      await expectPage(page.locator("#composerText")).toHaveValue("Never sent.");
      await page.keyboard.press("Escape");
      await expectPage(page.locator("#composer")).toHaveCount(0);

      await page.click("#approveBtn");
      await page.locator(".notice", { hasText: "disk full" }).waitFor();
      await until(`!${approveHidden}`);
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);

  test("SC16: hovering the second bullet of a file that takes comments marks that bullet, while the list and the other bullets stay transparent", async () => {
    await page.goto(`${url}#artifacts/list.md`);
    await until("document.querySelectorAll('#docRoot li').length === 3");
    await page.hover("#docRoot li:nth-child(2)");
    await becomes(
      () =>
        evaluate(
          "['ul', 'li:nth-child(1)', 'li:nth-child(2)', 'li:nth-child(3)'].map((s) => getComputedStyle(document.querySelector('#docRoot ' + s)).backgroundColor !== 'rgba(0, 0, 0, 0)')",
        ),
      [false, false, true, false],
    );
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
  const unsentCount = "document.querySelectorAll('#threadsPanel .card.draft').length";

  test("SC40: a checklist's boxes can only be clicked while its file waits for approval", async () => {
    await openFile("factors.md");
    await expectPage(page.locator(`${box(1)}`).first()).toBeDisabled();
    await awaiting("factors.md");
    try {
      await page.reload();
      await until("!document.querySelector('#approveBtn').hidden");
      await until(`document.querySelector('${box(1)}')?.disabled === false`);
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
      await expectPage(page.locator(`${box(2)}`).first()).not.toBeChecked();
      await until(`${unsentCount} === 1`);
      await becomes(() => evaluate(`!!${cardWith("Untick this")}`), true);

      await page.click(box(2));
      await until(`${unsentCount} === 0`);
      await expectPage(page.locator(`${box(2)}`).first()).toBeChecked();

      await page.click(box(2));
      await page.click(box(3));
      await until(`${unsentCount} === 2`);
      await becomes(() => evaluate(`!!${cardWith("Tick this")}`), true);
      const before = typed.length;
      await page.click("#sendBtn");
      await until(`${unsentCount} === 0`);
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
      await until(`${unsentCount} === 1`);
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
      await page.click("#threadsPanel [data-tab=team]");
      const cardBox = "document.querySelector('#threadsPanel .task-box')";
      await until(`!!${cardBox}`);
      await expectPage(page.locator("#threadsPanel .task-box").first()).toBeDisabled();
      await page.click(box(3));
      await page.click("#threadsPanel [data-tab=agent]");
      await until(`${unsentCount} === 2`);
      await expectPage(page.locator(`${box(2)}`).first()).not.toBeChecked();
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
      await until(`${unsentCount} === 1`);
      const before = typed.length;
      await page.click("#approveBtn");
      await until(`${unsentCount} === 0`);
      for (let i = 0; i < 50 && !typed.slice(before).some((t) => t.includes("approved:")); i++)
        await Bun.sleep(100);
      const message = typed.slice(before).find((t) => t.includes("approved:")) ?? "";
      expect(message).toContain('scenarios.md:3 on "F1 Coupon: changes the total"\n  Untick this');
      expect(message.indexOf("Untick this")).toBeLessThan(message.indexOf("approved:"));
    } finally {
      await storeRun(storage, run);
    }
  }, 30000);
  test("a file shows as Draft with its stage as the step writes it, updates and takes a comment, and the same file is Final with that comment once the step hands it over", async () => {
    const ref = { id: run.id, cwd, name: "demo" };
    const emit = async (type: string, payload: Readonly<Record<string, JsonValue>>) => {
      const node = { nodeId: "design", nodeRunId: "nr-1" };
      const stored = await appendRunEvent(storage, ref, {
        type,
        source: "workflow",
        ...node,
        payload,
      });
      if (!stored.ok) throw new Error(stored.error);
    };
    const write = (file: string, text: string) =>
      writeFileSync(join(runDir, "artifacts", file), text);
    rmSync(join(runDir, "artifacts", "design.md"));
    await storeRun(storage, run, seedState(runDir, {}));
    await emit("workflow.node.started", { nodeType: "agent" });
    await emit("artifact.registered", {
      artifacts: [
        { type: "design", path: "artifacts/design.md" },
        { type: "notes", path: "artifacts/notes.txt", internal: true },
      ],
    });

    await page.goto(`${url}#artifacts`);
    await expectPage(filePage.emptyState()).toContainText("once its step writes it");

    write("design.md", "# Two buttons\n\nThe first words.\n");
    await filePage.open("design.md");
    await filePage.reads("The first words.");
    await expectPage(filePage.row("design.md")).toHaveText("DesignDraftdesign.md · from Design");
    await expectPage(filePage.status()).toHaveText("Draft");
    await expectPage(filePage.stage()).toHaveText("From Design");

    write("design.md", "# Two buttons\n\nThe second words.\n");
    await filePage.reads("The second words.");
    await filePage.commentOnFile().click();
    await filePage.words().fill("Why two buttons?");
    await page.click("#sendNowBtn");
    await agentPanel.card("Why two buttons?").waitFor();

    write("notes.txt", "n");
    await filePage.unfold("Internal files");
    await expectPage(filePage.row("notes.txt")).toHaveText("notes.txtDraft");

    await emit("artifact.approval.requested", { path: "artifacts/design.md" });
    await expectPage(filePage.status()).toHaveText("Waiting for your approval");
    await expectPage(filePage.row("design.md")).toContainText("Draft");

    await emit("artifact.approval.granted", { path: "artifacts/design.md" });
    await emit("workflow.node.completed", {
      nodeType: "agent",
      attempts: 1,
      artifacts: [{ type: "design", path: "artifacts/design.md" }],
    });
    await expectPage(filePage.status()).toHaveText("Final");
    await expectPage(filePage.row("design.md")).toHaveText(/^Designdesign\.md\s· from Design/);
    await expectPage(agentPanel.card("Why two buttons?")).toHaveCount(1);
    await expectPage(filePage.row("notes.txt")).toHaveText("notes.txtDraft");
    rmSync(join(runDir, "artifacts", "notes.txt"));
  }, 30000);

  test("the file list holds the files a person reads on top and the internal ones folded below, by stage and group, each fold saying how many comments wait inside", async () => {
    const step = (
      nodeRunId: string,
      startedAt: string,
      artifacts: NodeRun["artifacts"],
    ): NodeRun => ({
      nodeRunId,
      nodeType: "agent",
      status: "completed",
      startedAt,
      completedAt: startedAt,
      artifacts,
    });
    const shots = [1, 2, 10, 3, 4, 5].map((n) => `verification/screenshots/shot-${n}.png`);
    const loose = ["phases/phase-1.md", "phases/phase-2.md", "verification/run-log.jsonl"];
    const documents = ["plan.md", "plan.html", "verification/proof-report.html"];
    for (const file of [...documents, ...loose, ...shots]) {
      mkdirSync(dirname(join(runDir, "artifacts", file)), { recursive: true });
      writeFileSync(join(runDir, "artifacts", file), "# Words here\n\nSome words.\n");
    }
    const state = seedState(runDir, {
      qa: step("n-3", "2026-01-01T03:00:00.000Z", [
        {
          type: "proof-report",
          path: "artifacts/verification/proof-report.html",
          title: "How it was tested",
        },
        {
          type: "files",
          path: "artifacts/verification/screenshots/*",
          title: "Screenshots",
          internal: true,
        },
      ]),
      design: step("n-1", "2026-01-01T01:00:00.000Z", [
        { type: "design", path: "artifacts/design.md" },
      ]),
      planning: step("n-2", "2026-01-01T02:00:00.000Z", [
        { type: "plan", path: "artifacts/plan.md", internal: true },
        { type: "plan-page", path: "artifacts/plan.html" },
        { type: "phases", path: "artifacts/phases/*", internal: true },
      ]),
    });
    await storeRun(storage, run, state);
    for (const [nodeRunId, nodeId] of [
      ["n-1", "design"],
      ["n-2", "planning"],
      ["n-3", "qa"],
    ] as const) {
      const started = await appendRunEvent(
        storage,
        { id: run.id, cwd, name: "demo" },
        {
          type: "workflow.node.started",
          source: "workflow",
          nodeId,
          nodeRunId,
          payload: { nodeType: "agent" },
        },
      );
      if (!started.ok) throw new Error(started.error);
    }
    const phase = await storage.artifacts.ensureForPath("r1", "artifacts/phases/phase-2.md");
    const design = await storage.artifacts.ensureForPath("r1", "artifacts/design.md");
    const say = (artifactId: string, audience: "agent" | "team") =>
      ({ artifactId, audience, kind: "global", text: `For the ${audience}` }) as const;
    await storage.comments.add("r1", [say(phase.id, "agent"), say(design.id, "team")], {
      runState: "running",
    });
    const list = page.locator("#fileList");
    // an internal file goes by its file's name
    const rows = () =>
      list.locator("b, .internal code, .stage, .list-fold span:first-child").allTextContents();
    const fold = (name: string) => list.locator(".list-fold", { hasText: name });
    try {
      await page.goto(`${url}#artifacts/design.md`);
      await fold("Internal files").waitFor();
      expect(await rows()).toEqual(["Design", "Plan", "How it was tested", "Internal files"]);
      await expectPage(list.locator(".file-btn").first().locator(".open-mark")).toHaveText(
        "1 open",
      );
      await expectPage(fold("Internal files").locator(".open-mark")).toHaveText("1 open");
      await expectPage(fold("Internal files").locator(".count")).toHaveText("9");

      await fold("Internal files").click();
      // a short group stands open; the longer one waits to be asked for
      const phases = ["Phases", "phase-1.md", "phase-2.md"];
      const inside = ["Planning", "plan.md", ...phases, "QA", "Screenshots"];
      expect(await rows()).toEqual([
        "Design",
        "Plan",
        "How it was tested",
        "Internal files",
        ...inside,
      ]);
      await fold("Screenshots").click();
      expect((await rows()).slice(-6)).toEqual([1, 2, 3, 4, 5, 10].map((n) => `shot-${n}.png`));

      // an answer settles the agent's, Resolve the team's
      await storage.comments.reply("r1", "c1", { status: "answered", text: "Yes." });
      await storage.comments.setResolved("r1", "c2", true);
      await list.locator(".open-mark").first().waitFor({ state: "detached" });
      await until("document.querySelector('#fileList .open-mark') === null");

      // opened from elsewhere, a folded file shows in the list
      await fold("Internal files").click();
      await page.goto(`${url}#artifacts/phases/phase-1.md`);
      await list.locator('.file-btn[aria-current="true"]', { hasText: "phase-1.md" }).waitFor();

      // in a short list, the open file is in sight
      await page.setViewportSize({ width: 1280, height: 420 });
      await page.goto(`${url}#artifacts/design.md`);
      await page.goto(`${url}#artifacts/verification/screenshots/shot-10.png`);
      const open = list.locator('.file-btn[aria-current="true"]', { hasText: "shot-10.png" });
      await open.waitFor();
      await until(`(() => {
        const list = document.querySelector('#fileList').getBoundingClientRect();
        const row = document.querySelector('#fileList .file-btn[aria-current="true"]').getBoundingClientRect();
        return row.top >= list.top && row.bottom <= list.bottom;
      })()`);
    } finally {
      for (const folder of ["phases", "verification", "plan.md", "plan.html"]) {
        rmSync(join(runDir, "artifacts", folder), { recursive: true, force: true });
      }
    }
  }, 30000);
});

// The runs page reads the run list from /stream, so this suite seeds the runs and the users
// and drives that page.
describe("asking after the run in a browser", () => {
  const ANSWER = "One file per run keeps the page simple.";
  // each headless call a question in this test made: the agent type asked and its message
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
    await seedRun(storage, run, state, ["artifacts/design.md"]);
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
        gitExec: execWithTimeout(60_000),
        providerFor: (agent) =>
          claudeOver(fake.host, async (request) => {
            asked.push({ agent, prompt: request.prompt });
            while (holdAnswer) await Bun.sleep(20);
            return { ok: true, sessionId: "s-q", output: JSON.stringify({ answers }) };
          }),
        host: fake.host,
        home,
        gated: false,
        sessions: memorySessionStore(),
        log: noopLogger,
        now: () => new Date(),
        storage,
        stopping: new AbortController().signal,
        openInEditor: () => ({ ok: true, value: null }),
      }).fetch,
      websocket,
    });
    origin = `http://localhost:${server.port}`;
    stop = () => server.stop(true);
  });

  beforeEach(() => {
    asked.length = 0;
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
    await selectText(false, "one file per run");
    await wordsPlus().click();
  };

  test("SC9516: after a Claude run ends, a person asks on an artifact, a headless call takes the question with no terminal opened, and its answer appears under the question", async () => {
    holdAnswer = true;
    await openComposer("asked");
    await page.fill("#composerText", "Why one file per run?");
    await page.click("#sendNowBtn");
    const card = cardWith("Why one file per run?");
    await until(`${card}?.querySelector('.status').textContent === 'Sent'`);

    expect(asked.map((call) => call.agent)).toEqual(["claude"]);
    expect(asked[0]?.prompt).toContain("Why one file per run?");
    expect([fake.created, fake.typed]).toEqual([[], []]);

    holdAnswer = false;
    await until(`${card}.textContent.includes('${ANSWER}')`, 3500);
  }, 60000);

  test("SC9517: a finished Codex run's page leaves the composer's Agent option on and picked, and a question sent there is asked of Codex and answered", async () => {
    await openComposer("codex-run");
    await expectPage(page.locator("#composerAgentOff")).toHaveCount(0);
    const toAgent = page.locator("#composerAudience").getByRole("radio", { name: "Agent" });
    await expectPage(toAgent).toBeEnabled();
    await expectPage(toAgent).toBeChecked();

    await page.fill("#composerText", "And on Codex?");
    await page.click("#sendNowBtn");
    const card = cardWith("And on Codex?");
    await until(`${card}?.textContent.includes('${ANSWER}')`, 3500);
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
      // ritesh-gh's runs are named with no run folder, so they read as having no run folder.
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
        gitExec: execWithTimeout(60_000),
        providerFor: () => claudeOver(host),
        host,
        home: QUESTION_HOME,
        gated: false,
        log: noopLogger,
        now: () => new Date(),
        storage,
        sessions: memorySessionStore(),
        stopping: new AbortController().signal,
        openInEditor: () => ({ ok: true, value: null }),
      }).fetch,
      websocket,
    });
    viewer = { origin: `http://localhost:${server.port}`, stop: () => server.stop(true) };
  });

  afterAll(() => viewer.stop());

  const allCount = "document.querySelector('#tabs .tab .n').textContent";
  const shownIds =
    "[...document.querySelectorAll('#list .item a.open')].map((a) => a.getAttribute('href').split('/').pop())";
  const startedBy = "[...document.querySelectorAll('#list .by')].map((cell) => cell.textContent)";

  test("SC126 (SC41): picking ritesh-gh in Person, or searching ritesh@, narrows All to ritesh-gh's 2 runs, newest first", async () => {
    await page.goto(`${viewer.origin}/runs`);
    await until("document.querySelectorAll('#who option').length === 3");
    await expectPage(page.locator("#who option")).toHaveText(["Everyone", "Asha", "ritesh-gh"]);

    await page.selectOption("#who", { label: "ritesh-gh" });
    await until(`${allCount} === "2"`);
    await becomes(() => evaluate(shownIds), ["r-3", "r-1"]);
    await becomes(() => evaluate(startedBy), ["ritesh-gh", "ritesh-gh"]);

    await page.selectOption("#who", { label: "Everyone" });
    await until(`${allCount} === "5"`);
    await page.fill("#search", "ritesh@");
    await until(`${allCount} === "2"`);
    await becomes(() => evaluate(shownIds), ["r-3", "r-1"]);
    await becomes(() => evaluate(startedBy), ["ritesh-gh", "ritesh-gh"]);
  }, 60000);

  test("SC317: a run waiting for approval of artifacts/design.md reads Blocked: Approval, and names design.md in its title; one stopped by an agent error puts the error there", async () => {
    const blocker = {
      reason: "approval" as const,
      node: "design",
      since: "2026-10-29T10:06:00.000Z",
      details: { nodeRunId: "nr-design", file: "artifacts/design.md" },
    };
    const state = `document.querySelector('#list .item:has(a[href="/runs/r-5"]) .state')`;
    await storeRun(storage, blockedRun.run, { ...blockedRun.state, blockers: [blocker] });
    try {
      await page.goto(`${viewer.origin}/runs`);
      await until(`${state}?.textContent.includes('Design · ')`);
      await becomes(() => evaluate(`${state}.firstElementChild.textContent`), "Blocked: Approval");
      await becomes(
        () => evaluate(`${state}.lastElementChild.title`),
        "design.md is ready for you to approve",
      );

      const error = {
        reason: "agent-error" as const,
        since: blocker.since,
        details: { error: "crash", message: "exit 1" },
      };
      await storeRun(storage, blockedRun.run, { ...blockedRun.state, blockers: [error] });
      await until(`${state}.textContent.includes('Blocked: Error')`);
      await becomes(
        () => evaluate(`${state}.lastElementChild.title`),
        "The agent hit an error and stopped · exit 1",
      );
    } finally {
      await storeRun(storage, blockedRun.run, blockedRun.state);
    }
  }, 60000);

  test("pressing / after scrolling down the list focuses the search box and brings it into view", async () => {
    await page.setViewportSize({ width: 393, height: 420 });
    await page.goto(`${viewer.origin}/runs`);
    await until(`${allCount} === "5"`);
    await evaluate("window.scrollTo(0, 400)");
    await page.keyboard.press("/");
    await becomes(
      () =>
        evaluate(
          "(() => { const { top, bottom } = document.activeElement.getBoundingClientRect(); return { id: document.activeElement.id, value: document.activeElement.value, inView: top >= 0 && bottom <= innerHeight }; })()",
        ),
      { id: "search", value: "", inView: true },
    );
  }, 60000);

  test.each([
    [1280, 240],
    [393, 420],
  ])(
    "at %ix%i, Tab and Shift+Tab through the runs list never leave the focused link out of view or under a phone's menu",
    async (width, height) => {
      // Each stop reads null outside the list, "ok" when the focused element is in view, else its text.
      const stop =
        "(() => { const el = document.activeElement; if (!document.querySelector('#list').contains(el)) return null; const r = el.getBoundingClientRect(); const menu = document.querySelector('.side-links').getBoundingClientRect().top; const end = innerWidth <= 760 ? menu : innerHeight; return r.top >= -1 && r.bottom <= end + 1 ? 'ok' : el.textContent.trim().slice(0, 40); })()";
      await page.setViewportSize({ width, height });
      await page.goto(`${viewer.origin}/runs`);
      await until(`${allCount} === "5"`);
      await becomes(
        () => evaluate("document.documentElement.scrollHeight > innerHeight + 100"),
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

  test("a starter's name that is one long word wraps inside its row on a phone, so the page never scrolls sideways", async () => {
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
      await page.goto(`${viewer.origin}/runs`);
      await until(
        `[...document.querySelectorAll('#list .began')].some((s) => s.textContent.includes(${JSON.stringify(long)}))`,
      );
      await becomes(
        () =>
          evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"),
        0,
      );
    } finally {
      await rename("Asha");
    }
  }, 60000);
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
    const live = page
      .waitForEvent("websocket", (socket) => socket.url().endsWith("/runs/r-1/stream"))
      .then((socket) => socket.waitForEvent("framereceived"));
    await page.goto(`${origin}/runs/r-1`);
    await until("document.querySelector('#runId')?.textContent === 'r-1'");
    await live;
  };

  test("a button on a run's page, pressed after the cookie goes, sends the browser to /login and back to that run", async () => {
    const { server, origin, session } = await sharedServer();
    try {
      await openRunPage(origin, session);
      await page.context().clearCookies();
      await evaluate("document.getElementById('retryBtn').hidden = false");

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

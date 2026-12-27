import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize } from "@yok/core";
import type { IStorage, State, WorkflowRun } from "@yok/sdk";
import { noopLogger } from "@yok/sdk";
import { memorySessionStore, memoryStorage, openStorage, withStorage } from "@yok/sdk/internal";
import { stopDeliveries } from "./delivery.ts";
import { claudeOver, EMPTY_BOX, fakeHost, seedRun, seedState, seedUser } from "./fake-host.ts";
import { sessionSecret, signValue } from "./identity.ts";
import { readPort } from "./protocol.ts";
import { startServer } from "./server.ts";
import {
  barShown,
  DESIGN,
  ensureCommentMode,
  evaluate,
  ORCHESTRATE,
  openBrowser,
  page,
  QUESTION_HOME,
  selectText,
  storeRun,
  tempDir,
  until,
} from "./test-browser.ts";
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
  "module.js": 'document.getElementById("mod").textContent = "module ran";',
  "module.json": '{ "word": "fetched" }',
  "code.md": CODE,
  "outline.md": OUTLINE,
  "steps.md": STEPS,
  "list.md": LIST,
  "factors.md": CHECKLIST,
  "scenarios.md": CHECKLIST,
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
  ])(
    "SC9607 %s: Ask agent in the top bar is disabled with the reason, and a whole-run reply box too",
    async (_label, reason) => {
      await storeRun(storage, { ...run, policies: UNATTENDED });
      await storage.comments.add(
        "r1",
        [{ artifactId: null, audience: "agent", kind: "global", text: "Asked before" }],
        { runState: "running" },
      );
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

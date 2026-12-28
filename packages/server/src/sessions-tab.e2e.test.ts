import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeSessionReaders, readSession } from "@yok/agent-sessions";
import type { WorkflowRun } from "@yok/sdk";
import { createGit, execWithTimeout, noopLogger } from "@yok/sdk";
import {
  type ISessionStore,
  memorySessionStore,
  memoryStorage,
  type SessionRowsInput,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import { createApi } from "./app.ts";
import { claudeOver, fakeHost, seedRun, seedState } from "./fake-host.ts";
import {
  DESIGN,
  evaluate,
  openBrowser,
  page,
  QUESTION_HOME,
  tempDir,
  until,
  waitFor,
} from "./test-browser.ts";
import { viewerRoutes } from "./viewer.ts";

openBrowser();

describe("sessions tab in a browser", () => {
  const FIXTURE = join(import.meta.dir, "../../agent-sessions/src/fixtures/claude");
  const FIXTURE_ID = "f147591e-1ac3-448d-9c41-e5b581e62bfa";
  const CODEX_FIXTURE = join(import.meta.dir, "../../agent-sessions/src/fixtures/codex");
  const CODEX_ID = "019aaaaa-0000-7000-8000-000000000001";
  const AGENT_CALL = "toolu_01JDVACRTY2DsJe3Tr6JvMTb";
  const SECOND = "sess-2";
  const THIRD = "sess-3";
  // The server's streams look at a run this often, so a wait for nothing more to come lasts a few
  // looks, not seconds.
  const SHORT_POLL_MS = 100;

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
    await seedRun(storage, runOf("r1", cwd), seedState(join(cwd, ".yok", "r1"), {}), [
      "artifacts/design.md",
    ]);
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
          gitExec: execWithTimeout(60_000),
          providerFor: () => claudeOver(host),
          host,
          home: QUESTION_HOME,
          gated: false,
          log: noopLogger,
          now: () => new Date(),
          storage,
          sessions,
          stopping: new AbortController().signal,
          openInEditor: () => ({ ok: true, value: null }),
          pollMs: SHORT_POLL_MS,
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
  // Tool calls are hidden until the person asks for them.
  const showTools = async (): Promise<void> => {
    await page.locator("#sesPanel .ses-rec").first().waitFor();
    await page.check("#sesToolsT");
  };
  const pills = `[...document.querySelectorAll("details.ses-fold > summary")].map((s) => s.innerText)`;

  test("SC19: the rail lists both sessions with the subagent nested, Session 1 reads as records and one-line pills, Session 2 handles every odd entry", async () => {
    const env = await start(standard);
    await openTab(env);
    await until("document.querySelector('#sesRailLabel').innerText === '2 sessions, 1 subagent'");

    const rail = await text("#sesAgents");
    expect(await count("#sesAgents .ses-sub")).toBe(1);
    expect(rail).toContain("Plan test matrix: server-run");
    expect(await text(card(SECOND))).toContain("Started fresh after Session 1");
    expect(await text(card(FIXTURE_ID))).not.toContain("Started fresh");

    // O34 and O37
    await showTools();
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
    for (const label of ["Time", "Cost", "Tool calls", "Messages", "Subagents"]) {
      expect(facts).toContain(label);
    }
    expect(facts).toContain("$1.25");
    expect(await text(".ses-h1")).toContain("Session 1 · Fixture session");
    await page.click("#sesUsageBtn");
    expect(await text(".ses-usage")).toContain("Input, read from cache");
    expect(await text(".ses-usage")).toContain("Input, written to cache");

    // O81, O82 and O41 for Session 2
    await goTo(SECOND);
    await showTools();
    expect(await text("dl.ses-facts")).not.toContain("Cost");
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
    await showTools();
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
    await showTools();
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

  test("SC20: tool calls are hidden until switched on, which a reload keeps, the subagent card always shows, and failures jump to their call", async () => {
    const env = await start(standard);
    await openTab(env);
    await waitPanel("I want you to run");

    expect(await count("details.ses-tool")).toBe(0);
    expect(await count(".ses-annex")).toBe(1);
    await showTools();
    expect(await count("details.ses-tool")).toBe(3);
    expect(await text("#sesShown")).toBe("");
    await page.reload();
    await openTab(env);
    await waitPanel("I want you to run");
    expect(await count("details.ses-tool")).toBe(3);
    // the person's words and the agent's are told apart by colour
    const edge = (who: string) =>
      page
        .locator(`#sesPanel .ses-rec.${who}`)
        .first()
        .evaluate((row) => getComputedStyle(row).borderLeftColor);
    expect(await edge("person")).not.toBe(await edge("agent"));
    await page.click(".ses-abtn");
    await until(
      "document.querySelector('.ses-h1').innerText.includes('Plan test matrix: server-run')",
    );

    await goTo(FIXTURE_ID);
    await showTools();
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
    await showTools();
    expect(await text("details.ses-tool.pending summary")).toContain("running");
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
    await showTools();
    await waitPanel("Open the PR now?");
    await page.uncheck("#sesToolsT");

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

  test.each([["a spawnAgent call"]])(
    "SC31: a Codex session folds its injected context, summarises shell and edit calls, and links its subagent started by %s",
    async () => {
      const codexDir = tempDir();
      cpSync(CODEX_FIXTURE, codexDir, { recursive: true });
      const history = join(codexDir, "history.json");
      writeFileSync(history, readFileSync(history, "utf8").replaceAll("__ROLLOUT_DIR__", codexDir));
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
      await showTools();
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
      expect(await text("dl.ses-facts")).not.toContain("Cost");
      expect(await count(".ses-divider")).toBe(1);
      expect(await count(".ses-annex")).toBe(1);

      const summaries = (await evaluate(
        `[...document.querySelectorAll("details.ses-tool .ses-cmd")].map((s) => s.innerText)`,
      )) as string[];
      expect(summaries).toContain("ls -la");
      expect(summaries).toContain("a.txt");

      await page.click(".ses-abtn");
      await until("document.querySelector('.ses-h1').innerText.includes('Scout')");
    },
    30000,
  );

  test("what a subagent reported stands in the main log where it came back, on its card when the agent waited for it, and at the end of its own log, with tool calls hidden", async () => {
    const report = [
      "**Built** the setting.",
      ...Array.from({ length: 30 }, (_, i) => `- point ${i}`),
    ].join("\n");
    const callOf = (
      id: string,
      over: Partial<EntryInput>,
      name: string,
      input: Readonly<Record<string, string>>,
    ) =>
      entry(id, {
        msgType: "toolCall",
        content: null,
        details: { callId: `c-${id}`, name, input },
        ...over,
      });
    const launch = (id: string) => callOf(id, {}, "Agent", { prompt: `Do ${id}` });
    const handBack = (agentId: string, message: string) =>
      callOf(`hand-${agentId}`, { agentId }, "SubagentHandback", { message });
    const harness = (id: string, subType: string, value: string): EntryInput =>
      entry(id, { role: "harness", subType, content: { type: "text", value } });
    const stored = (agentId: string, launchId: string, description: string) => ({
      agentId,
      agentType: "general-purpose",
      description,
      spawnToolUseId: `c-${launchId}`,
    });
    const note = "<tool-use-id>c-go1</tool-use-id>\n<status>completed</status>";
    const env = await start((sessions) =>
      logged(
        sessions,
        SECOND,
        [
          launch("go1"),
          launch("go2"),
          { ...say("a1-said", "agent", "Working"), agentId: "a1" },
          handBack("a1", report),
          handBack("a2", "Waited **answer**"),
          harness(
            "peer1",
            "peer",
            `Another Claude session sent a message:\n<agent-message from="a1">\n[Subagent hand-back] The report follows:\n  ${report}`,
          ),
          harness(
            "done1",
            "taskNotification",
            `<task-notification>\n${note}\n<summary>Agent "Build it" finished</summary>`,
          ),
          say("after", "agent", "Thanks"),
        ],
        { subagents: [stored("a1", "go1", "Build it"), stored("a2", "go2", "Look it up")] },
      ),
    );
    await openTab(env);
    const row = page.locator(".ses-rec.report");
    await row.waitFor();
    expect(await row.count()).toBe(1);
    expect(await row.locator(".ses-actor").innerText()).toContain("Build it");
    expect(await row.locator("strong").innerText()).toBe("Built");
    // it stands in for the framed copy and the notice that the agent finished
    expect(await text("#sesPanel")).not.toContain("Subagent report");
    expect(await text("#sesPanel")).not.toContain("Background task finished");
    const height = () => row.evaluate((node) => node.clientHeight);
    const folded = await height();
    await row.getByRole("button", { name: "Show more" }).click();
    expect(await height()).toBeGreaterThan(folded * 2);

    const cards = page.locator(".ses-annex");
    expect(await cards.nth(0).innerText()).not.toContain("Built the setting.");
    await cards.nth(0).getByRole("button", { name: "Go to report" }).click();
    expect(await cards.nth(1).locator(".ses-clip strong").innerText()).toBe("answer");

    await row.getByRole("button", { name: "View logs" }).click();
    await until("document.querySelector('.ses-h1').innerText.includes('Build it')");
    const last = page.locator("#sesPanel .ses-rec").last();
    expect(await last.innerText()).toContain("Reported to Session 1");
    expect(await last.innerText()).toContain("point 29");
  }, 30000);

  test("a message of a few lines shows whole and can be shortened, a very long one starts shortened, a short one has nothing to press, and one button does all of them", async () => {
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `- line ${i}`).join("\n");
    const env = await start((sessions) =>
      logged(sessions, SECOND, [
        say("brief", "agent", "Done."),
        say("medium", "agent", lines(10)),
        say("huge", "user", lines(200)),
      ]),
    );
    await openTab(env);
    const row = (id: string) => page.locator(`#ses-${id}`);
    const button = (id: string) => row(id).locator(".ses-more-less");
    const height = (id: string) => row(id).evaluate((node) => node.clientHeight);
    await row("huge").waitFor();
    expect(await button("brief").isVisible()).toBe(false);
    expect(await button("medium").textContent()).toBe("Show less");
    expect(await button("huge").textContent()).toBe("Show more");

    const whole = await height("medium");
    await button("medium").click();
    expect(await height("medium")).toBeLessThan(whole);
    await button("huge").click();
    expect(await height("huge")).toBeGreaterThan(2000);

    // each choice stays as new messages arrive
    await env.sessions.save(SECOND, rowsOf([say("newer", "agent", "More.")]), "cursor-3");
    await waitPanel("More.");
    expect(await button("medium").textContent()).toBe("Show more");
    expect(await height("huge")).toBeGreaterThan(2000);

    await page.getByRole("button", { name: "Shorten all" }).click();
    expect(await height("huge")).toBeLessThan(300);
    await page.getByRole("button", { name: "Expand all" }).click();
    expect(await height("huge")).toBeGreaterThan(2000);
    expect(await height("medium")).toBe(whole);
  }, 30000);

  test("subagents stand in the order they ran, one that hit a limit says failed and why, yok's own command is yok's, each day is named, a search opens what it found, and a failed call says why", async () => {
    const at = (id: string, timestamp: string, over: Partial<EntryInput>) =>
      entry(id, { timestamp, ...over });
    const callAt = (
      id: string,
      timestamp: string,
      name: string,
      input: Readonly<Record<string, string>>,
    ) =>
      at(id, timestamp, {
        msgType: "toolCall",
        content: null,
        details: { callId: `c-${id}`, name, input },
      });
    const text1 = (value: string) => ({ type: "text" as const, value });
    const limit = "You've hit your weekly limit";
    const stored = (agentId: string, launchId: string, description: string) => ({
      agentId,
      agentType: "general-purpose",
      description,
      spawnToolUseId: `c-${launchId}`,
    });
    const env = await start((sessions) =>
      logged(
        sessions,
        SECOND,
        [
          at("launch", "2026-12-01T10:00:00.000Z", {
            msgType: "localCommand",
            role: "user",
            content: null,
            details: {
              command: "/yok:orchestrate",
              args: '--workflow /w/task.yaml --inputs {"prompt":"Add a setting\\nto the config"} --name x',
            },
          }),
          callAt("two", "2026-12-01T10:01:00.000Z", "Agent", { prompt: "second" }),
          callAt("one", "2026-12-01T10:01:01.000Z", "Agent", { prompt: "first" }),
          at("z1", "2026-12-01T10:02:00.000Z", { agentId: "z", content: text1("early") }),
          at("a1", "2026-12-01T10:03:00.000Z", { agentId: "a", content: text1("late") }),
          at("limit", "2026-12-01T10:04:00.000Z", {
            role: "harness",
            subType: "taskNotification",
            content: text1(
              `<task-notification>\n<tool-use-id>c-two</tool-use-id>\n<status>failed</status>\n<summary>Agent "Later" failed: Agent terminated early due to an API error: ${limit} (error type rate_limit)</summary>\n</task-notification>`,
            ),
          }),
          at("folded", "2026-12-01T10:05:00.000Z", {
            role: "harness",
            subType: "toolInjection",
            content: text1(`${"padding ".repeat(30)}needle in a hook`),
          }),
          callAt("bad", "2026-12-02T10:00:00.000Z", "Bash", {
            command: "cd /very/long/path && make",
            description: "Build the app",
          }),
          at("end", "2026-12-02T10:01:00.000Z", { content: text1("Finished.") }),
        ],
        {
          subagents: [stored("a", "two", "Later"), stored("z", "one", "Earlier")],
          toolCalls: [
            {
              toolId: "c-bad",
              entryId: "bad",
              toolName: "Bash",
              toolInput: { command: "cd /very/long/path && make", description: "Build the app" },
            },
          ],
          toolResults: [
            {
              toolId: "c-bad",
              entryId: "bad",
              status: "failure",
              result: "Exit code 2\nmake: no rule",
            },
          ],
        },
      ),
    );
    await openTab(env);
    await waitPanel("Finished.");
    const names = await page.locator(".ses-sub .ses-name > :nth-child(2)").allTextContents();
    expect(names).toEqual(["Earlier", "Later"]);
    expect(await page.locator(".ses-sub", { hasText: "Later" }).textContent()).toContain("failed");
    const later = page.locator(".ses-annex", { hasText: "Later" });
    expect(await later.locator(".ses-st").textContent()).toBe("failed");
    expect(await later.locator(".ses-why").textContent()).toBe(limit);

    const launch = page.locator("#ses-launch");
    expect(await launch.locator(".ses-actor").innerText()).toContain("started task");
    expect(await launch.locator(".ses-body").innerText()).toBe("Add a setting\nto the config");
    expect(await launch.getAttribute("class")).toContain("yok");
    expect(await page.locator(".ses-day").allTextContents()).toEqual([
      "Tuesday 1 December",
      "Wednesday 2 December",
    ]);

    expect(await page.locator("#ses-folded").count()).toBe(0);
    await page.fill("#sesQ", "needle");
    await until("document.querySelector('#ses-folded details')?.open === true");
    await page.fill("#sesQ", "");
    await waitPanel("Finished.");

    await page.click('[data-tab="failures"]');
    const failure = page.locator(".ses-calls tr[data-jump]");
    expect(await failure.locator(".ses-sum").textContent()).toBe("Build the app");
    expect(await failure.locator(".ses-because").textContent()).toBe("make: no rule");
  }, 30000);

  test("SC21: a log keeps its search, tab and scroll; nothing matching says so; a log shows whole, and one past 1,000 rows opens on its last 1,000 with the rest a press away; a message is searched past 12,000 characters", async () => {
    const env = await start(async (sessions) => {
      await standard(sessions);
      await logged(
        sessions,
        THIRD,
        Array.from({ length: 1200 }, (_, i) =>
          say(`s3-${i}`, "agent", i === 0 ? `${"x ".repeat(6001)}past-the-clip` : `reply ${i}`),
        ),
      );
    });
    await page.setViewportSize({ width: 1280, height: 300 });
    await openTab(env);
    await page.locator("#sesPanel .ses-rec").first().waitFor();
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

    await page.setViewportSize({ width: 1280, height: 800 });
    await goTo(THIRD);
    expect(await count("#sesPanel .ses-rec")).toBe(1000);
    await page.click("#sesMore");
    expect(await count("#sesPanel .ses-rec")).toBe(1200);
    expect(await text("#sesShown")).toBe("");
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
    await showTools();
    await page.fill("#sesQ", "msg");
    await env.sessions.save(SECOND, rowsOf([say("s2-new", "agent", "msg-new-live")]), "cursor-2");
    await waitPanel("msg-new-live", 4500);
    expect(await evaluate("document.activeElement.id")).toBe("sesQ");
    expect(await evaluate("document.querySelector('#sesQ').value")).toBe("msg");

    const live = detail(SECOND).length;
    await env.sessions.end(SECOND);
    // the end changes the session's summary, so its log is fetched once more, then never again
    await waitFor(() => detail(SECOND).length > live);
    const settled = detail(SECOND).length;
    await Bun.sleep(7 * SHORT_POLL_MS);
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
    await showTools();
    await waitPanel("there are 7");
    const tokensTip = `document.querySelector("#ses-s2-say .ses-actor")?.title`;
    expect(await evaluate(tokensTip)).toBe("");
    const before = detail().length;

    const tokens = { input: 10, output: 42, cacheRead: 100, cacheWrite: 0, thinking: 0 };
    await env.sessions.save(
      SECOND,
      { ...rowsOf(reply), responses: [{ id: "call-1", agentId: "main", tokens }] },
      "cursor-tokens",
    );
    await until(`${tokensTip} === "110 tokens in, 42 out"`, 4500);
    expect(detail().length).toBeGreaterThan(before);
  }, 30000);

  test("SC22: with every log ended each detail is requested once, and a tab left fetches nothing more", async () => {
    const ended = await start(async (sessions) => {
      await standard(sessions);
      await sessions.end(SECOND);
    });
    const detailsOf = (env: Env, id: string) =>
      env.requests.filter((r) => r === `/api/runs/r1/sessions/${id}`).length;
    await openTab(ended);
    await waitFor(() => detailsOf(ended, FIXTURE_ID) > 0 && detailsOf(ended, SECOND) > 0);
    await Bun.sleep(7 * SHORT_POLL_MS);
    expect(detailsOf(ended, FIXTURE_ID)).toBe(1);
    expect(detailsOf(ended, SECOND)).toBe(1);

    const live = await start(standard);
    await openTab(live);
    await until("document.querySelector('#sesRailLabel').innerText === '2 sessions, 1 subagent'");
    await page.click("#tabActivity");
    await Bun.sleep(5 * SHORT_POLL_MS);
    const before = live.requests.length;
    await Bun.sleep(7 * SHORT_POLL_MS);
    expect(live.requests.length).toBe(before);
  }, 40000);

  test.each([
    ["SC22: a tab opened on a live run before its first session is linked", "r2", "first-words"],
    ["SC22: a finished run opened before its session is copied", "r3", "copied-late"],
  ])(
    "%s fills in when the session's log lands",
    async (_label, runId, words) => {
      const env = await start(standard);
      await openTab(env, runId);
      await waitPanel("a few seconds after its agent starts");
      await Bun.sleep(5 * SHORT_POLL_MS);

      await env.sessions.linkLog({ id: THIRD, runId, agent: "claude" });
      await env.sessions.save(THIRD, rowsOf([say("s3-entry", "agent", words)]), "c-3");

      await waitPanel(words, 8000);
    },
    30000,
  );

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
    await showTools();
    await waitPanel("reply 39");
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
    panes: ["overviewPane", "activityPane", "sessionsPane", "terminalPane"].filter((id) => !document.getElementById(id).hidden),
  }))()`;

  test("SC23: each tab shows only its own pane, and Sessions stays when the terminal is gone", async () => {
    const env = await start(standard);
    await page.goto(`${env.origin}/runs/r1`);
    expect(await evaluate("document.querySelector('#tabTerminal').hidden")).toBe(true);
    expect(await evaluate("document.querySelector('#tabSessions').hidden")).toBe(false);
    for (const [click, current, panes] of [
      ["#tabOverview", "tabOverview", ["overviewPane"]],
      ["#tabActivity", "tabActivity", ["activityPane"]],
      ["#tabArtifacts", "tabArtifacts", []],
      ["#tabSessions", "tabSessions", ["sessionsPane"]],
      ["#tabActivity", "tabActivity", ["activityPane"]],
    ] as const) {
      await page.click(click);
      expect(await evaluate(view)).toEqual({ current, panes });
    }
  }, 30000);

  test("SC6: /runs/r1 opens on Overview, the first tab, with no # in the address and stays there on reload; an artifact address opens design.md on Artifacts, Steps keeps its place too, and an unknown run says so", async () => {
    const env = await start(standard);
    mkdirSync(join(env.cwd, ".yok", "r1", "artifacts"), { recursive: true });
    writeFileSync(join(env.cwd, ".yok", "r1", "artifacts", "design.md"), DESIGN);
    const designOpen = "document.querySelector('#docPath').textContent === 'artifacts/design.md'";

    await page.goto(`${env.origin}/runs/r1`);
    await until(designOpen);
    expect(await evaluate("document.querySelector('.tabs .tab').id")).toBe("tabOverview");
    expect(await evaluate(view)).toEqual({ current: "tabOverview", panes: ["overviewPane"] });
    expect(await evaluate("location.hash")).toBe("");

    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabOverview", panes: ["overviewPane"] });

    await evaluate("location.hash = '#artifacts/design.md'");
    await until("document.querySelector('.tab[aria-current=\"page\"]').id === 'tabArtifacts'");
    expect(await evaluate("document.querySelector('#docPath').textContent")).toBe(
      "artifacts/design.md",
    );

    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabArtifacts", panes: [] });

    await page.click("#tabActivity");
    await page.reload();
    await until(designOpen);
    expect(await evaluate(view)).toEqual({ current: "tabActivity", panes: ["activityPane"] });

    await page.goto(`${env.origin}/runs/none`);
    await until("document.body.innerText.includes('No run with this id.')");
  }, 30000);

  test("qa-1 01: a run's page opened on Activity, then switched to Artifacts, marks design.md's first heading in the outline, the one at the top of the page", async () => {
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
    await showTools();
    await waitPanel("there are 7");
    expect(
      await evaluate(
        `[...document.querySelectorAll("#sesPanel [title]")].map((e) => e.title).filter((tip) => tip.includes("tokens"))`,
      ),
    ).toEqual(["110 tokens in, 42 out"]);
    expect(await text("dl.ses-facts")).toContain("Tokens\n270");
    await page.click("#sesUsageBtn");
    const usage = await text(".ses-usage");
    expect(usage).toContain("Input, new\t20");
    expect(usage).toContain("Input, read from cache\t200");
    expect(usage).toContain("Output\t50");

    await goTo(THIRD);
    await waitPanel("old codex reply");
    expect(await text("dl.ses-facts")).toContain("Not available");
    if (!(await page.locator(".ses-usage").isVisible())) await page.click("#sesUsageBtn");
    expect(await text(".ses-usage")).toContain("Codex 0.153 or later");
    expect(await text(".ses-usage")).not.toContain("Output");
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

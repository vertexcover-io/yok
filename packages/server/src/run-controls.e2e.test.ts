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
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { yokTerminalHost } from "@yok/core";
import type { IStorage, State, WorkflowRun } from "@yok/sdk";
import { createGit, noopLogger } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { memorySessionStore, memoryStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import { websocket } from "hono/bun";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import { createApi } from "./app.ts";
import { stopDeliveries } from "./delivery.ts";
import {
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  fakePane,
  fakePullRequests,
  MERGE_WAIT,
  seedRun,
  seedState,
} from "./fake-host.ts";
import { forgetFinishedRun } from "./overview.ts";
import { terminalRoutes } from "./terminal.ts";
import {
  DESIGN,
  evaluate,
  openBrowser,
  page,
  QUESTION_HOME,
  storeRun,
  tempDir,
  until,
  waitFor,
} from "./test-browser.ts";
import { viewerRoutes } from "./viewer.ts";

openBrowser();

describe("terminal tab in a browser", () => {
  const pane = "term-e2e";
  const socket = `yok-test-${randomUUID()}`;
  let serve: (() => void) | null = null;
  let stop: () => Promise<void> = async () => {};
  let origin: string;
  let url: string;
  let host: ReturnType<typeof yokTerminalHost>;
  let cwd: string;
  const storage = memoryStorage();

  const tmux = (...args: string[]) =>
    spawnSync("tmux", ["-L", socket, ...args], { encoding: "utf8" });
  const clientCount = (session = pane): number =>
    tmux("list-clients", "-t", `=${session}:`, "-F", "#{client_name}")
      .stdout.split("\n")
      .filter((line) => line !== "").length;
  const windowWidth = (): number =>
    Number(tmux("display", "-p", "-t", `=${pane}:`, "#{window_width}").stdout.trim());

  const screen = `(() => {
    const b = window.yokTerminal?.buffer.active;
    if (!b) return "";
    return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true) ?? "").join("\\n");
  })()`;
  const stateText = "document.querySelector('#termStateText').textContent";
  const stateHidden = "document.querySelector('#termState').hidden";

  const openTerminal = async (runUrl = url, session = pane): Promise<void> => {
    await page.goto(runUrl);
    await until("!document.querySelector('#tabTerminal').hidden", 10_000);
    await page.click("#tabTerminal");
    await until(`${screen}.includes("pane-ready") && ${stateHidden}`, 20_000);
    await waitFor(() => clientCount(session) === 1);
  };

  // A live pane SESSION that prints pane-ready, and run ID named NAME whose terminal it is.
  const startSession = async (session: string, id: string, name: string): Promise<void> => {
    mkdirSync(join(cwd, ".yok", name, "artifacts"), { recursive: true });
    writeFileSync(join(cwd, ".yok", name, "artifacts", "design.md"), DESIGN);
    const created = await host.create({
      name: session,
      cwd,
      argv: ["sh", "-c", "echo pane-ready; exec sh"],
      env: { PS1: "$ " },
    });
    if (!created.ok) throw new Error(created.error);
    await seedRun(storage, {
      id,
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name,
      terminal: session,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  };

  beforeAll(async () => {
    const home = tempDir();
    cwd = tempDir();
    const env = spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      YOK_HOME: home,
      YOK_TMUX_SOCKET: socket,
    });
    host = yokTerminalHost();
    env.mockRestore();
    await startSession(pane, "r1", "demo");
    const app = new Hono()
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
    origin = `http://localhost:${port}`;
    url = `${origin}/runs/r1`;
  }, 30000);

  // tmux goes first: the shared session outlives the tests, and while it lives its attach clients
  // hold their sockets open, which a server stop can wait on past the hook's timeout.
  afterAll(async () => {
    stopDeliveries();
    killTmuxServer(socket);
    await stop();
  });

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

  test("SC18: a session that ends shows the attach wording, with no reconnect loop, and the tab hides", async () => {
    // its own session and run, since it ends the session it attaches to
    await startSession("term-e2e-end", "r2", "ending");
    await openTerminal(`${origin}/runs/r2`, "term-e2e-end");

    tmux("kill-session", "-t", "=term-e2e-end");
    await until(`${stateText} === "Detached from the run's session."`);
    // A reconnect waits on a page timer: the fake clock fires any the refusal set.
    await page.clock.install();
    await evaluate(`(() => {
      window.sockets = 0; window.ended = 0;
      const Native = WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) { super(...args); window.sockets++; this.addEventListener("close", () => window.ended++); }
      };
      return true;
    })()`);
    await page.click("#reattachBtn");
    await until("window.ended > 0");
    await page.clock.runFor(30_000);

    expect(await evaluate(stateText)).toBe(
      "Run ending has no running session. Resume it with: yok resume ending",
    );
    expect(await evaluate("window.sockets")).toBe(1);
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
    await page.clock.install();
    await open();
    await until("!document.querySelector('#resumeBtn').hidden");

    await page.click("#resumeBtn");
    await until("!document.querySelector('#relaunchError').hidden");
    // past the toast's 3.2 s, the way a message that hides itself would go
    await page.clock.runFor(10_000);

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
    blockers?: State["blockers"];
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
      await seedRun(storage, run, { ...state, status, blockers: seeded.blockers ?? [] });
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
      gitHost: async () => ({ ok: true, value: fakePullRequests([]) }),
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

  const waitingRun: Seeded = { id: "r1", name: "demo", status: "blocked", blockers: [MERGE_WAIT] };

  test("SC9008: a run waiting on its pull request with no session reads Waiting for merge on the runs page and its own page, and the Needs you tab counts it", async () => {
    const env = await start([waitingRun], []);

    await page.goto(`${env.origin}/`);
    await until("!!document.querySelector('#list .item .st')");
    expect(await evaluate("document.querySelector('#list .item .st').textContent")).toBe(
      "Waiting for merge",
    );
    expect(await evaluate("document.querySelector('#list .banner').textContent")).toContain(
      "needs you — merge its pull request · in pr-update",
    );
    expect(
      await evaluate(
        "[...document.querySelectorAll('#tabs .tab')].find((tab) => tab.textContent.startsWith('Needs you'))?.querySelector('.n').textContent",
      ),
    ).toBe("1");

    await openRun(env, "r1");
    expect(await evaluate(summaryStatus)).toBe("Waiting for merge");
  }, 30000);

  test("SC9047: the page of a run waiting on its pull request offers Stop and no Resume", async () => {
    const env = await start([waitingRun], []);

    await openRun(env, "r1");

    expect(await evaluate("document.querySelector('#pillText').textContent")).toBe(
      "Agent not running",
    );
    expect({ stop: await shown("stopBtn"), resume: await shown("resumeBtn") }).toEqual({
      stop: true,
      resume: false,
    });
  }, 30000);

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

    await evaluate(`(() => {
      window.sent = [];
      const send = window.fetch;
      window.fetch = (input, init) => {
        if ((init?.method ?? "GET") !== "GET") window.sent.push(\`\${init.method} \${input}\`);
        return send(input, init);
      };
      return true;
    })()`);
    // confirm() blocks the page, so once the dialog is dismissed the click has done all it will
    const dismissed = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
    await page.click("#stopBtn");
    await dismissed;

    expect(await evaluate("window.sent")).toEqual([]);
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
    await page.clock.install();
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
      await page.clock.pauseAt(((await evaluate("Date.now()")) as number) + 1000);
      await page.click(copy);
      // O5, O6
      await until(`${copyState} !== undefined`);
      expect({ name, state: await evaluate(copyState) }).toEqual({ name, state });
      if (!rejects) {
        expect(await evaluate("navigator.clipboard.readText()")).toBe("yok resume --run-id r2");
      }
      // O7
      await page.clock.runFor(1500);
      expect({ name, state: await evaluate(copyState), icon: await evaluate(copyIcon) }).toEqual({
        name,
        state: undefined,
        icon: idle,
      });
      await page.clock.resume();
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

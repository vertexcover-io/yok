import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBinary, summarize } from "@yok/core";
import type { WorkflowRun } from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { MIGRATIONS, migrateDatabase, migrateHome, VERSION, withStorage } from "@yok/sdk/internal";
import { createYokClient } from "./client.ts";
import { claudeOver, EMPTY_BOX, fakeHost, seedRun, seedState, seedUser } from "./fake-host.ts";
import { hashToken } from "./identity.ts";
import { publicOrigin, readPort, serverDomain, updateHomeEnv } from "./protocol.ts";
import { type CheckCheckout, runtimeChecks, startServer } from "./server.ts";

const readyCheckout: CheckCheckout = () =>
  Promise.resolve({ env: { ok: true, value: {} }, report: summarize([]) });

test.each([
  ["SERVER_DOMAIN=yok.example.com\n", "yok.example.com"],
  ["SERVER_DOMAIN=Yok.Example.com\n", "yok.example.com"],
  ["SERVER_DOMAIN=https://yok.example.com\n", "yok.example.com"],
  ["SERVER_DOMAIN=http://yok.example.com/\n", "yok.example.com"],
  ["SERVER_DOMAIN=yok.example.com//\n", "yok.example.com"],
  ["SERVER_DOMAIN=HTTPS://Yok.Example.com:8443/\n", "yok.example.com:8443"],
  [null, "localhost:7777"],
  ["LINEAR_API_KEY=lin\n", "localhost:7777"],
])(
  "SC1001: a home whose .env holds %p gives the server domain %p, ignoring SERVER_DOMAIN in the process env",
  (env, domain) => {
    const home = mkdtempSync(join(tmpdir(), "yok-domain-"));
    if (env !== null) writeFileSync(join(home, ".env"), env);
    const before = process.env.SERVER_DOMAIN;
    process.env.SERVER_DOMAIN = "decoy.example.com";
    try {
      expect(serverDomain(home, 7777)).toBe(domain);
    } finally {
      if (before === undefined) delete process.env.SERVER_DOMAIN;
      else process.env.SERVER_DOMAIN = before;
    }
  },
);

test.each([
  ["localhost", "http"],
  ["localhost:7777", "http"],
  ["127.0.0.1:7777", "http"],
  ["[::1]:7777", "http"],
  ["yok.example.com", "https"],
  ["yok.example.com:8443", "https"],
  ["localhost.example.com", "https"],
])("SC1002: the domain %p gets a %p origin", (domain, scheme) => {
  expect(publicOrigin(domain)).toBe(`${scheme}://${domain}`);
});

test("SC102: updateHomeEnv sets and removes keys in .env, keeps the other lines, and leaves the file 0600", async () => {
  const home = join(mkdtempSync(join(tmpdir(), "yok-env-")), "home");

  await updateHomeEnv(home, { YOK_SERVER_URL: "https://a.example", YOK_API_KEY: "key-a" });
  await updateHomeEnv(home, { LINEAR_API_KEY: "lin" });
  await updateHomeEnv(home, { YOK_SERVER_URL: null, YOK_API_KEY: "key-b" });

  expect(readFileSync(join(home, ".env"), "utf8")).toBe("LINEAR_API_KEY=lin\nYOK_API_KEY=key-b\n");
  expect(statSync(join(home, ".env")).mode & 0o777).toBe(0o600);
  expect(statSync(home).mode & 0o777).toBe(0o700);
});

test("updateHomeEnv calls made at once each keep their key", async () => {
  const home = join(mkdtempSync(join(tmpdir(), "yok-env-")), "home");

  await Promise.all(["A", "B", "C", "D"].map((key) => updateHomeEnv(home, { [key]: "1" })));

  expect(readFileSync(join(home, ".env"), "utf8").split("\n").sort()).toEqual([
    "",
    "A=1",
    "B=1",
    "C=1",
    "D=1",
  ]);
});

test("SC314 (SC26): a restarted server types the comments an earlier one left behind, with no viewer request", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-cwd-")));
  const run: WorkflowRun = {
    id: "r-1",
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
  mkdirSync(runDirOf(cwd, "demo"), { recursive: true });
  await withStorage(home, async (storage) => {
    await seedRun(storage, run);
    await storage.comments.add(
      "r-1",
      [{ artifactId: null, audience: "agent", kind: "global", text: "hi" }],
      {
        runState: "running",
      },
    );
  });
  const { host, calls } = fakeHost(EMPTY_BOX);

  const server = await startServer({
    home,
    runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
  });

  const delivered = (): Promise<boolean> =>
    withStorage(
      home,
      async (storage) => (await storage.comments.list("r-1"))[0]?.status === "delivered",
    );
  for (let i = 0; i < 50 && !(await delivered()); i++) await Bun.sleep(100);
  await server.stop();
  expect(await delivered()).toBe(true);
  expect(calls[0]).toContain("1 new comment");
});

test.each([
  ["SERVER_DOMAIN=yok.example.com\n", 401],
  ["SERVER_DOMAIN=https://\n", 200],
  ["LINEAR_API_KEY=lin\n", 200],
])(
  "SC2: a started server whose .env holds %p answers a bare /api/runs with %p, the gate being read at start",
  async (env, status) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-gate-")));
    migrateHome(home);
    writeFileSync(join(home, ".env"), env);
    const { host } = fakeHost(EMPTY_BOX);
    const server = await startServer({
      home,
      runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${readPort(home)}/api/runs`);
      expect(res.status).toBe(status);
    } finally {
      await server.stop();
    }
  },
);

test("SC15: a started gated server with neither SUPER_ADMIN_LOGINS nor GITHUB_ORGS still answers /api/health and tells /login which keys are missing", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-gate-")));
  migrateHome(home);
  writeFileSync(
    join(home, ".env"),
    "SERVER_DOMAIN=yok.example.com\nGITHUB_CLIENT_ID=cid\nGITHUB_CLIENT_SECRET=csecret\n",
  );
  const { host } = fakeHost(EMPTY_BOX);
  const server = await startServer({
    home,
    runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
  });
  try {
    const base = `http://127.0.0.1:${readPort(home)}`;
    const headers = { host: "yok.example.com" };
    expect((await fetch(`${base}/api/health`, { headers })).status).toBe(200);
    const login = await fetch(`${base}/login`, { headers });
    expect(login.status).toBe(503);
    expect(await login.text()).toContain("SUPER_ADMIN_LOGINS");
  } finally {
    await server.stop();
  }
});

test("SC128: each agent's runtime checks carry its plugin check, run against the binary agentBinary names", () => {
  expect(runtimeChecks("claude").map((check) => check.name)).toContain("claude-plugin");
  expect(runtimeChecks("codex").map((check) => check.name)).toContain("codex-plugin");
  const env = spyOn(sdkInternal, "processEnv");
  env.mockReturnValue({ ...process.env, YOK_CLAUDE_BIN: "/x/claude", YOK_CODEX_BIN: "/x/codex" });
  expect([agentBinary("claude"), agentBinary("codex")]).toEqual(["/x/claude", "/x/codex"]);
  env.mockReturnValue({ ...process.env, YOK_CLAUDE_BIN: undefined, YOK_CODEX_BIN: undefined });
  expect([agentBinary("claude"), agentBinary("codex")]).toEqual(["claude", "codex"]);
  env.mockRestore();
});

test("SC716: claude's runtime checks, which a run start and yok doctor run, carry claude-config beside claude-plugin", () => {
  expect(runtimeChecks("claude").map((check) => check.name)).toEqual(
    expect.arrayContaining(["claude-plugin", "claude-config"]),
  );
});

test("SC106: a named port is bound or the start fails, and an unnamed start falls back from a taken saved port", async () => {
  const tempHome = () => realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  const [a, b, c] = [tempHome(), tempHome(), tempHome()];
  for (const home of [a, b, c]) migrateHome(home);
  const runtime = () => {
    const { host } = fakeHost(EMPTY_BOX);
    return { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout };
  };
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(free.port);
  await free.stop(true);

  const first = await startServer({ home: a, runtime: runtime(), port });
  try {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    expect(health.status).toBe(200);
    expect(readFileSync(join(a, "server.port"), "utf8")).toBe(String(port));

    await expect(startServer({ home: b, runtime: runtime(), port })).rejects.toThrow();
    expect(existsSync(join(b, "server.pid"))).toBe(false);

    writeFileSync(join(c, "server.port"), String(port));
    const third = await startServer({ home: c, runtime: runtime() });
    const moved = Number(readFileSync(join(c, "server.port"), "utf8"));
    await third.stop();
    expect(moved).not.toBe(port);
    expect(moved).toBeGreaterThan(0);
  } finally {
    await first.stop();
  }
});

test("SC106: a stopping server leaves server.pid alone once a newer server has written its own pid there, and removes its own", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  const runtime = () => {
    const { host } = fakeHost(EMPTY_BOX);
    return { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout };
  };

  const replaced = await startServer({ home, runtime: runtime() });
  writeFileSync(join(home, "server.pid"), "424242");
  await replaced.stop();
  expect(readFileSync(join(home, "server.pid"), "utf8")).toBe("424242");

  const own = await startServer({ home, runtime: runtime() });
  await own.stop();
  expect(existsSync(join(home, "server.pid"))).toBe(false);
});

test("SC128: a start in a freshly migrated home keeps it readable by this user alone, with yok.db at 0600 and no users.json", async () => {
  const home = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-"))), "home");
  migrateHome(home);
  const { host } = fakeHost(EMPTY_BOX);

  const server = await startServer({
    home,
    runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
  });
  await server.stop();

  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(statSync(join(home, "yok.db")).mode & 0o777).toBe(0o600);
  expect(existsSync(join(home, "users.json"))).toBe(false);
});

const fakeRuntime = () => {
  const { host } = fakeHost(EMPTY_BOX);
  return { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout };
};

const namedRun = (id: string): WorkflowRun => ({
  id,
  project: "nowhere",
  workflow: "w",
  workflowPath: "/w.yaml",
  inputs: {},
  cwd: "/nowhere",
  sessions: [],
  name: id,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

// A server started in a freshly migrated home, asked at the port it wrote to server.port.
const startedServer = async (env?: string) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  if (env !== undefined) writeFileSync(join(home, ".env"), env);
  await withStorage(home, (storage) => seedRun(storage, namedRun("r-1")));
  const server = await startServer({ home, runtime: fakeRuntime() });
  const port = Number(readFileSync(join(home, "server.port"), "utf8"));
  return { home, server, port, origin: `http://127.0.0.1:${port}` };
};

test.each([
  ["SERVER_DOMAIN=yok.example.com\n", "https://yok.example.com"],
  [undefined, null],
])(
  "SC1008: with .env %p, dashboard links start with %p, else http://localhost:PORT",
  async (env, domainOrigin) => {
    const { server, home, port, origin } = await startedServer(env);
    const expected = domainOrigin ?? `http://localhost:${port}`;
    const token = await withStorage(home, async (storage) => {
      const userId = await seedUser(storage, { name: "Ada", github: { id: 1, login: "ada" } });
      await storage.users.createToken(userId, "test", hashToken("yok_test"));
      return "yok_test";
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      expect(await (await fetch(`${origin}/api/runs/view`, { headers })).json()).toEqual({
        view: `${expected}/`,
      });
      expect(await (await fetch(`${origin}/api/runs/r-1/view`, { headers })).json()).toEqual({
        view: `${expected}/runs/r-1`,
      });
    } finally {
      await server.stop();
    }
  },
);

test("SC1009: a server started in a freshly migrated home answers the API with no authorization header and writes no key", async () => {
  const home = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-"))), "home");
  migrateHome(home);
  const server = await startServer({ home, runtime: fakeRuntime() });
  const origin = `http://127.0.0.1:${readFileSync(join(home, "server.port"), "utf8")}`;
  try {
    const health = await fetch(`${origin}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      pid: process.pid,
      version: expect.any(String),
      startedAt: expect.any(Number),
    });
    const projects = await fetch(`${origin}/api/projects`);
    expect([projects.status, await projects.json()]).toEqual([200, { projects: [] }]);
    expect((await fetch(`${origin}/health`)).status).toBe(404);
  } finally {
    await server.stop();
  }
  expect(existsSync(join(home, ".env"))).toBe(false);
  expect(existsSync(join(home, "viewer.port"))).toBe(false);
});

test("SC1010: on the one port in server.port, /runs/view is the dashboard page and /api/runs/view is the API's link", async () => {
  const { server, origin } = await startedServer();
  try {
    const page = await fetch(`${origin}/runs/view`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const link = await fetch(`${origin}/api/runs/view`);
    expect(link.status).toBe(200);
    expect(await link.json()).toEqual({
      view: expect.stringMatching(/^http:\/\/localhost:\d+\/$/),
    });
  } finally {
    await server.stop();
  }
});

// Reads the stream until the next whole runs event and returns its data.
type RunsEvent = { runs: { id: string }[] };

const nextRunsEvent = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<RunsEvent> => {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const match = /event: runs\ndata: (.*)\n\n/.exec(text);
    if (match?.[1] !== undefined) return JSON.parse(match[1]) as RunsEvent;
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream closed after: ${text}`);
    text += decoder.decode(value, { stream: true });
  }
};

test("SC1011: a dashboard /stream connection stays open through 11 idle seconds and delivers the next change", async () => {
  const { home, server, origin } = await startedServer();
  const controller = new AbortController();
  try {
    const res = await fetch(`${origin}/stream`, { signal: controller.signal });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    expect((await nextRunsEvent(reader)).runs.map((run) => run.id)).toEqual(["r-1"]);

    // Bun checks its 10-second idle limit in coarse ticks and cuts at about 12 seconds.
    await Bun.sleep(13_000);
    await withStorage(home, (storage) => seedRun(storage, namedRun("r-2")));

    const next = await Promise.race([nextRunsEvent(reader), Bun.sleep(3_000).then(() => null)]);
    expect(next?.runs.map((run) => run.id).sort()).toEqual(["r-1", "r-2"]);
  } finally {
    controller.abort();
    await server.stop();
  }
}, 30_000);

test("SC17: a client with no send reaches a real server over the network and reads its version", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  const { host } = fakeHost(EMPTY_BOX);
  const server = await startServer({
    home,
    runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
  });
  try {
    const health = await createYokClient({ url: `http://127.0.0.1:${readPort(home)}` }).health();
    expect(health.ok && health.value.pid).toBe(process.pid);
    expect(health.ok && health.value.version).toBe(VERSION);
  } finally {
    await server.stop();
  }
});

test("SC17: a stop ends the Codex history process a session read started", async () => {
  const fixtures = join(import.meta.dir, "../../agent-sessions/src/fixtures");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  const codexHome = join(home, "codex");
  cpSync(join(fixtures, "codex"), codexHome, { recursive: true });
  const history = join(codexHome, "history.json");
  writeFileSync(history, readFileSync(history, "utf8").replaceAll("__ROLLOUT_DIR__", codexHome));
  // `codex` on PATH is the stand-in, tagged so this test finds its own process
  const bin = join(home, "bin");
  mkdirSync(bin);
  const marker = `marker=${home}`;
  const standIn = join(fixtures, "codex-app-server.ts");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec bun ${standIn} ${marker} "$@"\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const saved = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.CODEX_HOME = codexHome;
  process.env.FAKE_CODEX_HISTORY = history;
  const running = () => Bun.spawnSync(["pgrep", "-f", marker]).exitCode === 0;
  const { host } = fakeHost(EMPTY_BOX);
  try {
    const server = await startServer({
      home,
      runtime: { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout },
    });
    const run: WorkflowRun = {
      id: "r-codex",
      project: "demo",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd: home,
      sessions: [{ agent: "codex", sessionId: "019aaaaa-0000-7000-8000-000000000001" }],
      name: "r-codex",
      terminal: "t1",
      config: null,
      tiers: null,
      createdAt: new Date().toISOString(),
    };
    await withStorage(home, (storage) =>
      seedRun(storage, run, { ...seedState(home, {}), runId: run.id, runName: "r-codex" }),
    );
    const deadline = Date.now() + 10_000;
    while (!running() && Date.now() < deadline) await Bun.sleep(100);
    expect(running()).toBe(true);

    await server.stop();

    expect(running()).toBe(false);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved.CODEX_HOME;
    delete process.env.FAKE_CODEX_HISTORY;
  }
}, 30_000);

test("SC17: a start opens HOME/sessions.db and a stop frees it; a sessions.db from a newer yok stops the start naming it", async () => {
  const runtime = () => {
    const { host } = fakeHost(EMPTY_BOX);
    return { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout };
  };
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(home);
  const server = await startServer({ home, runtime: runtime() });
  expect(existsSync(join(home, "sessions.db"))).toBe(true);
  await server.stop();
  const other = new Database(join(home, "sessions.db"));
  other.run("PRAGMA busy_timeout = 0");
  expect(() => other.run("BEGIN IMMEDIATE")).not.toThrow();
  other.run("ROLLBACK");
  other.close();

  const newer = realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  migrateHome(newer);
  const file = new Database(join(newer, "sessions.db"), { create: true });
  file.run("PRAGMA user_version = 999");
  file.close();
  await expect(startServer({ home: newer, runtime: runtime() })).rejects.toThrow("sessions.db");
  expect(existsSync(join(newer, "server.port"))).toBe(false);
});

test("SC11: yok server start serves a migrated home, and refuses a yok.db one schema behind or missing with nothing listening and the file unchanged", async () => {
  const runtime = () => {
    const { host } = fakeHost(EMPTY_BOX);
    return { host, providerFor: () => claudeOver(host), checkCheckout: readyCheckout };
  };
  const tempHome = () => realpathSync(mkdtempSync(join(tmpdir(), "yok-srv-")));
  const N = MIGRATIONS.length;

  const migrated = tempHome();
  migrateHome(migrated);
  const server = await startServer({ home: migrated, runtime: runtime() });
  const health = await fetch(`http://127.0.0.1:${readPort(migrated)}/api/health`);
  await server.stop();
  expect(health.status).toBe(200);

  const behind = tempHome();
  migrateHome(behind);
  rmSync(join(behind, "yok.db"));
  migrateDatabase(join(behind, "yok.db"), MIGRATIONS.slice(0, -1)).close();
  const missing = tempHome();
  const cases = [
    { home: behind, error: `yok.db is at schema ${N - 1}; this yok needs ${N}` },
    { home: missing, error: "yok.db is missing or empty" },
  ];
  for (const { home, error } of cases) {
    const before = existsSync(join(home, "yok.db")) ? readFileSync(join(home, "yok.db")) : null;
    await expect(startServer({ home, runtime: runtime() })).rejects.toThrow(error);
    expect(existsSync(join(home, "server.port"))).toBe(false);
    const after = existsSync(join(home, "yok.db")) ? readFileSync(join(home, "yok.db")) : null;
    expect(after).toEqual(before);
  }
});

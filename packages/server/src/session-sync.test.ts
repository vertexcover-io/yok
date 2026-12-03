import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionReaders, readSession } from "@yok/agent-sessions";
import { captureLogger } from "@yok/core";
import type { IStorage, WorkflowRun } from "@yok/sdk";
import { type ISessionStore, memorySessionStore, memoryStorage } from "@yok/sdk/internal";
import { fakeHost, seedRun, seedState } from "./fake-host.ts";
import {
  type SessionSyncDeps,
  SYNC_MS,
  startSessionSync,
  stopSessionSync,
  syncTick,
} from "./session-sync.ts";

const FIXTURES = join(import.meta.dir, "../../agent-sessions/src/fixtures");
const FIXTURE = join(FIXTURES, "claude");
const CODEX_MAIN = "019aaaaa-0000-7000-8000-000000000001";
const SESSION = "f147591e-1ac3-448d-9c41-e5b581e62bfa";
const MAIN = `projects/-fixture/${SESSION}.jsonl`;

const folders: string[] = [];
afterEach(async () => {
  await stopSessionSync();
  await closeSessionReaders();
  delete process.env.FAKE_CODEX_HISTORY;
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const runOf = (id: string, sessions: WorkflowRun["sessions"]): WorkflowRun => ({
  id,
  project: "demo",
  workflow: "ok",
  workflowPath: "/srv/ok.yaml",
  inputs: {},
  cwd: "/srv",
  sessions,
  name: id,
  terminal: "t1",
  config: null,
  tiers: null,
  // after the session store opened, so the run is one this feature reads
  createdAt: new Date().toISOString(),
});

const claude = (sessionId: string) => ({ agent: "claude" as const, sessionId });

type Setup = Readonly<{
  deps: SessionSyncDeps;
  storage: IStorage;
  sessions: ISessionStore;
  dir: string;
}>;

const stateOf = (runId: string, status: "running" | "completed") => ({
  ...seedState("/srv/run", {}),
  runId,
  runName: runId,
  status,
});

const setup = async (alive = true): Promise<Setup> => {
  const dir = mkdtempSync(join(tmpdir(), "yok-sync-"));
  folders.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  const storage = memoryStorage();
  const sessions = memorySessionStore();
  const deps: SessionSyncDeps = {
    storage,
    sessions,
    host: fakeHost("", alive).host,
    log: captureLogger().log,
    read: (session, cursor) => readSession(session, cursor, { claudeDir: dir }),
  };
  return { deps, storage, sessions, dir };
};

const statusOf = async (sessions: ISessionStore, id: string) =>
  (await sessions.liveLogs()).some((log) => log.id === id) ? "live" : "ended";

const liveRun = async (storage: IStorage, sessionList = [claude(SESSION)]) =>
  seedRun(storage, runOf("r-live", sessionList), stateOf("r-live", "running"));

describe("syncTick", () => {
  test("SC30: a live run's Codex session is linked and saved beside its Claude one", async () => {
    const { deps, storage, sessions, dir } = await setup();
    const codexDir = mkdtempSync(join(tmpdir(), "yok-codex-"));
    folders.push(codexDir);
    cpSync(join(FIXTURES, "codex"), codexDir, { recursive: true });
    const history = join(codexDir, "history.json");
    writeFileSync(history, readFileSync(history, "utf8").replaceAll("__ROLLOUT_DIR__", codexDir));
    process.env.FAKE_CODEX_HISTORY = history;
    await seedRun(
      storage,
      runOf("r-live", [claude(SESSION), { agent: "codex", sessionId: CODEX_MAIN }]),
      stateOf("r-live", "running"),
    );
    const read: SessionSyncDeps["read"] = (session, cursor) =>
      readSession(session, cursor, {
        claudeDir: dir,
        codexHome: codexDir,
        codexCommand: ["bun", join(FIXTURES, "codex-app-server.ts")],
      });

    await syncTick({ ...deps, read });

    expect((await sessions.liveLogs()).map((log) => log.id).sort()).toEqual(
      [CODEX_MAIN, SESSION].sort(),
    );
    expect((await sessions.readLog("r-live", CODEX_MAIN))?.entries.length).toBeGreaterThan(0);
  });

  test("SC30: a session whose tokens the library could not read is saved with the reason, warned about once", async () => {
    const { storage, sessions } = await setup();
    const logger = captureLogger();
    await liveRun(storage);
    let reads = 0;
    const read: SessionSyncDeps["read"] = async () => {
      reads += 1;
      return {
        rows: {
          log: { tokensUnavailable: "Codex too old" },
          entries: [],
          raw: [],
          toolCalls: [],
          toolResults: [],
          responses: [],
          subagents: [],
        },
        cursor: `c${reads}`,
        changed: true,
      };
    };
    const deps: SessionSyncDeps = {
      storage,
      sessions,
      host: fakeHost("", true).host,
      log: logger.log,
      read,
    };
    await syncTick(deps);
    await syncTick(deps);
    expect((await sessions.listForRun("r-live"))[0]?.tokensUnavailable).toBe("Codex too old");
    expect(logger.lines.filter((line) => line.msg === "Codex too old")).toHaveLength(1);
  });

  test("SC12: it links the sessions of live and finished runs created since sync began, leaves older runs and a run with no state alone, and saves what the fixture holds", async () => {
    const { deps, storage, sessions } = await setup();
    await seedRun(storage, runOf("r-live", [claude(SESSION)]), stateOf("r-live", "running"));
    await seedRun(storage, runOf("r-done", [claude("done-1")]), stateOf("r-done", "completed"));
    await seedRun(storage, { ...runOf("r-new", [claude("new-1")]), name: null });
    await seedRun(
      storage,
      { ...runOf("r-old", [claude("old-1")]), createdAt: "2020-01-01T00:00:00.000Z" },
      stateOf("r-old", "running"),
    );

    await syncTick(deps);

    expect((await sessions.liveLogs()).map((log) => log.id)).toEqual([SESSION]);
    expect((await sessions.readLog("r-live", SESSION))?.entries.length).toBeGreaterThan(0);
    // finished and with no file to read, it ends on its first read
    expect((await sessions.listForRun("r-done")).map((log) => [log.id, log.status])).toEqual([
      ["done-1", "ended"],
    ]);
    expect(await sessions.listForRun("r-new")).toEqual([]);
    expect(await sessions.listForRun("r-old")).toEqual([]);
  });

  test("SC12: a run that finished while the server was down has its session copied on the first tick after", async () => {
    const { deps, storage, sessions } = await setup();
    await seedRun(storage, runOf("r-done", [claude(SESSION)]), stateOf("r-done", "completed"));

    await syncTick(deps);
    await syncTick(deps);

    expect((await sessions.readLog("r-done", SESSION))?.entries.length).toBeGreaterThan(0);
    expect(await statusOf(sessions, SESSION)).toBe("ended");
  });

  test("SC12: a finished run that yok retry makes live again has its ended session read again", async () => {
    const { deps, storage, sessions, dir } = await setup();
    await seedRun(storage, runOf("r-done", [claude(SESSION)]), stateOf("r-done", "completed"));
    await syncTick(deps);
    await syncTick(deps);
    expect(await statusOf(sessions, SESSION)).toBe("ended");
    await storage.runs.appendEvent("r-done", {
      event: {
        id: "e-retry",
        ts: "2026-01-01T00:00:01.000Z",
        type: "workflow.note",
        source: "workflow",
        runId: "r-done",
        payload: {},
        schemaVersion: 1,
        seq: 1,
      },
      state: stateOf("r-done", "running"),
      expectedSeq: 0,
    });
    appendFileSync(
      join(dir, MAIN),
      `${JSON.stringify({ type: "user", uuid: "77777777-7777-4777-8777-777777777777", sessionId: SESSION, timestamp: "2026-11-24T13:00:00.000Z", message: { role: "user", content: "retried" } })}\n`,
    );
    const before = (await sessions.readLog("r-done", SESSION))?.entries.length ?? 0;

    await syncTick(deps);

    expect(await statusOf(sessions, SESSION)).toBe("live");
    expect((await sessions.readLog("r-done", SESSION))?.entries).toHaveLength(before + 1);
  });

  test("SC12: stopping while a tick's read is held waits for it, the session is saved, and no tick starts after", async () => {
    const { deps, storage, sessions } = await setup();
    await liveRun(storage);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const slow: SessionSyncDeps = {
      ...deps,
      read: async (session, cursor) => {
        reads += 1;
        await held;
        return deps.read(session, cursor);
      },
    };

    startSessionSync(slow);
    await Bun.sleep(50);
    let stopped = false;
    const stopping = stopSessionSync().then(() => {
      stopped = true;
    });
    await Bun.sleep(50);
    expect(stopped).toBe(false);
    release();
    await stopping;

    expect((await sessions.readLog("r-live", SESSION))?.entries.length).toBeGreaterThan(0);
    await Bun.sleep(100);
    expect(reads).toBe(1);
  });
});

describe("a session's end", () => {
  const synced = async (alive = true) => {
    const env = await setup(alive);
    await liveRun(env.storage);
    await syncTick(env.deps);
    return env;
  };

  test("SC13: an unchanged file keeps a live run's last session live; a finished run, a gone terminal, a later session or a removed run end it", async () => {
    const live = await synced();
    await syncTick(live.deps);
    expect(await statusOf(live.sessions, SESSION)).toBe("live");

    const finished = await synced();
    await finished.storage.runs.appendEvent("r-live", {
      event: {
        id: "e-done",
        ts: "2026-01-01T00:00:01.000Z",
        type: "workflow.note",
        source: "workflow",
        runId: "r-live",
        payload: {},
        schemaVersion: 1,
        seq: 1,
      },
      state: stateOf("r-live", "completed"),
      expectedSeq: 0,
    });
    await syncTick(finished.deps);
    expect(await statusOf(finished.sessions, SESSION)).toBe("ended");

    const gone = await synced();
    await syncTick({ ...gone.deps, host: fakeHost("", false).host });
    expect(await statusOf(gone.sessions, SESSION)).toBe("ended");

    const replaced = await synced();
    const run = await replaced.storage.runs.findRun("r-live");
    expect(run).toBeDefined();
    await replaced.storage.runs.removeRun("r-live");
    await seedRun(
      replaced.storage,
      runOf("r-live", [claude(SESSION), claude("later-session")]),
      stateOf("r-live", "running"),
    );
    await syncTick(replaced.deps);
    expect(await statusOf(replaced.sessions, SESSION)).toBe("ended");

    const removed = await synced();
    await removed.storage.runs.removeRun("r-live");
    await syncTick(removed.deps);
    expect(await statusOf(removed.sessions, SESSION)).toBe("ended");
  });

  test("SC13: yok resume brings an ended session back: its run is live, its terminal alive again, and its new lines are saved", async () => {
    const env = await synced();
    await syncTick({ ...env.deps, host: fakeHost("", false).host });
    expect(await statusOf(env.sessions, SESSION)).toBe("ended");
    const before = (await env.sessions.readLog("r-live", SESSION))?.entries.length ?? 0;
    appendFileSync(
      join(env.dir, MAIN),
      `${JSON.stringify({ type: "user", uuid: "88888888-8888-4888-8888-888888888888", sessionId: SESSION, timestamp: "2026-11-24T13:00:00.000Z", message: { role: "user", content: "resumed" } })}\n`,
    );

    await syncTick(env.deps);

    expect(await statusOf(env.sessions, SESSION)).toBe("live");
    expect((await env.sessions.readLog("r-live", SESSION))?.entries).toHaveLength(before + 1);
  });

  test("SC13: a session a later one replaced stays ended while the run goes on", async () => {
    const env = await synced();
    await env.storage.runs.linkSession("r-live", claude("later-session"));
    await syncTick(env.deps);
    await syncTick(env.deps);
    expect(await statusOf(env.sessions, SESSION)).toBe("ended");
    expect(await statusOf(env.sessions, "later-session")).toBe("live");
  });

  test("SC13: a read that finds a new line saves it and keeps the session live until the next unchanged tick", async () => {
    const env = await synced();
    const before = (await env.sessions.readLog("r-live", SESSION))?.entries.length ?? 0;
    appendFileSync(
      join(env.dir, MAIN),
      `${JSON.stringify({ type: "user", uuid: "99999999-9999-4999-8999-999999999999", sessionId: SESSION, timestamp: "2026-11-24T13:00:00.000Z", message: { role: "user", content: "more" } })}\n`,
    );
    await env.storage.runs.appendEvent("r-live", {
      event: {
        id: "e-done",
        ts: "2026-01-01T00:00:01.000Z",
        type: "workflow.note",
        source: "workflow",
        runId: "r-live",
        payload: {},
        schemaVersion: 1,
        seq: 1,
      },
      state: stateOf("r-live", "completed"),
      expectedSeq: 0,
    });

    await syncTick(env.deps);
    expect((await env.sessions.readLog("r-live", SESSION))?.entries).toHaveLength(before + 1);
    expect(await statusOf(env.sessions, SESSION)).toBe("live");
    await syncTick(env.deps);
    expect(await statusOf(env.sessions, SESSION)).toBe("ended");
  });

  test("SC13: a log whose file is not there yet stays live with no cursor, and a run whose state cannot be read keeps its session live", async () => {
    const { deps, storage, sessions } = await setup();
    await seedRun(
      storage,
      runOf("r-live", [claude("not-written-yet")]),
      stateOf("r-live", "running"),
    );
    await syncTick(deps);
    await syncTick(deps);
    const [log] = await sessions.liveLogs();
    expect(log?.id).toBe("not-written-yet");
    expect(log?.cursor).toBeNull();

    const env = await synced();
    const broken: IStorage = {
      ...env.storage,
      runs: {
        ...env.storage.runs,
        readState: async () => {
          throw new Error("state unreadable");
        },
      },
    };
    await syncTick({ ...env.deps, storage: broken });
    expect(await statusOf(env.sessions, SESSION)).toBe("live");
  });
});

describe("a run removed mid-tick", () => {
  test("SC13: yok rm landing after the tick saw the run live leaves no session rows behind", async () => {
    const env = await setup();
    await liveRun(env.storage);
    const racing: IStorage = {
      ...env.storage,
      runs: {
        ...env.storage.runs,
        readState: async (runId) => {
          const state = await env.storage.runs.readState(runId);
          // what yok rm does, after the tick saw the run live and before it links the session
          await env.storage.runs.removeRun(runId);
          await env.sessions.removeForRun(runId);
          return state;
        },
      },
    };

    await syncTick({ ...env.deps, storage: racing });
    await syncTick(env.deps);

    expect(await env.sessions.listForRun("r-live")).toEqual([]);
  });
});

describe("a failing log", () => {
  test("SC14: a log whose read throws does not stop the next, and is read again on the next tick", async () => {
    const env = await setup();
    cpSync(join(env.dir, MAIN), join(env.dir, "projects/-fixture/second.jsonl"));
    await seedRun(
      env.storage,
      runOf("r-live", [claude("second"), claude(SESSION)]),
      stateOf("r-live", "running"),
    );
    // both are linked in one tick; `second` is first in the list and throws
    let failing = true;
    const deps: SessionSyncDeps = {
      ...env.deps,
      read: (session, cursor) => {
        if (failing && session.sessionId === "second") return Promise.reject(new Error("boom"));
        return env.deps.read(session, cursor);
      },
    };

    await syncTick(deps);
    const afterFirst = await env.sessions.liveLogs();
    expect(afterFirst.find((log) => log.id === SESSION)?.cursor).not.toBeNull();
    expect(afterFirst.find((log) => log.id === "second")?.cursor).toBeNull();

    failing = false;
    await syncTick(deps);
    const afterSecond = await env.sessions.liveLogs();
    expect(afterSecond.find((log) => log.id === "second")?.cursor).not.toBeNull();
  });

  test("SC14: when listing the live logs throws once, the next tick runs 3 s later and saves the log", async () => {
    const env = await setup();
    await liveRun(env.storage);
    let throwOnce = true;
    const sessions: ISessionStore = {
      ...env.sessions,
      liveLogs: async () => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error("db busy");
        }
        return env.sessions.liveLogs();
      },
    };

    startSessionSync({ ...env.deps, sessions });
    await Bun.sleep(SYNC_MS + 1_500);
    await stopSessionSync();

    expect((await env.sessions.readLog("r-live", SESSION))?.entries.length).toBeGreaterThan(0);
  }, 10_000);
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, JsonValue, NodeRun, State } from "./contracts.ts";
import { MIGRATIONS, openDatabase } from "./db.ts";
import type { Project, RunDraft } from "./registry.ts";
import type { CommentAuthor, IStorage, StoredDraft } from "./repositories.ts";
import { memoryStorage, openStorage } from "./storage.ts";

const TABLES = [
  "api_tokens",
  "artifacts",
  "audit_fix_rows",
  "audit_fixes",
  "audit_metrics",
  "audit_result_events",
  "audit_runs",
  "comments",
  "events",
  "projects",
  "runs",
  "trigger_fires",
  "triggers",
  "user_accounts",
  "users",
];

const homes: string[] = [];
const freshHome = (): string => {
  const root = mkdtempSync(join(tmpdir(), "yok-storage-"));
  homes.push(root);
  return join(root, "home");
};
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const mode = (path: string): number => statSync(path).mode & 0o777;

const readPragma = (path: string, pragma: string): unknown => {
  const db = new Database(path, { readonly: true });
  try {
    return Object.values(db.query(`PRAGMA ${pragma}`).get() ?? {})[0];
  } finally {
    db.close();
  }
};

const tablesIn = (path: string): readonly string[] => {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
};

const runBun = (code: string) => Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "pipe" });

const STORAGE_TS = join(import.meta.dir, "storage.ts");

const RITESH = {
  id: 8675309,
  login: "ritesh-gh",
  name: "Ritesh",
  email: "r@example.com",
  token: "gho_a",
};

describe("opening yok.db", () => {
  test("SC107: a fresh home gets yok.db, -wal and -shm at mode 0600 in a 0700 home, WAL, foreign keys and all fourteen tables", async () => {
    const home = freshHome();
    const storage = openStorage(home);
    const db = join(home, "yok.db");
    expect(mode(home)).toBe(0o700);
    for (const file of [db, `${db}-wal`, `${db}-shm`]) expect(mode(file)).toBe(0o600);
    expect(readPragma(db, "user_version")).toBe(10);
    expect(readPragma(db, "journal_mode")).toBe("wal");
    expect(tablesIn(db)).toEqual(TABLES);
    // foreign_keys is a per-connection setting, so it is proved through the storage's own one
    await expect(
      storage.users.addUserAccount("u_missing", { provider: "slack", providerId: "U1" }),
    ).rejects.toThrow("FOREIGN KEY");
    await storage.close();
  });

  test("SC108: reopening a yok.db whose three files another program made 0644 sets each back to 0600", async () => {
    const home = freshHome();
    await openStorage(home).close();
    const db = join(home, "yok.db");
    const first = openStorage(home);
    for (const file of [db, `${db}-wal`, `${db}-shm`]) chmodSync(file, 0o644);
    const second = openStorage(home);
    for (const file of [db, `${db}-wal`, `${db}-shm`]) expect(mode(file)).toBe(0o600);
    await second.close();
    await first.close();
  });

  test("SC109: reopening a migrated home migrates nothing and keeps the saved user", async () => {
    const home = freshHome();
    const first = openStorage(home);
    const saved = await first.users.saveGitHubUser(RITESH);
    await first.close();
    const second = openStorage(home);
    expect(readPragma(join(home, "yok.db"), "user_version")).toBe(10);
    expect(await second.users.list()).toEqual([saved]);
    await second.close();
  });

  test("SC110: a yok.db at user_version 11 is refused as written by a newer yok and left at 11", async () => {
    const home = freshHome();
    await openStorage(home).close();
    const path = join(home, "yok.db");
    const raw = new Database(path);
    raw.run("PRAGMA user_version = 11");
    raw.close();
    expect(() => openStorage(home)).toThrow(
      "yok.db was written by a newer yok (schema 11); update yok",
    );
    expect(readPragma(path, "user_version")).toBe(11);
  });

  test("SC111: four processes opening one fresh home at once all exit 0 and leave it migrated once", async () => {
    const home = freshHome();
    const code = `const { openStorage } = await import(${JSON.stringify(STORAGE_TS)}); await openStorage(${JSON.stringify(home)}).close();`;
    const procs = [1, 2, 3, 4].map(() => runBun(code));
    const exits = await Promise.all(procs.map((proc) => proc.exited));
    const errors = await Promise.all(procs.map((proc) => new Response(proc.stderr).text()));
    expect({ exits, errors }).toEqual({ exits: [0, 0, 0, 0], errors: ["", "", "", ""] });
    const path = join(home, "yok.db");
    expect(readPragma(path, "user_version")).toBe(10);
    expect(tablesIn(path)).toEqual(TABLES);
  });
});

describe("users", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  test("SC113: a first GitHub sign-in stores a u_ id and reads back in today's user shape from list, find and findByAccount", async () => {
    storage = memoryStorage();
    const [id, user] = await storage.users.saveGitHubUser(RITESH);
    expect(id).toMatch(/^u_[0-9a-f]{8}$/);
    const expected = {
      name: "Ritesh",
      email: "r@example.com",
      accounts: { github: { id: 8675309, login: "ritesh-gh", token: "gho_a" } },
    };
    expect(user).toEqual(expected);
    expect(await storage.users.list()).toEqual([[id, expected]]);
    expect(await storage.users.find(id)).toEqual(expected);
    expect(await storage.users.findByAccount("github", "8675309")).toEqual([id, expected]);
  });

  test("SC114: signing in again with the same GitHub id keeps the user id and takes the new name, login and token", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser(RITESH);
    const again = { ...RITESH, name: "Ritesh K", login: "ritesh-k", token: "gho_b" };
    const [sameId, user] = await storage.users.saveGitHubUser(again);
    expect(sameId).toBe(id);
    expect(user).toEqual({
      name: "Ritesh K",
      email: "r@example.com",
      accounts: { github: { id: 8675309, login: "ritesh-k", token: "gho_b" } },
    });
    expect(await storage.users.list()).toHaveLength(1);
  });

  test("SC115: two processes signing in GitHub id 42 for the first time at once make one user", async () => {
    const home = freshHome();
    storage = openStorage(home);
    const signIn = { id: 42, login: "asha", name: "Asha", email: "", token: "gho_x" };
    const code = `const { openStorage } = await import(${JSON.stringify(STORAGE_TS)}); const s = openStorage(${JSON.stringify(home)}); const [id] = await s.users.saveGitHubUser(${JSON.stringify(signIn)}); await s.close(); process.stdout.write(id);`;
    const procs = [runBun(code), runBun(code)];
    expect(await Promise.all(procs.map((proc) => proc.exited))).toEqual([0, 0]);
    const ids = await Promise.all(procs.map((proc) => new Response(proc.stdout).text()));
    expect(ids[0]).toMatch(/^u_/);
    expect(ids[1]).toBe(ids[0] ?? "");
    expect((await storage.users.list()).map(([id]) => id)).toEqual([ids[0] ?? ""]);
  });

  test("SC116: adding a Slack account user A holds to user B moves it to B and leaves A's GitHub account and token", async () => {
    storage = memoryStorage();
    const [a] = await storage.users.saveGitHubUser(RITESH);
    const [b] = await storage.users.saveGitHubUser({
      ...RITESH,
      id: 2,
      login: "asha",
      name: "Asha",
      token: "gho_b",
    });
    await storage.users.addUserAccount(a, { provider: "slack", providerId: "U7" });
    await storage.users.addUserAccount(b, { provider: "slack", providerId: "U7" });
    expect((await storage.users.findByAccount("slack", "U7"))?.[0]).toBe(b);
    expect(await storage.users.find(a)).toEqual({
      name: "Ritesh",
      email: "r@example.com",
      accounts: { github: { id: 8675309, login: "ritesh-gh", token: "gho_a" } },
    });
    expect(await storage.users.find(b)).toEqual({
      name: "Asha",
      email: "r@example.com",
      accounts: { github: { id: 2, login: "asha", token: "gho_b" } },
      slack: "U7",
    });
  });

  test("SC117: adding a GitHub account the user has replaces it whole: no token drops it, a new token sets it", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser({ ...RITESH, id: 1, login: "a" });
    await storage.users.addUserAccount(id, { provider: "github", providerId: "1", username: "a" });
    expect((await storage.users.find(id))?.accounts.github).toEqual({ id: 1, login: "a" });
    const withToken = { provider: "github", providerId: "1", username: "a", token: "gho_b" };
    await storage.users.addUserAccount(id, withToken);
    expect((await storage.users.find(id))?.accounts.github).toEqual({
      id: 1,
      login: "a",
      token: "gho_b",
    });
    expect(await storage.users.list()).toHaveLength(1);
  });

  test("SC118: removing the Slack account leaves GitHub as it was, and removing it again changes nothing", async () => {
    storage = memoryStorage();
    const [id, signedIn] = await storage.users.saveGitHubUser(RITESH);
    await storage.users.addUserAccount(id, { provider: "slack", providerId: "U7" });
    await storage.users.removeUserAccount(id, "slack");
    expect(await storage.users.find(id)).toEqual(signedIn);
    expect(await storage.users.findByAccount("slack", "U7")).toBeUndefined();
    await storage.users.removeUserAccount(id, "slack");
    expect(await storage.users.find(id)).toEqual(signedIn);
  });

  test("SC119: lookups for nobody are undefined, an account for a missing user rejects and moves nothing, and a fresh store lists []", async () => {
    storage = memoryStorage();
    expect(await storage.users.list()).toEqual([]);
    const [a] = await storage.users.saveGitHubUser(RITESH);
    await storage.users.addUserAccount(a, { provider: "slack", providerId: "U7" });
    expect(await storage.users.find("u_missing")).toBeUndefined();
    expect(await storage.users.findByAccount("github", "999")).toBeUndefined();
    expect(await storage.users.findByAccount("slack", "U9")).toBeUndefined();
    await expect(
      storage.users.addUserAccount("u_missing", { provider: "slack", providerId: "U7" }),
    ).rejects.toThrow();
    expect((await storage.users.findByAccount("slack", "U7"))?.[0]).toBe(a);
  });
});

describe("api tokens and revoked access", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  test("a token stored by its hash is found by that hash, listed for its user, and deleted only by its own user", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser(RITESH);
    const [other] = await storage.users.saveGitHubUser({ ...RITESH, id: 2, login: "other" });

    const made = await storage.users.createToken(id, "laptop", "hash-1");
    await storage.users.createToken(id, "ci", "hash-2");
    if (made === undefined) throw new Error("token not made");

    expect(made).toMatchObject({ userId: id, name: "laptop", lastUsedAt: null });
    expect(await storage.users.findToken("hash-1")).toEqual(made);
    expect(await storage.users.findToken("nope")).toBeUndefined();
    expect((await storage.users.listTokens(id)).map((token) => token.name)).toEqual([
      "laptop",
      "ci",
    ]);
    expect(await storage.users.listTokens(other)).toEqual([]);
    expect(await storage.users.deleteToken(other, made.id)).toBe(false);
    expect(await storage.users.deleteToken(id, made.id)).toBe(true);
    expect(await storage.users.findToken("hash-1")).toBeUndefined();
  });

  test("two tokens cannot share a hash, and a token for a missing user is rejected", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser(RITESH);
    await storage.users.createToken(id, "laptop", "same");

    await expect(storage.users.createToken(id, "ci", "same")).rejects.toThrow();
    await expect(storage.users.createToken("u_missing", "x", "other")).rejects.toThrow(
      "FOREIGN KEY",
    );
  });

  test("last use is written on the first use and then at most every 5 minutes", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser(RITESH);
    const made = await storage.users.createToken(id, "laptop", "hash-1");
    if (made === undefined) throw new Error("token not made");
    const lastUsed = async () => (await storage.users.findToken("hash-1"))?.lastUsedAt;
    const first = new Date("2026-11-19T10:00:00.000Z");

    await storage.users.touchToken(made.id, first);
    await storage.users.touchToken(made.id, new Date(first.getTime() + 4 * 60_000));
    expect(await lastUsed()).toBe(first.toISOString());

    const later = new Date(first.getTime() + 6 * 60_000);
    await storage.users.touchToken(made.id, later);
    expect(await lastUsed()).toBe(later.toISOString());
  });

  test("access revoked is stamped on the user and cleared again, and the user stays in list and find", async () => {
    storage = memoryStorage();
    const [id, signedIn] = await storage.users.saveGitHubUser(RITESH);
    expect(signedIn.accessRevokedAt).toBeUndefined();

    await storage.users.setAccessRevokedAt(id, "2026-11-19T10:00:00.000Z");
    expect((await storage.users.find(id))?.accessRevokedAt).toBe("2026-11-19T10:00:00.000Z");
    expect((await storage.users.list())[0]?.[1].accessRevokedAt).toBe("2026-11-19T10:00:00.000Z");

    await storage.users.setAccessRevokedAt(id, null);
    expect(await storage.users.find(id)).toEqual(signedIn);
  });

  test("ending access deletes the user's tokens in the same write, and no token is made while it stays ended", async () => {
    storage = memoryStorage();
    const [id] = await storage.users.saveGitHubUser(RITESH);
    await storage.users.createToken(id, "laptop", "hash-1");

    await storage.users.setAccessRevokedAt(id, "2026-11-19T10:00:00.000Z");
    const late = await storage.users.createToken(id, "approved before the refusal", "hash-2");

    expect(late).toBeUndefined();
    expect(await storage.users.listTokens(id)).toEqual([]);

    await storage.users.setAccessRevokedAt(id, null);
    expect(await storage.users.listTokens(id)).toEqual([]);
    expect(await storage.users.createToken(id, "laptop", "hash-3")).toMatchObject({
      name: "laptop",
    });
  });
});

const AT = "2026-11-19T10:00:00.000Z";

const PROJECT = { path: "/abs/repo", addedBy: { channel: "cli" }, addedAt: AT };

const draft = (id: string, extra: Partial<RunDraft> = {}): RunDraft => ({
  id,
  project: "repo",
  workflow: "feature",
  workflowPath: "/abs/repo/workflow.yaml",
  inputs: { task: "t" },
  sessions: [],
  name: null,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: AT,
  ...extra,
});

const state = (runId: string, name: string, extra: Partial<State> = {}): State => ({
  schemaVersion: 1,
  lastEventSeq: 0,
  runId,
  runName: name,
  runDir: `/abs/repo/.yok/${name}`,
  version: "2.0.0",
  workflow: { name: "feature", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: AT,
  completedAt: null,
  status: "running",
  workspace: {
    type: "mono",
    path: "/abs/repo",
    repositories: {
      app: { path: "/abs/repo", git: { branch: "b", baseBranch: "main", startSha: "a" } },
    },
  },
  tiers: null,
  nodeRuns: {},
  activeSessions: [],
  eventHandlers: {},
  subscribers: {},
  ...extra,
});

const event = (runId: string, seq: number, id = `evt-${seq}`): Event => ({
  schemaVersion: 1,
  seq,
  id,
  ts: AT,
  type: "custom.demo.ping",
  source: "test",
  runId,
  payload: null,
});

const seedRun = async (storage: IStorage, id = "r-1", name = "feat-x"): Promise<void> => {
  await storage.projects.add("repo", PROJECT);
  await storage.runs.addRun(draft(id));
  const claimed = await storage.runs.initRun(id, name, state(id, name));
  if (!claimed.ok) throw new Error(claimed.error);
};

describe("runs, events and projects", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  test("SC203: an append whose expectedSeq is stale replies conflict and writes nothing; the current seq stores it, and its id again replies exists", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    const first = await storage.runs.appendEvent("r-1", {
      event: event("r-1", 1),
      state: state("r-1", "feat-x", { lastEventSeq: 1 }),
      expectedSeq: 0,
    });
    expect(first.kind).toBe("stored");
    const before = await storage.runs.readState("r-1");
    const second = event("r-1", 2);
    const next = state("r-1", "feat-x", { lastEventSeq: 2 });
    expect(
      await storage.runs.appendEvent("r-1", { event: second, state: next, expectedSeq: 0 }),
    ).toEqual({
      kind: "conflict",
    });
    expect((await storage.runs.readEvents("r-1")).map((stored) => stored.seq)).toEqual([1]);
    expect(await storage.runs.readState("r-1")).toEqual(before);
    expect(
      await storage.runs.appendEvent("r-1", { event: second, state: next, expectedSeq: 1 }),
    ).toEqual({
      kind: "stored",
      event: second,
    });
    const again = { ...event("r-1", 3), id: second.id };
    expect(
      await storage.runs.appendEvent("r-1", { event: again, state: next, expectedSeq: 2 }),
    ).toEqual({
      kind: "exists",
      event: second,
    });
  });

  test("SC206: a run reads back with its project's folder as cwd, and source, user, policies and permissionMode stay absent", async () => {
    storage = memoryStorage();
    await storage.projects.add("repo", PROJECT);
    await storage.runs.addRun(draft("r-1"));
    const found = await storage.runs.findRun("r-1");
    expect(found).toEqual({ ...draft("r-1"), cwd: "/abs/repo" });
    expect(found !== undefined && "source" in found).toBe(false);
    expect(found !== undefined && "user" in found).toBe(false);
    expect(found !== undefined && "policies" in found).toBe(false);
    expect(found !== undefined && "permissionMode" in found).toBe(false);
    expect(await storage.runs.listRuns()).toEqual([{ ...draft("r-1"), cwd: "/abs/repo" }]);
    expect(await storage.runs.findRun("nope")).toBeUndefined();
  });

  test("SC207: a run whose project row is gone is rejected and not stored", async () => {
    storage = memoryStorage();
    await expect(storage.runs.addRun(draft("r-1", { project: "gone" }))).rejects.toThrow();
    expect(await storage.runs.listRuns()).toEqual([]);
  });

  test("SC208: init refuses a name another run of the project holds, allows it in another project, and fails for an unknown run", async () => {
    storage = memoryStorage();
    await seedRun(storage, "r-1", "feat-x");
    await storage.projects.add("other", { ...PROJECT, path: "/abs/other" });
    await storage.runs.addRun(draft("r-2"));
    await storage.runs.addRun(
      draft("r-3", { project: "other", createdAt: "2026-11-19T11:00:00.000Z" }),
    );
    expect(await storage.runs.initRun("r-2", "feat-x", state("r-2", "feat-x"))).toEqual({
      ok: false,
      error: "run name feat-x is taken in project repo",
    });
    expect((await storage.runs.findRun("r-2"))?.name).toBeNull();
    expect(await storage.runs.readState("r-2")).toBeNull();
    expect((await storage.runs.initRun("r-3", "feat-x", state("r-3", "feat-x"))).ok).toBe(true);
    expect((await storage.runs.findRunsByName("feat-x")).map((run) => run.id)).toEqual([
      "r-3",
      "r-1",
    ]);
    expect(await storage.runs.initRun("r-9", "feat-z", state("r-9", "feat-z"))).toEqual({
      ok: false,
      error: "run r-9 not found",
    });
  });

  test("SC209: linking the same session twice records it once, the same id under another agent is a second session, and a chat keeps its mode", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    await storage.runs.linkSession("r-1", { agent: "claude", sessionId: "s1" });
    await storage.runs.linkSession("r-1", { agent: "claude", sessionId: "s1" });
    await storage.runs.linkSession("r-1", { agent: "codex", sessionId: "s1" });
    await storage.runs.linkSession("r-1", { agent: "claude", sessionId: "q1", mode: "chat" });
    await storage.runs.linkSession("r-1", { agent: "claude", sessionId: "q1", mode: "chat" });
    expect((await storage.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "claude", sessionId: "s1" },
      { agent: "codex", sessionId: "s1" },
      { agent: "claude", sessionId: "q1", mode: "chat" },
    ]);
  });

  test("SC210: removing a run with two stored events takes the run and its events", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    await storage.runs.appendEvent("r-1", { event: event("r-1", 1), state: null, expectedSeq: 0 });
    await storage.runs.appendEvent("r-1", { event: event("r-1", 2), state: null, expectedSeq: 1 });
    await storage.runs.removeRun("r-1");
    expect(await storage.runs.findRun("r-1")).toBeUndefined();
    expect(await storage.runs.readEvents("r-1")).toEqual([]);
  });

  test("SC5: a run with tiers, policies, permission mode, source and user, in a project with a git address, reads back as saved", async () => {
    storage = memoryStorage();
    const project = { ...PROJECT, git: "https://github.com/acme/repo.git" };
    await storage.projects.add("repo", project);
    const [user] = await storage.users.saveGitHubUser(RITESH);
    const full = draft("r-1", {
      tiers: { default: "deep", models: { deep: { model: "opus-x", effort: "high" } } },
      policies: { values: { interaction: false, learning: true }, sources: { interaction: "cli" } },
      permissionMode: "acceptEdits",
      source: "slack",
      user,
    });
    await storage.runs.addRun(full);

    expect(await storage.projects.find("repo")).toEqual(project);
    expect(await storage.runs.findRun("r-1")).toEqual({ ...full, cwd: "/abs/repo" });
  });

  test("SC6: removing a run takes its artifact rows, and a trigger's fire keeps the run's name with no run id", async () => {
    const home = freshHome();
    storage = openStorage(home);
    await seedRun(storage);
    const make: NodeRun = {
      nodeRunId: "make",
      nodeType: "agent",
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      artifacts: [{ type: "plan", name: "plan", path: "artifacts/plan.md" }],
    };
    await storage.runs.appendEvent("r-1", {
      event: event("r-1", 1),
      state: state("r-1", "feat-x", { lastEventSeq: 1, nodeRuns: { make } }),
      expectedSeq: 0,
    });
    const saved = await storage.triggers.save({
      kind: "cron",
      project: "repo",
      name: "digest",
      config: null,
      cron: "0 9 * * *",
      timezone: "UTC",
      nextFireAt: AT,
      workflow: "feature",
    });
    if (!saved.ok) throw new Error("trigger not saved");
    const fire = {
      triggerId: saved.value.id,
      slot: AT,
      status: "started" as const,
      runId: "r-1",
      runName: "feat-x",
      at: AT,
    };
    await storage.triggers.appendFire(fire);
    const artifactRows = (): number => {
      const db = new Database(join(home, "yok.db"), { readonly: true });
      try {
        return db.query<{ n: number }, []>("SELECT count(*) AS n FROM artifacts").get()?.n ?? 0;
      } finally {
        db.close();
      }
    };
    expect(artifactRows()).toBe(1);

    await storage.runs.removeRun("r-1");

    expect(artifactRows()).toBe(0);
    const { runId: _gone, ...kept } = fire;
    expect(await storage.triggers.readFires(saved.value.id, 10)).toEqual([kept]);
  });

  test("readEvent finds r-1's evt-2 by its id, and nothing for an unknown id or for evt-2 asked of r-2", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    await storage.runs.appendEvent("r-1", { event: event("r-1", 1), state: null, expectedSeq: 0 });
    await storage.runs.appendEvent("r-1", { event: event("r-1", 2), state: null, expectedSeq: 1 });

    expect(await storage.runs.readEvent("r-1", "evt-2")).toEqual(event("r-1", 2));
    expect(await storage.runs.readEvent("r-1", "evt-9")).toBeUndefined();
    expect(await storage.runs.readEvent("r-2", "evt-2")).toBeUndefined();
  });

  test("SC1: of r-1's five events, readEvents after seq 3 returns seq 4 and 5, and with no seq all five", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    for (const seq of [1, 2, 3, 4, 5]) {
      await storage.runs.appendEvent("r-1", {
        event: event("r-1", seq),
        state: null,
        expectedSeq: seq - 1,
      });
    }

    expect(await storage.runs.readEvents("r-1", 3)).toEqual([event("r-1", 4), event("r-1", 5)]);
    expect((await storage.runs.readEvents("r-1")).map((stored) => stored.seq)).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  test("SC211: folders get today's project names, and a taken name, git URL or path is refused", async () => {
    storage = memoryStorage();
    expect(await storage.projects.findOrAddFolder("/w/My App")).toBe("my-app");
    expect((await storage.projects.find("my-app"))?.addedBy).toEqual({ channel: "server" });
    expect(await storage.projects.findOrAddFolder("/w/My App")).toBe("my-app");
    expect(await storage.projects.findOrAddFolder("/x/my-app")).toBe("my-app-2");
    await storage.projects.add("web", { ...PROJECT, path: "/abs/web", git: "git@x:web.git" });
    const add = (name: string, project: Partial<Project>) =>
      storage.projects.add(name, { ...PROJECT, path: "/abs/new", ...project });
    expect(await add("my-app", {})).toEqual({
      ok: false,
      error: "a project named my-app already exists",
    });
    expect(await add("new", { git: "git@x:web.git" })).toEqual({
      ok: false,
      error: "git@x:web.git is already a project",
    });
    expect(await add("new", { path: "/w/My App" })).toEqual({
      ok: false,
      error: "/w/My App is already project my-app",
    });
    expect(await storage.projects.remove("nope")).toBe(false);
  });

  test("SC212: a project a run row points at cannot be removed until the run is", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    await expect(storage.projects.remove("repo")).rejects.toThrow();
    expect(await storage.projects.find("repo")).toEqual(PROJECT);
    await storage.runs.removeRun("r-1");
    expect(await storage.projects.remove("repo")).toBe(true);
  });

  test("SC213: a stored state's node-run artifacts, nested ones too, become one artifacts row each, once", async () => {
    const home = freshHome();
    storage = openStorage(home);
    await seedRun(storage);
    const nodeRun = (
      nodeRunId: string,
      artifacts: NodeRun["artifacts"],
      nodes?: NodeRun["nodes"],
    ): NodeRun => ({
      nodeRunId,
      nodeType: "agent",
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      artifacts,
      ...(nodes === undefined ? {} : { nodes }),
    });
    const pr = nodeRun("pr", [
      { type: "pull-request", name: "pull-request", url: "https://pr.example/1" },
    ]);
    const make = nodeRun("make", [{ type: "plan", name: "plan", path: "artifacts/plan.md" }], {
      pr,
    });
    const withArtifacts = state("r-1", "feat-x", { lastEventSeq: 1, nodeRuns: { make } });
    await storage.runs.appendEvent("r-1", {
      event: event("r-1", 1),
      state: withArtifacts,
      expectedSeq: 0,
    });
    await storage.runs.appendEvent("r-1", {
      event: event("r-1", 2),
      state: { ...withArtifacts, lastEventSeq: 2 },
      expectedSeq: 1,
    });
    const db = new Database(join(home, "yok.db"), { readonly: true });
    try {
      const rows = db
        .query("SELECT node_run_id, type, name, path, url FROM artifacts ORDER BY node_run_id")
        .all();
      expect(rows).toEqual([
        { node_run_id: "make", type: "plan", name: "plan", path: "artifacts/plan.md", url: null },
        {
          node_run_id: "pr",
          type: "pull-request",
          name: "pull-request",
          path: null,
          url: "https://pr.example/1",
        },
      ]);
    } finally {
      db.close();
    }
  });

  test("SC9104: artifacts.list gives r1's file row then its pull-request link row, none of r2's, and nothing for a run with no rows", async () => {
    storage = memoryStorage();
    await seedRun(storage, "r1", "one");
    await storage.runs.addRun(draft("r2"));
    await storage.runs.initRun("r2", "two", state("r2", "two"));
    await storage.runs.addRun(draft("r3"));
    const nodeRun = (nodeRunId: string, artifacts: NodeRun["artifacts"]): NodeRun => ({
      nodeRunId,
      nodeType: "agent",
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      artifacts,
    });
    const plan = nodeRun("plan", [{ type: "plan", name: "plan", path: "artifacts/plan.md" }]);
    const pr = nodeRun("pr", [
      { type: "pull-request", name: "app", url: "https://github.com/o/r/pull/7" },
    ]);
    const store = (
      runId: string,
      name: string,
      seq: number,
      ts: string,
      nodeRuns: State["nodeRuns"],
    ) =>
      storage.runs.appendEvent(runId, {
        event: { ...event(runId, seq), ts },
        state: state(runId, name, { lastEventSeq: seq, nodeRuns }),
        expectedSeq: seq - 1,
      });
    await store("r1", "one", 1, "2026-11-19T10:00:00.000Z", { plan });
    await store("r1", "one", 2, "2026-11-19T10:05:00.000Z", { plan, pr });
    await store("r2", "two", 1, "2026-11-19T10:01:00.000Z", { plan });

    expect(await storage.artifacts.list("r1")).toEqual([
      {
        id: expect.stringMatching(/^a[0-9a-f]{16}$/),
        runId: "r1",
        nodeRunId: "plan",
        type: "plan",
        name: "plan",
        path: "artifacts/plan.md",
        url: null,
        metadata: null,
        createdAt: "2026-11-19T10:00:00.000Z",
      },
      {
        id: expect.stringMatching(/^a[0-9a-f]{16}$/),
        runId: "r1",
        nodeRunId: "pr",
        type: "pull-request",
        name: "app",
        path: null,
        url: "https://github.com/o/r/pull/7",
        metadata: null,
        createdAt: "2026-11-19T10:05:00.000Z",
      },
    ]);
    expect(await storage.artifacts.list("r3")).toEqual([]);
  });

  test("SC720: importRun refuses run name fix that project app already holds, storing neither r-9 nor its 2 events", async () => {
    storage = memoryStorage();
    await storage.projects.add("app", PROJECT);
    const fix = (id: string, events: readonly Event[]) =>
      storage.runs.importRun({
        run: draft(id, { project: "app", name: "fix" }),
        state: state(id, "fix", { lastEventSeq: events.length }),
        events,
      });
    expect(await fix("r-1", [event("r-1", 1)])).toEqual({ ok: true, value: undefined });

    expect(await fix("r-9", [event("r-9", 1), event("r-9", 2)])).toEqual({
      ok: false,
      error: "run name fix is taken in project app",
    });
    expect(await storage.runs.findRun("r-9")).toBeUndefined();
    expect(await storage.runs.readEvents("r-9")).toEqual([]);
    expect((await storage.runs.findRun("r-1"))?.name).toBe("fix");
    expect(await storage.runs.readEvents("r-1")).toEqual([event("r-1", 1)]);
    expect(await storage.runs.readState("r-1")).toEqual(state("r-1", "fix", { lastEventSeq: 1 }));
  });
});

const ANCHOR = { quote: "After saving a batch", before: "b", after: "a" };
const BY: CommentAuthor = { runState: "running" };
const partComment = (text: string): StoredDraft => ({
  artifactId: null,
  audience: "agent",
  kind: "comment",
  text,
  anchor: { ...ANCHOR, lines: [14, 16], heading: "Approach" },
});
const wholeComment = (text: string): StoredDraft => ({
  artifactId: null,
  audience: "agent",
  kind: "global",
  text,
});

const seedCommented = async (): Promise<IStorage> => {
  const storage = memoryStorage();
  await seedRun(storage);
  await storage.comments.add("r-1", [partComment("one"), wholeComment("two")], BY);
  return storage;
};

describe("comments", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  test("SC301: a batch of a part-of-file and a whole-file comment reads back exactly as add returned it", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    const added = await storage.comments.add("r-1", [partComment("one"), wholeComment("two")], BY);
    expect(added.map((c) => [c.id, c.status, c.thread.map((t) => [t.by, t.text])])).toEqual([
      ["c1", "sent", [["user", "one"]]],
      ["c2", "sent", [["user", "two"]]],
    ]);
    expect(await storage.comments.list("r-1")).toEqual(added);
    const [c1, c2] = added;
    expect(c1?.anchor).toEqual({ ...ANCHOR, lines: [14, 16], heading: "Approach" });
    expect(c2 !== undefined && "anchor" in c2).toBe(false);
    expect(c2 !== undefined && "deliveredAt" in c2).toBe(false);
  });

  test("SC302: a batch of 11 then 1 numbers r-1's comments c1 to c12 in number order, and r-2 starts again at c1", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    await storage.runs.addRun(draft("r-2"));
    await storage.comments.add(
      "r-1",
      Array.from({ length: 11 }, (_, i) => wholeComment(`w${i}`)),
      BY,
    );
    await storage.comments.add("r-1", [wholeComment("last")], BY);
    await storage.comments.add("r-2", [wholeComment("other")], BY);
    expect((await storage.comments.list("r-1")).map((c) => c.id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `c${i + 1}`),
    );
    expect((await storage.comments.list("r-2")).map((c) => c.id)).toEqual(["c1"]);
  });

  test("SC303: four processes each adding ten batches of two and answering c1 ten times on one yok.db keep comments c1 to c81 and all 40 answers on c1", async () => {
    const home = freshHome();
    storage = openStorage(home);
    await seedRun(storage);
    await storage.comments.add("r-1", [wholeComment("first")], BY);
    const writer = (index: number) => `
      import { openStorage } from ${JSON.stringify(join(import.meta.dir, "storage.ts"))};
      const storage = openStorage(${JSON.stringify(home)});
      const draft = { artifactId: null, audience: "agent", kind: "global", text: "p${index}" };
      const by = { runState: "running" };
      for (let i = 0; i < 10; i++) {
        await storage.comments.add("r-1", [draft, draft], by);
        const answered = ${index % 2 === 0}
          ? await storage.comments.reply("r-1", "c1", { status: "answered", text: "p${index}" })
          : await storage.comments.addUserReply("r-1", "c1", "p${index}", by);
        if (!answered.ok) { console.error(answered.error); process.exit(1); }
      }
      await storage.close();
    `;
    const writers = [0, 1, 2, 3].map((index) =>
      Bun.spawn(["bun", "-e", writer(index)], { stdout: "pipe", stderr: "pipe" }),
    );
    const exits = await Promise.all(writers.map((writer) => writer.exited));
    const errors = await Promise.all(writers.map((writer) => new Response(writer.stderr).text()));

    expect({ exits, errors }).toEqual({ exits: [0, 0, 0, 0], errors: ["", "", "", ""] });
    const comments = await storage.comments.list("r-1");
    expect(new Set(comments.map((c) => c.id))).toEqual(
      new Set(Array.from({ length: 81 }, (_, i) => `c${i + 1}`)),
    );
    expect(comments.find((c) => c.id === "c1")?.thread).toHaveLength(41);
  }, 30_000);

  test("SC304: a delete with no words, a delete with words and a replace open their threads with what the person asked", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    const place = { ...ANCHOR, lines: [3, 3] as [number, number] };
    const added = await storage.comments.add(
      "r-1",
      [
        { artifactId: null, audience: "agent", kind: "delete", text: "", anchor: place },
        {
          artifactId: null,
          audience: "agent",
          kind: "delete",
          text: "It is stale.",
          anchor: place,
        },
        { artifactId: null, audience: "agent", kind: "replace", text: "twice", anchor: place },
      ],
      BY,
    );
    expect(added.map((c) => c.thread[0]?.text)).toEqual([
      "Delete this.",
      "Delete this. It is stale.",
      "Replace with “twice”",
    ]);
  });

  test("SC305: an agent reply makes c1 changed and a user follow-up keeps c2 sent, each growing its thread", async () => {
    storage = await seedCommented();
    const replied = await storage.comments.reply("r-1", "c1", { status: "changed", text: "fixed" });
    const followed = await storage.comments.addUserReply("r-1", "c2", "and also", BY);
    expect(replied.ok && [replied.value.status, replied.value.thread.at(-1)]).toEqual([
      "changed",
      expect.objectContaining({ by: "agent", text: "fixed" }),
    ]);
    expect(followed.ok && followed.value.status).toBe("sent");
    const [c1, c2] = await storage.comments.list("r-1");
    expect([c1?.status, c1?.thread.at(-1)?.by, c1?.thread.at(-1)?.text]).toEqual([
      "changed",
      "agent",
      "fixed",
    ]);
    expect([c2?.status, c2?.thread.map((t) => t.by)]).toEqual(["sent", ["user", "user"]]);
  });

  test("SC306: a reply or follow-up on unknown c9 fails with no comment c9 and changes nothing", async () => {
    storage = await seedCommented();
    const before = await storage.comments.list("r-1");
    const results = [
      await storage.comments.reply("r-1", "c9", { status: "answered", text: "x" }),
      await storage.comments.addUserReply("r-1", "c9", "x", BY),
    ];
    expect(results).toEqual([
      { ok: false, error: "no comment c9" },
      { ok: false, error: "no comment c9" },
    ]);
    expect(await storage.comments.list("r-1")).toEqual(before);
  });

  test("SC306: an agent reply to a comment for the team is refused and changes nothing", async () => {
    storage = await seedCommented();
    await storage.comments.add("r-1", [{ ...wholeComment("for people"), audience: "team" }], BY);
    const before = await storage.comments.list("r-1");

    const replied = await storage.comments.reply("r-1", "c3", { status: "answered", text: "x" });

    expect(replied).toEqual({ ok: false, error: "c3 is a comment for the team, not the agent" });
    expect(await storage.comments.list("r-1")).toEqual(before);
  });

  test("SC307: an agent reply of blank text is refused and c1 stays sent with one entry", async () => {
    storage = await seedCommented();
    const replied = await storage.comments.reply("r-1", "c1", { status: "answered", text: "  " });
    expect(replied).toEqual({ ok: false, error: "the reply has no text" });
    const [c1] = await storage.comments.list("r-1");
    expect([c1?.status, c1?.thread.length]).toEqual(["sent", 1]);
  });

  test("SC308: marking delivered stamps sent c1 and returns only it, leaving answered c2 without deliveredAt", async () => {
    storage = await seedCommented();
    await storage.comments.reply("r-1", "c2", { status: "answered", text: "ok" });
    const marked = await storage.comments.markDelivered("r-1", await storage.comments.list("r-1"));
    expect(marked.map((c) => c.id)).toEqual(["c1"]);
    const [c1, c2] = await storage.comments.list("r-1");
    expect([c1?.status, typeof c1?.deliveredAt]).toEqual(["delivered", "string"]);
    expect([c2?.status, c2?.deliveredAt]).toEqual(["answered", undefined]);
  });

  test("SC309: a follow-up posted after the batch was read keeps c2 sent when the typed batch is marked delivered", async () => {
    storage = await seedCommented();
    const typed = await storage.comments.list("r-1");
    await storage.comments.addUserReply("r-1", "c2", "one more thing", BY);
    await storage.comments.markDelivered("r-1", typed);
    expect((await storage.comments.list("r-1")).map((c) => c.status)).toEqual([
      "delivered",
      "sent",
    ]);
  });

  test("SC310: removing run r-1 takes its comments", async () => {
    storage = await seedCommented();
    await storage.runs.removeRun("r-1");
    expect(await storage.comments.list("r-1")).toEqual([]);
  });
});

describe("audits", () => {
  const PERIOD = { periodStart: AT, periodEnd: "2026-11-19T11:00:00.000Z" };
  const auditDraft = (runId: string) => ({
    runId,
    project: "repo",
    audit: "standard",
    forRun: "r-m",
    ...PERIOD,
  });
  const metricRow = (value: number) => ({
    repo: "",
    metric: "qa-cycles",
    workflow: "task",
    stage: "qa",
    value,
    status: "passed" as const,
    reason: null,
    details: null,
  });
  const seedAudits = async (): Promise<IStorage> => {
    const storage = memoryStorage();
    await seedRun(storage, "r-m", "measured");
    await storage.runs.addRun(draft("r-a1"));
    await storage.runs.addRun(draft("r-a2"));
    return storage;
  };

  test("SC3: a second audit of the same run and period replaces the first audit and its rows", async () => {
    const storage = await seedAudits();
    const first = await storage.audits.start(auditDraft("r-a1"));
    await storage.audits.saveMetrics(first.id, [metricRow(1), { ...metricRow(2), stage: "fix" }]);
    const second = await storage.audits.start(auditDraft("r-a2"));
    expect(await storage.audits.findByRun("r-a1")).toBeUndefined();
    expect(await storage.audits.listMetrics(first.id)).toEqual([]);
    expect(await storage.audits.findByRun("r-a2")).toMatchObject({
      id: second.id,
      status: "running",
    });
    expect(await storage.audits.listMetrics(second.id)).toEqual([]);
  });

  test("SC4: a metric saved twice for one repo, metric, workflow and stage keeps one row with the later value", async () => {
    const storage = await seedAudits();
    const started = await storage.audits.start(auditDraft("r-a1"));
    await storage.audits.saveMetrics(started.id, [metricRow(1)]);
    await storage.audits.saveMetrics(started.id, [metricRow(3)]);
    expect(await storage.audits.listMetrics(started.id)).toEqual([metricRow(3)]);
  });
});

describe("weekly audit fixes", () => {
  const WINDOW = { from: "2026-11-19T00:00:00.000Z", to: "2026-11-20T00:00:00.000Z" };
  const QUERY = {
    project: "repo",
    workflows: ["task"],
    metrics: ["duration", "review-misses"],
    ...WINDOW,
  };
  const row = (metric: string, stage: string, status: "failed" | "passed" | "skipped") => ({
    repo: "",
    metric,
    workflow: "task",
    stage,
    value: status === "failed" ? 99 : 1,
    status,
    reason: null,
    details: null,
  });
  const fixFor = (rows: string[], metric = "duration") => ({
    metric,
    repo: "yok",
    rows,
    kind: "skill" as const,
    state: "not clear" as const,
    details: {
      problem: "slow",
      proof: {
        rows: rows.map((id) => ({ id, why: "slow" })),
        runs: [],
        sessions: [],
        comments: [],
      },
      solution: null,
    },
  });

  // Seeds in-window rows, out-of-window rows and a weekly audit run; returns the storage's home.
  const seed = async (home: string) => {
    const storage = openStorage(home);
    await storage.projects.add("repo", PROJECT);
    for (const id of ["r-in", "r-out", "r-week"]) await storage.runs.addRun(draft(id));
    const perRun = (runId: string, periodEnd: string) => ({
      runId,
      project: "repo",
      audit: "standard",
      forRun: `for-${runId}`,
      periodStart: "2026-11-19T09:00:00.000Z",
      periodEnd,
    });
    const inside = await storage.audits.start(perRun("r-in", "2026-11-19T11:00:00.000Z"));
    const outside = await storage.audits.start(perRun("r-out", "2026-11-25T11:00:00.000Z"));
    await storage.audits.saveMetrics(inside.id, [
      row("duration", "qa", "failed"),
      row("duration", "design", "failed"),
      row("duration", "plan", "failed"),
      row("duration", "fix", "failed"),
      row("review-misses", "code-review", "failed"),
      row("duration", "implement", "passed"),
      row("duration", "git-commit", "skipped"),
      row("qa-cycles", "qa", "failed"),
      { ...row("duration", "qa", "failed"), workflow: "quick" },
    ]);
    await storage.audits.saveMetrics(outside.id, [row("duration", "qa", "failed")]);
    const weekly = await storage.audits.start({
      runId: "r-week",
      project: "repo",
      audit: "weekly",
      forRun: "",
      periodStart: WINDOW.from,
      periodEnd: WINDOW.to,
    });
    return { storage, inside, weekly };
  };

  test("SC9903: only in-window failed rows of the asked metrics and workflows are listed, and a rejected fix's row comes back while open and approved ones stay out", async () => {
    const home = freshHome();
    const { storage, weekly } = await seed(home);
    const rows = await storage.audits.listFailedRows(QUERY);
    expect(rows.map((each) => [each.metric, each.stage]).sort()).toEqual([
      ["duration", "design"],
      ["duration", "fix"],
      ["duration", "plan"],
      ["duration", "qa"],
      ["review-misses", "code-review"],
    ]);
    expect(rows.every((each) => each.run === "for-r-in")).toBe(true);
    const id = (stage: string) => rows.find((each) => each.stage === stage)?.id ?? "";

    await storage.audits.saveFixes(weekly.id, [
      fixFor([id("design")]),
      fixFor([id("plan")]),
      fixFor([id("fix")]),
    ]);
    const saved = await storage.audits.listFixes({ project: "repo" });
    expect(saved.map((fix) => [fix.rows, fix.decision])).toEqual(
      expect.arrayContaining([
        [[id("design")], "open"],
        [[id("plan")], "open"],
        [[id("fix")], "open"],
      ]),
    );
    const fixOf = (stage: string) => saved.find((fix) => fix.rows[0] === id(stage))?.id ?? "";
    const events = new Database(join(home, "yok.db"));
    const addEvent = (fixId: string, type: string, ts: string) =>
      events.run(
        "INSERT INTO audit_result_events (id, fix_id, type, who, ts, payload) VALUES (?, ?, ?, 'x', ?, '{}')",
        [`e-${fixId}-${ts}`, fixId, type, ts],
      );
    addEvent(fixOf("plan"), "rejected", "2026-11-19T12:00:00.000Z");
    addEvent(fixOf("fix"), "rejected", "2026-11-19T12:00:00.000Z");
    addEvent(fixOf("fix"), "accepted", "2026-11-19T13:00:00.000Z");
    events.close();

    const decisions = Object.fromEntries(
      (await storage.audits.listFixes({ project: "repo" })).map((fix) => [
        fix.rows[0],
        fix.decision,
      ]),
    );
    expect(decisions).toEqual({
      [id("design")]: "open",
      [id("plan")]: "rejected",
      [id("fix")]: "approved",
    });
    const left = await storage.audits.listFailedRows(QUERY);
    expect(left.map((each) => each.stage).sort()).toEqual(["code-review", "plan", "qa"]);

    await storage.audits.saveFixes(weekly.id, [fixFor([id("qa")])]);
    expect(await storage.audits.listFixes({ project: "repo" })).toHaveLength(3);
    await storage.close();
  });

  test("SC9912: one fix reads back as listFixes gives it with the full rows it explains, and an unknown id finds nothing", async () => {
    const { storage, weekly } = await seed(freshHome());
    const rows = await storage.audits.listFailedRows(QUERY);
    const explained = rows.filter((each) => ["qa", "design"].includes(each.stage));
    await storage.audits.saveFixes(weekly.id, [fixFor(explained.map((each) => each.id))]);
    const [listed] = await storage.audits.listFixes({ project: "repo" });
    const found = await storage.audits.findFix(listed?.id ?? "");
    expect(found?.fix).toEqual(listed);
    expect(found?.rows).toHaveLength(2);
    expect(found?.rows.map((each) => each.id).toSorted()).toEqual(
      explained.map((each) => each.id).toSorted(),
    );
    expect(found?.rows.find((each) => each.stage === "qa")).toEqual(
      explained.find((each) => each.stage === "qa"),
    );
    expect(found?.rows.every((each) => each.run === "for-r-in" && each.value === 99)).toBe(true);
    expect(await storage.audits.findFix("f-missing")).toBeUndefined();
    await storage.close();
  });

  test("SC9909: a second weekly start for the same period keeps the first run's fixes, and a per-run restart still replaces its audit", async () => {
    const { storage, weekly } = await seed(freshHome());
    await storage.runs.addRun(draft("r-week2"));
    const [failed] = await storage.audits.listFailedRows(QUERY);
    await storage.audits.saveFixes(weekly.id, [fixFor([failed?.id ?? ""])]);
    const again = await storage.audits.start({
      runId: "r-week2",
      project: "repo",
      audit: "weekly",
      forRun: "",
      periodStart: WINDOW.from,
      periodEnd: WINDOW.to,
    });
    expect(again.id).not.toBe(weekly.id);
    expect(await storage.audits.findByRun("r-in")).toBeDefined();
    expect(await storage.audits.listFixes({ project: "repo" })).toHaveLength(1);

    await storage.runs.addRun(draft("r-in2"));
    await storage.audits.start({
      runId: "r-in2",
      project: "repo",
      audit: "standard",
      forRun: "for-r-in",
      periodStart: "2026-11-19T09:00:00.000Z",
      periodEnd: "2026-11-19T11:00:00.000Z",
    });
    expect(await storage.audits.findByRun("r-in")).toBeUndefined();
    await storage.close();
  });

  test("a run audited again keeps the rows a fix explains, with their new values, and drops the rest", async () => {
    const { storage, weekly, inside } = await seed(freshHome());
    const rows = await storage.audits.listFailedRows(QUERY);
    const qa = rows.find((each) => each.stage === "qa")?.id ?? "";
    await storage.audits.saveFixes(weekly.id, [fixFor([qa])]);
    const [fix] = await storage.audits.listFixes({ project: "repo" });

    await storage.runs.addRun(draft("r-in2"));
    const again = await storage.audits.start({
      runId: "r-in2",
      project: "repo",
      audit: "standard",
      forRun: inside.forRun,
      periodStart: inside.periodStart,
      periodEnd: inside.periodEnd,
    });
    expect(await storage.audits.listMetrics(again.id)).toEqual([row("duration", "qa", "failed")]);
    await storage.audits.saveMetrics(again.id, [
      { ...row("duration", "qa", "failed"), value: 50 },
      row("duration", "design", "failed"),
    ]);

    const found = await storage.audits.findFix(fix?.id ?? "");
    expect(found?.fix.rows).toEqual([qa]);
    expect(found?.rows).toMatchObject([{ id: qa, value: 50, run: "for-r-in" }]);
    const left = await storage.audits.listFailedRows(QUERY);
    expect(left.map((each) => each.stage)).toEqual(["design"]);
    await storage.close();
  });

  test("SC9904: migration 0008 keeps triggers and fires, drops audit_results, allows audit-weekly, and deleting an audit run removes its fixes", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 8));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO triggers (id, project, kind, name, audit, workflows, created_at, updated_at) VALUES ('t-bbbbbbbb', 'repo', 'run-end', 'standard', 'standard', '[\"task\"]', ?, ?)",
      [AT, AT],
    );
    for (const { slot, forRun } of [
      { slot: "2026-11-19T10:00:00.000Z", forRun: "r-1" },
      { slot: "2026-11-18T10:00:00.000Z", forRun: "r-2" },
    ]) {
      before.run(
        "INSERT INTO trigger_fires (trigger_id, slot, status, run_name, for_run, at) VALUES ('t-bbbbbbbb', ?, 'started', 'a-run', ?, ?)",
        [slot, forRun, AT],
      );
    }
    before.close();

    const storage = openStorage(home);
    expect(await storage.triggers.find("repo", "standard")).toMatchObject({ kind: "run-end" });
    expect((await storage.triggers.readFires("t-bbbbbbbb", 20)).map((fire) => fire.slot)).toEqual([
      "2026-11-19T10:00:00.000Z",
      "2026-11-18T10:00:00.000Z",
    ]);
    expect(tablesIn(join(home, "yok.db"))).not.toContain("audit_results");
    await storage.close();

    const db = new Database(join(home, "yok.db"));
    db.run(
      "INSERT INTO triggers (id, project, kind, name, audit, workflows, cron, timezone, next_fire_at, created_at, updated_at) VALUES ('t-cccccccc', 'repo', 'audit-weekly', 'weekly', 'weekly', '[\"task\"]', '0 2 * * 6', 'UTC', ?, ?, ?)",
      [AT, AT, AT],
    );
    db.close();

    const second = freshHome();
    const { storage: seeded, weekly } = await seed(second);
    const [failed] = await seeded.audits.listFailedRows(QUERY);
    await seeded.audits.saveFixes(weekly.id, [fixFor([failed?.id ?? ""])]);
    const [fix] = await seeded.audits.listFixes({ project: "repo" });
    await seeded.close();
    const raw = new Database(join(second, "yok.db"));
    raw.run("PRAGMA foreign_keys = ON");
    raw.run(
      "INSERT INTO audit_result_events (id, fix_id, type, who, ts, payload) VALUES ('e-1', ?, 'accepted', 'x', ?, '{}')",
      [fix?.id ?? "", AT],
    );
    const count = (table: string) =>
      raw.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n;
    expect([count("audit_fixes"), count("audit_fix_rows"), count("audit_result_events")]).toEqual([
      1, 1, 1,
    ]);
    raw.run("DELETE FROM audit_runs WHERE id = ?", [weekly.id]);
    expect([count("audit_fixes"), count("audit_fix_rows"), count("audit_result_events")]).toEqual([
      0, 0, 0,
    ]);
    expect(count("audit_metrics")).toBeGreaterThan(0);
    raw.close();
  });
});

describe("artifact metadata", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  const PR_URL = "https://github.com/o/r/pull/7";
  const pr: NodeRun = {
    nodeRunId: "pr",
    nodeType: "agent",
    status: "completed",
    startedAt: AT,
    completedAt: AT,
    artifacts: [{ type: "pull-request", name: "app", url: PR_URL }],
  };
  const withPr = (runId: string, name: string, seq: number): State =>
    state(runId, name, { lastEventSeq: seq, nodeRuns: { pr } });
  const updated = (runId: string, seq: number, artifactId: string, metadata: JsonValue): Event => ({
    ...event(runId, seq),
    type: "artifact.updated",
    source: "viewer",
    payload: { artifactId, metadata },
  });

  // Run r1 whose first event stored its pull-request row.
  const seedPrRow = async (): Promise<string> => {
    storage = memoryStorage();
    await seedRun(storage, "r1", "one");
    await storage.runs.appendEvent("r1", {
      event: event("r1", 1),
      state: withPr("r1", "one", 1),
      expectedSeq: 0,
    });
    const [row] = await storage.artifacts.list("r1");
    if (row === undefined) throw new Error("no pull-request row");
    return row.id;
  };
  const metadataOf = async (runId = "r1") =>
    (await storage.artifacts.list(runId)).map((row) => row.metadata);

  test("an artifact.updated event is stored together with its metadata on the row it names, and a later one replaces the metadata whole", async () => {
    const id = await seedPrRow();
    expect(await metadataOf()).toEqual([null]);

    const first = await storage.runs.appendEvent("r1", {
      event: updated("r1", 2, id, { mergeBase: "a", head: "b" }),
      state: withPr("r1", "one", 2),
      expectedSeq: 1,
    });
    expect(first.kind).toBe("stored");
    expect(await metadataOf()).toEqual([{ mergeBase: "a", head: "b" }]);

    await storage.runs.appendEvent("r1", {
      event: updated("r1", 3, id, { head: "c" }),
      state: withPr("r1", "one", 3),
      expectedSeq: 2,
    });
    expect(await metadataOf()).toEqual([{ head: "c" }]);
    expect((await storage.runs.readEvents("r1")).map((e) => e.type)).toEqual([
      "custom.demo.ping",
      "artifact.updated",
      "artifact.updated",
    ]);
  });

  test("an artifact.updated event that names no row of its run, or another run's row, is refused whole: no event is stored and no row changes", async () => {
    const id = await seedPrRow();
    await storage.runs.addRun(draft("r2"));
    await storage.runs.initRun("r2", "two", state("r2", "two"));
    const append = (runId: string, name: string, seq: number, artifactId: string) =>
      storage.runs.appendEvent(runId, {
        event: updated(runId, seq, artifactId, { head: "b" }),
        state: state(runId, name, { lastEventSeq: seq }),
        expectedSeq: seq - 1,
      });

    await expect(append("r1", "one", 2, "a-missing")).rejects.toThrow("a-missing");
    await expect(append("r2", "two", 1, id)).rejects.toThrow(id);

    expect((await storage.runs.readEvents("r1")).map((e) => e.seq)).toEqual([1]);
    expect(await storage.runs.readEvents("r2")).toEqual([]);
    expect((await storage.runs.readState("r1"))?.lastEventSeq).toBe(1);
    expect(await metadataOf()).toEqual([null]);
  });

  test("a later event whose state lists the same artifact again leaves the row and its metadata as they were", async () => {
    const id = await seedPrRow();
    await storage.runs.appendEvent("r1", {
      event: updated("r1", 2, id, { mergeBase: "a", head: "b" }),
      state: withPr("r1", "one", 2),
      expectedSeq: 1,
    });
    const before = await storage.artifacts.list("r1");

    await storage.runs.appendEvent("r1", {
      event: event("r1", 3),
      state: withPr("r1", "one", 3),
      expectedSeq: 2,
    });

    expect(await storage.artifacts.list("r1")).toEqual(before);
    expect(await metadataOf()).toEqual([{ mergeBase: "a", head: "b" }]);
  });

  test("migration 0004 adds metadata as null to every artifacts row and keeps the comments on them", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 4));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 0, ?, ?)",
      [JSON.stringify(state("r1", "one")), AT, AT],
    );
    before.run(
      "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, url, created_at) VALUES ('a0000000000000001', 'r1', 'pr', 'pull-request', 'app', NULL, ?, ?)",
      [PR_URL, AT],
    );
    before.run(
      "INSERT INTO comments (run_id, id, artifact_id, audience, kind, text, status, thread, created_at, updated_at) VALUES ('r1', 'c1', 'a0000000000000001', 'agent', 'global', 'Why?', 'sent', ?, ?, ?)",
      [JSON.stringify([{ by: "user", text: "Why?", at: AT }]), AT, AT],
    );
    before.close();

    storage = openStorage(home);

    expect(await storage.artifacts.list("r1")).toEqual([
      expect.objectContaining({ id: "a0000000000000001", url: PR_URL, metadata: null }),
    ]);
    expect((await storage.comments.list("r1")).map((c) => [c.id, c.artifactId])).toEqual([
      ["c1", "a0000000000000001"],
    ]);
  });
});

describe("comment places", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  test("SC9405: migration 0003 keeps every comment, each on its file's newest artifacts row, gives every row an id, and keeps old events", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 3));
    const T1 = "2026-11-19T10:00:00.000Z";
    const T2 = "2026-11-19T11:00:00.000Z";
    const n1: NodeRun = {
      nodeRunId: "n1",
      nodeType: "agent",
      status: "completed",
      startedAt: T1,
      completedAt: T1,
      artifacts: [{ type: "design", name: "design", path: "artifacts/design.md" }],
    };
    const runState = state("r1", "one", { lastEventSeq: 2, nodeRuns: { n1 } });
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [T1, T1],
    );
    before.run(
      "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 2, ?, ?)",
      [JSON.stringify(runState), T1, T1],
    );
    const artifact = (
      row: Readonly<{ node: string; type: string; path?: string; url?: string; at: string }>,
    ) =>
      before.run(
        "INSERT INTO artifacts (run_id, node_run_id, type, name, path, url, created_at) VALUES ('r1', ?, ?, ?, ?, ?, ?)",
        [row.node, row.type, row.type, row.path ?? null, row.url ?? null, row.at],
      );
    artifact({ node: "n1", type: "design", path: "artifacts/design.md", at: T1 });
    artifact({ node: "n2", type: "design", path: "artifacts/design.md", at: T2 });
    artifact({ node: "n1", type: "plan", path: "artifacts/plan.md", at: T1 });
    artifact({ node: "n3", type: "plan", path: "artifacts/plan.md", at: T1 });
    artifact({ node: "pr", type: "pull-request", url: "https://github.com/o/r/pull/7", at: T2 });
    const anchor = { quote: "q", before: "b", after: "a", lines: [2, 3] };
    const comment = (id: string, file: string, status: string) =>
      before.run(
        "INSERT INTO comments (run_id, id, file, kind, text, status, delivered_at, anchor, thread, created_at, updated_at) VALUES ('r1', ?, ?, 'comment', ?, ?, NULL, ?, ?, ?, ?)",
        [
          id,
          file,
          `words ${id}`,
          status,
          JSON.stringify(anchor),
          JSON.stringify([{ by: "user", text: `words ${id}`, at: T1 }]),
          T1,
          T1,
        ],
      );
    comment("c1", "artifacts/design.md", "sent");
    comment("c2", "artifacts/plan.md", "answered");
    comment("c3", "artifacts/phases/phase-1.md", "sent");
    comment("c4", "artifacts/phases/phase-1.md", "delivered");
    const oldEvent = (seq: number, id: string) =>
      before.run(
        "INSERT INTO events (run_id, seq, id, ts, type, source, schema_version, payload) VALUES ('r1', ?, ?, ?, 'artifact.comment.added', 'viewer', 1, ?)",
        [
          seq,
          `e${seq}`,
          T1,
          JSON.stringify({
            comments: [{ id, file: "artifacts/design.md", kind: "global", text: "x" }],
          }),
        ],
      );
    oldEvent(1, "c1");
    oldEvent(2, "c2");
    before.close();

    storage = openStorage(home);
    const comments = await storage.comments.list("r1");
    expect(
      comments.map(({ id, kind, text, status, anchor, thread, createdAt }) => ({
        id,
        kind,
        text,
        status,
        anchor,
        thread,
        createdAt,
      })),
    ).toEqual(
      (
        [
          ["c1", "sent"],
          ["c2", "answered"],
          ["c3", "sent"],
          ["c4", "delivered"],
        ] as const
      ).map(([id, status]) => ({
        id,
        kind: "comment" as const,
        text: `words ${id}`,
        status,
        anchor: { ...anchor, lines: [2, 3] as [number, number] },
        thread: [{ by: "user", text: `words ${id}`, at: T1 }],
        createdAt: T1,
      })),
    );
    const rows = await storage.artifacts.list("r1");
    const findRow = (node: string, path: string) =>
      rows.find((r) => r.nodeRunId === node && r.path === path)?.id;
    const [c1, c2, c3, c4] = comments;
    expect(c1?.artifactId).toBe(findRow("n2", "artifacts/design.md"));
    expect(c2?.artifactId).toBe(findRow("n3", "artifacts/plan.md"));
    expect(comments.map((c) => c.file)).toEqual([
      "artifacts/design.md",
      "artifacts/plan.md",
      "artifacts/phases/phase-1.md",
      "artifacts/phases/phase-1.md",
    ]);
    const made = rows.filter((r) => r.path === "artifacts/phases/phase-1.md");
    expect(made).toEqual([
      expect.objectContaining({ nodeRunId: null, type: null, name: null, url: null }),
    ]);
    expect([c3?.artifactId, c4?.artifactId]).toEqual([made[0]?.id, made[0]?.id]);
    expect(comments.every((c) => c.audience === "agent" && c.userId === undefined)).toBe(true);
    expect(rows.every((r) => /^a[0-9a-f]{16}$/.test(r.id))).toBe(true);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect((await storage.runs.readEvents("r1")).map((e) => e.id)).toEqual(["e1", "e2"]);

    await storage.runs.appendEvent("r1", {
      event: event("r1", 3),
      state: { ...runState, lastEventSeq: 3 },
      expectedSeq: 2,
    });
    const n1Design = (await storage.artifacts.list("r1")).filter(
      (r) => r.nodeRunId === "n1" && r.path === "artifacts/design.md",
    );
    expect(n1Design).toHaveLength(1);
  });

  test("SC9406: comments on an artifact, the pull request and the whole run read back with their place, audience and writer", async () => {
    storage = memoryStorage();
    await seedRun(storage, "r1", "one");
    const pr: NodeRun = {
      nodeRunId: "pr",
      nodeType: "agent",
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      artifacts: [{ type: "pull-request", name: "app", url: "https://github.com/o/r/pull/7" }],
    };
    await storage.runs.appendEvent("r1", {
      event: event("r1", 1),
      state: state("r1", "one", { lastEventSeq: 1, nodeRuns: { pr } }),
      expectedSeq: 0,
    });
    const notes = await storage.artifacts.ensureForPath("r1", "artifacts/notes.md");
    expect(await storage.artifacts.ensureForPath("r1", "artifacts/notes.md")).toEqual(notes);
    expect(notes).toEqual(expect.objectContaining({ nodeRunId: null, type: null, name: null }));
    const prRow = (await storage.artifacts.list("r1")).find((r) => r.type === "pull-request");

    await storage.comments.add(
      "r1",
      [
        { artifactId: notes.id, audience: "agent", kind: "global", text: "on notes" },
        { artifactId: prRow?.id ?? null, audience: "agent", kind: "global", text: "on the PR" },
        { artifactId: null, audience: "agent", kind: "global", text: "on the run" },
      ],
      { userId: "u_1", runState: "running" },
    );
    const replied = await storage.comments.addUserReply("r1", "c1", "more", {
      runState: "finished",
    });

    const listed = await storage.comments.list("r1");
    expect(listed.map((c) => [c.file, c.artifactId])).toEqual([
      ["artifacts/notes.md", notes.id],
      ["https://github.com/o/r/pull/7", prRow?.id ?? null],
      ["", null],
    ]);
    expect(listed.map((c) => [c.userId, c.thread[0]?.runState, c.thread[0]?.userId])).toEqual([
      ["u_1", "running", "u_1"],
      ["u_1", "running", "u_1"],
      ["u_1", "running", "u_1"],
    ]);
    expect(listed[0]?.thread[1]).toEqual({
      by: "user",
      text: "more",
      at: expect.any(String),
      runState: "finished",
    });
    expect(replied.ok && replied.value.status).toBe("sent");
  });
});

describe("run-end triggers migration", () => {
  const TRIGGER_COLUMNS =
    "id, project, name, workflow, config, cron, timezone, next_fire_at, created_at, updated_at";

  // The columns and indexes of the two trigger tables, as SQLite reports them.
  const describeTriggerTables = (path: string) => {
    const db = new Database(path, { readonly: true });
    try {
      return ["triggers", "trigger_fires"].map((table) => ({
        columns: db.query(`PRAGMA table_info(${table})`).all(),
        indexes: db.query(`PRAGMA index_list(${table})`).all(),
      }));
    } finally {
      db.close();
    }
  };

  test("SC9719: migration 0006 keeps every cron trigger, and its fires in their written order", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 6));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('web', '/abs/web', 'cli', ?, ?)",
      [AT, AT],
    );
    const trigger = (id: string, name: string, cron: string) =>
      before.run(
        `INSERT INTO triggers (${TRIGGER_COLUMNS}) VALUES (?, 'web', ?, ?, NULL, ?, 'Asia/Kolkata', '2026-11-20T03:30:00.000Z', ?, ?)`,
        [id, name, `/abs/web/${name}.yaml`, cron, AT, AT],
      );
    trigger("t-aaaaaaaa", "daily", "0 9 * * *");
    trigger("t-bbbbbbbb", "weekly", "0 9 * * 1");
    // written out of time order, so only rowid order reads them back as written
    const fires: readonly (readonly [string, string, string | null])[] = [
      ["2026-11-19T03:30:00.000Z", "started", null],
      ["2026-11-17T03:30:00.000Z", "skipped", "missed: slept through the slots up to x"],
      ["2026-11-18T03:30:00.000Z", "failed", "boom"],
    ];
    for (const [slot, status, reason] of fires) {
      before.run(
        "INSERT INTO trigger_fires (trigger_id, slot, status, reason, run_id, run_name, at) VALUES ('t-aaaaaaaa', ?, ?, ?, NULL, 'gone-run', ?)",
        [slot, status, reason, AT],
      );
    }
    before.close();

    const storage = openStorage(home);

    expect(readPragma(join(home, "yok.db"), "user_version")).toBe(10);
    expect(await storage.triggers.find("web", "daily")).toEqual({
      id: "t-aaaaaaaa",
      kind: "cron",
      project: "web",
      name: "daily",
      workflow: "/abs/web/daily.yaml",
      config: null,
      cron: "0 9 * * *",
      timezone: "Asia/Kolkata",
      nextFireAt: "2026-11-20T03:30:00.000Z",
      createdAt: AT,
    });
    expect(await storage.triggers.find("web", "weekly")).toMatchObject({
      kind: "cron",
      cron: "0 9 * * 1",
    });
    expect(await storage.triggers.readFires("t-aaaaaaaa", 20)).toEqual([
      {
        triggerId: "t-aaaaaaaa",
        slot: "2026-11-19T03:30:00.000Z",
        status: "started",
        runName: "gone-run",
        at: AT,
      },
      {
        triggerId: "t-aaaaaaaa",
        slot: "2026-11-17T03:30:00.000Z",
        status: "skipped",
        reason: "missed: slept through the slots up to x",
        runName: "gone-run",
        at: AT,
      },
      {
        triggerId: "t-aaaaaaaa",
        slot: "2026-11-18T03:30:00.000Z",
        status: "failed",
        reason: "boom",
        runName: "gone-run",
        at: AT,
      },
    ]);
    await storage.close();
  });

  test("SC9719: a fresh yok.db and one migrated from schema 6 have the same trigger tables", async () => {
    const fresh = freshHome();
    await openStorage(fresh).close();
    const migrated = freshHome();
    mkdirSync(migrated, { recursive: true });
    openDatabase(join(migrated, "yok.db"), MIGRATIONS.slice(0, 6)).close();
    await openStorage(migrated).close();

    expect(readPragma(join(migrated, "yok.db"), "user_version")).toBe(10);
    expect(describeTriggerTables(join(migrated, "yok.db"))).toEqual(
      describeTriggerTables(join(fresh, "yok.db")),
    );
  });

  test("SC9834: migration 0007 keeps every trigger and fire, and a fresh and a migrated yok.db match", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 7));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('web', '/abs/web', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO triggers (id, project, kind, name, workflow, cron, timezone, next_fire_at, created_at, updated_at) VALUES ('t-aaaaaaaa', 'web', 'cron', 'daily', '/abs/web/daily.yaml', '0 9 * * *', 'UTC', '2026-11-20T09:00:00.000Z', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO triggers (id, project, kind, name, audit, workflows, created_at, updated_at) VALUES ('t-bbbbbbbb', 'web', 'run-end', 'standard', 'standard', '[\"task\"]', ?, ?)",
      [AT, AT],
    );
    const insertFire = (id: string, slot: string, forRun: string | null) =>
      before.run(
        "INSERT INTO trigger_fires (trigger_id, slot, status, run_name, for_run, at) VALUES (?, ?, 'started', 'a-run', ?, ?)",
        [id, slot, forRun, AT],
      );
    // out of time order, so only rowid order reads them back as written
    insertFire("t-aaaaaaaa", "2026-11-19T09:00:00.000Z", null);
    insertFire("t-aaaaaaaa", "2026-11-18T09:00:00.000Z", null);
    insertFire("t-bbbbbbbb", "2026-11-19T10:00:00.000Z", "r-1");
    before.close();

    const storage = openStorage(home);

    expect(readPragma(join(home, "yok.db"), "user_version")).toBe(10);
    expect(await storage.triggers.find("web", "daily")).toMatchObject({
      kind: "cron",
      cron: "0 9 * * *",
    });
    expect(await storage.triggers.find("web", "standard")).toMatchObject({
      kind: "run-end",
      workflows: ["task"],
    });
    expect((await storage.triggers.readFires("t-aaaaaaaa", 20)).map((fire) => fire.slot)).toEqual([
      "2026-11-19T09:00:00.000Z",
      "2026-11-18T09:00:00.000Z",
    ]);
    expect(await storage.triggers.readFires("t-bbbbbbbb", 20)).toEqual([
      {
        triggerId: "t-bbbbbbbb",
        slot: "2026-11-19T10:00:00.000Z",
        status: "started",
        runName: "a-run",
        forRun: "r-1",
        at: AT,
      },
    ]);
    expect(await storage.projects.remove("web")).toBe(true);
    expect(await storage.triggers.list()).toEqual([]);
    expect(await storage.triggers.readFires("t-aaaaaaaa", 20)).toEqual([]);
    await storage.close();

    const fresh = freshHome();
    await openStorage(fresh).close();
    expect(describeTriggerTables(join(home, "yok.db"))).toEqual(
      describeTriggerTables(join(fresh, "yok.db")),
    );
  });
});

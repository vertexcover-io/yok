import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Comment } from "./comments.ts";
import type { Blocker, Event, JsonValue, NodeRun, Result, State } from "./contracts.ts";
import { MIGRATIONS, openDatabase } from "./db.ts";
import type { Project, RunDraft } from "./registry.ts";
import type { CommentAuthor, IStorage, StoredDraft } from "./repositories.ts";
import { appendRunEvent } from "./state.ts";
import { memoryStorage, openStorage } from "./storage.ts";

const TABLES = [
  "api_tokens",
  "artifacts",
  "audit_metrics",
  "audit_result_events",
  "audit_results",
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
    expect(readPragma(db, "user_version")).toBe(12);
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
    expect(readPragma(join(home, "yok.db"), "user_version")).toBe(12);
    expect(await second.users.list()).toEqual([saved]);
    await second.close();
  });

  test("SC110: a yok.db at user_version 13 is refused as written by a newer yok and left at 13", async () => {
    const home = freshHome();
    await openStorage(home).close();
    const path = join(home, "yok.db");
    const raw = new Database(path);
    raw.run("PRAGMA user_version = 13");
    raw.close();
    expect(() => openStorage(home)).toThrow(
      "yok.db was written by a newer yok (schema 13); update yok",
    );
    expect(readPragma(path, "user_version")).toBe(13);
  });

  test("SC111: four processes opening one fresh home at once all exit 0 and leave it migrated once", async () => {
    const home = freshHome();
    const code = `const { openStorage } = await import(${JSON.stringify(STORAGE_TS)}); await openStorage(${JSON.stringify(home)}).close();`;
    const procs = [1, 2, 3, 4].map(() => runBun(code));
    const exits = await Promise.all(procs.map((proc) => proc.exited));
    const errors = await Promise.all(procs.map((proc) => new Response(proc.stderr).text()));
    expect({ exits, errors }).toEqual({ exits: [0, 0, 0, 0], errors: ["", "", "", ""] });
    const path = join(home, "yok.db");
    expect(readPragma(path, "user_version")).toBe(12);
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
  blockers: [],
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

  test("SC206: a run reads back with its project's folder as cwd, and source, user, policies, permissionMode, systemPrompt and mcpServers stay absent", async () => {
    storage = memoryStorage();
    await storage.projects.add("repo", PROJECT);
    await storage.runs.addRun(draft("r-1"));
    const found = await storage.runs.findRun("r-1");
    expect(found).toEqual({ ...draft("r-1"), cwd: "/abs/repo" });
    expect(found !== undefined && "source" in found).toBe(false);
    expect(found !== undefined && "user" in found).toBe(false);
    expect(found !== undefined && "policies" in found).toBe(false);
    expect(found !== undefined && "permissionMode" in found).toBe(false);
    expect(found !== undefined && "systemPrompt" in found).toBe(false);
    expect(found !== undefined && "mcpServers" in found).toBe(false);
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

  test("SC9721: a session's inbox path is stored with it, and a new one replaces the old in place", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    const s1 = { agent: "claude", sessionId: "s1" } as const;
    const later = { agent: "claude", sessionId: "s2" } as const;
    const cases = [
      ["a first path is stored", { ...s1, inbox: "/tmp/a.sock" }, "/tmp/a.sock"],
      ["a new path replaces it", { ...s1, inbox: "/tmp/b.sock" }, "/tmp/b.sock"],
      ["a link without a path keeps it", s1, "/tmp/b.sock"],
    ] as const;
    for (const [name, session, inbox] of cases) {
      await storage.runs.linkSession("r-1", session);
      await storage.runs.linkSession("r-1", later);
      expect((await storage.runs.findRun("r-1"))?.sessions, name).toEqual([
        { ...s1, inbox },
        later,
      ]);
    }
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

  test("setting r-1's terminal to t1 answers true and stores it; setting it on removed r-1 answers false and stores nothing", async () => {
    storage = memoryStorage();
    await seedRun(storage);
    expect(await storage.runs.setTerminal("r-1", "t1")).toBe(true);
    expect((await storage.runs.findRun("r-1"))?.terminal).toBe("t1");
    await storage.runs.removeRun("r-1");
    expect(await storage.runs.setTerminal("r-1", "t2")).toBe(false);
    expect(await storage.runs.findRun("r-1")).toBeUndefined();
  });

  test("SC5: a run with tiers, policies, permission mode, system prompt, MCP servers, source and user, in a project with a git address, reads back as saved", async () => {
    storage = memoryStorage();
    const project = { ...PROJECT, git: "https://github.com/acme/repo.git" };
    await storage.projects.add("repo", project);
    const [user] = await storage.users.saveGitHubUser(RITESH);
    const full = draft("r-1", {
      tiers: { default: "deep", models: { deep: { model: "opus-x", effort: "high" } } },
      policies: {
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli" },
      },
      permissionMode: "acceptEdits",
      systemPrompt: { mode: "replace", text: 'Answer "politely".\nThen stop.\n' },
      mcpServers: {
        linear: { url: "https://mcp.linear.app/mcp", tokenEnv: "LINEAR_TOKEN" },
        mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] },
      },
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
      artifacts: [{ type: "plan", path: "artifacts/plan.md" }],
    };
    await storage.runs.appendEvent("r-1", {
      event: event("r-1", 1),
      state: state("r-1", "feat-x", { lastEventSeq: 1, nodeRuns: { make } }),
      expectedSeq: 0,
    });
    const saved = await storage.triggers.save({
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
    const make = nodeRun("make", [{ type: "plan", path: "artifacts/plan.md" }], {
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
        { node_run_id: "make", type: "plan", name: null, path: "artifacts/plan.md", url: null },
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
    const plan = nodeRun("plan", [{ type: "plan", path: "artifacts/plan.md" }]);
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
        name: null,
        title: null,
        path: "artifacts/plan.md",
        url: null,
        metadata: null,
        internal: false,
        status: "final",
        createdAt: "2026-11-19T10:00:00.000Z",
      },
      {
        id: expect.stringMatching(/^a[0-9a-f]{16}$/),
        runId: "r1",
        nodeRunId: "pr",
        type: "pull-request",
        name: "app",
        title: null,
        path: null,
        url: "https://github.com/o/r/pull/7",
        metadata: { repo: "o/r" },
        internal: false,
        status: "final",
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

  test("SC310: a state stored by an older yok with one blocker reads back with it as the only entry of blockers, and one with neither field reads with an empty list", async () => {
    storage = memoryStorage();
    await storage.projects.add("repo", PROJECT);
    const question: Blocker = {
      reason: "question",
      node: "design",
      since: AT,
      details: { questions: [{ question: "Ship it?", options: ["Yes", "No"] }] },
    };
    const { blockers: _, ...withNeither } = state("r-2", "plain");
    const stored = [
      [
        "r-1",
        "asked",
        { ...withNeither, runId: "r-1", runName: "asked", status: "blocked", blocker: question },
      ],
      ["r-2", "plain", withNeither],
    ] as const;
    for (const [id, name, old] of stored) {
      await storage.runs.addRun(draft(id));
      // The old shape is not a State; the column takes the JSON as it is.
      await storage.runs.initRun(id, name, old as unknown as State);
    }

    const blocked = await storage.runs.readState("r-1");
    expect(blocked?.blockers).toEqual([question]);
    expect(blocked).not.toHaveProperty("blocker");
    expect((await storage.runs.readState("r-2"))?.blockers).toEqual([]);
  });

  test("SC310: a state stored by yok v0.0.10 to v0.0.22 with a step waiting for approval reads back with an approval blocker per waiting step, nested ones too, and an ended run keeps none", async () => {
    storage = memoryStorage();
    await storage.projects.add("repo", PROJECT);
    const ASKED = "2026-11-19T10:05:00.000Z";
    const waiting = (nodeRunId: string, file: string) => ({
      nodeRunId,
      nodeType: "agent",
      status: "running",
      startedAt: ASKED,
      completedAt: null,
      artifacts: [],
      awaitingApproval: file,
    });
    const question: Blocker = {
      reason: "question",
      node: "design",
      since: AT,
      details: { questions: [{ question: "Ship it?", options: ["Yes", "No"] }] },
    };
    const loop = {
      ...waiting("nr-fix", "unused"),
      nodeType: "loop",
      nodes: { plan: waiting("nr-plan", "artifacts/plan.md") },
    };
    const { awaitingApproval: _, ...loopFields } = loop;
    const { blockers: __, ...old } = state("r-0", "old");
    const stored = [
      ["r-1", { ...old, nodeRuns: { design: waiting("nr-design", "artifacts/design.md") } }],
      ["r-2", { ...old, nodeRuns: { fix: loopFields } }],
      [
        "r-3",
        {
          ...old,
          status: "blocked",
          blocker: question,
          nodeRuns: { design: waiting("nr-design", "artifacts/design.md") },
        },
      ],
      [
        "r-4",
        {
          ...old,
          status: "completed",
          completedAt: ASKED,
          nodeRuns: {
            design: { ...waiting("nr-design", "artifacts/design.md"), status: "completed" },
          },
        },
      ],
    ] as const;
    for (const [id, raw] of stored) {
      await storage.runs.addRun(draft(id));
      // The old shape is not a State; the column takes the JSON as it is.
      await storage.runs.initRun(id, id, { ...raw, runId: id, runName: id } as unknown as State);
    }
    const approval = (node: string, nodeRunId: string, file: string): Blocker => ({
      reason: "approval",
      node,
      since: ASKED,
      details: { nodeRunId, file },
    });

    const design = await storage.runs.readState("r-1");
    expect([design?.status, design?.blockers]).toEqual([
      "blocked",
      [approval("design", "nr-design", "artifacts/design.md")],
    ]);
    expect(design?.nodeRuns.design).not.toHaveProperty("awaitingApproval");
    const nested = await storage.runs.readState("r-2");
    expect([nested?.status, nested?.blockers]).toEqual([
      "blocked",
      [approval("fix.plan", "nr-plan", "artifacts/plan.md")],
    ]);
    expect(nested?.nodeRuns.fix?.nodes?.plan).not.toHaveProperty("awaitingApproval");
    expect((await storage.runs.readState("r-3"))?.blockers).toEqual([
      approval("design", "nr-design", "artifacts/design.md"),
      question,
    ]);
    const ended = await storage.runs.readState("r-4");
    expect([ended?.status, ended?.blockers]).toEqual(["completed", []]);
    expect(ended?.nodeRuns.design).not.toHaveProperty("awaitingApproval");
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

  describe("SC9717: resolving is stored, reopening clears it, and a person's reply reopens", () => {
    // agent comment c1, delivered, and team comment c2
    const seedResolvable = async (): Promise<IStorage> => {
      const seeded = memoryStorage();
      await seedRun(seeded);
      await seeded.comments.add(
        "r-1",
        [wholeComment("ask"), { ...wholeComment("note"), audience: "team" }],
        BY,
      );
      const [c1] = await seeded.comments.list("r-1");
      await seeded.comments.markDelivered("r-1", c1 === undefined ? [] : [c1]);
      return seeded;
    };
    const unwrap = (result: Result<Comment>): Comment => {
      if (!result.ok) throw new Error(result.error);
      return result.value;
    };

    test("O36: resolving delivered c1 stamps resolvedAt, leaves it delivered, and list reads the same time back", async () => {
      storage = await seedResolvable();

      const resolved = unwrap(await storage.comments.setResolved("r-1", "c1", true));

      expect([resolved.status, typeof resolved.resolvedAt]).toEqual(["delivered", "string"]);
      const [c1] = await storage.comments.list("r-1");
      expect(c1).toEqual(resolved);
    });

    test("O37: reopening c1 clears resolvedAt, and resolving unknown c9 fails with no comment c9", async () => {
      storage = await seedResolvable();
      await storage.comments.setResolved("r-1", "c1", true);

      const reopened = unwrap(await storage.comments.setResolved("r-1", "c1", false));

      expect("resolvedAt" in reopened).toBe(false);
      expect((await storage.comments.list("r-1"))[0]).toEqual(reopened);
      expect(await storage.comments.setResolved("r-1", "c9", true)).toEqual({
        ok: false,
        error: "no comment c9",
      });
    });

    test("O38: a person's reply reopens resolved c2 as sent; the agent's reply keeps resolved c1 resolved", async () => {
      storage = await seedResolvable();
      await storage.comments.setResolved("r-1", "c1", true);
      await storage.comments.setResolved("r-1", "c2", true);

      const followed = unwrap(await storage.comments.addUserReply("r-1", "c2", "one more", BY));
      const answered = unwrap(
        await storage.comments.reply("r-1", "c1", { status: "answered", text: "done" }),
      );

      expect(["resolvedAt" in followed, followed.status]).toEqual([false, "sent"]);
      expect([typeof answered.resolvedAt, answered.status]).toEqual(["string", "answered"]);
      const [c1, c2] = await storage.comments.list("r-1");
      expect([c1, c2]).toEqual([answered, followed]);
    });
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
    expect(await metadataOf()).toEqual([{ repo: "o/r" }]);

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
    expect(await metadataOf()).toEqual([{ repo: "o/r" }]);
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

  test("SC9718: a yok.db from before 0005 migrates to version 9 and reads back both comments unchanged, neither resolved", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const path = join(home, "yok.db");
    const before = openDatabase(path, MIGRATIONS.slice(0, 5));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 0, ?, ?)",
      [JSON.stringify(state("r1", "one")), AT, AT],
    );
    const insert = (id: string, audience: string, status: string) =>
      before.run(
        "INSERT INTO comments (run_id, id, artifact_id, audience, kind, text, status, thread, created_at, updated_at) VALUES ('r1', ?, NULL, ?, 'global', ?, ?, ?, ?, ?)",
        [
          id,
          audience,
          `words ${id}`,
          status,
          JSON.stringify([{ by: "user", text: `words ${id}`, at: AT }]),
          AT,
          AT,
        ],
      );
    insert("c1", "agent", "delivered");
    insert("c2", "team", "sent");
    before.close();

    storage = openStorage(home);

    expect(readPragma(path, "user_version")).toBe(12);
    expect(await storage.comments.list("r1")).toEqual(
      ["c1", "c2"].map((id) => ({
        id,
        artifactId: null,
        file: "",
        audience: id === "c1" ? "agent" : "team",
        kind: "global",
        text: `words ${id}`,
        status: id === "c1" ? "delivered" : "sent",
        createdAt: AT,
        thread: [{ by: "user", text: `words ${id}`, at: AT }],
      })),
    );
  });
});

describe("draft artifacts", () => {
  let storage: IStorage;
  afterEach(async () => {
    await storage.close();
  });

  const run = { id: "r1", cwd: "/abs/repo", name: "one" };
  const append = async (
    type: string,
    nodeRunId: string,
    payload: Readonly<Record<string, JsonValue>>,
  ): Promise<void> => {
    const nodeId = nodeRunId.replace(/-\d+$/, "");
    const input = { type, source: "workflow", nodeId, nodeRunId, payload };
    const stored = await appendRunEvent(storage, run, input);
    if (!stored.ok) throw new Error(stored.error);
  };
  const start = (nodeRunId: string, parents: readonly string[] = []) =>
    append("workflow.node.started", nodeRunId, { nodeType: "agent", ...placeIn(parents) });
  const register = (
    nodeRunId: string,
    ...artifacts: readonly Readonly<Record<string, JsonValue>>[]
  ) => append("artifact.registered", nodeRunId, { artifacts: [...artifacts] });
  const complete = (
    nodeRunId: string,
    artifacts: readonly Readonly<Record<string, JsonValue>>[],
    parents: readonly string[] = [],
  ) =>
    append("workflow.node.completed", nodeRunId, {
      nodeType: "agent",
      attempts: 1,
      artifacts: [...artifacts],
      ...placeIn(parents),
    });
  const placeIn = (parents: readonly string[]) =>
    parents.length === 0 ? {} : { parents: [...parents] };
  const list = async () =>
    (await storage.artifacts.list("r1")).map((row) => [
      row.nodeRunId,
      row.type,
      row.title,
      row.path ?? row.url,
      row.status,
    ]);
  const open = async () => {
    storage = memoryStorage();
    await seedRun(storage, "r1", "one");
  };
  const DESIGN = { type: "design", path: "artifacts/design.md" };
  const SHOTS = { type: "screenshots", path: "artifacts/shots/*", title: "Screenshots" };

  test("one artifact.registered adds a draft row for each entry, a file's with no title, and the same paths again add none", async () => {
    await open();
    await start("design-1");
    await register("design-1", { ...DESIGN, internal: true }, SHOTS);
    const rows = await storage.artifacts.list("r1");
    await register("design-1", { ...DESIGN, type: "other" });
    await register("design-1", SHOTS);

    expect(await list()).toEqual([
      ["design-1", "design", null, "artifacts/design.md", "draft"],
      ["design-1", "screenshots", "Screenshots", "artifacts/shots/*", "draft"],
    ]);
    expect(rows.map((row) => row.internal)).toEqual([true, false]);
    expect(await storage.artifacts.list("r1")).toEqual(rows);
  });

  test("a completed node makes the draft of each file it hands over final under done's type and title, keeps the row and its comment, and makes its groups final", async () => {
    await open();
    await start("design-1");
    await register("design-1", DESIGN, SHOTS, { type: "log", path: "artifacts/log.txt" });
    const draft = await storage.artifacts.ensureForPath("r1", DESIGN.path);
    await storage.comments.add(
      "r1",
      [{ artifactId: draft.id, audience: "agent", kind: "global", text: "Why two buttons?" }],
      { userId: "u_1", runState: "running" },
    );

    await complete("design-1", [
      { type: "spec", title: "Checkout", path: DESIGN.path },
      { type: "notes", path: "artifacts/notes.md" },
      { type: "pull-request", name: "app", url: "https://github.com/o/r/pull/7" },
    ]);

    expect(await list()).toEqual([
      ["design-1", "spec", "Checkout", "artifacts/design.md", "final"],
      ["design-1", "screenshots", "Screenshots", "artifacts/shots/*", "final"],
      ["design-1", "log", null, "artifacts/log.txt", "draft"],
      ["design-1", "notes", null, "artifacts/notes.md", "final"],
      ["design-1", "pull-request", null, "https://github.com/o/r/pull/7", "final"],
    ]);
    const [comment] = await storage.comments.list("r1");
    expect([comment?.artifactId, comment?.file, comment?.text]).toEqual([
      draft.id,
      "artifacts/design.md",
      "Why two buttons?",
    ]);
  });

  test("a draft becomes internal when done hands the file over as internal, and one registered as internal stays so", async () => {
    await open();
    await start("design-1");
    await register("design-1", DESIGN, { type: "log", path: "artifacts/log.txt", internal: true });

    await complete("design-1", [
      { ...DESIGN, internal: true },
      { type: "log", path: "artifacts/log.txt" },
    ]);

    const rows = await storage.artifacts.list("r1");
    expect(rows.map((row) => [row.path, row.internal, row.status])).toEqual([
      ["artifacts/design.md", true, "final"],
      ["artifacts/log.txt", true, "final"],
    ]);
  });

  test("a file keeps the title it was registered with when done gives none", async () => {
    await open();
    await start("design-1");
    await register("design-1", { ...DESIGN, title: "Checkout design" });

    await complete("design-1", [DESIGN]);

    expect(await list()).toEqual([
      ["design-1", "design", "Checkout design", "artifacts/design.md", "final"],
    ]);
  });

  test("the store refuses a second row for one step and path, whatever its type", async () => {
    const home = freshHome();
    storage = openStorage(home);
    await seedRun(storage, "r1", "one");
    await start("design-1");
    await register("design-1", DESIGN);
    const db = new Database(join(home, "yok.db"));
    try {
      expect(() =>
        db.run(
          "INSERT INTO artifacts (id, run_id, node_run_id, type, path, created_at) VALUES ('a9', 'r1', 'design-1', 'spec', 'artifacts/design.md', ?)",
          [AT],
        ),
      ).toThrow("UNIQUE constraint failed");
    } finally {
      db.close();
    }
  });

  test("a file two nodes hand over under different types keeps each node's own type and title", async () => {
    await open();
    await start("planning-1");
    await complete("planning-1", [{ type: "plan", path: "artifacts/plan.md" }]);
    await start("revise-1");
    await register("revise-1", { type: "revised-plan", path: "artifacts/plan.md" });

    await complete("revise-1", [
      { type: "revised-plan", title: "Second", path: "artifacts/plan.md" },
    ]);

    expect(await list()).toEqual([
      ["planning-1", "plan", null, "artifacts/plan.md", "final"],
      ["revise-1", "revised-plan", "Second", "artifacts/plan.md", "final"],
    ]);
  });

  test("of two nodes open at once, each with a draft of the same type, only the one that completes has its row made final", async () => {
    await open();
    await start("api-1");
    await start("web-1");
    await register("api-1", { type: "report", path: "artifacts/api.md" }, SHOTS);
    await register("web-1", { type: "report", path: "artifacts/web.md" }, SHOTS);

    await complete("api-1", [{ type: "report", path: "artifacts/api.md" }]);

    expect(await list()).toEqual([
      ["api-1", "report", null, "artifacts/api.md", "final"],
      ["api-1", "screenshots", "Screenshots", "artifacts/shots/*", "final"],
      ["web-1", "report", null, "artifacts/web.md", "draft"],
      ["web-1", "screenshots", "Screenshots", "artifacts/shots/*", "draft"],
    ]);
  });

  test.each(["failed", "cancelled", "interrupted"])(
    "a node that ends %s leaves its rows drafts",
    async (status) => {
      await open();
      await start("design-1");
      await register("design-1", DESIGN, SHOTS);
      const error = { kind: "exception", message: "no" };
      await append(`workflow.node.${status}`, "design-1", {
        nodeType: "agent",
        attempts: 1,
        ...(status === "interrupted" ? {} : { error }),
      });
      expect((await list()).map((row) => row.at(-1))).toEqual(["draft", "draft"]);
    },
  );

  test("a loop's second pass gets a draft row of its own, and the first pass's stays final", async () => {
    await open();
    await append("workflow.node.started", "loop", { nodeType: "loop" });
    await start("design-1", ["loop"]);
    await register("design-1", DESIGN);
    await complete("design-1", [DESIGN], ["loop"]);
    await append("workflow.node.iterated", "loop", {
      nodeType: "loop",
      iteration: 2,
      output: null,
    });
    await start("design-2", ["loop"]);
    await register("design-2", DESIGN);
    expect(await list()).toEqual([
      ["design-1", "design", null, "artifacts/design.md", "final"],
      ["design-2", "design", null, "artifacts/design.md", "draft"],
    ]);

    await complete("design-2", [DESIGN], ["loop"]);
    expect((await list()).map((row) => row.at(-1))).toEqual(["final", "final"]);
  });

  test("a row only a comment made has no status", async () => {
    await open();
    expect((await storage.artifacts.ensureForPath("r1", "artifacts/loose.md")).status).toBeNull();
  });

  test("migration 0011 makes every row with a type final, moves a group's name to its title, leaves a name on links alone, and keeps one row per step and path with the comments of both", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 11));
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 0, ?, ?)",
      [JSON.stringify(state("r1", "one")), AT, AT],
    );
    const insert = (
      id: string,
      node: string | null,
      [type, name]: readonly [string, string] | readonly [null, null],
      place: Readonly<{ path: string }> | Readonly<{ url: string }>,
    ) =>
      before.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, url, created_at) VALUES (?, 'r1', ?, ?, ?, ?, ?, ?)",
        [
          id,
          node,
          type,
          name,
          "path" in place ? place.path : null,
          "url" in place ? place.url : null,
          AT,
        ],
      );
    insert("a1", "n1", ["design", "design"], { path: "artifacts/design.md" });
    insert("a2", "n1", ["files", "Screenshots"], { path: "artifacts/shots/*" });
    insert("a3", "n1", ["pull-request", "app"], { url: "https://github.com/o/r/pull/7" });
    insert("a4", null, [null, null], { path: "artifacts/loose.md" });
    insert("a5", "n1", ["design", "second"], { path: "artifacts/design.md" });
    insert("a6", "n2", ["design", "design"], { path: "artifacts/design.md" });
    for (const [id, artifactId] of [
      ["c1", "a4"],
      ["c2", "a1"],
      ["c3", "a5"],
    ] as const) {
      before.run(
        "INSERT INTO comments (run_id, id, artifact_id, audience, kind, text, status, thread, created_at, updated_at) VALUES ('r1', ?, ?, 'agent', 'global', 'Why?', 'sent', '[]', ?, ?)",
        [id, artifactId, AT, AT],
      );
    }
    before.close();

    storage = openStorage(home);

    expect(
      (await storage.artifacts.list("r1")).map((row) => [row.id, row.name, row.title, row.status]),
    ).toEqual([
      ["a2", null, "Screenshots", "final"],
      ["a3", "app", null, "final"],
      ["a4", null, null, null],
      ["a5", null, null, "final"],
      ["a6", null, null, "final"],
    ]);
    expect((await storage.comments.list("r1")).map((c) => [c.id, c.artifactId])).toEqual([
      ["c1", "a4"],
      ["c2", "a5"],
      ["c3", "a5"],
    ]);
  });

  test("a run an older yok saved lists its files once each, as it goes on under this one", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, 11));
    const older = {
      nodeRunId: "planning-1",
      nodeType: "agent",
      status: "completed",
      startedAt: AT,
      completedAt: AT,
      artifacts: [
        { type: "plan", name: "plan", path: "artifacts/plan.md" },
        { type: "files", name: "Phases", files: "artifacts/phases/*", internal: true },
        { type: "pull-request", name: "app", url: "https://github.com/o/r/pull/7" },
      ],
    };
    before.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
      [AT, AT],
    );
    before.run(
      "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 0, ?, ?)",
      [JSON.stringify({ ...state("r1", "one"), nodeRuns: { planning: older } }), AT, AT],
    );
    const rows = [
      ["a1", "plan", "plan", "artifacts/plan.md", null, 0],
      ["a2", "files", "Phases", "artifacts/phases/*", null, 1],
      ["a3", "pull-request", "app", null, "https://github.com/o/r/pull/7", 0],
    ] as const;
    for (const [id, type, name, path, url, internal] of rows) {
      before.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, url, internal, created_at) VALUES (?, 'r1', 'planning-1', ?, ?, ?, ?, ?, ?)",
        [id, type, name, path, url, internal, AT],
      );
    }
    before.close();
    storage = openStorage(home);

    await start("design-1");
    await complete("design-1", [DESIGN]);

    expect((await storage.runs.readState("r1"))?.nodeRuns.planning?.artifacts).toEqual([
      { type: "plan", path: "artifacts/plan.md" },
      { type: "files", path: "artifacts/phases/*", title: "Phases", internal: true },
      { type: "pull-request", name: "app", url: "https://github.com/o/r/pull/7" },
    ]);
    expect(await list()).toEqual([
      ["planning-1", "plan", null, "artifacts/plan.md", "final"],
      ["planning-1", "files", "Phases", "artifacts/phases/*", "final"],
      ["planning-1", "pull-request", null, "https://github.com/o/r/pull/7", "final"],
      ["design-1", "design", null, "artifacts/design.md", "final"],
    ]);
  });
});

describe("the runs' columns added by hand", () => {
  test.each([
    ["0006", 6, "systemPrompt"],
    ["0007", 7, "mcpServers"],
  ] as const)(
    "a yok.db from before migration %s keeps each run's events, artifacts and comments, and the run loads with no %s",
    async (_migration, applied, field) => {
      const home = freshHome();
      mkdirSync(home, { recursive: true });
      const before = openDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, applied));
      before.run(
        "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
        [AT, AT],
      );
      before.run(
        "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, state, last_event_seq, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, 1, ?, ?)",
        [JSON.stringify(state("r1", "one")), AT, AT],
      );
      before.run(
        "INSERT INTO events (run_id, seq, id, ts, type, source, schema_version, payload) VALUES ('r1', 1, 'e1', ?, 'workflow.started', 'test', 1, '{}')",
        [AT],
      );
      before.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, created_at) VALUES ('a0000000000000001', 'r1', 'n1', 'plan', 'plan', 'artifacts/plan.md', ?)",
        [AT],
      );
      before.run(
        "INSERT INTO comments (run_id, id, artifact_id, audience, kind, text, status, thread, created_at, updated_at) VALUES ('r1', 'c1', 'a0000000000000001', 'agent', 'global', 'Why?', 'sent', ?, ?, ?)",
        [JSON.stringify([{ by: "user", text: "Why?", at: AT }]), AT, AT],
      );
      before.close();

      const storage = openStorage(home);
      try {
        const run = await storage.runs.findRun("r1");
        expect(run?.name).toBe("one");
        expect(run !== undefined && field in run).toBe(false);
        expect((await storage.runs.readEvents("r1")).map((stored) => stored.id)).toEqual(["e1"]);
        // 0010 adds the plan's group of phase files
        const kept = (await storage.artifacts.list("r1")).filter(({ type }) => type !== "files");
        expect(kept.map((row) => row.id)).toEqual(["a0000000000000001"]);
        expect((await storage.comments.list("r1")).map((comment) => comment.id)).toEqual(["c1"]);
      } finally {
        await storage.close();
      }
    },
  );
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
      artifacts: [{ type: "design", path: "artifacts/design.md" }],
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

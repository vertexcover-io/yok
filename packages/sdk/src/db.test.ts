import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSqliteVersion,
  MIGRATIONS,
  migrateDatabase,
  openDatabase,
  SESSION_MIGRATIONS,
  schemaProblem,
} from "./db.ts";

describe("checkSqliteVersion", () => {
  test("SC101: 3.37.2 is refused with Update macOS. on darwin and Update yok. on linux; 3.38.0, 3.43.2 and 3.100.0 pass", () => {
    expect(checkSqliteVersion("3.37.2", "darwin")).toEqual({
      ok: false,
      error: "SQLite 3.37.2 is too old; yok needs 3.38.0 or newer. Update macOS.",
    });
    expect(checkSqliteVersion("3.37.2", "linux")).toEqual({
      ok: false,
      error: "SQLite 3.37.2 is too old; yok needs 3.38.0 or newer. Update yok.",
    });
    for (const version of ["3.38.0", "3.43.2", "3.100.0"]) {
      expect(checkSqliteVersion(version, "linux")).toEqual({ ok: true, value: undefined });
    }
  });
});

describe("migrations", () => {
  test("SC102: MIGRATIONS holds every .sql file in packages/sdk/src/migrations, in file-name order", () => {
    const folder = join(import.meta.dir, "migrations");
    const files = readdirSync(folder)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    expect(MIGRATIONS).toEqual(files.map((file) => readFileSync(join(folder, file), "utf8")));
  });

  test("SESSION_MIGRATIONS holds every .sql file in packages/sdk/src/sessions-migrations, in file-name order", () => {
    const folder = join(import.meta.dir, "sessions-migrations");
    const files = readdirSync(folder)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    expect(SESSION_MIGRATIONS).toEqual(
      files.map((file) => readFileSync(join(folder, file), "utf8")),
    );
  });
});

describe("schema checks", () => {
  const seeded = () => {
    const db = migrateDatabase(":memory:");
    const at = "2026-11-19T00:00:00.000Z";
    db.run(
      "INSERT INTO users (id, name, email, created_at, updated_at) VALUES ('u_1', 'R', '', ?, ?)",
      [at, at],
    );
    db.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('web', '/w', 'cli', ?, ?)",
      [at, at],
    );
    const insertRun = (id: string, inputs: string) =>
      db.run(
        "INSERT INTO runs (id, project, workflow, workflow_path, inputs, sessions, created_at, updated_at) VALUES (?, 'web', 'task', '/w/task.yaml', ?, '[]', ?, ?)",
        [id, inputs, at, at],
      );
    const insertArtifact = (name: string, path: string | null, url: string | null) =>
      db.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, url, created_at) VALUES (?, 'r-1', 'n-1', 'plan', ?, ?, ?, ?)",
        [`a-${name}`, name, path, url, at],
      );
    const insertAccount = (userId: string, providerId: string) =>
      db.run(
        "INSERT INTO user_accounts (user_id, provider, provider_id, created_at, updated_at) VALUES (?, 'slack', ?, ?, ?)",
        [userId, providerId, at, at],
      );
    return { db, insertRun, insertArtifact, insertAccount };
  };

  test("SC112: the schema refuses non-JSON inputs, an artifact with both or neither of path and url or with non-JSON metadata, an account for a missing user and a second owner of one account", () => {
    const { db, insertRun, insertArtifact, insertAccount } = seeded();
    expect(() => insertRun("r-bad", "not json")).toThrow("runs_inputs_json");
    insertRun("r-1", "{}");
    expect(() => insertArtifact("both", "plan.md", "https://x")).toThrow("artifacts_path_or_url");
    expect(() => insertArtifact("neither", null, null)).toThrow("artifacts_path_or_url");
    insertArtifact("file", "plan.md", null);
    expect(db.query("SELECT name FROM artifacts").all()).toEqual([{ name: "file" }]);
    const setMetadata = (metadata: string) =>
      db.run("UPDATE artifacts SET metadata = ? WHERE name = 'file'", [metadata]);
    expect(() => setMetadata("not json")).toThrow("artifacts_metadata_json");
    setMetadata('{"head":"b"}');
    expect(() => insertAccount("u_missing", "U7")).toThrow("FOREIGN KEY");
    db.run(
      "INSERT INTO users (id, name, email, created_at, updated_at) VALUES ('u_2', 'A', '', 'x', 'x')",
    );
    insertAccount("u_1", "U7");
    expect(() => insertAccount("u_2", "U7")).toThrow("UNIQUE");
    db.close();
  });

  test("SC7210: the schema refuses a non-JSON audit metric and a metric for a missing audit run", () => {
    const { db, insertRun } = seeded();
    insertRun("r-1", "{}");
    db.run(
      "INSERT INTO audit_runs (id, run_id, project, audit, period_start, period_end, commits, status, created_at, updated_at) VALUES ('a-1', 'r-1', 'web', 'test', 's', 'e', '{}', 'running', 'x', 'x')",
    );
    const insertMetric = (auditRunId: string, how: string) =>
      db.run(
        "INSERT INTO audit_metrics (audit_run_id, repo, metric, scope, status, how, updated_at) VALUES (?, 'web', 'coverage', '', 'measured', ?, 'x')",
        [auditRunId, how],
      );
    expect(() => insertMetric("a-1", "not json")).toThrow("audit_metrics_how_json");
    expect(() => insertMetric("a-missing", "{}")).toThrow("FOREIGN KEY");
    insertMetric("a-1", "{}");
    expect(db.query("SELECT audit_run_id FROM audit_metrics").all()).toEqual([
      { audit_run_id: "a-1" },
    ]);
    db.close();
  });
});

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const setUserVersion = (path: string, version: number): void => {
  const db = new Database(path);
  db.run(`PRAGMA user_version = ${version}`);
  db.close();
};

const N = MIGRATIONS.length;
const FIX = "Stop the server (yok-dev server stop), then run: bun run db:migrate";

describe("openDatabase", () => {
  const prepare = (make: (path: string) => void): string => {
    const folder = mkdtempSync(join(tmpdir(), "yok-db-"));
    folders.push(folder);
    const path = join(folder, "yok.db");
    make(path);
    return path;
  };

  test("opening waits for another process opening and closing the same db instead of failing as locked", async () => {
    const path = prepare((at) => migrateDatabase(at).close());
    const stop = `${path}.stop`;
    const churn = Bun.spawn(
      [
        "bun",
        "-e",
        `const { existsSync } = require("node:fs");
         const { openDatabase } = require(${JSON.stringify(join(import.meta.dir, "db.ts"))});
         while (!existsSync(${JSON.stringify(stop)})) openDatabase(${JSON.stringify(path)}).close();`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    await Bun.sleep(300);
    const failures: string[] = [];
    try {
      for (let i = 0; i < 2000; i++) {
        try {
          openDatabase(path).close();
        } catch (error) {
          failures.push(String(error));
        }
      }
    } finally {
      writeFileSync(stop, "");
    }
    await churn.exited;

    expect(failures.slice(0, 1)).toEqual([]);
    expect(failures.length).toBe(0);
  });

  test("SC7: (a) a db migrateDatabase made opens with its tables readable", () => {
    const path = prepare((at) => migrateDatabase(at).close());
    const db = openDatabase(path);
    expect(db.query("SELECT count(*) AS runs FROM runs").get()).toEqual({ runs: 0 });
    db.close();
  });

  test("a db whose -wal and -shm another SQLite tool removed on close opens at this schema, and one migration behind still gets the fix, not 'unable to open database file'", () => {
    const withoutSidecars = (migrations: readonly string[]) =>
      prepare((at) => {
        migrateDatabase(at, migrations).close();
        for (const sidecar of [`${at}-wal`, `${at}-shm`]) rmSync(sidecar, { force: true });
      });
    const current = withoutSidecars(MIGRATIONS);
    const db = openDatabase(current);
    expect(db.query("SELECT count(*) AS runs FROM runs").get()).toEqual({ runs: 0 });
    db.close();

    const older = withoutSidecars(MIGRATIONS.slice(0, -1));
    const before = readFileSync(older);
    expect(() => openDatabase(older)).toThrow(
      `yok.db is at schema ${N - 1}; this yok needs ${N}. ${FIX}`,
    );
    expect(readFileSync(older)).toEqual(before);
  });

  test("SC7: (b)-(f) a missing, empty, unmigrated, older or newer yok.db throws the fix and is left byte for byte as it was", () => {
    const missing = `yok.db is missing or empty; this yok needs schema ${N}. ${FIX}`;
    const cases = [
      { name: "(b) missing", make: () => undefined, error: missing },
      { name: "(c) zero bytes", make: (at: string) => writeFileSync(at, ""), error: missing },
      { name: "(d) user_version 0", make: (at: string) => setUserVersion(at, 0), error: missing },
      {
        name: "(e) one migration behind",
        make: (at: string) => migrateDatabase(at, MIGRATIONS.slice(0, -1)).close(),
        error: `yok.db is at schema ${N - 1}; this yok needs ${N}. ${FIX}`,
      },
      {
        name: "(f) one past the known count",
        make: (at: string) => setUserVersion(at, N + 1),
        error: `yok.db is at schema ${N + 1}, newer than this yok's ${N}: update yok-dev: bun run dev:update`,
      },
    ];
    const snapshot = (path: string) =>
      existsSync(path) ? { bytes: readFileSync(path), mode: statSync(path).mode } : null;
    const outcomes = cases.map(({ name, make }) => {
      const path = prepare(make);
      const before = snapshot(path);
      const error = (() => {
        try {
          openDatabase(path).close();
          return "opened";
        } catch (thrown) {
          return thrown instanceof Error ? thrown.message : String(thrown);
        }
      })();
      return {
        name,
        error,
        unchanged: Bun.deepEquals(snapshot(path), before),
        exists: existsSync(path),
      };
    });
    expect(outcomes).toEqual(
      cases.map(({ name, error }) => ({
        name,
        error,
        unchanged: true,
        exists: name !== "(b) missing",
      })),
    );
  });
});

describe("schemaProblem", () => {
  test("SC8: the compiled binary's messages name yok server stop, yok update and update yok", () => {
    const fix = "Stop the server (yok server stop), then run: yok update";
    expect(schemaProblem("yok.db", 0, 7, true)).toBe(
      `yok.db is missing or empty; this yok needs schema 7. ${fix}`,
    );
    expect(schemaProblem("yok.db", 6, 7, true)).toBe(
      `yok.db is at schema 6; this yok needs 7. ${fix}`,
    );
    expect(schemaProblem("yok.db", 8, 7, true)).toBe(
      "yok.db is at schema 8, newer than this yok's 7: update yok",
    );
    expect(schemaProblem("yok.db", 7, 7, true)).toBeNull();
  });
});

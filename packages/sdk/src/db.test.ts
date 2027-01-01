import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSqliteVersion, MIGRATIONS, openDatabase, SESSION_MIGRATIONS } from "./db.ts";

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
  test.each([
    ["SC102: MIGRATIONS", "migrations", MIGRATIONS],
    ["SESSION_MIGRATIONS", "sessions-migrations", SESSION_MIGRATIONS],
  ])(
    "%s holds every .sql file in packages/sdk/src/%s, in file-name order",
    (_name, folderName, migrations) => {
      const folder = join(import.meta.dir, folderName);
      const files = readdirSync(folder)
        .filter((file) => file.endsWith(".sql"))
        .sort();
      expect(files.length).toBeGreaterThan(0);
      expect(migrations).toEqual(files.map((file) => readFileSync(join(folder, file), "utf8")));
    },
  );
});

describe("0009_run_source", () => {
  test("a run saved as api or with no source becomes pr-comment when its prompt ends as a /yok comment's does, else cli, and every other source stays", () => {
    const path = join(mkdtempSync(join(tmpdir(), "yok-source-")), "yok.db");
    const old = openDatabase(path, MIGRATIONS.slice(0, 9));
    old.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('web', '/w', 'cli', 'x', 'x')",
    );
    const asked =
      "fix CI\n\nPull request: https://github.com/o/r/pull/7\nAsked in https://github.com/o/r/pull/7#issuecomment-1";
    const runs = [
      ["api-comment", "api", { prompt: asked }],
      ["none-comment", null, { prompt: asked }],
      ["api", "api", { prompt: "fix CI" }],
      ["none", null, {}],
      ["names-a-pr", "api", { prompt: "fix CI\n\nPull request: https://github.com/o/r/pull/7" }],
      ["web", "web", { prompt: "x" }],
      ["slack", "slack", { prompt: "x" }],
      ["trigger", "trigger", { prompt: "x" }],
    ] as const;
    for (const [id, source, inputs] of runs) {
      old.run(
        "INSERT INTO runs (id, project, workflow, workflow_path, source, inputs, sessions, created_at, updated_at) VALUES (?, 'web', 'task', '/w/t.yaml', ?, ?, '[]', 'x', 'x')",
        [id, source, JSON.stringify(inputs)],
      );
    }
    old.close();

    const db = openDatabase(path);
    expect(db.query("SELECT id, source FROM runs ORDER BY rowid").values()).toEqual([
      ["api-comment", "pr-comment"],
      ["none-comment", "pr-comment"],
      ["api", "cli"],
      ["none", "cli"],
      ["names-a-pr", "cli"],
      ["web", "web"],
      ["slack", "slack"],
      ["trigger", "trigger"],
    ]);
    db.close();
  });
});

describe("0010_artifact_internal", () => {
  test("only the five kinds a person reads stay main, a link is left alone, and a run with a plan or a proof report gets its groups once, under the step that made it", () => {
    const path = join(mkdtempSync(join(tmpdir(), "yok-internal-")), "yok.db");
    const old = openDatabase(path, MIGRATIONS.slice(0, 10));
    old.run(
      "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('web', '/w', 'cli', 'x', 'x')",
    );
    for (const id of ["r-1", "r-2"]) {
      old.run(
        "INSERT INTO runs (id, project, workflow, workflow_path, inputs, sessions, created_at, updated_at) VALUES (?, 'web', 'task', '/w/t.yaml', '{}', '[]', 'x', 'x')",
        [id],
      );
    }
    const rows = [
      ["r-1", "n-plan", "plan", "artifacts/plan.md"],
      ["r-1", "n-plan", "plan-page", "artifacts/plan.html"],
      ["r-1", "n-qa-1", "proof-report", "artifacts/verification/proof-report.html"],
      ["r-1", "n-qa-2", "proof-report", "artifacts/verification/proof-report.html"],
      ["r-1", null, null, "artifacts/notes.md"],
      ["r-2", "n-1", "design", "artifacts/design.md"],
      ["r-2", "n-1", "implementation", "artifacts/implementation.md"],
      ["r-2", "n-1", "review", "artifacts/review.md"],
      ["r-2", "n-1", "retro", "artifacts/retro.md"],
    ] as const;
    for (const [at, [run, node, type, file]] of rows.entries()) {
      old.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [`a${at}`, run, node, type, type, file, `2026-01-0${at + 1}`],
      );
    }
    old.run(
      "INSERT INTO artifacts (id, run_id, node_run_id, type, name, url, created_at) VALUES ('link', 'r-2', 'n-1', 'pull-request', 'web', 'https://x', 'x')",
    );
    old.close();

    const db = openDatabase(path);
    const listed = (where: string) =>
      db
        .query<{ type: string | null }, []>(
          `SELECT type FROM artifacts WHERE ${where} ORDER BY rowid`,
        )
        .all()
        .map(({ type }) => type);
    expect(listed("internal = 0")).toEqual([
      "plan-page",
      "proof-report",
      "proof-report",
      "design",
      "implementation",
      "review",
      "pull-request",
    ]);
    expect(listed("internal = 1 AND type IS NOT 'files'")).toEqual(["plan", null, "retro"]);
    expect(
      db
        .query(
          "SELECT run_id, node_run_id, title, path, internal FROM artifacts WHERE type = 'files' ORDER BY title",
        )
        .values(),
    ).toEqual([
      ["r-1", "n-plan", "Phases", "artifacts/phases/*", 1],
      ["r-1", "n-qa-2", "Screenshots", "artifacts/verification/screenshots/*", 1],
      ["r-1", "n-qa-2", "Videos", "artifacts/verification/*.mp4", 1],
    ]);
    db.close();
  });
});

describe("schema checks", () => {
  const seeded = () => {
    const db = openDatabase(":memory:");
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

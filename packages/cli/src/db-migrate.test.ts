import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIGRATIONS,
  migrateDatabase,
  openStorage,
  SESSION_MIGRATIONS,
  schemaOf,
} from "@yok/sdk/internal";

const ROOT = join(import.meta.dir, "..", "..", "..");
const N = MIGRATIONS.length;
const AT = "2026-12-18T10:00:00.000Z";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const tempHome = (): string => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-db-migrate-")));
  homes.push(home);
  return home;
};

// yok.db one migration behind this checkout, holding run r1, beside a current sessions.db.
const olderHome = (): string => {
  const home = tempHome();
  const db = migrateDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, -1));
  db.run(
    "INSERT INTO projects (name, path, channel, created_at, updated_at) VALUES ('repo', '/abs/repo', 'cli', ?, ?)",
    [AT, AT],
  );
  db.run(
    "INSERT INTO runs (id, project, name, workflow, workflow_path, inputs, sessions, created_at, updated_at) VALUES ('r1', 'repo', 'one', 'feature', '/w.yaml', '{}', '[]', ?, ?)",
    [AT, AT],
  );
  db.close();
  migrateDatabase(join(home, "sessions.db"), SESSION_MIGRATIONS).close();
  return home;
};

const dbMigrate = async (home: string) => {
  const proc = Bun.spawn(["bun", "--no-env-file", "scripts/db-migrate.ts"], {
    cwd: ROOT,
    env: { ...process.env, YOK_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

const runIds = (path: string): readonly unknown[] => {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT id FROM runs").all();
  } finally {
    db.close();
  }
};

describe("bun run db:migrate", () => {
  test("SC13: while the dev server answers for the home it exits 1, names the pid, and leaves yok.db as it was with no backup", async () => {
    const home = olderHome();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ pid: process.pid, version: "0.0.0", startedAt: 1 }),
    });
    writeFileSync(join(home, "server.pid"), String(process.pid));
    writeFileSync(join(home, "server.port"), String(server.port));
    const before = readFileSync(join(home, "yok.db"));

    const result = await dbMigrate(home);
    server.stop(true);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `the dev server is running (pid ${process.pid}); stop it first: yok-dev server stop`,
    );
    expect(readFileSync(join(home, "yok.db"))).toEqual(before);
    expect(existsSync(join(home, "yok.db.backup"))).toBe(false);
  });

  test("SC14: (a) with the server stopped, an older home is migrated with a backup, and its run reads back", async () => {
    const home = olderHome();

    const result = await dbMigrate(home);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`migrating ${home} with ${ROOT}: yok.db ${N - 1} -> ${N}`);
    expect(result.stdout.trimEnd().endsWith("Start the server: yok-dev server start")).toBe(true);
    expect(schemaOf(join(home, "yok.db"))).toBe(N);
    expect(schemaOf(join(home, "sessions.db"))).toBe(SESSION_MIGRATIONS.length);
    expect(schemaOf(join(home, "yok.db.backup"))).toBe(N - 1);
    expect(runIds(join(home, "yok.db.backup"))).toEqual([{ id: "r1" }]);
    const storage = openStorage(home);
    expect((await storage.runs.findRun("r1"))?.name).toBe("one");
    await storage.close();
  });

  test("SC14: (b) an empty home gets both files at this checkout's schemas", async () => {
    const home = tempHome();

    const result = await dbMigrate(home);

    expect(result.code).toBe(0);
    expect(schemaOf(join(home, "yok.db"))).toBe(N);
    expect(schemaOf(join(home, "sessions.db"))).toBe(SESSION_MIGRATIONS.length);
  });

  test("a home with a pinned checkout in source is migrated only from that checkout", async () => {
    const pinnedElsewhere = olderHome();
    mkdirSync(join(pinnedElsewhere, "source"));
    const before = readFileSync(join(pinnedElsewhere, "yok.db"));

    const refused = await dbMigrate(pinnedElsewhere);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `${pinnedElsewhere}/yok.db belongs to the yok-dev checkout ${join(pinnedElsewhere, "source")}; update it with: bun run dev:update`,
    );
    expect(readFileSync(join(pinnedElsewhere, "yok.db"))).toEqual(before);
    expect(existsSync(join(pinnedElsewhere, "yok.db.backup"))).toBe(false);

    const pinnedHere = olderHome();
    symlinkSync(ROOT, join(pinnedHere, "source"));
    const migrated = await dbMigrate(pinnedHere);
    expect(migrated.code).toBe(0);
    expect(schemaOf(join(pinnedHere, "yok.db"))).toBe(N);
  });
});

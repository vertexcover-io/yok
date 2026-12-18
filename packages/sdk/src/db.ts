/// <reference path="./text-imports.d.ts" />
import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { Result } from "./contracts.ts";
import m0000 from "./migrations/0000_init.sql" with { type: "text" };
import m0001 from "./migrations/0001_sign_in_gate.sql" with { type: "text" };
import m0002 from "./migrations/0002_audits.sql" with { type: "text" };
import m0003 from "./migrations/0003_comment_places.sql" with { type: "text" };
import m0004 from "./migrations/0004_artifact_metadata.sql" with { type: "text" };
import m0005 from "./migrations/0005_comment_resolved.sql" with { type: "text" };
import { isCompiled } from "./process.ts";
import s0000 from "./sessions-migrations/0000_session_logs.sql" with { type: "text" };
import s0001 from "./sessions-migrations/0001_session_revision.sql" with { type: "text" };

export const MIN_SQLITE = "3.38.0";

// Every file drizzle-kit wrote to migrations/, in its number order; a test checks none is missing.
export const MIGRATIONS: readonly string[] = [m0000, m0001, m0002, m0003, m0004, m0005];

// The same for sessions.db, from sessions-migrations/.
export const SESSION_MIGRATIONS: readonly string[] = [s0000, s0001];

const MEMORY = ":memory:";
const OWNER_ONLY = 0o600;
const BREAKPOINT = "--> statement-breakpoint";
const WAL_TRIES = 50;
const WAL_RETRY_MS = 100;
// macOS ships SQLite with the system; on Linux it is the copy built into yok's bun.
const FIX: Readonly<Partial<Record<NodeJS.Platform, string>>> = { darwin: "Update macOS." };

const versionParts = (version: string): readonly number[] => version.split(".").map(Number);

const isOlder = (found: string, needed: string): boolean => {
  const [have, want] = [versionParts(found), versionParts(needed)];
  const diff = [0, 1, 2].map((at) => (have[at] ?? 0) - (want[at] ?? 0)).find((d) => d !== 0);
  return (diff ?? 0) < 0;
};

export const checkSqliteVersion = (
  found: string,
  platform: NodeJS.Platform = process.platform,
): Result<void> => {
  if (!isOlder(found, MIN_SQLITE)) return { ok: true, value: undefined };
  const fix = FIX[platform] ?? "Update yok.";
  return {
    ok: false,
    error: `SQLite ${found} is too old; yok needs ${MIN_SQLITE} or newer. ${fix}`,
  };
};

export const sqliteVersion = (): string => {
  const db = new Database(MEMORY);
  try {
    return (
      db.query<{ version: string }, []>("select sqlite_version() as version").get()?.version ?? ""
    );
  } finally {
    db.close();
  }
};

const userVersion = (db: Database): number =>
  db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;

const migrateFix = (compiled: boolean): string =>
  compiled
    ? "Stop the server (yok server stop), then run: yok update"
    : "Stop the server (yok-dev server stop), then run: bun run db:migrate";

// Null when FILE at schema FOUND is the one this yok opens; otherwise the line that says why not
// and how to fix it. Schema 0 is a file no migration ever ran on, or no file at all.
export const schemaProblem = (
  file: string,
  found: number,
  needed: number,
  compiled: boolean = isCompiled,
): string | null => {
  if (found === needed) return null;
  if (found === 0) {
    return `${file} is missing or empty; this yok needs schema ${needed}. ${migrateFix(compiled)}`;
  }
  if (found < needed) {
    return `${file} is at schema ${found}; this yok needs ${needed}. ${migrateFix(compiled)}`;
  }
  const update = compiled ? "update yok" : "update yok-dev: bun run dev:update";
  return `${file} is at schema ${found}, newer than this yok's ${needed}: ${update}`;
};

const refuseNewer = (file: string, version: number, known: number): void => {
  if (version > known) throw new Error(schemaProblem(file, version, known) ?? "");
};

const applyMigration = (db: Database, migration: string): void => {
  for (const statement of migration.split(BREAKPOINT)) {
    if (statement.trim() !== "") db.run(statement);
  }
};

// The write lock is taken only when a migration is due, and the version is read again under it:
// another process (yok update racing a hook, parallel test setup) may have migrated meanwhile.
const migrate = (db: Database, file: string, migrations: readonly string[]): void => {
  const seen = userVersion(db);
  refuseNewer(file, seen, migrations.length);
  if (seen === migrations.length) return;
  db.run("BEGIN IMMEDIATE");
  try {
    const current = userVersion(db);
    refuseNewer(file, current, migrations.length);
    for (const migration of migrations.slice(current)) applyMigration(db, migration);
    db.run(`PRAGMA user_version = ${migrations.length}`);
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
};

// yok.db holds GitHub tokens, so its three files are this user's alone. SQLite gives a -wal or
// -shm it creates later the database's own mode.
const keepOwnerOnly = (path: string): void => {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(file)) chmodSync(file, OWNER_ONLY);
  }
};

const isBusy = (error: unknown): boolean =>
  error instanceof SQLiteError && error.code === "SQLITE_BUSY";

// Switching a new file to WAL needs it alone, and SQLite answers busy at once instead of waiting
// while another process opening the same new file holds it, so the switch is tried again.
const useWal = (db: Database, triesLeft = WAL_TRIES): void => {
  try {
    db.run("PRAGMA journal_mode = WAL");
  } catch (error) {
    if (triesLeft === 0 || !isBusy(error)) throw error;
    Bun.sleepSync(WAL_RETRY_MS);
    useWal(db, triesLeft - 1);
  }
};

const BUSY_TIMEOUT = "PRAGMA busy_timeout = 5000";

const connect = (path: string): Database => {
  const checked = checkSqliteVersion(sqliteVersion());
  if (!checked.ok) throw new Error(checked.error);
  const db = new Database(path);
  // First, so a second process waits for the one migrating.
  db.run(BUSY_TIMEOUT);
  useWal(db);
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA synchronous = NORMAL");
  if (path !== MEMORY) keepOwnerOnly(path);
  return db;
};

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

// With no WAL frames waiting, the header is current, and SQLite keeps user_version in its four
// big-endian bytes at offset 60. Read there, a db whose -wal and -shm another SQLite tool removed
// on close still has a schema: a read-only connection cannot recreate them and fails to open.
const headerVersion = (path: string): number | undefined => {
  if (sizeOf(`${path}-wal`) > 0) return undefined;
  const header = Buffer.alloc(64);
  const fd = openSync(path, "r");
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header.toString("latin1", 0, 16) === "SQLite format 3\0"
    ? header.readUInt32BE(60)
    : undefined;
};

// The schema number of the file at PATH, 0 when it is missing or empty. Read from its header or
// opened read-only, so reading it never creates or changes the file. It waits, as connect does,
// for another process that holds the file while it opens or closes it.
export const schemaOf = (path: string): number => {
  if (sizeOf(path) === 0) return 0;
  const fromHeader = headerVersion(path);
  if (fromHeader !== undefined) return fromHeader;
  const db = new Database(path, { readonly: true });
  try {
    db.run(BUSY_TIMEOUT);
    return userVersion(db);
  } finally {
    db.close();
  }
};

// Opens PATH only at exactly this yok's schema. Anything else throws the fix and leaves the file
// as it was: only migrateDatabase changes a schema.
export const openDatabase = (
  path: string,
  migrations: readonly string[] = MIGRATIONS,
): Database => {
  const problem = schemaProblem(basename(path), schemaOf(path), migrations.length);
  if (problem !== null) throw new Error(problem);
  return connect(path);
};

// Creates PATH when it is missing and brings it to this yok's schema in one transaction. Only
// yok update, bun run db:migrate and test setup call it.
export const migrateDatabase = (
  path: string,
  migrations: readonly string[] = MIGRATIONS,
): Database => {
  if (path !== MEMORY) closeSync(openSync(path, "a", OWNER_ONLY));
  const db = connect(path);
  try {
    migrate(db, basename(path), migrations);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
};

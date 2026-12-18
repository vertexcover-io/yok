import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  MIGRATIONS,
  migrateDatabase,
  openDatabase,
  SESSION_MIGRATIONS,
  schemaOf,
  schemaProblem,
} from "./db.ts";
import { yokHome } from "./registry.ts";
import type { IStorage } from "./repositories.ts";
import * as tables from "./schema.ts";
import type { ISessionStore } from "./session-store.ts";
import * as sessionTables from "./sessions-schema.ts";
import { artifactRepository } from "./storage/artifacts.ts";
import { commentRepository } from "./storage/comments.ts";
import { projectRepository } from "./storage/projects.ts";
import { runRepository } from "./storage/runs.ts";
import { sessionLogStore } from "./storage/session-logs.ts";
import { triggerRepository } from "./storage/triggers.ts";
import { userRepository } from "./storage/users.ts";

const sqliteStorage = (sqlite: Database): IStorage => {
  const db = drizzle(sqlite, { schema: tables });
  return {
    users: userRepository(db),
    runs: runRepository(db),
    projects: projectRepository(db),
    comments: commentRepository(db),
    artifacts: artifactRepository(db),
    triggers: triggerRepository(db),
    close: async () => sqlite.close(),
  };
};

export const openStorage = (home: string): IStorage =>
  sqliteStorage(openDatabase(join(home, "yok.db")));

export const memoryStorage = (): IStorage => sqliteStorage(migrateDatabase(":memory:"));

const sqliteSessionStore = (sqlite: Database): ISessionStore =>
  sessionLogStore(drizzle(sqlite, { schema: sessionTables }), () => sqlite.close());

// HOME/sessions.db: the agent sessions' logs. Only the server opens it to write.
export const openSessionStore = (home: string): ISessionStore =>
  sqliteSessionStore(openDatabase(join(home, "sessions.db"), SESSION_MIGRATIONS));

// For yok orchestrate history: sessions.db as the server left it, or null when there is none. It
// is never created, migrated or switched to WAL here, so a reader never changes the server's file.
export const openSessionStoreReadOnly = (home: string): ISessionStore | null => {
  const path = join(home, "sessions.db");
  if (!existsSync(path)) return null;
  const problem = schemaProblem("sessions.db", schemaOf(path), SESSION_MIGRATIONS.length);
  if (problem !== null) throw new Error(problem);
  return sqliteSessionStore(new Database(path, { readonly: true }));
};

export const memorySessionStore = (): ISessionStore =>
  sqliteSessionStore(migrateDatabase(":memory:", SESSION_MIGRATIONS));

// The yok home's two databases, each with the migrations that build it.
const HOME_FILES = [
  ["yok.db", MIGRATIONS],
  ["sessions.db", SESSION_MIGRATIONS],
] as const;

// Creates HOME and brings both files to this yok's schema. A file already there is a no-op.
export const migrateHome = (home: string): void => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [file, migrations] of HOME_FILES)
    migrateDatabase(join(home, file), migrations).close();
};

const backupPath = (path: string): string => `${path}.backup`;

// The files a migration is due on: each has a schema older than this yok's. A file newer than
// this yok is refused here, before any backup is touched, so the one older copy is never lost.
const filesToMigrate = (home: string): readonly string[] =>
  HOME_FILES.flatMap(([file, migrations]) => {
    const path = join(home, file);
    const found = schemaOf(path);
    if (found > migrations.length) {
      throw new Error(schemaProblem(file, found, migrations.length) ?? "");
    }
    return found > 0 && found < migrations.length ? [path] : [];
  });

// FILE.backup beside each file a migration is due on; a file with no schema has nothing to keep,
// and one at this yok's schema keeps the backup its own migration made. Returns the files backed
// up, the only ones a failed migration may put back.
export const backupHome = (home: string): readonly string[] => {
  const files = filesToMigrate(home);
  for (const path of files) {
    rmSync(backupPath(path), { force: true });
    // SQLite creates the copy with the umask's mode, and it holds yok.db's GitHub tokens, so the
    // umask is owner-only while it is written. Not read-only: that open fails on a WAL db whose
    // -wal and -shm another SQLite tool removed on close.
    const umask = process.umask(0o077);
    const db = new Database(path, { readwrite: true });
    try {
      db.run(`VACUUM INTO '${backupPath(path).replaceAll("'", "''")}'`);
    } finally {
      db.close();
      process.umask(umask);
    }
  }
  return files;
};

// Which FILE.backup is there now, by inode and time, so a caller whose migration runs in another
// process (yok update) can tell which backups that process made.
export type BackupStamps = Readonly<Record<string, string>>;

const stampOf = (path: string): string => {
  const stat = statSync(backupPath(path), { throwIfNoEntry: false });
  return stat === undefined ? "" : `${stat.ino}:${stat.mtimeMs}`;
};

export const backupStamps = (home: string): BackupStamps =>
  Object.fromEntries(HOME_FILES.map(([file]) => [join(home, file), stampOf(join(home, file))]));

// The files whose backup was made after STAMPS were taken.
export const backedUpSince = (stamps: BackupStamps): readonly string[] =>
  Object.entries(stamps)
    .filter(([path, stamp]) => existsSync(backupPath(path)) && stampOf(path) !== stamp)
    .map(([path]) => path);

// Puts each FILE.backup of FILES back, dropping the -wal and -shm the failed write left.
export const restoreHome = (files: readonly string[]): void => {
  for (const path of files) {
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    copyFileSync(backupPath(path), path);
  }
};

// The files with no schema yet: a failed migration removes what it made of them.
const unbuiltFiles = (home: string): readonly string[] =>
  HOME_FILES.map(([file]) => join(home, file)).filter((path) => schemaOf(path) === 0);

const removeDatabase = (path: string): void => {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) rmSync(file, { force: true });
};

// The one migration yok update and bun run db:migrate run: both files, or neither.
export const migrateHomeWithBackup = (home: string): void => {
  const unbuilt = unbuiltFiles(home);
  const backedUp = backupHome(home);
  try {
    migrateHome(home);
  } catch (error) {
    restoreHome(backedUp);
    for (const path of unbuilt) removeDatabase(path);
    throw error;
  }
};

// For code that holds no IStorage, such as a skill script: opens HOME/yok.db for one piece of
// work and closes it after.
export const withStorage = async <T>(
  home: string,
  use: (storage: IStorage) => Promise<T>,
): Promise<T> => {
  const storage = openStorage(home);
  try {
    return await use(storage);
  } finally {
    await storage.close();
  }
};

// The caller's storage, or, for a caller that holds none (a skill script, a subscriber module),
// the yok home's database opened for this one call.
export const useStorage = <T>(
  storage: IStorage | undefined,
  use: (storage: IStorage) => Promise<T>,
): Promise<T> => (storage === undefined ? withStorage(yokHome(), use) : use(storage));

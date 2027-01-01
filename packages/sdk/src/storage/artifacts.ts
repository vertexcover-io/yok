import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { ArtifactRow, IArtifactRepository } from "../repositories.ts";
import * as tables from "../schema.ts";
import { type Db, IMMEDIATE, now } from "./common.ts";

// The same shape migration 0003 gave the rows it found: "a" and 16 hex characters.
export const newArtifactId = (): string => `a${randomBytes(8).toString("hex")}`;

// The newest row for the path, or a new one with no step: a file no step registered gets its row
// from its first comment. Runs inside the caller's transaction.
export const ensureArtifactRow = (db: Db, runId: string, path: string, at: string): ArtifactRow => {
  const newest = db
    .select()
    .from(tables.artifacts)
    .where(and(eq(tables.artifacts.runId, runId), eq(tables.artifacts.path, path)))
    .orderBy(desc(tables.artifacts.createdAt), desc(sql`rowid`))
    .get();
  if (newest !== undefined) return newest;
  const row = {
    id: newArtifactId(),
    runId,
    nodeRunId: null,
    type: null,
    name: null,
    title: null,
    path,
    url: null,
    metadata: null,
    internal: false,
    status: null,
    createdAt: at,
  };
  db.insert(tables.artifacts).values(row).run();
  return row;
};

export const artifactRepository = (db: Db): IArtifactRepository => ({
  list: async (runId) =>
    db
      .select()
      .from(tables.artifacts)
      .where(eq(tables.artifacts.runId, runId))
      .orderBy(asc(tables.artifacts.createdAt), asc(sql`rowid`))
      .all(),
  ensureForPath: async (runId, path) => {
    const at = now();
    return db.transaction((tx) => ensureArtifactRow(tx, runId, path, at), IMMEDIATE);
  },
});

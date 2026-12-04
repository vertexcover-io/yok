import { asc, eq } from "drizzle-orm";
import type { IArtifactRepository } from "../repositories.ts";
import * as tables from "../schema.ts";
import type { Db } from "./common.ts";

export const artifactRepository = (db: Db): IArtifactRepository => ({
  list: async (runId) =>
    db
      .select()
      .from(tables.artifacts)
      .where(eq(tables.artifacts.runId, runId))
      .orderBy(asc(tables.artifacts.createdAt))
      .all(),
});

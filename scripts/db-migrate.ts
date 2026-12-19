import { join } from "node:path";
import { runningServer } from "../packages/cli/src/client.ts";
import { MIGRATIONS, SESSION_MIGRATIONS, schemaOf } from "../packages/sdk/src/db.ts";
import { yokHome } from "../packages/sdk/src/registry.ts";
import { migrateHomeWithBackup } from "../packages/sdk/src/storage.ts";

const describeFile = (home: string, file: string, needed: number): string =>
  `${file} ${schemaOf(join(home, file))} -> ${needed}`;

// The dev home (YOK_HOME, else ~/.yok-dev) brought to this checkout's schema, never while the dev
// server runs: the server would keep the old schema open.
export const main = async (): Promise<number> => {
  const home = yokHome(false);
  const checkout = join(import.meta.dir, "..");
  const running = await runningServer(home);
  if (running !== null) {
    console.error(
      `the dev server is running (pid ${running.pid}); stop it first: yok-dev server stop`,
    );
    return 1;
  }
  const files = [
    describeFile(home, "yok.db", MIGRATIONS.length),
    describeFile(home, "sessions.db", SESSION_MIGRATIONS.length),
  ];
  console.log(`migrating ${home} with ${checkout}: ${files.join(", ")}`);
  try {
    migrateHomeWithBackup(home);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`migration failed; ${home} is back as it was: ${message}`);
    return 1;
  }
  console.log("migrated. Start the server: yok-dev server start");
  return 0;
};

if (import.meta.main) process.exitCode = await main();

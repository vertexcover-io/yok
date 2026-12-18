import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { runningServer, stopServer } from "../packages/cli/src/client.ts";
import { yokHome } from "../packages/sdk/src/registry.ts";

export type DevStep = Readonly<{ cwd: string; argv: readonly [string, ...string[]] }>;

// The commands that bring the pinned checkout at SOURCE to origin's newest commit and start the
// dev server on it. The server is stopped before the first of them runs.
export const devUpdateSteps = (
  source: string,
  origin: string,
  cloned: boolean,
): readonly DevStep[] => [
  cloned
    ? { cwd: source, argv: ["git", "pull", "--ff-only"] }
    : { cwd: dirname(source), argv: ["git", "clone", origin, source] },
  { cwd: source, argv: ["bun", "install", "--frozen-lockfile"] },
  { cwd: join(source, "packages", "cli"), argv: ["bun", "link"] },
  { cwd: source, argv: ["bun", "run", "db:migrate"] },
  { cwd: source, argv: ["bun", "run", "cli", "server", "restart"] },
];

const readOriginUrl = (checkout: string): string =>
  Bun.spawnSync(["git", "-C", checkout, "remote", "get-url", "origin"], { stdout: "pipe" })
    .stdout.toString()
    .trim();

// Runs STEPS in order and stops at the first that fails. HOME is made first: a first clone runs
// in it.
export const runDevSteps = (home: string, steps: readonly DevStep[]): number => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const { cwd, argv } of steps) {
    const done = Bun.spawnSync([...argv], { cwd, stdio: ["inherit", "inherit", "inherit"] });
    if (done.exitCode !== 0) {
      console.error(
        `dev:update stopped: ${argv.join(" ")} in ${cwd} exited with ${done.exitCode}. The dev server is stopped; start it: yok-dev server start`,
      );
      return 1;
    }
  }
  return 0;
};

// Puts the pinned checkout back at HEAD, the commit it had before the pull, with that commit's
// packages: a failed update then leaves yok-dev on the code that matches its db. --keep, not
// --hard: uncommitted edits in the checkout stay, and a reset that would lose one stops instead.
export const devRollbackSteps = (source: string, head: string): readonly DevStep[] => [
  { cwd: source, argv: ["git", "reset", "--keep", head] },
  { cwd: source, argv: ["bun", "install", "--frozen-lockfile"] },
];

// Runs STEPS, and ROLLBACK when one of them fails.
export const runDevUpdate = (
  home: string,
  steps: readonly DevStep[],
  rollback: readonly DevStep[],
): number => {
  if (runDevSteps(home, steps) === 0) return 0;
  if (rollback.length > 0 && runDevSteps(home, rollback) === 0) {
    console.error("the pinned checkout is back at the commit it had before the update");
  }
  return 1;
};

const headOf = (checkout: string): string =>
  Bun.spawnSync(["git", "-C", checkout, "rev-parse", "HEAD"], { stdout: "pipe" })
    .stdout.toString()
    .trim();

export const main = async (): Promise<number> => {
  const home = yokHome(false);
  const source = join(home, "source");
  const running = await runningServer(home);
  if (running !== null) await stopServer(running.pid);
  const cloned = existsSync(source);
  const steps = devUpdateSteps(source, readOriginUrl(join(import.meta.dir, "..")), cloned);
  const rollback = cloned ? devRollbackSteps(source, headOf(source)) : [];
  // Rolled back only up to the migration: the old code cannot open a migrated yok.db.
  const migrated = steps.findIndex(({ argv }) => argv.includes("db:migrate")) + 1;
  if (runDevUpdate(home, steps.slice(0, migrated), rollback) !== 0) return 1;
  if (runDevSteps(home, steps.slice(migrated)) !== 0) return 1;
  console.log(`yok-dev now runs from ${source}`);
  return 0;
};

if (import.meta.main) process.exitCode = await main();

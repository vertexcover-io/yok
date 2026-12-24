import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "index.ts");
const TIMEOUT_MS = 30_000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("yok audit", () => {
  test.each([
    ["--run with --from and --to", ["--run", "r1", "--from", "2026-12-19", "--to", "2026-12-25"]],
    ["a lone --from", ["--from", "2026-12-19"]],
    ["no --run, --from or --to", []],
  ])(
    "SC9905: %s is refused before the server is called, and no home is made",
    (_name, flags) => {
      const home = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-audit-e2e-"))), "home");
      dirs.push(join(home, ".."));
      const run = spawnSync("bun", ["--env-file=/dev/null", CLI, "audit", "weekly", ...flags], {
        env: { ...process.env, TMUX: undefined, YOK_HOME: home },
        encoding: "utf8",
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(
        "give --run RUN for a per-run audit, or --from DATE and --to DATE for a weekly one",
      );
      expect(existsSync(join(home, "yok.db"))).toBe(false);
    },
    TIMEOUT_MS,
  );
});

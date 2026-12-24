import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "@yok/sdk/internal";

const CLI = join(import.meta.dir, "index.ts");
const TIMEOUT_MS = 30_000;

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeRepo = (name: string): string => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-audit-e2e-repo-"))), name);
  dirs.push(join(dir, ".."));
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".yok/\n");
  writeFileSync(join(dir, "orchestrate.config.json"), '{ "version": 2 }\n');
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const yok = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
  const run = spawnSync("bun", ["--env-file=/dev/null", CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
};

const AT = "2026-12-20T10:00:00.000Z";
const draft = (id: string) => ({
  id,
  project: "repo",
  workflow: "task",
  workflowPath: "/abs/task.yaml",
  inputs: {},
  sessions: [],
  name: null,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: AT,
});
const fixOn = (metric: string, state: "need approval" | "not clear", rowId: string) => ({
  metric,
  repo: "yok",
  rows: [rowId],
  kind: "skill" as const,
  state,
  details: {
    problem: `${metric} is slow`,
    proof: {
      rows: [{ id: rowId, why: "far over its limit" }],
      runs: [],
      sessions: [],
      comments: [],
    },
    solution:
      metric === "review-misses"
        ? { file: "skills/code-review/SKILL.md", diff: "+check tests" }
        : null,
  },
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

  test(
    "SC9915: a person lists the saved fixes, narrows them, lists another project's, and reads one",
    async () => {
      const repo = makeRepo("repo");
      const other = makeRepo("other");
      const home = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-audit-e2e-home-"))), "home");
      const socket = `yok-e2e-${randomUUID()}`;
      const env = {
        ...process.env,
        TMUX: undefined,
        TMUX_PANE: undefined,
        YOK_HOME: home,
        YOK_TMUX_SOCKET: socket,
      };
      cleanups.push(() => {
        spawnSync("bun", ["--env-file=/dev/null", CLI, "server", "stop"], { env });
        spawnSync("tmux", ["-L", socket, "kill-server"]);
        rmSync(join(home, ".."), { recursive: true, force: true });
      });
      expect(yok(repo, env, "project", "add").code).toBe(0);
      expect(yok(other, env, "project", "add").code).toBe(0);
      yok(repo, env, "server", "stop");

      const storage = openStorage(home);
      for (const id of ["r-measured", "r-per-run", "r-weekly"])
        await storage.runs.addRun(draft(id));
      const measured = await storage.audits.start({
        runId: "r-per-run",
        project: "repo",
        audit: "standard",
        forRun: "r-measured",
        periodStart: "2026-12-20T09:00:00.000Z",
        periodEnd: "2026-12-20T11:00:00.000Z",
      });
      const row = (metric: string) => ({
        repo: "",
        metric,
        workflow: "task",
        stage: "qa",
        value: 9,
        status: "failed" as const,
        reason: null,
        details: null,
      });
      await storage.audits.saveMetrics(measured.id, [row("duration"), row("review-misses")]);
      const weekly = await storage.audits.start({
        runId: "r-weekly",
        project: "repo",
        audit: "weekly",
        forRun: "",
        periodStart: "2026-12-19T00:00:00.000Z",
        periodEnd: "2026-12-26T00:00:00.000Z",
      });
      const rows = await storage.audits.listFailedRows({
        project: "repo",
        workflows: ["task"],
        metrics: ["duration", "review-misses"],
        from: "2026-12-19T00:00:00.000Z",
        to: "2026-12-26T00:00:00.000Z",
      });
      const rowOf = (metric: string) => rows.find((each) => each.metric === metric)?.id ?? "";
      await storage.audits.saveFixes(weekly.id, [
        fixOn("review-misses", "need approval", rowOf("review-misses")),
        fixOn("duration", "not clear", rowOf("duration")),
      ]);
      await storage.close();

      const all = yok(repo, env, "audit", "fixes");
      expect(all.code).toBe(0);
      expect(all.stdout).toMatch(/review-misses\s+skill\s+1\s+review-misses is slow/);
      expect(all.stdout).toMatch(/duration\s+skill\s+1\s+duration is slow/);
      const narrowed = yok(repo, env, "audit", "fixes", "--metric", "review-misses");
      expect(narrowed.stdout).toContain("review-misses is slow");
      expect(narrowed.stdout).not.toContain("duration is slow");
      expect(yok(repo, env, "audit", "fixes", "--project", "other").stdout.trim()).toBe("no fixes");

      const line = all.stdout.split("\n").find((each) => each.includes("review-misses is slow"));
      const id = line?.match(/f-[0-9a-f]{8}/)?.[0] ?? "";
      const shown = yok(repo, env, "audit", "fix", id);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain("far over its limit");
      expect(shown.stdout).toContain(`${rowOf("review-misses")}  review-misses  task/qa`);
      expect(shown.stdout).toContain("Diff of skills/code-review/SKILL.md:");
      const missing = yok(repo, env, "audit", "fix", "f-missing");
      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toContain("f-missing");
    },
    TIMEOUT_MS,
  );
});

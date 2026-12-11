import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Config, loadConfig, type MetricInput, type MetricRow } from "@yok/sdk";
import * as z from "zod";
import {
  measureCoverage,
  parseChangedLines,
  parseLcov,
} from "../skills/run-tests/scripts/coverage.ts";

const CheckoutsSchema = z.looseObject({
  repos: z.array(z.looseObject({ name: z.string(), path: z.string(), base: z.string() })),
});
type Checkout = z.infer<typeof CheckoutsSchema>["repos"][number];

// A big change's diff is megabytes; spawnSync's 1 MB default would cut it off.
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

// cwd is relative to the repo's folder, as config commands are
type Coverage = Readonly<{ command: string; cwd: string; timeoutSeconds: number }>;

// Each package's coverage command, with {COVERAGE_DIR} still in it. Config loads every command
// as an object.
const findCoverageCommands = (config: Config): ReadonlyMap<string, Coverage> =>
  new Map(
    Object.entries(config.packages).flatMap(([name, pkg]) => {
      const entry = pkg.commands.coverage;
      if (entry === undefined || entry === null) return [];
      const coverage = {
        command: entry.command,
        cwd: entry.cwd ?? ".",
        timeoutSeconds: entry.timeoutSeconds ?? pkg.timeoutSeconds,
      };
      return [[name, coverage] as const];
    }),
  );

// One package's lcov report, or null when its command wrote none.
const runCoverage = (repo: string, coverage: Coverage): string | null => {
  const dir = mkdtempSync(join(tmpdir(), "yok-coverage-"));
  try {
    spawnSync("sh", ["-c", coverage.command.replaceAll("{COVERAGE_DIR}", dir)], {
      cwd: resolve(repo, coverage.cwd),
      timeout: coverage.timeoutSeconds * 1000,
      stdio: "ignore",
    });
    const report = join(dir, "lcov.info");
    return existsSync(report) ? readFileSync(report, "utf8") : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// The lines BASE..HEAD changed, or null with git's error when the diff failed.
const diffChangedLines = (path: string, base: string) => {
  const diff = spawnSync("git", ["diff", "-U0", base, "HEAD"], {
    cwd: path,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  if (diff.status !== 0) return { error: `git diff failed: ${diff.stderr.trim()}` } as const;
  return { changed: parseChangedLines(diff.stdout) } as const;
};

const measureRepo = async ({ name, path, base }: Checkout): Promise<MetricRow> => {
  const config = await loadConfig(path);
  const commands = config.ok ? findCoverageCommands(config.value) : new Map<string, Coverage>();
  if (commands.size === 0) return { repo: name, value: null, reason: "no coverage command" };
  const reports = [...commands].map(
    ([pkg, coverage]) => [pkg, runCoverage(path, coverage)] as const,
  );
  const uncovered = config.ok
    ? Object.keys(config.value.packages).filter((pkg) => !commands.has(pkg))
    : [];
  const packages = Object.fromEntries([
    ...reports.map(([pkg, report]) => [pkg, report === null ? "wrote no lcov report" : "measured"]),
    ...uncovered.map((pkg) => [pkg, "no coverage command"]),
  ]);
  const missing = reports.flatMap(([pkg, report]) => (report === null ? [pkg] : []));
  if (missing.length > 0) {
    const reason = `${missing.join(", ")} wrote no lcov report`;
    return { repo: name, value: null, reason, details: { packages } };
  }
  const diff = diffChangedLines(path, base);
  if ("error" in diff) {
    return { repo: name, value: null, reason: diff.error, details: { packages } };
  }
  const lcov = parseLcov(reports.map(([, report]) => report).join("\n"), path);
  const { coverageChanged, changedLines } = measureCoverage(lcov, diff.changed);
  const details = { changedLines, packages };
  if (coverageChanged === null) {
    return { repo: name, value: null, reason: "no changed lines", details };
  }
  return { repo: name, value: coverageChanged, details };
};

// One row per repo: the percent of the lines the run changed that the repo's tests run.
export const measure = async ({ needs }: MetricInput): Promise<readonly MetricRow[]> => {
  const { repos } = CheckoutsSchema.parse(needs["audit-workspace"]);
  const rows: MetricRow[] = [];
  // one repo at a time: two suites at once would fight over the machine
  for (const repo of repos) rows.push(await measureRepo(repo));
  return rows;
};

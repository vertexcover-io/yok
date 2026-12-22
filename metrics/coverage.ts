import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type CheckoutConfig,
  type Config,
  loadCheckoutConfig,
  type MetricInput,
  type MetricRow,
} from "@yok/sdk";
import * as z from "zod";
import {
  measureCoverage,
  parseChangedLines,
  parseLcov,
} from "../skills/run-tests/scripts/coverage.ts";
import { printRows } from "./schemas.ts";

// Run as a script from the project root: yok orchestrate script metrics/coverage.ts, with
// { run, needs } as JSON on stdin, needs holding audit-workspace's checkouts; prints one row per
// repo.

const CheckoutsSchema = z.looseObject({
  repos: z.array(z.looseObject({ name: z.string(), path: z.string(), base: z.string() })),
});
type Checkout = z.infer<typeof CheckoutsSchema>["repos"][number];

// A big change's diff is megabytes; spawnSync's 1 MB default would cut it off.
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

// cwd is relative to the repo's folder, as config commands are
type Coverage = Readonly<{ command: string; cwd: string; timeoutSeconds: number }>;

type Package = Config["packages"][string];

// One package of the repo: its coverage command (with {COVERAGE_DIR} still in it), or null, and
// the folder of the repo its changed lines sit in, "" for the whole repo.
type RepoPackage = Readonly<{ name: string; coverage: Coverage | null; folder: string }>;

const findCoverage = (pkg: Package): Coverage | null => {
  const entry = pkg.commands.coverage;
  if (entry === undefined || entry === null) return null;
  return {
    command: entry.command,
    cwd: entry.cwd ?? ".",
    timeoutSeconds: entry.timeoutSeconds ?? pkg.timeoutSeconds,
  };
};

// A mono repo holds every package, each under its path; a multi-layout repo is the one package
// named as the repo.
const findPackages = (project: CheckoutConfig, repo: string): readonly RepoPackage[] => {
  const { config } = project;
  if (config.workspace.layout === "multi") {
    const pkg = config.packages[repo];
    return pkg === undefined ? [] : [{ name: repo, coverage: findCoverage(pkg), folder: "" }];
  }
  return Object.entries(config.packages).map(([name, pkg]) => ({
    name,
    coverage: findCoverage(pkg),
    folder: pkg.path === "." ? "" : pkg.path.replace(/\/$/, ""),
  }));
};

// A report's SF: paths made absolute from the folder its command ran in, so reports from
// commands run in different folders all read against the repo.
const absoluteSources = (report: string, cwd: string): string =>
  report.replace(/^SF:(.*)$/gm, (_line, file: string) => `SF:${resolve(cwd, file.trim())}`);

// One package's lcov report, or null when its command wrote none.
const runCoverage = (repo: string, coverage: Coverage): string | null => {
  const dir = mkdtempSync(join(tmpdir(), "yok-coverage-"));
  const cwd = resolve(repo, coverage.cwd);
  try {
    spawnSync("sh", ["-c", coverage.command.replaceAll("{COVERAGE_DIR}", dir)], {
      cwd,
      timeout: coverage.timeoutSeconds * 1000,
      stdio: "ignore",
    });
    const report = join(dir, "lcov.info");
    return existsSync(report) ? absoluteSources(readFileSync(report, "utf8"), cwd) : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// The lines BASE..HEAD changed, or null with git's error when the diff failed. The flags keep
// paths plain and uncolored whatever the repo's git settings, as parseChangedLines reads them.
const diffChangedLines = (path: string, base: string) => {
  const args = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0"];
  const diff = spawnSync("git", [...args, base, "HEAD"], {
    cwd: path,
    encoding: "utf8",
    maxBuffer: GIT_OUTPUT_LIMIT,
  });
  if (diff.status !== 0) return { error: `git diff failed: ${diff.stderr.trim()}` } as const;
  return { changed: parseChangedLines(diff.stdout) } as const;
};

type Changed = ReturnType<typeof parseChangedLines>;

// Whether FILE is under FOLDER, every file being under "". The trailing / keeps packages/sdk from
// matching packages/sdk-extra.
const isUnder = (file: string, folder: string): boolean =>
  folder === "" || file.startsWith(`${folder}/`);

// The changed lines of the files under FOLDER.
const changedIn = (changed: Changed, folder: string): Changed =>
  new Map([...changed].filter(([file]) => isUnder(file, folder)));

// The changed lines PKG owns: its files that no deeper package of PACKAGES holds, so a root
// package at . owns only the files outside the repo's other packages.
const ownedBy = (changed: Changed, pkg: RepoPackage, packages: readonly RepoPackage[]): Changed => {
  const deeper = packages.filter(
    ({ folder }) => folder.length > pkg.folder.length && isUnder(folder, pkg.folder),
  );
  return new Map(
    [...changedIn(changed, pkg.folder)].filter(
      ([file]) => !deeper.some(({ folder }) => isUnder(file, folder)),
    ),
  );
};

type Lcov = ReturnType<typeof parseLcov>;

// One package's own percent of its changed lines covered, or why it has none.
const describePackage = (pkg: RepoPackage, lcov: Lcov | null, changed: Changed | null) => {
  if (pkg.coverage === null) return { reason: "no coverage command" };
  if (lcov === null) return { reason: "wrote no lcov report" };
  if (changed === null) return { reason: "git diff failed" };
  const { coverageChanged, changedLines } = measureCoverage(lcov, changedIn(changed, pkg.folder));
  if (coverageChanged === null) return { reason: "no changed lines" };
  return { coverage: coverageChanged, changedLines };
};

const measureRepo = (project: CheckoutConfig, { name, path, base }: Checkout): MetricRow => {
  const repoPackages = findPackages(project, name);
  const reports = new Map(
    repoPackages.flatMap(({ name: pkg, coverage }) =>
      coverage === null ? [] : [[pkg, runCoverage(path, coverage)] as const],
    ),
  );
  if (reports.size === 0) return { repo: name, value: null, reason: "no coverage command" };
  const diff = diffChangedLines(path, base);
  const changed = "error" in diff ? null : diff.changed;
  const packages = Object.fromEntries(
    repoPackages.map((pkg) => {
      const report = reports.get(pkg.name) ?? null;
      const lcov = report === null ? null : parseLcov(report, path);
      return [pkg.name, describePackage(pkg, lcov, changed)];
    }),
  );
  const missing = [...reports].flatMap(([pkg, report]) => (report === null ? [pkg] : []));
  if (missing.length > 0) {
    const reason = `${missing.join(", ")} wrote no lcov report`;
    return { repo: name, value: null, reason, details: { packages } };
  }
  if ("error" in diff) {
    return { repo: name, value: null, reason: diff.error, details: { packages } };
  }
  // its changed lines are in no report, so the repo's percent would leave them out
  const unmeasured = repoPackages.filter(
    (pkg) => pkg.coverage === null && ownedBy(diff.changed, pkg, repoPackages).size > 0,
  );
  if (unmeasured.length > 0) {
    const names = unmeasured.map((pkg) => pkg.name).join(", ");
    const reason = `${names} ${unmeasured.length > 1 ? "have" : "has"} changed lines but no coverage command`;
    return { repo: name, value: null, reason, details: { packages } };
  }
  const lcov = parseLcov([...reports.values()].join("\n"), path);
  const { coverageChanged, changedLines } = measureCoverage(lcov, diff.changed);
  const details = { changedLines, packages };
  if (coverageChanged === null) {
    return { repo: name, value: null, skip: true, reason: "no changed lines", details };
  }
  return { repo: name, value: coverageChanged, details };
};

// One row per repo: the percent of the lines the run changed that the repo's tests run, with each
// package's own percent in its details. The node's cwd is the audit run's, the project root.
export const measure = async (
  { needs }: MetricInput,
  context: Readonly<{ cwd: string }>,
): Promise<readonly MetricRow[]> => {
  const { repos } = CheckoutsSchema.parse(needs["audit-workspace"]);
  const project = await loadCheckoutConfig(context.cwd);
  if (!project.ok) {
    return repos.map(({ name }) => ({ repo: name, value: null, reason: project.error }));
  }
  // one repo at a time: two suites at once would fight over the machine
  return repos.map((repo) => measureRepo(project.value, repo));
};

// yok orchestrate script imports the file and calls main; bun FILE runs it as the main module.
export const main = (): Promise<void> => printRows(measure);

if (import.meta.main) await main();

#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { NonEmptyStringSchema } from "@yok/sdk";
import * as z from "zod";

const PercentSchema = z.number().min(0).max(100).nullable();

export const RunTestsRepoSchema = z
  .strictObject({
    repo: NonEmptyStringSchema,
    coverage: PercentSchema,
    coverageChanged: PercentSchema,
    // the plan's commands the agent could not run, by name, and why
    skipped: z.array(
      z.strictObject({ command: NonEmptyStringSchema, reason: NonEmptyStringSchema }),
    ),
    // why each null above was not measured
    notMeasured: z.partialRecord(z.enum(["coverage", "coverageChanged"]), NonEmptyStringSchema),
    // the steps that broke; any one makes the audit partial
    errors: z.array(NonEmptyStringSchema),
  })
  .refine(
    (repo) =>
      (["coverage", "coverageChanged"] as const).every(
        (field) => repo[field] !== null || repo.notMeasured[field] !== undefined,
      ),
    "every null value has its reason in notMeasured",
  );
export type RunTestsRepo = z.infer<typeof RunTestsRepoSchema>;

export const RunTestsOutputSchema = z.strictObject({ repos: z.array(RunTestsRepoSchema).min(1) });
export type RunTestsOutput = z.infer<typeof RunTestsOutputSchema>;
export const schemas = { "run-tests.output.v1": RunTestsOutputSchema };

// lcov: SF:FILE opens a file's record and DA:LINE,HITS is one measured line. A merged report can
// hold several records for one file, so a repeated file adds to its lines and hits add up.
// A record outside ROOT is skipped: a test's temp fixtures and code loaded from another checkout
// are not the repo's code, and on yok they were a quarter of the lines, pulling 89.5% to 76.8%.
export const parseLcov = (
  text: string,
  root: string,
): ReadonlyMap<string, ReadonlyMap<number, number>> => {
  const files = new Map<string, Map<number, number>>();
  let current: Map<number, number> | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("SF:")) {
      const path = relative(root, resolve(root, line.slice(3).trim()));
      if (path.startsWith("..") || isAbsolute(path)) {
        current = undefined;
        continue;
      }
      current = files.get(path) ?? new Map();
      files.set(path, current);
      continue;
    }
    const hit = /^DA:(\d+),(\d+)/.exec(line);
    if (hit !== null && current !== undefined) {
      const at = Number(hit[1]);
      current.set(at, (current.get(at) ?? 0) + Number(hit[2]));
    }
  }
  return files;
};

// git diff -U0: "+++ b/FILE" names a file and "@@ -A +START,COUNT @@" the lines it added or changed.
export const parseChangedLines = (diff: string): ReadonlyMap<string, ReadonlySet<number>> => {
  const changed = new Map<string, Set<number>>();
  let current: Set<number> | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4);
      current = path === "/dev/null" ? undefined : new Set();
      if (current !== undefined) changed.set(path.replace(/^b\//, ""), current);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk === null || current === undefined) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let at = start; at < start + count; at++) current.add(at);
  }
  return changed;
};

const toPercent = (covered: number, total: number): number | null =>
  total === 0 ? null : Math.round((covered / total) * 1000) / 10;

export const measureCoverage = (
  lcov: ReadonlyMap<string, ReadonlyMap<number, number>>,
  changed: ReadonlyMap<string, ReadonlySet<number>>,
): Readonly<{ coverage: number | null; coverageChanged: number | null; changedLines: number }> => {
  const lines = [...lcov].flatMap(([file, hits]) =>
    [...hits].map(([line, count]) => ({ file, line, count })),
  );
  const touched = lines.filter(({ file, line }) => changed.get(file)?.has(line) === true);
  return {
    coverage: toPercent(lines.filter(({ count }) => count > 0).length, lines.length),
    coverageChanged: toPercent(touched.filter(({ count }) => count > 0).length, touched.length),
    changedLines: touched.length,
  };
};

// git's empty tree: a repo with no commit before the period counts every line as changed.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

// A busy week's diff is megabytes; spawnSync's 1 MB default cut it off and failed with no output.
const GIT_OUTPUT_LIMIT = 256 * 1024 * 1024;

const git = (cwd: string, args: readonly string[]) =>
  spawnSync("git", [...args], { cwd, encoding: "utf8", maxBuffer: GIT_OUTPUT_LIMIT });

// What went wrong running git: its own message, or why it never ran or was cut off.
const gitFailure = (step: string, ran: ReturnType<typeof git>): string =>
  `git ${step} failed: ${ran.stderr?.trim() || ran.error?.message || `exit ${ran.status}`}\n`;

const USAGE = "usage: coverage LCOV... --repo WORKTREE --since ISO_TIME\n";

export const main = async (argv: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: { repo: { type: "string" }, since: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length === 0 || values.repo === undefined || values.since === undefined) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  // --first-parent: a merged branch's commits dated before the period are still the period's work.
  const before = git(values.repo, [
    "rev-list",
    "-1",
    "--first-parent",
    `--before=${values.since}`,
    "HEAD",
  ]);
  if (before.status !== 0) {
    process.stderr.write(gitFailure("rev-list", before));
    process.exitCode = 1;
    return;
  }
  const base = before.stdout.trim() || EMPTY_TREE;
  // The user's color and path-quoting settings would hide the "+++ b/FILE" lines from the parser.
  const diff = git(values.repo, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--no-color",
    "-U0",
    base,
    "HEAD",
  ]);
  if (diff.status !== 0) {
    process.stderr.write(gitFailure("diff", diff));
    process.exitCode = 1;
    return;
  }
  const merged = positionals.map((path) => readFileSync(path, "utf8")).join("\n");
  const lcov = parseLcov(merged, values.repo);
  const measured = measureCoverage(lcov, parseChangedLines(diff.stdout));
  process.stdout.write(`${JSON.stringify({ base, ...measured })}\n`);
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  type AuditTests,
  type AuditTestsRepo,
  type CiFlaky,
  type Config,
  HealthOutputSchema,
  loadConfigOrDefault,
  NonEmptyStringSchema,
  TEST_TYPES,
} from "@yok/sdk";
import * as z from "zod";
import { CI_PROVIDERS, type CiStep } from "./ci/index.ts";
import { type JunitCase, readJunit } from "./junit.ts";
import {
  formatKey,
  keysMatch,
  pickRunner,
  quote,
  type Runner,
  type RunnerHelpers,
  type TestKey,
} from "./runners/index.ts";

const RUNS = 3;
// A script that calls a script that calls ... stops here; a loop in package.json would not.
const MAX_DEPTH = 5;

const PlannedCommandSchema = z.strictObject({
  name: NonEmptyStringSchema,
  // absolute; the lines cd into it
  cwd: NonEmptyStringSchema,
  run: NonEmptyStringSchema,
  runner: NonEmptyStringSchema.nullable(),
  type: z.enum(TEST_TYPES).nullable(),
  // the CI step it came from, for CI health to read that step's log
  ci: z.strictObject({ workflow: z.string(), job: z.string(), step: z.string() }).nullable(),
  // where its runs write: FOLDER/runN/{report.xml,output.log,exit} and FOLDER/coverage/lcov.info
  folder: NonEmptyStringSchema,
  // runs 1 to 3, then the coverage run when the runner has one
  lines: z.array(NonEmptyStringSchema).min(RUNS),
  lcov: NonEmptyStringSchema.nullable(),
});
export type PlannedCommand = z.infer<typeof PlannedCommandSchema>;

export const TestPlanSchema = z.strictObject({
  repos: z.array(
    z.strictObject({
      repo: NonEmptyStringSchema,
      worktreeDir: NonEmptyStringSchema,
      source: z.enum(["config", "ci", "packages", "none"]),
      // repo-relative globs marking integration and e2e test files, from the packages' testTypes
      typeGlobs: z.partialRecord(z.enum(["integration", "e2e"]), z.array(z.string())),
      commands: z.array(PlannedCommandSchema),
    }),
  ),
});
export type TestPlan = z.infer<typeof TestPlanSchema>;

type Found = Readonly<{
  name: string;
  run: string;
  cwd: string;
  runner?: string | undefined;
  type?: (typeof TEST_TYPES)[number] | undefined;
  ci?: CiStep;
  script?: string | null;
}>;

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "tests";

const readScripts = (dir: string): Readonly<Record<string, string>> => {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return {};
  const parsed = z
    .looseObject({ scripts: z.record(z.string(), z.string()).default({}) })
    .safeParse(JSON.parse(readFileSync(file, "utf8")));
  return parsed.success ? parsed.data.scripts : {};
};

// The workspace packages a turbo call fans out to: the root package.json's workspaces globs.
const workspaceDirs = (repoDir: string): readonly string[] => {
  const parsed = z
    .looseObject({
      workspaces: z
        .union([z.array(z.string()), z.looseObject({ packages: z.array(z.string()) })])
        .optional(),
    })
    .safeParse(JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")));
  const workspaces = parsed.success ? parsed.data.workspaces : undefined;
  const globs = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
  return globs
    .flatMap((glob) =>
      [...new Bun.Glob(`${glob}/package.json`).scanSync({ cwd: repoDir, onlyFiles: true })].map(
        (file) => file.replace(/\/package\.json$/, ""),
      ),
    )
    .sort();
};

const SCRIPT_CALL = /^(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?([\w:.-]+)(.*)$/;
const BUN_RUN = /^bun\s+run\s+(?:--cwd[= ](\S+)\s+)?([\w:.-]+)(.*)$/;
const TURBO = /^(?:npx\s+|bunx\s+)?turbo\s+(?:run\s+)?([\w:.-]+)(.*)$/;

type Expanded = Readonly<{ run: string; cwd: string; script: string | null }>;

const expandPart = (
  repoDir: string,
  part: string,
  cwd: string,
  script: string | null,
  depth: number,
): readonly Expanded[] => {
  if (depth >= MAX_DEPTH) return [{ run: part, cwd, script }];
  const turbo = TURBO.exec(part);
  if (turbo !== null) {
    const name = turbo[1] ?? "";
    return workspaceDirs(repoDir).flatMap((dir) => {
      const body = readScripts(join(repoDir, dir))[name];
      return body === undefined
        ? []
        : expandCommand(repoDir, body, dir, `${dir}:${name}`, depth + 1);
    });
  }
  const bunRun = BUN_RUN.exec(part);
  const call = bunRun === null ? SCRIPT_CALL.exec(part) : null;
  const at = bunRun?.[1] === undefined ? cwd : join(cwd, bunRun[1]);
  const name = bunRun?.[2] ?? call?.[1];
  const extra = (bunRun?.[3] ?? call?.[2] ?? "").replace(/^\s*--\s/, " ").trimEnd();
  const body = name === undefined ? undefined : readScripts(join(repoDir, at))[name];
  if (name === undefined || body === undefined) return [{ run: part, cwd, script }];
  return expandCommand(repoDir, `${body}${extra}`, at, name, depth + 1);
};

// One CI or script line, opened into the commands it really runs: split at && and new lines,
// with each package-script call replaced by the script's own text. A `cd DIR` part moves the
// parts after it. cwd is repo-relative.
export const expandCommand = (
  repoDir: string,
  line: string,
  cwd: string,
  script: string | null = null,
  depth = 0,
): readonly Expanded[] =>
  line
    .split(/\n|&&/)
    .map((part) => part.trim())
    .filter((part) => part !== "" && !part.startsWith("#"))
    .reduce<Readonly<{ at: string; expanded: readonly Expanded[] }>>(
      ({ at, expanded }, part) => {
        const cd = /^cd\s+([^\s;|&]+)$/.exec(part)?.[1];
        return cd === undefined
          ? { at, expanded: expanded.concat(expandPart(repoDir, part, at, script, depth)) }
          : { at: join(at, cd), expanded };
      },
      { at: cwd, expanded: [] },
    ).expanded;

// Several commands from one step or script get -2, -3 ...; a name already taken gets the next.
const nameAll = (
  found: readonly Omit<Found, "name">[],
  base: (item: Omit<Found, "name">) => string,
): readonly Found[] =>
  found.reduce<Found[]>((named, item) => {
    const wanted = slug(base(item));
    const taken = (name: string) => named.some((other) => other.name === name);
    const name = taken(wanted)
      ? ([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${wanted}-${n}`).find((n) => !taken(n)) ??
        `${wanted}-${named.length}`)
      : wanted;
    named.push({ ...item, name });
    return named;
  }, []);

// One suite reached from several steps or scripts is run once: the first keeps it.
const uniqueByRunAndCwd = <T extends Readonly<{ run: string; cwd: string }>>(
  items: readonly T[],
): readonly T[] =>
  items.filter(
    (item, index, all) =>
      all.findIndex((other) => other.run === item.run && other.cwd === item.cwd) === index,
  );

// A CI line is run with report flags appended, so it counts only when a test runner is the
// program it starts, after env settings and a launcher: never an install, nor after a ;.
const STARTS_A_RUNNER =
  /^(?:\w+=\S*\s+)*(?:(?:npx|bunx|yarn|pnpm\s+(?:exec|dlx)|uv\s+run|poetry\s+run)\s+)?(?:\S*\/)?(?:bun\s+test\b|node\s|python3?(?:\s+-[A-Za-z]+)*\s+(?:-m\s+(?:pytest|unittest)\b|\S*test[^\s/]*\.py\b)|vitest\b|jest\b|pytest\b)[^;|]*$/;

const fromCi = async (repoDir: string): Promise<readonly Found[]> => {
  const steps = (
    await Promise.all(Object.values(CI_PROVIDERS).map((ci) => ci.testSteps(repoDir)))
  ).flat();
  // a ${{ }} expression only GitHub can fill in; run as written it would test something else
  const runnable = steps.filter((step) => !step.run.includes("${{"));
  const found = runnable.flatMap((step) =>
    expandCommand(repoDir, step.run, step.cwd)
      .filter(
        (expanded) => STARTS_A_RUNNER.test(expanded.run) && pickRunner(expanded.run) !== undefined,
      )
      .map((expanded) => ({ ...expanded, ci: step })),
  );
  return nameAll(uniqueByRunAndCwd(found), (item) => item.script ?? item.ci?.step ?? "ci");
};

const fromPackages = (repoDir: string, config: Config): readonly Found[] => {
  const scripts = Object.entries(readScripts(repoDir)).filter(
    ([name]) => name === "test" || name.startsWith("test:"),
  );
  const fromScripts = scripts.flatMap(([name, body]) =>
    expandCommand(repoDir, body, ".", name).filter(
      (expanded) => pickRunner(expanded.run) !== undefined,
    ),
  );
  const fromTestAll = Object.values(config.packages).flatMap((pkg) => {
    const command = pkg.commands.testAll;
    if (command === null || command === undefined) return [];
    return [
      {
        run: command.command,
        cwd: command.cwd ?? pkg.path,
        script: `${pkg.path}:testAll`,
        runner: pkg.runner,
      },
    ];
  });
  return nameAll(
    uniqueByRunAndCwd([...fromScripts, ...fromTestAll]),
    (item) => item.script ?? "tests",
  );
};

const findCommands = async (
  repoDir: string,
  config: Config,
): Promise<Readonly<{ source: TestPlan["repos"][number]["source"]; found: readonly Found[] }>> => {
  if (config.tests !== undefined) {
    return {
      source: "config",
      found: config.tests.commands.map((command) => ({ ...command, cwd: command.cwd ?? "." })),
    };
  }
  const ci = await fromCi(repoDir);
  if (ci.length > 0) return { source: "ci", found: ci };
  const packages = fromPackages(repoDir, config);
  return { source: packages.length > 0 ? "packages" : "none", found: packages };
};

// Every line saves the command's output, then "EXIT_CODE SECONDS" in exit, whatever happened.
const runLine = (cwd: string, command: string, out: string): string =>
  `s=$(date +%s); mkdir -p ${quote(out)} && cd ${quote(cwd)} && (${command}) > ${quote(join(out, "output.log"))} 2>&1; echo "$? $(($(date +%s) - s))" > ${quote(join(out, "exit"))}`;

const planCommand = (
  repoDir: string,
  repoFolder: string,
  found: Found,
  helpers: RunnerHelpers,
  seeds: readonly number[],
): PlannedCommand => {
  const runner: Runner | undefined = pickRunner(found.run, found.runner);
  const cwd = resolve(repoDir, found.cwd);
  const folder = join(repoFolder, found.name);
  const runs = seeds.map((seed, index) => {
    const out = join(folder, `run${index + 1}`);
    const command =
      runner === undefined
        ? found.run
        : runner.junit(found.run, join(out, "report.xml"), seed, helpers);
    return runLine(cwd, command, out);
  });
  const coverageDir = join(folder, "coverage");
  const coverage = runner?.coverage(found.run, coverageDir) ?? null;
  return {
    name: found.name,
    cwd,
    run: found.run,
    runner: runner?.name ?? null,
    type: found.type ?? null,
    ci:
      found.ci === undefined
        ? null
        : { workflow: found.ci.workflow, job: found.ci.job, step: found.ci.step },
    folder,
    lines: coverage === null ? runs : [...runs, runLine(cwd, coverage, coverageDir)],
    lcov: coverage === null ? null : join(coverageDir, "lcov.info"),
  };
};

const typeGlobsOf = (config: Config): TestPlan["repos"][number]["typeGlobs"] => {
  const globs = (type: "integration" | "e2e") =>
    Object.values(config.packages).flatMap((pkg) =>
      (pkg.testTypes?.[type] ?? []).map((glob) => join(pkg.path, glob)),
    );
  return { integration: globs("integration"), e2e: globs("e2e") };
};

const randomSeeds = (): readonly number[] =>
  Array.from({ length: RUNS }, () => Math.floor(Math.random() * 1_000_000));

export const planTests = async (
  repos: readonly Readonly<{ name: string; worktreeDir: string }>[],
  dir: string,
  helpers: RunnerHelpers,
  seeds: readonly number[] = randomSeeds(),
): Promise<TestPlan> => ({
  repos: await Promise.all(
    repos.map(async (repo) => {
      const loaded = await loadConfigOrDefault(repo.worktreeDir);
      if (!loaded.ok) throw new Error(`audit tests: ${repo.name}: ${loaded.error}`);
      const { source, found } = await findCommands(repo.worktreeDir, loaded.value);
      const repoFolder = join(dir, repo.name);
      return {
        repo: repo.name,
        worktreeDir: repo.worktreeDir,
        source,
        typeGlobs: typeGlobsOf(loaded.value),
        commands: found.map((item) =>
          planCommand(repo.worktreeDir, repoFolder, item, helpers, seeds),
        ),
      };
    }),
  ),
});

// A report's file is relative to the command's cwd: vitest and jest write paths relative to the
// package they ran in.
export const repoPath = (worktreeDir: string, cwd: string, file: string): string =>
  relative(worktreeDir, resolve(cwd, file));

// run-tests' reply: what the agent measured itself, per repo.
const RunTestsReplySchema = z.object({
  repos: z.array(
    z.object({
      repo: NonEmptyStringSchema,
      coverage: z.number().nullable(),
      coverageChanged: z.number().nullable(),
      skipped: z.array(z.object({ command: NonEmptyStringSchema, reason: NonEmptyStringSchema })),
      notMeasured: z.object({
        coverage: z.string().optional(),
        coverageChanged: z.string().optional(),
      }),
      errors: z.array(NonEmptyStringSchema),
    }),
  ),
});

export const SortInputSchema = z.object({
  plan: TestPlanSchema,
  tests: RunTestsReplySchema,
  health: HealthOutputSchema,
});

type RunRead = Readonly<{
  seconds: number | null;
  // null when the run wrote no report
  cases: readonly JunitCase[] | null;
}>;

const readRun = (folder: string): RunRead => {
  const exit = join(folder, "exit");
  const report = join(folder, "report.xml");
  const [code, seconds] = existsSync(exit)
    ? readFileSync(exit, "utf8").trim().split(/\s+/).map(Number)
    : [];
  // a command that failed without a report never ran its suite, so its time says nothing
  const ran = code === 0 || existsSync(report);
  return {
    seconds: ran && seconds !== undefined && Number.isFinite(seconds) ? seconds : null,
    cases: existsSync(report) ? readJunit(readFileSync(report, "utf8")) : null,
  };
};

type Outcome = "pass" | "fail" | "skip" | "missing";
type Tested = Readonly<{
  command: string;
  file: string;
  name: string;
  key: TestKey;
  type: (typeof TEST_TYPES)[number];
  outcomes: readonly Outcome[];
  message: string;
  seconds: number;
}>;

const typeOf = (
  file: string,
  command: PlannedCommand,
  globs: TestPlan["repos"][number]["typeGlobs"],
): Tested["type"] => {
  if (command.type !== null) return command.type;
  if ((globs.e2e ?? []).some((glob) => new Bun.Glob(glob).match(file))) return "e2e";
  if ((globs.integration ?? []).some((glob) => new Bun.Glob(glob).match(file)))
    return "integration";
  return "unit";
};

// Each test of one command across its runs, by file and name; a run that lacks it is "missing".
const collectTests = (
  repo: TestPlan["repos"][number],
  command: PlannedCommand,
  runs: readonly RunRead[],
): readonly Tested[] => {
  const runner = pickRunner(command.run, command.runner ?? undefined);
  const byId = new Map<string, Tested>();
  runs.forEach((run, index) => {
    for (const test of run.cases ?? []) {
      // jest and vitest reports carry the file only as the classname
      const file = repoPath(
        repo.worktreeDir,
        command.cwd,
        test.file ?? (test.classname || command.name),
      );
      const id = `${file}\u0000${test.name}`;
      const known = byId.get(id) ?? {
        command: command.name,
        file,
        name: test.name,
        key: { file, ...(runner?.keyFromReport(test) ?? { path: [], leaf: test.name }) },
        type: typeOf(file, command, repo.typeGlobs),
        outcomes: runs.map(() => "missing" as Outcome),
        message: "",
        seconds: 0,
      };
      byId.set(id, {
        ...known,
        outcomes: known.outcomes.map((outcome, at) => (at === index ? test.outcome : outcome)),
        message: test.outcome === "fail" ? test.message : known.message,
        seconds: index === 0 ? known.seconds + test.seconds : known.seconds,
      });
    }
  });
  return [...byId.values()];
};

const SLOW_SHARE = 0.05;

const slowFiles = (tests: readonly Tested[]): AuditTestsRepo["slow"] => {
  const total = tests.reduce((sum, test) => sum + test.seconds, 0);
  if (total === 0) return [];
  const byFile = Map.groupBy(tests, (test) => test.file);
  return [...byFile.entries()]
    .map(([file, inFile]) => {
      const seconds = inFile.reduce((sum, test) => sum + test.seconds, 0);
      return { file, seconds: Math.round(seconds * 1000) / 1000, share: seconds / total };
    })
    .filter((file) => file.share >= SLOW_SHARE)
    .sort((a, b) => b.seconds - a.seconds);
};

// A file two commands run (scripts/ under node and under bun) is listed once, at its slowest.
const oncePerFile = (slow: AuditTestsRepo["slow"]): AuditTestsRepo["slow"] =>
  [...Map.groupBy(slow, (entry) => entry.file).values()]
    .map((entries) =>
      entries.reduce((slowest, entry) => (entry.seconds > slowest.seconds ? entry : slowest)),
    )
    .sort((a, b) => b.seconds - a.seconds);

type Reply = z.infer<typeof RunTestsReplySchema>["repos"][number];

const measureCommand = (
  repo: TestPlan["repos"][number],
  command: PlannedCommand,
  skipped: ReadonlyMap<string, string>,
) => {
  const runs = skipped.has(command.name)
    ? []
    : Array.from({ length: RUNS }, (_, index) => readRun(join(command.folder, `run${index + 1}`)));
  const reported =
    command.runner !== null && runs.length > 0 && runs.every((run) => run.cases !== null);
  const missing =
    command.runner === null
      ? []
      : runs.flatMap((run, index) =>
          run.cases === null ? [`${command.name} run ${index + 1} wrote no test report`] : [],
        );
  return {
    command,
    runs,
    reported,
    tests: reported ? collectTests(repo, command, runs) : [],
    missing,
  };
};

type Flaky = AuditTestsRepo["flaky"][number];

// Failing and flaky locally win; a test CI proved flaky is added only when every local run
// passed it or none ran it. Several PRs proving one test make one entry.
const addCiFlaky = (local: readonly Tested[], ciFlaky: readonly CiFlaky[]): readonly Flaky[] =>
  ciFlaky.reduce<readonly Flaky[]>((added, ci) => {
    const key: TestKey = { file: ci.file, path: ci.path, leaf: ci.leaf };
    const matches = local.filter((test) => keysMatch(key, test.key));
    if (matches.length > 1) return added;
    const match = matches[0];
    if (match?.outcomes.includes("fail")) return added;
    const proof = { pr: ci.pr, url: ci.url, sha: ci.sha };
    const entryKey = match === undefined ? ci.key : formatKey(match.key);
    const known = added.find((entry) => entry.key === entryKey);
    if (known !== undefined) {
      return added.map((entry) =>
        entry === known ? { ...entry, ci: [...(entry.ci ?? []), proof] } : entry,
      );
    }
    return [
      ...added,
      {
        command: match?.command ?? "ci",
        file: match?.file ?? ci.file ?? "unknown",
        name: match?.name ?? ci.leaf,
        key: entryKey,
        runs: ["fail", "pass"],
        source: "ci",
        ci: [proof],
      },
    ];
  }, []);

const sortRepo = (
  repo: TestPlan["repos"][number],
  reply: Reply | undefined,
  ciFlaky: readonly CiFlaky[],
): AuditTestsRepo => {
  const skipped = new Map((reply?.skipped ?? []).map((item) => [item.command, item.reason]));
  const measured = repo.commands.map((command) => measureCommand(repo, command, skipped));
  const allTests = measured.flatMap((item) => item.tests);
  const counted = measured.filter((item) => item.reported);
  const count = (type?: (typeof TEST_TYPES)[number]) =>
    allTests.filter((test) => type === undefined || test.type === type).length;
  const timed = measured
    .map((item) => item.runs[0]?.seconds ?? null)
    .filter((seconds): seconds is number => seconds !== null);
  const noTests =
    repo.commands.length === 0 ? "no test command was found" : "no command wrote a test report";
  const markedType = (type: "integration" | "e2e") =>
    repo.commands.some((command) => command.type === type) ||
    (repo.typeGlobs[type] ?? []).length > 0;
  const typeCount = (type: "integration" | "e2e") =>
    counted.length === 0 || !markedType(type) ? null : count(type);
  const unmarked = (type: "integration" | "e2e") =>
    counted.length === 0 ? noTests : `no test is marked ${type}`;
  const noReply = "run-tests reported nothing for this repo";
  const notMeasured = {
    ...(counted.length === 0 ? { all: noTests, unit: noTests } : {}),
    ...(typeCount("integration") === null ? { integration: unmarked("integration") } : {}),
    ...(typeCount("e2e") === null ? { e2e: unmarked("e2e") } : {}),
    ...(timed.length === 0 ? { seconds: noTests } : {}),
    ...(reply?.notMeasured.coverage === undefined ? {} : { coverage: reply.notMeasured.coverage }),
    ...(reply?.notMeasured.coverageChanged === undefined
      ? {}
      : { coverageChanged: reply.notMeasured.coverageChanged }),
    ...(reply === undefined ? { coverage: noReply, coverageChanged: noReply } : {}),
  };
  return {
    repo: repo.repo,
    commands: measured.map(({ command, reported, tests, runs }) => ({
      name: command.name,
      runner: command.runner,
      run: command.run,
      tests: reported ? tests.length : null,
      seconds: runs[0]?.seconds ?? null,
    })),
    tests: {
      all: counted.length === 0 ? null : count(),
      unit: counted.length === 0 ? null : count("unit"),
      integration: typeCount("integration"),
      e2e: typeCount("e2e"),
    },
    seconds: timed.length === 0 ? null : timed.reduce((sum, seconds) => sum + seconds, 0),
    coverage: reply?.coverage ?? null,
    coverageChanged: reply?.coverageChanged ?? null,
    flaky: allTests
      .filter((test) => test.outcomes.includes("fail") && test.outcomes.includes("pass"))
      .map(
        ({ command, file, name, key, outcomes }): Flaky => ({
          command,
          file,
          name,
          key: formatKey(key),
          runs: [...outcomes],
          source: "local",
        }),
      )
      .concat(addCiFlaky(allTests, ciFlaky)),
    failing: allTests
      .filter((test) => test.outcomes.every((outcome) => outcome === "fail"))
      .map(({ command, file, name, key, message }) => ({
        command,
        file,
        name,
        key: formatKey(key),
        message,
      })),
    slow: oncePerFile(measured.flatMap((item) => slowFiles(item.tests))),
    notMeasured,
    errors: [...(reply?.errors ?? []), ...measured.flatMap((item) => item.missing)],
  };
};

export const sortTests = (input: z.infer<typeof SortInputSchema>): AuditTests => ({
  repos: input.plan.repos.map((repo) =>
    sortRepo(
      repo,
      input.tests.repos.find((reply) => reply.repo === repo.repo),
      input.health.repos.find((health) => health.repo === repo.repo)?.flaky ?? [],
    ),
  ),
});

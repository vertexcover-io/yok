import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  type Config,
  type FixRequest,
  FixRequestSchema,
  loadRunConfig,
  NonEmptyStringSchema,
  parseJson,
  readIfExists,
  readState,
  requireRun,
  runDirOf,
  spawn,
  stopRunningOnSignal,
} from "@yok/sdk";
import * as z from "zod";
import {
  CONSTRAINTS_PATH,
  type Constraints,
  type Edge,
  elementsIn,
  parseRule,
  readConstraints,
  type ScreenConstraints,
  type Term,
} from "../../constraints/scripts/constraints.ts";

const STEP = "layoutTests";
const BUILD_STEP = "layoutTestsBuild";
const TIMEOUT_SECONDS = 2400;
const LOG_TAIL_LINES = 15;
// Points an element may reach past the screen's sides, or change between states, before it counts.
const SLACK = 1;

const BoxSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export const PositionsSchema = z.object({
  screen: BoxSchema,
  elements: z.record(z.string(), BoxSchema.nullable()),
});
type Box = z.infer<typeof BoxSchema>;
export type Positions = z.infer<typeof PositionsSchema>;

// One state of one screen as a device showed it; missing says why there are no positions.
export type Capture = Readonly<{ device: string; screen: string; state: string }> &
  (Readonly<{ positions: Positions }> | Readonly<{ missing: string }>);

type Failure = Readonly<{
  screen: string;
  check: string;
  says: string;
  hint: string;
  where: string;
  measured: string;
}>;

const readEdge = (box: Box, edge: Edge): number => {
  switch (edge) {
    case "left":
      return box.x;
    case "right":
      return box.x + box.width;
    case "top":
      return box.y;
    case "bottom":
      return box.y + box.height;
    case "centerX":
      return box.x + box.width / 2;
    case "centerY":
      return box.y + box.height / 2;
    default:
      return box[edge];
  }
};

// An element a test did not find is null or absent; one laid out at no size is not on the screen.
const findBox = ({ screen, elements }: Positions, element: string): Box | null => {
  const box = element === "screen" ? screen : (elements[element] ?? null);
  return box !== null && box.width > 0 && box.height > 0 ? box : null;
};

const sumSide = (terms: readonly Term[], positions: Positions): number =>
  terms.reduce((sum, { factor, ref }) => {
    if (ref === null) return sum + factor;
    const box = findBox(positions, ref.element);
    return sum + factor * (box === null ? Number.NaN : readEdge(box, ref.edge));
  }, 0);

const holds = (left: number, operator: string, right: number, within: number): boolean => {
  if (operator === "<=") return left <= right + within;
  if (operator === ">=") return left >= right - within;
  return Math.abs(left - right) <= within;
};

const points = (value: number): string => `${Math.round(value * 10) / 10}`;

type Measured = Extract<Capture, { positions: Positions }>;

const ruleFailures = (constraints: ScreenConstraints, capture: Measured): readonly Failure[] =>
  constraints.rules.flatMap(({ id, says, rule, within, states }): readonly Failure[] => {
    const comparison = parseRule(rule);
    if (comparison === null || (states !== undefined && !states.includes(capture.state))) return [];
    const { left, operator, right } = comparison;
    const base = {
      screen: constraints.screen,
      check: id,
      says,
      hint: `Build the relation: ${rule} (within ${within} pt)`,
      where: `${capture.device}, ${capture.state}`,
    };
    const absent = [...elementsIn(left), ...elementsIn(right)].filter(
      (element) => findBox(capture.positions, element) === null,
    );
    if (absent.length > 0) return [{ ...base, measured: `${absent.join(", ")} not found` }];
    const sides = [sumSide(left, capture.positions), sumSide(right, capture.positions)] as const;
    if (holds(sides[0], operator, sides[1], within)) return [];
    return [{ ...base, measured: `${points(sides[0])} ${operator} ${points(sides[1])} is false` }];
  });

const offScreenFailures = (constraints: ScreenConstraints, capture: Measured): readonly Failure[] =>
  Object.entries(constraints.elements).flatMap(([element, { scrolls }]): readonly Failure[] => {
    const box = findBox(capture.positions, element);
    if (scrolls || box === null) return [];
    const { screen } = capture.positions;
    const [left, right] = [readEdge(box, "left"), readEdge(box, "right")];
    if (left >= screen.x - SLACK && right <= readEdge(screen, "right") + SLACK) return [];
    return [
      {
        screen: constraints.screen,
        check: `on-screen-${element}`,
        says: `${element} stays between the screen's left and right edges`,
        hint: "Find what widens or moves it: a size with no limit, or content that outranks the margins",
        where: `${capture.device}, ${capture.state}`,
        measured: `${points(left)} to ${points(right)} on a screen ${points(screen.width)} wide`,
      },
    ];
  });

// A steady element is compared, on each device, with the first state that shows it.
const unsteadyFailures = (
  constraints: ScreenConstraints,
  captures: readonly Measured[],
): readonly Failure[] =>
  Object.entries(constraints.elements)
    .filter(([, { steady }]) => steady)
    .flatMap(([element]) =>
      [...new Set(captures.map(({ device }) => device))].flatMap((device): readonly Failure[] => {
        const seen = captures.flatMap(({ positions, state, ...capture }) => {
          const box = findBox(positions, element);
          return capture.device === device && box !== null ? [{ state, box }] : [];
        });
        const [first, ...rest] = seen;
        if (first === undefined) return [];
        return rest
          .filter(
            ({ box }) =>
              Math.abs(box.width - first.box.width) > SLACK ||
              Math.abs(box.height - first.box.height) > SLACK,
          )
          .map(({ state, box }) => ({
            screen: constraints.screen,
            check: `steady-${element}`,
            says: `${element} keeps its size in every state`,
            hint: "Its size must come from its constraints; content put in it at runtime must not push it",
            where: `${device}, ${state}`,
            measured: `${points(first.box.width)} x ${points(first.box.height)} in ${first.state}, ${points(box.width)} x ${points(box.height)} here`,
          }));
      }),
    );

const REACHED = "reached-";

// Whether a finding says a test did not show a state, rather than that a rule is broken.
export const isUnreached = ({ id }: FixRequest): boolean => id.includes(`.${REACHED}`);

const missingFailures = (screen: string, captures: readonly Capture[]): readonly Failure[] =>
  captures.flatMap((capture) =>
    "missing" in capture
      ? [
          {
            screen,
            check: `${REACHED}${capture.state}`,
            says: `the layout test shows the "${capture.state}" state and saves its positions`,
            hint: "Make the screen reach this state in its layout test, or fix what stops the test",
            where: capture.device,
            measured: capture.missing,
          },
        ]
      : [],
  );

// One finding per check, naming every device and state it fails on, so one fix answers it once.
const toFindings = (failures: readonly Failure[]): readonly FixRequest[] =>
  [...Map.groupBy(failures, ({ screen, check }) => `${screen}.${check}`)].flatMap(([id, group]) => {
    const [first] = group;
    if (first === undefined) return [];
    return [
      {
        id,
        summary: `${first.screen}: ${first.says}`,
        trigger: group.map(({ where, measured }) => `${where}: ${measured}`).join("; "),
        hint: `${first.hint}. It must hold on every device and in every state.`,
        severity: "High" as const,
      },
    ];
  });

export const compare = (
  { screens }: Constraints,
  captures: readonly Capture[],
): readonly FixRequest[] =>
  toFindings(
    screens.flatMap((constraints) => {
      const mine = captures.filter(({ screen }) => screen === constraints.screen);
      const measured = mine.filter((capture): capture is Measured => "positions" in capture);
      return [
        ...missingFailures(constraints.screen, mine),
        ...measured.flatMap((capture) => ruleFailures(constraints, capture)),
        ...measured.flatMap((capture) => offScreenFailures(constraints, capture)),
        ...unsteadyFailures(constraints, measured),
      ];
    }),
  );

export const AssertOutputSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("PASS"),
    report: NonEmptyStringSchema,
    findings: z.tuple([]),
  }),
  z.strictObject({
    status: z.literal("FAIL"),
    report: NonEmptyStringSchema,
    findings: z.array(FixRequestSchema).min(1),
  }),
  z.strictObject({
    status: z.literal("SKIPPED"),
    reason: NonEmptyStringSchema,
    findings: z.tuple([]),
  }),
]);
export type AssertOutput = z.infer<typeof AssertOutputSchema>;
export const schemas = { "assert.output.v1": AssertOutputSchema };

type Command = Readonly<{ command: string; cwd: string; timeoutSeconds: number }>;
type LayoutCommand = Command & Readonly<{ build: Command | null; devices: readonly string[] }>;

// The environment's layoutTests step, or null when the project has none.
export const findLayoutCommand = (
  config: Config,
  environment: string,
  workspace: string,
): LayoutCommand | null => {
  const { environments } = config;
  const name = environment === "default" ? environments?.default : environment;
  const entry = name === undefined ? undefined : environments?.entries[name];
  const readStep = (key: string): Command | null => {
    const step = entry?.steps[key];
    if (!step) return null;
    return {
      command: step.command,
      cwd: step.cwd === undefined ? workspace : join(workspace, step.cwd),
      timeoutSeconds: step.timeoutSeconds ?? TIMEOUT_SECONDS,
    };
  };
  const tests = readStep(STEP);
  if (tests === null) return null;
  return { ...tests, build: readStep(BUILD_STEP), devices: entry?.devices ?? ["default"] };
};

const readCapture = async (
  path: string,
  at: Readonly<{ device: string; screen: string; state: string }>,
  failed: string | null,
): Promise<Capture> => {
  const text = await readIfExists(path);
  if (text === null)
    return { ...at, missing: failed ?? "the test passed without saving this state" };
  const json = parseJson(text);
  const parsed = PositionsSchema.safeParse(json.ok ? json.value : null);
  if (!parsed.success) return { ...at, missing: `${path} does not hold { screen, elements }` };
  return { ...at, positions: parsed.data };
};

// Runs a command to its end and keeps its output in LOG; null when it passed, else what went wrong.
const runCommand = async (
  { cwd, timeoutSeconds }: Command,
  line: string,
  log: string,
  env: Readonly<Record<string, string>>,
): Promise<string | null> => {
  const run = await spawn("sh", ["-c", line], { cwd, timeoutMs: timeoutSeconds * 1000, env });
  const output = `${run.stdout}\n${run.stderr}`.trim();
  await writeFile(log, `$ ${line}\n${output}\n`);
  if (run.code === 0 && run.stopped === null) return null;
  const ended = run.stopped === "timeout" ? "timed out" : `exited ${run.code}`;
  return `${ended}, see ${log}: ${output.split("\n").slice(-LOG_TAIL_LINES).join("\n")}`;
};

// Runs one screen's layout test on one device. The test writes STATE.json files into
// $YOK_LAYOUT_OUT, emptied first so an earlier try's positions are never read as this one's.
const captureScreen = async (
  layout: LayoutCommand,
  device: string,
  { screen, states }: ScreenConstraints,
  out: string,
): Promise<readonly Capture[]> => {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const line = layout.command.replaceAll("{DEVICE}", device).replaceAll("{SCREEN}", screen);
  const env = { CI: "1", YOK_LAYOUT_OUT: out };
  const problem = await runCommand(layout, line, join(out, "test.log"), env);
  const failed = problem === null ? null : `the layout test ${problem}`;
  return Promise.all(
    Object.keys(states).map((state) =>
      readCapture(join(out, `${state}.json`), { device, screen, state }, failed),
    ),
  );
};

export const toFolderName = (device: string): string =>
  device
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

const captureDevice = async (
  layout: LayoutCommand,
  device: string,
  { screens }: Constraints,
  out: string,
): Promise<readonly Capture[]> => {
  const captures: Capture[] = [];
  for (const screen of screens) {
    const folder = join(out, toFolderName(device), screen.screen);
    captures.push(...(await captureScreen(layout, device, screen, folder)));
  }
  return captures;
};

// With a build step the tests only run what it built, so the devices go at once. Without one each
// test builds for itself in the project's one build folder, so the devices take turns.
const captureAll = async (
  layout: LayoutCommand,
  constraints: Constraints,
  out: string,
): Promise<readonly Capture[]> => {
  const { build, devices } = layout;
  if (build === null) {
    const captures: Capture[] = [];
    for (const device of devices) {
      captures.push(...(await captureDevice(layout, device, constraints, out)));
    }
    return captures;
  }
  const line = build.command.replaceAll("{DEVICE}", devices[0] ?? "default");
  await mkdir(out, { recursive: true });
  const problem = await runCommand(build, line, join(out, "build.log"), { CI: "1" });
  if (problem !== null) {
    const missing = `the ${BUILD_STEP} command ${problem}`;
    return devices.flatMap((device) =>
      constraints.screens.flatMap(({ screen, states }) =>
        Object.keys(states).map((state) => ({ device, screen, state, missing })),
      ),
    );
  }
  const perDevice = devices.map((device) => captureDevice(layout, device, constraints, out));
  const captures = (await Promise.all(perDevice)).flat();
  // A test that saved nothing may have lost its device to the load of the others, which is no fault
  // of the app: it runs once more, alone, and that result stands.
  const settled: Capture[] = [];
  for (const device of devices) {
    for (const constraint of constraints.screens) {
      const { screen } = constraint;
      const mine = captures.filter((one) => one.device === device && one.screen === screen);
      const folder = join(out, toFolderName(device), screen);
      const silent = mine.every((capture) => "missing" in capture);
      settled.push(...(silent ? await captureScreen(layout, device, constraint, folder) : mine));
    }
  }
  return settled;
};

// The commit the app is built from, or null when no commit describes it: uncommitted changes, or no
// git repo.
const readCommit = async (cwd: string): Promise<string | null> => {
  const [head, changes] = await Promise.all([
    spawn("git", ["rev-parse", "HEAD"], { cwd }),
    spawn("git", ["status", "--porcelain", "--untracked-files=no"], { cwd }),
  ]);
  return head.code === 0 && changes.stdout.trim() === "" ? head.stdout.trim() : null;
};

// What one measurement of the app found. folder holds DEVICE/SCREEN/STATE.json, and STATE.png where
// the test saves one.
const CaptureSchema = z.union([
  z.strictObject({
    device: z.string(),
    screen: z.string(),
    state: z.string(),
    positions: PositionsSchema,
  }),
  z.strictObject({
    device: z.string(),
    screen: z.string(),
    state: z.string(),
    missing: z.string(),
  }),
]);
export const LayoutReportSchema = z.strictObject({
  commit: z.string().nullable(),
  sha256: NonEmptyStringSchema,
  environment: NonEmptyStringSchema,
  findings: z.array(FixRequestSchema),
  captures: z.array(CaptureSchema),
});
export type LayoutReport = z.infer<typeof LayoutReportSchema>;

export const layoutFolder = (name: string): string => join("artifacts", "layout", name);

export type AssertOptions = Readonly<{
  config: Config;
  environment: string;
  workspace: string;
  runDir: string;
  // the folder under artifacts/layout/ the measurement goes in
  name: string;
  sha256: string;
  // the screens to measure, or every screen without it
  screens?: readonly string[];
  // an earlier measurement: only the screens that failed in it run again
  failedIn?: string;
}>;

const skip = (reason: string): AssertOutput => ({ status: "SKIPPED", reason, findings: [] });

const readReport = async (runDir: string, name: string): Promise<LayoutReport | null> => {
  const text = await readIfExists(join(runDir, layoutFolder(name), "report.json"));
  const json = text === null ? null : parseJson(text);
  const parsed = LayoutReportSchema.safeParse(json?.ok ? json.value : null);
  return parsed.success ? parsed.data : null;
};

// The screens that failed on any device in the earlier report. A screen is always measured on every
// device, so a fix made for one device is never judged on that device alone. An earlier report that
// is missing, measured other rules or another environment, or failed nothing narrows nothing.
const failedScreens = (
  { screens }: Constraints,
  earlier: LayoutReport | null,
): readonly ScreenConstraints[] => {
  if (earlier === null) return screens;
  const failed = screens.filter(
    (screen) => compare({ screens: [screen] }, earlier.captures).length > 0,
  );
  return failed.length > 0 ? failed : screens;
};

// Measures the screens on every device and writes the report; null when the environment has no
// layoutTests command.
export const measureLayout = async (options: AssertOptions): Promise<LayoutReport | null> => {
  const { config, environment, workspace, runDir, name, sha256 } = options;
  const layout = findLayoutCommand(config, environment, workspace);
  if (layout === null) return null;
  const file = await readConstraints(join(runDir, CONSTRAINTS_PATH));
  if (!file.ok) throw new Error(file.error);
  if (file.value.sha256 !== sha256) {
    throw new Error(`${CONSTRAINTS_PATH} changed after the constraints stage wrote it: restore it`);
  }
  const out = join(runDir, layoutFolder(name));
  const commit = await readCommit(layout.cwd);
  const earlier =
    options.failedIn === undefined ? null : await readReport(runDir, options.failedIn);
  const comparable = earlier?.sha256 === sha256 && earlier.environment === environment;
  const constraints = {
    screens: failedScreens(file.value.constraints, comparable ? earlier : null).filter(
      ({ screen }) => options.screens?.includes(screen) ?? true,
    ),
  };
  const captures = await captureAll(layout, constraints, out);
  const findings = compare(constraints, captures);
  const report = { commit, sha256, environment, findings: [...findings], captures: [...captures] };
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
};

// Whether a report measured the app as it stands now.
export const isCurrent = async (
  { commit, environment }: LayoutReport,
  options: Pick<AssertOptions, "config" | "environment" | "workspace">,
): Promise<boolean> => {
  const layout = findLayoutCommand(options.config, options.environment, options.workspace);
  if (layout === null || commit === null || environment !== options.environment) return false;
  return commit === (await readCommit(layout.cwd));
};

export const assertLayout = async (options: AssertOptions): Promise<AssertOutput> => {
  const measured = await measureLayout(options);
  if (measured === null)
    return skip(`the ${options.environment} environment has no ${STEP} command`);
  const report = `${layoutFolder(options.name)}/report.json`;
  const { findings } = measured;
  return findings.length === 0
    ? { status: "PASS", report, findings: [] }
    : { status: "FAIL", report, findings };
};

const USAGE = `usage: assert.ts --round N [--sha256 HASH] [--environment NAME] [--run NAME | --run-id ID] [--dir DIR]

Runs the environment's ${STEP} command for each screen of ${CONSTRAINTS_PATH} on each device, compares
the positions the tests save with the file's rules, and prints the stage's output. From round 2 on
only the screens that failed the round before run again, each on every device. With a
${BUILD_STEP} command it builds once and runs the devices at the same time. HASH is the
constraints stage's sha256; without it there is nothing to check. DIR is the workspace, else the run's own.
`;

const FLAGS = {
  round: { type: "string" },
  sha256: { type: "string" },
  environment: { type: "string", default: "default" },
  run: { type: "string" },
  "run-id": { type: "string" },
  dir: { type: "string" },
} as const;

const fail = (error: string): void => {
  console.error(error);
  process.exitCode = 1;
};

export const main = async (argv: readonly string[]): Promise<void> => {
  if (argv.includes("--help") || argv.includes("-h")) return void process.stdout.write(USAGE);
  const flags = parseArgs({ args: [...argv], options: FLAGS }).values;
  const round = z.coerce.number().int().positive().safeParse(flags.round);
  if (!round.success) return fail(USAGE);
  const { sha256 } = flags;
  if (!sha256) return void console.log(JSON.stringify(skip("the task has no design to check")));
  const run = await requireRun({ name: flags.run, id: flags["run-id"], cwd: process.cwd() });
  if (!run.ok) return fail(run.error);
  const config = await loadRunConfig(run.value);
  if (!config.ok) return fail(config.error);
  const workspace = flags.dir ?? (await readState(run.value))?.workspace.path;
  if (workspace === undefined) return fail(`no workspace for run ${run.value.name}: pass --dir`);
  const output = await assertLayout({
    config: config.value.config,
    environment: flags.environment,
    workspace,
    runDir: runDirOf(run.value.cwd, run.value.name),
    name: `round-${round.data}`,
    sha256,
    ...(round.data > 1 ? { failedIn: `round-${round.data - 1}` } : {}),
  });
  console.log(JSON.stringify(output));
};

if (import.meta.main) {
  stopRunningOnSignal();
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

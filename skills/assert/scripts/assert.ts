import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

const missingFailures = (screen: string, captures: readonly Capture[]): readonly Failure[] =>
  captures.flatMap((capture) =>
    "missing" in capture
      ? [
          {
            screen,
            check: `reached-${capture.state}`,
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

type LayoutCommand = Readonly<{
  command: string;
  cwd: string;
  timeoutSeconds: number;
  devices: readonly string[];
}>;

// The environment's layoutTests step, or null when the project has none.
export const findLayoutCommand = (
  config: Config,
  environment: string,
  workspace: string,
): LayoutCommand | null => {
  const { environments } = config;
  const name = environment === "default" ? environments?.default : environment;
  const entry = name === undefined ? undefined : environments?.entries[name];
  const step = entry?.steps[STEP];
  if (entry === undefined || !step) return null;
  return {
    command: step.command,
    cwd: step.cwd === undefined ? workspace : join(workspace, step.cwd),
    timeoutSeconds: step.timeoutSeconds ?? TIMEOUT_SECONDS,
    devices: entry.devices ?? ["default"],
  };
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

// Runs one screen's layout test on one device. The test writes STATE.json files into
// $YOK_LAYOUT_OUT, emptied first so an earlier round's positions are never read as this one's.
const captureScreen = async (
  { command, cwd, timeoutSeconds }: LayoutCommand,
  device: string,
  { screen, states }: ScreenConstraints,
  out: string,
): Promise<readonly Capture[]> => {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const line = command.replaceAll("{DEVICE}", device).replaceAll("{SCREEN}", screen);
  const run = await spawn("sh", ["-c", line], {
    cwd,
    timeoutMs: timeoutSeconds * 1000,
    env: { CI: "1", YOK_LAYOUT_OUT: out },
  });
  const log = join(out, "test.log");
  await writeFile(log, `$ ${line}\n${run.stdout}\n${run.stderr}\n`);
  const tail = `${run.stdout}\n${run.stderr}`.trim().split("\n").slice(-LOG_TAIL_LINES).join("\n");
  const ended = run.stopped === "timeout" ? "timed out" : `exited ${run.code}`;
  const failed = run.code === 0 ? null : `the layout test ${ended}, see ${log}: ${tail}`;
  return Promise.all(
    Object.keys(states).map((state) =>
      readCapture(join(out, `${state}.json`), { device, screen, state }, failed),
    ),
  );
};

const toFolderName = (device: string): string =>
  device
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

const captureAll = async (
  layout: LayoutCommand,
  { screens }: Constraints,
  out: string,
): Promise<readonly Capture[]> => {
  const captures: Capture[] = [];
  // One at a time: devices share one build folder and the machine's cores.
  for (const device of layout.devices) {
    for (const screen of screens) {
      const folder = join(out, toFolderName(device), screen.screen);
      captures.push(...(await captureScreen(layout, device, screen, folder)));
    }
  }
  return captures;
};

export type AssertOptions = Readonly<{
  config: Config;
  environment: string;
  workspace: string;
  runDir: string;
  round: number;
  sha256: string;
}>;

const skip = (reason: string): AssertOutput => ({ status: "SKIPPED", reason, findings: [] });

export const assertLayout = async (options: AssertOptions): Promise<AssertOutput> => {
  const { config, environment, workspace, runDir, round, sha256 } = options;
  const layout = findLayoutCommand(config, environment, workspace);
  if (layout === null) return skip(`the ${environment} environment has no ${STEP} command`);
  const file = await readConstraints(join(runDir, CONSTRAINTS_PATH));
  if (!file.ok) throw new Error(file.error);
  if (file.value.sha256 !== sha256) {
    throw new Error(`${CONSTRAINTS_PATH} changed after the constraints stage wrote it: restore it`);
  }
  const captures = await captureAll(
    layout,
    file.value.constraints,
    join(runDir, "artifacts", "layout", `round-${round}`),
  );
  const findings = compare(file.value.constraints, captures);
  const report = `artifacts/layout/round-${round}/report.json`;
  await mkdir(dirname(join(runDir, report)), { recursive: true });
  await writeFile(join(runDir, report), `${JSON.stringify({ findings, captures }, null, 2)}\n`);
  return findings.length === 0
    ? { status: "PASS", report, findings: [] }
    : { status: "FAIL", report, findings: [...findings] };
};

const USAGE = `usage: assert.ts --round N [--sha256 HASH] [--environment NAME] [--run NAME | --run-id ID] [--dir DIR]

Runs the environment's ${STEP} command for each screen of ${CONSTRAINTS_PATH} on each device, compares
the positions the tests save with the file's rules, and prints the stage's output. HASH is the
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
    round: round.data,
    sha256,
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

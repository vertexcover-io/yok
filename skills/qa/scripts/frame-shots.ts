import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Config,
  loadRunConfig,
  type PlanFrameRow,
  parseJson,
  planFrameTable,
  readIfExists,
  readState,
  requireRun,
  runDirOf,
  spawn,
  stopRunningOnSignal,
} from "@yok/sdk";
import * as z from "zod";
import { pairPictures } from "./design-pair.ts";
import { isSamePicture } from "./same-picture.ts";

const SHOTS_STEP = "e2eShots";
const BUILD_STEP = "e2eBuild";
const TIMEOUT_SECONDS = 2400;
const LOG_TAIL_LINES = 15;
const DESIGN_CHECK = join("artifacts", "verification", "design");
// The flows write the device's width in points here: a screenshot's pixels alone do not say its scale.
const WIDTH_FILE = "width.txt";
// A long flow that runs beside the sections writes this, so a project whose flows still sit out is seen.
const FLOWS_FILE = "flows.txt";

type Command = Readonly<{ command: string; cwd: string; timeoutSeconds: number }>;
type Flows = Command & Readonly<{ build: Command | null; devices: readonly string[] }>;

type Shot = Readonly<{ frame: string; device: string; capture: string; changed: boolean }>;
type Left = Readonly<{ frame: string; device: string; why: string }>;
type Failed = Readonly<{ device: string; why: string }>;
export type FrameShots =
  | Readonly<{ status: "SKIPPED"; reason: string }>
  | Readonly<{
      status: "SHOT";
      shots: readonly Shot[];
      // the frames no test saved, on the device named: each is owed a section
      left: readonly Left[];
      // the devices on which a test failed: a test failure, to be read in its log
      failed: readonly Failed[];
      // the frames of one screen that show one picture, in the design and as built on every device:
      // a reviewer looks at the first of each group, and its answer stands for the others
      same: readonly (readonly string[])[];
      // with the flows asked for, the devices on which they ran beside the sections
      flowsRan?: readonly string[];
    }>;

export type ShotsOptions = Readonly<{
  config: Config;
  environment: string;
  workspace: string;
  runDir: string;
  // the folder under artifacts/frame-shots/ the tests save into
  name: string;
  // the folder the pairs go in, laid out as qa's design check expects
  outDir: string;
  // the frames to shoot, or every built frame without it
  frames?: readonly string[];
  // the devices to run on, or every device the entry lists without it
  devices?: readonly string[];
  // run the long flows in the same test run as the sections
  withFlows?: boolean;
}>;

export type FlowsRun =
  | Readonly<{ status: "SKIPPED"; reason: string }>
  | Readonly<{ status: "RAN"; devices: readonly string[]; failed: readonly Failed[] }>;

const findFlows = ({
  config,
  environment,
  workspace,
  devices: wanted,
}: ShotsOptions): Flows | null => {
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
  const flows = readStep(SHOTS_STEP);
  if (flows === null) return null;
  const listed = entry?.devices ?? ["default"];
  const unknown = wanted?.filter((device) => !listed.includes(device)) ?? [];
  if (unknown.length > 0) {
    throw new Error(`the environment lists no ${unknown.join(", ")}, only ${listed.join(", ")}`);
  }
  return { ...flows, build: readStep(BUILD_STEP), devices: wanted ?? listed };
};

const toFolderName = (device: string): string =>
  device
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");

const fileName = (frame: string): string => basename(frame, extname(frame));

// Runs a command to its end and keeps its output in LOG; null when it passed, else what went wrong.
const runCommand = async (
  { command, cwd, timeoutSeconds }: Command,
  device: string,
  log: string,
  env: Readonly<Record<string, string>>,
): Promise<string | null> => {
  const line = command.replaceAll("{DEVICE}", device);
  const run = await spawn("sh", ["-c", line], { cwd, timeoutMs: timeoutSeconds * 1000, env });
  const output = `${run.stdout}\n${run.stderr}`.trim();
  await writeFile(log, `$ ${line}\n${output}\n`);
  if (run.code === 0 && run.stopped === null) return null;
  const ended = run.stopped === "timeout" ? "timed out" : `exited ${run.code}`;
  return `${ended}, see ${log}: ${output.split("\n").slice(-LOG_TAIL_LINES).join("\n")}`;
};

type DeviceRun = Readonly<{ device: string; folder: string; problem: string | null }>;

// The frames to shoot, none for the whole suite, and whether the flows run beside their sections.
type Wanted = Readonly<{ frames?: readonly string[]; withFlows?: boolean }>;

// Runs the e2e command once on one device, into a folder emptied first so an old shot is never this
// run's. With frames it is told which are wanted, so a test that shoots none of them skips itself;
// without them it is the whole suite, and nothing is shot.
const runFlows = async (
  flows: Flows,
  device: string,
  out: string,
  { frames, withFlows }: Wanted,
): Promise<DeviceRun> => {
  const folder = join(out, toFolderName(device));
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const env = {
    CI: "1",
    ...(frames === undefined
      ? {}
      : { YOK_SHOTS_OUT: folder, YOK_SHOTS_FRAMES: frames.map(fileName).join(",") }),
    ...(withFlows ? { YOK_SHOTS_FLOWS: "1" } : {}),
  };
  const problem = await runCommand(flows, device, join(folder, "flows.log"), env);
  return { device, folder, problem: problem === null ? null : `the e2e tests ${problem}` };
};

// With a build step the flows only run what it built, so the devices go at once. Without one each
// run builds for itself in the project's one build folder, so the devices take turns.
const runDevices = async (
  flows: Flows,
  out: string,
  wanted: Wanted,
): Promise<readonly DeviceRun[]> => {
  const { build, devices } = flows;
  if (build === null) {
    const runs: DeviceRun[] = [];
    for (const device of devices) runs.push(await runFlows(flows, device, out, wanted));
    return runs;
  }
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const [first = "default"] = devices;
  const problem = await runCommand(build, first, join(out, "build.log"), { CI: "1" });
  if (problem !== null) {
    return devices.map((device) => ({
      device,
      folder: join(out, toFolderName(device)),
      problem: `the ${BUILD_STEP} command ${problem}`,
    }));
  }
  return Promise.all(devices.map((device) => runFlows(flows, device, out, wanted)));
};

// `since` is the last round whose design check was written when the shot was taken, and `before`
// the screenshot that round reviewed.
const CaptureFileSchema = z.looseObject({
  sha256: z.string(),
  since: z.int().optional(),
  before: z.string().optional(),
});

// The round of the last design check written in DIR, or 0 before the first.
const lastRound = async (dir: string): Promise<number> => {
  const check = parseJson((await readIfExists(join(dir, "design-check.json"))) ?? "null");
  const read = z.looseObject({ round: z.int() }).safeParse(check.ok ? check.value : null);
  return read.data?.round ?? 0;
};

// Puts one screenshot beside its frame, or says why there is none.
const pairShot = async (
  { frame, screen, width }: PlanFrameRow,
  { device, folder, problem }: DeviceRun,
  { runDir, outDir }: ShotsOptions,
  round: number,
  shared: ReadonlyMap<string, readonly string[]>,
): Promise<Shot | Left> => {
  const file = fileName(frame);
  const others = (shared.get(file) ?? []).filter((other) => other !== frame);
  if (others.length > 0) {
    const why = `${others.join(", ")} has the file name ${file} too, and a test saves one ${file}.png: rename one of the frames`;
    return { frame, device, why };
  }
  const deviceDir = toFolderName(device);
  const png = join(folder, `${file}.png`);
  if (!existsSync(png)) {
    return { frame, device, why: problem ?? `no e2e test saves ${file}.png` };
  }
  const build = join(outDir, deviceDir, `${file}.png`);
  const record = join(outDir, deviceDir, `${file}.capture.json`);
  const pairDir = join(outDir, deviceDir, file);
  const sha256 = createHash("sha256")
    .update(await readFile(png))
    .digest("hex");
  const recorded = parseJson((await readIfExists(record)) ?? "null");
  const earlier = CaptureFileSchema.safeParse(recorded.ok ? recorded.value : null);
  // A record written since the last design check is a try or an earlier run of this round: the
  // shot is compared with the one that round reviewed, not with the try.
  const before = earlier.data?.since === round ? earlier.data.before : earlier.data?.sha256;
  const changed = before !== sha256;
  if (earlier.data?.sha256 === sha256 && existsSync(join(pairDir, "pair.png"))) {
    return { frame, device, capture: record, changed };
  }
  const buildWidth = Number.parseFloat((await readIfExists(join(folder, WIDTH_FILE))) ?? "");
  if (!(buildWidth > 0)) {
    const why = `${folder} has no ${WIDTH_FILE}: the flows' capture helper writes the screen's width in points there`;
    return { frame, device, why };
  }
  await mkdir(pairDir, { recursive: true });
  await copyFile(png, build);
  const paired = await pairPictures({
    design: join(runDir, "artifacts", frame),
    build,
    outDir: pairDir,
    designWidth: Number.parseFloat(width) || undefined,
    buildWidth,
  });
  if (!paired.ok) return { frame, device, why: `the pair could not be made: ${paired.error}` };
  const named = (path: string): string => relative(dirname(outDir), path);
  const pair = named(join(pairDir, "pair.png"));
  const capture = {
    frame,
    device,
    screen,
    build: named(build),
    pair,
    sha256,
    since: round,
    before,
  };
  await writeFile(record, `${JSON.stringify(capture, null, 2)}\n`);
  return { frame, device, capture: record, changed };
};

const failuresOf = (runs: readonly DeviceRun[]): readonly Failed[] =>
  runs.flatMap(({ device, problem }) => (problem === null ? [] : [{ device, why: problem }]));

// The screen a row draws: its Screen cell up to the first comma, as planning heads its decisions.
const screenOf = ({ screen }: PlanFrameRow): string => (screen.split(",")[0] ?? "").trim();

// Groups the frames that show one picture. Both sides must agree: the design, and the build on every
// device of the run. A frame missing on a device joins no group, and neither does one of another
// screen, since a reviewer is told what was decided for the screen it looks at.
const findSameFrames = async (
  rows: readonly PlanFrameRow[],
  runs: readonly DeviceRun[],
  shots: readonly Shot[],
  runDir: string,
): Promise<readonly (readonly string[])[]> => {
  const isWhole = ({ frame }: PlanFrameRow): boolean =>
    runs.every(({ device }) =>
      shots.some((shot) => shot.frame === frame && shot.device === device),
    );
  const isSame = async (a: PlanFrameRow, b: PlanFrameRow): Promise<boolean> => {
    if (screenOf(a) !== screenOf(b) || a.width !== b.width) return false;
    const pictures = [
      [join(runDir, "artifacts", a.frame), join(runDir, "artifacts", b.frame)] as const,
      ...runs.map(({ folder }) => {
        const shotOf = ({ frame }: PlanFrameRow): string => join(folder, `${fileName(frame)}.png`);
        return [shotOf(a), shotOf(b)] as const;
      }),
    ];
    for (const [one, other] of pictures) if (!(await isSamePicture(one, other))) return false;
    return true;
  };
  const groups: PlanFrameRow[][] = [];
  for (const row of rows.filter(isWhole)) {
    let home: PlanFrameRow[] | undefined;
    for (const group of groups) {
      const [first] = group;
      if (first !== undefined && (await isSame(first, row))) {
        home = group;
        break;
      }
    }
    if (home === undefined) groups.push([row]);
    else home.push(row);
  }
  return groups.filter(({ length }) => length > 1).map((group) => group.map(({ frame }) => frame));
};

export const shootFrames = async (options: ShotsOptions): Promise<FrameShots> => {
  const flows = findFlows(options);
  if (flows === null) {
    return { status: "SKIPPED", reason: `the environment has no ${SHOTS_STEP} command` };
  }
  const plan = (await readIfExists(join(options.runDir, "artifacts", "plan.md"))) ?? "";
  const rows = (planFrameTable(plan)?.rows ?? []).filter(
    ({ frame, built }) =>
      built && frame.startsWith("design/") && (options.frames?.includes(frame) ?? true),
  );
  if (rows.length === 0) return { status: "SKIPPED", reason: "the plan builds no such frame" };
  const out = join(options.runDir, "artifacts", "frame-shots", options.name);
  const frames = rows.map(({ frame }) => frame);
  const { withFlows = false } = options;
  const runs = await runDevices(flows, out, { frames, withFlows });
  const round = await lastRound(options.outDir);
  const shared = Map.groupBy(frames, fileName);
  // One frame at a time on each device, the devices at once: a pair is several ffmpeg runs.
  const perDevice = runs.map(async (run): Promise<readonly (Shot | Left)[]> => {
    const results: (Shot | Left)[] = [];
    for (const row of rows) results.push(await pairShot(row, run, options, round, shared));
    return results;
  });
  const results = (await Promise.all(perDevice)).flat();
  const shots = results.filter((result): result is Shot => "capture" in result);
  return {
    status: "SHOT",
    shots,
    left: results.filter((result): result is Left => "why" in result),
    failed: failuresOf(runs),
    same: await findSameFrames(rows, runs, shots, options.runDir),
    ...(withFlows
      ? {
          flowsRan: runs
            .filter(({ folder }) => existsSync(join(folder, FLOWS_FILE)))
            .map(({ device }) => device),
        }
      : {}),
  };
};

export const runFlowsEverywhere = async (options: ShotsOptions): Promise<FlowsRun> => {
  const flows = findFlows(options);
  if (flows === null) {
    return { status: "SKIPPED", reason: `the environment has no ${SHOTS_STEP} command` };
  }
  const out = join(options.runDir, "artifacts", "frame-shots", options.name);
  const runs = await runDevices(flows, out, {});
  return { status: "RAN", devices: flows.devices, failed: failuresOf(runs) };
};

const USAGE = `usage: frame-shots.ts --name NAME [--environment NAME] [--frame design/FILE]... [--device NAME]...
                      [--dir DIR] [--with-flows | --flows] [--run NAME | --run-id ID]

Runs the tests that shoot the plan's design frames and puts each screenshot beside its frame. The
environment's ${SHOTS_STEP} command runs the e2e tests on {DEVICE}, after ${BUILD_STEP} when it has one.
$YOK_SHOTS_FRAMES lists the frames wanted, so a test that shoots none of them skips itself; one that
does saves $YOK_SHOTS_OUT/FRAME.png, and the device's width in points in $YOK_SHOTS_OUT/${WIDTH_FILE}.
--frame shoots only the frames named, and --device runs on only the devices named.
Prints the shots, the frames no test saved, each device where a test failed, and in same the frames
of one screen that show one picture, in the design and as built on every device.
With --with-flows the long flows run in the same test run: $YOK_SHOTS_FLOWS is set, each flow writes
$YOK_SHOTS_OUT/${FLOWS_FILE}, and flowsRan lists the devices they ran on.
With --flows it runs the whole e2e suite on every device instead, shoots nothing, and prints the
devices where a test failed.
`;

const fail = (error: string): void => {
  console.error(error);
  process.exitCode = 1;
};

export const main = async (argv: readonly string[]): Promise<void> => {
  if (argv.includes("--help") || argv.includes("-h")) return void process.stdout.write(USAGE);
  const flags = parseArgs({
    args: [...argv],
    options: {
      name: { type: "string" },
      environment: { type: "string", default: "default" },
      frame: { type: "string", multiple: true },
      device: { type: "string", multiple: true },
      flows: { type: "boolean", default: false },
      "with-flows": { type: "boolean", default: false },
      dir: { type: "string" },
      run: { type: "string" },
      "run-id": { type: "string" },
    },
  }).values;
  if (!flags.name || (flags.flows && flags["with-flows"])) return fail(USAGE);
  const run = await requireRun({ name: flags.run, id: flags["run-id"], cwd: process.cwd() });
  if (!run.ok) return fail(run.error);
  const config = await loadRunConfig(run.value);
  if (!config.ok) return fail(config.error);
  const workspace = (await readState(run.value))?.workspace.path;
  if (workspace === undefined) return fail(`no workspace for run ${run.value.name}`);
  const runDir = runDirOf(run.value.cwd, run.value.name);
  const options: ShotsOptions = {
    config: config.value.config,
    environment: flags.environment,
    workspace,
    runDir,
    name: flags.name,
    outDir: flags.dir ? resolve(flags.dir) : join(runDir, DESIGN_CHECK),
    withFlows: flags["with-flows"],
    ...(flags.frame === undefined ? {} : { frames: flags.frame }),
    ...(flags.device === undefined ? {} : { devices: flags.device }),
  };
  const result = await (flags.flows ? runFlowsEverywhere(options) : shootFrames(options));
  console.log(JSON.stringify(result));
};

if (import.meta.main) {
  stopRunningOnSignal();
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

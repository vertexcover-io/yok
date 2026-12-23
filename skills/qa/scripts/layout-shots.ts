import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type FixRequest,
  loadRunConfig,
  type PlanFrameRow,
  parseJson,
  planFrameTable,
  readIfExists,
  readState,
  requireRun,
  runDirOf,
  stopRunningOnSignal,
} from "@yok/sdk";
import * as z from "zod";
import {
  type AssertOptions,
  findLayoutCommand,
  isCurrent,
  isUnreached,
  type LayoutReport,
  LayoutReportSchema,
  layoutFolder,
  measureLayout,
  toFolderName,
} from "../../assert/scripts/assert.ts";
import {
  CONSTRAINTS_PATH,
  type Constraints,
  readConstraints,
} from "../../constraints/scripts/constraints.ts";
import { pairPictures } from "./design-pair.ts";
import { DesignCheckSchema } from "./qa.ts";

const LAYOUT = join("artifacts", "layout");
// What a shoot printed, kept in its folder under artifacts/layout/ for the next round to read.
const SHOTS_FILE = "shots.json";
const DESIGN_CHECK = join("artifacts", "verification", "design");

type Shot = Readonly<{ frame: string; device: string; capture: string; changed: boolean }>;
type Left = Readonly<{ frame: string; device: string; why: string }>;
export type LayoutShots =
  | Readonly<{ status: "SKIPPED"; reason: string }>
  | Readonly<{
      status: "SHOT";
      // the measurement the shots come from, and whether an earlier stage had already made it
      report: string;
      reused: boolean;
      shots: readonly Shot[];
      // the frames an agent still has to reach, on the device named
      left: readonly Left[];
      broken: readonly FixRequest[];
    }>;

type Measured = Readonly<{ name: string; report: LayoutReport }>;

const readReports = async (runDir: string): Promise<readonly Measured[]> => {
  const names = await readdir(join(runDir, LAYOUT)).catch((): string[] => []);
  const reports = await Promise.all(
    names.map(async (name) => {
      const text = await readIfExists(join(runDir, layoutFolder(name), "report.json"));
      const json = text === null ? null : parseJson(text);
      const parsed = LayoutReportSchema.safeParse(json?.ok ? json.value : null);
      return parsed.success ? [{ name, report: parsed.data }] : [];
    }),
  );
  return reports.flat();
};

const findCurrent = async (
  reports: readonly Measured[],
  screens: readonly string[],
  options: Pick<AssertOptions, "config" | "environment" | "workspace">,
): Promise<Measured | null> => {
  for (const measured of reports) {
    const seen = new Set(measured.report.captures.map(({ screen }) => screen));
    if (screens.every((screen) => seen.has(screen)) && (await isCurrent(measured.report, options)))
      return measured;
  }
  return null;
};

const findState = (
  { screens }: Constraints,
  frame: string,
): Readonly<{ screen: string; state: string }> | null => {
  for (const { screen, states } of screens) {
    const state = Object.keys(states).find((name) => states[name]?.frame === frame);
    if (state !== undefined) return { screen, state };
  }
  return null;
};

const CaptureFileSchema = z.looseObject({ sha256: z.string() });

const EarlierShotsSchema = z.looseObject({
  report: z.string(),
  broken: z.array(z.looseObject({ id: z.string() })),
});

// The round whose failures narrow this one: its number, and the name its shoot ran under.
type LastRound = Readonly<{ round: number; name: string }>;
type Failed = Readonly<{ screens: readonly string[]; frames: readonly string[]; report: string }>;

const readJson = async (path: string): Promise<unknown> => {
  const json = parseJson((await readIfExists(path)) ?? "null");
  return json.ok ? json.value : null;
};

// What the last round failed: each frame its design check gave a bug or did not reach, on any
// device, and each screen that draws one or has a layout rule its shoot printed as broken. Null when
// that shoot left no record, or the design check on disk is not that round's: then nothing is known
// to have passed, and everything is measured.
const readFailed = async (
  runDir: string,
  last: LastRound,
  constraints: Constraints,
): Promise<Failed | null> => {
  const shots = EarlierShotsSchema.safeParse(
    await readJson(join(runDir, layoutFolder(last.name), SHOTS_FILE)),
  ).data;
  const check = DesignCheckSchema.safeParse(
    await readJson(join(runDir, DESIGN_CHECK, "design-check.json")),
  ).data;
  if (shots === undefined || check === undefined || check.round !== last.round) return null;
  const frames = [
    ...check.frames
      .filter((entry) => entry.status === "not reached" || (entry.bugs ?? []).length > 0)
      .map(({ frame }) => frame),
    ...check.bugs.flatMap((bug) => bug.frames),
  ];
  const drawn = new Set(frames.map((frame) => findState(constraints, frame)?.screen));
  // a broken rule's id is layout-SCREEN.RULE
  const screens = constraints.screens
    .map(({ screen }) => screen)
    .filter(
      (screen) =>
        drawn.has(screen) || shots.broken.some(({ id }) => id.startsWith(`layout-${screen}.`)),
    );
  return { screens, frames, report: shots.report };
};

export type ShotsOptions = Omit<AssertOptions, "sha256" | "screens" | "failedIn"> &
  Readonly<{
    // the folder the pictures go in, laid out as qa's design check expects
    outDir: string;
    // the frames to shoot, or every built frame without it
    frames?: readonly string[];
    // shoot only the screens this round failed and the ones in `changed`, each on every device;
    // every other frame keeps its earlier shot
    lastRound?: LastRound;
    // the screens a fix since the last round might have changed
    changed?: readonly string[];
  }>;

// Puts one state's screenshot beside its frame, or says why an agent has to reach the frame.
const shoot = async (
  row: PlanFrameRow,
  device: string,
  constraints: Constraints,
  { name, report }: Measured,
  { runDir, outDir }: ShotsOptions,
): Promise<Shot | Left> => {
  const { frame, screen, width } = row;
  const left = (why: string): Left => ({ frame, device, why });
  const file = basename(frame, extname(frame));
  const folder = toFolderName(device);
  // A route is saved when a runner had to drive there, because the test's shot was not the frame.
  if (existsSync(join(runDir, "qa", "routes", folder, `${file}.json`))) {
    return left("an earlier round reached it by its own saved route");
  }
  const at = findState(constraints, frame);
  if (at === null) return left(`no state in ${CONSTRAINTS_PATH} names this frame`);
  const capture = report.captures.find(
    (one) => one.device === device && one.screen === at.screen && one.state === at.state,
  );
  if (capture === undefined || "missing" in capture) {
    return left(capture?.missing ?? "the layout tests did not run on this device");
  }
  const png = join(runDir, layoutFolder(name), folder, at.screen, `${at.state}.png`);
  if (!existsSync(png)) return left("the layout test saved no screenshot of this state");

  const build = join(outDir, folder, `${file}.png`);
  const record = join(outDir, folder, `${file}.capture.json`);
  const pairDir = join(outDir, folder, file);
  const sha256 = createHash("sha256")
    .update(await readFile(png))
    .digest("hex");
  const before = parseJson((await readIfExists(record)) ?? "null");
  const earlier = CaptureFileSchema.safeParse(before.ok ? before.value : null);
  const changed = earlier.data?.sha256 !== sha256;
  if (!changed && existsSync(join(pairDir, "pair.png"))) {
    return { frame, device, capture: record, changed };
  }
  await mkdir(pairDir, { recursive: true });
  await copyFile(png, build);
  const paired = await pairPictures({
    design: join(runDir, "artifacts", frame),
    build,
    outDir: pairDir,
    designWidth: Number.parseFloat(width) || undefined,
    buildWidth: capture.positions.screen.width,
  });
  if (!paired.ok) throw new Error(`${frame} on ${device}: ${paired.error}`);
  const named = (path: string): string => relative(dirname(outDir), path);
  const pair = named(join(pairDir, "pair.png"));
  await writeFile(
    record,
    `${JSON.stringify({ frame, device, screen, build: named(build), pair, sha256 }, null, 2)}\n`,
  );
  return { frame, device, capture: record, changed };
};

// The shot an earlier round left of a frame that passed there. Without one a runner has to reach it.
const findEarlierShot = async (
  { frame }: PlanFrameRow,
  device: string,
  outDir: string,
): Promise<Shot | Left> => {
  const file = basename(frame, extname(frame));
  const capture = join(outDir, toFolderName(device), `${file}.capture.json`);
  if (!CaptureFileSchema.safeParse(await readJson(capture)).success) {
    return { frame, device, why: "it was not measured this round, and no earlier round shot it" };
  }
  return { frame, device, capture, changed: false };
};

export const shootLayout = async (options: ShotsOptions): Promise<LayoutShots> => {
  const { runDir, frames, config, environment, workspace, lastRound, changed = [] } = options;
  const reports = await readReports(runDir);
  const [first] = reports;
  if (first === undefined)
    return { status: "SKIPPED", reason: "assert measured nothing in this run" };
  const file = await readConstraints(join(runDir, CONSTRAINTS_PATH));
  if (!file.ok) throw new Error(file.error);
  const { constraints } = file.value;
  const plan = (await readIfExists(join(runDir, "artifacts", "plan.md"))) ?? "";
  const rows = (planFrameTable(plan)?.rows ?? []).filter(
    ({ frame, built }) => built && frame.startsWith("design/") && (frames?.includes(frame) ?? true),
  );
  const layout = findLayoutCommand(config, environment, workspace);
  if (layout === null) return { status: "SKIPPED", reason: "the environment has no layoutTests" };
  const { devices } = layout;
  const known = [...constraints.screens, ...rows].map(({ screen }) => screen);
  const unknown = changed.filter((screen) => !known.includes(screen));
  if (unknown.length > 0) {
    throw new Error(`no screen named ${unknown.join(", ")}: the screens are ${known.join(", ")}`);
  }
  const failed = lastRound === undefined ? null : await readFailed(runDir, lastRound, constraints);
  const screenOf = (frame: string): string | undefined => findState(constraints, frame)?.screen;
  // The plan may name a screen otherwise than ${CONSTRAINTS_PATH} does: a frame both list pairs the names.
  const planNames = (screen: string): readonly string[] =>
    rows.filter(({ frame }) => screenOf(frame) === screen).map((row) => row.screen);
  const isChanged = (screen: string): boolean =>
    changed.includes(screen) || planNames(screen).some((name) => changed.includes(name));
  // A screen is always measured on every device, so a fix made for one is never judged on it alone.
  const screens = constraints.screens
    .map(({ screen }) => screen)
    .filter((screen) =>
      failed === null
        ? frames === undefined || rows.some(({ frame }) => screenOf(frame) === screen)
        : failed.screens.includes(screen) || isChanged(screen),
    );
  // A later round with no screen failed or changed has nothing to measure: no build, no test runs.
  const isIdle = failed !== null && screens.length === 0;
  const current = isIdle ? null : await findCurrent(reports, screens, options);
  const { sha256 } = first.report;
  const report = isIdle
    ? { ...first.report, findings: [], captures: [] }
    : (current?.report ?? (await measureLayout({ ...options, sha256, screens })));
  if (report === null) return { status: "SKIPPED", reason: "the environment has no layoutTests" };
  const measured = current ?? { name: options.name, report };
  // A frame no state draws is a runner's: it goes again when it failed, or its screen is measured
  // again or is one a fix might have changed.
  const isAgain = (row: PlanFrameRow): boolean => {
    if (failed === null) return true;
    const screen = screenOf(row.frame);
    if (screen !== undefined) return screens.includes(screen);
    return (
      failed.frames.includes(row.frame) ||
      changed.includes(row.screen) ||
      screens.some((measuredScreen) => planNames(measuredScreen).includes(row.screen))
    );
  };
  // One frame at a time on each device, the devices at once: a pair is several ffmpeg runs.
  const perDevice = devices.map(async (device): Promise<readonly (Shot | Left)[]> => {
    const results: (Shot | Left)[] = [];
    for (const row of rows) {
      results.push(
        isAgain(row)
          ? await shoot(row, device, constraints, measured, options)
          : await findEarlierShot(row, device, options.outDir),
      );
    }
    return results;
  });
  const results = (await Promise.all(perDevice)).flat();
  const shots = {
    status: "SHOT" as const,
    report: isIdle ? failed.report : `${layoutFolder(measured.name)}/report.json`,
    reused: current !== null || isIdle,
    shots: results.filter((result): result is Shot => "capture" in result),
    left: results.filter((result): result is Left => "why" in result),
    broken: report.findings
      .filter((finding) => !isUnreached(finding))
      .map((finding) => ({ ...finding, id: `layout-${finding.id}` })),
  };
  const folder = join(runDir, layoutFolder(options.name));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, SHOTS_FILE), `${JSON.stringify(shots, null, 2)}\n`);
  return shots;
};

const USAGE = `usage: layout-shots.ts (--round N [--changed SCREEN]... [--all] | --name NAME)
                       [--environment NAME] [--frame design/FILE]... [--dir DIR]
                       [--run NAME | --run-id ID]

Shoots the plan's design frames with the project's layout tests, on every device, and puts each beside
its frame. It uses assert's measurement while the app's commit is the one assert measured, else it runs
the tests again into artifacts/layout/NAME. --round N is qa's round, and NAME is qa-N. From round 2 on
it measures only the screens round N-1 failed and each --changed SCREEN, a screen a fix since might have
changed, on every device; every other frame keeps its earlier shot. --all measures every screen. DIR is
the folder for the pictures, else the design check's own. Prints the shots, the frames an agent still
has to reach, and each layout rule that is broken, and keeps what it printed in
artifacts/layout/NAME/${SHOTS_FILE}.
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
      round: { type: "string" },
      changed: { type: "string", multiple: true },
      all: { type: "boolean", default: false },
      dir: { type: "string" },
      run: { type: "string" },
      "run-id": { type: "string" },
    },
  }).values;
  const round =
    flags.round === undefined ? null : z.coerce.number().int().positive().safeParse(flags.round);
  const name = flags.name ?? (round?.success ? `qa-${round.data}` : undefined);
  if (name === undefined || round?.success === false) return fail(USAGE);
  const before = round === null || flags.all ? 0 : round.data - 1;
  const run = await requireRun({ name: flags.run, id: flags["run-id"], cwd: process.cwd() });
  if (!run.ok) return fail(run.error);
  const config = await loadRunConfig(run.value);
  if (!config.ok) return fail(config.error);
  const workspace = (await readState(run.value))?.workspace.path;
  if (workspace === undefined) return fail(`no workspace for run ${run.value.name}`);
  const runDir = runDirOf(run.value.cwd, run.value.name);
  const shots = await shootLayout({
    config: config.value.config,
    environment: flags.environment,
    workspace,
    runDir,
    name,
    ...(before > 0 ? { lastRound: { round: before, name: `qa-${before}` } } : {}),
    ...(flags.changed === undefined ? {} : { changed: flags.changed }),
    outDir: flags.dir ? resolve(flags.dir) : join(runDir, DESIGN_CHECK),
    ...(flags.frame === undefined ? {} : { frames: flags.frame }),
  });
  console.log(JSON.stringify(shots));
};

if (import.meta.main) {
  stopRunningOnSignal();
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

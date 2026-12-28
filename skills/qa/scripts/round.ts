import { copyFile, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  JsonObjectSchema,
  NonEmptyStringSchema,
  pickRun,
  type Result,
  type RunRef,
  readRunEvents,
  runDirOf,
  spawn,
} from "@yok/sdk";
import * as z from "zod";
import {
  DesignCheckSchema,
  findCitationFaults,
  findDesignCheckFaults,
  listCheckouts,
  parseJson,
  ReviewSchema,
} from "./qa.ts";

type DesignCheck = z.infer<typeof DesignCheckSchema>;

const DESIGN_CHECK = join("artifacts", "verification", "design", "design-check.json");
const SAVED_ROUND = join("qa", "saved-round.json");

// Undefined when the file is missing or is not JSON.
const readJson = async (file: string): Promise<unknown> =>
  parseJson(await readFile(file, "utf8").catch(() => ""));

export const checkDesignFile = async (
  file: string,
  checkouts: readonly string[],
): Promise<readonly string[]> => {
  const raw = await readJson(file);
  return [
    ...(await findDesignCheckFaults(raw, checkouts)),
    ...(await findCitationFaults(raw, dirname(file), checkouts)),
  ];
};

// The design check with one bug withdrawn: it leaves bugs and every frame entry that names it, and
// joins dropped with the reason and the covers it had, so its differences stay answered for.
const dropBug = (check: DesignCheck, id: string, reason: string): Result<DesignCheck> => {
  const bug = check.bugs.find((entry) => entry.id === id);
  if (bug === undefined) {
    const ids = check.bugs.map((entry) => entry.id).join(", ");
    return {
      ok: false,
      error: `design-check.json has no bug ${id}: its bugs are ${ids || "none"}`,
    };
  }
  if (reason.trim() === "")
    return { ok: false, error: "a drop needs its reason: say why the bug is withdrawn" };
  const drop = { id, summary: bug.summary, reason: reason.trim(), covers: bug.covers };
  return {
    ok: true,
    value: {
      ...check,
      frames: check.frames.map((frame) =>
        frame.bugs === undefined
          ? frame
          : { ...frame, bugs: frame.bugs.filter((entry) => entry !== id) },
      ),
      bugs: check.bugs.filter((entry) => entry.id !== id),
      dropped: [...check.dropped.filter((entry) => entry.id !== id), drop],
    },
  };
};

type DropOptions = Readonly<{
  file: string;
  id: string;
  reason: string;
  checkouts: readonly string[];
}>;

// Writes the file only when it was valid and the drop leaves it valid; else it stays as it was.
export const dropBugInFile = async ({
  file,
  id,
  reason,
  checkouts,
}: DropOptions): Promise<Result<DesignCheck["dropped"][number], readonly string[]>> => {
  const raw = await readJson(file);
  const faults = await findDesignCheckFaults(raw, checkouts);
  if (faults.length > 0) return { ok: false, error: faults };
  const dropped = dropBug(DesignCheckSchema.parse(raw), id, reason);
  if (!dropped.ok) return { ok: false, error: [dropped.error] };
  const after = await findDesignCheckFaults(dropped.value, checkouts);
  if (after.length > 0) return { ok: false, error: after };
  await writeFile(file, `${JSON.stringify(dropped.value, null, 2)}\n`);
  const drop = dropped.value.dropped.find((entry) => entry.id === id);
  return drop === undefined
    ? { ok: false, error: [`${id} was not dropped`] }
    : { ok: true, value: drop };
};

// Gives the frames that show the same picture as FRAME its reviewer's answers, each file saying whose
// they are. DIR holds the answers: the design check's folder, or a review pass's.
export const shareReview = async (
  dir: string,
  frame: string,
  others: readonly string[],
): Promise<Result<readonly string[]>> => {
  const nameOf = (path: string): string => basename(path, extname(path));
  const from = nameOf(frame);
  if (!ReviewSchema.safeParse(await readJson(join(dir, `${from}.review.json`))).success)
    return { ok: false, error: `${dir} has no review of ${frame} to share` };
  const written: string[] = [];
  for (const kind of ["review", "checks", "verdicts", "second"]) {
    const answer = JsonObjectSchema.safeParse(await readJson(join(dir, `${from}.${kind}.json`)));
    if (!answer.success) continue;
    for (const other of others) {
      const file = join(dir, `${nameOf(other)}.${kind}.json`);
      const shared = { sharedFrom: frame, ...answer.data };
      await writeFile(file, `${JSON.stringify(shared, null, 2)}\n`);
      written.push(file);
    }
  }
  return { ok: true, value: written };
};

type Adopted = Readonly<{
  // rejected: the ids of the review's defects that a second reviewer looked for and did not see
  adopted: readonly Readonly<{
    frame: string;
    pass: string;
    devices: readonly string[];
    rejected: readonly string[];
  }>[];
  // the failed frames the fix stage's review does not settle, which this round shoots itself
  owed: readonly Readonly<{ frame: string; why: string }>[];
}>;

const ShotsRunSchema = z.looseObject({
  left: z.array(z.looseObject({ frame: z.string() })).default([]),
});
const NewDifferencesSchema = z.looseObject({
  rejected: z.array(
    z.looseObject({ frame: z.string(), differences: z.array(z.looseObject({ id: z.string() })) }),
  ),
});

// The frames a pass tried and could not shoot on some device, by every run of the script in it.
const readLeftFrames = async (passDir: string): Promise<ReadonlySet<string>> => {
  const files = (await readdir(passDir)).filter((name) => /^shots-\d+\.json$/.test(name));
  const runs = await Promise.all(files.map((name) => readJson(join(passDir, name))));
  return new Set(
    runs.flatMap((run) => (ShotsRunSchema.safeParse(run).data?.left ?? []).map((l) => l.frame)),
  );
};

const CaptureSchema = z.looseObject({ frame: NonEmptyStringSchema, device: NonEmptyStringSchema });

// Takes the fix stage's last review of each frame as the round's own: its shots, pairs, capture
// records and review are copied over the design check's. A review counts only when it saw the frame
// in its state on every device the last design check has it on.
export const adoptFixReview = async (fixDir: string, designDir: string): Promise<Adopted> => {
  const check = DesignCheckSchema.safeParse(await readJson(join(designDir, "design-check.json")));
  const entries = check.data?.frames ?? [];
  const passes = (await readdir(fixDir).catch(() => []))
    .filter((name) => /^pass-\d+$/.test(name))
    .toSorted((a, b) => Number(b.slice(5)) - Number(a.slice(5)));
  const adopted: Adopted["adopted"][number][] = [];
  const stale =
    z.array(z.string()).safeParse(await readJson(join(fixDir, "stale.json"))).data ?? [];
  const refused = new Map<string, string>(
    stale.map(
      (frame) => [frame, "its code changed after the fix stage last looked at it"] as const,
    ),
  );
  for (const frame of new Set(entries.map((entry) => entry.frame))) {
    if (refused.has(frame)) continue;
    const name = basename(frame, extname(frame));
    for (const pass of passes) {
      const passDir = join(fixDir, pass);
      const folders = (await readdir(passDir, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      const captures = (
        await Promise.all(
          folders.map(async (folder) => {
            const raw = await readJson(join(passDir, folder, `${name}.capture.json`));
            const capture = CaptureSchema.safeParse(raw).data;
            return capture?.frame === frame ? [{ folder, capture }] : [];
          }),
        )
      ).flat();
      if (captures.length === 0) {
        if (!(await readLeftFrames(passDir)).has(frame)) continue;
        refused.set(frame, `${pass} could not shoot it`);
        break;
      }
      const review = ReviewSchema.safeParse(await readJson(join(passDir, `${name}.review.json`)));
      const seen = (review.data?.devices ?? [])
        .filter(
          ({ device, sameState }) =>
            sameState && captures.some(({ capture }) => capture.device === device),
        )
        .map(({ device }) => device);
      const unseen = entries
        .filter((entry) => entry.frame === frame && !seen.includes(entry.device))
        .map(({ device }) => device);
      if (unseen.length > 0) {
        refused.set(frame, `${pass} has no review of it in its state on ${unseen.join(", ")}`);
        break;
      }
      for (const { folder, capture } of captures) {
        const to = join(designDir, folder);
        await mkdir(to, { recursive: true });
        await copyFile(join(passDir, folder, `${name}.png`), join(to, `${name}.png`));
        await cp(join(passDir, folder, name), join(to, name), { recursive: true });
        const moved = {
          ...capture,
          build: `design/${folder}/${name}.png`,
          pair: `design/${folder}/${name}/pair.png`,
        };
        await writeFile(join(to, `${name}.capture.json`), `${JSON.stringify(moved, null, 2)}\n`);
      }
      await copyFile(join(passDir, `${name}.review.json`), join(designDir, `${name}.review.json`));
      const news = NewDifferencesSchema.safeParse(
        await readJson(join(passDir, "new-differences.json")),
      );
      const rejected = (news.data?.rejected ?? [])
        .filter((entry) => entry.frame === name)
        .flatMap(({ differences }) => differences.map(({ id }) => id));
      adopted.push({ frame, pass, devices: seen, rejected });
      break;
    }
  }
  const settled = new Set(adopted.map(({ frame }) => frame));
  const covered = new Set((check.data?.bugs ?? []).flatMap(({ frames }) => frames));
  const failed = new Set(
    entries
      .filter(
        ({ frame, status, bugs = [] }) =>
          status === "not reached" || bugs.length > 0 || covered.has(frame),
      )
      .map(({ frame }) => frame),
  );
  return {
    adopted,
    owed: [...new Set([...failed, ...refused.keys()])]
      .filter((frame) => !settled.has(frame))
      .map((frame) => ({ frame, why: refused.get(frame) ?? "the fix stage did not shoot it" })),
  };
};

// Everything a round's hand-off needs, saved before its first done so a failed hand-off loses
// nothing: what done is given, the round's number, and each repo's HEAD by its path.
const SavedRoundSchema = z.strictObject({
  round: z.int().positive(),
  savedAt: z.iso.datetime(),
  commits: z.record(NonEmptyStringSchema, NonEmptyStringSchema),
  output: z.json(),
  summary: NonEmptyStringSchema.optional(),
  artifacts: z.array(JsonObjectSchema),
});
type SavedRound = z.infer<typeof SavedRoundSchema>;

export const saveRound = async (file: string, round: SavedRound): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(round, null, 2)}\n`);
};

export const readSavedRound = async (file: string): Promise<SavedRound | undefined> =>
  SavedRoundSchema.safeParse(await readJson(file)).data;

const NodeEventSchema = z.looseObject({
  type: z.string(),
  ts: z.string(),
  nodeRunId: z.string().optional(),
  payload: z.looseObject({ stage: z.string().optional() }).optional(),
});

// When each qa node of the run completed, which is when its done was accepted.
export const findQaCompletions = (events: readonly unknown[]): readonly string[] => {
  const read = events.flatMap((event) => NodeEventSchema.safeParse(event).data ?? []);
  const qaRuns = new Set(
    read
      .filter(({ type, payload }) => type === "workflow.node.started" && payload?.stage === "qa")
      .map(({ nodeRunId }) => nodeRunId),
  );
  return read
    .filter(({ type, nodeRunId }) => type === "workflow.node.completed" && qaRuns.has(nodeRunId))
    .map(({ ts }) => ts);
};

type RunNow = Readonly<{
  // the round the node's input names, when it names one
  round: number | undefined;
  commits: Readonly<Record<string, string>>;
  qaCompletedAt: readonly string[];
}>;

type SavedRoundVerdict =
  | (Readonly<{ resume: true }> & Pick<SavedRound, "round" | "output" | "summary" | "artifacts">)
  | Readonly<{ resume: false; why: string }>;

// A saved round is taken up at its hand-off only when the run did not accept it, it is the round
// the run is on, and the code has not moved since. The run's own events say whether it was
// accepted, so the saved round carries no mark of its own.
export const judgeSavedRound = (saved: SavedRound | undefined, now: RunNow): SavedRoundVerdict => {
  if (saved === undefined) return { resume: false, why: "no round is saved" };
  if (now.qaCompletedAt.some((completedAt) => completedAt > saved.savedAt))
    return { resume: false, why: `round ${saved.round} was accepted after it was saved` };
  if (now.round !== undefined && now.round !== saved.round)
    return {
      resume: false,
      why: `the saved round is round ${saved.round}, and this is round ${now.round}`,
    };
  const moved = Object.entries(saved.commits)
    .filter(([repo, commit]) => now.commits[repo] !== commit)
    .map(([repo]) => repo);
  if (moved.length > 0)
    return {
      resume: false,
      why: `the code moved since round ${saved.round} was saved, in ${moved.join(", ")}`,
    };
  const { round, output, summary, artifacts } = saved;
  return { resume: true, round, output, ...(summary === undefined ? {} : { summary }), artifacts };
};

const readHeads = async (checkouts: readonly string[]): Promise<Record<string, string>> =>
  Object.fromEntries(
    await Promise.all(
      checkouts.map(async (checkout) => {
        const head = await spawn("git", ["rev-parse", "HEAD"], { cwd: checkout });
        if (head.code !== 0) throw new Error(`no HEAD in ${checkout}: ${head.stderr.trim()}`);
        return [checkout, head.stdout.trim()] as const;
      }),
    ),
  );

const USAGE = `usage: round COMMAND [--run NAME | --run-id ID]

  check-design [--file FILE]
      Print every fault in design-check.json: each departure from its shape, each bug whose file is
      a folder or that cites no rule, decision or frame, and each needsRule item nobody confirmed.
      Exits 1 when there is one.
  adopt-review --round N
      Take the fix stage's last review of each frame in round N as this round's own, and print the
      frames adopted and the ones this round still owes a look. Keeps the last design check as
      qa/design-check-ROUND.json first.
  share-review FRAME OTHER... [--dir DIR]
      Copy the answers of FRAME's reviewer to the frames that show the same picture, marked with
      sharedFrom. DIR is the run's artifacts/verification/design unless --dir names another.
  drop-bug ID --reason TEXT [--file FILE]
      Withdraw the bug ID: take it out of bugs and off every frame entry, and record it under
      dropped with the reason. The file is written only when it is valid before and after.
  save --round N [--summary TEXT] [--artifact JSON]... < OUTPUT
      Save the round for its hand-off, with the flags and the output done will get.
  saved [--round N]
      Print whether the saved round is taken up at its hand-off, with what it saved, or why not.

FILE is the run's artifacts/verification/design/design-check.json unless --file names another.
`;

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));

const fail = (error: string): number => {
  console.error(error);
  return 1;
};

const readRound = (text: string | undefined): number | undefined =>
  z.coerce.number().int().positive().safeParse(text).data;

export const main = async (argv: readonly string[]): Promise<number> => {
  const { values: flags, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      file: { type: "string" },
      reason: { type: "string" },
      dir: { type: "string" },
      round: { type: "string" },
      summary: { type: "string" },
      artifact: { type: "string", multiple: true },
      run: { type: "string" },
      "run-id": { type: "string" },
    },
  });
  const [command, id, ...others] = positionals;
  const picked = await pickRun({ name: flags.run, id: flags["run-id"], cwd: process.cwd() });
  if (!picked.ok) return fail(picked.error);
  const run: RunRef | undefined = picked.value;
  const runDir = run === undefined ? undefined : runDirOf(run.cwd, run.name);
  const checkouts = await listCheckouts(run, process.cwd());
  const file = flags.file ?? (runDir === undefined ? undefined : join(runDir, DESIGN_CHECK));

  if (command === "check-design" || command === "drop-bug") {
    if (file === undefined) return fail("no run: pass --file, or run inside a yok session");
    if (command === "check-design") {
      const faults = await checkDesignFile(file, checkouts);
      print({ ok: faults.length === 0, faults });
      return faults.length === 0 ? 0 : 1;
    }
    if (id === undefined || flags.reason === undefined) return fail(USAGE);
    const dropped = await dropBugInFile({ file, id, reason: flags.reason, checkouts });
    print(dropped.ok ? { ok: true, dropped: dropped.value } : { ok: false, faults: dropped.error });
    return dropped.ok ? 0 : 1;
  }

  if (command === "share-review") {
    const dir =
      flags.dir ?? (runDir === undefined ? undefined : dirname(join(runDir, DESIGN_CHECK)));
    if (dir === undefined || id === undefined || others.length === 0) return fail(USAGE);
    const shared = await shareReview(dir, id, others);
    if (!shared.ok) return fail(shared.error);
    print({ ok: true, written: shared.value });
    return 0;
  }

  if (command === "adopt-review") {
    const number = readRound(flags.round);
    if (runDir === undefined || number === undefined) return fail(USAGE);
    const artifacts = join(runDir, "artifacts");
    const designDir = join(artifacts, "verification", "design");
    // triage writes over the design check, and a bug closed now may have to be reopened as it was
    const last = DesignCheckSchema.safeParse(await readJson(join(designDir, "design-check.json")));
    if (last.success) {
      await mkdir(join(runDir, "qa"), { recursive: true });
      const kept = join(runDir, "qa", `design-check-${last.data.round}.json`);
      await copyFile(join(designDir, "design-check.json"), kept);
    }
    print(await adoptFixReview(join(artifacts, "fixes", `qa-${number}`), designDir));
    return 0;
  }

  if (command !== "save" && command !== "saved") return fail(USAGE);
  if (run === undefined || runDir === undefined)
    return fail("no run: a round is saved and read only inside a yok run");
  const savedFile = join(runDir, SAVED_ROUND);
  const round = readRound(flags.round);
  const commits = await readHeads(checkouts);
  if (command === "saved") {
    const qaCompletedAt = findQaCompletions(await readRunEvents(run));
    print(judgeSavedRound(await readSavedRound(savedFile), { round, commits, qaCompletedAt }));
    return 0;
  }
  if (round === undefined) return fail("save needs --round N, the round's number");
  const saved = SavedRoundSchema.safeParse({
    round,
    savedAt: new Date().toISOString(),
    commits,
    output: await readJson("/dev/stdin"),
    ...(flags.summary === undefined ? {} : { summary: flags.summary }),
    artifacts: (flags.artifact ?? []).map(parseJson),
  });
  if (!saved.success)
    return fail(
      `the round was not saved: pass the stage's JSON output on stdin and each --artifact as one JSON object\n${z.prettifyError(saved.error)}`,
    );
  await saveRound(savedFile, saved.data);
  print({ saved: savedFile });
  return 0;
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

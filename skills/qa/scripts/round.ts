import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
import { DesignCheckSchema, findDesignCheckFaults, listCheckouts, parseJson } from "./qa.ts";

type DesignCheck = z.infer<typeof DesignCheckSchema>;

const DESIGN_CHECK = join("artifacts", "verification", "design", "design-check.json");
const SAVED_ROUND = join("qa", "saved-round.json");

// Undefined when the file is missing or is not JSON.
const readJson = async (file: string): Promise<unknown> =>
  parseJson(await readFile(file, "utf8").catch(() => ""));

export const checkDesignFile = async (
  file: string,
  checkouts: readonly string[],
): Promise<readonly string[]> => findDesignCheckFaults(await readJson(file), checkouts);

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
      Print every fault in design-check.json: each departure from its shape, and each bug whose
      file is a folder. Exits 1 when there is one.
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
      round: { type: "string" },
      summary: { type: "string" },
      artifact: { type: "string", multiple: true },
      run: { type: "string" },
      "run-id": { type: "string" },
    },
  });
  const [command, id] = positionals;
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

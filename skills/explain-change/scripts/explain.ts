// The explain-change stage's script: it pins a change, cuts its hunks, checks a page against the
// pinned change and publishes a level. The four checks are also the stage's verifiers.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type Finding,
  NonEmptyStringSchema,
  openGitHost,
  parseJson,
  pickRun,
  runDirOf,
  spawn,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";

const LevelSchema = z.enum(["skim", "tour", "deep-dive"]);
type Level = z.infer<typeof LevelSchema>;
const LEVELS = LevelSchema.options;
const KINDS = ["product", "test", "docs", "generated"] as const;
const ShaSchema = z.string().regex(/^[0-9a-f]{40}$/, "Expected a full commit id");

const rank = (level: Level): number => LEVELS.indexOf(level);

const FileSchema = z.strictObject({
  path: NonEmptyStringSchema,
  // the path it had at the base, when the change renamed it
  from: NonEmptyStringSchema.optional(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  kind: z.enum(KINDS),
});
type ChangedFile = z.infer<typeof FileSchema>;

const StateSchema = z.strictObject({
  // the checkout the snapshot was read in
  repo: NonEmptyStringSchema,
  target: z.string(),
  base: ShaSchema,
  head: ShaSchema,
  pullRequest: z
    .strictObject({
      number: z.number().int(),
      url: z.string(),
      state: z.string(),
      title: z.string(),
    })
    .optional(),
  files: z.array(FileSchema).min(1),
  // the levels published, lowest first
  levels: z.array(LevelSchema),
  // by chapter id: its files as they were decided, and each level it is written at
  chapters: z.record(
    z.string(),
    z.strictObject({
      files: z.array(NonEmptyStringSchema),
      levels: z.partialRecord(LevelSchema, z.enum(["written", "stale"])),
    }),
  ),
  // the two commits the page was last published at
  published: z.strictObject({ base: ShaSchema, head: ShaSchema }).optional(),
});
type State = z.infer<typeof StateSchema>;

const ChaptersSchema = z.strictObject({
  chapters: z
    .array(
      z.strictObject({
        id: z.number().int().positive(),
        title: NonEmptyStringSchema,
        does: NonEmptyStringSchema,
        effort: z.enum(["skim", "quick read", "normal read", "read with care"]),
        // empty only when a later head stopped changing every file the chapter had
        files: z.array(NonEmptyStringSchema),
        // by path: the kind a file counts as, where its name misleads
        kinds: z.record(NonEmptyStringSchema, z.enum(KINDS)).optional(),
      }),
    )
    .min(1)
    .refine(
      (list) => list.every((chapter, index) => chapter.id === index + 1),
      "chapter ids count up from 1 in reading order",
    ),
});
type Chapters = z.infer<typeof ChaptersSchema>;

// Loose, since a workflow may pass the stage more than it reads.
const ExplainInputSchema = z.looseObject({
  // a pull request's number or link, a branch, or "BASE HEAD"; empty is the current branch
  target: z.string().optional(),
  // the levels to write; all three when left out
  levels: z.array(LevelSchema).optional(),
  // the chapters the tour and deep-dive are written for; every chapter when left out
  chapters: z.array(z.number().int().positive()).optional(),
});

export const ExplainOutputSchema = z.strictObject({
  page: NonEmptyStringSchema,
  // the levels this run wrote
  levels: z.array(LevelSchema),
  snapshot: z.strictObject({
    base: ShaSchema,
    head: ShaSchema,
    files: z.number().int().positive(),
  }),
  // the chapters still stale
  stale: z.array(z.number().int().positive()),
  // what the page leaves out because no source supported it
  omissions: z.array(NonEmptyStringSchema),
});

export const schemas = {
  "explain-change.input.v1": ExplainInputSchema,
  "explain-change.output.v1": ExplainOutputSchema,
};

type CheckId = "files-accounted" | "cited-lines" | "levels-complete" | "links";
type Fault = Readonly<{ check: CheckId; message: string; hint: string; chapter?: number }>;

const git = async (repo: string, args: readonly string[]): Promise<string> => {
  const ran = await spawn("git", args, { cwd: repo });
  if (ran.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  return ran.stdout;
};

// Undefined when the file is missing; an error when it is there and out of shape.
const readShape = async <T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> => {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const json = parseJson(text);
  const parsed = schema.safeParse(json.ok ? json.value : undefined);
  if (parsed.success) return parsed.data;
  throw new Error(`${path} is not in shape:\n${z.prettifyError(parsed.error)}`);
};

const requireState = async (dir: string): Promise<State> => {
  const state = await readShape(join(dir, "snapshot.json"), StateSchema);
  if (state === undefined) throw new Error(`${dir} holds no snapshot: run snapshot first`);
  return state;
};

const requireChapters = async (dir: string): Promise<Chapters> => {
  const chapters = await readShape(join(dir, "chapters.json"), ChaptersSchema);
  if (chapters === undefined) throw new Error(`${dir} holds no chapters.json: decide the chapters`);
  return chapters;
};

const writeState = async (dir: string, state: State): Promise<void> => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "snapshot.json"), `${JSON.stringify(state, null, 2)}\n`);
};

// Lockfiles, build output, and files a command writes: *.generated.*, *.gen.*, protobuf output, and
// the recorded test timings and type bundles this repo regenerates.
const GENERATED =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|go\.sum)$|\.(lock|snap|map|min\.js|min\.css)$|\.(generated|gen|pb)\.[a-z]+$|_pb2\.py$|(^|\/)[^/]*-(timings|types)\.json$|(^|\/)(generated|__generated__|__snapshots__|dist|vendor)\//;
// Test files, and the helpers tests run on: a file named test-, fake-, mock- or stub-, or ending so.
const TEST =
  /\.(test|spec|e2e)\.[a-z]+$|_test\.[a-z]+$|(^|\/)(test|fake|mock|stub)[-_][^/]+\.[a-z]+$|[-_.](fake|mock|stub|fixtures?)\.[a-z]+$|(^|\/)conftest\.py$|(^|\/)(tests?|__tests__|__mocks__|mocks?|fakes?|testdata|test-utils|testing|e2e|fixtures|evals)\//;
// A skill's SKILL.md and references are instructions an agent runs, so they count as product.
const INSTRUCTIONS = /(^|\/)SKILL\.md$|(^|\/)skills\/[^/]+\/references\//;
const DOCS = /\.(md|mdx|rst|adoc)$|(^|\/)docs?\//;

export const classifyFile = (path: string): ChangedFile["kind"] => {
  if (GENERATED.test(path)) return "generated";
  if (TEST.test(path)) return "test";
  if (INSTRUCTIONS.test(path)) return "product";
  if (DOCS.test(path)) return "docs";
  return "product";
};

// git diff --numstat -z prints "ADDED\tREMOVED\tPATH\0" for a file, and for a renamed one
// "ADDED\tREMOVED\t\0FROM\0TO\0". A binary file's counts are "-".
export const parseNumstat = (text: string): ChangedFile[] => {
  const fields = text.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const [added, removed, path] = (fields[index] ?? "").split("\t");
    if (added === undefined || removed === undefined || path === undefined) continue;
    const renamed = path === "";
    const name = renamed ? (fields[index + 2] ?? "") : path;
    files.push({
      path: name,
      ...(renamed ? { from: fields[index + 1] ?? "" } : {}),
      added: Number(added) || 0,
      removed: Number(removed) || 0,
      kind: classifyFile(name),
    });
    if (renamed) index += 2;
  }
  return files;
};

type Totals = Readonly<{ files: number; added: number; removed: number }>;

const sumLines = (files: readonly ChangedFile[]): Totals => ({
  files: files.length,
  added: files.reduce((sum, file) => sum + file.added, 0),
  removed: files.reduce((sum, file) => sum + file.removed, 0),
});

type PullRequestFacts = Readonly<{
  number: number;
  url: string;
  state: string;
  title: string;
  // the branch it merges into, and its head commit
  base: string;
  head: string;
}>;
type ViewPullRequest = (repo: string, pr: string) => Promise<PullRequestFacts>;

const viewOnHost: ViewPullRequest = async (repo, pr) => {
  const host = await openGitHost(repo);
  if (!host.ok) throw new Error(host.error);
  const viewed = await host.value.view(pr);
  if (!viewed.ok) throw new Error(viewed.error);
  return viewed.value;
};

// A head is read from the checkout first. A base is read from origin first, since a local copy of
// the base branch is often behind it.
const resolveCommit = async (repo: string, rev: string, side: "base" | "head"): Promise<string> => {
  const names = side === "head" ? [rev, `origin/${rev}`] : [`origin/${rev}`, rev];
  for (const name of names) {
    const args = ["rev-parse", "--verify", "--quiet", `${name}^{commit}`];
    const ran = await spawn("git", args, { cwd: repo });
    if (ran.code === 0) return ran.stdout.trim();
  }
  throw new Error(`${rev} names no commit in ${repo}`);
};

// origin's default branch, else the first of main and master the checkout holds.
const findDefaultBranch = async (repo: string): Promise<string> => {
  const args = ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"];
  const origin = await spawn("git", args, { cwd: repo });
  if (origin.code === 0) return origin.stdout.trim();
  for (const name of ["main", "master"]) {
    const ran = await spawn("git", ["rev-parse", "--verify", "--quiet", name], { cwd: repo });
    if (ran.code === 0) return name;
  }
  throw new Error("cannot tell the default branch: pass a base and a head");
};

type Pinned = Pick<State, "base" | "head" | "pullRequest">;

// A merged pull request's base branch holds its head, so the merge base is the head and no diff is
// left: the two commits then have to be named.
const pinPullRequest = async (repo: string, pr: string, view: ViewPullRequest): Promise<Pinned> => {
  const { number, url, state, title, base, head } = await view(repo, pr.replace(/^#/, ""));
  await git(repo, ["fetch", "--quiet", "origin", base]);
  const held = await spawn("git", ["cat-file", "-e", `${head}^{commit}`], { cwd: repo });
  if (held.code !== 0) await git(repo, ["fetch", "--quiet", "origin", head]);
  const mergeBase = (await git(repo, ["merge-base", `origin/${base}`, head])).trim();
  if (mergeBase === head) {
    throw new Error(
      `pull request ${number} is ${state} and ${base} already holds it: pass its base and head commits, found as reading-the-change says`,
    );
  }
  return { base: mergeBase, head, pullRequest: { number, url, state, title } };
};

const isPullRequest = (target: string): boolean =>
  /^#?\d+$/.test(target) || /\/pull(-requests)?\/\d+/.test(target);

// The base is always the merge base of the two tips, so the diff holds only the head's own work.
const pinTarget = async (
  repo: string,
  target: readonly string[],
  view: ViewPullRequest,
): Promise<Pinned> => {
  const [first, second] = target;
  if (first !== undefined && second === undefined && isPullRequest(first)) {
    return pinPullRequest(repo, first, view);
  }
  const head = await resolveCommit(repo, second ?? first ?? "HEAD", "head");
  const tip = second === undefined ? await findDefaultBranch(repo) : (first ?? "");
  const tipCommit = await resolveCommit(repo, tip, "base");
  const base = (await git(repo, ["merge-base", tipCommit, head])).trim();
  if (base === head)
    throw new Error(`${second ?? first ?? "HEAD"} holds nothing that ${tip} lacks`);
  return { base, head };
};

// The changed files whose content differs between the published commits and the new ones, and the
// files only one of the two snapshots holds.
const listChangedSince = async (
  repo: string,
  before: Pick<State, "base" | "head" | "files">,
  now: Pick<State, "base" | "head" | "files">,
): Promise<readonly string[]> => {
  const diffNames = async (from: string, to: string): Promise<readonly string[]> => {
    if (from === to) return [];
    const names = await git(repo, ["diff", "--name-only", "-z", "--no-renames", from, to]);
    return names.split("\0").filter((name) => name !== "");
  };
  const touched = new Set([
    ...(await diffNames(before.head, now.head)),
    ...(await diffNames(before.base, now.base)),
  ]);
  const was = new Set(before.files.map((file) => file.path));
  const is = new Set(now.files.map((file) => file.path));
  return [...new Set([...was, ...is])]
    .filter((path) => touched.has(path) || was.has(path) !== is.has(path))
    .toSorted();
};

// Of the changed files, the ones the change itself alters as it did before: it adds and removes
// the same lines, and only a merge of the base moved them or changed the file around them.
const listShifted = async (
  repo: string,
  before: Pick<State, "base" | "head" | "files">,
  now: Pick<State, "base" | "head" | "files">,
  changed: readonly string[],
): Promise<readonly string[]> => {
  const readOwnDiff = async (at: typeof before, path: string): Promise<string | undefined> => {
    const file = at.files.find((each) => each.path === path);
    if (file === undefined) return undefined;
    const rows = await readRows({ repo, base: at.base, head: at.head }, file);
    return rows
      .filter((row) => row.sign !== " ")
      .map((row) => `${row.sign}${row.text}`)
      .join("\n");
  };
  const same = await Promise.all(
    changed.map(async (path) => {
      const was = await readOwnDiff(before, path);
      return was !== undefined && was === (await readOwnDiff(now, path));
    }),
  );
  return changed.filter((_, index) => same[index]);
};

type ChapterLevels = State["chapters"][string]["levels"];

const staleLevels = (levels: ChapterLevels): ChapterLevels =>
  Object.fromEntries(
    LEVELS.filter((level) => levels[level] !== undefined).map((level) => [level, "stale" as const]),
  );

const markStale = (chapters: State["chapters"], changed: readonly string[]): State["chapters"] =>
  Object.fromEntries(
    Object.entries(chapters).map(([id, chapter]) => {
      if (!chapter.files.some((file) => changed.includes(file))) return [id, chapter];
      return [id, { ...chapter, levels: staleLevels(chapter.levels) }];
    }),
  );

const listStale = (state: State): readonly number[] =>
  Object.entries(state.chapters)
    .filter(([, chapter]) => Object.values(chapter.levels).includes("stale"))
    .map(([id]) => Number(id));

// A level per chapter as the snapshot file holds it, so a writer sees what is owed without opening it.
const listChapterLevels = (state: State) =>
  Object.entries(state.chapters).map(([id, chapter]) => ({ id: Number(id), ...chapter.levels }));

// What a snapshot with no target pins: the change the page already explains, else the current branch.
const nameTarget = async (repo: string, before: State | undefined): Promise<readonly string[]> => {
  const recorded = before?.target.split(" ").filter((part) => part !== "") ?? [];
  if (recorded.length > 0) return recorded;
  return [(await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()];
};

// The files with the kind chapters.json gives them, where it gives one.
const applyKinds = (
  files: readonly ChangedFile[],
  { chapters }: Chapters,
): readonly ChangedFile[] => {
  const kinds: Record<string, ChangedFile["kind"]> = Object.fromEntries(
    chapters.flatMap((chapter) => Object.entries(chapter.kinds ?? {})),
  );
  return files.map((file) => ({ ...file, kind: kinds[file.path] ?? file.kind }));
};

const sumByKind = (files: readonly ChangedFile[]): Record<string, Totals> =>
  Object.fromEntries(
    KINDS.map((kind) => [kind, sumLines(files.filter((file) => file.kind === kind))]),
  );

type SnapshotInput = Readonly<{
  repo: string;
  dir: string;
  target: readonly string[];
  view?: ViewPullRequest;
}>;

// Pins the change and writes the snapshot file. When the page was published at other commits, the
// chapters that own a file whose content moved since are marked stale at every level written, and
// the ones whose own diff is the same are named, since only their line numbers are owed.
export const takeSnapshot = async ({ repo, dir, target, view = viewOnHost }: SnapshotInput) => {
  const before = await readShape(join(dir, "snapshot.json"), StateSchema);
  const asked = target.length > 0 ? target : await nameTarget(repo, before);
  const pinned = await pinTarget(repo, asked, view);
  const numstat = await git(repo, ["diff", "--numstat", "-z", "-M", pinned.base, pinned.head]);
  const files = parseNumstat(numstat);
  if (files.length === 0)
    throw new Error(`nothing differs between ${pinned.base} and ${pinned.head}`);
  const read = before?.published ?? before;
  const moved = read !== undefined && (read.base !== pinned.base || read.head !== pinned.head);
  const was =
    before !== undefined && read !== undefined && moved
      ? { base: read.base, head: read.head, files: before.files }
      : undefined;
  const now = { ...pinned, files };
  const changed = was === undefined ? [] : await listChangedSince(repo, was, now);
  const shifted = was === undefined ? [] : await listShifted(repo, was, now, changed);
  const state: State = {
    repo,
    target: asked.join(" "),
    ...pinned,
    files,
    levels: before?.levels ?? [],
    chapters: markStale(before?.chapters ?? {}, changed),
    ...(before?.published === undefined ? {} : { published: before.published }),
  };
  await writeState(dir, state);
  const owned = new Set(Object.values(state.chapters).flatMap((chapter) => chapter.files));
  const unassigned = owned.size === 0 ? [] : files.filter((file) => !owned.has(file.path));
  const stale = listStale(state);
  const shiftedOnly = stale.filter((id) => {
    const touched = state.chapters[String(id)]?.files.filter((file) => changed.includes(file));
    return touched?.length && touched.every((file) => shifted.includes(file));
  });
  return {
    file: join(dir, "snapshot.json"),
    base: state.base,
    head: state.head,
    ...sumLines(files),
    kinds: sumByKind(files),
    published: state.levels,
    chapters: listChapterLevels(state),
    ...(moved && before?.published !== undefined ? { since: before.published.head } : {}),
    changed,
    shifted,
    stale,
    shiftedOnly,
    unassigned: unassigned.map((file) => file.path),
  };
};

type Row = Readonly<{ sign: "+" | "-" | " "; old?: number; new?: number; text: string }>;

// Every line of one file's diff, with the number it has at the base and at the head.
export const parseDiffRows = (diff: string): readonly Row[] => {
  const rows: Row[] = [];
  let old = 0;
  let next = 0;
  let inHunk = false;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header !== null) {
      old = Number(header[1]);
      next = Number(header[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith("\\")) continue;
    // a page never keeps the carriage return of a CRLF line, so the row drops it too
    const text = line.slice(1).replace(/\r$/, "");
    if (line.startsWith("+")) {
      rows.push({ sign: "+", new: next, text });
      next += 1;
    } else if (line.startsWith("-")) {
      rows.push({ sign: "-", old, text });
      old += 1;
    } else {
      rows.push({ sign: " ", old, new: next, text });
      old += 1;
      next += 1;
    }
  }
  return rows;
};

const readRows = async (
  state: Pick<State, "repo" | "base" | "head">,
  file: ChangedFile,
): Promise<readonly Row[]> => {
  const paths = file.from === undefined ? [file.path] : [file.path, file.from];
  const args = ["diff", "-M", "-U1000000", state.base, state.head, "--", ...paths];
  return parseDiffRows(await git(state.repo, args));
};

type Placed = Readonly<{ row: Row; at: number }>;

// Where each row sits among the head's lines: at its own number, or for a removed row at the line
// that follows it, else at the last line. A removed file has no head lines, so its base lines count.
const placeRows = (rows: readonly Row[]): readonly Placed[] => {
  if (rows.every((row) => row.new === undefined)) {
    return rows.map((row) => ({ row, at: row.old ?? 0 }));
  }
  let at = rows.findLast((row) => row.new !== undefined)?.new ?? 0;
  return rows
    .toReversed()
    .map((row) => {
      at = row.new ?? at;
      return { row, at };
    })
    .toReversed();
};

// The head lines that changed, as runs: "3", "7-8".
const listChangedRanges = (placed: readonly Placed[]): readonly string[] => {
  const runs: [number, number][] = [];
  for (const { row, at } of placed) {
    if (row.sign === " ") continue;
    const last = runs.at(-1);
    if (last === undefined || at > last[1] + 1) runs.push([at, at]);
    else last[1] = at;
  }
  return runs.map(([first, last]) => (first === last ? `${first}` : `${first}-${last}`));
};

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// An attribute is read as the page writes it, so the four entities escapeHtml writes are undone.
const unescapeHtml = (text: string): string =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

// The rows of RANGE, a line or FIRST-LAST among the head's lines. Refuses a range the file does not
// hold, and one where nothing changed.
const pickRows = (rows: readonly Row[], path: string, range: string): readonly Row[] => {
  const [, from, to] = /^(\d+)(?:-(\d+))?$/.exec(range) ?? [];
  const first = Number(from);
  const last = Number(to ?? from);
  const placed = placeRows(rows);
  const length = Math.max(0, ...placed.map(({ at }) => at));
  if (from === undefined || first < 1 || last < first) {
    throw new Error(`"${range}" is no line range: give a line, or FIRST-LAST`);
  }
  if (last > length) throw new Error(`${path} has ${length} lines at the snapshot's head`);
  const picked = placed.filter(({ at }) => at >= first && at <= last).map(({ row }) => row);
  if (picked.every((row) => row.sign === " ")) {
    const changed = listChangedRanges(placed).join(", ");
    throw new Error(`lines ${range} of ${path} did not change: its changed lines are ${changed}`);
  }
  return picked;
};

const LINE_CLASS = { "+": "line add", "-": "line del", " ": "line" } as const;

// A line's identity on the page: its mark, its number and its text as written in the markup.
const lineKey = (row: Row): string =>
  `${LINE_CLASS[row.sign]}|${row.new ?? `-${row.old}`}|${escapeHtml(row.text)}`;

const renderLine = (row: Row): string => {
  const number = row.new === undefined ? `data-old="${row.old}"` : `data-new="${row.new}"`;
  const code = `<code>${escapeHtml(row.text)}</code>`;
  return `<div class="${LINE_CLASS[row.sign]}" ${number}><i>${row.new ?? ""}</i><b>${row.sign}</b>${code}</div>`;
};

// The page-kit markup of one hunk: the real diff lines of RANGE with the head's line numbers.
// Each note is LINE=TEXT, where LINE is a line the hunk shows, or -N for the removed line N, and TEXT
// goes into the page as markup.
export const cutHunk = (
  rows: readonly Row[],
  path: string,
  range: string,
  notes: readonly string[] = [],
): string => {
  const picked = pickRows(rows, path, range);
  const lines = picked.map(renderLine);
  const shown = new Set(picked.map((row) => `${row.new ?? `-${row.old}`}`));
  const items = notes.map((note) => {
    const [, line, text] = /^(-?\d+)=(.+)$/s.exec(note) ?? [];
    if (line === undefined) throw new Error(`"${note}" is no note: write LINE=TEXT`);
    if (!shown.has(line)) throw new Error(`the hunk of ${path} ${range} shows no line ${line}`);
    return `<li data-line="${line}">${text}</li>`;
  });
  const [first, last] = range.split("-");
  const where =
    last === undefined || last === first ? `line ${first}` : `lines ${first} to ${last}`;
  return [
    `<figure class="hunk" data-path="${escapeHtml(path)}" data-lines="${range}">`,
    `<figcaption><code>${escapeHtml(path)}</code> ${where}</figcaption>`,
    '<div class="code">',
    ...lines,
    "</div>",
    ...(items.length === 0 ? [] : ['<ol class="notes">', ...items, "</ol>"]),
    "</figure>",
  ].join("\n");
};

// What a page may hold in pictures, since the page a reader opens holds each one whole.
const PICTURE_BYTES = 200_000;
const PAGE_PICTURE_BYTES = 2_000_000;
const PICTURE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

type PictureInput = Readonly<{
  file: string;
  // the picture's name on the page, lowercase words joined by -
  name: string;
  alt: string;
  // goes into the page as markup
  caption: string;
  maxWidth?: number | undefined;
}>;

// Stores FILE under explanation/pictures, shrunk to maxWidth with ffmpeg where ffmpeg is there, and
// returns the figure that names it. The page names the picture and never holds its bytes while it
// is written; publish puts them into the page a reader opens.
export const addPicture = async (
  dir: string,
  { file, name, alt, caption, maxWidth = 1000 }: PictureInput,
): Promise<string> => {
  const extension = extname(file).slice(1).toLowerCase();
  if (PICTURE_TYPES[extension] === undefined) {
    throw new Error(
      `${file} is no png, jpg, jpeg, webp or gif: a page holds no video, so name one by its scenario and file`,
    );
  }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`"${name}" is no name for a picture: use lowercase words joined by -`);
  }
  const folder = join(dir, "pictures");
  await mkdir(folder, { recursive: true });
  const old = (await readdir(folder)).filter((each) => each.startsWith(`${name}.`));
  await Promise.all(old.map((each) => rm(join(folder, each))));
  const draw = (stored: string): string =>
    [
      '<figure class="shot">',
      `<img data-picture="${stored}" alt="${escapeHtml(alt)}">`,
      `<figcaption>${caption}</figcaption>`,
      "</figure>",
    ].join("\n");
  const shrunk = join(folder, `${name}.jpg`);
  // as asked, then coarser
  for (const quality of ["5", "12"]) {
    const scale = `scale='min(${maxWidth},iw)':-2`;
    const args = ["-nostdin", "-v", "error", "-y", "-i", file, "-frames:v", "1"];
    const ran = await spawn("ffmpeg", [...args, "-vf", scale, "-q:v", quality, shrunk], {
      cwd: dir,
    });
    if (ran.code !== 0) break;
    if ((await stat(shrunk)).size <= PICTURE_BYTES) return draw(`${name}.jpg`);
  }
  await rm(shrunk, { force: true });
  const original = await readFile(file);
  if (original.length > PICTURE_BYTES) {
    throw new Error(
      `${file} takes ${Math.round(original.length / 1000)} KB, and a page holds ${PICTURE_BYTES / 1000} KB a picture: give a smaller --max-width, and install ffmpeg, which shrinks it`,
    );
  }
  await writeFile(join(folder, `${name}.${extension}`), original);
  return draw(`${name}.${extension}`);
};

type PageHunk = {
  path: string;
  lines: string;
  chapter: number | undefined;
  // the deepest level among the elements the hunk sits in
  level: Level | undefined;
  // each line as the page writes it: its class, its number and its text
  rows: { mark: string; number: string; text: string }[];
  notes: { line: string; text: string }[];
};
type PageStepper = {
  views: string[];
  boxes: string[];
  steps: { view: string | null; lit: readonly string[] }[];
};
type PageChapter = { seen: number; levels: Set<Level>; text: string; effort: string | null };
type PageCounts = Readonly<{
  chapter: number | undefined;
  kind: string | null;
  files: string | null;
  added: string | null;
  removed: string | null;
}>;
type Scan = {
  hasHead: boolean;
  hasBody: boolean;
  ids: string[];
  links: { href: string; chapter: number | undefined }[];
  // the levels that have a section outside every chapter
  levels: Level[];
  // each section that is a child of main, in the page's order: its id and its h2's text
  sections: { id: string; heading: string }[];
  chapters: Map<number, PageChapter>;
  counts: PageCounts[];
  cites: {
    path: string;
    line: number;
    near: string | undefined;
    chapter: number | undefined;
    // the deepest level among the elements the citation sits in
    level: Level | undefined;
    // the sentence the citation stands in
    said: string;
  }[];
  hunks: PageHunk[];
  // the text of each pre outside a hunk and outside made-up data
  pres: string[];
  // the file each img names under explanation/pictures
  pictures: string[];
  // the chapter each piece of the chapters' map stands for
  mapped: string[];
  // each item of a files list: the path in its first code element, and its delta when it has one
  listed: { path: string; delta: string | undefined; chapter: number | undefined }[];
  // each labelled bar's parts: the size drawn and the label under it
  bars: { chapter: number | undefined; parts: { grow: number; label: string }[] }[];
  steppers: PageStepper[];
  strayCode: number;
  // markup that can run code, load a file or send a request
  unsafe: Unsafe[];
};

// A path may hold the brackets, parentheses, plus and dollar sign that route folders use, but starts
// on none of the brackets, so a citation in parentheses is still read.
const CITE = /(?<![\w/.@$+~-])([\w@.$+][\w@.$+~()[\]/-]*\.[A-Za-z]\w*):(\d+)/g;
// Text in these is code or made-up data, never a citation.
const QUIET = ["script", "style", "pre", ".code", "[data-example]"];

// The page is shown on the run viewer's own origin with nothing around it, so this is the only
// guard: nothing in the page may run code, load a file or send a request.
const REFUSED_TAGS = [
  "script",
  "style",
  "link",
  "base",
  "form",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "portal",
  "set",
  "animate",
  "animatetransform",
  "animatemotion",
];
const REFUSED_ATTRIBUTES = ["http-equiv", "action", "formaction", "ping", "srcset", "background"];
const LINK_ATTRIBUTES = ["href", "xlink:href"];
const SOURCE_ATTRIBUTES = ["src", "poster"];
// A browser decodes an entity before it reads an address or a url(...), so one could hide either.
// The five that escapeHtml and a hand-written ' produce hide nothing.
const HIDING_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#39);)(?:#|[a-z][a-z0-9]*;)/i;

type Unsafe = Readonly<{ message: string; hint: string }>;

const describeUnsafe = (tag: string, name: string, value: string): Unsafe | undefined => {
  const address = value.trim();
  if (name.startsWith("on") || REFUSED_ATTRIBUTES.includes(name)) {
    return {
      message: `a ${tag} element has the attribute ${name}`,
      hint: `take ${name} out: the page runs nothing and sends nothing`,
    };
  }
  // words for a reader, which nothing loads
  if (/^(data-|aria-)/.test(name) || name === "alt" || name === "title") return undefined;
  if (HIDING_ENTITY.test(value)) {
    return {
      message: `a ${tag} element's ${name} holds an entity, which could hide an address`,
      hint: "write the value plainly, with no entity but &amp;",
    };
  }
  if (LINK_ATTRIBUTES.includes(name)) {
    if (tag === "a" ? /^(#|https?:\/\/|mailto:)/i.test(address) : address.startsWith("#")) {
      return undefined;
    }
    return {
      message: `a ${tag} element's ${name} is ${address}`,
      hint:
        tag === "a"
          ? "link to an id of the page (#ID), a full http or https address, or mailto:"
          : `point it at an id of the page (#ID): only an a element may name a web address`,
    };
  }
  if (SOURCE_ATTRIBUTES.includes(name)) {
    if (/^data:/i.test(address)) return undefined;
    return {
      message: `a ${tag} element loads ${address}`,
      hint: "hold the image in the page as a data: address, or draw it with inline SVG",
    };
  }
  const loads =
    /url\s*\((?!\s*["']?#)/i.test(value) ||
    (name === "style" && /@import|image-set|\\/i.test(value));
  if (!loads) return undefined;
  return {
    message: `a ${tag} element's ${name} is ${address}, which can load a file`,
    hint: "keep a style attribute to sizes and positions, and point a url(...) only at an id of the page, as url(#ID)",
  };
};

const chapterId = (id: string | null): number | undefined => {
  const number = /^chapter-(\d+)$/.exec(id ?? "")?.[1];
  return number === undefined ? undefined : Number(number);
};

// The seven sections of the whole change, by id, in the order every level keeps.
const SECTIONS = [
  "problem",
  "change",
  "how-it-works",
  "ready",
  "where-to-look",
  "chapters",
  "check-yourself",
];
// Elements that sit inside a sentence. Any other element opens a block of text of its own.
const INLINE = new Set(
  "a abbr b br cite code del em i ins kbd mark q s small span strong sub sup time u var wbr".split(
    " ",
  ),
);

// The sentence of TEXT that holds the character at AT.
const cutSentence = (text: string, at: number): string => {
  const ends = [...text.slice(0, at).matchAll(/[.!?]\s+/g)];
  const last = ends.at(-1);
  const start = last === undefined ? 0 : last.index + last[0].length;
  const end = /[.!?](\s|$)/.exec(text.slice(at));
  const stop = end === null ? text.length : at + end.index + 1;
  return text.slice(start, stop).trim().replace(/\s+/g, " ");
};

// One pass over the page for everything the checks read. A stream parser hands over one element
// at a time, so the pass keeps where it is in these few variables.
const scanPage = async (html: string): Promise<Scan> => {
  const scan: Scan = {
    hasHead: false,
    hasBody: false,
    ids: [],
    links: [],
    levels: [],
    sections: [],
    chapters: new Map(),
    counts: [],
    cites: [],
    hunks: [],
    pres: [],
    pictures: [],
    mapped: [],
    listed: [],
    bars: [],
    steppers: [],
    strayCode: 0,
    unsafe: [],
  };
  let chapter: number | undefined;
  let hunk: PageHunk | undefined;
  let readingPath = false;
  let inPre = false;
  let quiet = 0;
  let examples = 0;
  let text = "";
  const paths: string[] = [];
  const around: Level[] = [];
  // the text of each open block, with the citations found in it and where each starts
  type Block = { text: string; cites: { cite: Scan["cites"][number]; at: number }[] };
  const blocks: Block[] = [{ text: "", cites: [] }];
  const closeBlock = (block: Block | undefined): void => {
    for (const { cite, at } of block?.cites ?? []) cite.said = cutSentence(block?.text ?? "", at);
  };
  const deepest = (): Level | undefined => LEVELS.findLast((level) => around.includes(level));
  // An element keeps one end-tag handler, and a later one replaces it. So each handler queues what
  // it undoes here, and the last handler of the pass registers them all together.
  const leaving: (() => void)[] = [];
  const within = (
    element: HTMLRewriterTypes.Element,
    enter: () => void,
    leave: () => void,
  ): void => {
    if (!element.canHaveContent || element.selfClosing) return;
    enter();
    leaving.push(leave);
  };
  const rewriter = new HTMLRewriter()
    .on("head", {
      element: () => {
        scan.hasHead = true;
      },
    })
    .on("body", {
      element: () => {
        scan.hasBody = true;
      },
    })
    .on("main > section", {
      element: (element) =>
        void scan.sections.push({ id: element.getAttribute("id") ?? "", heading: "" }),
    })
    .on("main > section > h2", {
      text: (chunk) => {
        const last = scan.sections.at(-1);
        if (last !== undefined) last.heading += chunk.text;
      },
    })
    .on("section.chapter", {
      element: (element) => {
        const id = chapterId(element.getAttribute("id"));
        if (id === undefined) return;
        const known = scan.chapters.get(id);
        scan.chapters.set(id, {
          seen: (known?.seen ?? 0) + 1,
          levels: new Set(),
          text: "",
          effort: element.getAttribute("data-effort"),
        });
        within(
          element,
          () => {
            chapter = id;
          },
          () => {
            chapter = undefined;
          },
        );
      },
    })
    .on("[id]", { element: (element) => void scan.ids.push(element.getAttribute("id") ?? "") })
    .on('a[href^="#"]', {
      element: (element) =>
        void scan.links.push({ href: element.getAttribute("href") ?? "", chapter }),
    })
    .on("[data-level]", {
      element: (element) => {
        const level = LevelSchema.safeParse(element.getAttribute("data-level")).data;
        if (level === undefined) return;
        const inside = chapter === undefined ? undefined : scan.chapters.get(chapter);
        if (inside === undefined) scan.levels.push(level);
        else inside.levels.add(level);
        within(
          element,
          () => void around.push(level),
          () => void around.pop(),
        );
      },
    })
    .on(".counts", {
      element: (element) => {
        const named = element.getAttribute("data-chapter");
        scan.counts.push({
          chapter: named === null ? chapter : Number(named),
          kind: element.getAttribute("data-kind"),
          files: element.getAttribute("data-files"),
          added: element.getAttribute("data-added"),
          removed: element.getAttribute("data-removed"),
        });
      },
    })
    .on("[data-path]", {
      element: (element) =>
        within(
          element,
          () => void paths.push(unescapeHtml(element.getAttribute("data-path") ?? "")),
          () => void paths.pop(),
        ),
    })
    .on("figure.hunk", {
      element: (element) => {
        const path = unescapeHtml(element.getAttribute("data-path") ?? "");
        const lines = element.getAttribute("data-lines") ?? "";
        const opened: PageHunk = { path, lines, chapter, level: deepest(), rows: [], notes: [] };
        scan.hunks.push(opened);
        within(
          element,
          () => {
            hunk = opened;
          },
          () => {
            hunk = undefined;
          },
        );
      },
    })
    .on(".code", {
      element: () => {
        if (hunk === undefined) scan.strayCode += 1;
      },
    })
    .on("figure.hunk .line", {
      element: (element) => {
        const number = element.getAttribute("data-new") ?? `-${element.getAttribute("data-old")}`;
        hunk?.rows.push({ mark: element.getAttribute("class") ?? "", number, text: "" });
      },
    })
    .on("figure.hunk .line code", {
      text: (chunk) => {
        const last = hunk?.rows.at(-1);
        if (last !== undefined) last.text += chunk.text;
      },
    })
    .on("figure.hunk [data-line]", {
      element: (element) =>
        void hunk?.notes.push({ line: element.getAttribute("data-line") ?? "", text: "" }),
    })
    .on("figure.hunk [data-line], figure.hunk [data-line] *", {
      text: (chunk) => {
        const last = hunk?.notes.at(-1);
        if (last !== undefined) last.text += chunk.text;
      },
    })
    .on(".files > li", {
      element: () => void scan.listed.push({ path: "", delta: undefined, chapter }),
    })
    .on(".files > li > code", {
      element: (element) =>
        within(
          element,
          () => {
            readingPath = scan.listed.at(-1)?.path === "";
          },
          () => {
            readingPath = false;
          },
        ),
      text: (chunk) => {
        const item = scan.listed.at(-1);
        if (readingPath && item !== undefined) item.path += chunk.text;
      },
    })
    .on(".files > li .delta", {
      text: (chunk) => {
        const item = scan.listed.at(-1);
        if (item !== undefined) item.delta = (item.delta ?? "") + chunk.text;
      },
    })
    .on(".bar.labelled", { element: () => void scan.bars.push({ chapter, parts: [] }) })
    .on(".bar.labelled > *", {
      element: (element) => {
        const grow = /flex-grow:\s*(\d+)/.exec(element.getAttribute("style") ?? "")?.[1];
        const label = element.getAttribute("data-label") ?? "";
        scan.bars.at(-1)?.parts.push({ grow: Number(grow), label });
      },
    })
    .on(".stepper", {
      element: () => void scan.steppers.push({ views: [], boxes: [], steps: [] }),
    })
    .on(".stepper .view[data-view]", {
      element: (element) =>
        void scan.steppers.at(-1)?.views.push(element.getAttribute("data-view") ?? ""),
    })
    .on(".stepper [data-box]", {
      element: (element) =>
        void scan.steppers.at(-1)?.boxes.push(element.getAttribute("data-box") ?? ""),
    })
    .on(".stepper ol.steps > li", {
      element: (element) => {
        const lit = (element.getAttribute("data-lit") ?? "").split(/\s+/).filter(Boolean);
        scan.steppers.at(-1)?.steps.push({ view: element.getAttribute("data-view"), lit });
      },
    })
    .on("img[data-picture]", {
      element: (element) => void scan.pictures.push(element.getAttribute("data-picture") ?? ""),
    })
    .on(".chapter-map [data-chapter]", {
      element: (element) => void scan.mapped.push(element.getAttribute("data-chapter") ?? ""),
    })
    .on("[data-example]", {
      element: (element) =>
        within(
          element,
          () => {
            examples += 1;
          },
          () => {
            examples -= 1;
          },
        ),
    })
    .on("pre", {
      element: (element) =>
        within(
          element,
          () => {
            inPre = hunk === undefined && examples === 0;
            if (inPre) scan.pres.push("");
          },
          () => {
            inPre = false;
          },
        ),
    })
    .on("*", {
      element: (element) => {
        const tag = element.tagName.toLowerCase();
        if (!INLINE.has(tag)) {
          within(
            element,
            () => void blocks.push({ text: "", cites: [] }),
            () => closeBlock(blocks.pop()),
          );
        }
        if (REFUSED_TAGS.includes(tag)) {
          const hint =
            "take it out: publish adds the stylesheet and the script, and the page holds nothing else that runs, loads or sends";
          scan.unsafe.push({ message: `the page holds a ${tag} element`, hint });
          return;
        }
        for (const [name, value] of element.attributes) {
          const found = describeUnsafe(tag, name.toLowerCase(), value);
          if (found !== undefined) scan.unsafe.push(found);
        }
      },
      text: (chunk) => {
        text += chunk.text;
        if (inPre) scan.pres[scan.pres.length - 1] += chunk.text;
        if (!chunk.lastInTextNode) return;
        const inside = chapter === undefined ? undefined : scan.chapters.get(chapter);
        if (inside !== undefined) inside.text += `${text} `;
        const block = blocks.at(-1);
        const start = block?.text.length ?? 0;
        if (block !== undefined) block.text += text;
        if (quiet === 0) {
          for (const match of text.matchAll(CITE)) {
            const cite = {
              path: match[1] ?? "",
              line: Number(match[2]),
              near: paths.at(-1),
              chapter,
              level: deepest(),
              said: "",
            };
            scan.cites.push(cite);
            block?.cites.push({ cite, at: start + match.index });
          }
        }
        text = "";
      },
    });
  for (const selector of QUIET) {
    rewriter.on(selector, {
      element: (element) =>
        within(
          element,
          () => {
            quiet += 1;
          },
          () => {
            quiet -= 1;
          },
        ),
    });
  }
  rewriter.on("*", {
    element: (element) => {
      const leaves = leaving.splice(0).toReversed();
      if (leaves.length === 0) return;
      element.onEndTag(() => {
        for (const leave of leaves) leave();
      });
    },
  });
  await rewriter.transform(new Response(html)).text();
  closeBlock(blocks[0]);
  return scan;
};

// chapters.json against the snapshot: every changed file sits in exactly one chapter. Once a level
// is published the chapters are frozen: none comes or goes, and a file stays where it was put.
const findFileFaults = (state: State, { chapters }: Chapters): readonly Fault[] => {
  const check: CheckId = "files-accounted";
  const changed = new Set(state.files.map((file) => file.path));
  const owners = (path: string): readonly number[] =>
    chapters.filter((chapter) => chapter.files.includes(path)).map((chapter) => chapter.id);
  const unknown = chapters.flatMap((chapter) =>
    chapter.files
      .filter((path) => !changed.has(path))
      .map((path) => ({
        check,
        chapter: chapter.id,
        message: `chapter ${chapter.id} lists ${path}, which the snapshot does not change`,
        hint: "take it out of chapters.json",
      })),
  );
  const misplaced = state.files.flatMap(({ path }) => {
    const ids = owners(path);
    if (ids.length === 1) return [];
    if (ids.length === 0) {
      const hint = "add it to the chapter whose files it works with; chapters.md says where";
      return [{ check, message: `${path} is in no chapter`, hint }];
    }
    const message = `${path} is in chapters ${ids.join(" and ")}`;
    return [{ check, message, hint: "keep it in one; another chapter may still show its hunk" }];
  });
  const miskinded = chapters.flatMap((chapter) =>
    Object.keys(chapter.kinds ?? {})
      .filter((path) => !chapter.files.includes(path))
      .map((path) => ({
        check,
        chapter: chapter.id,
        message: `chapter ${chapter.id} gives a kind to ${path}, which is not among its files`,
        hint: "give a kind only to a file the chapter lists",
      })),
  );
  if (state.levels.length === 0) return [...unknown, ...misplaced, ...miskinded];
  const frozen = Object.keys(state.chapters);
  const wanted = chapters.map((chapter) => String(chapter.id));
  const regrouped =
    frozen.join() === wanted.join()
      ? []
      : [
          {
            check,
            message: `a level is published with chapters ${frozen.join(", ")}, and chapters.json has ${wanted.join(", ")}`,
            hint: "chapters are frozen: keep the same chapters, and put a new file in one of them",
          },
        ];
  const moved = Object.entries(state.chapters).flatMap(([id, chapter]) =>
    chapter.files
      .filter((path) => changed.has(path) && !owners(path).includes(Number(id)))
      .map((path) => ({
        check,
        chapter: Number(id),
        message: `${path} belongs to chapter ${id}, and chapters.json moves it`,
        hint: `chapters are frozen: put it back in chapter ${id}`,
      })),
  );
  return [...unknown, ...misplaced, ...miskinded, ...regrouped, ...moved];
};

type Page = Readonly<{
  dir: string;
  state: State;
  chapters: Chapters;
  html: string;
  scan: Scan;
  // the level the run asked for, and the level of the file the page is or becomes
  level: Level;
  top: Level;
  // the chapters the run asked for; undefined means every chapter
  asked: readonly number[] | undefined;
  published: boolean;
}>;

// Whether the text names the path itself, and not a longer path that holds it.
const namesPath = (text: string, path: string): boolean => {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w/.@$+~-])${escaped}(?![\\w/-]|\\.\\w)`).test(text);
};

// Whether this run owes the chapter at the level: the skim covers every chapter, and the tour and
// deep-dive only the chapters asked for.
const isOwed = ({ level, asked }: Page, id: number, each: Level): boolean =>
  rank(each) <= rank(level) && (each === "skim" || asked === undefined || asked.includes(id));

// Whether the chapter is stale at the level and this run does not owe it there. What the page says
// of it at that level is then known to be old, and is judged in the run that rewrites it.
const isLeftStale = (page: Page, id: number | undefined, each: Level | undefined): boolean =>
  id !== undefined &&
  each !== undefined &&
  page.state.chapters[String(id)]?.levels[each] === "stale" &&
  !isOwed(page, id, each);

const formatDelta = (file: ChangedFile): string => `+${file.added} −${file.removed}`;

// The page against the snapshot and chapters.json: one section per chapter, marked with its
// effort and naming every file it owns, every count and every file's delta equal to the diff's, and
// a size bar whose parts add up to the added lines.
const findCountFaults = (page: Page): readonly Fault[] => {
  const { state, chapters, scan } = page;
  const check: CheckId = "files-accounted";
  const kinded = applyKinds(state.files, chapters);
  const sections = chapters.chapters.flatMap(({ id }) => {
    const seen = scan.chapters.get(id)?.seen ?? 0;
    if (seen === 1) return [];
    const message =
      seen === 0
        ? `the page has no section for chapter ${id}`
        : `chapter ${id} has ${seen} sections`;
    const hint = `give chapter ${id} one <section class="chapter" id="chapter-${id}">`;
    return [{ check, chapter: id, message, hint }];
  });
  const extra = [...scan.chapters.keys()]
    .filter((id) => !chapters.chapters.some((chapter) => chapter.id === id))
    .map((id) => ({
      check,
      message: `the page has a section for chapter ${id}, which chapters.json does not hold`,
      hint: "remove the section, or link to a chapter that exists",
    }));
  const counted = scan.counts.flatMap((counts) => {
    const chapter = chapters.chapters.find(({ id }) => id === counts.chapter);
    const subject =
      chapter === undefined ? (counts.kind ?? "the whole change") : `chapter ${chapter.id}`;
    const files = kinded.filter((file) => {
      if (chapter !== undefined) return chapter.files.includes(file.path);
      return counts.kind === null || file.kind === counts.kind;
    });
    const want = sumLines(files);
    const same =
      counts.files === String(want.files) &&
      counts.added === String(want.added) &&
      counts.removed === String(want.removed);
    if (same) return [];
    const hint = `write data-files="${want.files}" data-added="${want.added}" data-removed="${want.removed}"`;
    const message = `the counts for ${subject} differ from the snapshot's`;
    return [{ check, ...(chapter === undefined ? {} : { chapter: chapter.id }), message, hint }];
  });
  const uncounted = chapters.chapters
    .filter(
      ({ id }) => scan.chapters.has(id) && !scan.counts.some((counts) => counts.chapter === id),
    )
    .map(({ id }) => ({
      check,
      chapter: id,
      message: `chapter ${id} shows no counts`,
      hint: 'add <span class="counts"> with its data-files, data-added and data-removed',
    }));
  const efforts = chapters.chapters.flatMap(({ id, effort }) => {
    const marked = scan.chapters.get(id)?.effort;
    if (marked === undefined || marked === effort) return [];
    const message = `chapter ${id} is marked ${marked ?? "with no effort"}, and chapters.json says ${effort}`;
    return [
      { check, chapter: id, message, hint: `write data-effort="${effort}" on #chapter-${id}` },
    ];
  });
  const unnamed = chapters.chapters.flatMap(({ id, files }) => {
    const onPage = scan.chapters.get(id);
    if (onPage === undefined) return [];
    return files
      .filter((path) => !namesPath(unescapeHtml(onPage.text), path))
      .map((path) => ({
        check,
        chapter: id,
        message: `chapter ${id} never names ${path}`,
        hint: "list every file of the chapter once, by its full path, in the chapter's row",
      }));
  });
  const deltas = scan.listed.flatMap(({ path, delta, chapter }) => {
    if (delta === undefined || isLeftStale(page, chapter, "skim")) return [];
    const where = chapter === undefined ? {} : { chapter };
    const named = state.files.filter(
      (file) => file.path === path || file.path.endsWith(`/${path}`),
    );
    const [file] = named;
    if (file === undefined || named.length > 1) {
      const message = `a file list gives ${path} a delta, and ${named.length} changed files go by that name`;
      return [{ check, ...where, message, hint: "write the path as the snapshot lists it" }];
    }
    const want = formatDelta(file);
    if (delta.replace(/[\s,]/g, "").replace("-", "−") === want.replace(" ", "")) return [];
    const message = `the delta of ${file.path} is ${delta.trim()}, and the snapshot's is ${want}`;
    return [{ check, ...where, message, hint: `write <span class="delta">${want}</span>` }];
  });
  const bars = scan.bars.flatMap(({ chapter: id, parts }) => {
    const owner = chapters.chapters.find((chapter) => chapter.id === id);
    const where = owner === undefined ? {} : { chapter: owner.id };
    const inside = state.files.filter(
      (file) => owner === undefined || owner.files.includes(file.path),
    );
    const want = sumLines(inside).added;
    const drawn = parts.reduce((sum, part) => sum + part.grow, 0);
    const mislabelled = parts
      .filter(({ grow, label }) => !label.replaceAll(",", "").split(/\D+/).includes(String(grow)))
      .map(({ grow, label }) => ({
        check,
        ...where,
        message: `the size bar's part "${label}" is drawn with flex-grow ${grow}`,
        hint: "give the part's number in its data-label and the same number as its flex-grow",
      }));
    if (drawn === want || mislabelled.length > 0) return mislabelled;
    const subject = owner === undefined ? "the change" : `chapter ${owner.id}`;
    const message = `the size bar's parts add up to ${drawn}, and ${subject} adds ${want} lines`;
    const hint = `count added lines in every part, so that they add up to ${want}`;
    return [{ check, ...where, message, hint }];
  });
  return [
    ...sections,
    ...extra,
    ...efforts,
    ...counted,
    ...uncounted,
    ...unnamed,
    ...deltas,
    ...bars,
  ];
};

// The value, or undefined when the function throws.
const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

// The file's lines at the head, or at the base when the head no longer has it.
const readLines = async (state: State, path: string): Promise<readonly string[] | undefined> => {
  for (const commit of [state.head, state.base]) {
    const shown = await spawn("git", ["show", `${commit}:${path}`], { cwd: state.repo });
    if (shown.code === 0) return shown.stdout.replace(/\n$/, "").split("\n");
  }
  return undefined;
};

// A hunk or citation in a chapter's stale level is judged only when this run owes that level.
const dropLeftStale = <T extends { chapter: number | undefined; level: Level | undefined }>(
  page: Page,
  found: readonly T[],
): readonly T[] => found.filter(({ chapter, level }) => !isLeftStale(page, chapter, level));

// Each citation with the file it names, or with none when several changed files end in its path,
// and every cited file's lines.
const readCited = async (page: Page) => {
  const { state, scan } = page;
  const cites = dropLeftStale(page, scan.cites).map((cite) => {
    const { path, near } = cite;
    const ending = state.files.filter(
      (file) => file.path === path || file.path.endsWith(`/${path}`),
    );
    const around = near === path || near?.endsWith(`/${path}`) ? near : undefined;
    const full = around ?? (ending.length > 1 ? undefined : (ending[0]?.path ?? path));
    return { ...cite, ending: ending.length, full };
  });
  const cited = new Set(cites.flatMap(({ full }) => (full === undefined ? [] : [full])));
  const files = new Map(
    await Promise.all(
      [...cited].map(async (full) => [full, await readLines(state, full)] as const),
    ),
  );
  return { cites, files };
};

// Every hunk is the lines the hunk command prints for it and sits above the skim, every note sits
// on a line its hunk shows, and every PATH:LINE names a line the file has. A hunk or citation in a chapter's stale
// level is judged only when this run owes that level.
const findCitedFaults = async (page: Page): Promise<readonly Fault[]> => {
  const { state, scan } = page;
  const check: CheckId = "cited-lines";
  const shown = dropLeftStale(page, scan.hunks);
  const rowsByPath = new Map(
    await Promise.all(
      state.files
        .filter((file) => shown.some((hunk) => hunk.path === file.path))
        .map(async (file) => [file.path, await readRows(state, file)] as const),
    ),
  );
  const hunks = shown.flatMap(({ path, lines, chapter, rows, notes }) => {
    const where = chapter === undefined ? {} : { chapter };
    const hint = `paste what hunk ${path} ${lines} prints, unchanged, and pin notes to its lines`;
    const real = rowsByPath.get(path);
    if (real === undefined) {
      const message = `a hunk shows ${path}, which the snapshot does not change`;
      return [{ check, ...where, message, hint }];
    }
    const picked = attempt(() => pickRows(real, path, lines));
    const written = rows.map(({ mark, number, text }) => `${mark}|${number}|${text}`);
    if (picked === undefined || picked.map(lineKey).join("\n") !== written.join("\n")) {
      const message = `the hunk of ${path} ${lines} differs from the snapshot`;
      return [{ check, ...where, message, hint }];
    }
    const numbers = new Set(picked.map((row) => `${row.new ?? `-${row.old}`}`));
    return notes
      .filter(({ line }) => !numbers.has(line))
      .map(({ line }) => ({
        check,
        ...where,
        message: `a note is pinned to line ${line}, which the hunk of ${path} ${lines} does not show`,
        hint: "set data-line to a line of the hunk, or -N for the removed line N",
      }));
  });
  const early = shown
    .filter(({ level }) => level === undefined || level === "skim")
    .map(({ path, lines, chapter }) => ({
      check,
      ...(chapter === undefined ? {} : { chapter }),
      message: `the skim shows a hunk of ${path} ${lines}`,
      hint: 'the skim holds no code: put the hunk inside an element marked data-level="tour", or in the chapter\'s deep-dive',
    }));
  const { cites, files } = await readCited(page);
  const miscited = cites.flatMap(({ path, line, chapter, ending, full }) => {
    const where = chapter === undefined ? {} : { chapter };
    if (full === undefined) {
      const message = `${path}:${line} is cited, and ${ending} changed files end in ${path}`;
      return [{ check, ...where, message, hint: "write the path from the repo's root" }];
    }
    const length = files.get(full)?.length;
    if (length === undefined) {
      const message = `${path}:${line} is cited, and the snapshot's head holds no such file`;
      const hint = "write the path from the repo's root, or mark made-up data with data-example";
      return [{ check, ...where, message, hint }];
    }
    if (line >= 1 && line <= length) return [];
    const message = `${path}:${line} is cited, and ${full} has ${length} lines at the snapshot's head`;
    return [{ check, ...where, message, hint: "read the line's number off the hunk command" }];
  });
  const stray =
    scan.strayCode === 0
      ? []
      : [
          {
            check,
            message: `${scan.strayCode} code block(s) sit outside a hunk figure`,
            hint: "show code only as the hunk command prints it",
          },
        ];
  return [...hunks, ...early, ...miscited, ...stray];
};

const isWrittenAt = (state: State, id: number, level: Level): boolean =>
  state.chapters[String(id)]?.levels[level] !== undefined;

// The sections of the whole change are the page's seven, in their order, with headings the page
// script numbers. Each level up to the one asked for has a section of its own, unless the run asked
// for some chapters only, and above the skim a block in every chapter owed. A level keeps every chapter it
// had. A published page also has its files, no working copy beside it and no owed chapter stale.
const findLevelFaults = async (page: Page): Promise<readonly Fault[]> => {
  const { dir, state, chapters, scan, level, top, asked, published } = page;
  const check: CheckId = "levels-complete";
  const skeleton = [...(scan.hasHead ? [] : ["head"]), ...(scan.hasBody ? [] : ["body"])].map(
    (tag) => ({
      check,
      message: `the page has no <${tag}>`,
      hint: "start from the page skeleton in page-kit",
    }),
  );
  const placed = scan.sections.map((section) => ({ ...section, at: SECTIONS.indexOf(section.id) }));
  const unknown = placed
    .filter(({ at }) => at === -1)
    .map(({ id }) => ({
      check,
      message: `the section ${id === "" ? "with no id" : id} is none of the page's sections`,
      hint: `give it the id of the section it is (${SECTIONS.join(", ")}), or put it inside one of them under an h3`,
    }));
  const known = placed.filter(({ at }) => at !== -1);
  const disordered = known.flatMap((section, index) => {
    const before = known[index - 1];
    if (before === undefined || before.at <= section.at) return [];
    const message = `${section.id} comes after ${before.id}`;
    return [{ check, message, hint: `keep the page's order: ${SECTIONS.join(", ")}` }];
  });
  const numbered = placed
    .map(({ heading }) => heading.trim().replace(/\s+/g, " "))
    .filter((heading) => /^\d+\s*[.):]/.test(heading))
    .map((heading) => ({
      check,
      message: `the heading "${heading}" is numbered by hand`,
      hint: "write the title alone: the page script numbers the sections the level shown holds",
    }));
  const layout = [...skeleton, ...unknown, ...disordered, ...numbered];
  const onPage = LEVELS.filter((each) => rank(each) <= rank(top));
  const sections = LEVELS.filter((each) => rank(each) <= rank(level))
    .filter((each) => each === "skim" || asked === undefined)
    .filter((each) => !scan.levels.includes(each))
    .map((each) => ({
      check,
      message: `the page has no ${each} section`,
      hint: `mark each section of the ${each} with data-level="${each}"`,
    }));
  const blocks = onPage
    .filter((each) => each !== "skim")
    .flatMap((each) =>
      chapters.chapters
        .filter(({ id }) => isOwed(page, id, each) || isWrittenAt(state, id, each))
        .filter(({ id }) => !scan.chapters.get(id)?.levels.has(each))
        .map(({ id }) => ({
          check,
          chapter: id,
          message: `chapter ${id} has no ${each}`,
          hint:
            each === "deep-dive"
              ? `write chapters/${id}.html`
              : `add an element with data-level="${each}" inside #chapter-${id}`,
        })),
    );
  if (!published) return [...layout, ...sections, ...blocks];
  const left = (await readdir(dir))
    .filter((name) => name.endsWith(".wip.html"))
    .map((name) => ({
      check,
      message: `the working copy ${name} is left`,
      hint: `finish it and run publish, or delete ${name}`,
    }));
  const missing = LEVELS.filter((each) => rank(each) <= rank(level))
    .filter((each) => !state.levels.includes(each) || !existsSync(join(dir, `${each}.html`)))
    .map((each) => ({
      check,
      message: `${each} was asked for and is not published`,
      hint: `write the ${each} and run publish ${each}`,
    }));
  const stale = chapters.chapters.flatMap(({ id }) =>
    LEVELS.filter((each) => isOwed(page, id, each))
      .filter((each) => state.chapters[String(id)]?.levels[each] === "stale")
      .map((each) => ({
        check,
        chapter: id,
        message: `chapter ${id} is stale at the ${each}: its files changed after it was written`,
        hint: `redo its ${each} in a working copy, then publish`,
      })),
  );
  return [...layout, ...sections, ...blocks, ...left, ...missing, ...stale];
};

const removeLevels = (html: string, levels: readonly Level[]): Promise<string> =>
  levels
    .reduce(
      (rewriter, level) =>
        rewriter.on(`[data-level="${level}"]`, { element: (element) => void element.remove() }),
      new HTMLRewriter(),
    )
    .transform(new Response(html))
    .text();

const isDangling = (href: string, ids: ReadonlySet<string>): boolean => {
  const id = attempt(() => decodeURIComponent(href.slice(1)));
  return href.length > 1 && (id === undefined || !ids.has(id));
};

// Every id once, every link to an id the page holds, in the page and in each lower level's own
// file, every step wired to a view and boxes its step-through holds, every piece of the chapters'
// map standing for a chapter, every picture in the pictures folder and within what a page may
// hold, and no markup that runs or loads.
const findLinkFaults = async (page: Page): Promise<readonly Fault[]> => {
  const { dir, html, scan, top } = page;
  const check: CheckId = "links";
  const unmapped = scan.mapped
    .filter((named) => !page.chapters.chapters.some(({ id }) => String(id) === named))
    .map((named) => ({
      check,
      message: `a piece of the chapters' map stands for chapter ${named}, and chapters.json holds no such chapter`,
      hint: "set data-chapter to a chapter's number, or leave it off a piece no chapter changes",
    }));
  const sizes = await Promise.all(
    [...new Set(scan.pictures)].map(async (name) => {
      const file = name.includes("/") ? undefined : join(dir, "pictures", name);
      const found = file === undefined ? undefined : await stat(file).catch(() => undefined);
      return { name, size: found?.size };
    }),
  );
  const lost = sizes
    .filter(({ size }) => size === undefined)
    .map(({ name }) => ({
      check,
      message: `the page shows the picture ${name}, and explanation/pictures holds no such file`,
      hint: "run explain picture FILE --as NAME, and paste the figure it prints",
    }));
  const taken = sizes.reduce((sum, { size }) => sum + (size ?? 0), 0);
  const heavy =
    taken <= PAGE_PICTURE_BYTES
      ? []
      : [
          {
            check,
            message: `the page's pictures take ${Math.round(taken / 1000)} KB, and a page holds ${PAGE_PICTURE_BYTES / 1000} KB of them`,
            hint: "show the pictures a reader needs, and print a large one again with a smaller --max-width",
          },
        ];
  const ids = new Set(scan.ids);
  const twice = [...ids]
    .filter((id) => scan.ids.filter((other) => other === id).length > 1)
    .map((id) => ({
      check,
      message: `the id ${id} is on the page more than once`,
      hint: "give each element its own id",
    }));
  const dangling = scan.links
    .filter(({ href }) => isDangling(href, ids))
    .map(({ href, chapter }) => ({
      check,
      ...(chapter === undefined ? {} : { chapter }),
      message: `a link points at ${href}, and no element has that id`,
      hint: "link to an id the page holds, such as #chapter-2",
    }));
  const unsafe = scan.unsafe.map((found) => ({ check, ...found }));
  const lower = await Promise.all(
    LEVELS.filter((each) => rank(each) < rank(top)).map(async (each) => {
      const above = LEVELS.filter((other) => rank(other) > rank(each));
      const own = await scanPage(await removeLevels(html, above));
      const held = new Set(own.ids);
      return own.links
        .filter(({ href }) => isDangling(href, held) && !isDangling(href, ids))
        .map(({ href, chapter }) => ({
          check,
          ...(chapter === undefined ? {} : { chapter }),
          message: `the ${each}'s own file links to ${href}, which only a deeper level holds`,
          hint: 'wrap the link in <span data-level="LEVEL">, with the level that holds its target',
        }));
    }),
  );
  const unwired = scan.steppers.flatMap(({ views, boxes, steps }) =>
    steps.flatMap(({ view, lit }) => [
      ...(view === null || views.includes(view)
        ? []
        : [
            {
              check,
              message: `a step shows the view ${view}, and its step-through holds no view of that name`,
              hint: 'set data-view to the data-view of a <div class="view"> in the same stepper',
            },
          ]),
      ...lit
        .filter((name) => !boxes.includes(name))
        .map((name) => ({
          check,
          message: `a step lights ${name}, and its step-through holds no data-box of that name`,
          hint: "name in data-lit only the data-box values the same stepper holds",
        })),
    ]),
  );
  return [
    ...twice,
    ...dangling,
    ...lower.flat(),
    ...unwired,
    ...unmapped,
    ...unsafe,
    ...lost,
    ...heavy,
  ];
};

// Puts each chapter's block at the end of its chapter, in place of the block it had.
const insertBlocks = (html: string, blocks: ReadonlyMap<number, string>): Promise<string> =>
  new HTMLRewriter()
    .on("section.chapter [data-block]", {
      element: (element) => {
        if (blocks.has(Number(element.getAttribute("data-block")))) element.remove();
      },
    })
    .on("section.chapter", {
      element: (element) => {
        const id = chapterId(element.getAttribute("id"));
        const block = id === undefined ? undefined : blocks.get(id);
        if (block === undefined) return;
        const opening = `<div class="deep-dive" data-level="deep-dive" data-block="${id}">`;
        element.append(`${opening}\n${block.trim()}\n</div>\n`, { html: true });
      },
    })
    .transform(new Response(html))
    .text();

const readBlocks = async (dir: string, only?: number): Promise<ReadonlyMap<number, string>> => {
  const names = await readdir(join(dir, "chapters")).catch(() => []);
  const blocks = await Promise.all(
    names.flatMap((name) => {
      const id = Number(/^(\d+)\.html$/.exec(name)?.[1]);
      if (Number.isNaN(id) || (only !== undefined && id !== only)) return [];
      return [readFile(join(dir, "chapters", name), "utf8").then((text) => [id, text] as const)];
    }),
  );
  return new Map(blocks);
};

type CheckOptions = Readonly<{
  chapters?: readonly number[] | undefined;
  // judge only this chapter's deep-dive block, for the subagent that writes it
  block?: number | undefined;
  // judge the published page, whatever working copy lies beside it
  published?: boolean;
}>;

// The page a level's work is judged on: the level's working copy with the chapter blocks put in,
// or with none, the highest published level.
const loadPage = async (dir: string, level: Level, options: CheckOptions): Promise<Page> => {
  const state = await requireState(dir);
  const chapters = await requireChapters(dir);
  const named = [
    ...(options.chapters ?? []),
    ...(options.block === undefined ? [] : [options.block]),
  ];
  const unknown = named.filter((id) => !chapters.chapters.some((chapter) => chapter.id === id));
  if (unknown.length > 0) {
    throw new Error(`chapters.json holds no chapter ${unknown.join(", ")}`);
  }
  const highest = state.levels.at(-1);
  const wip = join(dir, `${level}.wip.html`);
  const published = options.published === true || !existsSync(wip);
  if (published && options.block !== undefined) {
    throw new Error(
      `${level}.wip.html is not there: make the working copy before checking a block`,
    );
  }
  if (published && highest === undefined) {
    throw new Error(`${level}.wip.html is not there, and no level is published yet`);
  }
  const top = highest !== undefined && (published || rank(highest) > rank(level)) ? highest : level;
  const source = await readFile(published ? join(dir, `${top}.html`) : wip, "utf8");
  const withBlocks = !published && top === "deep-dive";
  const html = withBlocks
    ? await insertBlocks(source, await readBlocks(dir, options.block))
    : source;
  const scan = await scanPage(html);
  return { dir, state, chapters, html, scan, level, top, asked: options.chapters, published };
};

type FindFaults = (page: Page) => readonly Fault[] | Promise<readonly Fault[]>;

// What each check runs, in the order check and publish print the faults.
const FINDERS: Readonly<Record<CheckId, readonly FindFaults[]>> = {
  "files-accounted": [(page) => findFileFaults(page.state, page.chapters), findCountFaults],
  "cited-lines": [findCitedFaults],
  "levels-complete": [findLevelFaults],
  links: [findLinkFaults],
};
const CHECK_IDS: readonly CheckId[] = [
  "files-accounted",
  "cited-lines",
  "levels-complete",
  "links",
];

const findPageFaults = async (
  page: Page,
  checks: readonly CheckId[] = CHECK_IDS,
): Promise<readonly Fault[]> => {
  const finders = checks.flatMap((check) => FINDERS[check]);
  return (await Promise.all(finders.map((find) => find(page)))).flat();
};

// Every failure of the four checks on LEVEL's working copy or, with none, on the published page.
export const checkLevel = async (
  dir: string,
  level: Level,
  options: CheckOptions = {},
): Promise<readonly Fault[]> => {
  const faults = await findPageFaults(await loadPage(dir, level, options));
  return options.block === undefined
    ? faults
    : faults.filter((fault) => fault.chapter === options.block);
};

const isSameSet = (one: readonly string[], other: readonly string[]): boolean =>
  one.length === other.length && one.every((item) => other.includes(item));

export const checkChapters = async (dir: string) => {
  const state = await requireState(dir);
  const chapters = await requireChapters(dir);
  const failures = findFileFaults(state, chapters);
  const perChapter = chapters.chapters.map(({ id, title, files }) => ({
    id,
    title,
    ...sumLines(state.files.filter((file) => files.includes(file.path))),
  }));
  const totals = { chapters: perChapter, total: sumLines(state.files) };
  const kinds = sumByKind(applyKinds(state.files, chapters));
  if (failures.length > 0) return { ok: false, failures, ...totals, kinds };
  // A chapter whose files changed no longer matches what is written for it.
  const recorded = Object.fromEntries(
    chapters.chapters.map(({ id, files }) => {
      const before = state.chapters[String(id)];
      const levels = before?.levels ?? {};
      const same = before === undefined || isSameSet(before.files, files);
      return [String(id), { files, levels: same ? levels : staleLevels(levels) }];
    }),
  );
  const next = { ...state, chapters: recorded };
  await writeState(dir, next);
  return { ok: true, failures, ...totals, kinds, stale: listStale(next) };
};

// Every PATH:LINE and every note pinned in a hunk that LEVEL shows, each beside the line of code it
// points at, so a writer can read the one against the other. A deeper level's are left to its own
// listing.
export const listCites = async (dir: string, level: Level, options: CheckOptions = {}) => {
  const page = await loadPage(dir, level, options);
  const keepShown = <T extends { chapter: number | undefined; level: Level | undefined }>(
    found: readonly T[],
  ): readonly T[] =>
    found
      .filter((each) => each.level === undefined || rank(each.level) <= rank(level))
      .filter((each) => options.block === undefined || each.chapter === options.block);
  const { cites, files } = await readCited(page);
  const where = (chapter: number | undefined) => (chapter === undefined ? {} : { chapter });
  return {
    cites: keepShown(cites).map(({ path, line, chapter, said, full }) => ({
      at: `${path}:${line}`,
      ...where(chapter),
      code: (full === undefined ? undefined : files.get(full)?.[line - 1]) ?? null,
      said,
    })),
    notes: keepShown(page.scan.hunks).flatMap(({ path, chapter, rows, notes }) =>
      notes.map(({ line, text }) => ({
        at: `${path}:${line}`,
        ...where(chapter),
        code: unescapeHtml(rows.find((row) => row.number === line)?.text ?? ""),
        note: text.trim(),
      })),
    ),
  };
};

// A warning for each pre that holds two or more lines the change adds to or removes from a product
// file. Whether they are code typed into the page or a message the code prints, which may stay,
// only the writer can tell, so this fails nothing.
export const listTypedCode = async (
  dir: string,
  level: Level,
  options: CheckOptions = {},
): Promise<readonly string[]> => {
  const { state, chapters, scan } = await loadPage(dir, level, options);
  if (scan.pres.length === 0) return [];
  const product = applyKinds(state.files, chapters).filter((file) => file.kind === "product");
  const changed = await Promise.all(
    product.map(async (file) => {
      const rows = (await readRows(state, file)).filter((row) => row.sign !== " ");
      return { path: file.path, lines: new Set(rows.map((row) => row.text.trim())) };
    }),
  );
  return scan.pres.flatMap((pre) => {
    const typed = unescapeHtml(pre)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length >= 10);
    return changed.flatMap(({ path, lines }) => {
      const found = typed.filter((line) => lines.has(line)).length;
      if (found < 2) return [];
      return [
        `a pre holds ${found} lines the change adds to or removes from ${path}: show code with the hunk command; a message the code prints may stay`,
      ];
    });
  });
};

// How many of the lines the change adds it removes elsewhere, among the files at PATHS (each a file
// or a folder; every changed file when none is given). Lines are compared without the space around
// them, so code that was moved and indented anew still counts, and blank lines never do.
export const countMoved = async (dir: string, paths: readonly string[]) => {
  const state = await requireState(dir);
  const isAt = (file: ChangedFile, path: string): boolean =>
    [file.path, file.from].includes(path) || file.path.startsWith(`${path.replace(/\/$/, "")}/`);
  const unknown = paths.filter((path) => !state.files.some((file) => isAt(file, path)));
  if (unknown.length > 0) {
    throw new Error(
      `the snapshot changes no file at ${unknown.join(", ")}: name each file or folder in full, as snapshot.json lists it, a deleted file too`,
    );
  }
  const files = state.files.filter(
    (file) => paths.length === 0 || paths.some((path) => isAt(file, path)),
  );
  const rows = await Promise.all(files.map((file) => readRows(state, file)));
  const left = new Map<string, number>();
  for (const row of rows.flat()) {
    const text = row.text.trim();
    if (row.sign === "-" && text !== "") left.set(text, (left.get(text) ?? 0) + 1);
  }
  const into = files.map((file, index) => {
    const matched = (rows[index] ?? []).filter((row) => {
      const text = row.text.trim();
      const open = left.get(text) ?? 0;
      if (row.sign !== "+" || open === 0) return false;
      left.set(text, open - 1);
      return true;
    });
    return { path: file.path, added: file.added, moved: matched.length };
  });
  const totals = sumLines(files);
  const moved = into.reduce((sum, file) => sum + file.moved, 0);
  return {
    ...totals,
    moved,
    rest: totals.added - moved,
    into: into.filter((file) => file.moved > 0),
  };
};

// A warning when the change's head is no longer the snapshot's: a pull request's head as the host
// gives it, else the commit the target's head names in the checkout. A page may describe an older
// head on purpose, so this fails nothing.
export const findMovedHead = async (
  dir: string,
  view: ViewPullRequest = viewOnHost,
): Promise<readonly string[]> => {
  const { repo, target, head, pullRequest } = await requireState(dir);
  const name = target.split(" ").at(-1) ?? "HEAD";
  const subject = pullRequest === undefined ? name : `pull request ${pullRequest.number}`;
  try {
    const current =
      pullRequest === undefined
        ? await resolveCommit(repo, name, "head")
        : (await view(repo, String(pullRequest.number))).head;
    if (current === head) return [];
    return [
      `the change has moved on: the snapshot's head is ${head}, and ${subject} is now at ${current}; run snapshot again to explain the new head`,
    ];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [
      `the current head of ${subject} could not be read (${reason}), so it is not known whether the change has moved on`,
    ];
  }
};

// What each chapter is written at once the page is published: a level this run owed is written;
// any other keeps what the snapshot file said, so a stale one stays stale.
const recordLevels = (page: Page): State["chapters"] => {
  const { state, chapters, scan } = page;
  return Object.fromEntries(
    chapters.chapters.map(({ id, files }) => {
      const before = state.chapters[String(id)]?.levels ?? {};
      const onPage = scan.chapters.get(id);
      const present = LEVELS.filter((each) =>
        each === "skim" ? onPage !== undefined : onPage?.levels.has(each),
      );
      const levels = Object.fromEntries(
        present.map((each) => [
          each,
          isOwed(page, id, each) ? ("written" as const) : (before[each] ?? ("written" as const)),
        ]),
      );
      return [String(id), { files, levels }];
    }),
  );
};

// A chapter still stale at some level says so on the page.
const stampStale = (html: string, chapters: State["chapters"]): Promise<string> =>
  new HTMLRewriter()
    .on("section.chapter", {
      element: (element) => {
        const levels = chapters[String(chapterId(element.getAttribute("id")))]?.levels ?? {};
        const stale = LEVELS.filter((level) => levels[level] === "stale");
        if (stale.length > 0) element.setAttribute("data-stale", stale.join(" "));
        else if (element.hasAttribute("data-stale")) element.removeAttribute("data-stale");
      },
    })
    .transform(new Response(html))
    .text();

// The page a reader opens: the stylesheet, the script and every picture inside it.
const inlineKit = async (html: string, dir: string): Promise<string> => {
  const kit = join(import.meta.dir, "..", "references");
  const css = await readFile(join(kit, "page-kit.css"), "utf8");
  const js = await readFile(join(kit, "page-kit.js"), "utf8");
  const names = await readdir(join(dir, "pictures")).catch(() => []);
  const held = new Map(
    await Promise.all(
      names.map(async (name) => {
        const bytes = await readFile(join(dir, "pictures", name));
        const type = PICTURE_TYPES[extname(name).slice(1)] ?? "image/jpeg";
        return [name, `data:${type};base64,${bytes.toString("base64")}`] as const;
      }),
    ),
  );
  return new HTMLRewriter()
    .on("img[data-picture]", {
      element: (element) => {
        const address = held.get(element.getAttribute("data-picture") ?? "");
        if (address !== undefined) element.setAttribute("src", address);
      },
    })
    .on("head", {
      element: (element) => void element.append(`<style>\n${css}</style>\n`, { html: true }),
    })
    .on("body", {
      element: (element) => void element.append(`<script>\n${js}</script>\n`, { html: true }),
    })
    .transform(new Response(html))
    .text();
};

// Checks LEVEL's working copy, then swaps it in: the level's file, every lower level's file cut
// from it, and explanation.html with the stylesheet and script inside. A working copy made from a
// deeper published level is published as that level.
export const publishLevel = async (dir: string, level: Level, chapters?: readonly number[]) => {
  const wip = join(dir, `${level}.wip.html`);
  if (!existsSync(wip)) throw new Error(`${wip} is not there: nothing to publish`);
  const page = await loadPage(dir, level, { chapters });
  const failures = await findPageFaults(page);
  if (failures.length > 0) return { ok: false as const, failures };
  const levels = LEVELS.filter((each) => rank(each) <= rank(page.top));
  const recorded = recordLevels(page);
  const html = await stampStale(page.html, recorded);
  await Promise.all(
    levels.map(async (each) => {
      const above = LEVELS.filter((other) => rank(other) > rank(each));
      await writeFile(
        join(dir, `${each}.html`),
        each === page.top ? html : await removeLevels(html, above),
      );
    }),
  );
  const shown = join(dirname(dir), "explanation.html");
  await writeFile(`${shown}.tmp`, await inlineKit(html, dir));
  await rename(`${shown}.tmp`, shown);
  const { state } = page;
  const published = { base: state.base, head: state.head };
  const next = { ...state, levels, chapters: recorded, published };
  // The state first: stopped here, the working copy is left and the levels check says to delete it.
  await writeState(dir, next);
  await rm(wip);
  return {
    ok: true as const,
    failures,
    published: page.top,
    page: shown,
    levels,
    stale: listStale(next),
  };
};

// One of the stage's four checks, on the published page the stage passed as its explanation.
const verifyPublished = async (input: VerifierInput, check: CheckId): Promise<VerifierResult> => {
  const shown = input.artifacts.find((artifact) => artifact.type === "explanation");
  if (shown === undefined || !("path" in shown)) {
    const message = "pass the page with --artifact, its type explanation";
    return { pass: false, findings: [{ message }] };
  }
  const asked = ExplainInputSchema.safeParse(input.nodeInput).data;
  const level = LEVELS.findLast((each) => asked?.levels?.includes(each)) ?? "deep-dive";
  const chapters = asked?.chapters?.length ? asked.chapters : undefined;
  const dir = join(dirname(shown.path), "explanation");
  try {
    const page = await loadPage(dir, level, { chapters, published: true });
    const faults = await findPageFaults(page, [check]);
    const findings: Finding[] = faults.map(({ message, hint }) => ({ message, hint }));
    return { pass: findings.length === 0, findings };
  } catch (error) {
    return {
      pass: false,
      findings: [{ message: error instanceof Error ? error.message : String(error) }],
    };
  }
};

export const checkFilesAccounted = (input: VerifierInput): Promise<VerifierResult> =>
  verifyPublished(input, "files-accounted");
export const checkCitedLines = (input: VerifierInput): Promise<VerifierResult> =>
  verifyPublished(input, "cited-lines");
export const checkLevelsComplete = (input: VerifierInput): Promise<VerifierResult> =>
  verifyPublished(input, "levels-complete");
export const checkLinks = (input: VerifierInput): Promise<VerifierResult> =>
  verifyPublished(input, "links");

const USAGE = `usage: explain COMMAND [--name NAME]

  snapshot [TARGET | BASE HEAD]
      Pin the change: a pull request's number or link, a branch, or a base and a head. A base
      named by branch is read from origin when origin has it, else from the checkout. With no
      target, pin the change the snapshot file already records, or with no snapshot file the
      current branch against the default branch. Writes explanation/snapshot.json and prints the
      totals, the levels published and each chapter's levels as written or stale. Where the page
      was published at other commits, also prints since, the head it was published at, the
      files that changed since, the chapters now stale and the files in no chapter. shifted
      lists the changed files whose own diff is as it was, and shiftedOnly the stale chapters
      that own no other changed file: their words hold and only their line numbers are owed.
  moved [PATH]...
      Count the added lines that the change removed elsewhere, among the files or folders named
      (every changed file when none is): moved is that count, rest the added lines left over, and
      into the files the moved lines went to. Lines are compared without the space around them.
  picture FILE --as NAME --alt TEXT --caption TEXT [--max-width N]
      Store a screenshot under explanation/pictures as NAME, shrunk to N pixels wide (1000 when
      left out) with ffmpeg where ffmpeg is there, and print the figure that shows it, with TEXT
      as its caption. publish puts the picture into explanation.html. A picture takes at most
      200 KB and a page's pictures 2000 KB.
  hunk FILE [RANGE] [--note=LINE=TEXT]...
      Print the diff lines of RANGE (a line, or FIRST-LAST among the head's lines) as page-kit
      markup. With no range, print the file's changed lines. Each --note adds a note to the
      figure, pinned to LINE, a line the hunk shows, or -N for the removed line N.
  check chapters
      Check chapters.json against the snapshot, print each chapter's totals, and record the chapters.
      A chapter whose files changed becomes stale at every level written; prints the stale chapters.
  check LEVEL [--chapters N,N] [--block N]
      Run the four checks on LEVEL's working copy or, with none, on the published page, and print
      each failure with its fix. --chapters names the chapters the run asked for. --block judges
      one chapter's deep-dive block alone. Also prints a warning when the change's head is no
      longer the snapshot's, and one for a pre that holds lines of a changed product file.
  cites LEVEL [--chapters N,N] [--block N]
      Print every PATH:LINE and every pinned note that LEVEL shows, each with the sentence it
      stands in and the line of code it points at, to read the one against the other.
  publish LEVEL [--chapters N,N]
      Run check, put the chapter blocks in, write the level's file, the lower levels' files and
      explanation.html, update the snapshot file and remove the working copy. Prints the same
      warning as check.

LEVEL is skim, tour or deep-dive. Files go under .yok/NAME/artifacts/: inside a yok run NAME is the
run's name, and outside one --name gives it.
`;

// The explanation folder: the run's when a yok run is open, else .yok/NAME/artifacts in the checkout.
const findFolder = async (name: string | undefined, cwd: string): Promise<string> => {
  const picked = await pickRun({ cwd });
  if (!picked.ok) throw new Error(picked.error);
  if (picked.value !== undefined) {
    return join(runDirOf(picked.value.cwd, picked.value.name), "artifacts", "explanation");
  }
  if (name === undefined) throw new Error("outside a yok run, name the folder: --name NAME");
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
  return join(top, ".yok", name, "artifacts", "explanation");
};

const print = (value: unknown): void => console.log(JSON.stringify(value, null, 2));

const listIds = (text: string | undefined): readonly number[] | undefined =>
  text === undefined
    ? undefined
    : z.array(z.coerce.number().int().positive()).parse(text.split(","));

const runCommand = async (argv: readonly string[], cwd: string): Promise<number> => {
  const { values: flags, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      name: { type: "string" },
      chapters: { type: "string" },
      block: { type: "string" },
      note: { type: "string", multiple: true },
      as: { type: "string" },
      alt: { type: "string" },
      caption: { type: "string" },
      "max-width": { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  const [first, second] = rest;
  if (
    command === undefined ||
    !["snapshot", "moved", "picture", "hunk", "check", "cites", "publish"].includes(command)
  ) {
    console.error(USAGE);
    return 1;
  }
  const dir = await findFolder(flags.name, cwd);
  if (command === "snapshot") {
    const repo = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    print(await takeSnapshot({ repo, dir, target: rest }));
    return 0;
  }
  if (command === "moved") {
    print(await countMoved(dir, rest));
    return 0;
  }
  if (command === "picture") {
    const { as: name, alt, caption } = flags;
    if (first === undefined || name === undefined || alt === undefined || caption === undefined) {
      throw new Error("picture takes FILE --as NAME --alt TEXT --caption TEXT");
    }
    const maxWidth = z.coerce.number().int().positive().optional().parse(flags["max-width"]);
    console.log(await addPicture(dir, { file: resolve(cwd, first), name, alt, caption, maxWidth }));
    return 0;
  }
  if (command === "hunk") {
    const state = await requireState(dir);
    const file = state.files.find((changed) => changed.path === first);
    if (file === undefined) throw new Error(`the snapshot does not change ${first}`);
    const rows = await readRows(state, file);
    if (second === undefined) print({ path: first, changed: listChangedRanges(placeRows(rows)) });
    else console.log(cutHunk(rows, first ?? "", second, flags.note));
    return 0;
  }
  if (first === "chapters" && command === "check") {
    const result = await checkChapters(dir);
    print(result);
    return result.ok ? 0 : 1;
  }
  const level = LevelSchema.safeParse(first).data;
  if (level === undefined) throw new Error(`${command} takes a level: ${LEVELS.join(", ")}`);
  const chapters = listIds(flags.chapters);
  if (command === "publish") {
    const result = await publishLevel(dir, level, chapters);
    print({ ...result, warnings: await findMovedHead(dir) });
    return result.ok ? 0 : 1;
  }
  const block = z.coerce.number().int().positive().optional().parse(flags.block);
  if (command === "cites") {
    print(await listCites(dir, level, { chapters, block }));
    return 0;
  }
  const failures = await checkLevel(dir, level, { chapters, block });
  const warnings = [
    ...(await findMovedHead(dir)),
    ...(await listTypedCode(dir, level, { chapters, block })),
  ];
  print({ ok: failures.length === 0, failures, warnings });
  return failures.length === 0 ? 0 : 1;
};

export const main = async (
  argv: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> => {
  try {
    return await runCommand(argv, cwd);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

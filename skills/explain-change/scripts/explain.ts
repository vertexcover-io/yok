// The explain-change stage's script: it pins a change, cuts its hunks, checks a page against the
// pinned change and publishes a level. The four checks are also the stage's verifiers.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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

const GENERATED =
  /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|go\.sum)$|\.(lock|snap|map|min\.js|min\.css)$|(^|\/)(generated|__generated__|__snapshots__|dist|vendor)\//;
const TEST =
  /\.(test|spec|e2e)\.[a-z]+$|_test\.[a-z]+$|(^|\/)test_[^/]+\.py$|(^|\/)(tests?|__tests__|e2e|fixtures|evals)\//;
const DOCS = /\.(md|mdx|rst|adoc)$|(^|\/)docs?\//;

export const classifyFile = (path: string): ChangedFile["kind"] => {
  if (GENERATED.test(path)) return "generated";
  if (TEST.test(path)) return "test";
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

const resolveCommit = async (repo: string, rev: string): Promise<string> => {
  for (const name of [rev, `origin/${rev}`]) {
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
  const head = await resolveCommit(repo, second ?? first ?? "HEAD");
  const tip = second === undefined ? await findDefaultBranch(repo) : (first ?? "");
  const base = (await git(repo, ["merge-base", await resolveCommit(repo, tip), head])).trim();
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
// chapters that own a file whose content moved since are marked stale at every level written.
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
  const changed =
    before !== undefined && moved
      ? await listChangedSince(repo, { ...read, files: before.files }, { ...pinned, files })
      : [];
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
  return {
    file: join(dir, "snapshot.json"),
    base: state.base,
    head: state.head,
    ...sumLines(files),
    kinds: sumByKind(files),
    published: state.levels,
    chapters: listChapterLevels(state),
    ...(moved ? { since: read.head } : {}),
    changed,
    stale: listStale(state),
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
    const text = line.slice(1);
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

const readRows = async (state: State, file: ChangedFile): Promise<readonly Row[]> => {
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
export const cutHunk = (rows: readonly Row[], path: string, range: string): string => {
  const lines = pickRows(rows, path, range).map(renderLine);
  const [first, last] = range.split("-");
  const where =
    last === undefined || last === first ? `line ${first}` : `lines ${first} to ${last}`;
  return [
    `<figure class="hunk" data-path="${escapeHtml(path)}" data-lines="${range}">`,
    `<figcaption><code>${escapeHtml(path)}</code> ${where}</figcaption>`,
    '<div class="code">',
    ...lines,
    "</div>",
    "</figure>",
  ].join("\n");
};

type PageHunk = {
  path: string;
  lines: string;
  chapter: number | undefined;
  rows: string[];
  notes: string[];
};
type PageChapter = { seen: number; levels: Set<Level>; text: string };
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
  chapters: Map<number, PageChapter>;
  counts: PageCounts[];
  cites: { path: string; line: number; near: string | undefined; chapter: number | undefined }[];
  hunks: PageHunk[];
  strayCode: number;
};

// A path may hold the brackets, parentheses, plus and dollar sign that route folders use, but starts
// on none of the brackets, so a citation in parentheses is still read.
const CITE = /(?<![\w/.@$+~-])([\w@.$+][\w@.$+~()[\]/-]*\.[A-Za-z]\w*):(\d+)/g;
// Text in these is code or made-up data, never a citation.
const QUIET = ["script", "style", "pre", ".code", "[data-example]"];

const chapterId = (id: string | null): number | undefined => {
  const number = /^chapter-(\d+)$/.exec(id ?? "")?.[1];
  return number === undefined ? undefined : Number(number);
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
    chapters: new Map(),
    counts: [],
    cites: [],
    hunks: [],
    strayCode: 0,
  };
  let chapter: number | undefined;
  let hunk: PageHunk | undefined;
  let quiet = 0;
  let text = "";
  const paths: string[] = [];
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
    .on("section.chapter", {
      element: (element) => {
        const id = chapterId(element.getAttribute("id"));
        if (id === undefined) return;
        const known = scan.chapters.get(id);
        scan.chapters.set(id, { seen: (known?.seen ?? 0) + 1, levels: new Set(), text: "" });
        chapter = id;
        element.onEndTag(() => {
          chapter = undefined;
        });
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
      element: (element) => {
        if (!element.canHaveContent || element.selfClosing) return;
        paths.push(element.getAttribute("data-path") ?? "");
        element.onEndTag(() => void paths.pop());
      },
    })
    .on("figure.hunk", {
      element: (element) => {
        const path = element.getAttribute("data-path") ?? "";
        const lines = element.getAttribute("data-lines") ?? "";
        const opened: PageHunk = { path, lines, chapter, rows: [], notes: [] };
        scan.hunks.push(opened);
        hunk = opened;
        element.onEndTag(() => {
          hunk = undefined;
        });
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
        hunk?.rows.push(`${element.getAttribute("class")}|${number}|`);
      },
    })
    .on("figure.hunk .line code", {
      text: (chunk) => {
        const last = hunk?.rows.pop();
        if (last !== undefined) hunk?.rows.push(last + chunk.text);
      },
    })
    .on("figure.hunk [data-line]", {
      element: (element) => void hunk?.notes.push(element.getAttribute("data-line") ?? ""),
    })
    .on("*", {
      text: (chunk) => {
        text += chunk.text;
        if (!chunk.lastInTextNode) return;
        const inside = chapter === undefined ? undefined : scan.chapters.get(chapter);
        if (inside !== undefined) inside.text += `${text} `;
        if (quiet === 0) {
          for (const [, path, line] of text.matchAll(CITE)) {
            scan.cites.push({ path: path ?? "", line: Number(line), near: paths.at(-1), chapter });
          }
        }
        text = "";
      },
    });
  for (const selector of QUIET) {
    rewriter.on(selector, {
      element: (element) => {
        if (!element.canHaveContent || element.selfClosing) return;
        quiet += 1;
        element.onEndTag(() => {
          quiet -= 1;
        });
      },
    });
  }
  await rewriter.transform(new Response(html)).text();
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
  if (state.levels.length === 0) return [...unknown, ...misplaced];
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
  return [...unknown, ...misplaced, ...regrouped, ...moved];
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

// The page against the snapshot: one section per chapter, every count equal to the diff's, and at
// the deep-dive every file named in its chapter.
const findCountFaults = ({ state, chapters, scan }: Page): readonly Fault[] => {
  const check: CheckId = "files-accounted";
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
    const files = state.files.filter((file) => {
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
  const unnamed = chapters.chapters.flatMap(({ id, files }) => {
    const onPage = scan.chapters.get(id);
    if (onPage === undefined || !onPage.levels.has("deep-dive")) return [];
    return files
      .filter((path) => !namesPath(onPage.text, path))
      .map((path) => ({
        check,
        chapter: id,
        message: `chapter ${id}'s deep-dive never names ${path}`,
        hint: "list every file of the chapter in its deep-dive block",
      }));
  });
  return [...sections, ...extra, ...counted, ...uncounted, ...unnamed];
};

// The value, or undefined when the function throws.
const attempt = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

const countLines = async (state: State, path: string): Promise<number | undefined> => {
  for (const commit of [state.head, state.base]) {
    const shown = await spawn("git", ["show", `${commit}:${path}`], { cwd: state.repo });
    if (shown.code === 0) return shown.stdout.replace(/\n$/, "").split("\n").length;
  }
  return undefined;
};

// Every hunk is the lines the hunk command prints for it, every note sits on a line its hunk
// shows, and every PATH:LINE names a line the file has.
const findCitedFaults = async ({ state, scan }: Page): Promise<readonly Fault[]> => {
  const check: CheckId = "cited-lines";
  const hunks = await Promise.all(
    scan.hunks.map(async ({ path, lines, chapter, rows, notes }) => {
      const where = chapter === undefined ? {} : { chapter };
      const hint = `paste what hunk ${path} ${lines} prints, unchanged, and pin notes to its lines`;
      const file = state.files.find((changed) => changed.path === path);
      if (file === undefined) {
        return [
          {
            check,
            ...where,
            message: `a hunk shows ${path}, which the snapshot does not change`,
            hint,
          },
        ];
      }
      const real = await readRows(state, file);
      const picked = attempt(() => pickRows(real, path, lines));
      if (picked === undefined || picked.map(lineKey).join("\n") !== rows.join("\n")) {
        return [
          {
            check,
            ...where,
            message: `the hunk of ${path} ${lines} differs from the snapshot`,
            hint,
          },
        ];
      }
      const shown = new Set(picked.map((row) => `${row.new ?? `-${row.old}`}`));
      return notes
        .filter((line) => !shown.has(line))
        .map((line) => ({
          check,
          ...where,
          message: `a note is pinned to line ${line}, which the hunk of ${path} ${lines} does not show`,
          hint: "set data-line to a line of the hunk, or -N for the removed line N",
        }));
    }),
  );
  const cited = await Promise.all(
    scan.cites.map(async ({ path, line, near, chapter }) => {
      const where = chapter === undefined ? {} : { chapter };
      const matches = state.files.filter(
        (file) => file.path === path || file.path.endsWith(`/${path}`),
      );
      if (matches.length > 1) {
        const message = `${path}:${line} is cited, and ${matches.length} changed files end in ${path}`;
        return [{ check, ...where, message, hint: "write the path from the repo's root" }];
      }
      const full = near?.endsWith(path) ? near : (matches[0]?.path ?? path);
      const length = await countLines(state, full);
      if (length === undefined) {
        const message = `${path}:${line} is cited, and the snapshot's head holds no such file`;
        const hint = "write the path from the repo's root, or mark made-up data with data-example";
        return [{ check, ...where, message, hint }];
      }
      if (line >= 1 && line <= length) return [];
      const message = `${path}:${line} is cited, and ${full} has ${length} lines at the snapshot's head`;
      return [{ check, ...where, message, hint: "read the line's number off the hunk command" }];
    }),
  );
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
  return [...hunks.flat(), ...cited.flat(), ...stray];
};

const isWrittenAt = (state: State, id: number, level: Level): boolean =>
  state.chapters[String(id)]?.levels[level] !== undefined;

// Whether this run owes the chapter at the level: the skim covers every chapter, and the tour and
// deep-dive only the chapters asked for.
const isOwed = ({ level, asked }: Page, id: number, each: Level): boolean =>
  rank(each) <= rank(level) && (each === "skim" || asked === undefined || asked.includes(id));

// Each level up to the one asked for has a section of its own, unless the run asked for some
// chapters only, and above the skim a block in every chapter owed. A level keeps every chapter it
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
  if (!published) return [...skeleton, ...sections, ...blocks];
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
  return [...skeleton, ...sections, ...blocks, ...left, ...missing, ...stale];
};

const findLinkFaults = ({ scan }: Page): readonly Fault[] => {
  const check: CheckId = "links";
  const ids = new Set(scan.ids);
  const twice = [...ids]
    .filter((id) => scan.ids.filter((other) => other === id).length > 1)
    .map((id) => ({
      check,
      message: `the id ${id} is on the page more than once`,
      hint: "give each element its own id",
    }));
  const dangling = scan.links
    .filter(({ href }) => href.length > 1 && !ids.has(decodeURIComponent(href.slice(1))))
    .map(({ href, chapter }) => ({
      check,
      ...(chapter === undefined ? {} : { chapter }),
      message: `a link points at ${href}, and no element has that id`,
      hint: "link to an id the page holds, such as #chapter-2",
    }));
  return [...twice, ...dangling];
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

const findPageFaults = async (page: Page): Promise<readonly Fault[]> => [
  ...findFileFaults(page.state, page.chapters),
  ...findCountFaults(page),
  ...(await findCitedFaults(page)),
  ...(await findLevelFaults(page)),
  ...findLinkFaults(page),
];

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
  if (failures.length > 0) return { ok: false, failures, ...totals, kinds: sumByKind(state.files) };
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
  return { ok: true, failures, ...totals, kinds: sumByKind(state.files), stale: listStale(next) };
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

const removeLevels = (html: string, levels: readonly Level[]): Promise<string> =>
  levels
    .reduce(
      (rewriter, level) =>
        rewriter.on(`[data-level="${level}"]`, { element: (element) => void element.remove() }),
      new HTMLRewriter(),
    )
    .transform(new Response(html))
    .text();

const inlineKit = async (html: string): Promise<string> => {
  const kit = join(import.meta.dir, "..", "references");
  const css = await readFile(join(kit, "page-kit.css"), "utf8");
  const js = await readFile(join(kit, "page-kit.js"), "utf8");
  return new HTMLRewriter()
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
  await writeFile(`${shown}.tmp`, await inlineKit(html));
  await rename(`${shown}.tmp`, shown);
  await rm(wip);
  const { state } = page;
  const published = { base: state.base, head: state.head };
  const next = { ...state, levels, chapters: recorded, published };
  await writeState(dir, next);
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
    const faults = await checkLevel(dir, level, { chapters, published: true });
    const findings: Finding[] = faults
      .filter((fault) => fault.check === check)
      .map(({ message, hint }) => ({ message, hint }));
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
      Pin the change: a pull request's number or link, a branch, or a base and a head. With no
      target, pin the change the snapshot file already records, or with no snapshot file the
      current branch against the default branch. Writes explanation/snapshot.json and prints the
      totals, the levels published and each chapter's levels as written or stale. Where the page
      was published at other commits, also prints the files that changed since, the chapters now
      stale and the files in no chapter.
  hunk FILE [RANGE]
      Print the diff lines of RANGE (a line, or FIRST-LAST among the head's lines) as page-kit
      markup. With no range, print the file's changed lines.
  check chapters
      Check chapters.json against the snapshot, print each chapter's totals, and record the chapters.
      A chapter whose files changed becomes stale at every level written; prints the stale chapters.
  check LEVEL [--chapters N,N] [--block N]
      Run the four checks on LEVEL's working copy or, with none, on the published page, and print
      each failure with its fix. --chapters names the chapters the run asked for. --block judges
      one chapter's deep-dive block alone.
  publish LEVEL [--chapters N,N]
      Run check, put the chapter blocks in, write the level's file, the lower levels' files and
      explanation.html, remove the working copy and update the snapshot file.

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
    },
  });
  const [command, ...rest] = positionals;
  const [first, second] = rest;
  if (command === undefined || !["snapshot", "hunk", "check", "publish"].includes(command)) {
    console.error(USAGE);
    return 1;
  }
  const dir = await findFolder(flags.name, cwd);
  if (command === "snapshot") {
    const repo = (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
    print(await takeSnapshot({ repo, dir, target: rest }));
    return 0;
  }
  if (command === "hunk") {
    const state = await requireState(dir);
    const file = state.files.find((changed) => changed.path === first);
    if (file === undefined) throw new Error(`the snapshot does not change ${first}`);
    const rows = await readRows(state, file);
    if (second === undefined) print({ path: first, changed: listChangedRanges(placeRows(rows)) });
    else console.log(cutHunk(rows, first ?? "", second));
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
    print(result);
    return result.ok ? 0 : 1;
  }
  const block = flags.block === undefined ? undefined : Number(flags.block);
  const failures = await checkLevel(dir, level, { chapters, block });
  print({ ok: failures.length === 0, failures });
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

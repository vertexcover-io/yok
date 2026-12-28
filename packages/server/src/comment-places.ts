import type { Exec, IStorage } from "@yok/sdk";
import type { Comment, PullRequestCommits } from "@yok/sdk/internal";
import { decodeHTML } from "entities";
import { findQuote, type QuoteAnchor } from "./anchor.ts";
import type { ReadyRun } from "./overview.ts";
import {
  isFolder,
  listStoredPullRequests,
  type PullRequestFile,
  parseNumstat,
  type StoredPullRequest,
} from "./pull-request-rows.ts";

// Where a comment's code stands at the pull request's head; the lines are null on a whole file.
export type CodeNow = Readonly<{
  path: string;
  startLine: number | null;
  endLine: number | null;
}>;
// outdated: what the comment was made on is gone. now: null on an outdated comment, and on one that
// is not on code.
export type PlacedComment = Comment & Readonly<{ outdated: boolean; now: CodeNow | null }>;

type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { path: string }>;
type Lines = Readonly<{ path: string; startLine: number; endLine: number }>;
type Hunk = Readonly<{ start: number; removed: number; added: number }>;
// each changed file by its old name; path is null once the file is deleted
type Changes = ReadonlyMap<string, Readonly<{ path: string | null; hunks: readonly Hunk[] }>>;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm;

// Reads what `git diff -U0 -M` printed. git ends a name that holds a space with a tab.
export const readChanges = (diff: string): Changes => {
  const named = (part: string, mark: RegExp): string | null =>
    mark.exec(part)?.[1]?.replace(/\t$/, "") ?? null;
  return new Map(
    diff
      .split(/^diff --git /m)
      .slice(1)
      .flatMap((part) => {
        const from = named(part, /^rename from (.+)$/m) ?? named(part, /^--- a\/(.+)$/m);
        if (from === null) return [];
        const path = named(part, /^rename to (.+)$/m) ?? named(part, /^\+\+\+ b\/(.+)$/m);
        const hunks = [...part.matchAll(HUNK)].map(([, start, removed = "1", added = "1"]) => ({
          start: Number(start),
          removed: Number(removed),
          added: Number(added),
        }));
        return [[from, { path, hunks }] as const];
      }),
  );
};

const followLine = (line: number, hunks: readonly Hunk[]): number | null => {
  if (hunks.some((h) => line >= h.start && line < h.start + h.removed)) return null;
  // git names the line before an insert, so an insert after this very line does not move it
  return hunks.filter((h) => h.start < line).reduce((at, h) => at + h.added - h.removed, line);
};

// GitHub's rule for its own threads: lines are outdated once the first or the last one changed, or
// the file is gone; an edit between them leaves the comment where it is.
export const followLines = (
  { path, startLine, endLine }: Lines,
  changes: Changes,
): Lines | null => {
  const file = changes.get(path) ?? { path, hunks: [] };
  const start = followLine(startLine, file.hunks);
  const end = followLine(endLine, file.hunks);
  if (file.path === null || start === null || end === null) return null;
  return { path: file.path, startLine: start, endLine: end };
};

const REMEMBERED = 100;

// The run's stream asks every second, and what git says of two commits never changes. The oldest
// answers go first.
const remember = <T>(
  cache: Map<string, Promise<T>>,
  key: string,
  read: () => Promise<T>,
): Promise<T> => {
  const known = cache.get(key);
  if (known !== undefined) return known;
  const answer = read();
  cache.set(key, answer);
  answer.catch(() => cache.delete(key));
  for (const old of [...cache.keys()].slice(0, -REMEMBERED)) cache.delete(old);
  return answer;
};
const changesRead = new Map<string, Promise<Changes | null>>();
const filesRead = new Map<string, Promise<readonly PullRequestFile[] | null>>();
const linesRead = new Map<string, Promise<boolean>>();

// A person's git config can rename the a/ and b/ in front of the names.
const CHANGES_ARGS = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-U0",
  "-M",
];

// null when git no longer has the commit the comment was made on.
const readChangesSince = (git: Exec, folder: string, asked: string, head: string) =>
  remember(changesRead, `${folder}\0${asked}\0${head}`, async () => {
    const ran = await git("git", [...CHANGES_ARGS, asked, head, "--"], folder);
    return ran.code === 0 ? readChanges(ran.stdout) : null;
  });

const readFiles = (git: Exec, folder: string, { mergeBase, head }: PullRequestCommits) =>
  remember(filesRead, `${folder}\0${mergeBase}\0${head}`, async () => {
    const ran = await git("git", ["diff", "--numstat", "-z", "-M", mergeBase, head], folder);
    return ran.code === 0 ? parseNumstat(ran.stdout) : null;
  });

type SavedLines = Lines & Readonly<{ commit: string; snippet: string }>;

// Whether COMMIT holds the saved code on the same lines.
const holdsLines = (git: Exec, folder: string, saved: SavedLines) => {
  const { commit, path, startLine, endLine, snippet } = saved;
  return remember(linesRead, JSON.stringify([folder, saved]), async () => {
    const shown = await git("git", ["show", `${commit}:${path}`], folder);
    if (shown.code !== 0) return false;
    const lines = shown.stdout.split("\n").slice(startLine - 1, endLine);
    return lines.join("\n") === snippet;
  });
};

const asAsked = (anchor: CodeAnchor): CodeNow =>
  "startLine" in anchor
    ? { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine }
    : { path: anchor.path, startLine: null, endLine: null };

// null when the code is outdated. What git cannot tell leaves the comment where it was made.
const placeCode = async (
  git: Exec,
  pr: StoredPullRequest | undefined,
  anchor: CodeAnchor,
): Promise<CodeNow | null> => {
  const asked = asAsked(anchor);
  if (pr === undefined || pr.commits === null || pr.commits.head === anchor.commit) return asked;
  const { folder } = pr.entry;
  const { mergeBase, head } = pr.commits;
  if (!(await isFolder(folder))) return asked;
  const files = await readFiles(git, folder, pr.commits);
  if (files === null) return asked;

  const changes = await readChangesSince(git, folder, anchor.commit, head);
  const moved = changes?.get(anchor.path);
  const path = moved === undefined ? anchor.path : moved.path;
  const file = files.find((one) => one.path === path);
  if (file === undefined) return null;
  if (!("startLine" in anchor)) return { ...asked, path: file.path };
  const lines = { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine };
  if (anchor.side === "new" && changes !== null) return followLines(lines, changes);
  // The old side reads at the merge base, under the name the file had there.
  const at =
    anchor.side === "new"
      ? { commit: head, path: file.path }
      : { commit: mergeBase, path: file.oldPath ?? file.path };
  const holds = await holdsLines(git, folder, { ...lines, ...at, snippet: anchor.snippet });
  return holds ? { ...lines, path: file.path } : null;
};

// An artifact's words as the page shows them. text leaves out what is no running text, whose words
// all has too: diagrams, and the scripts that can write more.
export type ArtifactWords = Readonly<{
  text: string;
  all: string;
  editedAt: number;
  isScripted: boolean;
}>;

export const readHtmlWords = (html: string): Omit<ArtifactWords, "editedAt"> => {
  const text: string[] = [];
  const all: string[] = [];
  let depth = 0;
  new HTMLRewriter()
    .on("svg, style, script, pre.mermaid", {
      element: (element) => {
        // a self-closed <svg/> has no end tag to ask for
        if (!element.canHaveContent) return;
        depth += 1;
        element.onEndTag(() => {
          depth -= 1;
        });
      },
    })
    .onDocument({
      text: (chunk) => {
        all.push(chunk.text);
        if (depth === 0) text.push(chunk.text);
      },
    })
    .transform(html);
  return {
    text: decodeHTML(text.join("")),
    all: decodeHTML(all.join("")),
    isScripted: /<script/i.test(html),
  };
};

const squash = (text: string): string => text.replace(/\s+/g, "");
// the page quotes an HTML diagram as its labels, joined by this
const LABEL_BREAK = " · ";

type Searched = Readonly<{ text: string; all: string; answers: Map<string, boolean> }>;

// The run's stream asks every second, and a document can hold megabytes: each version of a file is
// squashed once and searched once for each comment. The answers go when its words do.
const searched = new WeakMap<ArtifactWords, Searched>();

const readSearched = (words: ArtifactWords): Searched => {
  const known = searched.get(words);
  if (known !== undefined) return known;
  const fresh = { text: squash(words.text), all: squash(words.all), answers: new Map() };
  searched.set(words, fresh);
  return fresh;
};

const searchQuote = (
  words: ArtifactWords,
  squashed: Searched,
  anchor: QuoteAnchor,
  askedAt: string,
): boolean => {
  const around = {
    quote: squash(anchor.quote),
    before: squash(anchor.before),
    after: squash(anchor.after),
  };
  const texts = [
    [words.text, anchor],
    [words.all, anchor],
    [squashed.text, around],
    [squashed.all, around],
  ] as const;
  if (texts.some(([text, wanted]) => findQuote(text, wanted) !== null)) return true;
  const isDiagram = anchor.before === "" && anchor.after === "";
  const labels = anchor.quote.split(LABEL_BREAK).map(squash);
  if (isDiagram && labels.every((label) => squashed.all.includes(label))) return true;
  // The server runs no script: a page not edited since still writes the same words.
  return (
    words.isScripted &&
    (words.editedAt <= Date.parse(askedAt) || squashed.all.includes(around.quote))
  );
};

const holdsQuote = (words: ArtifactWords, anchor: QuoteAnchor, askedAt: string): boolean => {
  const squashed = readSearched(words);
  const key = JSON.stringify([anchor, askedAt]);
  const answer = squashed.answers.get(key) ?? searchQuote(words, squashed, anchor, askedAt);
  squashed.answers.set(key, answer);
  return answer;
};

export type PlaceDeps = Readonly<{
  storage: IStorage;
  gitExec: Exec;
  // an artifact's words by its path under the run folder; null when the file is gone
  readWords: (path: string) => Promise<ArtifactWords | null>;
}>;

// Says of each of the run's comments whether what it is on is still there, and where its code is
// now. A comment on the whole run or a whole repository never goes outdated, nor an approval.
export const placeComments = async (
  { storage, gitExec, readWords }: PlaceDeps,
  page: ReadyRun,
  comments: readonly Comment[],
): Promise<readonly PlacedComment[]> => {
  const isOnCode = comments.some(({ anchor }) => anchor !== undefined && "path" in anchor);
  const prs = isOnCode ? await listStoredPullRequests({ storage }, page) : [];
  return Promise.all(
    comments.map(async (comment): Promise<PlacedComment> => {
      const { anchor, file, kind, artifactId, createdAt } = comment;
      if (anchor !== undefined && "path" in anchor) {
        const pr = prs.find(({ entry }) => entry.repo === anchor.repo);
        const now = await placeCode(gitExec, pr, anchor);
        return { ...comment, outdated: now === null, now };
      }
      const isOnRepo = anchor !== undefined && "branch" in anchor;
      const isOnFile = artifactId !== null && file.startsWith("artifacts/") && kind !== "approve";
      if (isOnRepo || !isOnFile) return { ...comment, outdated: false, now: null };
      const words = await readWords(file);
      const isThere =
        words !== null && (anchor === undefined || holdsQuote(words, anchor, createdAt));
      return { ...comment, outdated: !isThere, now: null };
    }),
  );
};

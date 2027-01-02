import { MAX_SOURCE_BYTES } from "@yok/core";
import type { Exec, IStorage } from "@yok/sdk";
import type { Comment } from "@yok/sdk/internal";
import { decodeHTML } from "entities";
import { findQuote, type QuoteAnchor } from "./anchor.ts";
import { type Changes, followLines, type Lines, readChanges } from "./follow-lines.ts";
import type { ReadyRun } from "./overview.ts";
import { type PullRequestFile, parseNumstat, runGit } from "./pull-request-rows.ts";
import { findListedFile } from "./repo-code.ts";
import {
  type CodeHere,
  DIFF,
  type LocatedCode,
  locateShownCode,
  MOVES,
  withCode,
} from "./worktree-changes.ts";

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
const filesRead = new Map<string, Promise<readonly PullRequestFile[]>>();
const textsRead = new Map<string, Promise<string | null>>();

// null when git no longer has the commit the comment was made on.
const readMovesSince = (code: CodeHere, state: string, asked: string): Promise<Changes | null> =>
  remember(changesRead, `${code.folder}\0${state}\0${asked}`, () =>
    withCode(code, async (git, range) => {
      const ran = await git("git", [...MOVES, ...range(asked)], code.folder);
      return ran.code === 0 ? readChanges(ran.stdout) : null;
    }),
  );

const readFiles = (code: CodeHere, state: string) =>
  remember(filesRead, `${code.folder}\0${state}`, () =>
    withCode(code, async (git, range) =>
      parseNumstat(
        await runGit(git, code.folder, [...DIFF, "--numstat", "-z", ...range(code.mergeBase)]),
      ),
    ),
  );

// A file's text at a commit, or on disk for null; null when it is not there.
const readAt = async (
  git: Exec,
  folder: string,
  commit: string | null,
  path: string,
): Promise<string | null> => {
  if (commit === null) {
    const found = await findListedFile(folder, path);
    return found === null || found.size > MAX_SOURCE_BYTES ? null : found.file.text();
  }
  const shown = await git("git", ["show", `${commit}:${path}`], folder);
  return shown.code === 0 ? shown.stdout : null;
};

type SavedLines = Lines & Readonly<{ snippet: string }>;

// Whether a text holds the saved code on the same lines.
const holdsLines = (text: string | null, { startLine, endLine, snippet }: SavedLines): boolean =>
  text !== null &&
  text
    .split("\n")
    .slice(startLine - 1, endLine)
    .join("\n") === snippet;

const asAsked = (anchor: CodeAnchor): CodeNow =>
  "startLine" in anchor
    ? { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine }
    : { path: anchor.path, startLine: null, endLine: null };

// null when the code is outdated. What git cannot tell leaves the comment where it was made. The
// name of the code's state has git asked once for each version of it.
const placeCode = async (
  git: Exec,
  located: LocatedCode | null,
  anchor: CodeAnchor,
): Promise<CodeNow | null> => {
  const asked = asAsked(anchor);
  const code = located?.code.get(anchor.repo);
  if (located === null || code === undefined) return asked;
  const { state } = located;
  const { folder, commit, mergeBase } = code;
  const changes = await readMovesSince(code, state, anchor.commit);
  const moved = changes?.get(anchor.path);
  const path = moved === undefined ? anchor.path : moved.path;
  if (path === null) return null;
  if (!("startLine" in anchor)) return { ...asked, path };
  const lines = { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine };
  if (anchor.side === "new" && changes !== null) return followLines(lines, changes);
  // The old side reads at the merge base, under the name the file had there.
  const file = (await readFiles(code, state)).find((one) => one.path === path);
  const [at, name] = anchor.side === "new" ? [commit, path] : [mergeBase, file?.oldPath ?? path];
  const text = await remember(textsRead, [folder, at ?? state, name].join("\0"), () =>
    readAt(git, folder, at, name),
  );
  return holdsLines(text, { ...lines, snippet: anchor.snippet }) ? { ...lines, path } : null;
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
  const located = isOnCode ? await locateShownCode({ storage }, page) : null;
  return Promise.all(
    comments.map(async (comment): Promise<PlacedComment> => {
      const { anchor, file, kind, artifactId, createdAt } = comment;
      if (anchor !== undefined && "path" in anchor) {
        const now = await placeCode(gitExec, located, anchor).catch(
          // git may fail for a moment, and the run's other comments must still show
          () => asAsked(anchor),
        );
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

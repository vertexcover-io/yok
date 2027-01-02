import type { Stats } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSecretFile, resolveRepoPath, WITHOUT_SECRET_FILES } from "@yok/core";
import { spawn } from "@yok/sdk";
import { type Context, Hono } from "hono";
import * as z from "zod";
import { type FoundFile, findCommittedFile, replyWithFile } from "./file-reply.ts";
import { requireReadyRun } from "./overview.ts";
import { GIT_ENV, plainGit, runGit } from "./pull-request-rows.ts";
import type { ViewerDeps } from "./viewer.ts";
import { type CodeHere, locateCode, withIndexCopy } from "./worktree-changes.ts";

// The commit a comment names, and the lines it is on as they read there.
export type CommentAnchor = Readonly<{ commit: string; snippet: string }>;

export type CodeMatch = Readonly<{ path: string; line: number; text: string }>;
// isCut: there are more matches than these
export type CodeMatches = Readonly<{ matches: readonly CodeMatch[]; isCut: boolean }>;

type CodeDeps = Pick<ViewerDeps, "storage" | "log">;

const AnchorSchema = z.strictObject({
  side: z.enum(["old", "new"]),
  // the file's name now, and its name on the old side when that is another one
  path: z.string().min(1),
  oldPath: z.string().min(1).optional(),
  // the picked lines as the page shows them, null for one it does not; null for the whole file
  lines: z
    .strictObject({
      first: z.number().int().positive(),
      text: z.array(z.string().nullable()).min(1).max(5000),
    })
    .nullable(),
  // the comment goes to the pull request, not to the agent
  isForTeam: z.boolean(),
});

// Why a file is not shown, in words the page says.
type Refusal = Readonly<{ status: 403 | 404 | 413 | 415; reason: string }>;

const MAX_BYTES = 2_000_000;
const MAX_MATCHES = 1000;
const MAX_IN_FILE = 50;
const MAX_TEXT = 300;
const TEXT_BEFORE = 40;
const SEARCH_MS = 20_000;

const NOT_THERE: Refusal = { status: 404, reason: "There is no such file here now." };
const SECRET: Refusal = {
  status: 403,
  reason: "yok does not open a file that may hold secrets.",
};
const TOO_BIG: Refusal = { status: 413, reason: "This file is over 2 MB, too big to show." };
const BINARY: Refusal = { status: 415, reason: "This is a binary file." };

const findCode = async (c: Context, deps: CodeDeps): Promise<CodeHere | Response> => {
  const page = await requireReadyRun(c, deps);
  if (page instanceof Response) return page;
  const code = await locateCode(deps, page);
  return code.get(c.req.param("repo") ?? "") ?? c.text("This run's code is gone.", 404);
};

const AS_YOK = ["-c", "user.name=yok", "-c", "user.email=yok@localhost"] as const;

// The code as it is now, as a commit: a comment names one, so that its lines can be followed later.
// With an edit of its file that no commit holds, yok makes one beside the branch, with that file alone.
// No branch or log shows it, and git drops it after some weeks.
// Null for a file that git ignores.
const nameCode = async ({ folder, commit }: CodeHere, path: string): Promise<string | null> => {
  if (commit !== null) return commit;
  return withIndexCopy(folder, async (git) => {
    const read = async (...args: readonly string[]) => (await runGit(git, folder, args)).trim();
    // asked of the worktree's own index, which holds an ignored file that was added by force
    const ignored = ["ls-files", "--others", "--ignored", "--exclude-standard"];
    if ((await read(...ignored, "--", `:(literal)${path}`)) !== "") return null;
    await read("read-tree", "HEAD");
    // unlike git add, this takes one file and never a folder, and a removed one that HEAD lacks too
    await read("update-index", "--add", "--remove", "--replace", "--", path);
    const [tree, head, headTree] = await Promise.all([
      read("write-tree"),
      read("rev-parse", "HEAD"),
      read("rev-parse", "HEAD^{tree}"),
    ]);
    if (tree === headTree) return head;
    return read(...AS_YOK, "commit-tree", tree, "-p", head, "-m", "Code a comment was made on");
  });
};

const CHANGED = "This code changed a moment ago. Look at it again before you comment.";
const IGNORED = "git ignores this file, so yok does not read it.";
const NOT_ON_GITHUB = "GitHub does not have this code as it is here, so it takes no comment on it.";

// The commit a comment names, and its lines there, or why it cannot be made: the lines must read as the
// page showed them, or the comment would land on others.
const anchorComment = async (
  code: CodeHere,
  { side, path, oldPath = path, lines, isForTeam }: z.infer<typeof AnchorSchema>,
): Promise<CommentAnchor | Readonly<{ error: string }>> => {
  const { folder, pull } = code;
  if (isForTeam && pull === null) return { error: NOT_ON_GITHUB };
  const commit = isForTeam && pull !== null ? pull.head : await nameCode(code, path);
  if (commit === null) return { error: IGNORED };
  const base = isForTeam && pull !== null ? pull.mergeBase : code.mergeBase;
  const name = side === "old" ? `${base}:${oldPath}` : `${commit}:${path}`;
  const refusal = isForTeam ? NOT_ON_GITHUB : CHANGED;
  if (lines === null) {
    if (!isForTeam) return { commit, snippet: "" };
    // the pull request has the file, or removes one of that very name
    const names = [`${commit}:${path}`, ...(oldPath === path ? [`${base}:${path}`] : [])];
    const held = await Promise.all(
      names.map((one) => plainGit("git", ["cat-file", "-e", one], folder)),
    );
    return held.some(({ code }) => code === 0) ? { commit, snippet: "" } : { error: refusal };
  }
  const { first, text } = lines;
  if ([path, oldPath].some(isSecretFile) && text.includes(null)) {
    return { error: "yok does not read lines of a file that may hold secrets." };
  }
  const shown = await plainGit("git", ["show", name], folder);
  // the page leaves a Windows line end out, and the comment's lines are followed with it
  const found = shown.stdout.split("\n").slice(first - 1, first - 1 + text.length);
  const isSame = text.every((line, at) => line === null || line === found[at]?.replace(/\r$/, ""));
  if (shown.code !== 0 || !isSame) return { error: refusal };
  return { commit, snippet: found.join("\n") };
};

const splitFields = (output: string): readonly string[] =>
  output.split("\0").filter((field) => field !== "");

// git prints "MODE …\tPATH"; a submodule is no file.
const readEntries = (output: string): readonly string[] =>
  splitFields(output)
    .filter((entry) => !entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));

const listFiles = async ({ folder, commit }: CodeHere): Promise<readonly string[]> => {
  if (commit !== null) {
    return readEntries(await runGit(plainGit, folder, ["ls-tree", "-r", "-z", commit]));
  }
  const list = (...args: readonly string[]) =>
    runGit(plainGit, folder, ["ls-files", "-z", ...args]);
  const [tracked, untracked, deleted] = await Promise.all([
    list("--stage"),
    list("--others", "--exclude-standard"),
    list("--deleted"),
  ]);
  const gone = new Set(splitFields(deleted));
  // a repository inside the worktree is listed as its folder, with a closing slash
  const added = splitFields(untracked).filter((path) => !path.endsWith("/"));
  return [...new Set([...readEntries(tracked), ...added])].filter((path) => !gone.has(path));
};

const readCommitted = async (
  folder: string,
  commit: string,
  path: string,
): Promise<string | Refusal> => {
  const name = `${commit}:${path}`;
  const size = await plainGit("git", ["cat-file", "-s", name], folder);
  const kind = await plainGit("git", ["cat-file", "-t", name], folder);
  if (size.code !== 0 || kind.stdout.trim() !== "blob") return NOT_THERE;
  if (Number(size.stdout) > MAX_BYTES) return TOO_BIG;
  return runGit(plainGit, folder, ["cat-file", "blob", name]);
};

// git's index still lists what was in a folder that has become a link to another one.
const isUnderLink = async (folder: string, path: string): Promise<boolean> => {
  const names = dirname(path).split("/");
  const folders = names.map((_, at) => join(folder, ...names.slice(0, at + 1)));
  const found = await Promise.all(folders.map((one) => lstat(one).catch(() => null)));
  return found.some((info) => info?.isSymbolicLink());
};

// Only a file git lists is read, so an ignored one never is, and no folder that is a link is followed.
const inspectListedFile = async (folder: string, path: string): Promise<Stats | null> => {
  if (resolveRepoPath(folder, dirname(path)) === null) return null;
  if (await isUnderLink(folder, path)) return null;
  const asked = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const listed = await runGit(plainGit, folder, [...asked, "--", `:(literal)${path}`]);
  if (!splitFields(listed).includes(path)) return null;
  return lstat(join(folder, path)).catch(() => null);
};

// A link reads as the path it points to, as in a commit.
export const readListedFile = async (folder: string, path: string): Promise<string | Refusal> => {
  const file = join(folder, path);
  const info = await inspectListedFile(folder, path);
  if (info?.isSymbolicLink()) return readlink(file);
  if (!info?.isFile()) return NOT_THERE;
  return info.size > MAX_BYTES ? TOO_BIG : readFile(file, "utf8");
};

const findListedFile = async (folder: string, path: string): Promise<FoundFile | null> => {
  const info = await inspectListedFile(folder, path);
  if (!info?.isFile()) return null;
  const { size, mtimeMs } = info;
  return { abs: join(folder, path), size, etag: `"${size}-${mtimeMs}"` };
};

const SearchSchema = z.object({
  q: z.string().min(1).max(500),
  case: z.literal("1").optional(),
  regex: z.literal("1").optional(),
});
type Search = z.infer<typeof SearchSchema>;

// A person's git config can choose other patterns and look inside submodules, so each is named.
const grepArgs = (
  { q, case: isExact, regex }: Search,
  commit: string | null,
): readonly string[] => [
  "grep",
  "--no-color",
  "--line-number",
  "--column",
  "--null",
  "-I",
  "--no-recurse-submodules",
  regex === undefined ? "--fixed-strings" : "--perl-regexp",
  ...(isExact === undefined ? ["--ignore-case"] : []),
  "-e",
  q,
  ...(commit === null ? [] : [commit]),
  "--",
  // not only their matches: how a pattern fails on a file tells what is in it
  ...WITHOUT_SECRET_FILES,
];

// A long line is cut around what was found, which starts at the byte COLUMN, counted from 1.
const cutLine = (line: string, column: number): string => {
  if (line.length <= MAX_TEXT) return line;
  const found = Buffer.from(line).toString("utf8", 0, column - 1).length;
  const start = Math.max(0, found - TEXT_BEFORE);
  // without the half of a character that either cut can leave
  return line.slice(start, start + MAX_TEXT).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
};

// "PATH\0LINE\0COLUMN\0TEXT", the path after "COMMIT:" when a commit is searched.
const readMatch = (printed: string, commit: string | null): CodeMatch => {
  const [name = "", line = "", column = "", ...text] = printed.split("\0");
  const path = commit === null ? name : name.slice(commit.length + 1);
  return { path, line: Number(line), text: cutLine(text.join("\0"), Number(column)) };
};

// env: the one git runs in, whose index names the files on disk that are searched. Without an index of
// its own, git grep would leave out either the new files or the ignored ones that were added by force.
const runSearch = async (
  { folder, commit }: CodeHere,
  search: Search,
  { env, signal }: Readonly<{ env: Readonly<Record<string, string>>; signal: AbortSignal }>,
): Promise<CodeMatches | Readonly<{ error: string }>> => {
  const enough = new AbortController();
  const matches: CodeMatch[] = [];
  const inFile = new Map<string, number>();
  let isCut = false;
  const ran = await spawn("git", grepArgs(search, commit), {
    cwd: folder,
    env,
    timeoutMs: SEARCH_MS,
    maxOutputBytes: 10_000,
    signal: AbortSignal.any([signal, enough.signal]),
    onStdout: (printed) => {
      if (enough.signal.aborted) return;
      const match = readMatch(printed, commit);
      if (isSecretFile(match.path)) return;
      const found = (inFile.get(match.path) ?? 0) + 1;
      inFile.set(match.path, found);
      if (found > MAX_IN_FILE || matches.length === MAX_MATCHES) isCut = true;
      else matches.push(match);
      if (matches.length === MAX_MATCHES && isCut) enough.abort();
    },
  });
  // the last line may be half of one, since git was stopped as it printed
  if (ran.stopped === "timeout") return { matches: matches.slice(0, -1), isCut: true };
  // git answers 1 when nothing matches
  if (ran.stopped === null && ran.code > 1) {
    // "fatal: -e option, 'PATTERN': WHY"
    return { error: ran.stderr.trim().replace(/^fatal: .*': /s, "") };
  }
  return { matches, isCut };
};

const searchCode = (code: CodeHere, search: Search, signal: AbortSignal) =>
  code.commit === null
    ? withIndexCopy(code.folder, (_git, env) => runSearch(code, search, { env, signal }))
    : runSearch(code, search, { env: GIT_ENV, signal });

// A file of the code as it is now, or as it was before the run.
const readText = async (
  { folder, commit: now, mergeBase }: CodeHere,
  side: string | undefined,
  path: string,
): Promise<string | Refusal> => {
  if (path === "") return NOT_THERE;
  if (isSecretFile(path)) return SECRET;
  const commit = side === "old" ? mergeBase : now;
  const text = await (commit === null
    ? readListedFile(folder, path)
    : readCommitted(folder, commit, path));
  return typeof text === "string" && text.includes("\0") ? BINARY : text;
};

// The same file, of any size and kind, not read yet.
const findBytes = async (
  { folder, commit: now, mergeBase }: CodeHere,
  side: string | undefined,
  path: string,
): Promise<FoundFile | Refusal> => {
  if (path === "") return NOT_THERE;
  if (isSecretFile(path)) return SECRET;
  const commit = side === "old" ? mergeBase : now;
  const found = await (commit === null
    ? findListedFile(folder, path)
    : findCommittedFile(folder, commit, path));
  return found ?? NOT_THERE;
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of these routes.
export const repoCodeRoutes = (deps: CodeDeps) =>
  new Hono()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "a run's code was not read");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/code/:repo/files", async (c) => {
      const code = await findCode(c, deps);
      return code instanceof Response ? code : c.json({ files: await listFiles(code) });
    })
    .get("/runs/:id/code/:repo/file", async (c) => {
      const code = await findCode(c, deps);
      if (code instanceof Response) return code;
      const text = await readText(code, c.req.query("side"), c.req.query("path") ?? "");
      return typeof text === "string" ? c.text(text) : c.text(text.reason, text.status);
    })
    .get("/runs/:id/code/:repo/bytes", async (c) => {
      const code = await findCode(c, deps);
      if (code instanceof Response) return code;
      const path = c.req.query("path") ?? "";
      const found = await findBytes(code, c.req.query("side"), path);
      return "reason" in found ? c.text(found.reason, found.status) : replyWithFile(c, path, found);
    })
    .get("/runs/:id/code/:repo/search", async (c) => {
      const search = SearchSchema.safeParse(c.req.query());
      if (!search.success) return c.text("invalid search", 400);
      const code = await findCode(c, deps);
      if (code instanceof Response) return code;
      const found = await searchCode(code, search.data, c.req.raw.signal);
      return "error" in found ? c.text(found.error, 400) : c.json(found);
    })
    .post("/runs/:id/code/:repo/anchor", async (c) => {
      const asked = AnchorSchema.safeParse(await c.req.json().catch(() => null));
      if (!asked.success) return c.text("invalid place", 400);
      const code = await findCode(c, deps);
      if (code instanceof Response) return code;
      const anchor = await anchorComment(code, asked.data);
      return "error" in anchor ? c.text(anchor.error, 409) : c.json(anchor);
    });

import { basename } from "node:path";
import { renderHostMarkdown, unwrap } from "@yok/core";
import type {
  EmitInput,
  Event,
  IPullRequests,
  NewThread,
  PRComment,
  PRDiscussion,
  PullRequest,
} from "@yok/sdk";
import { emitRunEvent, MergeMethodSchema, NewThreadSchema, pullRequestRepo } from "@yok/sdk";
import { appendRunEvent, type PullRequestCommits, personEnv } from "@yok/sdk/internal";
import { type Context, Hono } from "hono";
import * as z from "zod";
import type { Vars } from "./api.ts";
import { findCommittedFile, isPicture, replyWithFile } from "./file-reply.ts";
import { GITHUB_ONLY } from "./github-only.ts";
import { type ReadyRun, requireReadyRun } from "./overview.ts";
import {
  type Commit,
  isFolder,
  listStoredPullRequests,
  type PullRequestEntry,
  type PullRequestFile,
  parseNumstat,
  readCommits,
  runGit,
  type StoredPullRequest,
} from "./pull-request-rows.ts";
import type { GitDeps } from "./run.ts";
import { logEvent, type ViewerDeps } from "./viewer.ts";

export type PullRequestDeps = ViewerDeps &
  Pick<GitDeps, "gitHost"> &
  Readonly<{
    // SERVER_DOMAIN was set when the server started: posts go out only as the signed-in person
    gated: boolean;
  }>;

// GET /runs/:id/pull-requests/:repo. With no checkout there is no diff, and mergeBase is null
// when the pull request's row holds no commits yet.
export type PullRequestView = Readonly<{
  pr: PullRequest;
  descriptionHtml: string;
  mergeBase: string | null;
  head: string;
  patch: string;
  files: readonly PullRequestFile[];
  // the newest first
  commits: readonly Commit[];
  checkout: boolean;
}>;

export const listPullRequests = async (
  deps: PullRequestDeps,
  page: ReadyRun,
): Promise<readonly PullRequestEntry[]> =>
  (await listStoredPullRequests(deps, page)).map((stored) => stored.entry);

// null on a Bitbucket project, which the PR tab does not show.
const openGitHub = async (deps: PullRequestDeps, page: ReadyRun): Promise<IPullRequests | null> => {
  const host = unwrap(await deps.gitHost(page.run.cwd));
  return host.name === "github" ? host : null;
};

type FoundPullRequest = StoredPullRequest & Readonly<{ page: ReadyRun; host: IPullRequests }>;

const findPullRequest = async (
  c: Context,
  deps: PullRequestDeps,
): Promise<FoundPullRequest | Response> => {
  const page = await requireReadyRun(c, deps);
  if (page instanceof Response) return page;
  const host = await openGitHub(deps, page);
  if (host === null) return c.text(GITHUB_ONLY, 404);
  const repo = c.req.param("repo");
  const stored = (await listStoredPullRequests(deps, page)).find((pr) => pr.entry.repo === repo);
  if (stored === undefined) return c.text("not found", 404);
  return { ...stored, page, host };
};

// Once a merge commit has merged the PR, the base branch holds its head, so their merge base is the
// head itself; the PR's base is then where the head branched from the merge commit's first parent,
// the oldest commit on the base's first-parent line that comes after the head.
const findMergeBase = async (
  deps: PullRequestDeps,
  folder: string,
  pr: PullRequest,
): Promise<string> => {
  const base = (
    await runGit(deps.gitExec, folder, ["merge-base", `origin/${pr.base}`, pr.head])
  ).trim();
  if (base !== pr.head || pr.state !== "merged") return base;
  const range = `${pr.head}..origin/${pr.base}`;
  const after = await runGit(deps.gitExec, folder, [
    "rev-list",
    "--first-parent",
    "--ancestry-path",
    range,
  ]);
  const merge = after.trim().split("\n").at(-1);
  if (merge === undefined || merge === "") return base;
  return (await runGit(deps.gitExec, folder, ["merge-base", `${merge}^1`, pr.head])).trim();
};

// The tab diffs the commits its pull request's artifacts row holds, stored on first show. A new
// head GitHub reports replaces them once it can be fetched; a merge keeps GitHub's head, so the
// diff stays after the branch is gone. The artifact.updated event is how the row is written, and
// only the server may log one, so it is appended directly.
const storeCommits = async (
  deps: PullRequestDeps,
  { page, entry, artifactId, commits }: FoundPullRequest,
  pr: PullRequest,
): Promise<PullRequestCommits> => {
  const fetched = await deps.gitExec(
    "git",
    ["fetch", "origin", "--", pr.base, pr.head],
    entry.folder,
  );
  if (fetched.code !== 0 && commits !== null) return commits;
  if (fetched.code !== 0) throw new Error(`git fetch failed: ${fetched.stderr.trim()}`);
  const mergeBase = await findMergeBase(deps, entry.folder, pr);
  const moved = { mergeBase, head: pr.head };
  const repo = pullRequestRepo(entry.url);
  const run = { id: page.run.id, cwd: page.run.cwd, name: basename(page.runDir) };
  const event = {
    type: "artifact.updated",
    source: "viewer",
    payload: { artifactId, metadata: repo === undefined ? moved : { repo, ...moved } },
  };
  unwrap(await appendRunEvent(deps.storage, run, event));
  return moved;
};

// The tab and the comments panel ask at the same moment as the page opens; both wait for one fetch.
const pinning = new Map<string, Promise<PullRequestCommits>>();

const pinPullRequest = async (
  deps: PullRequestDeps,
  found: FoundPullRequest,
  pr: PullRequest,
): Promise<PullRequestCommits> => {
  if (found.commits?.head === pr.head) return found.commits;
  const key = `${found.artifactId} ${pr.head}`;
  const pin = pinning.get(key) ?? storeCommits(deps, found, pr);
  pinning.set(key, pin);
  try {
    return await pin;
  } finally {
    pinning.delete(key);
  }
};

// Which comments are outdated is told at the stored head, so the page's first read of the comments
// brings it up to date. A failure leaves them told at the head stored last.
const pinLatest = async (deps: PullRequestDeps, found: FoundPullRequest): Promise<void> => {
  if (!(await isFolder(found.entry.folder))) return;
  try {
    await pinPullRequest(deps, found, unwrap(await found.host.view(found.entry.url)));
  } catch (error) {
    deps.log.warn({ err: error, runId: found.page.run.id }, "a pull request's head was not read");
  }
};

type PRThread = PRDiscussion["threads"][number];
type PRReview = PRDiscussion["reviews"][number];
type WithHtml<T> = T & Readonly<{ html: string }>;
type PullRequestPlace = Readonly<{ repo: string; url: string }>;

// The threads route's reply: the discussion, each thread outdated when GitHub says so, with each
// comment's markdown rendered with HTML off.
export type ThreadsBody = Readonly<{
  // the pull request's address
  url: string;
  threads: readonly (Omit<PRThread, "comments"> &
    Readonly<{ comments: readonly WithHtml<PRComment>[] }>)[];
  comments: readonly WithHtml<PRComment>[];
  reviews: readonly WithHtml<PRReview>[];
}>;

// A review with no words and no verdict only wraps line comments, so it is not a summary.
const dropWrapperReviews = (discussion: PRDiscussion): PRDiscussion => ({
  ...discussion,
  reviews: discussion.reviews.filter(
    (review) => review.body.trim() !== "" || review.state !== "COMMENTED",
  ),
});

const withHtml = <T extends Readonly<{ body: string }>>(comment: T): WithHtml<T> => ({
  ...comment,
  html: renderHostMarkdown(comment.body),
});

const renderDiscussion = (url: string, discussion: PRDiscussion): ThreadsBody => ({
  url,
  threads: discussion.threads.map((thread) => ({
    ...thread,
    comments: thread.comments.map(withHtml),
  })),
  comments: discussion.comments.map(withHtml),
  reviews: discussion.reviews.map(withHtml),
});

const LoggedItemsSchema = z.looseObject({ comments: z.array(z.unknown()) });
const LoggedGitHubSchema = z.looseObject({ platform: z.literal("github"), id: z.string() });

// The GitHub comment ids the run's events hold already, logged by a read or by a post.
const listLoggedGitHubIds = (events: readonly Event[]): ReadonlySet<string> => {
  const items = events.flatMap((event): readonly unknown[] => {
    if (event.type === "artifact.comment.replied") return [event.payload];
    if (event.type !== "artifact.comment.added") return [];
    const added = LoggedItemsSchema.safeParse(event.payload);
    return added.success ? added.data.comments : [];
  });
  return new Set(
    items.flatMap((item) => {
      const logged = LoggedGitHubSchema.safeParse(item);
      return logged.success ? [logged.data.id] : [];
    }),
  );
};

// A thread's place: its lines in the commit it was made on, with the code there, or its whole file.
// GitHub's hunk opens with its @@ line and ends at the thread's last line.
const anchorThread = (repo: string, thread: PRThread) => {
  const { path, originalCommit: commit, originalLine: endLine } = thread;
  if (thread.onFile || endLine === null) return { repo, path, commit };
  const startLine = thread.startLine ?? endLine;
  const span = endLine - startLine + 1;
  const snippet = thread.diffHunk.split("\n").slice(1).slice(-span).join("\n");
  return { repo, path, side: thread.side, startLine, endLine, commit, snippet };
};
type ThreadAnchor = ReturnType<typeof anchorThread>;
// userId is the yok user who posted the comment from the PR tab
type GitHubEntry = Readonly<{
  id: string;
  author: string;
  createdAt: string;
  url?: string;
  userId?: string;
}>;

const describeGitHubComment = (
  place: PullRequestPlace,
  comment: GitHubEntry,
  anchor?: ThreadAnchor,
) => ({
  id: comment.id,
  platform: "github" as const,
  audience: "team" as const,
  file: place.url,
  author: comment.author,
  createdAt: comment.createdAt,
  ...(comment.url === undefined ? {} : { url: comment.url }),
  ...(comment.userId === undefined ? {} : { userId: comment.userId }),
  ...(anchor === undefined ? {} : { anchor }),
});

// An event's id is made from GitHub's, so two reads at once store a comment once.
const addedEvent = (
  place: PullRequestPlace,
  comment: GitHubEntry,
  anchor?: ThreadAnchor,
): EmitInput => ({
  type: "artifact.comment.added",
  source: "viewer",
  id: `github-${comment.id}`,
  payload: {
    comments: [
      {
        ...describeGitHubComment(place, comment, anchor),
        kind: anchor !== undefined && "side" in anchor ? "comment" : "global",
      },
    ],
  },
});

const repliedEvent = (
  place: PullRequestPlace,
  comment: GitHubEntry,
  anchor?: ThreadAnchor,
): EmitInput => ({
  type: "artifact.comment.replied",
  source: "viewer",
  id: `github-${comment.id}`,
  payload: { ...describeGitHubComment(place, comment, anchor), by: "user" },
});

// A thread's first comment, a conversation comment and a review summary each open a thread in the
// log; every later comment of a thread is a reply in it.
const listUnloggedEvents = (
  place: PullRequestPlace,
  discussion: PRDiscussion,
  logged: ReadonlySet<string>,
): readonly EmitInput[] => {
  const unlogged = (comment: GitHubEntry): boolean => !logged.has(comment.id);
  const threads = discussion.threads.flatMap((thread) => {
    const anchor = anchorThread(place.repo, thread);
    const [first, ...replies] = thread.comments;
    const opened = first !== undefined && unlogged(first) ? [addedEvent(place, first, anchor)] : [];
    return [
      ...opened,
      ...replies.filter(unlogged).map((reply) => repliedEvent(place, reply, anchor)),
    ];
  });
  const overall = [...discussion.comments, ...discussion.reviews]
    .filter(unlogged)
    .map((comment) => addedEvent(place, comment));
  return [...threads, ...overall];
};

// GitHub stays the one copy of its comments: the run's log gets each one's id and link, once.
export const logGitHubComments = async (
  deps: PullRequestDeps,
  page: ReadyRun,
  place: PullRequestPlace,
  discussion: PRDiscussion,
): Promise<void> => {
  const logged = listLoggedGitHubIds(await deps.storage.runs.readEvents(page.run.id));
  const run = { id: page.run.id, cwd: page.run.cwd, name: basename(page.runDir) };
  for (const event of listUnloggedEvents(place, discussion, logged)) {
    const stored = await emitRunEvent(run, event, deps.storage);
    if (!stored.ok) {
      deps.log.error({ runId: run.id, error: stored.error }, "GitHub comment event not logged");
    }
  }
};

const PostSchema = z.strictObject({ body: z.string().trim().min(1) });
const ThreadPostSchema = NewThreadSchema.extend({ snippet: z.string() });
const ResolveSchema = z.strictObject({ resolved: z.boolean() });
// head is the commit the page showed, so a push after it stops the merge
const MergeSchema = z.strictObject({
  method: MergeMethodSchema,
  head: z.string().regex(/^[0-9a-f]{40}$/),
});
const GITHUB_COMMENT_ID = /^\d+$/;

// Who a post goes out as: env is laid over the server's own, and is absent for its gh login.
type Poster = Readonly<{ userId?: string; env?: Record<string, string> }>;

// A gated server posts only with the caller's own token, never its own gh login (ADR 0020); an
// ungated server is one person's and posts with its gh login. null: the caller has no token.
const findPoster = (c: Context<{ Variables: Vars }>, gated: boolean): Poster | null => {
  const caller = c.get("caller");
  const who = caller === undefined ? {} : { userId: caller.userId };
  if (!gated) return who;
  const token = caller?.user.accounts.github?.token;
  return token === undefined ? null : { ...who, env: personEnv({}, token) };
};

type PostTarget = Readonly<{
  page: ReadyRun;
  place: PullRequestPlace;
  host: IPullRequests;
  userId?: string;
}>;

// The picked pull request's host, opened as the poster, or the reply that refuses the post.
const openPostTarget = async (
  c: Context<{ Variables: Vars }>,
  deps: PullRequestDeps,
): Promise<PostTarget | Response> => {
  const page = await requireReadyRun(c, deps);
  if (page instanceof Response) return page;
  const poster = findPoster(c, deps.gated);
  if (poster === null) return c.text("connect your GitHub account to post", 403);
  const entry = (await listPullRequests(deps, page)).find((pr) => pr.repo === c.req.param("repo"));
  if (entry === undefined) return c.text("not found", 404);
  const host = unwrap(await deps.gitHost(page.run.cwd, poster.env));
  if (host.name !== "github") return c.text(GITHUB_ONLY, 404);
  const place = { repo: entry.repo, url: entry.url };
  return { page, place, host, ...(poster.userId === undefined ? {} : { userId: poster.userId }) };
};

const byPoster = (target: PostTarget, comment: PRComment): GitHubEntry => ({
  ...comment,
  ...(target.userId === undefined ? {} : { userId: target.userId }),
});

// The new thread's place as its lines read at the commit the person saw, or its whole file.
const anchorNewThread = (repo: string, thread: NewThread, snippet: string): ThreadAnchor => {
  const { path, commit, side, startLine, line } = thread;
  if (line === null) return { repo, path, commit };
  return { repo, path, side, startLine: startLine ?? line, endLine: line, commit, snippet };
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of these routes. A post is
// logged only after GitHub stores it, so the log never names a comment that does not exist.
export const pullRequestRoutes = (deps: PullRequestDeps) =>
  new Hono<{ Variables: Vars }>()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "a pull request call failed");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/pull-requests", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      // The page asks on every step while it has no PR tab; with no PR stored, no host is opened.
      const pullRequests = await listPullRequests(deps, page);
      if (pullRequests.length === 0) return c.json({ pullRequests });
      if ((await openGitHub(deps, page)) === null) return c.text(GITHUB_ONLY, 404);
      return c.json({ pullRequests });
    })
    .get("/runs/:id/pull-requests/:repo", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      const pr = unwrap(await found.host.view(found.entry.url));
      const descriptionHtml = renderHostMarkdown(pr.body);
      if (!(await isFolder(found.entry.folder))) {
        const shown: PullRequestView = {
          pr,
          descriptionHtml,
          mergeBase: found.commits?.mergeBase ?? null,
          head: pr.head,
          patch: "",
          files: [],
          commits: [],
          checkout: false,
        };
        return c.json(shown);
      }
      const pin = await pinPullRequest(deps, found, pr);
      const range = [pin.mergeBase, pin.head];
      const [patch, numstat, commits] = await Promise.all([
        runGit(deps.gitExec, found.entry.folder, [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "-M",
          ...range,
        ]),
        runGit(deps.gitExec, found.entry.folder, ["diff", "--numstat", "-z", "-M", ...range]),
        readCommits(found.entry.folder, { base: pin.mergeBase, head: pin.head }),
      ]);
      const files = parseNumstat(numstat);
      const shown: PullRequestView = {
        pr,
        descriptionHtml,
        mergeBase: pin.mergeBase,
        head: pin.head,
        patch,
        files,
        commits,
        checkout: true,
      };
      return c.json(shown);
    })
    .get("/runs/:id/pull-requests/:repo/file", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      const pin = found.commits;
      const commit = c.req.query("commit") ?? "";
      const path = c.req.query("path") ?? "";
      // only the two commits the tab diffs are readable here
      if (pin === null || ![pin.mergeBase, pin.head].includes(commit) || path === "") {
        return c.text("not found", 404);
      }
      // and only the files the diff touches, the new path at the head and the old one at the base,
      // and the pictures beside them, which a document may show
      const range = [pin.mergeBase, pin.head];
      const files = parseNumstat(
        await runGit(deps.gitExec, found.entry.folder, ["diff", "--numstat", "-z", "-M", ...range]),
      );
      const atCommit = (f: PullRequestFile) =>
        commit === pin.head ? f.path : (f.oldPath ?? f.path);
      const isReadable = isPicture(path) || files.some((f) => atCommit(f) === path);
      if (!isReadable) return c.text("not found", 404);
      const file = await findCommittedFile(found.entry.folder, commit, path);
      return file === null ? c.text("not found", 404) : replyWithFile(c, path, file);
    })
    .get("/runs/:id/pull-requests/:repo/checks", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      return c.json({ checks: unwrap(await found.host.checks(found.entry.url)) });
    })
    .get("/runs/:id/pull-requests/:repo/status", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      return c.json(unwrap(await found.host.status(found.entry.url)));
    })
    .post("/runs/:id/pull-requests/:repo/merge", async (c) => {
      const target = await openPostTarget(c, deps);
      if (target instanceof Response) return target;
      const parsed = MergeSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text("invalid merge", 400);
      const { method, head } = parsed.data;
      unwrap(await target.host.merge(target.place.url, method, head));
      const { place, userId } = target;
      await logEvent(deps, target.page, {
        type: "forge.pull-request.merge-accepted",
        source: "viewer",
        payload: { ...place, method, head, ...(userId === undefined ? {} : { userId }) },
      });
      return c.json({});
    })
    .get("/runs/:id/pull-requests/:repo/threads", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      const { repo, url } = found.entry;
      const [read] = await Promise.all([
        found.host.discussion(url),
        c.req.query("latest") === undefined ? undefined : pinLatest(deps, found),
      ]);
      const discussion = dropWrapperReviews(unwrap(read));
      await logGitHubComments(deps, found.page, { repo, url }, discussion);
      return c.json(renderDiscussion(url, discussion));
    })
    .post("/runs/:id/pull-requests/:repo/threads", async (c) => {
      const target = await openPostTarget(c, deps);
      if (target instanceof Response) return target;
      const parsed = ThreadPostSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text("invalid thread", 400);
      const { snippet, ...thread } = parsed.data;
      const comment = unwrap(await target.host.startThread(target.place.url, thread));
      const anchor = anchorNewThread(target.place.repo, thread, snippet);
      await logEvent(
        deps,
        target.page,
        addedEvent(target.place, byPoster(target, comment), anchor),
      );
      return c.json({ comment }, 201);
    })
    .post("/runs/:id/pull-requests/:repo/comments/:commentId/replies", async (c) => {
      const target = await openPostTarget(c, deps);
      if (target instanceof Response) return target;
      const parsed = PostSchema.safeParse(await c.req.json().catch(() => null));
      const commentId = c.req.param("commentId");
      if (!parsed.success || !GITHUB_COMMENT_ID.test(commentId)) {
        return c.text("invalid reply", 400);
      }
      const comment = unwrap(
        await target.host.reply(target.place.url, commentId, parsed.data.body),
      );
      // The thread is found by the comment replied to; a failed read is not unwrapped, since the
      // reply is already on GitHub, and logs it with no place.
      const discussion = await target.host.discussion(target.place.url);
      const thread = discussion.ok
        ? discussion.value.threads.find((t) => t.comments.some((m) => m.id === commentId))
        : undefined;
      const anchor = thread === undefined ? undefined : anchorThread(target.place.repo, thread);
      const replied = repliedEvent(target.place, byPoster(target, comment), anchor);
      await logEvent(deps, target.page, replied);
      return c.json({ comment }, 201);
    })
    .post("/runs/:id/pull-requests/:repo/comments", async (c) => {
      const target = await openPostTarget(c, deps);
      if (target instanceof Response) return target;
      const parsed = PostSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text("invalid comment", 400);
      const comment = unwrap(await target.host.post(target.place.url, parsed.data.body));
      await logEvent(deps, target.page, addedEvent(target.place, byPoster(target, comment)));
      return c.json({ comment }, 201);
    })
    .post("/runs/:id/pull-requests/:repo/threads/:threadId/resolve", async (c) => {
      const target = await openPostTarget(c, deps);
      if (target instanceof Response) return target;
      const parsed = ResolveSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text("invalid resolve", 400);
      const { resolved } = parsed.data;
      const threadId = c.req.param("threadId");
      const discussion = unwrap(await target.host.discussion(target.place.url));
      if (!discussion.threads.some((t) => t.id === threadId)) return c.text("not found", 404);
      unwrap(await target.host.setResolved(threadId, resolved));
      return c.json({ resolved });
    });

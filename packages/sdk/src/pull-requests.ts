import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import type { Exec } from "./check.ts";
import { type Config, loadConfigOrDefault } from "./config.ts";
import { type MergeMethod, NonEmptyStringSchema, type Result } from "./contracts.ts";
import { homeEnvPath, readHomeEnv, readProjectEnv } from "./env.ts";
import { HOSTED_REMOTE } from "./git.ts";
import { execWithTimeout } from "./process.ts";
import { yokHome } from "./registry.ts";
import type { IStorage } from "./repositories.ts";
import { findConfigRoot, loadRunConfig, pickRun } from "./runs.ts";

const CommitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

// One pull request as every yok step sees it, on either host.
export const PullRequestSchema = z.strictObject({
  // OWNER/NAME on GitHub, WORKSPACE/SLUG on Bitbucket
  repo: NonEmptyStringSchema,
  number: z.number().int().positive(),
  url: z.url(),
  state: z.enum(["open", "merged", "closed"]),
  title: z.string(),
  body: z.string(),
  // the head branch, and the branch it merges into
  branch: NonEmptyStringSchema,
  base: NonEmptyStringSchema,
  // the head commit, full length
  head: CommitShaSchema,
  draft: z.boolean(),
  fromFork: z.boolean(),
  // who opened it, on GitHub; absent on Bitbucket and for a deleted account
  author: z.string().optional(),
});
export type PullRequest = z.infer<typeof PullRequestSchema>;

export const PRCommentSchema = z.strictObject({
  // GitHub: a review-thread comment's database id, which a reply names, or a conversation
  // comment's or review's node id. Bitbucket: the comment's id.
  id: NonEmptyStringSchema,
  author: z.string(),
  // may set a run's work: a GitHub owner, member or collaborator, or a Bitbucket workspace member
  trusted: z.boolean(),
  // posted by yok: it starts with YOK_PREFIX
  byYok: z.boolean(),
  // a GitHub app wrote it; absent for a person, and on Bitbucket
  bot: z.literal(true).optional(),
  body: z.string(),
  url: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type PRComment = z.infer<typeof PRCommentSchema>;

export const PRDiscussionSchema = z.strictObject({
  threads: z.array(
    z.strictObject({
      // GitHub's node id, which resolving names
      id: NonEmptyStringSchema,
      path: z.string(),
      // the line on GitHub's current head; null once GitHub takes the thread off it
      line: z.number().int().nullable(),
      // first and last line in originalCommit: startLine is null on one line, both on a whole file
      startLine: z.number().int().nullable(),
      originalLine: z.number().int().nullable(),
      side: z.enum(["old", "new"]),
      onFile: z.boolean(),
      // the commit the thread was made on, and GitHub's hunk there ending at its last line
      originalCommit: z.string(),
      diffHunk: z.string(),
      outdated: z.boolean(),
      resolved: z.boolean(),
      comments: z.array(PRCommentSchema),
    }),
  ),
  comments: z.array(PRCommentSchema),
  reviews: z.array(PRCommentSchema.omit({ url: true }).extend({ state: z.string() })),
});
export type PRDiscussion = z.infer<typeof PRDiscussionSchema>;
type PRThread = PRDiscussion["threads"][number];

export type OpenRequest = Readonly<{
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}>;
export type Opened = Readonly<{ action: "created" | "updated"; pr: PullRequest }>;
export type PrEdit = Readonly<{ title?: string | undefined; body?: string | undefined }>;

// A review thread to start on lines startLine..line of one side, or on the whole file when line
// is null. commit is the head the person was shown, which may be older than the PR's head now.
export const NewThreadSchema = z.strictObject({
  path: NonEmptyStringSchema,
  commit: CommitShaSchema,
  side: z.enum(["old", "new"]),
  // null for a single line
  startLine: z.number().int().positive().nullable(),
  line: z.number().int().positive().nullable(),
  body: z.string().trim().min(1),
});
export type NewThread = z.infer<typeof NewThreadSchema>;

// One CI check on a pull request's head: a GitHub Actions job or another app's check run, or a
// commit status. url links to its run, and is null when the check gives none (gh sends "") or
// gives one that is not https.
export const PRCheckSchema = z.strictObject({
  name: z.string(),
  state: z.enum(["pending", "passed", "failed", "skipped"]),
  url: z.string().nullable(),
  // how long a finished check run took; a commit status has no such time
  tookMs: z.number().nonnegative().nullable(),
});
export type PRCheck = z.infer<typeof PRCheckSchema>;

export type PRCheckReport = PRCheck &
  Readonly<{
    // the same check on the base branch's newest commit, or null when it did not run there
    baseState: PRCheck["state"] | null;
    // the last lines of the failed job's log, or null when the check has not failed, is no GitHub
    // Actions job, or has a log GitHub does not give
    log: string | null;
  }>;

// A pull request as it stands now, for a run that waits on it.
export type PRSnapshot = Readonly<{
  url: string;
  state: PullRequest["state"];
  // the newest commit on the pull request's own branch
  head: string;
  // the name of the branch it merges into, such as main
  base: string;
  // the newest commit on that branch
  baseHead: string;
  // null while GitHub is still working it out
  conflicting: boolean | null;
  // at: when the check finished, null while it runs
  checks: readonly (PRCheck & Readonly<{ at: string | null }>)[];
  // when the newest commit was made
  headAt: string;
  // open threads' comments, conversation comments and reviews with text; path and line are null
  // outside a thread
  comments: readonly (Omit<PRComment, "bot"> &
    Readonly<{ bot: boolean; path: string | null; line: number | null }>)[];
}>;

// Where a pull request stands on its way in. merge: what the host says of merging it now, whatever
// its checks say; unknown while the host has not worked it out.
export type PRStatus = Readonly<{
  state: PullRequest["state"];
  draft: boolean;
  merge: "ready" | "conflicts" | "review" | "changes-requested" | "behind" | "blocked" | "unknown";
  checks: readonly PRCheck[];
}>;

// Every comment yok's agents post starts with this, on both hosts; words a person types on the
// PR tab go out as typed. Every post goes out under a person's own login, so readers see who
// wrote it and triage leaves yok's own replies out by it.
export const YOK_PREFIX = "[yok]: ";

// PR is a pull request's number in origin's repo, or its URL on the project's host.
export interface IPullRequests {
  readonly name: Config["gitHost"];
  // the open pull request whose head is branch, or null
  find(branch: string): Promise<Result<PullRequest | null>>;
  // opens one, or updates the title and body of the branch's open one
  open(request: OpenRequest): Promise<Result<Opened>>;
  edit(pr: string, change: PrEdit): Promise<Result<PullRequest>>;
  view(pr: string): Promise<Result<PullRequest>>;
  // posts body after YOK_PREFIX, inside the thread replyTo links to when it is one of
  // this pull request's review-thread comments; gives the new comment's link
  comment(pr: string, body: string, replyTo?: string): Promise<Result<string>>;
  // every review thread, conversation comment and review, resolved ones included
  discussion(pr: string): Promise<Result<PRDiscussion>>;
  // The next three post a person's words as typed, with no YOK_PREFIX, and give the new comment.
  // GitHub refusing a file thread (thread.line null) gets a conversation comment naming the file.
  startThread(pr: string, thread: NewThread): Promise<Result<PRComment>>;
  // into the review thread whose first comment is commentId
  reply(pr: string, commentId: string, body: string): Promise<Result<PRComment>>;
  // a conversation comment on the whole pull request
  post(pr: string, body: string): Promise<Result<PRComment>>;
  // threadId is the review thread's GraphQL node id
  setResolved(threadId: string, resolved: boolean): Promise<Result<void>>;
  // every check and commit status on the pull request's head
  checks(pr: string): Promise<Result<readonly PRCheck[]>>;
  // one check by the name checks and watch give it, with what tells why it failed
  readCheck(pr: string, name: string): Promise<Result<PRCheckReport>>;
  // the pull request's state, checks and open comments in one read
  watch(pr: string): Promise<Result<PRSnapshot>>;
  // whether this person may read, or write to, the pull request's repo
  hasPermission(pr: string, login: string, level: "read" | "write"): Promise<Result<boolean>>;
  // its state, its checks and whether it can be merged, in one read
  status(pr: string): Promise<Result<PRStatus>>;
  // merges only while the pull request's head is still head, the commit the person was shown
  merge(pr: string, method: MergeMethod, head: string): Promise<Result<void>>;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
// Tests pass fakes; callers leave every field out.
export type GitHostDeps = Readonly<{
  exec?: Exec;
  fetch?: Fetch;
  home?: string;
  storage?: IStorage;
}>;

// For a call to GitHub or Bitbucket, by command or by request.
export const HOST_TIMEOUT_MS = 60_000;

const defaultExec = (): Exec =>
  execWithTimeout(HOST_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" });

// The module's helpers throw; each IPullRequests method and exported function catches here once.
const attempt = async <T>(work: () => Promise<T>): Promise<Result<T>> => {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const unwrap = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const forkError = (pr: string): string =>
  `pull request ${pr} comes from a fork; yok works only on same-repo pull requests`;

// open updates the head's open pull request only when it merges into the base asked for.
const checkSameBase = (existing: PullRequest, base: string): void => {
  if (existing.base === base) return;
  throw new Error(
    `the open pull request for ${existing.branch} (${existing.url}) merges into ${existing.base}, not ${base}; close it or publish against ${existing.base}`,
  );
};

const runCommand = async (
  exec: Exec,
  cwd: string,
  command: string,
  args: readonly string[],
): Promise<string> => {
  const ran = await exec(command, args, cwd);
  if (ran.code !== 0) {
    throw new Error(`${command} ${args[0]} failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
  }
  return ran.stdout;
};

// For a command whose exit code is the answer: any code outside accepted is a failure.
const exitCodeOf = async (
  exec: Exec,
  cwd: string,
  command: string,
  args: readonly string[],
  accepted: readonly number[],
): Promise<number> => {
  const ran = await exec(command, args, cwd);
  if (!accepted.includes(ran.code)) {
    throw new Error(`${command} ${args[0]} failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
  }
  return ran.code;
};

// ---- GitHub, through gh

const GH_FIELDS =
  "number,url,state,title,body,headRefName,baseRefName,headRefOid,isDraft,isCrossRepository,author";
const GH_STATES = { OPEN: "open", MERGED: "merged", CLOSED: "closed" } as const;
const GITHUB_PR_URL = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/;
// A review-thread comment's link. A conversation comment or a review summary cannot take a reply.
const GITHUB_THREAD_LINK = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)#discussion_r(\d+)$/;
// The roles the GitHub Action lets start a run. A missing role counts as none.
const GITHUB_WRITERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

// The answers of GitHub's permission lookup that include each level.
const GITHUB_PERMISSIONS = {
  read: new Set(["admin", "write", "read"]),
  write: new Set(["admin", "write"]),
} as const;

const GhPullRequestSchema = z.looseObject({
  number: z.number().int(),
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  title: z.string(),
  body: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string(),
  isDraft: z.boolean(),
  isCrossRepository: z.boolean(),
  author: z.looseObject({ login: z.string() }).nullish(),
});

const fromGh = (value: unknown): PullRequest => {
  const pr = GhPullRequestSchema.parse(value);
  return PullRequestSchema.parse({
    repo: GITHUB_PR_URL.exec(pr.url)?.[1],
    number: pr.number,
    url: pr.url,
    state: GH_STATES[pr.state],
    title: pr.title,
    body: pr.body,
    branch: pr.headRefName,
    base: pr.baseRefName,
    head: pr.headRefOid,
    draft: pr.isDraft,
    fromFork: pr.isCrossRepository,
    ...(pr.author ? { author: pr.author.login } : {}),
  });
};

const GhAuthorSchema = z.looseObject({ login: z.string(), __typename: z.string().optional() });
const GhCommentSchema = z.looseObject({
  author: GhAuthorSchema.nullable(),
  authorAssociation: z.string().optional(),
  body: z.string(),
  url: z.string(),
  createdAt: z.string(),
});
type GhComment = z.infer<typeof GhCommentSchema>;
const GhConversationSchema = z.looseObject({
  comments: z.array(GhCommentSchema.extend({ id: z.string() })),
  // submittedAt is null on the reader's own review, not yet submitted
  reviews: z.array(
    GhCommentSchema.omit({ url: true, createdAt: true }).extend({
      id: z.string(),
      state: z.string(),
      submittedAt: z.string().nullable(),
    }),
  ),
});
const GhWritersSchema = z.looseObject({
  nodes: z.array(
    z.looseObject({
      id: z.string(),
      author: z.looseObject({ __typename: z.string() }).nullable(),
    }),
  ),
});
const GhThreadsReplySchema = z.looseObject({
  data: z.looseObject({
    repository: z.looseObject({
      pullRequest: z.looseObject({
        // `gh pr view` does not say which of these an app wrote
        comments: GhWritersSchema.optional(),
        reviews: GhWritersSchema.optional(),
        reviewThreads: z.looseObject({
          pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(
            z.looseObject({
              id: z.string(),
              isResolved: z.boolean(),
              isOutdated: z.boolean(),
              path: z.string(),
              line: z.number().int().nullable(),
              originalStartLine: z.number().int().nullable(),
              originalLine: z.number().int().nullable(),
              diffSide: z.enum(["LEFT", "RIGHT"]),
              subjectType: z.enum(["LINE", "FILE"]),
              comments: z.looseObject({
                pageInfo: z.looseObject({ hasNextPage: z.boolean() }),
                // GitHub keeps the commit and hunk on each comment; a thread's are its first one's
                nodes: z.array(
                  GhCommentSchema.extend({
                    databaseId: z.number().int(),
                    originalCommit: z.looseObject({ oid: z.string() }),
                    diffHunk: z.string(),
                  }),
                ),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
});

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      comments(last: 100) { nodes { id author { __typename } } }
      reviews(last: 100) { nodes { id author { __typename } } }
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalStartLine originalLine diffSide subjectType
          comments(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              databaseId author { __typename login } authorAssociation body url createdAt
              originalCommit { oid } diffHunk
            }
          }
        }
      }
    }
  }
}`;

const ghComment = (item: GhComment, id: string): PRComment => ({
  id,
  author: item.author?.login ?? "ghost",
  trusted: GITHUB_WRITERS.has(item.authorAssociation ?? ""),
  byYok: item.body.startsWith(YOK_PREFIX),
  ...(item.author?.__typename === "Bot" ? { bot: true as const } : {}),
  body: item.body,
  url: item.url,
  createdAt: item.createdAt,
});

const GH_SIDES = { old: "LEFT", new: "RIGHT" } as const;

// statusCheckRollup holds check runs, which carry a status and, once completed, a conclusion,
// and commit statuses, which carry one state.
const GhRollupItemSchema = z.discriminatedUnion("__typename", [
  z.looseObject({
    __typename: z.literal("CheckRun"),
    name: z.string(),
    workflowName: z.string().nullish(),
    status: z.string(),
    conclusion: z.string().nullish(),
    detailsUrl: z.string().nullish(),
    startedAt: z.string().nullish(),
    completedAt: z.string().nullish(),
    // GraphQL names the workflow here, gh in workflowName
    checkSuite: z
      .looseObject({
        workflowRun: z.looseObject({ workflow: z.looseObject({ name: z.string() }) }).nullable(),
      })
      .nullish(),
  }),
  z.looseObject({
    __typename: z.literal("StatusContext"),
    context: z.string(),
    state: z.string(),
    targetUrl: z.string().nullish(),
    startedAt: z.string().nullish(),
  }),
]);
type GhRollupItem = z.infer<typeof GhRollupItemSchema>;
const GhRollupSchema = z.looseObject({ statusCheckRollup: z.array(GhRollupItemSchema) });

const PASSED = new Set(["SUCCESS"]);
const SKIPPED = new Set(["SKIPPED", "NEUTRAL"]);
const PENDING_STATUSES = new Set(["PENDING", "EXPECTED"]);

const checkState = (item: GhRollupItem): PRCheck["state"] => {
  if (item.__typename === "StatusContext") {
    if (PASSED.has(item.state)) return "passed";
    return PENDING_STATUSES.has(item.state) ? "pending" : "failed";
  }
  if (item.status !== "COMPLETED") return "pending";
  if (PASSED.has(item.conclusion ?? "")) return "passed";
  return SKIPPED.has(item.conclusion ?? "") ? "skipped" : "failed";
};

// A re-run job is a new check run beside the old one; like gh pr checks, keep the newest of each
// workflow's job, and of each status context, in the place the check first showed.
const checkKey = (item: GhRollupItem): string =>
  item.__typename === "StatusContext"
    ? `status ${item.context}`
    : `run ${item.workflowName ?? ""} / ${item.name}`;

const newestRuns = (items: readonly GhRollupItem[]): GhRollupItem[] => {
  const kept = new Map<string, GhRollupItem>();
  for (const item of items) {
    const key = checkKey(item);
    const old = kept.get(key);
    if (old === undefined || (item.startedAt ?? "") > (old.startedAt ?? "")) kept.set(key, item);
  }
  return [...kept.values()];
};

// A check's link is set by whoever can post statuses on the branch; the page links only to https.
const httpsOnly = (url: string | null | undefined): string | null =>
  url && /^https:\/\//i.test(url) ? url : null;

// gh sends the year 1 for a time that has not come.
const readTook = (
  from: string | null | undefined,
  to: string | null | undefined,
): number | null => {
  const took = Date.parse(to ?? "") - Date.parse(from ?? "");
  return took >= 0 ? took : null;
};

const fromRollupItem = (item: GhRollupItem): PRCheck =>
  item.__typename === "StatusContext"
    ? { name: item.context, state: checkState(item), url: httpsOnly(item.targetUrl), tookMs: null }
    : {
        name: item.workflowName ? `${item.workflowName} / ${item.name}` : item.name,
        state: checkState(item),
        url: httpsOnly(item.detailsUrl),
        tookMs: item.status === "COMPLETED" ? readTook(item.startedAt, item.completedAt) : null,
      };

// A commit status carries only the time it was set.
const findFinishTime = (item: GhRollupItem): string | null => {
  if (checkState(item) === "pending") return null;
  return (item.__typename === "StatusContext" ? item.startedAt : item.completedAt) ?? null;
};

const GH_CONFLICTING = { CONFLICTING: true, MERGEABLE: false, UNKNOWN: null } as const;

const GhWatchedCommentSchema = GhCommentSchema.extend({
  author: z.looseObject({ login: z.string(), __typename: z.string() }).nullable(),
});
const GhContextsSchema = z
  .looseObject({ contexts: z.looseObject({ nodes: z.array(GhRollupItemSchema) }) })
  .nullable();
const GhTargetSchema = z.looseObject({ target: z.looseObject({ oid: z.string() }) });
const GhWatchedSchema = z.looseObject({
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  mergeable: z.enum(["CONFLICTING", "MERGEABLE", "UNKNOWN"]),
  createdAt: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  // the base branch's head when the pull request last changed; baseRef, its head now, is null
  // once that branch is deleted
  baseRefOid: z.string(),
  baseRef: GhTargetSchema.nullable(),
  commits: z.looseObject({
    nodes: z.array(
      z.looseObject({
        commit: z.looseObject({
          committedDate: z.string(),
          statusCheckRollup: GhContextsSchema,
        }),
      }),
    ),
  }),
  comments: z.looseObject({ nodes: z.array(GhWatchedCommentSchema.extend({ id: z.string() })) }),
  reviews: z.looseObject({
    nodes: z.array(
      GhWatchedCommentSchema.omit({ createdAt: true }).extend({
        id: z.string(),
        submittedAt: z.string().nullable(),
      }),
    ),
  }),
  reviewThreads: z.looseObject({
    nodes: z.array(
      z.looseObject({
        isResolved: z.boolean(),
        path: z.string(),
        line: z.number().int().nullable(),
        comments: z.looseObject({
          nodes: z.array(GhWatchedCommentSchema.extend({ databaseId: z.number().int() })),
        }),
      }),
    ),
  }),
});
type GhWatched = z.infer<typeof GhWatchedSchema>;
const GhWatchReplySchema = z.looseObject({
  data: z.looseObject({ repository: z.looseObject({ pullRequest: GhWatchedSchema }) }),
});

const CONTEXTS_FIELD = `statusCheckRollup {
  contexts(first: 100) {
    nodes {
      __typename
      ... on CheckRun {
        name status conclusion detailsUrl startedAt completedAt
        checkSuite { workflowRun { workflow { name } } }
      }
      ... on StatusContext { context state targetUrl startedAt: createdAt }
    }
  }
}`;

const WATCH_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url state mergeable createdAt headRefOid baseRefName baseRefOid
      baseRef { target { oid } }
      commits(last: 1) {
        nodes {
          commit {
            committedDate
            ${CONTEXTS_FIELD}
          }
        }
      }
      comments(last: 100) {
        nodes { id author { login __typename } authorAssociation body url createdAt }
      }
      reviews(last: 100) {
        nodes { id author { login __typename } authorAssociation body url submittedAt }
      }
      reviewThreads(last: 100) {
        nodes {
          isResolved path line
          comments(last: 100) {
            nodes { databaseId author { login __typename } authorAssociation body url createdAt }
          }
        }
      }
    }
  }
}`;

const GhCheckedCommitSchema = z.looseObject({ statusCheckRollup: GhContextsSchema });
const GhCheckReplySchema = z.looseObject({
  data: z.looseObject({
    repository: z.looseObject({
      pullRequest: z.looseObject({
        commits: z.looseObject({
          nodes: z.array(z.looseObject({ commit: GhCheckedCommitSchema })),
        }),
        // null once the base branch is deleted
        baseRef: z.looseObject({ target: GhCheckedCommitSchema }).nullable(),
      }),
    }),
  }),
});

const CHECK_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) { nodes { commit { ${CONTEXTS_FIELD} } } }
      baseRef { target { ... on Commit { ${CONTEXTS_FIELD} } } }
    }
  }
}`;

const addWorkflowName = (item: GhRollupItem): GhRollupItem =>
  item.__typename === "StatusContext"
    ? item
    : { ...item, workflowName: item.checkSuite?.workflowRun?.workflow.name };

const listNewestRuns = (rollup: z.infer<typeof GhContextsSchema> | undefined): GhRollupItem[] =>
  newestRuns((rollup?.contexts.nodes ?? []).map(addWorkflowName));

const ACTIONS_JOB_LINK = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)/;
const LOG_LINES = 300;

const toWatchedComment = (
  item: z.infer<typeof GhWatchedCommentSchema>,
  id: string,
  place: Readonly<{ path: string | null; line: number | null }> = { path: null, line: null },
): PRSnapshot["comments"][number] => ({
  ...ghComment(item, id),
  bot: item.author?.__typename === "Bot",
  ...place,
});

const listWatchedComments = (pr: GhWatched): PRSnapshot["comments"] => [
  ...pr.comments.nodes.map((comment) => toWatchedComment(comment, comment.id)),
  ...pr.reviews.nodes.flatMap(({ submittedAt, ...review }) =>
    submittedAt === null || review.body.trim() === ""
      ? []
      : [toWatchedComment({ ...review, createdAt: submittedAt }, review.id)],
  ),
  ...pr.reviewThreads.nodes
    .filter((thread) => !thread.isResolved)
    .flatMap(({ path, line, comments }) =>
      comments.nodes.map((comment) =>
        toWatchedComment(comment, String(comment.databaseId), { path, line }),
      ),
    ),
];

const toSnapshot = (pr: GhWatched): PRSnapshot => {
  // a force-push that leaves the branch with no commit of its own closes the pull request
  const commit = pr.commits.nodes[0]?.commit;
  return {
    url: pr.url,
    state: GH_STATES[pr.state],
    head: pr.headRefOid,
    base: pr.baseRefName,
    baseHead: pr.baseRef?.target.oid ?? pr.baseRefOid,
    conflicting: GH_CONFLICTING[pr.mergeable],
    checks: listNewestRuns(commit?.statusCheckRollup).map((item) => ({
      ...fromRollupItem(item),
      at: findFinishTime(item),
    })),
    headAt: commit?.committedDate ?? pr.createdAt,
    comments: listWatchedComments(pr),
  };
};

const GhStatusSchema = GhRollupSchema.extend({
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean(),
  mergeStateStatus: z.string(),
  reviewDecision: z.string().nullish(),
});

const readMerge = ({
  mergeStateStatus,
  reviewDecision,
}: z.infer<typeof GhStatusSchema>): PRStatus["merge"] => {
  switch (mergeStateStatus) {
    // UNSTABLE: a check that is not required failed or still runs, which GitHub lets through
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return "ready";
    case "DIRTY":
      return "conflicts";
    case "BEHIND":
      return "behind";
    case "BLOCKED":
      if (reviewDecision === "CHANGES_REQUESTED") return "changes-requested";
      return reviewDecision === "REVIEW_REQUIRED" ? "review" : "blocked";
    default:
      return "unknown";
  }
};

// What GitHub's REST API answers for a comment it has just stored.
const GhPostedSchema = z.looseObject({
  id: z.number().int(),
  node_id: z.string(),
  user: z.looseObject({ login: z.string() }).nullable(),
  author_association: z.string().optional(),
  body: z.string(),
  html_url: z.string(),
  created_at: z.string(),
});

// A review-thread comment goes by its database id, which replies name; a conversation comment by
// its node id, as discussion() reads it, so the run's log matches the two.
const parsePosted = (reply: string, by: "id" | "node_id"): PRComment => {
  const posted = GhPostedSchema.parse(JSON.parse(reply));
  return ghComment(
    {
      author: posted.user,
      authorAssociation: posted.author_association,
      body: posted.body,
      url: posted.html_url,
      createdAt: posted.created_at,
    },
    String(posted[by]),
  );
};

// gh reads a body from a file, so no length limit or shell quoting touches the text.
const withBodyFile = async <T>(body: string, work: (file: string) => Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), "yok-pr-"));
  try {
    const file = join(dir, "body.md");
    writeFileSync(file, body);
    return await work(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const githubPullRequests = (cwd: string, exec: Exec): IPullRequests => {
  const gh = (args: readonly string[]): Promise<string> => runCommand(exec, cwd, "gh", args);
  const view = async (pr: string): Promise<PullRequest> =>
    fromGh(JSON.parse(await gh(["pr", "view", "--json", GH_FIELDS, "--", pr])));
  const find = async (branch: string): Promise<PullRequest | null> => {
    const listed = await gh([
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      GH_FIELDS,
    ]);
    const open = z.array(z.unknown()).parse(JSON.parse(listed)).map(fromGh);
    return open.find((pr) => !pr.fromFork) ?? null;
  };
  const edit = async (pr: string, { title, body }: PrEdit): Promise<PullRequest> => {
    if ((await view(pr)).fromFork) throw new Error(forkError(pr));
    const titleArgs = title === undefined ? [] : ["--title", title];
    await withBodyFile(body ?? "", (file) =>
      gh([
        "pr",
        "edit",
        ...titleArgs,
        ...(body === undefined ? [] : ["--body-file", file]),
        "--",
        pr,
      ]),
    );
    return view(pr);
  };
  const open = async (request: OpenRequest): Promise<Opened> => {
    const existing = await find(request.branch);
    if (existing !== null) {
      checkSameBase(existing, request.base);
      return { action: "updated", pr: await edit(String(existing.number), request) };
    }
    const { branch, base, title, body, draft } = request;
    const created = await withBodyFile(body, (file) =>
      gh([
        "pr",
        "create",
        "--head",
        branch,
        "--base",
        base,
        "--title",
        title,
        "--body-file",
        file,
        ...(draft ? ["--draft"] : []),
      ]),
    );
    return { action: "created", pr: await view(created.trim()) };
  };
  const comment = (pr: string, body: string, replyTo = ""): Promise<string> =>
    withBodyFile(`${YOK_PREFIX}${body}`, async (file) => {
      const [, repo, number, id] = GITHUB_THREAD_LINK.exec(replyTo) ?? [];
      // A reply goes inside the thread only when the link is a comment of this same pull request.
      const target = repo === undefined ? null : await view(pr);
      const same =
        target !== null &&
        target.repo.toLowerCase() === repo?.toLowerCase() &&
        target.number === Number(number);
      if (!same) {
        return (await gh(["pr", "comment", "--body-file", file, "--", pr])).trim();
      }
      const path = `repos/${repo}/pulls/${number}/comments/${id}/replies`;
      return (await gh(["api", path, "-F", `body=@${file}`, "--jq", ".html_url"])).trim();
    });
  // gh api reads the body from its file and, given fields, sends a POST; -F sends a number and
  // -f a plain string, so a path starting with @ is never read as a file.
  const postComment = async (
    path: string,
    body: string,
    fields: readonly string[],
  ): Promise<string> =>
    withBodyFile(body, (file) => gh(["api", path, "-F", `body=@${file}`, ...fields]));
  // An issue comment, since gh pr comment prints only a link and the log needs GitHub's id.
  const post = async (pr: string, body: string): Promise<PRComment> => {
    const { repo, number } = await view(pr);
    return parsePosted(
      await postComment(`repos/${repo}/issues/${number}/comments`, body, []),
      "node_id",
    );
  };
  const reply = async (pr: string, commentId: string, body: string): Promise<PRComment> => {
    const { repo, number } = await view(pr);
    const path = `repos/${repo}/pulls/${number}/comments/${commentId}/replies`;
    return parsePosted(await postComment(path, body, []), "id");
  };
  // GitHub refuses a file comment on some files with a validation error; the words then go to the
  // conversation. Any other failure may come after GitHub stored the thread, so it is not retried.
  const startThread = async (pr: string, thread: NewThread): Promise<PRComment> => {
    const { repo, number } = await view(pr);
    const path = `repos/${repo}/pulls/${number}/comments`;
    const place = ["-f", `commit_id=${thread.commit}`, "-f", `path=${thread.path}`];
    if (thread.line === null) {
      return postComment(path, thread.body, [...place, "-f", "subject_type=file"]).then(
        (posted) => parsePosted(posted, "id"),
        (error: unknown) => {
          if (!(error instanceof Error && error.message.includes("(HTTP 422)"))) throw error;
          return post(pr, `On \`${thread.path}\`:\n\n${thread.body}`);
        },
      );
    }
    const side = GH_SIDES[thread.side];
    const range =
      thread.startLine === null
        ? []
        : ["-F", `start_line=${thread.startLine}`, "-f", `start_side=${side}`];
    const lines = ["-F", `line=${thread.line}`, "-f", `side=${side}`, ...range];
    return parsePosted(await postComment(path, thread.body, [...place, ...lines]), "id");
  };
  const setResolved = async (threadId: string, resolved: boolean): Promise<void> => {
    const mutation = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const text = `mutation($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { isResolved } } }`;
    await gh(["api", "graphql", "-f", `query=${text}`, "-f", `id=${threadId}`]);
  };
  const checks = async (pr: string): Promise<readonly PRCheck[]> => {
    const read = await gh(["pr", "view", "--json", "statusCheckRollup", "--", pr]);
    return newestRuns(GhRollupSchema.parse(JSON.parse(read)).statusCheckRollup).map(fromRollupItem);
  };
  // A link names its repo and number itself; a bare number is one of origin's.
  const locate = async (pr: string): Promise<Readonly<{ repo: string; number: number }>> => {
    const [, repo, number] = GITHUB_PR_URL.exec(pr) ?? [];
    return repo === undefined ? view(pr) : { repo, number: Number(number) };
  };
  // -f sends plain text: gh reads a -F value of digits as a number and one starting with @ as a file.
  const query = async (
    text: string,
    { repo, number }: Readonly<{ repo: string; number: number }>,
    after: string | null = null,
  ): Promise<unknown> => {
    const [owner, name] = repo.split("/");
    const words = [`query=${text}`, `owner=${owner}`, `name=${name}`];
    const cursor = after === null ? [] : [`after=${after}`];
    const fields = [...words, ...cursor].flatMap((value) => ["-f", value]);
    return JSON.parse(await gh(["api", "graphql", ...fields, "-F", `number=${number}`]));
  };
  const watch = async (pr: string): Promise<PRSnapshot> => {
    const reply = await query(WATCH_QUERY, await locate(pr));
    return toSnapshot(GhWatchReplySchema.parse(reply).data.repository.pullRequest);
  };
  // gh gives the failed steps alone only once the whole workflow run has ended; until then the job's
  // full log is read. null when GitHub has neither, such as an expired log.
  const readLog = async (repo: string, job: string): Promise<string | null> => {
    const log = await gh(["run", "view", "--repo", repo, "--job", job, "--log-failed"])
      .catch(() => gh(["api", `repos/${repo}/actions/jobs/${job}/logs`]))
      .catch(() => null);
    if (log === null) return null;
    return log.trimEnd().split("\n").slice(-LOG_LINES).join("\n");
  };
  const readCheck = async (pr: string, name: string): Promise<PRCheckReport> => {
    const located = await locate(pr);
    const { commits, baseRef } = GhCheckReplySchema.parse(await query(CHECK_QUERY, located)).data
      .repository.pullRequest;
    const found = listNewestRuns(commits.nodes[0]?.commit.statusCheckRollup).map(fromRollupItem);
    const check = found.find((item) => item.name === name);
    if (check === undefined) {
      const names = found.map((item) => `"${item.name}"`).join(", ") || "none";
      throw new Error(`${pr} has no check named "${name}"; its checks are ${names}`);
    }
    const onBase = listNewestRuns(baseRef?.target.statusCheckRollup).map(fromRollupItem);
    const job = check.state === "failed" ? ACTIONS_JOB_LINK.exec(check.url ?? "")?.[1] : undefined;
    return {
      ...check,
      baseState: onBase.find((item) => item.name === name)?.state ?? null,
      log: job === undefined ? null : await readLog(located.repo, job),
    };
  };
  const hasPermission = async (
    pr: string,
    login: string,
    level: "read" | "write",
  ): Promise<boolean> => {
    const { repo } = await locate(pr);
    const path = `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`;
    const permission = await gh(["api", path, "--jq", ".permission"]).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("(HTTP 404)")) return "none";
      throw error;
    });
    return GITHUB_PERMISSIONS[level].has(permission.trim());
  };
  const status = async (pr: string): Promise<PRStatus> => {
    const fields = "state,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup";
    const read = GhStatusSchema.parse(
      JSON.parse(await gh(["pr", "view", "--json", fields, "--", pr])),
    );
    return {
      state: GH_STATES[read.state],
      draft: read.isDraft,
      merge: readMerge(read),
      checks: newestRuns(read.statusCheckRollup).map(fromRollupItem),
    };
  };
  const merge = async (pr: string, method: MergeMethod, head: string): Promise<void> => {
    await gh(["pr", "merge", `--${method}`, "--match-head-commit", head, "--", pr]);
  };
  // Every review thread, page by page: resolved threads fill pages too, so one page misses open ones.
  // botNotes: the ids of the conversation comments and reviews an app wrote
  const readThreads = async (
    pr: PullRequest,
  ): Promise<{ threads: PRDiscussion["threads"]; botNotes: ReadonlySet<string> }> => {
    const threads: PRDiscussion["threads"] = [];
    for (let after: string | null = null; ; ) {
      const reply: unknown = await query(THREADS_QUERY, pr, after);
      const { reviewThreads, comments, reviews } =
        GhThreadsReplySchema.parse(reply).data.repository.pullRequest;
      const { pageInfo, nodes } = reviewThreads;
      const long = nodes.find((thread) => thread.comments.pageInfo.hasNextPage);
      if (long !== undefined) {
        throw new Error(`the review thread on ${long.path} has more comments than yok reads (100)`);
      }
      threads.push(
        ...nodes.map(
          ({ comments, ...thread }): PRThread => ({
            id: thread.id,
            path: thread.path,
            line: thread.line,
            startLine: thread.originalStartLine,
            originalLine: thread.originalLine,
            side: thread.diffSide === "LEFT" ? "old" : "new",
            onFile: thread.subjectType === "FILE",
            originalCommit: comments.nodes[0]?.originalCommit.oid ?? "",
            diffHunk: comments.nodes[0]?.diffHunk ?? "",
            outdated: thread.isOutdated,
            resolved: thread.isResolved,
            comments: comments.nodes.map((comment) =>
              ghComment(comment, String(comment.databaseId)),
            ),
          }),
        ),
      );
      if (!pageInfo.hasNextPage || pageInfo.endCursor === null) {
        const notes = [...(comments?.nodes ?? []), ...(reviews?.nodes ?? [])];
        const byBots = notes.filter((note) => note.author?.__typename === "Bot");
        return { threads, botNotes: new Set(byBots.map(({ id }) => id)) };
      }
      after = pageInfo.endCursor;
    }
  };
  const discussion = async (pr: string): Promise<PRDiscussion> => {
    const viewed = await view(pr);
    const read = await gh(["pr", "view", "--json", "comments,reviews", "--", pr]);
    const { comments, reviews } = GhConversationSchema.parse(JSON.parse(read));
    const { threads, botNotes } = await readThreads(viewed);
    const bot = (id: string) => (botNotes.has(id) ? { bot: true as const } : {});
    return {
      threads,
      comments: comments.map((comment) => ({
        ...ghComment(comment, comment.id),
        ...bot(comment.id),
      })),
      reviews: reviews.flatMap(({ id, state, submittedAt, ...review }) => {
        if (submittedAt === null) return [];
        const { url: _, ...comment } = ghComment(
          { ...review, url: "", createdAt: submittedAt },
          id,
        );
        return [{ ...comment, ...bot(id), state }];
      }),
    };
  };
  return {
    name: "github",
    find: (branch) => attempt(() => find(branch)),
    open: (request) => attempt(() => open(request)),
    edit: (pr, change) => attempt(() => edit(pr, change)),
    view: (pr) => attempt(() => view(pr)),
    comment: (pr, body, replyTo) => attempt(() => comment(pr, body, replyTo)),
    discussion: (pr) => attempt(() => discussion(pr)),
    startThread: (pr, thread) => attempt(() => startThread(pr, thread)),
    reply: (pr, commentId, body) => attempt(() => reply(pr, commentId, body)),
    post: (pr, body) => attempt(() => post(pr, body)),
    setResolved: (threadId, resolved) => attempt(() => setResolved(threadId, resolved)),
    checks: (pr) => attempt(() => checks(pr)),
    readCheck: (pr, name) => attempt(() => readCheck(pr, name)),
    watch: (pr) => attempt(() => watch(pr)),
    hasPermission: (pr, login, level) => attempt(() => hasPermission(pr, login, level)),
    status: (pr) => attempt(() => status(pr)),
    merge: (pr, method, head) => attempt(() => merge(pr, method, head)),
  };
};

// ---- Bitbucket Cloud, through its REST API

const BITBUCKET_API = "https://api.bitbucket.org/2.0";
const BITBUCKET_REMOTE =
  /^(?:git@bitbucket\.org:|ssh:\/\/git@bitbucket\.org\/|https:\/\/(?:[^@/]+@)?bitbucket\.org\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/;
const BITBUCKET_PR_URL =
  /^https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)(?:[/?#].*)?$/;
const BITBUCKET_COMMENT_LINK =
  /^https:\/\/bitbucket\.org\/([^/]+)\/([^/]+)\/pull-requests\/(\d+)[^#]*#comment-(\d+)$/;
const FORK_HEAD = "0".repeat(40);
const BB_STATES = {
  OPEN: "open",
  MERGED: "merged",
  DECLINED: "closed",
  SUPERSEDED: "closed",
} as const;

export type BitbucketRepo = Readonly<{ workspace: string; slug: string }>;

// origin's URL in any form Bitbucket hands out: ssh, ssh://, or https with or without a user.
export const parseBitbucketRemote = (url: string): BitbucketRepo | null => {
  const [, workspace, slug] = BITBUCKET_REMOTE.exec(url.trim()) ?? [];
  return workspace === undefined || slug === undefined ? null : { workspace, slug };
};

const NOT_BITBUCKET =
  "The project is set to Bitbucket (gitHost: bitbucket), but its git remote origin points somewhere else; fix gitHost in the project config or the remote";

export const missingBitbucketAuth = (home: string): string =>
  `Bitbucket isn't connected for this project; add BITBUCKET_EMAIL and BITBUCKET_API_TOKEN to ${homeEnvPath(home)} or the project's .env`;

// What a person sees for each refusal: it names Bitbucket, what is wrong and where to fix it,
// and never the token.
export const bitbucketStatusError = (status: number, detail: string, home: string): string => {
  const where = homeEnvPath(home);
  if (status === 401) {
    return `Bitbucket rejected the token; it may be expired or missing access to repositories and pull requests; create a new one and update BITBUCKET_API_TOKEN in ${where}`;
  }
  if (status === 403) {
    return `Bitbucket refused the request: the token lacks a scope it needs (repositories and pull requests, read and write); create a new one and update BITBUCKET_API_TOKEN in ${where}`;
  }
  if (status === 429 || status >= 500) {
    return `Bitbucket didn't answer (HTTP ${status}); the step can be retried`;
  }
  return `Bitbucket refused the request (HTTP ${status}): ${detail}`;
};

// The home .env first, so one setup per person serves every project; the project's .env second.
export const readBitbucketAuth = async (cwd: string, home: string): Promise<string | null> => {
  const homeEnv = readHomeEnv(home);
  const read = async (key: string): Promise<string | undefined> =>
    homeEnv[key] || (await readProjectEnv(cwd, key));
  const email = await read("BITBUCKET_EMAIL");
  const token = await read("BITBUCKET_API_TOKEN");
  if (!email || !token) return null;
  return `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
};

type Bitbucket = Readonly<{ auth: string; fetch: Fetch; home: string }>;
// orNull: a 404 answers null instead of failing, for a lookup whose "no" is a 404
type CallInit = Readonly<{ method?: "GET" | "POST" | "PUT"; body?: unknown; orNull?: boolean }>;

const BitbucketErrorSchema = z.looseObject({ error: z.looseObject({ message: z.string() }) });

const parseText = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// A refusal from Bitbucket, with the status a caller may treat as a soft failure.
class BitbucketStatusFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// path is under /2.0; the reply's JSON, or null for an empty body.
export const callBitbucket = async (
  bitbucket: Bitbucket,
  path: string,
  { method = "GET", body, orNull = false }: CallInit = {},
): Promise<unknown> => {
  const response = await bitbucket
    .fetch(`${BITBUCKET_API}${path}`, {
      method,
      headers: {
        Authorization: bitbucket.auth,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
    })
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Bitbucket didn't answer (${reason}); the step can be retried`);
    });
  const text = await response.text();
  if (response.ok) return text === "" ? null : JSON.parse(text);
  if (response.status === 404 && orNull) return null;
  const refusal = BitbucketErrorSchema.safeParse(parseText(text));
  const detail = refusal.success ? refusal.data.error.message : path;
  throw new BitbucketStatusFailure(
    response.status,
    bitbucketStatusError(response.status, detail, bitbucket.home),
  );
};

const BbPullRequestSchema = z.looseObject({
  id: z.number().int(),
  title: z.string(),
  description: z.string().nullish(),
  state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
  draft: z.boolean().optional(),
  source: z.looseObject({
    branch: z.looseObject({ name: z.string() }),
    commit: z.looseObject({ hash: z.string() }),
    repository: z.looseObject({ full_name: z.string() }),
  }),
  destination: z.looseObject({
    branch: z.looseObject({ name: z.string() }),
    repository: z.looseObject({ full_name: z.string() }),
  }),
  links: z.looseObject({ html: z.looseObject({ href: z.string() }) }),
});
const PagedSchema = z.looseObject({ values: z.array(z.unknown()), next: z.string().optional() });
const CommitSchema = z.looseObject({ hash: z.string().regex(/^[0-9a-f]{40}$/) });
const CommentLinkSchema = z.looseObject({
  links: z.looseObject({ html: z.looseObject({ href: z.string() }) }),
});
const BbCommentSchema = CommentLinkSchema.extend({
  id: z.number().int(),
  content: z.looseObject({ raw: z.string() }),
  created_on: z.string(),
  user: z
    .looseObject({ uuid: z.string(), display_name: z.string(), nickname: z.string().optional() })
    .nullish(),
  deleted: z.boolean().optional(),
  parent: z.looseObject({ id: z.number().int() }).optional(),
  inline: z
    .looseObject({
      path: z.string(),
      to: z.number().int().nullish(),
      from: z.number().int().nullish(),
      outdated: z.boolean().optional(),
    })
    .optional(),
  resolution: z.unknown().nullish(),
});
type BbComment = z.infer<typeof BbCommentSchema>;

const notOnBitbucket = async <T>(): Promise<Result<T>> => ({
  ok: false,
  error: "not supported on Bitbucket: yok posts from the PR tab to GitHub only",
});

const bitbucketPullRequests = (repo: BitbucketRepo, bitbucket: Bitbucket): IPullRequests => {
  const base = `/repositories/${repo.workspace}/${repo.slug}`;
  const call = (path: string, init?: CallInit): Promise<unknown> =>
    callBitbucket(bitbucket, `${base}${path}`, init);
  const numberOf = (pr: string): number => {
    if (/^\d+$/.test(pr)) return Number(pr);
    const [, workspace, slug, number] = BITBUCKET_PR_URL.exec(pr) ?? [];
    if (number === undefined) throw new Error(`not a Bitbucket pull request number or URL: ${pr}`);
    if (workspace !== repo.workspace || slug !== repo.slug) {
      throw new Error(
        `pull request ${pr} is not in ${repo.workspace}/${repo.slug}, the repo origin points at`,
      );
    }
    return Number(number);
  };
  // Bitbucket names a pull request's head by a short hash; yok compares full ones.
  const fromBitbucket = async (value: unknown): Promise<PullRequest> => {
    const pr = BbPullRequestSchema.parse(value);
    const fromFork = pr.source.repository.full_name !== pr.destination.repository.full_name;
    // A fork's commit may not be in this repo; every step refuses a fork before using its head.
    const head = fromFork
      ? FORK_HEAD
      : CommitSchema.parse(await call(`/commit/${pr.source.commit.hash}`)).hash;
    return PullRequestSchema.parse({
      repo: pr.destination.repository.full_name,
      number: pr.id,
      url: pr.links.html.href,
      state: BB_STATES[pr.state],
      title: pr.title,
      body: pr.description ?? "",
      branch: pr.source.branch.name,
      base: pr.destination.branch.name,
      head,
      draft: pr.draft ?? false,
      fromFork,
    });
  };
  // Every page: next is a full URL that must stay inside this repo's API path, dot segments included.
  const pathUnderRepo = (next: string): string => {
    const prefix = `${BITBUCKET_API}${base}`;
    const rest = next.slice(prefix.length);
    const segments = rest.split("?")[0]?.split("/") ?? [];
    const inside =
      next.startsWith(prefix) &&
      /^[/?]/.test(rest) &&
      !segments.some((segment) => /^(\.|%2e){1,2}$/i.test(segment));
    if (!inside) {
      throw new Error(`Bitbucket gave a next page outside ${repo.workspace}/${repo.slug}`);
    }
    return rest;
  };
  const listAll = async (path: string): Promise<readonly unknown[]> => {
    const values: unknown[] = [];
    for (let next: string | undefined = path; next !== undefined; ) {
      const page = PagedSchema.parse(await call(next));
      values.push(...page.values);
      next = page.next === undefined ? undefined : pathUnderRepo(page.next);
    }
    return values;
  };
  const view = async (pr: string): Promise<PullRequest> =>
    fromBitbucket(await call(`/pullrequests/${numberOf(pr)}`));
  // The query names the branch only; forks are dropped here, so no field filter can be rejected.
  const find = async (branch: string): Promise<PullRequest | null> => {
    const name = branch.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const query = `source.branch.name="${name}" AND state="OPEN"`;
    const listed = await listAll(`/pullrequests?pagelen=50&q=${encodeURIComponent(query)}`);
    const own = listed
      .map((value) => BbPullRequestSchema.parse(value))
      .filter((pr) => pr.source.repository.full_name === pr.destination.repository.full_name);
    const first = own[0];
    return first === undefined ? null : fromBitbucket(first);
  };
  // Bitbucket changes only the fields a PUT names.
  const edit = async (pr: string, { title, body }: PrEdit): Promise<PullRequest> => {
    if ((await view(pr)).fromFork) throw new Error(forkError(pr));
    const change = {
      ...(title === undefined ? {} : { title }),
      ...(body === undefined ? {} : { description: body }),
    };
    return fromBitbucket(
      await call(`/pullrequests/${numberOf(pr)}`, { method: "PUT", body: change }),
    );
  };
  const open = async (request: OpenRequest): Promise<Opened> => {
    const existing = await find(request.branch);
    if (existing !== null) {
      checkSameBase(existing, request.base);
      return { action: "updated", pr: await edit(String(existing.number), request) };
    }
    const created = await call("/pullrequests", {
      method: "POST",
      body: {
        title: request.title,
        description: request.body,
        source: { branch: { name: request.branch } },
        destination: { branch: { name: request.base } },
        draft: request.draft,
      },
    });
    return { action: "created", pr: await fromBitbucket(created) };
  };
  // A reply goes inside the thread only when the link is a comment of this same pull request.
  const parentOf = (number: number, replyTo: string): Readonly<{ parent?: { id: number } }> => {
    const [, workspace, slug, pr, id] = BITBUCKET_COMMENT_LINK.exec(replyTo) ?? [];
    const same = workspace === repo.workspace && slug === repo.slug && Number(pr) === number;
    return same && id !== undefined ? { parent: { id: Number(id) } } : {};
  };
  const comment = async (pr: string, body: string, replyTo = ""): Promise<string> => {
    const number = numberOf(pr);
    const posted = await call(`/pullrequests/${number}/comments`, {
      method: "POST",
      body: {
        content: { raw: `${YOK_PREFIX}${body}` },
        ...parentOf(number, replyTo),
      },
    });
    return CommentLinkSchema.parse(posted).links.html.href;
  };
  // An inline comment with no parent opens a thread and its replies join it; the rest is
  // conversation. A deleted comment stays in byId, since its replies still point at it.
  const discussion = async (pr: string): Promise<PRDiscussion> => {
    const listed = await listAll(`/pullrequests/${numberOf(pr)}/comments?pagelen=100`);
    const all = listed.map((value) => BbCommentSchema.parse(value));
    const byId = new Map(all.map((comment) => [comment.id, comment]));
    const rootOf = (comment: BbComment): BbComment => {
      const parent = comment.parent === undefined ? undefined : byId.get(comment.parent.id);
      return parent === undefined ? comment : rootOf(parent);
    };
    // Asking about one author at a time works with a plain member's token; listing members needs admin.
    const members = new Map<string, Promise<boolean>>();
    // A lookup Bitbucket cannot answer now (rate limit, outage) leaves the author untrusted; a
    // rejected token fails the discussion, and nobody is ever trusted on a guess.
    const lookUp = async (path: string): Promise<boolean> => {
      try {
        return (await callBitbucket(bitbucket, path, { orNull: true })) !== null;
      } catch (error) {
        const unanswered =
          error instanceof BitbucketStatusFailure && (error.status === 429 || error.status >= 500);
        if (unanswered) return false;
        throw error;
      }
    };
    const isMember = (uuid: string): Promise<boolean> => {
      const path = `/workspaces/${repo.workspace}/members/${encodeURIComponent(uuid)}`;
      const known = members.get(uuid) ?? lookUp(path);
      members.set(uuid, known);
      return known;
    };
    const toComment = async (comment: BbComment): Promise<PRComment> => ({
      id: String(comment.id),
      author: comment.user?.nickname ?? comment.user?.display_name ?? "ghost",
      trusted: comment.user == null ? false : await isMember(comment.user.uuid),
      byYok: comment.content.raw.startsWith(YOK_PREFIX),
      body: comment.content.raw,
      url: comment.links.html.href,
      createdAt: comment.created_on,
    });
    const live = [...all].sort((a, b) => a.id - b.id).filter((comment) => comment.deleted !== true);
    const roots = all.filter(
      (comment) => comment.parent === undefined && comment.inline !== undefined,
    );
    // Bitbucket gives no commit, hunk or line range: the PR tab, which reads them, is GitHub only.
    const threads = await Promise.all(
      roots.map(async (root): Promise<PRThread> => {
        const line = root.inline?.to ?? root.inline?.from ?? null;
        return {
          id: String(root.id),
          path: root.inline?.path ?? "",
          line,
          startLine: null,
          originalLine: line,
          side: "new",
          onFile: false,
          originalCommit: "",
          diffHunk: "",
          outdated: root.inline?.outdated === true,
          resolved: root.resolution != null,
          comments: await Promise.all(live.filter((c) => rootOf(c).id === root.id).map(toComment)),
        };
      }),
    );
    const comments = await Promise.all(
      live.filter((comment) => rootOf(comment).inline === undefined).map(toComment),
    );
    return { threads, comments, reviews: [] };
  };
  return {
    name: "bitbucket",
    find: (branch) => attempt(() => find(branch)),
    open: (request) => attempt(() => open(request)),
    edit: (pr, change) => attempt(() => edit(pr, change)),
    view: (pr) => attempt(() => view(pr)),
    comment: (pr, body, replyTo) => attempt(() => comment(pr, body, replyTo)),
    discussion: (pr) => attempt(() => discussion(pr)),
    startThread: notOnBitbucket,
    reply: notOnBitbucket,
    post: notOnBitbucket,
    setResolved: notOnBitbucket,
    checks: notOnBitbucket,
    readCheck: notOnBitbucket,
    watch: notOnBitbucket,
    hasPermission: notOnBitbucket,
    status: notOnBitbucket,
    merge: notOnBitbucket,
  };
};

// ---- the entry

// On Bitbucket, origin's URL names the repo and the .env files hold the token.
const bitbucketSetup = async (
  cwd: string,
  deps: GitHostDeps,
): Promise<Readonly<{ repo: BitbucketRepo; bitbucket: Bitbucket }>> => {
  const exec = deps.exec ?? defaultExec();
  // no origin at all reads the same as one off Bitbucket
  const origin = await runCommand(exec, cwd, "git", ["remote", "get-url", "origin"]).catch(
    () => "",
  );
  const repo = parseBitbucketRemote(origin);
  if (repo === null) throw new Error(NOT_BITBUCKET);
  return { repo, bitbucket: await bitbucketAccess(cwd, deps) };
};

const bitbucketAccess = async (cwd: string, deps: GitHostDeps): Promise<Bitbucket> => {
  const home = deps.home ?? yokHome();
  const auth = await readBitbucketAuth(cwd, home);
  if (auth === null) throw new Error(missingBitbucketAuth(home));
  return { auth, fetch: deps.fetch ?? fetch, home };
};

// Inside a run ($YOK_RUN_ID) the config the run started with, else the checkout's.
const hostConfig = async (cwd: string, deps: GitHostDeps): Promise<Config> => {
  const storage = deps.storage === undefined ? {} : { storage: deps.storage };
  const run = unwrap(await pickRun({ ...storage, cwd }));
  if (run !== undefined) return unwrap(await loadRunConfig(run, deps.storage)).config;
  const folder = await findConfigRoot(cwd);
  return unwrap(await loadConfigOrDefault(folder.ok ? folder.value : cwd));
};

// The config's gitHost picks the host; the pull requests are origin's repo's.
export const openGitHost = (cwd: string, deps: GitHostDeps = {}): Promise<Result<IPullRequests>> =>
  attempt(async () => {
    const config = await hostConfig(cwd, deps);
    if (config.gitHost === "github") return githubPullRequests(cwd, deps.exec ?? defaultExec());
    const { repo, bitbucket } = await bitbucketSetup(cwd, deps);
    return bitbucketPullRequests(repo, bitbucket);
  });

// A host for the repo a pull request link names, from any folder, a checkout of it or not.
export const openGitHostForUrl = (
  url: string,
  cwd: string,
  deps: GitHostDeps = {},
): Promise<Result<IPullRequests>> =>
  attempt(async () => {
    const config = await hostConfig(cwd, deps);
    if (config.gitHost === "github") return githubPullRequests(cwd, deps.exec ?? defaultExec());
    const [, workspace, slug] = BITBUCKET_PR_URL.exec(url) ?? [];
    if (workspace === undefined || slug === undefined) {
      throw new Error(`not a Bitbucket pull request URL: ${url}`);
    }
    return bitbucketPullRequests({ workspace, slug }, await bitbucketAccess(cwd, deps));
  });

// Atlassian removed username; a 200 is the acceptance, the name only decorates it.
const UserSchema = z.looseObject({
  nickname: z.string().nullish(),
  display_name: z.string().nullish(),
});

// The doctor's question: does this checkout reach Bitbucket, and as whom.
export const bitbucketAccount = (cwd: string, deps: GitHostDeps = {}): Promise<Result<string>> =>
  attempt(async () => {
    const { bitbucket } = await bitbucketSetup(cwd, deps);
    const user = UserSchema.parse(await callBitbucket(bitbucket, "/user"));
    return user.nickname ?? user.display_name ?? "your account";
  });

const HOST_SITES = { github: "github.com", bitbucket: "bitbucket.org" } as const;

// GitHub keeps answering a renamed or moved repo's old name; its API gives the current one.
const githubRepoName = async (exec: Exec, cwd: string, repo: string): Promise<string> =>
  (await runCommand(exec, cwd, "gh", ["api", `repos/${repo}`, "--jq", ".full_name"])).trim();

// Throws unless an origin on GitHub or Bitbucket is the pull request's own repo on the project's
// host; any other remote is taken as it is.
const checkOrigin = async (
  host: IPullRequests,
  viewed: PullRequest,
  pr: string,
  cwd: string,
  exec: Exec,
): Promise<void> => {
  const url = (await runCommand(exec, cwd, "git", ["config", "--get", "remote.origin.url"])).trim();
  const [, site, originRepo] = HOSTED_REMOTE.exec(url) ?? [];
  if (site === undefined || originRepo === undefined) return;
  const expected = HOST_SITES[host.name];
  if (site.toLowerCase() !== expected) {
    throw new Error(
      `the project is set to ${host.name} (gitHost), but git remote origin is on ${site}; fix gitHost in the project config or the remote`,
    );
  }
  const same = (name: string): boolean => name.toLowerCase() === viewed.repo.toLowerCase();
  if (same(originRepo)) return;
  const renamed =
    host.name === "github" ? await githubRepoName(exec, cwd, originRepo).catch(() => "") : "";
  if (same(renamed)) return;
  throw new Error(
    `pull request ${pr} is in ${viewed.repo}, but git remote origin is ${originRepo}; run yok in a checkout of ${viewed.repo}`,
  );
};

// The pull request with origin's copies of its base and head branches fetched.
const fetchPullRequest = async (
  host: IPullRequests,
  cwd: string,
  pr: string,
  exec: Exec,
): Promise<PullRequest> => {
  const viewed = unwrap(await host.view(pr));
  if (viewed.fromFork) throw new Error(forkError(pr));
  await checkOrigin(host, viewed, pr, cwd, exec);
  await runCommand(exec, cwd, "git", ["fetch", "origin", "--", viewed.base, viewed.branch]);
  return viewed;
};

// The pull request's change against its merge base, from origin, the same on both hosts.
export const diffPullRequest = (
  host: IPullRequests,
  cwd: string,
  pr: string,
  exec: Exec = defaultExec(),
): Promise<Result<string>> =>
  attempt(async () => {
    const { base, head } = await fetchPullRequest(host, cwd, pr, exec);
    return runCommand(exec, cwd, "git", ["diff", `origin/${base}...${head}`]);
  });

// git merge-tree exits 1 when the merge would conflict and 0 when it is clean; it needs git 2.38+,
// and older git's 129 is a failure, not "no conflict".
export const pullRequestConflicts = (
  host: IPullRequests,
  cwd: string,
  pr: string,
  exec: Exec = defaultExec(),
): Promise<Result<boolean>> =>
  attempt(async () => {
    const { base, head } = await fetchPullRequest(host, cwd, pr, exec);
    const args = [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      `origin/${base}`,
      head,
    ];
    return (await exitCodeOf(exec, cwd, "git", args, [0, 1])) === 1;
  });

// A blank line first, so the quote does not run on from YOK_PREFIX. No @, so it tags nobody.
const quoteFirstLine = (body: string): string => {
  const line = body.split("\n").find((text) => text.trim() !== "") ?? "";
  return `\n\n> ${line.trim().replaceAll("@", "")}\n\n`;
};

// Answers a comment or a review where it was made: in its thread, or, having none, in a new comment
// that quotes it. The thread is named by its first comment, the only one GitHub takes replies to.
export const answerComment = (
  host: IPullRequests,
  pr: string,
  commentId: string,
  body: string,
): Promise<Result<string>> =>
  attempt(async () => {
    const { threads, comments, reviews } = unwrap(await host.discussion(pr));
    const thread = threads.find((one) => one.comments.some(({ id }) => id === commentId));
    if (thread !== undefined) {
      return unwrap(await host.comment(pr, body, thread.comments[0]?.url));
    }
    const asked = [...comments, ...reviews].find(({ id }) => id === commentId);
    if (asked === undefined) throw new Error(`pull request ${pr} has no comment ${commentId}`);
    return unwrap(await host.comment(pr, `${quoteFirstLine(asked.body)}${body}`));
  });

// Switches cwd to the pull request's branch, tracking origin's, as gh pr checkout did.
export const checkoutPullRequest = (
  host: IPullRequests,
  cwd: string,
  pr: string,
  exec: Exec = defaultExec(),
): Promise<Result<PullRequest>> =>
  attempt(async () => {
    const fetched = await fetchPullRequest(host, cwd, pr, exec);
    const { branch } = fetched;
    const git = (args: readonly string[]): Promise<string> => runCommand(exec, cwd, "git", args);
    const known = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
    if ((await exitCodeOf(exec, cwd, "git", known, [0, 1])) === 1) {
      await git(["switch", "-c", branch, "--track", `origin/${branch}`]);
      return fetched;
    }
    // A local branch ahead of origin's holds commits the pull request lacks; the run would push them.
    const behind = ["merge-base", "--is-ancestor", `refs/heads/${branch}`, `origin/${branch}`];
    if ((await exitCodeOf(exec, cwd, "git", behind, [0, 1])) === 1) {
      throw new Error(
        `local branch ${branch} has commits that are not on pull request ${pr}; push them or remove them, then check out again`,
      );
    }
    await git(["switch", branch]);
    await git(["merge", "--ff-only", `origin/${branch}`]);
    await git(["branch", "--set-upstream-to", `origin/${branch}`]);
    return fetched;
  });

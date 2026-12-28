import { realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import {
  colorFile,
  DOC_STYLES,
  isInsideDir,
  renderMarkdown,
  repoFiles,
  resolveRepoPath,
  type WorkflowAgent,
} from "@yok/core";
import type {
  ArtifactRow,
  EmitInput,
  Exec,
  IAgentProvider,
  ILogger,
  IStorage,
  ITerminalHost,
  NodeRun,
  Repository,
  Result,
  State,
  WorkflowRun,
} from "@yok/sdk";
import {
  createGit,
  emitRunEvent,
  NonEmptyStringSchema,
  pullRequestRepo,
  readPolicies,
  remoteRepo,
  runDirOf,
} from "@yok/sdk";
import {
  type Comment,
  type CommentAuthor,
  type CommentDraft,
  CommentDraftSchema,
  type CommentPlace,
  commentRepliedEvent,
  commentResolvedEvent,
  commentsAddedEvent,
  type ISessionStore,
  listApprovals,
  PullRequestRepoSchema,
  type SessionDetail,
  type StoredDraft,
  workflowSessions,
} from "@yok/sdk/internal";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import * as z from "zod";
// @ts-expect-error Bun's text import yields the file's source; TypeScript types the module instead.
import ANCHOR_SOURCE from "./anchor.ts" with { type: "text" };
import type { Vars } from "./api.ts";
import AUTOMATIONS_HTML from "./automations.html" with { type: "text" };
import { findAfterRunRefusal } from "./chat.ts";
import {
  hasRunEnded,
  isAgentAlive,
  lastDelivery,
  readStateOrNull,
  scheduleDelivery,
} from "./delivery.ts";
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import COMMENT_CARD_JS from "./generated/comment-card.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import PR_PAGE_JS from "./generated/pr-page.js" with { type: "text" };
import HOME_HTML from "./home.html" with { type: "text" };
import {
  foldRounds,
  listRunSummaries,
  listSteps,
  type RoundsByLoop,
  type RunFiles,
  readRunFiles,
  type Step,
  summarizeRun,
  type UsersById,
  usersById,
} from "./overview.ts";
import { renderPage } from "./page-frame.ts";
// @ts-expect-error Bun's text import yields the file's source; TypeScript types the module instead.
import SHARED_SOURCE from "./page-shared.ts" with { type: "text" };
import { publicOrigin } from "./protocol.ts";
import RUNS_HTML from "./runs.html" with { type: "text" };
import VIEWER_HTML from "./viewer.html" with { type: "text" };

// The document styles live in core, shared with the plan page; the viewer page carries a slot for them.
const VIEWER_PAGE = (VIEWER_HTML as unknown as string).replace("/* {{DOC_STYLES}} */", DOC_STYLES);
const RUNS_PAGE = RUNS_HTML as unknown as string;
const HOME_PAGE = HOME_HTML as unknown as string;
const AUTOMATIONS_PAGE = AUTOMATIONS_HTML as unknown as string;

const transpiler = new Bun.Transpiler({ loader: "ts" });
const ANCHOR_JS = transpiler.transformSync(ANCHOR_SOURCE as string);
const SHARED_JS = transpiler.transformSync(SHARED_SOURCE as string);

type EditorTarget = Readonly<{ file: string; line: number | null }>;

export type ViewerDeps = Readonly<{
  openInEditor: (target: EditorTarget) => Result<null>;
  storage: IStorage;
  log: ILogger;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  host: ITerminalHost;
  // the yok home the env and shim of a finished run's question call name
  home: string;
  // every caller must sign in, so the menu lists Settings
  gated: boolean;
  now: () => Date;
  // the agent session logs (sessions.db), whose text the Sessions tab shows rendered
  sessions: ISessionStore;
  // Aborted when the server stops, so the live streams end instead of holding it open.
  stopping: AbortSignal;
  // How long the live streams wait between looks at a run, in ms; POLL_MS when left out.
  pollMs?: number;
}>;
export type FileType = "md" | "html" | "image" | "video" | "text" | "binary";
export type ArtifactEntry = Readonly<{
  path: string;
  type: FileType;
  draft: boolean;
  awaitingApproval: boolean;
  autoApproved: boolean;
}>;
export type ViewedRun =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "starting"; run: WorkflowRun }>
  | Readonly<{ kind: "ready"; run: WorkflowRun; runDir: string }>;

const EXTENSIONS: Readonly<Record<Exclude<FileType, "binary">, readonly string[]>> = {
  md: [".md", ".markdown"],
  html: [".html", ".htm"],
  image: [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"],
  video: [".mp4", ".webm"],
  text: [
    ".json",
    ".jsonl",
    ".log",
    ".txt",
    ".yaml",
    ".yml",
    ".ts",
    ".js",
    ".css",
    ".csv",
    ".toml",
    ".sh",
  ],
};

export const fileType = (path: string): FileType => {
  const lower = path.toLowerCase();
  const match = Object.entries(EXTENSIONS).find(([, extensions]) =>
    extensions.some((extension) => lower.endsWith(extension)),
  );
  return (match?.[0] as FileType | undefined) ?? "binary";
};

export const resolveArtifactPath = (runDir: string, relPath: string): string | null => {
  const root = join(resolve(runDir), "artifacts");
  const resolved = resolve(runDir, relPath);
  if (resolved === root || !isInsideDir(root, resolved)) return null;
  // A symlink under artifacts/ can point anywhere, so its real path must stay inside too. A file
  // that does not exist yet has no real path; the route's own existence check answers for it.
  try {
    return isInsideDir(realpathSync(root), realpathSync(resolved)) ? resolved : null;
  } catch {
    return resolved;
  }
};

const GOTO_EDITORS = new Set(["code", "code-insiders", "cursor", "codium", "windsurf", "positron"]);
const COLON_EDITORS = new Set(["zed", "subl", "sublime_text"]);
const LINE_FLAG_EDITORS = new Set(["idea", "webstorm", "pycharm", "goland", "rider", "clion"]);
const TERMINAL_EDITORS = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "pico",
  "emacs",
  "micro",
  "hx",
  "kak",
]);
const WAIT_FLAGS = new Set(["--wait", "-w"]);

export const editorCommand = ({
  editor,
  file,
  line,
}: Readonly<{ editor: string } & EditorTarget>): readonly string[] | null => {
  const [bin = "", ...args] = editor.trim().split(/\s+/);
  const name = basename(bin);
  if (TERMINAL_EDITORS.has(name)) return null;
  const flags = args.filter((arg) => !WAIT_FLAGS.has(arg));
  if (line === null) return [bin, ...flags, file];
  if (GOTO_EDITORS.has(name)) return [bin, ...flags, "-g", `${file}:${line}`];
  if (COLON_EDITORS.has(name)) return [bin, ...flags, `${file}:${line}`];
  if (LINE_FLAG_EDITORS.has(name)) return [bin, ...flags, "--line", String(line), file];
  return [bin, ...args, file];
};

// The server has no terminal to show, so an editor that needs one cannot be opened from the page.
export const openInEditor = ({
  env,
  file,
  line,
}: Readonly<
  { env: Readonly<Record<string, string | undefined>> } & EditorTarget
>): Result<null> => {
  const editor = env.VISUAL || env.EDITOR;
  if (!editor)
    return { ok: false, error: "no editor: set VISUAL or EDITOR where the yok server starts" };
  const command = editorCommand({ editor, file, line });
  if (command === null) {
    return {
      ok: false,
      error: `${editor} runs in a terminal: set VISUAL to an editor with a window, such as zed or code`,
    };
  }
  Bun.spawn([...command], { stdio: ["ignore", "ignore", "ignore"] }).unref();
  return { ok: true, value: null };
};

const flattenNodeRuns = (nodeRuns: Readonly<Record<string, NodeRun>>): readonly NodeRun[] =>
  Object.values(nodeRuns).flatMap((run) => [run, ...flattenNodeRuns(run.nodes ?? {})]);

const findAwaitedFiles = (state: State | null): readonly string[] =>
  state === null ? [] : listApprovals(state).map((approval) => approval.details.file);

const walk = async (dir: string): Promise<readonly string[]> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map(async (entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    ),
  );
  return nested.flat();
};

const byListOrder = (a: string, b: string): number => {
  const aNested = a.includes("/");
  const bNested = b.includes("/");
  if (aNested !== bNested) return aNested ? 1 : -1;
  return a < b ? -1 : a > b ? 1 : 0;
};

// The engine writes its own state file and its temp copies beside the artifacts.
const ENGINE_FILES = /^(state\.json|\.state\..*\.tmp)$/;

export const listArtifacts = async (
  runDir: string,
  state: State | null,
): Promise<readonly ArtifactEntry[]> => {
  const artifactsDir = join(runDir, "artifacts");
  const delivered = new Set(
    flattenNodeRuns(state?.nodeRuns ?? {}).flatMap((run) =>
      run.artifacts.flatMap((a) => ("path" in a ? [a.path] : [])),
    ),
  );
  const awaited = new Set(findAwaitedFiles(state));
  const autoApproved = new Set(state?.autoApproved ?? []);
  const inside = (await walk(artifactsDir)).filter(
    (file) => resolveArtifactPath(runDir, relative(runDir, file).split(sep).join("/")) !== null,
  );
  return inside
    .map((file) => relative(artifactsDir, file).split(sep).join("/"))
    .filter((rel) => !ENGINE_FILES.test(rel))
    .sort(byListOrder)
    .map((rel) => {
      const path = `artifacts/${rel}`;
      return {
        path,
        type: fileType(path),
        draft: !delivered.has(path),
        awaitingApproval: awaited.has(path),
        autoApproved: autoApproved.has(path),
      };
    });
};

export const findViewedRun = async (storage: IStorage, runId: string): Promise<ViewedRun> => {
  const run = await storage.runs.findRun(runId);
  if (run === undefined) return { kind: "missing" };
  if (run.name === null) return { kind: "starting", run };
  return { kind: "ready", run, runDir: runDirOf(run.cwd, run.name) };
};

// A page another site serves to this machine's browser can reach the port, directly or through
// DNS rebinding; either way its Host or its Origin is not one of these.
export const hostGuard =
  (port: number, domain: string): MiddlewareHandler =>
  async (c, next) => {
    const hosts = [...new Set([`localhost:${port}`, `127.0.0.1:${port}`, domain])];
    const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`, publicOrigin(domain)];
    const host = c.req.header("host") ?? "";
    const origin = c.req.header("origin");
    if (!hosts.includes(host)) {
      return c.text(`forbidden: Host ${host} is not one of ${hosts.join(", ")}`, 403);
    }
    if (origin !== undefined && !origins.includes(origin)) {
      return c.text(`forbidden: Origin ${origin}`, 403);
    }
    await next();
  };

const notFound = (c: Context) => c.text("not found", 404);

const isFile = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );

const contentType = (path: string): string =>
  fileType(path) === "html" ? "text/html; charset=utf-8" : Bun.file(path).type;

export type ReadyRun = Extract<ViewedRun, { kind: "ready" }>;

// a session entry's content when it is text, the only kind the Sessions tab renders as markdown
const TextContentSchema = z.object({ type: z.literal("text"), value: z.string() });
// How a Claude Code subagent ends: the call that hands its report to the agent that started it.
const HandbackSchema = z.object({
  name: z.literal("SubagentHandback"),
  input: z.object({ message: z.string() }),
});

const readMarkdown = (entry: SessionDetail["entries"][number]): string | null => {
  if (entry.msgType === "message") {
    return TextContentSchema.safeParse(entry.content).data?.value ?? null;
  }
  if (entry.msgType !== "toolCall") return null;
  return HandbackSchema.safeParse(entry.details).data?.input.message ?? null;
};

// a message's rendered HTML, with a hash of the text it was rendered from: a hash, not the text,
// so the cache holds only the HTML
type RenderedText = Readonly<{ textHash: ReturnType<typeof Bun.hash>; html: string }>;
type HtmlCacheLimit = Readonly<{ count: number; chars: number }>;
// The cache is shared by every viewer and holds at most 50,000 messages and 16M characters of
// HTML (16-32 MB); past either, the least recently used messages go first.
const SESSION_HTML_LIMIT: HtmlCacheLimit = { count: 50_000, chars: 16 * 1024 * 1024 };
const sessionHtml = new Map<string, RenderedText>();

// A Map iterates in insertion order, so moving a hit to the end makes the first keys the least
// recently used.
const cachedRender = (cache: Map<string, RenderedText>, id: string, text: string): string => {
  const textHash = Bun.hash(text);
  const hit = cache.get(id);
  cache.delete(id);
  const html = hit?.textHash === textHash ? hit.html : renderMarkdown(text);
  cache.set(id, { textHash, html });
  return html;
};

const evictOldest = (cache: Map<string, RenderedText>, limit: HtmlCacheLimit): void => {
  let chars = [...cache.values()].reduce((sum, entry) => sum + entry.html.length, 0);
  for (const [id, entry] of cache) {
    if (cache.size <= limit.count && chars <= limit.chars) return;
    cache.delete(id);
    chars -= entry.html.length;
  }
};

// Every message text in a session log, and every subagent's report, as HTML, by entry id, so the Sessions tab shows the agent's
// and the person's words through the renderer the document pane uses. A message is
// rendered again only after its text changes or the cache drops it, so a live session's refreshes
// render only what arrived since the last one.
export const renderSessionText = (
  entries: SessionDetail["entries"],
  cache: Map<string, RenderedText> = sessionHtml,
  limit: HtmlCacheLimit = SESSION_HTML_LIMIT,
): Record<string, string> => {
  const html = Object.fromEntries(
    entries.flatMap((entry) => {
      const text = readMarkdown(entry);
      return text === null ? [] : [[entry.id, cachedRender(cache, entry.id, text)] as const];
    }),
  );
  // after the whole log, so a log longer than the limit never evicts its own messages mid-render
  evictOldest(cache, limit);
  return html;
};

const fileReply = async (c: Context, page: ReadyRun, entry: ArtifactEntry) => {
  const abs = resolveArtifactPath(page.runDir, entry.path);
  if (abs === null || !(await isFile(abs))) return notFound(c);
  if (entry.type === "md") {
    const folder = `/runs/${page.run.id}/raw/${posix.dirname(entry.path)}/`;
    const html = renderMarkdown(await readFile(abs, "utf8"), repoFiles(page.run.cwd), folder);
    return c.json({ ...entry, html });
  }
  if (entry.type === "text") return c.json({ ...entry, text: await readFile(abs, "utf8") });
  if (entry.type === "html" || entry.type === "image" || entry.type === "video") {
    return c.json({ ...entry, raw: `/runs/${page.run.id}/raw/${entry.path}` });
  }
  return c.json(entry);
};

const INTERACTION_OFF =
  "this run takes no agent comments while it is going: its interaction policy is off";

// Why an agent comment is refused now, or null; a team comment reaches no agent and is never
// refused. While the run goes it waits on the interaction policy; after the run, on whether its
// questions can be asked. The run row keeps the policies the run launched with, so a missing or
// unreadable state cannot open an unattended run; the state covers runs saved before policies.
const findAskRefusal = (page: ReadyRun, state: State | null): string | null => {
  if (hasRunEnded(state)) return findAfterRunRefusal(page.run);
  return readPolicies(page.run.policies ?? state?.policies).interaction ? null : INTERACTION_OFF;
};

// The signed-in person, on a server with sign-in, and whether the run was going as they wrote.
const readAuthor = (c: Context<{ Variables: Vars }>, state: State | null): CommentAuthor => ({
  userId: c.get("caller")?.userId,
  runState: hasRunEnded(state) ? "finished" : "running",
});

const git = createGit();

const isSameRepo = (a: string | null | undefined, b: string): boolean =>
  a?.toLowerCase() === b.toLowerCase();

const rowRepo = (row: ArtifactRow): string | undefined =>
  PullRequestRepoSchema.safeParse(row.metadata).data?.repo ?? pullRequestRepo(row.url ?? "");

// The newest pull-request row of the run's repository KEY: the one in the same repo on the git
// host, else the one its name gives, else the one whose name is that repo. An agent types the
// name, so it may hold either. Runs from before yok stored repo read it from the checkout's origin.
export const findPullRequestRow = async (
  rows: readonly ArtifactRow[],
  key: string,
  repository: Repository | undefined,
  cwd: string,
): Promise<ArtifactRow | undefined> => {
  const prs = rows.filter((row) => row.type === "pull-request");
  if (prs.length === 0) return undefined;
  const repo =
    repository === undefined
      ? undefined
      : (repository.repo ?? remoteRepo((await git.remoteUrl(cwd, "origin")) ?? ""));
  const named = prs.findLast((row) => row.name === key);
  if (repo === undefined) return named;
  return (
    prs.findLast((row) => isSameRepo(rowRepo(row), repo)) ??
    named ??
    prs.findLast((row) => isSameRepo(row.name, repo))
  );
};

export const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

// A run's worktree is often removed once its PR merges. The project's own checkout shares its
// commits, and sits at the place in the project that the worktree had in the workspace.
export const gitFolder = async (
  projectDir: string,
  workspaceDir: string,
  worktreeDir: string,
): Promise<string> =>
  (await isFolder(worktreeDir))
    ? worktreeDir
    : resolve(projectDir, relative(workspaceDir, worktreeDir));

export const runGit = async (
  git: Exec,
  folder: string,
  args: readonly string[],
): Promise<string> => {
  const ran = await git("git", args, folder);
  if (ran.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
  }
  return ran.stdout;
};

// The artifacts row a place names: an artifact's newest row, made when the file has none; the
// pull request's row by its repository key; null for the whole run. Undefined when the place is
// not this run's.
const resolveArtifactId = async (
  deps: ViewerDeps,
  page: ReadyRun,
  place: CommentPlace,
): Promise<string | null | undefined> => {
  if ("run" in place) return null;
  if ("artifact" in place) {
    if (resolveArtifactPath(page.runDir, place.artifact) === null) return undefined;
    return (await deps.storage.artifacts.ensureForPath(page.run.id, place.artifact)).id;
  }
  const [rows, state] = await Promise.all([
    deps.storage.artifacts.list(page.run.id),
    readStateOrNull(deps.storage, page.run.id),
  ]);
  const repository = state?.workspace.repositories[place.pullRequest];
  const folder =
    state === null || repository === undefined
      ? page.run.cwd
      : await gitFolder(page.run.cwd, state.workspace.path, repository.path);
  return (await findPullRequestRow(rows, place.pullRequest, repository, folder))?.id;
};

// Undefined when any draft's place is not this run's; nothing is stored then.
const placeDrafts = async (
  deps: ViewerDeps,
  page: ReadyRun,
  drafts: readonly CommentDraft[],
): Promise<readonly StoredDraft[] | undefined> => {
  const ids = await Promise.all(drafts.map((d) => resolveArtifactId(deps, page, d.place)));
  if (ids.some((id) => id === undefined)) return undefined;
  return drafts.map(({ place: _place, ...draft }, i) => ({ ...draft, artifactId: ids[i] ?? null }));
};

export const requireReadyRun = async (
  c: Context,
  deps: Pick<ViewerDeps, "storage">,
): Promise<ReadyRun | Response> => {
  const page = await findViewedRun(deps.storage, c.req.param("id") ?? "");
  if (page.kind === "missing") return notFound(c);
  if (page.kind === "starting") return c.text("run has no name yet", 409);
  return page;
};

const BatchSchema = z.strictObject({ comments: z.array(CommentDraftSchema).min(1).max(50) });
const FollowUpSchema = z.strictObject({ text: z.string().trim().min(1) });
const ResolveSchema = z.strictObject({ resolved: z.boolean() });
const OpenSchema = z.strictObject({
  path: NonEmptyStringSchema,
  line: z.number().int().positive().optional(),
});

export const logEvent = async (
  deps: ViewerDeps,
  page: ReadyRun,
  event: EmitInput,
): Promise<void> => {
  const { id, cwd } = page.run;
  const logged = await emitRunEvent({ id, cwd, name: basename(page.runDir) }, event, deps.storage);
  if (!logged.ok) deps.log.error({ runId: id, error: logged.error }, "page event not logged");
};

const runQueues = new Map<string, Promise<unknown>>();

// The approve check reads the run's state and the logged event clears the wait; two batches for one
// run running between those steps would both pass, so a run's batches go one at a time.
const inRunQueue = <T>(runId: string, work: () => Promise<T>): Promise<T> => {
  const next = (runQueues.get(runId) ?? Promise.resolve()).then(work);
  const settled = next.catch(() => undefined);
  runQueues.set(runId, settled);
  void settled.then(() => {
    if (runQueues.get(runId) === settled) runQueues.delete(runId);
  });
  return next;
};

const POLL_MS = 1000;

type StagedFile = ArtifactEntry & Readonly<{ stage: string | null }>;
type FilesBody = Readonly<{
  state: "starting" | "ready";
  run: Readonly<{ id: string; name: string | null }>;
  files: readonly StagedFile[];
}>;
// askRefusal: why the run takes no agent comment now, or null; the page shows it on Ask agent
// you: the caller's user id, or null with no sign-in; people: each author's GitHub login, else name
type CommentsBody = Readonly<{
  comments: readonly Comment[];
  delivery: unknown;
  askRefusal: string | null;
  you: string | null;
  people: Readonly<Record<string, string>>;
}>;

const flatSteps = (steps: readonly Step[]): readonly Step[] =>
  steps.flatMap((step) => [step, ...flatSteps(step.children)]);

// A file belongs to the first stage, in workflow order, that delivered it. One that waits for
// approval belongs to the step that asks, and one still being written to the running step. The rest
// come last.
const withStages = (
  files: readonly ArtifactEntry[],
  steps: readonly Step[],
  state: State | null,
): readonly StagedFile[] => {
  const staged = flatSteps(steps).filter((step) => step.stage !== null);
  const order = [...new Set(staged.map((step) => step.stage))];
  const asking = new Map(
    (state?.blockers ?? []).flatMap((blocker) =>
      blocker.reason === "approval" ? [[blocker.details.file, blocker.node] as const] : [],
    ),
  );
  const running = staged.find((step) => step.status === "running")?.stage ?? null;
  const stageOf = ({ path, draft }: ArtifactEntry): string | null => {
    const delivered = staged.find((step) => step.artifacts.includes(path))?.stage;
    const asker = asking.get(path);
    const asked = staged.find((step) => step.path === asker || step.id === asker)?.stage;
    return delivered ?? asked ?? (draft ? running : null);
  };
  const rank = (file: StagedFile): number =>
    file.stage === null ? order.length : order.indexOf(file.stage);
  return files.map((file) => ({ ...file, stage: stageOf(file) })).sort((a, b) => rank(a) - rank(b));
};

const filesBody = async (
  page: Exclude<ViewedRun, { kind: "missing" }>,
  runFiles: RunFiles,
): Promise<FilesBody> => {
  const run = { id: page.run.id, name: page.run.name };
  if (page.kind === "starting") return { state: "starting", run, files: [] };
  const files = await listArtifacts(page.runDir, runFiles.state);
  return {
    state: "ready",
    run,
    files: withStages(files, stepsBody(runFiles).steps, runFiles.state),
  };
};

const stepsBody = (
  { state, workflow }: RunFiles,
  rounds?: RoundsByLoop,
): Readonly<{ steps: readonly Step[] }> => {
  if (state === null) return { steps: [] };
  return { steps: listSteps(workflow?.nodes ?? null, state.nodeRuns, [], rounds) };
};

// A user removed since is left out, and the page shows their words as a teammate's.
const namePeople = (comments: readonly Comment[], users: UsersById): Record<string, string> =>
  Object.fromEntries(
    comments
      .flatMap((c) => [c.userId, ...c.thread.map((entry) => entry.userId)])
      .flatMap((id) => {
        const user = id === undefined ? undefined : users[id];
        return id === undefined || user === undefined ? [] : [[id, user.name] as const];
      }),
  );

const commentsBody = async (
  deps: ViewerDeps,
  page: Exclude<ViewedRun, { kind: "missing" }>,
  you: string | null,
  users: UsersById,
): Promise<CommentsBody> => {
  if (page.kind === "starting") {
    return { comments: [], delivery: null, askRefusal: "run has no name yet", you, people: {} };
  }
  const [comments, state] = await Promise.all([
    deps.storage.comments.list(page.run.id),
    readStateOrNull(deps.storage, page.run.id),
  ]);
  return {
    comments,
    delivery: lastDelivery(page.run.id) ?? null,
    askRefusal: findAskRefusal(page, state),
    you,
    people: namePeople(comments, users),
  };
};

// Every thread entry carries its markdown rendered with HTML off, a person's words as well as the
// agent's, so the comment card draws one kind of body.
const withEntryHtml = (body: CommentsBody) => ({
  ...body,
  comments: body.comments.map((comment) => ({
    ...comment,
    thread: comment.thread.map((m) => ({ ...m, html: renderMarkdown(m.text) })),
  })),
});

export type AgentStatus = Readonly<{
  state: "starting" | "running" | "waiting" | "stopped";
  reason: string | null;
}>;

// agentAlive is null for a run that is still starting, whose pane nobody asks about.
const agentStatus = (runId: string, agentAlive: boolean | null): AgentStatus => {
  if (agentAlive === null) return { state: "starting", reason: null };
  if (!agentAlive) return { state: "stopped", reason: null };
  const last = lastDelivery(runId);
  if (last?.kind === "waiting") return { state: "waiting", reason: last.reason };
  return { state: "running", reason: null };
};

type Stamp = Readonly<{ mtimeMs: number; size: number }>;

const fileStamps = async (
  runDir: string,
  files: readonly ArtifactEntry[],
): Promise<ReadonlyMap<string, Stamp>> => {
  const stamps = await Promise.all(
    files.map(async (file) => {
      const info = await stat(join(runDir, file.path)).catch(() => null);
      return [file.path, { mtimeMs: info?.mtimeMs ?? 0, size: info?.size ?? 0 }] as const;
    }),
  );
  return new Map(stamps);
};

const sameStamp = (a: Stamp | undefined, b: Stamp): boolean =>
  a !== undefined && a.mtimeMs === b.mtimeMs && a.size === b.size;

const sendEvent = (stream: SSEStreamingApi, event: string, data: unknown) =>
  stream.writeSSE({ event, data: JSON.stringify(data) });

// Sends the event only when its JSON differs from the last one sent under that name.
const sendChanged = async (
  stream: SSEStreamingApi,
  sent: Map<string, string>,
  event: string,
  data: unknown,
): Promise<void> => {
  const json = JSON.stringify(data);
  if (sent.get(event) === json) return;
  sent.set(event, json);
  await stream.writeSSE({ event, data: json });
};

const hasPastRounds = (nodeRuns: State["nodeRuns"]): boolean =>
  Object.values(nodeRuns).some(
    (node) => (node.iteration ?? 1) > 1 || hasPastRounds(node.nodes ?? {}),
  );

// The loops' finished rounds; the whole log is read only when there are some. A log that cannot be replayed, such as an old imported run's, costs the
// page its earlier rounds and nothing else.
const readRounds = async (
  { storage, log }: ViewerDeps,
  id: string,
  state: State,
): Promise<RoundsByLoop | undefined> => {
  if (!hasPastRounds(state.nodeRuns)) return undefined;
  const events = await storage.runs.readEvents(id);
  try {
    return foldRounds(events, state);
  } catch (error) {
    log.warn({ err: error, runId: id }, "a run's earlier rounds were not read");
    return undefined;
  }
};

const streamRun = async (
  stream: SSEStreamingApi,
  deps: ViewerDeps,
  id: string,
  you: string | null,
): Promise<void> => {
  const sent = new Map<string, string>();
  // null until the first look at the folder: files already there on connect are not "changed".
  let stamps: ReadonlyMap<string, Stamp> | null = null;
  // the loops' finished rounds as of an event; the log is read again only once it has grown
  let rounds: Readonly<{ seq: number; byLoop: RoundsByLoop | undefined }> = {
    seq: -1,
    byLoop: undefined,
  };
  while (!stream.aborted && !deps.stopping.aborted) {
    const page = await findViewedRun(deps.storage, id);
    if (page.kind === "missing") {
      await stream.sleep(deps.pollMs ?? POLL_MS);
      continue;
    }
    const runFiles = await readRunFiles(deps.storage, page.run);
    const agentAlive = page.kind === "ready" ? await isAgentAlive(page.run, deps.host) : null;
    const files = await filesBody(page, runFiles);
    await sendChanged(stream, sent, "files", files);
    if (page.kind === "ready") {
      const now = await fileStamps(page.runDir, files.files);
      for (const [path, stamp] of stamps === null ? [] : now) {
        if (!sameStamp(stamps?.get(path), stamp)) {
          await sendEvent(stream, "file", { path, mtimeMs: stamp.mtimeMs });
        }
      }
      stamps = now;
      const { state } = runFiles;
      if (state !== null && rounds.seq !== state.lastEventSeq) {
        rounds = { seq: state.lastEventSeq, byLoop: await readRounds(deps, id, state) };
      }
      await sendChanged(stream, sent, "steps", stepsBody(runFiles, rounds.byLoop));
    }
    const users = await usersById(deps.storage);
    const summary = summarizeRun(page.run, runFiles, agentAlive, users);
    await sendChanged(stream, sent, "summary", summary);
    await sendChanged(stream, sent, "agent", agentStatus(page.run.id, agentAlive));
    await sendChanged(stream, sent, "sessions", { sessions: await deps.sessions.listForRun(id) });
    // compared before rendering, so an unchanged run's replies are not rendered again every poll
    const comments = await commentsBody(deps, page, you, users);
    const plain = JSON.stringify(comments);
    if (sent.get("plain comments") !== plain) {
      sent.set("plain comments", plain);
      await sendEvent(stream, "comments", withEntryHtml(comments));
    }
    await stream.sleep(deps.pollMs ?? POLL_MS);
  }
};

const streamRuns = async (stream: SSEStreamingApi, deps: ViewerDeps): Promise<void> => {
  let sent = "";
  while (!stream.aborted && !deps.stopping.aborted) {
    const json = JSON.stringify({
      runs: await listRunSummaries(deps.storage, deps.host),
    });
    if (json !== sent) {
      sent = json;
      await stream.writeSSE({ event: "runs", data: json });
    }
    await stream.sleep(deps.pollMs ?? POLL_MS);
  }
};

// createRoot (server.ts) puts hostGuard in front of these routes.
export const viewerRoutes = (deps: ViewerDeps) =>
  new Hono<{ Variables: Vars }>()
    .get("/", (c) => c.html(renderPage(HOME_PAGE, "home", deps.gated)))
    .get("/runs", (c) => c.html(renderPage(RUNS_PAGE, "runs", deps.gated)))
    .get("/automations", (c) => c.html(renderPage(AUTOMATIONS_PAGE, "automations", deps.gated)))
    .get("/stream", (c) => streamSSE(c, (stream) => streamRuns(stream, deps)))
    .get("/runs/:id", (c) => c.html(renderPage(VIEWER_PAGE, "runs", deps.gated)))
    .get("/assets/anchor.js", (c) =>
      c.body(ANCHOR_JS, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/shared.js", (c) =>
      c.body(SHARED_JS, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/pr-page.js", (c) =>
      c.body(PR_PAGE_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/comment-card.js", (c) =>
      c.body(COMMENT_CARD_JS as string, 200, {
        "content-type": "text/javascript; charset=utf-8",
      }),
    )
    .get("/runs/:id/files", async (c) => {
      const page = await findViewedRun(deps.storage, c.req.param("id"));
      if (page.kind === "missing") return notFound(c);
      return c.json(await filesBody(page, await readRunFiles(deps.storage, page.run)));
    })
    .get("/runs/:id/stream", async (c) => {
      const id = c.req.param("id");
      if ((await findViewedRun(deps.storage, id)).kind === "missing") return notFound(c);
      const you = c.get("caller")?.userId ?? null;
      return streamSSE(c, (stream) => streamRun(stream, deps, id, you));
    })
    // the Sessions tab's rendered text; the API's log route stays JSON data only
    .get("/runs/:id/sessions/:sid/html", async (c) => {
      const { id, sid } = c.req.param();
      if ((await findViewedRun(deps.storage, id)).kind === "missing") return notFound(c);
      const detail = await deps.sessions.readLog(id, sid);
      return detail === undefined
        ? notFound(c)
        : c.json({ html: renderSessionText(detail.entries) });
    })
    .get("/runs/:id/file", async (c) => {
      const id = c.req.param("id");
      const page = await findViewedRun(deps.storage, id);
      if (page.kind !== "ready") return notFound(c);
      const relPath = c.req.query("path") ?? "";
      const files = await listArtifacts(page.runDir, await readStateOrNull(deps.storage, id));
      const entry = files.find((file) => file.path === relPath);
      return entry === undefined ? notFound(c) : fileReply(c, page, entry);
    })
    .get("/runs/:id/source", async (c) => {
      const page = await findViewedRun(deps.storage, c.req.param("id"));
      if (page.kind !== "ready") return notFound(c);
      const path = c.req.query("path") ?? "";
      const text = repoFiles(page.run.cwd).read(path);
      if (text === null) return notFound(c);
      const lines = colorFile(text, path);
      const from = Math.max(1, Number(c.req.query("from")) || 1);
      const to = Math.min(lines.length, Number(c.req.query("to")) || lines.length);
      return c.json({ from, to, total: lines.length, lines: lines.slice(from - 1, to) });
    })
    .get("/runs/:id/raw/*", async (c) => {
      const id = c.req.param("id");
      const page = await findViewedRun(deps.storage, id);
      if (page.kind !== "ready") return notFound(c);
      const relPath = decodeURIComponent(c.req.path.slice(`/runs/${id}/raw/`.length));
      const abs = resolveArtifactPath(page.runDir, relPath);
      if (abs === null || !(await isFile(abs))) return notFound(c);
      return new Response(Bun.file(abs), { headers: { "content-type": contentType(abs) } });
    })
    .get("/runs/:id/comments", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const you = c.get("caller")?.userId ?? null;
      const users = await usersById(deps.storage);
      return c.json(withEntryHtml(await commentsBody(deps, page, you, users)));
    })
    .post("/runs/:id/comments", async (c) => {
      const id = c.req.param("id");
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = BatchSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid comments", 400);
      const drafts = body.data.comments;
      const approved = drafts.flatMap((d) =>
        d.kind === "approve" && "artifact" in d.place ? [d.place.artifact] : [],
      );
      if (new Set(approved).size < approved.length) {
        return c.text("a batch can approve each file only once", 409);
      }
      return inRunQueue(id, async () => {
        const state = await readStateOrNull(deps.storage, id);
        const toAgent = drafts.some((d) => d.audience === "agent");
        const refusal = toAgent ? findAskRefusal(page, state) : null;
        if (refusal !== null) return c.text(refusal, 409);
        const awaited = new Set(findAwaitedFiles(state));
        const unawaited = approved.find((file) => !awaited.has(file));
        if (unawaited !== undefined) {
          return c.text(`nothing waits for approval on ${unawaited}`, 409);
        }
        const placed = await placeDrafts(deps, page, drafts);
        if (placed === undefined) return c.text("invalid comments", 400);
        const added = await deps.storage.comments.add(id, placed, readAuthor(c, state));
        await logEvent(deps, page, commentsAddedEvent(added, workflowSessions(page.run.sessions)));
        if (toAgent) void scheduleDelivery(id, deps);
        return c.json({ comments: added }, 201);
      });
    })
    .post("/runs/:id/open", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = OpenSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid open request", 400);
      const { path, line } = body.data;
      const abs = path.startsWith("artifacts/")
        ? resolveArtifactPath(page.runDir, path)
        : resolveRepoPath(page.run.cwd, path);
      if (abs === null || !(await isFile(abs))) return notFound(c);
      try {
        const opened = deps.openInEditor({ file: abs, line: line ?? null });
        return opened.ok ? c.json({ opened: abs }) : c.text(opened.error, 409);
      } catch (error) {
        deps.log.error({ err: error, file: abs }, "the editor did not start");
        return c.text("the editor did not start; the server log has the reason", 500);
      }
    })
    .post("/runs/:id/comments/:cid/reply", async (c) => {
      const id = c.req.param("id");
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = FollowUpSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid reply", 400);
      const cid = c.req.param("cid");
      const comment = (await deps.storage.comments.list(id)).find((x) => x.id === cid);
      if (comment === undefined) return notFound(c);
      const state = await readStateOrNull(deps.storage, id);
      const toAgent = comment.audience === "agent";
      const refusal = toAgent ? findAskRefusal(page, state) : null;
      if (refusal !== null) return c.text(refusal, 409);
      const replied = await deps.storage.comments.addUserReply(
        id,
        cid,
        body.data.text,
        readAuthor(c, state),
      );
      if (!replied.ok) return notFound(c);
      await logEvent(
        deps,
        page,
        commentRepliedEvent("viewer", replied.value, workflowSessions(page.run.sessions)),
      );
      if (toAgent) void scheduleDelivery(id, deps);
      return c.json({ comment: replied.value });
    })
    .post("/runs/:id/comments/:cid/resolve", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = ResolveSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid resolve", 400);
      const resolved = await deps.storage.comments.setResolved(
        page.run.id,
        c.req.param("cid"),
        body.data.resolved,
      );
      if (!resolved.ok) return notFound(c);
      await logEvent(deps, page, commentResolvedEvent(resolved.value, c.get("caller")?.userId));
      return c.json({ comment: resolved.value });
    });

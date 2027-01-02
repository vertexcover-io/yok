import { realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, posix, relative, resolve } from "node:path";
import {
  colorFile,
  DOC_STYLES,
  isInsideDir,
  listMatchingFiles,
  pickWrittenRow,
  renderMarkdown,
  repoFiles,
  resolveRepoPath,
  type WorkflowAgent,
} from "@yok/core";
import type {
  ArtifactRow,
  EmitInput,
  Event,
  Exec,
  IAgentProvider,
  ILogger,
  IStorage,
  ITerminalHost,
  Result,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { emitRunEvent, NodeStartedEvent, NonEmptyStringSchema, runDirOf } from "@yok/sdk";
import {
  appendRunEventIf,
  type Comment,
  type CommentAuthor,
  type CommentDraft,
  CommentDraftSchema,
  commentRepliedEvent,
  commentResolvedEvent,
  commentsAddedEvent,
  findQuestion,
  findTriggerWait,
  type ISessionStore,
  isGroupPattern,
  listApprovals,
  SAVED_REPLY,
  type SessionDetail,
  type StoredDraft,
  workflowSessions,
} from "@yok/sdk/internal";
import { decodeHTML } from "entities";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import * as z from "zod";
import {
  type ActivityItem,
  type ActivityLine,
  listActivity,
  listActors,
  listJustAnswered,
} from "./activity.ts";
import type { Vars } from "./api.ts";
import AUTOMATIONS_HTML from "./automations.html" with { type: "text" };
import { describeSavedChange, findAfterRunRefusal } from "./chat.ts";
import CHATS_HTML from "./chats.html" with { type: "text" };
import { countOpensAndStops, listChats, showChat } from "./chats.ts";
import {
  type ArtifactWords,
  type PlacedComment,
  placeComments,
  readHtmlWords,
} from "./comment-places.ts";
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
import DIAGRAMS_JS from "./generated/diagrams.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import DOC_VIEW_JS from "./generated/doc-view.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import HIGHLIGHT_WORKER_JS from "./generated/highlight-worker.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import LIVE_JS from "./generated/live.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import PR_PAGE_JS from "./generated/pr-page.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import QUESTION_FORM_JS from "./generated/question-form.js" with { type: "text" };
// @ts-expect-error scripts/build-bundles.ts writes this bundle before tests and builds; it has no types.
import TERMINAL_VIEW_JS from "./generated/terminal-view.js" with { type: "text" };
import HOME_HTML from "./home.html" with { type: "text" };
import { type LiveStream, type LoopSleep, streamLive } from "./live-stream.ts";
import { menuReasons } from "./menu.ts";
import { readNowLine } from "./now-line.ts";
import {
  findViewedRun,
  foldRounds,
  listRunSummaries,
  listSteps,
  type ReadyRun,
  type RoundsByLoop,
  type RunFiles,
  readAnswering,
  readRunFiles,
  requireReadyRun,
  type Step,
  summarizeRun,
  type UsersById,
  usersById,
  type ViewedRun,
} from "./overview.ts";
import { renderPage } from "./page-frame.ts";
// @ts-expect-error Bun's text import yields the file's source; TypeScript types the module instead.
import SHARED_SOURCE from "./page-shared.ts" with { type: "text" };
import { buildRequestId, listSavedRequestIds } from "./pr-watch.ts";
import { publicOrigin } from "./protocol.ts";
import RUNS_HTML from "./runs.html" with { type: "text" };
import VIEWER_HTML from "./viewer.html" with { type: "text" };
import { streamChanges } from "./worktree-changes.ts";

// The document styles live in core, shared with the plan page; the viewer page carries a slot for them.
const withDocStyles = (html: string): string => html.replace("/* {{DOC_STYLES}} */", DOC_STYLES);
const VIEWER_PAGE = withDocStyles(VIEWER_HTML as unknown as string);
const CHATS_PAGE = withDocStyles(CHATS_HTML as unknown as string);
const RUNS_PAGE = RUNS_HTML as unknown as string;
const HOME_PAGE = HOME_HTML as unknown as string;
const AUTOMATIONS_PAGE = AUTOMATIONS_HTML as unknown as string;

const transpiler = new Bun.Transpiler({ loader: "ts" });
const SHARED_JS = transpiler.transformSync(SHARED_SOURCE as string);

type EditorTarget = Readonly<{ file: string; line: number | null }>;

export type ViewerDeps = Readonly<{
  openInEditor: (target: EditorTarget) => Result<null>;
  storage: IStorage;
  // runs git in a repository's folder
  gitExec: Exec;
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
  // Gives each stream's loop the sleep it waits with, so a test can end it sooner; Bun.sleep when
  // left out.
  makeLoopSleep?: () => LoopSleep;
  // How long a run's changes count as read while a page is open on it, in ms; CHANGES_EVERY_MS
  // (worktree-changes.ts) when left out.
  changesEveryMs?: number;
}>;
export type FileType = "md" | "html" | "image" | "video" | "text" | "binary";
export type ArtifactEntry = Readonly<{
  path: string;
  type: FileType;
  // what its step said it is, such as plan-page, and the title it gave it, if any: the group's own on
  // one of a group's files. Both null on one that waits for approval and that no step registered
  kind: string | null;
  title: string | null;
  // the pattern of the group its stage put it in, such as artifacts/phases/*
  group: string | null;
  internal: boolean;
  // the stage that made it, or null when the run's state no longer says
  stage: string | null;
  // draft until its step hands it over
  status: "draft" | "final";
  awaitingApproval: boolean;
}>;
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

const findAwaitedFiles = (state: State | null): readonly string[] =>
  state === null ? [] : listApprovals(state).map((approval) => approval.details.file);

// When a file the page may list was last written, in ms, or null when there is no such file.
const readWrittenAt = async (runDir: string, path: string): Promise<number | null> => {
  const abs = resolveArtifactPath(runDir, path);
  if (abs === null) return null;
  const info = await stat(abs).catch(() => null);
  return info?.isFile() ? info.mtimeMs : null;
};

// Each agent node run's stage, and the stages in the order they first ran. They come from the log
// because the state keeps a loop's last pass alone.
const readStages = (events: readonly Event[]) => {
  const names = events.flatMap((event) => {
    if (event.type !== "workflow.node.started") return [];
    const { data } = NodeStartedEvent.safeParse(event);
    if (data?.payload.nodeType !== "agent") return [];
    return [[data.nodeRunId, data.payload.stage ?? data.nodeId] as const];
  });
  return { byRun: new Map(names), order: [...new Set(names.map(([, stage]) => stage))] };
};

type ListedFile = Omit<ArtifactEntry, "type" | "awaitingApproval">;

// The files the run's steps registered or handed over, the ones in a group, and the ones that wait
// for approval. Any other file on disk is left out.
export const listArtifacts = async ({
  runDir,
  state,
  rows,
  events,
}: Readonly<{
  runDir: string;
  state: State | null;
  rows: readonly ArtifactRow[];
  events: readonly Event[];
}>): Promise<readonly ArtifactEntry[]> => {
  const { byRun, order } = readStages(events);
  const made = rows.flatMap(({ path, type, status, ...row }) =>
    path === null || type === null || status === null ? [] : [{ ...row, path, type, status }],
  );
  const listFile = async (
    path: string,
    ofPath: readonly (typeof made)[number][],
  ): Promise<readonly ListedFile[]> => {
    const writtenAt = await readWrittenAt(runDir, path);
    const row = writtenAt === null ? undefined : pickWrittenRow(ofPath, writtenAt);
    if (row === undefined) return [];
    return [
      {
        path,
        kind: row.type,
        title: row.title,
        group: isGroupPattern(row.path) ? row.path : null,
        internal: row.internal,
        stage: byRun.get(row.nodeRunId ?? "") ?? null,
        status: row.status,
      },
    ];
  };
  const groupByPath = (ofGroups: boolean) => [
    ...Map.groupBy(
      made.filter(({ path }) => isGroupPattern(path) === ofGroups),
      ({ path }) => path,
    ),
  ];
  const single = await Promise.all(
    groupByPath(false).map(([path, ofPath]) => listFile(path, ofPath)),
  );
  const grouped = await Promise.all(
    groupByPath(true).map(async ([pattern, ofPattern]) => {
      const paths = await listMatchingFiles(runDir, pattern);
      return (await Promise.all(paths.map((path) => listFile(path, ofPattern)))).flat();
    }),
  );
  const approvals = state === null ? [] : listApprovals(state);
  const awaited = await Promise.all(
    approvals.map(async ({ details }): Promise<readonly ListedFile[]> => {
      if ((await readWrittenAt(runDir, details.file)) === null) return [];
      const stage = byRun.get(details.nodeRunId) ?? null;
      const file = { path: details.file, kind: null, title: null, group: null, internal: false };
      return [{ ...file, stage, status: "draft" }];
    }),
  );
  const isAwaited = new Set(approvals.map(({ details }) => details.file));
  const rank = ({ stage }: ListedFile): number =>
    stage === null ? order.length : order.indexOf(stage);
  // The first of a path is kept: a file with a row of its own is not one of a group's.
  return [...single.flat(), ...awaited.flat(), ...grouped.flat()]
    .filter((file, at, all) => all.findIndex(({ path }) => path === file.path) === at)
    .toSorted((a, b) => rank(a) - rank(b))
    .map((file) => ({
      ...file,
      type: fileType(file.path),
      internal: file.internal && !isAwaited.has(file.path),
      awaitingApproval: isAwaited.has(file.path),
    }));
};

// Enough of a file to hold its heading.
const HEAD_BYTES = 4096;

// What a document calls itself: a page's title, or its first heading.
const findDocTitle = async (path: string, type: FileType): Promise<string | null> => {
  if (type !== "md" && type !== "html") return null;
  const head = await Bun.file(path)
    .slice(0, HEAD_BYTES)
    .text()
    .catch(() => "");
  const html = type === "md" ? renderMarkdown(head) : head;
  const title = /<title[^>]*>([^<]+)</i.exec(html) ?? /<h1[^>]*>(.*?)<\/h1>/is.exec(html);
  const words = decodeHTML((title?.[1] ?? "").replace(/<[^>]+>/g, "")).trim();
  return words === "" ? null : words;
};

// The open page of a chat asks for its files every second, so a title is kept until its file is
// written again.
const titles = new Map<string, Readonly<{ writtenAt: number; title: string | null }>>();
const readDocTitle = async (
  path: string,
  type: FileType,
  writtenAt: number,
): Promise<string | null> => {
  const kept = titles.get(path);
  if (kept?.writtenAt === writtenAt) return kept.title;
  const title = await findDocTitle(path, type);
  titles.set(path, { writtenAt, title });
  return title;
};

// A chat's agent writes what it likes and declares nothing, so each file under artifacts/ is one of
// the chat's, the one written last first.
export const listChatFiles = async (runDir: string): Promise<readonly ArtifactEntry[]> => {
  const entries = await readdir(join(runDir, "artifacts"), {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(runDir, join(entry.parentPath, entry.name)))
    .filter((path) => !path.split("/").some((part) => part.startsWith(".")));
  const files = await Promise.all(
    paths.map(async (path) => {
      const type = fileType(path);
      const writtenAt = (await readWrittenAt(runDir, path)) ?? 0;
      return {
        writtenAt,
        entry: {
          path,
          type,
          kind: null,
          title: await readDocTitle(join(runDir, path), type, writtenAt),
          group: null,
          internal: false,
          stage: null,
          status: "final",
          awaitingApproval: false,
        } as const,
      };
    }),
  );
  return files.toSorted((a, b) => b.writtenAt - a.writtenAt).map(({ entry }) => entry);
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
// how much of one tool result the Sessions tab shows
const SHOWN_CHARS = 12_000;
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

const renderArtifact = (page: ReadyRun, path: string, source: string): string =>
  renderMarkdown(
    source,
    repoFiles(page.run.cwd),
    `/runs/${page.run.id}/raw/${posix.dirname(path)}/`,
  );

const WORDS_REMEMBERED = 100;
// Each commented artifact's words by its full path, read again once the file changes. The files
// asked about longest ago go first.
const wordsRead = new Map<string, Readonly<{ stamp: Stamp; words: ArtifactWords }>>();

const readWords = async (page: ReadyRun, path: string): Promise<ArtifactWords | null> => {
  const abs = resolveArtifactPath(page.runDir, path);
  const info = abs === null ? null : await stat(abs).catch(() => null);
  if (abs === null || info === null || !info.isFile()) return null;
  const stamp = { mtimeMs: info.mtimeMs, size: info.size };
  const known = wordsRead.get(abs);
  wordsRead.delete(abs);
  if (known !== undefined && sameStamp(known.stamp, stamp)) {
    wordsRead.set(abs, known);
    return known.words;
  }
  const type = fileType(path);
  // the page takes comments on the words of these two alone
  const source = type === "md" || type === "html" ? await readFile(abs, "utf8") : "";
  const html = type === "md" ? renderArtifact(page, path, source) : source;
  const words = { ...readHtmlWords(html), editedAt: info.mtimeMs };
  wordsRead.set(abs, { stamp, words });
  for (const old of [...wordsRead.keys()].slice(0, -WORDS_REMEMBERED)) wordsRead.delete(old);
  return words;
};

const fileReply = async (c: Context, page: ReadyRun, entry: ArtifactEntry) => {
  const abs = resolveArtifactPath(page.runDir, entry.path);
  if (abs === null || !(await isFile(abs))) return notFound(c);
  if (entry.type === "md") {
    return c.json({
      ...entry,
      html: renderArtifact(page, entry.path, await readFile(abs, "utf8")),
    });
  }
  if (entry.type === "text") return c.json({ ...entry, text: await readFile(abs, "utf8") });
  if (entry.type === "html" || entry.type === "image" || entry.type === "video") {
    // an open page shows a picture again from memory, without asking, while its address is the same
    const { mtimeMs } = await stat(abs);
    return c.json({ ...entry, raw: `/runs/${page.run.id}/raw/${entry.path}?v=${mtimeMs}` });
  }
  return c.json(entry);
};

// Why an agent comment is refused now, or null; a team comment reaches no agent and is never
// refused. A run that has not ended takes every one, whatever its interaction policy says: that
// only stops the agent from asking.
const findAskRefusal = (page: ReadyRun, state: State | null): string | null =>
  hasRunEnded(state) ? findAfterRunRefusal(page.run) : null;

const ALREADY_ANSWERED = "This question was already answered.";

// Why this call's question takes no answer here now, or null.
const findAnswerRefusal = (state: State | null, toolUseId: string): string | null => {
  const question = state === null ? undefined : findQuestion(state, toolUseId);
  if (question === undefined) return "This question is no longer open.";
  const answering = readAnswering(question);
  if (answering === "open") return null;
  return answering === "sent"
    ? ALREADY_ANSWERED
    : "This question now takes an answer only in the terminal.";
};

// The signed-in person, on a server with sign-in, and whether the run was going as they wrote.
const readAuthor = (c: Context<{ Variables: Vars }>, state: State | null): CommentAuthor => ({
  userId: c.get("caller")?.userId,
  runState: hasRunEnded(state) ? "finished" : "running",
});

// The draft with its place turned into what is stored: an artifact's newest row, made when the file
// has none; a repository's key and branch in the anchor, unless the draft points at code there; or
// neither for the whole run. Undefined when the place is not this run's.
const placeDraft = async (
  deps: ViewerDeps,
  page: ReadyRun,
  { place, ...draft }: CommentDraft,
): Promise<StoredDraft | undefined> => {
  if ("run" in place) return { ...draft, artifactId: null };
  if ("artifact" in place) {
    if (resolveArtifactPath(page.runDir, place.artifact) === null) return undefined;
    const { id } = await deps.storage.artifacts.ensureForPath(page.run.id, place.artifact);
    return { ...draft, artifactId: id };
  }
  const state = await readStateOrNull(deps.storage, page.run.id);
  const repository = state?.workspace.repositories[place.repo];
  if (repository === undefined) return undefined;
  const anchor = draft.anchor ?? { repo: place.repo, branch: repository.git.branch };
  return { ...draft, artifactId: null, anchor };
};

// Undefined when any draft's place is not this run's; nothing is stored then.
const placeDrafts = async (
  deps: ViewerDeps,
  page: ReadyRun,
  drafts: readonly CommentDraft[],
): Promise<readonly StoredDraft[] | undefined> => {
  const placed = await Promise.all(drafts.map((draft) => placeDraft(deps, page, draft)));
  const found = placed.filter((draft) => draft !== undefined);
  return found.length === drafts.length ? found : undefined;
};

const BatchSchema = z.strictObject({ comments: z.array(CommentDraftSchema).min(1).max(50) });
const FollowUpSchema = z.strictObject({ text: z.string().trim().min(1) });
const ResolveSchema = z.strictObject({ resolved: z.boolean() });
// the ids the page listed when Start was pressed, so a change added since is not started unseen
const StartSchema = z.strictObject({ requests: z.array(NonEmptyStringSchema).min(1) });
// one answer for each question of the call, in its order
const AnswersSchema = z.strictObject({ answers: z.array(z.string().trim().min(1)).min(1) });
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

type FilesBody = Readonly<{
  state: "starting" | "ready";
  run: Readonly<{ id: string; name: string | null }>;
  files: readonly ArtifactEntry[];
}>;
// askRefusal: why the run takes no agent comment now, or null; the page shows it on Ask agent
// you: the caller's user id, or null with no sign-in; people: the name of each comment's author, and
// of each person the activity tells of
// saved: the change the comment asks for while nobody has started it, or null
type ListedComment = PlacedComment & Readonly<{ saved: SavedChange | null }>;
// request: the id Start takes; words: what the list calls it; isAnswered: whether the last reply says
// more than that it is saved
export type SavedChange = Readonly<{ request: string; words: string; isAnswered: boolean }>;
type CommentsBody = Readonly<{
  comments: readonly ListedComment[];
  delivery: unknown;
  // why each comment waits behind the agent's open menu, by comment id
  menuReasons: Readonly<Record<string, string>>;
  askRefusal: string | null;
  you: string | null;
  people: Readonly<Record<string, string>>;
}>;

const filesBody = async (
  page: Exclude<ViewedRun, { kind: "missing" }>,
  storage: IStorage,
  { state, events }: Readonly<{ state: State | null; events: readonly Event[] }>,
): Promise<FilesBody> => {
  const run = { id: page.run.id, name: page.run.name };
  if (page.kind === "starting") return { state: "starting", run, files: [] };
  if (page.run.source === "chat") {
    return { state: "ready", run, files: await listChatFiles(page.runDir) };
  }
  const rows = await storage.artifacts.list(run.id);
  return {
    state: "ready",
    run,
    files: await listArtifacts({ runDir: page.runDir, state, rows, events }),
  };
};

const readFilesBody = async (
  page: Exclude<ViewedRun, { kind: "missing" }>,
  storage: IStorage,
): Promise<FilesBody> => {
  const state = await readStateOrNull(storage, page.run.id);
  const events = await storage.runs.readEvents(page.run.id);
  return filesBody(page, storage, { state, events });
};

const stepsBody = (
  { state, workflow }: RunFiles,
  rounds?: RoundsByLoop,
): Readonly<{ steps: readonly Step[] }> => {
  if (state === null) return { steps: [] };
  return { steps: listSteps(workflow?.nodes ?? null, state.nodeRuns, [], rounds) };
};

// A user removed since is left out, and the page shows their words as a teammate's.
const namePeople = (
  comments: readonly Comment[],
  events: readonly Event[],
  users: UsersById,
): Record<string, string> =>
  Object.fromEntries(
    [
      ...comments.flatMap((c) => [c.userId, ...c.thread.map((entry) => entry.userId)]),
      ...listActors(events),
    ].flatMap((id) => {
      const user = id === undefined ? undefined : users[id];
      return id === undefined || user === undefined ? [] : [[id, user.name] as const];
    }),
  );

type CommentReaders = Readonly<{
  you: string | null;
  users: UsersById;
  events: readonly Event[];
}>;

const commentsBody = async (
  deps: ViewerDeps,
  page: Exclude<ViewedRun, { kind: "missing" }>,
  { you, users, events }: CommentReaders,
): Promise<CommentsBody> => {
  if (page.kind === "starting") {
    return {
      comments: [],
      delivery: null,
      menuReasons: {},
      askRefusal: "run has no name yet",
      you,
      people: {},
    };
  }
  const [comments, state] = await Promise.all([
    deps.storage.comments.list(page.run.id),
    readStateOrNull(deps.storage, page.run.id),
  ]);
  const read = (path: string) => readWords(page, path);
  const placed = await placeComments({ ...deps, readWords: read }, page, comments);
  const saved = listSavedRequestIds(comments, events);
  return {
    comments: placed.map((comment) => {
      const request = buildRequestId(comment);
      const words = describeSavedChange(comment.thread);
      const isAnswered = comment.thread.at(-1)?.text !== SAVED_REPLY;
      return { ...comment, saved: saved.has(request) ? { request, words, isAnswered } : null };
    }),
    delivery: lastDelivery(page.run.id) ?? null,
    menuReasons: menuReasons(page.run.id),
    askRefusal: findAskRefusal(page, state),
    you,
    people: namePeople(comments, events, users),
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

// html: the words of a comment or a reply, formatted; null for text shown as it is.
const withDetailHtml = (items: readonly ActivityItem[], rendered: Map<string, string>) => {
  const render = (text: string): string => {
    const html = rendered.get(text) ?? renderMarkdown(text);
    rendered.set(text, html);
    return html;
  };
  const withHtml = (line: ActivityLine) => ({
    ...line,
    details: line.details.map(({ label, text, isMarkdown }) => ({
      label,
      text,
      html: isMarkdown ? render(text) : null,
    })),
  });
  return items.map((item) =>
    item.kind === "run"
      ? { ...item, line: withHtml(item.line) }
      : { ...item, lines: item.lines.map(withHtml) },
  );
};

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

const sendEvent = (stream: LiveStream, event: string, data: unknown) =>
  stream.send(event, JSON.stringify(data));

// Sends the event only when its JSON differs from the last one sent under that name.
const sendChanged = async (
  stream: LiveStream,
  sent: Map<string, string>,
  event: string,
  data: unknown,
): Promise<void> => {
  const json = JSON.stringify(data);
  if (sent.get(event) === json) return;
  sent.set(event, json);
  await stream.send(event, json);
};

const hasPastRounds = (nodeRuns: State["nodeRuns"]): boolean =>
  Object.values(nodeRuns).some(
    (node) => (node.iteration ?? 1) > 1 || hasPastRounds(node.nodes ?? {}),
  );

// The loops' finished rounds. A log that cannot be replayed, such as an old imported run's, costs the
// page its earlier rounds and nothing else.
const readRounds = (
  { log }: ViewerDeps,
  id: string,
  state: State,
  events: readonly Event[],
): RoundsByLoop | undefined => {
  if (!hasPastRounds(state.nodeRuns)) return undefined;
  try {
    return foldRounds(events, state);
  } catch (error) {
    log.warn({ err: error, runId: id }, "a run's earlier rounds were not read");
    return undefined;
  }
};

const streamRun = async (
  stream: LiveStream,
  deps: ViewerDeps,
  id: string,
  you: string | null,
): Promise<void> => {
  void streamChanges(stream, deps, id);
  const sent = new Map<string, string>();
  // null until the first look at the folder: files already there on connect are not "changed".
  let stamps: ReadonlyMap<string, Stamp> | null = null;
  // the run's log so far: each look reads only what is new, and works out the rest once it has grown
  let events: readonly Event[] = [];
  const rendered = new Map<string, string>();
  let rounds: Readonly<{ seq: number; byLoop: RoundsByLoop | undefined }> = {
    seq: -1,
    byLoop: undefined,
  };
  const { pollMs = POLL_MS } = deps;
  const sleep = deps.makeLoopSleep?.() ?? Bun.sleep;
  while (!stream.isClosed() && !deps.stopping.aborted) {
    const page = await findViewedRun(deps.storage, id);
    if (page.kind === "missing") {
      await sleep(pollMs);
      continue;
    }
    const runFiles = await readRunFiles(deps.storage, page.run);
    const agentAlive = page.kind === "ready" ? await isAgentAlive(page.run, deps.host) : null;
    const fresh =
      page.kind === "ready" ? await deps.storage.runs.readEvents(id, events.at(-1)?.seq) : [];
    // a run that lost its name lost its log with it
    if (page.kind === "starting") events = [];
    if (fresh.length > 0) events = [...events, ...fresh];
    const files = await filesBody(page, deps.storage, { state: runFiles.state, events });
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
        rounds = { seq: state.lastEventSeq, byLoop: readRounds(deps, id, state, events) };
      }
      await sendChanged(stream, sent, "steps", stepsBody(runFiles, rounds.byLoop));
      if (fresh.length > 0 || !sent.has("activity")) {
        await sendChanged(stream, sent, "activity", {
          items: withDetailHtml(listActivity(events), rendered),
        });
        await sendChanged(stream, sent, "answered", { answers: listJustAnswered(events) });
      }
    }
    const users = await usersById(deps.storage);
    const summary = summarizeRun(page.run, runFiles, agentAlive, users);
    await sendChanged(stream, sent, "summary", summary);
    await sendChanged(stream, sent, "agent", agentStatus(page.run.id, agentAlive));
    const now = await readNowLine(deps.sessions, page.run, {
      state: runFiles.state,
      agentAlive,
      stepIds: new Set(events.flatMap(({ nodeId }) => nodeId ?? [])),
    });
    // compared before rendering, as the comments below are
    const plainNow = JSON.stringify(now);
    if (sent.get("plain now") !== plainNow) {
      sent.set("plain now", plainNow);
      const html = now === null ? null : { html: renderMarkdown(now.text), command: now.command };
      await sendEvent(stream, "now", { now: html });
    }
    await sendChanged(stream, sent, "sessions", { sessions: await deps.sessions.listForRun(id) });
    // compared before rendering, so an unchanged run's replies are not rendered again every poll
    const comments = await commentsBody(deps, page, { you, users, events });
    const plain = JSON.stringify(comments);
    if (sent.get("plain comments") !== plain) {
      sent.set("plain comments", plain);
      await sendEvent(stream, "comments", withEntryHtml(comments));
    }
    await sleep(pollMs);
  }
};

// A chat counts as shown for as long as a page follows it here, which keeps its agent from being
// closed to make room for another.
const followRun = async (
  stream: LiveStream,
  deps: ViewerDeps,
  id: string,
  you: string | null,
): Promise<void> => {
  const hide = showChat(id);
  await streamRun(stream, deps, id, you).finally(hide);
};

const streamChats = async (
  stream: LiveStream,
  deps: ViewerDeps,
  userId: string | undefined,
): Promise<void> => {
  const { pollMs = POLL_MS } = deps;
  const sleep = deps.makeLoopSleep?.() ?? Bun.sleep;
  const sent = new Map<string, string>();
  let seen = countOpensAndStops();
  while (!stream.isClosed() && !deps.stopping.aborted) {
    // The page reads the list itself after it stops or opens a chat. What it read may be over by now,
    // so it gets the list again, also when that is the same as the one sent last.
    if (seen !== countOpensAndStops()) sent.clear();
    seen = countOpensAndStops();
    await sendChanged(stream, sent, "chats", { chats: await listChats(userId, deps) });
    await sleep(pollMs);
  }
};

const streamRuns = async (stream: LiveStream, deps: ViewerDeps): Promise<void> => {
  const { pollMs = POLL_MS } = deps;
  const sleep = deps.makeLoopSleep?.() ?? Bun.sleep;
  let sent = "";
  while (!stream.isClosed() && !deps.stopping.aborted) {
    const json = JSON.stringify({
      runs: await listRunSummaries(deps.storage, deps.host),
    });
    if (json !== sent) {
      sent = json;
      await stream.send("runs", json);
    }
    await sleep(pollMs);
  }
};

// createRoot (server.ts) puts hostGuard in front of these routes.
export const viewerRoutes = (deps: ViewerDeps) =>
  new Hono<{ Variables: Vars }>()
    .get("/", (c) => c.html(renderPage(HOME_PAGE, "home", deps.gated)))
    .get("/runs", (c) => c.html(renderPage(RUNS_PAGE, "runs", deps.gated)))
    .get("/automations", (c) => c.html(renderPage(AUTOMATIONS_PAGE, "automations", deps.gated)))
    .get("/stream", (c) => streamLive(c, deps, (stream) => streamRuns(stream, deps)))
    .get("/chats/stream", (c) => {
      const userId = c.get("caller")?.userId;
      return streamLive(c, deps, (stream) => streamChats(stream, deps, userId));
    })
    .get("/runs/:id", (c) => c.html(renderPage(VIEWER_PAGE, "runs", deps.gated)))
    .get("/chats", (c) => c.html(renderPage(CHATS_PAGE, "chats", deps.gated)))
    .get("/chats/:id", (c) => c.html(renderPage(CHATS_PAGE, "chats", deps.gated)))
    .get("/assets/doc-view.js", (c) =>
      c.body(DOC_VIEW_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/terminal-view.js", (c) =>
      c.body(TERMINAL_VIEW_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/shared.js", (c) =>
      c.body(SHARED_JS, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/live.js", (c) =>
      c.body(LIVE_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/pr-page.js", (c) =>
      c.body(PR_PAGE_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/highlight-worker.js", (c) =>
      c.body(HIGHLIGHT_WORKER_JS as string, 200, {
        "content-type": "text/javascript; charset=utf-8",
      }),
    )
    .get("/assets/comment-card.js", (c) =>
      c.body(COMMENT_CARD_JS as string, 200, {
        "content-type": "text/javascript; charset=utf-8",
      }),
    )
    .get("/assets/diagrams.js", (c) =>
      c.body(DIAGRAMS_JS as string, 200, { "content-type": "text/javascript; charset=utf-8" }),
    )
    .get("/assets/question-form.js", (c) =>
      c.body(QUESTION_FORM_JS as string, 200, {
        "content-type": "text/javascript; charset=utf-8",
      }),
    )
    .get("/runs/:id/files", async (c) => {
      const page = await findViewedRun(deps.storage, c.req.param("id"));
      if (page.kind === "missing") return notFound(c);
      return c.json(await readFilesBody(page, deps.storage));
    })
    .get("/runs/:id/stream", async (c) => {
      const id = c.req.param("id");
      if ((await findViewedRun(deps.storage, id)).kind === "missing") return notFound(c);
      const you = c.get("caller")?.userId ?? null;
      return streamLive(c, deps, (stream) => followRun(stream, deps, id, you));
    })
    // What the Sessions tab shows of a log, with its text rendered. The API's log route has it whole.
    .get("/runs/:id/sessions/:sid/log", async (c) => {
      const { id, sid } = c.req.param();
      if ((await findViewedRun(deps.storage, id)).kind === "missing") return notFound(c);
      const detail = await deps.sessions.readLog(id, sid, SHOWN_CHARS);
      if (detail === undefined) return notFound(c);
      const shown = JSON.stringify({ ...detail, html: renderSessionText(detail.entries) });
      return c.body(shown, 200, { "content-type": "application/json" });
    })
    .get("/runs/:id/file", async (c) => {
      const id = c.req.param("id");
      const page = await findViewedRun(deps.storage, id);
      if (page.kind !== "ready") return notFound(c);
      const relPath = c.req.query("path") ?? "";
      const { files } = await readFilesBody(page, deps.storage);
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
      const events = await deps.storage.runs.readEvents(page.run.id);
      return c.json(withEntryHtml(await commentsBody(deps, page, { you, users, events })));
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
    .post("/runs/:id/questions/:toolUseId/answers", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = AnswersSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid answers", 400);
      const { answers } = body.data;
      const { id, cwd } = page.run;
      const toolUseId = c.req.param("toolUseId");
      const state = await readStateOrNull(deps.storage, id);
      const refusal = findAnswerRefusal(state, toolUseId);
      if (state === null || refusal !== null) return c.text(refusal ?? ALREADY_ANSWERED, 409);
      const questions = findQuestion(state, toolUseId)?.details.questions ?? [];
      if (questions.length !== answers.length) return c.text("invalid answers", 400);
      const userId = c.get("caller")?.userId;
      const payload = {
        toolUseId,
        answers: questions.map(({ question }, i) => ({ question, answer: answers[i] ?? "" })),
        ...(userId === undefined ? {} : { userId }),
      };
      const stored = await appendRunEventIf(
        deps.storage,
        { id, cwd, name: basename(page.runDir) },
        { type: "agent.question.submitted", source: "viewer", payload },
        // the terminal, or somebody else, may have answered since the read above
        (latest) => findAnswerRefusal(latest, toolUseId) === null,
      );
      if (stored.ok) return c.json({ sent: true }, 201);
      if (stored.error === "condition-failed") return c.text(ALREADY_ANSWERED, 409);
      deps.log.error({ runId: id, error: stored.error }, "an answer was not stored");
      return c.text("the answer was not stored; the server log has the reason", 500);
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
    .post("/runs/:id/changes/start", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const body = StartSchema.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.text("invalid start", 400);
      const { requests } = body.data;
      const { id, cwd } = page.run;
      return inRunQueue(id, async () => {
        const [comments, events] = await Promise.all([
          deps.storage.comments.list(id),
          deps.storage.runs.readEvents(id),
        ]);
        const saved = listSavedRequestIds(comments, events);
        if (requests.some((request) => !saved.has(request))) {
          return c.text("The list changed. Check it, then press Start again.", 409);
        }
        const userId = c.get("caller")?.userId;
        const stored = await appendRunEventIf(
          deps.storage,
          { id, cwd, name: basename(page.runDir) },
          {
            type: "artifact.comment.started",
            source: "viewer",
            payload: { requests, ...(userId === undefined ? {} : { userId }) },
          },
          (state) => state !== null && findTriggerWait(state) !== undefined,
        );
        if (stored.ok) return c.json({ started: requests }, 201);
        if (stored.error === "condition-failed") {
          return c.text("The agent is working. You can start these when it is done.", 409);
        }
        deps.log.error({ runId: id, error: stored.error }, "a start was not stored");
        return c.text("the changes were not started; the server log has the reason", 500);
      });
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

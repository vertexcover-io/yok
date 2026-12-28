/// <reference lib="dom" />
import type { Comment } from "@yok/sdk/internal";
import {
  type Audience,
  authorOf,
  type CardReply,
  type CardThread,
  el,
  fromHostComment,
  fromHostThread,
  type PanelSection,
  type ShownComment,
  showCard,
} from "./comment-card.ts";
import { fetchSignedIn, lineIcon } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type ShownThread = ThreadsBody["threads"][number];
type HostComment = ThreadsBody["comments"][number];
type ShownReview = ThreadsBody["reviews"][number];
type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { repo: string }>;
// An agent comment on the pull request's code: a question asked from the PR tab.
export type AgentQuestion = ShownComment & Readonly<{ anchor: CodeAnchor }>;

// A place in a pull request's code. A file thread has line null; a single line has startLine null.
export type CodePlace = Readonly<{
  path: string;
  side: "old" | "new";
  startLine: number | null;
  line: number | null;
}>;

// The mark of one line thread under its line, as FileDiff's lineAnnotations take it.
export type ThreadAnnotation = {
  side: "additions" | "deletions";
  lineNumber: number;
  metadata: { node: HTMLElement };
};

// The marks of one repository's comments in its code; their cards stand in the panel. pr-page.ts places
// each file's slot, and registers how to redraw and open a file.
export type ThreadsView = {
  readonly runId: string;
  readonly repo: string;
  // the PR head the diff on screen was drawn from
  readonly head: string;
  // false with no checkout to diff: no line or file header to hang a mark on
  readonly hasDiff: boolean;
  // the questions asked on an earlier commit whose code the server found unchanged at this head
  readonly unchanged: ReadonlySet<string>;
  readonly openFile: (path: string) => void;
  // asks the run's agent about a place; null when it went out, else why it did not
  readonly ask: (place: CodePlace, text: string) => Promise<string | null>;
  readonly showCode: () => void;
  readonly fileSlots: Map<string, HTMLElement>;
  readonly redrawFile: Map<string, () => void>;
  readonly marks: Map<string, HTMLElement>;
  // the file of each comment that has a mark
  readonly paths: Map<string, string>;
};

// How many of a pull request's threads still need an answer, or why they could not be read.
export type OpenThreads = number | Readonly<{ error: string }>;

export type Placed = Readonly<{
  current: readonly ShownThread[];
  lines: ReadonlyMap<string, readonly ShownThread[]>;
  files: ReadonlyMap<string, readonly ShownThread[]>;
  outdated: readonly ShownThread[];
  overall: readonly (HostComment | ShownReview)[];
}>;

const EMPTY: ThreadsBody = { threads: [], comments: [], reviews: [] };

type HostRead = Readonly<{ runId: string; body: ThreadsBody; error: string | null }>;
// What GitHub last said of each repository's pull request.
let hostReads: ReadonlyMap<string, HostRead> = new Map();
const newestRead = new Map<string, number>();
const openOutdated = new Set<string>();
let onRead: (repo: string, open: OpenThreads) => void = () => undefined;
export const followOpenThreads = (listener: typeof onRead): void => {
  onRead = listener;
};
const readBody = (repo: string): ThreadsBody => hostReads.get(repo)?.body ?? EMPTY;

// The run's comments come from viewer.html's live stream and the refusal from the page, not from
// GitHub, so they outlive a repository pick; the view on screen redraws when either changes.
let agentComments: readonly ShownComment[] = [];
// you: the viewer's user id, or null with no sign-in; people: each author's name by user id
let you: string | null = null;
let people: Readonly<Record<string, string>> = {};
let agentRefusal: string | null = null;
let shownView: ThreadsView | null = null;

// One pull request's GitHub comments, for the panel's Team list.
export type TeamThreads = Readonly<{
  repo: string;
  // why GitHub could not be read, or null
  error: string | null;
  sections: readonly PanelSection[];
  // read again after a card posted a reply or a resolve
  changed: () => Promise<void>;
}>;
// The agent panel beside the tab, which viewer.html draws.
export type PanelLink = Readonly<{
  showTeam: (teams: readonly TeamThreads[]) => void;
  // brings a comment just sent to the front
  showSent: (audience: Audience, id: string) => unknown;
  // opens the card a mark in the code stands for
  showCard: (id: string) => unknown;
}>;
let panel: PanelLink | null = null;
export const linkPanel = (link: PanelLink): void => {
  panel = link;
};
export const showSentInPanel = (audience: Audience, id: string): unknown =>
  panel?.showSent(audience, id);

export type PlacedQuestions = Readonly<{
  current: readonly AgentQuestion[];
  lines: ReadonlyMap<string, readonly AgentQuestion[]>;
  files: ReadonlyMap<string, readonly AgentQuestion[]>;
  outdated: readonly AgentQuestion[];
}>;

const isAgentQuestion = (c: ShownComment): c is AgentQuestion =>
  c.audience === "agent" && c.anchor !== undefined && "repo" in c.anchor;

// A question is current on the commit it was asked on, and on a later head while the server finds
// its code unchanged there (ThreadsView.unchanged); nothing moves to a new line. The page never
// compares code itself: a question the server did not name is outdated.
export const placeQuestions = (
  comments: readonly ShownComment[],
  { repo, head, unchanged }: Pick<ThreadsView, "repo" | "head" | "unchanged">,
): PlacedQuestions => {
  const mine = comments.filter(isAgentQuestion).filter((q) => q.anchor.repo === repo);
  const isCurrent = (q: AgentQuestion): boolean => q.anchor.commit === head || unchanged.has(q.id);
  const current = mine.filter(isCurrent);
  return {
    current,
    lines: Map.groupBy(
      current.filter((q) => "startLine" in q.anchor),
      (q) => q.anchor.path,
    ),
    files: Map.groupBy(
      current.filter((q) => !("startLine" in q.anchor)),
      (q) => q.anchor.path,
    ),
    outdated: mine.filter((q) => !isCurrent(q)),
  };
};

export const questionLabel = (anchor: CodeAnchor): string => {
  if (!("startLine" in anchor)) return `${anchor.path} · whole file`;
  const { startLine, endLine } = anchor;
  return `${anchor.path}:${startLine === endLine ? endLine : `${startLine}-${endLine}`}`;
};

export const pullRequestPath = (runId: string, repo: string): string =>
  `/runs/${encodeURIComponent(runId)}/pull-requests/${encodeURIComponent(repo)}`;

// A thread's first and last line: where GitHub has moved a current thread to, and where an
// outdated one was made. start is null on one line, both are on a whole file.
const threadLines = (
  thread: ShownThread,
): Readonly<{ start: number | null; end: number | null }> => {
  const { startLine, originalLine } = thread;
  const end = thread.outdated ? originalLine : (thread.line ?? originalLine);
  if (end === null || startLine === null || originalLine === null) return { start: null, end };
  return { start: end - (originalLine - startLine), end };
};

const byPlace = (a: ShownThread, b: ShownThread): number =>
  a.path === b.path
    ? (threadLines(a).end ?? 0) - (threadLines(b).end ?? 0)
    : a.path.localeCompare(b.path);

export const placeThreads = (body: ThreadsBody): Placed => {
  const current = body.threads.filter((thread) => !thread.outdated).toSorted(byPlace);
  return {
    current,
    lines: Map.groupBy(
      current.filter((thread) => !thread.onFile),
      (thread) => thread.path,
    ),
    files: Map.groupBy(
      current.filter((thread) => thread.onFile),
      (thread) => thread.path,
    ),
    outdated: body.threads.filter((thread) => thread.outdated),
    overall: [...body.comments, ...body.reviews].toSorted((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    ),
  };
};

export const placeLabel = (thread: ShownThread): string => {
  if (thread.onFile) return `${thread.path} · whole file`;
  const { start, end } = threadLines(thread);
  return `${thread.path}:${start === null || start === end ? end : `${start}-${end}`}`;
};

// Opens the file a comment is on and rings its mark; an outdated or whole-PR comment has none.
export const goToMark = (view: ThreadsView, id: string): void => {
  const path = view.paths.get(id);
  if (path === undefined || !view.hasDiff) return;
  view.showCode();
  view.openFile(path);
  requestAnimationFrame(() => {
    const mark = view.marks.get(id);
    if (mark !== undefined) showCard(mark);
  });
};

const snippetOf = (thread: ShownThread): string | null =>
  thread.diffHunk === "" ? null : thread.diffHunk;

const outdatedPlace = (place: string, commit: string): string =>
  `${place} · commit ${commit.slice(0, 7)}`;

// Only a thread on the code in the diff can be asked about: its lines are read there.
const askAbout = (repo: string, thread: ShownThread): Partial<CardReply> => {
  const view = shownView;
  if (view?.repo !== repo || !view.hasDiff || thread.outdated) return {};
  const { path, side, onFile } = thread;
  const { start, end } = threadLines(thread);
  const place = { path, side, startLine: start, line: onFile ? null : end };
  const author = thread.comments[0]?.author ?? "them";
  return {
    placeholder: `Reply to ${author}, or ask the agent about this ${onFile ? "file" : "line"}`,
    ask: { post: (text) => view.ask(place, text), refusal: agentRefusal },
  };
};

const hostCard = (runId: string, repo: string, thread: ShownThread): CardThread => {
  const place = placeLabel(thread);
  const hasCode = shownView?.repo !== repo || shownView.hasDiff;
  const card = fromHostThread(
    thread,
    pullRequestPath(runId, repo),
    thread.outdated ? outdatedPlace(place, thread.originalCommit) : place,
    thread.outdated || !hasCode ? snippetOf(thread) : null,
  );
  return {
    ...card,
    goLabel: thread.outdated ? null : card.goLabel,
    reply: card.reply && { ...card.reply, ...askAbout(repo, thread) },
  };
};

const teamSections = (repo: string, { runId, body }: HostRead): readonly PanelSection[] => {
  const placed = placeThreads(body);
  const base = pullRequestPath(runId, repo);
  return [
    {
      label: `Pull request · ${repo}`,
      threads: [
        ...placed.overall.map((comment) => fromHostComment(comment, base)),
        ...placed.current.map((thread) => hostCard(runId, repo, thread)),
      ],
      fold: null,
    },
    {
      label: "Outdated",
      threads: placed.outdated.map((thread) => hostCard(runId, repo, thread)),
      fold: {
        open: openOutdated.has(repo),
        toggled: (open) => {
          if (open) openOutdated.add(repo);
          else openOutdated.delete(repo);
        },
      },
    },
  ];
};

const showTeam = (): void =>
  panel?.showTeam(
    [...hostReads].map(([repo, read]) => ({
      repo,
      error: read.error,
      sections: teamSections(repo, read),
      changed: () => loadThreads(read.runId, repo),
    })),
  );

type Marked = Readonly<{
  id: string;
  path: string;
  audience: Audience;
  author: string;
  words: string;
  count: number;
  isResolved: boolean;
}>;

const drawMark = (m: Marked): HTMLButtonElement => {
  const names = m.count === 1 ? m.author : `${m.author} · ${m.count}`;
  const mark = el("button", `code-mark ${m.audience}`, lineIcon("comment"), names);
  mark.type = "button";
  mark.title = m.words;
  mark.setAttribute("aria-label", `Show ${m.author}'s comment in the panel`);
  mark.classList.toggle("resolved", m.isResolved);
  mark.dataset.cid = m.id;
  mark.onclick = () => panel?.showCard(m.id);
  return mark;
};

const markThread = (thread: ShownThread): Marked => ({
  id: thread.id,
  path: thread.path,
  audience: "team",
  author: thread.comments[0]?.author ?? "ghost",
  words: thread.comments[0]?.body ?? "",
  count: thread.comments.length,
  isResolved: thread.resolved,
});

const markQuestion = (q: AgentQuestion): Marked => ({
  id: q.id,
  path: q.anchor.path,
  audience: "agent",
  author: authorOf(q.thread[0] ?? { by: "user" }, { you, people }),
  words: q.text,
  count: q.thread.length,
  isResolved: q.resolvedAt !== undefined,
});

const drawMarks = (view: ThreadsView): void => {
  const placed = placeThreads(readBody(view.repo));
  const questions = placeQuestions(agentComments, view);
  view.marks.clear();
  view.paths.clear();
  // A question's id (c3) never collides with GitHub's ids, which are numbers or node ids.
  for (const marked of [
    ...placed.current.map(markThread),
    ...questions.current.map(markQuestion),
  ]) {
    view.marks.set(marked.id, drawMark(marked));
    view.paths.set(marked.id, marked.path);
  }
  for (const [path, slot] of view.fileSlots) {
    const onFile = [...(placed.files.get(path) ?? []), ...(questions.files.get(path) ?? [])];
    slot.replaceChildren(...onFile.flatMap(({ id }) => view.marks.get(id) ?? []));
  }
  for (const redraw of view.redrawFile.values()) redraw();
};

// The marks and the Team list read the same state, so they are drawn together.
export const drawThreads = (): void => {
  if (shownView !== null) drawMarks(shownView);
  showTeam();
};

// Whether a later commit changed the code a question was asked on; false until that code is drawn.
export const isOutdatedQuestion = (id: string): boolean =>
  shownView !== null &&
  placeQuestions(agentComments, shownView).outdated.some((question) => question.id === id);

// The marks under a file's lines.
export const annotateLines = (view: ThreadsView, path: string): ThreadAnnotation[] => {
  const threads = placeThreads(readBody(view.repo)).lines.get(path) ?? [];
  const fromGitHub = threads.flatMap((thread): ThreadAnnotation[] => {
    const node = view.marks.get(thread.id);
    const { end } = threadLines(thread);
    if (node === undefined || end === null) return [];
    const side = thread.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: end, metadata: { node } }];
  });
  const asked = placeQuestions(agentComments, view).lines.get(path) ?? [];
  const fromYok = asked.flatMap((q): ThreadAnnotation[] => {
    const node = view.marks.get(q.id);
    if (node === undefined || !("endLine" in q.anchor)) return [];
    const side = q.anchor.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: q.anchor.endLine, metadata: { node } }];
  });
  return [...fromGitHub, ...fromYok];
};

export const createThreadsView = (
  parts: Omit<ThreadsView, "fileSlots" | "redrawFile" | "marks" | "paths">,
): ThreadsView => {
  const view: ThreadsView = {
    ...parts,
    fileSlots: new Map(),
    redrawFile: new Map(),
    marks: new Map(),
    paths: new Map(),
  };
  shownView = view;
  return view;
};

// The view's FileDiffs are cleaned up, so the next comment must not draw into them.
export const leaveThreads = (): void => {
  shownView = null;
};

const readThreads = async (runId: string, repo: string): Promise<ThreadsBody | string> => {
  const res = await fetchSignedIn(`${pullRequestPath(runId, repo)}/threads`).catch(() => null);
  if (res === null) return "the yok server did not answer";
  return res.ok ? ((await res.json()) as ThreadsBody) : res.text();
};

const countOpen = (read: ThreadsBody | string): OpenThreads =>
  typeof read === "string"
    ? { error: read }
    : read.threads.filter((thread) => !thread.resolved && !thread.outdated).length;

// Reads as the run's page opens, on tab open, on Refresh and after a post; never on a timer. Of two
// reads that overlap, the one started last is kept.
export const loadThreads = async (runId: string, repo: string): Promise<void> => {
  const turn = (newestRead.get(repo) ?? 0) + 1;
  newestRead.set(repo, turn);
  const read = await readThreads(runId, repo);
  if (newestRead.get(repo) !== turn) return;
  const [body, error] = typeof read === "string" ? [EMPTY, read] : [read, null];
  hostReads = new Map([...hostReads, [repo, { runId, body, error }]]);
  onRead(repo, countOpen(read));
  drawThreads();
};

export const showAgentComments = (
  body: Readonly<{
    comments: readonly ShownComment[];
    you: string | null;
    people: Readonly<Record<string, string>>;
  }>,
): void => {
  agentComments = body.comments;
  you = body.you;
  people = body.people;
  drawThreads();
};

// Why the agent takes no comment now, or null: Ask agent and the follow-up boxes read it.
export const setAgentRefusal = (reason: string | null): void => {
  if (reason === agentRefusal) return;
  agentRefusal = reason;
  drawThreads();
};

// GitHub answers a post with the comment's id, and a card carries its thread's.
export const findThreadId = (repo: string, commentId: string): string =>
  readBody(repo).threads.find(({ comments }) => comments.some(({ id }) => id === commentId))?.id ??
  commentId;

export const readAgentRefusal = (): string | null => agentRefusal;

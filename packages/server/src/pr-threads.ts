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
  type ShownComment,
  showCard,
} from "./comment-card.ts";
import type { CodeNow } from "./comment-places.ts";
import { type Changes, followLines } from "./follow-lines.ts";
import { fetchSignedIn, lineIcon } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type ShownThread = ThreadsBody["threads"][number];
type HostComment = ThreadsBody["comments"][number];
type ShownReview = ThreadsBody["reviews"][number];
type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { path: string }>;
// An agent comment on the pull request's code: a question asked from the PR tab.
export type AgentQuestion = ShownComment & Readonly<{ anchor: CodeAnchor }>;

// A place in a pull request's code. A file thread has line null; a single line has startLine null.
export type CodePlace = Readonly<{
  path: string;
  side: "old" | "new";
  startLine: number | null;
  line: number | null;
}>;

// A line on one side of the diff, as FileDiff names it.
export type CodeLine = Readonly<{ side: "additions" | "deletions"; lineNumber: number }>;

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
  // how the pull request's lines moved to the code on screen
  moves: Changes;
  // false with no code to show: no line or file header to hang a mark on
  hasDiff: boolean;
  // opens a file and brings a line of it on screen, then calls SHOWN; the whole file for null
  readonly showLine: (path: string, at: CodeLine | null, shown: () => void) => Promise<void>;
  // asks the run's agent about a place; null when it went out, else why it did not
  readonly ask: (place: CodePlace, text: string) => Promise<string | null>;
  readonly showCode: () => void;
  readonly fileSlots: Map<string, HTMLElement>;
  readonly redrawFile: Map<string, () => void>;
  readonly marks: Map<string, HTMLElement>;
  // the file of each comment that has a mark
  readonly paths: Map<string, string>;
};

export type Placed = Readonly<{
  current: readonly ShownThread[];
  lines: ReadonlyMap<string, readonly ShownThread[]>;
  files: ReadonlyMap<string, readonly ShownThread[]>;
  outdated: readonly ShownThread[];
  overall: readonly (HostComment | ShownReview)[];
}>;

const EMPTY: ThreadsBody = { url: "", threads: [], comments: [], reviews: [] };

type HostRead = Readonly<{ runId: string; body: ThreadsBody; error: string | null }>;
// What GitHub last said of each repository's pull request.
let hostReads: ReadonlyMap<string, HostRead> = new Map();
// The read under way for each repository, the one started last where two overlap.
const newestRead = new Map<string, Promise<void>>();
const readBody = (repo: string): ThreadsBody => hostReads.get(repo)?.body ?? EMPTY;
// The same, with each thread where its lines stand in the code on screen.
const readPlaced = (repo: string): ThreadsBody => {
  const body = readBody(repo);
  return shownView?.repo === repo ? followThreads(body, shownView.moves) : body;
};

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
  // the pull request's address; "" while GitHub could not be read
  url: string;
  // why GitHub could not be read, or null
  error: string | null;
  threads: readonly CardThread[];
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
  // reads the run's comments again
  refresh: () => Promise<unknown>;
  // runs a press that leads to another place, so that Back undoes it as one step
  step: (jump: () => unknown) => unknown;
  // another repository is on screen, or what is known of it changed
  placeChanged: () => void;
}>;
let panel: PanelLink | null = null;
export const linkPanel = (link: PanelLink): void => {
  panel = link;
};
// Reading a pull request can store a newer head, which moves the questions on its code.
export const refreshQuestions = async (): Promise<void> => {
  await panel?.refresh();
};
export const takeStep = (jump: () => unknown): unknown =>
  panel === null ? jump() : panel.step(jump);
export const tellPlaceChanged = (): void => panel?.placeChanged();
export const showSentInPanel = (audience: Audience, id: string): unknown =>
  panel?.showSent(audience, id);

type PlacedQuestion = Readonly<{ question: AgentQuestion; at: CodeNow }>;
export type PlacedQuestions = Readonly<{
  current: readonly PlacedQuestion[];
  lines: ReadonlyMap<string, readonly PlacedQuestion[]>;
  files: ReadonlyMap<string, readonly PlacedQuestion[]>;
}>;

const isAgentQuestion = (c: ShownComment): c is AgentQuestion =>
  c.audience === "agent" && c.anchor !== undefined && "path" in c.anchor;

// The server says where each question's code stands in the run's code now, or that it is outdated.
export const placeQuestions = (
  comments: readonly ShownComment[],
  { repo }: Pick<ThreadsView, "repo">,
): PlacedQuestions => {
  const current = comments
    .filter(isAgentQuestion)
    .filter((question) => question.anchor.repo === repo)
    .flatMap((question) => (question.now === null ? [] : [{ question, at: question.now }]));
  return {
    current,
    lines: Map.groupBy(
      current.filter(({ at }) => at.endLine !== null),
      ({ at }) => at.path,
    ),
    files: Map.groupBy(
      current.filter(({ at }) => at.endLine === null),
      ({ at }) => at.path,
    ),
  };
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

// GitHub tells a thread's place in the pull request, and the code on screen may have been edited
// since. A thread whose lines or file changed here is told as an outdated one, with GitHub's code.
export const followThreads = (body: ThreadsBody, moves: Changes): ThreadsBody => {
  const follow = (thread: ShownThread): ShownThread => {
    const moved = moves.get(thread.path);
    if (thread.outdated || moved === undefined) return thread;
    const { path } = moved;
    if (path === null) return { ...thread, outdated: true };
    const { start, end } = threadLines(thread);
    // the old side is the code before the run, which no edit moves
    if (end === null || thread.side === "old") return { ...thread, path };
    const from = { path: thread.path, startLine: start ?? end, endLine: end };
    const now = followLines(from, moves);
    if (now === null) return { ...thread, outdated: true };
    const startLine = start === null ? null : now.startLine;
    return { ...thread, path, startLine, line: now.endLine, originalLine: now.endLine };
  };
  return { ...body, threads: body.threads.map(follow) };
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
export const goToMark = async (view: ThreadsView, id: string): Promise<void> => {
  const path = view.paths.get(id);
  if (path === undefined || !view.hasDiff) return;
  view.showCode();
  const node = view.marks.get(id);
  const line = annotateLines(view, path).find(({ metadata }) => metadata.node === node);
  await view.showLine(path, line ?? null, () => {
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
    reply: card.reply && { ...card.reply, ...askAbout(repo, thread) },
  };
};

const listTeamThreads = (repo: string, { runId, body }: HostRead): readonly CardThread[] => {
  const { overall, current, outdated } = placeThreads(
    shownView?.repo === repo ? followThreads(body, shownView.moves) : body,
  );
  const base = pullRequestPath(runId, repo);
  return [
    ...overall.map((comment) => fromHostComment(comment, base)),
    ...[...current, ...outdated].map((thread) => hostCard(runId, repo, thread)),
  ];
};

const showTeam = (): void =>
  panel?.showTeam(
    [...hostReads].map(([repo, read]) => ({
      repo,
      url: read.body.url,
      error: read.error,
      threads: listTeamThreads(repo, read),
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

const markQuestion = ({ question: q, at }: PlacedQuestion): Marked => ({
  id: q.id,
  path: at.path,
  audience: "agent",
  author: authorOf(q.thread[0] ?? { by: "user" }, { you, people }),
  words: q.text,
  count: q.thread.length,
  isResolved: q.resolvedAt !== undefined,
});

const drawMarks = (view: ThreadsView): void => {
  const placed = placeThreads(readPlaced(view.repo));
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
    const onFile = [
      ...(placed.files.get(path) ?? []).map(({ id }) => id),
      ...(questions.files.get(path) ?? []).map(({ question }) => question.id),
    ];
    slot.replaceChildren(...onFile.flatMap((id) => view.marks.get(id) ?? []));
  }
  for (const redraw of view.redrawFile.values()) redraw();
};

// The marks and the Team list read the same state, so they are drawn together.
export const drawThreads = (): void => {
  if (shownView !== null) drawMarks(shownView);
  showTeam();
};

// The marks under a file's lines.
export const annotateLines = (view: ThreadsView, path: string): ThreadAnnotation[] => {
  const threads = placeThreads(readPlaced(view.repo)).lines.get(path) ?? [];
  const fromGitHub = threads.flatMap((thread): ThreadAnnotation[] => {
    const node = view.marks.get(thread.id);
    const { end } = threadLines(thread);
    if (node === undefined || end === null) return [];
    const side = thread.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: end, metadata: { node } }];
  });
  const asked = placeQuestions(agentComments, view).lines.get(path) ?? [];
  const fromYok = asked.flatMap(({ question: { id, anchor }, at }): ThreadAnnotation[] => {
    const node = view.marks.get(id);
    if (node === undefined || at.endLine === null) return [];
    const side = "side" in anchor && anchor.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: at.endLine, metadata: { node } }];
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

const readThreads = (
  runId: string,
  repo: string,
  isLatest: boolean,
): Promise<ThreadsBody | string> => {
  const url = `${pullRequestPath(runId, repo)}/threads${isLatest ? "?latest" : ""}`;
  return fetchSignedIn(url)
    .then(async (res) => (res.ok ? ((await res.json()) as ThreadsBody) : await res.text()))
    .catch(() => "the yok server did not answer");
};

// Reads as the run's page opens, on tab open, on Refresh, after a post and for an address that names a
// comment not read yet; never on a timer. Of two reads that overlap, the one started last is kept, and
// both end once it shows. isLatest: the server looks for a newer head too,
// for a page that has not drawn the pull request, which brings one itself.
export const loadThreads = (
  runId: string,
  repo: string,
  { isLatest = false }: Readonly<{ isLatest?: boolean }> = {},
): Promise<void> => {
  const load: Promise<void> = readThreads(runId, repo, isLatest).then((read) => {
    const newest = newestRead.get(repo);
    if (newest !== load) return newest;
    newestRead.delete(repo);
    const [body, error] = typeof read === "string" ? [EMPTY, read] : [read, null];
    hostReads = new Map([...hostReads, [repo, { runId, body, error }]]);
    drawThreads();
  });
  newestRead.set(repo, load);
  return load;
};

// As the page opens, both the panel and an address that names a comment want the comments.
export const joinThreads = (...args: Parameters<typeof loadThreads>): Promise<void> =>
  newestRead.get(args[1]) ?? loadThreads(...args);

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

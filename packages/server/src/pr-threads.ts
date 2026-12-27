/// <reference lib="dom" />
import type { Comment } from "@yok/sdk/internal";
import {
  type Audience,
  type CardActions,
  type CardThread,
  drawCard,
  drawPanel,
  el,
  fromHostComment,
  fromHostThread,
  fromYokComment,
  type PanelSection,
  type ShownComment,
  showCard,
} from "./comment-card.ts";
import { fetchSignedIn } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type ShownThread = ThreadsBody["threads"][number];
type HostComment = ThreadsBody["comments"][number];
type ShownReview = ThreadsBody["reviews"][number];
type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { repo: string }>;
// An agent comment on the pull request's code: a question asked from the PR tab.
export type AgentQuestion = ShownComment & Readonly<{ anchor: CodeAnchor }>;

// One line thread under its line, as FileDiff's lineAnnotations take it.
export type ThreadAnnotation = {
  side: "additions" | "deletions";
  lineNumber: number;
  metadata: { node: HTMLElement };
};

// One repository's GitHub threads on the PR tab. pr-page.ts places prSlot, panel and each file's
// slot, hands over its "Hide comments in code" button, and registers how to redraw and open a file.
export type ThreadsView = {
  readonly runId: string;
  readonly repo: string;
  // the PR head the diff on screen was drawn from
  readonly head: string;
  // false with no checkout to diff: no line or file header to hang a thread on
  readonly hasDiff: boolean;
  // the questions asked on an earlier commit whose code the server found unchanged at this head
  readonly unchanged: ReadonlySet<string>;
  readonly root: HTMLElement;
  readonly toggle: HTMLButtonElement;
  readonly openFile: (path: string) => void;
  // brings the tab holding a card to the front: Code for a line or file thread drawn in the diff, Description otherwise
  readonly showTab: (tab: "description" | "code") => void;
  readonly prSlot: HTMLElement;
  readonly panel: HTMLElement;
  readonly fileSlots: Map<string, HTMLElement>;
  readonly redrawFile: Map<string, () => void>;
  readonly cards: Map<string, HTMLElement>;
  // each card's file, for Go to line; null for a whole-PR comment
  readonly paths: Map<string, string | null>;
  body: ThreadsBody;
  error: string | null;
  tab: Audience;
  codeComments: boolean;
  outdatedOpen: boolean;
};

export type Placed = Readonly<{
  current: readonly ShownThread[];
  lines: ReadonlyMap<string, readonly ShownThread[]>;
  files: ReadonlyMap<string, readonly ShownThread[]>;
  outdated: readonly ShownThread[];
  overall: readonly (HostComment | ShownReview)[];
}>;

const EMPTY: ThreadsBody = { threads: [], comments: [], reviews: [] };
const TAB_NOTES: Readonly<Record<Audience, string>> = {
  team: "Posted on GitHub. Your team can read these.",
  agent: "Between you and the run's agent. Never posted to GitHub.",
};
const EMPTY_TABS: Readonly<Record<Audience, string>> = {
  team: "No current comments.",
  agent: "Nothing current. Pick some code and press Ask agent.",
};

// The run's comments come from viewer.html's live stream and the refusal from the page, not from
// GitHub, so they outlive a repository pick; the view on screen redraws when either changes.
let agentComments: readonly ShownComment[] = [];
// you: the viewer's user id, or null with no sign-in; people: each author's name by user id
let you: string | null = null;
let people: Readonly<Record<string, string>> = {};
let agentRefusal: string | null = null;
let shownView: ThreadsView | null = null;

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

const markToggle = (view: ThreadsView): void => {
  const tip = view.codeComments ? "Hide comments in code" : "Show comments in code";
  view.toggle.dataset.tip = tip;
  view.toggle.setAttribute("aria-label", tip);
  view.toggle.setAttribute("aria-pressed", String(!view.codeComments));
};

// Hidden comments leave the diff and the file headers; whole-PR comments stay on Description and the panel keeps them all.
export const showCodeComments = (view: ThreadsView, shown: boolean): void => {
  view.codeComments = shown;
  view.root.classList.toggle("no-code-comments", !shown);
  markToggle(view);
  for (const redraw of view.redrawFile.values()) redraw();
};

// Opening a thread turns hidden comments back on, opens its file if it is folded, and rings its card.
const goToCard = (view: ThreadsView, id: string): void => {
  if (!view.codeComments) showCodeComments(view, true);
  const path = view.paths.get(id) ?? null;
  // with no checkout a line thread is drawn as a whole card on Description
  const inCode = path !== null && view.hasDiff;
  view.showTab(inCode ? "code" : "description");
  if (inCode) view.openFile(path);
  requestAnimationFrame(() => {
    const card = view.cards.get(id);
    if (card !== undefined) showCard(card);
  });
};

const snippetOf = (thread: ShownThread): string | null =>
  thread.diffHunk === "" ? null : thread.diffHunk;

const outdatedPlace = (place: string, commit: string): string =>
  `${place} · commit ${commit.slice(0, 7)}`;

// With no diff, a current thread names its place and shows GitHub's snippet of the code instead.
const hostCard = (view: ThreadsView, thread: ShownThread): CardThread =>
  fromHostThread(
    thread,
    pullRequestPath(view.runId, view.repo),
    thread.outdated ? outdatedPlace(placeLabel(thread), thread.originalCommit) : placeLabel(thread),
    thread.outdated || !view.hasDiff ? snippetOf(thread) : null,
  );

const questionCard = (view: ThreadsView, q: AgentQuestion, outdated: boolean): CardThread =>
  fromYokComment(q, {
    runId: view.runId,
    place: outdated
      ? outdatedPlace(questionLabel(q.anchor), q.anchor.commit)
      : questionLabel(q.anchor),
    goLabel: "Go to line",
    snippet: outdated && "snippet" in q.anchor && q.anchor.snippet !== "" ? q.anchor.snippet : null,
    chip: null,
    readers: { you, people },
    refusal: agentRefusal,
    waiting: null,
  });

const outdatedSection = (view: ThreadsView, threads: readonly CardThread[]): PanelSection => ({
  label: "Outdated",
  threads,
  mode: "inline",
  fold: {
    open: view.outdatedOpen,
    toggled: (open) => {
      view.outdatedOpen = open;
    },
  },
});

export const drawThreads = (view: ThreadsView): void => {
  const placed = placeThreads(view.body);
  const questions = placeQuestions(agentComments, view);
  const base = pullRequestPath(view.runId, view.repo);
  const overall = placed.overall.map((comment) => fromHostComment(comment, base));
  const current = placed.current.map((thread) => hostCard(view, thread));
  const asked = questions.current.map((q) => questionCard(view, q, false));
  // A post or resolve reads GitHub's threads again; a yok thread's change also arrives on the run's stream.
  const actions: CardActions = {
    changed: () => loadThreads(view),
    go: (thread) => goToCard(view, thread.id),
  };
  // A question's id (c3) never collides with GitHub's ids, which are numbers or node ids.
  view.cards.clear();
  view.paths.clear();
  for (const thread of [...overall, ...current, ...asked]) {
    view.cards.set(thread.id, drawCard(thread, "inline", actions));
  }
  for (const comment of placed.overall) view.paths.set(comment.id, null);
  for (const thread of placed.current) view.paths.set(thread.id, thread.path);
  for (const q of questions.current) view.paths.set(q.id, q.anchor.path);
  const loose = view.hasDiff ? [] : current;
  view.prSlot.replaceChildren(
    ...[...overall, ...loose].flatMap(({ id }) => view.cards.get(id) ?? []),
  );
  for (const [path, slot] of view.fileSlots) {
    const onFile = [...(placed.files.get(path) ?? []), ...(questions.files.get(path) ?? [])];
    slot.replaceChildren(...onFile.flatMap(({ id }) => view.cards.get(id) ?? []));
  }
  const team: readonly PanelSection[] = [
    { label: null, threads: [...overall, ...current], mode: "compact", fold: null },
    outdatedSection(
      view,
      placed.outdated.map((thread) => hostCard(view, thread)),
    ),
  ];
  const agent: readonly PanelSection[] = [
    { label: null, threads: asked, mode: "compact", fold: null },
    outdatedSection(
      view,
      questions.outdated.map((q) => questionCard(view, q, true)),
    ),
  ];
  const error =
    view.error === null
      ? []
      : [el("p", "send-error", `Could not read the pull request's comments: ${view.error}`)];
  drawPanel(view.panel, {
    tab: view.tab,
    notes: TAB_NOTES,
    empty: EMPTY_TABS,
    sections: { team: view.error === null ? team : [], agent },
    top: { team: error, agent: [] },
    focused: null,
    pick: (tab) => {
      view.tab = tab;
      drawThreads(view);
    },
    actions,
  });
  for (const redraw of view.redrawFile.values()) redraw();
};

// The current line threads under a file's lines; none while comments in code are hidden.
export const annotateLines = (view: ThreadsView, path: string): ThreadAnnotation[] => {
  if (!view.codeComments) return [];
  const threads = placeThreads(view.body).lines.get(path) ?? [];
  const fromGitHub = threads.flatMap((thread): ThreadAnnotation[] => {
    const node = view.cards.get(thread.id);
    const { end } = threadLines(thread);
    if (node === undefined || end === null) return [];
    const side = thread.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: end, metadata: { node } }];
  });
  const asked = placeQuestions(agentComments, view).lines.get(path) ?? [];
  const fromYok = asked.flatMap((q): ThreadAnnotation[] => {
    const node = view.cards.get(q.id);
    if (node === undefined || !("endLine" in q.anchor)) return [];
    const side = q.anchor.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: q.anchor.endLine, metadata: { node } }];
  });
  return [...fromGitHub, ...fromYok];
};

export const createThreadsView = (
  parts: Readonly<{
    runId: string;
    repo: string;
    head: string;
    hasDiff: boolean;
    unchanged: ReadonlySet<string>;
    root: HTMLElement;
    toggle: HTMLButtonElement;
    openFile: (path: string) => void;
    showTab: (tab: "description" | "code") => void;
  }>,
): ThreadsView => {
  const view: ThreadsView = {
    ...parts,
    prSlot: el("div", "pr-threads"),
    panel: el("aside", "pr-panel"),
    fileSlots: new Map(),
    redrawFile: new Map(),
    cards: new Map(),
    paths: new Map(),
    body: EMPTY,
    error: null,
    tab: "team",
    codeComments: true,
    outdatedOpen: false,
  };
  view.panel.setAttribute("aria-label", "Comments");
  view.toggle.disabled = false;
  view.toggle.onclick = () => showCodeComments(view, !view.codeComments);
  markToggle(view);
  shownView = view;
  return view;
};

// Reads on tab open, on Refresh and after a post; never on a timer.
export const loadThreads = async (view: ThreadsView): Promise<void> => {
  const path = `${pullRequestPath(view.runId, view.repo)}/threads`;
  const res = await fetchSignedIn(path).catch(() => null);
  if (res === null || !res.ok) {
    view.error = res === null ? "the yok server did not answer" : await res.text();
    view.body = EMPTY;
  } else {
    view.error = null;
    view.body = (await res.json()) as ThreadsBody;
  }
  drawThreads(view);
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
  if (shownView !== null) drawThreads(shownView);
};

// Why the agent takes no comment now, or null: Ask agent and the follow-up boxes read it.
export const setAgentRefusal = (reason: string | null): void => {
  if (reason === agentRefusal) return;
  agentRefusal = reason;
  if (shownView !== null) drawThreads(shownView);
};

export const readAgentRefusal = (): string | null => agentRefusal;

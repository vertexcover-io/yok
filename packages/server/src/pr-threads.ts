/// <reference lib="dom" />
import type { Comment } from "@yok/sdk/internal";
import { fetchSignedIn } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type ShownThread = ThreadsBody["threads"][number];
type ShownComment = ThreadsBody["comments"][number];
type ShownReview = ThreadsBody["reviews"][number];
type Tab = "humans" | "agent";
type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { repo: string }>;
// An agent comment on the pull request's code: a question asked from the PR tab.
export type AgentQuestion = Comment & Readonly<{ anchor: CodeAnchor }>;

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
  readonly prSlot: HTMLElement;
  readonly panel: HTMLElement;
  readonly fileSlots: Map<string, HTMLElement>;
  readonly redrawFile: Map<string, () => void>;
  readonly cards: Map<string, HTMLElement>;
  body: ThreadsBody;
  error: string | null;
  tab: Tab;
  codeComments: boolean;
  outdatedOpen: boolean;
};

export type Placed = Readonly<{
  current: readonly ShownThread[];
  lines: ReadonlyMap<string, readonly ShownThread[]>;
  files: ReadonlyMap<string, readonly ShownThread[]>;
  outdated: readonly ShownThread[];
  overall: readonly (ShownComment | ShownReview)[];
}>;

const EMPTY: ThreadsBody = { threads: [], comments: [], reviews: [] };
const REVIEW_VERDICTS: Readonly<Record<string, string>> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  DISMISSED: "Dismissed",
};
const TAB_NOTES: Readonly<Record<Tab, string>> = {
  humans: "Posted on GitHub. Your team can read these.",
  agent: "Between you and the agent. Never posted to GitHub.",
};
const QUESTION_STATUS: Readonly<Record<Comment["status"], string>> = {
  sent: "Sent",
  delivered: "With the agent",
  answered: "Answered",
  changed: "Changed",
  declined: "Declined",
};

// The run's comments come from viewer.html's live stream and the refusal from the page, not from
// GitHub, so they outlive a repository pick; the view on screen redraws when either changes.
let agentComments: readonly Comment[] = [];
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

const isAgentQuestion = (c: Comment): c is AgentQuestion =>
  c.audience === "agent" && c.anchor !== undefined && "repo" in c.anchor;

// A question is current on the commit it was asked on, and on a later head while the server finds
// its code unchanged there (ThreadsView.unchanged); nothing moves to a new line. The page never
// compares code itself: a question the server did not name is outdated.
export const placeQuestions = (
  comments: readonly Comment[],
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

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: readonly (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
};

export const pullRequestPath = (runId: string, repo: string): string =>
  `/runs/${encodeURIComponent(runId)}/pull-requests/${encodeURIComponent(repo)}`;

export const errorLine = (): HTMLParagraphElement => {
  const line = el("p", "send-error");
  line.setAttribute("role", "alert");
  return line;
};

// null when the post went out; otherwise the words to show, GitHub's own when it refused.
export const sendPost = async (url: string, body: unknown): Promise<string | null> => {
  try {
    const res = await fetchSignedIn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    return (await res.text()) || `the server answered ${res.status}`;
  } catch {
    return "the yok server did not answer; press Send again";
  }
};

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

// The Humans tab counts what is current: Outdated threads are left out.
export const countHumans = (placed: Placed): number =>
  placed.current.length + placed.overall.length;

// Under its own lines a card names only a range; one line needs no label.
export const rangeLabel = (thread: ShownThread): string | null => {
  const { start, end } = threadLines(thread);
  return start === null || start === end ? null : `Lines ${start}–${end}`;
};

export const placeLabel = (thread: ShownThread): string => {
  if (thread.onFile) return `${thread.path} · whole file`;
  const { start, end } = threadLines(thread);
  return `${thread.path}:${start === null || start === end ? end : `${start}-${end}`}`;
};

export const timeAgo = (at: string, now: Date): string => {
  const minutes = Math.floor((now.getTime() - new Date(at).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

export const describeReplies = (comments: readonly ShownComment[], now: Date): string => {
  const replies = comments.length - 1;
  const last = comments.at(-1);
  if (replies < 1 || last === undefined) return "No replies yet";
  return `${replies} ${replies === 1 ? "reply" : "replies"} · last ${timeAgo(last.createdAt, now)}`;
};

const isHttps = (value: string | null): boolean => /^https:\/\//i.test(value ?? "");

// GitHub text the server rendered as markdown with HTML off. A template parses it inert, so nothing
// loads: a link that is not https becomes its text, and a picture becomes a link to it, since the
// page makes no request off the yok server. A picture inside a link becomes its words, so the
// link still goes where it pointed.
export const parseGitHubHtml = (html: string): DocumentFragment => {
  const template = el("template");
  template.innerHTML = html;
  for (const image of template.content.querySelectorAll("img")) {
    const src = image.getAttribute("src");
    const words = image.getAttribute("alt") || src || "";
    const linked = isHttps(src) && image.closest("a") === null;
    image.replaceWith(linked ? Object.assign(el("a", "", words), { href: src }) : words);
  }
  for (const link of template.content.querySelectorAll("a")) {
    if (isHttps(link.getAttribute("href"))) {
      Object.assign(link, { target: "_blank", rel: "noreferrer" });
      continue;
    }
    link.replaceWith(link.textContent ?? "");
  }
  return template.content;
};

const drawMarkdown = (html: string): HTMLElement => el("div", "md", parseGitHubHtml(html));

const drawByline = (comment: Readonly<{ author: string; createdAt: string }>): HTMLElement => {
  const when = el("span", "when", timeAgo(comment.createdAt, new Date()));
  when.title = new Date(comment.createdAt).toLocaleString();
  const avatar = el("span", "avatar", (comment.author[0] ?? "?").toUpperCase());
  return el("span", "byline", avatar, el("span", "who", comment.author), when);
};

// The full-width box under a GitHub card. replyTo is the id of the comment that opened a review
// thread; null answers a whole-PR comment with a new conversation comment, since GitHub has no
// replies there.
const drawReplyBox = (view: ThreadsView, replyTo: string | null): HTMLFormElement => {
  const input = el("input");
  input.placeholder = "Write a reply";
  input.setAttribute("aria-label", "Write a reply");
  const error = errorLine();
  const form = el("form", "reply-box", input, error);
  const base = pullRequestPath(view.runId, view.repo);
  const url =
    replyTo === null
      ? `${base}/comments`
      : `${base}/comments/${encodeURIComponent(replyTo)}/replies`;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (body === "") return;
    input.disabled = true;
    const failed = await sendPost(url, { body });
    input.disabled = false;
    if (failed !== null) {
      error.textContent = failed;
      return;
    }
    await loadThreads(view);
  };
  return form;
};

// GitHub resolves review threads only.
const drawResolveFoot = (view: ThreadsView, thread: ShownThread): HTMLElement => {
  const button = el("button", "btn", thread.resolved ? "Unresolve" : "Resolve comment");
  button.type = "button";
  const error = errorLine();
  button.onclick = async () => {
    button.disabled = true;
    const url = `${pullRequestPath(view.runId, view.repo)}/threads/${encodeURIComponent(thread.id)}/resolve`;
    const failed = await sendPost(url, { resolved: !thread.resolved });
    button.disabled = false;
    if (failed !== null) {
      error.textContent = failed;
      return;
    }
    await loadThreads(view);
  };
  const note = thread.resolved ? [el("span", "hint", "Resolved")] : [];
  return el("div", "card-foot", button, ...note, error);
};

// A resolved thread folds to its author line, with no reply box.
const drawThreadCard = (
  view: ThreadsView,
  thread: ShownThread,
  head: string | null,
  above: readonly HTMLElement[] = [],
): HTMLElement => {
  const [first, ...replies] = thread.comments;
  const top = [...(head === null ? [] : [el("div", "card-head", head)]), ...above];
  const foot = drawResolveFoot(view, thread);
  if (first === undefined) return el("div", "card thread", ...top, foot);
  if (thread.resolved) return el("div", "card thread", ...top, drawByline(first), foot);
  return el(
    "div",
    "card thread",
    ...top,
    drawByline(first),
    drawMarkdown(first.html),
    ...replies.map((reply) => el("div", "msg", drawByline(reply), drawMarkdown(reply.html))),
    drawReplyBox(view, first.id),
    foot,
  );
};

const drawCurrentCard = (view: ThreadsView, thread: ShownThread): HTMLElement => {
  const card = drawThreadCard(view, thread, thread.onFile ? null : rangeLabel(thread));
  card.classList.add("inline");
  return card;
};

const drawCommentCard = (view: ThreadsView, comment: ShownComment | ShownReview): HTMLElement => {
  const verdict = "state" in comment ? REVIEW_VERDICTS[comment.state] : undefined;
  const chip = verdict === undefined ? [] : [el("span", "chip", verdict)];
  return el(
    "div",
    "card thread inline",
    drawByline(comment),
    ...chip,
    drawMarkdown(comment.html),
    drawReplyBox(view, null),
  );
};

const snippetOf = (thread: ShownThread): HTMLElement[] =>
  thread.diffHunk === "" ? [] : [el("pre", "snippet", thread.diffHunk)];

const drawOutdatedCard = (view: ThreadsView, thread: ShownThread): HTMLElement =>
  drawThreadCard(
    view,
    thread,
    `${placeLabel(thread)} · commit ${thread.originalCommit.slice(0, 7)}`,
    snippetOf(thread),
  );

// With no diff, a current thread names its place and shows GitHub's snippet of the code instead.
const drawPlacedCard = (view: ThreadsView, thread: ShownThread): HTMLElement =>
  view.hasDiff
    ? drawCurrentCard(view, thread)
    : drawThreadCard(view, thread, placeLabel(thread), snippetOf(thread));

// The same rule as viewer.html's authorName: an entry with no user id comes from an ungated server.
const questionAuthor = (entry: AgentQuestion["thread"][number]): string => {
  if (entry.by === "agent") return "Agent";
  if (entry.userId === undefined || entry.userId === you) return "You";
  return people[entry.userId] ?? "A teammate";
};

const drawQuestionByline = (entry: AgentQuestion["thread"][number]): HTMLElement => {
  const byline = drawByline({ author: questionAuthor(entry), createdAt: entry.at });
  if (entry.by === "agent") byline.querySelector(".avatar")?.classList.add("agent");
  return byline;
};

// Words typed into yok, by a person or the agent: shown as text, never parsed as HTML.
const drawWords = (text: string): HTMLElement => el("div", "md words-full", text);

const drawQuestionReply = (view: ThreadsView, q: AgentQuestion): HTMLFormElement => {
  const input = el("input");
  input.placeholder = "Ask a follow-up";
  input.setAttribute("aria-label", `Reply to ${q.id}`);
  input.disabled = agentRefusal !== null;
  input.title = agentRefusal ?? "";
  const error = errorLine();
  const form = el("form", "reply-box", input, error);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text === "") return;
    const url = `/runs/${encodeURIComponent(view.runId)}/comments/${encodeURIComponent(q.id)}/reply`;
    input.disabled = true;
    const failed = await sendPost(url, { text });
    input.disabled = false;
    if (failed !== null) {
      error.textContent = failed;
      return;
    }
    input.value = "";
  };
  return form;
};

// Purple, each agent reply on its own background. A current card sits under its lines (naming a
// range only when it covers more than one) or above its file; an outdated one shows its place, the
// commit and the code as it was asked about.
const drawQuestionCard = (view: ThreadsView, q: AgentQuestion, outdated: boolean): HTMLElement => {
  const range =
    "startLine" in q.anchor && q.anchor.startLine !== q.anchor.endLine
      ? `Lines ${q.anchor.startLine}–${q.anchor.endLine}`
      : null;
  const head = outdated
    ? `${questionLabel(q.anchor)} · commit ${q.anchor.commit.slice(0, 7)}`
    : range;
  const code =
    outdated && "snippet" in q.anchor && q.anchor.snippet !== ""
      ? [el("pre", "snippet", q.anchor.snippet)]
      : [];
  const [first, ...replies] = q.thread;
  const card = el(
    "div",
    outdated ? "card thread agent" : "card thread agent inline",
    ...(head === null ? [] : [el("div", "card-head", head)]),
    ...code,
    ...(first === undefined ? [] : [drawQuestionByline(first), drawWords(first.text)]),
    ...replies.map((entry) =>
      el("div", `msg ${entry.by}`, drawQuestionByline(entry), drawWords(entry.text)),
    ),
    el("span", `status s-${q.status}`, QUESTION_STATUS[q.status]),
    drawQuestionReply(view, q),
  );
  card.dataset.question = q.id;
  return card;
};

const markToggle = (view: ThreadsView): void => {
  const tip = view.codeComments ? "Hide comments in code" : "Show comments in code";
  view.toggle.dataset.tip = tip;
  view.toggle.setAttribute("aria-label", tip);
  view.toggle.setAttribute("aria-pressed", String(!view.codeComments));
};

// Hidden comments leave the diff, the file headers and the top of the changes; the panel keeps them.
export const showCodeComments = (view: ThreadsView, shown: boolean): void => {
  view.codeComments = shown;
  view.root.classList.toggle("no-code-comments", !shown);
  markToggle(view);
  for (const redraw of view.redrawFile.values()) redraw();
};

// Opening a thread turns hidden comments back on and opens its file if it is folded.
const goToCard = (view: ThreadsView, id: string, path: string | null): void => {
  if (!view.codeComments) showCodeComments(view, true);
  if (path !== null) view.openFile(path);
  requestAnimationFrame(() =>
    view.cards.get(id)?.scrollIntoView({ block: "center", behavior: "smooth" }),
  );
};

const flatten = (body: string): string => body.replace(/[`*]/g, "").replace(/\s+/g, " ").trim();

const drawEntry = (
  head: string,
  first: ShownComment | ShownReview | undefined,
  meta: string | null,
): HTMLButtonElement => {
  const words =
    first === undefined ? [] : [drawByline(first), el("span", "words", flatten(first.body))];
  const metaLine = meta === null ? [] : [el("span", "meta", meta)];
  const item = el("button", "card item", el("span", "card-head", head), ...words, ...metaLine);
  item.type = "button";
  return item;
};

const drawCommentEntry = (view: ThreadsView, comment: ShownComment | ShownReview): HTMLElement => {
  const item = drawEntry("Whole PR", comment, null);
  item.onclick = () => goToCard(view, comment.id, null);
  return item;
};

const drawThreadEntry = (view: ThreadsView, thread: ShownThread): HTMLElement => {
  const replies = describeReplies(thread.comments, new Date());
  const meta = thread.resolved ? `Resolved · ${replies}` : replies;
  const item = drawEntry(placeLabel(thread), thread.comments[0], meta);
  item.onclick = () => goToCard(view, thread.id, thread.path);
  return item;
};

const drawQuestionEntry = (view: ThreadsView, q: AgentQuestion): HTMLElement => {
  const replies = q.thread.length - 1;
  const last = q.thread.at(-1);
  const meta =
    replies < 1 || last === undefined
      ? QUESTION_STATUS[q.status]
      : `${replies} ${replies === 1 ? "reply" : "replies"} · last ${timeAgo(last.at, new Date())}`;
  const item = el(
    "button",
    "card item agent",
    el("span", "card-head", questionLabel(q.anchor)),
    el("span", "words", flatten(q.text)),
    el("span", "meta", meta),
  );
  item.type = "button";
  item.onclick = () => goToCard(view, q.id, q.anchor.path);
  return item;
};

const drawOutdated = (view: ThreadsView, cards: readonly HTMLElement[]): HTMLElement => {
  const section = el(
    "details",
    "outdated",
    el("summary", "", `Outdated (${cards.length})`),
    ...cards,
  );
  section.open = view.outdatedOpen;
  section.ontoggle = () => {
    view.outdatedOpen = section.open;
  };
  return section;
};

// Tab counts cover current questions only.
const listQuestions = (view: ThreadsView): readonly HTMLElement[] => {
  const { current, outdated } = placeQuestions(agentComments, view);
  const entries = current.map((q) => drawQuestionEntry(view, q));
  const shown =
    entries.length === 0
      ? [el("p", "empty", "Nothing current. Pick some code and press Ask agent.")]
      : entries;
  if (outdated.length === 0) return shown;
  return [
    ...shown,
    drawOutdated(
      view,
      outdated.map((q) => drawQuestionCard(view, q, true)),
    ),
  ];
};

const listEntries = (view: ThreadsView, placed: Placed): readonly HTMLElement[] => {
  if (view.tab === "agent") return listQuestions(view);
  if (view.error !== null) {
    return [el("p", "send-error", `Could not read the pull request's comments: ${view.error}`)];
  }
  const entries = [
    ...placed.overall.map((comment) => drawCommentEntry(view, comment)),
    ...placed.current.map((thread) => drawThreadEntry(view, thread)),
  ];
  const shown = entries.length === 0 ? [el("p", "empty", "No current comments.")] : entries;
  if (placed.outdated.length === 0) return shown;
  return [
    ...shown,
    drawOutdated(
      view,
      placed.outdated.map((thread) => drawOutdatedCard(view, thread)),
    ),
  ];
};

const drawTab = (
  view: ThreadsView,
  placed: Placed,
  tab: Tab,
  label: string,
  count: number,
): HTMLButtonElement => {
  const button = el("button", "", `${label} `, el("span", "count", String(count)));
  button.type = "button";
  button.dataset.tab = tab;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(view.tab === tab));
  button.onclick = () => {
    view.tab = tab;
    drawPanel(view, placed);
  };
  return button;
};

const drawPanel = (view: ThreadsView, placed: Placed): void => {
  const asked = placeQuestions(agentComments, view).current.length;
  const tabs = el(
    "div",
    "threads-tabs",
    drawTab(view, placed, "humans", "Humans", countHumans(placed)),
    drawTab(view, placed, "agent", "Agent", asked),
  );
  tabs.setAttribute("role", "tablist");
  view.panel.replaceChildren(
    tabs,
    el("p", "tab-note", TAB_NOTES[view.tab]),
    el("div", "threads-body", ...listEntries(view, placed)),
  );
};

export const drawThreads = (view: ThreadsView): void => {
  const placed = placeThreads(view.body);
  const overall = placed.overall.map(
    (comment) => [comment.id, drawCommentCard(view, comment)] as const,
  );
  const current = placed.current.map(
    (thread) => [thread.id, drawPlacedCard(view, thread)] as const,
  );
  // A question's id (c3) never collides with GitHub's ids, which are numbers or node ids.
  const questions = placeQuestions(agentComments, view);
  const asked = questions.current.map((q) => [q.id, drawQuestionCard(view, q, false)] as const);
  view.cards.clear();
  for (const [id, card] of [...overall, ...current, ...asked]) view.cards.set(id, card);
  const loose = view.hasDiff ? [] : current;
  view.prSlot.replaceChildren(...[...overall, ...loose].map(([, card]) => card));
  for (const [path, slot] of view.fileSlots) {
    const onFile = [...(placed.files.get(path) ?? []), ...(questions.files.get(path) ?? [])];
    slot.replaceChildren(...onFile.flatMap(({ id }) => view.cards.get(id) ?? []));
  }
  drawPanel(view, placed);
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
  }>,
): ThreadsView => {
  const view: ThreadsView = {
    ...parts,
    prSlot: el("div", "pr-threads"),
    panel: el("aside", "pr-panel"),
    fileSlots: new Map(),
    redrawFile: new Map(),
    cards: new Map(),
    body: EMPTY,
    error: null,
    tab: "humans",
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
    comments: readonly Comment[];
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

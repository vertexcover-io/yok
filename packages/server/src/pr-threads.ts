/// <reference lib="dom" />
import { fetchSignedIn } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type ShownThread = ThreadsBody["threads"][number];
type ShownComment = ThreadsBody["comments"][number];
type ShownReview = ThreadsBody["reviews"][number];
type Tab = "humans" | "agent";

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

const byPlace = (a: ShownThread, b: ShownThread): number =>
  a.path === b.path ? (a.originalLine ?? 0) - (b.originalLine ?? 0) : a.path.localeCompare(b.path);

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
export const rangeLabel = (thread: ShownThread): string | null =>
  thread.startLine === null || thread.startLine === thread.originalLine
    ? null
    : `Lines ${thread.startLine}–${thread.originalLine}`;

export const placeLabel = (thread: ShownThread): string => {
  if (thread.onFile) return `${thread.path} · whole file`;
  const end = thread.originalLine;
  const start = thread.startLine ?? end;
  return `${thread.path}:${start === end ? end : `${start}-${end}`}`;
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

// The server renders markdown with HTML off. A template parses it inert, so nothing loads before
// every link and picture that is not https is taken out.
const drawMarkdown = (html: string): HTMLElement => {
  const template = el("template");
  template.innerHTML = html;
  for (const link of template.content.querySelectorAll("a")) {
    if (isHttps(link.getAttribute("href"))) {
      Object.assign(link, { target: "_blank", rel: "noreferrer" });
      continue;
    }
    link.replaceWith(link.textContent ?? "");
  }
  for (const image of template.content.querySelectorAll("img")) {
    if (!isHttps(image.getAttribute("src"))) image.remove();
  }
  return el("div", "md", template.content);
};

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

const drawOutdatedCard = (view: ThreadsView, thread: ShownThread): HTMLElement => {
  const code = thread.diffHunk === "" ? [] : [el("pre", "snippet", thread.diffHunk)];
  return drawThreadCard(
    view,
    thread,
    `${placeLabel(thread)} · commit ${thread.originalCommit.slice(0, 7)}`,
    code,
  );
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

const drawOutdated = (view: ThreadsView, threads: readonly ShownThread[]): HTMLElement => {
  const section = el(
    "details",
    "outdated",
    el("summary", "", `Outdated (${threads.length})`),
    ...threads.map((thread) => drawOutdatedCard(view, thread)),
  );
  section.open = view.outdatedOpen;
  section.ontoggle = () => {
    view.outdatedOpen = section.open;
  };
  return section;
};

const listEntries = (view: ThreadsView, placed: Placed): readonly HTMLElement[] => {
  if (view.error !== null) {
    return [el("p", "send-error", `Could not read the pull request's comments: ${view.error}`)];
  }
  if (view.tab === "agent") return [el("p", "empty", "No agent comments yet.")];
  const entries = [
    ...placed.overall.map((comment) => drawCommentEntry(view, comment)),
    ...placed.current.map((thread) => drawThreadEntry(view, thread)),
  ];
  const shown = entries.length === 0 ? [el("p", "empty", "No current comments.")] : entries;
  return placed.outdated.length === 0 ? shown : [...shown, drawOutdated(view, placed.outdated)];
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

// The Agent tab stays empty until agent comments come; its count is 0.
const drawPanel = (view: ThreadsView, placed: Placed): void => {
  const tabs = el(
    "div",
    "threads-tabs",
    drawTab(view, placed, "humans", "Humans", countHumans(placed)),
    drawTab(view, placed, "agent", "Agent", 0),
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
    (thread) => [thread.id, drawCurrentCard(view, thread)] as const,
  );
  view.cards.clear();
  for (const [id, card] of [...overall, ...current]) view.cards.set(id, card);
  view.prSlot.replaceChildren(...overall.map(([, card]) => card));
  for (const [path, slot] of view.fileSlots) {
    const onFile = placed.files.get(path) ?? [];
    slot.replaceChildren(...onFile.flatMap((thread) => view.cards.get(thread.id) ?? []));
  }
  drawPanel(view, placed);
  for (const redraw of view.redrawFile.values()) redraw();
};

// The current line threads under a file's lines; none while comments in code are hidden.
export const annotateLines = (view: ThreadsView, path: string): ThreadAnnotation[] => {
  if (!view.codeComments) return [];
  const threads = placeThreads(view.body).lines.get(path) ?? [];
  return threads.flatMap((thread): ThreadAnnotation[] => {
    const node = view.cards.get(thread.id);
    if (node === undefined || thread.originalLine === null) return [];
    const side = thread.side === "old" ? "deletions" : "additions";
    return [{ side, lineNumber: thread.originalLine, metadata: { node } }];
  });
};

export const createThreadsView = (
  parts: Readonly<{
    runId: string;
    repo: string;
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

/// <reference lib="dom" />
import type { Comment, CommentDraft } from "@yok/sdk/internal";
import DOMPurify, { type Config } from "dompurify";
import type { PlacedComment } from "./comment-places.ts";
import { drawDiagrams, isHttps } from "./diagrams.ts";
import {
  fetchSignedIn,
  firstName,
  formatDuration,
  formatFullMoment,
  formatMessageTime,
  lineIcon,
  statusMark,
} from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";
import type { SavedChange } from "./viewer.ts";

// The run page's one comment card and the side panel that lists them all. viewer.html loads this file
// as /assets/comment-card.js, and pr-page.js imports it from that address, so every tab runs one copy.

export type Audience = "agent" | "team";
type Entry = Comment["thread"][number];
// A yok comment as GET /runs/:id/comments and the stream send it: each entry's markdown rendered.
// saved: the change it asks for that nobody has started, or null
export type ShownComment = Omit<PlacedComment, "thread"> &
  Readonly<{
    saved: SavedChange | null;
    thread: readonly (Entry & Readonly<{ html: string }>)[];
  }>;
type HostThread = ThreadsBody["threads"][number];
type HostComment = ThreadsBody["comments"][number] | ThreadsBody["reviews"][number];

export type CardMessage = Readonly<{
  author: string;
  agent: boolean;
  // a GitHub app wrote it
  bot?: boolean;
  at: string | null;
  // markdown the server rendered with HTML off; null shows text as typed (an unsent draft)
  html: string | null;
  text: string;
}>;
export type CardReply = Readonly<{
  url: string;
  // the yok reply route takes { text }, the git host's routes { body }
  field: "text" | "body";
  placeholder: string;
  // why the box is shut, or null
  refusal: string | null;
  // on a line of the pull request's code: the same words, asked of the run's agent instead
  ask?: CardAsk;
}>;
export type CardAsk = Readonly<{
  // null when the question went out, else why it did not
  post: (text: string) => Promise<string | null>;
  // why the agent takes no question now, or null
  refusal: string | null;
}>;
// since: when the words that wait were written, or null when no reply will come
type AwaitedReply = Readonly<{ label: string; isMoving: boolean; since: string | null }>;
export type CardThread = Readonly<{
  id: string;
  audience: Audience;
  // what the thread is on, such as "Entire run", "plan.md · Approach" or "yok:feat-x"
  place: string;
  // what a press on the place does; null when the comment has no place to go to
  goLabel: string | null;
  // the code as it was, on an outdated thread
  snippet: string | null;
  // the file's words or the first line of code the thread is on
  quote?: string | null;
  // on words of a file, whose card says when the agent has them
  isOnWords?: boolean;
  // the number its words carry in the file
  number?: number | null;
  // a review's verdict, or a yok comment's kind: Delete, Replace, Approved
  chip: string | null;
  messages: readonly CardMessage[];
  status: Readonly<{ key: string; label: string }>;
  // what stands where the agent's reply will be, or null when none is on its way. isMoving: false
  // while nothing can happen, so the dots never promise a reply that cannot come
  awaited?: AwaitedReply | null;
  // what the comment was made on is gone
  outdated: boolean;
  resolved: boolean;
  resolveUrl: string | null;
  reply: CardReply | null;
}>;
// changed: read again after the card posted a reply or a resolve; go: show the thread's inline card;
// copyLink: answers whether the thread's address was copied
export type CardActions = Readonly<{
  changed: (thread: CardThread) => unknown;
  go: (thread: CardThread) => unknown;
  copyLink: (thread: CardThread) => Promise<boolean>;
}>;
export type Readers = Readonly<{ you: string | null; people: Readonly<Record<string, string>> }>;
export type YokPlace = Readonly<{
  runId: string;
  place: string;
  goLabel: string | null;
  snippet: string | null;
  chip: string | null;
  readers: Readers;
  // why the server takes no agent comment now; a team thread's box never reads it
  refusal: string | null;
  // why the agent has not read it yet: its open menu's reason, else the delivery's while the comment is
  // not delivered, or null
  waiting: string | null;
}>;
export type PanelSection = Readonly<{
  label: string | null;
  threads: readonly CardThread[];
  // a folded <details> section such as Outdated, or null for an open list
  fold: Readonly<{ open: boolean; toggled: (open: boolean) => void }> | null;
}>;
export type PanelView = Readonly<{
  tab: Audience;
  // false while only one tab has anything to show
  hasTabs: boolean;
  sections: Readonly<Record<Audience, readonly PanelSection[]>>;
  // the comments made elsewhere too: the tabs count them, and a reply one waits for may come before
  // a person looks
  known: readonly CardThread[];
  // the page's own card for a comment not sent yet, or null for the shared one
  draw: (thread: CardThread) => HTMLElement | null;
  // what stands after the last card of each tab
  after: Readonly<Record<Audience, readonly HTMLElement[]>>;
  focused: string | null;
  pick: (tab: Audience) => void;
  actions: CardActions;
}>;

const YOK_STATUS: Readonly<Record<Comment["status"], string>> = {
  sent: "Sending",
  delivered: "Waiting for a reply",
  requested: "Change requested",
  answered: "Answered",
  changed: "Changed",
  declined: "Declined",
};
const REVIEW_VERDICTS: Readonly<Record<string, string>> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  DISMISSED: "Dismissed",
};
const ON_GITHUB = { key: "github", label: "" } as const;
const RING_MS = 2200;
const COPIED_MS = 2000;

// Each card's reply box state, kept across redraws: the run's stream redraws often.
const typed = new Map<string, string>();
// which of a box's two buttons has its post out
const posting = new Map<string, "reply" | "ask">();
const sendErrors = new Map<string, string>();
let focusedReply: string | null = null;
// The threads that stand open. A person closes one by taking it out.
const opened = new Set<string>();
export const openCard = (id: string): void => {
  opened.add(id);
};
// the threads whose reply box a person asked for
const replying = new Set<string>();

// Words typed or a post under way keep a thread open, or a redraw would take them away.
const hasUnsent = (id: string): boolean =>
  (typed.get(id) ?? "") !== "" || posting.has(id) || sendErrors.has(id);

// The threads seen waiting for the agent. A wait opens its thread once, when it begins, so the answer
// never comes hidden and a person can still close it.
const waiting = new Set<string>();
// The long messages a person opened (true) or shortened again.
const shownWhole = new Map<string, boolean>();
const messageKey = (threadId: string, at: number): string => `${threadId} ${at}`;
const noteWait = ({ id, awaited, messages }: CardThread): void => {
  if (!awaited) {
    // the answer waited for shows in full
    if (waiting.delete(id)) shownWhole.set(messageKey(id, messages.length - 1), true);
    return;
  }
  if (waiting.has(id)) return;
  waiting.add(id);
  opened.add(id);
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

// A button whose post is out says what it is doing, with the spinner the .button[aria-busy] rule
// draws, and takes no second press; a null label puts its own label back.
export const markBusy = (button: HTMLButtonElement, label: string | null): void => {
  // an icon before the words stays
  const words = button.lastChild ?? button;
  button.dataset.idle ??= words.textContent ?? "";
  button.disabled = label !== null;
  words.textContent = label ?? button.dataset.idle;
  if (label === null) button.removeAttribute("aria-busy");
  else button.setAttribute("aria-busy", "true");
};

export const errorLine = (): HTMLParagraphElement => {
  const line = el("p", "send-error");
  line.setAttribute("role", "alert");
  return line;
};

type PostResult = Readonly<{ ok: true; res: Response }> | Readonly<{ ok: false; error: string }>;

const post = async (url: string, body: unknown): Promise<PostResult> => {
  try {
    const res = await fetchSignedIn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return { ok: true, res };
    return { ok: false, error: (await res.text()) || `the server answered ${res.status}` };
  } catch {
    return { ok: false, error: "the yok server did not answer; try again" };
  }
};

// null when the post went out; otherwise the words to show, GitHub's own when it refused.
export const sendPost = async (url: string, body: unknown): Promise<string | null> => {
  const posted = await post(url, body);
  return posted.ok ? null : posted.error;
};

// A new comment's id once it is stored, by yok or by GitHub, else why it was not.
export type Posted = Readonly<{ ok: true; id: string }> | Readonly<{ ok: false; error: string }>;

export const postYokComment = async (runId: string, draft: CommentDraft): Promise<Posted> => {
  const posted = await post(`/runs/${encodeURIComponent(runId)}/comments`, { comments: [draft] });
  if (!posted.ok) return posted;
  const { comments } = (await posted.res.json()) as { comments: readonly [Comment] };
  return { ok: true, id: comments[0].id };
};

export const postHostComment = async (url: string, body: unknown): Promise<Posted> => {
  const posted = await post(url, body);
  if (!posted.ok) return posted;
  const { comment } = (await posted.res.json()) as { comment: HostComment };
  return { ok: true, id: comment.id };
};

// ---- the box every new comment is written in, on a document and on a pull request

const COMPOSER_ID = "composer";
const COMPOSER_GAP = 16;

export type ComposerParts = Readonly<{
  title: string;
  // the words or the lines the comment is on, or null for the whole of what the title names
  quote: string | null;
  at: Readonly<{ left: number; top: number }>;
  // why the agent takes no comment now, or null
  refusal: string | null;
  // what happens to a comment for the agent now, or null before the run is read
  use: string | null;
  // null where the team cannot be written to, which leaves the agent
  team: Readonly<{ placeholder: string; send: string }> | null;
  post: (audience: Audience, text: string) => Promise<Posted>;
  // the comment is stored and the box is gone
  sent: (audience: Audience, id: string) => unknown;
  // the box is gone, its comment sent or not
  closed?: () => void;
}>;

let closeOpenComposer: (() => void) | null = null;

// Says in an open box what happens to a comment for the agent now, as the run moves on.
export const showMessageUse = (use: string): void => {
  const line = document.querySelector(`#${COMPOSER_ID} .message-use`);
  if (line !== null) line.textContent = use;
};

export const isComposerOpen = (): boolean => closeOpenComposer !== null;
// A box whose post is out stays, to show why the post failed.
export const closeComposer = (): void => closeOpenComposer?.();

const audienceOption = (value: Audience, label: string): HTMLInputElement => {
  const input = Object.assign(el("input"), { type: "radio", name: "audience", value });
  el("label", "", input, el("span", "seg-option", label));
  return input;
};

export const openComposer = (parts: ComposerParts): void => {
  const { refusal } = parts;
  // words already typed go along to the new place
  const words = document.querySelector<HTMLTextAreaElement>(`#${COMPOSER_ID} textarea`)?.value;
  closeComposer();
  if (isComposerOpen()) return;

  const toAgent = audienceOption("agent", "Agent");
  const toTeam = audienceOption("team", "Team");
  const audiences = el("div", "seg", ...[toAgent, toTeam].flatMap((i) => i.parentElement ?? []));
  audiences.id = "composerAudience";
  audiences.setAttribute("role", "radiogroup");
  audiences.setAttribute("aria-label", "To");
  const title = el("h3", "", parts.title);
  title.id = "composerTitle";
  const text = Object.assign(el("textarea"), { id: "composerText", value: words ?? "" });
  text.setAttribute("aria-label", "Your comment");
  const error = errorLine();
  const cancel = Object.assign(el("button", "button btn ghost", "Cancel"), { type: "button" });
  cancel.id = "composerCancel";
  const send = submitButton("Send");
  send.id = "sendNowBtn";
  send.classList.add("primary");
  const quote = el("blockquote", "quote", parts.quote ?? "");
  quote.id = "composerQuote";
  const off = el(
    "p",
    "agent-off",
    `The agent isn't taking comments: ${refusal?.split(": ").at(-1)}`,
  );
  off.id = "composerAgentOff";
  const use = el("p", "message-use", parts.use ?? "");
  const form = el(
    "form",
    "composer",
    el(
      "div",
      "composer-head",
      title,
      el("span", "hint", parts.team === null ? "To the agent" : "To"),
      ...(parts.team === null ? [] : [audiences]),
    ),
    ...(refusal === null ? [use] : [off]),
    ...(parts.quote === null ? [] : [quote]),
    text,
    error,
    el("div", "row", cancel, send),
  );
  form.id = COMPOSER_ID;
  form.setAttribute("aria-labelledby", title.id);

  const showAudience = (): void => {
    const team = toTeam.checked ? parts.team : null;
    form.classList.toggle("to-team", team !== null);
    form.classList.toggle("to-agent", team === null);
    use.hidden = team !== null;
    text.placeholder = team?.placeholder ?? "Ask or tell the agent…";
    send.textContent = team?.send ?? "Send ⌘↵";
  };
  toAgent.disabled = refusal !== null;
  // the line in the box shows the reason's last clause; this has it whole
  if (toAgent.parentElement !== null) toAgent.parentElement.title = refusal ?? "";
  (refusal === null || parts.team === null ? toAgent : toTeam).checked = true;
  const isShut = refusal !== null && parts.team === null;
  send.disabled = isShut;
  text.disabled = isShut;
  showAudience();
  audiences.onchange = () => {
    showAudience();
    text.focus();
  };

  const close = (): void => {
    // the comment is on its way
    if (cancel.disabled) return;
    closeOpenComposer = null;
    form.remove();
    parts.closed?.();
  };
  closeOpenComposer = close;
  cancel.onclick = close;
  text.onkeydown = (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    form.requestSubmit();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = text.value.trim();
    // ⌘↵ submits even while Send is off
    if (body === "" || send.disabled) return;
    const audience: Audience = toTeam.checked ? "team" : "agent";
    const setBusy = (isBusy: boolean): void => {
      markBusy(send, isBusy ? "Sending…" : null);
      text.readOnly = isBusy;
      cancel.disabled = isBusy;
      audiences.inert = isBusy;
    };
    error.textContent = "";
    delete send.dataset.idle;
    setBusy(true);
    const posted = await parts.post(audience, body);
    setBusy(false);
    if (!posted.ok) {
      error.textContent = posted.error;
      return;
    }
    close();
    await parts.sent(audience, posted.id);
  };

  document.body.append(form);
  const clamp = (at: number, room: number): number =>
    Math.max(COMPOSER_GAP, Math.min(at, room - COMPOSER_GAP));
  form.style.left = `${clamp(parts.at.left, innerWidth - form.offsetWidth)}px`;
  form.style.top = `${clamp(parts.at.top, innerHeight - form.offsetHeight)}px`;
  text.focus();
};

// What HTML written by anyone may keep: the tags GitHub shows, and input for yok's own checkboxes.
const ALLOWED: Config = {
  ALLOWED_TAGS: [
    ...["a", "img", "picture", "details", "summary", "p", "div", "span", "br", "hr", "blockquote"],
    ...["h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "input", "pre", "code", "kbd"],
    ...["b", "i", "em", "strong", "sub", "sup", "del", "s", "ins"],
    ...["table", "thead", "tbody", "tr", "th", "td"],
  ],
  ALLOWED_ATTR: [
    "href",
    "src",
    "alt",
    "title",
    "open",
    "start",
    "type",
    "checked",
    "class",
    "style",
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};
// The classes yok's Markdown renderers write. Any other could dress a comment up as a part of the page.
const RENDERED_CLASS =
  /^(?:hljs(?:-[\w-]+)?|[a-z]+_{1,2}|language-.+|diff-line|mermaid|task|task-box)$/;

const cleanHtml = (html: string): DocumentFragment => {
  const template = el("template");
  template.innerHTML = DOMPurify.sanitize(html, ALLOWED);
  for (const node of template.content.querySelectorAll<HTMLElement>("[class], [style]")) {
    const classes = [...node.classList].filter((name) => RENDERED_CLASS.test(name));
    const { textAlign } = node.style;
    node.removeAttribute("class");
    node.removeAttribute("style");
    if (classes.length > 0) node.className = classes.join(" ");
    // a table's columns
    if (textAlign !== "") node.style.textAlign = textAlign;
  }
  for (const box of template.content.querySelectorAll("input")) {
    box.disabled = true;
    if (box.type !== "checkbox") box.remove();
  }
  return template.content;
};

// The one way rendered Markdown gets on the page: a git host's text and a repository's files still hold
// the HTML their authors wrote. A template parses it inert, so nothing loads: a link that is not https
// becomes what it holds, and a picture becomes a link to it, since the page makes no request off the yok
// server for what a person wrote. A picture inside a link becomes its words, so the link still goes where
// it pointed. A diagram is drawn, unless it names a picture.
// findOwnImage gives the address yok itself serves a picture at, or null; that one is shown.
export const drawMarkdown = (
  html: string,
  findOwnImage: (src: string) => string | null = () => null,
): DocumentFragment => {
  const content = cleanHtml(html);
  for (const image of content.querySelectorAll("img")) {
    const src = image.getAttribute("src");
    const words = image.getAttribute("alt") || src || "";
    const own = findOwnImage(src ?? "");
    if (own !== null) {
      image.addEventListener("error", () => image.replaceWith(words));
      image.src = own;
      continue;
    }
    const linked = isHttps(src) && image.closest("a") === null;
    image.replaceWith(linked ? Object.assign(el("a", "", words), { href: src }) : words);
  }
  for (const link of content.querySelectorAll("a")) {
    if (isHttps(link.getAttribute("href"))) {
      Object.assign(link, { target: "_blank", rel: "noreferrer" });
      continue;
    }
    link.replaceWith(...link.childNodes);
  }
  drawDiagrams(content, "anyone");
  return content;
};

// "You" only where nobody signs in: such an entry has no user id.
export const authorOf = (entry: Pick<Entry, "by" | "userId">, readers: Readers): string => {
  if (entry.by === "agent") return "Agent";
  if (entry.userId === undefined) return "You";
  const name = readers.people[entry.userId];
  if (name !== undefined) return firstName(name);
  return entry.userId === readers.you ? "You" : "A teammate";
};

// A team comment reaches no agent, so it has no delivery status.
const yokStatus = (c: ShownComment, waiting: string | null): CardThread["status"] => {
  if (c.audience === "team") return { key: "team", label: "" };
  if ((c.status === "sent" || c.status === "delivered") && waiting !== null) {
    return { key: "waiting", label: `Waiting: ${waiting}` };
  }
  if (c.saved !== null) return { key: c.status, label: "Not started" };
  return { key: c.status, label: YOK_STATUS[c.status] };
};

// An approval asks for nothing back.
const awaitReply = (c: ShownComment, at: YokPlace): AwaitedReply | null => {
  if (c.audience === "team" || c.kind === "approve") return null;
  if (c.status !== "sent" && c.status !== "delivered") return null;
  if (at.refusal !== null) return { label: "No reply yet", isMoving: false, since: null };
  const { key, label } = yokStatus(c, at.waiting);
  return { label, isMoving: key !== "waiting", since: c.thread.at(-1)?.at ?? null };
};

export const fromYokComment = (c: ShownComment, at: YokPlace): CardThread => ({
  id: c.id,
  audience: c.audience,
  place: at.place,
  goLabel: at.goLabel,
  snippet: at.snippet,
  chip: at.chip,
  messages: c.thread.map((entry) => ({
    author: authorOf(entry, at.readers),
    agent: entry.by === "agent",
    at: entry.at,
    html: entry.html,
    text: entry.text,
  })),
  status: yokStatus(c, at.waiting),
  awaited: awaitReply(c, at),
  outdated: c.outdated,
  resolved: c.resolvedAt !== undefined,
  resolveUrl: `/runs/${encodeURIComponent(at.runId)}/comments/${encodeURIComponent(c.id)}/resolve`,
  reply: {
    url: `/runs/${encodeURIComponent(at.runId)}/comments/${encodeURIComponent(c.id)}/reply`,
    field: "text",
    placeholder: c.audience === "agent" ? "Ask a follow-up" : "Write a reply",
    refusal: c.audience === "agent" ? at.refusal : null,
  },
});

const hostMessage = (c: HostComment): CardMessage => ({
  author: c.author,
  agent: false,
  bot: c.bot === true,
  at: c.createdAt,
  html: c.html,
  text: c.body,
});

// base is the pull request's route, /runs/RUN/pull-requests/REPO. GitHub resolves review threads.
export const fromHostThread = (
  t: HostThread,
  base: string,
  place: string,
  snippet: string | null,
): CardThread => {
  const first = t.comments[0];
  return {
    id: t.id,
    audience: "team",
    place,
    goLabel: t.outdated ? null : t.onFile ? "Open file" : "Go to line",
    snippet,
    chip: null,
    messages: t.comments.map(hostMessage),
    status: ON_GITHUB,
    outdated: t.outdated,
    resolved: t.resolved,
    resolveUrl: `${base}/threads/${encodeURIComponent(t.id)}/resolve`,
    reply:
      first === undefined
        ? null
        : {
            url: `${base}/comments/${encodeURIComponent(first.id)}/replies`,
            field: "body",
            placeholder: "Write a reply on GitHub",
            refusal: null,
          },
  };
};

// GitHub has no replies on a whole-PR comment or review, so its box posts a new conversation comment.
export const fromHostComment = (c: HostComment, base: string): CardThread => ({
  id: c.id,
  audience: "team",
  place: "Whole pull request",
  goLabel: null,
  snippet: null,
  chip: "state" in c ? (REVIEW_VERDICTS[c.state] ?? null) : null,
  messages: [hostMessage(c)],
  status: ON_GITHUB,
  outdated: false,
  resolved: false,
  resolveUrl: null,
  reply: {
    url: `${base}/comments`,
    field: "body",
    placeholder: "Write a reply on GitHub",
    refusal: null,
  },
});

// A resolved agent thread keeps its delivery status, so an answer that comes after still shows.
const resolvedWords = (thread: CardThread): string =>
  thread.audience === "agent" ? `Resolved · ${thread.status.label}` : "Resolved";

export type PanelItem = Readonly<{
  thread: CardThread;
  // on what the tab on screen shows: the run, a file or a repository
  isHere: boolean;
  // the tab of the run that shows what it is on
  on: string;
}>;
export type PanelState = Readonly<{
  // the run's other comments too, under those on what the tab on screen shows
  isAll: boolean;
  // the folds a person opened or closed
  folds: ReadonlyMap<string, boolean>;
  focused: string | null;
  toggled: (label: string, open: boolean) => void;
}>;

// When a thread was begun; one not sent yet comes after all the others.
const begunAt = ({ messages: [first] }: CardThread): number =>
  first?.at ? Date.parse(first.at) : Number.MAX_VALUE;

const byBeginning = (a: CardThread, b: CardThread): number => begunAt(a) - begunAt(b);

// One tab's list: the comments on what is on screen, where one leaves the open list for Resolved or
// Outdated, then the run's others under the tab each is on. Each list has the newest thread last.
export const arrangePanel = (
  items: readonly PanelItem[],
  { isAll, folds, focused, toggled }: PanelState,
): readonly PanelSection[] => {
  const threads = items
    .filter(({ isHere }) => isHere)
    .map(({ thread }) => thread)
    .toSorted(byBeginning);
  const others = Map.groupBy(isAll ? items.filter(({ isHere }) => !isHere) : [], ({ on }) => on);
  const fold = (label: string, some: readonly CardThread[]): PanelSection => ({
    label,
    threads: some,
    fold: {
      open: some.some(({ id }) => id === focused) || (folds.get(label) ?? false),
      toggled: (open) => toggled(label, open),
    },
  });
  return [
    {
      label: null,
      threads: threads.filter(({ resolved, outdated }) => !resolved && !outdated),
      fold: null,
    },
    fold(
      "Outdated",
      threads.filter(({ outdated, resolved }) => outdated && !resolved),
    ),
    fold(
      "Resolved",
      threads.filter(({ resolved }) => resolved),
    ),
    ...[...others].map(([label, some]) => ({
      label,
      threads: some.map(({ thread }) => thread).toSorted(byBeginning),
      fold: null,
    })),
  ].filter((section) => section.threads.length > 0);
};

// What stands at the right end of a card's first line. A file comment reads Sent once the agent has
// it, whatever it answered; an answered question shows its answer and needs no word.
export const describeHead = (thread: CardThread): Readonly<{ key: string; label: string }> => {
  if (thread.resolved) return { key: "resolved", label: resolvedWords(thread) };
  const { key } = thread.status;
  const isAwaited = (thread.awaited ?? null) !== null;
  // the place kept for the reply says it
  if (isAwaited && key !== "delivered") return { key, label: "" };
  if (key !== "delivered" && key !== "answered") return thread.status;
  // an answer under a question says enough
  if (thread.isOnWords === true) return { key: "had", label: "Sent" };
  return key === "answered" || isAwaited ? { key, label: "" } : thread.status;
};

const isOnGitHub = ({ status }: Pick<CardThread, "status">): boolean =>
  status.key === ON_GITHUB.key;

const describeTime = (at: string | null): readonly HTMLElement[] => {
  if (at === null) return [];
  const when = el("span", "when", formatMessageTime(new Date(at), new Date()));
  when.title = formatFullMoment(new Date(at));
  when.dataset.at = at;
  return [when];
};

const drawWho = ({
  author,
  agent,
  bot = false,
}: Pick<CardMessage, "author" | "agent" | "bot">): readonly HTMLElement[] => [
  el("span", `who ${agent ? "is-agent" : "is-person"}`, author),
  ...(bot ? [el("span", "bot-tag", "bot")] : []),
];

// The number, who and when, told apart by weight and colour: "1 Asha 10:01".
const drawByline = (m: CardMessage, about: Pick<CardThread, "status" | "number">) => {
  const number = about.number ?? null;
  const parts = [
    ...(number === null ? [] : [el("span", "card-number", String(number))]),
    ...drawWho(m),
    ...(isOnGitHub(about) ? [el("span", "", "on GitHub")] : []),
    ...(about.status.key === "draft" ? [el("span", "when", "writing")] : describeTime(m.at)),
  ];
  return el("span", "byline", ...parts);
};

// The card's first line.
const listHeadParts = (thread: CardThread): readonly HTMLElement[] => {
  const [first] = thread.messages;
  const { key, label } = describeHead(thread);
  const status = el("span", `status s-${key}`, key === "had" ? statusMark("done", label) : label);
  return [
    ...(first === undefined ? [] : [drawByline(first, thread)]),
    ...(label === "" ? [] : [status]),
  ];
};

// What the comment is on, under who wrote it: its place, and the words or the code there. A press
// goes there.
const drawContext = (thread: CardThread, actions: CardActions): readonly HTMLElement[] => {
  const quote = thread.quote ?? null;
  if (thread.place === "" && quote === null) return [];
  const words = [
    ...(thread.place === "" ? [] : [el("span", "card-place", thread.place)]),
    ...(quote === null ? [] : [el("span", "quote", quote)]),
  ];
  if (thread.goLabel === null) return [el("div", "card-context", ...words)];
  const button = el("button", "card-context", ...words);
  button.type = "button";
  button.title = thread.goLabel;
  button.onclick = () => actions.go(thread);
  return [button];
};

const drawBody = (m: CardMessage): HTMLElement =>
  m.html === null ? el("div", "md words-full", m.text) : el("div", "md", drawMarkdown(m.html));

// About ten lines. A message taller than this is long, and shows about six (.clip.short).
const LONG_PX = 230;

const fitMessage = (clip: HTMLElement, height: number): void => {
  const isLong = height > LONG_PX;
  const isWhole = shownWhole.get(clip.dataset.message ?? "") ?? false;
  clip.classList.toggle("short", isLong && !isWhole);
  const button = clip.nextElementSibling;
  if (!(button instanceof HTMLButtonElement)) return;
  button.hidden = !isLong;
  button.textContent = isWhole ? "Show less" : "Show more";
  button.setAttribute("aria-expanded", String(isWhole));
};

const heightOf = (clip: HTMLElement): number =>
  clip.firstElementChild?.getBoundingClientRect().height ?? 0;

// Every height is read before the first message changes, so the page is laid out once.
export const fitMessages = (within: HTMLElement): void => {
  const clips = [...within.querySelectorAll<HTMLElement>(".clip")];
  const heights = clips.map(heightOf);
  for (const [at, clip] of clips.entries()) fitMessage(clip, heights[at] ?? 0);
};

// The first lines of a text, and the button that shows all of a long one. What the reader opened
// stays open under its key when the text is drawn again.
export const drawClipped = (key: string, body: HTMLElement): readonly HTMLElement[] => {
  const clip = el("div", "clip", body);
  clip.dataset.message = key;
  const button = el("button", "clip-btn");
  button.type = "button";
  button.hidden = true;
  const show = (isWhole: boolean): void => {
    shownWhole.set(key, isWhole);
    fitMessage(clip, heightOf(clip));
  };
  button.onclick = () => {
    const isWhole = clip.classList.contains("short");
    show(isWhole);
    // shortened from its end, a long message would leave the reader far below it
    if (!isWhole) clip.closest(".msg, .act-line")?.scrollIntoView({ block: "nearest" });
  };
  // a fold opened inside a short message, or a link reached by keyboard under its end
  body.addEventListener("click", ({ target }) => {
    if (target instanceof Element && target.closest("summary") !== null) show(true);
  });
  body.addEventListener("focusin", ({ target }) => {
    if (!(target instanceof Element)) return;
    const isUnderEnd = target.getBoundingClientRect().bottom > clip.getBoundingClientRect().bottom;
    if (clip.classList.contains("short") && (isUnderEnd || clip.scrollTop > 0)) show(true);
  });
  new ResizeObserver(() => fitMessage(clip, heightOf(clip))).observe(body);
  return [clip, button];
};

const drawReply = (m: CardMessage, words: readonly HTMLElement[]): HTMLElement =>
  el(
    "div",
    `msg ${m.agent ? "agent" : "user"}`,
    el("span", "byline", ...drawWho(m), ...describeTime(m.at)),
    ...words,
  );

// How long it has waited. The page's clock keeps it going, and a timer is not read out as it goes.
const drawWaited = (since: string): HTMLElement => {
  const waited = el("span", "waited", formatDuration(Date.now() - Date.parse(since)));
  waited.dataset.since = String(Date.parse(since));
  waited.setAttribute("role", "timer");
  return waited;
};

// The place of a reply that is on its way.
const drawAwaited = ({ label, isMoving, since }: AwaitedReply): HTMLElement => {
  const dots = el("span", "dots", el("i"), el("i"), el("i"));
  dots.setAttribute("aria-hidden", "true");
  const words = el(
    "span",
    "awaited-words",
    ...(isMoving ? [dots] : []),
    label,
    ...(since === null ? [] : [drawWaited(since)]),
  );
  const node = el(
    "div",
    "msg agent awaited",
    el("span", "byline", ...drawWho({ author: "Agent", agent: true })),
    words,
  );
  node.setAttribute("role", "status");
  return node;
};

const submitButton = (...children: readonly (Node | string)[]): HTMLButtonElement => {
  const button = el("button", "button btn", ...children);
  button.type = "submit";
  return button;
};

// A conversation open large has a reply box beside its card's: both show the same state.
const SYNC = "sync";
const syncBoxes = (id: string): void => {
  for (const box of document.querySelectorAll<HTMLElement>(".reply-box")) {
    if (box.dataset.for === id) box.dispatchEvent(new Event(SYNC));
  }
};

const drawReplyBox = (
  thread: CardThread,
  reply: CardReply,
  actions: CardActions,
  isLarge = false,
): HTMLFormElement => {
  const { ask } = reply;
  // a one-line box would run typed lines together
  const isOneLine = ask === undefined && !isLarge && !(typed.get(thread.id) ?? "").includes("\n");
  const input = isOneLine ? el("input") : Object.assign(el("textarea"), { rows: 2 });
  input.placeholder = reply.placeholder;
  input.setAttribute("aria-label", `Reply to ${thread.id}`);
  input.title = reply.refusal ?? "";
  input.onfocus = () => {
    focusedReply = thread.id;
  };
  input.onblur = () => {
    if (focusedReply === thread.id) focusedReply = null;
  };
  if (focusedReply === thread.id) requestAnimationFrame(() => input.focus());
  const send =
    ask === undefined
      ? submitButton("Send")
      : submitButton(lineIcon("comment"), "Comment on GitHub");
  const askAgent = submitButton(lineIcon("terminal"), "Ask agent");
  askAgent.title = ask?.refusal ?? "";
  const error = errorLine();
  // shuts the box while a post is out; the button that sent it says so
  const showState = (): void => {
    const out = posting.get(thread.id);
    const words = typed.get(thread.id) ?? "";
    // the same value set again would move the caret
    if (input.value !== words) input.value = words;
    error.textContent = sendErrors.get(thread.id) ?? "";
    markBusy(send, out === "reply" ? "Sending…" : null);
    markBusy(askAgent, out === "ask" ? "Asking…" : null);
    input.disabled = reply.refusal !== null || out !== undefined;
    send.disabled = input.disabled;
    askAgent.disabled = input.disabled || (ask?.refusal ?? null) !== null;
  };
  showState();
  // an edited reply is not the one the host refused, so its error goes
  input.oninput = () => {
    typed.set(thread.id, input.value);
    sendErrors.delete(thread.id);
    syncBoxes(thread.id);
  };
  const why = (ask?.refusal ?? null) === null ? [] : [el("span", "hint", ask?.refusal ?? "")];
  const line =
    ask === undefined
      ? [el("div", "reply-line", input, send)]
      : [input, el("div", "reply-ways", send, askAgent, ...why)];
  const form = el("form", "reply-box", ...line, error);
  form.dataset.for = thread.id;
  form.addEventListener(SYNC, showState);
  if (!isOneLine && ask === undefined) send.title = "⌘↵";
  // Enter alone makes a new line in the bigger box
  input.onkeydown = (event) => {
    if (isOneLine || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    form.requestSubmit(send);
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text === "" || posting.has(thread.id)) return;
    const isAsked = ask !== undefined && event.submitter === askAgent;
    posting.set(thread.id, isAsked ? "ask" : "reply");
    sendErrors.delete(thread.id);
    syncBoxes(thread.id);
    const failed = isAsked
      ? await ask.post(text)
      : await sendPost(reply.url, { [reply.field]: text });
    posting.delete(thread.id);
    if (failed !== null) {
      sendErrors.set(thread.id, failed);
      // a redraw during the post left this box off the page; draw the card again to show why
      if (!form.isConnected) await actions.changed(thread);
    } else {
      typed.delete(thread.id);
      // busy until the redraw that reads the thread back puts the reply on the card
      await actions.changed(thread);
    }
    syncBoxes(thread.id);
    if (whole === null || !whole.dialog.contains(form)) return;
    // a box shut for its post has lost the keyboard
    if (!whole.dialog.contains(document.activeElement)) input.focus();
    if (failed === null) whole.body.scrollTo(0, whole.body.scrollHeight);
  };
  return form;
};

const drawResolve = (
  thread: CardThread,
  url: string,
  actions: CardActions,
  error: HTMLElement,
): HTMLButtonElement => {
  const button = el("button", "button btn", thread.resolved ? "Unresolve" : "Resolve");
  button.type = "button";
  button.onclick = async () => {
    markBusy(button, thread.resolved ? "Unresolving…" : "Resolving…");
    const failed = await sendPost(url, { resolved: !thread.resolved });
    if (failed !== null) {
      markBusy(button, null);
      error.textContent = failed;
      button.focus();
      return;
    }
    if (!thread.resolved) opened.delete(thread.id);
    await actions.changed(thread);
    if (button.isConnected) markBusy(button, null);
    // a button shut for its post has lost the keyboard
    if (whole?.dialog.contains(document.activeElement) === false) {
      whole.ways.querySelector("button")?.focus();
    }
  };
  return button;
};

// openReply: opens the reply box, or null where there is none to open. more: what stands after them.
const drawFoot = (
  thread: CardThread,
  actions: CardActions,
  openReply: (() => void) | null,
  more: readonly HTMLElement[] = [],
): readonly HTMLElement[] => {
  const error = errorLine();
  const reply = el("button", "button btn", "Reply");
  reply.type = "button";
  reply.onclick = openReply;
  const buttons = [
    ...(openReply === null ? [] : [reply]),
    ...(thread.resolveUrl === null ? [] : [drawResolve(thread, thread.resolveUrl, actions, error)]),
    ...more,
  ];
  return buttons.length === 0 ? [] : [el("div", "card-foot", ...buttons, error)];
};

// What stands on a closed thread's line: how many replies it has and who wrote last.
const describeFold = (replies: readonly CardMessage[]): readonly HTMLElement[] => {
  const last = replies.at(-1);
  const count = `${replies.length} ${replies.length === 1 ? "reply" : "replies"}`;
  return [
    el("span", "fold-count", count),
    ...(last === undefined ? [] : [...drawWho(last), ...describeTime(last.at)]),
  ];
};

// What the thread is on and its first message, under the first line.
const drawSubject = (
  thread: CardThread,
  actions: CardActions,
  words: readonly HTMLElement[],
): readonly HTMLElement[] => [
  ...drawContext(thread, actions),
  ...(thread.chip === null ? [] : [el("span", "chip", thread.chip)]),
  ...(thread.snippet === null ? [] : [el("pre", "snippet", thread.snippet)]),
  ...(words.length === 0 ? [] : [el("div", "msg user", ...words)]),
];

// ---- one conversation open large over the page

type Whole = Readonly<{
  id: string;
  dialog: HTMLDialogElement;
  body: HTMLElement;
  box: HTMLElement;
  ways: HTMLElement;
  // the thread and its reply box as last drawn, so that a redraw with nothing new touches neither,
  // and what asks the agent now: a box left alone outlives the diff it was drawn over
  drawn: { thread: string; reply: string; ask: CardAsk["post"] | undefined };
}>;
let whole: Whole | null = null;
export const closeWhole = (): void => whole?.dialog.close();

const iconButton = (name: Parameters<typeof lineIcon>[0], className: string, label: string) => {
  const button = Object.assign(el("button", className, lineIcon(name)), {
    type: "button" as const,
    title: label,
  });
  button.setAttribute("aria-label", label);
  return button;
};

// The threads whose link was just copied, each with what ends its check mark. Kept across redraws.
const copied = new Map<string, ReturnType<typeof setTimeout>>();
const showCopied = (button: HTMLElement, id: string): void => {
  button.classList.toggle("done", copied.has(id));
  button.replaceChildren(lineIcon(copied.has(id) ? "check" : "link"));
};
const syncCopied = (id: string): void => {
  for (const button of document.querySelectorAll<HTMLElement>(".card-copy")) {
    if (button.dataset.for === id) showCopied(button, id);
  }
};

const drawCopy = (thread: CardThread, actions: CardActions): HTMLButtonElement => {
  const { id } = thread;
  const button = iconButton("link", "card-copy", "Copy link");
  button.dataset.for = id;
  showCopied(button, id);
  button.onclick = async () => {
    if (!(await actions.copyLink(thread))) return;
    clearTimeout(copied.get(id));
    const end = (): void => {
      copied.delete(id);
      syncCopied(id);
    };
    copied.set(id, setTimeout(end, COPIED_MS));
    syncCopied(id);
  };
  return button;
};

const listAlike = (within: Element, node: Element): readonly HTMLElement[] =>
  [...within.querySelectorAll<HTMLElement>(node.localName)].filter(
    ({ className }) => className === node.className,
  );

// Puts NODES in place of what WITHIN holds; a control that had the keyboard has it on the new one.
export const replaceKeepingFocus = (within: HTMLElement, nodes: readonly HTMLElement[]): void => {
  const held = document.activeElement;
  const at =
    held !== null && within.contains(held)
      ? listAlike(within, held).findIndex((node) => node === held)
      : -1;
  within.replaceChildren(...nodes);
  if (held !== null && at >= 0) listAlike(within, held)[at]?.focus({ preventScroll: true });
};

const drawWhole = ({ body, box, ways, drawn }: Whole, thread: CardThread, given: CardActions) => {
  drawn.ask = thread.reply?.ask?.post;
  const now = JSON.stringify(thread);
  if (now === drawn.thread) return;
  drawn.thread = now;
  const actions: CardActions = {
    ...given,
    go: (to) => {
      closeWhole();
      return given.go(to);
    },
  };
  const [first, ...replies] = thread.messages;
  const awaited = thread.resolved ? null : (thread.awaited ?? null);
  const messages = [
    ...replies.map((m) => drawReply(m, [drawBody(m)])),
    ...(awaited === null ? [] : [drawAwaited(awaited)]),
  ];
  const top = body.scrollTop;
  replaceKeepingFocus(body, [
    el(
      "div",
      `card thread ${thread.audience}`,
      el("div", "card-head", el("div", "card-names", ...listHeadParts(thread))),
      ...drawSubject(thread, actions, first === undefined ? [] : [drawBody(first)]),
      ...(messages.length === 0 ? [] : [el("div", "replies", ...messages)]),
    ),
  ]);
  body.scrollTop = top;

  const reply = thread.resolved ? null : thread.reply;
  const nextReply = JSON.stringify(reply);
  // a box that asks the same is left alone, with its caret and its size
  if (nextReply !== drawn.reply) {
    drawn.reply = nextReply;
    const { ask } = reply ?? {};
    const live = ask && { ask: { ...ask, post: (text: string) => (drawn.ask ?? ask.post)(text) } };
    box.replaceChildren(
      ...(reply === null ? [] : [drawReplyBox(thread, { ...reply, ...live }, actions, true)]),
    );
  }
  const go = el("button", "button btn go", thread.goLabel ?? "");
  go.type = "button";
  go.onclick = () => actions.go(thread);
  replaceKeepingFocus(ways, drawFoot(thread, actions, null, thread.goLabel === null ? [] : [go]));
};

// The card's own button, or what stands for it while a fold hides the card or the card is gone.
const findOpener = (id: string): HTMLElement | null => {
  const card = [...document.querySelectorAll<HTMLElement>(".card")].find(
    ({ dataset }) => dataset.cid === id,
  );
  const fold = card?.closest("details:not([open])")?.querySelector("summary") ?? null;
  return (
    fold ??
    card?.querySelector<HTMLElement>(".card-open") ??
    document.querySelector<HTMLElement>("#panelClose")
  );
};

const openWhole = (thread: CardThread, actions: CardActions): void => {
  const { id } = thread;
  const close = iconButton("close", "whole-close", "Close");
  const body = el("div", "whole-body");
  body.tabIndex = 0;
  const [box, ways] = [el("div"), el("div")];
  const dialog = el("dialog", "whole", close, body, el("div", "whole-foot", box, ways));
  dialog.setAttribute("aria-label", "Conversation");
  dialog.dataset.cid = id;
  whole = { id, dialog, body, box, ways, drawn: { thread: "", reply: "", ask: undefined } };
  close.onclick = closeWhole;
  // the end of a selection dragged out of the dialog is a click on the dialog too
  let isPressOutside = false;
  dialog.onpointerdown = ({ target }) => {
    isPressOutside = target === dialog;
  };
  dialog.onclick = ({ target }) => {
    if (isPressOutside && target === dialog) closeWhole();
  };
  dialog.onclose = () => {
    whole = null;
    dialog.remove();
    focusedReply = null;
    for (const card of document.querySelectorAll<HTMLElement>(".card")) {
      // words typed here open the card's own box
      if (card.dataset.cid === id) card.dispatchEvent(new Event(SYNC));
    }
    findOpener(id)?.focus({ preventScroll: true });
  };
  document.body.append(dialog);
  drawWhole(whole, thread, actions);
  const page = document.documentElement;
  page.style.setProperty("--scroll-bar-w", `${innerWidth - page.clientWidth}px`);
  dialog.showModal();
  body.focus();
};

// Brings the conversation open large up to date, and closes it once the panel has it no more.
const syncWhole = (known: readonly CardThread[], actions: CardActions): void => {
  if (whole === null) return;
  const { id } = whole;
  const thread = known.find((other) => other.id === id);
  if (thread === undefined) closeWhole();
  else drawWhole(whole, thread, actions);
};

// An open thread's header shows the question once the question itself has scrolled out under it. In a
// panel that is hidden everything measures 0.
const markStuck = (within: ParentNode): void => {
  const stuck = [...within.querySelectorAll<HTMLElement>(".card.open")].map((card) => {
    const head = card.querySelector(".card-head")?.getBoundingClientRect();
    const question = card.querySelector(".msg")?.getBoundingClientRect();
    const isOut = head && question && question.height > 0 && question.bottom <= head.bottom;
    return [card, isOut] as const;
  });
  for (const [card, isStuck] of stuck) card.classList.toggle("stuck", isStuck);
};

// Closing a thread from partway down it would leave the reader somewhere below it. The card's scroll
// margin is the height of what sticks over it: scrollIntoView() heeds it, but scrolls the page too.
const bringTopBack = (card: HTMLElement): void => {
  const panel = card.closest(".threads-body")?.parentElement ?? null;
  if (panel === null) return;
  const margin = Number.parseFloat(getComputedStyle(card).scrollMarginTop);
  const above = panel.getBoundingClientRect().top + margin - card.getBoundingClientRect().top;
  if (above > 0) panel.scrollTop -= above;
};

// A thread with replies is closed to its first message until it is opened. A resolved one takes no reply.
export const drawCard = (thread: CardThread, actions: CardActions): HTMLElement => {
  const { id } = thread;
  const [first, ...replies] = thread.messages;
  const awaited = thread.resolved ? null : (thread.awaited ?? null);
  const reply = thread.resolved ? null : thread.reply;
  const canFold = replies.length > 0;
  const holdsWords = (): boolean => reply !== null && hasUnsent(id);
  const words = first === undefined ? [] : drawClipped(messageKey(id, 0), drawBody(first));
  const parts = listHeadParts(thread);
  // the header of a card with nothing to fold is a button that goes to its place
  const names = canFold
    ? el("div", "card-names", ...parts)
    : Object.assign(el("button", "card-names", ...parts), { type: "button" as const });
  const head = el("div", "card-head", names);
  const arrow = Object.assign(el("button", "card-fold"), { type: "button" as const });
  arrow.setAttribute("aria-label", "Replies");
  const line = el("button", "fold-line byline", ...describeFold(replies));
  line.type = "button";
  const rest = el("div", "card-more");
  const card = el(
    "div",
    `card thread ${thread.audience} panel`,
    head,
    ...drawSubject(thread, actions, words),
    rest,
  );
  if (thread.status.key !== "draft") {
    // the page's CSS shows it on a card with replies, a long message or a diagram
    const open = iconButton("large", "card-open", "Open large");
    open.onclick = () => openWhole(thread, actions);
    head.append(drawCopy(thread, actions), open);
  }
  if (canFold) {
    const question = words[0]?.cloneNode(true);
    if (question instanceof Element) {
      for (const pre of question.querySelectorAll("pre.mermaid")) pre.replaceWith("Diagram");
    }
    const asked = el("div", "card-asked", question?.textContent ?? "");
    asked.setAttribute("aria-hidden", "true");
    names.append(asked);
    head.append(arrow);
  }
  const openReply = (): void => {
    opened.add(id);
    replying.add(id);
    focusedReply = id;
    showRest();
  };
  const drawRest = (): readonly HTMLElement[] => {
    const messages = [
      ...replies.map((m, at) => drawReply(m, drawClipped(messageKey(id, at + 1), drawBody(m)))),
      ...(awaited === null ? [] : [drawAwaited(awaited)]),
    ];
    const hasBox = reply !== null && (replying.has(id) || holdsWords());
    return [
      ...(messages.length === 0 ? [] : [el("div", "replies", ...messages)]),
      ...(hasBox ? [drawReplyBox(thread, reply, actions)] : []),
      ...drawFoot(thread, actions, hasBox || reply === null ? null : openReply),
    ];
  };
  const showRest = (): void => {
    const open = !canFold || opened.has(id) || holdsWords();
    arrow.setAttribute("aria-expanded", String(open));
    if (open) line.remove();
    else rest.before(line);
    card.classList.toggle("open", canFold && open);
    if (!open) card.classList.remove("stuck");
    rest.replaceChildren(...(open ? drawRest() : []));
    rest.hidden = rest.childElementCount === 0;
    fitMessages(rest);
  };
  line.onclick = () => {
    opened.add(id);
    showRest();
    arrow.focus({ preventScroll: true });
  };
  arrow.onclick = () => {
    replying.delete(id);
    if (holdsWords()) return;
    if (!opened.delete(id)) opened.add(id);
    showRest();
    if (!opened.has(id)) bringTopBack(card);
  };
  if (!canFold) {
    card.addEventListener("click", (event) => {
      // a link in a diagram stands inside its shadow root
      const [target] = event.composedPath();
      if (!(target instanceof Element)) return;
      // a press on a control, or the end of a selection of the card's words, is no press on the card
      if (target.closest("a, form, summary, button:not(.card-names)") !== null) return;
      if (getSelection()?.isCollapsed === false) return;
      replying.delete(id);
      actions.go(thread);
    });
  }
  card.addEventListener(SYNC, showRest);
  showRest();
  card.classList.toggle("resolved", thread.resolved);
  card.classList.toggle("has-replies", canFold);
  card.dataset.cid = id;
  return card;
};

// Scrolls a card into the middle of the screen and rings it for a moment.
export const showCard = (card: HTMLElement): void => {
  card.scrollIntoView({ block: "center", behavior: "smooth" });
  card.classList.add("focus");
  setTimeout(() => card.classList.remove("focus"), RING_MS);
};

export const countOpen = (known: readonly CardThread[], tab: Audience): number =>
  known.filter(({ audience, resolved }) => audience === tab && !resolved).length;

const drawTab = (view: PanelView, tab: Audience, label: string): HTMLButtonElement => {
  const count = countOpen(view.known, tab);
  const button = el("button", "", `${label} `, el("span", "count", String(count)));
  button.type = "button";
  button.dataset.tab = tab;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(view.tab === tab));
  button.onclick = () => view.pick(tab);
  return button;
};

const drawSection = (view: PanelView, section: PanelSection): readonly HTMLElement[] => {
  const cards = section.threads.map((thread) => {
    const own = view.draw(thread);
    const card = own ?? drawCard(thread, view.actions);
    card.classList.toggle("focus", thread.id === view.focused);
    return card;
  });
  if (section.fold === null) {
    return section.label === null ? cards : [el("h3", "panel-group", section.label), ...cards];
  }
  const { open, toggled } = section.fold;
  const details = el(
    "details",
    "panel-fold",
    el(
      "summary",
      "",
      `${section.label ?? ""} `,
      el("span", "count", String(section.threads.length)),
    ),
    ...cards,
  );
  details.dataset.fold = section.label ?? "";
  details.open = open;
  // toggle would also fire for the line above
  const summary = details.querySelector("summary");
  if (summary !== null) summary.onclick = () => toggled(!details.open);
  return [details];
};

// The button or link that had the keyboard's focus, found again among those like it on the new card.
const refocus = (target: HTMLElement, held: Element | null): void => {
  const card = held?.closest<HTMLElement>(".card");
  if (!held || !card || !held.matches("button, a")) return;
  const at = listAlike(card, held).findIndex((node) => node === held);
  const redrawn = [...target.querySelectorAll<HTMLElement>(".card")].find(
    ({ dataset }) => dataset.cid === card.dataset.cid,
  );
  if (redrawn !== undefined) listAlike(redrawn, held)[at]?.focus({ preventScroll: true });
};

// The side panel: the Agent and Team tabs when both have a use, then the open one's cards. With no
// card the box to ask the agent stands alone.
export const drawPanel = (target: HTMLElement, view: PanelView): void => {
  const tabs = el(
    "div",
    "threads-tabs",
    drawTab(view, "agent", "Agent"),
    drawTab(view, "team", "Team"),
  );
  tabs.setAttribute("role", "tablist");
  const sections = view.sections[view.tab].filter((section) => section.threads.length > 0);
  const after = view.after[view.tab];
  const active = document.activeElement;
  const held = target.contains(active) ? active : null;
  view.known.forEach(noteWait);
  const cards = [...sections.flatMap((section) => drawSection(view, section)), ...after];
  target.replaceChildren(
    ...(view.hasTabs ? [tabs] : []),
    ...(cards.length === 0 ? [] : [el("div", "threads-body", ...cards)]),
  );
  // now, so what scrolls to a card next finds it where it will stand
  fitMessages(target);
  target.onscroll = () => markStuck(target);
  markStuck(target);
  refocus(target, held);
  syncWhole(view.known, view.actions);
};

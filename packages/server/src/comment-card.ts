/// <reference lib="dom" />
import type { Comment, CommentDraft } from "@yok/sdk/internal";
import type { PlacedComment } from "./comment-places.ts";
import {
  fetchSignedIn,
  firstName,
  formatDay,
  formatStart,
  lineIcon,
  statusMark,
} from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

// The run page's one comment card and the side panel that lists them all. viewer.html loads this file
// as /assets/comment-card.js, and pr-page.js imports it from that address, so every tab runs one copy.

export type Audience = "agent" | "team";
type Entry = Comment["thread"][number];
// A yok comment as GET /runs/:id/comments and the stream send it: each entry's markdown rendered.
export type ShownComment = Omit<PlacedComment, "thread"> &
  Readonly<{ thread: readonly (Entry & Readonly<{ html: string }>)[] }>;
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
type AwaitedReply = Readonly<{ label: string; isMoving: boolean }>;
export type CardThread = Readonly<{
  id: string;
  audience: Audience;
  // what the thread is on, where the card does not show it already; "" when there is nothing to say
  place: string;
  // null when the comment has no place to go to
  goLabel: string | null;
  // the code as it was, on an outdated thread
  snippet: string | null;
  // the file's words the thread is on, where they do not stand right above it
  quote?: string | null;
  // the number its words carry in the file
  number?: number | null;
  // a review's verdict, or a yok comment's kind: Delete, Replace, Whole file, Approved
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
// changed: read again after the card posted a reply or a resolve; go: show the thread's inline card
export type CardActions = Readonly<{
  changed: (thread: CardThread) => unknown;
  go: (thread: CardThread) => unknown;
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
  // the delivery's reason while it waits on the agent, or null
  waiting: string | null;
}>;
export type PanelSection = Readonly<{
  label: string | null;
  // one short row each, which goes to the comment, in place of whole cards
  isShort: boolean;
  threads: readonly CardThread[];
  // a folded <details> section such as Outdated, or null for an open list
  fold: Readonly<{ open: boolean; toggled: (open: boolean) => void }> | null;
}>;
export type PanelView = Readonly<{
  tab: Audience;
  // false while only one tab has anything to show
  hasTabs: boolean;
  sections: Readonly<Record<Audience, readonly PanelSection[]>>;
  // the page's own card for a comment not sent yet, or null for the shared one
  draw: (thread: CardThread) => HTMLElement | null;
  // what stands after the last card of each tab
  after: Readonly<Record<Audience, readonly HTMLElement[]>>;
  focused: string | null;
  pick: (tab: Audience) => void;
  // a short row was pressed
  openRow: (thread: CardThread) => unknown;
  actions: CardActions;
}>;

const YOK_STATUS: Readonly<Record<Comment["status"], string>> = {
  sent: "Sending",
  delivered: "Waiting for a reply",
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
const isOpen = (id: string): boolean => opened.has(id) || hasUnsent(id);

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
    return { ok: false, error: "the yok server did not answer; press Send again" };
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
  team: Readonly<{ placeholder: string; send: string }>;
  post: (audience: Audience, text: string) => Promise<Posted>;
  // the comment is stored and the box is gone
  sent: (audience: Audience, id: string) => unknown;
}>;

let closeOpenComposer: (() => void) | null = null;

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
  const form = el(
    "form",
    "composer",
    el("div", "composer-head", title, el("span", "hint", "To"), audiences),
    ...(refusal === null ? [] : [off]),
    ...(parts.quote === null ? [] : [quote]),
    text,
    error,
    el("div", "row", cancel, send),
  );
  form.id = COMPOSER_ID;
  form.setAttribute("aria-labelledby", title.id);

  const showAudience = (): void => {
    const isForTeam = toTeam.checked;
    form.classList.toggle("to-team", isForTeam);
    form.classList.toggle("to-agent", !isForTeam);
    text.placeholder = isForTeam ? parts.team.placeholder : "Ask or tell the agent…";
    send.textContent = isForTeam ? parts.team.send : "Send ⌘↵";
  };
  toAgent.disabled = refusal !== null;
  // the line in the box shows the reason's last clause; this has it whole
  if (toAgent.parentElement !== null) toAgent.parentElement.title = refusal ?? "";
  (refusal === null ? toAgent : toTeam).checked = true;
  showAudience();
  audiences.onchange = () => {
    showAudience();
    text.focus();
  };

  const close = (): void => {
    if (send.disabled) return;
    closeOpenComposer = null;
    form.remove();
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

const isHttps = (value: string | null): boolean => /^https:\/\//i.test(value ?? "");

// Markdown the server rendered with HTML off. A template parses it inert, so nothing loads: a link
// that is not https becomes its text, and a picture becomes a link to it, since the page makes no
// request off the yok server. A picture inside a link becomes its words, so the link still goes
// where it pointed.
export const parseRenderedHtml = (html: string): DocumentFragment => {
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
  if (c.status === "sent" && waiting !== null) {
    return { key: "waiting", label: `Waiting: ${waiting}` };
  }
  return { key: c.status, label: YOK_STATUS[c.status] };
};

// An approval asks for nothing back.
const awaitReply = (c: ShownComment, at: YokPlace): AwaitedReply | null => {
  if (c.audience === "team" || c.kind === "approve") return null;
  if (c.status !== "sent" && c.status !== "delivered") return null;
  if (at.refusal !== null) return { label: "No reply yet", isMoving: false };
  const { key, label } = yokStatus(c, at.waiting);
  return { label, isMoving: key !== "waiting" };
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

// A tab counts what nobody resolved yet, outdated or not.
export const countOpen = (sections: readonly PanelSection[]): number =>
  sections.flatMap((section) => section.threads).filter((thread) => !thread.resolved).length;

export type PanelItem = Readonly<{
  thread: CardThread;
  // on the file or the pull request on screen
  isHere: boolean;
  // where it was made, such as "Plan"; null for the whole run
  group: string | null;
}>;
export type PanelState = Readonly<{
  // what the tab on screen shows that takes comments, or null
  place: "file" | "pull request" | null;
  // the folds a person opened or closed
  folds: ReadonlyMap<string, boolean>;
  focused: string | null;
  toggled: (label: string, open: boolean) => void;
}>;

// One tab's list. What is on screen comes first, then the questions on the whole run; the rest is
// folded under Elsewhere, or grouped by place on a tab that shows nothing to comment on. A comment
// leaves these for Resolved or Outdated wherever it was made.
export const arrangePanel = (
  items: readonly PanelItem[],
  { place, folds, focused, toggled }: PanelState,
): readonly PanelSection[] => {
  const threadsOf = (some: readonly PanelItem[]) => some.map(({ thread }) => thread);
  const live = items.filter(({ thread }) => !thread.resolved && !thread.outdated);
  const run = live.filter(({ group }) => group === null);
  const here = live.filter(({ isHere }) => isHere);
  const rest = live.filter(({ isHere, group }) => !isHere && group !== null);
  const fold = (label: string, threads: readonly CardThread[], isOpen = false): PanelSection => ({
    label,
    threads,
    isShort: label === "Elsewhere",
    fold: {
      open: threads.some(({ id }) => id === focused) || (folds.get(label) ?? isOpen),
      toggled: (open) => toggled(label, open),
    },
  });
  const list = (threads: readonly CardThread[], label: string | null = null): PanelSection => ({
    label,
    threads,
    isShort: label !== null,
    fold: null,
  });
  const isBare = here.length + run.length === 0;
  const others =
    place === null
      ? [...Map.groupBy(rest, ({ group }) => group)].map(([label, some]) =>
          list(threadsOf(some), label),
        )
      : [fold("Elsewhere", threadsOf(rest), isBare)];
  return [
    list(threadsOf(here)),
    list(threadsOf(run)),
    ...others,
    fold(
      "Outdated",
      threadsOf(items).filter(({ outdated, resolved }) => outdated && !resolved),
    ),
    fold(
      "Resolved",
      threadsOf(items).filter(({ resolved }) => resolved),
    ),
  ].filter(({ threads }) => threads.length > 0);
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
  if ((thread.quote ?? null) !== null) return { key: "had", label: "Sent" };
  return key === "answered" || isAwaited ? { key, label: "" } : thread.status;
};

const isOnGitHub = ({ status }: Pick<CardThread, "status">): boolean =>
  status.key === ON_GITHUB.key;

const describeTime = (
  at: string | null,
  about: Pick<CardThread, "status">,
): readonly HTMLElement[] => {
  if (at === null) return [];
  const format = isOnGitHub(about) ? formatDay : formatStart;
  const when = el("span", "when", format(new Date(at), new Date()));
  when.title = new Date(at).toLocaleString();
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

// The number, who, when and where, told apart by weight and colour: "1 Asha 10:01 redeem.ts:18".
const drawByline = (m: CardMessage, about: Pick<CardThread, "status" | "place" | "number">) => {
  const number = about.number ?? null;
  const parts = [
    ...(number === null ? [] : [el("span", "card-number", String(number))]),
    ...drawWho(m),
    ...(isOnGitHub(about) ? [el("span", "", "on GitHub")] : []),
    ...(about.status.key === "draft" ? [el("span", "when", "writing")] : describeTime(m.at, about)),
    ...(about.place === "" ? [] : [el("span", "card-place", about.place)]),
  ];
  return el("span", "byline", ...parts);
};

// The card's first line, which does what a press on the card does.
const drawHead = (thread: CardThread): HTMLButtonElement => {
  const [first] = thread.messages;
  const { key, label } = describeHead(thread);
  const status = el("span", `status s-${key}`, key === "had" ? statusMark("done", label) : label);
  const head = el(
    "button",
    "card-head",
    ...(first === undefined ? [] : [drawByline(first, thread)]),
    ...(label === "" ? [] : [status]),
  );
  head.type = "button";
  return head;
};

const drawBody = (m: CardMessage): HTMLElement =>
  m.html === null ? el("div", "md words-full", m.text) : el("div", "md", parseRenderedHtml(m.html));

// About ten lines. A message taller than this is long, and shows about six (.clip.short).
const LONG_PX = 230;

const fitMessage = (clip: HTMLElement, height: number): void => {
  const isLong = height > LONG_PX;
  const isWhole = shownWhole.get(clip.dataset.message ?? "") ?? false;
  clip.classList.toggle("short", isLong && !isWhole);
  const button = clip.nextElementSibling;
  if (!(button instanceof HTMLButtonElement)) return;
  button.hidden = !isLong;
  button.setAttribute("aria-expanded", String(isWhole));
};

const heightOf = (clip: HTMLElement): number =>
  clip.firstElementChild?.getBoundingClientRect().height ?? 0;

// Every height is read before the first message changes, so the page is laid out once.
const fitMessages = (within: HTMLElement): void => {
  const clips = [...within.querySelectorAll<HTMLElement>(".clip")];
  const heights = clips.map(heightOf);
  for (const [at, clip] of clips.entries()) fitMessage(clip, heights[at] ?? 0);
};

// A message's words, and the arrow that shows all of a long one.
const drawWords = (key: string, m: CardMessage): readonly HTMLElement[] => {
  const body = drawBody(m);
  const clip = el("div", "clip", body);
  clip.dataset.message = key;
  const button = el("button", "clip-btn", lineIcon("down"));
  button.type = "button";
  button.hidden = true;
  button.setAttribute("aria-label", "The whole message");
  const show = (isWhole: boolean): void => {
    shownWhole.set(key, isWhole);
    fitMessage(clip, heightOf(clip));
  };
  button.onclick = () => {
    const isWhole = clip.classList.contains("short");
    show(isWhole);
    // shortened from its end, a long message would leave the reader far below it
    if (!isWhole) clip.closest(".msg")?.scrollIntoView({ block: "nearest" });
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

const drawReply = (m: CardMessage, at: number, thread: CardThread): HTMLElement =>
  el(
    "div",
    `msg ${m.agent ? "agent" : "user"}`,
    el("span", "byline", ...drawWho(m), ...describeTime(m.at, thread)),
    ...drawWords(messageKey(thread.id, at), m),
  );

// The place of a reply that is on its way.
const drawAwaited = ({ label, isMoving }: AwaitedReply): HTMLElement => {
  const dots = el("span", "dots", el("i"), el("i"), el("i"));
  dots.setAttribute("aria-hidden", "true");
  const words = el("span", "awaited-words", ...(isMoving ? [dots] : []), label);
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

const drawReplyBox = (
  thread: CardThread,
  reply: CardReply,
  actions: CardActions,
): HTMLFormElement => {
  const { ask } = reply;
  const input = ask === undefined ? el("input") : Object.assign(el("textarea"), { rows: 2 });
  input.id = `reply-${thread.id}`;
  input.placeholder = reply.placeholder;
  input.setAttribute("aria-label", `Reply to ${thread.id}`);
  input.value = typed.get(thread.id) ?? "";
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
  // shuts the box while a post is out; the button that sent it says so
  const showPosting = (): void => {
    const out = posting.get(thread.id);
    markBusy(send, out === "reply" ? "Sending…" : null);
    markBusy(askAgent, out === "ask" ? "Asking…" : null);
    input.disabled = reply.refusal !== null || out !== undefined;
    send.disabled = input.disabled;
    askAgent.disabled = input.disabled || (ask?.refusal ?? null) !== null;
  };
  showPosting();
  const error = errorLine();
  error.textContent = sendErrors.get(thread.id) ?? "";
  // an edited reply is not the one the host refused, so its error goes
  input.oninput = () => {
    typed.set(thread.id, input.value);
    sendErrors.delete(thread.id);
    error.textContent = "";
  };
  const why = (ask?.refusal ?? null) === null ? [] : [el("span", "hint", ask?.refusal ?? "")];
  const line =
    ask === undefined
      ? [el("div", "reply-line", input, send)]
      : [input, el("div", "reply-ways", send, askAgent, ...why)];
  const form = el("form", "reply-box", ...line, error);
  // Enter alone makes a new line in the bigger box
  input.onkeydown = (event) => {
    if (ask === undefined || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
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
    showPosting();
    const failed = isAsked
      ? await ask.post(text)
      : await sendPost(reply.url, { [reply.field]: text });
    posting.delete(thread.id);
    if (failed !== null) {
      showPosting();
      sendErrors.set(thread.id, failed);
      error.textContent = failed;
      // a redraw during the post left this box off the page; draw the card again to show why
      if (!form.isConnected) await actions.changed(thread);
      return;
    }
    typed.delete(thread.id);
    // busy until the redraw that reads the thread back puts the reply on the card
    await actions.changed(thread);
    if (!form.isConnected) return;
    input.value = "";
    showPosting();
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
      return;
    }
    await actions.changed(thread);
    if (button.isConnected) markBusy(button, null);
  };
  return button;
};

const drawGo = (thread: CardThread, label: string, actions: CardActions): HTMLButtonElement => {
  const button = el("button", "button btn go", label);
  button.type = "button";
  button.onclick = () => actions.go(thread);
  return button;
};

// openReply: opens the reply box, or null where there is none to open.
const drawFoot = (
  thread: CardThread,
  actions: CardActions,
  openReply: (() => void) | null,
): readonly HTMLElement[] => {
  const error = errorLine();
  const isOnPlace = thread.place !== "" || (thread.quote ?? null) !== null;
  const reply = el("button", "button btn", "Reply");
  reply.type = "button";
  reply.onclick = openReply;
  const buttons = [
    ...(openReply === null ? [] : [reply]),
    ...(thread.resolveUrl === null ? [] : [drawResolve(thread, thread.resolveUrl, actions, error)]),
    ...(thread.goLabel !== null && isOnPlace ? [drawGo(thread, thread.goLabel, actions)] : []),
  ];
  return buttons.length === 0 ? [] : [el("div", "card-foot", ...buttons, error)];
};

// What stands on a thread's line: how many replies it has and, while they are hidden, who wrote last.
const describeFold = (
  thread: CardThread,
  replies: readonly CardMessage[],
  open: boolean,
): readonly HTMLElement[] => {
  const last = replies.at(-1);
  const count = `${replies.length} ${replies.length === 1 ? "reply" : "replies"}`;
  return [
    el("span", "fold-arrow", open ? "▾" : "▸"),
    el("span", "fold-count", count),
    ...(open || last === undefined ? [] : [...drawWho(last), ...describeTime(last.at, thread)]),
  ];
};

// A thread with replies is closed to its first message until it is opened. A resolved one has its
// first message alone.
export const drawCard = (thread: CardThread, actions: CardActions): HTMLElement => {
  const { id } = thread;
  const [first, ...others] = thread.messages;
  const replies = thread.resolved ? [] : others;
  const awaited = thread.resolved ? null : (thread.awaited ?? null);
  const reply = thread.resolved ? null : thread.reply;
  const canFold = replies.length > 0;
  const head = drawHead(thread);
  const line = el("button", "fold-line byline");
  line.type = "button";
  const rest = el("div", "card-more");
  const card = el(
    "div",
    `card thread ${thread.audience} panel`,
    head,
    ...(thread.chip === null ? [] : [el("span", "chip", thread.chip)]),
    ...(thread.snippet === null ? [] : [el("pre", "snippet", thread.snippet)]),
    ...(thread.quote == null ? [] : [el("blockquote", "quote", `“${thread.quote}”`)]),
    ...(first === undefined ? [] : [el("div", "msg user", ...drawWords(messageKey(id, 0), first))]),
    ...(canFold ? [line] : []),
    rest,
  );
  const openReply = (): void => {
    opened.add(id);
    replying.add(id);
    focusedReply = id;
    showRest();
  };
  const drawRest = (): readonly HTMLElement[] => {
    const messages = [
      ...replies.map((message, at) => drawReply(message, at + 1, thread)),
      ...(awaited === null ? [] : [drawAwaited(awaited)]),
    ];
    const hasBox = reply !== null && (replying.has(id) || hasUnsent(id));
    return [
      ...(messages.length === 0 ? [] : [el("div", "replies", ...messages)]),
      ...(hasBox ? [drawReplyBox(thread, reply, actions)] : []),
      ...drawFoot(thread, actions, hasBox || reply === null ? null : openReply),
    ];
  };
  const showRest = (): void => {
    const open = !canFold || isOpen(id);
    if (canFold) {
      for (const button of [head, line]) button.setAttribute("aria-expanded", String(open));
      line.replaceChildren(...describeFold(thread, replies, open));
    }
    rest.replaceChildren(...(open ? drawRest() : []));
    rest.hidden = rest.childElementCount === 0;
    fitMessages(rest);
  };
  card.addEventListener("click", (event) => {
    const { target } = event;
    if (!(target instanceof Element)) return;
    // a press on a control, or the end of a selection of the card's words, is no press on the card
    if (target.closest("a, form, summary, button:not(.card-head, .fold-line)") !== null) return;
    if (getSelection()?.isCollapsed === false && !line.contains(target)) return;
    replying.delete(id);
    if (!canFold) {
      actions.go(thread);
      return;
    }
    if (hasUnsent(id)) return;
    if (!opened.delete(id)) opened.add(id);
    showRest();
  });
  showRest();
  card.classList.toggle("resolved", thread.resolved);
  card.dataset.cid = id;
  return card;
};

// Scrolls a card into the middle of the screen and rings it for a moment.
export const showCard = (card: HTMLElement): void => {
  card.scrollIntoView({ block: "center", behavior: "smooth" });
  card.classList.add("focus");
  setTimeout(() => card.classList.remove("focus"), RING_MS);
};

const drawTab = (view: PanelView, tab: Audience, label: string): HTMLButtonElement => {
  const count = countOpen(view.sections[tab]);
  const button = el("button", "", `${label} `, el("span", "count", String(count)));
  button.type = "button";
  button.dataset.tab = tab;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(view.tab === tab));
  button.onclick = () => view.pick(tab);
  return button;
};

// A comment of another place: who, where and its first words. Pressing it goes there.
const drawRow = (thread: CardThread, open: PanelView["openRow"]): HTMLButtonElement => {
  const [first] = thread.messages;
  const words =
    first === undefined || first.html === null
      ? (first?.text ?? "")
      : (parseRenderedHtml(first.html).textContent ?? "");
  const byline = el(
    "span",
    "byline",
    ...(first === undefined ? [] : drawWho(first)),
    // the file without its folders
    el("span", "card-place", thread.place.split("/").at(-1) ?? ""),
  );
  const row = el(
    "button",
    "card-row",
    byline,
    el("span", "row-words", words.trim().replace(/\s+/g, " ") || (thread.chip ?? "")),
  );
  row.type = "button";
  row.dataset.cid = thread.id;
  row.onclick = () => open(thread);
  return row;
};

const drawSection = (view: PanelView, section: PanelSection): readonly HTMLElement[] => {
  const cards = section.threads.map((thread) => {
    const own = view.draw(thread);
    if (own === null && section.isShort) return drawRow(thread, view.openRow);
    const card = own ?? drawCard(thread, view.actions);
    card.classList.toggle("focus", thread.id === view.focused);
    return card;
  });
  if (section.fold === null) {
    return section.label === null ? cards : [el("div", "group-label", section.label), ...cards];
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
  const alike = (on: Element | undefined): readonly HTMLElement[] =>
    [...(on?.querySelectorAll<HTMLElement>(held.localName) ?? [])].filter(
      ({ className }) => className === held.className,
    );
  const at = alike(card).findIndex((node) => node === held);
  const redrawn = [...target.querySelectorAll<HTMLElement>(".card")].find(
    ({ dataset }) => dataset.cid === card.dataset.cid,
  );
  alike(redrawn)[at]?.focus({ preventScroll: true });
};

// The side panel: the Agent and Team tabs when both have a use, then the open one's cards. With no
// card it is empty, and the box to ask the agent stands alone.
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
  const held = document.activeElement;
  // the tab not on screen too: its answer may come before a person looks
  for (const { threads } of Object.values(view.sections).flat()) threads.forEach(noteWait);
  const cards = [...sections.flatMap((section) => drawSection(view, section)), ...after];
  target.replaceChildren(
    ...(view.hasTabs ? [tabs] : []),
    ...(cards.length === 0 ? [] : [el("div", "threads-body", ...cards)]),
  );
  // now, so what scrolls to a card next finds it where it will stand
  fitMessages(target);
  refocus(target, held);
};

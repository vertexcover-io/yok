/// <reference lib="dom" />
import type { Comment } from "@yok/sdk/internal";
import { fetchSignedIn } from "./page-shared.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

// The run page's one comment card and the side panel that lists cards. viewer.html loads this file
// as /assets/comment-card.js, and pr-page.js imports it from that address, so every tab runs one copy.

export type Audience = "agent" | "team";
export type Mode = "inline" | "compact";
type Entry = Comment["thread"][number];
// A yok comment as GET /runs/:id/comments and the stream send it: each entry's markdown rendered.
export type ShownComment = Omit<Comment, "thread"> &
  Readonly<{ thread: readonly (Entry & Readonly<{ html: string }>)[] }>;
type HostThread = ThreadsBody["threads"][number];
type HostComment = ThreadsBody["comments"][number] | ThreadsBody["reviews"][number];

export type CardMessage = Readonly<{
  author: string;
  agent: boolean;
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
}>;
export type CardThread = Readonly<{
  id: string;
  audience: Audience;
  place: string;
  goLabel: string;
  // the code as it was, on an outdated thread
  snippet: string | null;
  // a review's verdict, or a yok comment's kind: Delete, Replace, Whole file, Approved
  chip: string | null;
  messages: readonly CardMessage[];
  status: Readonly<{ key: string; label: string }>;
  resolved: boolean;
  resolveUrl: string | null;
  reply: CardReply | null;
}>;
// changed: read again after the card posted a reply or a resolve; go: show the thread's inline card
export type CardActions = Readonly<{
  changed: () => unknown;
  go: (thread: CardThread) => void;
}>;
export type Readers = Readonly<{ you: string | null; people: Readonly<Record<string, string>> }>;
export type YokPlace = Readonly<{
  runId: string;
  place: string;
  goLabel: string;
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
  threads: readonly CardThread[];
  mode: Mode;
  // a folded <details> section such as Outdated, or null for an open list
  fold: Readonly<{ open: boolean; toggled: (open: boolean) => void }> | null;
}>;
export type PanelView = Readonly<{
  tab: Audience;
  notes: Readonly<Record<Audience, string>>;
  empty: Readonly<Record<Audience, string>>;
  sections: Readonly<Record<Audience, readonly PanelSection[]>>;
  // nodes above the list, such as the unsent batch or a read error
  top: Readonly<Record<Audience, readonly HTMLElement[]>>;
  focused: string | null;
  pick: (tab: Audience) => void;
  actions: CardActions;
}>;

const YOK_STATUS: Readonly<Record<Comment["status"], string>> = {
  sent: "Sending",
  delivered: "With the agent",
  answered: "Answered",
  changed: "Changed",
  declined: "Declined",
};
const REVIEW_VERDICTS: Readonly<Record<string, string>> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  DISMISSED: "Dismissed",
};
const ON_GITHUB = { key: "github", label: "On GitHub" } as const;
const RING_MS = 2200;

// Each card's reply box state, kept across redraws: the run's stream redraws often.
const typed = new Map<string, string>();
const posting = new Set<string>();
const sendErrors = new Map<string, string>();
let focusedReply: string | null = null;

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

// A button whose post is out says what it is doing, with the spinner the .btn[aria-busy] rule
// draws, and takes no second press; a null label puts its own label back.
export const markBusy = (button: HTMLButtonElement, label: string | null): void => {
  button.dataset.idle ??= button.textContent ?? "";
  button.disabled = label !== null;
  button.textContent = label ?? button.dataset.idle;
  if (label === null) button.removeAttribute("aria-busy");
  else button.setAttribute("aria-busy", "true");
};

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

export const timeAgo = (at: string, now: Date): string => {
  const minutes = Math.floor((now.getTime() - new Date(at).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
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

// "You" only for the viewer's own words: an entry with no user id comes from an ungated server or
// a draft.
export const authorOf = (entry: Pick<Entry, "by" | "userId">, readers: Readers): string => {
  if (entry.by === "agent") return "Agent";
  if (entry.userId === undefined || entry.userId === readers.you) return "You";
  return readers.people[entry.userId] ?? "A teammate";
};

// A team comment reaches no agent, so it has no delivery status.
const yokStatus = (c: ShownComment, waiting: string | null): CardThread["status"] => {
  if (c.audience === "team") return { key: "team", label: "For the team" };
  if (c.status === "sent" && waiting !== null) {
    return { key: "waiting", label: `Waiting: ${waiting}` };
  }
  return { key: c.status, label: YOK_STATUS[c.status] };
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
    goLabel: "Go to line",
    snippet,
    chip: null,
    messages: t.comments.map(hostMessage),
    status: ON_GITHUB,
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
  place: "Whole PR",
  goLabel: "Go to comment",
  snippet: null,
  chip: "state" in c ? (REVIEW_VERDICTS[c.state] ?? null) : null,
  messages: [hostMessage(c)],
  status: ON_GITHUB,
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

export const describeThread = (thread: CardThread): string => {
  if (thread.resolved) return resolvedWords(thread);
  const replies = thread.messages.length - 1;
  const count = replies < 1 ? "No replies" : `${replies} ${replies === 1 ? "reply" : "replies"}`;
  return `${count} · ${thread.status.label}`;
};

// A tab counts what still needs an eye: unresolved threads outside folded sections.
export const countOpen = (sections: readonly PanelSection[]): number =>
  sections
    .filter((section) => section.fold === null)
    .flatMap((section) => section.threads)
    .filter((thread) => !thread.resolved).length;

const drawByline = (m: CardMessage): HTMLElement => {
  const avatar = el(
    "span",
    m.agent ? "avatar agent" : "avatar",
    (m.author[0] ?? "?").toUpperCase(),
  );
  const when =
    m.at === null
      ? []
      : [
          Object.assign(el("span", "when", timeAgo(m.at, new Date())), {
            title: new Date(m.at).toLocaleString(),
          }),
        ];
  return el("span", "byline", avatar, el("span", "who", m.author), ...when);
};

const drawBody = (m: CardMessage): HTMLElement =>
  m.html === null ? el("div", "md words-full", m.text) : el("div", "md", parseRenderedHtml(m.html));

const drawMessage = (m: CardMessage): HTMLElement =>
  el("div", `msg ${m.agent ? "agent" : "user"}`, drawByline(m), drawBody(m));

const drawReplyBox = (
  thread: CardThread,
  reply: CardReply,
  actions: CardActions,
): HTMLFormElement => {
  const input = el("input");
  input.id = `reply-${thread.id}`;
  input.placeholder = reply.placeholder;
  input.setAttribute("aria-label", `Reply to ${thread.id}`);
  input.value = typed.get(thread.id) ?? "";
  input.disabled = reply.refusal !== null || posting.has(thread.id);
  input.title = reply.refusal ?? "";
  input.onfocus = () => {
    focusedReply = thread.id;
  };
  input.onblur = () => {
    if (focusedReply === thread.id) focusedReply = null;
  };
  if (focusedReply === thread.id) requestAnimationFrame(() => input.focus());
  const send = el("button", "btn", "Send");
  send.type = "submit";
  send.disabled = input.disabled;
  if (posting.has(thread.id)) markBusy(send, "Sending…");
  const error = errorLine();
  error.textContent = sendErrors.get(thread.id) ?? "";
  // an edited reply is not the one the host refused, so its error goes
  input.oninput = () => {
    typed.set(thread.id, input.value);
    sendErrors.delete(thread.id);
    error.textContent = "";
  };
  const form = el("form", "reply-box", el("div", "reply-line", input, send), error);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text === "" || posting.has(thread.id)) return;
    posting.add(thread.id);
    sendErrors.delete(thread.id);
    input.disabled = true;
    markBusy(send, "Sending…");
    const failed = await sendPost(reply.url, { [reply.field]: text });
    posting.delete(thread.id);
    if (failed !== null) {
      input.disabled = false;
      markBusy(send, null);
      sendErrors.set(thread.id, failed);
      error.textContent = failed;
      // a redraw during the post left this box off the page; draw the card again to show why
      if (!form.isConnected) await actions.changed();
      return;
    }
    typed.delete(thread.id);
    // busy until the redraw that reads the thread back puts the reply on the card
    await actions.changed();
    if (!form.isConnected) return;
    input.value = "";
    input.disabled = false;
    markBusy(send, null);
  };
  return form;
};

const drawResolve = (
  thread: CardThread,
  url: string,
  actions: CardActions,
  error: HTMLElement,
): HTMLButtonElement => {
  const button = el("button", "btn", thread.resolved ? "Unresolve" : "Resolve");
  button.type = "button";
  button.onclick = async () => {
    markBusy(button, thread.resolved ? "Unresolving…" : "Resolving…");
    const failed = await sendPost(url, { resolved: !thread.resolved });
    if (failed !== null) {
      markBusy(button, null);
      error.textContent = failed;
      return;
    }
    await actions.changed();
    if (button.isConnected) markBusy(button, null);
  };
  return button;
};

const drawGo = (thread: CardThread, actions: CardActions): HTMLButtonElement => {
  const button = el("button", "btn go", thread.goLabel);
  button.type = "button";
  button.onclick = () => actions.go(thread);
  return button;
};

// A compact entry reads its reply count and offers Go; an inline card offers Resolve when it can.
const drawFoot = (thread: CardThread, mode: Mode, actions: CardActions): HTMLElement => {
  const error = errorLine();
  const key = thread.resolved ? "resolved" : thread.status.key;
  if (mode === "compact") {
    const words = describeThread(thread);
    return el(
      "div",
      "card-foot",
      el("span", `status s-${key}`, words),
      drawGo(thread, actions),
      error,
    );
  }
  const words = thread.resolved ? resolvedWords(thread) : thread.status.label;
  const resolve =
    thread.resolveUrl === null ? [] : [drawResolve(thread, thread.resolveUrl, actions, error)];
  return el("div", "card-foot", el("span", `status s-${key}`, words), ...resolve, error);
};

// A resolved thread folds to its first message: no replies and no reply box.
export const drawCard = (thread: CardThread, mode: Mode, actions: CardActions): HTMLElement => {
  const shown = thread.resolved ? thread.messages.slice(0, 1) : thread.messages;
  const [first, ...replies] = shown;
  const card = el(
    "div",
    `card thread ${thread.audience} ${mode}`,
    el("div", "card-head", thread.place),
    ...(thread.chip === null ? [] : [el("span", "chip", thread.chip)]),
    ...(mode === "inline" && thread.snippet !== null ? [el("pre", "snippet", thread.snippet)] : []),
    ...(first === undefined ? [] : [drawMessage(first)]),
    ...(replies.length === 0 ? [] : [el("div", "replies", ...replies.map(drawMessage))]),
    ...(mode === "inline" && !thread.resolved && thread.reply !== null
      ? [drawReplyBox(thread, thread.reply, actions)]
      : []),
    drawFoot(thread, mode, actions),
  );
  card.classList.toggle("resolved", thread.resolved);
  card.dataset.cid = thread.id;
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

const drawSection = (view: PanelView, section: PanelSection): readonly HTMLElement[] => {
  const cards = section.threads.map((thread) => {
    const card = drawCard(thread, section.mode, view.actions);
    card.classList.toggle("focus", thread.id === view.focused);
    return card;
  });
  if (section.fold === null) {
    return section.label === null ? cards : [el("div", "group-label", section.label), ...cards];
  }
  const { open, toggled } = section.fold;
  const details = el(
    "details",
    "outdated",
    el("summary", "", `${section.label ?? ""} (${section.threads.length})`),
    ...cards,
  );
  details.open = open;
  details.ontoggle = () => toggled(details.open);
  return [details];
};

// The side panel of every tab: Agent and Team, a note on where the tab's comments go, then cards.
export const drawPanel = (target: HTMLElement, view: PanelView): void => {
  const tabs = el(
    "div",
    "threads-tabs",
    drawTab(view, "agent", "Agent"),
    drawTab(view, "team", "Team"),
  );
  tabs.setAttribute("role", "tablist");
  const sections = view.sections[view.tab].filter((section) => section.threads.length > 0);
  const top = view.top[view.tab];
  const empty =
    sections.length === 0 && top.length === 0 ? [el("p", "empty", view.empty[view.tab])] : [];
  target.replaceChildren(
    tabs,
    el("p", "tab-note", view.notes[view.tab]),
    el("div", "threads-body", ...top, ...empty, ...sections.flatMap((s) => drawSection(view, s))),
  );
};

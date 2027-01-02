/// <reference lib="dom" />
import type { Comment } from "@yok/sdk/internal";
import { findQuote, quoteContext } from "./anchor.ts";
import { drawDiagrams, redrawDiagrams } from "./diagrams.ts";
import { el, fetchSignedIn, notify, resolveFileLink } from "./page-shared.ts";

// The open file of a run, its comments' marks, and the + that starts a new comment. The run page's
// Artifacts tab and a chat's artifacts load this file as /assets/doc-view.js. Both pages have the
// elements it draws in: #docPane, which scrolls, with #docHost in it, #docHead over the file, and
// #plusBtn.

export type Anchor = Extract<NonNullable<Comment["anchor"]>, { quote: string }>;
export type Corner = Readonly<{ left: number; bottom: number }>;
export type FileComment = Readonly<{
  id: string;
  kind: string;
  anchor?: Comment["anchor"];
  thread: readonly Readonly<{ at: string }>[];
  // not sent yet
  draft?: boolean;
  resolvedAt?: string;
}>;
// What GET /runs/:id/file answers.
type FileReply = Readonly<
  | { type: "md"; path: string; html: string }
  | { type: "html" | "image" | "video"; path: string; raw: string }
  | { type: "text"; path: string; text: string }
  | { type: "binary"; path: string }
>;

export type DocPage = Readonly<{
  runId: () => string;
  // the file to show, or null
  path: () => string | null;
  // the comments on it, those not sent yet included
  comments: () => readonly FileComment[];
  // starts a comment on words or a picture, or with no anchor on the whole file. shown: what the box
  // calls them, when they are not words a person reads, as a diagram's source is
  comment: (anchor: Anchor | null, at: Corner, shown?: string) => unknown;
  // whether the box a comment is written in is open
  isCommenting: () => boolean;
  // a mark was pressed
  openComment: (id: string) => unknown;
  // a file was drawn, before its diagrams; null while one loads and when it cannot be read
  drawn: (view: HTMLElement | null) => unknown;
  // what stands in the file changed, so its marks have to be placed again
  changed: () => unknown;
  onKey: (event: KeyboardEvent) => unknown;
}>;

let doc: DocPage;
let currentReply: FileReply | null = null;
let blockKeys: ReadonlySet<string> = new Set();

const find = (id: string): HTMLElement => {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`the page has no #${id}`);
  return node;
};
const isNode = (target: EventTarget | null): target is Node =>
  target !== null && "nodeType" in target;
const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE;
const isText = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;
// An element of the HTML file's frame is no instance of this page's own classes.
const targetElement = ({ target }: Event): Element | null =>
  isNode(target) && isElement(target) ? target : null;
const findFrame = (): HTMLIFrameElement | null =>
  document.querySelector<HTMLIFrameElement>("#htmlFrame");

const base = (path: string): string => path.split("/").at(-1) ?? path;
const say = (title: string): void => notify({ title, key: title });

// Words can be picked in these two; a comment on any other file is on the whole of it.
export const canComment = (type: string): boolean => type === "md" || type === "html";

export const docRoot = (): HTMLElement | null =>
  document.getElementById("docRoot") ?? findFrame()?.contentDocument?.body ?? null;
const isArticle = (root: Element): boolean => root.id === "docRoot";

// ---- the file

const withLineLabels = (article: HTMLElement): void => {
  for (const table of article.querySelectorAll<HTMLElement>(":scope > table")) {
    const wrap = el("div", "table-wrap");
    wrap.dataset.lines = table.dataset.lines ?? "";
    table.replaceWith(wrap);
    wrap.append(table);
  }
};

const MARK_CSS =
  "mark.hl{color:inherit;background:rgba(245,166,35,.24);border-bottom:1px solid #935600;cursor:pointer;padding:1px 0}mark.hl.k-delete{background:#fbe2df;border-bottom-color:#b2362d;text-decoration:line-through}mark.hl.is-done{background:transparent;border-bottom-width:1px}.hl-number{cursor:pointer}.hl-number::after{content:attr(data-number);padding:0 3px;color:#935600;font:12px/0 monospace;vertical-align:super}[data-hl-picture]{outline:2px solid #935600;outline-offset:3px;cursor:pointer}:is(mark.hl,[data-hl-picture]).pulse{animation:pulseMark 1.2s ease-out}@keyframes pulseMark{0%,40%{box-shadow:0 0 0 4px #f5a623}100%{box-shadow:0 0 0 0 transparent}}";

// A page in the frame goes by the computer's setting on its own, so its root is told the person's
// choice. One that loads with a mode already set is not: its author chose it, or its own script reads
// the choice.
let toldRoot: HTMLElement | null = null;
const passTheme = (): void => {
  if (toldRoot === null) return;
  const { theme } = document.documentElement.dataset;
  if (theme) toldRoot.dataset.theme = theme;
  else delete toldRoot.dataset.theme;
};

const frameLoaded = (iframe: HTMLIFrameElement): void => {
  const inside = iframe.contentDocument;
  if (inside === null) return;
  const style = inside.createElement("style");
  style.textContent = MARK_CSS;
  inside.head.append(style);
  // for a file that sets no colours; any sooner, the frame would be white on a dark page as it loads
  iframe.style.background = "#fff";
  toldRoot = inside.documentElement.dataset.theme ? null : inside.documentElement;
  passTheme();
  inside.addEventListener("selectionchange", scheduleSelection);
  inside.addEventListener("click", onMarkClick);
  // a key pressed inside the frame does not reach the page
  inside.addEventListener("keydown", (event) => doc.onKey(event));
  inside.addEventListener("mousemove", showPlus);
  inside.addEventListener("scroll", followScroll, true);
  // the page's own script may draw a diagram after it has loaded, and its comments wait for it
  new MutationObserver((records) => {
    const isDrawn = records.some(({ addedNodes }) =>
      [...addedNodes].some((node) => node.nodeName === "svg"),
    );
    if (isDrawn) doc.changed();
  }).observe(inside.body, { childList: true, subtree: true });
  doc.changed();
};

// Every control added inside the article takes its label from CSS, so the page's text, which
// comments are anchored to, stays exactly the rendered markdown.
const FOLD_OVER = 40;
const FOLD_KEEP = 30;

const iconButton = (className: string, label: string): HTMLButtonElement => {
  const button = Object.assign(el("button", className), { type: "button" });
  button.setAttribute("aria-label", label);
  return button;
};

const copyButton = (pre: HTMLElement): HTMLButtonElement => {
  const button = iconButton("copy-btn", "Copy code");
  button.onclick = async () => {
    const text = pre.querySelector("code")?.textContent ?? "";
    const isCopied = await navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
    button.dataset.state = isCopied ? "copied" : "failed";
    setTimeout(() => button.removeAttribute("data-state"), 1500);
  };
  return button;
};

const foldButton = (pre: HTMLElement, lines: number): HTMLButtonElement => {
  pre.classList.add("folded");
  const button = iconButton("fold-btn", "Show all lines");
  button.dataset.more = String(lines - FOLD_KEEP);
  button.setAttribute("aria-expanded", "false");
  button.onclick = () => {
    const isFolded = pre.classList.toggle("folded");
    button.setAttribute("aria-expanded", String(!isFolded));
    button.setAttribute("aria-label", isFolded ? "Show all lines" : "Show fewer lines");
  };
  return button;
};

export const openInEditor = async (path: string, line: number | null): Promise<void> => {
  const res = await fetchSignedIn(`/runs/${doc.runId()}/open`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(line === null ? { path } : { path, line }),
  });
  say(res.ok ? `Opened ${base(path)} in your editor` : await res.text());
};

const openButton = (pre: HTMLElement, file: string): HTMLButtonElement => {
  const button = iconButton("open-btn", `Open ${file} in your editor`);
  const from = pre.querySelector<HTMLElement>(".hunk[data-from]")?.dataset.from;
  button.onclick = () => openInEditor(file, Number(from) || null);
  return button;
};

const EXPAND_STEP = 10;
type Way = "up" | "down";

const listHunks = (pre: HTMLElement): readonly HTMLElement[] => [
  ...pre.querySelectorAll<HTMLElement>(".hunk[data-from]"),
];
const rangeOf = ({ dataset }: HTMLElement) => ({
  from: Number(dataset.from),
  to: Number(dataset.to),
});

const hunkLimits = (pre: HTMLElement, hunk: HTMLElement) => {
  const hunks = listHunks(pre);
  const at = hunks.indexOf(hunk);
  const [before, after] = [at > 0 ? hunks[at - 1] : undefined, hunks[at + 1]];
  return {
    floor: before === undefined ? 1 : rangeOf(before).to + 1,
    ceiling: after === undefined ? Number(pre.dataset.total) : rangeOf(after).from - 1,
  };
};

const updateExpanders = (pre: HTMLElement): void => {
  for (const hunk of listHunks(pre)) {
    const { floor, ceiling } = hunkLimits(pre, hunk);
    const { from, to } = rangeOf(hunk);
    const left: Readonly<Record<Way, number>> = { up: from - floor, down: ceiling - to };
    for (const way of ["up", "down"] as const) {
      const button = hunk.querySelector<HTMLElement>(`:scope > .expand-btn[data-dir="${way}"]`);
      if (button === null) continue;
      button.hidden = left[way] <= 0;
      button.dataset.count = String(Math.min(EXPAND_STEP, left[way]));
    }
  }
};

const expandHunk = async (pre: HTMLElement, hunk: HTMLElement, way: Way): Promise<void> => {
  const { floor, ceiling } = hunkLimits(pre, hunk);
  const { from, to } = rangeOf(hunk);
  const [first, last] =
    way === "up"
      ? [Math.max(floor, from - EXPAND_STEP), from - 1]
      : [to + 1, Math.min(ceiling, to + EXPAND_STEP)];
  if (first > last) return;
  const file = pre.dataset.file ?? "";
  const res = await fetchSignedIn(
    `/runs/${doc.runId()}/source?path=${encodeURIComponent(file)}&from=${first}&to=${last}`,
  );
  if (!res.ok) return say(`Could not read ${file}`);
  const { lines }: Readonly<{ lines: readonly string[] }> = await res.json();
  const rows = lines.map((line) => `<span class="diff-line"> ${line}</span>`).join("\n");
  const button = hunk.querySelector(`:scope > .expand-btn[data-dir="${way}"]`);
  if (way === "up") {
    button?.insertAdjacentHTML("afterend", `${rows}\n`);
    hunk.dataset.from = String(first);
  } else {
    button?.insertAdjacentHTML("beforebegin", `\n${rows}`);
    hunk.dataset.to = String(last);
  }
  updateExpanders(pre);
};

const expandButton = (pre: HTMLElement, hunk: HTMLElement, way: Way): HTMLButtonElement => {
  const label = way === "up" ? "Show more lines above" : "Show more lines below";
  const button = iconButton("expand-btn", label);
  button.dataset.dir = way;
  button.onclick = () => expandHunk(pre, hunk, way);
  return button;
};

const addCodeTools = (article: HTMLElement): void => {
  for (const pre of article.querySelectorAll<HTMLElement>("pre[data-total]")) {
    for (const hunk of listHunks(pre)) {
      hunk.prepend(expandButton(pre, hunk, "up"));
      hunk.append(expandButton(pre, hunk, "down"));
    }
    updateExpanders(pre);
  }
  article.addEventListener("click", (event) => {
    const chip = targetElement(event)?.closest<HTMLElement>("code[data-path]");
    if (!chip?.dataset.path || String(getSelection()).length > 0) return;
    void openInEditor(chip.dataset.path, Number(chip.dataset.line) || null);
  });
  for (const pre of article.querySelectorAll<HTMLElement>("pre:not(.mermaid)")) {
    if (pre.dataset.file) pre.append(openButton(pre, pre.dataset.file));
    pre.append(copyButton(pre));
    const code = pre.querySelector("code")?.textContent ?? "";
    const lines = code.replace(/\n$/, "").split("\n").length;
    if (lines > FOLD_OVER) pre.append(foldButton(pre, lines));
  }
};

// A file that opens faster than this shows no loader, which would only flicker.
const OPENING_MS = 150;
const openingLine = (path: string): HTMLElement => {
  const line = el("p", "opening", `Opening ${base(path)}…`);
  line.setAttribute("role", "status");
  return line;
};

// Holds the loader over MEDIA, a page, a picture or a video in HOLDER, until its READY event.
const awaitOpening = (
  holder: HTMLElement,
  media: HTMLElement,
  { path, ready }: Readonly<{ path: string; ready: string }>,
): void => {
  const wait = setTimeout(() => {
    holder.classList.add("is-opening");
    media.before(openingLine(path));
  }, OPENING_MS);
  const settle = (): void => {
    clearTimeout(wait);
    holder.classList.remove("is-opening");
    holder.querySelector(".opening")?.remove();
  };
  for (const event of [ready, "error"]) media.addEventListener(event, settle);
};

const drawArticle = (html: string): HTMLElement => {
  const article = Object.assign(el("article", "doc"), { id: "docRoot", innerHTML: html });
  withLineLabels(article);
  addCodeTools(article);
  // drawing takes the source away, and it is what a comment on the diagram quotes
  for (const pre of article.querySelectorAll<HTMLElement>("pre.mermaid")) {
    pre.dataset.source = pre.textContent.trim();
  }
  return article;
};

const drawHtmlFile = ({ path, raw }: Readonly<{ path: string; raw: string }>): HTMLElement => {
  // Same-origin and unsandboxed on purpose: the agent that writes artifacts already runs as this
  // user with a shell and yok, and a sandbox breaks sibling module scripts, fetch() and comments
  // on text a script writes after load.
  const iframe = Object.assign(el("iframe"), { id: "htmlFrame", src: raw, title: path });
  iframe.addEventListener("load", () => frameLoaded(iframe));
  const frame = el("div", "html-frame", el("div", "html-chrome", path), iframe);
  awaitOpening(frame, iframe, { path, ready: "load" });
  return frame;
};

const drawMedia = (media: HTMLElement, path: string, ready: string): HTMLElement => {
  const box = el("div", "img-view", media);
  awaitOpening(box, media, { path, ready });
  return box;
};

const drawFile = (reply: FileReply): HTMLElement => {
  switch (reply.type) {
    case "md":
      return drawArticle(reply.html);
    case "html":
      return drawHtmlFile(reply);
    case "image": {
      const image = Object.assign(el("img"), { src: reply.raw, alt: base(reply.path) });
      return drawMedia(image, reply.path, "load");
    }
    case "video": {
      const parts = { src: reply.raw, controls: true, preload: "metadata" } as const;
      return drawMedia(Object.assign(el("video"), parts), reply.path, "loadedmetadata");
    }
    case "text": {
      const lines = reply.text.replace(/\n$/, "").split("\n");
      return el("pre", "code-view", ...lines.map((line) => el("span", "", line || " ")));
    }
    case "binary":
      return el("p", "empty", "No preview for this file type.");
  }
};

const listBlocks = (view: HTMLElement): readonly HTMLElement[] => [
  ...view.querySelectorAll<HTMLElement>(":scope > [data-lines]"),
];
const blockKey = (block: HTMLElement): string => `${block.dataset.lines}|${block.textContent}`;

const flashChanged = (view: HTMLElement, before: ReadonlySet<string>): void => {
  if (before.size === 0) return;
  view.classList.add("flash");
  for (const block of listBlocks(view)) {
    if (!before.has(blockKey(block))) block.classList.add("changed");
  }
};

const readFile = async (path: string): Promise<FileReply | "refused"> => {
  const res = await fetchSignedIn(`/runs/${doc.runId()}/file?path=${encodeURIComponent(path)}`);
  return res.ok ? res.json() : "refused";
};

// Where a pressed link in the document's own words goes among the run's files; undefined when the
// browser follows it itself, as it does one pressed with a key held.
export const findFileLink = (event: MouseEvent): ReturnType<typeof resolveFileLink> => {
  if (!targetElement(event)?.closest("#docRoot")) return undefined;
  if (event.metaKey || event.ctrlKey || event.shiftKey) return undefined;
  // a diagram's link stands in a shadow root, where the event's target is only the root's box
  const pressed = event.composedPath().find((node) => isNode(node) && isElement(node));
  const link = pressed?.closest("a[href]:not(.anchor)");
  if (!link) return undefined;
  return resolveFileLink(link.getAttribute("href") ?? "", doc.path() ?? "");
};

// Puts the open file away, before another one shows.
export const clearFile = (): void => {
  currentReply = null;
  blockKeys = new Set();
  hidePlus();
};

// Reads the file and draws it, unless the page has gone to another one meanwhile. keepScroll: it is
// the file on screen, which changed.
export const showFile = async (
  path: string,
  { keepScroll }: Readonly<{ keepScroll: boolean }>,
): Promise<void> => {
  const wait = keepScroll
    ? undefined
    : setTimeout(() => {
        if (doc.path() !== path) return;
        find("docHost").replaceChildren(openingLine(path));
        doc.drawn(null);
      }, OPENING_MS);
  const reply = await readFile(path).catch(() => "lost" as const);
  clearTimeout(wait);
  if (doc.path() !== path) return;
  if (reply === "lost" && keepScroll) return;
  if (typeof reply === "string") {
    currentReply = null;
    find("docHost").replaceChildren(el("p", "empty", "This file could not be read."));
    doc.drawn(null);
    return;
  }
  // drawn again, it would lose the words a person has selected
  if (keepScroll && JSON.stringify(reply) === JSON.stringify(currentReply)) return;
  currentReply = reply;
  const pane = find("docPane");
  const top = pane.scrollTop;
  const before = blockKeys;
  const view = drawFile(reply);
  pane.classList.toggle("can-comment", canComment(reply.type));
  find("docHost").replaceChildren(view);
  hidePlus();
  const isMarkdown = reply.type === "md";
  blockKeys = new Set(isMarkdown ? listBlocks(view).map(blockKey) : []);
  if (isMarkdown && keepScroll) flashChanged(view, before);
  pane.scrollTop = keepScroll ? top : 0;
  doc.drawn(view);
  // after the blocks are compared: a drawing takes a diagram's text away
  if (isMarkdown) drawDiagrams(view, "agent");
  doc.changed();
};

// ---- pictures

// A diagram or an image takes a comment as a whole: marks inside one would break its drawing. So does
// a diagram that could not be drawn, whose marks are placed before that is known.
const DIAGRAM = ".mermaid, pre[data-source]";
type Picture = HTMLElement | SVGElement;

const elementOf = (node: Node): Element | null => (isElement(node) ? node : node.parentElement);

const pictureAt = (node: Node): Picture | null => {
  const at = elementOf(node);
  const svg = at?.closest("svg") ?? null;
  return (
    at?.closest<HTMLElement>(DIAGRAM) ??
    svg?.parentElement?.closest("svg") ??
    svg ??
    at?.closest("img") ??
    null
  );
};

const listPictures = (root: Element): readonly Picture[] =>
  [...root.querySelectorAll<Picture>(`${DIAGRAM}, svg, img`)].filter(
    (node) => pictureAt(node) === node,
  );

// What a comment on a picture quotes. It names the picture again after a redraw, whose ids differ.
const pictureWords = (picture: Picture): string => {
  if (picture.dataset.source) return picture.dataset.source;
  if (picture.tagName === "IMG") {
    return picture.getAttribute("alt") || base(picture.getAttribute("src") ?? "") || "Image";
  }
  const svg = picture.matches("svg") ? picture : picture.querySelector("svg");
  if (svg === null) return picture.textContent?.trim() || "Diagram";
  const labels = [...svg.querySelectorAll("text, foreignObject")].map((label) =>
    (label.textContent ?? "").trim().replace(/\s+/g, " "),
  );
  return labels.filter(Boolean).join(" · ") || svg.getAttribute("aria-label") || "Diagram";
};

const pictureLabel = (picture: Picture): string =>
  picture.tagName === "IMG" ? `Image ${pictureWords(picture)}` : "Diagram";

const picturePlace = (picture: Picture, root: Element): Pick<Anchor, "lines" | "selector"> => {
  if (!isArticle(root)) return { selector: cssPath(picture, root) };
  const lines = linesOf(picture);
  return lines === null ? {} : { lines };
};

// A comment on a picture has no words around it; one on text always has some.
const findPicture = (root: Element, anchor: Anchor): Picture | null => {
  if (anchor.before !== "" || anchor.after !== "") return null;
  const same = listPictures(root).filter((picture) => pictureWords(picture) === anchor.quote);
  const isHere = (picture: Picture): boolean => {
    const { lines, selector } = picturePlace(picture, root);
    return String(lines) === String(anchor.lines) && selector === anchor.selector;
  };
  return same.find(isHere) ?? same[0] ?? null;
};

// ---- the comments' marks

// The words a comment anchors to: a picture's own are not among them.
const textNodes = (root: Element): readonly Text[] => {
  const { SHOW_ELEMENT, SHOW_TEXT, FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter;
  const walker = root.ownerDocument.createTreeWalker(root, SHOW_ELEMENT | SHOW_TEXT, (node) => {
    if (!isElement(node)) return FILTER_ACCEPT;
    return node.matches(`${DIAGRAM}, svg, style, script`) ? FILTER_REJECT : FILTER_SKIP;
  });
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (isText(node)) nodes.push(node);
  }
  return nodes;
};

const docText = (root: Element): string =>
  textNodes(root)
    .map(({ data }) => data)
    .join("");

// Characters of the document's text before the point (container, offset), cards left out.
const textOffset = (root: Element, container: Node, offset: number): number => {
  const point = root.ownerDocument.createRange();
  point.setStart(container, offset);
  let count = 0;
  for (const node of textNodes(root)) {
    if (node === container) return count + offset;
    if (point.comparePoint(node, 0) >= 0) return count;
    count += node.data.length;
  }
  return count;
};

type Mark = Readonly<{
  // its place among the file's comments, the first one asked being 1
  number: number;
  // what the picture it is on is called, or null on words
  picture: string | null;
}>;
let marks: ReadonlyMap<string, Mark> = new Map();

// Where a comment stands in the file it is on, once that file has been drawn.
export const findMark = (id: string): Mark | undefined => marks.get(id);

const clearMarks = (root: Element): void => {
  for (const picture of root.querySelectorAll<Picture>("[data-hl-picture]")) {
    for (const name of ["hlPicture", "cid", "number"]) delete picture.dataset[name];
  }
  for (const number of root.querySelectorAll(".hl-number")) number.remove();
  for (const mark of root.querySelectorAll("mark.hl")) {
    const parent = mark.parentNode;
    mark.replaceWith(...mark.childNodes);
    parent?.normalize();
  }
};

const addNumber = (mark: Picture, { id }: FileComment, number: number): void => {
  const label = mark.ownerDocument.createElement("span");
  label.className = "hl-number";
  for (const node of [mark, label]) node.dataset.number = String(number);
  label.dataset.cid = id;
  mark.after(label);
};

const wrapWords = (
  root: Element,
  [start, end]: readonly [number, number],
  comment: FileComment,
  number: number,
): void => {
  const hits: [node: Text, from: number, to: number][] = [];
  let pos = 0;
  for (const node of textNodes(root)) {
    const stop = pos + node.data.length;
    if (stop > start && pos < end) {
      hits.push([node, Math.max(start, pos) - pos, Math.min(end, stop) - pos]);
    }
    pos = stop;
    if (pos >= end) break;
  }
  for (const [node, from, to] of hits) {
    const text = from > 0 ? node.splitText(from) : node;
    if (to - from < text.data.length) text.splitText(to - from);
    const mark = root.ownerDocument.createElement("mark");
    mark.className = `hl k-${comment.kind}`;
    if (comment.draft) mark.classList.add("is-draft");
    if (comment.resolvedAt) mark.classList.add("is-done");
    mark.dataset.cid = comment.id;
    text.before(mark);
    mark.append(text);
    // words over several nodes get several marks; the number follows the last
    if (node === hits.at(-1)?.[0]) addNumber(mark, comment, number);
  }
};

const markPicture = (picture: Picture, comment: FileComment, number: number): void => {
  picture.dataset.hlPicture = "";
  picture.dataset.cid = comment.id;
  addNumber(picture, comment, number);
};

type Placed = Readonly<{
  comment: FileComment;
  picture: Picture | null;
  range: readonly [number, number];
}>;

const placeComment = (root: Element, text: string, comment: FileComment): Placed | null => {
  const { anchor } = comment;
  if (anchor === undefined || !("quote" in anchor)) return null;
  const picture = findPicture(root, anchor);
  if (picture === null) {
    const range = findQuote(text, anchor);
    return range && { comment, picture, range };
  }
  if (picture.parentNode === null) return null;
  const at = textOffset(
    root,
    picture.parentNode,
    [...picture.parentNode.childNodes].indexOf(picture),
  );
  return { comment, picture, range: [at, at] };
};

const startedAt = ({ comment }: Placed): string => comment.thread[0]?.at ?? "unsent";

// Marks the words and pictures the file's comments are on, each with its comment's number.
export const markComments = (): void => {
  const comments = doc.comments();
  const ids = new Set(comments.map(({ id }) => id));
  const others = [...marks].filter(([id]) => !ids.has(id));
  const root = docRoot();
  if (root === null || currentReply === null) {
    marks = new Map(others);
    return;
  }
  clearMarks(root);
  const text = docText(root);
  const placed = comments
    .flatMap((comment) => placeComment(root, text, comment) ?? [])
    .toSorted((a, b) => a.range[0] - b.range[0]);
  // numbered as their cards stand in the panel: the first one asked is 1, one not sent yet is last
  const byStart = placed.toSorted((a, b) => {
    const [first, second] = [startedAt(a), startedAt(b)];
    return first < second ? -1 : Number(first > second);
  });
  const mine = byStart.map(({ comment, picture }, at): [string, Mark] => [
    comment.id,
    { number: at + 1, picture: picture && pictureLabel(picture) },
  ]);
  marks = new Map([...others, ...mine]);
  // from the end, so a mark never moves the words of one still to come
  for (const { comment, picture, range } of placed.toReversed()) {
    const number = marks.get(comment.id)?.number ?? 0;
    if (picture === null) wrapWords(root, range, comment, number);
    else markPicture(picture, comment, number);
  }
};

const onMarkClick = (event: MouseEvent): void => {
  const mark = targetElement(event)?.closest<HTMLElement>(
    "mark[data-cid], [data-hl-picture], .hl-number",
  );
  if (!mark?.dataset.cid) return;
  const selection = mark.ownerDocument.getSelection();
  if (selection?.isCollapsed) doc.openComment(mark.dataset.cid);
};

// ---- the words a new comment is on

const headingFor = (root: Element, node: Node): string => {
  const before = [...root.querySelectorAll("h2, h3")].filter((heading) => {
    const at = heading.compareDocumentPosition(node);
    return (at & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)) !== 0;
  });
  const h2 = before.findLastIndex(({ tagName }) => tagName === "H2");
  const h3 = before.slice(h2 + 1).at(-1);
  return [before[h2], h3].flatMap((heading) => heading?.textContent?.trim() || []).join(" > ");
};

const linesOf = (node: Node): [number, number] | null => {
  const lines = elementOf(node)?.closest<HTMLElement>("[data-lines]")?.dataset.lines;
  if (lines === undefined) return null;
  const [from = 0, to = from] = lines.split("-").map(Number);
  return [from, to];
};

const mergedLines = (a: Node, b: Node): [number, number] | null => {
  const found = [linesOf(a), linesOf(b)].flatMap((lines) => (lines === null ? [] : [lines]));
  if (found.length === 0) return null;
  return [Math.min(...found.map(([from]) => from)), Math.max(...found.map(([, to]) => to))];
};

const cssPath = (node: Node, root: Element): string => {
  const parts: string[] = [];
  for (let at = elementOf(node); at !== null && at !== root; at = at.parentElement) {
    const { tagName, classList } = at;
    if (tagName === "MARK") continue;
    const same = [...(at.parentElement?.children ?? [])].filter((c) => c.tagName === tagName);
    const nth = same.length > 1 ? `:nth-of-type(${same.indexOf(at) + 1})` : "";
    parts.unshift(`${tagName.toLowerCase()}${classList[0] ? `.${classList[0]}` : ""}${nth}`);
  }
  return parts.join(" > ");
};

// The words in RANGE with what finds them again, or null when it holds none.
export const anchorOf = (root: Element, range: Range): Anchor | null => {
  const full = docText(root);
  const from = textOffset(root, range.startContainer, range.startOffset);
  const raw = full.slice(from, textOffset(root, range.endContainer, range.endOffset));
  const quote = raw.trim();
  if (quote === "") return null;
  const start = from + (raw.length - raw.trimStart().length);
  const anchor = { quote, ...quoteContext(full, start, quote) };
  if (!isArticle(root)) return { ...anchor, selector: cssPath(range.startContainer, root) };
  const lines = mergedLines(range.startContainer, range.endContainer);
  const heading = headingFor(root, range.startContainer);
  return { ...anchor, ...(lines ? { lines } : {}), ...(heading ? { heading } : {}) };
};

type Selected = Readonly<{ range: Range; anchor: Anchor }>;

export const captureSelection = (): Selected | null => {
  const root = docRoot();
  const selection = root?.ownerDocument.getSelection();
  if (root === null || !selection || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const anchor = anchorOf(root, range);
  return anchor && { range, anchor };
};

// A block's own words: a list item's nested list has blocks of its own.
export const ownRange = (block: Element): Range => {
  const range = block.ownerDocument.createRange();
  range.selectNodeContents(block);
  const nested = block.querySelector(":scope > ul, :scope > ol");
  if (nested !== null) range.setEndBefore(nested);
  return range;
};

// The comment's box quotes the words; left selected in an HTML file's frame, they would bring the +
// back.
export const dropSelection = (): void => {
  hidePlus();
  window.getSelection()?.removeAllRanges();
  findFrame()?.contentDocument?.getSelection()?.removeAllRanges();
};

// ---- the + beside the selected words or a block

const BLOCKS = "h1, h2, h3, h4, h5, h6, p, li, tr, pre, blockquote, dt, dd";
// smaller ones are icons, part of the text they stand in
const PICTURE_MIN = 60;
// the block under the pointer, or null
let plusBlock: Element | null = null;
// the words the + stands beside until they are cleared, or null
let selected: Selected | null = null;

export const hidePlus = (): void => {
  plusBlock = null;
  selected = null;
  find("plusBtn").hidden = true;
};

const blockAt = (node: Node): Element | null => {
  const picture = pictureAt(node);
  const box = picture?.getBoundingClientRect();
  if (box && box.width >= PICTURE_MIN && box.height >= PICTURE_MIN) return picture;
  const block = elementOf(node)?.closest(BLOCKS) ?? null;
  return block?.textContent?.trim() ? block : null;
};

// Where the HTML file's frame has its corner, from which it counts every place in it.
const frameOffset = (): Readonly<{ x: number; y: number }> => {
  const frame = findFrame();
  return frame?.contentDocument?.body ? frame.getBoundingClientRect() : { x: 0, y: 0 };
};

const boxOnPage = (box: DOMRect): Corner & Readonly<{ top: number }> => {
  const { x, y } = frameOffset();
  return { left: box.left + x, top: box.top + y, bottom: box.bottom + y };
};

// The part of the page the file shows through: under its header and the run's tabs, and on a phone
// over the menu at the bottom.
const fileWindow = (): Readonly<{ top: number; bottom: number }> => {
  const pane = find("docPane").getBoundingClientRect();
  const frame = findFrame()?.getBoundingClientRect() ?? pane;
  const menu = getComputedStyle(document.documentElement).getPropertyValue("--menu-h");
  const over = ["docHead", "runBar"].flatMap(
    (id) => document.getElementById(id)?.getBoundingClientRect().bottom ?? [],
  );
  return {
    top: Math.max(0, pane.top, frame.top, ...over),
    bottom: Math.min(innerHeight - Number.parseFloat(menu), pane.bottom, frame.bottom),
  };
};

// AT: the block whose column the + stands in. TOP: where the words or the block begin.
const placePlus = (at: Element, top: number, label: string): void => {
  const root = docRoot();
  if (root === null) return;
  const left = isArticle(root)
    ? root.getBoundingClientRect().left + 3
    : Math.max(frameOffset().x + 2, boxOnPage(at.getBoundingClientRect()).left - 28);
  const button = find("plusBtn");
  button.style.left = `${left}px`;
  // what is tall and scrolled past its start keeps the button in sight
  button.style.top = `${Math.max(top + 1, fileWindow().top + 4)}px`;
  button.setAttribute("aria-label", label);
  button.hidden = false;
};

// Beside the selected words, and out of sight while they are.
const placeByWords = ({ range }: Selected): void => {
  const words = boxOnPage(range.getBoundingClientRect());
  const { top, bottom } = fileWindow();
  const at = blockAt(range.startContainer) ?? elementOf(range.startContainer);
  if (at === null || words.bottom <= top || words.top >= bottom) {
    find("plusBtn").hidden = true;
    return;
  }
  placePlus(at, words.top, "Comment on the selected words");
};

// set while a changed selection has not moved the + yet
let selectionTimer: ReturnType<typeof setTimeout> | null = null;
const followSelection = (): void => {
  if (selectionTimer !== null) clearTimeout(selectionTimer);
  selectionTimer = null;
  const captured = captureSelection();
  if (captured === null) {
    if (selected !== null) hidePlus();
    return;
  }
  plusBlock = null;
  selected = captured;
  placeByWords(captured);
};

const scheduleSelection = (): void => {
  if (selectionTimer !== null) clearTimeout(selectionTimer);
  selectionTimer = setTimeout(followSelection, 220);
};

const followScroll = (): void => (selected === null ? hidePlus() : placeByWords(selected));
const leaveBlock = (): void => {
  if (selected === null) hidePlus();
};

// With the pointer over no block, such as on its way to the button, the button stays where it is.
const showPlus = (event: MouseEvent): void => {
  // while words are being selected it stays, and once they are it stands beside them
  if (selected !== null || event.buttons !== 0) return;
  const root = docRoot();
  const target = targetElement(event);
  if (target === null || !root?.contains(target) || doc.isCommenting()) return;
  const block = blockAt(target);
  if (block === null || !root.contains(block) || block === plusBlock) return;
  const last = plusBlock?.getBoundingClientRect();
  // left of a nested item lies the item around it
  const isBeside = last && event.clientY >= last.top && event.clientY <= last.bottom;
  if (isBeside && block.contains(plusBlock)) return;
  plusBlock = block;
  const label = pictureAt(block) === block ? "Comment on this picture" : "Comment on this block";
  placePlus(block, boxOnPage(block.getBoundingClientRect()).top, label);
};

// The box opens under the words, so that they stay in sight.
export const commentOnWords = ({ anchor, range }: Selected): unknown =>
  doc.comment(anchor, boxOnPage(range.getBoundingClientRect()));

const commentOnPicture = (root: Element, picture: Picture, left: number): unknown => {
  const heading = isArticle(root) ? headingFor(root, picture) : "";
  const anchor: Anchor = {
    quote: pictureWords(picture),
    before: "",
    after: "",
    ...picturePlace(picture, root),
    ...(heading ? { heading } : {}),
  };
  // under the picture, so that it stays in sight while the person writes about it
  const { bottom } = boxOnPage(picture.getBoundingClientRect());
  return doc.comment(anchor, { left, bottom }, pictureLabel(picture));
};

const pressPlus = (): unknown => {
  if (selectionTimer !== null) followSelection();
  if (selected !== null) return commentOnWords(selected);
  const root = docRoot();
  if (root === null || plusBlock === null || !root.contains(plusBlock)) return hidePlus();
  const at = find("plusBtn").getBoundingClientRect();
  const picture = pictureAt(plusBlock);
  if (picture === plusBlock) return commentOnPicture(root, picture, at.left);
  return doc.comment(anchorOf(root, ownRange(plusBlock)), at);
};

const isInside = (id: string, { relatedTarget }: MouseEvent): boolean =>
  isNode(relatedTarget) && find(id).contains(relatedTarget);

// Starts the viewer on the page, which says what to show and what a comment does.
export const mountDoc = (page: DocPage): void => {
  doc = page;
  const [host, pane, plus] = [find("docHost"), find("docPane"), find("plusBtn")];
  host.addEventListener("mousemove", showPlus);
  host.addEventListener("click", onMarkClick);
  pane.addEventListener("scroll", followScroll);
  addEventListener("scroll", followScroll);
  // the words move as the file is drawn anew, a panel opens or another tab shows
  const sizes = new ResizeObserver(() => {
    if (selected !== null) placeByWords(selected);
  });
  for (const node of [pane, host]) sizes.observe(node);
  pane.addEventListener("mouseleave", (event) => {
    if (!isInside("plusBtn", event)) leaveBlock();
  });
  plus.addEventListener("mouseleave", (event) => {
    if (!isInside("docPane", event)) leaveBlock();
  });
  // or the press would clear the selected words
  plus.addEventListener("mousedown", (event) => event.preventDefault());
  plus.addEventListener("click", pressPlus);
  // An HTML file's frame keeps its words selected through a press outside it, which would bring back
  // a + that Escape put away. The frame tells of its own selection.
  document.addEventListener("selectionchange", () => {
    if (findFrame() === null) scheduleSelection();
  });
  document.addEventListener("keydown", (event) => page.onKey(event));
  document.addEventListener("yok:theme", () => {
    passTheme();
    redrawDiagrams();
  });
};

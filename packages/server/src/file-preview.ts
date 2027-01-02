/// <reference lib="dom" />
import type { FileDiffMetadata } from "@pierre/diffs";
import { readText, type Side } from "./code-files.ts";
import { drawMarkdown, el } from "./comment-card.ts";
import { fetchSignedIn } from "./page-shared.ts";

// How a file looks, on the Code tab, beside its changed lines.
export type PreviewKind = "image" | "video" | "audio" | "pdf" | "markdown" | "json" | "download";

export type PreviewedFile = Readonly<{
  path: string;
  kind: PreviewKind;
  sides: readonly Side[];
  // the address a side of any changed file is read at
  urlAt: (path: string, side: Side) => string;
}>;

const ENDINGS: readonly (readonly [PreviewKind, RegExp])[] = [
  ["image", /\.(png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i],
  ["video", /\.(mp4|webm|mov|ogv)$/i],
  ["audio", /\.(mp3|wav|ogg|m4a|flac)$/i],
  ["pdf", /\.pdf$/i],
  ["markdown", /\.(md|markdown)$/i],
  ["json", /\.json$/i],
];

// null for a file whose changed lines are all there is to see.
export const findPreview = (path: string, isBinary: boolean): PreviewKind | null =>
  ENDINGS.find(([, ending]) => ending.test(path))?.[0] ?? (isBinary ? "download" : null);

const isDocument = (kind: PreviewKind): boolean => kind === "markdown" || kind === "json";

// A document opens on its changed lines, which take comments; anything else as it looks.
export const opensOnPreview = (kind: PreviewKind | null, hasLines: boolean): boolean =>
  kind !== null && !(hasLines && isDocument(kind));

// The sides a preview shows: a picture or a video that changed stands beside what it was.
export const listSides = (kind: PreviewKind, type: FileDiffMetadata["type"]): readonly Side[] => {
  if (type === "deleted") return ["old"];
  const isChanged = type === "change" || type === "rename-changed";
  return isChanged && (kind === "image" || kind === "video") ? ["old", "new"] : ["new"];
};

const GONE = "it is not there any more. The branch may have moved on since: press Refresh.";
const LFS_POINTER = "version https://git-lfs.github.com/spec/v1";

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const cannotRead = (why: string): HTMLElement =>
  el("p", "hint", `This file could not be read: ${why}`);

// Why the file at URL is not what the browser asked for, or null when it is. A picture that did not
// load does not say.
const findReason = async (url: string): Promise<string | null> => {
  const length = LFS_POINTER.length - 1;
  const res = await fetchSignedIn(url, { headers: { range: `bytes=0-${length}` } });
  if (res.status === 404) return GONE;
  // it may hold secrets
  if (res.status === 403) return res.text();
  return (await res.text()) === LFS_POINTER
    ? "it is kept in Git LFS, which yok does not open."
    : null;
};

const downloadLink = (path: string, url: string): HTMLAnchorElement => {
  const link = el("a", "button btn", "Download");
  return Object.assign(link, { href: url, download: path.split("/").at(-1) ?? path });
};

const drawMedia = (kind: PreviewKind, path: string, url: string): HTMLElement => {
  switch (kind) {
    case "image":
      return Object.assign(el("img"), { alt: path, loading: "lazy", src: url });
    case "video":
      return Object.assign(el("video"), { controls: true, preload: "metadata", src: url });
    case "audio":
      return Object.assign(el("audio"), { controls: true, preload: "metadata", src: url });
    case "pdf":
      return Object.assign(el("iframe"), { title: path, loading: "lazy", src: url });
    default:
      return downloadLink(path, url);
  }
};

const drawSides = (place: HTMLElement, file: PreviewedFile): readonly HTMLElement[] => {
  const { path, kind, sides, urlAt } = file;
  return sides.map((side) => {
    const url = urlAt(path, side);
    const media = drawMedia(kind, path, url);
    // neither a frame nor a link tells that its file did not come
    const isSilent = kind === "pdf" || kind === "download";
    const explain = async (): Promise<void> => {
      const reason = await findReason(url).catch(describeError);
      if (isSilent && reason === null) return;
      if (latest.get(place) === file) place.dataset.failed = "";
      const shown =
        reason === null
          ? [el("p", "hint", "This browser could not show the file."), downloadLink(path, url)]
          : [cannotRead(reason)];
      media.replaceWith(...shown);
    };
    if (isSilent) void explain();
    media.addEventListener("error", explain);
    if (sides.length === 1) return el("figure", "", media);
    return el("figure", "", el("figcaption", "hint", side === "old" ? "Before" : "After"), media);
  });
};

// Whether each part a person opened or closed stands open, so a new drawing of the file keeps it so.
type OpenedParts = Map<string, boolean>;

// ---- JSON, as a tree that opens

// how many entries a list shows before it is asked for more
const ENTRIES_SHOWN = 200;

// A number as the file writes it: an id of 19 digits is more than the page's own numbers hold.
class NumberText {
  constructor(readonly text: string) {}
}

// Not every browser gives the reviver the file's own text.
const keepNumber = (_: string, value: unknown, at?: Readonly<{ source?: string }>): unknown =>
  typeof value === "number" && at?.source !== undefined ? new NumberText(at.source) : value;

// PATH: the keys that lead to VALUE from the top of the file.
const drawJson = (
  value: unknown,
  opened: OpenedParts,
  path: readonly string[] = [],
): HTMLElement => {
  const depth = path.length;
  const name = path.slice(-1).flatMap((key) => [el("span", "json-key", key), ": "]);
  const isNumber = value instanceof NumberText;
  const opens = typeof value === "object" && value !== null && !isNumber;
  const entries = opens ? Object.entries(value) : [];
  if (entries.length === 0) {
    const shown = el("span", "json-value", isNumber ? value.text : JSON.stringify(value));
    shown.dataset.type = typeof value;
    return el("div", "json-leaf", ...name, shown);
  }
  const inside = el("div", "json-inside");
  const showFrom = (start: number): void => {
    const end = start + ENTRIES_SHOWN;
    inside.append(...entries.slice(start, end).map(([k, v]) => drawJson(v, opened, [...path, k])));
    if (end >= entries.length) return;
    const more = el("button", "link", `Show more (${entries.length - end} left)`);
    more.type = "button";
    more.onclick = () => {
      more.remove();
      showFrom(end);
    };
    inside.append(more);
  };
  const count = Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`;
  const tree = el("details", "", el("summary", "", ...name, el("span", "hint", count)), inside);
  const part = JSON.stringify(path);
  // a closed part is drawn once it opens, so a file of any size opens at once
  tree.addEventListener("toggle", () => {
    opened.set(part, tree.open);
    if (tree.open && inside.childElementCount === 0) showFrom(0);
  });
  tree.open = opened.get(part) ?? (depth === 0 || (depth === 1 && entries.length <= 20));
  if (tree.open) showFrom(0);
  return tree;
};

// ---- the files read as text

const askFile = async (url: string): Promise<Response> => {
  const res = await fetchSignedIn(url);
  if (res.status === 404) throw new Error(GONE);
  if (!res.ok) throw new Error(await res.text());
  return res;
};

// SRC as the Markdown file at PATH writes it, as a path in the repository; null for an address
// outside it, or one that is no address.
const resolveFrom = (path: string, src: string): string | null => {
  const root = "https://repository.invalid";
  try {
    const url = new URL(src, `${root}/${path.split("/").map(encodeURIComponent).join("/")}`);
    return url.origin === root ? decodeURIComponent(url.pathname.slice(1)) : null;
  } catch {
    return null;
  }
};

const keepParts = (shown: HTMLElement, opened: OpenedParts): void => {
  for (const part of shown.querySelectorAll("details")) {
    const name = part.querySelector("summary")?.textContent ?? "";
    part.open = opened.get(name) ?? part.open;
    part.addEventListener("toggle", () => opened.set(name, part.open));
  }
};

const drawDocument = async (
  { path, kind, sides, urlAt }: PreviewedFile,
  opened: OpenedParts,
): Promise<HTMLElement> => {
  const [side = "new"] = sides;
  const url = urlAt(path, side);
  const res = await askFile(url);
  const text = await (kind === "json" ? res.text() : readText(res));
  if (text.trim() === "") return el("p", "hint", "This file is empty.");
  if (kind === "json") {
    try {
      return el("div", "json-tree", drawJson(JSON.parse(text, keepNumber), opened));
    } catch (error) {
      return el("p", "hint", `This file is not valid JSON: ${String(error)}`);
    }
  }
  const { renderRepoMarkdown } = await import("@yok/core/host-markdown");
  const shown = el("div", "doc");
  shown.append(
    drawMarkdown(renderRepoMarkdown(text), (src) => {
      const at = resolveFrom(path, src);
      return at === null ? null : urlAt(at, side);
    }),
  );
  keepParts(shown, opened);
  return shown;
};

// The drawing each place holds or waits for, so a slow read never covers a newer one.
const latest = new WeakMap<HTMLElement, PreviewedFile>();
const openedIn = new WeakMap<HTMLElement, OpenedParts>();

// What stands there stays until the new drawing is ready. data-failed: some of it did not load.
export const drawPreview = async (place: HTMLElement, file: PreviewedFile): Promise<void> => {
  latest.set(place, file);
  delete place.dataset.failed;
  if (!isDocument(file.kind)) return place.replaceChildren(...drawSides(place, file));
  if (place.childElementCount === 0) place.append(el("p", "hint", "Reading the file…"));
  const opened = openedIn.get(place) ?? new Map();
  openedIn.set(place, opened);
  const shown = await drawDocument(file, opened).catch(describeError);
  if (latest.get(place) !== file) return;
  if (typeof shown === "string") {
    place.dataset.failed = "";
    return place.replaceChildren(cannotRead(shown));
  }
  // a picture's error does not bubble
  const noteFailure = (): void => {
    if (latest.get(place) === file) place.dataset.failed = "";
  };
  shown.addEventListener("error", noteFailure, { capture: true });
  place.replaceChildren(shown);
};

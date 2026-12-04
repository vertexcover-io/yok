import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { Document, visit } from "yaml";
import type { Spec } from "./format.ts";

// One screen the export would include, as the window lists it: under its section, else its page.
export type ScreenInfo = Readonly<{
  id: string;
  name: string;
  group: string;
  width: number;
  height: number;
}>;

export type ToUi =
  | Readonly<{ type: "scope"; whole: boolean; pages: number; screens: readonly ScreenInfo[] }>
  | Readonly<{ type: "start"; root: string }>
  | Readonly<{ type: "progress"; done: number; total: number }>
  | Readonly<{ type: "file"; path: string; data: Uint8Array | string }>
  | Readonly<{ type: "done"; root: string; spec: Spec }>
  | Readonly<{ type: "error"; message: string }>
  | Readonly<{ type: "cancelled" }>;

export type FromUi =
  | Readonly<{ type: "export"; exclude: readonly string[] }>
  | Readonly<{ type: "cancel" }>
  | Readonly<{ type: "height"; height: number }>;

// YAML 1.1 readers, PyYAML among them, end a line at these characters even inside a quoted
// scalar. A string holding one is written double-quoted, and each is written as its \u escape,
// which only a double-quoted scalar reads.
const LINE_BREAKS_1_1 = /[\u0085\u2028\u2029]/;
const LINE_BREAKS_1_1_ALL = /[\u0085\u2028\u2029]/g;

export const renderSpec = (spec: Spec): string => {
  const doc = new Document(spec, { aliasDuplicateObjects: false, version: "1.1" });
  visit(doc, {
    Scalar: (_, node) => {
      // PyYAML also reads a lone = as a value token, which the library's 1.1 mode leaves plain.
      if (
        typeof node.value === "string" &&
        (LINE_BREAKS_1_1.test(node.value) || node.value === "=")
      ) {
        node.type = "QUOTE_DOUBLE";
      }
    },
  });
  return doc
    .toString({ lineWidth: 0 })
    .replace(
      LINE_BREAKS_1_1_ALL,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
};

// A zip written as the files arrive, so a large file's raw screens never sit in the window at
// once: only their zipped bytes do, in `chunks`.
export type ZipStream = Readonly<{
  zip: Zip;
  root: string;
  chunks: Uint8Array[];
  paths: string[];
}>;

export const openZip = (root: string): ZipStream => {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error !== null) throw error;
    chunks.push(chunk);
  });
  return { zip, root, chunks, paths: [] };
};

// PNGs are already compressed, so they are stored; text is deflated.
export const addToZip = (stream: ZipStream, path: string, data: Uint8Array | string): void => {
  const name = `${stream.root}/${path}`;
  const entry = path.endsWith(".png")
    ? new ZipPassThrough(name)
    : new ZipDeflate(name, { level: 6 });
  stream.zip.add(entry);
  entry.push(typeof data === "string" ? strToU8(data) : data, true);
  stream.paths.push(path);
};

export const closeZip = (stream: ZipStream, spec: Spec): readonly Uint8Array[] => {
  addToZip(stream, "spec.yaml", renderSpec(spec));
  stream.zip.end();
  return stream.chunks;
};

export const plural = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export const formatBytes = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

// 0:42 while it runs, 1m 48s once it is done.
export const formatClock = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export const formatDuration = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

// The zip's name says which file it holds and when it was made, so it is easy to find later.
export const zipName = (root: string, spec: Spec): string =>
  `${root}-${spec.meta.exported_at.slice(0, 10)}.zip`;

// What yok gets, one line each.
export const summarize = (spec: Spec): readonly (readonly [string, string])[] => {
  const notes =
    spec.notes.length + spec.screens.reduce((sum, screen) => sum + (screen.notes?.length ?? 0), 0);
  const styles = Object.values(spec.properties).reduce(
    (sum, group) => sum + Object.keys(group).length,
    0,
  );
  const { starts, links } = spec.flows;
  return [
    ["Screens", String(spec.screens.length)],
    ["Icons", String(Object.keys(spec.assets.icons).length)],
    ["Images", String(Object.keys(spec.assets.images).length)],
    ["Components", String(Object.keys(spec.components).length)],
    ["Styles and variables", String(styles)],
    [
      "Prototype flows",
      starts.length + links.length === 0
        ? "None"
        : `${plural(starts.length, "start")} · ${plural(links.length, "link")}`,
    ],
    ["Designer notes", String(notes)],
  ];
};

// The screens in the order the plugin sent them, gathered under their page or section.
export const groupScreens = (
  screens: readonly ScreenInfo[],
): readonly (readonly [string, readonly ScreenInfo[]])[] => [
  ...screens
    .reduce(
      (groups, screen) => groups.set(screen.group, [...(groups.get(screen.group) ?? []), screen]),
      new Map<string, readonly ScreenInfo[]>(),
    )
    .entries(),
];

const byId = <T extends HTMLElement>(id: string, kind: new () => T): T => {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`ui.html has no ${kind.name} #${id}`);
  return found;
};

const show = (id: string, visible: boolean): void => {
  byId(id, HTMLElement).hidden = !visible;
};

const make = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  children: readonly (Node | string)[] = [],
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

const CHEVRON =
  '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m6.5 4.5 3.5 3.5-3.5 3.5"/></svg>';

const post = (message: FromUi): void => parent.postMessage({ pluginMessage: message }, "*");

// The window grows and shrinks with what it shows, so nothing is ever cut off. It measures its
// own parts, not the page: a page stretched to the window would only ever grow.
const parts = (): readonly HTMLElement[] => [
  byId("main", HTMLElement),
  byId("footer", HTMLElement),
];

const askForHeight = (): void =>
  post({
    type: "height",
    height: Math.ceil(parts().reduce((sum, part) => sum + part.getBoundingClientRect().height, 0)),
  });

const zipUrl = (chunks: readonly Uint8Array[]): string =>
  URL.createObjectURL(
    new Blob(
      chunks.map((chunk) => new Uint8Array(chunk)),
      { type: "application/zip" },
    ),
  );

const save = (name: string, url: string): void => {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
};

type View = "choose" | "exporting" | "ready";

const start = (): void => {
  const observer = new ResizeObserver(askForHeight);
  for (const part of parts()) observer.observe(part);
  let screens: readonly ScreenInfo[] = [];
  let whole = true;
  let pages = 0;
  const excluded = new Set<string>();
  const collapsed = new Set<string>();
  let view: View = "choose";
  let stream: ZipStream | null = null;
  // The finished zip, held once however often it is saved, and let go when the next export starts.
  let saved: string | null = null;
  // The screens being exported, as they were when Export was pressed.
  let exporting: readonly ScreenInfo[] = [];
  let current = -1;
  let startedAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const exportButton = byId("export", HTMLButtonElement);

  const included = (): readonly ScreenInfo[] =>
    screens.filter((screen) => !excluded.has(screen.id));

  const renderFooter = (): void => {
    const count = included().length;
    byId("selected", HTMLElement).textContent =
      view !== "choose" || screens.length === 0
        ? ""
        : count === screens.length
          ? `All ${plural(count, "screen")}`
          : `${count} of ${plural(screens.length, "screen")}`;
    show("selected", view === "choose");
    show("export", view === "choose");
    show("cancel", view === "exporting");
    show("again", view === "ready");
    show("gap", view !== "choose");
    show("save", view === "ready");
    // A second Export while one runs would mix two exports' files in one zip.
    exportButton.disabled = view === "exporting" || count === 0;
  };

  const renderScope = (): void => {
    byId("scope", HTMLElement).replaceChildren(
      make("b", { textContent: whole ? "Whole file" : "Selection" }),
      whole
        ? ` · ${plural(pages, "page")} · ${plural(screens.length, "screen")}`
        : ` · ${plural(screens.length, "screen")}`,
    );
    byId("hint", HTMLElement).textContent = whole
      ? "This file has no top-level frames to export"
      : "Your selection has no screens. Select frames or sections, or clear the selection to export the whole file";
  };

  const groupRow = (name: string, members: readonly ScreenInfo[]): HTMLElement => {
    const open = !collapsed.has(name);
    const toggle = make("button", { className: "toggle", type: "button", title: name });
    toggle.innerHTML = CHEVRON;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.onclick = () => {
      if (open) collapsed.add(name);
      else collapsed.delete(name);
      renderList();
    };
    const out = members.filter((screen) => excluded.has(screen.id)).length;
    const check = make("input", {
      type: "checkbox",
      checked: out === 0,
      indeterminate: out > 0 && out < members.length,
    });
    check.setAttribute("aria-label", `Include ${name}`);
    check.onchange = () => {
      for (const screen of members) {
        if (check.checked) excluded.delete(screen.id);
        else excluded.add(screen.id);
      }
      renderList();
    };
    return make("div", { className: "group-row" }, [
      toggle,
      check,
      make("span", { className: "group-name", textContent: name }),
      make("span", { className: "count", textContent: String(members.length) }),
    ]);
  };

  const screenRow = (screen: ScreenInfo): HTMLElement => {
    const check = make("input", { type: "checkbox", checked: !excluded.has(screen.id) });
    check.dataset.id = screen.id;
    check.onchange = () => {
      if (check.checked) excluded.delete(screen.id);
      else excluded.add(screen.id);
      renderList();
    };
    return make("label", { className: "screen" }, [
      check,
      make("span", { className: "screen-name", textContent: screen.name, title: screen.name }),
      make("span", { className: "size", textContent: `${screen.width}×${screen.height}` }),
    ]);
  };

  function renderList(): void {
    const list = byId("list", HTMLElement);
    const top = list.scrollTop;
    list.replaceChildren(
      ...groupScreens(screens).flatMap(([name, members]) => [
        groupRow(name, members),
        ...(collapsed.has(name) ? [] : members.map(screenRow)),
      ]),
    );
    list.scrollTop = top;
    renderFooter();
  }

  const renderView = (): void => {
    show("scope", view !== "ready");
    show("hint", view === "choose" && screens.length === 0);
    show("list", view === "choose" && screens.length > 0);
    show("progress", view === "exporting");
    show("ready", view === "ready");
    renderFooter();
  };

  const stopTimer = (): void => {
    clearInterval(timer);
    timer = undefined;
  };

  const tick = (): void => {
    byId("elapsed", HTMLElement).textContent = formatClock(Date.now() - startedAt);
  };

  exportButton.onclick = () => {
    exporting = included();
    current = -1;
    view = "exporting";
    show("error", false);
    show("notice", false);
    byId("bar", HTMLElement).style.width = "0%";
    byId("progress-text", HTMLElement).textContent = "Starting";
    startedAt = Date.now();
    tick();
    timer = setInterval(tick, 1000);
    renderView();
    post({ type: "export", exclude: [...excluded] });
  };
  byId("cancel", HTMLButtonElement).onclick = () => post({ type: "cancel" });
  byId("again", HTMLButtonElement).onclick = () => {
    view = "choose";
    renderView();
  };

  const scope = (message: Extract<ToUi, { type: "scope" }>): void => {
    const known = new Set(screens.map((screen) => screen.id));
    screens = message.screens;
    whole = message.whole;
    pages = message.pages;
    // A new scope starts with its groups closed when there are many screens to scroll past.
    if (screens.some((screen) => !known.has(screen.id))) {
      collapsed.clear();
      if (screens.length > 12) for (const [name] of groupScreens(screens)) collapsed.add(name);
    }
    renderScope();
    renderList();
    renderView();
  };

  const progress = ({ done, total }: Extract<ToUi, { type: "progress" }>): void => {
    current = Math.min(done, total - 1);
    const screen = exporting[current];
    byId("progress-text", HTMLElement).textContent =
      `${Math.min(done + 1, total)} of ${total}${screen === undefined ? "" : ` · ${screen.group} / ${screen.name}`}`;
    byId("bar", HTMLElement).style.width = `${total === 0 ? 100 : (done / total) * 100}%`;
  };

  const done = (message: Extract<ToUi, { type: "done" }>, open: ZipStream): void => {
    stopTimer();
    const chunks = closeZip(open, message.spec);
    const url = zipUrl(chunks);
    const name = zipName(message.root, message.spec);
    saved = url;
    stream = null;
    view = "ready";
    byId("took", HTMLElement).textContent = `· ${formatDuration(Date.now() - startedAt)}`;
    byId("file-name", HTMLElement).textContent = name;
    byId("file-meta", HTMLElement).textContent = formatBytes(
      chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    );
    byId("counts", HTMLElement).replaceChildren(
      ...summarize(message.spec).flatMap(([label, value]) => [
        make("dt", { textContent: label }),
        make("dd", { textContent: value }),
      ]),
    );
    show("warning", message.spec.meta.annotations === "refused");
    byId("save", HTMLButtonElement).onclick = () => save(name, url);
    renderView();
    save(name, url);
  };

  const failed = (message: string): void => {
    stopTimer();
    stream = null;
    const screen = exporting[current];
    byId("error-text", HTMLElement).textContent =
      screen === undefined
        ? message
        : `Stopped at screen ${current + 1} of ${exporting.length}, ${screen.group} / ${screen.name}: ${message}. Untick that screen to export the rest.`;
    show("error", true);
    view = "choose";
    renderView();
  };

  window.onmessage = (event: MessageEvent<{ pluginMessage: ToUi }>) => {
    const message = event.data.pluginMessage;
    if (message.type === "scope") scope(message);
    if (message.type === "progress") progress(message);
    if (message.type === "start") {
      if (saved !== null) URL.revokeObjectURL(saved);
      saved = null;
      stream = openZip(message.root);
    }
    if (message.type === "file" && stream !== null) addToZip(stream, message.path, message.data);
    if (message.type === "done" && stream !== null) done(message, stream);
    if (message.type === "error") failed(message.message);
    if (message.type === "cancelled") {
      stopTimer();
      stream = null;
      show("notice", true);
      view = "choose";
      renderView();
    }
  };
};

if (typeof document !== "undefined") start();

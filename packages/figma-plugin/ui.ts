import { strToU8, Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { stringify } from "yaml";
import type { Spec } from "./format.ts";

export type ToUi =
  | Readonly<{ type: "scope"; whole: boolean; pages: number; screens: number }>
  | Readonly<{ type: "start"; root: string }>
  | Readonly<{ type: "progress"; done: number; total: number }>
  | Readonly<{ type: "file"; path: string; data: Uint8Array | string }>
  | Readonly<{ type: "done"; root: string; spec: Spec }>
  | Readonly<{ type: "error"; message: string }>;

export const renderSpec = (spec: Spec): string =>
  stringify(spec, { lineWidth: 0, aliasDuplicateObjects: false });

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

const countFiles = (paths: readonly string[], folder: string): number =>
  paths.filter((path) => path.startsWith(folder)).length;

const element = <T extends HTMLElement>(id: string, kind: new () => T): T => {
  const found = document.getElementById(id);
  if (!(found instanceof kind)) throw new Error(`ui.html has no ${kind.name} #${id}`);
  return found;
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

// A status line: its label in the text color, then the figures after it.
const setStatus = (target: HTMLElement, label: string, figures: readonly string[]): void => {
  const strong = document.createElement("b");
  strong.textContent = label;
  target.replaceChildren(strong, figures.map((figure) => ` · ${figure}`).join(""));
};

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

// The window grows and shrinks with what it shows, so a long error is never cut off.
const askForHeight = (): void =>
  parent.postMessage(
    { pluginMessage: { type: "height", height: Math.ceil(document.body.scrollHeight) } },
    "*",
  );

const start = (): void => {
  new ResizeObserver(askForHeight).observe(document.body);
  let stream: ZipStream | null = null;
  // The finished zip, held once however often it is saved, and let go when the next export starts.
  let saved: string | null = null;
  const exportButton = element("export", HTMLButtonElement);
  // A second Export while one runs would mix two exports' files in one zip.
  let running = false;
  let screens = 0;
  const allowExport = (): void => {
    exportButton.disabled = running || screens === 0;
  };
  exportButton.onclick = () => {
    running = true;
    exportButton.disabled = true;
    element("progress", HTMLElement).hidden = false;
    element("bar", HTMLElement).style.width = "0%";
    element("progress-text", HTMLElement).textContent = "";
    element("ready", HTMLElement).hidden = true;
    element("save", HTMLElement).hidden = true;
    exportButton.className = "primary";
    element("error", HTMLElement).hidden = true;
    parent.postMessage({ pluginMessage: "export" }, "*");
  };
  window.onmessage = (event: MessageEvent<{ pluginMessage: ToUi }>) => {
    const message = event.data.pluginMessage;
    if (message.type === "scope") {
      setStatus(
        element("scope", HTMLElement),
        message.whole ? "Whole file" : "Selection",
        message.whole
          ? [plural(message.pages, "page"), plural(message.screens, "screen")]
          : [plural(message.screens, "screen")],
      );
      screens = message.screens;
      allowExport();
    }
    if (message.type === "progress") {
      element("progress-text", HTMLElement).textContent =
        `${Math.min(message.done + 1, message.total)} of ${message.total}`;
      element("bar", HTMLElement).style.width =
        `${message.total === 0 ? 100 : (message.done / message.total) * 100}%`;
    }
    if (message.type === "start") {
      if (saved !== null) URL.revokeObjectURL(saved);
      saved = null;
      stream = openZip(message.root);
    }
    if (message.type === "file" && stream !== null) addToZip(stream, message.path, message.data);
    if (message.type === "done" && stream !== null) {
      const { paths } = stream;
      const url = zipUrl(closeZip(stream, message.spec));
      saved = url;
      stream = null;
      setStatus(element("counts", HTMLElement), "Ready", [
        plural(countFiles(paths, "screens/"), "screen"),
        plural(countFiles(paths, "assets/icons/"), "icon"),
        plural(countFiles(paths, "assets/images/"), "image"),
      ]);
      element("progress", HTMLElement).hidden = true;
      element("ready", HTMLElement).hidden = false;
      element("save", HTMLElement).hidden = false;
      exportButton.className = "secondary";
      element("save", HTMLElement).onclick = () => save(`${message.root}.zip`, url);
      running = false;
      allowExport();
    }
    if (message.type === "error") {
      element("error", HTMLElement).textContent = `Export failed: ${message.message}`;
      element("error", HTMLElement).hidden = false;
      element("progress", HTMLElement).hidden = true;
      running = false;
      allowExport();
    }
  };
};

if (typeof document !== "undefined") start();

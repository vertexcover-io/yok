/// <reference lib="dom" />
import { checkSignedIn } from "./page-shared.ts";

// A run's live terminal in the page: the run page's Terminal tab and an open chat load this file as
// /assets/terminal-view.js. A page holds one terminal, attached to one run at a time.

export type TerminalPlace = Readonly<{
  runId: string;
  // where xterm draws, in every run the page opens
  host: HTMLElement;
  // whether the run's agent still runs, so that a lost connection is worth another try
  isLive: () => boolean;
  // what the page says over the terminal, null for nothing, and whether it offers Reattach
  say: (text: string | null, canReattach?: boolean) => void;
}>;

type Disposable = Readonly<{ dispose: () => void }>;
type Terminal = Readonly<{
  cols: number;
  rows: number;
  options: Record<string, unknown>;
  unicode: { activeVersion: string };
  parser: Readonly<{
    registerCsiHandler: (
      id: Readonly<{ prefix: string; final: string }>,
      handle: (params: readonly (number | readonly number[])[]) => boolean,
    ) => Disposable;
  }>;
  loadAddon: (addon: object) => void;
  open: (host: HTMLElement) => void;
  onData: (handle: (data: string) => void) => Disposable;
  onResize: (handle: (size: Readonly<{ cols: number; rows: number }>) => void) => Disposable;
  write: (data: Uint8Array) => void;
  reset: () => void;
  focus: () => void;
  element?: HTMLElement;
}>;
type Fit = Readonly<{ fit: () => void }>;
type OpenLink = (event: unknown, uri: string) => void;
type Clipboard = Readonly<{
  readText: () => Promise<string>;
  writeText: (selection: string, text: string) => Promise<void>;
}>;

declare global {
  interface Window {
    // each set by its own script once loaded
    readonly Terminal: new (
      options: Readonly<Record<string, unknown>>,
    ) => Terminal;
    readonly FitAddon: Readonly<{ FitAddon: new () => Fit }>;
    readonly WebLinksAddon: Readonly<{ WebLinksAddon: new (open: OpenLink) => object }>;
    readonly ClipboardAddon: Readonly<{
      ClipboardAddon: new (encoding: undefined, clipboard: Clipboard) => object;
    }>;
    readonly Unicode11Addon: Readonly<{ Unicode11Addon: new () => object }>;
    readonly WebglAddon: Readonly<{
      WebglAddon: new () => Disposable & Readonly<{ onContextLoss: (then: () => void) => void }>;
    }>;
    yokTerminal?: Terminal;
  }
}

type PinnedFile = readonly [file: string, integrity: string];
const XTERM = "https://cdn.jsdelivr.net/npm/@xterm";
// Each file is pinned by its hash: this page opens a shell, so a changed CDN file must not run.
const XTERM_CSS: PinnedFile = [
  "xterm@6.0.0/css/xterm.css",
  "sha384-n2n7twoohnW+d3myBKaUgl7DSiwidw6MkQy9oesGzkPpMjejKRR3XlnD+5yCdtBD",
];
// Loaded all at once: an addon reads xterm.js only when it is loaded into a terminal.
const XTERM_SCRIPTS: readonly PinnedFile[] = [
  [
    "xterm@6.0.0/lib/xterm.js",
    "sha384-f/1U6Z9wM4D71a5eRXEZnyOTMOvjqxr2XLwh+Go1OvIl3L3tOcvUrzudnhbECwl4",
  ],
  [
    "addon-fit@0.11.0/lib/addon-fit.js",
    "sha384-txoiwu4RR2GD3qySbaj+BbzibkLbSJRcfqGYMu6z1EqHil4A2dyBiBW5dlacG6OR",
  ],
  [
    "addon-web-links@0.12.0/lib/addon-web-links.js",
    "sha384-0IIwkXq0LAkIxEVKxlOxWbje2g/VT+5CzVTZiEukyiZ02pOl/O+M0fkpEKAYqto9",
  ],
  [
    "addon-clipboard@0.2.0/lib/addon-clipboard.js",
    "sha384-w58/aoMoWyj3vL47sXkN/bnchsdCAHHUQslw59i9Ei276OIuUCZgAO5y07Db60Bg",
  ],
  [
    "addon-unicode11@0.9.0/lib/addon-unicode11.js",
    "sha384-s7G1tpQVHxwemnFdH7ZEOPEAMxRSbFGsvrhaHpxYuMssFdike2DQuIBzg43+p5/3",
  ],
  [
    "addon-webgl@0.19.0/lib/addon-webgl.js",
    "sha384-8/2DNT7OeuMQVc7wBPoMHAQ+NmEoYSx27k7IdbsItiomGC5D9+LTrbo8jtY6YZv8",
  ],
];
// Close codes from the server (terminal.ts): Ctrl-\ detached, or the run has no session.
const DETACHED = 4000;
const REFUSED = 4001;
// Under Cloudflare's 100 s idle limit, so a quiet socket is not closed on the way.
const PING_MS = 30_000;
const TERMINAL_FACE = '"JetBrains Mono"';

let place: TerminalPlace | null = null;
let term: Terminal | null = null;
let fitAddon: Fit | null = null;
let socket: WebSocket | null = null;
let detached = false;
// whether tmux asked, on this attach, to be told when the terminal turns light or dark
let tmuxWantsMode = false;
let retryMs = 1000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let xtermLoading: Promise<unknown> | null = null;

const loadFile = (node: HTMLScriptElement | HTMLLinkElement, [file, integrity]: PinnedFile) =>
  new Promise((resolve, reject) => {
    const from = `${XTERM}/${file}`;
    node.setAttribute("src" in node ? "src" : "href", from);
    node.integrity = integrity;
    node.crossOrigin = "anonymous";
    node.onload = resolve;
    node.onerror = () => reject(new Error(`could not load ${from}`));
    document.head.append(node);
  });

const loadXterm = (): Promise<unknown> => {
  const css = Object.assign(document.createElement("link"), { rel: "stylesheet" });
  xtermLoading ??= Promise.all([
    loadFile(css, XTERM_CSS),
    ...XTERM_SCRIPTS.map((file) => loadFile(document.createElement("script"), file)),
  ]);
  return xtermLoading;
};

const openInTab = (uri: string): void => {
  window.open(uri, "_blank", "noopener");
};

// An OSC 8 link's text can differ from where it goes, so show the address before opening it.
const confirmAndOpen: OpenLink = (_event, uri) => {
  if (confirm(`Open this link?\n\n${uri}`)) openInTab(uri);
};

const sendTerm = (message: Readonly<Record<string, unknown>>): void => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

// The terminal's colours in the page's mode. Agents print text picked for a dark screen, white
// included, so on a light one xterm darkens ordinary text that would not read. It corrects dim text
// only in part, and drawn lines and blocks not at all.
const readTerminalColours = (host: HTMLElement) => {
  const { backgroundColor: background, color: foreground } = getComputedStyle(host);
  const isDark = window.yokTheme.isDark();
  return {
    minimumContrastRatio: isDark ? 1 : 4.5,
    theme: {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      ...(isDark
        ? { brightBlack: "#b4b4b4", selectionBackground: "rgba(255, 255, 255, 0.3)" }
        : {
            brightBlack: "#55554f",
            selectionBackground: "rgba(0, 0, 0, 0.2)",
            // dark enough for a line on the white page, and light enough for black words on them
            white: "#767676",
            brightWhite: "#8a8a8a",
          }),
    },
  };
};

document.addEventListener("yok:theme", () => {
  if (term === null || place === null) return;
  Object.assign(term.options, readTerminalColours(place.host));
  // tmux read the colours when it attached. On this notice it reads them again and tells the agent. A
  // tmux that never asked for it may type it into the agent's prompt.
  if (tmuxWantsMode) {
    sendTerm({ type: "input", data: `\x1b[?997;${window.yokTheme.isDark() ? 1 : 2}n` });
  }
});

const noteModeRequests = (t: Terminal): void => {
  for (const [final, wanted] of [
    ["h", true],
    ["l", false],
  ] as const) {
    t.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
      if (params.includes(2031)) tmuxWantsMode = wanted;
      // xterm.js still handles the sequence itself
      return false;
    });
  }
};

const isShown = (host: HTMLElement): boolean => host.offsetParent !== null;

const createTerminal = (host: HTMLElement): Terminal => {
  const t = new window.Terminal({
    allowProposedApi: true,
    scrollback: 0,
    macOptionIsMeta: true,
    fontFamily: `${TERMINAL_FACE}, Menlo, monospace`,
    fontSize: 14,
    lineHeight: 1.2,
    cursorBlink: true,
    cursorStyle: "bar",
    cursorInactiveStyle: "bar",
    cursorWidth: 3,
    ...readTerminalColours(host),
    linkHandler: { activate: confirmAndOpen },
  });
  const fit = new window.FitAddon.FitAddon();
  fitAddon = fit;
  t.loadAddon(fit);
  t.loadAddon(new window.WebLinksAddon.WebLinksAddon((_event, uri) => openInTab(uri)));
  // Write-only: the default provider answers an OSC 52 read with the clipboard, typed into the pane.
  const clipboard: Clipboard = {
    readText: async () => "",
    writeText: async (selection, text) => {
      // tmux sends an empty selection; it means the clipboard too.
      if (selection === "c" || selection === "") await navigator.clipboard.writeText(text);
    },
  };
  t.loadAddon(new window.ClipboardAddon.ClipboardAddon(undefined, clipboard));
  t.loadAddon(new window.Unicode11Addon.Unicode11Addon());
  t.unicode.activeVersion = "11";
  t.open(host);
  try {
    const webgl = new window.WebglAddon.WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    t.loadAddon(webgl);
  } catch {
    // No WebGL here: xterm keeps its default DOM renderer.
  }
  noteModeRequests(t);
  t.onData((data) => sendTerm({ type: "input", data }));
  t.onResize(({ cols, rows }) => sendTerm({ type: "resize", cols, rows }));
  new ResizeObserver(() => {
    if (isShown(host)) fit.fit();
  }).observe(host);
  setInterval(() => sendTerm({ type: "ping" }), PING_MS);
  // The e2e test reads the screen through this: a WebGL canvas has no text in the DOM.
  window.yokTerminal = t;
  return t;
};

const isTypingBeside = (host: HTMLElement): boolean => {
  const box = document.activeElement;
  return box !== null && box.matches("input, textarea, select") && !host.contains(box);
};

const attach = (t: Terminal, { runId, host, isLive, say }: TerminalPlace): void => {
  clearTimeout(retryTimer);
  detached = false;
  tmuxWantsMode = false;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(
    `${scheme}://${location.host}/api/runs/${runId}/terminal?cols=${t.cols}&rows=${t.rows}`,
  );
  ws.binaryType = "arraybuffer";
  socket = ws;
  say("Attaching…");
  ws.onopen = () => {
    if (socket !== ws) return;
    retryMs = 1000;
    say(null);
    t.element?.style.removeProperty("visibility");
    // It connects again by itself too, and the keys would go to the agent from there on.
    if (!isTypingBeside(host)) t.focus();
  };
  ws.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
    if (socket !== ws) return;
    if (typeof data !== "string") {
      t.write(new Uint8Array(data));
      return;
    }
    const message: Readonly<{ type: string; message: string }> = JSON.parse(data);
    if (message.type === "refused") say(message.message);
  };
  ws.onclose = ({ code }) => {
    if (socket !== ws) return;
    socket = null;
    if (code === REFUSED) return;
    void checkSignedIn();
    if (code === DETACHED) {
      detached = true;
      say("Detached from the run's session.", true);
      return;
    }
    if (!isLive()) {
      say("The agent is not running.");
      return;
    }
    say(`Connection lost. Reconnecting in ${retryMs / 1000}s…`);
    retryTimer = setTimeout(reattachTerminal, retryMs);
    retryMs = Math.min(retryMs * 2, 10_000);
  };
};

export const reattachTerminal = (): void => {
  if (term !== null && place !== null) attach(term, place);
};

// Leaves the run the terminal is attached to, and clears its screen.
export const closeTerminal = (): void => {
  clearTimeout(retryTimer);
  const left = socket;
  socket = null;
  left?.close();
  place = null;
  detached = false;
  retryMs = 1000;
  term?.reset();
  // xterm leaves what it painted behind the words on its canvas until the next words come
  term?.element?.style.setProperty("visibility", "hidden");
};

// Attaches the page's terminal to a run, and loads xterm the first time. On the run it is attached to
// already, it only fits the terminal to its box again.
export const openTerminal = async (wanted: TerminalPlace): Promise<void> => {
  const { host, say } = wanted;
  if (place?.runId !== wanted.runId) {
    closeTerminal();
    place = wanted;
  }
  if (term === null) {
    say("Loading the terminal…");
    try {
      await loadXterm();
      // the terminal measures its cells once, so its face must be there first
      await document.fonts.load(`14px ${TERMINAL_FACE}`).catch(() => null);
    } catch {
      xtermLoading = null;
      say("Could not load the terminal from cdn.jsdelivr.net. Open the terminal again to retry.");
      return;
    }
    // A second press during the load waits on the same load; only the first one builds the terminal.
    term ??= createTerminal(host);
  }
  // another run was opened, or the terminal put away, while xterm loaded
  if (place?.runId !== wanted.runId || !isShown(host)) return;
  fitAddon?.fit();
  if (socket !== null || detached) return;
  // the page's mode may have changed while no run was open
  Object.assign(term.options, readTerminalColours(host));
  attach(term, place);
};

/// <reference lib="dom" />
import {
  FileDiff,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  getFiletypeFromFileName,
  parsePatchFiles,
  registerCustomTheme,
  type SelectedLineRange,
  setLanguageOverride,
} from "@pierre/diffs";
import type { MergeMethod, PRCheck } from "@yok/sdk";
import { el, errorLine, markBusy, parseRenderedHtml, sendPost } from "./comment-card.ts";
import { fetchSignedIn } from "./page-shared.ts";
import { bundledLanguages } from "./pr-page-languages.ts";
import {
  annotateLines,
  createThreadsView,
  loadThreads,
  pullRequestPath,
  readAgentRefusal,
  showCodeComments,
  type ThreadAnnotation,
  type ThreadsView,
} from "./pr-threads.ts";
import type { PullRequestEntry, PullRequestFile, PullRequestView } from "./pull-request-routes.ts";

// viewer.html hands the PR tab the run's comments and why its agent takes none.
export { setAgentRefusal, showAgentComments } from "./pr-threads.ts";

// The bundle carries these two themes only; scripts/build-bundles.ts leaves the catalog out.
registerCustomTheme("github-light", () => import("@shikijs/themes/github-light"));
registerCustomTheme("github-dark", () => import("@shikijs/themes/github-dark"));

type DiffStyle = "split" | "unified";
type DrawnFile = Readonly<{
  instance: FileDiff<ThreadAnnotation["metadata"]>;
  fileDiff: FileDiffMetadata;
  box: HTMLElement;
}>;

// The picked pull request as drawn: its FileDiff per path, what the person folded, and its threads.
type Tab = {
  readonly root: HTMLElement;
  readonly runId: string;
  readonly entry: PullRequestEntry;
  readonly shown: PullRequestView;
  readonly files: Map<string, DrawnFile>;
  readonly closed: Set<string>;
  readonly threads: ThreadsView;
  diffStyle: DiffStyle;
  // what the checks read said; null until it answers
  reading: Reading;
};

const DIFF_STYLE_KEY = "yok-viewer:diff-style";
const pickedKey = (runId: string): string => `yok-viewer:pull-request:${runId}`;

let mounted: Readonly<{ root: HTMLElement; runId: string }> | null = null;
let current: Tab | null = null;
// counts loads, so a load that a newer one overtook stops before it draws
let loads = 0;
// the repo the latest load is for: set before it reads, while `current` is still null
let picked: string | null = null;

const ICONS = {
  split: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M8 2.5v11"/>',
  unified:
    '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6h7M4.5 8.5h7M4.5 11h4"/>',
  comments: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/>',
  fold: '<path d="M4.5 2.5L8 6l3.5-3.5M4.5 13.5L8 10l3.5 3.5"/>',
  files: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M6 2.5v11"/>',
  threads: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M10 2.5v11"/>',
} as const;

const setTip = (button: HTMLElement, tip: string): void => {
  button.dataset.tip = tip;
  button.setAttribute("aria-label", tip);
};

const iconButton = (icon: keyof typeof ICONS, tip: string): HTMLButtonElement => {
  const button = el("button", "btn icon-btn");
  button.type = "button";
  button.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</svg>`;
  setTip(button, tip);
  return button;
};

const cleanUp = (): void => {
  for (const { instance } of current?.files.values() ?? []) instance.cleanUp();
  current = null;
};

const showMessage = (root: HTMLElement, text: string): void => {
  cleanUp();
  root.replaceChildren(el("p", "empty", text));
};

type Folder = { readonly folders: Map<string, Folder>; readonly files: PullRequestFile[] };

const buildTree = (files: readonly PullRequestFile[]): Folder => {
  const root: Folder = { folders: new Map(), files: [] };
  for (const file of files) {
    const folder = file.path
      .split("/")
      .slice(0, -1)
      .reduce<Folder>((node, part) => {
        const child = node.folders.get(part) ?? { folders: new Map(), files: [] };
        node.folders.set(part, child);
        return child;
      }, root);
    folder.files.push(file);
  }
  return root;
};

// A chain of folders each holding one folder shows as one row, as on GitHub.
const joinSingleFolders = (name: string, folder: Folder): readonly [string, Folder] => {
  const [only, ...others] = folder.folders;
  if (folder.files.length > 0 || only === undefined || others.length > 0) return [name, folder];
  return joinSingleFolders(`${name}/${only[0]}`, only[1]);
};

const folderItem = (tab: Tab, label: string, folder: Folder): HTMLLIElement => {
  const inside = el("ul", "file-list", ...treeItems(tab, folder));
  const button = el("button", "folder", `▾ ${label}`);
  button.type = "button";
  button.setAttribute("aria-expanded", "true");
  button.addEventListener("click", () => {
    inside.hidden = !inside.hidden;
    button.textContent = `${inside.hidden ? "▸" : "▾"} ${label}`;
    button.setAttribute("aria-expanded", String(!inside.hidden));
  });
  return el("li", "nested", button, inside);
};

const fileItem = (tab: Tab, file: PullRequestFile): HTMLLIElement => {
  const name = el("span", "name", file.path.split("/").at(-1) ?? file.path);
  const button = el(
    "button",
    "file-btn",
    name,
    el("span", "add", `+${file.additions}`),
    el("span", "rem", `−${file.deletions}`),
  );
  button.type = "button";
  button.title = file.path;
  button.addEventListener("click", () => {
    setOpen(tab, file.path, true);
    tab.files.get(file.path)?.box.scrollIntoView({ behavior: "smooth" });
  });
  return el("li", "", button);
};

const treeItems = (tab: Tab, folder: Folder): HTMLLIElement[] => [
  ...[...folder.folders]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, child]) => folderItem(tab, ...joinSingleFolders(name, child))),
  ...[...folder.files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => fileItem(tab, file)),
];

// ---- the diff

const redraw = (tab: Tab, path: string): void => {
  const drawn = tab.files.get(path);
  if (drawn === undefined) return;
  const collapsed = tab.closed.has(path);
  drawn.instance.setOptions({ ...drawn.instance.options, diffStyle: tab.diffStyle, collapsed });
  drawn.instance.render({
    fileDiff: drawn.fileDiff,
    containerWrapper: drawn.box,
    forceRender: true,
    lineAnnotations: annotateLines(tab.threads, path),
  });
};

const setOpen = (tab: Tab, path: string, open: boolean): void => {
  if (open) tab.closed.delete(path);
  else tab.closed.add(path);
  redraw(tab, path);
  const foldAll = tab.root.querySelector<HTMLElement>(".fold-all");
  if (foldAll !== null) {
    setTip(foldAll, tab.closed.size === tab.files.size ? "Expand all" : "Collapse all");
  }
};

const foldButton = (tab: Tab, path: string): HTMLButtonElement => {
  const open = !tab.closed.has(path);
  const button = el("button", "btn ghost", open ? "▾" : "▸");
  button.type = "button";
  button.setAttribute("aria-expanded", String(open));
  button.setAttribute("aria-label", `${open ? "Collapse" : "Expand"} ${path}`);
  button.addEventListener("click", () => setOpen(tab, path, !open));
  return button;
};

const readFileAt = async (tab: Tab, commit: string, path: string): Promise<string> => {
  const query = new URLSearchParams({ commit, path });
  const res = await fetchSignedIn(`${pullRequestPath(tab.runId, tab.entry.repo)}/file?${query}`);
  if (!res.ok) throw new Error(`${path} at ${commit.slice(0, 7)}: ${await res.text()}`);
  return res.text();
};

// A patch holds only the changed lines; the library asks for both whole files to open more.
const loadWholeFiles = async (
  tab: Tab,
  mergeBase: string,
  diff: FileDiffMetadata,
): Promise<FileDiffLoadedFiles> => {
  const newFile = { name: diff.name, contents: await readFileAt(tab, tab.shown.head, diff.name) };
  if (diff.type === "rename-pure") return { oldFile: null, newFile };
  const oldPath = diff.prevName ?? diff.name;
  return {
    oldFile: { name: oldPath, contents: await readFileAt(tab, mergeBase, oldPath) },
    newFile,
  };
};

// The library throws for a language its table lacks, so any other file is drawn as plain text.
const withKnownLanguage = (fileDiff: FileDiffMetadata): FileDiffMetadata =>
  Object.hasOwn(bundledLanguages, getFiletypeFromFileName(fileDiff.name))
    ? fileDiff
    : setLanguageOverride(fileDiff, "text");

const drawFile = (
  tab: Tab,
  mergeBase: string,
  fileDiff: FileDiffMetadata,
  diffs: HTMLElement,
): void => {
  const box = el("section", "diffbox");
  const fileSlot = el("div", "file-threads");
  tab.threads.fileSlots.set(fileDiff.name, fileSlot);
  diffs.append(fileSlot, box);
  const instance = new FileDiff<ThreadAnnotation["metadata"]>({
    theme: { light: "github-light", dark: "github-dark" },
    themeType: "system",
    diffStyle: tab.diffStyle,
    stickyHeader: true,
    overflow: "wrap",
    expansionLineCount: 20,
    enableLineSelection: true,
    enableGutterUtility: true,
    onLineSelectionEnd: (range) => offerLines(tab, fileDiff.name, range),
    onGutterUtilityClick: (range) => offerLines(tab, fileDiff.name, range),
    loadDiffFiles: (diff) => loadWholeFiles(tab, mergeBase, diff),
    renderHeaderPrefix: (diff) => foldButton(tab, diff.name),
    renderHeaderMetadata: () => commentOnFileButton(tab, fileDiff.name),
    renderAnnotation: (annotation) => annotation.metadata.node,
  });
  tab.files.set(fileDiff.name, { instance, fileDiff, box });
  tab.threads.redrawFile.set(fileDiff.name, () => redraw(tab, fileDiff.name));
  instance.render({
    fileDiff,
    containerWrapper: box,
    lineAnnotations: annotateLines(tab.threads, fileDiff.name),
  });
};

// ---- posting to GitHub as the person

// A file thread has line null; a single line has startLine null.
type CodePlace = Readonly<{
  path: string;
  side: "old" | "new";
  startLine: number | null;
  line: number | null;
}>;

const CHOICES_ID = "prChoices";
const COMPOSER_ID = "prComposer";
const SIDES = { deletions: "old", additions: "new" } as const;

// @pierre/diffs reports a picked range but not where it is on screen, so menus open at the pointer.
const pointer = { x: 0, y: 0 };

const describePlace = (place: CodePlace): string => {
  if (place.line === null) return place.path;
  const lines =
    place.startLine === null ? `line ${place.line}` : `lines ${place.startLine}–${place.line}`;
  return `${place.path}, ${lines}${place.side === "old" ? " (before the change)" : ""}`;
};

// The picked lines as they read on their side of the diff, kept in the post's event.
// A renamed file's old side is read under its old name: the new one is not at the merge base.
const readSnippet = async (tab: Tab, place: CodePlace): Promise<string> => {
  const commit = place.side === "new" ? tab.shown.head : tab.shown.mergeBase;
  if (place.line === null || commit === null) return "";
  const renamed = tab.shown.files.find((file) => file.path === place.path)?.oldPath;
  const path = place.side === "old" ? (renamed ?? place.path) : place.path;
  const text = await readFileAt(tab, commit, path).catch(() => "");
  return text
    .split("\n")
    .slice((place.startLine ?? place.line) - 1, place.line)
    .join("\n");
};

// The post goes against the head the diff was drawn from, even after someone pushes.
const startThread = async (tab: Tab, place: CodePlace, body: string): Promise<string | null> =>
  sendPost(`${pullRequestPath(tab.runId, tab.entry.repo)}/threads`, {
    ...place,
    commit: tab.shown.head,
    body,
    snippet: await readSnippet(tab, place),
  });

// A GitHub post reads the threads again; a question shows through the live stream instead.
const postThread = async (tab: Tab, place: CodePlace, body: string): Promise<string | null> => {
  const failed = await startThread(tab, place, body);
  if (failed === null) await loadThreads(tab.threads);
  return failed;
};

// The question keeps the head it was asked on and the code as it read then, so a later commit that
// changes those lines makes it outdated.
const askAgent = async (tab: Tab, place: CodePlace, body: string): Promise<string | null> => {
  const at = { repo: tab.entry.repo, path: place.path, commit: tab.shown.head };
  const anchor =
    place.line === null
      ? at
      : {
          ...at,
          side: place.side,
          startLine: place.startLine ?? place.line,
          endLine: place.line,
          snippet: await readSnippet(tab, place),
        };
  const comment = {
    place: { pullRequest: tab.entry.repo },
    audience: "agent",
    kind: place.line === null ? "global" : "comment",
    text: body,
    anchor,
  };
  return sendPost(`/runs/${encodeURIComponent(tab.runId)}/comments`, { comments: [comment] });
};

type ComposerForm = Readonly<{
  title: string;
  send: (tab: Tab, place: CodePlace, body: string) => Promise<string | null>;
}>;

const GITHUB_FORM: ComposerForm = { title: "Comment on GitHub", send: postThread };
const ASK_FORM: ComposerForm = { title: "Ask the agent", send: askAgent };

const openComposer = (tab: Tab, place: CodePlace, kind: ComposerForm): void => {
  document.getElementById(COMPOSER_ID)?.remove();
  showCodeComments(tab.threads, true);
  const text = el("textarea");
  text.setAttribute("aria-label", "Your comment");
  const error = errorLine();
  const cancel = el("button", "btn ghost", "Cancel");
  cancel.type = "button";
  const send = el("button", "btn primary", "Send");
  send.type = "submit";
  const form = el(
    "form",
    "composer",
    el("h3", "", kind.title),
    el("p", "hint", describePlace(place)),
    text,
    error,
    el("div", "row", cancel, send),
  );
  form.id = COMPOSER_ID;
  cancel.onclick = () => form.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    const body = text.value.trim();
    if (body === "") return;
    markBusy(send, "Sending…");
    const failed = await kind.send(tab, place, body);
    markBusy(send, null);
    if (failed !== null) {
      error.textContent = failed;
      return;
    }
    form.remove();
  };
  text.onkeydown = (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  };
  form.style.left = `${Math.max(16, Math.min(pointer.x, innerWidth - 376))}px`;
  form.style.top = `${Math.max(16, Math.min(pointer.y, innerHeight - 240))}px`;
  document.body.append(form);
  text.focus();
};

// refusal: why the choice is off now, or null.
type Choice = Readonly<{
  label: string;
  refusal: () => string | null;
  act: (tab: Tab, place: CodePlace) => void;
}>;

// What picked lines and "Comment on file" offer; the button pressed decides who reads the comment.
const CODE_CHOICES: readonly Choice[] = [
  {
    label: "Ask agent",
    refusal: readAgentRefusal,
    act: (tab, place) => openComposer(tab, place, ASK_FORM),
  },
  {
    label: "Comment on GitHub",
    refusal: () => null,
    act: (tab, place) => openComposer(tab, place, GITHUB_FORM),
  },
];

const closeChoices = (): void => document.getElementById(CHOICES_ID)?.remove();

const offerChoices = (tab: Tab, place: CodePlace): void => {
  closeChoices();
  const buttons = CODE_CHOICES.map(({ label, refusal, act }) => {
    const button = el("button", "", label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    const reason = refusal();
    button.disabled = reason !== null;
    button.title = reason ?? "";
    button.onclick = () => {
      closeChoices();
      act(tab, place);
    };
    return button;
  });
  // A disabled button shows no tooltip in every browser, so the reason is also written out.
  const reasons = CODE_CHOICES.flatMap(({ refusal }) => refusal() ?? []).map((reason) =>
    el("small", "selbar-why", reason),
  );
  const menu = el("div", "selbar", ...buttons, ...reasons);
  menu.id = CHOICES_ID;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", describePlace(place));
  menu.style.left = `${pointer.x}px`;
  menu.style.top = `${pointer.y}px`;
  document.body.append(menu);
  buttons.find((button) => !button.disabled)?.focus();
};

// A drag can run upward, so the range's ends come in either order.
const offerLines = (tab: Tab, path: string, range: SelectedLineRange | null): void => {
  if (range === null) return;
  const first = Math.min(range.start, range.end);
  const line = Math.max(range.start, range.end);
  const side = SIDES[range.side ?? "additions"];
  offerChoices(tab, { path, side, startLine: first === line ? null : first, line });
};

const commentOnFileButton = (tab: Tab, path: string): HTMLButtonElement => {
  const button = el("button", "btn ghost", "Comment on file");
  button.type = "button";
  button.onclick = () => offerChoices(tab, { path, side: "new", startLine: null, line: null });
  return button;
};

// Capture phase: @pierre/diffs reports a selection from its own pointerup on document, which a
// bubbling listener would follow, opening the menu where the press before was.
document.addEventListener(
  "pointerup",
  (event) => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
  },
  true,
);
// The menu closes on a press anywhere outside it; composedPath reaches into the diff's shadow root.
document.addEventListener(
  "pointerdown",
  (event) => {
    const menu = document.getElementById(CHOICES_ID);
    if (menu !== null && !event.composedPath().includes(menu)) menu.remove();
  },
  true,
);
// A press inside a menu's own button stays: that button opens or closes it.
document.addEventListener(
  "pointerdown",
  (event) => {
    const inside = event
      .composedPath()
      .find((node) => node instanceof Element && node.classList.contains(POP_WRAP));
    closePops(inside instanceof Element ? inside : null);
  },
  true,
);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  closePops();
  closeChoices();
  document.getElementById(COMPOSER_ID)?.remove();
});

// ---- the top bar

const styleButtons = (tab: Tab): HTMLElement => {
  const group = el("div", "segmented");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Diff layout");
  for (const style of ["split", "unified"] as const) {
    const button = iconButton(style, style === "split" ? "Side by side" : "One column");
    button.dataset.style = style;
    button.setAttribute("aria-pressed", String(style === tab.diffStyle));
    button.addEventListener("click", () => {
      tab.diffStyle = style;
      localStorage.setItem(DIFF_STYLE_KEY, style);
      for (const other of group.querySelectorAll<HTMLElement>("[data-style]")) {
        other.setAttribute("aria-pressed", String(other.dataset.style === style));
      }
      for (const path of tab.files.keys()) redraw(tab, path);
    });
    group.append(button);
  }
  return group;
};

const foldAllButton = (tab: Tab): HTMLButtonElement => {
  const button = iconButton("fold", "Collapse all");
  button.classList.add("fold-all");
  button.addEventListener("click", () => {
    const open = tab.closed.size === tab.files.size;
    for (const path of tab.files.keys()) setOpen(tab, path, open);
  });
  return button;
};

const panelButton = (
  layout: HTMLElement,
  hiddenClass: string,
  icon: "files" | "threads",
  name: string,
) => {
  const button = iconButton(icon, `Hide ${name}`);
  button.setAttribute("aria-expanded", "true");
  button.addEventListener("click", () => {
    const hidden = layout.classList.toggle(hiddenClass);
    button.setAttribute("aria-expanded", String(!hidden));
    setTip(button, `${hidden ? "Show" : "Hide"} ${name}`);
  });
  return button;
};

// Refresh draws the PR again the way the picker does, so a new head is stored before its threads
// are read, and a question whose code that head changed moves to Outdated.
const refreshButton = (tab: Tab, entries: readonly PullRequestEntry[]): HTMLButtonElement => {
  const button = el("button", "btn", "Refresh");
  button.type = "button";
  button.title = "Read the pull request and its comments from GitHub again";
  button.addEventListener("click", () => {
    void showPullRequest(tab.root, tab.runId, entries, tab.entry);
  });
  return button;
};

// ---- the header: title, checks and merging

type PrTab = "description" | "code";

const TAB_KEY = "yok-viewer:pr-tab";
const METHOD_KEY = "yok-viewer:merge-method";
const STATE_LABELS = { open: "Open", merged: "Merged", closed: "Closed" } as const;
const CHECK_WORDS = {
  failed: "Failed",
  pending: "Running",
  passed: "Passed",
  skipped: "Skipped",
} as const;
type MergeChoice = Readonly<{ method: MergeMethod; label: string; hint: (base: string) => string }>;

const SQUASH: MergeChoice = {
  method: "squash",
  label: "Squash and merge",
  hint: (base) => `All commits become one commit on ${base}.`,
};
const MERGES: readonly MergeChoice[] = [
  SQUASH,
  {
    method: "merge",
    label: "Create a merge commit",
    hint: () => "Every commit is kept, plus a merge commit.",
  },
  {
    method: "rebase",
    label: "Rebase and merge",
    hint: (base) => `Every commit is replayed on top of ${base}.`,
  },
];

// null while the checks load; the reason as text when they could not be read
type Reading = readonly PRCheck[] | string | null;

const POP = "pr-pop";
const POP_WRAP = "pr-pop-wrap";

// Each open pop remembers the button that opened it, so closing resets that button alone.
const openedBy = new WeakMap<Element, Element>();

const closePops = (except: Element | null = null): void => {
  for (const pop of document.querySelectorAll(`.${POP}`)) {
    if (pop.parentElement === except) continue;
    openedBy.get(pop)?.setAttribute("aria-expanded", "false");
    pop.remove();
  }
};

// A pop is placed under its button, then slid back inside the window: the header wraps at some
// widths, which leaves a button where a fixed side would push the pop off screen.
const keepOnScreen = (pop: HTMLElement): void => {
  const { left, right } = pop.getBoundingClientRect();
  const edge = 8;
  if (left < edge) pop.style.translate = `${edge - left}px`;
  else if (right > innerWidth - edge) pop.style.translate = `${innerWidth - edge - right}px`;
};

// A menu or box under its button; a second press on the same button, Escape or a press elsewhere
// closes it, and a press on another button of the wrap swaps it.
const togglePop = (wrap: HTMLElement, trigger: HTMLElement, make: () => HTMLElement): void => {
  const open = wrap.querySelector(`:scope > .${POP}`);
  const again = open !== null && openedBy.get(open) === trigger;
  closePops();
  if (again) return;
  const pop = make();
  openedBy.set(pop, trigger);
  wrap.append(pop);
  keepOnScreen(pop);
  trigger.setAttribute("aria-expanded", "true");
};

const popWrap = (...children: HTMLElement[]): HTMLElement => el("div", POP_WRAP, ...children);

const checkItem = (check: PRCheck): HTMLElement => {
  const item = el(
    "div",
    "pr-check",
    el("span", "word", CHECK_WORDS[check.state]),
    el("span", "name", check.name),
  );
  item.dataset.state = check.state;
  if (check.url === null) return item;
  item.append(
    Object.assign(el("a", "pr-link", "Details"), {
      href: check.url,
      target: "_blank",
      rel: "noreferrer",
    }),
  );
  return item;
};

// Checks load on their own, after the tab draws, so a slow CI host never holds the tab or its merge button.
const readChecks = async (tab: Tab): Promise<readonly PRCheck[] | string> => {
  try {
    const res = await fetchSignedIn(`${pullRequestPath(tab.runId, tab.entry.repo)}/checks`);
    if (!res.ok) return await res.text();
    return ((await res.json()) as { checks: readonly PRCheck[] }).checks;
  } catch (error) {
    return String(error);
  }
};

const countOf = (checks: readonly PRCheck[], state: PRCheck["state"]): number =>
  checks.filter((check) => check.state === state).length;

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

// The tone is the word the person reads first: failed beats running beats passed.
const summarizeChecks = (reading: Reading): Readonly<{ text: string; tone: string }> => {
  if (reading === null) return { text: "Reading CI checks…", tone: "muted" };
  if (typeof reading === "string") {
    return { text: `CI checks could not be read: ${reading}`, tone: "muted" };
  }
  if (reading.length === 0) return { text: "No CI checks", tone: "muted" };
  const failed = countOf(reading, "failed");
  if (failed > 0) return { text: `${failed} failed`, tone: "failed" };
  const running = countOf(reading, "pending");
  if (running > 0) return { text: `${plural(running, "check")} running`, tone: "pending" };
  return { text: `${plural(reading.length, "check")} passed`, tone: "passed" };
};

const checksButton = (reading: Reading): HTMLElement => {
  const { text, tone } = summarizeChecks(reading);
  const label = el("span", "pr-checks-sum", text);
  label.dataset.tone = tone;
  if (typeof reading === "string" || reading === null || reading.length === 0) return label;
  const button = el("button", "pr-checks-btn", label, " ▾");
  button.type = "button";
  button.setAttribute("aria-expanded", "false");
  const wrap = popWrap(button);
  button.onclick = () =>
    togglePop(wrap, button, () => el("div", `${POP} pr-checks`, ...reading.map(checkItem)));
  return wrap;
};

const savedMethod = (): MergeMethod => {
  const saved = localStorage.getItem(METHOD_KEY);
  return MERGES.find((merge) => merge.method === saved)?.method ?? SQUASH.method;
};

// GitHub's refusal when the head moved after the page was read; the merge is pinned to that head.
const MOVED_HEAD = /head branch was modified/i;

// The server prefixes gh's own words with the command that failed.
const GH_PREFIX = /^gh pr failed: /;

const refusalText = (failed: string): string =>
  MOVED_HEAD.test(failed)
    ? "Not merged. New commits were pushed after you opened this page. Refresh, look again, then merge."
    : `Not merged. ${failed.replace(GH_PREFIX, "")}`;

// The split button reads the method and the checks each time it is drawn or tuned, so it can
// stand from the first paint and change in place when the checks arrive.
const tuneMerge = (wrap: HTMLElement, reading: Reading): void => {
  const failing = Array.isArray(reading) && countOf(reading, "failed") > 0;
  const ready = Array.isArray(reading) && !failing && countOf(reading, "pending") === 0;
  const tone = ready ? "primary" : failing ? "danger" : "quiet";
  const main = wrap.querySelector<HTMLElement>(".pr-merge-main");
  const arrow = wrap.querySelector<HTMLElement>(".pr-merge-arrow");
  if (main === null || arrow === null) return;
  main.className = `btn pr-merge-main ${tone}`;
  arrow.className = `btn pr-merge-arrow ${tone}`;
  if (main.hasAttribute("aria-busy")) return;
  main.textContent = failing ? "Merge anyway" : chosenMerge().label;
};

const chosenMerge = (): MergeChoice =>
  MERGES.find((merge) => merge.method === savedMethod()) ?? SQUASH;

// Merging goes out as the signed-in person, only while GitHub's head is still the one shown.
const mergeControl = (
  tab: Tab,
  error: HTMLElement,
  redraw: (queued: boolean) => Promise<void>,
): HTMLElement => {
  const { pr, head } = tab.shown;
  const base = pr.base;
  const main = el("button", "btn pr-merge-main", "");
  main.type = "button";
  main.setAttribute("aria-expanded", "false");
  const arrow = el("button", "btn pr-merge-arrow", "▾");
  arrow.type = "button";
  arrow.setAttribute("aria-label", "Choose how to merge");
  arrow.setAttribute("aria-expanded", "false");
  const wrap = popWrap(el("div", "pr-split", main, arrow));
  tuneMerge(wrap, tab.reading);

  const send = async (confirmButton: HTMLButtonElement): Promise<void> => {
    const method = chosenMerge().method;
    // the confirm box closes on Escape, so the split button itself shows the merge is out
    markBusy(confirmButton, "Merging…");
    markBusy(main, "Merging…");
    arrow.disabled = true;
    const failed = await sendPost(`${pullRequestPath(tab.runId, tab.entry.repo)}/merge`, {
      method,
      head,
    });
    markBusy(main, null);
    arrow.disabled = false;
    tuneMerge(wrap, tab.reading);
    closePops();
    if (failed !== null) {
      error.textContent = refusalText(failed);
      return;
    }
    // The person may have picked another pull request while the merge was out.
    if (picked !== tab.entry.repo) return;
    await redraw(true);
  };

  main.onclick = () =>
    togglePop(wrap, main, () => {
      const choice = chosenMerge();
      const cancel = el("button", "btn", "Cancel");
      cancel.type = "button";
      cancel.onclick = () => closePops();
      const go = el("button", "btn primary", choice.label);
      go.type = "button";
      go.onclick = () => void send(go);
      const box = el(
        "div",
        `${POP} pr-confirm`,
        el("div", "title", `Merge #${pr.number} into ${base}?`),
        el("p", "hint", `${choice.hint(base)} It goes out under your GitHub name.`),
        el("div", "row", cancel, go),
      );
      box.setAttribute("role", "group");
      box.setAttribute("aria-label", "Confirm merge");
      return box;
    });
  arrow.onclick = () =>
    togglePop(wrap, arrow, () => {
      const items = MERGES.map((merge) => {
        const item = el(
          "button",
          "pr-method",
          el("span", "name", merge.label),
          el("span", "hint", merge.hint(base)),
        );
        item.type = "button";
        item.setAttribute("aria-pressed", String(merge.method === chosenMerge().method));
        item.onclick = () => {
          localStorage.setItem(METHOD_KEY, merge.method);
          tuneMerge(wrap, tab.reading);
          closePops();
        };
        return item;
      });
      return el("div", `${POP} pr-methods`, ...items);
    });
  return wrap;
};

// What stands in the merge button's place once there is nothing to press.
const mergeOutcome = (tab: Tab, queued: boolean): HTMLElement | null => {
  const { pr } = tab.shown;
  const note = (tone: string, text: string): HTMLElement => {
    const span = el("span", "pr-outcome", text);
    span.dataset.tone = tone;
    return span;
  };
  if (pr.state === "merged") return note("merged", `Merged into ${pr.base}`);
  if (pr.state === "closed") return note("muted", "Closed without merging");
  // GitHub keeps a closed draft a draft, so Draft is shown only while the pull request is open
  if (pr.draft) return note("muted", "Mark it ready on GitHub to merge");
  // Under a merge queue gh only queues the pull request, so it is still open once redrawn.
  if (queued) {
    return note("pending", "Queued. GitHub merges it when the queue's checks pass");
  }
  return null;
};

const repoPicker = (tab: Tab, entries: readonly PullRequestEntry[]): HTMLSelectElement => {
  const options = entries.map(
    (pr) => new Option(`${pr.repo} · #${pr.number} · ${pr.branch} → ${pr.base}`, pr.repo),
  );
  const select = el("select", "btn repo-pick", ...options);
  select.setAttribute("aria-label", "Repository and pull request");
  select.value = tab.entry.repo;
  select.addEventListener("change", () => {
    const entry = entries.find((pr) => pr.repo === select.value);
    if (entry !== undefined) void showPullRequest(tab.root, tab.runId, entries, entry);
  });
  return select;
};

const drawHeader = (
  tab: Tab,
  entries: readonly PullRequestEntry[],
  queued: boolean,
  redraw: (queued: boolean) => Promise<void>,
): HTMLElement => {
  const { pr } = tab.shown;
  const draft = pr.state === "open" && pr.draft;
  const badge = el("span", "badge pr-state", draft ? "Draft" : STATE_LABELS[pr.state]);
  badge.dataset.state = draft ? "draft" : pr.state;
  const onGitHub = Object.assign(el("a", "pr-link", `#${pr.number} on GitHub`), {
    href: pr.url,
    target: "_blank",
    rel: "noreferrer",
  });
  const about = el(
    "div",
    "pr-about",
    badge,
    el("span", "pr-branch", `${pr.branch} → ${pr.base}`),
    el("span", "", `by ${pr.author ?? "ghost"}`),
    onGitHub,
  );
  const title = el(
    "div",
    "pr-titlebox",
    ...(entries.length > 1 ? [repoPicker(tab, entries)] : []),
    el("h1", "pr-title", pr.title),
    about,
  );
  const error = errorLine();
  const outcome = mergeOutcome(tab, queued);
  // Checks of a merged or closed pull request are never shown, so they are not read.
  if (pr.state !== "open") {
    const actions = el("div", "pr-actions", ...(outcome === null ? [] : [outcome]));
    return el("header", "pr-head", el("div", "pr-headline", title, actions), error);
  }
  const checks = el("span", "pr-checks-slot", checksButton(null));
  const merge = outcome ?? mergeControl(tab, error, redraw);
  const actions = el("div", "pr-actions", checks, merge);
  void readChecks(tab).then((reading) => {
    if (!actions.isConnected) return;
    tab.reading = reading;
    checks.replaceChildren(checksButton(reading));
    tuneMerge(merge, reading);
  });
  return el("header", "pr-head", el("div", "pr-headline", title, actions), error);
};

// ---- the tabs

const showTab = (root: HTMLElement, which: PrTab): void => {
  root.dataset.tab = which;
  localStorage.setItem(TAB_KEY, which);
  for (const button of root.querySelectorAll<HTMLElement>(".pr-tabs [data-tab]")) {
    button.setAttribute("aria-selected", String(button.dataset.tab === which));
  }
};

const savedTab = (): PrTab => (localStorage.getItem(TAB_KEY) === "code" ? "code" : "description");

const drawTabs = (
  tab: Tab,
  layout: HTMLElement,
  entries: readonly PullRequestEntry[],
): HTMLElement => {
  const { files } = tab.shown;
  const added = files.reduce((sum, file) => sum + file.additions, 0);
  const removed = files.reduce((sum, file) => sum + file.deletions, 0);
  const tabButton = (which: PrTab, ...children: (string | HTMLElement)[]): HTMLButtonElement => {
    const button = el("button", "pr-tab", ...children);
    button.type = "button";
    button.setAttribute("role", "tab");
    button.dataset.tab = which;
    button.onclick = () => showTab(tab.root, which);
    return button;
  };
  const list = el(
    "div",
    "pr-tabs",
    tabButton("description", "Description"),
    tabButton(
      "code",
      "Code ",
      el(
        "span",
        "pr-counts",
        `${plural(files.length, "file")} `,
        el("span", "add", `+${added}`),
        " ",
        el("span", "rem", `−${removed}`),
      ),
    ),
  );
  list.setAttribute("role", "tablist");
  return el(
    "div",
    "pr-bar",
    list,
    el("span", "spacer"),
    el(
      "div",
      "pr-code-only",
      styleButtons(tab),
      tab.threads.toggle,
      foldAllButton(tab),
      panelButton(layout, "no-files", "files", "files"),
      panelButton(layout, "no-threads", "threads", "comments panel"),
    ),
    refreshButton(tab, entries),
  );
};

// ---- the tab

const drawBody = ({ descriptionHtml }: PullRequestView): HTMLElement => {
  const body = el("div", "doc pr-desc-body");
  body.append(
    descriptionHtml === ""
      ? el("p", "hint", "No description.")
      : parseRenderedHtml(descriptionHtml),
  );
  return body;
};

const showPullRequest = async (
  root: HTMLElement,
  runId: string,
  entries: readonly PullRequestEntry[],
  entry: PullRequestEntry,
  queued = false,
): Promise<void> => {
  const load = ++loads;
  picked = entry.repo;
  localStorage.setItem(pickedKey(runId), entry.repo);
  showMessage(root, `Reading pull request #${entry.number}…`);
  const res = await fetchSignedIn(`/runs/${runId}/pull-requests/${encodeURIComponent(entry.repo)}`);
  if (load !== loads) return;
  if (!res.ok) return showMessage(root, await res.text());
  const shown = (await res.json()) as PullRequestView;
  if (load !== loads) return;
  const diffStyle = localStorage.getItem(DIFF_STYLE_KEY) === "unified" ? "unified" : "split";
  const hasDiff = shown.checkout && shown.mergeBase !== null;
  const threads = createThreadsView({
    runId,
    repo: entry.repo,
    head: shown.head,
    hasDiff,
    unchanged: new Set(shown.unchangedQuestions),
    root,
    toggle: iconButton("comments", "Hide comments in code"),
    openFile: (path) => setOpen(tab, path, true),
    showTab: (which) => showTab(root, which),
  });
  const tab: Tab = {
    root,
    runId,
    entry,
    shown,
    files: new Map(),
    closed: new Set(),
    threads,
    diffStyle,
    reading: null,
  };
  root.classList.remove("no-code-comments");
  current = tab;
  const diffs = el("div", "pr-diffs");
  const header = drawHeader(tab, entries, queued, (again) =>
    showPullRequest(root, runId, entries, entry, again),
  );
  const description = el("div", "pr-desc-pane", drawBody(shown), threads.prSlot);
  const content = el("div", "pr-body", description, diffs);
  const tree = el("ul", "file-list", ...treeItems(tab, buildTree(shown.files)));
  const files = el("nav", "pr-files", el("div", "side-label", "Files changed"), tree);
  const layout = el("div", "pr-layout", files, content, threads.panel);
  root.replaceChildren(header, drawTabs(tab, layout, entries), layout);
  showTab(root, savedTab());
  if (!hasDiff || shown.mergeBase === null) {
    diffs.append(
      el("p", "empty", `The checkout of ${entry.repo} is gone, so its changes cannot be shown.`),
    );
  } else {
    const mergeBase = shown.mergeBase;
    for (const patch of parsePatchFiles(shown.patch)) {
      for (const fileDiff of patch.files) {
        drawFile(tab, mergeBase, withKnownLanguage(fileDiff), diffs);
      }
    }
  }
  await loadThreads(threads);
};

// Re-reads the run's pull requests and the picked one into the mounted root.
export const refreshPullRequestTab = async (): Promise<void> => {
  if (mounted === null) return;
  const { root, runId } = mounted;
  const load = ++loads;
  const res = await fetchSignedIn(`/runs/${runId}/pull-requests`);
  if (load !== loads) return;
  if (!res.ok) return showMessage(root, await res.text());
  const { pullRequests } = (await res.json()) as { pullRequests: readonly PullRequestEntry[] };
  if (load !== loads) return;
  const saved = localStorage.getItem(pickedKey(runId));
  const entry = pullRequests.find((pr) => pr.repo === saved) ?? pullRequests[0];
  if (entry === undefined) return showMessage(root, "This run has no pull request.");
  await showPullRequest(root, runId, pullRequests, entry);
};

export const mountPullRequestTab = async (root: HTMLElement, runId: string): Promise<void> => {
  mounted = { root, runId };
  await refreshPullRequestTab();
};

/// <reference lib="dom" />
import {
  type FileDiff,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  type FileDiffOptions,
  getFiletypeFromFileName,
  parsePatchFiles,
  registerCustomTheme,
  type SelectedLineRange,
  setLanguageOverride,
  VirtualizedFileDiff,
  Virtualizer,
} from "@pierre/diffs";
import { getOrCreateWorkerPoolSingleton, type WorkerPoolManager } from "@pierre/diffs/worker";
import type { MergeMethod, PRCheck, PRStatus } from "@yok/sdk";
import {
  drawMarkdown,
  el,
  errorLine,
  markBusy,
  openComposer,
  type Posted,
  postHostComment,
  postYokComment,
  sendPost,
} from "./comment-card.ts";
import { conflictFix, findGoingFix, GOING_STATUSES } from "./conflict-fix.ts";
import {
  drawPreview,
  findPreview,
  listSides,
  opensOnPreview,
  type PreviewedFile,
  type PreviewKind,
} from "./file-preview.ts";
import { GITHUB_ONLY } from "./github-only.ts";
import type { RunPullRequest, RunSummary } from "./overview.ts";
import {
  answerMerge,
  buildFileTree,
  type CodePart,
  createCopyButton,
  createPager,
  cutPage,
  describeChecks,
  describeConflict,
  describeMessageUse,
  type FileTree,
  fetchSignedIn,
  formatAgo,
  formatDuration,
  formatFullMoment,
  isLinkFor,
  lineIcon,
  listTreeFiles,
  type RunState,
  readRefusal,
  readSaved,
  replaceIfChanged,
  SAVED,
  save,
  statusMark,
  updatePager,
} from "./page-shared.ts";
import { bundledLanguages } from "./pr-page-languages.ts";
import {
  annotateLines,
  type CodeLine,
  type CodePlace,
  createThreadsView,
  findThreadId,
  goToMark,
  joinThreads,
  leaveThreads,
  loadThreads,
  pullRequestPath,
  readAgentRefusal,
  refreshQuestions,
  showSentInPanel,
  type ThreadAnnotation,
  type ThreadsView,
  takeStep,
  tellPlaceChanged,
} from "./pr-threads.ts";
import type { PullRequestView } from "./pull-request-routes.ts";
import type { Commit, PullRequestEntry, PullRequestFile } from "./pull-request-rows.ts";
import type { RepoChanges } from "./worktree-changes.ts";

// viewer.html hands the tab the run's comments, why its agent takes none, and the agent panel.
export {
  joinThreads,
  linkPanel,
  setAgentRefusal,
  showAgentComments,
} from "./pr-threads.ts";

// The bundle carries these two themes only; scripts/build-bundles.ts leaves the catalog out.
registerCustomTheme("github-light", () => import("@shikijs/themes/github-light"));
registerCustomTheme("github-dark", () => import("@shikijs/themes/github-dark"));

type DiffStyle = "split" | "unified";
// One file's part of a patch. kind: how the file looks, null when its lines are all there is to see
type FilePatch = Readonly<{
  text: string;
  isBinary: boolean;
  kind: PreviewKind | null;
  fileDiff: FileDiffMetadata;
}>;
type CodeInstance = VirtualizedFileDiff<ThreadAnnotation["metadata"]>;
// preview: where the file shows as it looks, under its header
type DrawnFile = FilePatch &
  Readonly<{ instance: CodeInstance; box: HTMLElement; preview: HTMLElement }>;

// The code on screen, a pull request's or a worktree's: its FileDiff per path, and what the person
// folded and opened.
type CodeView = {
  readonly root: HTMLElement;
  readonly files: Map<string, DrawnFile>;
  // draws only the lines near the window: a big pull request has hundreds of thousands of nodes
  readonly virtualizer: Virtualizer;
  readonly closed: Set<string>;
  // the files shown as they look, in place of their changed lines
  readonly previewed: Set<string>;
  // the files whose Preview or Raw the person pressed
  readonly chosen: Set<string>;
  readonly foldedFolders: Set<string>;
  readonly annotate: (path: string) => ThreadAnnotation[];
  readonly urlAt: PreviewedFile["urlAt"];
  openPath: string | null;
  diffStyle: DiffStyle;
};

// The picked pull request as drawn, with its threads.
type Tab = CodeView &
  Readonly<{
    runId: string;
    entry: PullRequestEntry;
    shown: PullRequestView;
    threads: ThreadsView;
    // why the last merge or start of a run was refused
    error: HTMLElement;
  }> & {
    refusal: Refusal | null;
    // GitHub's merge queue has it, until a conflict drops it out
    queued: boolean;
    // it had conflicts when last read, so its head may have moved once it has none
    hadConflicts: boolean;
  };

// A refusal on screen that a later state of the pull request may change. start: a run that was to
// resolve the conflicts. conflict: a merge told to conflict, for as long as it does. undecided: a
// merge GitHub refused with the words FAILED while it still worked out why.
type Refusal = Readonly<{ kind: "start" | "conflict" } | { kind: "undecided"; failed: string }>;

// What a repository of the run has to show: its GitHub pull request, a pull request on a host yok
// shows no code for, or its worktree's changes until there is one.
type RepoCard = Readonly<{ repo: string }> &
  (
    | Readonly<{ kind: "pull-request"; entry: PullRequestEntry }>
    | Readonly<{ kind: "link"; link: RunPullRequest }>
    | Readonly<{ kind: "changes"; changes: RepoChanges }>
  );

// The checks: null while they load, the reason as text when they could not be read
type Reading = readonly PRCheck[] | string | null;
// What a card says about its pull request, as far as it has been read.
type Facts = Readonly<{
  view: PullRequestView | Readonly<{ error: string }> | null;
  checks: Reading;
}>;
const UNREAD: Facts = { view: null, checks: null };

const pickedKey = (runId: string) => `yok-viewer:pull-request:${runId}` as const;
const readDiffStyle = (): DiffStyle =>
  readSaved(SAVED.diffStyle) === "split" ? "split" : "unified";

type Mounted = Readonly<{
  root: HTMLElement;
  runId: string;
  // how many pull requests there are, with the code view's buttons beside it, over a card for each
  // repository, over the picked one's own part
  title: HTMLElement;
  tools: HTMLElement;
  cardList: HTMLElement;
  detail: HTMLElement;
}>;

let mounted: Mounted | null = null;
let current: Tab | null = null;
// the code on screen, whose FileDiffs are cleaned up before another takes its place
let code: CodeView | null = null;
// The latest read of the comments of the pull request on screen. The code shows without waiting for
// it, since GitHub takes seconds; what leads to a comment waits.
let threadsRead: Promise<void> = Promise.resolve();
// counts loads, so a load that a newer one overtook stops before it draws
let loads = 0;
// the repo the latest load is for: set before it reads, while `current` is still null
let picked: string | null = null;
let cards: readonly RepoCard[] = [];
// each pull request's facts by its address; a Refresh keeps them until it has read them again
const facts = new Map<string, Facts>();
// the run's pull requests as its summary names them
let links: readonly RunPullRequest[] = [];
// the run whose page this is, as its last summary tells it
let run: Pick<RunSummary, "id" | "project" | "status" | "blocker"> | null = null;

// Where each pull request stands on GitHub, by its address. viewer.html keeps it and says it at the
// top of the page, so the merge button never says something else. read asks GitHub now, and answers
// null when it could not.
type PullStates = Readonly<{
  find: (url: string) => PRStatus | undefined;
  read: (pull: Readonly<{ repo: string; url: string }>) => Promise<PRStatus | null>;
}>;
let pulls: PullStates = { find: () => undefined, read: async () => null };
export const linkPullStates = (link: PullStates): void => {
  pulls = link;
};
// the worktrees' changes as last read, with their ETag
let changes: Readonly<{ repos: readonly RepoChanges[]; etag: string }> = { repos: [], etag: "" };
// the ETag of the changes as the server last read them, which the run's stream names
let newestEtag = "";
// why the latest read of them failed, or null
let changesError: string | null = null;

const ICONS = {
  split: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M8 2.5v11"/>',
  unified:
    '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M4.5 6h7M4.5 8.5h7M4.5 11h4"/>',
  comments: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/>',
  fold: '<path d="M4.5 2.5L8 6l3.5-3.5M4.5 13.5L8 10l3.5 3.5"/>',
  files: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M6 2.5v11"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3"/>',
} as const;

const setTip = (button: HTMLElement, tip: string): void => {
  button.dataset.tip = tip;
  button.setAttribute("aria-label", tip);
};

const iconButton = (icon: keyof typeof ICONS, tip: string): HTMLButtonElement => {
  const button = el("button", "button btn icon-btn");
  button.type = "button";
  button.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</svg>`;
  setTip(button, tip);
  return button;
};

// Beside the panel the code scrolls in its own pane; in a narrow window the whole page scrolls.
const STACKED = matchMedia("(max-width: 860px)");

const followScroll = ({ virtualizer }: CodeView, diffs: HTMLElement): void => {
  const pane = diffs.closest<HTMLElement>(".pr-body");
  virtualizer.setup(STACKED.matches || pane === null ? document : pane, diffs);
};

STACKED.addEventListener("change", () => {
  const diffs = code?.root.querySelector<HTMLElement>(".pr-diffs");
  if (code === null || diffs == null) return;
  code.virtualizer.cleanUp();
  followScroll(code, diffs);
  for (const { instance, box } of code.files.values()) {
    const host = box.querySelector<HTMLElement>("diffs-container");
    if (host !== null) code.virtualizer.connect(host, instance);
  }
});

const cleanUp = (): void => {
  for (const { instance } of code?.files.values() ?? []) instance.cleanUp();
  code?.virtualizer.cleanUp();
  code = null;
  current = null;
  leaveThreads();
};

const showMessage = (host: HTMLElement, text: string): void => {
  cleanUp();
  host.replaceChildren(el("p", "empty", text));
};

// Nothing of a repository to draw yet, or at all: why, in the place of its part.
const showNote = ({ detail, tools }: Mounted, note: string | HTMLElement): void => {
  cleanUp();
  detail.replaceChildren(el("p", "empty", note));
  tools.replaceChildren(refreshButton());
};

// Cards and the file tree are drawn again while a person may be on one of their buttons, each named
// by data-key; the focus stays where it was.
const redrawButtons = (host: HTMLElement, children: readonly Node[]): void => {
  const focused = document.activeElement;
  const isInside = focused instanceof HTMLElement && host.contains(focused);
  const key = isInside ? focused.dataset.key : undefined;
  replaceIfChanged(host, children);
  if (key === undefined) return;
  host
    .querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
    ?.focus({ preventScroll: true });
};

// A folder's own line, then what is in it, one step further right. A closed folder stays closed when
// the list is drawn again.
const folderItem = (
  view: CodeView,
  tree: FileTree<PullRequestFile>,
  depth: number,
): HTMLLIElement => {
  const inside = el("ul", "file-list", ...treeItems(view, tree, depth + 1));
  const button = el("button", "folder", lineIcon("folder"), tree.name);
  button.type = "button";
  button.dataset.key = tree.path;
  button.style.setProperty("--depth", String(depth));
  const draw = (): void => {
    const closed = view.foldedFolders.has(tree.path);
    inside.hidden = closed;
    button.setAttribute("aria-expanded", String(!closed));
  };
  button.addEventListener("click", () => {
    if (!view.foldedFolders.delete(tree.path)) view.foldedFolders.add(tree.path);
    draw();
  });
  draw();
  return el("li", "", button, inside);
};

const treeItems = (
  view: CodeView,
  { folders, files }: FileTree<PullRequestFile>,
  depth: number,
): readonly HTMLLIElement[] => [
  ...folders.map((folder) => folderItem(view, folder, depth)),
  ...files.map((file) => fileItem(view, file, depth)),
];

// Scrolls the code by BY: in its own pane, or with the window where the pane is as tall as its code.
const scrollCode = (box: HTMLElement, by: number): void => {
  const body = box.closest<HTMLElement>(".pr-body");
  const before = body?.scrollTop ?? 0;
  if (body !== null) body.scrollTop += by;
  scrollBy(0, by - ((body?.scrollTop ?? 0) - before));
};

// Brings a file's box to the top of the code, or PAST pixels beyond it. A box is drawn, at its real
// height, only once it is near the window. The boxes passed on the way move the place, so the scroll
// is made again for half a second of frames, or until the person acts. shown: called once the box has
// settled, and never when the person moved away first.
const bringToTop = (box: HTMLElement, past = 0, shown?: () => void): void => {
  const acted = new AbortController();
  const { signal } = acted;
  for (const act of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(act, () => acted.abort(), { signal, capture: true, passive: true });
  }
  const scroll = (frames: number): void => {
    if (signal.aborted) return;
    box.scrollIntoView();
    scrollCode(box, past);
    if (frames > 0) {
      requestAnimationFrame(() => scroll(frames - 1));
      return;
    }
    acted.abort();
    shown?.();
  };
  scroll(30);
};

const markTreeFile = (view: CodeView, path: string | null): void => {
  view.openPath = path;
  for (const button of view.root.querySelectorAll<HTMLElement>(".pr-files .file-btn")) {
    button.setAttribute("aria-current", String(button.dataset.key === path));
  }
};

const openTreeFile = (view: CodeView, path: string): void => {
  markTreeFile(view, path);
  setOpen(view, path, true);
  const box = view.files.get(path)?.box;
  if (box !== undefined) bringToTop(box);
};

// Brings a line, or with none its file, on screen. The library counts where a line it has not drawn
// stands, and follows it while the lines around it take their real heights.
const showLine = (view: CodeView, path: string, at: CodeLine | null, shown: () => void): void => {
  if (at !== null) view.previewed.delete(path);
  setOpen(view, path, true);
  const file = view.files.get(path);
  if (file === undefined) {
    requestAnimationFrame(shown);
    return;
  }
  if (at === null) {
    bringToTop(file.box, 0, shown);
    return;
  }
  const { instance } = file;
  view.virtualizer.scrollSpanIntoView({
    align: "center",
    onDone: shown,
    resolveSpan: () => {
      const position = instance.getLinePosition(at.lineNumber, at.side);
      instance.syncVirtualizedTop();
      return position && { ...position, top: (instance.top ?? 0) + position.top };
    },
  });
};

const fileItem = (view: CodeView, file: PullRequestFile, depth: number): HTMLLIElement => {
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
  button.style.setProperty("--depth", String(depth));
  button.dataset.key = file.path;
  button.setAttribute("aria-current", String(view.openPath === file.path));
  button.addEventListener("click", () => takeStep(() => openTreeFile(view, file.path)));
  return el("li", "", button);
};

const sumLines = (files: readonly PullRequestFile[], side: "additions" | "deletions"): number =>
  files.reduce((sum, file) => sum + file[side], 0);

const drawFiles = (view: CodeView, files: readonly PullRequestFile[]): readonly HTMLElement[] => [
  el(
    "div",
    "side-label",
    "Files changed",
    el(
      "span",
      "pr-counts",
      el("span", "add", `+${sumLines(files, "additions")}`),
      " ",
      el("span", "rem", `−${sumLines(files, "deletions")}`),
    ),
  ),
  el("ul", "file-list", ...treeItems(view, buildFileTree(files), 0)),
];

// ---- the diff

// The patch comes by path; the code stands in the order of the file list beside it.
const inListOrder = (
  patches: readonly FilePatch[],
  files: readonly PullRequestFile[],
): readonly FilePatch[] => {
  const order = listTreeFiles(buildFileTree(files)).map(({ path }) => path);
  const placeOf = ({ fileDiff }: FilePatch): number => order.indexOf(fileDiff.name);
  return patches.toSorted((a, b) => placeOf(a) - placeOf(b));
};

// git's mode for a link, whose one line is the path it leads to, whatever its name ends with
const LINK = /^(?:(?:new|deleted) file mode|index \S+) 120000$/m;

// Every line inside a hunk opens with git's own mark, so only a file's first line starts this way.
const splitPatch = (patch: string): readonly FilePatch[] =>
  patch.split(/(?<=\n)(?=diff --git )/).flatMap((text) =>
    parsePatchFiles(text).flatMap(({ files }) =>
      files.map((fileDiff) => {
        const isBinary = /^Binary files .* differ$/m.test(text) && fileDiff.hunks.length === 0;
        const kind = LINK.test(text) ? null : findPreview(fileDiff.name, isBinary);
        return { text, isBinary, kind, fileDiff: withKnownLanguage(fileDiff) };
      }),
    ),
  );

// the part of a patch each preview was drawn from
const previewedFrom = new WeakMap<HTMLElement, string>();

const updatePreview = (view: CodeView, path: string): void => {
  const drawn = view.files.get(path);
  if (drawn === undefined) return;
  const { preview, text, kind, fileDiff } = drawn;
  preview.hidden = kind === null || view.closed.has(path) || !view.previewed.has(path);
  if (preview.hidden || kind === null || previewedFrom.get(preview) === text) return;
  previewedFrom.set(preview, text);
  const sides = listSides(kind, fileDiff.type);
  void drawPreview(preview, { path, kind, sides, urlAt: view.urlAt });
};

const redraw = (view: CodeView, path: string): void => {
  const drawn = view.files.get(path);
  if (drawn === undefined) return;
  const lineAnnotations = view.annotate(path);
  const hasComments = lineAnnotations.length > 0 && drawn.fileDiff.hunks.length > 0;
  if (hasComments && !view.chosen.has(path)) view.previewed.delete(path);
  const collapsed = view.closed.has(path) || view.previewed.has(path);
  drawn.instance.setOptions({ ...drawn.instance.options, diffStyle: view.diffStyle, collapsed });
  drawn.instance.render({
    fileDiff: drawn.fileDiff,
    containerWrapper: drawn.box,
    forceRender: true,
    lineAnnotations,
  });
  updatePreview(view, path);
};

const setOpen = (view: CodeView, path: string, open: boolean): void => {
  const preview = view.files.get(path)?.preview;
  // a person who opens a file whose preview failed has it read again
  if (open && preview?.dataset.failed !== undefined) previewedFrom.delete(preview);
  if (open) view.closed.delete(path);
  else view.closed.add(path);
  redraw(view, path);
  const foldAll = view.root.querySelector<HTMLElement>(".fold-all");
  if (foldAll !== null) {
    setTip(foldAll, view.closed.size === view.files.size ? "Expand all" : "Collapse all");
  }
};

// What a change did to the file, when it did more than edit or add it.
const describeChange = ({ type, prevName }: FileDiffMetadata): string => {
  if (type === "deleted") return "removed";
  return prevName === undefined ? "" : `renamed from ${prevName}`;
};

const countLines = ({ hunks }: FileDiffMetadata, side: "additionLines" | "deletionLines"): number =>
  hunks.reduce((sum, hunk) => sum + hunk[side], 0);

// Nothing to pick for a file with no preview, or with no lines.
const viewButtons = (view: CodeView, diff: FileDiffMetadata): readonly HTMLElement[] => {
  const { name, hunks } = diff;
  if (view.files.get(name)?.kind === null || hunks.length === 0) return [];
  const isPreviewed = view.previewed.has(name);
  const buttons = (["Preview", "Raw"] as const).map((label) => {
    const button = el("button", "button btn file-view", label);
    button.type = "button";
    button.dataset.key = label;
    button.setAttribute("aria-pressed", String(isPreviewed === (label === "Preview")));
    button.onclick = () => {
      const box = button.closest(".diffbox");
      const header = button.closest(".file-header");
      if (box === null || header === null) return;
      const isDeep = header.getBoundingClientRect().top > box.getBoundingClientRect().top + 2;
      view.chosen.add(name);
      if (label === "Preview") view.previewed.add(name);
      else view.previewed.delete(name);
      setOpen(view, name, true);
      // the two are not one length, so a press from deep inside one shows the other from its top
      if (isDeep) box.scrollIntoView();
    };
    return button;
  });
  const group = el("div", "segmented", ...buttons);
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", `How ${name} shows`);
  return [group];
};

// A file's header, which folds the file: its whole path, what changed, and at the right end how it
// shows and BESIDE.
const fileHeader = (
  view: CodeView,
  diff: FileDiffMetadata,
  beside: HTMLElement | null,
): HTMLElement => {
  const open = !view.closed.has(diff.name);
  const fold = el(
    "button",
    "file-fold",
    el("span", "fold-arrow", open ? "▾" : "▸"),
    el("code", "", diff.name),
  );
  fold.type = "button";
  fold.dataset.key = "fold";
  fold.setAttribute("aria-expanded", String(open));
  const label = `${open ? "Collapse" : "Expand"} ${diff.name}${diff.type === "new" ? ", new file" : ""}`;
  fold.setAttribute("aria-label", label);
  fold.title = label;
  fold.addEventListener("click", () => setOpen(view, diff.name, !open));
  const counts = el(
    "span",
    "pr-counts",
    el("span", "add", `+${countLines(diff, "additionLines")}`),
    " ",
    el("span", "rem", `−${countLines(diff, "deletionLines")}`),
  );
  const change = describeChange(diff);
  const about = el("span", "file-about", fold, counts);
  if (change !== "") about.append(el("span", "hint", change));
  if (view.files.get(diff.name)?.isBinary) about.append(el("span", "hint", "Binary file"));
  const tools = [...viewButtons(view, diff), ...(beside === null ? [] : [beside])];
  const header = el("div", "file-header", about, el("div", "file-tools", ...tools));
  // the library puts this header in the place of the last one, and the focus would go with that
  const last = view.files.get(diff.name)?.box.querySelector(".file-header");
  const key = last?.querySelector<HTMLElement>(":focus")?.dataset.key;
  if (key !== undefined) {
    const again = [...header.querySelectorAll("button")].find(({ dataset }) => dataset.key === key);
    queueMicrotask(() => again?.focus({ preventScroll: true }));
  }
  return header;
};

type PullRequestPlace = Readonly<{ runId: string; entry: PullRequestEntry }>;

const committedFileUrl = (
  { runId, entry }: PullRequestPlace,
  commit: string,
  path: string,
): string => `${pullRequestPath(runId, entry.repo)}/file?${new URLSearchParams({ commit, path })}`;

const readFileAt = async (tab: Tab, commit: string, path: string): Promise<string> => {
  const res = await fetchSignedIn(committedFileUrl(tab, commit, path));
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

// The library draws in a shadow root on the theme's own colours; the code stands on the page's. In
// one column a row has the old number, which dressCode puts on its cell, then the new one. Git's @@
// line stands over the code, wrapped like it.
const CODE_CSS = `:host { --diffs-bg: var(--bg); --diffs-gap-style: none; }
/* the library's bare 1fr lets what stands under a line take the other side's width */
[data-diff] { --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr); }
[data-diff-type=single] {
  --number: max(38px, calc(var(--diffs-min-number-column-width-default, 3ch) + 14px));
  & [data-column-number] { display: grid; grid-template-columns: var(--number) var(--number); align-content: start; padding: 0; }
  & [data-column-number]::before { content: attr(data-old); grid-area: 1 / 1; padding-right: 8px; }
  & [data-line-number-content] { grid-area: 1 / 2; min-width: 0; padding-right: 8px; }
  & [data-line-type=change-deletion] [data-line-number-content] { grid-column: 1; }
  & [data-line] { padding-inline: 18px 0; }
}
[data-diffs-header][data-sticky] { top: var(--code-top, 0px); }
[data-separator=metadata] { height: auto; background: none; }
[data-gutter] [data-separator-wrapper], [data-additions] [data-separator-wrapper] { display: none; }
:is([data-unified], [data-deletions]) [data-content] [data-separator-wrapper] {
  display: block; position: static; height: auto; padding: 2px 14px 6px 18px; overflow: visible;
  background: none; color: var(--faint); white-space: pre-wrap; overflow-wrap: anywhere;
}
[data-separator-wrapper][role=button] { cursor: pointer; }
[data-separator-wrapper][role=button]:hover { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }`;

// Opens the lines over a hunk and, at the last one, those after it: nothing else stands there to press.
const openAround = (
  instance: FileDiff<ThreadAnnotation["metadata"]>,
  index: number,
  count: number,
): void => {
  instance.expandHunk(index, "down");
  if (index === count - 1) instance.expandHunk(count, "up");
};

// What the library leaves out of the rows it has drawn: the old number beside the new one, and a
// way to open more code from a hunk's @@ line, where the whole files can be read.
const dressCode = (
  host: HTMLElement,
  instance: FileDiff<ThreadAnnotation["metadata"]>,
  { hunks }: FileDiffMetadata,
): void => {
  const drawn = [...(host.shadowRoot?.querySelectorAll<HTMLElement>("[data-content] > *") ?? [])];
  const oldNumbers = new Map(drawn.map(({ dataset }) => [dataset.lineIndex, dataset.altLine]));
  for (const cell of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-column-number]") ?? []) {
    cell.dataset.old =
      cell.dataset.lineType?.startsWith("context") === true
        ? (oldNumbers.get(cell.dataset.lineIndex) ?? "")
        : "";
  }
  if (instance.options.loadDiffFiles === undefined) return;
  for (const separator of drawn) {
    const line = separator.querySelector<HTMLElement>("[data-separator-wrapper]");
    const index = hunks.findIndex(
      ({ hunkSpecs }) => hunkSpecs?.trim() === line?.textContent?.trim(),
    );
    if (line === null || index === -1) continue;
    const open = (): void => openAround(instance, index, hunks.length);
    line.setAttribute("role", "button");
    Object.assign(line, {
      tabIndex: 0,
      title: "Show more lines around",
      onclick: open,
    });
    line.onkeydown = ({ key }) => {
      if (key === "Enter") open();
    };
  }
};

const THEME = { light: "github-light", dark: "github-dark" } as const;

// Colouring a file of thousands of lines takes seconds. The workers do it, so the code shows plain
// at once and the page never waits; the pool starts with the first file drawn.
const colourWorkers = (): WorkerPoolManager =>
  getOrCreateWorkerPoolSingleton({
    poolOptions: {
      poolSize: 2,
      workerFactory: () => new Worker("/assets/highlight-worker.js", { type: "module" }),
    },
    highlighterOptions: { theme: THEME, lineDiffType: "none" },
  });

// The heights a file is given before its lines are drawn, from .diffbox and .file-header.
const CODE_METRICS = { lineHeight: 23, diffHeaderHeight: 51 };

// Draws one file into its own box, which the caller places. extra: what a pull request's code offers
// on top of being read.
const drawFile = (
  view: CodeView,
  file: FilePatch,
  extra: FileDiffOptions<ThreadAnnotation["metadata"], undefined> = {},
): HTMLElement => {
  const { name } = file.fileDiff;
  const box = el("section", "diffbox");
  const preview = el("div", "file-preview");
  if (opensOnPreview(file.kind, file.fileDiff.hunks.length > 0)) view.previewed.add(name);
  const options: FileDiffOptions<ThreadAnnotation["metadata"], undefined> = {
    theme: THEME,
    themeType: "system",
    diffStyle: view.diffStyle,
    collapsed: view.previewed.has(name),
    stickyHeader: true,
    overflow: "wrap",
    diffIndicators: "classic",
    lineDiffType: "none",
    hunkSeparators: "metadata",
    onPostRender: (host, drawn, phase) => {
      if (phase !== "unmount") dressCode(host, drawn, file.fileDiff);
    },
    unsafeCSS: CODE_CSS,
    renderCustomHeader: (diff) => fileHeader(view, diff, null),
    ...extra,
  };
  const instance = new VirtualizedFileDiff(
    options,
    view.virtualizer,
    CODE_METRICS,
    colourWorkers(),
  );
  view.files.set(name, { ...file, instance, box, preview });
  instance.render({
    fileDiff: file.fileDiff,
    containerWrapper: box,
    lineAnnotations: view.annotate(name),
  });
  box.append(preview);
  updatePreview(view, name);
  return box;
};

const drawPullRequestFile = (
  tab: Tab,
  mergeBase: string,
  file: FilePatch,
  diffs: HTMLElement,
): void => {
  const { name } = file.fileDiff;
  const fileSlot = el("div", "file-threads");
  tab.threads.fileSlots.set(name, fileSlot);
  const box = drawFile(tab, file, {
    expansionLineCount: 20,
    enableLineSelection: true,
    enableGutterUtility: true,
    onLineSelectionEnd: (range) => {
      markPicked(tab, { path: name, range });
      // no hover shows a finger the +
      if (pointer.isTouch) commentOnLines(tab, name, range);
    },
    onGutterUtilityClick: (range) => commentOnLines(tab, name, range),
    loadDiffFiles: (diff) => loadWholeFiles(tab, mergeBase, diff),
    renderCustomHeader: (diff) => fileHeader(tab, diff, commentOnFileButton(tab, name)),
    renderAnnotation: (annotation) => annotation.metadata.node,
  });
  followSelectedText(tab, name, box);
  diffs.append(fileSlot, box);
  tab.threads.redrawFile.set(name, () => redraw(tab, name));
};

// ---- commenting, to the run's agent or to the team on GitHub, as the person

const SIDES = { deletions: "old", additions: "new" } as const;

// @pierre/diffs reports a picked range but not where it is on screen, so the box opens at the pointer.
const pointer = { x: 0, y: 0, isTouch: false };

const describePlace = (place: CodePlace): string => {
  if (place.line === null) return place.path;
  const lines =
    place.startLine === null ? `line ${place.line}` : `lines ${place.startLine}–${place.line}`;
  return `${place.path}, ${lines}${place.side === "old" ? " (before the change)" : ""}`;
};

// A renamed file's old side is read under its old name: the new one is not at the merge base.
const findOldPath = ({ files }: PullRequestView, path: string): string =>
  files.find((file) => file.path === path)?.oldPath ?? path;

// The picked lines as they read on their side of the diff, kept in the post's event.
const readSnippet = async (tab: Tab, place: CodePlace): Promise<string> => {
  const commit = place.side === "new" ? tab.shown.head : tab.shown.mergeBase;
  if (place.line === null || commit === null) return "";
  const path = place.side === "old" ? findOldPath(tab.shown, place.path) : place.path;
  const text = await readFileAt(tab, commit, path).catch(() => "");
  return text
    .split("\n")
    .slice((place.startLine ?? place.line) - 1, place.line)
    .join("\n");
};

// The post goes against the head the diff was drawn from, even after someone pushes.
const startThread = async (tab: Tab, place: CodePlace, body: string): Promise<Posted> =>
  postHostComment(`${pullRequestPath(tab.runId, tab.entry.repo)}/threads`, {
    ...place,
    commit: tab.shown.head,
    body,
    snippet: await readSnippet(tab, place),
  });

// The question keeps the head it was asked on and the code as it read then, so a later commit that
// changes those lines makes it outdated.
const askAgent = async (tab: Tab, place: CodePlace, body: string): Promise<Posted> => {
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
  return postYokComment(tab.runId, {
    place: { repo: tab.entry.repo },
    audience: "agent",
    kind: place.line === null ? "global" : "comment",
    text: body,
    anchor,
  });
};

const TEAM_ON_GITHUB = {
  placeholder: "Comment for teammates, posted on GitHub under your name",
  send: "Post on GitHub ⌘↵",
};

const commentOnCode = (tab: Tab, place: CodePlace): void =>
  openComposer({
    title: place.line === null ? `Comment on ${place.path.split("/").at(-1)}` : "Comment",
    quote: describePlace(place),
    at: { left: pointer.x, top: pointer.y },
    refusal: readAgentRefusal(),
    use: run === null ? null : describeMessageUse(run),
    team: TEAM_ON_GITHUB,
    post: (audience, text) => (audience === "agent" ? askAgent : startThread)(tab, place, text),
    sent: async (audience, id) => {
      if (audience === "agent") return showSentInPanel(audience, id);
      await loadThreads(tab.runId, tab.entry.repo);
      return showSentInPanel(audience, findThreadId(tab.entry.repo, id));
    },
    closed: clearPicked,
  });

const commentOnPullRequest = (tab: Tab, button: HTMLElement): void => {
  const { runId, entry } = tab;
  const { left, bottom } = button.getBoundingClientRect();
  openComposer({
    title: `Comment on #${entry.number} · ${entry.repo}`,
    quote: null,
    at: { left, top: bottom + 10 },
    refusal: readAgentRefusal(),
    use: run === null ? null : describeMessageUse(run),
    team: TEAM_ON_GITHUB,
    post: (audience, text) =>
      audience === "team"
        ? postHostComment(`${pullRequestPath(runId, entry.repo)}/comments`, { body: text })
        : postYokComment(runId, {
            place: { repo: entry.repo },
            audience,
            kind: "global",
            text,
          }),
    sent: async (audience, id) => {
      if (audience === "team") {
        await refreshPullRequestTab();
        await threadsRead;
      }
      return showSentInPanel(audience, id);
    },
    closed: clearPicked,
  });
};

// A drag can run upward, so the range's ends come in either order.
const readRange = (path: string, range: SelectedLineRange): CodePlace => {
  const first = Math.min(range.start, range.end);
  const line = Math.max(range.start, range.end);
  const side = SIDES[range.side ?? "additions"];
  return { path, side, startLine: first === line ? null : first, line };
};

type PickedLines = Readonly<{ path: string; range: SelectedLineRange | null }>;

// Marks the picked lines, which the + of @pierre/diffs then takes, or none for null. One range is
// picked at a time, so no other file keeps a mark.
const markPicked = (view: CodeView, picked: PickedLines | null): void => {
  for (const [name, { instance }] of view.files) {
    const range = name === picked?.path ? picked.range : null;
    instance.setSelectedLines(range, { notify: false });
  }
};

// The code on screen may have been drawn anew since a comment box opened over it.
export const clearPicked = (): void => {
  if (code !== null) markPicked(code, null);
};

const commentOnLines = (tab: Tab, path: string, range: SelectedLineRange | null): void => {
  if (range === null) return;
  commentOnCode(tab, readRange(path, range));
  // a box that was open took the mark with it as it closed
  markPicked(tab, { path, range });
};

type LineEnd = Readonly<{ line: number; side: "additions" | "deletions" }>;

const lineUnder = (event: PointerEvent, attribute: string): LineEnd | null => {
  const row = event
    .composedPath()
    .find(
      (node): node is HTMLElement => node instanceof HTMLElement && node.hasAttribute(attribute),
    );
  if (row === undefined) return null;
  const isOld =
    row.dataset.lineType === "change-deletion" || row.closest("code[data-deletions]") !== null;
  return { line: Number(row.getAttribute(attribute)), side: isOld ? "deletions" : "additions" };
};

// a hand that only presses still moves the pointer this many pixels
const PRESS_SLIP = 3;

// @pierre/diffs picks lines only from their numbers. Selecting the code's own text picks the lines
// it passes too, and leaves the text selected; a press with no drag picks none.
const followSelectedText = (tab: Tab, path: string, box: HTMLElement): void => {
  let from: (LineEnd & Readonly<{ x: number; y: number }>) | null = null;
  box.addEventListener("pointerdown", (event) => {
    const under = event.button === 0 ? lineUnder(event, "data-line") : null;
    from = under && { ...under, x: event.clientX, y: event.clientY };
  });
  box.addEventListener("pointerup", (event) => {
    const start = from;
    const end = lineUnder(event, "data-line") ?? lineUnder(event, "data-column-number");
    from = null;
    if (start === null || end === null) return;
    // words selected before the press are still selected here
    const isDrag = Math.hypot(event.clientX - start.x, event.clientY - start.y) > PRESS_SLIP;
    const hasWords = isDrag && String(getSelection()).trim() !== "";
    const range = { start: start.line, side: start.side, end: end.line, endSide: end.side };
    markPicked(tab, hasWords ? { path, range } : null);
  });
};

const commentOnFileButton = (tab: Tab, path: string): HTMLButtonElement => {
  const button = el("button", "button btn file-comment", "Comment on file");
  button.type = "button";
  button.dataset.key = "comment";
  button.onclick = () => commentOnCode(tab, { path, side: "new", startLine: null, line: null });
  return button;
};

// Capture phase: @pierre/diffs reports a selection from its own pointerup on document, which a
// bubbling listener would follow, opening the box where the press before was.
document.addEventListener(
  "pointerup",
  (event) => {
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.isTouch = event.pointerType === "touch";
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
  clearPicked();
});

// ---- the buttons over the code

const styleButtons = (view: CodeView): HTMLElement => {
  const group = el("div", "segmented");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Diff layout");
  for (const style of ["split", "unified"] as const) {
    const button = iconButton(style, style === "split" ? "Side by side" : "One column");
    button.dataset.style = style;
    button.setAttribute("aria-pressed", String(style === view.diffStyle));
    button.addEventListener("click", () => {
      view.diffStyle = style;
      save(SAVED.diffStyle, style);
      for (const other of group.querySelectorAll<HTMLElement>("[data-style]")) {
        other.setAttribute("aria-pressed", String(other.dataset.style === style));
      }
      for (const path of view.files.keys()) redraw(view, path);
    });
    group.append(button);
  }
  return group;
};

const foldAllButton = (view: CodeView): HTMLButtonElement => {
  const button = iconButton("fold", "Collapse all");
  button.classList.add("fold-all");
  button.addEventListener("click", () => {
    const open = view.closed.size === view.files.size;
    for (const path of view.files.keys()) setOpen(view, path, open);
  });
  return button;
};

const filesButton = (layout: HTMLElement): HTMLButtonElement => {
  const button = iconButton("files", "Hide files");
  button.setAttribute("aria-expanded", "true");
  button.addEventListener("click", () => {
    const hidden = layout.classList.toggle("no-files");
    button.setAttribute("aria-expanded", String(!hidden));
    setTip(button, `${hidden ? "Show" : "Hide"} files`);
  });
  return button;
};

// Reads everything again: the run's pull requests, each one's checks and comments, and the worktrees.
// A new head is stored before its threads are read, so a question whose code that head changed moves
// to Outdated.
const refreshButton = (): HTMLButtonElement => {
  const button = iconButton("refresh", "Refresh");
  button.addEventListener("click", () => void refreshPullRequestTab(true));
  return button;
};

const drawTools = (view: CodeView, layout: HTMLElement): void => {
  mounted?.tools.replaceChildren(
    el("div", "pr-code-only", styleButtons(view), foldAllButton(view), filesButton(layout)),
    refreshButton(),
  );
};

// The list of files on the left and the code on the right, with an edge between them to drag. A
// double-click puts back the width it starts with.
const drawLayout = (files: HTMLElement, body: HTMLElement): HTMLElement => {
  const grip = el("hr", "pr-grip");
  grip.setAttribute("aria-orientation", "vertical");
  grip.setAttribute("aria-label", "Resize the list of files");
  grip.title = "Drag to resize · double-click to reset";
  const layout = el("div", "pr-layout", files, body, grip);
  const saved = Number(readSaved(SAVED.filesWidth));
  if (saved > 0) layout.style.setProperty("--files-w", `${saved}px`);
  grip.addEventListener("pointerdown", (event) => grip.setPointerCapture(event.pointerId));
  grip.addEventListener("pointermove", (event) => {
    if (!grip.hasPointerCapture(event.pointerId)) return;
    const box = layout.getBoundingClientRect();
    const width = Math.round(Math.min(Math.max(event.clientX - box.left, 180), box.width * 0.45));
    layout.style.setProperty("--files-w", `${width}px`);
    save(SAVED.filesWidth, String(width));
  });
  grip.addEventListener("dblclick", () => {
    layout.style.removeProperty("--files-w");
    save(SAVED.filesWidth, null);
  });
  return layout;
};

// ---- the cards

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

const readFacts = (url: string): Facts => facts.get(url) ?? UNREAD;

const noteFacts = (url: string, read: Partial<Facts>): void => {
  facts.set(url, { ...readFacts(url), ...read });
  drawStrip();
};

const readShown = (url: string): PullRequestView | null => {
  const { view } = readFacts(url);
  return view === null || "error" in view ? null : view;
};

// The pull request with the state read last. A merge the tab has seen stands over an older read.
const withLatestState = (pr: PullRequestView["pr"], url: string): PullRequestView["pr"] => {
  const status = pulls.find(url);
  if (status === undefined || pr.state !== "open") return pr;
  return { ...pr, state: status.state, draft: status.draft };
};

const markMerge = (pr: PullRequestView["pr"]): HTMLElement => {
  const [state, text] = MERGE_MARKS[pr.state === "open" && pr.draft ? "draft" : pr.state];
  const mark = statusMark(state, text);
  mark.classList.add("pr-state");
  return mark;
};

// Reads "yok/gift-cards into main · 3 commits · 9 files, +412 −38".
const describeCode = (
  branch: string,
  base: string,
  held: Readonly<{ commits: readonly Commit[]; files: readonly PullRequestFile[] }> | null,
): HTMLElement => {
  const counts =
    held === null
      ? ""
      : ` · ${plural(held.commits.length, "commit")} · ${plural(held.files.length, "file")}, +${sumLines(held.files, "additions")} −${sumLines(held.files, "deletions")}`;
  return el("span", "pr-branch", el("code", "", branch), " into ", el("code", "", base), counts);
};

const markChecks = (reading: Reading): HTMLElement => {
  if (reading === null) return statusMark("none", "Reading CI checks…");
  if (typeof reading === "string") {
    return statusMark("none", `CI checks could not be read: ${reading}`);
  }
  const { state, text } = describeChecks(reading);
  return statusMark(state, text);
};

// The lines of a card under its name.
const pullRequestLines = ({ url, branch, base }: PullRequestEntry): readonly HTMLElement[] => {
  const { view, checks } = readFacts(url);
  if (view === null) {
    return [el("span", "", "Reading the pull request…"), describeCode(branch, base, null)];
  }
  if ("error" in view) {
    return [
      el("span", "pr-card-error", `This pull request could not be read: ${view.error}`),
      describeCode(branch, base, null),
    ];
  }
  const { checkout } = view;
  const pr = withLatestState(view.pr, url);
  // Checks of a merged or closed pull request are never shown, so they are not read.
  const running = pr.state === "open" ? [markChecks(checks)] : [];
  for (const mark of running) mark.classList.add("pr-checks-sum");
  return [
    el("span", "", pr.title),
    describeCode(pr.branch, pr.base, checkout ? view : null),
    el("span", "pr-facts", ...running, markMerge(pr)),
  ];
};

const cardLines = (card: RepoCard): readonly HTMLElement[] => {
  if (card.kind === "pull-request") return pullRequestLines(card.entry);
  if (card.kind === "link") return [el("span", "", "This pull request is on Bitbucket.")];
  const { branch, base, gone, error } = card.changes;
  const unread = error === null ? "No pull request yet" : `Its changes could not be read: ${error}`;
  return [
    el("span", error === null ? "" : "pr-card-error", gone ? "Its worktree is gone" : unread),
    describeCode(branch, base, gone ? null : card.changes),
  ];
};

const cardNumber = (card: RepoCard): readonly HTMLElement[] => {
  if (card.kind === "changes") return [];
  const { number } = card.kind === "link" ? card.link : card.entry;
  return [el("code", "", `#${number}`)];
};

const pullRequestCard = (card: RepoCard): HTMLButtonElement => {
  const isShown = card.repo === picked;
  const name = el(
    "span",
    "pr-card-name",
    lineIcon("pull"),
    el("strong", "", card.repo),
    ...cardNumber(card),
  );
  const button = el("button", "pr-card", name, ...cardLines(card));
  button.type = "button";
  button.dataset.key = card.repo;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(isShown));
  button.onclick = () => {
    if (card.repo !== picked) void takeStep(() => showRepo(card.repo));
  };
  return button;
};

const describeStrip = (): readonly HTMLElement[] => {
  const pulls = cards.flatMap((card) => (card.kind === "pull-request" ? [card.entry] : []));
  const isStale = changesError !== null && cards.some((card) => card.kind === "changes");
  const stale = isStale
    ? [el("span", "pr-card-error", `The code could not be read again: ${changesError}`)]
    : [];
  if (pulls.length === 0) {
    const [title, note] = cards.some((card) => card.kind === "link")
      ? ["Pull requests", "yok shows the code and checks of GitHub pull requests only."]
      : cards.every((card) => card.kind === "changes" && card.changes.gone)
        ? ["Code", "No pull request was opened."]
        : ["Code so far", "No pull request yet. This follows the code as it changes."];
    return [el("h2", "", title), el("span", "hint", note), ...stale];
  }
  const merged = pulls.filter(({ url }) => readShown(url)?.pr.state === "merged").length;
  return [
    el("h2", "", plural(pulls.length, "pull request")),
    el("span", "", `${merged} of ${pulls.length} merged`),
    ...stale,
  ];
};

const drawStrip = (): void => {
  if (mounted === null) return;
  replaceIfChanged(mounted.title, describeStrip());
  mounted.cardList.classList.toggle("several", cards.length > 1);
  redrawButtons(mounted.cardList, cards.map(pullRequestCard));
};

// ---- the header: the tabs, checks and merging

const MERGE_MARKS = {
  open: ["none", "Not merged"],
  draft: ["none", "Draft"],
  merged: ["done", "Merged"],
  closed: ["cancelled", "Closed"],
} as const;
const CHECK_MARKS = {
  failed: ["failed", "Failed"],
  pending: ["running", "Running"],
  passed: ["done", "Passed"],
  skipped: ["none", "Skipped"],
} as const satisfies Record<PRCheck["state"], readonly [RunState | "none", string]>;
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

// The mark says the state, so only a check that did not pass writes it out too.
const checkItem = (check: PRCheck): HTMLElement => {
  const [state, word] = CHECK_MARKS[check.state];
  const name =
    check.url === null
      ? el("span", "", check.name)
      : Object.assign(el("a", "", check.name), {
          href: check.url,
          target: "_blank",
          rel: "noreferrer",
        });
  const item = el(
    "li",
    "pr-check",
    statusMark(state, ""),
    name,
    el("span", check.state === "passed" ? "visually-hidden" : "word", ` ${word}`),
    ...(check.tookMs === null ? [] : [el("span", "word", formatDuration(check.tookMs))]),
  );
  item.dataset.state = check.state;
  return item;
};

// Checks load on their own, after the tab draws, so a slow CI host never holds the tab or its merge
// button. They come with where the pull request stands; asked for alone, they say why they cannot be read.
const readChecks = async (
  runId: string,
  { repo, url }: PullRequestEntry,
): Promise<readonly PRCheck[] | string> => {
  const status = await pulls.read({ repo, url });
  if (status !== null) return status.checks;
  try {
    const res = await fetchSignedIn(`${pullRequestPath(runId, repo)}/checks`);
    if (!res.ok) return await res.text();
    return ((await res.json()) as { checks: readonly PRCheck[] }).checks;
  } catch (error) {
    return String(error);
  }
};

// The box above the files with every check of the pull request on screen.
const drawChecks = (number: number, reading: Reading): readonly HTMLElement[] => [
  el("h3", "", `Checks on #${number}`),
  Array.isArray(reading) && reading.length > 0
    ? el("ul", "", ...reading.map(checkItem))
    : markChecks(reading),
];

const savedMethod = (): MergeMethod => {
  const saved = readSaved(SAVED.mergeMethod);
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

const tell = (tab: Tab, text: string, refusal: Refusal | null = null): void => {
  tab.refusal = refusal;
  tab.error.textContent = text;
};

// merge is what GitHub says after the refusal.
const tellRefusal = (tab: Tab, failed: string, merge: PRStatus["merge"]): void => {
  const mayConflict = GH_PREFIX.test(failed) && !MOVED_HEAD.test(failed);
  if (mayConflict && merge === "conflicts") {
    tell(tab, `Not merged. This now conflicts with ${tab.shown.pr.base}.`, { kind: "conflict" });
    return;
  }
  const isUndecided = mayConflict && merge === "unknown";
  tell(tab, refusalText(failed), isUndecided ? { kind: "undecided", failed } : null);
};

const updateRefusal = (tab: Tab, merge: PRStatus["merge"]): void => {
  const { refusal } = tab;
  if (refusal === null) return;
  if (refusal.kind === "undecided") tellRefusal(tab, refusal.failed, merge);
  else if (merge !== "conflicts") tell(tab, "");
};

// The split button reads the method and the checks each time it is drawn or tuned, so it can
// stand from the first paint and change in place when the checks arrive.
const tuneMerge = (split: HTMLElement, { number, url }: PullRequestEntry): void => {
  const reading = readFacts(url).checks;
  const states = Array.isArray(reading) ? reading.map((check) => check.state) : null;
  const failing = states?.includes("failed") === true;
  const settled = states !== null && !states.includes("pending");
  const unfailed = settled ? "primary" : "quiet";
  const tone = failing ? "danger" : unfailed;
  const main = split.querySelector<HTMLElement>(".pr-merge-main");
  const arrow = split.querySelector<HTMLElement>(".pr-merge-arrow");
  if (main === null || arrow === null) return;
  main.className = `button pr-merge-main ${tone}`;
  arrow.className = `button pr-merge-arrow ${tone}`;
  if (main.hasAttribute("aria-busy")) return;
  main.textContent = `${failing ? "Merge anyway" : chosenMerge().label} #${number}`;
};

const chosenMerge = (): MergeChoice =>
  MERGES.find((merge) => merge.method === savedMethod()) ?? SQUASH;

type Confirm = Readonly<{ label: string; title: string; go: HTMLButtonElement }>;

const drawConfirm = ({ label, title, go }: Confirm, ...hint: readonly HTMLElement[]) => {
  const cancel = el("button", "button btn", "Cancel");
  cancel.type = "button";
  cancel.onclick = () => closePops();
  const box = el(
    "div",
    `${POP} pr-confirm`,
    el("div", "title", title),
    ...hint,
    el("div", "row", cancel, go),
  );
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", label);
  return box;
};

const goButton = (label: string): HTMLButtonElement => {
  const go = el("button", "button btn primary", label);
  go.type = "button";
  return go;
};

const ASK_AGAIN_MS = 2_000;
const ASK_FOR_MS = 20_000;

// The box that confirms a merge, while it is open: it hears each state of its pull request.
let openMerge: Readonly<{ url: string; show: (status: PRStatus) => void }> | null = null;

// Asks GitHub whether the merge can go out, until it knows, the time is up or the box is closed.
const drawMergeConfirm = (tab: Tab, wrap: HTMLElement): HTMLElement => {
  const { entry, shown } = tab;
  const { number, base } = shown.pr;
  const choice = chosenMerge();
  const go = goButton(choice.label);
  go.onclick = () => void sendMerge(tab, wrap, go);
  const hint = el("p", "hint");
  hint.setAttribute("role", "status");
  const box = drawConfirm(
    { label: "Confirm merge", title: `Merge #${number} into ${base}?`, go },
    hint,
  );
  let status: PRStatus | null = null;
  let isLate = false;
  const draw = (): void => {
    // the merge is out
    if (go.hasAttribute("aria-busy")) return;
    const answer = answerMerge(status, { base, isLate });
    hint.textContent =
      answer.kind === "ready"
        ? `${choice.hint(base)} It goes out under your GitHub name.`
        : answer.text;
    go.hidden = answer.kind === "held";
    go.disabled = answer.kind === "checking";
  };
  const ask = async (): Promise<void> => {
    do {
      await pulls.read(entry);
      if (status !== null && status.merge !== "unknown") return;
      await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    } while (box.isConnected && !isLate);
  };
  openMerge = {
    url: entry.url,
    show: (found) => {
      if (!box.isConnected) return;
      if (found.state !== "open" || found.draft) return closePops();
      status = found;
      draw();
    },
  };
  setTimeout(() => {
    isLate = true;
    draw();
  }, ASK_FOR_MS);
  draw();
  void ask();
  return box;
};

// Merging goes out as the signed-in person, only while GitHub's head is still the one shown.
const sendMerge = async (tab: Tab, wrap: HTMLElement, go: HTMLButtonElement): Promise<void> => {
  const { runId, entry, shown } = tab;
  const main = wrap.querySelector<HTMLButtonElement>(".pr-merge-main");
  const arrow = wrap.querySelector<HTMLButtonElement>(".pr-merge-arrow");
  // the confirm box closes on Escape, so the split button itself shows the merge is out
  const setBusy = (label: string | null): void => {
    if (main !== null) markBusy(main, label);
    if (arrow !== null) arrow.disabled = label !== null;
  };
  markBusy(go, "Merging…");
  setBusy("Merging…");
  const { method } = chosenMerge();
  const path = `${pullRequestPath(runId, entry.repo)}/merge`;
  const failed = await sendPost(path, { method, head: shown.head });
  const status = failed === null ? null : await pulls.read(entry);
  setBusy(null);
  if (go.isConnected) closePops();
  if (failed !== null) {
    // the person may have opened another pull request while the merge was out
    const drawn = findDrawn(entry.url);
    if (drawn === null) return;
    tellRefusal(drawn, failed, status?.merge ?? "unknown");
    drawMerge(drawn);
    return;
  }
  document.dispatchEvent(new Event("yok:merged"));
  // The person may have picked another pull request while the merge was out, so only the card is new.
  if (picked !== entry.repo) return readCard(runId, entry);
  await showRepo(entry.repo, true);
};

const drawMergeButton = (tab: Tab, wrap: HTMLElement): HTMLElement => {
  const { base } = tab.shown.pr;
  const main = el("button", "button pr-merge-main", "");
  main.type = "button";
  main.setAttribute("aria-expanded", "false");
  const arrow = el("button", "button pr-merge-arrow", lineIcon("arrow"));
  arrow.type = "button";
  arrow.setAttribute("aria-label", "Choose how to merge");
  arrow.setAttribute("aria-expanded", "false");
  const split = el("div", "pr-split", main, arrow);
  tuneMerge(split, tab.entry);
  main.onclick = () => togglePop(wrap, main, () => drawMergeConfirm(tab, wrap));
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
          save(SAVED.mergeMethod, merge.method);
          tuneMerge(split, tab.entry);
          closePops();
        };
        return item;
      });
      return el("div", `${POP} pr-methods`, ...items);
    });
  return split;
};

const noteOutcome = (tone: string, text: string): HTMLElement => {
  const span = el("span", "pr-outcome", text);
  span.dataset.tone = tone;
  return span;
};

// What stands in the merge button's place once there is nothing to press.
const mergeOutcome = ({ shown, entry, queued }: Tab): HTMLElement | null => {
  const pr = withLatestState(shown.pr, entry.url);
  if (pr.state === "merged") return noteOutcome("merged", `Merged into ${pr.base}`);
  if (pr.state === "closed") return noteOutcome("muted", "Closed without merging");
  // GitHub keeps a closed draft a draft, so Draft is shown only while the pull request is open
  if (pr.draft) return noteOutcome("muted", "Mark it ready on GitHub to merge");
  // Under a merge queue gh only queues the pull request, so it is still open once redrawn.
  if (queued) {
    return noteOutcome("pending", "Queued. GitHub merges it when the queue's checks pass");
  }
  return null;
};

// The run that resolves each pull request's conflicts, by the pull request's address: null for none,
// and no entry until the runs are read once.
const fixes = new Map<string, Pick<RunSummary, "id" | "name"> | null>();
const startingFixes = new Set<string>();

const findDrawn = (url: string): Tab | null => (current?.entry.url === url ? current : null);

const listGoingRuns = async (): Promise<readonly RunSummary[] | null> => {
  try {
    const query = `status=${GOING_STATUSES.join(",")}&all=true`;
    const res = await fetchSignedIn(`/api/runs?${query}`);
    return res.ok ? ((await res.json()) as { runs: readonly RunSummary[] }).runs : null;
  } catch {
    return null;
  }
};

const readFix = async (url: string): Promise<void> => {
  const runs = await listGoingRuns();
  if (runs === null) return;
  fixes.set(url, findGoingFix(runs, url) ?? null);
  const tab = findDrawn(url);
  if (tab === null) return;
  if (tab.refusal?.kind === "start" && fixes.get(url) != null) tell(tab, "");
  drawMerge(tab);
};

// Started as Home starts a run, so it pushes as the signed-in person.
const startFix = async (tab: Tab, project: string): Promise<void> => {
  const { url } = tab.entry;
  closePops();
  tell(tab, "");
  startingFixes.add(url);
  drawMerge(tab);
  const res = await fetchSignedIn("/api/runs", {
    method: "POST",
    headers: { "content-type": "application/json", "x-yok-source": "web" },
    body: JSON.stringify(conflictFix({ project, pr: url })),
  }).catch(() => null);
  type Started = Readonly<{ run: Pick<RunSummary, "id" | "name">; note?: string }>;
  const started = res?.ok ? ((await res.json().catch(() => null)) as Started | null) : null;
  let said = "";
  let refusal: Refusal | null = null;
  if (started !== null) {
    fixes.set(url, started.run);
    if (started.note !== undefined) said = `Run started. ${started.note}.`;
  } else {
    // someone else's run may be the reason, or this one started and its answer broke off: then its
    // link says so
    await readFix(url);
    if (fixes.get(url) == null) {
      said = await readRefusal(res?.ok ? null : res);
      refusal = { kind: "start" };
    }
  }
  startingFixes.delete(url);
  const drawn = findDrawn(url);
  if (drawn === null) return;
  tell(drawn, said, refusal);
  drawMerge(drawn);
};

const drawFixButton = (tab: Tab, wrap: HTMLElement, project: string): HTMLElement => {
  const isStarting = startingFixes.has(tab.entry.url);
  const button = el("button", "button btn", isStarting ? "Starting…" : "Resolve conflicts");
  button.type = "button";
  button.disabled = isStarting;
  button.onclick = () =>
    togglePop(wrap, button, () => {
      const go = goButton("Start run");
      go.onclick = () => void startFix(tab, project);
      const title = `Start a run to resolve the conflicts with ${tab.shown.pr.base}?`;
      const box = drawConfirm({ label: "Confirm run", title, go });
      box.classList.add("pr-start");
      return box;
    });
  return button;
};

// What a person can do about the conflicts: nothing while an agent works on the branch.
const drawConflictWay = (tab: Tab, wrap: HTMLElement): readonly HTMLElement[] => {
  if (GOING_STATUSES.some((going) => going === run?.status)) {
    return [noteOutcome("muted", "This run is still working")];
  }
  const fix = fixes.get(tab.entry.url);
  // the page's own run may be a fix that has ended since the runs were read
  if (fix != null && fix.id !== run?.id) {
    const link = el("a", "link", `${fix.name ?? fix.id} is resolving them`);
    link.href = `/runs/${encodeURIComponent(fix.id)}`;
    return [link];
  }
  return run === null || fix === undefined ? [] : [drawFixButton(tab, wrap, run.project)];
};

const drawConflict = (tab: Tab, wrap: HTMLElement): HTMLElement | null => {
  if (pulls.find(tab.entry.url)?.merge !== "conflicts") return null;
  const said = noteOutcome("failed", describeConflict(tab.shown.pr.base));
  return el("div", "pr-conflict", said, ...drawConflictWay(tab, wrap));
};

// The merge button's place. The box of a merge being confirmed stays open as the place changes,
// since it says the same; a menu or box of what is no longer offered goes.
const drawMerge = (tab: Tab): void => {
  const wrap = tab.root.querySelector<HTMLElement>(".pr-merge");
  if (wrap === null) return;
  const shown = wrap.querySelector<HTMLElement>(":scope > :not(.pr-pop)");
  const instead = mergeOutcome(tab) ?? drawConflict(tab, wrap);
  if (instead === null && shown?.classList.contains("pr-split")) {
    tuneMerge(shown, tab.entry);
    return;
  }
  const place = instead ?? drawMergeButton(tab, wrap);
  // by its words: the button of an open box is marked, and drawing it again would close the box
  if (shown?.textContent === place.textContent) return;
  shown?.remove();
  wrap.prepend(place);
  wrap.querySelector(":scope > :is(.pr-methods, .pr-start)")?.remove();
};

const commentButton = (tab: Tab): HTMLButtonElement => {
  const button = el("button", "button", "Comment on pull request");
  button.type = "button";
  button.id = "prCommentBtn";
  button.onclick = () => commentOnPullRequest(tab, button);
  return button;
};

// ---- the tabs

const showTab = (root: HTMLElement, which: CodePart): void => {
  root.dataset.tab = which;
  save(SAVED.prTab, which);
  for (const button of root.querySelectorAll<HTMLElement>(".pr-tabs [data-tab]")) {
    button.setAttribute("aria-selected", String(button.dataset.tab === which));
  }
};

const readTab = (root: HTMLElement): CodePart => {
  const { tab } = root.dataset;
  return tab === "code" || tab === "commits" ? tab : "description";
};
const savedTab = (): CodePart => {
  const saved = readSaved(SAVED.prTab);
  return saved === "code" || saved === "commits" ? saved : "description";
};

const PART_NAMES = { description: "Description", code: "Code", commits: "Commits" } as const;
type PartTab = Readonly<{ part: CodePart; count?: string }>;

const drawTabs = (root: HTMLElement, label: string, parts: readonly PartTab[]): HTMLElement => {
  const buttons = parts.map(({ part, count }) => {
    const counted = count === undefined ? [] : [" ", el("span", "pr-counts", count)];
    const button = el("button", "pr-tab", PART_NAMES[part], ...counted);
    button.type = "button";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(readTab(root) === part));
    button.dataset.tab = part;
    button.dataset.key = part;
    button.onclick = () =>
      takeStep(() => {
        showTab(root, part);
        // the parts share one pane, and a list is read from its top
        if (part === "commits") findBody(root)?.scrollTo(0, 0);
      });
    return button;
  });
  const list = el("div", "pr-tabs", ...buttons);
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", label);
  return list;
};

// The picked pull request's tabs, with what a person does to the whole of it on the right.
const drawBar = (tab: Tab): readonly HTMLElement[] => {
  const merge = popWrap();
  merge.classList.add("pr-merge");
  const { root, entry, shown } = tab;
  const tabs = drawTabs(root, `${entry.repo} #${entry.number}`, [
    { part: "description" },
    { part: "code", count: plural(shown.files.length, "file") },
    { part: "commits", ...(shown.checkout ? { count: String(shown.commits.length) } : {}) },
  ]);
  return [el("div", "pr-bar", tabs, el("div", "pr-actions", merge)), tab.error];
};

// ---- the commits

// The commits of REPO's branch. pr is its pull request's address: only what GitHub has gets a link.
type CommitList = Readonly<{
  repo: string;
  commits: readonly Commit[];
  uncommitted: number;
  pr: string | null;
}>;

// A repository's newest commits, the page of them the reader is on and which ones they opened, by
// repo. Kept apart from what is drawn: a redraw that changes nothing leaves the old rows and buttons
// there, and a press on them still draws the newest list.
type CommitsPlace = { list: CommitList; page: number; readonly open: Set<string> };
const commitsPlaces = new Map<string, CommitsPlace>();

const keepCommits = (list: CommitList): CommitsPlace => {
  const place = commitsPlaces.get(list.repo) ?? { list, page: 1, open: new Set<string>() };
  place.list = list;
  commitsPlaces.set(list.repo, place);
  return place;
};

const describeAge = (at: string): string => formatAgo(Date.now() - Date.parse(at));

const commitTitle = ({ sha, title }: Commit, isOpen: boolean | null): readonly HTMLElement[] => {
  if (isOpen === null) return [el("span", "commit-title", title)];
  const button = el("button", "commit-title", title);
  button.type = "button";
  button.dataset.key = sha;
  button.setAttribute("aria-expanded", String(isOpen));
  const arrow = el("span", "commit-arrow", isOpen ? "▾" : "▸");
  arrow.setAttribute("aria-hidden", "true");
  return [arrow, button];
};

const commitMessage = ({ sha, message }: Commit, pr: string | null): HTMLElement => {
  const said = el("div", "commit-message", message);
  if (pr === null) return said;
  const link = el("a", "link", "Open on GitHub ↗");
  const href = pr.replace(/\/pull\/\d+$/, `/commit/${sha}`);
  said.append(Object.assign(link, { href, target: "_blank", rel: "noreferrer" }));
  return said;
};

const commitRow = (
  commit: Commit,
  { open }: CommitsPlace,
  { pr, toggle }: Readonly<{ pr: string | null; toggle: () => void }>,
): HTMLLIElement => {
  const { sha, author, at, message } = commit;
  const isOpen = message === "" ? null : open.has(sha);
  const age = el("span", "commit-age", describeAge(at));
  age.dataset.at = at;
  age.title = formatFullMoment(new Date(at));
  const copy = createCopyButton(sha, "commit id");
  copy.dataset.key = `copy ${sha}`;
  const row = el(
    "li",
    "commit",
    ...commitTitle(commit, isOpen),
    el("div", "commit-by", `${author} · `, age),
    el("div", "commit-id", el("code", "", sha.slice(0, 8)), copy),
    ...(isOpen === true ? [commitMessage(commit, pr)] : []),
  );
  row.dataset.sha = sha;
  if (isOpen === null) return row;
  row.classList.add("can-open");
  // a press anywhere on the row; its message, link and copy button keep their own, and so does a
  // drag that selects the row's text
  row.addEventListener("click", ({ target }) => {
    if (!(target instanceof Element) || target.closest(".commit-message, .copy") !== null) return;
    const selection = getSelection();
    const isDragged = selection?.isCollapsed === false && selection.containsNode(row, true);
    if (isDragged && target.closest(".commit-title") === null) return;
    if (!open.delete(sha)) open.add(sha);
    toggle();
  });
  return row;
};

const drawCommits = (pane: HTMLElement, list: CommitList): void => {
  const { commits, uncommitted, pr } = list;
  const place = keepCommits(list);
  const shown = cutPage(commits.length, place.page);
  place.page = shown.page;
  const again = (): void => drawCommits(pane, place.list);
  const pager = createPager("Pages of commits", (by) => {
    place.page += by;
    again();
    // the pane goes back to its top, or the page to where the tabs still show
    pane.closest(".pr-body")?.scrollTo(0, 0);
    pane.closest(".pr-detail")?.querySelector(".pr-bar")?.scrollIntoView({ block: "nearest" });
  });
  updatePager(pager, shown);
  const loose = `${plural(uncommitted, "changed file")} ${uncommitted === 1 ? "is" : "are"} not committed yet`;
  const head = el("li", "commits-head", el("span", "", "Commit"), el("span", "", "Id"));
  // each row says these itself
  head.setAttribute("aria-hidden", "true");
  const rows = commits
    .slice(shown.start, shown.end)
    .map((commit) => commitRow(commit, place, { pr, toggle: again }));
  redrawButtons(pane, [
    ...(uncommitted === 0 ? [] : [el("p", "uncommitted", loose)]),
    commits.length === 0
      ? el("p", "empty", "No commits yet")
      : el("div", "table", el("ul", "", head, ...rows)),
    pager,
  ]);
};

// Draws the list after a live update. New commits come in on top, so the row under the header is
// brought back to where it was; a reader still at the top of the list sees the new ones.
const updateCommits = (pane: HTMLElement, list: CommitList): void => {
  const topOf = (row: Element | null | undefined): number => row?.getBoundingClientRect().top ?? 0;
  const edge = pane.querySelector(".commits-head")?.getBoundingClientRect().bottom ?? 0;
  const rows = [...pane.querySelectorAll<HTMLElement>(".commit")];
  const reading = rows.find((row) => row.getBoundingClientRect().bottom > edge);
  const before = topOf(reading);
  drawCommits(pane, list);
  if (reading === undefined || (reading === rows[0] && before >= edge)) return;
  const now = pane.querySelector(`[data-sha="${reading.dataset.sha}"]`);
  if (now !== null) scrollCode(pane, topOf(now) - before);
};

// a list left open goes on counting
setInterval(() => {
  for (const age of document.querySelectorAll<HTMLElement>(".commit-age")) {
    const words = describeAge(age.dataset.at ?? "");
    if (age.textContent !== words) age.textContent = words;
  }
}, 60_000);

// ---- the tab

const drawBody = ({ descriptionHtml, pr }: PullRequestView): readonly HTMLElement[] => {
  const about = el(
    "p",
    "pr-about",
    `by ${pr.author ?? "ghost"} · `,
    Object.assign(el("a", "link", `#${pr.number} on GitHub`), {
      href: pr.url,
      target: "_blank",
      rel: "noreferrer",
    }),
  );
  const body = el("div", "doc pr-desc-body");
  body.append(
    descriptionHtml === "" ? el("p", "hint", "No description.") : drawMarkdown(descriptionHtml),
  );
  return [about, body];
};

const newCodeView = (
  root: HTMLElement,
  { annotate, urlAt }: Pick<CodeView, "annotate" | "urlAt">,
): CodeView => ({
  root,
  files: new Map(),
  virtualizer: new Virtualizer(),
  closed: new Set(),
  previewed: new Set(),
  chosen: new Set(),
  foldedFolders: new Set(),
  annotate,
  urlAt,
  openPath: null,
  diffStyle: readDiffStyle(),
});

const drawPullRequest = (
  { root, runId, detail }: Mounted,
  entry: PullRequestEntry,
  shown: PullRequestView,
  queued: boolean,
): Tab => {
  cleanUp();
  const hasDiff = shown.checkout && shown.mergeBase !== null;
  const threads = createThreadsView({
    runId,
    repo: entry.repo,
    head: shown.head,
    hasDiff,
    showLine: (path, at, shown) => showLine(tab, path, at, shown),
    ask: async (place, text) => {
      const posted = await askAgent(tab, place, text);
      if (!posted.ok) return posted.error;
      showSentInPanel("agent", posted.id);
      return null;
    },
    showCode: () => showTab(root, "code"),
  });
  const view = newCodeView(root, {
    annotate: (path) => annotateLines(threads, path),
    urlAt: (path, side) =>
      side === "new"
        ? committedFileUrl({ runId, entry }, shown.head, path)
        : committedFileUrl({ runId, entry }, shown.mergeBase ?? "", findOldPath(shown, path)),
  });
  const tab: Tab = Object.assign(view, {
    runId,
    entry,
    shown,
    threads,
    queued,
    hadConflicts: pulls.find(entry.url)?.merge === "conflicts",
    error: errorLine(),
    refusal: null,
  });
  current = tab;
  code = tab;
  const diffs = el("div", "pr-diffs");
  const description = el("div", "pr-desc-pane", ...drawBody(shown), commentButton(tab));
  const files = el("nav", "pr-files", ...drawFiles(tab, shown.files));
  files.setAttribute("aria-label", "Files changed");
  const commits = el("section", "pr-commits");
  const layout = drawLayout(files, el("div", "pr-body", description, diffs, commits));
  const checks = shown.pr.state === "open" ? [el("section", "pr-checks")] : [];
  detail.replaceChildren(...drawBar(tab), ...checks, layout);
  drawPicked(tab);
  drawTools(tab, layout);
  showTab(root, savedTab());
  if (!hasDiff || shown.mergeBase === null) {
    const gone = `The checkout of ${entry.repo} is gone, so its`;
    diffs.append(el("p", "empty", `${gone} changes cannot be shown.`));
    commits.append(el("p", "empty", `${gone} commits cannot be shown.`));
    return tab;
  }
  drawCommits(commits, {
    repo: entry.repo,
    commits: shown.commits,
    uncommitted: 0,
    pr: entry.url,
  });
  followScroll(tab, diffs);
  for (const file of inListOrder(splitPatch(shown.patch), shown.files)) {
    drawPullRequestFile(tab, shown.mergeBase, file, diffs);
  }
  return tab;
};

// The parts of the picked pull request that wait on its checks and on where it stands.
const drawPicked = (tab: Tab): void => {
  const { root, entry } = tab;
  const checks = root.querySelector<HTMLElement>(".pr-checks");
  if (checks !== null) {
    replaceIfChanged(checks, drawChecks(entry.number, readFacts(entry.url).checks));
  }
  drawMerge(tab);
};

// viewer.html calls this with the address of a pull request whose state it has just read.
export const showPullState = (url: string): void => {
  const status = pulls.find(url);
  if (status === undefined) return;
  noteFacts(url, { checks: status.checks });
  if (openMerge?.url === url) openMerge.show(status);
  const tab = findDrawn(url);
  if (tab === null) return;
  const hasConflicts = status.merge === "conflicts";
  if (hasConflicts) {
    tab.queued = false;
    tab.hadConflicts = true;
  }
  drawPicked(tab);
  updateRefusal(tab, status.merge);
  if (hasConflicts && !startingFixes.has(url)) void readFix(url);
  if (!hasConflicts && tab.hadConflicts) void followHead(tab);
};

// A pull request's page as the server reads it, or why it could not be read.
const readView = async (
  runId: string,
  repo: string,
): Promise<PullRequestView | Readonly<{ error: string }>> => {
  const res = await fetchSignedIn(pullRequestPath(runId, repo)).catch(() => null);
  if (res === null) return { error: "the yok server did not answer" };
  return res.ok ? ((await res.json()) as PullRequestView) : { error: await res.text() };
};

const showPullRequest = async (
  page: Mounted,
  entry: PullRequestEntry,
  queued: boolean,
): Promise<void> => {
  const load = ++loads;
  noteFacts(entry.url, { checks: null });
  showNote(page, `Reading pull request #${entry.number}…`);
  const view = await readView(page.runId, entry.repo);
  await refreshQuestions();
  if (load !== loads) return;
  noteFacts(entry.url, { view });
  if ("error" in view) return showNote(page, view.error);
  showView(page, entry, view, queued);
};

const showView = (
  page: Mounted,
  entry: PullRequestEntry,
  view: PullRequestView,
  queued: boolean,
): void => {
  const tab = drawPullRequest(page, entry, view, queued);
  // Checks load on their own, so a slow CI host never holds the tab or its merge button.
  if (view.pr.state === "open") {
    void readChecks(page.runId, entry).then((checks) => {
      noteFacts(entry.url, { checks });
      if (current === tab) drawPicked(tab);
    });
  }
  threadsRead = loadThreads(page.runId, entry.repo);
};

// A push is what resolves most conflicts, and a merge goes out only at the head on screen: it would
// be refused until the person pressed Refresh. A failed read is made again with the next state.
const followHead = async (tab: Tab): Promise<void> => {
  const { entry, runId, root } = tab;
  const load = loads;
  const view = await readView(runId, entry.repo);
  await refreshQuestions();
  if (mounted === null || load !== loads || current !== tab || "error" in view) return;
  tab.hadConflicts = false;
  if (view.head === tab.shown.head) return;
  noteFacts(entry.url, { view });
  const place = readCodeScroll();
  save(SAVED.prTab, readTab(root));
  showView(mounted, entry, view, tab.queued);
  if (place !== null) showCodeScroll(place);
};

// A pull request that is not on screen is read once, for its card alone.
const readCard = async (runId: string, entry: PullRequestEntry): Promise<void> => {
  const { repo, url } = entry;
  const view = await readView(runId, repo);
  noteFacts(url, { view });
  if ("error" in view) return;
  void loadThreads(runId, repo);
  if (view.pr.state === "open") noteFacts(url, { checks: await readChecks(runId, entry) });
};

// ---- a worktree's changes, until its pull request exists

// Draws only the files whose part of the patch changed, so the open file, the folded files and the
// scroll place stay.
const updateFiles = (
  view: CodeView,
  { patch, files: listed }: Pick<RepoChanges, "patch" | "files">,
  diffs: HTMLElement,
): void => {
  const files = inListOrder(splitPatch(patch), listed);
  const kept = new Set(files.map(({ fileDiff }) => fileDiff.name));
  const pictures = (): string => {
    const shown = [...view.files.values()].filter(({ kind }) => kind === "image");
    return shown.map(({ text }) => text).join("");
  };
  const before = pictures();
  for (const [path, { instance, box }] of view.files) {
    if (kept.has(path)) continue;
    instance.cleanUp();
    box.remove();
    view.files.delete(path);
    view.closed.delete(path);
    view.previewed.delete(path);
  }
  for (const [at, file] of files.entries()) {
    const path = file.fileDiff.name;
    const drawn = view.files.get(path);
    if (drawn !== undefined && drawn.text !== file.text) {
      view.files.set(path, { ...drawn, ...file });
      if (file.kind === null) view.previewed.delete(path);
      else if (file.fileDiff.hunks.length === 0) view.previewed.add(path);
      redraw(view, path);
    }
    const box = drawn?.box ?? drawFile(view, file);
    if (diffs.children[at] !== box) diffs.insertBefore(box, diffs.children[at] ?? null);
  }
  if (pictures() === before) return;
  // a document may show one of them
  for (const [path, { kind, preview }] of view.files) {
    if (kind !== "markdown") continue;
    previewedFrom.delete(preview);
    updatePreview(view, path);
  }
};

const drawChangesTabs = (root: HTMLElement, { repo, files, commits }: RepoChanges): HTMLElement =>
  drawTabs(root, repo, [
    { part: "code", count: plural(files.length, "file") },
    { part: "commits", count: String(commits.length) },
  ]);

const showChanges = (page: Mounted, shown: RepoChanges): void => {
  const { root, detail } = page;
  const { repo, gone, error, files, patch, commits } = shown;
  const layout = detail.querySelector<HTMLElement>(`[data-changes="${CSS.escape(repo)}"]`);
  // a live update leaves the open tab alone, whatever another window saved meanwhile
  if (layout === null) root.dataset.tab = savedTab() === "commits" ? "commits" : "code";
  if (gone) {
    showNote(page, `The worktree of ${repo} is gone, so its changes and commits cannot be shown.`);
    return;
  }
  if (files.length === 0 && commits.length === 0) {
    const unread = `The changes of ${repo} could not be read: ${error}`;
    showNote(page, error === null ? "No changes yet" : unread);
    return;
  }
  if (layout === null || code === null) {
    drawChanges(page, shown);
    return;
  }
  const bar = detail.querySelector<HTMLElement>(".pr-bar");
  const [tree, diffs, list] = [".pr-files", ".pr-diffs", ".pr-commits"].map((part) =>
    layout.querySelector<HTMLElement>(part),
  );
  if (bar) redrawButtons(bar, [drawChangesTabs(root, shown)]);
  if (tree) redrawButtons(tree, drawFiles(code, files));
  if (diffs) updateFiles(code, { patch, files }, diffs);
  if (list) updateCommits(list, { ...shown, pr: null });
};

const drawChanges = ({ root, detail, runId }: Mounted, shown: RepoChanges): void => {
  const { repo, files, patch } = shown;
  cleanUp();
  const view: CodeView = newCodeView(root, {
    annotate: () => [],
    urlAt: (path, side) => {
      // the browser keeps a picture by its address, so an edited file needs another one: git's
      // "index OLD..NEW" line names what the file holds
      const version = /^index (\S+)/m.exec(view.files.get(path)?.text ?? "")?.[1] ?? "";
      const query = new URLSearchParams({ path, side, v: version });
      return `/runs/${encodeURIComponent(runId)}/changes/${encodeURIComponent(repo)}/file?${query}`;
    },
  });
  code = view;
  const tree = el("nav", "pr-files", ...drawFiles(view, files));
  tree.setAttribute("aria-label", "Files changed");
  const diffs = el("div", "pr-diffs");
  const commits = el("section", "pr-commits");
  drawCommits(commits, { ...shown, pr: null });
  const layout = drawLayout(tree, el("div", "pr-body", diffs, commits));
  layout.dataset.changes = repo;
  detail.replaceChildren(el("div", "pr-bar", drawChangesTabs(root, shown)), layout);
  drawTools(view, layout);
  followScroll(view, diffs);
  updateFiles(view, { patch, files }, diffs);
};

// ---- which repository shows

let loading: Promise<void> = Promise.resolve();

// Resolves once nothing newer is being drawn: a load that a newer one overtook ends with the tab
// still empty.
const newestLoad = async (): Promise<void> => {
  const last = loading;
  await last.catch(() => undefined);
  if (last !== loading) await newestLoad();
};

const showRepo = (repo: string, queued = false): Promise<void> => {
  loading = drawRepo(repo, queued);
  return loading;
};

const drawRepo = async (repo: string, queued: boolean): Promise<void> => {
  const card = cards.find((item) => item.repo === repo);
  if (mounted === null || card === undefined) return;
  picked = repo;
  save(pickedKey(mounted.runId), repo);
  tellPlaceChanged();
  if (card.kind === "pull-request") return showPullRequest(mounted, card.entry, queued);
  // a pull request still being read must not draw over this
  loads += 1;
  drawStrip();
  if (card.kind === "changes") return showChanges(mounted, card.changes);
  const link = el("a", "link", `Open pull request #${card.link.number}`);
  Object.assign(link, { href: card.link.url, target: "_blank", rel: "noreferrer" });
  showNote(mounted, link);
};

const buildCards = (entries: readonly PullRequestEntry[], isGitHub: boolean): RepoCard[] => {
  const opened = entries.map((entry) => ({
    kind: "pull-request" as const,
    repo: entry.repo,
    entry,
  }));
  const linked = isGitHub
    ? []
    : links.map((link) => {
        const repo = changes.repos.find((item) => isLinkFor(link, item))?.repo ?? link.repo;
        return { kind: "link" as const, repo, link };
      });
  const taken = new Set([...opened, ...linked].map(({ repo }) => repo));
  const open = changes.repos
    .filter(({ repo }) => !taken.has(repo))
    .map((item) => ({ kind: "changes" as const, repo: item.repo, changes: item }));
  return [...opened, ...linked, ...open];
};

// Compressing an answer marks its tag as weak; the stream names it without that mark.
const readTag = (res: Response): string => (res.headers.get("etag") ?? "").replace(/^W\//, "");

// Keeps the last read when nothing changed since, or when this one fails.
const readChanges = async (runId: string, isAnew: boolean): Promise<void> => {
  const headers = {
    "if-none-match": changes.etag,
    ...(isAnew ? { "cache-control": "no-cache" } : {}),
  };
  const res = await fetchSignedIn(`/runs/${encodeURIComponent(runId)}/changes`, { headers });
  changesError = res.ok || res.status === 304 ? null : await res.text();
  if (!res.ok) return;
  const { repos } = (await res.json()) as { repos: readonly RepoChanges[] };
  // a repository that cannot be read just now keeps the code already on screen
  const kept = repos.map((item) => {
    const before = changes.repos.find(({ repo }) => repo === item.repo);
    return item.error === null || before === undefined ? item : { ...before, error: item.error };
  });
  changes = { repos: kept, etag: readTag(res) };
};

// A connection can also drop while the body, which holds a whole patch, is on its way.
const tryReadChanges = (runId: string, isAnew = false): Promise<void> =>
  readChanges(runId, isAnew).catch(() => {
    changesError = "the yok server did not answer";
  });

type Listed = Readonly<{ entries: readonly PullRequestEntry[]; isGitHub: boolean }>;

// A run on another host has links for pull requests.
const readPullRequests = async (runId: string): Promise<Listed | Readonly<{ error: string }>> => {
  const res = await fetchSignedIn(`/runs/${encodeURIComponent(runId)}/pull-requests`);
  if (!res.ok) {
    const refusal = await res.text();
    if (refusal === GITHUB_ONLY) return { entries: [], isGitHub: false };
    return { error: res.status === 404 ? "This run was deleted." : refusal };
  }
  const { pullRequests } = (await res.json()) as { pullRequests: readonly PullRequestEntry[] };
  return { entries: pullRequests, isGitHub: true };
};

const listPullRequests = (runId: string): ReturnType<typeof readPullRequests> =>
  readPullRequests(runId).catch(() => ({ error: "the yok server did not answer" }));

let listed: Listed = { entries: [], isGitHub: true };

// Reads the comments of each of the run's pull requests; answers why the pull requests themselves
// could not be read, or null.
export const loadEveryThread = async (runId: string): Promise<string | null> => {
  const found = await listPullRequests(runId);
  if ("error" in found) return found.error;
  const isLatest = mounted === null;
  await Promise.all(found.entries.map(({ repo }) => joinThreads(runId, repo, { isLatest })));
  return null;
};

const readOtherCards = (runId: string, known: ReadonlySet<string>): void => {
  for (const card of cards) {
    if (card.kind !== "pull-request" || card.repo === picked || known.has(card.entry.url)) continue;
    void readCard(runId, card.entry);
  }
};

// Reads the run's pull requests and worktrees again and draws the picked one into the mounted root.
// IS_ANEW has the server ask git, not hand back its latest reading.
export const refreshPullRequestTab = (isAnew = false): Promise<void> => {
  loading = readAll(isAnew);
  return loading;
};

const readAll = async (isAnew: boolean): Promise<void> => {
  if (mounted === null) return;
  const { root, runId, title, tools, cardList, detail } = mounted;
  const load = ++loads;
  const [found] = await Promise.all([listPullRequests(runId), tryReadChanges(runId, isAnew)]);
  if (load !== loads) return;
  if (!detail.isConnected) {
    const head = el("div", "pr-strip-head", title, tools);
    root.replaceChildren(el("section", "pr-strip", head, cardList), detail);
  }
  if ("error" in found) return showNote(mounted, found.error);
  listed = found;
  cards = buildCards(found.entries, found.isGitHub);
  const saved = readSaved(pickedKey(runId));
  const card = cards.find(({ repo }) => repo === saved) ?? cards[0];
  if (card === undefined) {
    if (changesError !== null) {
      return showNote(mounted, `The changes could not be read: ${changesError}`);
    }
    return showMessage(root, "This run has no code of its own to show.");
  }
  picked = card.repo;
  readOtherCards(runId, new Set());
  await showRepo(card.repo);
};

const hasEveryPullRequest = (): boolean =>
  cards.length > 0 && cards.every((card) => card.kind !== "changes");

// viewer.html calls this as the run's steps change: a repository whose pull request now exists turns
// from its changes into that pull request, and the others stay as they are.
export const checkPullRequests = async (): Promise<void> => {
  if (mounted === null || hasEveryPullRequest()) return;
  const { runId } = mounted;
  const found = await listPullRequests(runId);
  if ("error" in found) return;
  const before = new Map(cards.map((card) => [card.repo, card.kind]));
  const known = new Set(listed.entries.map(({ url }) => url));
  listed = found;
  cards = buildCards(found.entries, found.isGitHub);
  const shown = cards.find((card) => card.repo === picked);
  if (shown === undefined) return refreshPullRequestTab();
  if (cards.every((card) => before.get(card.repo) === card.kind)) return;
  readOtherCards(runId, known);
  if (before.get(shown.repo) === shown.kind) return drawStrip();
  // the person was reading this code or its commits, so its pull request opens on them too
  save(SAVED.prTab, readTab(mounted.root));
  await showRepo(shown.repo);
};

// viewer.html calls this with each new summary of the run.
export const followRun = (found: RunSummary): void => {
  run = found;
  if (current !== null) drawMerge(current);
  if (JSON.stringify(found.pullRequests) === JSON.stringify(links)) return;
  links = found.pullRequests;
  void checkPullRequests();
};

let isReadingChanges = false;

// Reads the changes again when the server has newer ones and the tab is on screen. viewer.html calls
// this as the tab opens again, and with the ETag of each "changes" event.
export const followChanges = async (etag = newestEtag): Promise<void> => {
  newestEtag = etag;
  if (mounted === null || mounted.root.hidden || document.visibilityState !== "visible") return;
  if (isReadingChanges || hasEveryPullRequest()) return;
  if (etag === changes.etag && changesError === null) return;
  isReadingChanges = true;
  const before = changes;
  await tryReadChanges(mounted.runId);
  // With no card yet, the first read of the pull requests failed: nothing is known to draw a strip of.
  const isUnread = cards.length === 0 && mounted.detail.isConnected;
  const found = isUnread ? await listPullRequests(mounted.runId) : null;
  isReadingChanges = false;
  // an event that came meanwhile was only noted
  if (newestEtag !== etag) void followChanges();
  if (found !== null) return "error" in found ? undefined : refreshPullRequestTab();
  if (changes === before) return drawStrip();
  if (!mounted.detail.isConnected) return refreshPullRequestTab();
  cards = buildCards(listed.entries, listed.isGitHub);
  const shown = cards.find((card) => card.repo === picked);
  if (shown === undefined) return refreshPullRequestTab();
  drawStrip();
  if (shown.kind === "changes") showChanges(mounted, shown.changes);
};

document.addEventListener("visibilitychange", () => void followChanges());

// REPO is the one to open on, when the page's address names one; else the last one picked shows.
export const mountPullRequestTab = async (
  root: HTMLElement,
  runId: string,
  repo: string | null,
): Promise<void> => {
  if (repo !== null) save(pickedKey(runId), repo);
  const cardList = el("div", "pr-cards");
  cardList.setAttribute("role", "tablist");
  cardList.setAttribute("aria-label", "Repositories of this run");
  mounted = {
    root,
    runId,
    title: el("div", "pr-count"),
    tools: el("div", "pr-tools"),
    cardList,
    detail: el("div", "pr-detail"),
  };
  await refreshPullRequestTab();
};

// Where the reader stands in the tab, which the page's address names.
export type ReaderPlace = Readonly<{ repo: string | null; tab: CodePart; path: string | null }>;

const findBody = (root: HTMLElement): HTMLElement | null => root.querySelector(".pr-body");

export const readCodePlace = (): ReaderPlace | null => {
  if (mounted === null || picked === null) return null;
  return { repo: picked, tab: readTab(mounted.root), path: code?.openPath ?? null };
};

// Shows REPO and answers whether the reader is still there: IS_CURRENT says no once they pressed
// something else. Only the tab's first read puts its frame on the page, so a load that overtook that
// one would draw where nobody sees it.
export const openRepo = async (repo: string, isCurrent: () => boolean): Promise<boolean> => {
  const isListed = mounted?.detail.isConnected && cards.some((card) => card.repo === repo);
  if (!isListed) await newestLoad();
  if (!isCurrent()) return false;
  if (picked !== repo) await showRepo(repo);
  if (code === null) await newestLoad();
  return isCurrent() && picked === repo;
};

// Shows the repository, the part of its pull request and the file an address names. TO_FILE brings
// the file under the top of the code; without it the caller puts the code where it was scrolled.
export const showCodePlace = async (
  place: ReaderPlace,
  { toFile, isCurrent }: Readonly<{ toFile: boolean; isCurrent: () => boolean }>,
): Promise<void> => {
  if (place.repo === null || !(await openRepo(place.repo, isCurrent)) || mounted === null) return;
  // a worktree's changes have no description
  const isChanges = cards.some(({ repo, kind }) => repo === picked && kind === "changes");
  // kept while there is nothing to draw yet, so what comes later opens on the part that was asked for
  showTab(mounted.root, isChanges && place.tab === "description" ? "code" : place.tab);
  if (code === null) return;
  const path = place.path !== null && code.files.has(place.path) ? place.path : null;
  if (path !== null && toFile) return openTreeFile(code, path);
  markTreeFile(code, path);
};

// The file at the top of the code and how far the reader has scrolled past its start. A file off
// screen counts with a guessed height until it is drawn, so only a place kept this way is the same
// place after the code is drawn again.
export type CodeScroll = Readonly<{ path: string; past: number }>;

export const readCodeScroll = (): CodeScroll | null => {
  if (mounted === null || code === null || mounted.root.dataset.tab !== "code") return null;
  const top = Math.max(0, findBody(mounted.root)?.getBoundingClientRect().top ?? 0);
  const first = [...code.files].find(([, { box }]) => box.getBoundingClientRect().bottom > top);
  if (first === undefined) return null;
  const [path, { box }] = first;
  return { path, past: top - box.getBoundingClientRect().top };
};

export const showCodeScroll = ({ path, past }: CodeScroll): void => {
  const box = code?.files.get(path)?.box;
  if (box !== undefined) bringToTop(box, past);
};

// The repository on screen, with its branch and its pull request's address; null while none is
// drawn, and for one known by a link alone, which the run's workspace may not hold.
export const readShownRepo = (): Readonly<{
  repo: string;
  branch: string;
  url: string | null;
}> | null => {
  const card = cards.find(({ repo }) => repo === picked);
  if (card === undefined || card.kind === "link") return null;
  const { repo } = card;
  return card.kind === "changes"
    ? { repo, branch: card.changes.branch, url: null }
    : { repo, branch: card.entry.branch, url: card.entry.url };
};

// Shows a comment on REPO's pull request at its place, drawing that pull request first when
// another one is on screen.
export const showThread = async (
  repo: string,
  id: string,
  isCurrent: () => boolean,
): Promise<void> => {
  if (!(await openRepo(repo, isCurrent))) return;
  await threadsRead;
  if (isCurrent() && current !== null) goToMark(current.threads, id);
};

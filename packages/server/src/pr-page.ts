/// <reference lib="dom" />
import {
  DEFAULT_VIRTUAL_FILE_METRICS,
  type FileContents,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  type FileDiffOptions,
  getFiletypeFromFileName,
  i18n,
  parseDiffFromFile,
  parsePatchFiles,
  registerCustomTheme,
  type SelectedLineRange,
  setLanguageOverride,
  VirtualizedFile,
  VirtualizedFileDiff,
  Virtualizer,
} from "@pierre/diffs";
import { getOrCreateWorkerPoolSingleton, type WorkerPoolManager } from "@pierre/diffs/worker";
import type { MergeMethod, PRCheck, PRStatus } from "@yok/sdk";
import {
  askCode,
  createPanel,
  drawPanel,
  type FilePanel,
  fileUrl,
  type ListedFile,
  loadFiles,
  markFile,
  nameCode,
  ON_DISK,
  pushMark,
  readCode,
  redrawButtons,
  type Side,
  searchCode,
} from "./code-files.ts";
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
  type CodeQuery,
  createCopyButton,
  createPager,
  cutPage,
  describeChecks,
  describeConflict,
  describeMessageUse,
  fetchSignedIn,
  formatAgo,
  formatDuration,
  formatFullMoment,
  isLinkFor,
  isOnGitHub,
  lineIcon,
  listPushed,
  listTreeFiles,
  markWords,
  notify,
  type RunState,
  readPicked,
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
  drawThreads,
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
import type { CommentAnchor } from "./repo-code.ts";
import type { ChangesSummary, RepoChanges, RepoSummary } from "./worktree-changes.ts";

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
i18n.set({
  messages: {
    unmodifiedLines: "{count, plural, one {# unchanged line} other {# unchanged lines}}",
    // after a file's last change, until the file is read
    unknownUnmodifiedLines: "More unchanged lines",
  },
});

type DiffStyle = "split" | "unified";
// One file's part of a patch. kind: how the file looks, null when its lines are all there is to see.
// hunks are those of the patch, where GitHub takes comments; fileDiff has more once more is read.
type FilePatch = Readonly<{
  text: string;
  isBinary: boolean;
  kind: PreviewKind | null;
  fileDiff: FileDiffMetadata;
  hunks: FileDiffMetadata["hunks"];
}>;
type CodeInstance = VirtualizedFileDiff<ThreadAnnotation["metadata"]>;
// preview: where the file shows as it looks, under its header
type DrawnFile = FilePatch &
  Readonly<{ instance: CodeInstance; box: HTMLElement; preview: HTMLElement }>;

// A file with no changes, open on its own. before: where the reader was in the changes.
type OpenedFile = Readonly<{
  file: FileContents;
  // the one the reader came for
  line: number | null;
  instance: VirtualizedFile<ThreadAnnotation["metadata"]>;
  virtualizer: Virtualizer;
  before: CodeScroll | null;
}>;

// The code on screen, a pull request's or a worktree's: its FileDiff per path, and what the person
// folded and opened.
type CodeView = {
  readonly runId: string;
  readonly repo: string;
  // the reading of the code on screen, its worktree's or its last pushed commits'; null for none
  code: RepoChanges | null;
  readonly root: HTMLElement;
  readonly files: Map<string, DrawnFile>;
  // draws only the lines near the window: a big pull request has hundreds of thousands of nodes
  readonly virtualizer: Virtualizer;
  readonly closed: Set<string>;
  // the files shown as they look, in place of their changed lines
  readonly previewed: Set<string>;
  // the files whose Preview or Raw the person pressed
  readonly chosen: Set<string>;
  readonly urlAt: PreviewedFile["urlAt"];
  // the changed files that show every line
  readonly whole: Set<string>;
  readonly threads: ThreadsView;
  readonly panel: FilePanel;
  // the unchanged file open in place of the changes
  opened: OpenedFile | null;
  diffStyle: DiffStyle;
};

// The picked pull request as drawn.
type Tab = CodeView &
  Readonly<{
    entry: PullRequestEntry;
    // why GitHub could not be read, or the last merge or start of a run was refused
    error: HTMLElement;
  }> & {
    // what GitHub said of it since the code was drawn; null until it answers
    shown: PullRequestView | null;
    refusal: Refusal | null;
    // GitHub's merge queue has it, until a conflict drops it out
    queued: boolean;
    // it had conflicts when last read, so its head may have moved once it has none
    hadConflicts: boolean;
    // the pushed commit GitHub was last asked about; null once it has to be asked again
    askedFor: string | null;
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
// why when it could not.
type PullStates = Readonly<{
  find: (url: string) => PRStatus | undefined;
  read: (
    pull: Readonly<{ repo: string; url: string }>,
  ) => Promise<PRStatus | Readonly<{ error: string }>>;
}>;
let pulls: PullStates = { find: () => undefined, read: async () => ({ error: "" }) };
export const linkPullStates = (link: PullStates): void => {
  pulls = link;
};
// version: the one the server names in its list
type HeldChanges = RepoChanges & Readonly<{ version: string }>;
// the worktrees' changes as last read, with the ETag of their list
let changes: Readonly<{ repos: readonly HeldChanges[]; etag: string }> = { repos: [], etag: "" };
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

const followScroll = ({ virtualizer }: Pick<CodeView, "virtualizer">, diffs: HTMLElement): void => {
  const pane = diffs.closest<HTMLElement>(".pr-body");
  virtualizer.setup(STACKED.matches || pane === null ? document : pane, diffs);
};

STACKED.addEventListener("change", () => {
  const diffs = code?.root.querySelector<HTMLElement>(".pr-diffs");
  if (code === null || diffs == null) return;
  // the open file's lines are drawn anew for the pane they now scroll in
  if (code.opened !== null) drawOpened(code, code.opened.file, code.opened);
  code.virtualizer.cleanUp();
  followScroll(code, diffs);
  for (const { instance, box } of code.files.values()) {
    const host = box.querySelector<HTMLElement>("diffs-container");
    if (host !== null) code.virtualizer.connect(host, instance);
  }
});

const cleanUp = (): void => {
  if (code !== null) keepReader(code);
  for (const { instance } of code?.files.values() ?? []) instance.cleanUp();
  if (code !== null) dropOpened(code);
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

// Scrolls the code by BY: in its own pane, or with the window where the pane is as tall as its code.
const scrollCode = (box: HTMLElement, by: number): void => {
  const body = box.closest<HTMLElement>(".pr-body");
  const before = body?.scrollTop ?? 0;
  if (body !== null) body.scrollTop += by;
  scrollBy(0, by - ((body?.scrollTop ?? 0) - before));
};

// Brings a file's box to the top of the code, or PAST pixels beyond it. A box is drawn, at its real
// height, only once it is near the window. The boxes passed on the way move the place, so the scroll
// is made again for FRAMES, or until the person acts. shown: called once the box has settled, and
// never when the person moved away first.
const bringToTop = (
  box: HTMLElement,
  {
    past = 0,
    frames = 30,
    shown,
  }: Readonly<{ past?: number; frames?: number; shown?: () => void }> = {},
): void => {
  const acted = new AbortController();
  const { signal } = acted;
  for (const act of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(act, () => acted.abort(), { signal, capture: true, passive: true });
  }
  const scroll = (left: number): void => {
    if (signal.aborted) return;
    box.scrollIntoView();
    // never into the next file, while this one is still short of its height
    scrollCode(box, Math.min(past, box.offsetHeight));
    if (left > 0) {
      requestAnimationFrame(() => scroll(left - 1));
      return;
    }
    acted.abort();
    shown?.();
  };
  scroll(frames);
};

const showChange = (view: CodeView, path: string): void => {
  closeOpened(view, true);
  markPlace(view, path);
  setOpen(view, path, true);
  const box = view.files.get(path)?.box;
  if (box !== undefined) bringToTop(box);
};

// Opens a file by one rule: one that changed among the changes, any other as it is.
const openPath = (view: CodeView, path: string, line: number | null): unknown => {
  if (!view.files.has(path)) return openFile(view, path, { line });
  return line === null ? showChange(view, path) : showFound(view, path, line);
};

// Brings a found line of a changed file on screen and marks it.
const showFound = async (view: CodeView, path: string, line: number): Promise<void> => {
  const ask = asks + 1;
  await showLine(view, path, { side: "additions", lineNumber: line }, () => undefined);
  if (ask !== asks) return;
  markPlace(view, path, line);
};

// Whether the changes show a line of a file: in a hunk, or opened around one. Until the whole file is
// read, only its hunks show.
const isOnScreen = ({ fileDiff, instance }: DrawnFile, { side, lineNumber }: CodeLine): boolean => {
  const isInHunk = fileDiff.hunks.some((hunk) => {
    const [start, count] =
      side === "deletions"
        ? [hunk.deletionStart, hunk.deletionCount]
        : [hunk.additionStart, hunk.additionCount];
    return lineNumber >= start && lineNumber < start + count;
  });
  if (isInHunk) return true;
  return !fileDiff.isPartial && !instance.isLineInCollapsedContext(lineNumber, side);
};

// The library lays a whole file out only once it has coloured it, and scrolls to no line before that.
// A line the file does not have never comes, so the wait ends after some 5 seconds of frames.
const waitForLine = async (
  { instance }: DrawnFile,
  { lineNumber, side }: CodeLine,
  isWanted: () => boolean,
): Promise<void> => {
  for (let frames = 300; frames > 0 && isWanted(); frames--) {
    if (instance.getLinePosition(lineNumber, side) !== undefined) return;
    await new Promise(requestAnimationFrame);
  }
};

// Brings a line, or with none its file, on screen. The library counts where a line it has not drawn
// stands, and follows it while the lines around it take their real heights. A line the changes do not
// show brings up every line of its file.
const showLine = async (
  view: CodeView,
  path: string,
  at: CodeLine | null,
  shown: () => void,
): Promise<void> => {
  const file = view.files.get(path);
  if (file === undefined) {
    await openFile(view, path, { line: at?.lineNumber ?? null });
    shown();
    return;
  }
  closeOpened(view, true);
  // a press while the whole file is read leads elsewhere
  const ask = asks;
  const isWanted = (): boolean => code === view && ask === asks;
  if (at !== null && !isOnScreen(file, at)) {
    const { fileDiff } = file;
    const whole = fileDiff.isPartial ? await loadWholeFiles(view, fileDiff).catch(() => null) : {};
    if (!isWanted()) return;
    if (whole !== null) view.whole.add(path);
  }
  if (at !== null) view.previewed.delete(path);
  setOpen(view, path, true);
  if (at === null) {
    bringToTop(file.box, { shown });
    return;
  }
  await waitForLine(file, at, isWanted);
  if (!isWanted()) return;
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

const isNotPushed = ({ code }: CodeView, path: string): boolean =>
  code?.pull?.notPushed.includes(path) ?? false;

const sumLines = (files: readonly PullRequestFile[], side: "additions" | "deletions"): number =>
  files.reduce((sum, file) => sum + file[side], 0);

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
        const { name, hunks } = fileDiff;
        const isBinary = /^Binary files .* differ$/m.test(text) && hunks.length === 0;
        const kind = LINK.test(text) ? null : findPreview(name, isBinary);
        return { text, isBinary, kind, fileDiff: withKnownLanguage(fileDiff), hunks };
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
  const lineAnnotations = annotateLines(view.threads, path);
  const hasComments = lineAnnotations.length > 0 && drawn.hunks.length > 0;
  if (hasComments && !view.chosen.has(path)) view.previewed.delete(path);
  drawn.instance.setOptions({
    ...drawn.instance.options,
    diffStyle: view.diffStyle,
    collapsed: view.closed.has(path) || view.previewed.has(path),
    expandUnchanged: view.whole.has(path),
  });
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
const viewButtons = (view: CodeView, { name, hunks }: FileDiffMetadata): readonly HTMLElement[] => {
  if (view.files.get(name)?.kind === null || hunks.length === 0) return [];
  const isPreviewed = view.previewed.has(name);
  const buttons = (["Preview", "Raw"] as const).map((label) => {
    const button = el("button", "button btn file-action", label);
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
  beside: readonly HTMLElement[],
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
  if (isNotPushed(view, diff.name)) about.append(pushMark("push-tag", "not pushed"));
  const actions = [...viewButtons(view, diff), ...beside];
  const header = el("div", "file-header", about);
  if (actions.length > 0) header.append(el("div", "file-actions", ...actions));
  // the library puts this header in the place of the last one, and the focus would go with that
  const last = view.files.get(diff.name)?.box.querySelector(".file-header");
  const key = last?.querySelector<HTMLElement>(":focus")?.dataset.key;
  if (key !== undefined) {
    const again = [...header.querySelectorAll("button")].find(({ dataset }) => dataset.key === key);
    queueMicrotask(() => again?.focus({ preventScroll: true }));
  }
  return header;
};

// The tabs of a changed file: its changes, and every line of it with the changes still marked. A new, a
// removed or a binary file has no other lines, and so no tabs, and a preview shows none.
const fileTabs = (
  view: CodeView,
  { name, type, isPartial }: FileDiffMetadata,
): readonly HTMLElement[] => {
  const hasMore = type === "change" || type === "rename-changed";
  if (!hasMore || view.files.get(name)?.isBinary || view.previewed.has(name)) return [];
  const isWhole = view.whole.has(name);
  const tab = (label: string, showsWhole: boolean): HTMLButtonElement => {
    const button = el("button", "button btn file-action", label);
    button.type = "button";
    button.dataset.key = label;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(isWhole === showsWhole));
    button.onclick = () => {
      if (showsWhole) view.whole.add(name);
      else view.whole.delete(name);
      setOpen(view, name, true);
      const box = view.files.get(name)?.box;
      if (box !== undefined) bringToTop(box);
    };
    return button;
  };
  const whole = tab("Whole file", true);
  if (isWhole && isPartial) markBusy(whole, "Reading…");
  const tabs = el("div", "segmented", tab("Changes", false), whole);
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", `What to show of ${name}`);
  return [tabs];
};

// Where the code on a side of the changes is: at a commit, or on disk.
const findAt = ({ code }: CodeView, side: Side): string =>
  (side === "old" ? code?.mergeBase : code?.head) ?? ON_DISK;

// A patch holds only the changed lines; the library asks for both whole files to open more. The agent
// may have written the file since its patch was read, so its diff is made anew from the two. A file
// that cannot be read goes back to its changes alone and says why.
const loadWholeFiles = async (
  view: CodeView,
  diff: FileDiffMetadata,
): Promise<FileDiffLoadedFiles> => {
  const { name, prevName = name } = diff;
  try {
    const { runId, repo } = view;
    const [oldText, newText] = await Promise.all([
      readCode(runId, repo, { at: findAt(view, "old"), path: prevName }),
      readCode(runId, repo, { at: findAt(view, "new"), path: name }),
    ]);
    const oldFile = { name: prevName, contents: oldText };
    const newFile = { name, contents: newText };
    const drawn = view.files.get(name);
    if (drawn?.fileDiff === diff) {
      const fileDiff = withKnownLanguage(parseDiffFromFile(oldFile, newFile, { context: 3 }));
      view.files.set(name, { ...drawn, fileDiff });
      redraw(view, name);
    }
    return { oldFile, newFile };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    notify({ key: "whole-file", title: `No more of ${name} to show`, body: why });
    if (view.whole.delete(name)) redraw(view, name);
    throw error;
  }
};

// The library throws for a language its table lacks, so any other file is drawn as plain text.
const withKnownLanguage = (fileDiff: FileDiffMetadata): FileDiffMetadata =>
  Object.hasOwn(bundledLanguages, getFiletypeFromFileName(fileDiff.name))
    ? fileDiff
    : setLanguageOverride(fileDiff, "text");

// An arrow as a shape for CSS to fill with the text's colour.
const drawArrow = (path: string): string =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="1.6"><path d="${path}"/></svg>`,
  )}")`;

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
}
/* room for the + between the number and the code */
:is([data-file], [data-diff-type=single]) {
  & [data-line] { padding-inline: 18px 0; }
  & [data-utility-button] { margin-right: calc(6px - 1lh); }
}
[data-diffs-header][data-sticky] { top: var(--code-top, 0px); }
/* on this ground the code's own colours, a comment's above all, are hard to read */
[data-found] { background-color: var(--accent-soft); & span { color: var(--fg); } }
::highlight(found-code) { background-color: color-mix(in srgb, var(--accent-fill) 38%, transparent); }
[data-separator] { --diffs-bg-separator: var(--panel); color: var(--muted); }
/* an arrow for each way more lines open, side by side in the column of the numbers */
[data-expand-index] [data-separator-wrapper] {
  &, &[data-separator-multi-button] { grid-template: 100% / max(50%, 34px) max(50%, 34px) auto; }
  &:not([data-separator-multi-button]) { grid-template-columns: max(100%, 34px) auto; }
  & :is([data-expand-button], [data-separator-content]) { grid-area: auto; }
}
[data-expand-button] {
  --arrow: ${drawArrow("M8 7V1.5M5 4l3-3 3 3M8 9v5.5M5 12l3 3 3-3")};
  min-width: 0;
  border: 0;
  & [data-icon] { display: none; }
  &::before { content: ""; width: 14px; height: 14px; background: currentColor; mask: var(--arrow) center / contain no-repeat; }
  & + & { border-left: 1px solid var(--line); }
  &:is(:hover, :focus-visible) { background: var(--panel-2); color: var(--fg); }
}
/* the library's "up" goes on from the change above it */
[data-expand-up]:not([data-opens-all]) { --arrow: ${drawArrow("M8 3v9M4 8l4 4 4-4M3 14.5h10")}; }
[data-expand-down]:not([data-opens-all]) { --arrow: ${drawArrow("M8 13V4M4 8l4-4 4 4M3 1.5h10")}; }`;

// how many more lines one press of an arrow shows
const LINES_AT_ONCE = 20;

// How many lines stand after a file's last change, while its patch alone is read; the library counts
// them once it has the whole file.
const countAfterLast = ({ code, files }: CodeView, name: string): number | null => {
  const diff = files.get(name)?.fileDiff;
  const last = diff?.hunks.at(-1);
  const count = code?.lineCounts[name];
  if (diff?.isPartial !== true || last === undefined || count === undefined) return null;
  return Math.max(0, count - last.additionStart - Math.max(0, last.additionCount - 1));
};

// What the library leaves out of the rows it has drawn: the old number beside the new one, how many
// lines a bar at the end stands for, and the name and the keyboard of the arrows that open more lines.
const dressCode = (view: CodeView, name: string, host: HTMLElement): void => {
  const drawn = [...(host.shadowRoot?.querySelectorAll<HTMLElement>("[data-content] > *") ?? [])];
  const oldNumbers = new Map(drawn.map(({ dataset }) => [dataset.lineIndex, dataset.altLine]));
  for (const cell of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-column-number]") ?? []) {
    cell.dataset.old =
      cell.dataset.lineType?.startsWith("context") === true
        ? (oldNumbers.get(cell.dataset.lineIndex) ?? "")
        : "";
  }
  const after = countAfterLast(view, name);
  for (const bar of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-separator-last]") ?? []) {
    const words = bar.querySelector("[data-unmodified-lines]");
    if (after === null || words === null) continue;
    bar.hidden = after === 0;
    words.textContent = i18n.t("unmodifiedLines", { count: after });
  }
  for (const arrow of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-expand-button]") ??
    []) {
    const isLast = arrow.closest("[data-separator-last]") !== null;
    const opensAll =
      isLast && after !== null
        ? after <= LINES_AT_ONCE
        : arrow.parentElement?.querySelector("[data-expand-all-button]") === null;
    arrow.toggleAttribute("data-opens-all", opensAll);
    if (arrow.dataset.expandUp !== undefined) arrow.title = "Show more lines below";
    else if (arrow.dataset.expandDown !== undefined) arrow.title = "Show more lines above";
    else arrow.title = "Show the lines between";
    arrow.setAttribute("aria-label", arrow.title);
    arrow.tabIndex = 0;
    arrow.onkeydown = ({ key }) => {
      if (key === "Enter") arrow.click();
    };
  }
};

// Where the words looked for stand in a line of code, whose colours cut it into many texts.
const rangeWords = (line: Element, query: CodeQuery): readonly Range[] => {
  const texts = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let before = 0;
  const findPlace = (at: number): readonly [Node, number] => {
    while (at > before + (texts.currentNode.nodeValue?.length ?? 0)) {
      before += texts.currentNode.nodeValue?.length ?? 0;
      texts.nextNode();
    }
    return [texts.currentNode, at - before];
  };
  let at = 0;
  return markWords(line.textContent, query).flatMap(({ text, isFound }) => {
    const start = at;
    at += text.length;
    if (!isFound) return [];
    const range = new Range();
    range.setStart(...findPlace(start));
    range.setEnd(...findPlace(at));
    return [range];
  });
};

// Marks the line the reader was brought to, where its file is drawn. The library's own mark, for picked
// lines, would keep the + on that line.
const markLine = ({ panel }: CodeView, name: string, host: Element): void => {
  const code = host.shadowRoot;
  for (const row of code?.querySelectorAll("[data-found]") ?? []) row.removeAttribute("data-found");
  if (panel.current?.path !== name || panel.current.line === null) return;
  const { line, query } = panel.current;
  const numbered = `:is([data-line="${line}"], [data-column-number="${line}"])`;
  const isOld = "[data-line-type=change-deletion], [data-deletions] *";
  for (const row of code?.querySelectorAll(`${numbered}:not(${isOld})`) ?? []) {
    row.setAttribute("data-found", "");
  }
  const words = code?.querySelector("[data-line][data-found]") ?? null;
  const ranges = words === null ? [] : rangeWords(words, query);
  CSS.highlights.set("found-code", new Highlight(...ranges));
};

// Marks the file the reader is in, and the line of it they were brought to, in the list and the code.
const markPlace = (view: CodeView, path: string | null, line: number | null = null): void => {
  markFile(view.panel, path, line);
  CSS.highlights.delete("found-code");
  const { files, opened, root } = view;
  const drawn: readonly (readonly [string, Element | null])[] = [
    ...[...files].map(([name, { box }]) => [name, box.querySelector("diffs-container")] as const),
    [opened?.file.name ?? "", root.querySelector(".pr-file diffs-container")],
  ];
  for (const [name, host] of drawn) if (host !== null) markLine(view, name, host);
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
  const hasLines = file.hunks.length > 0;
  const isPicked = hasLines && view.chosen.has(name);
  if (!isPicked && opensOnPreview(file.kind, hasLines)) view.previewed.add(name);
  const options: FileDiffOptions<ThreadAnnotation["metadata"], undefined> = {
    theme: THEME,
    themeType: "system",
    diffStyle: view.diffStyle,
    collapsed: view.previewed.has(name),
    stickyHeader: true,
    overflow: "wrap",
    diffIndicators: "classic",
    lineDiffType: "none",
    hunkSeparators: "line-info-basic",
    expansionLineCount: LINES_AT_ONCE,
    expandUnchanged: view.whole.has(name),
    loadDiffFiles: (diff) => loadWholeFiles(view, diff),
    onPostRender: (host, _drawn, phase) => {
      if (phase === "unmount") return;
      dressCode(view, name, host);
      markLine(view, name, host);
    },
    unsafeCSS: CODE_CSS,
    renderCustomHeader: (diff) => fileHeader(view, diff, fileTabs(view, diff)),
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
    lineAnnotations: annotateLines(view.threads, name),
  });
  box.append(preview);
  updatePreview(view, name);
  return box;
};

// Lets a person pick lines of a file and comment on them, and shows the marks of the comments there.
const commentOptions = (view: CodeView, path: string) => ({
  enableLineSelection: true,
  enableGutterUtility: true,
  onLineSelectionEnd: (range: SelectedLineRange | null) => {
    markPicked(view, { path, range });
    // no hover shows a finger the +
    if (pointer.isTouch) commentOnLines(view, path, range);
  },
  onGutterUtilityClick: (range: SelectedLineRange) => commentOnLines(view, path, range),
  renderAnnotation: ({ metadata }: Pick<ThreadAnnotation, "metadata">) => metadata.node,
});

// Draws a changed file with what a person can say about it.
const drawCommentedFile = (view: CodeView, file: FilePatch): HTMLElement => {
  const { name } = file.fileDiff;
  const fileSlot = el("div", "file-threads");
  view.threads.fileSlots.set(name, fileSlot);
  const box = drawFile(view, file, {
    ...commentOptions(view, name),
    renderCustomHeader: (diff) =>
      fileHeader(view, diff, [...fileTabs(view, diff), commentOnFileButton(view, name)]),
  });
  followSelectedText(view, name, box);
  view.threads.redrawFile.set(name, () => redraw(view, name));
  return el("div", "file-place", fileSlot, box);
};

// ---- a file with no changes

// counts the files asked for, so one that a newer press overtook is not drawn
let asks = 0;

const dropOpened = (view: CodeView): void => {
  const name = view.opened?.file.name;
  // once it has changes, its marks are drawn in those
  if (name !== undefined && !view.files.has(name)) view.threads.redrawFile.delete(name);
  view.opened?.instance.cleanUp();
  view.opened?.virtualizer.cleanUp();
  view.opened = null;
  view.root.removeAttribute("data-file");
};

// Goes back to the changes, where the reader left them unless they are on their way to another place.
// A file still being read is no longer wanted.
const closeOpened = (view: CodeView, isOnTheWay = false): void => {
  asks += 1;
  wanted = null;
  if (view.opened === null) return;
  const { before } = view.opened;
  dropOpened(view);
  view.root.querySelector(".pr-file")?.replaceChildren();
  markPlace(view, null);
  if (before !== null && !isOnTheWay) showCodeScroll(before);
};

const openedHeader = (view: CodeView, { name, contents }: FileContents): HTMLElement => {
  const last = contents.endsWith("\n") || contents === "" ? 1 : 0;
  const count = plural(contents.split("\n").length - last, "line");
  const about = el("span", "file-about", el("code", "", name), el("span", "hint", count));
  if (isNotPushed(view, name)) about.append(pushMark("push-tag", "not pushed"));
  return el("div", "file-header", about);
};

const asFile = (path: string, contents: string): FileContents => {
  const isKnown = Object.hasOwn(bundledLanguages, getFiletypeFromFileName(path));
  return { name: path, contents, ...(isKnown ? {} : { lang: "text" }) };
};

// What the reader had in the list, open and shown whole, for the view that takes this one's place. line: the one a
// file still being read was asked for.
type KeptFile = Readonly<{
  path: string;
  before: CodeScroll | null;
  top: number;
  line: number | null;
}>;
type Kept = Readonly<{ panel: FilePanel; file: KeptFile | null }> &
  Readonly<Record<"whole" | "previewed" | "chosen", ReadonlySet<string>>>;
const kept = new Map<string, Kept>();
// the file being read, which a view drawn anew meanwhile still opens
let wanted: Readonly<{ path: string; line: number | null }> | null = null;
// how the reader comes to a file: to a line of it, or back to where they were
type Arrival = Readonly<{ line?: number | null; was?: KeptFile | null }>;

// The marks on a file with no changes: all are on the code as it is now.
const markOpened = (view: CodeView, path: string) =>
  annotateLines(view.threads, path)
    .filter(({ side }) => side === "additions")
    .map(({ lineNumber, metadata }) => ({ lineNumber, metadata }));

const redrawOpened = (view: CodeView): void => {
  if (view.opened === null) return;
  const { file, instance } = view.opened;
  const lineAnnotations = markOpened(view, file.name);
  instance.render({ file, forceRender: true, lineAnnotations });
};

const drawOpened = (
  view: CodeView,
  file: FileContents,
  { line = null, was = null }: Arrival = {},
): void => {
  const host = view.root.querySelector<HTMLElement>(".pr-file");
  if (host === null) return;
  const before = was?.before ?? (view.opened === null ? readCodeScroll() : view.opened.before);
  dropOpened(view);
  view.root.setAttribute("data-file", "");
  const box = el("section", "diffbox");
  host.replaceChildren(box);
  const virtualizer = new Virtualizer();
  followScroll({ virtualizer }, host);
  const { name } = file;
  const instance = new VirtualizedFile<ThreadAnnotation["metadata"]>(
    {
      ...commentOptions(view, name),
      theme: THEME,
      themeType: "system",
      stickyHeader: true,
      overflow: "wrap",
      unsafeCSS: CODE_CSS,
      onPostRender: (host, _drawn, phase) => {
        if (phase !== "unmount") markLine(view, name, host);
      },
      renderCustomHeader: (shown) => openedHeader(view, shown),
    },
    virtualizer,
    { ...DEFAULT_VIRTUAL_FILE_METRICS, ...CODE_METRICS },
    colourWorkers(),
  );
  view.opened = { file, line, instance, virtualizer, before };
  instance.render({ file, containerWrapper: box, lineAnnotations: markOpened(view, name) });
  followSelectedText(view, name, box);
  view.threads.redrawFile.set(name, () => redrawOpened(view));
  if (was !== null && line === null) {
    findBody(view.root)?.scrollTo(0, was.top);
    return;
  }
  if (line === null) {
    bringToTop(box);
    return;
  }
  virtualizer.scrollSpanIntoView({
    align: "center",
    onDone: () => undefined,
    resolveSpan: () => {
      const position = instance.getLinePosition(line);
      instance.syncVirtualizedTop();
      return position && { ...position, top: (instance.top ?? 0) + position.top };
    },
  });
};

const readNow = (view: CodeView, path: string): Promise<string | Error> =>
  readCode(view.runId, view.repo, { at: findAt(view, "new"), path }).catch((error: Error) => error);

const tellUnread = (view: CodeView, path: string, { message }: Error): void => {
  const still = isNotPushed(view, path) ? " The pull request still has it." : "";
  notify({ key: "open-file", title: `${path} cannot be shown`, body: message + still });
};

const openFile = async (view: CodeView, path: string, arrival: Arrival = {}): Promise<void> => {
  const ask = ++asks;
  wanted = { path, line: arrival.line ?? null };
  const read = await readNow(view, path);
  if (ask !== asks || code !== view) return;
  wanted = null;
  if (read instanceof Error) return tellUnread(view, path, read);
  drawOpened(view, asFile(path, read), arrival);
  markPlace(view, path, arrival.line);
};

// The agent may have written the open file since, or deleted it: it then has changes to show. One that
// cannot be read just now stays as it is.
const followOpened = async (view: CodeView): Promise<void> => {
  const { opened } = view;
  if (opened === null) return;
  const { name, contents } = opened.file;
  if (view.files.has(name)) return showChange(view, name);
  const read = await readNow(view, name);
  if (view.opened !== opened || read === contents) return;
  if (read instanceof Error) {
    if (read.cause !== 404) {
      const title = `${name} could not be read again`;
      return notify({ key: "open-file", title, body: read.message });
    }
    closeOpened(view);
    return tellUnread(view, name, read);
  }
  const file = asFile(name, read);
  view.opened = { ...opened, file };
  redrawOpened(view);
};

const keepReader = (view: CodeView): void => {
  const { opened, panel, repo, root, whole, chosen } = view;
  const top = findBody(root)?.scrollTop ?? 0;
  const before = opened === null ? readCodeScroll() : opened.before;
  const path = wanted?.path ?? opened?.file.name;
  const at = { top: wanted === null ? top : 0, line: wanted?.line ?? null };
  const file = path === undefined ? null : { path, before, ...at };
  // the rest show as a file first does
  const previewed = view.previewed.intersection(chosen);
  kept.set(repo, { panel, file, whole, previewed, chosen });
  wanted = null;
};

const reopenKept = async (view: CodeView): Promise<void> => {
  const file = kept.get(view.repo)?.file ?? null;
  if (file === null || view.files.has(file.path)) return;
  await openFile(view, file.path, { line: file.line, was: file });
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

// Names the code a comment is on, with the lines it is on.
const nameLines = (
  view: CodeView,
  place: CodePlace,
  isForTeam: boolean,
): Promise<CommentAnchor> => {
  const { side, path, startLine, line } = place;
  const oldPath = view.files.get(path)?.fileDiff.prevName;
  const shown = view.opened?.file.name === path ? view.opened.file.contents : null;
  const text = readPicked(place, shown ?? view.files.get(path)?.fileDiff);
  const lines = line === null ? null : { first: startLine ?? line, text };
  return nameCode(view.runId, view.repo, { side, path, oldPath, lines, isForTeam });
};

const whyNot = (error: unknown): Posted => ({
  ok: false,
  error: error instanceof Error ? error.message : String(error),
});

// The post goes against the pull request's own commit, which holds the file as it is here.
const startThread = async (view: CodeView, place: CodePlace, body: string): Promise<Posted> => {
  try {
    const { commit, snippet } = await nameLines(view, place, true);
    return await postHostComment(`${pullRequestPath(view.runId, view.repo)}/threads`, {
      ...place,
      commit,
      body,
      snippet,
    });
  } catch (error) {
    return whyNot(error);
  }
};

// The question keeps the code it was asked on, so a later change of those lines makes it outdated.
const askAgent = async (view: CodeView, place: CodePlace, body: string): Promise<Posted> => {
  const { repo } = view;
  try {
    const { commit, snippet } = await nameLines(view, place, false);
    const at = { repo, path: place.path, commit };
    const anchor =
      place.line === null
        ? at
        : {
            ...at,
            side: place.side,
            startLine: place.startLine ?? place.line,
            endLine: place.line,
            snippet,
          };
    return await postYokComment(view.runId, {
      place: { repo },
      audience: "agent",
      kind: place.line === null ? "global" : "comment",
      text: body,
      anchor,
    });
  } catch (error) {
    return whyNot(error);
  }
};

const TEAM_ON_GITHUB = {
  placeholder: "Comment for teammates, posted on GitHub under your name",
  send: "Post on GitHub ⌘↵",
};

const isForTeammates = (view: CodeView, place: CodePlace): boolean =>
  !isNotPushed(view, place.path) &&
  isOnGitHub(place, {
    // the patch's own, and not those opened around them
    hunks: view.files.get(place.path)?.hunks ?? null,
    moves: view.code?.pull?.moves ?? null,
  });

const commentOnCode = (view: CodeView, place: CodePlace): void =>
  openComposer({
    title: place.line === null ? `Comment on ${place.path.split("/").at(-1)}` : "Comment",
    quote: describePlace(place),
    at: { left: pointer.x, top: pointer.y },
    refusal: readAgentRefusal(),
    use: run === null ? null : describeMessageUse(run),
    team: isForTeammates(view, place) ? TEAM_ON_GITHUB : null,
    post: (audience, text) => (audience === "agent" ? askAgent : startThread)(view, place, text),
    sent: async (audience, id) => {
      if (audience === "agent") return showSentInPanel(audience, id);
      await loadThreads(view.runId, view.repo);
      return showSentInPanel(audience, findThreadId(view.repo, id));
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
        await waitForNewest(() => threadsRead);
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
  const { opened } = view;
  const range = opened !== null && opened.file.name === picked?.path ? picked.range : null;
  opened?.instance.setSelectedLines(range, { notify: false });
};

// The code on screen may have been drawn anew since a comment box opened over it.
export const clearPicked = (): void => {
  if (code !== null) markPicked(code, null);
};

const commentOnLines = (view: CodeView, path: string, range: SelectedLineRange | null): void => {
  if (range === null) return;
  commentOnCode(view, readRange(path, range));
  // a box that was open took the mark with it as it closed
  markPicked(view, { path, range });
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
const followSelectedText = (view: CodeView, path: string, box: HTMLElement): void => {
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
    markPicked(view, hasWords ? { path, range } : null);
  });
};

const commentOnFileButton = (view: CodeView, path: string): HTMLButtonElement => {
  const button = el("button", "button btn file-action file-comment", "Comment on file");
  button.type = "button";
  button.dataset.key = "comment";
  button.onclick = () => commentOnCode(view, { path, side: "new", startLine: null, line: null });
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

// The reading of a repository's code, or null when there is none to show. One that failed keeps the
// code read before it.
const findCode = (repo: string): RepoChanges | null =>
  changes.repos.find((item) => item.repo === repo && item.mergeBase !== null) ?? null;

// The lines of a card under its name.
const pullRequestLines = ({
  repo,
  url,
  branch,
  base,
}: PullRequestEntry): readonly HTMLElement[] => {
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
  const pr = withLatestState(view.pr, url);
  // Checks of a merged or closed pull request are never shown, so they are not read.
  const running = pr.state === "open" ? [markChecks(checks)] : [];
  for (const mark of running) mark.classList.add("pr-checks-sum");
  const held = findCode(repo);
  const stale =
    held === null || held.error === null
      ? []
      : [el("span", "pr-card-error", `Its code could not be read again: ${held.error}`)];
  return [
    el("span", "", pr.title),
    describeCode(pr.branch, pr.base, held),
    el("span", "pr-facts", ...running, markMerge(pr)),
    ...stale,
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
  const isStale = changesError !== null && cards.some((card) => card.kind !== "link");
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
// button. They come with where the pull request stands.
const readChecks = async (entry: PullRequestEntry): Promise<readonly PRCheck[] | string> => {
  const status = await pulls.read(entry);
  return "error" in status ? status.error : status.checks;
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

const baseOf = ({ shown, entry }: Tab): string => shown?.pr.base ?? entry.base;

const tell = (tab: Tab, text: string, refusal: Refusal | null = null): void => {
  tab.refusal = refusal;
  tab.error.textContent = text;
};

// merge is what GitHub says after the refusal.
const tellRefusal = (tab: Tab, failed: string, merge: PRStatus["merge"]): void => {
  const mayConflict = GH_PREFIX.test(failed) && !MOVED_HEAD.test(failed);
  if (mayConflict && merge === "conflicts") {
    tell(tab, `Not merged. This now conflicts with ${baseOf(tab)}.`, { kind: "conflict" });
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

// What a merge would leave out, or empty when it holds everything.
const warnOfUnpushed = (changes: RepoChanges | null): string => {
  if (changes?.pullUnread) {
    return "yok could not tell whether every change here is pushed. A change that is not pushed will not be merged.";
  }
  const left = changes?.pull?.notPushed.length ?? 0;
  if (left === 0) return "";
  return `${plural(left, "file")} ${left === 1 ? "has" : "have"} changes that are not pushed. Those changes will not be merged.`;
};

// Asks GitHub whether the merge can go out, until it knows, the time is up or the box is closed.
const drawMergeConfirm = (tab: Tab, wrap: HTMLElement): HTMLElement => {
  const { entry } = tab;
  const base = baseOf(tab);
  const choice = chosenMerge();
  const go = goButton(choice.label);
  go.onclick = () => void sendMerge(tab, wrap, go);
  const hint = el("p", "hint");
  hint.setAttribute("role", "status");
  const warning = warnOfUnpushed(tab.code);
  const box = drawConfirm(
    { label: "Confirm merge", title: `Merge #${entry.number} into ${base}?`, go },
    hint,
    ...(warning === "" ? [] : [el("p", "push-warning", warning)]),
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
  const { runId, entry } = tab;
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
  const failed = await sendPost(path, { method, head: tab.shown?.head });
  const status = failed === null ? null : await pulls.read(entry);
  setBusy(null);
  if (go.isConnected) closePops();
  if (failed !== null) {
    // the person may have opened another pull request while the merge was out
    const drawn = findDrawn(entry.url);
    if (drawn === null) return;
    tellRefusal(drawn, failed, status === null || "error" in status ? "unknown" : status.merge);
    drawMerge(drawn);
    return;
  }
  document.dispatchEvent(new Event("yok:merged"));
  // The person may have picked another pull request while the merge was out, so only the card is new.
  if (picked !== entry.repo) return readCard(runId, entry);
  await showRepo(entry.repo, true);
};

const drawMergeButton = (tab: Tab, wrap: HTMLElement): HTMLElement => {
  const base = baseOf(tab);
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
const mergeOutcome = ({ entry, queued }: Tab, shown: PullRequestView["pr"]): HTMLElement | null => {
  const pr = withLatestState(shown, entry.url);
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
      const title = `Start a run to resolve the conflicts with ${baseOf(tab)}?`;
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
  const said = noteOutcome("failed", describeConflict(baseOf(tab)));
  return el("div", "pr-conflict", said, ...drawConflictWay(tab, wrap));
};

// The merge button's place. The box of a merge being confirmed stays open as the place changes,
// since it says the same; a menu or box of what is no longer offered goes. Empty until GitHub answers,
// since a merge is pinned to the head it gives.
const drawMerge = (tab: Tab): void => {
  const wrap = tab.root.querySelector<HTMLElement>(".pr-merge");
  if (wrap === null || tab.shown === null) return;
  const shown = wrap.querySelector<HTMLElement>(":scope > :not(.pr-pop)");
  const instead = mergeOutcome(tab, tab.shown.pr) ?? drawConflict(tab, wrap);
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

const drawPullTabs = ({ root, entry, code: held }: Tab): HTMLElement =>
  drawTabs(root, `${entry.repo} #${entry.number}`, [
    { part: "description" },
    { part: "code", ...(held === null ? {} : { count: plural(listChanged(held).size, "file") }) },
    { part: "commits", ...(held === null ? {} : { count: String(held.commits.length) }) },
  ]);

// The picked pull request's tabs, with what a person does to the whole of it on the right.
const drawBar = (tab: Tab): readonly HTMLElement[] => {
  const merge = popWrap();
  merge.classList.add("pr-merge");
  const tabs = drawPullTabs(tab);
  return [el("div", "pr-bar", tabs, el("div", "pr-actions", merge)), tab.error];
};

// ---- the commits

// The commits of REPO's branch. pr is its pull request's address: only what GitHub has gets a link.
type CommitList = Readonly<{
  repo: string;
  commits: readonly Commit[];
  uncommitted: number;
  pr: string | null;
  // the newest commit GitHub has; those over it have no page there
  pushed: string | null;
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
  const { commits, uncommitted, pr, pushed } = list;
  const onGitHub = listPushed(commits, pushed);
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
    .map((commit) =>
      commitRow(commit, place, { pr: onGitHub.has(commit.sha) ? pr : null, toggle: again }),
    );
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

const newCodeView = (page: Mounted, repo: string, held: RepoChanges | null): CodeView => {
  const { root, runId } = page;
  const threads = createThreadsView({
    runId,
    repo,
    moves: new Map(held?.pull?.moves),
    hasDiff: held !== null,
    showLine: (path, at, shown) => showLine(view, path, at, shown),
    ask: async (place, text) => {
      const posted = await askAgent(view, place, text);
      if (!posted.ok) return posted.error;
      showSentInPanel("agent", posted.id);
      return null;
    },
    showCode: () => showTab(root, "code"),
  });
  const view: CodeView = {
    runId,
    repo,
    root,
    code: held,
    threads,
    files: new Map(),
    virtualizer: new Virtualizer(),
    closed: new Set(),
    previewed: new Set(kept.get(repo)?.previewed),
    chosen: new Set(kept.get(repo)?.chosen),
    urlAt: (path, side) => {
      const { text = "", fileDiff } = view.files.get(path) ?? {};
      const at = findAt(view, side);
      const name = side === "old" ? (fileDiff?.prevName ?? path) : path;
      if (at !== ON_DISK) return fileUrl(runId, repo, { at, path: name });
      // the browser keeps a picture by its address, so an edited file needs another one: git's
      // "index OLD..NEW" line names what the file holds
      const version = /^index (\S+)/m.exec(text)?.[1] ?? "";
      return fileUrl(runId, repo, { at, path: name, v: version });
    },
    whole: new Set(kept.get(repo)?.whole),
    panel: createPanel(kept.get(repo)?.panel ?? null, {
      runId,
      repo,
      openFile: (path, line) => openPath(view, path, line),
      showChanges: () => {
        closeOpened(view);
        drawPanel(view.panel);
      },
    }),
    opened: null,
    diffStyle: readDiffStyle(),
  };
  return view;
};

// Draws the code, with the places of what GitHub says of it: joinView fills those.
const drawPullRequest = (page: Mounted, entry: PullRequestEntry, queued: boolean): Tab => {
  const { root, detail } = page;
  cleanUp();
  const held = findCode(entry.repo);
  const view = newCodeView(page, entry.repo, held);
  const tab: Tab = Object.assign(view, {
    entry,
    shown: null,
    queued,
    hadConflicts: pulls.find(entry.url)?.merge === "conflicts",
    askedFor: held?.pull?.pushed ?? null,
    error: errorLine(),
    refusal: null,
  });
  current = tab;
  code = tab;
  const diffs = el("div", "pr-diffs");
  const description = el("div", "pr-desc-pane");
  const commits = el("section", "pr-commits");
  const layout = drawLayout(
    tab.panel.host,
    el("div", "pr-body", description, diffs, el("div", "pr-file"), commits),
  );
  const checks = el("section", "pr-checks");
  detail.replaceChildren(el("p", "push-line"), ...drawBar(tab), checks, layout);
  drawDescription(tab);
  drawPicked(tab);
  drawTools(tab, layout);
  showTab(root, savedTab());
  if (held === null) {
    const error = changes.repos.find(({ repo }) => repo === entry.repo)?.error ?? changesError;
    const why = error === null ? "is gone" : `could not be read (${error})`;
    const gone = `The checkout of ${entry.repo} ${why}, so its`;
    diffs.append(el("p", "empty", `${gone} changes cannot be shown.`));
    commits.append(el("p", "empty", `${gone} commits cannot be shown.`));
    return tab;
  }
  followScroll(tab, diffs);
  fillCode(tab, held, entry);
  drawThreads();
  return tab;
};

const drawDescription = (tab: Tab): void => {
  const { url, number } = tab.entry;
  const { view } = readFacts(url);
  const reading = view === null ? [el("p", "hint", `Reading pull request #${number}…`)] : [];
  const shown = readShown(url);
  tab.root
    .querySelector(".pr-desc-pane")
    ?.replaceChildren(...(shown === null ? reading : drawBody(shown)), commentButton(tab));
};

// The parts of the picked pull request that wait on its checks and on where it stands.
const drawPicked = (tab: Tab): void => {
  const { root, entry } = tab;
  const { view, checks } = readFacts(entry.url);
  const hasChecks = view === null || readShown(entry.url)?.pr.state === "open";
  const box = root.querySelector<HTMLElement>(".pr-checks");
  if (box !== null) replaceIfChanged(box, hasChecks ? drawChecks(entry.number, checks) : []);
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

// Shows the code as last read, and what GitHub says of it once it answers, which takes seconds.
const showPullRequest = async (
  page: Mounted,
  entry: PullRequestEntry,
  queued: boolean,
): Promise<void> => {
  loads += 1;
  noteFacts(entry.url, { checks: null });
  const place = findDrawn(entry.url) === null ? null : readCodeScroll();
  const hasCode = findCode(entry.repo) !== null;
  if (!hasCode) showNote(page, `Reading pull request #${entry.number}…`);
  const tab = hasCode ? drawPullRequest(page, entry, queued) : null;
  const joined = joinPullRequest(page, entry, queued);
  threadsRead = joined.then((isRead) => (isRead ? loadThreads(page.runId, entry.repo) : undefined));
  if (tab === null) {
    await joined;
    return;
  }
  await reopenKept(tab);
  showPlaceAgain(place);
};

// Answers whether GitHub could be read and nothing else shows by now.
const joinPullRequest = async (
  page: Mounted,
  entry: PullRequestEntry,
  queued: boolean,
): Promise<boolean> => {
  const load = loads;
  const view = await readView(page.runId, entry.repo);
  await refreshQuestions();
  if (load !== loads) return false;
  noteFacts(entry.url, { view });
  const drawn = findDrawn(entry.url);
  if ("error" in view) {
    if (drawn === null) showNote(page, view.error);
    else showUnread(drawn, view.error);
    return false;
  }
  if (drawn !== null) joinView(drawn, view);
  // reading the pull request fetched the commits that the code is compared with
  await tryReadChanges(page.runId, true);
  if (load !== loads) return false;
  drawStrip();
  if (drawn !== null && findCode(entry.repo) !== null) {
    void followPullRequest(entry);
    return true;
  }
  const tab = drawPullRequest(page, entry, queued);
  joinView(tab, view);
  await reopenKept(tab);
  return true;
};

const showUnread = (tab: Tab, error: string): void => {
  tell(tab, error);
  drawDescription(tab);
  drawPicked(tab);
};

// What GitHub says of the pull request on screen, around its code, which stays as it is.
const joinView = (tab: Tab, view: PullRequestView): void => {
  const { entry } = tab;
  tab.shown = view;
  tell(tab, "");
  drawDescription(tab);
  drawPicked(tab);
  if (view.pr.state !== "open") return;
  // Checks load on their own, so a slow CI host never holds the merge button.
  void readChecks(entry).then((checks) => {
    noteFacts(entry.url, { checks });
    if (current === tab) drawPicked(tab);
  });
};

// A push is what resolves most conflicts, and a merge goes out only at the head on screen: it would
// be refused until the person pressed Refresh. Answers whether GitHub could be read.
const followHead = async (tab: Tab): Promise<boolean> => {
  const { entry, runId } = tab;
  const load = loads;
  const view = await readView(runId, entry.repo);
  await refreshQuestions();
  if (load !== loads || current !== tab || "error" in view) return false;
  tab.hadConflicts = false;
  if (view.head === tab.shown?.head) return true;
  noteFacts(entry.url, { view });
  // a box that asks about a merge asked it of the head before this one
  closePops();
  joinView(tab, view);
  threadsRead = loadThreads(runId, entry.repo);
  return true;
};

const PUSH_READS = 5;

// Follows the agent's push of the commit PUSHED. GitHub may name the new head some seconds late, so it
// is asked a few times. It may also never name PUSHED, with a teammate's commits on top, so only a
// failed read is made again with the next state of the code.
const followPush = async (tab: Tab, pushed: string): Promise<void> => {
  tab.askedFor = pushed;
  let isRead = false;
  for (let reads = 0; reads < PUSH_READS; reads += 1) {
    if (reads > 0) await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    if (current !== tab || tab.askedFor !== pushed) return;
    isRead = await followHead(tab);
  }
  if (!isRead) tab.askedFor = null;
};

// A pull request that is not on screen is read once, for its card alone.
const readCard = async (runId: string, entry: PullRequestEntry): Promise<void> => {
  const { repo, url } = entry;
  const view = await readView(runId, repo);
  noteFacts(url, { view });
  if ("error" in view) return;
  void loadThreads(runId, repo);
  if (view.pr.state === "open") noteFacts(url, { checks: await readChecks(entry) });
};

// ---- a worktree's changes, until its pull request exists

// Draws only the files whose part of the patch changed, or whether it is pushed, so the open file, the
// folded files and the scroll place stay.
const updateFiles = (view: CodeView, next: RepoChanges, diffs: HTMLElement): void => {
  const files = inListOrder(splitPatch(next.patch), next.files);
  const kept = new Set(files.map(({ fileDiff }) => fileDiff.name));
  const wasNotPushed = new Set(view.code?.pull?.notPushed);
  const pictures = (): string => {
    const shown = [...view.files.values()].filter(({ kind }) => kind === "image");
    return shown.map(({ text }) => text).join("");
  };
  const before = pictures();
  view.code = next;
  for (const [path, { instance, box }] of view.files) {
    if (kept.has(path)) continue;
    instance.cleanUp();
    (box.closest(".file-place") ?? box).remove();
    view.files.delete(path);
    view.closed.delete(path);
    view.previewed.delete(path);
    view.whole.delete(path);
  }
  for (const [at, file] of files.entries()) {
    const path = file.fileDiff.name;
    const drawn = view.files.get(path);
    if (drawn !== undefined && drawn.text !== file.text) {
      view.files.set(path, { ...drawn, ...file });
      const hasLines = file.hunks.length > 0;
      const isPicked = hasLines && view.chosen.has(path);
      if (!isPicked && opensOnPreview(file.kind, hasLines)) view.previewed.add(path);
      else if (!isPicked) view.previewed.delete(path);
    }
    const isMoved = wasNotPushed.has(path) !== isNotPushed(view, path);
    if (drawn !== undefined && (drawn.text !== file.text || isMoved)) redraw(view, path);
    const place = drawn?.box.closest<HTMLElement>(".file-place") ?? drawCommentedFile(view, file);
    if (diffs.children[at] !== place) diffs.insertBefore(place, diffs.children[at] ?? null);
  }
  if (pictures() === before) return;
  // a document may show one of them
  for (const [path, { kind, preview }] of view.files) {
    if (kind !== "markdown") continue;
    previewedFrom.delete(preview);
    updatePreview(view, path);
  }
};

// Says over the code how it differs from the pull request; nothing when it does not.
const describePush = (
  { pull, pullUnread }: RepoChanges,
  { number, url }: PullRequestEntry,
): readonly HTMLElement[] => {
  const say = (words: string): HTMLElement => el("span", "", words);
  if (pullUnread) return [say(`yok could not compare the code here with pull request #${number}.`)];
  if (pull === null) return [];
  const { behind, notPushed } = pull;
  const files = notPushed.length;
  const own = `${plural(files, "file")} here ${files === 1 ? "is" : "are"} not pushed to pull request #${number}. `;
  const theirs = `Pull request #${number} has ${plural(behind, "commit")} that ${behind === 1 ? "is" : "are"} not here. `;
  const link = Object.assign(el("a", "link", "See its commits on GitHub"), {
    href: `${url}/commits`,
    target: "_blank",
    rel: "noreferrer",
  });
  return [...(files === 0 ? [] : [say(own)]), ...(behind === 0 ? [] : [say(theirs), link])];
};

// The changed files, and those put back as they were before the run while the pull request still
// changes them.
const listChanged = ({ files, pull }: RepoChanges): ReadonlyMap<string, ListedFile> => {
  const notPushed = new Set(pull?.notPushed);
  const paths = new Set(files.map(({ path }) => path));
  const undone = [...notPushed].filter((path) => !paths.has(path));
  return new Map<string, ListedFile>([
    ...files.map((file) => {
      const isNotPushed = notPushed.has(file.path);
      return [file.path, { path: file.path, counts: file, isNotPushed }] as const;
    }),
    ...undone.map((path) => [path, { path, counts: null, isNotPushed: true }] as const),
  ]);
};

// Fills the view with a reading of its code, the first one or a newer one. entry: its pull request.
const fillCode = (view: CodeView, next: RepoChanges, entry: PullRequestEntry | null): void => {
  const part = (name: string) => view.root.querySelector<HTMLElement>(name);
  const [diffs, commits, line] = [".pr-diffs", ".pr-commits", ".push-line"].map(part);
  if (diffs) updateFiles(view, next, diffs);
  view.panel.changed = listChanged(next);
  drawPanel(view.panel);
  void loadFiles(view.panel);
  void searchCode(view.panel);
  void followOpened(view);
  const { repo, uncommitted, pull } = next;
  const list = { repo, uncommitted, commits: next.commits, pr: entry?.url ?? null };
  if (commits) updateCommits(commits, { ...list, pushed: pull?.pushed ?? null });
  if (line && entry !== null) replaceIfChanged(line, describePush(next, entry));
};

const drawChangesTabs = (root: HTMLElement, { repo, files, commits }: RepoChanges): HTMLElement =>
  drawTabs(root, repo, [
    { part: "code", count: plural(files.length, "file") },
    { part: "commits", count: String(commits.length) },
  ]);

const showChanges = (page: Mounted, shown: RepoChanges): void => {
  const { root, detail } = page;
  const { repo, gone, error, files, commits } = shown;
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
  if (bar) redrawButtons(bar, [drawChangesTabs(root, shown)]);
  fillCode(code, shown, null);
  drawThreads();
};

const drawChanges = (page: Mounted, shown: RepoChanges): void => {
  const { root, detail } = page;
  cleanUp();
  const view = newCodeView(page, shown.repo, shown);
  code = view;
  const diffs = el("div", "pr-diffs");
  const layout = drawLayout(
    view.panel.host,
    el("div", "pr-body", diffs, el("div", "pr-file"), el("section", "pr-commits")),
  );
  layout.dataset.changes = shown.repo;
  detail.replaceChildren(el("div", "pr-bar", drawChangesTabs(root, shown)), layout);
  drawTools(view, layout);
  followScroll(view, diffs);
  fillCode(view, shown, null);
  drawThreads();
  void reopenKept(view);
};

// ---- which repository shows

let loading: Promise<void> = Promise.resolve();

// Resolves once the newest load that READ names has ended: one that a newer one overtook ends with
// nothing shown.
const waitForNewest = async (read: () => Promise<void>): Promise<void> => {
  const last = read();
  await last.catch(() => undefined);
  if (last !== read()) await waitForNewest(read);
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

// One that cannot be read just now keeps the code already on screen.
const readRepoChanges = async (
  runId: string,
  { repo, version }: RepoSummary,
): Promise<HeldChanges> => {
  const held = changes.repos.find((item) => item.repo === repo);
  if (held?.version === version) return held;
  const res = await askCode(runId, repo, "changes");
  const read = { ...((await res.json()) as RepoChanges), version: readTag(res) };
  if (read.error === null || held === undefined) return read;
  return { ...held, error: read.error, version: read.version };
};

// Keeps the last read when nothing changed since, or when this one fails.
const readChanges = async (runId: string, isAnew: boolean): Promise<void> => {
  const headers = {
    "if-none-match": changes.etag,
    ...(isAnew ? { "cache-control": "no-cache" } : {}),
  };
  const res = await fetchSignedIn(`/runs/${encodeURIComponent(runId)}/changes`, { headers });
  changesError = res.ok || res.status === 304 ? null : await res.text();
  if (!res.ok) return;
  const { etag, repos } = (await res.json()) as ChangesSummary;
  const shown = repos.filter(({ version }) => version !== null);
  changes = {
    repos: await Promise.all(shown.map((item) => readRepoChanges(runId, item))),
    etag,
  };
};

// A connection can also drop while a body, which may hold a whole patch, is on its way. Only the server's
// own refusal has a cause.
const tryReadChanges = (runId: string, isAnew = false): Promise<void> =>
  readChanges(runId, isAnew).catch((error: Error) => {
    changesError = error.cause === undefined ? "the yok server did not answer" : error.message;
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
  if (isReadingChanges) return;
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
  if (shown.kind === "changes") return showChanges(mounted, shown.changes);
  if (shown.kind === "pull-request") await followPullRequest(shown.entry);
};

// The code of the pull request on screen was read again. A push brings a new head, whose state,
// checks and comments GitHub is asked for.
const followPullRequest = async ({ repo }: PullRequestEntry): Promise<void> => {
  const tab = current;
  const next = findCode(repo);
  if (tab === null || tab.entry.repo !== repo || next === null) return;
  if (tab.code === null) return showRepo(repo);
  tab.threads.moves = new Map(next.pull?.moves);
  fillCode(tab, next, tab.entry);
  const tabs = tab.root.querySelector<HTMLElement>(".pr-tabs");
  if (tabs !== null) replaceIfChanged(tabs, [...drawPullTabs(tab).childNodes]);
  drawThreads();
  const pushed = next.pull?.pushed;
  // GitHub's first answer is still on its way
  if (tab.shown === null) return;
  if (pushed === undefined || pushed === tab.shown.head || pushed === tab.askedFor) return;
  await followPush(tab, pushed);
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
  return { repo: picked, tab: readTab(mounted.root), path: code?.panel.current?.path ?? null };
};

// Shows REPO and answers whether the reader is still there: IS_CURRENT says no once they pressed
// something else. Only the tab's first read puts its frame on the page, so a load that overtook that
// one would draw where nobody sees it.
export const openRepo = async (repo: string, isCurrent: () => boolean): Promise<boolean> => {
  const isListed = mounted?.detail.isConnected && cards.some((card) => card.repo === repo);
  if (!isListed) await waitForNewest(() => loading);
  if (!isCurrent()) return false;
  if (picked !== repo) await showRepo(repo);
  if (code === null) await waitForNewest(() => loading);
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
  const { path } = place;
  if (path !== null && !code.files.has(path)) return openFile(code, path);
  closeOpened(code, true);
  if (path !== null && toFile) return showChange(code, path);
  markFile(code.panel, path);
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

// A file the reader asked for has a place of its own.
const showPlaceAgain = (place: CodeScroll | null): void => {
  if (place !== null && code?.panel.current === null) showCodeScroll(place);
};

export const showCodeScroll = ({ path, past }: CodeScroll): void => {
  const box = code?.files.get(path)?.box;
  // a whole file has to be read before it is as tall as it was
  const frames = code?.whole.has(path) ? 120 : 30;
  if (box !== undefined) bringToTop(box, { past, frames });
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
  await waitForNewest(() => threadsRead);
  if (isCurrent() && code !== null) await goToMark(code.threads, id);
};

/// <reference lib="dom" />
import {
  FileDiff,
  type FileDiffLoadedFiles,
  type FileDiffMetadata,
  getFiletypeFromFileName,
  parsePatchFiles,
  registerCustomTheme,
  setLanguageOverride,
} from "@pierre/diffs";
import { fetchSignedIn } from "./page-shared.ts";
import { bundledLanguages } from "./pr-page-languages.ts";
import {
  annotateLines,
  createThreadsView,
  el,
  loadThreads,
  type ThreadAnnotation,
  type ThreadsView,
} from "./pr-threads.ts";
import type { PullRequestEntry, PullRequestFile, PullRequestView } from "./pull-request-routes.ts";

// The bundle carries these two themes only; scripts/build-pr-page.ts leaves the catalog out.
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
};

const DIFF_STYLE_KEY = "yok-viewer:diff-style";
const pickedKey = (runId: string): string => `yok-viewer:pull-request:${runId}`;

let mounted: Readonly<{ root: HTMLElement; runId: string }> | null = null;
let current: Tab | null = null;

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

// ---- the description and the tree

const drawDescription = ({ pr, descriptionHtml }: PullRequestView): HTMLElement => {
  const body = el("div", "doc pr-desc-body");
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", "Pull request description");
  // rendered by the server with HTML off
  body.innerHTML = descriptionHtml || '<p class="hint">No description.</p>';
  for (const link of body.querySelectorAll("a")) {
    if (link.protocol === "https:") Object.assign(link, { target: "_blank", rel: "noreferrer" });
    else link.removeAttribute("href");
  }
  const summary = el("summary", "", `${pr.title} · opened by ${pr.author ?? "ghost"}`);
  const box = el("details", "card pr-desc", summary, body);
  box.open = true;
  return box;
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

const commentOnFileButton = (): HTMLButtonElement => {
  const button = el("button", "btn ghost", "Comment on file");
  button.type = "button";
  button.disabled = true;
  button.title = "Commenting on a file is not available yet";
  return button;
};

const readFileAt = async (tab: Tab, commit: string, path: string): Promise<string> => {
  const query = new URLSearchParams({ commit, path });
  const repo = encodeURIComponent(tab.entry.repo);
  const res = await fetchSignedIn(`/runs/${tab.runId}/pull-requests/${repo}/file?${query}`);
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
    loadDiffFiles: (diff) => loadWholeFiles(tab, mergeBase, diff),
    renderHeaderPrefix: (diff) => foldButton(tab, diff.name),
    renderHeaderMetadata: () => commentOnFileButton(),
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

// ---- the top bar

const repoPicker = (tab: Tab, entries: readonly PullRequestEntry[]): HTMLSelectElement => {
  const options = entries.map(
    (pr) => new Option(`${pr.repo} · #${pr.number} · ${pr.branch} → ${pr.base}`, pr.repo),
  );
  const select = el("select", "btn repo-pick", ...options);
  select.setAttribute("aria-label", "Repository and pull request");
  select.value = tab.entry.repo;
  select.addEventListener("change", () => {
    const picked = entries.find((pr) => pr.repo === select.value);
    if (picked !== undefined) void showPullRequest(tab.root, tab.runId, entries, picked);
  });
  return select;
};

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

// Refresh draws the PR again the way the picker does, so a new head is pinned before its threads
// are read and those made on the old head move to Outdated.
const refreshButton = (tab: Tab, entries: readonly PullRequestEntry[]): HTMLButtonElement => {
  const button = el("button", "btn", "Refresh");
  button.type = "button";
  button.title = "Read the pull request and its comments from GitHub again";
  button.addEventListener("click", () => {
    void showPullRequest(tab.root, tab.runId, entries, tab.entry);
  });
  return button;
};

const drawToolbar = (
  tab: Tab,
  entries: readonly PullRequestEntry[],
  layout: HTMLElement,
): HTMLElement => {
  const { pr, files } = tab.shown;
  const added = files.reduce((sum, file) => sum + file.additions, 0);
  const removed = files.reduce((sum, file) => sum + file.deletions, 0);
  const title =
    entries.length > 1
      ? repoPicker(tab, entries)
      : el("span", "doc-path", `#${pr.number} ${pr.branch} → ${pr.base}`);
  const counts = `${files.length} file${files.length === 1 ? "" : "s"} · +${added} −${removed}`;
  return el(
    "div",
    "pr-bar",
    title,
    el("span", "hint", counts),
    el("span", "spacer"),
    styleButtons(tab),
    tab.threads.toggle,
    foldAllButton(tab),
    panelButton(layout, "no-files", "files", "files"),
    panelButton(layout, "no-threads", "threads", "comments panel"),
    refreshButton(tab, entries),
  );
};

// ---- the tab

const showPullRequest = async (
  root: HTMLElement,
  runId: string,
  entries: readonly PullRequestEntry[],
  entry: PullRequestEntry,
): Promise<void> => {
  localStorage.setItem(pickedKey(runId), entry.repo);
  showMessage(root, `Reading pull request #${entry.number}…`);
  const res = await fetchSignedIn(`/runs/${runId}/pull-requests/${encodeURIComponent(entry.repo)}`);
  if (!res.ok) return showMessage(root, await res.text());
  const shown = (await res.json()) as PullRequestView;
  const diffStyle = localStorage.getItem(DIFF_STYLE_KEY) === "unified" ? "unified" : "split";
  const threads = createThreadsView({
    runId,
    repo: entry.repo,
    root,
    toggle: iconButton("comments", "Hide comments in code"),
    openFile: (path) => setOpen(tab, path, true),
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
  };
  root.classList.remove("no-code-comments");
  current = tab;
  const diffs = el("div", "pr-diffs");
  const content = el("div", "pr-body", drawDescription(shown), threads.prSlot, diffs);
  const tree = el("ul", "file-list", ...treeItems(tab, buildTree(shown.files)));
  const files = el("nav", "pr-files", el("div", "side-label", "Files changed"), tree);
  const layout = el("div", "pr-layout", files, content, threads.panel);
  root.replaceChildren(drawToolbar(tab, entries, layout), layout);
  if (!shown.checkout || shown.mergeBase === null) {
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
  const res = await fetchSignedIn(`/runs/${runId}/pull-requests`);
  if (!res.ok) return showMessage(root, await res.text());
  const { pullRequests } = (await res.json()) as { pullRequests: readonly PullRequestEntry[] };
  const saved = localStorage.getItem(pickedKey(runId));
  const entry = pullRequests.find((pr) => pr.repo === saved) ?? pullRequests[0];
  if (entry === undefined) return showMessage(root, "This run has no pull request.");
  await showPullRequest(root, runId, pullRequests, entry);
};

export const mountPullRequestTab = async (root: HTMLElement, runId: string): Promise<void> => {
  mounted = { root, runId };
  await refreshPullRequestTab();
};

/// <reference lib="dom" />
import { el } from "./comment-card.ts";
import {
  buildFileTree,
  type CodeQuery,
  type FileTree,
  fetchSignedIn,
  findPaths,
  lineIcon,
  markWords,
  replaceIfChanged,
  splitFound,
} from "./page-shared.ts";
import { takeStep } from "./pr-threads.ts";
import type { CodeMatch, CodeMatches, CommentAnchor } from "./repo-code.ts";

const codeUrl = (runId: string, repo: string, what: string): string =>
  `/runs/${encodeURIComponent(runId)}/code/${encodeURIComponent(repo)}/${what}`;

export type Side = "old" | "new";

// A file at a commit, by its whole id, or on disk.
export const ON_DISK = "worktree";
export type FileAt = Readonly<{ at: string; path: string }>;

// Where a file is read, by a picture or a player too. v: names what a file on disk holds, for the browser.
export const fileUrl = (
  runId: string,
  repo: string,
  file: FileAt & Readonly<{ v?: string }>,
): string => codeUrl(runId, repo, `file?${new URLSearchParams(file)}`);

// Asks for WHAT of the code of a run's repository. Throws the server's words, caused by its status.
export const askCode = async (
  runId: string,
  repo: string,
  what: string,
  init: RequestInit = {},
): Promise<Response> => {
  const res = await fetchSignedIn(codeUrl(runId, repo, what), init);
  if (!res.ok) throw new Error(await res.text(), { cause: res.status });
  return res;
};

const MAX_TEXT_BYTES = 2_000_000;

// The text of a file, to show as lines or to draw. The server sends any file whole, so one too big for
// the page is stopped on its way.
export const readText = async ({ body }: Response): Promise<string> => {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    chunks.push(read.value);
    size += read.value.length;
    if (size <= MAX_TEXT_BYTES) continue;
    await reader.cancel();
    throw new Error("This file is over 2 MB, too big to show.");
  }
  const text = await new Blob(chunks).text();
  if (text.includes("\0")) throw new Error("This is a binary file.");
  return text;
};

// A whole file, as text.
export const readCode = async (runId: string, repo: string, file: FileAt): Promise<string> =>
  readText(await askCode(runId, repo, `file?${new URLSearchParams(file)}`));

// Names the code as it is now for a comment, with the lines the comment is on.
export const nameCode = async (
  runId: string,
  repo: string,
  place: Readonly<{
    side: Side;
    path: string;
    oldPath: string | undefined;
    lines: Readonly<{ first: number; text: readonly (string | null)[] }> | null;
    isForTeam: boolean;
  }>,
): Promise<CommentAnchor> => {
  const headers = { "content-type": "application/json" };
  const init = { method: "POST", headers, body: JSON.stringify(place) };
  return (await askCode(runId, repo, "anchor", init)).json() as Promise<CommentAnchor>;
};

// ---- the list of files beside the code

// counts are null for a file with no change to show, though it is not pushed: one that was put back as
// it was before the run
export type ListedFile = Readonly<{
  path: string;
  counts: Readonly<{ additions: number; deletions: number }> | null;
  isNotPushed: boolean;
}>;
type TreeFile = Readonly<{ path: string; additions: number; deletions: number }>;

export type FilePanel = {
  readonly host: HTMLElement;
  readonly runId: string;
  readonly repo: string;
  changed: ReadonlyMap<string, ListedFile>;
  // every file of the repository, null until they are read, or why they could not be
  all: FileTree<TreeFile> | Readonly<{ error: string }> | null;
  names: readonly string[] | null;
  // whether the list keeps to the changed files
  isFiltered: boolean;
  // the folders closed among the changed files, and those open among all of them
  readonly closed: Set<string>;
  readonly open: Set<string>;
  // the file the reader is in, with the line they were brought to and what was looked for then
  current: Readonly<{ path: string; line: number | null; query: CodeQuery }> | null;
  // the marked file has still to be brought into sight, once the list is there to scroll
  isToShow: boolean;
  // what is looked for, in place of the list while there is any, and the lines that hold it: null
  // while they are read
  query: CodeQuery;
  found: CodeMatches | Readonly<{ error: string }> | null;
  // the search under way, which the next one stops
  searching: AbortController | null;
  showsAllNames: boolean;
  readonly openFile: (path: string, line: number | null) => unknown;
  // the reader asks for the changed files alone
  readonly showChanges: () => unknown;
};

// Buttons are drawn again while a person may be on one of them, each named by data-key; the focus stays
// where it was.
export const redrawButtons = (host: HTMLElement, children: readonly Node[]): void => {
  const focused = document.activeElement;
  const isInside = focused instanceof HTMLElement && host.contains(focused);
  const key = isInside ? focused.dataset.key : undefined;
  replaceIfChanged(host, children);
  if (key === undefined) return;
  host
    .querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
    ?.focus({ preventScroll: true });
};

// A file that is not on GitHub as it is here.
export const pushMark = (className: string, words: string): HTMLElement => {
  const mark = el("span", className, words);
  mark.title = "Not pushed to the pull request yet";
  return mark;
};

// What the list says of a changed file: among the changed ones how much, among all of them that it is.
const fileMarks = (panel: FilePanel, path: string): readonly HTMLElement[] => {
  const file = panel.changed.get(path);
  if (file === undefined) return [];
  const { counts, isNotPushed } = file;
  const pushed = isNotPushed ? [pushMark("push-dot", "")] : [];
  if (counts === null) return pushed;
  if (!panel.isFiltered) return [...pushed, el("span", "changed-mark", "M")];
  const { additions, deletions } = counts;
  return [...pushed, el("span", "add", `+${additions}`), el("span", "rem", `−${deletions}`)];
};

const fileItem = (panel: FilePanel, { path }: TreeFile, depth: number): HTMLLIElement => {
  const name = el("span", "name", path.split("/").at(-1) ?? path);
  const button = el("button", "file-btn", name, ...fileMarks(panel, path));
  button.type = "button";
  button.title = path;
  button.style.setProperty("--depth", String(depth));
  button.dataset.key = path;
  button.setAttribute("aria-current", String(panel.current?.path === path));
  button.onclick = () => takeStep(() => panel.openFile(path, null));
  return el("li", "", button);
};

// A folder's own line, then what is in it, one step further right. What a closed folder holds is not
// drawn: a repository can have a hundred thousand files.
const folderItem = (panel: FilePanel, tree: FileTree<TreeFile>, depth: number): HTMLLIElement => {
  const isOpen = panel.isFiltered ? !panel.closed.has(tree.path) : panel.open.has(tree.path);
  const button = el("button", "folder", lineIcon("folder"), tree.name);
  button.type = "button";
  button.dataset.key = tree.path;
  button.style.setProperty("--depth", String(depth));
  button.setAttribute("aria-expanded", String(isOpen));
  button.onclick = () => {
    const flipped = panel.isFiltered ? panel.closed : panel.open;
    if (!flipped.delete(tree.path)) flipped.add(tree.path);
    drawPanel(panel);
  };
  const inside = isOpen ? [el("ul", "file-list", ...treeItems(panel, tree, depth + 1))] : [];
  return el("li", "", button, ...inside);
};

const treeItems = (
  panel: FilePanel,
  { folders, files }: FileTree<TreeFile>,
  depth: number,
): readonly HTMLLIElement[] => [
  ...folders.map((folder) => folderItem(panel, folder, depth)),
  ...files.map((file) => fileItem(panel, file, depth)),
];

const listChanged = ({ changed }: FilePanel): FileTree<TreeFile> =>
  buildFileTree(
    [...changed.values()].map(({ path, counts }) => ({
      path,
      additions: counts?.additions ?? 0,
      deletions: counts?.deletions ?? 0,
    })),
  );

// ---- search

const NAMES_SHOWN = 6;

const plainButton = (
  className: string,
  ...inside: readonly (Node | string)[]
): HTMLButtonElement => {
  const button = el("button", className, ...inside);
  button.type = "button";
  return button;
};

const drawWords = (pieces: ReturnType<typeof markWords>): readonly HTMLElement[] =>
  pieces.map(({ text, isFound }) => el(isFound ? "mark" : "span", "", text));

const groupHead = (label: string, count: string): HTMLElement =>
  el("div", "found-head", el("span", "", label), el("span", "", count));

const nameItem = (panel: FilePanel, path: string): HTMLButtonElement => {
  // names match as plain words, whatever the switches say
  const query = { text: panel.query.text, isExact: false, isRegex: false };
  const button = plainButton(
    "file-btn found-name",
    el("span", "found-path", el("span", "", el("bdi", "", ...drawWords(markWords(path, query))))),
    ...fileMarks({ ...panel, isFiltered: false }, path),
  );
  button.title = path;
  button.dataset.key = `name-${path}`;
  button.setAttribute("aria-current", String(panel.current?.path === path && !panel.current.line));
  button.onclick = () => takeStep(() => panel.openFile(path, null));
  return button;
};

const matchItem = (panel: FilePanel, { path, line, text }: CodeMatch): HTMLButtonElement => {
  const words = el("span", "found-words", ...drawWords(splitFound(text, panel.query)));
  const button = plainButton("found-line", el("span", "found-number", String(line)), words);
  button.title = `${path}:${line}`;
  button.dataset.key = `line-${path}:${line}`;
  const { current } = panel;
  button.setAttribute("aria-current", String(current?.path === path && current.line === line));
  button.onclick = () => takeStep(() => panel.openFile(path, line));
  return button;
};

// In place of the files while there are none to show.
const sayUnlisted = (all: FilePanel["all"]): HTMLElement => {
  const isFailed = all !== null && "error" in all;
  return el(
    "p",
    "empty",
    isFailed ? `The files could not be read: ${all.error}` : "Reading the files…",
  );
};

const drawFoundNames = (panel: FilePanel): readonly HTMLElement[] => {
  if (panel.names === null) return [groupHead("Files", ""), sayUnlisted(panel.all)];
  const changed = new Set(panel.changed.keys());
  const names = findPaths(panel.names, panel.query.text, changed);
  const isCut = !panel.showsAllNames && names.length > NAMES_SHOWN + 1;
  const shown = names.slice(0, isCut ? NAMES_SHOWN : 200);
  const more = plainButton("found-more link", `Show ${Math.min(names.length, 200)} names`);
  more.dataset.key = "all-names";
  more.onclick = () => {
    panel.showsAllNames = true;
    drawPanel(panel);
  };
  return [
    groupHead("Files", String(names.length)),
    ...shown.map((path) => nameItem(panel, path)),
    ...(isCut ? [more] : []),
  ];
};

const describeFound = ({ matches, isCut }: CodeMatches, files: number): string => {
  if (matches.length === 0) return isCut ? "" : "0";
  const lines = `${isCut ? "first " : ""}${matches.length.toLocaleString()}`;
  return `${lines} in ${files} ${files === 1 ? "file" : "files"}`;
};

const sayNone = ({ isCut }: CodeMatches): string =>
  isCut
    ? "The search took too long. Try words that stand in fewer places."
    : "No line of code matches.";

const drawFoundLines = (panel: FilePanel): readonly HTMLElement[] => {
  const { found } = panel;
  if (found === null) return [groupHead("Text", ""), el("p", "empty", "Searching…")];
  if ("error" in found) return [groupHead("Text", ""), el("p", "empty", found.error)];
  const byFile = [...Map.groupBy(found.matches, ({ path }) => path)].toSorted(
    ([a], [b]) => Number(panel.changed.has(b)) - Number(panel.changed.has(a)),
  );
  return [
    groupHead("Text", describeFound(found, byFile.length)),
    ...byFile.flatMap(([path, matches]) => [
      el(
        "div",
        "found-file",
        el("span", "", path),
        ...fileMarks({ ...panel, isFiltered: false }, path),
      ),
      ...matches.map((match) => matchItem(panel, match)),
    ]),
    ...(found.matches.length === 0 ? [el("p", "empty", sayNone(found))] : []),
  ];
};

// Finds the lines that hold the query. The words are sent once the person stops typing.
export const searchCode = async (panel: FilePanel): Promise<void> => {
  panel.searching?.abort();
  const { text, isExact, isRegex } = panel.query;
  if (text === "") return;
  const searching = new AbortController();
  panel.searching = searching;
  const { signal } = searching;
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (signal.aborted) return;
  const asked = {
    q: text,
    ...(isExact ? { case: "1" } : {}),
    ...(isRegex ? { regex: "1" } : {}),
  };
  const found = await askCode(panel.runId, panel.repo, `search?${new URLSearchParams(asked)}`, {
    signal,
  })
    .then(async (res) => (await res.json()) as CodeMatches)
    .catch((error: Error) => ({ error: error.message }));
  if (signal.aborted) return;
  panel.found = found;
  drawPanel(panel);
};

const changeQuery = (panel: FilePanel, change: Partial<CodeQuery>): void => {
  panel.query = { ...panel.query, ...change };
  // the list comes back in place of what was found
  panel.isToShow = true;
  panel.found = null;
  panel.showsAllNames = false;
  drawPanel(panel);
  void searchCode(panel);
};

const switchButton = (
  panel: FilePanel,
  part: "isExact" | "isRegex",
  label: string,
  tip: string,
): HTMLButtonElement => {
  const button = plainButton("find-switch", label);
  button.title = tip;
  button.setAttribute("aria-label", tip);
  button.setAttribute("aria-pressed", String(panel.query[part]));
  button.onclick = () => {
    const isOn = !panel.query[part];
    button.setAttribute("aria-pressed", String(isOn));
    changeQuery(panel, { [part]: isOn });
  };
  return button;
};

const findBox = (panel: FilePanel): HTMLElement => {
  const input = Object.assign(el("input"), {
    type: "search",
    placeholder: "Search files and code",
    spellcheck: false,
    value: panel.query.text,
  });
  input.setAttribute("aria-label", "Search files and code");
  input.oninput = () => changeQuery(panel, { text: input.value });
  const clear = plainButton("find-switch find-clear", "×");
  clear.title = "Clear";
  clear.setAttribute("aria-label", "Clear");
  clear.onclick = () => {
    input.value = "";
    changeQuery(panel, { text: "" });
    input.focus();
  };
  return el(
    "div",
    "find-box",
    input,
    clear,
    switchButton(panel, "isExact", "Aa", "Match case"),
    switchButton(panel, "isRegex", ".*", "Regular expression"),
  );
};

// ---- the panel

const drawTree = (panel: FilePanel): readonly HTMLElement[] => {
  const tree = panel.isFiltered ? listChanged(panel) : panel.all;
  if (tree === null || "error" in tree) return [sayUnlisted(tree)];
  return [el("ul", "file-list", ...treeItems(panel, tree, 0))];
};

const filterButton = (
  panel: FilePanel,
  isFiltered: boolean,
  label: string,
  count: number | null,
): HTMLButtonElement => {
  const counted = count === null ? [] : [" ", el("span", "pr-counts", String(count))];
  const button = el("button", "pr-tab", label, ...counted);
  button.type = "button";
  button.dataset.key = label;
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", String(panel.isFiltered === isFiltered));
  button.onclick = () => {
    panel.isFiltered = isFiltered;
    if (isFiltered) return takeStep(panel.showChanges);
    drawPanel(panel);
  };
  return button;
};

// Brings the marked file into sight once, so the reader's own scrolling stays after that.
const showMarked = (panel: FilePanel, tree: HTMLElement): void => {
  if (!panel.isToShow || tree.clientHeight === 0 || tree.querySelector("li") === null) return;
  panel.isToShow = false;
  const row = tree.querySelector('.file-btn[aria-current="true"]')?.getBoundingClientRect();
  const view = tree.getBoundingClientRect();
  if (row === undefined || (row.top >= view.top && row.bottom <= view.bottom)) return;
  tree.scrollTop += row.top - view.top - view.height / 3;
};

// The parts keep their place, so the list stays where it was scrolled as it is drawn again.
export const drawPanel = (panel: FilePanel): void => {
  const [, filter, tree] = panel.host.children;
  if (!(filter instanceof HTMLElement && tree instanceof HTMLElement)) return;
  const isSearch = panel.query.text !== "";
  filter.hidden = isSearch;
  if (isSearch) {
    redrawButtons(tree, [...drawFoundNames(panel), ...drawFoundLines(panel)]);
    return;
  }
  redrawButtons(filter, [
    filterButton(panel, true, "Changed", panel.changed.size),
    filterButton(panel, false, "All files", panel.names?.length ?? null),
  ]);
  redrawButtons(tree, drawTree(panel));
  showMarked(panel, tree);
};

// BEFORE is the panel this one takes the place of, whose list stays as the reader had it.
export const createPanel = (
  before: FilePanel | null,
  parts: Pick<FilePanel, "runId" | "repo" | "openFile" | "showChanges">,
): FilePanel => {
  const filter = el("div", "file-filter");
  filter.setAttribute("role", "tablist");
  filter.setAttribute("aria-label", "Which files");
  const host = el("nav", "pr-files", filter, el("div", "file-tree"));
  host.setAttribute("aria-label", "Files");
  const panel: FilePanel = {
    ...parts,
    host,
    changed: before?.changed ?? new Map(),
    all: before?.all ?? null,
    names: before?.names ?? null,
    isFiltered: before?.isFiltered ?? true,
    closed: new Set(before?.closed),
    open: new Set(before?.open),
    current: null,
    isToShow: false,
    query: before?.query ?? { text: "", isExact: false, isRegex: false },
    found: before?.found ?? null,
    searching: null,
    showsAllNames: false,
  };
  host.prepend(findBox(panel));
  return panel;
};

// Marks a file in the list. One that is not among the changed files shows among all of them, with the
// folders it is in open.
export const markFile = (
  panel: FilePanel,
  path: string | null,
  line: number | null = null,
): void => {
  if (path !== panel.current?.path) panel.isToShow = true;
  panel.current = path === null ? null : { path, line, query: panel.query };
  if (path !== null && !panel.changed.has(path)) {
    panel.isFiltered = false;
    const folders = path.split("/").slice(0, -1);
    for (const [at] of folders.entries()) panel.open.add(`${folders.slice(0, at + 1).join("/")}/`);
  }
  drawPanel(panel);
};

// Reads every file's name. A list that cannot be read again stays as it was.
export const loadFiles = async (panel: FilePanel): Promise<void> => {
  try {
    const res = await askCode(panel.runId, panel.repo, "files");
    const { files } = (await res.json()) as { files: readonly string[] };
    panel.all = buildFileTree(files.map((path) => ({ path, additions: 0, deletions: 0 })));
    panel.names = files;
  } catch (error) {
    panel.all ??= { error: error instanceof Error ? error.message : String(error) };
  }
  drawPanel(panel);
};

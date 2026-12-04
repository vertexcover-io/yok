import { exportDesign, findScreens, pageOf, sectionOf } from "./read.ts";
import { fileSafe } from "./rules.ts";
import type { FromUi, ScreenInfo, ToUi } from "./ui.ts";

const WIDTH = 320;
const CANCELLED = "The export was cancelled";

const post = (message: ToUi): void => figma.ui.postMessage(message);

const screenInfo = (frame: FrameNode): ScreenInfo => ({
  id: frame.id,
  name: frame.name,
  group: (sectionOf(frame) ?? pageOf(frame)).name,
  width: Math.round(frame.width),
  height: Math.round(frame.height),
});

// Reading the whole file's scope waits for every page, so a selection made meanwhile can be
// read first: only the latest request's scope is shown, and only its screens can be left out.
let scopeRequests = 0;
let listed: readonly FrameNode[] = [];
let cancelled = false;

const describeScope = async (): Promise<void> => {
  scopeRequests += 1;
  const request = scopeRequests;
  const selection = figma.currentPage.selection;
  const found = await findScreens(figma, selection);
  if (request !== scopeRequests) return;
  listed = found.screens;
  post({
    type: "scope",
    whole: selection.length === 0,
    pages: found.pages.length,
    screens: found.screens.map(screenInfo),
  });
};

// Screens left out of the list make the export a selection of the rest.
const exportScope = (exclude: readonly string[]): readonly SceneNode[] => {
  const skipped = new Set(exclude);
  return skipped.size === 0
    ? figma.currentPage.selection
    : listed.filter((frame) => !skipped.has(frame.id));
};

const runExport = async (exclude: readonly string[]): Promise<void> => {
  cancelled = false;
  const scope = exportScope(exclude);
  // An empty selection would mean the whole file, the opposite of leaving every screen out.
  if (exclude.length > 0 && scope.length === 0) {
    post({ type: "error", message: "Every screen is left out, so there is nothing to export" });
    return;
  }
  const root = fileSafe(figma.root.name, "figma-export");
  post({ type: "start", root });
  try {
    const result = await exportDesign(
      figma,
      scope,
      {
        file: (path, data) => post({ type: "file", path, data }),
        progress: (done, total) => {
          if (cancelled) throw new Error(CANCELLED);
          post({ type: "progress", done, total });
        },
      },
      new Date().toISOString(),
    );
    post({ type: "done", root, ...result });
  } catch (error) {
    post(
      cancelled
        ? { type: "cancelled" }
        : { type: "error", message: error instanceof Error ? error.message : String(error) },
    );
  }
};

const isFromUi = (message: unknown): message is FromUi =>
  typeof message === "object" &&
  message !== null &&
  typeof Reflect.get(message, "type") === "string";

const onMessage = (message: FromUi): void => {
  if (message.type === "export") void runExport(message.exclude);
  if (message.type === "cancel") cancelled = true;
  if (message.type === "height") {
    figma.ui.resize(WIDTH, Math.min(Math.max(Math.round(message.height), 100), 480));
  }
};

// Figma defaults this differently in Design and Dev Mode; hidden layers are left out either way.
figma.skipInvisibleInstanceChildren = true;
figma.showUI(__html__, { width: WIDTH, height: 160, themeColors: true });
figma.on("selectionchange", () => void describeScope());
figma.ui.onmessage = (message: unknown) => {
  if (isFromUi(message)) onMessage(message);
};
void describeScope();

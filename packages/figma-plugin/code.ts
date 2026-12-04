import { exportDesign, findScreens } from "./read.ts";
import { fileSafe } from "./spec.ts";
import type { ToUi } from "./ui.ts";

const post = (message: ToUi): void => figma.ui.postMessage(message);

// Reading the whole file's scope waits for every page, so a selection made meanwhile can be
// read first: only the latest request's scope is shown.
let scopeRequests = 0;

const describeScope = async (): Promise<void> => {
  scopeRequests += 1;
  const request = scopeRequests;
  const selection = figma.currentPage.selection;
  const found = await findScreens(figma, selection);
  if (request !== scopeRequests) return;
  post({
    type: "scope",
    whole: selection.length === 0,
    pages: found.pages.length,
    screens: found.screens.length,
  });
};

const runExport = async (): Promise<void> => {
  const root = fileSafe(figma.root.name, "figma-export");
  post({ type: "start", root });
  try {
    const result = await exportDesign(
      figma,
      figma.currentPage.selection,
      {
        file: (path, data) => post({ type: "file", path, data }),
        progress: (done, total) => post({ type: "progress", done, total }),
      },
      new Date().toISOString(),
    );
    post({ type: "done", root, ...result });
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};

const WIDTH = 320;

// Figma defaults this differently in Design and Dev Mode; hidden layers are left out either way.
figma.skipInvisibleInstanceChildren = true;
figma.showUI(__html__, { width: WIDTH, height: 148, themeColors: true });
figma.on("selectionchange", () => void describeScope());
const isHeight = (message: unknown): message is { type: "height"; height: number } =>
  typeof message === "object" &&
  message !== null &&
  Reflect.get(message, "type") === "height" &&
  typeof Reflect.get(message, "height") === "number";

figma.ui.onmessage = (message: unknown) => {
  if (message === "export") void runExport();
  if (isHeight(message)) figma.ui.resize(WIDTH, Math.min(Math.max(message.height, 100), 480));
};
void describeScope();

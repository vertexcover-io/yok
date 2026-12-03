import { exportDesign, findScreens } from "./read.ts";
import { fileSafe } from "./spec.ts";
import type { ToUi } from "./ui.ts";

const post = (message: ToUi): void => figma.ui.postMessage(message);

const describeScope = async (): Promise<void> => {
  const selection = figma.currentPage.selection;
  const found = await findScreens(figma, selection);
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

// Figma defaults this differently in Design and Dev Mode; hidden layers are left out either way.
figma.skipInvisibleInstanceChildren = true;
figma.showUI(__html__, { width: 320, height: 220, themeColors: true });
figma.on("selectionchange", () => void describeScope());
figma.ui.onmessage = (message: unknown) => {
  if (message === "export") void runExport();
};
void describeScope();

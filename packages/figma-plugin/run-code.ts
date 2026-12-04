import { exportDesign, pageOf } from "./read.ts";

type Exported = { path: string; bytes: number; base64?: string; text?: string };

// QA's entry: the Figma MCP's run-code tool runs dist/run-code.js with `return await
// yokExport(NODE_IDS, WITH_DATA)` appended. No ids exports the whole file; ids act as the
// selection. It returns the manifest and every file the zip would hold; WITH_DATA returns each
// file's contents too, for a selection small enough to fit the tool's reply, so QA can zip a
// real export.
const yokExport = async (nodeIds: readonly string[] = [], withData = false) => {
  const nodes = await Promise.all(nodeIds.map((id) => figma.getNodeByIdAsync(id)));
  const selection = nodes.filter(
    (node): node is SceneNode => node !== null && node.type !== "PAGE" && node.type !== "DOCUMENT",
  );
  // An id dropped here would turn a scoped export into a whole-file one without a word.
  if (selection.length < nodeIds.length) {
    const found = new Set(selection.map((node) => node.id));
    const missing = nodeIds.filter((id) => !found.has(id));
    throw new Error(`yokExport: no layer, frame or section has the id ${missing.join(", ")}`);
  }
  await Promise.all([...new Set(selection.map(pageOf))].map((page) => page.loadAsync()));
  const files: Exported[] = [];
  const keep = (path: string, data: Uint8Array | string): void => {
    if (!withData) return void files.push({ path, bytes: data.length });
    const contents =
      typeof data === "string" ? { text: data } : { base64: figma.base64Encode(data) };
    files.push({ path, bytes: data.length, ...contents });
  };
  const { manifest } = await exportDesign(
    figma,
    selection,
    { file: keep, progress: () => {} },
    new Date().toISOString(),
  );
  return { manifest, files };
};

// Figma defaults this differently in Design and Dev Mode; hidden layers are left out either way.
figma.skipInvisibleInstanceChildren = true;
Object.assign(globalThis, { yokExport });

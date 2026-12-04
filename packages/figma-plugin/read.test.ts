import { describe, expect, test } from "bun:test";
import { danglingIds, type ExportFiles, NodeSchema, type Note, parseExport } from "./format.ts";
import { exportDesign, findScreens, mapInOrder, newCollect, readNode } from "./read.ts";
import { NOTE_LABEL } from "./rules.ts";

// Plain objects shaped like Figma nodes; each child gets its parent, as Figma's own nodes do, and
// findAll and findOne walk the descendants in document order.
type Fake = { [key: string]: unknown; parent: Fake | null; children?: Fake[] };

const descendants = (node: Fake): Fake[] =>
  (node.children ?? []).flatMap((child) => [child, ...descendants(child)]);

const fake = (props: Record<string, unknown>, children?: Fake[]): Fake => {
  const node: Fake = {
    visible: true,
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    overrides: [],
    componentProperties: {},
    key: "",
    remote: false,
    description: "",
    ...props,
    parent: null,
  };
  node.findAll = (match: (node: Fake) => boolean = () => true) => descendants(node).filter(match);
  node.findOne = (match: (node: Fake) => boolean) => descendants(node).find(match) ?? null;
  if (children === undefined) return node;
  node.children = children;
  for (const child of children) child.parent = node;
  return node;
};

const segment = (style: string, start: number, end: number) => ({
  start,
  end,
  fontName: { family: "Inter", style },
  fontWeight: style === "Bold" ? 700 : 400,
  fontSize: 14,
  lineHeight: { unit: "AUTO" },
  letterSpacing: { unit: "PERCENT", value: 0 },
  textCase: "ORIGINAL",
  textDecoration: "NONE",
  fills: [{ type: "SOLID", visible: true, color: { r: 0, g: 0, b: 0 } }],
  textStyleId: "",
  fillStyleId: "",
});

const text = (id: string, props: Record<string, unknown> = {}): Fake =>
  fake({
    id,
    type: "TEXT",
    name: "Title",
    characters: "Hello world",
    textAlignHorizontal: "LEFT",
    textAlignVertical: "TOP",
    textAutoResize: "HEIGHT",
    getStyledTextSegments: () => [segment("Regular", 0, 6), segment("Bold", 6, 11)],
    ...props,
  });

const asApi = (value: unknown): PluginAPI => value as PluginAPI;
const asNodes = (value: readonly Fake[]): readonly SceneNode[] =>
  value as unknown as readonly SceneNode[];

const AT = "2026-12-03T10:00:00.000Z";

// The export of a fake file, every file it wrote checked against its schema.
const run = async (api: PluginAPI, selection: readonly Fake[] = []) => {
  const files = new Map<string, Uint8Array | string>();
  const result = await exportDesign(
    api,
    asNodes(selection),
    { file: (path, data) => void files.set(path, data), progress: () => {} },
    AT,
  );
  return { result, files: files as ExportFiles, ...parseExport(files) };
};

const fileFixture = () => {
  const exports: unknown[] = [];
  const loads: string[] = [];
  const frame = (id: string, name: string, children: Fake[] = []) =>
    fake(
      {
        id,
        type: "FRAME",
        name,
        exportAsync: async (settings: unknown) => {
          exports.push(settings);
          return new Uint8Array([1, 2, 3, 4]);
        },
      },
      children,
    );
  const page = (id: string, name: string, children: Fake[]) =>
    fake(
      {
        id,
        type: "PAGE",
        name,
        flowStartingPoints: [],
        loadAsync: async () => void loads.push(id),
      },
      children,
    );

  const f1 = frame("1:1", "F1");
  const f2 = frame("1:2", "F2");
  const f3 = frame("1:3", "F3");
  const nested = fake({ id: "2:2", type: "SECTION", name: "N" }, [f3]);
  const s = fake({ id: "2:1", type: "SECTION", name: "S" }, [f2, nested]);
  const c = fake({ id: "3:1", type: "COMPONENT", name: "C" }, []);
  const g = fake({ id: "4:1", type: "GROUP", name: "G" }, [
    fake({ id: "4:2", type: "FRAME", name: "Inner" }, []),
  ]);
  const label = text("5:2");
  const f4 = frame("5:1", "F4", [label]);
  const pageA = page("0:1", "A", [f1, s, c, g]);
  const pageB = page("0:2", "B", [f4]);
  const root = fake({ id: "0:0", type: "DOCUMENT", name: "Sample App" }, [pageA, pageB]);
  return { api: asApi({ root }), exports, loads, nodes: { f1, f2, f3, f4, s, c, g, label } };
};

test("mapInOrder reads one item after another, in order, and takes time in step with the item count", async () => {
  const items = Array.from({ length: 50_000 }, (_, index) => index);
  const started = performance.now();

  const read = await mapInOrder(items, async (item) => item * 2);

  expect(performance.now() - started).toBeLessThan(1000);
  expect(read).toEqual(items.map((item) => item * 2));
});

describe("SC4: the whole file is exported when nothing is selected, and only the selection otherwise", () => {
  const screenIds = async (pick: (nodes: ReturnType<typeof fileFixture>["nodes"]) => Fake[]) => {
    const file = fileFixture();
    const found = await findScreens(file.api, asNodes(pick(file.nodes)));
    return {
      screens: found.screens.map((frame) => frame.name),
      sections: found.sections.map((section) => section.name),
      loads: file.loads,
    };
  };

  test("nothing selected: every top-level frame of every page, sections included, and no component or group", async () => {
    const found = await screenIds(() => []);
    expect(found.screens).toEqual(["F1", "F2", "F3", "F4"]);
    expect(found.loads).toEqual(["0:1", "0:2"]);
  });

  test("a selected section: the frames inside it and its nested section", async () => {
    const found = await screenIds((nodes) => [nodes.s]);
    expect(found).toEqual({ screens: ["F2", "F3"], sections: ["S"], loads: [] });
  });

  test("a selected text layer on page B: the screen that holds it", async () => {
    expect((await screenIds((nodes) => [nodes.label])).screens).toEqual(["F4"]);
  });

  test("a hidden section's frames are no screens, though each frame is visible itself", async () => {
    const file = fileFixture();
    const nested = file.nodes.s.children?.find((child) => child.id === "2:2");
    if (nested !== undefined) nested.visible = false;
    const names = async (selection: Fake[]) =>
      (await findScreens(file.api, asNodes(selection))).screens.map((frame) => frame.name);

    expect(await names([])).toEqual(["F1", "F2", "F4"]);
    expect(await names([file.nodes.s])).toEqual(["F2"]);
    expect(await names(nested === undefined ? [] : [nested])).toEqual([]);
  });

  test("layers selected on two pages: the screens on both pages, page by page", async () => {
    const file = fileFixture();
    const found = await findScreens(file.api, asNodes([file.nodes.label, file.nodes.f1]));

    expect(found.screens.map((frame) => frame.name)).toEqual(["F1", "F4"]);
    expect(found.pages.map((page) => page.name)).toEqual(["A", "B"]);
  });

  test("a frame selected with its own section: each screen once", async () => {
    expect((await screenIds((nodes) => [nodes.f2, nodes.s])).screens).toEqual(["F2", "F3"]);
  });

  test("O53: a selected component holds no frame, so no screens and still a valid export", async () => {
    expect((await screenIds((nodes) => [nodes.c])).screens).toEqual([]);
    const file = fileFixture();

    const exported = await run(file.api, [file.nodes.c]);

    expect(exported.manifest.screens).toEqual([]);
    expect(exported.manifest.scope).toBe("selection");
  });
});

test("manifest.sections lists every section around an exported screen, with its page and parent", async () => {
  const sectionsOf = async (pick: (nodes: ReturnType<typeof fileFixture>["nodes"]) => Fake[]) => {
    const file = fileFixture();
    return (await run(file.api, pick(file.nodes))).manifest.sections;
  };

  expect(await sectionsOf(() => [])).toEqual([
    { id: "2:1", name: "S", page: "0:1", parent: null },
    { id: "2:2", name: "N", page: "0:1", parent: "2:1" },
  ]);
  expect(await sectionsOf((nodes) => [nodes.f3])).toEqual([
    { id: "2:1", name: "S", page: "0:1", parent: null },
    { id: "2:2", name: "N", page: "0:1", parent: "2:1" },
  ]);
  expect(await sectionsOf((nodes) => [nodes.f2])).toEqual([
    { id: "2:1", name: "S", page: "0:1", parent: null },
  ]);
});

test("SC5: each screen is sent as a 2x PNG and its layer tree before the next screen is read, with progress", async () => {
  const file = fileFixture();
  const calls: unknown[] = [];
  const sink = {
    file: (path: string) => calls.push(["file", path]),
    progress: (done: number, total: number) => calls.push(["progress", done, total]),
  };

  const result = await exportDesign(file.api, [], sink, AT);

  expect(calls).toEqual([
    ["progress", 0, 4],
    ["file", "screens/1-1.png"],
    ["file", "nodes/1-1.json"],
    ["progress", 1, 4],
    ["file", "screens/1-2.png"],
    ["file", "nodes/1-2.json"],
    ["progress", 2, 4],
    ["file", "screens/1-3.png"],
    ["file", "nodes/1-3.json"],
    ["progress", 3, 4],
    ["file", "screens/5-1.png"],
    ["file", "nodes/5-1.json"],
    ["progress", 4, 4],
    ["file", "canvas.json"],
    ["file", "styles.json"],
    ["file", "variables.json"],
    ["file", "components.json"],
    ["file", "notes.json"],
    ["file", "links.json"],
    ["file", "manifest.json"],
  ]);
  const twoX = { format: "PNG", constraint: { type: "SCALE", value: 2 } };
  expect(file.exports).toEqual([twoX, twoX, twoX, twoX]);
  expect(result.manifest).toMatchObject({
    format: "yok-figma-export",
    version: 1,
    file: "Sample App",
    exported_at: AT,
    scope: "file",
    annotations: "read",
    note_label: NOTE_LABEL,
    pages: [
      { id: "0:1", name: "A" },
      { id: "0:2", name: "B" },
    ],
  });
  const entry = (id: string, name: string, page: string, section: string | null) => ({
    id,
    name,
    page,
    section,
    width: 100,
    height: 200,
    png: `screens/${id.replace(":", "-")}.png`,
    nodes: `nodes/${id.replace(":", "-")}.json`,
  });
  expect(result.manifest.screens).toEqual([
    entry("1:1", "F1", "0:1", null),
    entry("1:2", "F2", "0:1", "2:1"),
    entry("1:3", "F3", "0:1", "2:2"),
    entry("5:1", "F4", "0:2", null),
  ]);
});

test("canvas.json places every visible top-level item of each exported page and its sections on the canvas", async () => {
  const file = fileFixture();
  file.nodes.s.absoluteBoundingBox = { x: 1000, y: 0, width: 800, height: 900 };
  file.nodes.f2.absoluteBoundingBox = { x: 1040, y: 60, width: 100, height: 200 };
  file.nodes.g.visible = false;

  const { canvas } = await run(file.api);

  const [pageA, pageB] = canvas.pages;
  expect(
    pageA?.items.map(({ id, type, x, y, section, screen }) => [id, type, x, y, section, screen]),
  ).toEqual([
    ["1:1", "FRAME", 0, 0, null, true],
    ["2:1", "SECTION", 1000, 0, null, false],
    ["1:2", "FRAME", 1040, 60, "2:1", true],
    ["2:2", "SECTION", 0, 0, "2:1", false],
    ["1:3", "FRAME", 0, 0, "2:2", true],
    ["3:1", "COMPONENT", 0, 0, null, false],
  ]);
  expect(pageB?.items.map((item) => item.id)).toEqual(["5:1"]);
});

test("SC6: a layer is written with Figma's own field names and raw values, defaults and hidden layers left out", async () => {
  const MIXED = Symbol("mixed");
  const inAutoLayout = {
    layoutSizingHorizontal: "FILL",
    layoutSizingVertical: "HUG",
    layoutPositioning: "AUTO",
  };
  const title = text("9:2", inAutoLayout);
  const card = fake({
    id: "9:3",
    type: "RECTANGLE",
    name: "Card",
    ...inAutoLayout,
    fills: [
      { type: "SOLID", visible: true, opacity: 0.5, color: { r: 0.184, g: 0.184, b: 0.184 } },
    ],
    strokes: [],
    cornerRadius: MIXED,
    topLeftRadius: 4,
    topRightRadius: 4,
    bottomRightRadius: 0,
    bottomLeftRadius: 0,
  });
  const hidden = fake({
    id: "9:4",
    type: "ELLIPSE",
    name: "Hidden",
    visible: false,
    ...inAutoLayout,
  });
  const badge = fake({
    id: "9:5",
    type: "RECTANGLE",
    name: "Badge",
    ...inAutoLayout,
    layoutSizingHorizontal: "FIXED",
    layoutSizingVertical: "FIXED",
    layoutPositioning: "ABSOLUTE",
    constraints: { horizontal: "MAX", vertical: "MIN" },
    fills: [],
    strokes: [],
    cornerRadius: 0,
    opacity: 1,
    rotation: 0,
    blendMode: "PASS_THROUGH",
  });
  const frame = fake(
    {
      id: "9:1",
      type: "FRAME",
      name: "List",
      clipsContent: true,
      layoutMode: "VERTICAL",
      layoutWrap: "NO_WRAP",
      itemSpacing: 8,
      counterAxisSpacing: null,
      paddingTop: 16,
      paddingRight: 12,
      paddingBottom: 16,
      paddingLeft: 0,
      primaryAxisAlignItems: "MIN",
      counterAxisAlignItems: "CENTER",
      constraints: { horizontal: "MIN", vertical: "MIN" },
    },
    [title, card, hidden, badge],
  );
  const [node] = asNodes([frame]);
  if (node === undefined) throw new Error("no node");

  const read = NodeSchema.parse(
    await readNode(node, { api: asApi({}), root: "9:1", collect: newCollect() }),
  );

  const { children, ...own } = read;
  expect(own).toEqual({
    id: "9:1",
    name: "List",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    layoutMode: "VERTICAL",
    itemSpacing: 8,
    paddingTop: 16,
    paddingRight: 12,
    paddingBottom: 16,
    counterAxisAlignItems: "CENTER",
    clipsContent: true,
  });
  expect(children?.map((child) => child.name)).toEqual(["Title", "Card", "Badge"]);
  const [readTitle, readCard, readBadge] = children ?? [];
  expect(readTitle).toMatchObject({ layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG" });
  expect(readTitle?.layoutPositioning).toBeUndefined();
  expect(readTitle?.textAlignHorizontal).toBeUndefined();
  expect(readTitle).toMatchObject({ characters: "Hello world", textAutoResize: "HEIGHT" });
  expect(
    readTitle?.segments?.map((s) => [s.start, s.end, s.fontFamily, s.fontStyle, s.fontWeight]),
  ).toEqual([
    [0, 6, "Inter", "Regular", 400],
    [6, 11, "Inter", "Bold", 700],
  ]);
  expect(readTitle?.segments?.[0]).not.toHaveProperty("textCase");
  expect(readCard?.fills).toEqual([{ type: "SOLID", color: "#2F2F2F", opacity: 0.5 }]);
  expect(readCard?.rectangleCornerRadii).toEqual([4, 4, 0, 0]);
  expect(readBadge).toEqual({
    id: "9:5",
    name: "Badge",
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    layoutPositioning: "ABSOLUTE",
    constraints: { horizontal: "MAX", vertical: "MIN" },
  });
});

// One page holding the given screens, inside a file whose API answers the given lookups.
const oneFile = (
  screens: Fake[],
  lookups: Record<string, unknown> = {},
  flowStartingPoints: readonly { nodeId: string; name: string }[] = [],
) => {
  const page = fake(
    { id: "0:1", type: "PAGE", name: "Page", flowStartingPoints, loadAsync: async () => {} },
    screens,
  );
  const root = fake({ id: "0:0", type: "DOCUMENT", name: "File" }, [page]);
  return asApi({ root, ...lookups });
};

const screen = (id: string, children: Fake[]) =>
  fake(
    {
      id,
      type: "FRAME",
      name: `Screen ${id}`,
      exportAsync: async () => new Uint8Array([1]),
    },
    children,
  );

const solid = (r: number, g: number, b: number, extra: Record<string, unknown> = {}) => ({
  type: "SOLID",
  visible: true,
  color: { r, g, b },
  ...extra,
});

const shadow = {
  type: "DROP_SHADOW",
  visible: true,
  radius: 4,
  color: { r: 0, g: 0, b: 0, a: 0.25 },
  offset: { x: 0, y: 2 },
  spread: 0,
};

const box = (id: string, props: Record<string, unknown>) =>
  fake({ id, type: "RECTANGLE", name: id, strokes: [], fillStyleId: "", ...props });

const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

const findById = (records: readonly { id: string }[]) => async (id: string) =>
  records.find((record) => record.id === id) ?? null;

const variable = (
  id: string,
  name: string,
  resolvedType: string,
  valuesByMode: Record<string, unknown>,
  variableCollectionId = "C:1",
) => ({ id, name, variableCollectionId, resolvedType, scopes: ["ALL_SCOPES"], valuesByMode });

const tokens = {
  id: "C:1",
  name: "Tokens",
  defaultModeId: "m",
  modes: [{ modeId: "m", name: "M" }],
};

const firstScreen = (exported: Awaited<ReturnType<typeof run>>) => {
  const [first] = exported.manifest.screens;
  const node = first === undefined ? undefined : exported.nodes[first.id];
  if (node === undefined) throw new Error("the export has no screen");
  return node;
};

test("SC15: a layer names the styles and variables it uses by id; styles.json and variables.json hold only those", async () => {
  const styles = [
    {
      id: "S:card",
      type: "PAINT",
      name: "Surface/Card",
      description: "Cards",
      paints: [solid(0.11, 0.11, 0.11)],
    },
    {
      id: "S:body",
      type: "TEXT",
      name: "Body/Regular",
      description: "",
      fontName: { family: "Inter", style: "Regular" },
      fontSize: 14,
      lineHeight: { unit: "AUTO" },
      letterSpacing: { unit: "PERCENT", value: 0 },
      textCase: "ORIGINAL",
      textDecoration: "NONE",
      paragraphSpacing: 0,
      paragraphIndent: 0,
    },
    { id: "S:elev", type: "EFFECT", name: "Elevation/1", description: "", effects: [shadow] },
    { id: "S:unused", type: "EFFECT", name: "Unused", description: "", effects: [shadow] },
  ];
  const variables = [
    variable("V:space", "Space/md", "FLOAT", { m1: 16 }, "C:tokens"),
    variable(
      "V:brand",
      "Brand/Primary",
      "COLOR",
      { light: { r: 1, g: 1, b: 1, a: 1 }, dark: { r: 0, g: 0, b: 0, a: 0.5 } },
      "C:brand",
    ),
    variable("V:unused", "Unused", "FLOAT", { m1: 1 }, "C:tokens"),
  ];
  const collections = [
    {
      id: "C:tokens",
      name: "Tokens",
      defaultModeId: "m1",
      modes: [{ modeId: "m1", name: "Mode 1" }],
    },
    {
      id: "C:brand",
      name: "Brand",
      defaultModeId: "light",
      modes: [
        { modeId: "light", name: "Light" },
        { modeId: "dark", name: "Dark" },
      ],
    },
  ];
  const styleLookups: string[] = [];
  const card = box("1:2", { fillStyleId: "S:card", fills: [solid(0.11, 0.11, 0.11)] });
  const label = text("1:3", {
    textStyleId: "S:body",
    getStyledTextSegments: () => [{ ...segment("Regular", 0, 11), textStyleId: "S:body" }],
  });
  const row = fake({
    id: "1:4",
    type: "FRAME",
    name: "Row",
    fills: [],
    fillStyleId: "",
    strokes: [],
    layoutMode: "HORIZONTAL",
    layoutWrap: "NO_WRAP",
    itemSpacing: 16,
    counterAxisSpacing: null,
    paddingTop: 0,
    paddingRight: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    primaryAxisAlignItems: "MIN",
    counterAxisAlignItems: "MIN",
    boundVariables: { itemSpacing: alias("V:space"), fills: [alias("V:brand")] },
  });
  const brand = box("1:5", {
    fills: [solid(1, 1, 1, { boundVariables: { color: alias("V:brand") } })],
  });
  const raw = box("1:6", {
    fills: [solid(1, 0.41, 0.41)],
    effectStyleId: "S:elev",
    effects: [shadow],
  });
  const lost = [1, 2].map((n) =>
    box(`1:${6 + n}`, { fillStyleId: "S:gone", fills: [solid(0, 1, 0)] }),
  );
  const api = oneFile([screen("1:1", [card, label, row, brand, raw, ...lost])], {
    getStyleByIdAsync: async (id: string) => {
      styleLookups.push(id);
      return styles.find((style) => style.id === id) ?? null;
    },
    variables: {
      getVariableByIdAsync: findById(variables),
      getVariableCollectionByIdAsync: findById(collections),
    },
  });

  const exported = await run(api);

  const [readCard, readLabel, readRow, readBrand, readRaw, ...readLost] =
    firstScreen(exported).children ?? [];
  expect(readCard).toMatchObject({
    fills: [{ type: "SOLID", color: "#1C1C1C" }],
    fillStyleId: "S:card",
  });
  expect(readLabel?.textStyleId).toBe("S:body");
  expect(readLabel?.segments?.[0]?.textStyleId).toBe("S:body");
  expect(readRow?.boundVariables).toEqual({ itemSpacing: "V:space" });
  expect(readBrand?.fills).toEqual([
    { type: "SOLID", color: "#FFFFFF", boundVariables: { color: "V:brand" } },
  ]);
  expect(readRaw).toMatchObject({
    fills: [{ type: "SOLID", color: "#FF6969" }],
    effectStyleId: "S:elev",
  });
  expect(readRaw?.effects).toEqual([
    { type: "DROP_SHADOW", radius: 4, color: "#000000", opacity: 0.25, offset: { x: 0, y: 2 } },
  ]);
  expect(readLost.map((node) => [node.fills, node.fillStyleId])).toEqual([
    [[{ type: "SOLID", color: "#00FF00" }], undefined],
    [[{ type: "SOLID", color: "#00FF00" }], undefined],
  ]);
  expect(styleLookups.filter((id) => id === "S:gone")).toEqual(["S:gone"]);

  expect(exported.styles).toEqual({
    "S:card": {
      name: "Surface/Card",
      type: "PAINT",
      description: "Cards",
      value: [{ type: "SOLID", color: "#1C1C1C" }],
    },
    "S:body": {
      name: "Body/Regular",
      type: "TEXT",
      description: "",
      value: {
        fontFamily: "Inter",
        fontStyle: "Regular",
        fontSize: 14,
        lineHeight: { unit: "AUTO" },
        letterSpacing: { unit: "PERCENT", value: 0 },
      },
    },
    "S:elev": {
      name: "Elevation/1",
      type: "EFFECT",
      description: "",
      value: [
        { type: "DROP_SHADOW", radius: 4, color: "#000000", opacity: 0.25, offset: { x: 0, y: 2 } },
      ],
    },
  });
  expect(exported.variables).toEqual({
    collections: {
      "C:tokens": { name: "Tokens", modes: [{ id: "m1", name: "Mode 1" }], defaultMode: "m1" },
      "C:brand": {
        name: "Brand",
        modes: [
          { id: "light", name: "Light" },
          { id: "dark", name: "Dark" },
        ],
        defaultMode: "light",
      },
    },
    variables: {
      "V:space": {
        name: "Space/md",
        collection: "C:tokens",
        type: "FLOAT",
        valuesByMode: { m1: 16 },
      },
      "V:brand": {
        name: "Brand/Primary",
        collection: "C:brand",
        type: "COLOR",
        valuesByMode: { light: { color: "#FFFFFF" }, dark: { color: "#000000", opacity: 0.5 } },
      },
    },
  });
  expect(exported.result.counts).toMatchObject({ styles: 3, variables: 2 });
});

test("a translucent paint keeps its opacity beside a variable, an image or a gradient; an opaque one writes none", async () => {
  const brand = variable("V:brand", "Brand", "COLOR", { m: { r: 1, g: 0, b: 0, a: 1 } });
  const bound = { boundVariables: { color: alias("V:brand") } };
  const layer = box("1:2", {
    fills: [
      solid(1, 0, 0, { opacity: 0.2, ...bound }),
      { type: "IMAGE", visible: true, opacity: 0.5, imageHash: "abc", scaleMode: "FILL" },
      {
        type: "GRADIENT_LINEAR",
        visible: true,
        opacity: 0.5,
        gradientStops: [
          { position: 0, color: { r: 1, g: 0, b: 0, a: 1 }, ...bound },
          { position: 1, color: { r: 1, g: 1, b: 1, a: 0.4 } },
        ],
        gradientTransform: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      },
      solid(1, 0, 0, bound),
      solid(0, 0, 1, { visible: false }),
    ],
  });
  const api = oneFile([screen("1:1", [layer])], {
    getImageByHash: () => ({ getBytesAsync: async () => PNG }),
    variables: {
      getVariableByIdAsync: findById([brand]),
      getVariableCollectionByIdAsync: findById([tokens]),
    },
  });

  const exported = await run(api);

  expect(firstScreen(exported).children?.[0]?.fills).toEqual([
    { type: "SOLID", color: "#FF0000", opacity: 0.2, boundVariables: { color: "V:brand" } },
    { type: "IMAGE", imageHash: "abc", scaleMode: "FILL", opacity: 0.5 },
    {
      type: "GRADIENT_LINEAR",
      stops: [
        { position: 0, color: "#FF0000", boundVariables: { color: "V:brand" } },
        { position: 1, color: "#FFFFFF", opacity: 0.4 },
      ],
      transform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      opacity: 0.5,
    },
    { type: "SOLID", color: "#FF0000", boundVariables: { color: "V:brand" } },
  ]);
});

test("a shadow's colour and a blur's radius bound to variables name them, on a layer and in an effect style", async () => {
  const variables = [
    variable("V:ink", "Shadow", "COLOR", { m: { r: 0, g: 0, b: 0, a: 0.25 } }),
    variable("V:blur", "Blur", "FLOAT", { m: 8 }),
  ];
  const blur = {
    type: "LAYER_BLUR",
    visible: true,
    radius: 8,
    boundVariables: { radius: alias("V:blur") },
  };
  const styles = [{ id: "S:soft", type: "EFFECT", name: "Soft", description: "", effects: [blur] }];
  const api = oneFile(
    [
      screen("1:1", [
        box("1:2", {
          fills: [],
          effects: [
            {
              ...shadow,
              spread: 2,
              boundVariables: { color: alias("V:ink"), radius: alias("V:blur") },
            },
            { ...shadow, visible: false },
          ],
        }),
        box("1:3", { fills: [], effectStyleId: "S:soft", effects: [blur] }),
      ]),
    ],
    {
      getStyleByIdAsync: findById(styles),
      variables: {
        getVariableByIdAsync: findById(variables),
        getVariableCollectionByIdAsync: findById([tokens]),
      },
    },
  );

  const exported = await run(api);

  expect(firstScreen(exported).children?.[0]?.effects).toEqual([
    {
      type: "DROP_SHADOW",
      radius: 4,
      color: "#000000",
      opacity: 0.25,
      offset: { x: 0, y: 2 },
      spread: 2,
      boundVariables: { color: "V:ink", radius: "V:blur" },
    },
  ]);
  expect(exported.styles["S:soft"]?.value).toEqual([
    { type: "LAYER_BLUR", radius: 8, boundVariables: { radius: "V:blur" } },
  ]);
  expect(Object.keys(exported.variables.variables)).toEqual(["V:ink", "V:blur"]);
});

test("a style made only of effects or paints this format cannot read gets no entry, and its layers no style id", async () => {
  const noise = { type: "NOISE", visible: true, noiseType: "MONOTONE" };
  const video = { type: "VIDEO", visible: true, videoHash: "v1", scaleMode: "FILL" };
  const styles = [
    { id: "S:grain", type: "EFFECT", name: "Grain", description: "", effects: [noise] },
    { id: "S:clip", type: "PAINT", name: "Clip", description: "", paints: [video] },
  ];
  const api = oneFile(
    [
      screen("1:1", [
        box("1:2", {
          fillStyleId: "S:clip",
          fills: [video],
          effectStyleId: "S:grain",
          effects: [noise],
        }),
      ]),
    ],
    { getStyleByIdAsync: findById(styles) },
  );

  const exported = await run(api);

  const [layer] = firstScreen(exported).children ?? [];
  expect(layer).toEqual({
    id: "1:2",
    name: "1:2",
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 100,
    height: 200,
  });
  expect(exported.styles).toEqual({});
});

test("a layer's strokes, gradient, constraints, opacity, rotation, raw shadow and aliased corner radius are all written", async () => {
  const variables = [
    variable("V:card", "Radius/Card", "FLOAT", { m: alias("V:md") }),
    variable("V:md", "Radius/md", "FLOAT", { m: 8 }),
  ];
  const layer = box("1:2", {
    opacity: 0.5,
    rotation: 45,
    blendMode: "MULTIPLY",
    constraints: { horizontal: "STRETCH", vertical: "TOP" },
    fills: [
      {
        type: "GRADIENT_LINEAR",
        visible: true,
        gradientStops: [
          { position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
          { position: 1, color: { r: 0, g: 0, b: 1, a: 0.5 } },
        ],
        gradientTransform: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      },
    ],
    strokes: [solid(0, 0, 0)],
    strokeStyleId: "",
    strokeWeight: 2,
    strokeAlign: "INSIDE",
    dashPattern: [4, 2],
    cornerRadius: 8,
    boundVariables: { topLeftRadius: alias("V:card") },
    effects: [shadow],
  });
  const api = oneFile([screen("1:1", [layer])], {
    variables: {
      getVariableByIdAsync: findById(variables),
      getVariableCollectionByIdAsync: findById([tokens]),
    },
  });

  const exported = await run(api);

  expect(firstScreen(exported).children?.[0]).toEqual({
    id: "1:2",
    name: "1:2",
    type: "RECTANGLE",
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    opacity: 0.5,
    rotation: 45,
    blendMode: "MULTIPLY",
    fills: [
      {
        type: "GRADIENT_LINEAR",
        stops: [
          { position: 0, color: "#FF0000" },
          { position: 1, color: "#0000FF", opacity: 0.5 },
        ],
        transform: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      },
    ],
    strokes: [{ type: "SOLID", color: "#000000" }],
    strokeWeight: 2,
    strokeAlign: "INSIDE",
    dashPattern: [4, 2],
    cornerRadius: 8,
    effects: [
      { type: "DROP_SHADOW", radius: 4, color: "#000000", opacity: 0.25, offset: { x: 0, y: 2 } },
    ],
    boundVariables: { topLeftRadius: "V:card" },
    constraints: { horizontal: "STRETCH", vertical: "TOP" },
  });
  expect(exported.variables.variables).toEqual({
    "V:card": {
      name: "Radius/Card",
      collection: "C:1",
      type: "FLOAT",
      valuesByMode: { m: { alias: "V:md" } },
    },
    "V:md": { name: "Radius/md", collection: "C:1", type: "FLOAT", valuesByMode: { m: 8 } },
  });
});

const svgOf = (id: string) => async () => `<svg data-node="${id}"/>`;
const vector = (id: string, props: Record<string, unknown> = {}) =>
  fake({ id, type: "VECTOR", name: "Path", exportAsync: svgOf(id), ...props });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("SC16: icons are written once per source after their screen's PNG, named after the first layer that drew them, and image fills by hash", async () => {
  const set = fake({ id: "C:set", type: "COMPONENT_SET", name: "Icons" });
  const left = fake({ id: "C:left", type: "COMPONENT", name: "Direction=Left", key: "k-left" });
  left.parent = set;
  const chevron = (id: string) =>
    fake(
      {
        id,
        type: "INSTANCE",
        name: "Chevron",
        exportAsync: svgOf(id),
        getMainComponentAsync: async () => left,
      },
      [vector(`${id}v`)],
    );
  const group = (id: string) =>
    fake({ id, type: "GROUP", name: "Vector", exportAsync: svgOf(id) }, [
      vector(`${id}a`),
      vector(`${id}b`),
    ]);
  const photo = box("2:3", {
    fills: [{ type: "IMAGE", visible: true, imageHash: "abc", scaleMode: "FILL" }],
  });
  const api = oneFile(
    [
      screen("1:1", [chevron("1:2"), chevron("1:3"), group("1:4")]),
      screen("2:1", [group("2:2"), photo]),
    ],
    {
      getImageByHash: (hash: string) =>
        hash === "abc" ? { getBytesAsync: async () => PNG } : null,
    },
  );

  const exported = await run(api);

  expect([...exported.files].filter(([path]) => !path.endsWith(".json"))).toEqual([
    ["screens/1-1.png", new Uint8Array([1])],
    ["icons/1-2.svg", '<svg data-node="1:2"/>'],
    ["icons/1-4.svg", '<svg data-node="1:4"/>'],
    ["screens/2-1.png", new Uint8Array([1])],
    ["icons/2-2.svg", '<svg data-node="2:2"/>'],
    ["images/abc.png", PNG],
  ]);
  expect(
    firstScreen(exported).children?.map((node) => [
      node.id,
      node.svg,
      node.componentId,
      node.children,
    ]),
  ).toEqual([
    ["1:2", "icons/1-2.svg", "C:left", undefined],
    ["1:3", "icons/1-2.svg", "C:left", undefined],
    ["1:4", "icons/1-4.svg", undefined, undefined],
  ]);
  const second = exported.nodes["2:1"]?.children ?? [];
  expect(second[0]?.svg).toBe("icons/2-2.svg");
  expect(second[1]?.fills).toEqual([{ type: "IMAGE", imageHash: "abc", scaleMode: "FILL" }]);
  expect(exported.result.counts).toMatchObject({ icons: 3, images: 1, components: 1 });
  expect(danglingIds(exported, exported.files)).toEqual([]);
});

test("instances of one icon share its SVG unless an override changes their shape: a layer hidden or a nested icon swapped gets the instance's own SVG", async () => {
  const main = (id: string, name: string) => fake({ id, type: "COMPONENT", name });
  const [close, badge, dot, star] = [
    main("C:close", "Close"),
    main("C:badge", "Badge"),
    main("C:dot", "Dot"),
    main("C:star", "Star"),
  ];
  const instance = (
    id: string,
    of: Fake,
    children: Fake[],
    overrides: readonly { id: string; overriddenFields: string[] }[] = [],
  ) =>
    fake(
      {
        id,
        type: "INSTANCE",
        name: String(of.name),
        overrides,
        exportAsync: svgOf(id),
        getMainComponentAsync: async () => of,
      },
      children,
    );
  const closeOf = (id: string, overrides: { id: string; overriddenFields: string[] }[] = []) =>
    instance(id, close, [vector(`I${id};5:1`), vector(`I${id};5:2`)], overrides);
  const badgeOf = (id: string, shows: Fake) =>
    instance(id, badge, [instance(`I${id};6:1`, shows, [vector(`I${id};6:1;7:1`)])]);
  // The nested icon inside Badge, as the component holds it: a Dot.
  const source = instance("6:1", dot, [vector("7:1")]);
  const api = oneFile(
    [
      screen("1:1", [
        closeOf("1:2"),
        closeOf("1:3", [
          { id: "1:3", overriddenFields: ["width"] },
          { id: "I1:3;5:2", overriddenFields: ["vectorNetwork"] },
        ]),
        closeOf("1:4", [{ id: "I1:4;5:1", overriddenFields: ["fills"] }]),
        badgeOf("2:1", dot),
        badgeOf("2:2", star),
      ]),
    ],
    { getNodeByIdAsync: async (id: string) => (id === "6:1" ? source : null) },
  );

  const exported = await run(api);

  const nodes = firstScreen(exported).children ?? [];
  expect(nodes.map((child) => child.svg)).toEqual([
    "icons/1-2.svg",
    "icons/1-3.svg",
    "icons/1-2.svg",
    "icons/2-1.svg",
    "icons/2-2.svg",
  ]);
  expect(nodes[4]?.overrides).toEqual([{ id: "I2:2;6:1", fields: { componentId: "C:star" } }]);
  expect(Object.keys(exported.components)).toEqual(["C:close", "C:badge", "C:star"]);
  expect([...exported.files.keys()].filter((path) => path.endsWith(".svg"))).toHaveLength(4);
  expect(danglingIds(exported, exported.files)).toEqual([]);
});

describe("an instance writes its component, its property values and its overrides, not its children", () => {
  const button = () => {
    const variant = (id: string, name: string) =>
      fake(
        { id, type: "COMPONENT", name, key: `key-${id}`, fills: [], fillStyleId: "", strokes: [] },
        [text(`${id}t`)],
      );
    return fake(
      {
        id: "C:btn",
        type: "COMPONENT_SET",
        name: "Button",
        description: "Primary action",
        componentPropertyDefinitions: {
          State: {
            type: "VARIANT",
            defaultValue: "Default",
            variantOptions: ["Default", "Pressed"],
          },
          Label: { type: "TEXT", defaultValue: "OK" },
        },
      },
      [variant("C:d", "State=Default"), variant("C:p", "State=Pressed")],
    );
  };
  const instance = (id: string, main: Fake | null, props: Record<string, unknown> = {}) =>
    fake(
      {
        id,
        type: "INSTANCE",
        name: "Buy",
        fills: [],
        fillStyleId: "",
        strokes: [],
        getMainComponentAsync: async () => main,
        componentProperties: {
          State: { type: "VARIANT", value: "Pressed" },
          Label: { type: "TEXT", value: "Go" },
        },
        ...props,
      },
      [text(`I${id};C:pt`, { characters: "Go", fills: [solid(0, 0, 1)] })],
    );

  test("SC17, O23 and O49: the instance names its variant and values; components.json holds only the variant used, with its set's definitions; one with no main component keeps its children", async () => {
    const set = button();
    const exported = await run(
      oneFile([screen("1:1", [instance("1:2", set.children?.[1] ?? null), instance("1:3", null)])]),
    );

    const [buy, orphan] = firstScreen(exported).children ?? [];
    expect(buy).toMatchObject({
      componentId: "C:p",
      componentProperties: { State: "Pressed", Label: "Go" },
    });
    expect(buy?.children).toBeUndefined();
    expect(buy?.overrides).toBeUndefined();
    expect(orphan?.componentId).toBeUndefined();
    expect(orphan?.children?.map((child) => child.id)).toEqual(["I1:3;C:pt"]);
    expect(Object.keys(exported.components)).toEqual(["C:p"]);
    const { node, ...component } = exported.components["C:p"] ?? {};
    expect(component).toEqual({
      name: "State=Pressed",
      key: "key-C:p",
      remote: false,
      description: "",
      set: {
        id: "C:btn",
        name: "Button",
        properties: {
          State: {
            type: "VARIANT",
            defaultValue: "Default",
            variantOptions: ["Default", "Pressed"],
          },
          Label: { type: "TEXT", defaultValue: "OK" },
        },
      },
      properties: {},
    });
    expect(node).toMatchObject({ id: "C:p", type: "COMPONENT" });
    expect(node?.children?.map((child) => child.type)).toEqual(["TEXT"]);
  });

  test("each override names its layer and every overridden field's value as that layer holds it; a hidden layer is visible false", async () => {
    const set = button();
    const buy = instance("1:2", set.children?.[1] ?? null, {
      overrides: [
        { id: "1:2", overriddenFields: ["width"] },
        { id: "I1:2;C:pt", overriddenFields: ["characters", "fills", "fontSize", "fontName"] },
        { id: "I1:2;gone", overriddenFields: ["visible", "fills"] },
        { id: "I1:2;also-gone", overriddenFields: ["fills"] },
      ],
      width: 160,
    });

    const exported = await run(oneFile([screen("1:1", [buy])]));

    const overrides = firstScreen(exported).children?.[0]?.overrides;
    expect(overrides?.map((override) => [override.id, Object.keys(override.fields)])).toEqual([
      ["1:2", ["width"]],
      ["I1:2;C:pt", ["characters", "fills", "segments"]],
      ["I1:2;gone", ["visible"]],
    ]);
    expect(overrides?.[0]?.fields.width).toBe(160);
    expect(overrides?.[1]?.fields).toMatchObject({
      characters: "Go",
      fills: [{ type: "SOLID", color: "#0000FF" }],
    });
    expect(overrides?.[2]?.fields).toEqual({ visible: false });
    expect(danglingIds(exported, exported.files)).toEqual([]);
  });

  test("O23: an image fill whose bytes Figma cannot return fails the export, naming its hash", async () => {
    const photo = box("1:2", {
      fills: [{ type: "IMAGE", visible: true, imageHash: "gone1", scaleMode: "FILL" }],
    });
    const api = oneFile([screen("1:1", [photo])], { getImageByHash: () => null });

    await expect(run(api)).rejects.toThrow("gone1");
  });
});

test("an icon Figma cannot draw where it sits: a clipped one is drawn whole, one with nothing to show stays a plain node, and the export finishes", async () => {
  const undrawable = new Error("Failed to export node. This node may not have any visible layers");
  const clipped = fake(
    {
      id: "1:2",
      type: "GROUP",
      name: "Clipped",
      exportAsync: async (settings: { useAbsoluteBounds?: boolean }) => {
        if (settings.useAbsoluteBounds !== true) throw undrawable;
        return '<svg data-node="1:2"/>';
      },
    },
    [vector("1:2a")],
  );
  const blank = fake(
    {
      id: "1:3",
      type: "GROUP",
      name: "Blank",
      exportAsync: async () => {
        throw undrawable;
      },
    },
    [vector("1:3a")],
  );

  const exported = await run(oneFile([screen("1:1", [clipped, blank])]));

  expect([...exported.files.keys()].filter((path) => path.endsWith(".svg"))).toEqual([
    "icons/1-2.svg",
  ]);
  expect(firstScreen(exported).children?.map((node) => [node.id, node.svg, node.children])).toEqual(
    [
      ["1:2", "icons/1-2.svg", undefined],
      ["1:3", undefined, undefined],
    ],
  );
});

test("a hidden top-level frame is no screen, and a component set whose property definitions Figma refuses still exports", async () => {
  const hidden = fake({ ...screen("1:9", []), visible: false });
  const set = fake({ id: "C:set", type: "COMPONENT_SET", name: "Broken" }, [
    fake({ id: "C:a", type: "COMPONENT", name: "A", fills: [], fillStyleId: "", strokes: [] }),
  ]);
  Object.defineProperty(set, "componentPropertyDefinitions", {
    get: () => {
      throw new Error("Component set has existing errors");
    },
  });
  const instance = fake({
    id: "1:2",
    type: "INSTANCE",
    name: "Use",
    fills: [],
    fillStyleId: "",
    strokes: [],
    getMainComponentAsync: async () => set.children?.[0] ?? null,
  });

  const exported = await run(oneFile([screen("1:1", [instance]), hidden]));

  expect(exported.manifest.screens.map((s) => s.id)).toEqual(["1:1"]);
  expect(exported.components["C:a"]?.set).toEqual({ id: "C:set", name: "Broken", properties: {} });
});

describe("SC21: notes are found on the canvas, inside screens and beside them", () => {
  const canvas = () => {
    const f1 = screen("1:1", [
      text("1:2", { name: `${NOTE_LABEL}`, characters: "Image max 2MB\n\nPNG only" }),
      box("1:3", { fills: [], annotations: [{ labelMarkdown: "**Tap** opens camera" }] }),
      text("1:4"),
    ]);
    const beside = fake(
      {
        id: "2:1",
        type: "GROUP",
        name: "G",
        absoluteBoundingBox: { x: 500, y: 40, width: 120, height: 60 },
      },
      [text("2:2", { name: "Label", characters: `${NOTE_LABEL} : beside F1` })],
    );
    return { api: oneFile([f1, beside]), f1 };
  };
  const at = { page: "0:1", x: 0, y: 0, width: 100, height: 200 };
  const onF1: Note[] = [
    {
      id: "1:2",
      kind: "note_layer",
      layer: `${NOTE_LABEL}`,
      text: "Image max 2MB\n\nPNG only",
      screen: "1:1",
      ...at,
    },
    {
      id: "1:3",
      kind: "annotation",
      layer: "1:3",
      text: "**Tap** opens camera",
      screen: "1:1",
      ...at,
    },
  ];

  test("O28 case 1, nothing selected: F1's two notes, the note beside it with its canvas box, and no Title", async () => {
    const exported = await run(canvas().api);

    expect(exported.notes).toEqual([
      ...onF1,
      {
        id: "2:1",
        kind: "note_group",
        layer: "G",
        text: `${NOTE_LABEL} : beside F1`,
        page: "0:1",
        screen: null,
        x: 500,
        y: 40,
        width: 120,
        height: 60,
      },
    ]);
    expect(exported.manifest.annotations).toBe("read");
    expect(exported.result.counts.notes).toBe(3);
  });

  test("O28 case 2, F1 selected: only F1's two notes, not the one beside it", async () => {
    const { api, f1 } = canvas();

    expect((await run(api, [f1])).notes).toEqual(onF1);
  });
});

test(`a '${NOTE_LABEL} :' label in a group: the note is every visible text in that group, in layer order, listed once`, async () => {
  const f1 = screen("1:1", [
    fake({ id: "1:2", type: "GROUP", name: "Upload note" }, [
      text("1:3", { name: `${NOTE_LABEL} :`, characters: `${NOTE_LABEL} :` }),
      text("1:4", { name: "call api", characters: "call uploadImage\nthen poll" }),
    ]),
  ]);
  const beside = fake({ id: "2:1", type: "GROUP", name: "Group 52" }, [
    text("2:2", {
      name: `${NOTE_LABEL} : first call`,
      characters: `${NOTE_LABEL} : -> first call`,
    }),
    text("2:3", { name: "hidden", characters: "old draft", visible: false }),
    fake({ id: "2:4", type: "FRAME", name: "Body" }, [
      text("2:5", { name: "body", characters: "call createItem after both uploads" }),
    ]),
    text("2:6", { name: `${NOTE_LABEL} :`, characters: `${NOTE_LABEL} :` }),
  ]);

  const { notes } = await run(oneFile([f1, beside]));

  expect(
    notes.map(({ id, kind, layer, text, screen }) => ({ id, kind, layer, text, screen })),
  ).toEqual([
    {
      id: "1:2",
      kind: "note_group",
      layer: "Upload note",
      text: `${NOTE_LABEL} :\n\ncall uploadImage\nthen poll`,
      screen: "1:1",
    },
    {
      id: "2:1",
      kind: "note_group",
      layer: "Group 52",
      text: `${NOTE_LABEL} : -> first call\n\ncall createItem after both uploads\n\n${NOTE_LABEL} :`,
      screen: null,
    },
  ]);
});

test("a selected section's notes: one beside its screen listed once, and a plain annotation label kept", async () => {
  const f1 = screen("1:1", [box("1:2", { fills: [], annotations: [{ label: "Tap to retry" }] })]);
  const section = fake({ id: "2:1", type: "SECTION", name: "S" }, [
    f1,
    text("2:2", { name: `${NOTE_LABEL}`, characters: `${NOTE_LABEL}: beside F1` }),
  ]);

  const { notes } = await run(oneFile([section]), [f1, section]);

  expect(notes.map(({ id, kind, text, screen }) => [id, kind, text, screen])).toEqual([
    ["1:2", "annotation", "Tap to retry", "1:1"],
    ["2:2", "note_layer", `${NOTE_LABEL}: beside F1`, null],
  ]);
});

test(`annotations Figma will not show: ${NOTE_LABEL} layers are still collected, and the manifest says annotations were refused`, async () => {
  const refuse = (node: Fake): Fake =>
    Object.defineProperty(node, "annotations", {
      get: () => {
        throw new Error(
          "Cannot call node.annotations: you don't have permission to view annotations on this file",
        );
      },
    });
  const f1 = refuse(
    screen("1:1", [
      refuse(text("1:2", { name: `${NOTE_LABEL}`, characters: "Image max 2MB" })),
      refuse(box("1:3", { fills: [] })),
    ]),
  );

  const exported = await run(oneFile([f1]), [f1]);

  expect(exported.notes.map(({ id, kind, text }) => [id, kind, text])).toEqual([
    ["1:2", "note_layer", "Image max 2MB"],
  ]);
  expect(exported.manifest.annotations).toBe("refused");
});

test("SC22: every prototype reaction on the exported screens is in links.json and on its layer, icons included, and every flow start of the page", async () => {
  const onClick = { type: "ON_CLICK" };
  const f2 = screen("1:9", []);
  const navigate = { type: "NODE", destinationId: "1:9", navigation: "NAVIGATE" };
  const button = box("1:2", {
    name: "Next",
    fills: [],
    reactions: [{ trigger: onClick, actions: [navigate] }],
  });
  const icon = fake(
    {
      id: "1:3",
      type: "GROUP",
      name: "Back",
      exportAsync: svgOf("1:3"),
      reactions: [{ trigger: onClick, actions: [{ type: "BACK" }] }],
    },
    [vector("1:3a"), vector("1:3b")],
  );
  const f1 = screen("1:1", [button, icon]);
  const api = oneFile([f1, f2], {}, [
    { nodeId: "1:1", name: "Onboarding" },
    { nodeId: "9:9", name: "Other" },
  ]);

  const exported = await run(api);

  expect(exported.links).toEqual({
    starts: [
      { name: "Onboarding", node: "1:1" },
      { name: "Other", node: "9:9" },
    ],
    reactions: [
      { screen: "1:1", node: "1:2", trigger: onClick, actions: [navigate] },
      { screen: "1:1", node: "1:3", trigger: onClick, actions: [{ type: "BACK" }] },
    ],
  });
  const [readButton, readIcon] = firstScreen(exported).children ?? [];
  expect(readButton?.reactions).toEqual([{ trigger: onClick, actions: [navigate] }]);
  expect(readIcon).toMatchObject({ svg: "icons/1-3.svg" });
  expect(readIcon?.children).toBeUndefined();
  expect(exported.result.counts).toMatchObject({ starts: 2, reactions: 2 });
});

test("a prototype reaction on a hidden layer, or on a layer under a hidden group, is not in links.json", async () => {
  const back = [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "BACK" }] }];
  const hiddenBox = box("1:2", { fills: [], visible: false, reactions: back });
  const inHiddenGroup = box("1:4", { fills: [], reactions: back });
  const group = fake({ id: "1:3", type: "GROUP", name: "Menu", visible: false }, [inHiddenGroup]);
  const shown = box("1:5", { fills: [], reactions: back });

  const { links } = await run(oneFile([screen("1:1", [hiddenBox, group, shown])]));

  expect(links.reactions.map((reaction) => reaction.node)).toEqual(["1:5"]);
});

test("SC23: a file with no prototype links still exports, with empty links", async () => {
  const { links } = await run(fileFixture().api);

  expect(links).toEqual({ starts: [], reactions: [] });
});

test("a screen's PNG renders while its layers are read, and is still sent before its icons", async () => {
  const events: string[] = [];
  const label = text("1:2", {
    getStyledTextSegments: () => {
      events.push("layers read");
      return [segment("Regular", 0, 11)];
    },
  });
  const frame = fake(
    {
      id: "1:1",
      type: "FRAME",
      name: "Home",
      exportAsync: async () => {
        events.push("render started");
        await Bun.sleep(20);
        events.push("render done");
        return new Uint8Array([1]);
      },
    },
    [label, vector("1:3")],
  );
  const sent: string[] = [];

  await exportDesign(
    oneFile([frame]),
    [],
    { file: (path) => sent.push(path), progress: () => {} },
    AT,
  );

  expect(events).toEqual(["render started", "layers read", "render done"]);
  expect(sent.slice(0, 3)).toEqual(["screens/1-1.png", "nodes/1-1.json", "icons/1-3.svg"]);
});

test("the component behind a nested instance is asked for once per export, however many instances show it", async () => {
  const dot = fake({ id: "C:dot", type: "COMPONENT", name: "Dot" });
  const badge = fake({ id: "C:badge", type: "COMPONENT", name: "Badge" });
  let asked = 0;
  const source = fake(
    {
      id: "6:1",
      type: "INSTANCE",
      name: "Dot",
      getMainComponentAsync: async () => {
        asked += 1;
        return dot;
      },
    },
    [vector("7:1")],
  );
  const badgeOf = (id: string) =>
    fake(
      {
        id,
        type: "INSTANCE",
        name: "Badge",
        exportAsync: svgOf(id),
        getMainComponentAsync: async () => badge,
      },
      [
        fake(
          {
            id: `I${id};6:1`,
            type: "INSTANCE",
            name: "Dot",
            getMainComponentAsync: async () => dot,
          },
          [vector(`I${id};6:1;7:1`)],
        ),
      ],
    );
  let lookups = 0;
  const api = oneFile([screen("1:1", [badgeOf("2:1"), badgeOf("2:2"), badgeOf("2:3")])], {
    getNodeByIdAsync: async (id: string) => {
      lookups += 1;
      return id === "6:1" ? source : null;
    },
  });

  await run(api);

  expect([lookups, asked]).toEqual([1, 1]);
});

test("a component property Figma gives no default, such as a slot, is listed without one", async () => {
  const card = fake(
    {
      id: "C:card",
      type: "COMPONENT",
      name: "Card",
      fills: [],
      fillStyleId: "",
      strokes: [],
      componentPropertyDefinitions: { Content: { type: "SLOT" } },
    },
    [],
  );
  const placed = fake({
    id: "1:2",
    type: "INSTANCE",
    name: "Card",
    fills: [],
    fillStyleId: "",
    strokes: [],
    getMainComponentAsync: async () => card,
  });

  const exported = await run(oneFile([screen("1:1", [placed])]));

  expect(exported.components["C:card"]).toMatchObject({
    set: null,
    properties: { Content: { type: "SLOT" } },
  });
});

test("separate layers that draw the same SVG share one icon file", async () => {
  const wifi = (id: string) =>
    fake({ id, type: "VECTOR", name: "Wifi", exportAsync: async () => '<svg d="wifi"/>' });

  const exported = await run(oneFile([screen("1:1", [wifi("1:2")]), screen("2:1", [wifi("2:2")])]));

  expect(Object.values(exported.nodes).map((tree) => tree.children?.[0]?.svg)).toEqual([
    "icons/1-2.svg",
    "icons/1-2.svg",
  ]);
  expect([...exported.files.keys()].filter((path) => path.endsWith(".svg"))).toEqual([
    "icons/1-2.svg",
  ]);
});

test("layers whose SVGs differ only by the node ids Figma embeds share one icon file", async () => {
  const fade = (id: string) => {
    const node = id.replace(":", "_");
    return fake({
      id,
      type: "VECTOR",
      name: "Fade",
      exportAsync: async () =>
        `<svg><path fill="url(#paint0_linear_${node})"/><linearGradient id="paint0_linear_${node}"/></svg>`,
    });
  };

  const exported = await run(oneFile([screen("1:1", [fade("1:2")]), screen("2:1", [fade("2:2")])]));

  expect(Object.values(exported.nodes).map((tree) => tree.children?.[0]?.svg)).toEqual([
    "icons/1-2.svg",
    "icons/1-2.svg",
  ]);
  expect([...exported.files].filter(([path]) => path.endsWith(".svg"))).toEqual([
    ["icons/1-2.svg", '<svg><path fill="url(#i0)"/><linearGradient id="i0"/></svg>'],
  ]);
});

test("every file of an export parses with its schema and every id it names resolves: styles, variables, aliases, components, icons and images", async () => {
  const styles = [
    {
      id: "S:ink",
      type: "PAINT",
      name: "Ink",
      description: "",
      paints: [solid(0, 0, 0, { boundVariables: { color: alias("V:ink") } })],
    },
    {
      id: "S:hero",
      type: "PAINT",
      name: "Hero",
      description: "",
      paints: [{ type: "IMAGE", visible: true, imageHash: "hero", scaleMode: "FILL" }],
    },
  ];
  const variables = [
    variable("V:ink", "Ink", "COLOR", { m: alias("V:base") }),
    variable("V:base", "Base", "COLOR", { m: { r: 0, g: 0, b: 0, a: 1 } }),
    variable("V:gap", "Gap", "FLOAT", { m: 8 }),
  ];
  const icon = fake(
    { id: "C:icon", type: "COMPONENT", name: "Icon", exportAsync: svgOf("C:icon") },
    [vector("C:iconv")],
  );
  const card = fake(
    {
      id: "C:card",
      type: "COMPONENT",
      name: "Card",
      fills: [solid(1, 1, 1)],
      fillStyleId: "S:hero",
      boundVariables: { itemSpacing: alias("V:gap") },
    },
    [
      fake(
        {
          id: "C:card-icon",
          type: "INSTANCE",
          name: "Icon",
          exportAsync: svgOf("C:card-icon"),
          getMainComponentAsync: async () => icon,
        },
        [vector("C:card-iconv")],
      ),
      text("C:card-title"),
    ],
  );
  const placed = fake({
    id: "1:2",
    type: "INSTANCE",
    name: "Card",
    getMainComponentAsync: async () => card,
  });
  const ink = box("1:3", { fills: [solid(0, 0, 0)], fillStyleId: "S:ink" });
  const section = fake({ id: "3:1", type: "SECTION", name: "Flow" }, [
    screen("1:1", [placed, ink]),
  ]);
  const api = oneFile([section], {
    getStyleByIdAsync: findById(styles),
    getImageByHash: () => ({ getBytesAsync: async () => new Uint8Array([0xff, 0xd8, 0xff]) }),
    variables: {
      getVariableByIdAsync: findById(variables),
      getVariableCollectionByIdAsync: findById([tokens]),
    },
  });

  const exported = await run(api);

  expect(Object.keys(exported.components)).toEqual(["C:card", "C:icon"]);
  expect(Object.keys(exported.variables.variables)).toEqual(["V:gap", "V:ink", "V:base"]);
  expect([...exported.files.keys()]).toContain("images/hero.jpg");
  expect(danglingIds(exported, exported.files)).toEqual([]);
  expect(
    danglingIds(
      exported,
      new Map([...exported.files].filter(([path]) => !path.startsWith("icons/"))),
    ),
  ).not.toEqual([]);
});

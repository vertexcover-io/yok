import { describe, expect, test } from "bun:test";
import { NodeSchema, type SpecNote, SpecSchema } from "./format.ts";
import { exportDesign, findScreens, mapInOrder, newCollect, readNode } from "./read.ts";
import { danglingRefs } from "./spec.ts";

// Plain objects shaped like Figma nodes; each child gets its parent, as Figma's own nodes do, and
// findAll walks the descendants in document order.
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
    ...props,
    parent: null,
  };
  node.findAll = (match: (node: Fake) => boolean = () => true) => descendants(node).filter(match);
  if (children === undefined) return node;
  node.children = children;
  for (const child of children) child.parent = node;
  return node;
};

const segment = (style: string, start: number, end: number) => ({
  start,
  end,
  fontName: { family: "Inter", style },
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

const fileFixture = () => {
  const exports: unknown[] = [];
  const loads: string[] = [];
  const frame = (id: string, name: string, children: Fake[] = []) =>
    fake(
      {
        id,
        type: "FRAME",
        name,
        resolvedVariableModes: {},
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
  const root = fake({ id: "0:0", type: "DOCUMENT", name: "Logo Maker" }, [pageA, pageB]);
  return { api: asApi({ root }), exports, loads, nodes: { f1, f2, f3, f4, s, c, label } };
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

  test("O53: a selected component holds no frame, so no screens and still a valid spec", async () => {
    expect((await screenIds((nodes) => [nodes.c])).screens).toEqual([]);
    const file = fileFixture();
    const sink = { file: () => {}, progress: () => {} };
    const result = await exportDesign(
      file.api,
      asNodes([file.nodes.c]),
      sink,
      "2026-12-03T10:00:00.000Z",
    );
    expect(result.spec.screens).toEqual([]);
    expect(SpecSchema.safeParse(result.spec).success).toBe(true);
  });
});

test("meta.sections lists the section around each exported screen, for the whole file and for a frame selected inside one", async () => {
  const sink = { file: () => {}, progress: () => {} };
  const sectionsOf = async (pick: (nodes: ReturnType<typeof fileFixture>["nodes"]) => Fake[]) => {
    const file = fileFixture();
    const { spec } = await exportDesign(
      file.api,
      asNodes(pick(file.nodes)),
      sink,
      "2026-12-03T10:00:00.000Z",
    );
    return spec.meta.sections;
  };

  expect(await sectionsOf(() => [])).toEqual([
    { id: "2:1", name: "S", page: "A" },
    { id: "2:2", name: "N", page: "A" },
  ]);
  expect(await sectionsOf((nodes) => [nodes.f2])).toEqual([{ id: "2:1", name: "S", page: "A" }]);
});

test("SC5: each screen is sent as a 2x PNG before the next screen is read, with progress", async () => {
  const file = fileFixture();
  const calls: unknown[] = [];
  const sink = {
    file: (path: string, data: Uint8Array | string) => calls.push(["file", path, data.length]),
    progress: (done: number, total: number) => calls.push(["progress", done, total]),
  };
  const result = await exportDesign(file.api, [], sink, "2026-12-03T10:00:00.000Z");

  expect(calls).toEqual([
    ["progress", 0, 4],
    ["file", "screens/001-F1.png", 4],
    ["progress", 1, 4],
    ["file", "screens/002-F2.png", 4],
    ["progress", 2, 4],
    ["file", "screens/003-F3.png", 4],
    ["progress", 3, 4],
    ["file", "screens/004-F4.png", 4],
    ["progress", 4, 4],
  ]);
  const twoX = { format: "PNG", constraint: { type: "SCALE", value: 2 } };
  expect(file.exports).toEqual([twoX, twoX, twoX, twoX]);

  const spec = SpecSchema.parse(result.spec);
  expect(spec.meta.scope).toBe("file");
  expect(
    spec.screens.map(({ name, image, size, section }) => ({ name, image, size, section })),
  ).toEqual([
    { name: "F1", image: "screens/001-F1.png", size: [100, 200], section: undefined },
    { name: "F2", image: "screens/002-F2.png", size: [100, 200], section: "S" },
    { name: "F3", image: "screens/003-F3.png", size: [100, 200], section: "N" },
    { name: "F4", image: "screens/004-F4.png", size: [100, 200], section: undefined },
  ]);
  expect(spec.screens.map((screen) => screen.frame.id)).toEqual(["1:1", "1:2", "1:3", "5:1"]);
});

test("SC6: a layer is written with Figma's own properties and raw values, hidden layers left out", async () => {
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
    layoutPositioning: "ABSOLUTE",
    fills: [],
    strokes: [],
    cornerRadius: 0,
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
      paddingLeft: 12,
      primaryAxisAlignItems: "MIN",
      counterAxisAlignItems: "CENTER",
      constraints: { horizontal: "MIN", vertical: "MIN" },
    },
    [title, card, hidden, badge],
  );
  const [node] = asNodes([frame]);
  if (node === undefined) throw new Error("no node");

  const read = NodeSchema.parse(
    await readNode(node, { api: asApi({}), screen: "9:1", collect: newCollect() }),
  );

  expect(read.layout).toEqual({
    mode: "VERTICAL",
    wrap: "NO_WRAP",
    itemSpacing: 8,
    padding: [16, 12, 16, 12],
    primaryAxisAlignItems: "MIN",
    counterAxisAlignItems: "CENTER",
  });
  expect(read.children?.map((child) => child.name)).toEqual(["Title", "Card", "Badge"]);
  const [readTitle, readCard, readBadge] = read.children ?? [];
  expect(readTitle?.sizing).toEqual({ horizontal: "FILL", vertical: "HUG" });
  expect(readTitle?.positioning).toBeUndefined();
  expect(readBadge?.positioning).toBe("ABSOLUTE");
  expect(readTitle?.text?.segments.map((s) => [s.fontFamily, s.fontStyle, s.fontSize])).toEqual([
    ["Inter", "Regular", 14],
    ["Inter", "Bold", 14],
  ]);
  expect(readCard?.fills).toEqual([{ type: "SOLID", color: { hex: "#2F2F2F", alpha: 0.5 } }]);
  expect(readCard?.cornerRadius).toEqual([4, 4, 0, 0]);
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
      resolvedVariableModes: {},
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

test("SC15: styled and variable-bound values point to properties, and unstyled values stay raw", async () => {
  const styles = [
    { id: "S:card", type: "PAINT", name: "Surface/Card", paints: [solid(0.11, 0.11, 0.11)] },
    {
      id: "S:body",
      type: "TEXT",
      name: "Body/Regular",
      fontName: { family: "Inter", style: "Regular" },
      fontSize: 14,
      lineHeight: { unit: "AUTO" },
      letterSpacing: { unit: "PERCENT", value: 0 },
      textCase: "ORIGINAL",
      textDecoration: "NONE",
      paragraphSpacing: 0,
    },
    { id: "S:elev", type: "EFFECT", name: "Elevation/1", effects: [shadow] },
  ];
  const variables = [
    {
      id: "V:space",
      name: "Space/md",
      variableCollectionId: "C:tokens",
      resolvedType: "FLOAT",
      scopes: ["GAP"],
      valuesByMode: { m1: 16 },
    },
    {
      id: "V:brand",
      name: "Brand/Primary",
      variableCollectionId: "C:brand",
      resolvedType: "COLOR",
      scopes: ["ALL_SCOPES"],
      valuesByMode: { light: { r: 1, g: 1, b: 1, a: 1 }, dark: { r: 0, g: 0, b: 0, a: 1 } },
    },
  ];
  const collections = [
    { id: "C:tokens", name: "Tokens", modes: [{ modeId: "m1", name: "Mode 1" }] },
    {
      id: "C:brand",
      name: "Tokens",
      modes: [
        { modeId: "light", name: "Light" },
        { modeId: "dark", name: "Dark" },
      ],
    },
  ];
  const styleLookups: string[] = [];
  const card = box("1:2", { fillStyleId: "S:card", fills: [solid(0.11, 0.11, 0.11)] });
  const label = text("1:3", {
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
    boundVariables: { itemSpacing: alias("V:space") },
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

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  const [readCard, readLabel, readRow, readBrand, readRaw, ...readLost] =
    spec.screens[0]?.frame.children ?? [];
  expect(readCard?.fills).toBe("$colors/Surface/Card");
  expect(spec.properties.colors?.["Surface/Card"]).toBe("#1C1C1C");
  expect(readLabel?.text?.segments[0]?.style).toBe("$typography/Body/Regular");
  expect(readLabel?.text?.segments[0]?.fills).toEqual([{ type: "SOLID", color: "#000000" }]);
  expect(spec.properties.typography?.["Body/Regular"]).toMatchObject({
    fontFamily: "Inter",
    fontStyle: "Regular",
    fontSize: 14,
  });
  expect(readRow?.layout?.itemSpacing).toBe("$spacing/Tokens/Space/md");
  expect(spec.properties.spacing?.["Tokens/Space/md"]).toBe(16);
  expect(readBrand?.fills).toEqual([{ type: "SOLID", color: "$colors/Tokens/Brand/Primary" }]);
  expect(spec.properties.colors?.["Tokens/Brand/Primary"]).toEqual({
    modes: { Light: "#FFFFFF", Dark: "#000000" },
  });
  expect(readRaw?.fills).toEqual([{ type: "SOLID", color: "#FF6969" }]);
  expect(Object.values(spec.properties.colors ?? {})).not.toContain("#FF6969");
  expect(readRaw?.effects).toBe("$shadows/Elevation/1");
  expect(readLost.map((node) => node.fills)).toEqual([
    [{ type: "SOLID", color: "#00FF00" }],
    [{ type: "SOLID", color: "#00FF00" }],
  ]);
  expect(styleLookups.filter((id) => id === "S:gone")).toEqual(["S:gone"]);
});

test("a translucent paint keeps its opacity beside a variable, an image or a gradient; an opaque one writes none", async () => {
  const brand = {
    id: "V:brand",
    name: "Brand",
    variableCollectionId: "C:1",
    resolvedType: "COLOR",
    scopes: ["ALL_SCOPES"],
    valuesByMode: { m: { r: 1, g: 0, b: 0, a: 1 } },
  };
  const tokens = { id: "C:1", name: "Tokens", modes: [{ modeId: "m", name: "M" }] };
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
          { position: 1, color: { r: 1, g: 1, b: 1, a: 1 } },
        ],
        gradientTransform: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      },
      solid(1, 0, 0, bound),
    ],
  });
  const api = oneFile([screen("1:1", [layer])], {
    getImageByHash: () => ({ getBytesAsync: async () => PNG }),
    variables: {
      getVariableByIdAsync: findById([brand]),
      getVariableCollectionByIdAsync: findById([tokens]),
    },
  });

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.screens[0]?.frame.children?.[0]?.fills).toEqual([
    { type: "SOLID", color: "$colors/Tokens/Brand", opacity: 0.2 },
    { type: "IMAGE", image: "$images/abc", scaleMode: "FILL", opacity: 0.5 },
    {
      type: "GRADIENT_LINEAR",
      stops: [
        { color: "$colors/Tokens/Brand", position: 0 },
        { color: "#FFFFFF", position: 1 },
      ],
      transform: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      opacity: 0.5,
    },
    { type: "SOLID", color: "$colors/Tokens/Brand" },
  ]);
});

test("a shadow's colour and a blur's radius bound to variables point to them, on a layer and in an effect style; an unbound shadow stays raw", async () => {
  const variable = (id: string, name: string, resolvedType: string, value: unknown) => ({
    id,
    name,
    variableCollectionId: "C:1",
    resolvedType,
    scopes: ["ALL_SCOPES"],
    valuesByMode: { m: value },
  });
  const variables = [
    variable("V:ink", "Shadow", "COLOR", { r: 0, g: 0, b: 0, a: 0.25 }),
    variable("V:blur", "Blur", "FLOAT", 8),
  ];
  const tokens = { id: "C:1", name: "Tokens", modes: [{ modeId: "m", name: "M" }] };
  const blur = {
    type: "LAYER_BLUR",
    visible: true,
    radius: 8,
    boundVariables: { radius: alias("V:blur") },
  };
  const styles = [{ id: "S:soft", type: "EFFECT", name: "Soft", effects: [blur] }];
  const api = oneFile(
    [
      screen("1:1", [
        box("1:2", {
          fills: [],
          effects: [
            { ...shadow, boundVariables: { color: alias("V:ink"), radius: alias("V:blur") } },
            shadow,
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

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  const [layer] = spec.screens[0]?.frame.children ?? [];
  expect(layer?.effects).toEqual([
    {
      type: "DROP_SHADOW",
      radius: "$numbers/Tokens/Blur",
      color: "$colors/Tokens/Shadow",
      offset: { x: 0, y: 2 },
      spread: 0,
    },
    {
      type: "DROP_SHADOW",
      radius: 4,
      color: { hex: "#000000", alpha: 0.25 },
      offset: { x: 0, y: 2 },
      spread: 0,
    },
  ]);
  expect(spec.properties.blur?.Soft).toEqual([
    { type: "LAYER_BLUR", radius: "$numbers/Tokens/Blur" },
  ]);
});

test("a style made only of effects or paints this format cannot read gets no entry, and its layers no reference", async () => {
  const noise = { type: "NOISE", visible: true, noiseType: "MONOTONE" };
  const video = { type: "VIDEO", visible: true, videoHash: "v1", scaleMode: "FILL" };
  const styles = [
    { id: "S:grain", type: "EFFECT", name: "Grain", effects: [noise] },
    { id: "S:clip", type: "PAINT", name: "Clip", paints: [video] },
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

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  const [layer] = spec.screens[0]?.frame.children ?? [];
  expect(layer?.effects).toBeUndefined();
  expect(layer?.fills).toBeUndefined();
  expect(spec.properties.shadows).toEqual({});
  expect(spec.properties.paints).toBeUndefined();
});

test("a layer's strokes, gradient, constraints, opacity, rotation, raw shadow and aliased corner radius are all written", async () => {
  const variable = (id: string, name: string, value: unknown) => ({
    id,
    name,
    variableCollectionId: "C:1",
    resolvedType: "FLOAT",
    scopes: ["CORNER_RADIUS"],
    valuesByMode: { m: value },
  });
  const variables = [
    variable("V:card", "Radius/Card", alias("V:md")),
    variable("V:md", "Radius/md", 8),
  ];
  const tokens = { id: "C:1", name: "Tokens", modes: [{ modeId: "m", name: "M" }] };
  const layer = box("1:2", {
    opacity: 0.5,
    rotation: 45,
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

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.screens[0]?.frame.children?.[0]).toEqual({
    id: "1:2",
    type: "RECTANGLE",
    name: "1:2",
    x: 0,
    y: 0,
    width: 100,
    height: 200,
    opacity: 0.5,
    rotation: 45,
    fills: [
      {
        type: "GRADIENT_LINEAR",
        stops: [
          { color: "#FF0000", position: 0 },
          { color: { hex: "#0000FF", alpha: 0.5 }, position: 1 },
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
    cornerRadius: "$radius/Tokens/Radius/Card",
    effects: [
      {
        type: "DROP_SHADOW",
        radius: 4,
        color: { hex: "#000000", alpha: 0.25 },
        offset: { x: 0, y: 2 },
        spread: 0,
      },
    ],
    constraints: { horizontal: "STRETCH", vertical: "TOP" },
  });
  expect(spec.properties.radius).toEqual({
    "Tokens/Radius/Card": "$radius/Tokens/Radius/md",
    "Tokens/Radius/md": 8,
  });
});

test("each screen names the mode it shows for every collection with more than one mode", async () => {
  const collections = [
    {
      id: "C:theme",
      name: "Theme",
      modes: [
        { modeId: "light", name: "Light" },
        { modeId: "dark", name: "Dark" },
      ],
    },
    { id: "C:space", name: "Spacing", modes: [{ modeId: "m", name: "Mode 1" }] },
  ];
  const light = fake({
    ...screen("1:1", []),
    resolvedVariableModes: { "C:theme": "light", "C:space": "m" },
  });
  const dark = fake({
    ...screen("1:2", []),
    resolvedVariableModes: { "C:theme": "dark", "C:space": "m" },
  });
  const api = oneFile([light, dark], {
    variables: { getVariableCollectionByIdAsync: findById(collections) },
  });

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.screens.map((s) => s.modes)).toEqual([{ Theme: "Light" }, { Theme: "Dark" }]);
});

const svgOf = (id: string) => async () => `<svg id="${id}"/>`;
const vector = (id: string) => fake({ id, type: "VECTOR", name: "Path", exportAsync: svgOf(id) });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("SC16: icons are exported once per source after their screen's PNG, and image fills by their Figma id", async () => {
  const set = fake({ id: "C:set", type: "COMPONENT_SET", name: "Icons" });
  const left = fake({ id: "C:left", type: "COMPONENT", name: "Direction=Left" });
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
  const files: [string, Uint8Array | string][] = [];
  const sink = {
    file: (path: string, data: Uint8Array | string) => files.push([path, data]),
    progress: () => {},
  };

  const result = await exportDesign(api, [], sink, "2026-12-03T10:00:00.000Z");

  const spec = SpecSchema.parse(result.spec);
  expect(spec.assets.icons).toEqual({
    "Icons/Direction=Left": {
      file: "assets/icons/Icons-Direction-Left.svg",
      node: "C:left",
      size: [100, 200],
    },
    Vector: { file: "assets/icons/Vector.svg", node: "1:4", size: [100, 200] },
    "Vector (2:2)": { file: "assets/icons/Vector-2-2.svg", node: "2:2", size: [100, 200] },
  });
  expect(files).toEqual([
    ["screens/001-Screen-1-1.png", new Uint8Array([1])],
    ["assets/icons/Icons-Direction-Left.svg", '<svg id="1:2"/>'],
    ["assets/icons/Vector.svg", '<svg id="1:4"/>'],
    ["screens/002-Screen-2-1.png", new Uint8Array([1])],
    ["assets/icons/Vector-2-2.svg", '<svg id="2:2"/>'],
    ["assets/images/abc.png", PNG],
  ]);
  const [one, two] = spec.screens;
  expect(one?.frame.children?.map((node) => [node.id, node.icon, node.children])).toEqual([
    ["1:2", "$icons/Icons/Direction=Left", undefined],
    ["1:3", "$icons/Icons/Direction=Left", undefined],
    ["1:4", "$icons/Vector", undefined],
  ]);
  expect(two?.frame.children?.[0]?.icon).toBe("$icons/Vector (2:2)");
  expect(spec.assets.images).toEqual({ abc: { file: "assets/images/abc.png" } });
  expect(two?.frame.children?.[1]?.fills).toEqual([
    { type: "IMAGE", image: "$images/abc", scaleMode: "FILL" },
  ]);
});

test("an icon used in two colours writes each instance's colours on its node, with one SVG", async () => {
  const main = fake({ id: "C:close", type: "COMPONENT", name: "Close" });
  const close = (id: string, r: number, b: number) =>
    fake(
      {
        id,
        type: "INSTANCE",
        name: "Close",
        exportAsync: svgOf(id),
        getMainComponentAsync: async () => main,
      },
      [
        fake({
          id: `${id}v`,
          type: "VECTOR",
          name: "Path",
          fills: [solid(r, 0, b)],
          strokes: [solid(r, 0, b)],
        }),
      ],
    );
  const files: string[] = [];
  const api = oneFile([screen("1:1", [close("1:2", 1, 0), close("1:3", 0, 1)])]);

  const result = await exportDesign(
    api,
    [],
    { file: (path) => files.push(path), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(
    spec.screens[0]?.frame.children?.map(({ icon, fills, strokes }) => ({ icon, fills, strokes })),
  ).toEqual([
    {
      icon: "$icons/Close",
      fills: [{ type: "SOLID", color: "#FF0000" }],
      strokes: [{ type: "SOLID", color: "#FF0000" }],
    },
    {
      icon: "$icons/Close",
      fills: [{ type: "SOLID", color: "#0000FF" }],
      strokes: [{ type: "SOLID", color: "#0000FF" }],
    },
  ]);
  expect(files.filter((path) => path.endsWith(".svg"))).toEqual(["assets/icons/Close.svg"]);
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
  const files: string[] = [];
  const api = oneFile(
    [
      screen("1:1", [
        closeOf("1:2"),
        closeOf("1:3", [
          { id: "1:3", overriddenFields: ["width"] },
          { id: "I1:3;5:2", overriddenFields: ["visible"] },
        ]),
        closeOf("1:4", [{ id: "I1:4;5:1", overriddenFields: ["fills"] }]),
        badgeOf("2:1", dot),
        badgeOf("2:2", star),
      ]),
    ],
    { getNodeByIdAsync: async (id: string) => (id === "6:1" ? source : null) },
  );

  const result = await exportDesign(
    api,
    [],
    { file: (path) => files.push(path), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.screens[0]?.frame.children?.map((child) => child.icon)).toEqual([
    "$icons/Close",
    "$icons/Close (1:3)",
    "$icons/Close",
    "$icons/Badge",
    "$icons/Badge (2:2)",
  ]);
  expect(spec.assets.icons["Close (1:3)"]?.node).toBe("1:3");
  expect(files.filter((path) => path.endsWith(".svg"))).toHaveLength(4);
  expect(danglingRefs(spec)).toEqual([]);
});

test("an icon whose shapes all draw with one paint style points to the style; shapes mixing styled and raw paints list the raw paints", async () => {
  const ink = { id: "S:ink", type: "PAINT", name: "Icon/Ink", paints: [solid(0, 0, 0)] };
  const path = (id: string, styleId: string, r: number) =>
    fake({
      id,
      type: "VECTOR",
      name: "Path",
      fills: [solid(r, 0, 0)],
      fillStyleId: styleId,
      strokes: [solid(r, 0, 0)],
      strokeStyleId: styleId,
    });
  const icon = (id: string, paths: Fake[]) =>
    fake({ id, type: "GROUP", name: `Icon ${id}`, exportAsync: svgOf(id) }, paths);
  const api = oneFile(
    [
      screen("1:1", [
        icon("1:2", [path("1:2a", "S:ink", 0), path("1:2b", "S:ink", 0)]),
        icon("1:3", [path("1:3a", "S:ink", 0), path("1:3b", "", 1)]),
      ]),
    ],
    { getStyleByIdAsync: findById([ink]) },
  );

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(
    spec.screens[0]?.frame.children?.map(({ fills, strokes }) => ({ fills, strokes })),
  ).toEqual([
    { fills: "$colors/Icon/Ink", strokes: "$colors/Icon/Ink" },
    {
      fills: [
        { type: "SOLID", color: "#000000" },
        { type: "SOLID", color: "#FF0000" },
      ],
      strokes: [
        { type: "SOLID", color: "#000000" },
        { type: "SOLID", color: "#FF0000" },
      ],
    },
  ]);
  expect(spec.properties.colors).toEqual({ "Icon/Ink": "#000000" });
  expect(danglingRefs(spec)).toEqual([]);
});

test("icon files whose names differ only in case get distinct files, for a case-insensitive disk", async () => {
  const icon = (id: string, name: string) =>
    fake({ id, type: "GROUP", name, exportAsync: svgOf(id) }, [vector(`${id}a`)]);
  const api = oneFile([screen("1:1", [icon("1:2", "icon/Close"), icon("1:3", "icon/close")])]);

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(Object.values(result.spec.assets.icons).map((entry) => entry.file)).toEqual([
    "assets/icons/icon-Close.svg",
    "assets/icons/icon-close-1-3.svg",
  ]);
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
        return '<svg id="1:2"/>';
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
  const files: [string, Uint8Array | string][] = [];
  const api = oneFile([screen("1:1", [clipped, blank])]);

  const result = await exportDesign(
    api,
    [],
    { file: (path, data) => files.push([path, data]), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(Object.keys(spec.assets.icons)).toEqual(["Clipped"]);
  expect(files).toEqual([
    ["screens/001-Screen-1-1.png", new Uint8Array([1])],
    ["assets/icons/Clipped.svg", '<svg id="1:2"/>'],
  ]);
  expect(spec.screens[0]?.frame.children?.map((node) => [node.id, node.icon])).toEqual([
    ["1:2", "$icons/Clipped"],
    ["1:3", undefined],
  ]);
  expect(danglingRefs(spec)).toEqual([]);
});

describe("SC17: an instance points to its component, which lists its variants and properties", () => {
  const button = () => {
    const variant = (id: string, name: string) =>
      fake({ id, type: "COMPONENT", name, fills: [], fillStyleId: "", strokes: [] }, [
        text(`${id}t`),
      ]);
    const pressed = variant("C:p", "State=Pressed");
    return fake(
      {
        id: "C:btn",
        type: "COMPONENT_SET",
        name: "Button",
        description: "Primary action",
        remote: false,
        componentPropertyDefinitions: {
          State: {
            type: "VARIANT",
            defaultValue: "Default",
            variantOptions: ["Default", "Pressed"],
          },
          Label: { type: "TEXT", defaultValue: "OK" },
        },
      },
      [variant("C:d", "State=Default"), pressed],
    );
  };
  const instance = (id: string, main: Fake | null) =>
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
      },
      [text(`${id}t`)],
    );
  const sink = { file: () => {}, progress: () => {} };

  test("O23 and O49: the instance names its component and values; one with no main component keeps its children and no component", async () => {
    const set = button();
    const api = oneFile([
      screen("1:1", [instance("1:2", set.children?.[1] ?? null), instance("1:3", null)]),
    ]);

    const spec = SpecSchema.parse(
      (await exportDesign(api, [], sink, "2026-12-03T10:00:00.000Z")).spec,
    );

    const [buy, orphan] = spec.screens[0]?.frame.children ?? [];
    expect(buy?.component).toBe("$components/Button");
    expect(buy?.properties).toEqual({ State: "Pressed", Label: "Go" });
    expect(buy?.children?.map((child) => child.id)).toEqual(["1:2t"]);
    expect(orphan?.component).toBeUndefined();
    expect(orphan?.children?.map((child) => child.id)).toEqual(["1:3t"]);
    const component = spec.components.Button;
    expect(component?.description).toBe("Primary action");
    expect(component?.remote).toBe(false);
    expect(component?.properties.State?.options).toEqual(["Default", "Pressed"]);
    expect(component?.properties.Label).toEqual({ type: "TEXT", default: "OK" });
    expect(
      component?.variants.map(({ name, node, size, frame }) => [
        name,
        node,
        size,
        frame.children?.[0]?.type,
      ]),
    ).toEqual([
      ["State=Default", "C:d", [100, 200], "TEXT"],
      ["State=Pressed", "C:p", [100, 200], "TEXT"],
    ]);
  });

  test("O23: an image fill whose bytes Figma cannot return fails the export, naming its hash", async () => {
    const photo = box("1:2", {
      fills: [{ type: "IMAGE", visible: true, imageHash: "gone1", scaleMode: "FILL" }],
    });
    const api = oneFile([screen("1:1", [photo])], { getImageByHash: () => null });

    await expect(exportDesign(api, [], sink, "2026-12-03T10:00:00.000Z")).rejects.toThrow("gone1");
  });
});

test("a hidden top-level frame is no screen, and a component set whose property definitions Figma refuses still exports", async () => {
  const hidden = fake({ ...screen("1:9", []), visible: false });
  const set = fake(
    { id: "C:set", type: "COMPONENT_SET", name: "Broken", remote: false, description: "" },
    [fake({ id: "C:a", type: "COMPONENT", name: "A", fills: [], fillStyleId: "", strokes: [] })],
  );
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
    componentProperties: {},
    getMainComponentAsync: async () => set.children?.[0] ?? null,
  });
  const api = oneFile([screen("1:1", [instance]), hidden]);

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(result.spec.screens.map((s) => s.node)).toEqual(["1:1"]);
  expect(result.spec.components.Broken?.properties).toEqual({});
});

describe("SC21: notes are found on the canvas, inside screens and beside them", () => {
  const canvas = () => {
    const f1 = screen("1:1", [
      text("1:2", { name: "Dev_Note", characters: "Logo max 2MB\n\nPNG only" }),
      box("1:3", { fills: [], annotations: [{ labelMarkdown: "**Tap** opens camera" }] }),
      text("1:4"),
    ]);
    const beside = fake({ id: "2:1", type: "GROUP", name: "G" }, [
      text("2:2", { name: "Label", characters: "Dev_Note : beside F1" }),
    ]);
    return { api: oneFile([f1, beside]), f1 };
  };
  const onF1: SpecNote[] = [
    { layer: "Dev_Note", node: "1:2", kind: "Dev_Note layer", text: "Logo max 2MB\n\nPNG only" },
    { layer: "1:3", node: "1:3", kind: "annotation", text: "**Tap** opens camera" },
  ];
  const sink = { file: () => {}, progress: () => {} };

  test("O28 case 1, nothing selected: F1's two notes on F1, the note beside it in the top-level notes, and no Title", async () => {
    const { api } = canvas();

    const { spec } = await exportDesign(api, [], sink, "2026-12-03T10:00:00.000Z");

    expect(spec.screens[0]?.notes).toEqual(onF1);
    expect(spec.notes).toEqual([
      { layer: "G", node: "2:1", kind: "Dev_Note group", text: "Dev_Note : beside F1" },
    ]);
    expect(spec.meta.annotations).toBe("read");
    expect(SpecSchema.parse(spec)).toEqual(spec);
  });

  test("O28 case 2, F1 selected: only F1's two notes, not the one beside it", async () => {
    const { api, f1 } = canvas();

    const { spec } = await exportDesign(api, asNodes([f1]), sink, "2026-12-03T10:00:00.000Z");

    expect(spec.screens[0]?.notes).toEqual(onF1);
    expect(spec.notes).toEqual([]);
  });
});

test("a 'Dev_Note :' label in a group: the note is every visible text in that group, in layer order, listed once", async () => {
  const f1 = screen("1:1", [
    fake({ id: "1:2", type: "GROUP", name: "Upload note" }, [
      text("1:3", { name: "Dev_Note :", characters: "Dev_Note :" }),
      text("1:4", { name: "call api", characters: "call uploadImage\nthen poll" }),
    ]),
  ]);
  const beside = fake({ id: "2:1", type: "GROUP", name: "Group 52" }, [
    text("2:2", { name: "Dev_Note : first call", characters: "Dev_Note : -> first call" }),
    text("2:3", { name: "hidden", characters: "old draft", visible: false }),
    fake({ id: "2:4", type: "FRAME", name: "Body" }, [
      text("2:5", { name: "body", characters: "call aiMockupChatbot after both uploads" }),
    ]),
    text("2:6", { name: "Dev_Note :", characters: "Dev_Note :" }),
  ]);
  const api = oneFile([f1, beside]);

  const { spec } = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(spec.screens[0]?.notes).toEqual([
    {
      layer: "Upload note",
      node: "1:2",
      kind: "Dev_Note group",
      text: "Dev_Note :\n\ncall uploadImage\nthen poll",
    },
  ]);
  expect(spec.notes).toEqual([
    {
      layer: "Group 52",
      node: "2:1",
      kind: "Dev_Note group",
      text: "Dev_Note : -> first call\n\ncall aiMockupChatbot after both uploads\n\nDev_Note :",
    },
  ]);
});

test("a selected section's notes: one beside its screen listed once, and a plain annotation label kept", async () => {
  const f1 = screen("1:1", [box("1:2", { fills: [], annotations: [{ label: "Tap to retry" }] })]);
  const section = fake({ id: "2:1", type: "SECTION", name: "S" }, [
    f1,
    text("2:2", { name: "Dev_Note", characters: "Dev_Note: beside F1" }),
  ]);
  const api = oneFile([section]);

  const { spec } = await exportDesign(
    api,
    asNodes([f1, section]),
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(spec.screens[0]?.notes).toEqual([
    { layer: "1:2", node: "1:2", kind: "annotation", text: "Tap to retry" },
  ]);
  expect(spec.notes).toEqual([
    { layer: "Dev_Note", node: "2:2", kind: "Dev_Note layer", text: "Dev_Note: beside F1" },
  ]);
});

test("annotations Figma will not show: Dev_Note layers are still collected, and spec.yaml says annotations were refused", async () => {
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
      refuse(text("1:2", { name: "Dev_Note", characters: "Logo max 2MB" })),
      refuse(box("1:3", { fills: [] })),
    ]),
  );
  const api = oneFile([f1]);

  const { spec } = await exportDesign(
    api,
    asNodes([f1]),
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(spec.screens[0]?.notes).toEqual([
    { layer: "Dev_Note", node: "1:2", kind: "Dev_Note layer", text: "Logo max 2MB" },
  ]);
  expect(spec.meta.annotations).toBe("refused");
});

test("two icon names that make one file name: the later file takes its source's id", async () => {
  const icon = (id: string, name: string) =>
    fake({ id, type: "GROUP", name, exportAsync: svgOf(id) }, [vector(`${id}a`)]);
  const api = oneFile([screen("1:1", [icon("1:2", "arrow/left"), icon("1:3", "arrow left")])]);

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(result.spec.assets.icons).toEqual({
    "arrow left": { file: "assets/icons/arrow-left-1-3.svg", node: "1:3", size: [100, 200] },
    "arrow/left": { file: "assets/icons/arrow-left.svg", node: "1:2", size: [100, 200] },
  });
});

test("SC22: every prototype link on the exported screens is in flows, with its destination, icons included", async () => {
  const onClick = { type: "ON_CLICK" };
  const f2 = screen("1:9", []);
  const button = box("1:2", {
    name: "Next",
    fills: [],
    reactions: [
      {
        trigger: onClick,
        actions: [{ type: "NODE", destinationId: "1:9", navigation: "NAVIGATE" }],
      },
    ],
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
  const api = oneFile(
    [f1, f2],
    { getNodeByIdAsync: async (id: string) => (id === "1:9" ? f2 : null) },
    [
      { nodeId: "1:1", name: "Onboarding" },
      { nodeId: "9:9", name: "Other" },
    ],
  );

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.flows.links).toEqual([
    {
      screen: "1:1",
      node: "1:2",
      name: "Next",
      trigger: { type: "ON_CLICK" },
      actions: [
        {
          type: "NODE",
          destinationId: "1:9",
          navigation: "NAVIGATE",
          destination_name: "Screen 1:9",
        },
      ],
    },
    {
      screen: "1:1",
      node: "1:3",
      name: "Back",
      trigger: { type: "ON_CLICK" },
      actions: [{ type: "BACK" }],
    },
  ]);
  expect(spec.screens[0]?.frame.children?.[1]).toMatchObject({ icon: "$icons/Back" });
  expect(spec.screens[0]?.frame.children?.[1]?.children).toBeUndefined();
  expect(spec.flows.starts).toEqual([{ name: "Onboarding", screen: "1:1" }]);
});

test("a prototype link on a hidden layer, or on a layer under a hidden group, is not in flows", async () => {
  const back = [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "BACK" }] }];
  const hiddenBox = box("1:2", { fills: [], visible: false, reactions: back });
  const inHiddenGroup = box("1:4", { fills: [], reactions: back });
  const group = fake({ id: "1:3", type: "GROUP", name: "Menu", visible: false }, [inHiddenGroup]);
  const shown = box("1:5", { fills: [], reactions: back });
  const api = oneFile([screen("1:1", [hiddenBox, group, shown])]);

  const result = await exportDesign(
    api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(result.spec.flows.links.map((link) => link.node)).toEqual(["1:5"]);
});

test("SC23: a file with no prototype links still exports, with empty flows", async () => {
  const file = fileFixture();

  const result = await exportDesign(
    file.api,
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(result.spec.flows).toEqual({ starts: [], links: [] });
  expect(SpecSchema.safeParse(result.spec).success).toBe(true);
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
      resolvedVariableModes: {},
      exportAsync: async () => {
        events.push("render started");
        await Bun.sleep(20);
        events.push("render done");
        return new Uint8Array([1]);
      },
    },
    [label],
  );
  const sent: string[] = [];

  await exportDesign(
    oneFile([frame]),
    [],
    { file: (path) => sent.push(path), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(events).toEqual(["render started", "layers read", "render done"]);
  expect(sent).toEqual(["screens/001-Home.png"]);
});

test("the component behind a nested icon is asked for once per export, however many instances show it", async () => {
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

  await exportDesign(api, [], { file: () => {}, progress: () => {} }, "2026-12-03T10:00:00.000Z");

  expect([lookups, asked]).toEqual([1, 1]);
});

test("a component property Figma gives no default, such as a slot, is listed without one", async () => {
  const card = fake(
    {
      id: "C:card",
      type: "COMPONENT",
      name: "Card",
      remote: false,
      description: "",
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
    componentProperties: {},
  });

  const result = await exportDesign(
    oneFile([screen("1:1", [placed])]),
    [],
    { file: () => {}, progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  expect(SpecSchema.parse(result.spec).components.Card?.properties).toEqual({
    Content: { type: "SLOT" },
  });
});

test("separate layers that draw the same SVG share one icon file", async () => {
  const wifi = (id: string) =>
    fake({ id, type: "VECTOR", name: "Wifi", exportAsync: async () => '<svg d="wifi"/>' });
  const files: string[] = [];

  const result = await exportDesign(
    oneFile([screen("1:1", [wifi("1:2")]), screen("2:1", [wifi("2:2")])]),
    [],
    { file: (path) => files.push(path), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );

  const spec = SpecSchema.parse(result.spec);
  expect(spec.screens.map((screen) => screen.frame.children?.[0]?.icon)).toEqual([
    "$icons/Wifi",
    "$icons/Wifi",
  ]);
  expect(Object.keys(spec.assets.icons)).toEqual(["Wifi"]);
  expect(files.filter((path) => path.endsWith(".svg"))).toEqual(["assets/icons/Wifi.svg"]);
  expect(danglingRefs(spec)).toEqual([]);
});

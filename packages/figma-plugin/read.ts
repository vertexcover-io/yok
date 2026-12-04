import type {
  Canvas,
  Component,
  Effect as EffectJson,
  Json,
  Links,
  Manifest,
  Node,
  Note,
  Paint as PaintJson,
  Segment,
  Style,
  VariableValue as ValueJson,
  Variables,
} from "./format.ts";
import {
  FORMAT,
  FORMAT_VERSION,
  idFile,
  imageExtension,
  isIconShape,
  isNoteLabel,
  NOTE_LABEL,
  opacityOf,
  round,
  stableSvgIds,
  toHex,
} from "./rules.ts";

export type Sink = Readonly<{
  // A string is UTF-8 text: the sandbox has no TextEncoder, so the window encodes it.
  file: (path: string, data: Uint8Array | string) => void;
  progress: (done: number, total: number) => void;
}>;

// What the done view counts, so the window need not unpack the files it zipped.
export type Counts = Readonly<{
  screens: number;
  icons: number;
  images: number;
  components: number;
  styles: number;
  variables: number;
  starts: number;
  reactions: number;
  notes: number;
}>;

export type ExportResult = Readonly<{ manifest: Manifest; counts: Counts }>;

type Variable = Variables["variables"][string];
type Collection = Variables["collections"][string];

// What the screens use, filled while their trees are read and keyed by Figma id, so a style,
// variable, icon or component met twice is read and exported once.
export type Collect = Readonly<{
  styles: Map<string, Promise<Style | null>>;
  variables: Map<string, Promise<Variable | null>>;
  collections: Map<string, Promise<Collection | null>>;
  // null while the component's own tree is read: one that holds an instance of itself ends.
  components: Map<string, Component | null>;
  // The icon file each icon source draws as.
  icons: Map<string, string>;
  // Each SVG drawn so far and its file: another layer drawing the same shares it.
  drawings: Map<string, string>;
  // The component a nested instance shows in its component's own copy, by that copy's id: every
  // instance of the outer component asks about the same copy.
  sources: Map<string, Promise<string | null>>;
  images: Map<string, string>;
  pending: { icons: { file: string; svg: string }[]; images: string[] };
}>;

export const newCollect = (): Collect => ({
  styles: new Map(),
  variables: new Map(),
  collections: new Map(),
  components: new Map(),
  icons: new Map(),
  drawings: new Map(),
  sources: new Map(),
  images: new Map(),
  pending: { icons: [], images: [] },
});

// Figma's API, the id of the tree's root (a screen is never an icon itself) and what the screens
// use.
export type Context = Readonly<{ api: PluginAPI; root: string; collect: Collect }>;

type Found = Readonly<{
  pages: readonly PageNode[];
  sections: readonly SectionNode[];
  screens: readonly FrameNode[];
}>;

// One item after another: what a later phase records must not depend on which of Figma's async
// lookups answers first.
export const mapInOrder = async <T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (const item of items) results.push(await read(item));
  return results;
};

// A Figma object as plain JSON, so nothing Figma attaches (symbols, getters) reaches a file. A
// value JSON cannot hold, such as figma.mixed, is null.
const toJson = (value: unknown): Json => {
  try {
    const text: string | undefined = JSON.stringify(value);
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
};

const topFrames = (parent: PageNode | SectionNode): readonly FrameNode[] =>
  parent.type === "SECTION" && !parent.visible
    ? []
    : parent.children.flatMap((child) => {
        if (child.type === "FRAME") return child.visible ? [child] : [];
        if (child.type === "SECTION") return topFrames(child);
        return [];
      });

const isContainerOfScreens = (node: BaseNode | null): boolean =>
  node?.type === "PAGE" || node?.type === "SECTION";

const screenOf = (node: BaseNode): FrameNode | null => {
  if (node.type === "FRAME" && isContainerOfScreens(node.parent)) return node;
  if (node.parent === null || node.parent.type === "PAGE") return null;
  return screenOf(node.parent);
};

export const pageOf = (node: BaseNode): PageNode => {
  if (node.type === "PAGE") return node;
  if (node.parent === null) throw new Error(`${node.id} is not on a page`);
  return pageOf(node.parent);
};

export const sectionOf = (node: BaseNode): SectionNode | null => {
  if (node.parent === null || node.parent.type === "PAGE") return null;
  return node.parent.type === "SECTION" ? node.parent : sectionOf(node.parent);
};

const findScreenId = (node: BaseNode, screenIds: ReadonlySet<string>): string | null => {
  if (screenIds.has(node.id)) return node.id;
  return node.parent === null ? null : findScreenId(node.parent, screenIds);
};

export const findScreens = async (
  api: PluginAPI,
  selection: readonly SceneNode[],
): Promise<Found> => {
  if (selection.length === 0) {
    const pages = api.root.children;
    await mapInOrder(pages, (page) => page.loadAsync());
    return { pages, sections: [], screens: pages.flatMap(topFrames) };
  }
  // Figma's own selection is on one page; yokExport's ids may name layers on several.
  const selectedPages = new Set(selection.map(pageOf));
  const pages = api.root.children.filter((page) => selectedPages.has(page));
  const sections = selection.filter((node): node is SectionNode => node.type === "SECTION");
  const chosen = new Set(
    selection
      .flatMap((node): readonly (FrameNode | null)[] =>
        node.type === "SECTION" ? topFrames(node) : [screenOf(node)],
      )
      .flatMap((frame) => (frame === null ? [] : [frame.id])),
  );
  return {
    pages,
    sections,
    screens: pages.flatMap(topFrames).filter((frame) => chosen.has(frame.id)),
  };
};

type Box = Readonly<{ x: number; y: number; width: number; height: number }>;

// The layer's place on the canvas; a node Figma gives no absolute box sits where its own x and y
// say, which is the canvas for a layer straight on a page.
const absoluteBox = (node: SceneNode): Box => {
  const box = ("absoluteBoundingBox" in node ? node.absoluteBoundingBox : null) ?? node;
  return { x: round(box.x), y: round(box.y), width: round(box.width), height: round(box.height) };
};

// Figma throws on reading annotations for an account it does not let view them on the file;
// they are read as none then, so labelled note layers are still found. null marks the refusal.
const annotationsOf = (node: SceneNode): readonly Annotation[] | null => {
  if (!("annotations" in node)) return [];
  try {
    return node.annotations;
  } catch {
    return null;
  }
};

type NoteText = Pick<Note, "kind" | "text">;

const annotationNotes = (node: SceneNode): readonly NoteText[] =>
  (annotationsOf(node) ?? []).flatMap((annotation) => {
    const text = annotation.labelMarkdown ?? annotation.label ?? "";
    return text === "" ? [] : [{ kind: "annotation" as const, text }];
  });

const isNoteLayer = (node: SceneNode): node is TextNode =>
  node.type === "TEXT" && (isNoteLabel(node.name) || isNoteLabel(node.characters));

// A designer writes the note label beside the note's own text layers in one group or frame,
// so that group or frame is the note. A label straight on a screen, section or page is its own.
const noteHolder = (layer: TextNode, screenIds: ReadonlySet<string>): SceneNode => {
  const { parent } = layer;
  if (parent === null || (parent.type !== "GROUP" && parent.type !== "FRAME")) return layer;
  return screenIds.has(parent.id) ? layer : parent;
};

const visibleTexts = (node: SceneNode): readonly string[] => {
  if (!node.visible) return [];
  if (node.type === "TEXT") return [node.characters];
  return "children" in node ? node.children.flatMap(visibleTexts) : [];
};

const labelledNoteOf = (holder: SceneNode): NoteText =>
  holder.type === "TEXT"
    ? { kind: "note_layer", text: holder.characters }
    : { kind: "note_group", text: visibleTexts(holder).join("\n\n") };

// The permission is the file's, so the exported screens and sections tell for every node.
const annotationsRefused = (found: Found): boolean =>
  [...found.screens, ...found.sections].some((node) => annotationsOf(node) === null);

// Whole file: every page, so notes beside the screens count. Selection: the exported screens and
// the selected sections. A node met twice (a screen inside a selected section) is kept once, and
// a group holding several note labels is one note.
const findNotes = (found: Found, wholeFile: boolean): readonly Note[] => {
  const screenIds = new Set(found.screens.map((screen) => screen.id));
  const roots: readonly (PageNode | FrameNode | SectionNode)[] = wholeFile
    ? found.pages
    : [...found.screens, ...found.sections];
  const nodes = roots.flatMap((root) => [
    ...(root.type === "PAGE" ? [] : [root]),
    ...root.findAll((node) => isNoteLayer(node) || annotationNotes(node).length > 0),
  ]);
  const unique = nodes.filter((node, index) => nodes.findIndex((n) => n.id === node.id) === index);
  const entries = unique.flatMap((node) => [
    ...annotationNotes(node).map((note) => ({ node, note })),
    ...(isNoteLayer(node) ? [{ node: noteHolder(node, screenIds), note: null }] : []),
  ]);
  const once = entries.filter(
    ({ node, note }, index) =>
      note !== null ||
      entries.findIndex((other) => other.note === null && other.node.id === node.id) === index,
  );
  return once.map(({ node, note }) => {
    const { kind, text } = note ?? labelledNoteOf(node);
    return {
      id: node.id,
      kind,
      layer: node.name,
      text,
      page: pageOf(node).id,
      screen: findScreenId(node, screenIds),
      ...absoluteBox(node),
    };
  });
};

const shownTree = (node: SceneNode): readonly SceneNode[] => [
  node,
  ...("children" in node ? node.children.filter((c) => c.visible).flatMap(shownTree) : []),
];

// Visible layers only: a hidden layer is left out of its screen's tree, so its reactions are too.
const readReactions = (screens: readonly FrameNode[]): Links["reactions"] =>
  screens.flatMap((screen) =>
    shownTree(screen).flatMap((node) =>
      "reactions" in node
        ? node.reactions.map((reaction) => ({
            screen: screen.id,
            node: node.id,
            trigger: toJson(reaction.trigger),
            actions: (reaction.actions ?? []).map(toJson),
          }))
        : [],
    ),
  );

const readStarts = (pages: readonly PageNode[]): Links["starts"] =>
  pages.flatMap((page) =>
    page.flowStartingPoints.map((start) => ({ name: start.name, node: start.nodeId })),
  );

const isAlias = (value: unknown): value is VariableAlias =>
  typeof value === "object" &&
  value !== null &&
  Reflect.get(value, "type") === "VARIABLE_ALIAS" &&
  typeof Reflect.get(value, "id") === "string";

const readCollection = (id: string, context: Context): Promise<Collection | null> => {
  const known = context.collect.collections.get(id);
  if (known !== undefined) return known;
  const read = context.api.variables.getVariableCollectionByIdAsync(id).then((collection) =>
    collection === null
      ? null
      : {
          name: collection.name,
          modes: collection.modes.map((mode) => ({ id: mode.modeId, name: mode.name })),
          defaultMode: collection.defaultModeId,
        },
  );
  context.collect.collections.set(id, read);
  return read;
};

// Figma's value types this format writes: an alias, a colour, a number, a string or a boolean.
// Anything else is null rather than a guess.
const variableValue = async (
  value: VariableValue | undefined,
  context: Context,
): Promise<ValueJson> => {
  if (typeof value === "number") return round(value);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value !== "object" || value === null) return null;
  if (isAlias(value)) {
    return (await readVariable(value.id, context)) === null ? null : { alias: value.id };
  }
  if ("r" in value && "g" in value && "b" in value) {
    return { color: toHex(value), ...opacityOf("a" in value ? value.a : 1) };
  }
  return null;
};

const loadVariable = async (id: string, context: Context): Promise<Variable | null> => {
  const variable = await context.api.variables.getVariableByIdAsync(id);
  if (variable === null) return null;
  if ((await readCollection(variable.variableCollectionId, context)) === null) return null;
  const values = await mapInOrder(
    Object.entries(variable.valuesByMode),
    async ([mode, value]): Promise<[string, ValueJson]> => [
      mode,
      await variableValue(value, context),
    ],
  );
  return {
    name: variable.name,
    collection: variable.variableCollectionId,
    type: variable.resolvedType,
    valuesByMode: Object.fromEntries(values),
  };
};

const readVariable = (id: string, context: Context): Promise<Variable | null> => {
  const known = context.collect.variables.get(id);
  if (known !== undefined) return known;
  const read = loadVariable(id, context);
  context.collect.variables.set(id, read);
  return read;
};

// `{ boundVariables: { FIELD: variable id } }` for each field bound to a variable Figma finds.
// Lists of aliases (a node's fills, strokes, effects) are written on each paint and effect.
const readBound = async (
  bound: object | undefined,
  context: Context,
): Promise<Pick<Node, "boundVariables">> => {
  const aliases = Object.entries(bound ?? {}).filter((entry): entry is [string, VariableAlias] =>
    isAlias(entry[1]),
  );
  const found = await mapInOrder(aliases, async ([field, alias]) =>
    (await readVariable(alias.id, context)) === null ? [] : [[field, alias.id] as const],
  );
  const fields = found.flat();
  return fields.length === 0 ? {} : { boundVariables: Object.fromEntries(fields) };
};

const visiblePaints = (paints: readonly Paint[] | symbol): readonly Paint[] =>
  typeof paints === "symbol" ? [] : paints.filter((paint) => paint.visible !== false);

const collectImage = (hash: string, context: Context): void => {
  if (context.collect.images.has(hash)) return;
  context.collect.images.set(hash, "");
  context.collect.pending.images.push(hash);
};

const readPaint = async (paint: Paint, context: Context): Promise<readonly PaintJson[]> => {
  const alpha = opacityOf(paint.opacity ?? 1);
  if (paint.type === "SOLID") {
    const bound = await readBound(paint.boundVariables, context);
    return [{ type: "SOLID", color: toHex(paint.color), ...alpha, ...bound }];
  }
  if (paint.type === "IMAGE") {
    if (paint.imageHash === null) return [];
    collectImage(paint.imageHash, context);
    return [{ type: "IMAGE", imageHash: paint.imageHash, scaleMode: paint.scaleMode, ...alpha }];
  }
  if (!("gradientStops" in paint)) return [];
  const stops = await mapInOrder(paint.gradientStops, async (stop) => ({
    position: round(stop.position),
    color: toHex(stop.color),
    ...opacityOf(stop.color.a),
    ...(await readBound(stop.boundVariables, context)),
  }));
  return [
    {
      type: paint.type,
      stops,
      transform: paint.gradientTransform.map((row) => row.map(round)),
      ...alpha,
    },
  ];
};

const readPaints = async (
  paints: readonly Paint[] | symbol,
  context: Context,
): Promise<PaintJson[]> =>
  (await mapInOrder(visiblePaints(paints), (paint) => readPaint(paint, context))).flat();

const readEffect = async (effect: Effect, context: Context): Promise<readonly EffectJson[]> => {
  if (!effect.visible) return [];
  if (effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW") {
    const bound = await readBound(effect.boundVariables, context);
    const spread = round(effect.spread ?? 0);
    return [
      {
        type: effect.type,
        radius: round(effect.radius),
        color: toHex(effect.color),
        ...opacityOf(effect.color.a),
        offset: { x: round(effect.offset.x), y: round(effect.offset.y) },
        ...(spread === 0 ? {} : { spread }),
        ...bound,
      },
    ];
  }
  if (effect.type === "LAYER_BLUR" || effect.type === "BACKGROUND_BLUR") {
    const bound = await readBound(effect.boundVariables, context);
    return [{ type: effect.type, radius: round(effect.radius), ...bound }];
  }
  return [];
};

const readEffectList = async (
  effects: readonly Effect[],
  context: Context,
): Promise<EffectJson[]> =>
  (await mapInOrder(effects, (effect) => readEffect(effect, context))).flat();

const lineHeightOf = (lineHeight: LineHeight): Segment["lineHeight"] =>
  lineHeight.unit === "AUTO"
    ? { unit: "AUTO" }
    : { unit: lineHeight.unit, value: round(lineHeight.value) };

const textCaseAndDecoration = (
  textCase: string,
  textDecoration: string,
): Pick<Segment, "textCase" | "textDecoration"> => ({
  ...(textCase === "ORIGINAL" ? {} : { textCase }),
  ...(textDecoration === "NONE" ? {} : { textDecoration }),
});

// TypeScript widens a computed key to string, so a one-key object is typed here, once.
const keyed = <K extends string, V>(key: K, value: V): { [P in K]: V } =>
  ({ [key]: value }) as { [P in K]: V };

const nonZero = <K extends string>(key: K, value: number): { [P in K]?: number } =>
  round(value) === 0 ? {} : keyed(key, round(value));

const readStyleValue = async (style: BaseStyle, context: Context): Promise<Style | null> => {
  const base = { name: style.name, description: style.description };
  if (style.type === "PAINT") {
    const value = await readPaints(style.paints, context);
    return value.length === 0 ? null : { ...base, type: "PAINT", value };
  }
  if (style.type === "EFFECT") {
    const value = await readEffectList(style.effects, context);
    return value.length === 0 ? null : { ...base, type: "EFFECT", value };
  }
  if (style.type === "GRID") {
    return { ...base, type: "GRID", value: style.layoutGrids.map((grid) => toJsonRecord(grid)) };
  }
  if (style.type !== "TEXT") return null;
  return {
    ...base,
    type: "TEXT",
    value: {
      fontFamily: style.fontName.family,
      fontStyle: style.fontName.style,
      fontSize: round(style.fontSize),
      lineHeight: lineHeightOf(style.lineHeight),
      letterSpacing: { unit: style.letterSpacing.unit, value: round(style.letterSpacing.value) },
      ...textCaseAndDecoration(style.textCase, style.textDecoration),
      ...nonZero("paragraphSpacing", style.paragraphSpacing),
      ...nonZero("paragraphIndent", style.paragraphIndent),
      ...(await readBound(style.boundVariables, context)),
    },
  };
};

const toJsonRecord = (value: object): Record<string, Json> => {
  const json = toJson(value);
  return typeof json === "object" && json !== null && !Array.isArray(json) ? json : {};
};

const readStyle = (id: string, context: Context): Promise<Style | null> => {
  const known = context.collect.styles.get(id);
  if (known !== undefined) return known;
  const read = context.api
    .getStyleByIdAsync(id)
    .then((style) => (style === null ? null : readStyleValue(style, context)));
  context.collect.styles.set(id, read);
  return read;
};

type StyleField = "fillStyleId" | "strokeStyleId" | "effectStyleId" | "textStyleId" | "gridStyleId";

// The style id when Figma finds a style this format reads; a layer keeps its raw values either way.
const readStyleId = async <K extends StyleField>(
  field: K,
  id: string | symbol,
  context: Context,
): Promise<{ [P in K]?: string }> => {
  if (typeof id !== "string" || id === "") return {};
  return (await readStyle(id, context)) === null ? {} : keyed(field, id);
};

const readFills = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<Node, "fills" | "fillStyleId">> => {
  if (!("fills" in node)) return {};
  const fills = await readPaints(node.fills, context);
  return {
    ...(fills.length === 0 ? {} : { fills }),
    ...(await readStyleId("fillStyleId", node.fillStyleId, context)),
  };
};

const readStrokeWeight = (
  node: SceneNode & MinimalStrokesMixin,
): Pick<
  Node,
  | "strokeWeight"
  | "strokeTopWeight"
  | "strokeRightWeight"
  | "strokeBottomWeight"
  | "strokeLeftWeight"
> => {
  if (typeof node.strokeWeight === "number") return { strokeWeight: round(node.strokeWeight) };
  if (!("strokeTopWeight" in node)) return {};
  return {
    strokeTopWeight: round(node.strokeTopWeight),
    strokeRightWeight: round(node.strokeRightWeight),
    strokeBottomWeight: round(node.strokeBottomWeight),
    strokeLeftWeight: round(node.strokeLeftWeight),
  };
};

const readStrokes = async (node: SceneNode, context: Context): Promise<Partial<Node>> => {
  if (!("strokes" in node)) return {};
  const strokes = await readPaints(node.strokes, context);
  if (strokes.length === 0) return {};
  return {
    strokes,
    ...(await readStyleId("strokeStyleId", node.strokeStyleId, context)),
    ...readStrokeWeight(node),
    strokeAlign: node.strokeAlign,
    ...("dashPattern" in node && node.dashPattern.length > 0
      ? { dashPattern: node.dashPattern.map(round) }
      : {}),
  };
};

const readCorners = (node: SceneNode): Pick<Node, "cornerRadius" | "rectangleCornerRadii"> => {
  if (!("cornerRadius" in node)) return {};
  if (typeof node.cornerRadius === "number") return nonZero("cornerRadius", node.cornerRadius);
  if (!("topLeftRadius" in node)) return {};
  return {
    rectangleCornerRadii: [
      round(node.topLeftRadius),
      round(node.topRightRadius),
      round(node.bottomRightRadius),
      round(node.bottomLeftRadius),
    ],
  };
};

const readEffects = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<Node, "effects" | "effectStyleId">> => {
  if (!("effects" in node)) return {};
  const effects = await readEffectList(node.effects, context);
  return {
    ...(effects.length === 0 ? {} : { effects }),
    ...(await readStyleId("effectStyleId", node.effectStyleId, context)),
  };
};

const readLook = (node: SceneNode): Pick<Node, "opacity" | "rotation" | "blendMode"> => ({
  ...("opacity" in node && node.opacity !== 1 ? { opacity: round(node.opacity) } : {}),
  ...nonZero("rotation", "rotation" in node ? node.rotation : 0),
  ...("blendMode" in node && node.blendMode !== "PASS_THROUGH" && node.blendMode !== "NORMAL"
    ? { blendMode: node.blendMode }
    : {}),
});

const readLayout = (node: SceneNode): Partial<Node> => {
  if (!("layoutMode" in node) || node.layoutMode === "NONE") return {};
  return {
    layoutMode: node.layoutMode,
    ...nonZero("itemSpacing", node.itemSpacing),
    ...nonZero("counterAxisSpacing", node.counterAxisSpacing ?? 0),
    ...nonZero("paddingTop", node.paddingTop),
    ...nonZero("paddingRight", node.paddingRight),
    ...nonZero("paddingBottom", node.paddingBottom),
    ...nonZero("paddingLeft", node.paddingLeft),
    ...(node.primaryAxisAlignItems === "MIN"
      ? {}
      : { primaryAxisAlignItems: node.primaryAxisAlignItems }),
    ...(node.counterAxisAlignItems === "MIN"
      ? {}
      : { counterAxisAlignItems: node.counterAxisAlignItems }),
    ...(node.layoutWrap === "NO_WRAP" ? {} : { layoutWrap: node.layoutWrap }),
  };
};

const inAutoLayout = (node: SceneNode): boolean =>
  node.parent !== null && "layoutMode" in node.parent && node.parent.layoutMode !== "NONE";

// A child of an auto-layout frame places itself by the parent's rules, unless it is absolute;
// any other layer by its constraints.
const readPlacement = (node: SceneNode): Partial<Node> => {
  const absolute = "layoutPositioning" in node && node.layoutPositioning === "ABSOLUTE";
  const sizing =
    "layoutSizingHorizontal" in node
      ? {
          ...(node.layoutSizingHorizontal === "FIXED"
            ? {}
            : { layoutSizingHorizontal: node.layoutSizingHorizontal }),
          ...(node.layoutSizingVertical === "FIXED"
            ? {}
            : { layoutSizingVertical: node.layoutSizingVertical }),
        }
      : {};
  const constrained =
    "constraints" in node &&
    (!inAutoLayout(node) || absolute) &&
    (node.constraints.horizontal !== "MIN" || node.constraints.vertical !== "MIN");
  return {
    ...sizing,
    ...(absolute ? { layoutPositioning: "ABSOLUTE" } : {}),
    ...(constrained ? { constraints: { ...node.constraints } } : {}),
  };
};

const SEGMENT_FIELDS = [
  "fontName",
  "fontWeight",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "textCase",
  "textDecoration",
  "fills",
  "textStyleId",
  "fillStyleId",
  "boundVariables",
] as const;

type FigmaSegment = Pick<StyledTextSegment, (typeof SEGMENT_FIELDS)[number] | "start" | "end">;

const readSegment = async (segment: FigmaSegment, context: Context): Promise<Segment> => {
  const fills = await readPaints(segment.fills, context);
  return {
    start: segment.start,
    end: segment.end,
    fontFamily: segment.fontName.family,
    fontStyle: segment.fontName.style,
    fontWeight: segment.fontWeight,
    fontSize: round(segment.fontSize),
    lineHeight: lineHeightOf(segment.lineHeight),
    letterSpacing: { unit: segment.letterSpacing.unit, value: round(segment.letterSpacing.value) },
    ...textCaseAndDecoration(segment.textCase, segment.textDecoration),
    ...(await readBound(segment.boundVariables, context)),
    ...(fills.length === 0 ? {} : { fills }),
    ...(await readStyleId("textStyleId", segment.textStyleId, context)),
    ...(await readStyleId("fillStyleId", segment.fillStyleId, context)),
  };
};

const readText = async (node: SceneNode, context: Context): Promise<Partial<Node>> => {
  if (node.type !== "TEXT") return {};
  return {
    characters: node.characters,
    segments: await mapInOrder(node.getStyledTextSegments([...SEGMENT_FIELDS]), (segment) =>
      readSegment(segment, context),
    ),
    ...(node.textAlignHorizontal === "LEFT"
      ? {}
      : { textAlignHorizontal: node.textAlignHorizontal }),
    ...(node.textAlignVertical === "TOP" ? {} : { textAlignVertical: node.textAlignVertical }),
    ...(node.textAutoResize === "NONE" ? {} : { textAutoResize: node.textAutoResize }),
    ...(await readStyleId("textStyleId", node.textStyleId, context)),
  };
};

// A layer's own fields, without what it holds: its children, its icon file, its component.
const readFields = async (node: SceneNode, context: Context): Promise<Node> => ({
  id: node.id,
  name: node.name,
  type: node.type,
  x: round(node.x),
  y: round(node.y),
  width: round(node.width),
  height: round(node.height),
  ...readLook(node),
  ...(await readFills(node, context)),
  ...(await readStrokes(node, context)),
  ...readCorners(node),
  ...(await readEffects(node, context)),
  ...("gridStyleId" in node ? await readStyleId("gridStyleId", node.gridStyleId, context) : {}),
  ...(await readBound("boundVariables" in node ? node.boundVariables : undefined, context)),
  ...readLayout(node),
  ...readPlacement(node),
  ...("clipsContent" in node && node.clipsContent ? { clipsContent: true } : {}),
  ...(await readText(node, context)),
  ...("reactions" in node && node.reactions.length > 0
    ? { reactions: node.reactions.map(toJson) }
    : {}),
});

// The layer of the main component an instance's layer stands for: Figma ids it
// `I<instance>;<layer>`, with one more `;<id>` for each instance nested on the way.
const sourceId = (id: string): string | null => {
  const [, ...path] = id.split(";");
  const [only] = path;
  if (only === undefined) return null;
  return path.length === 1 ? only : `I${path.join(";")}`;
};

const sourcedComponent = async (id: string, api: PluginAPI): Promise<string | null> => {
  const source = await api.getNodeByIdAsync(id);
  if (source?.type !== "INSTANCE") return null;
  return (await source.getMainComponentAsync())?.id ?? null;
};

// The component a nested instance was swapped to, or null when it shows its component's own.
const swappedTo = async (nested: InstanceNode, context: Context): Promise<ComponentNode | null> => {
  const id = sourceId(nested.id);
  if (id === null) return null;
  const sourced = context.collect.sources.get(id) ?? sourcedComponent(id, context.api);
  context.collect.sources.set(id, sourced);
  const original = await sourced;
  if (original === null) return null;
  const main = await nested.getMainComponentAsync();
  return main !== null && main.id !== original ? main : null;
};

const nestedInstances = (node: SceneNode): readonly InstanceNode[] =>
  shownTree(node).filter(
    (layer): layer is InstanceNode => layer !== node && layer.type === "INSTANCE",
  );

// The overrides on an instance's layers that change what it draws, not just its colours. The
// instance's own size is left out: its SVG is drawn at whatever size it is placed.
const SHAPE_FIELDS: ReadonlySet<NodeChangeProperty> = new Set<NodeChangeProperty>([
  "visible",
  "vectorNetwork",
  "pointCount",
  "innerRadius",
  "arcData",
  "booleanOperation",
  "width",
  "height",
  "x",
  "y",
  "rotation",
  "relativeTransform",
  "strokeWeight",
  "cornerRadius",
]);

// A layer shown or hidden, a shape edited, or a nested instance swapped for another component.
const overridesShape = async (node: InstanceNode, context: Context): Promise<boolean> => {
  const edited = node.overrides.some(
    ({ id, overriddenFields }) =>
      id !== node.id && overriddenFields.some((field) => SHAPE_FIELDS.has(field)),
  );
  if (edited) return true;
  const swaps = await mapInOrder(nestedInstances(node), (layer) => swappedTo(layer, context));
  return swaps.some((swap) => swap !== null);
};

// An instance draws its component's icon, so every instance of one icon component shares a file,
// unless the instance overrides its shape.
const iconSource = async (node: SceneNode, context: Context): Promise<string> => {
  if (node.type !== "INSTANCE") return node.id;
  const main = await node.getMainComponentAsync();
  if (main === null || (await overridesShape(node, context))) return node.id;
  return main.id;
};

// Figma draws an icon within what shows of it, so one clipped out of view by an ancestor fails;
// its own box still draws it. One with nothing to show fails both ways and has no SVG.
const drawIcon = (node: SceneNode): Promise<string | null> =>
  node
    .exportAsync({ format: "SVG_STRING" })
    .catch(() => node.exportAsync({ format: "SVG_STRING", useAbsoluteBounds: true }))
    .then(stableSvgIds)
    .catch(() => null);

const readSvg = async (node: SceneNode, context: Context): Promise<Pick<Node, "svg">> => {
  const source = await iconSource(node, context);
  const known = context.collect.icons.get(source);
  if (known !== undefined) return { svg: known };
  const svg = await drawIcon(node);
  if (svg === null) return {};
  const file = context.collect.drawings.get(svg) ?? `icons/${idFile(node.id)}.svg`;
  context.collect.icons.set(source, file);
  if (!context.collect.drawings.has(svg)) {
    context.collect.drawings.set(svg, file);
    context.collect.pending.icons.push({ file, svg });
  }
  return { svg: file };
};

// Figma throws on reading the definitions of a variant, which live on its set, and of a set with
// errors; the component is still exported then, with none.
const definitionsOf = (owner: ComponentNode | ComponentSetNode): Component["properties"] => {
  try {
    return toJsonRecord(owner.componentPropertyDefinitions);
  } catch {
    return {};
  }
};

// The component is claimed before its tree is read, so one whose tree holds an instance of
// itself ends instead of looping.
const readComponent = async (main: ComponentNode, context: Context): Promise<string> => {
  if (context.collect.components.has(main.id)) return main.id;
  context.collect.components.set(main.id, null);
  const set = main.parent?.type === "COMPONENT_SET" ? main.parent : null;
  context.collect.components.set(main.id, {
    name: main.name,
    key: main.key,
    remote: main.remote,
    description: main.description,
    set: set === null ? null : { id: set.id, name: set.name, properties: definitionsOf(set) },
    properties: set === null ? definitionsOf(main) : {},
    node: await readNode(main, { ...context, root: "" }),
  });
  return main.id;
};

const propertyValues = (node: InstanceNode): Record<string, string | boolean> =>
  Object.fromEntries(
    Object.entries(node.componentProperties).map(([name, property]) => [name, property.value]),
  );

// The node field an override's value is written under, when it is not the overridden field's own
// name: a text layer's font settings live in its segments, a corner in the four radii.
const FIELD_SOURCES: Readonly<Record<string, keyof Node>> = {
  fontName: "segments",
  fontSize: "segments",
  lineHeight: "segments",
  letterSpacing: "segments",
  textCase: "segments",
  textDecoration: "segments",
  styledTextSegments: "segments",
  hyperlink: "segments",
  topLeftRadius: "rectangleCornerRadii",
  topRightRadius: "rectangleCornerRadii",
  bottomLeftRadius: "rectangleCornerRadii",
  bottomRightRadius: "rectangleCornerRadii",
  stokeTopWeight: "strokeTopWeight",
};

type Override = NonNullable<Node["overrides"]>[number];

// Each overridden field's value as the layer now holds it: through the node's own readers where
// it has one, else Figma's raw value.
const readOverride = async (
  instance: InstanceNode,
  { id, overriddenFields }: { id: string; overriddenFields: readonly string[] },
  context: Context,
): Promise<readonly Override[]> => {
  const layer = id === instance.id ? instance : instance.findOne((node) => node.id === id);
  // skipInvisibleInstanceChildren hides a hidden layer from the search too.
  if (layer === null)
    return overriddenFields.includes("visible") ? [{ id, fields: { visible: false } }] : [];
  const own: Partial<Node> = {
    ...(await readFields(layer, context)),
    ...(layer.type === "INSTANCE" ? { componentProperties: propertyValues(layer) } : {}),
  };
  const fields = overriddenFields.map((field): [string, Json] => {
    const key = FIELD_SOURCES[field] ?? field;
    return [key, toJson(key in own ? Reflect.get(own, key) : Reflect.get(layer, field))];
  });
  return [{ id, fields: Object.fromEntries(fields) }];
};

// A nested instance swapped for another component records the component it shows now.
const readSwaps = async (node: InstanceNode, context: Context): Promise<readonly Override[]> => {
  const swaps = await mapInOrder(nestedInstances(node), async (layer) => {
    const main = await swappedTo(layer, context);
    if (main === null) return [];
    return [{ id: layer.id, fields: { componentId: await readComponent(main, context) } }];
  });
  return swaps.flat();
};

const mergeOverrides = (overrides: readonly Override[]): Override[] =>
  [...new Set(overrides.map((override) => override.id))].map((id) => ({
    id,
    fields: Object.assign(
      {},
      ...overrides.filter((override) => override.id === id).map((override) => override.fields),
    ),
  }));

const readInstance = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<Node, "componentId" | "componentProperties" | "overrides">> => {
  if (node.type !== "INSTANCE") return {};
  const main = await node.getMainComponentAsync();
  if (main === null) return {};
  const componentId = await readComponent(main, context);
  const properties = propertyValues(node);
  const read = await mapInOrder(node.overrides, (override) =>
    readOverride(node, override, context),
  );
  const overrides = mergeOverrides([...read.flat(), ...(await readSwaps(node, context))]);
  return {
    componentId,
    ...(Object.keys(properties).length === 0 ? {} : { componentProperties: properties }),
    ...(overrides.length === 0 ? {} : { overrides }),
  };
};

// A layer and what it holds. An icon points to its SVG and an instance to its component instead
// of listing children; an instance whose component Figma cannot find keeps them.
export const readNode = async (node: SceneNode, context: Context): Promise<Node> => {
  const fields = await readFields(node, context);
  const icon = node.id !== context.root && isIconShape(node);
  const svg = icon ? await readSvg(node, context) : {};
  const instance = await readInstance(node, context);
  if (icon || instance.componentId !== undefined) return { ...fields, ...svg, ...instance };
  const children = "children" in node ? node.children.filter((child) => child.visible) : [];
  if (children.length === 0) return fields;
  return { ...fields, children: await mapInOrder(children, (child) => readNode(child, context)) };
};

// Hands on the icons and images the last screen found, then lets them go, as for its PNG.
const flushAssets = async (context: Context, sink: Sink): Promise<void> => {
  const { icons, images } = context.collect.pending;
  for (const { file, svg } of icons.splice(0)) sink.file(file, svg);
  await mapInOrder(images.splice(0), async (hash) => {
    const bytes = await context.api.getImageByHash(hash)?.getBytesAsync();
    if (bytes === undefined) throw new Error(`image ${hash} is missing from the file`);
    const file = `images/${hash}.${imageExtension(bytes)}`;
    context.collect.images.set(hash, file);
    sink.file(file, bytes);
  });
};

const sectionChain = (node: BaseNode): readonly SectionNode[] => {
  const section = sectionOf(node);
  return section === null ? [] : [...sectionChain(section), section];
};

// Every section around an exported screen, outer before inner, once each.
const readSections = (screens: readonly FrameNode[]): Manifest["sections"] => [
  ...new Map(
    screens.flatMap(sectionChain).map((section) => [
      section.id,
      {
        id: section.id,
        name: section.name,
        page: pageOf(section).id,
        parent: sectionOf(section)?.id ?? null,
      },
    ]),
  ).values(),
];

type CanvasItem = Canvas["pages"][number]["items"][number];

const canvasItems = (
  parent: PageNode | SectionNode,
  section: string | null,
  screenIds: ReadonlySet<string>,
): CanvasItem[] =>
  parent.children
    .filter((child) => child.visible)
    .flatMap((child) => [
      {
        id: child.id,
        name: child.name,
        type: child.type,
        ...absoluteBox(child),
        section,
        screen: screenIds.has(child.id),
      },
      ...(child.type === "SECTION" ? canvasItems(child, child.id, screenIds) : []),
    ]);

const readCanvas = (found: Found): Canvas => {
  const screenIds = new Set(found.screens.map((screen) => screen.id));
  return {
    pages: found.pages.map((page) => ({
      id: page.id,
      name: page.name,
      items: canvasItems(page, null, screenIds),
    })),
  };
};

// The entries Figma found, in the order the screens first used them.
const settled = async <T>(
  entries: ReadonlyMap<string, Promise<T | null> | T | null>,
): Promise<Record<string, T>> => {
  const read = await mapInOrder([...entries], async ([id, entry]) => [id, await entry] as const);
  return Object.fromEntries(
    read.flatMap(([id, entry]): [string, T][] => (entry === null ? [] : [[id, entry]])),
  );
};

const screenEntry = (frame: FrameNode): Manifest["screens"][number] => ({
  id: frame.id,
  name: frame.name,
  page: pageOf(frame).id,
  section: sectionOf(frame)?.id ?? null,
  width: round(frame.width),
  height: round(frame.height),
  png: `screens/${idFile(frame.id)}.png`,
  nodes: `nodes/${idFile(frame.id)}.json`,
});

export const exportDesign = async (
  api: PluginAPI,
  selection: readonly SceneNode[],
  sink: Sink,
  exportedAt: string,
): Promise<ExportResult> => {
  const found = await findScreens(api, selection);
  const collect = newCollect();
  const screens = found.screens.map(screenEntry);
  for (const [index, frame] of found.screens.entries()) {
    sink.progress(index, found.screens.length);
    const context = { api, root: frame.id, collect };
    // Figma renders the PNG while the layers are read, rather than one after the other.
    const [png, tree] = await Promise.all([
      frame.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 2 } }),
      readNode(frame, context),
    ]);
    const entry = screens[index];
    if (entry === undefined) throw new Error(`screen ${frame.id} has no manifest entry`);
    sink.file(entry.png, png);
    sink.file(entry.nodes, JSON.stringify(tree));
    await flushAssets(context, sink);
  }
  sink.progress(found.screens.length, found.screens.length);

  const styles = await settled<Style>(collect.styles);
  const variables: Variables = {
    collections: await settled<Collection>(collect.collections),
    variables: await settled<Variable>(collect.variables),
  };
  const components = await settled<Component>(collect.components);
  const notes = findNotes(found, selection.length === 0);
  const links: Links = { starts: readStarts(found.pages), reactions: readReactions(found.screens) };
  const manifest: Manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    file: api.root.name,
    exported_at: exportedAt,
    scope: selection.length === 0 ? "file" : "selection",
    annotations: annotationsRefused(found) ? "refused" : "read",
    note_label: NOTE_LABEL,
    pages: found.pages.map((page) => ({ id: page.id, name: page.name })),
    sections: readSections(found.screens),
    screens,
  };
  sink.file("canvas.json", JSON.stringify(readCanvas(found)));
  sink.file("styles.json", JSON.stringify(styles));
  sink.file("variables.json", JSON.stringify(variables));
  sink.file("components.json", JSON.stringify(components));
  sink.file("notes.json", JSON.stringify({ notes }));
  sink.file("links.json", JSON.stringify(links));
  sink.file("manifest.json", JSON.stringify(manifest));
  return {
    manifest,
    counts: {
      screens: screens.length,
      icons: collect.drawings.size,
      images: collect.images.size,
      components: Object.keys(components).length,
      styles: Object.keys(styles).length,
      variables: Object.keys(variables.variables).length,
      starts: links.starts.length,
      reactions: links.reactions.length,
      notes: notes.length,
    },
  };
};

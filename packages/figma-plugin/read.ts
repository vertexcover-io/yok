import type { Spec, SpecEffect, SpecNode, SpecPaint } from "./format.ts";
import {
  buildSpec,
  claimName,
  fileSafe,
  imageExtension,
  isDevNote,
  isIconShape,
  type Note,
  round,
  screenFile,
  toColor,
} from "./spec.ts";

export type Sink = Readonly<{
  // A string is UTF-8 text: the sandbox has no TextEncoder, so the window encodes it.
  file: (path: string, data: Uint8Array | string) => void;
  progress: (done: number, total: number) => void;
}>;

export type ExportResult = Readonly<{ spec: Spec }>;

type PropertyValue = Spec["properties"][string][string];
type Component = Spec["components"][string];

// What the screens use, filled while their trees are read. The maps are keyed by Figma id, so a
// style, variable, icon or component met twice is read and exported once.
export type Collect = Readonly<{
  properties: Map<string, Map<string, PropertyValue>>;
  refs: Map<string, string | null>;
  names: Map<string, Map<string, string>>;
  icons: Map<string, string>;
  iconEntries: Map<string, Spec["assets"]["icons"][string]>;
  images: Map<string, string>;
  components: Map<string, Readonly<{ ref: string; entry: Component | null }>>;
  // The component a nested icon shows in its component's own copy, by that copy's id: every
  // instance of the outer icon asks about the same copy.
  sources: Map<string, Promise<string | null>>;
  // Each SVG drawn so far and the icon that holds it: another layer drawing the same shares it.
  drawings: Map<string, string>;
  pending: { icons: { file: string; svg: string }[]; images: string[] };
}>;

export const newCollect = (): Collect => ({
  properties: new Map(),
  refs: new Map(),
  names: new Map(),
  icons: new Map(),
  iconEntries: new Map(),
  images: new Map(),
  components: new Map(),
  sources: new Map(),
  drawings: new Map(),
  pending: { icons: [], images: [] },
});

// What every reader needs: Figma's API, the id of the screen whose tree is being read, and the
// record of what the screens use.
export type Context = Readonly<{ api: PluginAPI; screen: string; collect: Collect }>;

type Found = Readonly<{
  pages: readonly PageNode[];
  sections: readonly SectionNode[];
  screens: readonly FrameNode[];
}>;

// One item after another: the order a later phase names things in must not depend on which of
// Figma's async lookups answers first.
export const mapInOrder = async <T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (const item of items) results.push(await read(item));
  return results;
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

// Figma throws on reading annotations for an account it does not let view them on the file;
// they are read as none then, so Dev_Note layers are still found. null marks the refusal.
const annotationsOf = (node: SceneNode): readonly Annotation[] | null => {
  if (!("annotations" in node)) return [];
  try {
    return node.annotations;
  } catch {
    return null;
  }
};

const annotationNotes = (node: SceneNode): readonly Pick<Note, "kind" | "text">[] =>
  (annotationsOf(node) ?? []).flatMap((annotation) => {
    const text = annotation.labelMarkdown ?? annotation.label ?? "";
    return text === "" ? [] : [{ kind: "annotation" as const, text }];
  });

const isDevNoteLayer = (node: SceneNode): node is TextNode =>
  node.type === "TEXT" && (isDevNote(node.name) || isDevNote(node.characters));

// A designer writes a 'Dev_Note' label beside the note's own text layers in one group or frame,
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

const devNoteOf = (holder: SceneNode): Pick<Note, "kind" | "text"> =>
  holder.type === "TEXT"
    ? { kind: "Dev_Note layer", text: holder.characters }
    : { kind: "Dev_Note group", text: visibleTexts(holder).join("\n\n") };

// The permission is the file's, so the exported screens and sections tell for every node.
const annotationsRefused = (found: Found): boolean =>
  [...found.screens, ...found.sections].some((node) => annotationsOf(node) === null);

// Whole file: every page, so notes beside the screens count. Selection: the exported screens and
// the selected sections. A node met twice (a screen inside a selected section) is kept once, and
// a group holding several Dev_Note labels is one note.
const findNotes = (found: Found, wholeFile: boolean): readonly Note[] => {
  const screenIds = new Set(found.screens.map((screen) => screen.id));
  const roots: readonly (PageNode | FrameNode | SectionNode)[] = wholeFile
    ? found.pages
    : [...found.screens, ...found.sections];
  const nodes = roots.flatMap((root) => [
    ...(root.type === "PAGE" ? [] : [root]),
    ...root.findAll((node) => isDevNoteLayer(node) || annotationNotes(node).length > 0),
  ]);
  const unique = nodes.filter((node, index) => nodes.findIndex((n) => n.id === node.id) === index);
  const entries = unique.flatMap((node) => [
    ...annotationNotes(node).map((note) => ({ node, note })),
    ...(isDevNoteLayer(node) ? [{ node: noteHolder(node, screenIds), note: null }] : []),
  ]);
  const once = entries.filter(
    ({ node, note }, index) =>
      note !== null ||
      entries.findIndex((other) => other.note === null && other.node.id === node.id) === index,
  );
  return once.map(({ node, note }) => ({
    screen: findScreenId(node, screenIds),
    node: node.id,
    layer: node.name,
    ...(note ?? devNoteOf(node)),
  }));
};

type Json = Spec["flows"]["links"][number]["trigger"][string];

// A Figma object as plain JSON, so nothing Figma attaches (symbols, getters) reaches the spec.
const toJson = (value: object): Record<string, Json> => JSON.parse(JSON.stringify(value));

const readAction = async (action: Action, api: PluginAPI): Promise<Record<string, Json>> => {
  if (action.type !== "NODE" || action.destinationId === null) return toJson(action);
  const destination = await api.getNodeByIdAsync(action.destinationId);
  return {
    ...toJson(action),
    ...(destination === null ? {} : { destination_name: destination.name }),
  };
};

const readLinks = async (
  screens: readonly FrameNode[],
  api: PluginAPI,
): Promise<Spec["flows"]["links"]> => {
  // Visible layers only: a hidden layer is left out of its screen's tree, so its links are too.
  const reactions = screens.flatMap((screen) =>
    shownTree(screen).flatMap((node) =>
      "reactions" in node ? node.reactions.map((reaction) => ({ screen, node, reaction })) : [],
    ),
  );
  return mapInOrder(reactions, async ({ screen, node, reaction }) => ({
    screen: screen.id,
    node: node.id,
    name: node.name,
    trigger: reaction.trigger === null ? {} : toJson(reaction.trigger),
    actions: await mapInOrder(reaction.actions ?? [], (action) => readAction(action, api)),
  }));
};

const readStarts = (found: Found): Spec["flows"]["starts"] => {
  const screenIds = new Set(found.screens.map((screen) => screen.id));
  return found.pages.flatMap((page) =>
    page.flowStartingPoints
      .filter((start) => screenIds.has(start.nodeId))
      .map((start) => ({ name: start.name, screen: start.nodeId })),
  );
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

// The reference a Figma source gets, `$GROUP/NAME`, claimed once per source id.
const claim = (context: Context, group: string, name: string, id: string): string => {
  const claimed = context.collect.names.get(group) ?? new Map<string, string>();
  const unique = claimName(claimed, name, id);
  context.collect.names.set(group, claimed.set(unique, id));
  const ref = `$${group}/${unique}`;
  context.collect.refs.set(id, ref);
  return ref;
};

const setProperty = (context: Context, ref: string, value: PropertyValue): void => {
  const [group = "", ...rest] = ref.slice(1).split("/");
  const values = context.collect.properties.get(group) ?? new Map<string, PropertyValue>();
  context.collect.properties.set(group, values.set(rest.join("/"), value));
};

const variableGroup = (variable: Variable): string => {
  if (variable.resolvedType === "COLOR") return "colors";
  if (variable.resolvedType === "STRING") return "strings";
  if (variable.resolvedType === "BOOLEAN") return "booleans";
  const only = (scope: VariableScope) =>
    variable.scopes.length > 0 && variable.scopes.every((s) => s === scope);
  if (only("CORNER_RADIUS")) return "radius";
  if (only("GAP")) return "spacing";
  return "numbers";
};

// Figma's value types this format writes: an alias, a color, a number, a string or a boolean.
// Anything else (motion easings, composed colors) is null rather than a guess.
const variableValue = async (
  value: VariableValue | undefined,
  context: Context,
): Promise<PropertyValue> => {
  if (typeof value === "number") return round(value);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value !== "object") return null;
  if ("type" in value && value.type === "VARIABLE_ALIAS") {
    return (await variableRef(value.id, context)) ?? null;
  }
  if ("r" in value && "g" in value && "b" in value) {
    return toColor(value, "a" in value ? value.a : 1);
  }
  return null;
};

// undefined when Figma cannot find the variable: the caller keeps the raw value.
const variableRef = async (id: string, context: Context): Promise<string | undefined> => {
  if (context.collect.refs.has(id)) return context.collect.refs.get(id) ?? undefined;
  const variable = await context.api.variables.getVariableByIdAsync(id);
  const collection =
    variable === null
      ? null
      : await context.api.variables.getVariableCollectionByIdAsync(variable.variableCollectionId);
  if (variable === null || collection === null) {
    context.collect.refs.set(id, null);
    return undefined;
  }
  const ref = claim(context, variableGroup(variable), `${collection.name}/${variable.name}`, id);
  const values = await mapInOrder(
    collection.modes,
    async (mode): Promise<[string, PropertyValue]> => [
      mode.name,
      await variableValue(variable.valuesByMode[mode.modeId], context),
    ],
  );
  const [only] = values;
  setProperty(
    context,
    ref,
    values.length === 1 && only !== undefined ? only[1] : { modes: Object.fromEntries(values) },
  );
  return ref;
};

const boundRef = async (
  alias: VariableAlias | undefined,
  context: Context,
): Promise<string | undefined> =>
  alias === undefined ? undefined : variableRef(alias.id, context);

const effectGroup = (effects: readonly SpecEffect[]): string => {
  if (effects.every((e) => e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")) {
    return "shadows";
  }
  if (effects.every((e) => e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR")) return "blur";
  return "effects";
};

const paintStyleValue = async (
  style: PaintStyle,
  context: Context,
): Promise<Readonly<{ group: string; value: PropertyValue }> | null> => {
  const paints = await readPaints(style.paints, context);
  if (paints.length === 0) return null;
  const [only] = paints;
  if (paints.length === 1 && only?.type === "SOLID" && only.opacity === undefined) {
    return { group: "colors", value: only.color };
  }
  if (paints.length === 1 && only !== undefined && only.type.startsWith("GRADIENT_")) {
    return { group: "gradients", value: toJson(only) };
  }
  return { group: "paints", value: paints.map(toJson) };
};

const textStyleValue = (style: TextStyle): PropertyValue => ({
  fontFamily: style.fontName.family,
  fontStyle: style.fontName.style,
  fontSize: round(style.fontSize),
  lineHeight:
    style.lineHeight.unit === "AUTO"
      ? { unit: "AUTO" }
      : { unit: style.lineHeight.unit, value: round(style.lineHeight.value) },
  letterSpacing: { unit: style.letterSpacing.unit, value: round(style.letterSpacing.value) },
  textCase: style.textCase,
  textDecoration: style.textDecoration,
  paragraphSpacing: round(style.paragraphSpacing),
});

const styleValue = async (
  style: BaseStyle,
  context: Context,
): Promise<Readonly<{ group: string; value: PropertyValue }> | null> => {
  if (style.type === "PAINT") return paintStyleValue(style, context);
  if (style.type === "TEXT") return { group: "typography", value: textStyleValue(style) };
  if (style.type === "EFFECT") {
    const effects = await readEffectList(style.effects, context);
    if (effects.length === 0) return null;
    // SpecEffect's optional keys may be `undefined`, which a JSON value may not; copying only
    // the keys that hold a value gives the same effect as a JSON object, with no cast.
    const value = effects.map((effect) =>
      Object.fromEntries(
        Object.entries(effect).flatMap(([key, field]): [string, PropertyValue][] =>
          field === undefined ? [] : [[key, field]],
        ),
      ),
    );
    return { group: effectGroup(effects), value };
  }
  return null;
};

// undefined for no style, or a style Figma cannot find, has no group for, or holds nothing this
// format reads: the caller keeps the raw value.
const styleRef = async (id: string | symbol, context: Context): Promise<string | undefined> => {
  if (typeof id !== "string" || id === "") return undefined;
  if (context.collect.refs.has(id)) return context.collect.refs.get(id) ?? undefined;
  const style = await context.api.getStyleByIdAsync(id);
  const read = style === null ? null : await styleValue(style, context);
  if (style === null || read === null) {
    context.collect.refs.set(id, null);
    return undefined;
  }
  const ref = claim(context, read.group, style.name, id);
  setProperty(context, ref, read.value);
  return ref;
};

const styleRefField = async (
  id: string | symbol,
  context: Context,
): Promise<{ style?: string }> => {
  const style = await styleRef(id, context);
  return style === undefined ? {} : { style };
};

const readPaint = async (paint: Paint, context: Context): Promise<readonly SpecPaint[]> => {
  if (paint.visible === false) return [];
  const opacity = paint.opacity ?? 1;
  const translucent = round(opacity) === 1 ? {} : { opacity: round(opacity) };
  if (paint.type === "SOLID") {
    const bound = await boundRef(paint.boundVariables?.color, context);
    if (bound === undefined) return [{ type: "SOLID", color: toColor(paint.color, opacity) }];
    return [{ type: "SOLID", color: bound, ...translucent }];
  }
  if (paint.type === "IMAGE") {
    if (paint.imageHash === null) return [];
    if (!context.collect.images.has(paint.imageHash)) {
      context.collect.images.set(paint.imageHash, "");
      context.collect.pending.images.push(paint.imageHash);
    }
    const image = `$images/${paint.imageHash}`;
    return [{ type: "IMAGE", image, scaleMode: paint.scaleMode, ...translucent }];
  }
  if (!("gradientStops" in paint)) return [];
  return [
    {
      type: paint.type,
      stops: await mapInOrder(paint.gradientStops, async (stop) => ({
        color:
          (await boundRef(stop.boundVariables?.color, context)) ??
          toColor(stop.color, stop.color.a),
        position: round(stop.position),
      })),
      transform: paint.gradientTransform.map((row) => row.map(round)),
      ...translucent,
    },
  ];
};

const readPaints = async (
  paints: readonly Paint[] | symbol,
  context: Context,
): Promise<SpecPaint[]> =>
  typeof paints === "symbol"
    ? []
    : (await mapInOrder(paints, (paint) => readPaint(paint, context))).flat();

// Paints set from a style become the style's reference; any other paints are read one by one.
const readStyledPaints = async (
  paints: readonly Paint[] | symbol,
  styleId: string | symbol,
  context: Context,
): Promise<string | SpecPaint[]> =>
  (await styleRef(styleId, context)) ?? readPaints(paints, context);

const readEffect = async (effect: Effect, context: Context): Promise<readonly SpecEffect[]> => {
  if (!effect.visible) return [];
  const isShadow = effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW";
  if (!isShadow && effect.type !== "LAYER_BLUR" && effect.type !== "BACKGROUND_BLUR") return [];
  const radius = (await boundRef(effect.boundVariables?.radius, context)) ?? round(effect.radius);
  if (isShadow) {
    return [
      {
        type: effect.type,
        radius,
        color:
          (await boundRef(effect.boundVariables?.color, context)) ??
          toColor(effect.color, effect.color.a),
        offset: { x: round(effect.offset.x), y: round(effect.offset.y) },
        spread: round(effect.spread ?? 0),
      },
    ];
  }
  return [{ type: effect.type, radius }];
};

const readEffectList = async (
  effects: readonly Effect[],
  context: Context,
): Promise<SpecEffect[]> =>
  (await mapInOrder(effects, (effect) => readEffect(effect, context))).flat();

const readEffects = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<SpecNode, "effects">> => {
  const style = "effectStyleId" in node ? await styleRef(node.effectStyleId, context) : undefined;
  if (style !== undefined) return { effects: style };
  const effects = "effects" in node ? await readEffectList(node.effects, context) : [];
  return effects.length > 0 ? { effects } : {};
};

// A number Figma may bind to a variable: the variable's reference when bound, else the value.
const readNumber = async (
  node: SceneNode,
  field: VariableBindableNodeField,
  value: number,
  context: Context,
): Promise<number | string> => {
  const bound = "boundVariables" in node ? node.boundVariables?.[field] : undefined;
  return (await boundRef(bound, context)) ?? round(value);
};

const readCorners = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<SpecNode, "cornerRadius">> => {
  if (!("cornerRadius" in node)) return {};
  if (typeof node.cornerRadius === "number") {
    if (node.cornerRadius === 0) return {};
    return { cornerRadius: await readNumber(node, "topLeftRadius", node.cornerRadius, context) };
  }
  if (!("topLeftRadius" in node)) return {};
  return {
    cornerRadius: [
      await readNumber(node, "topLeftRadius", node.topLeftRadius, context),
      await readNumber(node, "topRightRadius", node.topRightRadius, context),
      await readNumber(node, "bottomRightRadius", node.bottomRightRadius, context),
      await readNumber(node, "bottomLeftRadius", node.bottomLeftRadius, context),
    ],
  };
};

const readStrokes = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<SpecNode, "strokes" | "strokeWeight" | "strokeAlign" | "dashPattern">> => {
  if (!("strokes" in node) || node.strokes.length === 0) return {};
  const sides: [number, number, number, number] | null =
    typeof node.strokeWeight === "number" || !("strokeTopWeight" in node)
      ? null
      : [
          round(node.strokeTopWeight),
          round(node.strokeRightWeight),
          round(node.strokeBottomWeight),
          round(node.strokeLeftWeight),
        ];
  return {
    strokes: await readStyledPaints(node.strokes, node.strokeStyleId, context),
    strokeWeight:
      sides ?? (await readNumber(node, "strokeWeight", Number(node.strokeWeight), context)),
    strokeAlign: node.strokeAlign,
    ...("dashPattern" in node && node.dashPattern.length > 0
      ? { dashPattern: node.dashPattern.map(round) }
      : {}),
  };
};

const readLayout = async (node: SceneNode, context: Context): Promise<Pick<SpecNode, "layout">> => {
  if (!("layoutMode" in node) || node.layoutMode === "NONE") return {};
  return {
    layout: {
      mode: node.layoutMode,
      wrap: node.layoutWrap,
      itemSpacing: await readNumber(node, "itemSpacing", node.itemSpacing, context),
      ...(node.counterAxisSpacing === null
        ? {}
        : {
            counterAxisSpacing: await readNumber(
              node,
              "counterAxisSpacing",
              node.counterAxisSpacing,
              context,
            ),
          }),
      padding: [
        await readNumber(node, "paddingTop", node.paddingTop, context),
        await readNumber(node, "paddingRight", node.paddingRight, context),
        await readNumber(node, "paddingBottom", node.paddingBottom, context),
        await readNumber(node, "paddingLeft", node.paddingLeft, context),
      ],
      primaryAxisAlignItems: node.primaryAxisAlignItems,
      counterAxisAlignItems: node.counterAxisAlignItems,
    },
  };
};

// A child of an auto-layout frame sizes and places itself by the parent's rules; any other child
// by its constraints.
const readPlacement = (
  node: SceneNode,
): Pick<SpecNode, "sizing" | "positioning" | "constraints"> => {
  const parent = node.parent;
  const inAutoLayout = parent !== null && "layoutMode" in parent && parent.layoutMode !== "NONE";
  if (inAutoLayout && "layoutSizingHorizontal" in node) {
    return {
      sizing: { horizontal: node.layoutSizingHorizontal, vertical: node.layoutSizingVertical },
      ...(node.layoutPositioning === "ABSOLUTE" ? { positioning: "ABSOLUTE" as const } : {}),
    };
  }
  return "constraints" in node ? { constraints: { ...node.constraints } } : {};
};

const SEGMENT_FIELDS = [
  "fontName",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "textCase",
  "textDecoration",
  "fills",
  "textStyleId",
  "fillStyleId",
] as const;

type Segment = Pick<StyledTextSegment, (typeof SEGMENT_FIELDS)[number] | "start" | "end">;

const readSegment = async (
  segment: Segment,
  context: Context,
): Promise<NonNullable<SpecNode["text"]>["segments"][number]> => ({
  start: segment.start,
  end: segment.end,
  ...(await styleRefField(segment.textStyleId, context)),
  fontFamily: segment.fontName.family,
  fontStyle: segment.fontName.style,
  fontSize: round(segment.fontSize),
  lineHeight:
    segment.lineHeight.unit === "AUTO"
      ? { unit: "AUTO" as const }
      : { unit: segment.lineHeight.unit, value: round(segment.lineHeight.value) },
  letterSpacing: { unit: segment.letterSpacing.unit, value: round(segment.letterSpacing.value) },
  textCase: segment.textCase,
  textDecoration: segment.textDecoration,
  fills: await readStyledPaints(segment.fills, segment.fillStyleId, context),
});

const readText = async (
  node: TextNode,
  context: Context,
): Promise<NonNullable<SpecNode["text"]>> => ({
  characters: node.characters,
  alignHorizontal: node.textAlignHorizontal,
  alignVertical: node.textAlignVertical,
  autoResize: node.textAutoResize,
  segments: await mapInOrder(node.getStyledTextSegments([...SEGMENT_FIELDS]), (segment) =>
    readSegment(segment, context),
  ),
});

const geometry = (
  node: SceneNode,
): Pick<SpecNode, "id" | "type" | "name" | "x" | "y" | "width" | "height"> => ({
  id: node.id,
  type: node.type,
  name: node.name,
  x: round(node.x),
  y: round(node.y),
  width: round(node.width),
  height: round(node.height),
});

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

const isSwapped = async (
  nested: InstanceNode,
  collect: Collect,
  api: PluginAPI,
): Promise<boolean> => {
  const id = sourceId(nested.id);
  if (id === null) return false;
  const sourced = collect.sources.get(id) ?? sourcedComponent(id, api);
  collect.sources.set(id, sourced);
  if ((await sourced) === null) return false;
  return (await nested.getMainComponentAsync())?.id !== (await sourced);
};

// A layer shown or hidden, a shape edited, or a nested instance swapped for another component.
const overridesShape = async (node: InstanceNode, context: Context): Promise<boolean> => {
  const edited = node.overrides.some(
    ({ id, overriddenFields }) =>
      id !== node.id && overriddenFields.some((field) => SHAPE_FIELDS.has(field)),
  );
  if (edited) return true;
  const nested = shownTree(node).filter(
    (layer): layer is InstanceNode => layer !== node && layer.type === "INSTANCE",
  );
  return (await mapInOrder(nested, (layer) => isSwapped(layer, context.collect, context.api))).some(
    Boolean,
  );
};

// An instance's icon is its component's, so every instance of one icon component shares a file,
// unless the instance overrides its shape: then it is drawn on its own, as `NAME (instance id)`.
const iconSource = async (
  node: SceneNode,
  context: Context,
): Promise<Readonly<{ id: string; name: string }>> => {
  const main = node.type === "INSTANCE" ? await node.getMainComponentAsync() : null;
  if (node.type !== "INSTANCE" || main === null) return { id: node.id, name: node.name };
  const set = main.parent?.type === "COMPONENT_SET" ? main.parent : null;
  const name = set === null ? main.name : `${set.name}/${main.name}`;
  return (await overridesShape(node, context))
    ? { id: node.id, name: `${name} (${node.id})` }
    : { id: main.id, name };
};

// Compared in lower case: on a case-insensitive disk Close.svg and close.svg are one file.
const iconFile = (context: Context, name: string, id: string): string => {
  const taken = new Set(
    [...context.collect.iconEntries.values()].map((entry) => entry.file.toLowerCase()),
  );
  const file = `assets/icons/${fileSafe(name, id)}.svg`;
  return taken.has(file.toLowerCase())
    ? `assets/icons/${fileSafe(name, id)}-${fileSafe(id, id)}.svg`
    : file;
};

const shownTree = (node: SceneNode): readonly SceneNode[] => [
  node,
  ...("children" in node ? node.children.filter((c) => c.visible).flatMap(shownTree) : []),
];

const distinct = (paints: readonly SpecPaint[]): SpecPaint[] => {
  const keys = paints.map((paint) => JSON.stringify(paint));
  return paints.filter((_, index) => keys.indexOf(keys[index] ?? "") === index);
};

type ShapePaints = Readonly<{ paints: readonly Paint[] | symbol; styleId: string | symbol }>;

// The style's reference when every painted shape draws with one paint style; otherwise the
// shapes' paints, once each, since a list of paints has no place for a reference.
const sharedPaints = async (
  shapes: readonly ShapePaints[],
  context: Context,
): Promise<string | SpecPaint[]> => {
  const painted = shapes.filter(({ paints }) => typeof paints === "symbol" || paints.length > 0);
  const styleIds = new Set(painted.map(({ styleId }) => styleId));
  const [only] = styleIds;
  const style =
    styleIds.size === 1 && only !== undefined ? await styleRef(only, context) : undefined;
  if (style !== undefined) return style;
  return distinct((await mapInOrder(painted, ({ paints }) => readPaints(paints, context))).flat());
};

// What an icon's shapes draw with: an instance recoloured from its component keeps its colours,
// though its SVG is the component's.
const iconPaints = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<SpecNode, "fills" | "strokes">> => {
  const shapes = shownTree(node);
  const fills = await sharedPaints(
    shapes.flatMap((s) => ("fills" in s ? [{ paints: s.fills, styleId: s.fillStyleId }] : [])),
    context,
  );
  const strokes = await sharedPaints(
    shapes.flatMap((s) =>
      "strokes" in s ? [{ paints: s.strokes, styleId: s.strokeStyleId }] : [],
    ),
    context,
  );
  return {
    ...(fills.length > 0 ? { fills } : {}),
    ...(strokes.length > 0 ? { strokes } : {}),
  };
};

// Figma draws an icon within what shows of it, so one clipped out of view by an ancestor fails;
// its own box still draws it. One with nothing to show fails both ways and has no SVG.
const drawIcon = (node: SceneNode): Promise<string | null> =>
  node
    .exportAsync({ format: "SVG_STRING" })
    .catch(() => node.exportAsync({ format: "SVG_STRING", useAbsoluteBounds: true }))
    .catch(() => null);

const readIcon = async (node: SceneNode, context: Context): Promise<SpecNode> => {
  const source = await iconSource(node, context);
  const known = context.collect.icons.get(source.id);
  const paints = await iconPaints(node, context);
  if (known !== undefined) return { ...geometry(node), ...paints, icon: known };
  const svg = await drawIcon(node);
  if (svg === null) return { ...geometry(node), ...paints };
  const drawn = context.collect.drawings.get(svg);
  if (drawn !== undefined) {
    context.collect.icons.set(source.id, drawn);
    return { ...geometry(node), ...paints, icon: drawn };
  }
  const ref = claim(context, "icons", source.name, source.id);
  const name = ref.slice("$icons/".length);
  const file = iconFile(context, name, source.id);
  context.collect.icons.set(source.id, ref);
  context.collect.drawings.set(svg, ref);
  context.collect.iconEntries.set(name, {
    file,
    node: source.id,
    size: [round(node.width), round(node.height)],
  });
  context.collect.pending.icons.push({ file, svg });
  return { ...geometry(node), ...paints, icon: ref };
};

// Figma throws on reading the definitions of a component set with errors; the component is
// still exported, with no properties.
const definitionsOf = (
  owner: ComponentNode | ComponentSetNode,
): ComponentPropertyDefinitions | null => {
  try {
    return owner.componentPropertyDefinitions;
  } catch {
    return null;
  }
};

const readDefinitions = (owner: ComponentNode | ComponentSetNode): Component["properties"] =>
  Object.fromEntries(
    Object.entries(definitionsOf(owner) ?? {}).map(([name, definition]) => [
      name,
      {
        type: definition.type,
        // Figma gives some types, such as a slot, no default.
        ...(definition.defaultValue === undefined ? {} : { default: definition.defaultValue }),
        ...(definition.variantOptions === undefined
          ? {}
          : { options: [...definition.variantOptions] }),
      },
    ]),
  );

// A component met for the first time is claimed before its variants are read, so a component
// whose variants hold an instance of itself ends instead of looping.
const componentRef = async (
  owner: ComponentNode | ComponentSetNode,
  context: Context,
): Promise<string> => {
  const known = context.collect.components.get(owner.id);
  if (known !== undefined) return known.ref;
  const ref = claim(context, "components", owner.name, owner.id);
  context.collect.components.set(owner.id, { ref, entry: null });
  const members =
    owner.type === "COMPONENT_SET"
      ? owner.children.filter((child): child is ComponentNode => child.type === "COMPONENT")
      : [owner];
  const variants = await mapInOrder(
    members,
    async (member): Promise<Component["variants"][number]> => ({
      name: member.name,
      node: member.id,
      size: [round(member.width), round(member.height)],
      frame: await readNode(member, { ...context, screen: member.id }),
    }),
  );
  const entry: Component = {
    node: owner.id,
    remote: owner.remote,
    ...(owner.description === "" ? {} : { description: owner.description }),
    properties: readDefinitions(owner),
    variants,
  };
  context.collect.components.set(owner.id, { ref, entry });
  return ref;
};

const readInstance = async (
  node: SceneNode,
  context: Context,
): Promise<Pick<SpecNode, "component" | "properties">> => {
  if (node.type !== "INSTANCE") return {};
  const main = await node.getMainComponentAsync();
  if (main === null) return {};
  const owner = main.parent?.type === "COMPONENT_SET" ? main.parent : main;
  return {
    component: await componentRef(owner, context),
    properties: Object.fromEntries(
      Object.entries(node.componentProperties).map(([name, property]) => [name, property.value]),
    ),
  };
};

export const readNode = async (node: SceneNode, context: Context): Promise<SpecNode> => {
  if (node.id !== context.screen && isIconShape(node)) return readIcon(node, context);
  const fills =
    "fills" in node ? await readStyledPaints(node.fills, node.fillStyleId, context) : [];
  const children = "children" in node ? node.children.filter((child) => child.visible) : [];
  return {
    ...geometry(node),
    ...("opacity" in node && node.opacity !== 1 ? { opacity: round(node.opacity) } : {}),
    ...("rotation" in node && node.rotation !== 0 ? { rotation: round(node.rotation) } : {}),
    ...(fills.length > 0 ? { fills } : {}),
    ...(await readStrokes(node, context)),
    ...(await readCorners(node, context)),
    ...(await readEffects(node, context)),
    ...("clipsContent" in node ? { clipsContent: node.clipsContent } : {}),
    ...(await readLayout(node, context)),
    ...readPlacement(node),
    ...(node.type === "TEXT" ? { text: await readText(node, context) } : {}),
    ...(await readInstance(node, context)),
    ...(children.length > 0
      ? { children: await mapInOrder(children, (child) => readNode(child, context)) }
      : {}),
  };
};

// The mode a screen shows for each collection with more than one, by name: a variable's value
// differs by mode, so a builder needs the screen's to pick it.
const readModes = async (
  frame: FrameNode,
  api: PluginAPI,
): Promise<Pick<Spec["screens"][number], "modes">> => {
  const named = await mapInOrder(
    Object.entries(frame.resolvedVariableModes),
    async ([collectionId, modeId]): Promise<readonly [string, string][]> => {
      const collection = await api.variables.getVariableCollectionByIdAsync(collectionId);
      if (collection === null || collection.modes.length < 2) return [];
      const mode = collection.modes.find((m) => m.modeId === modeId);
      return mode === undefined ? [] : [[collection.name, mode.name]];
    },
  );
  const modes = Object.fromEntries(named.flat());
  return Object.keys(modes).length > 0 ? { modes } : {};
};

// Hands on the icons and images the last screen found, then lets them go, as for its PNG.
const flushAssets = async (context: Context, sink: Sink): Promise<void> => {
  const { icons, images } = context.collect.pending;
  for (const { file, svg } of icons.splice(0)) sink.file(file, svg);
  await mapInOrder(images.splice(0), async (hash) => {
    const bytes = await context.api.getImageByHash(hash)?.getBytesAsync();
    if (bytes === undefined) throw new Error(`image ${hash} is missing from the file`);
    const file = `assets/images/${hash}.${imageExtension(bytes)}`;
    context.collect.images.set(hash, file);
    sink.file(file, bytes);
  });
};

export const exportDesign = async (
  api: PluginAPI,
  selection: readonly SceneNode[],
  sink: Sink,
  exportedAt: string,
): Promise<ExportResult> => {
  const found = await findScreens(api, selection);
  const collect = newCollect();
  const screens: Spec["screens"] = [];
  for (const [index, frame] of found.screens.entries()) {
    sink.progress(index, found.screens.length);
    const image = screenFile(index + 1, frame.name, frame.id);
    // Figma renders the PNG while the layers are read, rather than one after the other.
    const [png, modes, tree] = await Promise.all([
      frame.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 2 } }),
      readModes(frame, api),
      readNode(frame, { api, screen: frame.id, collect }),
    ]);
    sink.file(image, png);
    const section = sectionOf(frame);
    screens.push({
      name: frame.name,
      node: frame.id,
      page: pageOf(frame).name,
      ...(section === null ? {} : { section: section.name }),
      image,
      size: [round(frame.width), round(frame.height)],
      ...modes,
      frame: tree,
    });
    await flushAssets({ api, screen: frame.id, collect }, sink);
  }
  sink.progress(found.screens.length, found.screens.length);
  const links = await readLinks(found.screens, api);
  const spec = buildSpec({
    file: api.root.name,
    exportedAt,
    scope: selection.length === 0 ? "file" : "selection",
    pages: found.pages.map((page) => ({ id: page.id, name: page.name })),
    sections: [
      ...new Map(
        found.screens.flatMap((screen) => {
          const section = sectionOf(screen);
          if (section === null) return [];
          return [[section.id, { id: section.id, name: section.name, page: pageOf(section).name }]];
        }),
      ).values(),
    ],
    screens,
    properties: Object.fromEntries(
      [...collect.properties].map(([group, values]) => [group, Object.fromEntries(values)]),
    ),
    icons: Object.fromEntries(collect.iconEntries),
    images: Object.fromEntries([...collect.images].map(([hash, file]) => [hash, { file }])),
    components: Object.fromEntries(
      [...collect.components.values()].flatMap(({ ref, entry }) =>
        entry === null ? [] : [[ref.slice("$components/".length), entry]],
      ),
    ),
    flows: { starts: readStarts(found), links },
    notes: findNotes(found, selection.length === 0),
    annotations: annotationsRefused(found) ? "refused" : "read",
  });
  return { spec };
};

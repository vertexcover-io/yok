#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  NonEmptyStringSchema,
  parseJson,
  parseYaml,
  readIfExists,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";

export const SPEC_FILE = "spec.yaml";

const EDGE = "top|bottom|leading|trailing|centerX|centerY";
const AttachmentSchema = z
  .string()
  .regex(
    new RegExp(`^([A-Za-z0-9_]+)\\.(${EDGE})$`),
    "Expected ELEMENT.EDGE, such as parent.top, safeArea.bottom or title.bottom",
  );
const OffsetSchema = z.union(
  [z.number(), z.strictObject({ to: AttachmentSchema, offset: z.number() })],
  "Expected a number of points from the parent's same edge, or { to: ELEMENT.EDGE, offset: NUMBER }",
);
const LengthSchema = z.union(
  [
    z.number(),
    z.enum(["fill", "hug"]),
    z.strictObject({ ratio: z.number().positive(), of: NonEmptyStringSchema }),
  ],
  'Expected a number of points, "fill", "hug" or { ratio: NUMBER, of: ELEMENT.width }',
);
// Values only: a sentence in a layout cannot be compared with code.
const LayoutSchema = z.strictObject({
  top: OffsetSchema.optional(),
  bottom: OffsetSchema.optional(),
  leading: OffsetSchema.optional(),
  trailing: OffsetSchema.optional(),
  centerX: OffsetSchema.optional(),
  centerY: OffsetSchema.optional(),
  width: LengthSchema.optional(),
  height: LengthSchema.optional(),
  minWidth: z.number().optional(),
  maxWidth: z.number().optional(),
  minHeight: z.number().optional(),
  maxHeight: z.number().optional(),
  // takes the height a taller screen adds, and gives it up first on a shorter one
  grows: z.boolean().optional(),
  approx: z.boolean().optional(),
});

const PropsSchema = z.record(z.string(), z.unknown());
type Element = Readonly<{
  type?: string | undefined;
  use?: string | undefined;
  props?: Record<string, unknown> | undefined;
  overrides?: Record<string, unknown> | undefined;
  layout?: z.infer<typeof LayoutSchema> | undefined;
  children?: Record<string, Element> | undefined;
}>;
const ElementSchema: z.ZodType<Element> = z.lazy(() =>
  z
    .looseObject({
      type: z.string().optional(),
      use: z.string().optional(),
      props: PropsSchema.optional(),
      overrides: PropsSchema.optional(),
      layout: LayoutSchema.optional(),
      children: z.record(z.string(), ElementSchema).optional(),
    })
    .refine(({ type, use }) => type !== undefined || use !== undefined, "Expected a type or a use"),
);

const FrameSchema = z.looseObject({
  file: NonEmptyStringSchema,
  node: NonEmptyStringSchema,
  size: z.tuple([z.number(), z.number()]),
  shows: NonEmptyStringSchema,
});
// A component or a screen. A state's other keys are its changes from the default.
const PartSchema = z.looseObject({
  // the screen a sheet or dialog sits on, which its frames draw too
  over: NonEmptyStringSchema.optional(),
  props: PropsSchema.optional(),
  children: z.record(z.string(), ElementSchema).optional(),
  frames: z.array(FrameSchema).optional(),
  states: z
    .record(z.string(), z.looseObject({ frames: z.array(FrameSchema).optional() }))
    .optional(),
});
type Part = z.infer<typeof PartSchema>;

const SpecSchema = z.looseObject({
  meta: z.looseObject({
    base_frame: z.strictObject({ width: z.number().positive(), height: z.number().positive() }),
    // How the project scales a value: value / base_frame.width * min(device width, max_width).
    scaling: z
      .strictObject({
        properties: z.array(NonEmptyStringSchema).min(1),
        max_width: z.number().positive().optional(),
        source: NonEmptyStringSchema,
      })
      .nullable(),
    devices: z
      .array(z.strictObject({ name: NonEmptyStringSchema, width: z.number().positive() }))
      .min(1),
    // Exported screens by node id, and layers by name wherever they are drawn, such as a status bar.
    left_out: z
      .array(
        z.union([
          z.looseObject({ node: NonEmptyStringSchema, because: NonEmptyStringSchema }),
          z.looseObject({ layer: NonEmptyStringSchema, because: NonEmptyStringSchema }),
        ]),
      )
      .default([]),
  }),
  properties: z.record(z.string(), z.record(z.string(), z.unknown())),
  assets: z.strictObject({
    icons: z.record(z.string(), z.unknown()).default({}),
    images: z.record(z.string(), z.unknown()).default({}),
  }),
  components: z.record(z.string(), PartSchema),
  screens: z.record(z.string(), PartSchema),
  flows: z.unknown(),
});
export type Spec = z.infer<typeof SpecSchema>;

type Parsed = Readonly<{ spec: Spec }> | Readonly<{ problems: readonly string[] }>;

export const parseSpec = (text: string): Parsed => {
  const yaml = parseYaml(text, SPEC_FILE);
  if (!yaml.ok) return { problems: [yaml.error] };
  const parsed = SpecSchema.safeParse(yaml.value);
  if (parsed.success) return { spec: parsed.data };
  return {
    problems: parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
  };
};

const REF = /\$([A-Za-z_]\w*)\.(\w+)/g;

const strings = (value: unknown): readonly string[] => {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
};

// GROUP.NAME for every $GROUP.NAME a value holds, at any depth.
const refsIn = (value: unknown): readonly string[] =>
  strings(value).flatMap((text) =>
    [...text.matchAll(REF)].map(([, group, name]) => `${group}.${name}`),
  );

const usesIn = (children: Part["children"]): readonly string[] =>
  Object.values(children ?? {}).flatMap(({ use, children: inner }) => [
    ...(use === undefined ? [] : [use]),
    ...usesIn(inner),
  ]);

const framesOf = ({ frames = [], states = {} }: Part) => [
  ...frames,
  ...Object.values(states).flatMap((state) => state.frames ?? []),
];

const repeated = (values: readonly string[]): readonly string[] => [
  ...new Set(values.filter((value, index) => values.indexOf(value) !== index)),
];

// References that name nothing, frames listed twice, and screen elements with no layout.
const formatProblems = (spec: Spec): readonly string[] => {
  const { conventions: _, ...body } = spec;
  const known = new Set(
    Object.entries({ ...spec.properties, ...spec.assets }).flatMap(([group, entries]) =>
      Object.keys(entries).map((name) => `${group}.${name}`),
    ),
  );
  const parts = [...Object.entries(spec.components), ...Object.entries(spec.screens)];
  return [
    ...[...new Set(refsIn(body))]
      .filter((ref) => !known.has(ref))
      .map((ref) => `$${ref} names no entry in properties or assets`),
    ...parts.flatMap(([name, part]) =>
      usesIn(part.children)
        .filter((use) => !(use in spec.components))
        .map((use) => `${name}: use ${use} names no component`),
    ),
    ...parts.flatMap(([name, { over }]) =>
      over === undefined || over in spec.screens ? [] : [`${name}: over ${over} names no screen`],
    ),
    ...repeated(parts.flatMap(([, part]) => framesOf(part).map(({ node }) => node))).map(
      (node) => `frame ${node} is listed twice: a frame sits on one screen or state`,
    ),
    ...Object.entries(spec.screens).flatMap(([name, { children = {} }]) =>
      Object.entries(children)
        .filter(([, { layout }]) => layout === undefined || Object.keys(layout).length === 0)
        .map(([child]) => `${name}.${child} has no layout: say what it is attached to, in points`),
    ),
  ];
};

const FORMAT = "yok-figma-export";

// The export's side of the check: what Figma recorded, read from the plugin's files.
const PaintSchema = z.looseObject({
  type: z.string(),
  color: z.string().optional(),
  imageHash: z.string().nullish(),
  visible: z.boolean().optional(),
  stops: z.array(z.looseObject({ color: z.string() })).optional(),
});
type Fields = Readonly<Record<string, unknown>>;
// A run of text in one style. Figma writes a line height or a letter spacing with its unit.
const MeasureSchema = z.looseObject({ unit: z.string(), value: z.number().optional() });
const SegmentSchema = z.looseObject({
  fontSize: z.number(),
  fontWeight: z.number(),
  fontFamily: z.string().optional(),
  lineHeight: MeasureSchema.optional(),
  letterSpacing: MeasureSchema.optional(),
  textCase: z.string().optional(),
});
type Node = Readonly<{
  id?: string | undefined;
  name?: string | undefined;
  visible?: boolean | undefined;
  fills?: readonly z.infer<typeof PaintSchema>[] | undefined;
  strokes?: readonly z.infer<typeof PaintSchema>[] | undefined;
  segments?: readonly z.infer<typeof SegmentSchema>[] | undefined;
  svg?: string | undefined;
  componentId?: string | undefined;
  overrides?: readonly Readonly<{ id: string; fields: Fields }>[] | undefined;
  children?: readonly Node[] | undefined;
}>;
const SegmentsSchema = z.array(SegmentSchema);
const NodeSchema: z.ZodType<Node> = z.lazy(() =>
  z.looseObject({
    id: z.string().optional(),
    name: z.string().optional(),
    visible: z.boolean().optional(),
    fills: z.array(PaintSchema).optional(),
    strokes: z.array(PaintSchema).optional(),
    segments: SegmentsSchema.optional(),
    svg: z.string().optional(),
    componentId: z.string().optional(),
    overrides: z
      .array(z.looseObject({ id: z.string(), fields: z.record(z.string(), z.unknown()) }))
      .optional(),
    children: z.array(NodeSchema).optional(),
  }),
);
const ManifestSchema = z.looseObject({
  format: z.literal(FORMAT),
  screens: z.array(z.looseObject({ id: z.string(), name: z.string(), nodes: z.string() })),
});
const ComponentsSchema = z.record(z.string(), z.looseObject({ node: NodeSchema.nullish() }));
type Components = z.infer<typeof ComponentsSchema>;

type Tree = Readonly<{ components: Components; leftOut: ReadonlySet<string> }>;

// The paints of an overridden field. The plugin writes a paint it could not read, which is always a
// hidden one, in Figma's raw shape: it draws nothing, so it is dropped.
const paintsIn = (value: unknown): readonly z.infer<typeof PaintSchema>[] =>
  (Array.isArray(value) ? value : []).flatMap((paint) => {
    const read = PaintSchema.safeParse(paint);
    return read.success ? [read.data] : [];
  });

// A layer as an instance changes it: only the fields the check reads.
const withFields = (node: Node, fields: Fields | undefined): Node => {
  if (fields === undefined) return node;
  const segments = SegmentsSchema.safeParse(fields["segments"]);
  const { svg, componentId, visible } = fields;
  return {
    ...node,
    ...("fills" in fields ? { fills: paintsIn(fields["fills"]) } : {}),
    ...("strokes" in fields ? { strokes: paintsIn(fields["strokes"]) } : {}),
    ...(segments.success ? { segments: segments.data } : {}),
    ...(typeof svg === "string" ? { svg } : {}),
    ...(typeof componentId === "string" ? { componentId } : {}),
    ...(typeof visible === "boolean" ? { visible } : {}),
  };
};

// The instance being read into: the id its component's layers carry in an override, less their own,
// and the fields each one is given.
type Scope = Readonly<{ prefix: string; overrides: ReadonlyMap<string, Fields> }>;

// A layer, its descendants, and the layers of each component an instance uses as that instance
// changes them, without the layers the spec leaves out. An override names a layer of the component
// as INSTANCE;LAYER, with one more id for each instance between them.
const layersOf = (
  raw: Node,
  tree: Tree,
  inside: readonly string[] = [],
  scope?: Scope,
): readonly Node[] => {
  const id = scope === undefined || raw.id === undefined ? raw.id : `${scope.prefix};${raw.id}`;
  const own = raw.overrides ?? [];
  const node = withFields(
    withFields(raw, own.find((override) => override.id === raw.id)?.fields),
    id === undefined ? undefined : scope?.overrides.get(id),
  );
  const { name, componentId, children = [] } = node;
  if (node.visible === false || (name !== undefined && tree.leftOut.has(name))) return [];
  const isNew = componentId !== undefined && !inside.includes(componentId);
  const main = isNew ? tree.components[componentId]?.node : null;
  const below = children.flatMap((child) => layersOf(child, tree, inside, scope));
  if (!main || (main.name !== undefined && tree.leftOut.has(main.name))) return [node, ...below];
  // The instance's own overrides are written from its id in its own component; an outer instance's
  // are already written from the top, and win.
  const prefix = scope === undefined ? `I${id ?? ""}` : (id ?? scope.prefix);
  const ownPrefix = `I${raw.id ?? ""};`;
  const inner: Scope = {
    prefix,
    overrides: new Map([
      ...own
        .filter((override) => override.id.startsWith(ownPrefix))
        .map(
          (override) =>
            [`${prefix};${override.id.slice(ownPrefix.length)}`, override.fields] as const,
        ),
      ...(scope?.overrides ?? []),
    ]),
  };
  // The component's own layer is the instance: what the instance sets stands in for it.
  const root: Node = {
    ...main,
    ...("fills" in node ? { fills: node.fills } : {}),
    ...("strokes" in node ? { strokes: node.strokes } : {}),
    ...("segments" in node ? { segments: node.segments } : {}),
    children: undefined,
  };
  return [
    node,
    ...below,
    root,
    ...(main.children ?? []).flatMap((child) =>
      layersOf(child, tree, [...inside, componentId ?? ""], inner),
    ),
  ];
};

const coloursIn = (value: unknown): readonly string[] =>
  strings(value)
    .flatMap((text) => text.match(/#[0-9A-Fa-f]{6}\b/g) ?? [])
    .map((c) => c.toUpperCase());

const gradientKey = (colours: readonly string[]): string =>
  [...colours]
    .map((colour) => colour.toUpperCase())
    .sort()
    .join(" ");

const paintsOf = ({ fills = [], strokes = [] }: Node) =>
  [...fills, ...strokes].filter(({ visible }) => visible !== false);

// A text style as both sides are compared: sizes in points, and a field the export does not state
// left undefined, so it is not compared.
type TextStyle = Readonly<{
  size: number;
  weight: number;
  family?: string | undefined;
  lineHeight?: number | "auto" | undefined;
  letterSpacing?: number | undefined;
  textCase?: string | undefined;
}>;

const toPoints = (value: number): number => Math.round(value * 100) / 100;

// upper, lower, title or smallcaps, and nothing for text left as typed.
const caseOf = (written: string | undefined): string => {
  const name = (written ?? "").toLowerCase().replaceAll(/[^a-z]|case$|forced$/g, "");
  return name === "original" || name === "none" ? "" : name;
};

// A Figma measure in points: a percentage is that share of the font size.
const measureOf = (
  measure: z.infer<typeof MeasureSchema> | undefined,
  size: number,
): number | "auto" | undefined => {
  if (measure === undefined) return undefined;
  if (measure.unit === "AUTO" || measure.value === undefined) return "auto";
  return toPoints(measure.unit === "PERCENT" ? (size * measure.value) / 100 : measure.value);
};

const drawnStyle = (segment: z.infer<typeof SegmentSchema>): TextStyle => {
  const spacing = measureOf(segment.letterSpacing, segment.fontSize);
  return {
    size: segment.fontSize,
    weight: segment.fontWeight,
    family: segment.fontFamily,
    lineHeight: measureOf(segment.lineHeight, segment.fontSize),
    letterSpacing: spacing === "auto" ? 0 : spacing,
    textCase: segment.textCase === undefined ? undefined : caseOf(segment.textCase),
  };
};

const TypeStyleSchema = z.looseObject({
  fontSize: z.number(),
  fontWeight: z.number(),
  fontFamily: z.string().optional(),
  lineHeight: z.union([z.number(), z.string()]).optional(),
  letterSpacing: z.number().optional(),
  textCase: z.string().optional(),
});

// A typography entry, with what it leaves out read as Figma's default: an automatic line height,
// no letter spacing, and text as typed.
const writtenStyle = (value: unknown): TextStyle | undefined => {
  const style = TypeStyleSchema.safeParse(value).data;
  if (style === undefined) return undefined;
  const { lineHeight = "auto" } = style;
  return {
    size: style.fontSize,
    weight: style.fontWeight,
    family: style.fontFamily,
    lineHeight: typeof lineHeight === "number" ? lineHeight : "auto",
    letterSpacing: style.letterSpacing ?? 0,
    textCase: caseOf(style.textCase),
  };
};

// Two measures a reader of the spec would call the same: a percentage rarely comes out whole.
const near = (a: number | "auto" | undefined, b: number | "auto" | undefined): boolean =>
  typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= 0.05 : a === b;

// Whether the entry is the style the export draws, on every field the export states.
const isStyle = (drawn: TextStyle, written: TextStyle): boolean =>
  drawn.size === written.size &&
  drawn.weight === written.weight &&
  (drawn.family === undefined ||
    drawn.family.trim().toLowerCase() === written.family?.trim().toLowerCase()) &&
  (drawn.lineHeight === undefined || near(drawn.lineHeight, written.lineHeight)) &&
  (drawn.letterSpacing === undefined || near(drawn.letterSpacing, written.letterSpacing)) &&
  (drawn.textCase === undefined || drawn.textCase === written.textCase);

// The style as the spec writes it, so the line says what the missing entry holds.
const describeStyle = ({
  family,
  size,
  weight,
  lineHeight,
  letterSpacing,
  textCase,
}: TextStyle): string =>
  [
    `${family === undefined ? "" : `${family} `}${size} pt, weight ${weight}`,
    ...(lineHeight === undefined ? [] : [`line height ${lineHeight}`]),
    ...(letterSpacing ? [`letter spacing ${letterSpacing}`] : []),
    ...(textCase ? [`${textCase} case`] : []),
  ].join(", ");

type Drawn = Readonly<{
  gradients: ReadonlySet<string>;
  colours: ReadonlySet<string>;
  // each style once, by its description
  fonts: ReadonlyMap<string, TextStyle>;
  files: ReadonlySet<string>;
}>;

const drawnIn = (layers: readonly Node[]): Drawn => {
  const paints = layers.flatMap(paintsOf);
  return {
    gradients: new Set(
      paints.flatMap(({ stops }) => (stops ? [gradientKey(stops.map(({ color }) => color))] : [])),
    ),
    colours: new Set(paints.flatMap(({ color }) => (color ? [color.toUpperCase()] : []))),
    fonts: new Map(
      layers
        .flatMap(({ segments = [] }) => segments.map(drawnStyle))
        .map((style) => [describeStyle(style), style]),
    ),
    files: new Set([
      ...layers.flatMap(({ svg }) => (svg ? [basename(svg)] : [])),
      ...paints.flatMap(({ imageHash }) => (imageHash ? [imageHash] : [])),
    ]),
  };
};

// A part's own references, and those of every component it uses and the screen it sits over.
const refsOfPart = (spec: Spec, part: Part, inside: readonly string[] = []): readonly string[] => [
  ...refsIn(part),
  ...[...new Set([...usesIn(part.children), ...(part.over === undefined ? [] : [part.over])])]
    .filter((name) => !inside.includes(name))
    .flatMap((name) => {
      const other = spec.components[name] ?? spec.screens[name];
      return other === undefined ? [] : refsOfPart(spec, other, [...inside, name]);
    }),
];

// Throws one readable line when the file is missing, is not JSON, or is in another shape.
const readJsonAs = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
  const text = await readIfExists(path);
  if (text === null) throw new Error(`${path} is missing: the export is incomplete`);
  const json = parseJson(text);
  if (!json.ok) throw new Error(`${path}: ${json.error}`);
  const read = schema.safeParse(json.value);
  if (read.success) return read.data;
  const issues = read.error.issues.map(({ path: at, message }) => `${at.join(".")}: ${message}`);
  throw new Error(`${path} is not the plugin's export: ${issues.slice(0, 3).join("; ")}`);
};

const SCREENS_NAMED = 3;

// A fact missing from the spec, on one exported screen.
type Gap = Readonly<{ what: string; screen: string }>;

// One line per fact, however many screens draw it.
const describeGaps = (gaps: readonly Gap[]): readonly string[] =>
  [...Map.groupBy(gaps, ({ what }) => what)].map(([what, group]) => {
    const screens = group.map(({ screen }) => screen);
    const more = screens.length - SCREENS_NAMED;
    return `${what}, drawn by ${screens.slice(0, SCREENS_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  });

// What the export draws and the spec leaves out. Gradients are checked screen by screen, since one
// left off a background is the miss a reader of the picture makes most.
const coverageProblems = async (spec: Spec, dir: string): Promise<readonly string[]> => {
  const found = parseJson((await readIfExists(join(dir, "manifest.json"))) ?? "null");
  // Another tool's manifest, or none: there is no export to compare with.
  const format = z.looseObject({ format: z.string() }).safeParse(found.ok ? found.value : null);
  if (found.ok && format.data?.format !== FORMAT) return [];
  const manifest = await readJsonAs(join(dir, "manifest.json"), ManifestSchema);
  const components: Components =
    (await readIfExists(join(dir, "components.json"))) === null
      ? {}
      : await readJsonAs(join(dir, "components.json"), ComponentsSchema);
  const parts = [...Object.entries(spec.screens), ...Object.entries(spec.components)];
  const homes = new Map(
    parts.flatMap(([name, part]) => framesOf(part).map(({ node }) => [node, { name, part }])),
  );
  const leftOut = new Set(spec.meta.left_out.flatMap((e) => ("node" in e ? [String(e.node)] : [])));
  const layers = new Set(
    spec.meta.left_out.flatMap((e) => ("layer" in e ? [String(e.layer)] : [])),
  );
  const tree = { components, leftOut: layers };
  const { gradients = {}, typography = {} } = spec.properties;
  const gradientNames = Map.groupBy(Object.entries(gradients), ([, value]) =>
    gradientKey(coloursIn(value)),
  );
  const colours = new Set(coloursIn(spec));
  const fonts = Object.values(typography).flatMap((value) => writtenStyle(value) ?? []);
  const files = strings(spec.assets).map((file) => basename(file));
  const perScreen = manifest.screens.map(async ({ id, name, nodes }): Promise<readonly Gap[]> => {
    if (leftOut.has(id)) return [];
    const screen = `${name} (${id})`;
    const home = homes.get(id);
    if (home === undefined) return [{ what: "no frames list and no meta.left_out entry", screen }];
    const drawn = drawnIn(layersOf(await readJsonAs(join(dir, nodes), NodeSchema), tree));
    const refs = new Set(refsOfPart(spec, home.part));
    const isUsed = (key: string): boolean =>
      gradientNames.get(key)?.some(([gradient]) => refs.has(`gradients.${gradient}`)) ?? false;
    const isListed = (file: string): boolean => files.some((listed) => listed.startsWith(file));
    return [
      ...[...drawn.gradients]
        .filter((key) => !isUsed(key))
        .map((key) => `no element of ${home.name} uses a gradient of ${key}`),
      ...[...drawn.colours].filter((c) => !colours.has(c)).map((c) => `no colour ${c}`),
      ...[...drawn.fonts]
        .filter(([, style]) => !fonts.some((written) => isStyle(style, written)))
        .map(([described]) => `no typography at ${described}`),
      ...[...drawn.files].filter((f) => !isListed(f)).map((f) => `no assets entry for ${f}`),
    ].map((what) => ({ what, screen }));
  });
  return describeGaps((await Promise.all(perScreen)).flat());
};

// Every problem with DIR/spec.yaml: its shape, its references, and what the export in DIR draws
// that it leaves out.
export const checkSpecFolder = async (dir: string): Promise<readonly string[]> => {
  const text = await readIfExists(join(dir, SPEC_FILE));
  if (text === null) return [`${join(dir, SPEC_FILE)} does not exist`];
  const parsed = parseSpec(text);
  if ("problems" in parsed) return parsed.problems;
  const coverage = await coverageProblems(parsed.spec, dir).catch((error: unknown) => [
    error instanceof Error ? error.message : String(error),
  ]);
  return [...formatProblems(parsed.spec), ...coverage];
};

export type SpecElement = Readonly<{ id: string; owner: string; element: Element }>;

const elementsUnder = (owner: string, prefix: string, children: Part["children"]): SpecElement[] =>
  Object.entries(children ?? {}).flatMap(([name, element]) => {
    const id = `${prefix}.${name}`;
    return [{ id, owner, element }, ...elementsUnder(owner, id, element.children)];
  });

// Everything there is to build, once each: a screen's or component's own look as OWNER.background,
// then each element by its path.
export const specElements = (spec: Spec): readonly SpecElement[] =>
  [...Object.entries(spec.components), ...Object.entries(spec.screens)].flatMap(([owner, part]) => [
    ...(Object.keys(part.props ?? {}).length === 0
      ? []
      : [{ id: `${owner}.background`, owner, element: { type: "background", props: part.props } }]),
    ...elementsUnder(owner, owner, part.children),
  ]);

// The screens with a frame isBuilt accepts, or with no frame at all, and every component they use.
export const builtParts = (spec: Spec, isBuilt: (file: string) => boolean): ReadonlySet<string> => {
  const built = Object.entries(spec.screens).filter(([, screen]) => {
    const frames = framesOf(screen);
    return frames.length === 0 || frames.some(({ file }) => isBuilt(file));
  });
  const withUses = (name: string, part: Part, inside: readonly string[]): readonly string[] => [
    name,
    ...usesIn(part.children)
      .filter((use) => !inside.includes(use))
      .flatMap((use) => {
        const component = spec.components[use];
        return component === undefined ? [] : withUses(use, component, [...inside, use]);
      }),
  ];
  return new Set(built.flatMap(([name, screen]) => withUses(name, screen, [])));
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A value with every $GROUP.NAME in it replaced by the entry it names, at any depth. A reference
// that comes back to itself is left as written.
const resolveRefs = (spec: Spec, value: unknown, seen: readonly string[] = []): unknown => {
  if (typeof value === "string") {
    const [, group = "", name = ""] = /^\$(\w+)\.(\w+)$/.exec(value) ?? [];
    const found = spec.properties[group]?.[name];
    const ref = `${group}.${name}`;
    if (found === undefined || found === null || seen.includes(ref)) return value;
    return resolveRefs(spec, found, [...seen, ref]);
  }
  if (Array.isArray(value)) return value.map((child) => resolveRefs(spec, child, seen));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, resolveRefs(spec, child, seen)]),
  );
};

const flatten = (value: unknown, path: string): readonly (readonly [string, unknown])[] =>
  isRecord(value)
    ? Object.entries(value).flatMap(([key, child]) =>
        flatten(child, path === "" ? key : `${path}.${key}`),
      )
    : [[path, value]];

const round = (value: number): number => Math.round(value * 100) / 100;

export type ExpectedValue = Readonly<{
  id: string;
  property: string;
  figma: unknown;
  // the value on each of meta.devices, by name
  devices: Readonly<Record<string, unknown>>;
}>;

// The value every property of every element has on each device. A property the project scales is
// computed from its Figma value; every other one is the same everywhere.
export const expectedValues = (spec: Spec): readonly ExpectedValue[] => {
  const { base_frame, scaling, devices } = spec.meta;
  const valueOn = (property: string, figma: unknown, width: number): unknown => {
    // layout.top.offset is the top's distance, as layout.top is when written as a number
    const named = /^layout\.(\w+)\.offset$/.exec(property)?.[1];
    const last = named ?? property.split(".").at(-1) ?? property;
    if (typeof figma !== "number" || !scaling?.properties.includes(last)) return figma;
    return round((figma / base_frame.width) * Math.min(width, scaling.max_width ?? width));
  };
  return specElements(spec).flatMap(({ id, element }) => {
    const { props = {}, overrides = {}, layout = {} } = element;
    return flatten(resolveRefs(spec, { ...props, ...overrides, layout }), "").map(
      ([property, figma]) => ({
        id,
        property,
        figma,
        devices: Object.fromEntries(
          devices.map(({ name, width }) => [name, valueOn(property, figma, width)]),
        ),
      }),
    );
  });
};

// The ticket-fetcher stage's verifier: a registered design spec is well formed and leaves out
// nothing its export draws.
export const checkSpec = async (input: VerifierInput): Promise<VerifierResult> => {
  const artifact = input.artifacts.find(({ type }) => type === "design-spec");
  if (artifact === undefined || !("path" in artifact)) return { pass: true, findings: [] };
  const problems = await checkSpecFolder(dirname(artifact.path));
  return {
    pass: problems.length === 0,
    findings: problems.map((message) => ({ message, path: artifact.path })),
  };
};

const cell = (value: unknown): string =>
  (typeof value === "string" ? value : JSON.stringify(value)).replaceAll("|", "\\|");

const USAGE = `usage: spec.ts check DIR | elements DIR [--part NAME]... | expected DIR [--part NAME]...

DIR holds spec.yaml, beside the Figma export it was written from.
check     prints ok, or one problem per line: a broken reference, a layout that is not values, or
          something the export draws that the spec leaves out
elements  prints the id of everything there is to build
expected  prints a table of every value each element has on each of the spec's devices, scaled
          values computed
NAME is a screen or a component; without --part, all of them.
`;

export const main = async (argv: readonly string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { part: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return void process.stdout.write(USAGE);
  const [command, dir] = positionals;
  if (dir === undefined || !["check", "elements", "expected"].includes(command ?? "")) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (command === "check") {
    const problems = await checkSpecFolder(dir);
    console.log(problems.length === 0 ? "ok" : problems.join("\n"));
    if (problems.length > 0) process.exitCode = 1;
    return;
  }
  const parsed = parseSpec(await readFile(join(dir, SPEC_FILE), "utf8"));
  if ("problems" in parsed) throw new Error(parsed.problems.join("\n"));
  const { spec } = parsed;
  const wanted = (id: string): boolean =>
    values.part === undefined || values.part.includes(id.split(".")[0] ?? "");
  if (command === "elements") {
    const ids = specElements(spec).map(({ id }) => id);
    return console.log(ids.filter(wanted).join("\n"));
  }
  const names = spec.meta.devices.map(({ name }) => name);
  const rows = expectedValues(spec)
    .filter(({ id }) => wanted(id))
    .map(({ id, property, figma, devices }) =>
      [id, property, cell(figma), ...names.map((name) => cell(devices[name]))].join(" | "),
    );
  const header = ["Element", "Property", "Figma", ...names];
  const lines = [header.join(" | "), header.map(() => "---").join("|"), ...rows];
  console.log(lines.map((line) => `| ${line} |`).join("\n"));
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

import * as z from "zod";
import { FORMAT, FORMAT_VERSION } from "./rules.ts";

export type Json = z.infer<ReturnType<typeof z.json>>;

const HexSchema = z.string().regex(/^#[0-9A-F]{6}$/);
const opacity = z.number().min(0).max(1).optional();
// `{ FIELD: variable id }`, each id an entry in variables.json.
const BoundSchema = z.record(z.string(), z.string());
const boundVariables = BoundSchema.optional();

export const PaintSchema = z.union([
  z.strictObject({ type: z.literal("SOLID"), color: HexSchema, opacity, boundVariables }),
  z.strictObject({
    type: z.enum(["GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"]),
    stops: z.array(
      z.strictObject({ position: z.number(), color: HexSchema, opacity, boundVariables }),
    ),
    transform: z.array(z.array(z.number())),
    opacity,
  }),
  z.strictObject({
    type: z.literal("IMAGE"),
    imageHash: z.string(),
    scaleMode: z.string(),
    opacity,
  }),
]);
export type Paint = z.infer<typeof PaintSchema>;

export const EffectSchema = z.union([
  z.strictObject({
    type: z.enum(["DROP_SHADOW", "INNER_SHADOW"]),
    radius: z.number(),
    color: HexSchema,
    opacity,
    offset: z.strictObject({ x: z.number(), y: z.number() }),
    spread: z.number().optional(),
    boundVariables,
  }),
  z.strictObject({
    type: z.enum(["LAYER_BLUR", "BACKGROUND_BLUR"]),
    radius: z.number(),
    boundVariables,
  }),
]);
export type Effect = z.infer<typeof EffectSchema>;

const LineHeightSchema = z.union([
  z.strictObject({ unit: z.literal("AUTO") }),
  z.strictObject({ unit: z.enum(["PIXELS", "PERCENT"]), value: z.number() }),
]);
const LetterSpacingSchema = z.strictObject({
  unit: z.enum(["PIXELS", "PERCENT"]),
  value: z.number(),
});

const TextSettingsShape = {
  fontFamily: z.string(),
  fontStyle: z.string(),
  fontWeight: z.number().optional(),
  fontSize: z.number(),
  lineHeight: LineHeightSchema,
  letterSpacing: LetterSpacingSchema,
  textCase: z.string().optional(),
  textDecoration: z.string().optional(),
  boundVariables,
};

export const SegmentSchema = z.strictObject({
  start: z.int(),
  end: z.int(),
  ...TextSettingsShape,
  fills: z.array(PaintSchema).optional(),
  textStyleId: z.string().optional(),
  fillStyleId: z.string().optional(),
});
export type Segment = z.infer<typeof SegmentSchema>;

const IconPathSchema = z.string().regex(/^icons\/[A-Za-z0-9_-]+\.svg$/);

// One Figma layer, under Figma's own type and property names. Figma's enum values pass through as
// strings, so a new Figma value never fails an export.
export const NodeSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  opacity: z.number().optional(),
  rotation: z.number().optional(),
  blendMode: z.string().optional(),
  fills: z.array(PaintSchema).optional(),
  strokes: z.array(PaintSchema).optional(),
  strokeWeight: z.number().optional(),
  strokeTopWeight: z.number().optional(),
  strokeRightWeight: z.number().optional(),
  strokeBottomWeight: z.number().optional(),
  strokeLeftWeight: z.number().optional(),
  strokeAlign: z.string().optional(),
  dashPattern: z.array(z.number()).optional(),
  cornerRadius: z.number().optional(),
  rectangleCornerRadii: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  effects: z.array(EffectSchema).optional(),
  fillStyleId: z.string().optional(),
  strokeStyleId: z.string().optional(),
  effectStyleId: z.string().optional(),
  textStyleId: z.string().optional(),
  gridStyleId: z.string().optional(),
  boundVariables,
  layoutMode: z.string().optional(),
  itemSpacing: z.number().optional(),
  counterAxisSpacing: z.number().optional(),
  paddingTop: z.number().optional(),
  paddingRight: z.number().optional(),
  paddingBottom: z.number().optional(),
  paddingLeft: z.number().optional(),
  primaryAxisAlignItems: z.string().optional(),
  counterAxisAlignItems: z.string().optional(),
  layoutWrap: z.string().optional(),
  layoutSizingHorizontal: z.string().optional(),
  layoutSizingVertical: z.string().optional(),
  layoutPositioning: z.string().optional(),
  constraints: z.strictObject({ horizontal: z.string(), vertical: z.string() }).optional(),
  clipsContent: z.boolean().optional(),
  characters: z.string().optional(),
  segments: z.array(SegmentSchema).optional(),
  textAlignHorizontal: z.string().optional(),
  textAlignVertical: z.string().optional(),
  textAutoResize: z.string().optional(),
  svg: IconPathSchema.optional(),
  componentId: z.string().optional(),
  componentProperties: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  overrides: z
    .array(z.strictObject({ id: z.string(), fields: z.record(z.string(), z.json()) }))
    .optional(),
  reactions: z.array(z.json()).optional(),
  get children() {
    return z.array(NodeSchema).optional();
  },
});
export type Node = z.infer<typeof NodeSchema>;

const PageRefSchema = z.strictObject({ id: z.string(), name: z.string() });

export const ManifestSchema = z.strictObject({
  format: z.literal(FORMAT),
  version: z.literal(FORMAT_VERSION),
  file: z.string(),
  exported_at: z.iso.datetime(),
  scope: z.enum(["file", "selection"]),
  annotations: z.enum(["read", "refused"]),
  note_label: z.string(),
  pages: z.array(PageRefSchema),
  sections: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      page: z.string(),
      parent: z.string().nullable(),
    }),
  ),
  screens: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      page: z.string(),
      section: z.string().nullable(),
      width: z.number(),
      height: z.number(),
      png: z.string().regex(/^screens\/[A-Za-z0-9_-]+\.png$/),
      nodes: z.string().regex(/^nodes\/[A-Za-z0-9_-]+\.json$/),
    }),
  ),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const CanvasSchema = z.strictObject({
  pages: z.array(
    z.strictObject({
      ...PageRefSchema.shape,
      items: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          type: z.string(),
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
          section: z.string().nullable(),
          screen: z.boolean(),
        }),
      ),
    }),
  ),
});
export type Canvas = z.infer<typeof CanvasSchema>;

export const TextStyleValueSchema = z.strictObject({
  ...TextSettingsShape,
  paragraphSpacing: z.number().optional(),
  paragraphIndent: z.number().optional(),
});

const styleOf = <T extends string, V extends z.ZodType>(type: T, value: V) =>
  z.strictObject({
    name: z.string(),
    type: z.literal(type),
    description: z.string(),
    value,
  });

export const StyleSchema = z.discriminatedUnion("type", [
  styleOf("PAINT", z.array(PaintSchema)),
  styleOf("TEXT", TextStyleValueSchema),
  styleOf("EFFECT", z.array(EffectSchema)),
  styleOf("GRID", z.array(z.record(z.string(), z.json()))),
]);
export type Style = z.infer<typeof StyleSchema>;
export const StylesSchema = z.record(z.string(), StyleSchema);

export const VariableValueSchema = z.union([
  z.number(),
  z.string(),
  z.boolean(),
  z.strictObject({ color: HexSchema, opacity }),
  z.strictObject({ alias: z.string() }),
  z.null(),
]);
export type VariableValue = z.infer<typeof VariableValueSchema>;

export const CollectionSchema = z.strictObject({
  name: z.string(),
  modes: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  defaultMode: z.string(),
});
export const VariableSchema = z.strictObject({
  name: z.string(),
  collection: z.string(),
  type: z.string(),
  valuesByMode: z.record(z.string(), VariableValueSchema),
});
export const VariablesSchema = z.strictObject({
  collections: z.record(z.string(), CollectionSchema),
  variables: z.record(z.string(), VariableSchema),
});
export type Variables = z.infer<typeof VariablesSchema>;

// Figma's own property definitions: `{ NAME: { type, defaultValue, variantOptions, ... } }`.
const DefinitionsSchema = z.record(z.string(), z.json());

export const ComponentSchema = z.strictObject({
  name: z.string(),
  key: z.string(),
  remote: z.boolean(),
  description: z.string(),
  set: z
    .strictObject({ id: z.string(), name: z.string(), properties: DefinitionsSchema })
    .nullable(),
  properties: DefinitionsSchema,
  node: NodeSchema,
});
export type Component = z.infer<typeof ComponentSchema>;
export const ComponentsSchema = z.record(z.string(), ComponentSchema);

export const NoteSchema = z.strictObject({
  id: z.string(),
  kind: z.enum(["annotation", "note_layer", "note_group"]),
  layer: z.string(),
  text: z.string(),
  page: z.string(),
  screen: z.string().nullable(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type Note = z.infer<typeof NoteSchema>;
export const NotesSchema = z.strictObject({ notes: z.array(NoteSchema) });

export const LinksSchema = z.strictObject({
  starts: z.array(z.strictObject({ name: z.string(), node: z.string() })),
  reactions: z.array(
    z.strictObject({
      screen: z.string(),
      node: z.string(),
      trigger: z.json(),
      actions: z.array(z.json()),
    }),
  ),
});
export type Links = z.infer<typeof LinksSchema>;

export type ExportFiles = ReadonlyMap<string, Uint8Array | string>;

const parseFile = <T>(files: ExportFiles, path: string, schema: z.ZodType<T>): T => {
  const data = files.get(path);
  if (typeof data !== "string") throw new Error(`the export has no ${path}`);
  return schema.parse(JSON.parse(data));
};

// Every JSON file of an export, each checked against its schema.
export const parseExport = (files: ExportFiles) => {
  const manifest = parseFile(files, "manifest.json", ManifestSchema);
  return {
    manifest,
    canvas: parseFile(files, "canvas.json", CanvasSchema),
    styles: parseFile(files, "styles.json", StylesSchema),
    variables: parseFile(files, "variables.json", VariablesSchema),
    components: parseFile(files, "components.json", ComponentsSchema),
    notes: parseFile(files, "notes.json", NotesSchema).notes,
    links: parseFile(files, "links.json", LinksSchema),
    nodes: Object.fromEntries(
      manifest.screens.map((screen) => [screen.id, parseFile(files, screen.nodes, NodeSchema)]),
    ),
  };
};
export type ParsedExport = ReturnType<typeof parseExport>;

const STYLE_FIELDS = new Set([
  "fillStyleId",
  "strokeStyleId",
  "effectStyleId",
  "textStyleId",
  "gridStyleId",
]);
// Figma's own prototype JSON, which names nothing in this export.
const RAW_FIELDS = new Set(["reactions", "trigger", "actions"]);

type Ref = Readonly<{ kind: string; id: string }>;

const refsIn = (value: unknown, key: string): readonly Ref[] => {
  if (RAW_FIELDS.has(key)) return [];
  if (typeof value === "string") {
    if (STYLE_FIELDS.has(key)) return [{ kind: "style", id: value }];
    if (key === "alias" || key === "variable") return [{ kind: "variable", id: value }];
    if (key === "componentId") return [{ kind: "component", id: value }];
    if (key === "svg") return [{ kind: "file", id: value }];
    if (key === "imageHash") return [{ kind: "image", id: value }];
    if (key === "collection") return [{ kind: "collection", id: value }];
    return [];
  }
  if (Array.isArray(value)) return value.flatMap((item) => refsIn(item, key));
  if (value === null || typeof value !== "object") return [];
  if (key === "boundVariables") return Object.values(value).flatMap((v) => refsIn(v, "variable"));
  return Object.entries(value).flatMap(([k, v]) => refsIn(v, k));
};

// Each reference no entry or file of the export holds, as `KIND ID`.
export const danglingIds = (parsed: ParsedExport, files: ExportFiles): readonly string[] => {
  const paths = [...files.keys()];
  const screenIds = new Set(parsed.manifest.screens.map((screen) => screen.id));
  const sectionIds = new Set(parsed.manifest.sections.map((section) => section.id));
  const holds: Readonly<Record<string, (id: string) => boolean>> = {
    style: (id) => id in parsed.styles,
    variable: (id) => id in parsed.variables.variables,
    collection: (id) => id in parsed.variables.collections,
    component: (id) => id in parsed.components,
    file: (id) => files.has(id),
    image: (hash) => paths.some((path) => path.startsWith(`images/${hash}.`)),
    screen: (id) => screenIds.has(id),
    section: (id) => sectionIds.has(id),
  };
  const refs: readonly Ref[] = [
    ...refsIn([parsed.nodes, parsed.styles, parsed.variables, parsed.components], ""),
    ...parsed.manifest.screens.flatMap((screen) => [
      { kind: "file", id: screen.png },
      { kind: "file", id: screen.nodes },
      ...(screen.section === null ? [] : [{ kind: "section", id: screen.section }]),
    ]),
    ...parsed.manifest.sections.flatMap((section) =>
      section.parent === null ? [] : [{ kind: "section", id: section.parent }],
    ),
    ...parsed.notes.flatMap((note) =>
      note.screen === null ? [] : [{ kind: "screen", id: note.screen }],
    ),
    ...parsed.links.reactions.map((reaction) => ({ kind: "screen", id: reaction.screen })),
  ];
  return refs
    .filter((ref) => holds[ref.kind]?.(ref.id) !== true)
    .map((ref) => `${ref.kind} ${ref.id}`);
};

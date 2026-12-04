import * as z from "zod";
import { FOLDERS, FORMAT_VERSION } from "./spec.ts";

const HEX = /^#[0-9A-F]{6}$/;

export const ColorSchema = z.union([
  z.string().regex(HEX),
  z.strictObject({ hex: z.string().regex(HEX), alpha: z.number().min(0).max(1) }),
]);
export type Color = z.infer<typeof ColorSchema>;

// `$GROUP/NAME`: GROUP is a `properties` group, `icons`, `images` or `components`; NAME is the
// Figma name, slashes included.
export const RefSchema = z.string().regex(/^\$[a-z_]+\/.+$/);

const NumberOrRef = z.union([z.number(), RefSchema]);
const ColorOrRef = z.union([ColorSchema, RefSchema]);

// `opacity` is the paint's own, written when it is not 1 and is not folded into a raw color.
const opacity = z.number().min(0).max(1).optional();

export const PaintSchema = z.union([
  z.strictObject({ type: z.literal("SOLID"), color: ColorOrRef, opacity }),
  z.strictObject({
    type: z.enum(["GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"]),
    stops: z.array(z.strictObject({ color: ColorOrRef, position: z.number() })),
    transform: z.array(z.array(z.number())),
    opacity,
  }),
  z.strictObject({ type: z.literal("IMAGE"), image: RefSchema, scaleMode: z.string(), opacity }),
]);
export type SpecPaint = z.infer<typeof PaintSchema>;
const Paints = z.union([RefSchema, z.array(PaintSchema)]);

export const EffectSchema = z.strictObject({
  type: z.enum(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]),
  radius: NumberOrRef,
  color: ColorOrRef.optional(),
  offset: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  spread: z.number().optional(),
});
export type SpecEffect = z.infer<typeof EffectSchema>;

const LineHeightSchema = z.union([
  z.strictObject({ unit: z.literal("AUTO") }),
  z.strictObject({ unit: z.enum(["PIXELS", "PERCENT"]), value: z.number() }),
]);

const SegmentSchema = z.strictObject({
  start: z.int(),
  end: z.int(),
  style: RefSchema.optional(),
  fontFamily: z.string(),
  fontStyle: z.string(),
  fontSize: z.number(),
  lineHeight: LineHeightSchema,
  letterSpacing: z.strictObject({ unit: z.enum(["PIXELS", "PERCENT"]), value: z.number() }),
  textCase: z.string(),
  textDecoration: z.string(),
  fills: Paints,
});

// One Figma layer, under Figma's own type and property names. Figma's enum values (layout modes,
// alignments, sizing) pass through as strings, so a new Figma value never fails an export.
export const NodeSchema = z.strictObject({
  id: z.string(),
  type: z.string(),
  name: z.string(),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  opacity: z.number().optional(),
  rotation: z.number().optional(),
  fills: Paints.optional(),
  strokes: Paints.optional(),
  strokeWeight: z
    .union([NumberOrRef, z.tuple([z.number(), z.number(), z.number(), z.number()])])
    .optional(),
  strokeAlign: z.string().optional(),
  dashPattern: z.array(z.number()).optional(),
  cornerRadius: z
    .union([NumberOrRef, z.tuple([NumberOrRef, NumberOrRef, NumberOrRef, NumberOrRef])])
    .optional(),
  effects: z.union([RefSchema, z.array(EffectSchema)]).optional(),
  clipsContent: z.boolean().optional(),
  layout: z
    .strictObject({
      mode: z.string(),
      wrap: z.string(),
      itemSpacing: NumberOrRef,
      counterAxisSpacing: NumberOrRef.optional(),
      padding: z.tuple([NumberOrRef, NumberOrRef, NumberOrRef, NumberOrRef]),
      primaryAxisAlignItems: z.string(),
      counterAxisAlignItems: z.string(),
    })
    .optional(),
  sizing: z.strictObject({ horizontal: z.string(), vertical: z.string() }).optional(),
  positioning: z.literal("ABSOLUTE").optional(),
  constraints: z.strictObject({ horizontal: z.string(), vertical: z.string() }).optional(),
  text: z
    .strictObject({
      characters: z.string(),
      alignHorizontal: z.string(),
      alignVertical: z.string(),
      autoResize: z.string(),
      segments: z.array(SegmentSchema),
    })
    .optional(),
  icon: RefSchema.optional(),
  component: RefSchema.optional(),
  properties: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
  get children() {
    return z.array(NodeSchema).optional();
  },
});
export type SpecNode = z.infer<typeof NodeSchema>;

const SizeSchema = z.tuple([z.number(), z.number()]);

export const NoteSchema = z.strictObject({
  layer: z.string(),
  node: z.string(),
  kind: z.enum(["annotation", "Dev_Note layer", "Dev_Note group"]),
  text: z.string(),
});
export type SpecNote = z.infer<typeof NoteSchema>;

export const ScreenSchema = z.strictObject({
  name: z.string(),
  node: z.string(),
  page: z.string(),
  section: z.string().optional(),
  image: z.string().regex(/^screens\/\d{3,}-[A-Za-z0-9._-]+\.png$/),
  size: SizeSchema,
  // Collection name to mode name, for each collection with more than one mode.
  modes: z.record(z.string(), z.string()).optional(),
  notes: z.array(NoteSchema).optional(),
  frame: NodeSchema,
});

export const ComponentSchema = z.strictObject({
  node: z.string(),
  remote: z.boolean(),
  description: z.string().optional(),
  properties: z.record(
    z.string(),
    z.strictObject({
      type: z.string(),
      default: z.union([z.string(), z.boolean()]).optional(),
      options: z.array(z.string()).optional(),
    }),
  ),
  variants: z.array(
    z.strictObject({ name: z.string(), node: z.string(), size: SizeSchema, frame: NodeSchema }),
  ),
});

export const LinkSchema = z.strictObject({
  screen: z.string(),
  node: z.string(),
  name: z.string(),
  trigger: z.record(z.string(), z.json()),
  actions: z.array(z.record(z.string(), z.json())),
});

export const SpecSchema = z.strictObject({
  meta: z.strictObject({
    file: z.string(),
    exported_at: z.iso.datetime(),
    scope: z.enum(["file", "selection"]),
    pages: z.array(z.strictObject({ id: z.string(), name: z.string() })),
    sections: z.array(z.strictObject({ id: z.string(), name: z.string(), page: z.string() })),
    annotations: z.enum(["read", "refused"]),
    folders: z.strictObject({
      screens: z.literal(FOLDERS.screens),
      icons: z.literal(FOLDERS.icons),
      images: z.literal(FOLDERS.images),
    }),
  }),
  conventions: z.looseObject({ format_version: z.literal(FORMAT_VERSION) }),
  properties: z.record(z.string(), z.record(z.string(), z.json())),
  assets: z.strictObject({
    icons: z.record(
      z.string(),
      z.strictObject({ file: z.string(), node: z.string(), size: SizeSchema }),
    ),
    images: z.record(z.string(), z.strictObject({ file: z.string() })),
  }),
  components: z.record(z.string(), ComponentSchema),
  screens: z.array(ScreenSchema),
  notes: z.array(NoteSchema),
  flows: z.strictObject({
    starts: z.array(z.strictObject({ name: z.string(), screen: z.string() })),
    links: z.array(LinkSchema),
  }),
});
export type Spec = z.infer<typeof SpecSchema>;

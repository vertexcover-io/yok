// The rules the reader and the window share. No zod here: run-code.js must stay small enough for
// the Figma MCP's run-code tool.

// The zip's contract, described in skills/figma-design-context/references/figma-export.md: a
// change to any field here is a new FORMAT_VERSION.
export const FORMAT = "yok-figma-export";
export const FORMAT_VERSION = 1;

// Two decimals: Figma stores floats like 15.999999, and an export must not change with them.
export const round = (value: number): number => Math.round(value * 100) / 100;

const channel = (value: number): string =>
  Math.round(value * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

export const toHex = (rgb: RGB): string => `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`;

// `{ opacity }` when below 1, the way every colour in the export carries its alpha.
export const opacityOf = (alpha: number): { opacity?: number } =>
  round(alpha) === 1 ? {} : { opacity: round(alpha) };

// A file name made from a Figma id: `I1:2;3:4` is `I1-2-3-4`.
export const idFile = (id: string): string => id.replace(/[:;]/g, "-");

// A Figma name as one path segment, for the zip's root folder: each run of anything but letters,
// digits, dot, dash and underscore becomes one dash. yok's unzip refuses `..` anywhere, so runs
// of dots become one and no dot ends a name. A name with nothing left takes the fallback, and a
// long one is cut, to stay well under the 255-byte limit a file name has on disk.
const MAX_NAME = 120;

export const fileSafe = (name: string, fallback: string): string => {
  const trim = (text: string): string => text.replace(/^[-.]+|[-.]+$/g, "");
  const safe = trim(name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, "."));
  if (safe === "") return fallback;
  return safe.length <= MAX_NAME ? safe : trim(safe.slice(0, MAX_NAME));
};

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0): boolean =>
  prefix.every((byte, index) => bytes[at + index] === byte);

export const imageExtension = (bytes: Uint8Array): string => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpg";
  if (startsWith(bytes, [0x47, 0x49, 0x46])) return "gif";
  if (startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "webp";
  return "bin";
};

const VECTOR_TYPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "LINE", "ELLIPSE", "POLYGON"]);
const ICON_CONTAINERS = new Set(["GROUP", "FRAME", "INSTANCE", "COMPONENT", "BOOLEAN_OPERATION"]);

export type ShapeLike = Readonly<{
  type: string;
  visible?: boolean;
  fills?: unknown;
  children?: readonly ShapeLike[];
}>;

const hasImageFill = (node: ShapeLike): boolean =>
  Array.isArray(node.fills) &&
  node.fills.some((paint: { type?: string }) => paint.type === "IMAGE");

const shown = (node: ShapeLike): readonly ShapeLike[] =>
  (node.children ?? []).filter((child) => child.visible !== false);

const everyNode = (node: ShapeLike): readonly ShapeLike[] => [
  node,
  ...shown(node).flatMap(everyNode),
];

const leavesOf = (node: ShapeLike): readonly ShapeLike[] =>
  shown(node).length === 0 || node.type === "BOOLEAN_OPERATION"
    ? [node]
    : shown(node).flatMap(leavesOf);

// The icon rule: a vector shape, or a group, frame, instance or component whose visible leaves
// are vector shapes (rectangles allowed beside at least one), with no image fill anywhere.
export const isIconShape = (node: ShapeLike): boolean => {
  if (!VECTOR_TYPES.has(node.type) && !ICON_CONTAINERS.has(node.type)) return false;
  if (everyNode(node).some(hasImageFill)) return false;
  const leaves = leavesOf(node);
  return (
    leaves.some((leaf) => VECTOR_TYPES.has(leaf.type)) &&
    leaves.every((leaf) => VECTOR_TYPES.has(leaf.type) || leaf.type === "RECTANGLE")
  );
};

// The text a designer starts a note on the canvas with. The export records it as
// manifest.note_label, so whatever reads the export takes the label from there.
export const NOTE_LABEL = "Dev_Note";

export const isNoteLabel = (text: string): boolean =>
  text.trim().toLowerCase().startsWith(NOTE_LABEL.toLowerCase());

// An id an SVG defines, or a reference to one: `id="x"`, `url(#x)`, `href="#x"` (`xlink:` too).
const SVG_ID = /(\bid="|url\(#|href="#)([^")]+)/g;

// Figma's SVG export puts the layer's node id in every id it defines (`paint0_linear_335_15816`),
// so the same drawing on two layers reads as two. Each defined id becomes `i0`, `i1`, … in order
// of first mention, references with it, in one pass so no id is matched inside a longer one.
export const stableSvgIds = (svg: string): string => {
  const mentions = Array.from(svg.matchAll(SVG_ID), ([, kind, id]) => ({ kind, id }));
  const defined = new Set(mentions.filter(({ kind }) => kind === 'id="').map(({ id }) => id));
  const names = new Map(
    [...new Set(mentions.map(({ id }) => id))]
      .filter((id) => defined.has(id))
      .map((id, index) => [id, `i${index}`]),
  );
  return svg.replace(SVG_ID, (whole, kind: string, id: string) => {
    const name = names.get(id);
    return name === undefined ? whole : `${kind}${name}`;
  });
};

import type { Color, Spec } from "./format.ts";

// Bump when a change to spec.yaml would break a reader: yok's ticket-fetcher refuses a version
// it does not know.
export const FORMAT_VERSION = 1;

export const CONVENTIONS = {
  format_version: FORMAT_VERSION,
  source:
    "Every name and value is read from the Figma file. Nothing is written, renamed or guessed by a person or an agent.",
  units: "Figma px. Screen images are exported at 2x, so each image is twice its screen's size.",
  references:
    "A string `$GROUP/NAME` points to an entry: properties.GROUP[NAME], assets.icons[NAME], assets.images[NAME] or components[NAME]. NAME is the Figma name and may hold slashes.",
  colors:
    'Opaque = "#RRGGBB". Translucent = { hex: "#RRGGBB", alpha: 0-1 }, with a solid paint\'s opacity folded into alpha. A solid paint whose color is a reference, an image and a gradient keep the paint\'s opacity in `opacity`, written when it is not 1.',
  raw_values:
    "A value with no Figma style or variable is written where it is used, not in `properties`. A name with no Figma name is never made up.",
  modes:
    "A variable with more than one mode is { modes: { MODE: value } }. A screen's `modes` names the mode it shows for each variable collection that has more than one: { COLLECTION: MODE }.",
  nodes:
    "Each screen's `frame` is its Figma node tree, with Figma's node types and property names. x and y are as Figma gives them: relative to the nearest ancestor that is not a GROUP or BOOLEAN_OPERATION, so a child of a group is placed like its group, not inside it. Hidden layers are left out.",
  icons:
    "A layer made only of vector shapes is an icon: it keeps its position and size, points to its SVG with `icon`, and its children are left out. Every instance of one icon component points to one SVG, unless the instance overrides its shape (a layer shown or hidden, a shape edited, a nested instance swapped): then it has its own SVG, named `NAME (instance id)`. Its `fills` and `strokes` are the paint style's reference when every shape draws with that one style, and otherwise list the paints its shapes draw with, once each, so an instance recolored from its component keeps its colors. One with nothing to show, which Figma cannot draw, has no `icon`.",
  components:
    "An instance points to its component with `component`; `properties` holds the instance's component property values. Its children are listed too, overrides included.",
  flows:
    "flows.links lists the Figma prototype reactions on layers inside the exported screens; flows.starts lists the flow starting points among them.",
  dev_notes:
    "DEV_NOTES.md holds Dev Mode annotations and Dev_Note notes, word for word, under the screen that holds them. A text layer whose name or text starts with Dev_Note marks a note: when a group or frame other than a screen holds it, the note is every visible text layer in that group or frame, in layer order; otherwise it is that layer's text.",
} as const;

export const FOLDERS = {
  screens: "screens/",
  icons: "assets/icons/",
  images: "assets/images/",
  dev_notes: "DEV_NOTES.md",
} as const;

// Two decimals: Figma stores floats like 15.999999, and an export must not change with them.
export const round = (value: number): number => Math.round(value * 100) / 100;

const channel = (value: number): string =>
  Math.round(value * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

export const toColor = (rgb: RGB, alpha: number): Color => {
  const hex = `#${channel(rgb.r)}${channel(rgb.g)}${channel(rgb.b)}`;
  const rounded = round(alpha);
  return rounded === 1 ? hex : { hex, alpha: rounded };
};

// A Figma name as one path segment: each run of anything but letters, digits, dot, dash and
// underscore becomes one dash, so the path survives a zip, ticket-fetcher's checks and
// plan.html's frame links. ticket-fetcher refuses `..` anywhere, so runs of dots become one and
// no dot ends a name, where it would meet the extension's. A name with nothing left takes the
// fallback, a node id. A long name is cut and takes the fallback too, to stay unique well under
// the 255-byte limit a file name has on disk.
const MAX_NAME = 120;

export const fileSafe = (name: string, fallback: string): string => {
  const trim = (text: string): string => text.replace(/^[-.]+|[-.]+$/g, "");
  const safe = trim(name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, "."));
  const id = fallback.replace(/[^A-Za-z0-9]+/g, "-");
  if (safe === "") return id;
  return safe.length <= MAX_NAME ? safe : `${trim(safe.slice(0, MAX_NAME))}-${id}`;
};

export const screenFile = (position: number, name: string, id: string): string =>
  `screens/${String(position).padStart(3, "0")}-${fileSafe(name, id)}.png`;

// The name a source gets in its group: its Figma name, or, when another source already holds
// that name, the name with the source's id added, as often as it takes to find one free.
export const claimName = (
  claimed: ReadonlyMap<string, string>,
  name: string,
  id: string,
): string => {
  const owner = claimed.get(name);
  return owner === undefined || owner === id ? name : claimName(claimed, `${name} (${id})`, id);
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

export type Note = Readonly<{
  screen: string | null;
  node: string;
  layer: string;
  kind: "annotation" | "Dev_Note layer" | "Dev_Note group";
  text: string;
}>;

// The team's convention for a note written on the canvas, as the user chose it (design D3).
export const isDevNote = (text: string): boolean => /^dev_note/i.test(text.trim());

const quote = (text: string): string =>
  text
    .split("\n")
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");

const noteBlock = (note: Note): string =>
  `### ${note.layer} (\`${note.node}\`) · ${note.kind}\n\n${quote(note.text)}\n`;

export const renderDevNotes = (
  notes: readonly Note[],
  screens: Spec["screens"],
  annotations: "read" | "refused",
): string => {
  const onScreens = screens.flatMap((screen) => {
    const own = notes.filter((note) => note.screen === screen.node);
    if (own.length === 0) return [];
    return [`## ${screen.name} (\`${screen.node}\`) · ${screen.image}\n`, ...own.map(noteBlock)];
  });
  const loose = notes.filter((note) => note.screen === null);
  return [
    "# Dev notes\n",
    "Designer notes copied word for word from the Figma file: Dev Mode annotations, and Dev_Note notes. A text layer whose name or text starts with Dev_Note marks a note; when a group or frame holds it, the note is every visible text in that group or frame, in layer order.\n",
    ...(annotations === "refused"
      ? [
          "Dev Mode annotations could not be read: Figma does not let the account that exported this file view them, so any it has are missing here.\n",
        ]
      : []),
    ...onScreens,
    ...(loose.length === 0 ? [] : ["## Not on a screen\n", ...loose.map(noteBlock)]),
  ].join("\n");
};

const refsIn = (value: unknown, key: string): readonly string[] => {
  if (typeof value === "string") return key === "characters" ? [] : [value];
  if (Array.isArray(value)) return value.flatMap((item) => refsIn(item, key));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => refsIn(v, k));
};

// A reference is a string `$GROUP/NAME` whose GROUP is a properties group, icons, images or
// components; text such as "$5/mo" in a layer's characters is not one.
export const danglingRefs = (spec: Spec): readonly string[] => {
  const groups: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
    ...spec.properties,
    icons: spec.assets.icons,
    images: spec.assets.images,
    components: spec.components,
  };
  const { conventions: _conventions, meta: _meta, ...rest } = spec;
  return refsIn(rest, "").filter((text) => {
    const [, group, name] = /^\$([a-z_]+)\/(.+)$/.exec(text) ?? [];
    if (group === undefined || name === undefined || !(group in groups)) return false;
    return groups[group]?.[name] === undefined;
  });
};

const compareText = (a: string, b: string): number => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

export const sortRecord = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => compareText(a, b)));

const PROPERTY_GROUPS = [
  "colors",
  "gradients",
  "typography",
  "radius",
  "shadows",
  "blur",
  "spacing",
];

export type ExportData = Readonly<{
  file: string;
  exportedAt: string;
  scope: Spec["meta"]["scope"];
  pages: Spec["meta"]["pages"];
  sections: Spec["meta"]["sections"];
  screens: Spec["screens"];
  properties: Spec["properties"];
  icons: Spec["assets"]["icons"];
  images: Spec["assets"]["images"];
  components: Spec["components"];
  flows: Spec["flows"];
}>;

// Every group the PRD names is present, empty when the file has none, so a reader never has to
// tell "no colors" from "not exported".
export const buildSpec = (data: ExportData): Spec => ({
  meta: {
    file: data.file,
    exported_at: data.exportedAt,
    scope: data.scope,
    pages: data.pages,
    sections: data.sections,
    folders: FOLDERS,
  },
  conventions: CONVENTIONS,
  properties: sortRecord({
    ...Object.fromEntries(PROPERTY_GROUPS.map((group) => [group, {}])),
    ...Object.fromEntries(
      Object.entries(data.properties).map(([group, values]) => [group, sortRecord(values)]),
    ),
  }),
  assets: { icons: sortRecord(data.icons), images: sortRecord(data.images) },
  components: sortRecord(data.components),
  screens: data.screens,
  flows: data.flows,
});

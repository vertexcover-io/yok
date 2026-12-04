import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { SpecSchema } from "./format.ts";
import {
  buildSpec,
  claimName,
  danglingRefs,
  type ExportData,
  imageExtension,
  isDevNote,
  isIconShape,
  type Note,
  type ShapeLike,
  screenFile,
  toColor,
} from "./spec.ts";
import { renderSpec } from "./ui.ts";

describe("SC1: a screen image is named after its position and frame name", () => {
  test.each([
    ["spaces become dashes", 1, "Add Logo Screen UI", "1:1", "screens/001-Add-Logo-Screen-UI.png"],
    [
      "a run of spaces and slashes is one dash",
      12,
      "AI  Logo / Chat",
      "1:2",
      "screens/012-AI-Logo-Chat.png",
    ],
    [
      "a name with nothing file-safe takes the node id",
      3,
      "✨✨",
      "7:9107",
      "screens/003-7-9107.png",
    ],
    ["a position past 999 keeps all its digits", 1000, "Home", "1:3", "screens/1000-Home.png"],
    ["a trailing ellipsis is dropped", 4, "Loading...", "1:4", "screens/004-Loading.png"],
    ["a run of dots inside is one dot", 5, "Step 1..2", "1:5", "screens/005-Step-1.2.png"],
    ["a single inner dot stays", 6, "Logo v1.2", "1:6", "screens/006-Logo-v1.2.png"],
    [
      "a name past 120 characters is cut there and takes its node id, so two such names differ",
      7,
      `${"A".repeat(119)} B C`,
      "1:7",
      `screens/007-${"A".repeat(119)}-1-7.png`,
    ],
  ])("%s", (_case, position, name, id, expected) => {
    expect(screenFile(position, name, id)).toBe(expected);
  });
});

describe("SC2: colors read from Figma become hex, with opacity folded into alpha", () => {
  test.each([
    ["opaque white is a bare hex", { r: 1, g: 1, b: 1 }, 1, "#FFFFFF"],
    [
      "a translucent grey keeps its alpha",
      { r: 0.184, g: 0.184, b: 0.184 },
      0.55,
      { hex: "#2F2F2F", alpha: 0.55 },
    ],
    ["alpha 0.999 rounds to opaque", { r: 0, g: 0, b: 0 }, 0.999, "#000000"],
  ])("%s", (_case, rgb, alpha, expected) => {
    expect(toColor(rgb, alpha)).toEqual(expected);
  });
});

const frame = (id: string, name: string) => ({
  id,
  type: "FRAME",
  name,
  x: 0,
  y: 0,
  width: 390,
  height: 844,
});

// One array shared by both screens: a YAML writer that aliases repeated objects would anchor it.
const SIZE: [number, number] = [390, 844];

const DATA: ExportData = {
  file: "Logo Maker",
  exportedAt: "2026-12-03T10:00:00.000Z",
  scope: "file",
  pages: [{ id: "0:1", name: "Page 1" }],
  sections: [],
  screens: [
    {
      name: "Home",
      node: "1:1",
      page: "Page 1",
      image: "screens/001-Home.png",
      size: SIZE,
      frame: frame("1:1", "Home"),
    },
    {
      name: "Chat",
      node: "1:2",
      page: "Page 1",
      image: "screens/002-Chat.png",
      size: SIZE,
      frame: frame("1:2", "Chat"),
    },
  ],
  properties: { colors: { b: "#000000", a: "#FFFFFF" } },
  icons: {},
  images: {},
  components: {},
  flows: { starts: [], links: [] },
  notes: [],
  annotations: "read",
};

test("SC3: a built spec has every fixed part, and two builds of the same data render byte-identical YAML with no anchors", () => {
  const spec = SpecSchema.parse(buildSpec(DATA));
  expect(spec.meta.folders).toEqual({
    screens: "screens/",
    icons: "assets/icons/",
    images: "assets/images/",
  });
  expect(spec.meta.annotations).toBe("read");
  expect(spec.notes).toEqual([]);
  expect(spec.conventions.format_version).toBe(1);
  expect(Object.keys(spec.conventions)).toContain("notes");
  expect(Object.keys(spec.conventions)).not.toContain("dev_notes");
  expect(spec.properties).toEqual({
    blur: {},
    colors: { a: "#FFFFFF", b: "#000000" },
    gradients: {},
    radius: {},
    shadows: {},
    spacing: {},
    typography: {},
  });
  expect(Object.keys(spec.properties.colors ?? {})).toEqual(["a", "b"]);

  const first = renderSpec(buildSpec(DATA));
  const second = renderSpec(buildSpec(DATA));
  expect(first).toBe(second);
  expect(first).not.toMatch(/[&*][A-Za-z0-9]/);
});

describe("SC12: a second source with a name already held gets its id added", () => {
  const claimed = new Map([["Vector", "1:1"]]);
  test.each([
    ["the source that holds the name keeps it", "Vector", "1:1", "Vector"],
    ["another source with that name gets its id added", "Vector", "2:2", "Vector (2:2)"],
    ["a free name is taken as it is", "Chevron", "3:3", "Chevron"],
  ])("%s", (_case, name, id, expected) => {
    expect(claimName(claimed, name, id)).toBe(expected);
  });

  test("a name with the id added that another source already holds as its own name gets the id added again", () => {
    const taken = new Map([
      ["Vector", "1:1"],
      ["Vector (2:2)", "9:9"],
    ]);

    expect(claimName(taken, "Vector", "2:2")).toBe("Vector (2:2) (2:2)");
    expect(claimName(taken.set("Vector (2:2) (2:2)", "2:2"), "Vector", "2:2")).toBe(
      "Vector (2:2) (2:2)",
    );
  });
});

describe("SC13: image bytes name their own extension", () => {
  test.each([
    ["PNG", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a], "png"],
    ["JPEG", [0xff, 0xd8, 0xff, 0xe0], "jpg"],
    ["GIF", [0x47, 0x49, 0x46, 0x38], "gif"],
    ["RIFF…WEBP", [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], "webp"],
    ["unknown bytes", [0, 1, 2, 3], "bin"],
  ])("%s", (_case, bytes, expected) => {
    expect(imageExtension(new Uint8Array(bytes))).toBe(expected);
  });
});

test("SC14: only a reference to a missing entry is dangling, not text or a property value that looks like one", () => {
  const priced = {
    ...frame("1:5", "Buy"),
    type: "INSTANCE",
    component: "$components/Button",
    properties: { Price: "$9.99/mo" },
  };
  const label = {
    ...frame("1:6", "Price"),
    type: "TEXT",
    text: {
      characters: "$5/mo",
      alignHorizontal: "LEFT",
      alignVertical: "TOP",
      autoResize: "HEIGHT",
      segments: [],
    },
  };
  const home = {
    ...frame("1:1", "Home"),
    children: [
      { ...frame("1:3", "Card"), fills: "$colors/Brand/Primary" },
      { ...frame("1:4", "Back"), icon: "$icons/Chevron" },
      priced,
      label,
    ],
  };
  const spec = buildSpec({
    ...DATA,
    screens: [
      {
        name: "Home",
        node: "1:1",
        page: "Page 1",
        image: "screens/001-Home.png",
        size: SIZE,
        frame: home,
      },
    ],
    properties: { colors: { "Brand/Primary": "#FF0000" } },
    icons: { Chevron: { file: "assets/icons/Chevron.svg", node: "2:1", size: [24, 24] } },
  });
  expect(danglingRefs(spec)).toEqual(["$components/Button"]);
});

describe("SC11: vector-only layers are icons; anything with text, an image or only boxes is not", () => {
  const shape = (
    type: string,
    children?: ShapeLike[],
    props: Partial<ShapeLike> = {},
  ): ShapeLike => ({
    type,
    ...(children === undefined ? {} : { children }),
    ...props,
  });
  test.each([
    ["a VECTOR", shape("VECTOR"), true],
    [
      "a GROUP of two VECTORs and a RECTANGLE",
      shape("GROUP", [shape("VECTOR"), shape("VECTOR"), shape("RECTANGLE")]),
      true,
    ],
    [
      "an INSTANCE holding a BOOLEAN_OPERATION of two ELLIPSEs",
      shape("INSTANCE", [shape("BOOLEAN_OPERATION", [shape("ELLIPSE"), shape("ELLIPSE")])]),
      true,
    ],
    [
      "a FRAME holding a VECTOR and a TEXT",
      shape("FRAME", [shape("VECTOR"), shape("TEXT")]),
      false,
    ],
    ["a GROUP of two RECTANGLEs", shape("GROUP", [shape("RECTANGLE"), shape("RECTANGLE")]), false],
    [
      "an ELLIPSE with an IMAGE fill",
      shape("ELLIPSE", undefined, { fills: [{ type: "IMAGE" }] }),
      false,
    ],
    [
      "a GROUP of a VECTOR and a hidden TEXT",
      shape("GROUP", [shape("VECTOR"), shape("TEXT", undefined, { visible: false })]),
      true,
    ],
    ["an empty FRAME", shape("FRAME", []), false],
  ])("%s", (_case, node, expected) => {
    expect(isIconShape(node)).toBe(expected);
  });
});

describe("SC19: a Dev_Note is recognized by its name or text", () => {
  test.each([
    ["the convention with a colon", "Dev_Note : total time…", true],
    ["lower case after spaces", "  dev_note", true],
    ["a space instead of the underscore", "Dev Note", false],
    ["another word", "Notes", false],
  ])("%s: %p is a note: %p", (_case, text, expected) => {
    expect(isDevNote(text)).toBe(expected);
  });
});

test("SC20: each note sits word for word, in order, on the screen that holds it, the rest in the top-level notes", () => {
  const twoLines = "Dev_Note : tap the logo\n\nthen it opens the camera";
  const notes: readonly Note[] = [
    { screen: "1:1", node: "3:1", layer: "Dev_Note", kind: "Dev_Note layer", text: twoLines },
    { screen: null, node: "4:1", layer: "Loose", kind: "Dev_Note layer", text: "Dev_Note loose" },
    { screen: "1:1", node: "3:2", layer: "Button", kind: "annotation", text: "**Tap** opens" },
  ];

  const spec = SpecSchema.parse(buildSpec({ ...DATA, notes, annotations: "refused" }));

  expect(spec.screens.map((screen) => screen.notes)).toEqual([
    [
      { layer: "Dev_Note", node: "3:1", kind: "Dev_Note layer", text: twoLines },
      { layer: "Button", node: "3:2", kind: "annotation", text: "**Tap** opens" },
    ],
    undefined,
  ]);
  expect(Object.keys(spec.screens[0] ?? {}).slice(-2)).toEqual(["notes", "frame"]);
  expect(spec.notes).toEqual([
    { layer: "Loose", node: "4:1", kind: "Dev_Note layer", text: "Dev_Note loose" },
  ]);
  expect(spec.meta.annotations).toBe("refused");
});

test("strings YAML 1.1 would misread (a line separator, =, No, on, an id like 1:30) are written so a YAML 1.1 reader such as PyYAML reads them back unchanged", () => {
  const spec = {
    ...buildSpec(DATA),
    notes: [
      ...["=", "No", "on", "yes", "1:30", "~", "<<", "2026-12-03"].map((word) => ({
        layer: word,
        node: "1:30",
        kind: "Dev_Note layer" as const,
        text: word,
      })),
      {
        layer: "Why are you reporting\u2028this content?",
        node: "9:9",
        kind: "Dev_Note group" as const,
        text: "Logo: [Image attached]\u2028Aspect ratio:\u2029\nAdditional\u0085details:",
      },
    ],
  };

  const written = renderSpec(spec);

  expect(written).not.toMatch(/[\u2028\u2029\u0085]/);
  expect(parse(written)).toEqual(spec);
  expect(parse(written, { version: "1.1" })).toEqual(spec);
});

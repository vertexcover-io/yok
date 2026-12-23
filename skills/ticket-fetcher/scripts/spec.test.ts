import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSpec, checkSpecFolder, expectedValues, parseSpec, specElements } from "./spec.ts";

const SPEC = `
meta:
  base_frame: { width: 375, height: 812 }
  scaling: { properties: [fontSize], max_width: 430, source: AGENTS.md }
  devices: [{ name: Small, width: 375 }, { name: Phone, width: 402 }, { name: Tablet, width: 820 }]
  left_out: [{ node: "9:9", because: a label on the canvas }]
properties:
  colors: { white: "#FFFFFF" }
  gradients:
    brand: { type: linear, colors: ["#FC66CB", "#B24BEE"], locations: [0, 1] }
  typography:
    title: { fontFamily: Inter, fontWeight: 600, fontSize: 23 }
assets:
  icons: { back: { file: icons/1-5.svg, size: [24, 24] } }
components:
  PrimaryButton:
    type: button
    props: { background: $gradients.brand, cornerRadius: 12 }
    children:
      label: { type: label, props: { font: $typography.title, textColor: $colors.white } }
screens:
  Choose:
    frames: [{ file: screens/1-1.png, node: "1:1", size: [375, 812], shows: nothing chosen }]
    children:
      back: { type: image, props: { image: $icons.back }, layout: { leading: 16, top: { to: safeArea.top, offset: 8 } } }
      next: { use: PrimaryButton, layout: { leading: 24, trailing: 24, bottom: { to: safeArea.bottom, offset: 16 } } }
flows: { main: [Choose] }
`;

const GRADIENT = {
  type: "GRADIENT_LINEAR",
  stops: [{ color: "#FC66CB" }, { color: "#B24BEE" }],
};
const NODES = {
  children: [
    { type: "RECTANGLE", fills: [GRADIENT] },
    {
      type: "TEXT",
      segments: [{ fontSize: 23, fontWeight: 600 }],
      fills: [{ type: "SOLID", color: "#ffffff" }],
    },
    { type: "FRAME", svg: "icons/1-5.svg" },
  ],
};

const setup = (spec: string, nodes: object = NODES, components: object = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), "spec-"));
  mkdirSync(join(dir, "nodes"));
  const screens = [
    { id: "1:1", name: "Choose Mockup", nodes: "nodes/1-1.json" },
    { id: "9:9", name: "Title", nodes: "nodes/9-9.json" },
  ];
  const manifest = { format: "yok-figma-export", screens };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "components.json"), JSON.stringify(components));
  writeFileSync(join(dir, "nodes", "1-1.json"), JSON.stringify(nodes));
  writeFileSync(join(dir, "spec.yaml"), spec);
  return dir;
};

const load = (text: string) => {
  const parsed = parseSpec(text);
  if ("problems" in parsed) throw new Error(parsed.problems.join("\n"));
  return parsed.spec;
};

describe("checkSpecFolder", () => {
  test("a spec that names everything its export draws has no problem", async () => {
    expect(await checkSpecFolder(setup(SPEC))).toEqual([]);
  });

  test("a gradient the screen draws and none of its elements uses is named, though properties lists it", async () => {
    const plain = SPEC.replace("background: $gradients.brand, ", "");
    expect(await checkSpecFolder(setup(plain))).toEqual([
      "no element of Choose uses a gradient of #B24BEE #FC66CB, drawn by Choose Mockup (1:1)",
    ]);
  });

  test("what a component instance draws counts as drawn by the screen", async () => {
    const nodes = { children: [{ type: "INSTANCE", componentId: "5:5" }] };
    const components = {
      "5:5": {
        node: { fills: [{ type: "SOLID", color: "#123456" }], children: [{ componentId: "5:5" }] },
      },
    };
    expect(await checkSpecFolder(setup(SPEC, nodes, components))).toEqual([
      "no colour #123456, drawn by Choose Mockup (1:1)",
    ]);
  });

  test("what an instance changes in its component is what the screen draws", async () => {
    const grey = [{ type: "SOLID", color: "#808080" }];
    const pink = [{ type: "SOLID", color: "#FF00AA" }];
    const hidden = [{ type: "GRADIENT_LINEAR", visible: false, gradientStops: [] }];
    const instance = {
      id: "3:3",
      componentId: "5:5",
      overrides: [
        { id: "3:3", fields: { fills: hidden } },
        { id: "I3:3;5:6", fields: { fills: pink } },
        { id: "I3:3;5:7", fields: { visible: false } },
        { id: "I3:3;5:8;6:2", fields: { strokes: pink } },
        { id: "I3:3;5:9", fields: { componentId: "7:7" } },
      ],
    };
    const components = {
      "5:5": {
        node: {
          id: "5:5",
          fills: [{ type: "SOLID", color: "#111111" }],
          children: [
            { id: "5:6", fills: grey },
            { id: "5:7", fills: [{ type: "SOLID", color: "#222222" }] },
            { id: "5:8", componentId: "6:6" },
            { id: "5:9", componentId: "6:6" },
          ],
        },
      },
      "6:6": { node: { id: "6:6", children: [{ id: "6:2", strokes: grey }] } },
      "7:7": { node: { id: "7:7", fills: [{ type: "SOLID", color: "#333333" }] } },
    };
    expect(await checkSpecFolder(setup(SPEC, { children: [instance] }, components))).toEqual([
      "no colour #FF00AA, drawn by Choose Mockup (1:1)",
      "no colour #333333, drawn by Choose Mockup (1:1)",
    ]);
  });

  test("an export that is incomplete or not the plugin's is a problem to read, not an error", async () => {
    const missing = setup(SPEC);
    rmSync(join(missing, "nodes", "1-1.json"));
    expect((await checkSpecFolder(missing)).join()).toContain("1-1.json is missing");
    const broken = setup(SPEC);
    writeFileSync(join(broken, "components.json"), "{");
    expect(await checkSpecFolder(broken)).toHaveLength(1);
    const other = setup(SPEC);
    writeFileSync(join(other, "manifest.json"), JSON.stringify({ format: "another", pages: [] }));
    expect(await checkSpecFolder(other)).toEqual([]);
  });

  test("a text style is matched on its family, line height, letter spacing and case, a percentage read as points", async () => {
    const style = "{ fontFamily: Inter, fontWeight: 600, fontSize: 23 }";
    const spec = SPEC.replace(
      `title: ${style}`,
      [
        `title: ${style}`,
        "    loose: { fontFamily: inter, fontWeight: 500, fontSize: 15, lineHeight: 24, letterSpacing: 0.1, textCase: upper }",
        "    tight: { fontFamily: Inter, fontWeight: 600, fontSize: 14, lineHeight: 14.8 }",
      ].join("\n"),
    );
    expect(spec).not.toBe(SPEC);
    const segment = (fields: object) => ({
      fills: [{ type: "SOLID", color: "#FFFFFF" }],
      segments: [{ fontFamily: "Inter", ...fields }],
    });
    const auto = { unit: "AUTO" };
    const none = { unit: "PERCENT", value: 0 };
    const layers = [
      segment({
        fontSize: 23,
        fontWeight: 600,
        lineHeight: auto,
        letterSpacing: none,
        textCase: "ORIGINAL",
      }),
      segment({
        fontSize: 15,
        fontWeight: 500,
        lineHeight: { unit: "PERCENT", value: 160 },
        letterSpacing: { unit: "PIXELS", value: 0.1 },
        textCase: "UPPER",
      }),
      segment({
        fontSize: 14,
        fontWeight: 600,
        lineHeight: { unit: "PERCENT", value: 105.69 },
        letterSpacing: none,
      }),
    ];
    const problems = await checkSpecFolder(setup(spec, { children: layers }));
    expect(problems.filter((line) => line.includes("typography"))).toEqual([]);
  });

  test.each([
    [
      "a font size",
      { segments: [{ fontSize: 14, fontWeight: 400 }] },
      "no typography at 14 pt, weight 400",
    ],
    [
      "a font family",
      { segments: [{ fontSize: 23, fontWeight: 600, fontFamily: "Roboto" }] },
      "no typography at Roboto 23 pt, weight 600",
    ],
    [
      "a line height",
      {
        segments: [{ fontSize: 23, fontWeight: 600, lineHeight: { unit: "PERCENT", value: 160 } }],
      },
      "no typography at 23 pt, weight 600, line height 36.8",
    ],
    [
      "a letter spacing",
      {
        segments: [
          { fontSize: 23, fontWeight: 600, letterSpacing: { unit: "PIXELS", value: 0.1 } },
        ],
      },
      "no typography at 23 pt, weight 600, letter spacing 0.1",
    ],
    [
      "a text case",
      { segments: [{ fontSize: 23, fontWeight: 600, textCase: "UPPER" }] },
      "no typography at 23 pt, weight 600, upper case",
    ],
    ["an icon", { svg: "icons/7-7.svg" }, "no assets entry for 7-7.svg"],
    ["an image", { fills: [{ type: "IMAGE", imageHash: "abc" }] }, "no assets entry for abc"],
  ])("%s the spec lacks is named", async (_, layer, message) => {
    expect((await checkSpecFolder(setup(SPEC, { children: [layer] }))).join()).toContain(message);
  });

  test("a layer left out by name is not checked, inside it included", async () => {
    const inner = { fills: [{ type: "SOLID", color: "#123456" }] };
    const nodes = { children: [{ name: "Status Bar", children: [inner] }] };
    const spec = SPEC.replace(
      "left_out: [",
      "left_out: [{ layer: Status Bar, because: iOS draws it }, ",
    );
    expect(await checkSpecFolder(setup(spec, nodes))).toEqual([]);
  });

  test("a sheet needs no gradient of its own for the one on the screen under it", async () => {
    const sheet = (over: string): string =>
      SPEC.replace(
        "flows:",
        `  Sheet:\n    ${over}frames: [{ file: s.png, node: "9:9", size: [375, 812], shows: open }]\nflows:`,
      ).replace(/ {2}left_out:.*\n/, "");
    const draws = async (over: string) => {
      const dir = setup(sheet(over));
      writeFileSync(join(dir, "nodes", "9-9.json"), JSON.stringify({ fills: [GRADIENT] }));
      return checkSpecFolder(dir);
    };
    expect(await draws("over: Choose\n    ")).toEqual([]);
    expect(await draws("")).toHaveLength(1);
  });

  test("a hidden paint is not drawn", async () => {
    const nodes = { fills: [{ type: "SOLID", color: "#123456", visible: false }] };
    expect(await checkSpecFolder(setup(SPEC, nodes))).toEqual([]);
  });

  test("an exported screen in no frames list and not left out is named", async () => {
    const spec = SPEC.replace(/ {2}left_out:.*\n/, "");
    expect(await checkSpecFolder(setup(spec))).toEqual([
      "no frames list and no meta.left_out entry, drawn by Title (9:9)",
    ]);
  });

  test.each([
    [
      "a sentence as a layout value",
      "leading: 24, trailing: 24",
      "leading: likely pinned to both sides",
      "leading",
    ],
    ["an unknown layout key", "leading: 24, trailing: 24", "about: middle", "layout"],
    [
      "a screen element with no layout",
      /, layout: \{ leading: 24.*\} \}/,
      " }",
      "Choose.next has no layout",
    ],
    [
      "a reference to nothing",
      "$typography.title",
      "$typography.heading",
      "$typography.heading names no entry",
    ],
    [
      "a use of nothing",
      "use: PrimaryButton",
      "use: GhostButton",
      "use GhostButton names no component",
    ],
  ])("%s is a problem", async (_, from, to, message) => {
    expect((await checkSpecFolder(setup(SPEC.replace(from, to)))).join("\n")).toContain(message);
  });

  test("with no plugin export beside it, only the spec itself is checked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spec-"));
    writeFileSync(join(dir, "spec.yaml"), SPEC);
    expect(await checkSpecFolder(dir)).toEqual([]);
  });
});

test("a part's own look is an element to build, before its children", () => {
  expect(specElements(load(SPEC)).map(({ id }) => id)).toEqual([
    "PrimaryButton.background",
    "PrimaryButton.label",
    "Choose.back",
    "Choose.next",
  ]);
});

describe("expectedValues", () => {
  const find = (text: string, id: string, property: string) =>
    expectedValues(load(text)).find((value) => value.id === id && value.property === property);

  test("a scaled property is computed for each device's width, up to the widest it scales to", () => {
    expect(find(SPEC, "PrimaryButton.label", "font.fontSize")).toMatchObject({
      figma: 23,
      devices: { Small: 23, Phone: 24.66, Tablet: 26.37 },
    });
  });

  test("a property the project does not scale is the Figma value on every device", () => {
    const same = { Small: 24, Phone: 24, Tablet: 24 };
    expect(find(SPEC, "Choose.next", "layout.leading")?.devices).toEqual(same);
    const fixed = SPEC.replace(/scaling: .*/, "scaling: null");
    const font = find(fixed, "PrimaryButton.label", "font.fontSize");
    expect(font?.devices).toEqual({ Small: 23, Phone: 23, Tablet: 23 });
  });

  test("a reference inside a referenced entry, or in a list, is its value, and is scaled", () => {
    const nested = SPEC.replace("colors: { white", "sizes: { title: 23 }\n  colors: { white")
      .replace("fontSize: 23 }", "fontSize: $sizes.title, stack: [$colors.white] }")
      .replace("scaling: { properties: [fontSize]", "scaling: { properties: [fontSize, top]");
    expect(find(nested, "PrimaryButton.label", "font.fontSize")).toMatchObject({
      figma: 23,
      devices: { Small: 23, Phone: 24.66 },
    });
    expect(find(nested, "PrimaryButton.label", "font.stack")?.figma).toEqual(["#FFFFFF"]);
  });

  test("a scaled layout value is scaled as an offset too, and a ratio never is", () => {
    const scaled = SPEC.replace("properties: [fontSize]", "properties: [top, width]").replace(
      "next: { use: PrimaryButton, layout: {",
      "next: { use: PrimaryButton, layout: { width: { ratio: 0.5, of: parent.width }, top: 8,",
    );
    const onPhone = (id: string, property: string) => find(scaled, id, property)?.devices["Phone"];
    expect(onPhone("Choose.back", "layout.top.offset")).toBe(8.58);
    expect(onPhone("Choose.next", "layout.top")).toBe(8.58);
    expect(onPhone("Choose.next", "layout.width.ratio")).toBe(0.5);
    expect(onPhone("Choose.next", "layout.bottom.offset")).toBe(16);
  });
});

describe("checkSpec", () => {
  const input = (dir: string) => ({
    run: "r",
    output: {},
    artifacts: [{ type: "design-spec", name: "design-spec", path: join(dir, "spec.yaml") }],
  });

  test("a request with no design spec passes", async () => {
    expect(await checkSpec({ ...input(""), artifacts: [] } as never)).toMatchObject({ pass: true });
  });

  test("each problem of a registered spec is a finding on it", async () => {
    const dir = setup(SPEC.replace("$typography.title", "$typography.heading"));
    const { pass, findings } = await checkSpec(input(dir) as never);
    expect(pass).toBe(false);
    expect(findings[0]?.path).toBe(join(dir, "spec.yaml"));
  });
});

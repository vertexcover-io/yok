import { describe, expect, test } from "bun:test";
import {
  fileSafe,
  idFile,
  imageExtension,
  isIconShape,
  isNoteLabel,
  NOTE_LABEL,
  opacityOf,
  type ShapeLike,
  stableSvgIds,
  toHex,
} from "./rules.ts";

describe("SC1: the zip's root folder is the Figma file's name, made safe for a path", () => {
  test.each([
    ["spaces become dashes", "Sample App", "Sample-App"],
    ["a run of spaces and slashes is one dash", "AI  Photo / Chat", "AI-Photo-Chat"],
    ["a name with nothing file-safe takes the fallback", "✨✨", "figma-export"],
    ["a trailing ellipsis is dropped", "Loading...", "Loading"],
    ["a run of dots inside is one dot", "Step 1..2", "Step-1.2"],
    ["a single inner dot stays", "App v1.2", "App-v1.2"],
    ["a name past 120 characters is cut there", `${"A".repeat(119)} B`, `${"A".repeat(119)}`],
  ])("%s", (_case, name, expected) => {
    expect(fileSafe(name, "figma-export")).toBe(expected);
  });
});

test("a file named after a Figma id replaces each : and ; with -", () => {
  expect(idFile("I12:34;56:78")).toBe("I12-34-56-78");
});

describe("SC2: colors read from Figma become hex, with an opacity beside them only below 1", () => {
  test.each([
    ["opaque white", { r: 1, g: 1, b: 1 }, 1, "#FFFFFF", {}],
    ["a translucent grey", { r: 0.184, g: 0.184, b: 0.184 }, 0.55, "#2F2F2F", { opacity: 0.55 }],
    ["alpha 0.999 rounds to opaque", { r: 0, g: 0, b: 0 }, 0.999, "#000000", {}],
  ])("%s", (_case, rgb, alpha, hex, opacity) => {
    expect([toHex(rgb), opacityOf(alpha)]).toEqual([hex, opacity]);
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

describe("SC19: a note label is recognized by its name or text", () => {
  test.each([
    ["the convention with a colon", `${NOTE_LABEL} : total time…`, true],
    ["lower case after spaces", `  ${NOTE_LABEL.toLowerCase()}`, true],
    ["a space instead of the underscore", "Dev Note", false],
    ["another word", "Notes", false],
  ])("%s: %p is a note: %p", (_case, text, expected) => {
    expect(isNoteLabel(text)).toBe(expected);
  });
});

describe("stableSvgIds", () => {
  const drawing = (node: string) =>
    `<svg><g clip-path="url(#clip0_${node})"><path fill="url(#paint0_linear_${node})" filter="url(#filter0_${node})"/></g><defs><filter id="filter0_${node}"/><linearGradient id="paint0_linear_${node}"/><clipPath id="clip0_${node}"><use href="#paint0_linear_${node}" xlink:href="#clip0_${node}"/></clipPath></defs></svg>`;

  test("two drawings that differ only by the node ids Figma embeds become the same text", () => {
    expect(stableSvgIds(drawing("335_15816"))).toBe(stableSvgIds(drawing("12_7")));
  });

  test("names each id by first appearance and rewrites every reference to it", () => {
    expect(stableSvgIds(drawing("1_2"))).toBe(
      '<svg><g clip-path="url(#i0)"><path fill="url(#i1)" filter="url(#i2)"/></g><defs><filter id="i2"/><linearGradient id="i1"/><clipPath id="i0"><use href="#i1" xlink:href="#i0"/></clipPath></defs></svg>',
    );
  });

  test("leaves an SVG without ids as it is", () => {
    const plain = '<svg viewBox="0 0 24 24"><path d="M0 0h24" fill="#000"/></svg>';
    expect(stableSvgIds(plain)).toBe(plain);
  });

  test("does not mangle an id that is a prefix of another", () => {
    expect(
      stableSvgIds(
        '<svg><path fill="url(#a_10)" stroke="url(#a_1)"/><linearGradient id="a_1"/><linearGradient id="a_10"/></svg>',
      ),
    ).toBe(
      '<svg><path fill="url(#i0)" stroke="url(#i1)"/><linearGradient id="i1"/><linearGradient id="i0"/></svg>',
    );
  });
});

import { describe, expect, test } from "bun:test";
import {
  fileSafe,
  idFile,
  imageExtension,
  isDevNote,
  isIconShape,
  opacityOf,
  type ShapeLike,
  toHex,
} from "./rules.ts";

describe("SC1: the zip's root folder is the Figma file's name, made safe for a path", () => {
  test.each([
    ["spaces become dashes", "Logo Maker", "Logo-Maker"],
    ["a run of spaces and slashes is one dash", "AI  Logo / Chat", "AI-Logo-Chat"],
    ["a name with nothing file-safe takes the fallback", "✨✨", "figma-export"],
    ["a trailing ellipsis is dropped", "Loading...", "Loading"],
    ["a run of dots inside is one dot", "Step 1..2", "Step-1.2"],
    ["a single inner dot stays", "Logo v1.2", "Logo-v1.2"],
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

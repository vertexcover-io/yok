import { describe, expect, test } from "bun:test";
import { bandSpans, inPoints, pairFilter } from "./design-pair.ts";
import { changeIn, drawDefect, KINDS, type Picture, plant, randomFrom } from "./seed-defect.ts";

describe("design-pair", () => {
  test("the bands cover a screen from top to bottom, each overlapping the next", () => {
    const spans = bandSpans(812);
    const last = spans.at(-1);

    expect(spans.length).toBeGreaterThan(2);
    expect(spans[0]?.top).toBe(0);
    expect((last?.top ?? 0) + (last?.height ?? 0)).toBeCloseTo(1);
    spans.slice(1).forEach((span, i) => {
      const before = spans[i];
      expect(span.top).toBeLessThan((before?.top ?? 0) + (before?.height ?? 0));
    });
  });

  test("a short screen is one band", () => {
    expect(bandSpans(120)).toEqual([{ top: 0, height: 1 }]);
  });

  test("a picture saved at two pixels a point is half its pixel size in points", () => {
    expect(inPoints({ width: 750, height: 1624 }, 375)).toEqual({ width: 375, height: 812 });
    expect(inPoints({ width: 402, height: 874 }, undefined)).toEqual({ width: 402, height: 874 });
  });

  test("both pictures are scaled by their points, so the wider screen comes out wider", () => {
    const filter = pairFilter(
      { width: 375, height: 812 },
      { width: 440, height: 956 },
      { top: 0, height: 1 },
      2,
    );

    expect(filter).toContain("[0:v]scale=750:1624");
    expect(filter).toContain("[1:v]scale=880:1912");
    expect(filter).toContain("hstack=inputs=2");
  });
});

describe("seed-defect", () => {
  // A 40 by 28 picture: black, with a white block in the left half of its top-left cell and a red
  // block in the top-right cell, so every kind of change has somewhere to show.
  const picture = ((): Picture => {
    const width = 40;
    const height = 28;
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < 2; y++) {
      for (let x = 1; x < 5; x++) rgb.set([255, 255, 255], (y * width + x) * 3);
      for (let x = 31; x < 39; x++) rgb.set([255, 0, 0], (y * width + x) * 3);
    }
    return { width, height, rgb };
  })();
  const topLeft = { left: 0, top: 0, width: 10, height: 2 };
  const topRight = { left: 30, top: 0, width: 10, height: 2 };

  test("each kind of change alters its region and nothing outside it", () => {
    const elsewhere = { left: 10, top: 2, width: 30, height: 26 };

    for (const kind of KINDS) {
      const region = kind === "recolour" ? topRight : topLeft;
      const changed = plant(picture, region, kind);

      expect(changeIn(picture, changed, region)).toBeGreaterThan(0);
      expect(changeIn(picture, changed, elsewhere)).toBe(0);
    }
  });

  test("a drawn defect is one a person could see, and the same seed draws it again", () => {
    const first = drawDefect(picture, randomFrom(7));
    const again = drawDefect(picture, randomFrom(7));

    expect(first).toBeDefined();
    expect(first?.kind).toBe(again?.kind as (typeof KINDS)[number]);
    expect(first?.region).toEqual(again?.region as NonNullable<typeof again>["region"]);
    expect(
      changeIn(picture, first?.picture ?? picture, first?.region ?? topLeft),
    ).toBeGreaterThanOrEqual(8);
  });

  test("a kind that shows nowhere gives way to one that does, so every draw plants a defect", () => {
    // grey stays itself when its channels swap, so recolour never shows on this picture
    const grey = {
      ...picture,
      rgb: picture.rgb.map((_, i) => (Math.floor(i / 3) * 37) % 256),
    };
    const drawn = Array.from({ length: 20 }, (_, seed) => drawDefect(grey, randomFrom(seed)));

    expect(drawn.every((planted) => planted !== undefined && planted.kind !== "recolour")).toBe(
      true,
    );
  });

  test("a picture with nothing on it has nowhere to plant a defect", () => {
    const blank = { width: 40, height: 28, rgb: new Uint8Array(40 * 28 * 3) };

    expect(drawDefect(blank, randomFrom(1))).toBeUndefined();
  });
});

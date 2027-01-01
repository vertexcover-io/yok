import { expect, test } from "bun:test";
import { findPreview, listSides, opensOnPreview } from "./file-preview.ts";

test("a file's name says how it looks; one with no look of its own is a download when it is binary and only lines when it is not", () => {
  const cases = [
    ["docs/shot.PNG", false, "image"],
    ["logo.svg", false, "image"],
    ["clip.mp4", true, "video"],
    ["ring.mp3", true, "audio"],
    ["card.pdf", true, "pdf"],
    ["README.md", false, "markdown"],
    ["cards.json", false, "json"],
    ["lock.json", true, "json"],
    ["card.woff2", true, "download"],
    ["src/png.ts", false, null],
  ] as const;
  const found = cases.map(([path, isBinary]) => [path, isBinary, findPreview(path, isBinary)]);
  expect(found).toEqual(cases.map((item) => [...item]));
});

test("a document opens on its lines when it has some, and every other kind, or a document with none, as it looks", () => {
  const cases = [
    ["markdown", true, false],
    ["markdown", false, true],
    ["json", true, false],
    ["json", false, true],
    ["image", true, true],
    ["pdf", false, true],
    [null, false, false],
  ] as const;
  const opened = cases.map(([kind, hasLines]) => [kind, hasLines, opensOnPreview(kind, hasLines)]);
  expect(opened).toEqual(cases.map((item) => [...item]));
});

test("a picture or a video whose content changed shows before and after, a removed file as it was, and anything else as it is now", () => {
  const cases = [
    ["image", "change", ["old", "new"]],
    ["image", "rename-changed", ["old", "new"]],
    ["image", "rename-pure", ["new"]],
    ["image", "new", ["new"]],
    ["image", "deleted", ["old"]],
    ["video", "change", ["old", "new"]],
    ["audio", "change", ["new"]],
    ["pdf", "change", ["new"]],
    ["markdown", "change", ["new"]],
    ["markdown", "deleted", ["old"]],
    ["json", "rename-changed", ["new"]],
    ["download", "change", ["new"]],
  ] as const;
  const listed = cases.map(([kind, type]) => [kind, type, listSides(kind, type)]);
  expect(listed).toEqual(cases.map((item) => [...item]));
});

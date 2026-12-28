import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findNewDifferences } from "./new-differences.ts";

const defect = (id: string, region: string, property: string) => ({
  id,
  severity: "defect",
  region,
  property,
  devices: ["phone"],
});

const folderOf = (files: Readonly<Record<string, readonly object[]>>): string => {
  const dir = mkdtempSync(join(tmpdir(), "differences-"));
  for (const [name, differences] of Object.entries(files))
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ differences }));
  return dir;
};

const header = defect("d1", "header", "position");
const chips = defect("d2", "Reason chips", "crop");

describe("findNewDifferences", () => {
  test("a defect the earlier review has at the same region and property is not new, however it is numbered or cased", async () => {
    const before = folderOf({ "home.review": [header] });
    const after = folderOf({ "home.review": [defect("d7", " Header", "Position")] });

    expect(await findNewDifferences(before, after)).toEqual({
      toConfirm: [],
      confirmed: [],
      rejected: [],
      notCompared: [],
    });
  });

  test("a new defect waits for a second reviewer, is confirmed when that reviewer lists it too, and is gone when they do not", async () => {
    const before = folderOf({ "home.review": [header] });
    const first = { "home.review": [header, chips] };

    const waiting = await findNewDifferences(before, folderOf(first));
    const agreed = await findNewDifferences(before, folderOf({ ...first, "home.second": [chips] }));
    const alone = await findNewDifferences(before, folderOf({ ...first, "home.second": [header] }));

    const found = [{ frame: "home", differences: [chips] }];
    expect(waiting).toEqual({ toConfirm: found, confirmed: [], rejected: [], notCompared: [] });
    expect(agreed).toEqual({ toConfirm: [], confirmed: found, rejected: [], notCompared: [] });
    expect(alone).toEqual({ toConfirm: [], confirmed: [], rejected: found, notCompared: [] });
  });

  test("a fault that spread to another device is new there, and only there", async () => {
    const before = folderOf({ "home.review": [chips] });
    const after = folderOf({ "home.review": [{ ...chips, devices: ["phone", "tablet"] }] });

    expect((await findNewDifferences(before, after)).toConfirm).toEqual([
      { frame: "home", differences: [{ ...chips, devices: ["tablet"] }] },
    ]);
  });

  test("what differs on a device shot in another state is not a new difference", async () => {
    const before = folderOf({ "home.review": [] });
    const after = folderOf({});
    const devices = [{ device: "phone", sameState: false }];
    writeFileSync(
      join(after, "home.review.json"),
      JSON.stringify({ devices, differences: [chips] }),
    );

    expect((await findNewDifferences(before, after)).toConfirm).toEqual([]);
  });

  test("a new polish entry is not a new difference", async () => {
    const before = folderOf({ "home.review": [] });
    const after = folderOf({ "home.review": [{ ...chips, severity: "polish" }] });

    expect((await findNewDifferences(before, after)).toConfirm).toEqual([]);
  });

  test("a frame with no earlier review, or one written before reviews named a region, is not compared", async () => {
    const before = folderOf({
      "old.review": [{ id: "d1", severity: "defect", devices: ["phone"] }],
    });
    const after = folderOf({ "new.review": [chips], "old.review": [chips] });

    expect(await findNewDifferences(before, after)).toEqual({
      toConfirm: [],
      confirmed: [],
      rejected: [],
      notCompared: ["new", "old"],
    });
  });
});

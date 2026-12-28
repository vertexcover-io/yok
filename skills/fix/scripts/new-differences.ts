import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseJson, readText } from "@yok/sdk";
import * as z from "zod";

const DifferenceSchema = z.looseObject({
  id: z.string(),
  severity: z.string(),
  region: z.string().optional(),
  property: z.string().optional(),
  devices: z.array(z.string()).default([]),
});
type Difference = z.infer<typeof DifferenceSchema>;
const ReviewSchema = z.looseObject({
  devices: z.array(z.looseObject({ device: z.string(), sameState: z.boolean() })).default([]),
  differences: z.array(DifferenceSchema),
});

type FrameDifferences = Readonly<{ frame: string; differences: readonly Difference[] }>;
export type NewDifferences = Readonly<{
  // new against the review before the fix, and not yet looked at by a second reviewer
  toConfirm: readonly FrameDifferences[];
  // new, and listed by the second reviewer too
  confirmed: readonly FrameDifferences[];
  // new to the first reviewer only: the second did not see it
  rejected: readonly FrameDifferences[];
  // the frames that cannot be compared: no earlier review, or one that names no region and property
  notCompared: readonly string[];
}>;

const readDefects = async (path: string): Promise<readonly Difference[] | undefined> => {
  const text = await readText(path);
  const json = text.ok ? parseJson(text.value) : undefined;
  const review = json?.ok ? ReviewSchema.safeParse(json.value).data : undefined;
  if (review === undefined) return undefined;
  // a device shot in another state shows another screen, so what differs on it says nothing
  const astray = review.devices.filter(({ sameState }) => !sameState).map(({ device }) => device);
  return review.differences
    .filter(({ severity }) => severity === "defect")
    .map((difference) => ({
      ...difference,
      devices: difference.devices.filter((device) => !astray.includes(device)),
    }))
    .filter(({ devices }) => devices.length > 0);
};

const toKey = ({ region = "", property = "" }: Difference): string =>
  JSON.stringify([region.trim().toLowerCase(), property.trim().toLowerCase()]);

const isPlaced = ({ region, property }: Difference): boolean =>
  Boolean(region?.trim()) && Boolean(property?.trim());

// Two differences are the same when their region and property are, however each is worded. DIFFERENCE
// narrowed to the devices no such difference in LIST names: a fault that spread is new where it went.
const devicesNotIn = (difference: Difference, list: readonly Difference[]): readonly string[] => {
  const same = list.filter((other) => toKey(other) === toKey(difference));
  return difference.devices.filter(
    (device) => !same.some(({ devices }) => devices.includes(device)),
  );
};

// The defects each frame's review in AFTER has that its review in BEFORE did not. A second
// reviewer's list, FRAME.second.json, settles which of them are there and which one reader imagined.
export const findNewDifferences = async (
  before: string,
  after: string,
): Promise<NewDifferences> => {
  const names = (await readdir(after))
    .flatMap((file) => /^(.+)\.review\.json$/.exec(file)?.[1] ?? [])
    .toSorted();
  const frames = await Promise.all(
    names.map(async (frame) => {
      const [old, now, second] = await Promise.all([
        readDefects(join(before, `${frame}.review.json`)),
        readDefects(join(after, `${frame}.review.json`)),
        readDefects(join(after, `${frame}.second.json`)),
      ]);
      const none = { frame, toConfirm: [], confirmed: [], rejected: [] };
      if (old === undefined || now === undefined || ![...old, ...now].every(isPlaced))
        return { ...none, compared: false };
      const fresh = now
        .map((difference) => ({ ...difference, devices: [...devicesNotIn(difference, old)] }))
        .filter(({ devices }) => devices.length > 0);
      if (second === undefined) return { ...none, compared: true, toConfirm: fresh };
      const isSeen = (difference: Difference): boolean =>
        devicesNotIn(difference, second).length < difference.devices.length;
      return {
        ...none,
        compared: true,
        confirmed: fresh.filter(isSeen),
        rejected: fresh.filter((difference) => !isSeen(difference)),
      };
    }),
  );
  const pick = (list: "toConfirm" | "confirmed" | "rejected"): readonly FrameDifferences[] =>
    frames
      .filter((entry) => entry[list].length > 0)
      .map((entry) => ({ frame: entry.frame, differences: entry[list] }));
  return {
    toConfirm: pick("toConfirm"),
    confirmed: pick("confirmed"),
    rejected: pick("rejected"),
    notCompared: frames.filter(({ compared }) => !compared).map(({ frame }) => frame),
  };
};

const USAGE = `usage: new-differences --before DESIGN_DIR --after PASS_DIR

Prints the defects the reviews in PASS_DIR list that the same frames' reviews in DESIGN_DIR do not,
matched by region, property and device: those a second reviewer has still to confirm, those it confirmed
or did not see in FRAME.second.json, and the frames that could not be compared.
`;

export const main = async (argv: readonly string[]): Promise<void> => {
  const { before, after } = parseArgs({
    args: [...argv],
    options: { before: { type: "string" }, after: { type: "string" } },
  }).values;
  if (before === undefined || after === undefined) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(await findNewDifferences(before, after), null, 2));
};

if (import.meta.main) await main(process.argv.slice(2));

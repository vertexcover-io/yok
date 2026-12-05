import { describe, expect, test } from "bun:test";
import {
  countHumans,
  describeReplies,
  placeLabel,
  placeThreads,
  rangeLabel,
  timeAgo,
} from "./pr-threads.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";

type Thread = ThreadsBody["threads"][number];
type Comment = ThreadsBody["comments"][number];

const NOW = new Date("2026-11-30T12:00:00Z");
const hoursBefore = (hours: number): string =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const comment = (id: string, createdAt: string): Comment => ({
  id,
  author: "sam",
  trusted: true,
  byYok: false,
  body: `comment ${id}`,
  url: `https://github.com/o/r/pull/7#${id}`,
  createdAt,
  html: `<p>comment ${id}</p>`,
});

const thread = (fields: Partial<Thread>): Thread => ({
  id: "PRRT",
  path: "a.ts",
  line: 5,
  startLine: null,
  originalLine: 5,
  side: "new",
  onFile: false,
  originalCommit: "1".repeat(40),
  diffHunk: "",
  outdated: false,
  resolved: false,
  comments: [comment("1", hoursBefore(5))],
  ...fields,
});

const range = thread({
  id: "RANGE",
  startLine: 3,
  originalLine: 5,
  comments: [
    comment("11", hoursBefore(6)),
    comment("12", hoursBefore(4)),
    comment("13", hoursBefore(2)),
  ],
});
const lineNine = thread({ id: "NINE", originalLine: 9 });
const onFile = thread({ id: "FILE", path: "b.ts", onFile: true, line: null, originalLine: null });
const outdated = thread({ id: "OLD", outdated: true });
const conversation = comment("IC_1", hoursBefore(3));
const { url: _, ...reviewFields } = comment("PRR_1", hoursBefore(8));
const review = { ...reviewFields, state: "APPROVED" };

const body: ThreadsBody = {
  threads: [lineNine, outdated, onFile, range],
  comments: [conversation],
  reviews: [review],
};

describe("placing a PR's threads", () => {
  test("SC9204: line threads group by file in line order, file threads apart, Outdated apart, whole-PR comments oldest first, and the Humans count leaves Outdated out", () => {
    const placed = placeThreads(body);
    expect(placed.lines.get("a.ts")?.map((item) => item.id)).toEqual(["RANGE", "NINE"]);
    expect(placed.files.get("b.ts")?.map((item) => item.id)).toEqual(["FILE"]);
    expect(placed.outdated.map((item) => item.id)).toEqual(["OLD"]);
    expect(placed.overall.map((item) => item.id)).toEqual(["PRR_1", "IC_1"]);
    expect(countHumans(placed)).toBe(5);
  });

  test("SC9204: a range gets a label and its place, one line gets none, a file thread reads whole file, and replies show their count and last time", () => {
    expect(rangeLabel(range)).toBe("Lines 3–5");
    expect(rangeLabel(lineNine)).toBeNull();
    expect(placeLabel(range)).toBe("a.ts:3-5");
    expect(placeLabel(lineNine)).toBe("a.ts:9");
    expect(placeLabel(onFile)).toBe("b.ts · whole file");
    expect(describeReplies(range.comments, NOW)).toBe("2 replies · last 2h ago");
    expect(describeReplies(lineNine.comments, NOW)).toBe("No replies yet");
    expect(timeAgo(hoursBefore(0), NOW)).toBe("just now");
    expect(timeAgo(hoursBefore(0.5), NOW)).toBe("30m ago");
    expect(timeAgo(hoursBefore(50), NOW)).toBe("2d ago");
  });
});

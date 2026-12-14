import { describe, expect, test } from "bun:test";
import type { Comment as YokComment } from "@yok/sdk/internal";
import {
  countHumans,
  describeReplies,
  placeLabel,
  placeQuestions,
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
const lineNine = thread({ id: "NINE", line: 9, originalLine: 9 });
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

  test("a current thread GitHub moved down three lines is placed and labelled at its lines now, and an outdated one keeps the lines it was made on", () => {
    const moved = thread({ id: "MOVED", line: 8, startLine: 3, originalLine: 5 });
    const gone = thread({ id: "GONE", line: null, startLine: 3, originalLine: 5, outdated: true });
    expect(rangeLabel(moved)).toBe("Lines 6–8");
    expect(placeLabel(moved)).toBe("a.ts:6-8");
    expect(placeLabel(gone)).toBe("a.ts:3-5");
    const placed = placeThreads({ ...body, threads: [lineNine, moved] });
    expect(placed.lines.get("a.ts")?.map((item) => item.id)).toEqual(["MOVED", "NINE"]);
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

describe("placeQuestions", () => {
  const H = "a".repeat(40);
  const G = "b".repeat(40);
  const ask = (
    id: string,
    fields: Readonly<{ repo?: string; path: string; commit: string; lines?: boolean }>,
  ): YokComment => ({
    id,
    artifactId: "apr",
    file: "https://github.com/o/r/pull/7",
    audience: "agent",
    kind: fields.lines === false ? "global" : "comment",
    text: id,
    anchor:
      fields.lines === false
        ? { repo: fields.repo ?? "app", path: fields.path, commit: fields.commit }
        : {
            repo: fields.repo ?? "app",
            path: fields.path,
            side: "new",
            startLine: 3,
            endLine: 5,
            commit: fields.commit,
            snippet: "x",
          },
    status: "sent",
    createdAt: NOW.toISOString(),
    thread: [{ by: "user", text: id, at: NOW.toISOString() }],
  });

  test("SC9404: a question on the head, or on an older commit whose code the server found unchanged, is current under its lines or above its file; any other on an older commit is outdated; other repositories, team and artifact comments are left out", () => {
    const q1 = ask("q1", { path: "src/a.ts", commit: H });
    const q2 = ask("q2", { path: "src/b.ts", commit: H, lines: false });
    const q3 = ask("q3", { path: "src/a.ts", commit: G });
    const q4 = ask("q4", { repo: "web", path: "src/a.ts", commit: H });
    const q5 = ask("q5", { path: "src/a.ts", commit: G });
    const q6 = ask("q6", { path: "src/c.ts", commit: G, lines: false });
    const team: YokComment = { ...q1, id: "t1", audience: "team" };
    const artifact: YokComment = {
      ...q1,
      id: "a1",
      anchor: { quote: "q", before: "", after: "" },
    };

    const asked = [q1, q2, q3, q4, q5, q6, team, artifact];
    const placed = placeQuestions(asked, {
      repo: "app",
      head: H,
      unchanged: new Set(["q5", "q6"]),
    });

    expect(placed.current.map((q) => q.id)).toEqual(["q1", "q2", "q5", "q6"]);
    expect([...placed.lines].map(([path, qs]) => [path, qs.map((q) => q.id)])).toEqual([
      ["src/a.ts", ["q1", "q5"]],
    ]);
    expect([...placed.files].map(([path, qs]) => [path, qs.map((q) => q.id)])).toEqual([
      ["src/b.ts", ["q2"]],
      ["src/c.ts", ["q6"]],
    ]);
    expect(placed.outdated.map((q) => q.id)).toEqual(["q3"]);
  });
});

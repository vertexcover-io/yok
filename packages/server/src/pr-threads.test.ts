import { describe, expect, spyOn, test } from "bun:test";
import type { ShownComment } from "./comment-card.ts";
import type { CodeNow } from "./comment-places.ts";
import { readChanges } from "./follow-lines.ts";
import {
  followThreads,
  joinThreads,
  linkPanel,
  loadThreads,
  placeLabel,
  placeQuestions,
  placeThreads,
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
  url: "https://github.com/o/r/pull/7",
  threads: [lineNine, outdated, onFile, range],
  comments: [conversation],
  reviews: [review],
};

describe("placing a PR's threads", () => {
  test("SC9204: line threads group by file in line order, file threads apart, Outdated apart, and whole-PR comments oldest first", () => {
    const placed = placeThreads(body);
    expect(placed.lines.get("a.ts")?.map((item) => item.id)).toEqual(["RANGE", "NINE"]);
    expect(placed.files.get("b.ts")?.map((item) => item.id)).toEqual(["FILE"]);
    expect(placed.outdated.map((item) => item.id)).toEqual(["OLD"]);
    expect(placed.overall.map((item) => item.id)).toEqual(["PRR_1", "IC_1"]);
  });

  test("a current thread GitHub moved down three lines is placed and labelled at its lines now, and an outdated one keeps the lines it was made on", () => {
    const moved = thread({ id: "MOVED", line: 8, startLine: 3, originalLine: 5 });
    const gone = thread({ id: "GONE", line: null, startLine: 3, originalLine: 5, outdated: true });
    expect(placeLabel(moved)).toBe("a.ts:6-8");
    expect(placeLabel(gone)).toBe("a.ts:3-5");
    const placed = placeThreads({ ...body, threads: [lineNine, moved] });
    expect(placed.lines.get("a.ts")?.map((item) => item.id)).toEqual(["MOVED", "NINE"]);
  });

  test("SC9204: a range names its lines, one line names that line, and a file thread reads whole file", () => {
    expect(placeLabel(range)).toBe("a.ts:3-5");
    expect(placeLabel(lineNine)).toBe("a.ts:9");
    expect(placeLabel(onFile)).toBe("b.ts · whole file");
  });
});

describe("followThreads", () => {
  const onLine60 = thread({ line: 60, originalLine: 60 });
  const onLines58To60 = thread({ startLine: 58, line: 60, originalLine: 60 });
  const old = thread({ line: 60, originalLine: 60, side: "old" });
  const whole = thread({ onFile: true, line: null, originalLine: null });
  const [names, hunk] = ["--- a/a.ts\n+++ b/a.ts\n", "@@ -3,0 +4 @@\n+// why\n"];

  test.each([
    ["on line 60 with a line added above it", onLine60, `${names}${hunk}`, "a.ts:61"],
    [
      "on lines 58 to 60 with a line added above them",
      onLines58To60,
      `${names}${hunk}`,
      "a.ts:59-61",
    ],
    [
      "on lines 58 to 60 with a line added after the first",
      onLines58To60,
      `${names}@@ -58,0 +59 @@\n+// why\n`,
      "a.ts:58-61",
    ],
    [
      "on lines 58 to 60 whose first line changed",
      onLines58To60,
      `${names}@@ -58 +58 @@\n-const a = 1;\n+const a = 2;\n`,
      "outdated",
    ],
    [
      "on line 60 whose text changed",
      onLine60,
      `${names}@@ -60 +60 @@\n-const a = 1;\n+const a = 2;\n`,
      "outdated",
    ],
    [
      "in a file that was removed",
      onLine60,
      "--- a/a.ts\n+++ /dev/null\n@@ -1,60 +0,0 @@\n",
      "outdated",
    ],
    [
      "in a file that was renamed",
      onLine60,
      "similarity index 100%\nrename from a.ts\nrename to b.ts\n",
      "b.ts:60",
    ],
    ["on the old side of a file with a line added", old, `${names}${hunk}`, "a.ts:60"],
    ["on the whole of a file with a line added", whole, `${names}${hunk}`, "a.ts · whole file"],
  ])("SC9: a teammate's comment %s is told there in the local code", (_label, made, diff, told) => {
    const moves = readChanges(`diff --git a/a.ts b/a.ts\n${diff}`);
    const [now] = followThreads({ ...body, threads: [made] }, moves).threads;
    if (now === undefined) throw new Error("the comment is not told any more");
    expect(now.outdated ? "outdated" : placeLabel(now)).toBe(told);
  });
});

describe("placeQuestions", () => {
  const H = "a".repeat(40);
  const G = "b".repeat(40);
  const ask = (
    id: string,
    fields: Readonly<{
      repo?: string;
      path: string;
      commit: string;
      lines?: boolean;
      now?: CodeNow | null;
    }>,
  ): ShownComment => ({
    id,
    saved: null,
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
    outdated: fields.now === null,
    now: fields.now ?? null,
    status: "sent",
    createdAt: NOW.toISOString(),
    thread: [{ by: "user", text: id, at: NOW.toISOString(), html: `<p>${id}</p>` }],
  });

  test("SC9404: a question stands where the server says its code is now, and one it calls outdated nowhere; other repositories, team and artifact comments are left out", () => {
    const lines = { path: "src/a.ts", startLine: 3, endLine: 5 };
    const q1 = ask("q1", { path: "src/a.ts", commit: H, now: lines });
    const whole = { path: "src/b.ts", startLine: null, endLine: null };
    const q2 = ask("q2", { path: "src/b.ts", commit: H, lines: false, now: whole });
    const q3 = ask("q3", { path: "src/a.ts", commit: G, now: null });
    const q4 = ask("q4", { repo: "web", path: "src/a.ts", commit: H, now: lines });
    const moved = { path: "src/b.ts", startLine: 8, endLine: 10 };
    const q5 = ask("q5", { path: "src/a.ts", commit: G, now: moved });
    const file = { path: "src/c.ts", startLine: null, endLine: null };
    const q6 = ask("q6", { path: "src/c.ts", commit: G, lines: false, now: file });
    const team: ShownComment = { ...q1, id: "t1", audience: "team" };
    const artifact: ShownComment = {
      ...q1,
      id: "a1",
      anchor: { quote: "q", before: "", after: "" },
    };

    const asked = [q1, q2, q3, q4, q5, q6, team, artifact];
    const placed = placeQuestions(asked, { repo: "app" });
    const read = (
      some: Iterable<
        readonly [string, readonly Readonly<{ question: ShownComment; at: CodeNow }>[]]
      >,
    ) => [...some].map(([path, qs]) => [path, qs.map((q) => [q.question.id, q.at.endLine])]);

    expect(placed.current.map((q) => q.question.id)).toEqual(["q1", "q2", "q5", "q6"]);
    expect(read(placed.lines)).toEqual([
      ["src/a.ts", [["q1", 5]]],
      ["src/b.ts", [["q5", 10]]],
    ]);
    expect(read(placed.files)).toEqual([
      ["src/b.ts", [["q2", null]]],
      ["src/c.ts", [["q6", null]]],
    ]);
  });
});

// why each pull request's comments could not be read, as the panel was last told
let shown: readonly (string | null)[] = [];
const linkErrors = (): void => {
  const nothing = async (): Promise<void> => {};
  linkPanel({
    showTeam: (teams) => {
      shown = teams.map(({ error }) => error);
    },
    showSent: nothing,
    showCard: nothing,
    refresh: nothing,
    step: (jump) => jump(),
    placeChanged: () => {},
  });
};

test("a reply that breaks off while it arrives reads as a server that did not answer, and a refusal keeps its own words", async () => {
  const broken = new ReadableStream({
    start: (controller) => controller.error(new Error("connection lost")),
  });
  const fetches = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(broken))
    .mockResolvedValueOnce(new Response("GitHub is resting", { status: 502 }));
  linkErrors();
  try {
    await loadThreads("r-1", "app");
    expect(shown).toEqual(["the yok server did not answer"]);
    await loadThreads("r-1", "app");
    expect(shown).toEqual(["GitHub is resting"]);
  } finally {
    fetches.mockRestore();
  }
});

test("a comment link joins a read of the pull request's comments under way, and starts one of its own once that has ended", async () => {
  const underWay = Promise.withResolvers<Response>();
  const fetches = spyOn(globalThis, "fetch")
    .mockReturnValueOnce(underWay.promise)
    .mockResolvedValueOnce(new Response("a second read", { status: 502 }));
  linkErrors();
  try {
    const first = loadThreads("r-1", "app");
    const joined = joinThreads("r-1", "app").then(() => shown);
    underWay.resolve(new Response("the first read", { status: 502 }));
    expect(await joined).toEqual(["the first read"]);
    await first;
    expect(fetches).toHaveBeenCalledTimes(1);

    await joinThreads("r-1", "app");
    expect(shown).toEqual(["a second read"]);
  } finally {
    fetches.mockRestore();
  }
});

test("of two overlapping reads of a pull request's comments, the one started last is kept when the older one ends after it", async () => {
  const older = Promise.withResolvers<Response>();
  const fetches = spyOn(globalThis, "fetch")
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(new Response("newer", { status: 502 }));
  linkErrors();
  try {
    const first = loadThreads("r-1", "app");
    await loadThreads("r-1", "app");
    older.resolve(new Response("older", { status: 502 }));
    await first;
    expect(shown).toEqual(["newer"]);

    // one that is overtaken ends once the newer one is shown
    const newest = Promise.withResolvers<Response>();
    fetches
      .mockResolvedValueOnce(new Response("overtaken", { status: 502 }))
      .mockReturnValueOnce(newest.promise);
    const overtaken = loadThreads("r-1", "app").then(() => shown);
    const last = loadThreads("r-1", "app");
    setTimeout(() => newest.resolve(new Response("newest", { status: 502 })), 20);
    expect(await overtaken).toEqual(["newest"]);
    await last;
  } finally {
    fetches.mockRestore();
  }
});

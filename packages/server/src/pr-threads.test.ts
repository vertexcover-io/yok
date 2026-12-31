import { describe, expect, spyOn, test } from "bun:test";
import type { ShownComment } from "./comment-card.ts";
import type { CodeNow } from "./comment-places.ts";
import {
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
    savedRequest: null,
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

  test("SC9404: a question on the head on screen stands where it was asked, one on another commit where the server says its code is now, and one it calls outdated nowhere; other repositories, team and artifact comments are left out", () => {
    const q1 = ask("q1", { path: "src/a.ts", commit: H });
    const q2 = ask("q2", { path: "src/b.ts", commit: H, lines: false });
    const q3 = ask("q3", { path: "src/a.ts", commit: G, now: null });
    const q4 = ask("q4", { repo: "web", path: "src/a.ts", commit: H });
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
    const placed = placeQuestions(asked, { repo: "app", head: H });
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
    pick: () => false,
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

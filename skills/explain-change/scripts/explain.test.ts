import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonValue, VerifierInput } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import {
  checkChapters,
  checkCitedLines,
  checkFilesAccounted,
  checkLevel,
  checkLevelsComplete,
  checkLinks,
  classifyFile,
  cutHunk,
  ExplainOutputSchema,
  main,
  parseDiffRows,
  parseNumstat,
  publishLevel,
  takeSnapshot,
} from "./explain.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const commitAll = (repo: string, message: string): string => {
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

const APP = ["a = 1", "b = 2", "c = 3", "d = 4", "e = 5", "f = 6", "g = 7", "h = 8"]
  .map((line) => `export const ${line};\n`)
  .join("");

// main holds three files; feature changes app.ts (+2 −2), adds new.ts (+2), and adds a line to the
// test and to the README: 4 files, 6 lines added and 2 removed.
const makeRepo = (): Readonly<{ repo: string; dir: string; base: string; head: string }> => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "explain-")));
  git(repo, "init", "-q", "-b", "main");
  write(repo, "src/app.ts", APP);
  write(repo, "src/app.test.ts", 'test("a", () => {});\n');
  write(repo, "README.md", "# App\n\nText.\n");
  write(repo, ".gitignore", ".yok/\n");
  write(repo, "app/(shop)/[id]/+page.ts", "export const a = 1;\nexport const b = 2;\n");
  const base = commitAll(repo, "base");
  git(repo, "checkout", "-q", "-b", "feature");
  const changed = APP.replace("c = 3;", "c = 30; // a < b && c").replace(
    "export const g = 7;\n",
    "",
  );
  write(repo, "src/app.ts", `${changed}export const i = 9;\n`);
  write(repo, "src/new.ts", "export const j = 10;\nexport const k = 11;\n");
  write(repo, "src/app.test.ts", 'test("a", () => {});\ntest("i", () => {});\n');
  write(repo, "README.md", "# App\n\nText.\nMore.\n");
  const head = commitAll(repo, "feature");
  return { repo, dir: join(repo, ".yok", "demo", "artifacts", "explanation"), base, head };
};

const CHAPTERS = {
  chapters: [
    {
      id: 1,
      title: "Constants",
      does: "Changes one constant, drops one and adds three.",
      effort: "read with care",
      files: ["src/app.ts", "src/new.ts"],
    },
    {
      id: 2,
      title: "Tests and docs",
      does: "Covers the new constant.",
      effort: "skim",
      files: ["src/app.test.ts", "README.md"],
    },
  ],
};

const writeChapters = (dir: string, chapters: unknown = CHAPTERS): void =>
  write(dir, "chapters.json", JSON.stringify(chapters));

// A repo with its snapshot taken and its chapters decided.
const setUp = async () => {
  const made = makeRepo();
  await takeSnapshot({ repo: made.repo, dir: made.dir, target: ["main", "feature"] });
  writeChapters(made.dir);
  await checkChapters(made.dir);
  return made;
};

const counts = (files: number, added: number, removed: number): string =>
  `<span class="counts" data-files="${files}" data-added="${added}" data-removed="${removed}"></span>`;

type Parts = Readonly<{ glance?: string; one?: string; two?: string; more?: string }>;

const page = ({
  glance = "",
  one = "",
  two = "",
  more = "",
}: Parts = {}): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Constants explained</title></head>
<body><main>
<section id="at-a-glance" data-level="skim"><p>Why.</p>${counts(4, 6, 2)}<a href="#chapter-1">1</a>${glance}</section>
<section id="chapters">
<section class="chapter" id="chapter-1"><h2>Constants</h2>${counts(2, 4, 2)}${one}</section>
<section class="chapter" id="chapter-2"><h2>Tests and docs</h2>${counts(2, 2, 0)}${two}</section>
</section>${more}
</main></body></html>
`;

const TOUR = {
  one: '<div data-level="tour"><p>What changed.</p></div>',
  two: '<div data-level="tour"><p>What changed.</p></div>',
  more: '<section id="how-it-works" data-level="tour"><p>Walk.</p></section>',
};
const DEEP = { ...TOUR, more: `${TOUR.more}<section id="quiz" data-level="deep-dive"></section>` };

const messages = (faults: readonly Readonly<{ message: string }>[]): string =>
  faults.map((fault) => fault.message).join("\n");

const read = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
const readState = (dir: string) => JSON.parse(read(dir, "snapshot.json"));

describe("classifyFile", () => {
  test.each([
    ["packages/core/src/runs.ts", "product"],
    ["packages/core/src/runs.test.ts", "test"],
    ["tests/test_login.py", "test"],
    ["docs/adr/0065-inbox.md", "docs"],
    ["README.md", "docs"],
    ["requirements.txt", "product"],
    ["CMakeLists.txt", "product"],
    ["bun.lock", "generated"],
    ["packages/server/src/generated/client.ts", "generated"],
  ])("%s is %s", (path, kind) => {
    expect(classifyFile(path)).toBe(kind as ReturnType<typeof classifyFile>);
  });
});

describe("parseNumstat", () => {
  test("reads a changed file, a renamed one and a binary one", () => {
    const text = "3\t1\tsrc/a.ts\x000\t0\t\0old/b.ts\0new/b.ts\0-\t-\tlogo.png\0";

    expect(parseNumstat(text)).toEqual([
      { path: "src/a.ts", added: 3, removed: 1, kind: "product" },
      { path: "new/b.ts", from: "old/b.ts", added: 0, removed: 0, kind: "product" },
      { path: "logo.png", added: 0, removed: 0, kind: "product" },
    ]);
  });
});

describe("takeSnapshot", () => {
  test("writes the base, the head and every changed file with its lines and kind", async () => {
    const { repo, dir, base, head } = makeRepo();

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    expect(report).toMatchObject({ base, head, files: 4, added: 6, removed: 2, stale: [] });
    expect(report.kinds).toMatchObject({
      product: { files: 2, added: 4, removed: 2 },
      test: { files: 1, added: 1, removed: 0 },
      docs: { files: 1, added: 1, removed: 0 },
    });
    const state = readState(dir);
    expect(state).toMatchObject({ repo, base, head, levels: [], chapters: {} });
    expect(state.files).toContainEqual({
      path: "src/app.ts",
      added: 2,
      removed: 2,
      kind: "product",
    });
  });

  test("with no target, diffs the current branch against the default branch's merge base", async () => {
    const { repo, dir, base, head } = makeRepo();
    git(repo, "checkout", "-q", "main");
    write(repo, "other.ts", "export const z = 0;\n");
    commitAll(repo, "main moves on");
    git(repo, "checkout", "-q", "feature");

    const report = await takeSnapshot({ repo, dir, target: [] });

    expect(report).toMatchObject({ base, head, files: 4 });
  });

  test("with no target, keeps the change the page already explains", async () => {
    const { repo, dir, base, head } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    git(repo, "checkout", "-q", "main");

    const report = await takeSnapshot({ repo, dir, target: [] });

    expect(report).toMatchObject({ base, head, files: 4 });
    expect(readState(dir).target).toBe("main feature");
  });

  test("resolves a pull request through the git host", async () => {
    const { repo, dir, base, head } = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "explain-origin-"));
    git(origin, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main", "feature");
    const view = async () => ({
      number: 7,
      url: "https://example.com/pull/7",
      state: "open",
      title: "Constants",
      base: "main",
      head,
    });

    await takeSnapshot({ repo, dir, target: ["#7"], view });

    expect(readState(dir)).toMatchObject({
      base,
      head,
      pullRequest: { number: 7, state: "open", title: "Constants" },
    });
  });

  test("refuses a pull request its base branch already holds", async () => {
    const { repo, dir, base } = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "explain-origin-"));
    git(origin, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    const view = async () => ({
      number: 7,
      url: "https://example.com/pull/7",
      state: "merged",
      title: "Constants",
      base: "main",
      head: base,
    });

    const taken = takeSnapshot({ repo, dir, target: ["7"], view });

    await expect(taken).rejects.toThrow(/already holds it/);
  });

  test("on a new head, marks the chapters that own a changed file stale and lists new files", async () => {
    const { repo, dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    const firstHead = git(repo, "rev-parse", "HEAD");
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    write(repo, "src/late.ts", "export const l = 12;\n");
    commitAll(repo, "review fixes");

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    const wanted = {
      published: ["skim"],
      chapters: [
        { id: 1, skim: "written" },
        { id: 2, skim: "stale" },
      ],
      since: firstHead,
      changed: ["README.md", "src/late.ts"],
      stale: [2],
      unassigned: ["src/late.ts"],
    };
    expect(report).toMatchObject(wanted);
    // taken again before anything is published, it still says what changed since the page
    expect(await takeSnapshot({ repo, dir, target: ["main", "feature"] })).toMatchObject(wanted);
    const { chapters } = readState(dir);
    expect(chapters["1"].levels).toEqual({ skim: "written" });
    expect(chapters["2"].levels).toEqual({ skim: "stale" });
  });
});

describe("cutHunk", () => {
  const rows = parseDiffRows(
    [
      "diff --git a/src/app.ts b/src/app.ts",
      "@@ -1,8 +1,8 @@",
      " export const a = 1;",
      " export const b = 2;",
      "-export const c = 3;",
      "+export const c = 30; // a < b && c",
      " export const d = 4;",
      " export const e = 5;",
      " export const f = 6;",
      "-export const g = 7;",
      " export const h = 8;",
      "+export const i = 9;",
      "",
    ].join("\n"),
  );

  test("prints the lines with the head's numbers and their marks", () => {
    expect(cutHunk(rows, "src/app.ts", "3-4")).toBe(
      [
        '<figure class="hunk" data-path="src/app.ts" data-lines="3-4">',
        "<figcaption><code>src/app.ts</code> lines 3 to 4</figcaption>",
        '<div class="code">',
        '<div class="line del" data-old="3"><i></i><b>-</b><code>export const c = 3;</code></div>',
        '<div class="line add" data-new="3"><i>3</i><b>+</b><code>export const c = 30; // a &lt; b &amp;&amp; c</code></div>',
        '<div class="line" data-new="4"><i>4</i><b> </b><code>export const d = 4;</code></div>',
        "</div>",
        "</figure>",
      ].join("\n"),
    );
  });

  test("shows a removed line at the line that follows it", () => {
    const hunk = cutHunk(rows, "src/app.ts", "7");

    expect(hunk).toContain('data-old="7"><i></i><b>-</b><code>export const g = 7;</code>');
    expect(hunk).toContain("line 7</figcaption>");
  });

  test("refuses a range past the end of the file", () => {
    expect(() => cutHunk(rows, "src/app.ts", "7-40")).toThrow(/has 8 lines/);
  });

  test("refuses a range that did not change, and names the ones that did", () => {
    expect(() => cutHunk(rows, "src/app.ts", "4-6")).toThrow(/changed lines are 3, 7-8/);
  });
});

describe("checkChapters", () => {
  test("names a file in no chapter, one in two and one the diff does not hold", async () => {
    const { repo, dir } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, {
      chapters: [
        { ...one, files: ["src/app.ts", "README.md", "src/gone.ts"] },
        { ...two, files: ["src/app.test.ts", "README.md"] },
      ],
    });

    const result = await checkChapters(dir);

    expect(result.ok).toBe(false);
    const text = messages(result.failures);
    expect(text).toContain("src/new.ts is in no chapter");
    expect(text).toContain("README.md is in chapters 1 and 2");
    expect(text).toContain("chapter 1 lists src/gone.ts");
  });

  test("marks a chapter given a new file stale at every level written", async () => {
    const { repo, dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(repo, "src/late.ts", "export const l = 12;\n");
    commitAll(repo, "one more file");
    await takeSnapshot({ repo, dir, target: [] });
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, {
      chapters: [{ ...one, files: [...(one?.files ?? []), "src/late.ts"] }, two],
    });

    const result = await checkChapters(dir);

    expect(result).toMatchObject({ ok: true, stale: [1] });
    const { chapters } = readState(dir);
    expect(chapters["1"].levels).toEqual({ skim: "stale" });
    expect(chapters["2"].levels).toEqual({ skim: "written" });
  });

  test("passes with each chapter's totals, and records the chapters in the state", async () => {
    const { repo, dir } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    writeChapters(dir);

    const result = await checkChapters(dir);

    expect(result).toMatchObject({
      ok: true,
      chapters: [
        { id: 1, files: 2, added: 4, removed: 2 },
        { id: 2, files: 2, added: 2, removed: 0 },
      ],
    });
    expect(readState(dir).chapters["1"].files).toEqual(["src/app.ts", "src/new.ts"]);
  });

  test("once a level is published, refuses to move a file to another chapter", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, {
      chapters: [
        { ...one, files: ["src/app.ts"] },
        { ...two, files: ["src/app.test.ts", "README.md", "src/new.ts"] },
      ],
    });

    const result = await checkChapters(dir);

    expect(messages(result.failures)).toContain("src/new.ts belongs to chapter 1");
  });
});

describe("checkLevel", () => {
  test("passes a skim that holds every chapter and its counts", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("names a link to an id the page does not hold", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: '<a href="#chapter-9">9</a>' }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "links" }]);
    expect(messages(faults)).toContain("#chapter-9");
  });

  test("names counts that differ from the diff's", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page().replace('data-added="4"', 'data-added="5"'));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "files-accounted", chapter: 1 }]);
    expect(faults[0]?.hint).toContain('data-added="4"');
  });

  test("names a chapter with no section on the page", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page().replace('id="chapter-2"', 'id="tests"'));

    expect(messages(await checkLevel(dir, "skim"))).toContain("no section for chapter 2");
  });

  test("names a cited line the file does not have, and resolves a short name", async () => {
    const { dir } = await setUp();
    const cites = "<p>See src/app.ts:3, new.ts:2 and app.ts:99. Port example.com:8080.</p>";
    write(dir, "skim.wip.html", page({ glance: cites }));

    const faults = await checkLevel(dir, "skim");

    expect(faults.every((fault) => fault.check === "cited-lines")).toBe(true);
    expect(faults.map((fault) => fault.message)).toEqual([
      "app.ts:99 is cited, and src/app.ts has 8 lines at the snapshot's head",
      "example.com:8080 is cited, and the snapshot's head holds no such file",
    ]);
  });

  test("reads a cited path that holds brackets, parentheses and a plus", async () => {
    const { dir } = await setUp();
    const cites =
      "<p>Unchanged: app/(shop)/[id]/+page.ts:2 and app/(shop)/[id]/+page.ts:9 (src/app.ts:3).</p>";
    write(dir, "skim.wip.html", page({ glance: cites }));

    const faults = await checkLevel(dir, "skim");

    expect(faults.map((fault) => fault.message)).toEqual([
      "app/(shop)/[id]/+page.ts:9 is cited, and app/(shop)/[id]/+page.ts has 2 lines at the snapshot's head",
    ]);
  });

  test("leaves made-up example data alone", async () => {
    const { dir } = await setUp();
    const example = "<p data-example>Served at example.com:8080.</p>";
    write(dir, "skim.wip.html", page({ glance: example }));

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("passes a hunk as the hunk command printed it, with a note on one of its lines", async () => {
    const { dir } = await setUp();
    const hunk = await hunkOf(dir, "src/app.ts", "3-4");
    const noted = hunk.replace(
      "</figure>",
      '<ol class="notes"><li data-line="3">Why 30?</li></ol></figure>',
    );
    write(dir, "tour.wip.html", page({ ...TOUR, one: `<div data-level="tour">${noted}</div>` }));

    expect(await checkLevel(dir, "tour")).toEqual([]);
  });

  test("names a hunk whose lines were edited, and a note on a line it does not show", async () => {
    const { dir } = await setUp();
    const edited = (await hunkOf(dir, "src/app.ts", "3-4")).replace("c = 30;", "c = 31;");
    const noted = (await hunkOf(dir, "src/app.ts", "7-8")).replace(
      "</figure>",
      '<ol class="notes"><li data-line="3">Why?</li></ol></figure>',
    );
    const one = `<div data-level="tour">${edited}${noted}</div>`;
    write(dir, "tour.wip.html", page({ ...TOUR, one }));

    const faults = await checkLevel(dir, "tour");

    expect(faults.map((fault) => [fault.check, fault.chapter])).toEqual([
      ["cited-lines", 1],
      ["cited-lines", 1],
    ]);
    expect(messages(faults)).toContain("differs from the snapshot");
    expect(messages(faults)).toContain("a note is pinned to line 3");
  });

  test("names code written outside a hunk", async () => {
    const { dir } = await setUp();
    const stray = '<div class="code"><div class="line">x</div></div>';
    write(dir, "skim.wip.html", page({ glance: stray }));

    expect(messages(await checkLevel(dir, "skim"))).toContain("outside a hunk");
  });

  test("names a chapter the tour leaves out, unless the run asked for other chapters", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page({ ...TOUR, two: "" }));

    const all = await checkLevel(dir, "tour");
    const onlyOne = await checkLevel(dir, "tour", { chapters: [1] });

    expect(all).toMatchObject([{ check: "levels-complete", chapter: 2 }]);
    expect(onlyOne).toEqual([]);
  });

  test("asks for no page-wide section when the run wrote some chapters only", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page({ one: TOUR.one }));

    expect(await checkLevel(dir, "tour", { chapters: [1] })).toEqual([]);
  });

  test("names a level with no section of its own", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page({ ...TOUR, more: "" }));

    expect(messages(await checkLevel(dir, "tour"))).toContain("no tour section");
  });

  test("judges one chapter's block alone for the subagent that writes it", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts. See app.ts:99.</p>");

    const faults = await checkLevel(dir, "deep-dive", { block: 1 });

    expect(faults).toMatchObject([{ check: "cited-lines", chapter: 1 }]);
  });

  test("does not take a longer file name for the file", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.tsx, lib/src/app.ts and src/new.ts.</p>");

    const faults = await checkLevel(dir, "deep-dive", { block: 1 });

    expect(messages(faults)).toContain("never names src/app.ts");
    expect(messages(faults)).not.toContain("src/new.ts");
  });

  test("refuses to judge a block before the working copy exists", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts.</p>");

    const checked = checkLevel(dir, "deep-dive", { block: 1 });

    await expect(checked).rejects.toThrow(/make the working copy/);
  });

  test("names a file its chapter's deep-dive never lists", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.ts only.</p>");

    const faults = await checkLevel(dir, "deep-dive", { block: 1 });

    expect(messages(faults)).toContain("never names src/new.ts");
  });
});

const hunkOf = async (dir: string, file: string, range: string): Promise<string> => {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void lines.push(text));
  const code = await main(
    ["hunk", file, range, "--name", "demo"],
    dirname(dirname(dirname(dirname(dir)))),
  );
  log.mockRestore();
  expect(code).toBe(0);
  return lines.join("\n");
};

describe("publishLevel", () => {
  test("swaps the working copy in and writes the page with the kit inlined", async () => {
    const { dir, head } = await setUp();
    write(dir, "skim.wip.html", page());

    const result = await publishLevel(dir, "skim");

    expect(result).toMatchObject({ ok: true, published: "skim", levels: ["skim"] });
    expect(existsSync(join(dir, "skim.wip.html"))).toBe(false);
    expect(read(dir, "skim.html")).toBe(page());
    const shown = read(dirname(dir), "explanation.html");
    expect(shown).toContain("<style>");
    expect(shown).toContain("--accent:");
    expect(shown).toContain("<script>");
    expect(readState(dir)).toMatchObject({ levels: ["skim"], published: { head } });
    expect(readState(dir).chapters["2"].levels).toEqual({ skim: "written" });
  });

  test("publishes nothing while a check fails", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: '<a href="#nowhere">x</a>' }));

    const result = await publishLevel(dir, "skim");

    expect(result.ok).toBe(false);
    expect(existsSync(join(dir, "skim.wip.html"))).toBe(true);
    expect(existsSync(join(dirname(dir), "explanation.html"))).toBe(false);
  });

  test("rewrites the lower level from the higher one, without the deeper sections", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(dir, "tour.wip.html", page({ ...TOUR, glance: "<p>Corrected.</p>" }));

    await publishLevel(dir, "tour");

    const skim = read(dir, "skim.html");
    expect(skim).toContain("Corrected.");
    expect(skim).not.toContain('data-level="tour"');
    expect(read(dir, "tour.html")).toContain('id="how-it-works"');
    expect(readState(dir).levels).toEqual(["skim", "tour"]);
  });

  test("puts each chapter's block into its chapter at the deep-dive", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts.</p>");
    write(dir, "chapters/2.html", "<p>src/app.test.ts and README.md.</p>");

    const result = await publishLevel(dir, "deep-dive");

    expect(result).toMatchObject({ ok: true, levels: ["skim", "tour", "deep-dive"] });
    const deep = read(dir, "deep-dive.html");
    expect(deep).toContain('data-block="1">\n<p>src/app.ts and src/new.ts.</p>');
    expect(read(dir, "tour.html")).not.toContain("data-block");
    expect(readState(dir).chapters["1"].levels).toEqual({
      skim: "written",
      tour: "written",
      "deep-dive": "written",
    });
  });

  test("a lower level asked for on a deeper page is published as the deeper page", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page(TOUR));
    await publishLevel(dir, "tour");
    write(dir, "skim.wip.html", page({ ...TOUR, glance: "<p>Changed since.</p>" }));

    const result = await publishLevel(dir, "skim");

    expect(result).toMatchObject({ ok: true, published: "tour" });
    expect(read(dir, "tour.html")).toContain("Changed since.");
    expect(read(dir, "skim.html")).toContain("Changed since.");
  });

  test("after a new head, a level above the one published stays stale and says so on the page", async () => {
    const { repo, dir } = await setUp();
    write(dir, "tour.wip.html", page(TOUR));
    await publishLevel(dir, "tour");
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const again = page(TOUR)
      .replace(counts(4, 6, 2), counts(4, 7, 2))
      .replace(counts(2, 2, 0), counts(2, 3, 0));
    write(dir, "skim.wip.html", again);

    await publishLevel(dir, "skim");

    expect(readState(dir).chapters["2"].levels).toEqual({ skim: "written", tour: "stale" });
    expect(read(dir, "tour.html")).toContain('id="chapter-2" data-stale="tour"');
  });
});

describe("the stage's verifiers", () => {
  const input = (dir: string, nodeInput: JsonValue = null): VerifierInput => ({
    run: "demo",
    nodeRunId: "nr-1",
    output: null,
    artifacts: [
      { type: "explanation", name: "explanation", path: join(dirname(dir), "explanation.html") },
    ],
    args: null,
    nodeInput,
  });

  const published = async () => {
    const made = await setUp();
    write(made.dir, "skim.wip.html", page());
    await publishLevel(made.dir, "skim");
    return made;
  };

  test("all four pass a published page", async () => {
    const { dir } = await published();
    const asked = input(dir, { levels: ["skim"] });

    const results = await Promise.all(
      [checkFilesAccounted, checkCitedLines, checkLevelsComplete, checkLinks].map((check) =>
        check(asked),
      ),
    );

    expect(results).toEqual(results.map(() => ({ pass: true, findings: [] })));
  });

  test("levels-complete names a level that was asked for and is not published", async () => {
    const { dir } = await published();

    const result = await checkLevelsComplete(input(dir));

    expect(result.pass).toBe(false);
    expect(messages(result.findings)).toContain("deep-dive was asked for");
  });

  test("levels-complete names a working copy left behind and a stale chapter", async () => {
    const { repo, dir } = await published();
    write(dir, "tour.wip.html", page(TOUR));
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    const result = await checkLevelsComplete(input(dir, { levels: ["skim"] }));

    expect(messages(result.findings)).toContain("tour.wip.html is left");
    expect(messages(result.findings)).toContain("chapter 2 is stale at the skim");
  });

  test("files-accounted names the page's counts once the diff has moved", async () => {
    const { repo, dir } = await published();
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    const result = await checkFilesAccounted(input(dir, { levels: ["skim"] }));

    expect(result.pass).toBe(false);
    expect(result.findings.length).toBe(2);
  });

  test("levels-complete lets a chapter stay stale at a level the run did not ask for", async () => {
    const { repo, dir } = await setUp();
    write(dir, "tour.wip.html", page(TOUR));
    await publishLevel(dir, "tour");
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const again = page(TOUR)
      .replace(counts(4, 6, 2), counts(4, 7, 2))
      .replace(counts(2, 2, 0), counts(2, 3, 0));
    write(dir, "skim.wip.html", again);
    await publishLevel(dir, "skim");

    const skim = await checkLevelsComplete(input(dir, { levels: ["skim"] }));
    const tour = await checkLevelsComplete(input(dir, { levels: ["skim", "tour"] }));

    expect(skim).toEqual({ pass: true, findings: [] });
    expect(messages(tour.findings)).toContain("chapter 2 is stale at the tour");
  });

  test("publishing some chapters' tour leaves the others unwritten", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(dir, "tour.wip.html", page({ two: TOUR.two }));

    const result = await publishLevel(dir, "tour", [2]);

    expect(result).toMatchObject({ ok: true, levels: ["skim", "tour"] });
    expect(readState(dir).chapters["1"].levels).toEqual({ skim: "written" });
    expect(readState(dir).chapters["2"].levels).toEqual({ skim: "written", tour: "written" });
    const asked = input(dir, { levels: ["skim", "tour"], chapters: [2] });
    expect(await checkLevelsComplete(asked)).toEqual({ pass: true, findings: [] });
  });

  test("a verifier fails when the page was not passed", async () => {
    const result = await checkLinks({ ...input("/nowhere/explanation"), artifacts: [] });

    expect(result.pass).toBe(false);
    expect(messages(result.findings)).toContain("--artifact");
  });
});

describe("the output schema", () => {
  test("accepts the reply the skill states", () => {
    const sha = "a".repeat(40);
    const output = {
      page: ".yok/demo/artifacts/explanation.html",
      levels: ["skim"],
      snapshot: { base: sha, head: sha, files: 4 },
      stale: [],
      omissions: ["No review of this branch was found."],
    };

    expect(ExplainOutputSchema.safeParse(output).success).toBe(true);
    expect(ExplainOutputSchema.safeParse({ ...output, levels: ["review"] }).success).toBe(false);
  });
});

describe("main", () => {
  afterEach(() => {
    spyOn(sdkInternal, "processEnv").mockRestore();
  });

  test("outside a run, writes under the name given and fails without one", async () => {
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, YOK_RUN_ID: "" });
    const { repo, dir, head } = makeRepo();
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});

    const named = await main(["snapshot", "main", "feature", "--name", "demo"], repo);
    const unnamed = await main(["snapshot", "main", "feature"], repo);

    log.mockRestore();
    error.mockRestore();
    expect(named).toBe(0);
    expect(unnamed).toBe(1);
    expect(readState(dir).head).toBe(head);
  });
});

test("the stylesheet opens with a copy of yok's tokens", () => {
  const tokens = readFileSync(
    join(import.meta.dir, "../../../packages/core/src/tokens.css"),
    "utf8",
  );
  const kit = readFileSync(join(import.meta.dir, "../references/page-kit.css"), "utf8");

  expect(kit.startsWith(tokens)).toBe(true);
});

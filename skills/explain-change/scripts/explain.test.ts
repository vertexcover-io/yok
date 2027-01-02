import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { JsonValue, VerifierInput } from "@yok/sdk";
import * as sdk from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import {
  addPicture,
  checkChapters,
  checkCitedLines,
  checkFilesAccounted,
  checkLevel,
  checkLevelsComplete,
  checkLinks,
  classifyFile,
  countMoved,
  cutHunk,
  ExplainOutputSchema,
  findMovedHead,
  listCites,
  listTypedCode,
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

// The same, after one more commit on feature that adds FILES, each put in chapter 2.
const setUpWith = async (files: Readonly<Record<string, string>>) => {
  const made = makeRepo();
  for (const [path, text] of Object.entries(files)) write(made.repo, path, text);
  commitAll(made.repo, "more files");
  await takeSnapshot({ repo: made.repo, dir: made.dir, target: ["main", "feature"] });
  const [one, two] = CHAPTERS.chapters;
  writeChapters(made.dir, {
    chapters: [one, { ...two, files: [...(two?.files ?? []), ...Object.keys(files)] }],
  });
  await checkChapters(made.dir);
  return made;
};

const counts = (files: number, added: number, removed: number): string =>
  `<span class="counts" data-files="${files}" data-added="${added}" data-removed="${removed}"></span>`;

type Parts = Readonly<{
  glance?: string;
  one?: string;
  two?: string;
  // the tour's section, which stands before the chapters
  how?: string;
  more?: string;
}>;

const listFiles = (paths: readonly string[]): string =>
  `<ul class="files">${paths.map((path) => `<li><code>${path}</code></li>`).join("")}</ul>`;

const ROW_ONE = listFiles(["src/app.ts", "src/new.ts"]);

// A page in the page-kit order, each chapter's row listing its files.
const page = ({
  glance = "",
  one = "",
  two = "",
  how = "",
  more = "",
}: Parts = {}): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Constants explained</title></head>
<body><main>
<section id="problem" data-level="skim"><h2>The problem</h2><p>Why.</p>${counts(4, 6, 2)}<a href="#chapter-1">1</a>${glance}</section>${how}
<section id="chapters"><h2>Chapters</h2>
<section class="chapter" id="chapter-1" data-effort="read with care"><h3>Constants</h3>${counts(2, 4, 2)}${ROW_ONE}${one}</section>
<section class="chapter" id="chapter-2" data-effort="skim"><h3>Tests and docs</h3>${counts(2, 2, 0)}${listFiles(["src/app.test.ts", "README.md"])}${two}</section>
</section>${more}
</main></body></html>
`;

// The page once chapter 2 also holds the file PATH, which adds ADDED lines.
const recount = (html: string, path: string, added: number): string =>
  html
    .replace(counts(4, 6, 2), counts(5, 6 + added, 2))
    .replace(counts(2, 2, 0), counts(3, 2 + added, 0))
    .replace(
      "<li><code>README.md</code></li>",
      `<li><code>README.md</code></li><li><code>${path}</code></li>`,
    );

const TOUR = {
  one: '<div data-level="tour"><p>What changed.</p></div>',
  two: '<div data-level="tour"><p>What changed.</p></div>',
  how: '<section id="how-it-works" data-level="tour"><h2>How it works</h2><p>Walk.</p></section>',
};
const DEEP = {
  ...TOUR,
  more: '<section id="check-yourself" data-level="deep-dive"><h2>Check yourself</h2></section>',
};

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
    ["packages/server/src/fake-host.ts", "test"],
    ["packages/server/src/test-pages.ts", "test"],
    ["packages/core/src/test-app.ts", "test"],
    ["internal/testdata/run.json", "test"],
    ["pkg/store/store_mock.go", "test"],
    ["packages/core/src/mockup.ts", "product"],
    ["scripts/test-timings.json", "generated"],
    ["packages/cli/src/sdk-types.json", "generated"],
    ["api/client.generated.ts", "generated"],
    ["proto/run.pb.go", "generated"],
    ["skills/explain-change/SKILL.md", "product"],
    ["skills/explain-change/references/tour.md", "product"],
    ["skills/explain-change/README.md", "docs"],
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

  test("reads a base named by branch from origin, ahead of a stale local branch", async () => {
    const { repo, dir, head } = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "explain-origin-"));
    git(origin, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "checkout", "-q", "main");
    const stale = git(repo, "rev-parse", "HEAD");
    write(repo, "other.ts", "export const z = 0;\n");
    const newer = commitAll(repo, "main moves on");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "reset", "-q", "--hard", stale);
    git(repo, "checkout", "-q", "feature");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "origin/main");

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    expect(report).toMatchObject({ base: newer, files: 4 });
    expect(report.head).not.toBe(head);
  });

  test.each([
    [
      "no target where no default branch is found",
      (repo: string) => {
        git(repo, "branch", "-q", "-m", "main", "trunk");
        return [];
      },
      /default branch/,
    ],
    ["a head the base already holds", () => ["feature", "main"], /holds nothing/],
    [
      "a head whose files equal the base's",
      (repo: string) => {
        git(repo, "checkout", "-q", "-b", "same", "main");
        git(
          repo,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "empty",
        );
        return ["main", "same"];
      },
      /nothing differs/,
    ],
  ])("refuses %s", async (_, prepare, refusal) => {
    const { repo, dir } = makeRepo();
    const target = prepare(repo);

    const taken = takeSnapshot({ repo, dir, target });

    await expect(taken).rejects.toThrow(refusal);
    expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
  });

  test("on a new head before any page is published, names no head the reader last saw", async () => {
    const { repo, dir } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    expect(report).not.toHaveProperty("since");
    expect(report.changed).toEqual(["README.md"]);
  });

  test("when the base branch moves and is merged in, lists none of its files as changed", async () => {
    const { repo, dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    const firstHead = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    write(repo, "other.ts", "export const z = 0;\n");
    const newBase = commitAll(repo, "main moves on");
    git(repo, "checkout", "-q", "feature");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "main");

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    expect(report).toMatchObject({
      base: newBase,
      files: 4,
      since: firstHead,
      changed: [],
      stale: [],
    });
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

  test("says which stale chapters only had their lines shifted by the base", async () => {
    const { repo, dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    git(repo, "checkout", "-q", "main");
    write(repo, "src/app.ts", `// constants\n${APP}`);
    commitAll(repo, "main moves on");
    git(repo, "checkout", "-q", "feature");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "main");
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");

    const report = await takeSnapshot({ repo, dir, target: ["main", "feature"] });

    expect(report).toMatchObject({
      changed: ["README.md", "src/app.ts"],
      shifted: ["src/app.ts"],
      stale: [1, 2],
      shiftedOnly: [1],
    });
  });
});

describe("countMoved", () => {
  const LIST = ["- one item of the list", "-- a second, with two dashes", "++counter;"];
  // main holds all.md; feature deletes it and carries its list to part.md, among eight new lines.
  const setUpSplit = async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "explain-")));
    git(repo, "init", "-q", "-b", "main");
    write(repo, "docs/all.md", `${LIST.join("\n")}\n\nlast line\n`);
    write(repo, ".gitignore", ".yok/\n");
    commitAll(repo, "base");
    git(repo, "checkout", "-q", "-b", "feature");
    git(repo, "rm", "-q", "docs/all.md");
    const fresh = Array.from({ length: 8 }, (_, index) => `new line ${index}`);
    write(repo, "docs/part.md", `  ${LIST.join("\n")}\n\n${fresh.join("\n")}\n`);
    commitAll(repo, "feature");
    const dir = join(repo, ".yok", "demo", "artifacts", "explanation");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    return dir;
  };

  test("counts the added lines that the change removed elsewhere, a deleted file's included", async () => {
    const dir = await setUpSplit();

    const counted = await countMoved(dir, ["docs/all.md", "docs/part.md"]);

    expect(counted).toEqual({
      files: 2,
      added: 12,
      removed: 5,
      moved: 3,
      rest: 9,
      into: [{ path: "docs/part.md", added: 12, moved: 3 }],
    });
    expect(await countMoved(dir, ["docs"])).toEqual(counted);
    expect(await countMoved(dir, [])).toEqual(counted);
  });

  test("refuses a path the snapshot does not change, such as a pattern", async () => {
    const dir = await setUpSplit();

    await expect(countMoved(dir, ["docs/a*.md"])).rejects.toThrow(/docs\/a\*\.md/);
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

  test("puts the notes given into the figure, each pinned to its line", () => {
    const hunk = cutHunk(rows, "src/app.ts", "3-4", ["3=Why <code>30</code>?", "-3=Was 3."]);

    expect(hunk).toEndWith(
      [
        "</div>",
        '<ol class="notes">',
        '<li data-line="3">Why <code>30</code>?</li>',
        '<li data-line="-3">Was 3.</li>',
        "</ol>",
        "</figure>",
      ].join("\n"),
    );
  });

  test.each([
    ["7=Gone.", /shows no line 7/],
    ["three", /LINE=TEXT/],
  ])("refuses the note %s", (note, refusal) => {
    expect(() => cutHunk(rows, "src/app.ts", "3-4", [note])).toThrow(refusal);
  });

  test("refuses a range past the end of the file", () => {
    expect(() => cutHunk(rows, "src/app.ts", "7-40")).toThrow(/has 8 lines/);
  });

  test.each(["0", "5-3", "abc", "3-"])("refuses %s as a range", (range) => {
    expect(() => cutHunk(rows, "src/app.ts", range)).toThrow(/no line range/);
  });

  test("refuses a range that did not change, and names the ones that did", () => {
    expect(() => cutHunk(rows, "src/app.ts", "4-6")).toThrow(/changed lines are 3, 7-8/);
  });
});

describe("parseDiffRows", () => {
  test("drops the carriage return of a CRLF line, and no other trailing space", () => {
    const rows = parseDiffRows("@@ -1 +1 @@\n-a = 1;\r\n+a = 2;  \r\n");

    expect(rows.map((row) => row.text)).toEqual(["a = 1;", "a = 2;  "]);
  });
});

describe("a renamed file and a deleted one", () => {
  // main holds old.ts and gone.ts; feature renames old.ts to moved.ts with one line changed, and
  // deletes gone.ts.
  const setUpMoved = async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "explain-")));
    git(repo, "init", "-q", "-b", "main");
    write(repo, "old.ts", APP);
    write(repo, "gone.ts", "export const x = 1;\nexport const y = 2;\n");
    write(repo, ".gitignore", ".yok/\n");
    commitAll(repo, "base");
    git(repo, "checkout", "-q", "-b", "feature");
    git(repo, "mv", "old.ts", "moved.ts");
    write(repo, "moved.ts", APP.replace("c = 3;", "c = 30;"));
    git(repo, "rm", "-q", "gone.ts");
    commitAll(repo, "feature");
    const dir = join(repo, ".yok", "demo", "artifacts", "explanation");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const chapter = { ...CHAPTERS.chapters[0], files: ["moved.ts", "gone.ts"] };
    writeChapters(dir, { chapters: [chapter] });
    await checkChapters(dir);
    return { repo, dir };
  };

  test("the snapshot records where the renamed file came from", async () => {
    const { dir } = await setUpMoved();

    expect(readState(dir).files).toEqual([
      { path: "gone.ts", added: 0, removed: 2, kind: "product" },
      { path: "moved.ts", from: "old.ts", added: 1, removed: 1, kind: "product" },
    ]);
  });

  test("hunk prints their lines, and check reads them and a line cited in the deleted file", async () => {
    const { dir } = await setUpMoved();
    const moved = await hunkOf(dir, "moved.ts", "3");
    const gone = await hunkOf(dir, "gone.ts", "1-2");
    const total = counts(2, 1, 3);
    write(
      dir,
      "tour.wip.html",
      `<!doctype html><html><head><title>Moved</title></head><body>
<section id="problem" data-level="skim">${total}</section>
<section id="how-it-works" data-level="tour"></section>
<section class="chapter" id="chapter-1" data-effort="read with care">${total}
<div data-level="tour">${moved}${gone}<p>See gone.ts:2 and gone.ts:3.</p></div>
</section></body></html>`,
    );

    const faults = await checkLevel(dir, "tour");

    expect(moved).toContain('data-old="3"><i></i><b>-</b><code>export const c = 3;</code>');
    expect(moved).toContain('data-new="3"><i>3</i><b>+</b><code>export const c = 30;</code>');
    expect(gone).toContain('data-old="2"><i></i><b>-</b><code>export const y = 2;</code>');
    expect(faults.map((fault) => fault.message)).toEqual([
      "gone.ts:3 is cited, and gone.ts has 2 lines at the snapshot's head",
    ]);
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

  test.each([
    ["added", [...CHAPTERS.chapters, { ...CHAPTERS.chapters[1], id: 3, files: [] }], "1, 2, 3"],
    [
      "removed",
      [{ ...CHAPTERS.chapters[0], files: CHAPTERS.chapters.flatMap((chapter) => chapter.files) }],
      "1",
    ],
  ])("once a level is published, refuses a chapter %s", async (_, chapters, words) => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    writeChapters(dir, { chapters });

    const result = await checkChapters(dir);

    expect(result.failures.map((fault) => fault.check)).toContain("files-accounted");
    expect(messages(result.failures)).toContain(`chapters.json has ${words}`);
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

  test("counts a file as the kind chapters.json gives it", async () => {
    const { repo, dir } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, { chapters: [{ ...one, kinds: { "src/new.ts": "test" } }, two] });
    const glance = counts(2, 3, 0).replace("<span", '<span data-kind="test"');
    write(dir, "skim.wip.html", page({ glance }));

    const result = await checkChapters(dir);

    expect(result.kinds).toMatchObject({
      product: { files: 1, added: 2, removed: 2 },
      test: { files: 2, added: 3, removed: 0 },
    });
    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("names a kind given to a file its chapter does not hold", async () => {
    const { repo, dir } = makeRepo();
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, { chapters: [one, { ...two, kinds: { "src/new.ts": "test" } }] });

    const result = await checkChapters(dir);

    expect(result.ok).toBe(false);
    expect(messages(result.failures)).toContain("chapter 2 gives a kind to src/new.ts");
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

  test("passes a tour laid out in the page's order, where the tour adds to a skim section", async () => {
    const { dir } = await setUp();
    const ready =
      '<section id="ready" data-level="skim"><h2>Is it ready?</h2><div data-level="tour"><p>Open.</p></div></section>';
    const html = page({ one: TOUR.one, two: TOUR.two, how: ready });
    write(dir, "tour.wip.html", html);

    expect(await checkLevel(dir, "tour")).toEqual([]);
  });

  test("names a skim whose sections outside the chapters carry no level", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page().replace(' data-level="skim"', ""));

    expect(messages(await checkLevel(dir, "skim"))).toContain("the page has no skim section");
  });

  test("passes a tour whose step-through holds a stage, views and a screen mock", async () => {
    const { dir } = await setUp();
    const steps = [
      '<div class="stepper" data-example><div class="stage">',
      '<figure><div class="flow"><div class="box" data-box="page">Page</div></div></figure>',
      '<div class="views"><div class="view" data-view="typed"><span class="label">On the screen</span>',
      '<div class="mock"><div class="mock-bar">Code · src/app.ts:99</div>',
      '<div class="mock-body"><p class="lit">use v2</p></div></div></div>',
      '<div class="view" data-view="sent"><pre>{"at":"src/app.ts:99"}</pre></div></div></div>',
      '<ol class="steps"><li data-lit="page" data-view="typed">Sent. <a href="#chapter-1">1</a></li>',
      '<li data-view="sent">Stored.</li></ol></div>',
    ].join("");
    const mock =
      '<div class="mock"><div class="mock-bar">Run</div><div class="mock-body"><p class="new">A button</p></div></div>';
    const how = TOUR.how.replace("<p>Walk.</p>", mock + steps);
    write(dir, "tour.wip.html", page({ ...TOUR, glance: mock, how }));

    expect(await checkLevel(dir, "tour")).toEqual([]);
  });

  test.each([
    [
      "a section for a chapter chapters.json does not hold",
      (html: string) =>
        html.replace(
          "</section>\n</main>",
          '<section class="chapter" id="chapter-9"></section></section>\n</main>',
        ),
      "files-accounted",
      "chapter 9",
    ],
    [
      "a chapter with no counts",
      (html: string) => html.replace(counts(2, 2, 0), ""),
      "files-accounted",
      "chapter 2",
    ],
    [
      "counts of one kind that differ from the diff's",
      (html: string) =>
        html.replace("<p>Why.</p>", counts(2, 1, 0).replace("<span", '<span data-kind="test"')),
      "files-accounted",
      "test",
    ],
    [
      "a page with no head",
      (html: string) => html.replace(/<head>.*<\/head>/, ""),
      "levels-complete",
      "<head>",
    ],
    [
      "a page with no body",
      (html: string) => html.replace("<body>", "").replace("</body>", ""),
      "levels-complete",
      "<body>",
    ],
    [
      "an id used twice",
      (html: string) => html.replace("<p>Why.</p>", '<p id="twice">a</p><p id="twice">b</p>'),
      "links",
      "twice",
    ],
  ])("names %s", async (_, change, check, words) => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", change(page()));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check }]);
    expect(faults[0]?.message).toContain(words);
  });

  test("passes counts of one kind, and reads no citation in a pre", async () => {
    const { dir } = await setUp();
    const glance = `${counts(1, 1, 0).replace("<span", '<span data-kind="test"')}<pre>app.ts:99</pre>`;
    write(dir, "skim.wip.html", page({ glance }));

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("names a short citation that two changed files end in", async () => {
    const { dir } = await setUpWith({ "lib/app.ts": "export const z = 0;\n" });
    write(dir, "skim.wip.html", recount(page({ glance: "<p>See app.ts:1.</p>" }), "lib/app.ts", 1));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "cited-lines" }]);
    expect(faults[0]?.message).toContain("2 changed files");
  });

  test("names a file chapters.json dropped, and publish refuses the page", async () => {
    const { dir } = await setUp();
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, { chapters: [one, { ...two, files: ["src/app.test.ts"] }] });
    write(dir, "skim.wip.html", page().replace(counts(2, 2, 0), counts(1, 1, 0)));

    const faults = await checkLevel(dir, "skim");
    const result = await publishLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "files-accounted" }]);
    expect(faults[0]?.message).toContain("README.md");
    expect(result.ok).toBe(false);
  });

  test("names a published level whose file is gone", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page(TOUR));
    await publishLevel(dir, "tour");
    rmSync(join(dir, "skim.html"));

    const faults = await checkLevel(dir, "tour", { published: true });

    expect(faults).toMatchObject([{ check: "levels-complete" }]);
    expect(faults[0]?.message).toContain("skim");
  });

  test("names a link to an id the page does not hold", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: '<a href="#chapter-9">9</a>' }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "links" }]);
    expect(messages(faults)).toContain("#chapter-9");
  });

  test("names a link whose target cannot be decoded", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: '<a href="#100%">x</a>' }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "links" }]);
    expect(messages(faults)).toContain("#100%");
  });

  test.each([
    ["a script element", "<script>alert(1)</script>"],
    ["a frame", '<iframe src="x.html"></iframe>'],
    ["a link element", '<link rel="stylesheet" href="x.css">'],
    ["an event attribute", '<p onclick="go()">t</p>'],
    ["a javascript link", '<a href=" JavaScript:alert(1)">t</a>'],
    ["a javascript link written with an entity", '<a href="javascript&#58;alert(1)">t</a>'],
    ["a javascript link inside a drawing", '<svg><a xlink:href="javascript:alert(1)">t</a></svg>'],
    ["an image from the network", '<img src="https://example.com/a.png" alt="">'],
    ["an image from the network with no scheme", '<img src="//example.com/a.png" alt="">'],
    ["a drawing's image from the network", '<svg><image href="https://example.com/a.png"/></svg>'],
    ["a drawing's use of another file", '<svg><use href="https://example.com/a.svg#x"/></svg>'],
    ["a drawing's use of a file beside the page", '<svg><use xlink:href="icons.svg#x"/></svg>'],
    ["a style element", "<style>@import url(https://example.com/a.css);</style>"],
    ["a style attribute that loads", '<p style="background: url(https://example.com/a.png)">t</p>'],
    [
      "a style attribute that loads an image set",
      "<p style=\"background: image-set('a.png' 1x)\">t</p>",
    ],
    ["a style attribute that imports", "<p style=\"@import 'https://example.com/a.css'\">t</p>"],
    ["a style attribute with an escape", '<p style="background: u\\72l(a.png)">t</p>'],
    ["a fill from the network", '<svg><rect fill="url(https://example.com/a.svg#x)"/></svg>'],
    [
      "a fill hidden behind an entity",
      '<svg><rect fill="u&#114;l(https://example.com/a.svg#x)"/></svg>',
    ],
    ["a refresh", '<meta http-equiv="refresh" content="0;url=https://example.com">'],
    ["a form", '<form action="https://example.com"><input name="q"></form>'],
    ["a button that posts", '<button formaction="https://example.com">t</button>'],
    ["a link that pings", '<a href="#chapter-1" ping="https://example.com">t</a>'],
    ["an image on the viewer's own origin", '<img src="/api/runs" alt="">'],
    ["an image beside the page", '<img src="shot.png" alt="">'],
    [
      "a set of images",
      '<img srcset="data:image/png;base64,AAAA 1x, https://example.com/a.png 2x" alt="">',
    ],
    ["a background attribute", '<table background="https://example.com/a.png"></table>'],
    ["a link to a file beside the page", '<a href="other.html">t</a>'],
    ["a link to a path on the viewer's own origin", '<a href="/api/runs">t</a>'],
    [
      "a drawing that sets an attribute",
      '<svg><a href="#chapter-1"><set attributeName="href" to="javascript:alert(1)"/>t</a></svg>',
    ],
  ])("names %s as markup that can run code or load a file", async (_, markup) => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: markup }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "links" }]);
  });

  test.each([
    [
      "a drawing whose arrows end on a marker it defines",
      '<svg viewBox="0 0 460 200"><defs><marker id="tip"><path d="M0 0L6 3L0 6z"/></marker></defs><g class="box" data-box="a"><rect width="4" height="4" fill="var(--accent-soft)"/><text>A</text></g><path class="arrow" d="M0 0L9 9" marker-end="url(#tip)"/><use href="#tip"/></svg>',
    ],
    ["a style attribute for a size", '<p style="width: 10px; flex-grow: 3">t</p>'],
    [
      "a web link a reader clicks",
      '<a href="https://example.com/pull/7?a=1&amp;b=2">The pull request</a>',
    ],
    ["a mail link", '<a href="mailto:dev@example.com">Write</a>'],
    ["a link inside the page", '<a href="#chapter-2">Chapter 2</a>'],
    ["an image held in the page", '<img src="data:image/png;base64,AAAA" alt="a &rarr; b">'],
    [
      "a label with an entity",
      '<span data-label="tests &amp; docs: 3" title="a &ndash; b">t</span>',
    ],
  ])("passes %s", async (_, markup) => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: markup }));

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("names counts that differ from the diff's", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page().replace('data-added="4"', 'data-added="5"'));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "files-accounted", chapter: 1 }]);
    expect(faults[0]?.hint).toContain('data-added="4"');
  });

  const FILE_LIST =
    '<ul class="files"><li><code>src/app.ts</code> <span class="delta">+2 −2</span> one constant changed</li><li><code>new.ts</code> <span class="delta">DELTA</span> <code>j</code> and <code>k</code></li></ul>';

  test("passes a file list whose deltas are the snapshot's", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ one: FILE_LIST.replace("DELTA", "+2 -0") }));

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test("names a file's delta that differs from the snapshot's, and one on no changed file", async () => {
    const { dir } = await setUp();
    const stray =
      '<ul class="files"><li><code>src/gone.ts</code> <span class="delta">+1 −0</span></li></ul>';
    write(dir, "skim.wip.html", page({ one: FILE_LIST.replace("DELTA", "+3 −0") + stray }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([
      { check: "files-accounted", chapter: 1 },
      { check: "files-accounted", chapter: 1 },
    ]);
    expect(faults[0]?.message).toBe(
      "the delta of src/new.ts is +3 −0, and the snapshot's is +2 −0",
    );
    expect(faults[1]?.message).toContain("src/gone.ts");
  });

  const sizeBar = (read: number, label = `read: ${read}`): string =>
    `<div class="bar labelled"><span style="flex-grow: ${read}" data-label="${label}"></span><span style="flex-grow: 2" data-label="tests and docs: 2"></span></div>`;

  test("passes a size bar whose parts add up to the lines the change adds", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: sizeBar(4) }));

    expect(await checkLevel(dir, "skim")).toEqual([]);
  });

  test.each([
    ["whose parts add up to another number", sizeBar(5), "add up to 7, and the change adds 6"],
    [
      "with a part drawn at another size than its label says",
      sizeBar(4, "read: 1,400"),
      "read: 1,400",
    ],
  ])("names a size bar %s", async (_, bar, words) => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page({ glance: bar }));

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([{ check: "files-accounted" }]);
    expect(faults[0]?.message).toContain(words);
  });

  test("names a step whose view or lit box its step-through does not hold", async () => {
    const { dir } = await setUp();
    const steps = [
      '<div class="stepper"><figure><div class="flow"><div class="box" data-box="page">Page</div></div></figure>',
      '<div class="views"><div class="view" data-view="typed">Typed.</div></div>',
      '<ol class="steps"><li data-lit="page" data-view="typed">Sent.</li>',
      '<li data-lit="page inbox" data-view="sent">Stored.</li></ol></div>',
    ].join("");
    write(dir, "tour.wip.html", page({ ...TOUR, how: TOUR.how.replace("<p>Walk.</p>", steps) }));

    const faults = await checkLevel(dir, "tour");

    expect(faults.map((fault) => [fault.check, fault.message])).toEqual([
      ["links", "a step shows the view sent, and its step-through holds no view of that name"],
      ["links", "a step lights inbox, and its step-through holds no data-box of that name"],
    ]);
  });

  test("names a link in a lower level's own file to something only a deeper level holds", async () => {
    const { dir } = await setUp();
    const link = '<a href="#how-it-works">How it works</a>';
    write(dir, "tour.wip.html", page({ ...TOUR, glance: link }));

    const faults = await checkLevel(dir, "tour");
    write(
      dir,
      "tour.wip.html",
      page({ ...TOUR, glance: `<span data-level="tour">${link}</span>` }),
    );
    const result = await publishLevel(dir, "tour");

    expect(faults).toMatchObject([{ check: "links" }]);
    expect(faults[0]?.message).toBe(
      "the skim's own file links to #how-it-works, which only a deeper level holds",
    );
    expect(result.ok).toBe(true);
    expect(read(dir, "skim.html")).not.toContain("#how-it-works");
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

  test("reads a short name inside an element that names its file, though two files end in it", async () => {
    const { dir } = await setUpWith({ "lib/app.ts": "export const z = 0;\n" });
    const cites =
      '<p data-path="lib/app.ts">See app.ts:1.</p><p data-path="src/app.ts">And pp.ts:3.</p>';
    write(dir, "skim.wip.html", recount(page({ glance: cites }), "lib/app.ts", 1));

    const faults = await checkLevel(dir, "skim");

    expect(faults.map((fault) => fault.message)).toEqual([
      "pp.ts:3 is cited, and the snapshot's head holds no such file",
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

  test("passes a hunk of a file whose name holds an ampersand", async () => {
    const { dir } = await setUpWith({ "src/a&b.ts": "export const z = 0;\n" });
    const two = `<div data-level="tour">${await hunkOf(dir, "src/a&b.ts", "1")}</div>`;
    write(dir, "tour.wip.html", recount(page({ ...TOUR, two }), "src/a&amp;b.ts", 1));

    expect(await checkLevel(dir, "tour")).toEqual([]);
  });

  test("reads a file once, however many hunks and citations name it", async () => {
    const { dir } = await setUp();
    const hunks = `${await hunkOf(dir, "src/app.ts", "3-4")}${await hunkOf(dir, "src/app.ts", "7-8")}`;
    const one = `<div data-level="tour">${hunks}<p>src/app.ts:1, src/app.ts:2 and app.ts:3.</p></div>`;
    write(dir, "tour.wip.html", page({ ...TOUR, one }));
    const spawned = spyOn(sdk, "spawn");

    const faults = await checkLevel(dir, "tour");

    const commands = spawned.mock.calls.map(([, args]) => args[0]);
    spawned.mockRestore();
    expect(faults).toEqual([]);
    expect(commands.filter((command) => command === "diff")).toHaveLength(1);
    expect(commands.filter((command) => command === "show")).toHaveLength(1);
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
    write(dir, "tour.wip.html", page({ ...TOUR, how: "" }));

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
    write(dir, "deep-dive.wip.html", page(DEEP).replace(ROW_ONE, ""));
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

  test("names a file its chapter never lists, and says where the list goes", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP).replace(ROW_ONE, ""));
    write(dir, "chapters/1.html", "<p>src/app.ts only.</p>");

    const faults = await checkLevel(dir, "deep-dive", { block: 1 });

    expect(faults).toMatchObject([
      { message: "chapter 1 never names src/new.ts", hint: expect.stringContaining("row") },
    ]);
  });

  test("a file listed in the chapter's row need not be named again in its deep-dive", async () => {
    const { dir } = await setUp();
    const one = `${FILE_LIST.replace("DELTA", "+2 −0").replace("new.ts", "src/new.ts")}${TOUR.one}`;
    write(dir, "deep-dive.wip.html", page({ ...DEEP, one }));
    write(dir, "chapters/1.html", "<p>The check lines.</p>");

    expect(await checkLevel(dir, "deep-dive", { block: 1 })).toEqual([]);
  });

  test.each([
    [
      "a section out of the page's order",
      (html: string) =>
        html.replace(TOUR.how, "").replace("</section>\n</main>", `</section>${TOUR.how}\n</main>`),
      "levels-complete",
      "how-it-works comes after chapters",
    ],
    [
      "a section that is none of the seven",
      (html: string) => html.replace('id="how-it-works"', 'id="walk"'),
      "levels-complete",
      "the section walk is none of the page's sections",
    ],
    [
      "a heading numbered by hand",
      (html: string) => html.replace("<h2>How it works</h2>", "<h2>3. How it works</h2>"),
      "levels-complete",
      'the heading "3. How it works" is numbered by hand',
    ],
    [
      "a chapter marked with another effort than chapters.json gives it",
      (html: string) => html.replace('data-effort="skim"', 'data-effort="quick read"'),
      "files-accounted",
      "chapter 2 is marked quick read, and chapters.json says skim",
    ],
    [
      "a chapter marked with no effort",
      (html: string) => html.replace(' data-effort="skim"', ""),
      "files-accounted",
      "chapter 2 is marked with no effort, and chapters.json says skim",
    ],
    [
      "a chapter row that leaves out one of its files",
      (html: string) => html.replace("<li><code>src/new.ts</code></li>", ""),
      "files-accounted",
      "chapter 1 never names src/new.ts",
    ],
  ])("names %s", async (_, change, check, message) => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", change(page(TOUR)));

    expect(await checkLevel(dir, "tour")).toMatchObject([{ check, message }]);
  });

  test("names a piece of the chapters' map that stands for no chapter", async () => {
    const { dir } = await setUp();
    const map =
      '<figure class="chapter-map"><div class="flow"><div class="box" data-chapter="2">Tests</div><div class="box" data-chapter="7">Sender</div></div></figure>';
    const html = page().replace("<h2>Chapters</h2>", `<h2>Chapters</h2>${map}`);
    write(dir, "skim.wip.html", html);

    expect(await checkLevel(dir, "skim")).toMatchObject([
      {
        check: "links",
        message:
          "a piece of the chapters' map stands for chapter 7, and chapters.json holds no such chapter",
      },
    ]);
  });

  test("names a hunk the skim shows, since the skim holds no code", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page({ ...TOUR, glance: await hunkOf(dir, "src/app.ts", "3-4") }));

    const faults = await checkLevel(dir, "tour");

    expect(faults).toMatchObject([
      { check: "cited-lines", message: "the skim shows a hunk of src/app.ts 3-4" },
    ]);
  });

  test("reads a citation that follows an element quiet for two reasons", async () => {
    const { dir } = await setUp();
    const glance = "<pre data-example>made up</pre><p>See app.ts:99.</p>";
    write(dir, "skim.wip.html", page({ glance }));

    expect(await checkLevel(dir, "skim")).toMatchObject([{ check: "cited-lines" }]);
  });
});

describe("listTypedCode", () => {
  const TYPED = "<pre>export const j = 10;\nexport const k = 11;</pre>";

  test("names a pre that holds lines the change adds to a product file", async () => {
    const { dir } = await setUp();
    write(dir, "tour.wip.html", page({ ...TOUR, one: `<div data-level="tour">${TYPED}</div>` }));

    const warnings = await listTypedCode(dir, "tour");

    expect(await checkLevel(dir, "tour")).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("2 lines the change adds to or removes from src/new.ts");
  });

  test("leaves a hunk, made-up data, one line and a test's lines alone", async () => {
    const { dir } = await setUp();
    const quiet = [
      await hunkOf(dir, "src/new.ts", "1-2"),
      TYPED.replace("<pre>", "<pre data-example>"),
      "<pre>export const j = 10;</pre>",
      '<pre>test("i", () => {});\nnot in the change at all</pre>',
    ].join("");
    write(dir, "tour.wip.html", page({ ...TOUR, one: `<div data-level="tour">${quiet}</div>` }));

    expect(await listTypedCode(dir, "tour")).toEqual([]);
  });
});

// Runs the command as the agent does, in the folder named demo, and keeps what it printed.
const runMain = async (argv: readonly string[], repo: string) => {
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void lines.push(text));
  const error = spyOn(console, "error").mockImplementation(() => {});
  const code = await main([...argv, "--name", "demo"], repo);
  log.mockRestore();
  error.mockRestore();
  return { code, printed: lines.join("\n") };
};

const hunkOf = async (dir: string, file: string, range: string): Promise<string> => {
  const ran = await runMain(["hunk", file, range], dirname(dirname(dirname(dirname(dir)))));
  expect(ran.code).toBe(0);
  return ran.printed;
};

describe("listCites", () => {
  test("prints each cited line and each note beside the line of code it points at", async () => {
    const { dir } = await setUp();
    const noted = await runMain(
      ["hunk", "src/app.ts", "3-4", "--note=3=Why <code>30</code>?", "--note=-3=Was 3."],
      dirname(dirname(dirname(dirname(dir)))),
    );
    const one = `<div data-level="tour">${noted.printed}<p>The new one is at new.ts:2.</p></div>`;
    write(
      dir,
      "tour.wip.html",
      page({ ...TOUR, one, glance: "<p>See src/app.ts:8 and app.ts:99.</p>" }),
    );

    const listed = await listCites(dir, "tour");

    expect(await checkLevel(dir, "tour")).toMatchObject([{ check: "cited-lines" }]);
    expect(listed.cites).toEqual([
      { at: "src/app.ts:8", code: "export const i = 9;", said: "See src/app.ts:8 and app.ts:99." },
      { at: "app.ts:99", code: null, said: "See src/app.ts:8 and app.ts:99." },
      {
        at: "new.ts:2",
        chapter: 1,
        code: "export const k = 11;",
        said: "The new one is at new.ts:2.",
      },
    ]);
    expect(listed.notes).toEqual([
      {
        at: "src/app.ts:3",
        chapter: 1,
        code: "export const c = 30; // a < b && c",
        note: "Why 30?",
      },
      { at: "src/app.ts:-3", chapter: 1, code: "export const c = 3;", note: "Was 3." },
    ]);
  });

  test("prints the sentence a citation stands in, whatever element holds the citation", async () => {
    const { dir } = await setUp();
    const glance =
      "<ul><li>The guard moved. It now sits at <code>new.ts:2</code>, above the loop. Nothing else changed.</li></ul>";
    write(dir, "skim.wip.html", page({ glance }));

    const listed = await listCites(dir, "skim");

    expect(listed.cites).toEqual([
      {
        at: "new.ts:2",
        code: "export const k = 11;",
        said: "It now sits at new.ts:2, above the loop.",
      },
    ]);
  });

  test("on a finished page, lists what the level named shows and nothing deeper", async () => {
    const { dir } = await setUp();
    const noted = await runMain(
      ["hunk", "src/app.ts", "3-4", "--note=3=Why 30?"],
      dirname(dirname(dirname(dirname(dir)))),
    );
    const one = `<div data-level="tour">${noted.printed}<p>The new one is at new.ts:2.</p></div>`;
    write(dir, "tour.wip.html", page({ ...TOUR, one, glance: "<p>See src/app.ts:8.</p>" }));
    await publishLevel(dir, "tour");

    const skim = await listCites(dir, "skim");
    const tour = await listCites(dir, "tour");

    expect(skim.cites.map((cite) => cite.at)).toEqual(["src/app.ts:8"]);
    expect(skim.notes).toEqual([]);
    expect(tour.cites.map((cite) => cite.at)).toEqual(["src/app.ts:8", "new.ts:2"]);
    expect(tour.notes.map((note) => note.at)).toEqual(["src/app.ts:3"]);
  });

  test("with a block named, lists that chapter's alone", async () => {
    const { dir } = await setUp();
    write(dir, "deep-dive.wip.html", page({ ...DEEP, glance: "<p>See src/app.ts:8.</p>" }));
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts. See new.ts:1.</p>");

    const listed = await listCites(dir, "deep-dive", { block: 1 });

    expect(listed.cites.map((cite) => cite.at)).toEqual(["new.ts:1"]);
  });
});

// A PNG of WIDTH by HEIGHT pixels in one grey, as a screenshot stands in a verification folder.
const makePng = (width: number, height: number): Buffer => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const sizes = Buffer.alloc(8);
    sizes.writeUInt32BE(data.length, 0);
    sizes.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([sizes.subarray(0, 4), body, sizes.subarray(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let row = 0; row < height; row += 1) rows[row * (width + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

describe("addPicture", () => {
  const SHOT = { name: "run-page", alt: "The run page", caption: "QA scenario 2, step 3." };
  const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

  test("stores the picture beside the page and prints a figure that names it", async () => {
    const { repo, dir } = await setUp();
    writeFileSync(join(repo, "shot.png"), makePng(40, 20));

    const figure = await addPicture(dir, { ...SHOT, file: join(repo, "shot.png") });

    const [stored] = readdirSync(join(dir, "pictures"));
    expect(stored).toMatch(/^run-page\.(png|jpg)$/);
    expect(figure).toBe(
      `<figure class="shot">\n<img data-picture="${stored}" alt="The run page">\n<figcaption>QA scenario 2, step 3.</figcaption>\n</figure>`,
    );
  });

  test.skipIf(!hasFfmpeg)("shrinks a wide picture to the width asked for", async () => {
    const { repo, dir } = await setUp();
    writeFileSync(join(repo, "wide.png"), makePng(2400, 1200));

    await addPicture(dir, { ...SHOT, file: join(repo, "wide.png"), maxWidth: 600 });

    const probe = spawnSync("ffmpeg", ["-hide_banner", "-i", join(dir, "pictures/run-page.jpg")]);
    expect(String(probe.stderr)).toContain("600x300");
  });

  test("refuses a video, and a name that is no slug", async () => {
    const { repo, dir } = await setUp();
    writeFileSync(join(repo, "walk.mp4"), "not a picture");
    writeFileSync(join(repo, "shot.png"), makePng(40, 20));

    const video = addPicture(dir, { ...SHOT, file: join(repo, "walk.mp4") });
    const named = addPicture(dir, { ...SHOT, file: join(repo, "shot.png"), name: "../x" });

    await expect(video).rejects.toThrow(/png, jpg, jpeg, webp or gif/);
    await expect(named).rejects.toThrow(/lowercase/);
  });

  test("publish holds the picture in the page a reader opens, and the level's file names it", async () => {
    const { repo, dir } = await setUp();
    writeFileSync(join(repo, "shot.png"), makePng(40, 20));
    const figure = await addPicture(dir, { ...SHOT, file: join(repo, "shot.png") });
    write(dir, "skim.wip.html", page({ glance: figure }));

    const result = await publishLevel(dir, "skim");

    expect(result).toMatchObject({ ok: true });
    expect(read(dirname(dir), "explanation.html")).toMatch(
      /<img data-picture="run-page\.\w+" alt="The run page" src="data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+">/,
    );
    expect(read(dir, "skim.html")).not.toContain("base64");
  });

  test("check names a picture the folder lacks, and pictures past what a page may hold", async () => {
    const { dir } = await setUp();
    const shot = (name: string): string => `<img data-picture="${name}" alt="">`;
    write(dir, "pictures/a.jpg", "x".repeat(1_200_000));
    write(dir, "pictures/b.jpg", "x".repeat(1_200_000));
    write(dir, "skim.wip.html", page({ glance: shot("a.jpg") + shot("b.jpg") + shot("c.jpg") }));

    const faults = await checkLevel(dir, "skim");

    expect(faults.map((fault) => [fault.check, fault.message])).toEqual([
      ["links", "the page shows the picture c.jpg, and explanation/pictures holds no such file"],
      ["links", "the page's pictures take 2400 KB, and a page holds 2000 KB of them"],
    ]);
  });
});

describe("findMovedHead", () => {
  test("says nothing while the branch is at the snapshot's head", async () => {
    const { dir } = await setUp();

    expect(await findMovedHead(dir)).toEqual([]);
  });

  test("names both commits once the branch has a new commit", async () => {
    const { repo, dir, head } = await setUp();
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    const moved = commitAll(repo, "review fixes");
    write(dir, "skim.wip.html", page());

    const warnings = await findMovedHead(dir);
    const checked = await runMain(["check", "skim"], repo);
    const published = await runMain(["publish", "skim"], repo);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(head);
    expect(warnings[0]).toContain(moved);
    expect(warnings[0]).toContain("run snapshot again");
    expect(JSON.parse(checked.printed)).toEqual({ ok: true, failures: [], warnings });
    expect(published.code).toBe(0);
    expect(JSON.parse(published.printed)).toMatchObject({ ok: true, warnings });
  });

  test("reads a pull request's head from the git host", async () => {
    const { repo, dir, head } = makeRepo();
    const origin = mkdtempSync(join(tmpdir(), "explain-origin-"));
    git(origin, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main", "feature");
    const facts = {
      number: 7,
      url: "https://example.com/pull/7",
      state: "open",
      title: "Constants",
      base: "main",
    };
    await takeSnapshot({ repo, dir, target: ["#7"], view: async () => ({ ...facts, head }) });
    const moved = "b".repeat(40);

    const same = await findMovedHead(dir, async () => ({ ...facts, head }));
    const warnings = await findMovedHead(dir, async () => ({ ...facts, head: moved }));

    expect(same).toEqual([]);
    expect(warnings[0]).toContain(`pull request 7 is now at ${moved}`);
  });

  test("warns, and fails nothing, when the current head cannot be read", async () => {
    const { repo, dir } = await setUp();
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-q", "-D", "feature");

    const warnings = await findMovedHead(dir);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not be read");
  });
});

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

  test("refuses a chapter asked for that chapters.json does not hold", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(dir, "tour.wip.html", page());

    const result = publishLevel(dir, "tour", [9]);

    await expect(result).rejects.toThrow(/chapter 9/);
    expect(readState(dir).levels).toEqual(["skim"]);
  });

  test("stopped before the working copy is removed, the state already holds the level", async () => {
    const { dir } = await setUp();
    write(dir, "skim.wip.html", page());
    const remove = spyOn(fsPromises, "rm").mockRejectedValue(new Error("stopped"));

    const result = publishLevel(dir, "skim");

    await expect(result).rejects.toThrow("stopped");
    remove.mockRestore();
    expect(readState(dir).levels).toEqual(["skim"]);
    expect(messages(await checkLevel(dir, "skim", { published: true }))).toContain(
      "skim.wip.html is left",
    );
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

  test("published again after a new head, each chapter keeps one block, the rewritten one new", async () => {
    const { repo, dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts.</p>");
    write(dir, "chapters/2.html", "<p>src/app.test.ts and README.md.</p>");
    await publishLevel(dir, "deep-dive");
    write(repo, "README.md", "# App\n\nText.\nMore.\nAnd more.\n");
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    write(dir, "chapters/2.html", "<p>src/app.test.ts and README.md, read again.</p>");
    const again = read(dir, "deep-dive.html")
      .replace(counts(4, 6, 2), counts(4, 7, 2))
      .replace(counts(2, 2, 0), counts(2, 3, 0));
    write(dir, "deep-dive.wip.html", again);

    const result = await publishLevel(dir, "deep-dive");

    expect(result).toMatchObject({ ok: true, stale: [] });
    const deep = read(dir, "deep-dive.html");
    expect(deep.match(/data-block="\d"/g)).toEqual(['data-block="1"', 'data-block="2"']);
    expect(deep).toContain("README.md, read again.");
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

  test("a stale chapter rewritten at its level loses the mark on the page", async () => {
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
    const marked = read(dir, "tour.html");
    write(dir, "tour.wip.html", marked);

    await publishLevel(dir, "tour");

    expect(marked).toContain("data-stale");
    expect(read(dir, "tour.html")).not.toContain("data-stale");
    expect(readState(dir).chapters["2"].levels).toEqual({ skim: "written", tour: "written" });
  });

  test("after a new head, a stale tour's hunk is judged only when the run owes the tour", async () => {
    const { repo, dir } = await setUp();
    const one = `<div data-level="tour">${await hunkOf(dir, "src/app.ts", "3-4")}</div>`;
    write(dir, "tour.wip.html", page({ ...TOUR, one }));
    await publishLevel(dir, "tour");
    write(repo, "src/app.ts", read(repo, "src/app.ts").replace("c = 30;", "c = 31;"));
    commitAll(repo, "review fixes");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    write(dir, "skim.wip.html", page({ ...TOUR, one }));

    const skim = await publishLevel(dir, "skim");
    write(dir, "tour.wip.html", page({ ...TOUR, one }));
    const tour = await checkLevel(dir, "tour");

    expect(skim).toMatchObject({ ok: true, stale: [1] });
    expect(tour).toMatchObject([{ check: "cited-lines", chapter: 1 }]);
  });

  test("after a new head, the skim's row owes a file its chapter was given", async () => {
    const { repo, dir } = await setUp();
    write(dir, "skim.wip.html", page());
    await publishLevel(dir, "skim");
    write(repo, "src/late.ts", "export const l = 12;\n");
    commitAll(repo, "one more file");
    await takeSnapshot({ repo, dir, target: ["main", "feature"] });
    const [one, two] = CHAPTERS.chapters;
    writeChapters(dir, {
      chapters: [{ ...one, files: [...(one?.files ?? []), "src/late.ts"] }, two],
    });
    await checkChapters(dir);
    const again = page()
      .replace(counts(4, 6, 2), counts(5, 7, 2))
      .replace(counts(2, 4, 2), counts(3, 5, 2));
    write(dir, "skim.wip.html", again);

    const faults = await checkLevel(dir, "skim");

    expect(faults).toMatchObject([
      { check: "files-accounted", chapter: 1, message: "chapter 1 never names src/late.ts" },
    ]);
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
    expect(read(dir, "tour.html")).toContain('id="chapter-2" data-effort="skim" data-stale="tour"');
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

  test("a verifier runs its own check alone, so links reads nothing from git", async () => {
    const { dir } = await setUp();
    const one = `<div data-level="tour">${await hunkOf(dir, "src/app.ts", "3-4")}</div>`;
    write(dir, "tour.wip.html", page({ ...TOUR, one }));
    await publishLevel(dir, "tour");
    const spawned = spyOn(sdk, "spawn");

    const result = await checkLinks(input(dir, { levels: ["skim", "tour"] }));

    const commands = spawned.mock.calls.length;
    spawned.mockRestore();
    expect(result).toEqual({ pass: true, findings: [] });
    expect(commands).toBe(0);
  });

  const VERIFIERS = {
    "files-accounted": checkFilesAccounted,
    "cited-lines": checkCitedLines,
    "levels-complete": checkLevelsComplete,
    links: checkLinks,
  };

  test.each([
    [
      "files-accounted",
      (dir: string) => write(dir, "skim.html", page().replace('data-added="4"', 'data-added="5"')),
    ],
    ["cited-lines", (dir: string) => write(dir, "skim.html", page({ glance: "<p>app.ts:99</p>" }))],
    ["levels-complete", (dir: string) => write(dir, "skim.wip.html", page())],
    [
      "links",
      (dir: string) => write(dir, "skim.html", page({ glance: '<a href="#nowhere">x</a>' })),
    ],
  ] as const)("only %s fails a published page that breaks it", async (broken, breakPage) => {
    const { dir } = await published();
    breakPage(dir);
    const asked = input(dir, { levels: ["skim"] });

    const failed = await Promise.all(
      Object.entries(VERIFIERS).map(async ([id, check]) => ((await check(asked)).pass ? [] : [id])),
    );

    expect(failed.flat()).toEqual([broken]);
  });

  test("a verifier fails when the snapshot file cannot be read", async () => {
    const { dir } = await published();
    write(dir, "snapshot.json", "{");

    const result = await checkLinks(input(dir, { levels: ["skim"] }));

    expect(result.pass).toBe(false);
    expect(result.findings).toHaveLength(1);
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

  const DANGLING = page({ glance: '<a href="#nowhere">x</a>' });

  test.each([
    [["check", "chapters"], {}, 0],
    [["check", "chapters"], { "chapters.json": '{"chapters":[]}' }, 1],
    [["check", "skim"], { "skim.wip.html": page() }, 0],
    [["check", "skim"], { "skim.wip.html": DANGLING }, 1],
    [["check", "tour", "--chapters", "1"], { "tour.wip.html": page({ one: TOUR.one }) }, 0],
    [["check", "tour"], { "tour.wip.html": page({ one: TOUR.one }) }, 1],
    [["check", "tour", "--chapters", "one"], { "tour.wip.html": page(TOUR) }, 1],
    [["check", "everything"], {}, 1],
    [["publish", "skim"], { "skim.wip.html": page() }, 0],
    [["publish", "skim"], { "skim.wip.html": DANGLING }, 1],
    [["publish", "tour", "--chapters", "2"], { "tour.wip.html": page({ two: TOUR.two }) }, 0],
    [["publish"], { "skim.wip.html": page() }, 1],
    [["cites", "skim"], { "skim.wip.html": page() }, 0],
    [["cites"], { "skim.wip.html": page() }, 1],
    [["hunk", "src/app.ts", "3-4", "--note=9=No such line."], {}, 1],
    [["explain"], {}, 1],
  ] as const)("%j exits %d", async (argv, files, exit) => {
    const { repo, dir } = await setUp();
    for (const [name, text] of Object.entries(files)) write(dir, name, text);

    const ran = await runMain(argv, repo);

    const published = argv[0] === "publish" && exit === 0;
    expect(ran.code).toBe(exit);
    expect(existsSync(join(dirname(dir), "explanation.html"))).toBe(published);
    const isWorkingCopy = (name: string): boolean => name.endsWith(".wip.html");
    expect(readdirSync(dir).filter(isWorkingCopy)).toEqual(
      published ? [] : Object.keys(files).filter(isWorkingCopy),
    );
  });

  test("inside a run, writes into the run's folder", async () => {
    const { repo, head } = makeRepo();
    const run = { id: "r-1", cwd: repo, name: "the-run" };
    const picked = spyOn(sdk, "pickRun").mockResolvedValue({ ok: true, value: run });
    const log = spyOn(console, "log").mockImplementation(() => {});

    const code = await main(["snapshot", "main", "feature"], repo);

    picked.mockRestore();
    log.mockRestore();
    expect(code).toBe(0);
    const state = join(repo, ".yok", "the-run", "artifacts", "explanation", "snapshot.json");
    expect(JSON.parse(readFileSync(state, "utf8")).head).toBe(head);
  });

  test.each([
    ["1", 0],
    ["chapter-2", 1],
    ["9", 1],
  ])("check --block %s exits %d", async (block, exit) => {
    const { repo, dir } = await setUp();
    write(dir, "deep-dive.wip.html", page(DEEP));
    write(dir, "chapters/1.html", "<p>src/app.ts and src/new.ts.</p>");

    const ran = await runMain(["check", "deep-dive", "--block", block], repo);

    expect(ran.code).toBe(exit);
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

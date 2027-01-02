import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execWithTimeout, type IStorage } from "@yok/sdk";
import { appendRunEvent, memoryStorage, type StoredDraft } from "@yok/sdk/internal";
import {
  type PlaceDeps,
  type PlacedComment,
  placeComments,
  readHtmlWords,
} from "./comment-places.ts";
import { alphaOrigin, git, gitOrigin, seedPullRequestRun, writeTree } from "./fake-host.ts";
import { followLines, readChanges } from "./follow-lines.ts";
import type { ReadyRun } from "./overview.ts";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -5,0 +6,2 @@ ctx
+one
+two
@@ -10,3 +13 @@ ctx
-x
--- a/not a file name
-z
+y
diff --git a/old name.ts b/new name.ts
similarity index 90%
rename from old name.ts
rename to new name.ts
--- a/old name.ts\t
+++ b/new name.ts\t
@@ -1 +1,2 @@
-a
+b
+c
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
`;

describe("followLines", () => {
  test.each([
    ["lines above every change stay", ["src/a.ts", 1, 5], ["src/a.ts", 1, 5]],
    ["lines under an insert move down", ["src/a.ts", 6, 9], ["src/a.ts", 8, 11]],
    ["lines under a cut move up", ["src/a.ts", 13, 13], ["src/a.ts", 13, 13]],
    ["an edit between the ends leaves them", ["src/a.ts", 9, 13], ["src/a.ts", 11, 13]],
    ["an edited last line", ["src/a.ts", 8, 10], null],
    ["an edited first line", ["src/a.ts", 12, 14], null],
    ["a renamed file is followed", ["old name.ts", 4, 4], ["new name.ts", 5, 5]],
    ["a deleted file", ["gone.ts", 9, 9], null],
    ["a file nobody touched", ["src/z.ts", 3, 4], ["src/z.ts", 3, 4]],
  ] as const)("%s", (_label, [path, startLine, endLine], now) => {
    expect(followLines({ path, startLine, endLine }, readChanges(DIFF))).toEqual(
      now === null ? null : { path: now[0], startLine: now[1], endLine: now[2] },
    );
  });
});

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "yok-places-")));
const gitExec = execWithTimeout(60_000);
const RUN = { runState: "running" } as const;

const openRun = async (storage: IStorage, repositories: Readonly<Record<string, string>>) => {
  const run: ReadyRun["run"] = {
    id: "r-1",
    project: "demo",
    workflow: "w",
    workflowPath: "/w.yaml",
    inputs: {},
    cwd: tempDir(),
    sessions: [],
    name: "r-1",
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const prs = Object.keys(repositories).map(
    (repo) => [repo, `https://github.com/o/${repo}/pull/3`] as const,
  );
  await seedPullRequestRun(storage, run, repositories, prs);
  const page: ReadyRun = { kind: "ready", run, runDir: join(run.cwd, ".yok", "r-1") };
  return page;
};

const place = async (
  storage: IStorage,
  page: ReadyRun,
  deps: Partial<PlaceDeps> = {},
): Promise<readonly PlacedComment[]> =>
  placeComments(
    { storage, gitExec, readWords: async () => null, ...deps },
    page,
    await storage.comments.list("r-1"),
  );

describe("questions on code", () => {
  const setup = async () => {
    const origin = alphaOrigin();
    const storage = memoryStorage();
    const page = await openRun(storage, { alpha: origin.clone });
    const artifactId = (await storage.artifacts.list("r-1"))[0]?.id ?? "";
    const pin = async (head: string) => {
      git(origin.clone, "fetch", "-q", "origin", head);
      const pinned = await appendRunEvent(
        storage,
        { id: "r-1", cwd: page.run.cwd, name: "r-1" },
        {
          type: "artifact.updated",
          source: "viewer",
          payload: { artifactId, metadata: { mergeBase: origin.mainSha, head } },
        },
      );
      if (!pinned.ok) throw new Error(pinned.error);
    };
    const push = async (files: Readonly<Record<string, string | null>>) => {
      git(origin.source, "checkout", "-q", "feat");
      writeTree(origin.source, files);
      git(origin.source, "add", "-A");
      git(origin.source, "commit", "-qm", "more");
      git(origin.source, "push", "-q", origin.bare, "feat");
      await pin(git(origin.source, "rev-parse", "HEAD"));
    };
    const read = (commit: string, path: string) => git(origin.source, "show", `${commit}:${path}`);
    const ask = async (
      text: string,
      path: string,
      lines?: Readonly<{ side: "old" | "new"; startLine: number; endLine: number }>,
      commit = origin.featSha,
    ) => {
      const at = { repo: "alpha", path, commit };
      const shown = lines?.side === "old" ? origin.mainSha : origin.featSha;
      const draft: StoredDraft =
        lines === undefined
          ? { artifactId, audience: "agent", kind: "global", text, anchor: at }
          : {
              artifactId,
              audience: "agent",
              kind: "comment",
              text,
              anchor: {
                ...at,
                ...lines,
                snippet: read(shown, path)
                  .split("\n")
                  .slice(lines.startLine - 1, lines.endLine)
                  .join("\n"),
              },
            };
      await storage.comments.add("r-1", [draft], RUN);
    };
    const standing = async () =>
      Object.fromEntries(
        (await place(storage, page)).map(({ text, outdated, now }) => [
          text,
          outdated ? "outdated" : `${now?.path}:${now?.startLine}-${now?.endLine}`,
        ]),
      );
    await pin(origin.featSha);
    return { origin, ask, push, standing, read };
  };

  test("a question follows its lines past a push that adds lines above it, goes outdated once its last line is edited, and one on a whole file stays while the file is there, in the pull request or not", async () => {
    const { origin, ask, push, standing, read } = await setup();
    await ask("new 18-20", "src/a.ts", { side: "new", startLine: 18, endLine: 20 });
    await ask("new 2-3", "src/a.ts", { side: "new", startLine: 2, endLine: 3 });
    await ask("old 19-20", "src/a.ts", { side: "old", startLine: 19, endLine: 20 });
    await ask("file", "src/a.ts");
    await ask("tool", "lib/tool.rb");
    await ask("readme", "README.md");
    const before = {
      "new 18-20": "src/a.ts:18-20",
      "new 2-3": "src/a.ts:2-3",
      "old 19-20": "src/a.ts:19-20",
      file: "src/a.ts:null-null",
      tool: "lib/tool.rb:null-null",
      readme: "README.md:null-null",
    };
    expect(await standing()).toEqual(before);

    const code = read(origin.featSha, "src/a.ts");
    const pushed = code.replace("export const line5 ", "// why\nexport const line5 ");
    await push({ "src/a.ts": `${pushed}\n` });
    expect(await standing()).toEqual({ ...before, "new 18-20": "src/a.ts:19-21" });

    await push({
      "src/a.ts": `${pushed.replace("line20 = 2000", "line20 = 3")}\n`,
      "lib/tool.rb": null,
    });
    expect(await standing()).toEqual({ ...before, "new 18-20": "outdated", tool: "outdated" });
  }, 20_000);

  test("a question on a commit git no longer has stays while the same lines still read as they did, and goes outdated once they do not", async () => {
    const { origin, ask, push, standing, read } = await setup();
    const lost = "f".repeat(40);
    await ask("kept", "src/a.ts", { side: "new", startLine: 2, endLine: 3 }, lost);
    await ask("moved", "src/a.ts", { side: "new", startLine: 18, endLine: 20 }, lost);
    const code = read(origin.featSha, "src/a.ts");
    await push({ "src/a.ts": `${code.replace("export const line9 ", "\nexport const line9 ")}\n` });
    expect(await standing()).toEqual({ kept: "src/a.ts:2-3", moved: "outdated" });
  }, 20_000);

  test("a question on either side of a file that a push renames follows it, and with the checkout gone every question stays where it was asked", async () => {
    const { origin, ask, push, standing, read } = await setup();
    await ask("new 2-3", "src/a.ts", { side: "new", startLine: 2, endLine: 3 });
    await ask("old 19-20", "src/a.ts", { side: "old", startLine: 19, endLine: 20 });
    await ask("file", "src/a.ts");
    await push({ "src/a.ts": null, "src/moved.ts": `${read(origin.featSha, "src/a.ts")}\n` });
    expect(await standing()).toEqual({
      "new 2-3": "src/moved.ts:2-3",
      "old 19-20": "src/moved.ts:19-20",
      file: "src/moved.ts:null-null",
    });

    rmSync(origin.clone, { recursive: true });
    expect(await standing()).toEqual({
      "new 2-3": "src/a.ts:2-3",
      "old 19-20": "src/a.ts:19-20",
      file: "src/a.ts:null-null",
    });
  }, 20_000);

  test("a text converter named in the checkout's git config does not run, so lines are counted as they are", async () => {
    const { origin, ask, push, standing, read } = await setup();
    git(origin.clone, "config", "diff.words.textconv", "wc -l <");
    writeFileSync(join(origin.clone, ".git", "info", "attributes"), "*.ts diff=words\n");
    await ask("new 18-20", "src/a.ts", { side: "new", startLine: 18, endLine: 20 });
    await push({ "src/a.ts": `// why\n${read(origin.featSha, "src/a.ts")}\n` });
    expect(await standing()).toEqual({ "new 18-20": "src/a.ts:19-21" });
  }, 20_000);
});

describe("questions on a worktree's code", () => {
  const LINES = Array.from({ length: 80 }, (_, i) => `const line${i + 1} = ${i + 1};`);
  const TEXT = `${LINES.join("\n")}\n`;
  const [ABOVE, EDITED] = [`// why\n${TEXT}`, TEXT.replace("line57 = 57", "line57 = 0")];

  const askLine57 = async (at: Readonly<{ path?: string; commit?: string }> = {}) => {
    const { clone } = gitOrigin("alpha", { "src/a.ts": TEXT }, { "unrelated.md": "x\n" });
    const worktree = join(clone, ".worktrees", "r-1");
    git(clone, "worktree", "add", "-q", "--no-track", "-b", "work", worktree, "origin/main");
    const storage = memoryStorage();
    const page = await openRun(storage, { alpha: worktree });
    const anchor = {
      repo: "alpha",
      path: "src/a.ts",
      commit: git(worktree, "rev-parse", "HEAD"),
      side: "new",
      startLine: 57,
      endLine: 57,
      snippet: LINES[56] ?? "",
      ...at,
    } as const;
    const draft = { artifactId: null, audience: "agent", kind: "comment", text: "q" } as const;
    await storage.comments.add("r-1", [{ ...draft, anchor }], RUN);
    const standing = async (): Promise<string> => {
      const [placed] = await place(storage, page);
      return placed?.outdated ? "outdated" : `${placed?.now?.path}:${placed?.now?.endLine}`;
    };
    return { worktree, standing };
  };

  test.each([
    ["a line added above it", { "src/a.ts": ABOVE }, false, "src/a.ts:58"],
    ["its own text changed", { "src/a.ts": EDITED }, false, "outdated"],
    ["its file removed", { "src/a.ts": null }, false, "outdated"],
    ["a line added above it and pushed", { "src/a.ts": ABOVE }, true, "src/a.ts:58"],
  ] as const)(
    "SC5: a question on line 57, after %s, stands where its line is in the worktree",
    async (_label, edit, isPushed, stands) => {
      const { worktree, standing } = await askLine57();
      expect(await standing()).toBe("src/a.ts:57");

      writeTree(worktree, edit);
      if (isPushed) {
        git(worktree, "commit", "-qam", "more");
        git(worktree, "push", "-q", "origin", "work");
      }
      expect(await standing()).toBe(stands);
    },
  );

  test.each([
    ["the file it was asked on", "src/a.ts", "src/a.ts:57"],
    ["a file out of the worktree", "../outside.ts", "outdated"],
    ["a file that git ignores", "z.log", "outdated"],
    ["a file under a link out of the worktree", "link/outside.ts", "outdated"],
  ] as const)(
    "a question on a commit git no longer has is compared with %s: %s",
    async (_label, path, stands) => {
      const { worktree, standing } = await askLine57({ path, commit: "f".repeat(40) });
      writeTree(worktree, { ".gitignore": "*.log\n", "z.log": TEXT, "../outside.ts": TEXT });
      symlinkSync("..", join(worktree, "link"));
      expect(await standing()).toBe(stands);
    },
  );

  test("a question stays where it was asked while git cannot read the worktree", async () => {
    const { worktree, standing } = await askLine57();
    const index = git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    writeFileSync(index, "not an index");
    expect(await standing()).toBe("src/a.ts:57");
  });
});

describe("comments on an artifact", () => {
  const ASKED = "2026-01-01T00:00:00.000Z";
  const anchor = { quote: "one file", before: "Keep ", after: " per run" };

  const isOutdated = async (
    html: string | null,
    draft: Partial<StoredDraft> = {},
    editedAt = Date.parse(ASKED) + 1,
  ): Promise<boolean | undefined> => {
    const storage = memoryStorage();
    const page = await openRun(storage, {});
    const { id } = await storage.artifacts.ensureForPath("r-1", "artifacts/plan.md");
    await storage.comments.add(
      "r-1",
      [{ artifactId: id, audience: "team", kind: "comment", text: "t", anchor, ...draft }],
      RUN,
    );
    const [comment] = await storage.comments.list("r-1");
    if (comment === undefined) throw new Error("no comment stored");
    const words = html === null ? null : { ...readHtmlWords(html), editedAt };
    const placed = await placeComments({ storage, gitExec, readWords: async () => words }, page, [
      { ...comment, createdAt: ASKED },
    ]);
    return placed[0]?.outdated;
  };

  const WHOLE = { kind: "global", anchor: undefined } as const;
  test.each([
    ["words still there", "<p>Keep <b>one file</b> per run</p>", {}, false],
    ["words broken over lines", "<p>Keep one\n  file per run</p>", {}, false],
    ["words gone", "<p>Keep two files per run</p>", {}, true],
    ["the same words in another place", "<p>Delete one file now</p>", {}, true],
    ["a file that is gone", null, {}, true],
    ["a whole file still there", "<p>Anything</p>", WHOLE, false],
    ["a whole file that is gone", null, WHOLE, true],
    ["an approval of a file that is gone", null, { ...WHOLE, kind: "approve" }, false],
    ["a question on the whole run", null, { ...WHOLE, artifactId: null }, false],
    [
      "words the page writes with an entity",
      "<p>Keep a &rarr; b &amp; c per run</p>",
      { anchor: { ...anchor, quote: "a → b & c" } },
      false,
    ],
    [
      "an HTML diagram's labels",
      "<svg><text>Start</text><text>End here</text></svg>",
      { anchor: { quote: "Start · End here", before: "", after: "" } },
      false,
    ],
    [
      "a diagram that lost a label",
      "<svg><text>Start</text></svg>",
      { anchor: { quote: "Start · End here", before: "", after: "" } },
      true,
    ],
    [
      "a Markdown diagram's source",
      '<pre class="mermaid">graph TD\nA--&gt;B</pre>',
      { anchor: { quote: "graph TD\nA-->B", before: "", after: "" } },
      false,
    ],
    [
      "words beside a diagram the page leaves out",
      "<p>Keep </p><svg><text>Start</text></svg><p>one file per run</p>",
      {},
      false,
    ],
    ["words after a self-closed icon", "<p><svg class='i'/>Keep one file per run</p>", {}, false],
    ["words the page's own script writes", "<script>show('one file')</script>", {}, false],
  ] as const)("%s", async (_label, html, draft, outdated) => {
    expect(await isOutdated(html, draft)).toBe(outdated);
  });

  test("of two comments made together on one file, only the one whose words are gone is outdated", async () => {
    const storage = memoryStorage();
    const page = await openRun(storage, {});
    const { id: artifactId } = await storage.artifacts.ensureForPath("r-1", "artifacts/plan.md");
    const about = { artifactId, audience: "team", kind: "comment" } as const;
    const gone = { quote: "two files", before: "Keep ", after: " per run" };
    await storage.comments.add(
      "r-1",
      [
        { ...about, text: "here", anchor },
        { ...about, text: "gone", anchor: gone },
      ],
      RUN,
    );
    const words = { ...readHtmlWords("<p>Keep one file per run</p>"), editedAt: 0 };
    const placed = await place(storage, page, { readWords: async () => words });
    expect(placed.map(({ text, outdated }) => [text, outdated])).toEqual([
      ["here", false],
      ["gone", true],
    ]);
  });

  test("of two comments on the same words a script writes, only the one made before the page was edited is outdated", async () => {
    const storage = memoryStorage();
    const page = await openRun(storage, {});
    const { id: artifactId } = await storage.artifacts.ensureForPath("r-1", "artifacts/plan.html");
    const draft = { artifactId, audience: "team", kind: "comment", text: "t", anchor } as const;
    await storage.comments.add("r-1", [draft], RUN);
    const [comment] = await storage.comments.list("r-1");
    if (comment === undefined) throw new Error("no comment stored");
    const edited = Date.parse(ASKED);
    const words = {
      ...readHtmlWords("<script>show(['one', 'file'])</script>"),
      editedAt: edited,
    };
    const madeAt = (ms: number) => ({ ...comment, createdAt: new Date(edited + ms).toISOString() });
    const placed = await placeComments({ storage, gitExec, readWords: async () => words }, page, [
      madeAt(-1000),
      madeAt(1000),
    ]);
    expect(placed.map(({ outdated }) => outdated)).toEqual([true, false]);
  });

  test("words that did not change are searched once, however often the page asks", async () => {
    const storage = memoryStorage();
    const page = await openRun(storage, {});
    const { id } = await storage.artifacts.ensureForPath("r-1", "artifacts/plan.md");
    const draft = { artifactId: id, audience: "team", kind: "comment", text: "t", anchor } as const;
    await storage.comments.add("r-1", [draft], RUN);
    const { text, ...words } = readHtmlWords("<p>Keep one file per run</p>");
    let reads = 0;
    const counted = {
      ...words,
      editedAt: 0,
      get text() {
        reads += 1;
        return text;
      },
    };
    await place(storage, page, { readWords: async () => counted });
    const first = reads;
    await place(storage, page, { readWords: async () => counted });
    expect([first > 0, reads]).toEqual([true, first]);
  });

  test("words a script works out keep their comment until the page is edited", async () => {
    const page = "<script>show(['one', 'file'])</script>";
    expect(await isOutdated(page, {}, Date.parse(ASKED) - 1)).toBe(false);
    expect(await isOutdated(page)).toBe(true);
  });
});

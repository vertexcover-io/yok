import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execWithTimeout, noopLogger, type WorkflowRun } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import { placeComments } from "./comment-places.ts";
import {
  commitAll,
  git,
  pinCommits,
  pushedWorktree,
  seedPullRequestRun,
  type TreeFile,
  writeTree,
} from "./fake-host.ts";
import { type CodeMatches, type CommentAnchor, repoCodeRoutes } from "./repo-code.ts";

const LINES = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`);
const TEXT = `${LINES.join("\n")}\n`;
const PUSHED = TEXT.replace("line20 = 20", "line20 = 2000");
const FILES = {
  "src/a.ts": TEXT,
  "src/b.ts": "export const b = 1;\n",
  "gone.md": "# Gone\n",
  "same.md": "one\ntwo\n",
  "windows.txt": "one\r\ntwo\r\n",
  ".env": "PORT=1\nTOKEN=hidden-words\n",
};

type Asked = readonly [
  path: string,
  first: number,
  text: readonly (string | null)[],
  how?: Readonly<{ side?: "old" | "new"; isForTeam?: boolean }>,
];

// Run r-1 on a worktree of alpha, whose pull request changed line 20 of src/a.ts, or made CHANGE. BEFORE:
// more files that were there when the run started.
const openRun = async (
  change: Readonly<Record<string, TreeFile | null>> = { "src/a.ts": PUSHED },
  hasPull = true,
  before: Readonly<Record<string, TreeFile>> = {},
) => {
  const made = pushedWorktree("alpha", { ...FILES, ...before }, change);
  const { clone, worktree, pull } = made;
  const storage = memoryStorage();
  const run: WorkflowRun & { name: string } = {
    id: "r-1",
    cwd: clone,
    project: "demo",
    workflow: "w",
    workflowPath: "/w.yaml",
    inputs: {},
    sessions: [],
    name: "r-1",
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const pulls = hasPull ? [["alpha", "https://github.com/o/alpha/pull/1"] as const] : [];
  const stored = { workspacePath: worktree };
  await seedPullRequestRun(storage, run, { alpha: worktree }, pulls, stored);
  if (hasPull) await pinCommits(storage, run, "alpha", pull);
  const app = repoCodeRoutes({ storage, log: noopLogger });

  // Asks what commit and lines a comment names, on lines that read as TEXT on the page.
  const postAnchor = (body: unknown) =>
    app.request("/runs/r-1/code/alpha/anchor", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const anchor = (...[path, first, text, { side = "new", isForTeam = false } = {}]: Asked) =>
    postAnchor({ side, path, lines: { first, text }, isForTeam });
  const named = async (...asked: Asked): Promise<CommentAnchor> => {
    const res = await anchor(...asked);
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return res.json();
  };
  const read = async (path: string, side: "old" | "new" = "new") => {
    const res = await app.request(
      `/runs/r-1/code/alpha/file?${new URLSearchParams({ side, path })}`,
    );
    return [res.status, await res.text()] as const;
  };
  const fetchBytes = (
    query: Readonly<Record<string, string>>,
    headers: Readonly<Record<string, string>> = {},
  ) =>
    app.request(`/runs/r-1/code/alpha/bytes?${new URLSearchParams({ side: "new", ...query })}`, {
      headers,
    });
  const list = async (): Promise<readonly string[]> => {
    const res = await app.request("/runs/r-1/code/alpha/files");
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return (await res.json()).files;
  };
  const ask = (asked: Readonly<Record<string, string>>) =>
    app.request(`/runs/r-1/code/alpha/search?${new URLSearchParams(asked)}`);
  const search = async (asked: Readonly<Record<string, string>>): Promise<CodeMatches> => {
    const res = await ask(asked);
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return res.json();
  };
  const asking = { postAnchor, anchor, named, read, fetchBytes, list, ask, search };
  return { ...made, app, storage, run, ...asking };
};

describe("GET /runs/:id/code/:repo/file", () => {
  const NOT_THERE = [404, "There is no such file here now."] as const;

  test("SC10: a file reads as it is on disk and as it was where the branch started, and as the pull request's commit has it once the worktree is gone", async () => {
    const { clone, worktree, read } = await openRun();
    const edited = "export const b = 2;\n";
    writeTree(worktree, { "src/b.ts": edited, "new.md": "new\n" });

    expect(await read("src/a.ts")).toEqual([200, PUSHED]);
    expect(await read("src/a.ts", "old")).toEqual([200, TEXT]);
    expect(await read("src/b.ts")).toEqual([200, edited]);
    expect(await read("src/b.ts", "old")).toEqual([200, FILES["src/b.ts"]]);
    expect(await read("new.md")).toEqual([200, "new\n"]);
    expect(await read("new.md", "old")).toEqual(NOT_THERE);

    git(clone, "worktree", "remove", "--force", worktree);
    expect(await read("src/a.ts")).toEqual([200, PUSHED]);
    expect(await read("src/a.ts", "old")).toEqual([200, TEXT]);
    expect(await read("src/b.ts")).toEqual([200, FILES["src/b.ts"]]);
    expect(await read("new.md")).toEqual(NOT_THERE);
  });

  test("with the worktree gone and no pull request, the file, the list and the search each say the code is gone", async () => {
    const { clone, worktree, read, app } = await openRun({ "src/a.ts": PUSHED }, false);
    git(clone, "worktree", "remove", "--force", worktree);
    const gone = [404, "This run's code is gone."] as const;
    expect(await read("src/a.ts")).toEqual(gone);
    for (const what of ["files", "search?q=line"]) {
      const res = await app.request(`/runs/r-1/code/alpha/${what}`);
      expect([res.status, await res.text()]).toEqual([...gone]);
    }
  });

  test("a committed file over 2 MB is refused as too big once the worktree is gone", async () => {
    const { clone, worktree, read } = await openRun({ "big.txt": "x".repeat(2_000_001) });
    git(clone, "worktree", "remove", "--force", worktree);
    expect(await read("big.txt")).toEqual([413, "This file is over 2 MB, too big to show."]);
  });

  const ODD_NAME = "it's a [x].ts";
  test.each<readonly [string, string, readonly [number, string]]>([
    ["an ignored file is not found", "z.log", NOT_THERE],
    [
      "a tracked .env is refused as one that may hold secrets",
      ".env",
      [403, "yok does not open a file that may hold secrets."],
    ],
    ["a binary file is refused as one", "logo.bin", [415, "This is a binary file."]],
    [
      "a file over 2 MB is refused as too big",
      "big.txt",
      [413, "This file is over 2 MB, too big to show."],
    ],
    ["a link reads as the path it points to", "link", [200, "/etc"]],
    ["a path under a link out of the worktree is not found", "link/hosts", NOT_THERE],
    ["a path out of the worktree is not found", "../x", NOT_THERE],
    ["a removed file is not found", "gone.md", NOT_THERE],
    ["a file named with a quote and brackets reads whole", ODD_NAME, [200, "odd\n"]],
  ])("SC11: %s", async (_label, path, answer) => {
    const { worktree, read } = await openRun();
    writeTree(worktree, {
      ".gitignore": "*.log\n",
      "z.log": "ignored\n",
      "logo.bin": "PNG\0\0",
      "big.txt": "x".repeat(2_000_001),
      "../x": "outside\n",
      "gone.md": null,
      [ODD_NAME]: "odd\n",
    });
    symlinkSync("/etc", join(worktree, "link"));
    expect(await read(path)).toEqual(answer);
  });
});

test("a tracked folder that became a link to an ignored one gives none of the ignored file's words, opened or searched", async () => {
  const { worktree, read, search } = await openRun({ "docs/deep/notes.md": "tracked words\n" });
  writeTree(worktree, { ".gitignore": "/hidden/\n", "hidden/deep/notes.md": "hidden words\n" });
  rmSync(join(worktree, "docs"), { recursive: true });
  symlinkSync("hidden", join(worktree, "docs"));
  expect(await read("docs/deep/notes.md")).toEqual([404, "There is no such file here now."]);
  expect(await search({ q: "hidden words" })).toEqual({ matches: [], isCut: false });
});

describe("GET /runs/:id/code/:repo/bytes", () => {
  // bytes that are no UTF-8, which reading them as text would change
  const BEFORE = new Uint8Array([0x89, 0x50, 0xff, 0x00, 0x01]);
  const AFTER = new Uint8Array([0x89, 0x50, 0xfe, 0x00, 0x02, 0x03]);
  const readAll = async (res: Response) => [res.status, new Uint8Array(await res.arrayBuffer())];

  test("a picture's bytes are read unchanged as they are on disk and as they were where the branch started, and from the pull request's commits once the worktree is gone", async () => {
    const before = { "a.png": BEFORE, "same.png": BEFORE };
    const { clone, worktree, fetchBytes } = await openRun({ "a.png": AFTER }, true, before);
    writeTree(worktree, { "a.png": new Uint8Array([0xff]) });
    const now = await fetchBytes({ path: "a.png" });
    expect(now.headers.get("content-type")).toBe("image/png");
    expect(await readAll(now)).toEqual([200, new Uint8Array([0xff])]);
    expect(await readAll(await fetchBytes({ path: "a.png", side: "old" }))).toEqual([200, BEFORE]);
    expect(await readAll(await fetchBytes({ path: "same.png" }))).toEqual([200, BEFORE]);

    git(clone, "worktree", "remove", "--force", worktree);
    expect(await readAll(await fetchBytes({ path: "a.png" }))).toEqual([200, AFTER]);
    expect(await readAll(await fetchBytes({ path: "a.png", side: "old" }))).toEqual([200, BEFORE]);
    expect(await readAll(await fetchBytes({ path: "same.png" }))).toEqual([200, BEFORE]);
  });

  test("no ignored file is read, no link's target, no file under a linked folder, none that may hold secrets, none out of the worktree and none on a side that lacks it", async () => {
    const { worktree, fetchBytes } = await openRun({ "docs/shot.png": AFTER });
    writeTree(worktree, {
      ".gitignore": "/hidden/\n",
      "hidden/shot.png": BEFORE,
      "new.png": AFTER,
      "card.pem": "words\n",
      "../shot.png": BEFORE,
      "gone.md": null,
    });
    rmSync(join(worktree, "docs"), { recursive: true });
    symlinkSync("hidden", join(worktree, "docs"));
    symlinkSync("hidden/shot.png", join(worktree, "link.png"));
    const cases = [
      [{ path: "new.png" }, 200],
      [{ path: "gone.md", side: "old" }, 200],
      [{ path: "new.png", side: "old" }, 404],
      [{ path: "gone.md" }, 404],
      [{ path: "hidden/shot.png" }, 404],
      [{ path: "docs/shot.png" }, 404],
      [{ path: "link.png" }, 404],
      [{ path: "../shot.png" }, 404],
      [{ path: "*.png" }, 404],
      [{ path: "" }, 404],
      [{ path: "card.pem" }, 403],
      [{ path: ".env", side: "old" }, 403],
    ] as const;
    const answered = await Promise.all(
      cases.map(async ([query]) => [query, (await fetchBytes(query)).status]),
    );
    expect(answered).toEqual(cases.map(([query, status]) => [query, status]));
  });

  test.each(["on disk", "in a commit"])(
    "a player that asks for part of a video %s gets that part, and one past its end is refused",
    async (place) => {
      const { clone, worktree, fetchBytes } = await openRun({ "demo.mp4": "0123456789" });
      if (place === "in a commit") git(clone, "worktree", "remove", "--force", worktree);
      const part = async (range: string) => {
        const res = await fetchBytes({ path: "demo.mp4" }, { range });
        return [res.status, res.headers.get("content-range"), await res.text()];
      };
      expect(await part("bytes=2-4")).toEqual([206, "bytes 2-4/10", "234"]);
      expect(await part("bytes=7-")).toEqual([206, "bytes 7-9/10", "789"]);
      expect(await part("bytes=-2")).toEqual([206, "bytes 8-9/10", "89"]);
      expect(await part("bytes=10-")).toEqual([416, "bytes */10", ""]);
    },
  );

  test("each kind of file says what it is, a page and any other text come as plain text, and only a PDF comes without the rule that stops scripts, which its reader needs", async () => {
    const { worktree, fetchBytes } = await openRun();
    const kinds = [
      ["card.pdf", "application/pdf", null],
      ["ring.mp3", "audio/mpeg", "sandbox"],
      ["logo.svg", "image/svg+xml", "sandbox"],
      ["page.html", "text/plain; charset=utf-8", "sandbox"],
      ["page.xhtml", "text/plain; charset=utf-8", "sandbox"],
      ["cards.json", "text/plain; charset=utf-8", "sandbox"],
    ] as const;
    writeTree(worktree, Object.fromEntries(kinds.map(([path]) => [path, "<script>1</script>"])));
    const answered = await Promise.all(
      kinds.map(async ([path]) => {
        const { headers } = await fetchBytes({ path });
        expect(headers.get("x-content-type-options")).toBe("nosniff");
        return [path, headers.get("content-type"), headers.get("content-security-policy")];
      }),
    );
    expect(answered).toEqual(kinds.map((kind) => [...kind]));
  });

  test("Markdown comes as HTML with its scripts as text, and a file too long to draw is refused", async () => {
    const { worktree, fetchBytes } = await openRun();
    writeTree(worktree, {
      "notes.md": "# Notes\n\n<script>alert(1)</script>\n",
      "long.md": "a".repeat(2_000_001),
    });
    const notes = await (await fetchBytes({ path: "notes.md", as: "html" })).text();
    expect(notes).toContain("<h1>Notes</h1>");
    expect(notes).not.toContain("<script>");
    expect((await fetchBytes({ path: "long.md", as: "html" })).status).toBe(413);
    expect((await fetchBytes({ path: "long.md" })).status).toBe(200);
  });

  test("a file the browser holds is not sent again until it changes", async () => {
    const { worktree, fetchBytes } = await openRun({ "shot.png": AFTER });
    for (const query of [{ path: "shot.png" }, { path: "gone.md", side: "old" }]) {
      const etag = (await fetchBytes(query)).headers.get("etag") ?? "";
      expect(etag).not.toBe("");
      // compressing an answer marks its tag as weak
      expect((await fetchBytes(query, { "if-none-match": `W/${etag}` })).status).toBe(304);
    }
    const etag = (await fetchBytes({ path: "shot.png" })).headers.get("etag") ?? "";
    writeTree(worktree, { "shot.png": new Uint8Array([1]) });
    const again = await fetchBytes({ path: "shot.png" }, { "if-none-match": etag });
    expect(await readAll(again)).toEqual([200, new Uint8Array([1])]);
  });
});

describe("GET /runs/:id/code/:repo/files", () => {
  test("SC12: a tracked file, a new one and a link are listed once each, and a removed file, an ignored one, a submodule and a repository made inside the worktree are not", async () => {
    const { worktree, pull, list } = await openRun();
    writeTree(worktree, {
      ".gitignore": "*.log\n",
      "z.log": "ignored\n",
      "new.md": "new\n",
      "gone.md": null,
      "inner/x.md": "x\n",
      "module/x.md": "x\n",
    });
    symlinkSync("/etc", join(worktree, "link"));
    git(join(worktree, "inner"), "init", "-q");
    git(worktree, "update-index", "--add", "--cacheinfo", `160000,${pull.head},module`);

    expect([...(await list())].sort()).toEqual([
      ".env",
      ".gitignore",
      "link",
      "new.md",
      "same.md",
      "src/a.ts",
      "src/b.ts",
      "windows.txt",
    ]);
  });

  test("SC13: with the worktree gone, the files of the pull request's commit are listed and a new file in the project's checkout is not", async () => {
    const { clone, worktree, list } = await openRun();
    git(clone, "worktree", "remove", "--force", worktree);
    writeTree(clone, { "new.md": "new\n" });
    expect([...(await list())].sort()).toEqual(Object.keys(FILES).sort());
  });
});

describe("GET /runs/:id/code/:repo/search", () => {
  const ODD_LINES = ["a9", "x9", "x\\d", "it's (a) [b]"];
  const COMMITTED = { path: "cart.ts", line: 2, text: "const total = 1;" };
  const EDITED = { path: "src/b.ts", line: 1, text: "export const TOTAL = 2;" };
  const ADDED = { path: "new.md", line: 1, text: "a total" };
  const odd = (line: number) => ({ path: "odd.txt", line, text: ODD_LINES[line - 1] ?? "" });
  test.each<readonly [string, Readonly<Record<string, string>>, CodeMatches["matches"]]>([
    ["words in either spelling", { q: "total" }, [COMMITTED, ADDED, EDITED]],
    ["words with match case", { q: "total", case: "1" }, [COMMITTED, ADDED]],
    ["a pattern", { q: "x\\d", regex: "1" }, [odd(2)]],
    ["a pattern's characters as plain words", { q: "x\\d" }, [odd(3)]],
    ["quotes and brackets as plain words", { q: "it's (a) [b]" }, [odd(4)]],
  ])("SC14: %s give exactly the lines on disk that hold them", async (_label, asked, matches) => {
    const { worktree, search } = await openRun({ "cart.ts": "// cart\nconst total = 1;\n" });
    writeTree(worktree, {
      "src/b.ts": "export const TOTAL = 2;\n",
      "new.md": "a total\n",
      "odd.txt": `${ODD_LINES.join("\n")}\n`,
    });
    const found = await search(asked);
    const sorted = found.matches.toSorted((a, b) => a.path.localeCompare(b.path));
    expect({ ...found, matches: sorted }).toEqual({ matches: [...matches], isCut: false });
  });

  test("SC15: with the worktree gone, a line of the pull request's commit is found under its own path, and one of a new file in the project's checkout is not", async () => {
    const { clone, worktree, search } = await openRun({ "cart.ts": "const total = 1;\n" });
    git(clone, "worktree", "remove", "--force", worktree);
    writeTree(clone, { "new.md": "a total\n" });
    expect(await search({ q: "total" })).toEqual({
      matches: [{ path: "cart.ts", line: 1, text: "const total = 1;" }],
      isCut: false,
    });
  });

  test("SC16: words that stand in an ignored file, a tracked .env, a binary file and a.ts are found in a.ts alone", async () => {
    const { worktree, search } = await openRun();
    writeTree(worktree, {
      ".gitignore": "*.log\n",
      "z.log": "total\n",
      ".env": "total=1\n",
      "logo.bin": "total\0\n",
      "a.ts": "total;\n",
    });
    expect(await search({ q: "total" })).toEqual({
      matches: [{ path: "a.ts", line: 1, text: "total;" }],
      isCut: false,
    });
  });

  test("a file added by force is found though git's ignore rules name it", async () => {
    const { worktree, search } = await openRun({ ".gitignore": "docs/\n" });
    writeTree(worktree, { "docs/kept.md": "a total\n", "docs/loose.md": "a total\n" });
    git(worktree, "add", "-f", "docs/kept.md");
    const kept = { matches: [{ path: "docs/kept.md", line: 1, text: "a total" }], isCut: false };
    expect(await search({ q: "total" })).toEqual(kept);
  });

  test.each<readonly [string, Readonly<Record<string, string>>, string]>([
    [
      "a pattern git cannot read, with git's reason alone",
      { q: "line(", regex: "1" },
      "missing closing parenthesis",
    ],
    ["no words", { q: "" }, "invalid search"],
    ["501 characters", { q: "x".repeat(501) }, "invalid search"],
  ])("SC17: a search for %s is refused", async (_label, asked, why) => {
    const { ask } = await openRun();
    const res = await ask(asked);
    expect([res.status, await res.text()]).toEqual([400, why]);
  });

  test("SC18: words on 200 lines of one file and 50 lines of 30 others give 50 lines of the first, 1,000 in all, and the word that there are more", async () => {
    const { worktree, search } = await openRun();
    const others = Array.from({ length: 30 }, (_, i) => [`f${i}.txt`, "total\n".repeat(50)]);
    writeTree(worktree, { "a.txt": "total\n".repeat(200), ...Object.fromEntries(others) });
    const { matches, isCut } = await search({ q: "total" });
    const inFirst = matches.filter(({ path }) => path === "a.txt");
    expect([inFirst.length, matches.length, isCut]).toEqual([50, 1000, true]);
  });

  test("git never reads a file that may hold secrets for a search, which a pattern that fails on its words would tell", async () => {
    const { worktree, search } = await openRun();
    const secret = [
      ...[".env", "api/.ENV.local", ".env.d/a.txt", ".npmrc", "home/.netrc", "id_ed25519"],
      ...["credentials", "gcp/Credentials.json", "credentials.d/a.txt", "certs/a.PEM", "a.key"],
      ...["a.p12", "a.pfx", ".ssh/config", "home/.aws/deep/config", ".gnupg/a"],
    ];
    const words = `TOKEN=sk-live${"-9f8e7d6c".repeat(4)}\n`;
    writeTree(worktree, Object.fromEntries(secret.map((path) => [path, words])));
    writeTree(worktree, { "keys/my-credentials.ts": "TOKEN=none\n" });
    const fails = { q: "^TOKEN=sk-live(?:.|.)*(?!)", regex: "1" };
    expect(await search(fails)).toEqual({ matches: [], isCut: false });
    const found = await search({ q: "TOKEN=" });
    expect(found.matches.map(({ path }) => path)).toEqual(["keys/my-credentials.ts"]);
  });

  test("words far into a long line come with the 40 characters before them, and no character is cut in half", async () => {
    const { worktree, search } = await openRun();
    // the cut falls inside one of these, which are two units long each and four bytes
    writeTree(worktree, { "long.md": `${"😀".repeat(400)}x total${" and more".repeat(100)}\n` });
    const [match, ...rest] = (await search({ q: "total" })).matches;
    expect(rest).toEqual([]);
    expect(match?.text).toStartWith(`${"😀".repeat(19)}x total and more`);
    expect(match?.text.length).toBeLessThanOrEqual(300);
    expect(match?.text.isWellFormed()).toBe(true);
  });

  test("SC19: a git config that recurses into submodules, reads patterns as plain words and adds columns changes no result", async () => {
    const { worktree, search } = await openRun();
    writeTree(worktree, { "odd.txt": `${ODD_LINES.join("\n")}\n` });
    const asked = { q: "x\\d", regex: "1" };
    const before = await search(asked);
    git(worktree, "config", "submodule.recurse", "true");
    git(worktree, "config", "grep.patternType", "fixed");
    git(worktree, "config", "grep.column", "true");
    expect(before.matches).toHaveLength(1);
    expect(await search(asked)).toEqual(before);
  });
});

describe("POST /runs/:id/code/:repo/anchor", () => {
  test("SC6: a question names a commit that holds its own file as it is now and no other file's edit, or the newest commit when the file has none, and leaves branches, log and status as they were", async () => {
    const { clone, worktree, pull, named } = await openRun();
    writeTree(worktree, {
      "src/a.ts": PUSHED.replace("line9 = 9", "line9 = 0"),
      "src/b.ts": "export const b = 2;\n",
      "new.md": "new\n",
      "gone.md": null,
    });
    git(worktree, "add", "src/b.ts");
    const look = () => ({
      branches: git(clone, "for-each-ref"),
      log: git(worktree, "log", "--all", "--format=%H"),
      status: git(worktree, "--no-optional-locks", "status", "--porcelain"),
    });
    const before = look();
    const changesOf = (commit: string): string =>
      git(worktree, "diff", "--name-status", "HEAD", commit);

    const edited = await named("src/a.ts", 9, ["const line9 = 0;"]);
    const added = await named("new.md", 1, ["new"]);
    const removed = await named("gone.md", 1, ["# Gone"], { side: "old" });
    const untouched = await named("same.md", 1, ["one", "two"]);

    expect([edited, added, removed].map(({ commit }) => changesOf(commit))).toEqual([
      "M\tsrc/a.ts",
      "A\tnew.md",
      "D\tgone.md",
    ]);
    expect([edited, added, removed].map(({ snippet }) => snippet)).toEqual([
      "const line9 = 0;",
      "new",
      "# Gone",
    ]);
    expect(untouched).toEqual({ commit: git(worktree, "rev-parse", "HEAD"), snippet: "one\ntwo" });
    expect(look()).toEqual(before);

    git(clone, "worktree", "remove", "--force", worktree);
    const last = await named("src/a.ts", 20, ["const line20 = 2000;"]);
    expect(last).toEqual({ commit: pull.head, snippet: "const line20 = 2000;" });
  });

  test("a question on a removed file names the newest commit once the deletion is committed", async () => {
    const { worktree, named } = await openRun();
    writeTree(worktree, { "gone.md": null });
    const head = commitAll(worktree, "remove a file");
    const asked = await named("gone.md", 1, ["# Gone"], { side: "old" });
    expect(asked).toEqual({ commit: head, snippet: "# Gone" });
  });

  const CHANGED = "This code changed a moment ago. Look at it again before you comment.";
  const NOT_ON_GITHUB =
    "GitHub does not have this code as it is here, so it takes no comment on it.";
  const MOVED = { "src/a.ts": `// why\n${PUSHED}` };
  const UNPUSHED = { "src/a.ts": PUSHED.replace("line20 = 2000", "line20 = 3") };
  test.each<readonly [string, Readonly<Record<string, string>>, Asked, string]>([
    [
      "for the agent on a line that moved",
      MOVED,
      ["src/a.ts", 20, ["const line20 = 2000;"]],
      CHANGED,
    ],
    [
      "for the team on a line that is not pushed",
      UNPUSHED,
      ["src/a.ts", 20, ["const line20 = 3;"], { isForTeam: true }],
      NOT_ON_GITHUB,
    ],
    [
      "on lines of a tracked .env that the page does not show whole",
      {},
      [".env", 1, ["PORT=1", null]],
      "yok does not read lines of a file that may hold secrets.",
    ],
  ])("SC7: a comment %s is refused with the reason", async (_label, edits, asked, why) => {
    const { worktree, anchor } = await openRun();
    writeTree(worktree, edits);
    const res = await anchor(...asked);
    // the whole reply: a hidden line is not in it
    expect([res.status, await res.text()]).toEqual([409, why]);
  });

  test("SC7: hidden lines of a committed .env are refused when it is named as the old name of another file, and its shown lines are taken", async () => {
    const { postAnchor } = await openRun();
    const ask = (text: readonly (string | null)[]) => {
      const place = { side: "old", path: "settings.txt", oldPath: ".env", isForTeam: false };
      return postAnchor({ ...place, lines: { first: 1, text } });
    };
    const refused = await ask(["PORT=1", null]);
    expect([refused.status, await refused.text()]).toEqual([
      409,
      "yok does not read lines of a file that may hold secrets.",
    ]);
    expect((await ask(["PORT=1"])).status).toBe(200);
  });

  test.each([
    ["no lines named", { side: "new", path: "src/a.ts", isForTeam: false }],
    [
      "line 0",
      { side: "new", path: "src/a.ts", lines: { first: 0, text: ["x"] }, isForTeam: false },
    ],
    ["no path", { side: "new", path: "", lines: null, isForTeam: false }],
    ["an unknown side", { side: "both", path: "src/a.ts", lines: null, isForTeam: false }],
  ])("a comment's place with %s is refused", async (_label, body) => {
    const { postAnchor } = await openRun();
    const res = await postAnchor(body);
    expect([res.status, await res.text()]).toEqual([400, "invalid place"]);
  });

  test("SC8: a comment for the team on line 20 of a pushed file names the pull request's commit, with the changed text on the new side and the text before it on the old", async () => {
    const { pull, named } = await openRun();
    const forTeam = { isForTeam: true } as const;
    expect(await named("src/a.ts", 20, ["const line20 = 2000;"], forTeam)).toEqual({
      commit: pull.head,
      snippet: "const line20 = 2000;",
    });
    const old = { ...forTeam, side: "old" } as const;
    expect(await named("src/a.ts", 20, ["const line20 = 20;"], old)).toEqual({
      commit: pull.head,
      snippet: "const line20 = 20;",
    });
  });

  test("a question on a file git ignores is taken once the agent has added it by force, and refused before", async () => {
    const { worktree, anchor, named } = await openRun();
    writeTree(worktree, { ".gitignore": "*.log\n", "z.log": "ignored\n" });
    const refused = await anchor("z.log", 1, ["ignored"]);
    expect([refused.status, await refused.text()]).toEqual([
      409,
      "git ignores this file, so yok does not read it.",
    ]);
    git(worktree, "add", "-f", "z.log");
    const { commit, snippet } = await named("z.log", 1, ["ignored"]);
    expect(snippet).toBe("ignored");
    expect(git(worktree, "show", `${commit}:z.log`)).toBe("ignored");
  });

  test.each<readonly [string, string, number]>([
    ["a file the pull request changed is taken", "src/a.ts", 200],
    ["a file the pull request removes is taken", "gone.md", 200],
    ["a new file that is not pushed is refused", "new.md", 409],
  ])("a comment for the team on the whole of %s", async (_label, path, status) => {
    const { worktree, pull, postAnchor } = await openRun({ "src/a.ts": PUSHED, "gone.md": null });
    writeTree(worktree, { "new.md": "new\n" });
    const res = await postAnchor({ side: "new", path, lines: null, isForTeam: true });
    const reply = await res.text();
    expect(res.status).toBe(status);
    expect(reply).toBe(
      status === 200 ? JSON.stringify({ commit: pull.head, snippet: "" }) : NOT_ON_GITHUB,
    );
  });

  test("a question on the old side of a file with Windows line ends stands on its line", async () => {
    const { worktree, storage, run, named } = await openRun();
    writeTree(worktree, { "windows.txt": "one\r\nthree\r\n" });
    const { commit, snippet } = await named("windows.txt", 1, ["one", "two"], { side: "old" });
    const place = { repo: "alpha", path: "windows.txt", side: "old", startLine: 1, endLine: 2 };
    const anchor = { ...place, side: "old", commit, snippet } as const;
    const draft = { artifactId: null, audience: "agent", kind: "comment", text: "q" } as const;
    await storage.comments.add("r-1", [{ ...draft, anchor }], { runState: "running" });
    const runDir = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-")));
    const [placed] = await placeComments(
      { storage, gitExec: execWithTimeout(60_000), readWords: async () => null },
      { kind: "ready", run, runDir },
      await storage.comments.list("r-1"),
    );
    expect(placed?.now).toEqual({ path: "windows.txt", startLine: 1, endLine: 2 });
  });
});

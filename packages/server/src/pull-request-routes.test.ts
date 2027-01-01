import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  Event,
  Exec,
  IPullRequests,
  IStorage,
  PRComment,
  PRDiscussion,
  PullRequest,
  WorkflowRun,
} from "@yok/sdk";
import { emitRunEvent, execWithTimeout, noopLogger, openGitHost } from "@yok/sdk";
import { appendRunEvent, memorySessionStore, memoryStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import * as z from "zod";
import type { Vars } from "./api.ts";
import {
  ALPHA_A_TS,
  alphaOrigin,
  claudeOver,
  fakeHost,
  fakePullRequests,
  git,
  gitOrigin,
  seedPullRequestRun,
  seedRun,
  writeTree,
} from "./fake-host.ts";
import type { Caller } from "./identity.ts";
import {
  type PullRequestDeps,
  pullRequestRoutes,
  type ThreadsBody,
} from "./pull-request-routes.ts";
import { type Commit, parseCommits, parseNumstat } from "./pull-request-rows.ts";

const tempDir = (prefix: string): string =>
  realpathSync(mkdtempSync(join(tmpdir(), `yok-${prefix}-`)));
// The yok home a test's question call writes its shim into.
const QUESTION_HOME = tempDir("question-home");

const runRecord = (id: string, cwd: string, name: string | null): WorkflowRun => ({
  id,
  project: "demo",
  workflow: "w",
  workflowPath: "/w.yaml",
  inputs: {},
  cwd,
  sessions: [],
  name,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

const storeRun = (
  storage: IStorage,
  id: string,
  repositories: Readonly<Record<string, string>>,
  prs: readonly (readonly [string, string])[],
): Promise<void> =>
  seedPullRequestRun(storage, runRecord(id, tempDir("run"), id), repositories, prs);

const buildApp = (
  storage: IStorage,
  readHost: () => IPullRequests,
): ReturnType<typeof pullRequestRoutes> => {
  const { host } = fakeHost("");
  const deps: PullRequestDeps = {
    log: noopLogger,
    providerFor: () => claudeOver(host),
    host,
    home: QUESTION_HOME,
    sessions: memorySessionStore(),
    now: () => new Date(),
    storage,
    stopping: new AbortController().signal,
    openInEditor: () => ({ ok: true, value: null }),
    gitHost: async () => ({ ok: true, value: readHost() }),
    gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
    gated: false,
  };
  return pullRequestRoutes(deps);
};

const ALPHA_URL = "https://github.com/o/alpha/pull/3";

const pullRequestRow = async (storage: IStorage, runId: string, repo: string) => {
  const row = (await storage.artifacts.list(runId)).findLast(
    (r) => r.type === "pull-request" && r.name === repo,
  );
  if (row === undefined) throw new Error(`no pull-request row for ${repo}`);
  return row;
};

// Stores COMMITS on REPO's newest pull-request row, as the PR tab's first show does.
const pinCommits = async (
  storage: IStorage,
  run: Readonly<{ id: string; cwd: string; name: string }>,
  repo: string,
  commits: Readonly<{ mergeBase: string; head: string }>,
): Promise<void> => {
  const { id } = await pullRequestRow(storage, run.id, repo);
  const event = {
    type: "artifact.updated",
    source: "viewer",
    payload: { artifactId: id, metadata: commits },
  };
  const pinned = await appendRunEvent(storage, run, event);
  if (!pinned.ok) throw new Error(pinned.error);
};

const alphaPr = (head: string): PullRequest => ({
  repo: "o/alpha",
  number: 3,
  url: ALPHA_URL,
  state: "open",
  title: "Add feat",
  body: "# Plan\n<script>alert(1)</script>",
  branch: "feat",
  base: "main",
  head,
  draft: false,
  fromFork: false,
  author: "ann",
});

type Shown = Readonly<{
  pr: PullRequest;
  descriptionHtml: string;
  mergeBase: string | null;
  head: string;
  patch: string;
  files: readonly { path: string; oldPath: string | null; additions: number; deletions: number }[];
  commits: readonly Commit[];
  checkout: boolean;
}>;

// SC9107's setup: run r-1 over a clone of a local origin, with alpha's pull request at feat's head.
const pinnedSetup = async () => {
  const origin = alphaOrigin();
  const storage = memoryStorage();
  await storeRun(storage, "r-1", { alpha: origin.clone }, [["alpha", ALPHA_URL]]);
  let prs: readonly PullRequest[] = [alphaPr(origin.featSha)];
  const app = buildApp(storage, () =>
    fakePullRequests(prs, "github", () => ({ threads: [], comments: [], reviews: [] })),
  );
  const show = async (): Promise<Shown> => {
    const res = await app.request("/runs/r-1/pull-requests/alpha");
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return (await res.json()) as Shown;
  };
  const pins = async () =>
    (await storage.runs.readEvents("r-1")).filter((event) => event.type === "artifact.updated");
  const stored = async () => (await pullRequestRow(storage, "r-1", "alpha")).metadata;
  // null: the host cannot read the pull request
  const setHead = (head: string | null) => {
    prs = head === null ? [] : [alphaPr(head)];
  };
  return { origin, storage, app, show, pins, stored, setHead };
};

describe("parseNumstat", () => {
  test.each([
    [
      "a changed file",
      "3\t1\tsrc/a.ts\0",
      [{ path: "src/a.ts", oldPath: null, additions: 3, deletions: 1 }],
    ],
    [
      "an added file",
      "5\t0\tnew.ts\0",
      [{ path: "new.ts", oldPath: null, additions: 5, deletions: 0 }],
    ],
    [
      "a deleted file",
      "0\t4\told.ts\0",
      [{ path: "old.ts", oldPath: null, additions: 0, deletions: 4 }],
    ],
    [
      "a rename",
      "2\t2\t\0old/x.ts\0new/x.ts\0",
      [{ path: "new/x.ts", oldPath: "old/x.ts", additions: 2, deletions: 2 }],
    ],
    [
      "a binary file",
      "-\t-\timg.png\0",
      [{ path: "img.png", oldPath: null, additions: 0, deletions: 0 }],
    ],
    [
      "a path holding a tab",
      "1\t0\ta\tb.ts\0",
      [{ path: "a\tb.ts", oldPath: null, additions: 1, deletions: 0 }],
    ],
  ])("SC9101: %s", (_label, output, expected) => {
    expect(parseNumstat(output)).toEqual(expected);
  });
});

describe("parseCommits", () => {
  const SHA = "a".repeat(40);
  const AT = "2026-12-28T19:52:00+05:30";
  const logged = (title: string, message: string) =>
    [SHA, "Asha Rao", AT, title, message, ""].join("\0");

  test("two logged commits read in the log's order, each with its whole id, author, time, title and the rest of its message", () => {
    const output = `${logged("Cache it", "It was slow.\n\n- one\n- two\n")}${logged("Add a table", "")}`;
    const about = { sha: SHA, author: "Asha Rao", at: AT };
    expect(parseCommits(output)).toEqual([
      { ...about, title: "Cache it", message: "It was slow.\n\n- one\n- two" },
      { ...about, title: "Add a table", message: "" },
    ]);
    expect(parseCommits("")).toEqual([]);
  });

  test.each([
    [
      "nothing but trailers",
      "Co-Authored-By: Claude <c@x.io>\nClaude-Session: https://x.io/1\n",
      "",
    ],
    ["words over trailers", "Why.\n\nSigned-off-by: Asha <a@x.io>\n", "Why."],
    ["trailers in another case", "Why.\n\nCo-authored-by: Bo <b@x.io>\n", "Why."],
    [
      "trailers around one that stays",
      "Co-Authored-By: C <c@x.io>\nRefs: #12\nClaude-Session: s\n",
      "Refs: #12",
    ],
    [
      "trailers between two paragraphs, as a squash leaves them",
      "One.\n\nCo-Authored-By: C <c@x.io>\n\nTwo.\n",
      "One.\n\nTwo.",
    ],
    [
      "a trailer folded over three lines, then an indented line of the message",
      "Co-Authored-By: C\n <c@x.io>\n\t(pair)\n\nRun:\n  bun test\n",
      "Run:\n  bun test",
    ],
    [
      "the key inside a sentence",
      "Drop the Signed-off-by: line.\n",
      "Drop the Signed-off-by: line.",
    ],
  ])("a message of %s keeps its own words alone", (_label, message, kept) => {
    expect(parseCommits(logged("Title", message))[0]?.message).toBe(kept);
  });
});

describe("GET /runs/:id/pull-requests", () => {
  test("SC9106: lists each workspace repository's newest pull request in workspace order, and refuses Bitbucket, unknown and starting runs", async () => {
    const storage = memoryStorage();
    const alpha = tempDir("alpha");
    const beta = tempDir("beta");
    await storeRun(storage, "r-1", { alpha, beta }, [
      ["beta", "https://github.com/o/beta/pull/9"],
      ["alpha", "https://github.com/o/alpha/pull/3"],
      ["alpha", "https://github.com/o/alpha/pull/4"],
    ]);
    await storeRun(storage, "r-2", { alpha }, []);
    await seedRun(storage, runRecord("r-3", tempDir("starting"), null));
    let hostName: IPullRequests["name"] = "github";
    let opened = 0;
    const app = buildApp(storage, () => {
      opened += 1;
      return fakePullRequests([], hostName);
    });

    const listed = await app.request("/runs/r-1/pull-requests");
    expect(await listed.json()).toEqual({
      pullRequests: [
        {
          repo: "alpha",
          folder: alpha,
          url: "https://github.com/o/alpha/pull/4",
          number: 4,
          branch: "feat",
          base: "main",
        },
        {
          repo: "beta",
          folder: beta,
          url: "https://github.com/o/beta/pull/9",
          number: 9,
          branch: "feat",
          base: "main",
        },
      ],
    });
    expect(await (await app.request("/runs/r-2/pull-requests")).json()).toEqual({
      pullRequests: [],
    });
    expect((await app.request("/runs/nope/pull-requests")).status).toBe(404);
    expect((await app.request("/runs/r-3/pull-requests")).status).toBe(409);

    hostName = "bitbucket";
    const bitbucket = await app.request("/runs/r-1/pull-requests");
    expect(bitbucket.status).toBe(404);
    expect(await bitbucket.text()).toBe("pull requests are shown for GitHub only");

    opened = 0;
    const noRows = await app.request("/runs/r-2/pull-requests");
    expect(await noRows.json()).toEqual({ pullRequests: [] });
    expect(opened).toBe(0);
  });
});

describe("which pull request belongs to which repository", () => {
  const cloneFrom = (origin: string): string => {
    const dir = tempDir("origin-of");
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", origin);
    return dir;
  };
  const listed = async (
    repositories: Readonly<Record<string, string>>,
    prs: readonly (readonly [string, string])[],
    repos?: Readonly<Record<string, string>>,
  ): Promise<readonly (readonly [string, number])[]> => {
    const storage = memoryStorage();
    const run = runRecord("r-1", tempDir("run"), "r-1");
    await seedPullRequestRun(storage, run, repositories, prs, { repos });
    const app = buildApp(storage, () => fakePullRequests([]));
    const res = await app.request("/runs/r-1/pull-requests");
    const { pullRequests } = z
      .object({ pullRequests: z.array(z.object({ repo: z.string(), number: z.number() })) })
      .parse(await res.json());
    return pullRequests.map((pr) => [pr.repo, pr.number] as const);
  };
  const missing = "/nowhere/checkout";

  test.each<[string, string, string, string]>([
    ["its name is the repository's key", "alpha", "https://github.com/x/y/pull/3", "o/alpha"],
    ["its link is in the repository's repo", "anything", ALPHA_URL, "o/alpha"],
    ["the two repos differ only in case", "anything", ALPHA_URL, "O/Alpha"],
    ["its name is the repository's repo", "o/old-name", ALPHA_URL, "o/old-name"],
  ])("found when %s", async (_label, name, url, repo) => {
    expect(await listed({ alpha: missing }, [[name, url]], { alpha: repo })).toEqual([
      ["alpha", 3],
    ]);
  });

  test("a pull request in the repository's repo wins over a newer one that only has its name", async () => {
    const prs = [
      ["anything", ALPHA_URL],
      ["alpha", "https://github.com/o/other/pull/5"],
    ] as const;
    expect(await listed({ alpha: missing }, prs, { alpha: "o/alpha" })).toEqual([["alpha", 3]]);
  });

  test("a run that stored no repo reads it from the checkout's origin", async () => {
    const alpha = cloneFrom("git@github.com:o/alpha.git");
    expect(await listed({ alpha }, [["o/alpha", ALPHA_URL]])).toEqual([["alpha", 3]]);
  });

  test("two repositories each get their own pull request, whatever the names", async () => {
    const prs = [
      ["o/beta", "https://github.com/o/beta/pull/9"],
      ["o/alpha", ALPHA_URL],
    ] as const;
    const repos = { alpha: "o/alpha", beta: "o/beta" };
    expect(await listed({ alpha: missing, beta: missing }, prs, repos)).toEqual([
      ["alpha", 3],
      ["beta", 9],
    ]);
  });

  test("a pull request in another repo is not listed", async () => {
    const prs = [["other", "https://github.com/o/other/pull/5"]] as const;
    expect(await listed({ alpha: missing }, prs, { alpha: "o/alpha" })).toEqual([]);
  });
});

describe("GET /runs/:id/pull-requests/:repo", () => {
  test("SC9107: the first show stores merge base and head on the pull request's artifacts row with one artifact.updated event, the same head writes nothing, a new head replaces them, and a merge keeps the diff", async () => {
    const { origin, show, pins, stored, setHead } = await pinnedSetup();

    const first = await show();
    expect(first.checkout).toBe(true);
    expect(first.commits).toMatchObject([
      { sha: origin.featSha, author: "t", title: "feat", message: "" },
    ]);
    expect(first.head).toBe(origin.featSha);
    expect(first.mergeBase).toBe(origin.mainSha);
    expect(first.patch).toContain("+export const line20 = 2000;");
    expect([...first.files].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "docs/y.md", oldPath: "docs/x.md", additions: 0, deletions: 0 },
      { path: "lib/tool.rb", oldPath: null, additions: 2, deletions: 0 },
      { path: "src/a.ts", oldPath: null, additions: 2, deletions: 1 },
    ]);
    expect(first.pr.author).toBe("ann");
    expect(first.descriptionHtml).toMatch(/<h1[^>]*>Plan<\/h1>/);
    expect(first.descriptionHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(first.descriptionHtml).not.toContain("<script>");
    const commits = { mergeBase: origin.mainSha, head: origin.featSha };
    expect((await pins()).map((event) => event.payload)).toEqual([
      {
        artifactId: expect.stringMatching(/^a[0-9a-f]{16}$/),
        metadata: { repo: "o/alpha", ...commits },
      },
    ]);
    expect(await stored()).toEqual({ repo: "o/alpha", ...commits });

    await show();
    expect(await pins()).toHaveLength(1);
    expect(await stored()).toEqual({ repo: "o/alpha", ...commits });

    git(origin.source, "checkout", "-q", "feat");
    writeTree(origin.source, { "src/b.ts": "export const b = 1;\n" });
    git(origin.source, "add", ".");
    git(origin.source, "commit", "-qm", "more");
    git(origin.source, "push", "-q", origin.bare, "feat");
    const newHead = git(origin.source, "rev-parse", "HEAD");
    setHead(newHead);
    const moved = await show();
    expect(await pins()).toHaveLength(2);
    expect(await stored()).toEqual({ repo: "o/alpha", mergeBase: origin.mainSha, head: newHead });
    expect(moved.head).toBe(newHead);
    expect(moved.patch).toContain("+export const b = 1;");

    git(origin.source, "checkout", "-q", "main");
    git(origin.source, "merge", "-q", "--no-ff", "-m", "merge", "feat");
    git(origin.source, "push", "-q", origin.bare, "main");
    git(origin.source, "push", "-q", origin.bare, "--delete", "feat");
    const merged = await show();
    expect(merged.patch).toBe(moved.patch);
    expect(merged.files).toEqual(moved.files);
  });

  test("SC9107: a PR merged with a merge commit before its first show pins the merge base it branched from, so its diff is not empty", async () => {
    const origin = alphaOrigin();
    git(origin.source, "checkout", "-q", "main");
    writeTree(origin.source, { "later.md": "on main after feat branched\n" });
    git(origin.source, "add", ".");
    git(origin.source, "commit", "-qm", "later");
    git(origin.source, "merge", "-q", "--no-ff", "-m", "merge", "feat");
    git(origin.source, "push", "-q", origin.bare, "main");
    git(origin.source, "push", "-q", origin.bare, "--delete", "feat");
    const storage = memoryStorage();
    await storeRun(storage, "r-1", { alpha: origin.clone }, [["alpha", ALPHA_URL]]);
    const merged: PullRequest = { ...alphaPr(origin.featSha), state: "merged" };
    const app = buildApp(storage, () => fakePullRequests([merged]));

    const res = await app.request("/runs/r-1/pull-requests/alpha");
    const shown = (await res.json()) as Shown;

    expect(shown.mergeBase).toBe(origin.mainSha);
    expect(shown.patch).toContain("+export const line20 = 2000;");
    expect(shown.patch).not.toContain("later.md");
  });

  test("a text converter named in the checkout's git config does not change the code shown", async () => {
    const { origin, show } = await pinnedSetup();
    const { patch } = await show();
    git(origin.clone, "config", "diff.words.textconv", "wc -l <");
    writeFileSync(join(origin.clone, ".git", "info", "attributes"), "*.ts diff=words\n");
    expect((await show()).patch).toBe(patch);
  });

  test("reading the comments for the latest head stores a head pushed since, once, though the view asks at the same moment; a plain read stores none", async () => {
    const { origin, app, show, pins, setHead } = await pinnedSetup();
    await show();
    git(origin.source, "checkout", "-q", "feat");
    writeTree(origin.source, { "src/b.ts": "export const b = 1;\n" });
    git(origin.source, "add", ".");
    git(origin.source, "commit", "-qm", "more");
    git(origin.source, "push", "-q", origin.bare, "feat");
    setHead(git(origin.source, "rev-parse", "HEAD"));

    await app.request("/runs/r-1/pull-requests/alpha/threads");
    expect(await pins()).toHaveLength(1);
    await Promise.all([app.request("/runs/r-1/pull-requests/alpha/threads?latest"), show()]);
    expect(await pins()).toHaveLength(2);
  });

  test("a newest head that cannot be read or fetched leaves the comments readable, and the next read stores it", async () => {
    const { origin, app, show, pins, setHead } = await pinnedSetup();
    await show();
    const readLatest = async (): Promise<number> =>
      (await app.request("/runs/r-1/pull-requests/alpha/threads?latest")).status;
    git(origin.source, "checkout", "-q", "feat");
    writeTree(origin.source, { "src/b.ts": "export const b = 1;\n" });
    git(origin.source, "add", ".");
    git(origin.source, "commit", "-qm", "more");
    git(origin.source, "push", "-q", origin.bare, "feat");
    const head = git(origin.source, "rev-parse", "HEAD");

    setHead(null);
    expect([await readLatest(), (await pins()).length]).toEqual([200, 1]);
    setHead(head);
    renameSync(origin.bare, `${origin.bare}-away`);
    expect([await readLatest(), (await pins()).length]).toEqual([200, 1]);
    renameSync(`${origin.bare}-away`, origin.bare);
    expect([await readLatest(), (await pins()).length]).toEqual([200, 2]);
  });

  test("SC9108: a new head that cannot be fetched logs no event and keeps the row's stored commits and the diff", async () => {
    const { origin, show, pins, stored, setHead } = await pinnedSetup();
    const first = await show();

    setHead("f".repeat(40));
    const again = await show();

    expect(again.head).toBe(origin.featSha);
    expect(again.patch).toBe(first.patch);
    expect(await pins()).toHaveLength(1);
    expect(await stored()).toEqual({
      repo: "o/alpha",
      mergeBase: origin.mainSha,
      head: origin.featSha,
    });
  });

  test("SC9109: with the checkout gone, the reply has the description, the pinned merge base and no diff", async () => {
    const { origin, show } = await pinnedSetup();
    await show();
    rmSync(origin.clone, { recursive: true, force: true });

    const gone = await show();

    expect(gone.checkout).toBe(false);
    expect(gone.patch).toBe("");
    expect(gone.files).toEqual([]);
    expect(gone.commits).toEqual([]);
    expect(gone.descriptionHtml).toMatch(/<h1[^>]*>Plan<\/h1>/);
    expect(gone.mergeBase).toBe(origin.mainSha);
  });

  test("with the run's worktree gone, the diff is read from the project's own checkout at the repository's place in the workspace", async () => {
    const origin = alphaOrigin();
    const storage = memoryStorage();
    const project = dirname(origin.clone);
    const workspace = tempDir("workspace");
    const removed = join(workspace, basename(origin.clone));
    const run = runRecord("r-1", project, "r-1");
    await seedPullRequestRun(storage, run, { alpha: removed }, [["alpha", ALPHA_URL]], {
      workspacePath: workspace,
    });
    const app = buildApp(storage, () => fakePullRequests([alphaPr(origin.featSha)]));

    const res = await app.request("/runs/r-1/pull-requests/alpha");

    const shown = (await res.json()) as Shown;
    expect(shown.checkout).toBe(true);
    expect(shown.files.map((file) => file.path)).toContain("src/a.ts");
  });

  test("SC9111: a failed gh view and an unreachable origin answer 502 with the command's error", async () => {
    const storage = memoryStorage();
    const origin = alphaOrigin();
    await storeRun(storage, "r-1", { alpha: origin.clone }, [["alpha", ALPHA_URL]]);
    const noPr = await buildApp(storage, () => fakePullRequests([])).request(
      "/runs/r-1/pull-requests/alpha",
    );
    expect(noPr.status).toBe(502);
    expect(await noPr.text()).toBe(`no pull request ${ALPHA_URL}`);

    git(origin.clone, "remote", "set-url", "origin", join(tempDir("nowhere"), "missing.git"));
    const app = buildApp(storage, () => fakePullRequests([alphaPr(origin.featSha)]));
    const unreachable = await app.request("/runs/r-1/pull-requests/alpha");
    expect(unreachable.status).toBe(502);
    expect(await unreachable.text()).toStartWith("git fetch failed");
  });
});

describe("GET /runs/:id/pull-requests/:repo/file", () => {
  test("SC9110: reads a file at the pinned merge base or head only", async () => {
    const { origin, app, show } = await pinnedSetup();
    const read = (commit: string, path: string) =>
      app.request(`/runs/r-1/pull-requests/alpha/file?${new URLSearchParams({ commit, path })}`);

    expect((await read(origin.mainSha, "src/a.ts")).status).toBe(404);

    await show();
    expect(await (await read(origin.mainSha, "src/a.ts")).text()).toBe(
      `${ALPHA_A_TS.join("\n")}\n`,
    );
    expect(await (await read(origin.featSha, "src/a.ts")).text()).toContain(
      "export const added = 1;",
    );
    expect((await read(origin.featSha, "docs/x.md")).status).toBe(404);
    const other = git(origin.clone, "rev-parse", "origin/main^{tree}");
    expect((await read(other, "src/a.ts")).status).toBe(404);
  });

  test("SC5: reads only the files the diff touches: a renamed file's old path at the base, its new path at the head", async () => {
    const { origin, app, show } = await pinnedSetup();
    const status = async (commit: string, path: string) =>
      (
        await app.request(
          `/runs/r-1/pull-requests/alpha/file?${new URLSearchParams({ commit, path })}`,
        )
      ).status;
    await show();
    const base = origin.mainSha;
    const head = origin.featSha;

    const cases = [
      ["the changed file at the base", base, "src/a.ts", 200],
      ["the changed file at the head", head, "src/a.ts", 200],
      ["the renamed file's old path at the base", base, "docs/x.md", 200],
      ["the renamed file's new path at the head", head, "docs/y.md", 200],
      ["a tracked file outside the diff at the head", head, "README.md", 404],
      ["a tracked file outside the diff at the base", base, "README.md", 404],
      ["the renamed file's new path at the base", base, "docs/y.md", 404],
      ["the renamed file's old path at the head", head, "docs/x.md", 404],
    ] as const;
    const answered = await Promise.all(
      cases.map(async ([name, commit, path]) => [name, await status(commit, path)]),
    );
    expect(answered).toEqual(cases.map(([name, , , code]) => [name, code]));
  });
});

describe("a picture in a pull request", () => {
  const BEFORE = new Uint8Array([0x89, 0x50, 0xff, 0x00, 0x01]);
  const AFTER = new Uint8Array([0x89, 0x50, 0xfe, 0x00, 0x02]);

  const openPictures = async () => {
    const origin = gitOrigin(
      "alpha",
      { "a.png": BEFORE, "same.png": BEFORE, "b.md": "b\n" },
      { "a.png": AFTER },
    );
    const storage = memoryStorage();
    await storeRun(storage, "r-1", { alpha: origin.clone }, [["alpha", ALPHA_URL]]);
    const app = buildApp(storage, () => fakePullRequests([alphaPr(origin.featSha)]));
    await app.request("/runs/r-1/pull-requests/alpha");
    const read = (commit: string, path: string, headers: Record<string, string> = {}) => {
      const query = new URLSearchParams({ commit, path });
      return app.request(`/runs/r-1/pull-requests/alpha/file?${query}`, { headers });
    };
    return { origin, read };
  };

  test("its bytes are read unchanged at the base and at the head, and so are those of one the pull request left alone, which a document may show", async () => {
    const { origin, read } = await openPictures();
    const readBytes = async (commit: string, path: string) => {
      const res = await read(commit, path);
      return [res.headers.get("content-type"), new Uint8Array(await res.arrayBuffer())];
    };
    expect(await readBytes(origin.mainSha, "a.png")).toEqual(["image/png", BEFORE]);
    expect(await readBytes(origin.featSha, "a.png")).toEqual(["image/png", AFTER]);
    expect(await readBytes(origin.featSha, "same.png")).toEqual(["image/png", BEFORE]);
    expect((await read(origin.featSha, "none.png")).status).toBe(404);
    expect((await read(origin.featSha, "b.md")).status).toBe(404);
  });

  test("a part of it is sent alone, one past its end is refused, and one the browser holds is not sent again", async () => {
    const { origin, read } = await openPictures();
    const part = await read(origin.featSha, "a.png", { range: "bytes=1-2" });
    expect([part.status, part.headers.get("content-range")]).toEqual([206, "bytes 1-2/5"]);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(AFTER.slice(1, 3));
    expect((await read(origin.featSha, "a.png", { range: "bytes=5-" })).status).toBe(416);
    const etag = part.headers.get("etag") ?? "";
    expect((await read(origin.featSha, "a.png", { "if-none-match": etag })).status).toBe(304);
  });
});

describe("GET /runs/:id/pull-requests/:repo/threads", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const AT = "2026-11-30T10:00:00Z";
  const HUNK = "@@ -1,4 +1,5 @@\n line1\n-line2\n+line2b\n+line3\n line4";
  const comment = (id: string, body = `comment ${id}`): PRComment => ({
    id,
    author: "sam",
    trusted: true,
    byYok: false,
    body,
    url: `${ALPHA_URL}#discussion_r${id}`,
    createdAt: AT,
  });
  type Thread = PRDiscussion["threads"][number];
  const thread = (fields: Partial<Thread>): Thread => ({
    id: "PRRT_1",
    path: "src/a.ts",
    line: 5,
    startLine: 3,
    originalLine: 5,
    side: "new",
    onFile: false,
    originalCommit: H2,
    diffHunk: HUNK,
    outdated: false,
    resolved: false,
    comments: [comment("11")],
    ...fields,
  });
  const review = (id: string, state: string, body: string) => {
    const { url: _, ...rest } = comment(id, body);
    return { ...rest, state };
  };

  // Run r-1 with alpha's pull request pinned at H2 (unless pin is false), its host answering read().
  const threadsSetup = async (
    read: () => PRDiscussion,
    options: Readonly<{ pin?: boolean; hostName?: IPullRequests["name"] }> = {},
  ) => {
    const storage = memoryStorage();
    const cwd = tempDir("run");
    await seedPullRequestRun(storage, runRecord("r-1", cwd, "r-1"), { alpha: tempDir("alpha") }, [
      ["alpha", ALPHA_URL],
    ]);
    if (options.pin !== false) {
      const run = { id: "r-1", cwd, name: "r-1" };
      await pinCommits(storage, run, "alpha", { mergeBase: H1, head: H2 });
    }
    let reads = 0;
    const app = buildApp(storage, () =>
      fakePullRequests([], options.hostName ?? "github", () => {
        reads += 1;
        return read();
      }),
    );
    const get = () => app.request("/runs/r-1/pull-requests/alpha/threads");
    const commentEvents = async (): Promise<readonly Event[]> =>
      (await storage.runs.readEvents("r-1")).filter((event) =>
        event.type.startsWith("artifact.comment."),
      );
    return { storage, cwd, get, commentEvents, reads: () => reads };
  };

  test("SC9205: keeps GitHub's own word on which threads are outdated, whatever commit they were made on, escapes raw HTML, drops wrapper reviews, and refuses Bitbucket without reading GitHub", async () => {
    const discussion: PRDiscussion = {
      threads: [
        thread({ id: "PRRT_NOW", originalCommit: H2 }),
        thread({ id: "PRRT_KEPT", originalCommit: H1, comments: [comment("31")] }),
        thread({ id: "PRRT_OLD", originalCommit: H2, outdated: true, comments: [comment("41")] }),
      ],
      comments: [comment("IC_1", "**bold** <script>alert(1)</script>")],
      reviews: [review("PRR_1", "COMMENTED", ""), review("PRR_2", "APPROVED", "")],
    };
    const { get } = await threadsSetup(() => discussion);
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as ThreadsBody;
    expect(body.threads.map(({ id, outdated }) => ({ id, outdated }))).toEqual([
      { id: "PRRT_NOW", outdated: false },
      { id: "PRRT_KEPT", outdated: false },
      { id: "PRRT_OLD", outdated: true },
    ]);
    const html = body.comments[0]?.html ?? "";
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(body.reviews.map((item) => item.id)).toEqual(["PRR_2"]);

    const bitbucket = await threadsSetup(() => discussion, { hostName: "bitbucket" });
    const refused = await bitbucket.get();
    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe("pull requests are shown for GitHub only");
    expect(bitbucket.reads()).toBe(0);
  });

  test("a pull request never pinned, as when its checkout was gone before the tab first opened, still answers its GitHub threads", async () => {
    const discussion: PRDiscussion = { threads: [thread({})], comments: [], reviews: [] };
    const { get } = await threadsSetup(() => discussion, { pin: false });
    const res = await get();
    expect(res.status).toBe(200);
    expect(((await res.json()) as ThreadsBody).threads.map((t) => t.id)).toEqual(["PRRT_1"]);
  });

  const discussed = (lineComments: readonly PRComment[]): PRDiscussion => ({
    threads: [
      thread({ comments: [...lineComments] }),
      thread({
        id: "PRRT_2",
        path: "src/b.ts",
        line: null,
        startLine: null,
        originalLine: null,
        onFile: true,
        diffHunk: "",
        comments: [comment("21")],
      }),
    ],
    comments: [comment("IC_1")],
    reviews: [review("PRR_1", "APPROVED", "ship it")],
  });

  test("SC9206: the first read logs each GitHub comment once, with its place and never its words, and writes no comment row", async () => {
    const { get, commentEvents, storage } = await threadsSetup(() =>
      discussed([comment("11"), comment("12")]),
    );
    expect((await get()).status).toBe(200);
    const events = await commentEvents();
    const shared = {
      platform: "github",
      audience: "team",
      file: ALPHA_URL,
      author: "sam",
      createdAt: AT,
    };
    const payloads = events.map((event) => ({ type: event.type, payload: event.payload }));
    expect(payloads).toEqual([
      {
        type: "artifact.comment.added",
        payload: {
          comments: [
            {
              id: "11",
              kind: "comment",
              ...shared,
              url: `${ALPHA_URL}#discussion_r11`,
              anchor: {
                repo: "alpha",
                path: "src/a.ts",
                side: "new",
                startLine: 3,
                endLine: 5,
                commit: H2,
                snippet: "+line2b\n+line3\n line4",
              },
            },
          ],
        },
      },
      {
        type: "artifact.comment.replied",
        payload: {
          id: "12",
          by: "user",
          ...shared,
          url: `${ALPHA_URL}#discussion_r12`,
          anchor: {
            repo: "alpha",
            path: "src/a.ts",
            side: "new",
            startLine: 3,
            endLine: 5,
            commit: H2,
            snippet: "+line2b\n+line3\n line4",
          },
        },
      },
      {
        type: "artifact.comment.added",
        payload: {
          comments: [
            {
              id: "21",
              kind: "global",
              ...shared,
              url: `${ALPHA_URL}#discussion_r21`,
              anchor: { repo: "alpha", path: "src/b.ts", commit: H2 },
            },
          ],
        },
      },
      {
        type: "artifact.comment.added",
        payload: {
          comments: [
            { id: "IC_1", kind: "global", ...shared, url: `${ALPHA_URL}#discussion_rIC_1` },
          ],
        },
      },
      {
        type: "artifact.comment.added",
        payload: { comments: [{ id: "PRR_1", kind: "global", ...shared }] },
      },
    ]);
    expect(JSON.stringify(payloads)).not.toContain('"text"');
    expect(await storage.comments.list("r-1")).toEqual([]);
  });

  const loggedIds = (events: readonly Event[]): readonly string[] =>
    events.flatMap((event) => {
      const payload = event.payload as { comments?: { id: string }[]; id?: string };
      return payload.comments?.map((item) => item.id) ?? [payload.id ?? ""];
    });

  test("SC9207: a GitHub comment already logged is never logged again", async () => {
    let lineComments = [comment("11"), comment("12")];
    const again = await threadsSetup(() => discussed(lineComments));
    await again.get();
    const first = (await again.commentEvents()).length;
    await again.get();
    expect((await again.commentEvents()).length).toBe(first);

    lineComments = [...lineComments, comment("13")];
    await again.get();
    const added = (await again.commentEvents()).slice(first);
    expect(added.map((event) => [event.type, loggedIds([event])])).toEqual([
      ["artifact.comment.replied", ["13"]],
    ]);

    const other = await threadsSetup(() => discussed([comment("11")]));
    const prior = await emitRunEvent(
      { id: "r-1", cwd: other.cwd, name: "r-1" },
      {
        type: "artifact.comment.added",
        source: "viewer",
        payload: {
          comments: [
            { id: "IC_1", kind: "global", platform: "github", audience: "team", file: ALPHA_URL },
          ],
        },
      },
      other.storage,
    );
    if (!prior.ok) throw new Error(prior.error);
    await other.get();
    expect(loggedIds(await other.commentEvents()).filter((id) => id === "IC_1")).toHaveLength(1);

    const racing = await threadsSetup(() => discussed([comment("11"), comment("12")]));
    await Promise.all([racing.get(), racing.get()]);
    const ids = loggedIds(await racing.commentEvents());
    expect([...ids].sort()).toEqual(["11", "12", "21", "IC_1", "PRR_1"]);
  });
});

describe("posting to GitHub", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const PR_URL = "https://github.com/o/r/pull/7";
  const AT = "2026-12-04T10:00:00Z";
  const GH_PR = {
    number: 7,
    url: PR_URL,
    state: "OPEN",
    title: "T",
    body: "",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: H2,
    isDraft: false,
    isCrossRepository: false,
  };
  const posted = (id: number, body: string) => ({
    id,
    node_id: `IC_${id}`,
    user: { login: "pat" },
    author_association: "MEMBER",
    body,
    html_url: `${PR_URL}#discussion_r${id}`,
    created_at: AT,
  });
  // GitHub's read of PR 7: one review thread whose first comment is 901
  const threadsPage = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "PRRT_1",
                isResolved: false,
                isOutdated: false,
                path: "src/a.ts",
                line: 12,
                originalStartLine: null,
                originalLine: 12,
                diffSide: "RIGHT",
                subjectType: "LINE",
                comments: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      databaseId: 901,
                      author: { login: "pat" },
                      authorAssociation: "MEMBER",
                      body: "Rename this",
                      url: `${PR_URL}#discussion_r901`,
                      createdAt: AT,
                      originalCommit: { oid: H1 },
                      diffHunk: "@@ -10,3 +10,3 @@\n a\n b\n+const a = 1;",
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };

  const ROLLUP = [
    {
      __typename: "CheckRun",
      name: "test",
      workflowName: "CI",
      status: "COMPLETED",
      conclusion: "FAILURE",
      detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
    },
  ];

  type Options = Readonly<{
    gated: boolean;
    github?: { id: number; login: string; token?: string } | null;
    hostName?: IPullRequests["name"];
    refuse?: boolean;
    interaction?: boolean;
    threadsFail?: boolean;
  }>;

  // Run r1 with app's PR 7 pinned at H2, behind a middleware that signs in u1 (unless github is
  // null and the server is ungated); gh is a fake that records every call it is given.
  const postSetup = async (options: Options) => {
    const storage = memoryStorage();
    const cwd = tempDir("run");
    const folder = tempDir("app");
    const policies = {
      values: { interaction: options.interaction ?? true, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    } as const;
    await seedPullRequestRun(
      storage,
      { ...runRecord("r1", cwd, "r1"), policies },
      { app: folder },
      [["app", PR_URL]],
    );
    await pinCommits(storage, { id: "r1", cwd, name: "r1" }, "app", { mergeBase: H1, head: H2 });
    const calls: string[] = [];
    const exec: Exec = async (_command, args) => {
      const joined = args.join(" ");
      calls.push(joined);
      const answer = (reply: unknown) => ({ code: 0, stdout: JSON.stringify(reply), stderr: "" });
      if (args[0] === "pr" && args[1] === "merge") {
        if (options.refuse === true) {
          return { code: 1, stdout: "", stderr: "Head branch was modified. Review and try again" };
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (joined.includes("statusCheckRollup")) return answer({ statusCheckRollup: ROLLUP });
      if (args[0] === "pr") {
        return answer(joined.includes("comments,reviews") ? { comments: [], reviews: [] } : GH_PR);
      }
      if (joined.includes("query=query")) {
        if (options.threadsFail === true) return { code: 1, stdout: "", stderr: "gh: HTTP 502" };
        return answer(threadsPage);
      }
      if (args[1] === "graphql") return answer({ data: {} });
      if (options.refuse === true) {
        return { code: 1, stdout: "", stderr: "gh: Validation Failed (HTTP 422)" };
      }
      return answer(
        args[1]?.endsWith("/replies") ? posted(903, "Thanks") : posted(901, "Rename this"),
      );
    };
    const envs: (Record<string, string> | undefined)[] = [];
    const { host } = fakeHost("");
    const deps: PullRequestDeps = {
      log: noopLogger,
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      sessions: memorySessionStore(),
      now: () => new Date(),
      storage,
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
      gitHost: async (dir, env) => {
        envs.push(env);
        if (options.hostName === "bitbucket")
          return { ok: true, value: fakePullRequests([], "bitbucket") };
        return openGitHost(dir, { exec });
      },
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: options.gated,
    };
    const github =
      options.github === undefined ? { id: 1, login: "u1", token: "tok-u1" } : options.github;
    const caller: Caller | undefined =
      github === null && !options.gated
        ? undefined
        : {
            userId: "u1",
            via: "cookie",
            user: { name: "U", email: "", accounts: github === null ? {} : { github } },
          };
    const app = new Hono<{ Variables: Vars }>()
      .use(async (c, next) => {
        c.set("caller", caller);
        await next();
      })
      .route("/", pullRequestRoutes(deps));
    const post = (path: string, body: unknown) =>
      app.request(`/runs/r1/pull-requests/app${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const commentEvents = async (): Promise<readonly Event[]> =>
      (await storage.runs.readEvents("r1")).filter((event) =>
        event.type.startsWith("artifact.comment."),
      );
    const posts = () =>
      calls.filter((call) => !call.startsWith("pr ") && !call.includes("query=query"));
    return { app, storage, post, calls, posts, envs, commentEvents };
  };

  const LINE_THREAD = {
    path: "src/a.ts",
    commit: H1,
    side: "new",
    startLine: null,
    line: 12,
    body: "Rename this",
    snippet: "const a = 1;",
  };

  test("SC9307: a gated server posts a line thread as the signed-in person, against the commit they saw, and logs it once", async () => {
    const { app, storage, post, calls, envs, commentEvents } = await postSetup({ gated: true });

    const res = await post("/threads", LINE_THREAD);

    expect(res.status).toBe(201);
    expect(((await res.json()) as { comment: PRComment }).comment.id).toBe("901");
    expect(envs).toEqual([{ GH_TOKEN: "tok-u1", GITHUB_TOKEN: "tok-u1" }]);
    expect(calls.find((call) => call.startsWith("api repos/o/r/pulls/7/comments"))).toContain(
      `-f commit_id=${H1}`,
    );
    const events = await commentEvents();
    expect(events.map((event) => [event.type, event.payload])).toEqual([
      [
        "artifact.comment.added",
        {
          comments: [
            {
              id: "901",
              kind: "comment",
              platform: "github",
              audience: "team",
              file: PR_URL,
              userId: "u1",
              url: `${PR_URL}#discussion_r901`,
              author: "pat",
              createdAt: AT,
              anchor: {
                repo: "app",
                path: "src/a.ts",
                side: "new",
                startLine: 12,
                endLine: 12,
                commit: H1,
                snippet: "const a = 1;",
              },
            },
          ],
        },
      ],
    ]);
    expect(await storage.comments.list("r1")).toEqual([]);

    expect((await app.request("/runs/r1/pull-requests/app/threads")).status).toBe(200);
    expect(await commentEvents()).toHaveLength(1);
  });

  test.each<[string, NonNullable<Options["github"]> | null]>([
    ["no GitHub account", null],
    ["a GitHub account with no token", { id: 1, login: "u1" }],
  ])(
    "SC9308: a gated server refuses a caller with %s, without gh or an event",
    async (_l, github) => {
      const { post, calls, envs, commentEvents } = await postSetup({ gated: true, github });
      const replies = await Promise.all([
        post("/threads", LINE_THREAD),
        post("/comments/55/replies", { body: "Thanks" }),
        post("/comments", { body: "Looks good" }),
        post("/threads/PRRT_1/resolve", { resolved: true }),
        post("/merge", { method: "squash", head: H2 }),
      ]);
      for (const res of replies) {
        expect(res.status).toBe(403);
        expect(await res.text()).toBe("connect your GitHub account to post");
      }
      expect(envs).toEqual([]);
      expect(calls).toEqual([]);
      expect(await commentEvents()).toEqual([]);
    },
  );

  test("SC9414: on a going run with interaction off, a GitHub line thread is still posted", async () => {
    const { post, posts } = await postSetup({ gated: true, interaction: false });

    const res = await post("/threads", LINE_THREAD);

    expect(res.status).toBe(201);
    expect(posts().some((call) => call.startsWith("api repos/o/r/pulls/7/comments"))).toBe(true);
  });

  test("SC9309: an ungated server posts with its own gh login and logs no userId", async () => {
    const { post, envs, commentEvents } = await postSetup({ gated: false, github: null });

    const res = await post("/comments", { body: "Looks good" });

    expect(res.status).toBe(201);
    expect(envs).toEqual([undefined]);
    const [event] = await commentEvents();
    expect(event?.payload).toEqual({
      comments: [
        {
          id: "IC_901",
          kind: "global",
          platform: "github",
          audience: "team",
          file: PR_URL,
          url: `${PR_URL}#discussion_r901`,
          author: "pat",
          createdAt: AT,
        },
      ],
    });
  });

  test("SC9310: replies log a replied event, resolving logs nothing, and bad input, refusals and Bitbucket get clear answers", async () => {
    const a = await postSetup({ gated: true });
    const replied = await a.post("/comments/55/replies", { body: "Thanks" });
    expect(replied.status).toBe(201);
    expect((await a.commentEvents()).map((event) => [event.type, event.payload])).toEqual([
      [
        "artifact.comment.replied",
        {
          id: "903",
          by: "user",
          platform: "github",
          audience: "team",
          file: PR_URL,
          userId: "u1",
          url: `${PR_URL}#discussion_r903`,
          author: "pat",
          createdAt: AT,
        },
      ],
    ]);

    const b = await postSetup({ gated: true });
    const resolved = await b.post("/threads/PRRT_1/resolve", { resolved: true });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toEqual({ resolved: true });
    expect(b.posts()).toEqual([expect.stringMatching(/resolveReviewThread.* -f id=PRRT_1$/s)]);
    expect(b.posts()[0]).not.toContain("unresolveReviewThread");
    expect(await b.commentEvents()).toEqual([]);

    const bad = await postSetup({ gated: true });
    const refused = await Promise.all([
      bad.post("/comments/abc/replies", { body: "Thanks" }),
      bad.post("/comments", { body: "  " }),
      bad.post("/threads", { ...LINE_THREAD, commit: "abc" }),
    ]);
    expect(refused.map((res) => res.status)).toEqual([400, 400, 400]);
    expect(bad.posts()).toEqual([]);

    const f = await postSetup({ gated: true, refuse: true });
    const failed = await f.post("/threads", LINE_THREAD);
    expect(failed.status).toBe(502);
    expect(await failed.text()).toContain("HTTP 422");
    expect(await f.commentEvents()).toEqual([]);

    const g = await postSetup({ gated: true, hostName: "bitbucket" });
    const bitbucket = await g.post("/comments", { body: "Looks good" });
    expect(bitbucket.status).toBe(404);
    expect(await bitbucket.text()).toBe("pull requests are shown for GitHub only");
  });

  test("SC7: a reply posted from the tab is logged with its thread's place; one in no thread, or after a failed threads read, with none", async () => {
    const replied = async (setup: Awaited<ReturnType<typeof postSetup>>) =>
      (await setup.commentEvents())
        .filter((event) => event.type === "artifact.comment.replied")
        .map((event) => event.payload);

    const inThread = await postSetup({ gated: true });
    expect((await inThread.post("/comments/901/replies", { body: "Thanks" })).status).toBe(201);
    const anchor = {
      repo: "app",
      path: "src/a.ts",
      side: "new",
      startLine: 12,
      endLine: 12,
      commit: H1,
      snippet: "+const a = 1;",
    };
    expect(await replied(inThread)).toEqual([expect.objectContaining({ anchor })]);

    const noThread = await postSetup({ gated: true });
    expect((await noThread.post("/comments/55/replies", { body: "Thanks" })).status).toBe(201);
    const [unanchored] = await replied(noThread);
    expect(unanchored).not.toHaveProperty("anchor");

    const failedRead = await postSetup({ gated: true, threadsFail: true });
    expect((await failedRead.post("/comments/901/replies", { body: "Thanks" })).status).toBe(201);
    const afterFailedRead = await replied(failedRead);
    expect(afterFailedRead).toHaveLength(1);
    expect(afterFailedRead[0]).not.toHaveProperty("anchor");
  });

  test("SC6: resolving a thread that is not this pull request's answers 404 with no GitHub write; its own thread resolves", async () => {
    const { post, posts } = await postSetup({ gated: true });
    const resolves = () => posts().filter((call) => call.includes("resolveReviewThread"));

    const other = await post("/threads/PRRT_9/resolve", { resolved: true });
    expect(other.status).toBe(404);
    expect(resolves()).toEqual([]);

    const own = await post("/threads/PRRT_1/resolve", { resolved: true });
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ resolved: true });
    expect(resolves()).toEqual([expect.stringMatching(/resolveReviewThread.* -f id=PRRT_1$/s)]);
  });

  test("the checks route gives each CI check on the pull request's head with a link to its run", async () => {
    const { app } = await postSetup({ gated: true });

    const res = await app.request("/runs/r1/pull-requests/app/checks");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      checks: [
        {
          name: "CI / test",
          state: "failed",
          url: "https://github.com/o/r/actions/runs/1/job/2",
          tookMs: null,
        },
      ],
    });
  });

  const mergeEvents = async (storage: IStorage): Promise<readonly Event[]> =>
    (await storage.runs.readEvents("r1")).filter(
      (event) => event.type === "forge.pull-request.merge-accepted",
    );

  test("SC1: a gated server merges as the signed-in person, by the method picked, pinned to the head they saw, and logs the merge once", async () => {
    const { post, calls, envs, storage } = await postSetup({ gated: true });

    const res = await post("/merge", { method: "rebase", head: H2 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    const merge = `pr merge --rebase --match-head-commit ${H2} -- ${PR_URL}`;
    expect(calls.slice(calls.indexOf(merge))).toEqual([merge]);
    expect(envs).toEqual([{ GH_TOKEN: "tok-u1", GITHUB_TOKEN: "tok-u1" }]);
    expect((await mergeEvents(storage)).map((event) => [event.source, event.payload])).toEqual([
      ["viewer", { repo: "app", url: PR_URL, method: "rebase", head: H2, userId: "u1" }],
    ]);
  });

  test("SC2: a merge with an unknown method or a short head is refused without gh; one GitHub refuses answers its words and logs no merge", async () => {
    const bad = await postSetup({ gated: true });
    const refused = await Promise.all([
      bad.post("/merge", { method: "fast-forward", head: H2 }),
      bad.post("/merge", { method: "merge", head: "abc" }),
    ]);
    expect(refused.map((res) => res.status)).toEqual([400, 400]);
    expect(bad.calls.filter((call) => call.startsWith("pr merge"))).toEqual([]);

    const f = await postSetup({ gated: true, refuse: true });
    const failed = await f.post("/merge", { method: "merge", head: H2 });
    expect(failed.status).toBe(502);
    expect(await failed.text()).toContain("Head branch was modified");
    expect(await mergeEvents(f.storage)).toEqual([]);
  });
});

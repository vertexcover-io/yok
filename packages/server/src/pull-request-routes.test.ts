import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IPullRequests, IStorage, PullRequest, WorkflowRun } from "@yok/sdk";
import { execWithTimeout, noopLogger } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import {
  ALPHA_A_TS,
  alphaOrigin,
  claudeOver,
  fakeHost,
  fakePullRequests,
  git,
  seedPullRequestRun,
  seedRun,
  writeTree,
} from "./fake-host.ts";
import { type PullRequestDeps, parseNumstat, pullRequestRoutes } from "./pull-request-routes.ts";

const tempDir = (prefix: string): string =>
  realpathSync(mkdtempSync(join(tmpdir(), `yok-${prefix}-`)));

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
  checkout: boolean;
}>;

// SC9107's setup: run r-1 over a clone of a local origin, with alpha's pull request at feat's head.
const pinnedSetup = async () => {
  const origin = alphaOrigin();
  const storage = memoryStorage();
  await storeRun(storage, "r-1", { alpha: origin.clone }, [["alpha", ALPHA_URL]]);
  let prs: readonly PullRequest[] = [alphaPr(origin.featSha)];
  const app = buildApp(storage, () => fakePullRequests(prs));
  const show = async (): Promise<Shown> => {
    const res = await app.request("/runs/r-1/pull-requests/alpha");
    if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
    return (await res.json()) as Shown;
  };
  const pins = async () =>
    (await storage.runs.readEvents("r-1")).filter((event) => event.type === "pull-request.pinned");
  const setHead = (head: string) => {
    prs = [alphaPr(head)];
  };
  return { origin, storage, app, show, pins, setHead };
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
    const app = buildApp(storage, () => fakePullRequests([], hostName));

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
  });
});

describe("GET /runs/:id/pull-requests/:repo", () => {
  test("SC9107: the first show pins merge base and head once, a new head moves the pin, and a merge keeps the diff", async () => {
    const { origin, storage, show, pins, setHead } = await pinnedSetup();

    const first = await show();
    expect(first.checkout).toBe(true);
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
    expect(await pins()).toHaveLength(1);
    expect((await storage.runs.readState("r-1"))?.pullRequestPins?.alpha).toEqual({
      url: ALPHA_URL,
      mergeBase: origin.mainSha,
      head: origin.featSha,
    });

    await show();
    expect(await pins()).toHaveLength(1);

    git(origin.source, "checkout", "-q", "feat");
    writeTree(origin.source, { "src/b.ts": "export const b = 1;\n" });
    git(origin.source, "add", ".");
    git(origin.source, "commit", "-qm", "more");
    git(origin.source, "push", "-q", origin.bare, "feat");
    const newHead = git(origin.source, "rev-parse", "HEAD");
    setHead(newHead);
    const moved = await show();
    expect(await pins()).toHaveLength(2);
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

  test("SC9108: a new head that cannot be fetched keeps the old pin and diff", async () => {
    const { origin, show, pins, setHead } = await pinnedSetup();
    const first = await show();

    setHead("f".repeat(40));
    const again = await show();

    expect(again.head).toBe(origin.featSha);
    expect(again.patch).toBe(first.patch);
    expect(await pins()).toHaveLength(1);
  });

  test("SC9109: with the checkout gone, the reply has the description, the pinned merge base and no diff", async () => {
    const { origin, show } = await pinnedSetup();
    await show();
    rmSync(origin.clone, { recursive: true, force: true });

    const gone = await show();

    expect(gone.checkout).toBe(false);
    expect(gone.patch).toBe("");
    expect(gone.files).toEqual([]);
    expect(gone.descriptionHtml).toMatch(/<h1[^>]*>Plan<\/h1>/);
    expect(gone.mergeBase).toBe(origin.mainSha);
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
});

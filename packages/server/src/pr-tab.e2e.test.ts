import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IStorage, PRComment, PRDiscussion, PullRequest, Result, WorkflowRun } from "@yok/sdk";
import { execWithTimeout, noopLogger } from "@yok/sdk";
import { appendRunEvent, memorySessionStore, memoryStorage, openStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import { websocket } from "hono/bun";
import type { Locator } from "playwright";
import type { Vars } from "./api.ts";
import { FOLDER_GONE } from "./chat.ts";
import { stopDeliveries } from "./delivery.ts";
import {
  alphaOrigin,
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  fakePullRequests,
  git,
  gitOrigin,
  seedPullRequestRun,
  writeTree,
} from "./fake-host.ts";
import type { Caller } from "./identity.ts";
import { type PullRequestDeps, pullRequestRoutes } from "./pull-request-routes.ts";
import { repoCodeRoutes } from "./repo-code.ts";
import { openPullRequestHost } from "./server.ts";
import {
  becomes,
  bringIntoView,
  DESIGN,
  evaluate,
  expectPage,
  ORCHESTRATE,
  openBrowser,
  openPhone,
  page,
  QUESTION_HOME,
  selectText,
  serveMermaid,
  tempDir,
  until,
  waitFor,
  wordsPlus,
} from "./test-browser.ts";
import { colours } from "./test-pages.ts";
import { viewerRoutes } from "./viewer.ts";
import { changesRoutes } from "./worktree-changes.ts";

openBrowser();

// These tests read a diff's old and new lines in columns of their own; a person's choice in a test
// still wins.
beforeEach(() =>
  page.addInitScript(() => {
    const key = "yok-viewer:diff-style";
    if (localStorage.getItem(key) === null) localStorage.setItem(key, "split");
  }),
);

const cardFor = (repo: string) => page.locator(`.pr-card[data-key="${repo}"]`);
const shownRepo = () => page.locator('.pr-card[aria-selected="true"]').getAttribute("data-key");
const refresh = () => page.locator('.pr-tools [aria-label="Refresh"]');
// GitHub's outdated threads, folded on the panel's Team side
const outdatedFold = () => page.locator("#threadsPanel details[data-fold=Outdated]");
const openResolved = () =>
  page.locator("#threadsPanel details[data-fold=Resolved] summary").click();
const openTeam = (): Promise<void> => page.locator("#threadsPanel [data-tab=team]").click();
const teamCards = () => page.locator("#threadsPanel .card.team");
const openThread = (card: Locator) => card.locator(".fold-line").click();
const pressReply = (card: Locator) =>
  card.getByRole("button", { name: "Reply", exact: true }).click();
const teamCard = (hasText: string) => page.locator("#threadsPanel .card.team", { hasText });

const toTeam = (): Promise<void> =>
  page.locator("#composerAudience").getByRole("radio", { name: "Team" }).click();

describe("PR tab in a browser", () => {
  const ALPHA_URL = "https://github.com/o/alpha/pull/3";
  const BETA_URL = "https://github.com/o/beta/pull/9";
  const GONE_URL = "https://github.com/o/alpha/pull/5";
  const ALPHA_BODY = [
    "# Why this change",
    "",
    "<img src=x onerror=alert(1)>",
    "",
    "![a chart](https://images.example/chart.png)",
    "",
    "See [the plain page](http://example.com/plain) and [the secure page](https://example.com/secure).",
  ].join("\n");
  const pullRequest = (repo: string, url: string, head: string, body: string): PullRequest => ({
    repo: `o/${repo}`,
    number: Number(url.split("/").at(-1)),
    url,
    state: "open",
    title: `Change ${repo}`,
    body,
    branch: "feat",
    base: "main",
    head,
    draft: false,
    fromFork: false,
    author: "ann",
  });
  const THREADS_URL = "https://github.com/o/alpha/pull/7";
  const NO_DIFF_URL = "https://github.com/o/alpha/pull/15";
  const DRAWN_URL = "https://github.com/o/alpha/pull/19";
  const DEEP_URL = "https://github.com/o/deep/pull/17";
  const BIG_URL = "https://github.com/o/big/pull/11";
  const H0 = "0".repeat(40);
  let origin = "";
  let goneClone = "";
  let stop: () => Promise<void> = async () => {};
  let prs: PullRequest[] = [];
  let threadsOrigin: ReturnType<typeof alphaOrigin> | null = null;
  let discussion: PRDiscussion = { threads: [], comments: [], reviews: [] };
  let discussionReads = 0;
  // why GitHub gives no comments, or null
  let discussionError: string | null = null;
  const readDiscussion = async (_pr: string): Promise<PRDiscussion> => discussion;
  let discussionOf = readDiscussion;
  let storage: IStorage;
  let postComment = async (_pr: string, _body: string): Promise<Result<PRComment>> => ({
    ok: false,
    error: "the fake host writes nothing",
  });

  const pullRequestRun = (id: string): WorkflowRun => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".yok", id, "artifacts"), { recursive: true });
    return {
      id,
      project: id,
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [],
      name: id,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
  };

  beforeAll(async () => {
    storage = memoryStorage();
    const alpha = alphaOrigin();
    const beta = gitOrigin(
      "beta",
      { "web/index.html": "<p>hi</p>\n" },
      { "web/page.css": "body { color: red; }\n" },
    );
    const gone = alphaOrigin();
    goneClone = gone.clone;
    threadsOrigin = alphaOrigin();
    const noDiff = alphaOrigin();
    rmSync(noDiff.clone, { recursive: true, force: true });
    const deep = gitOrigin(
      "deep",
      { "README.md": "# Deep\n" },
      {
        "packages/cli/src/a.ts": "export const a = 1;\n",
        "packages/core/src/index.ts": "export const i = 1;\n",
        "packages/core/src/workflow/done.ts": "export const d = 1;\n",
      },
    );
    const numbered = (count: number) =>
      Array.from({ length: count }, (_, i) => `export const n${i + 1} = ${i + 1};\n`).join("");
    const big = gitOrigin(
      "big",
      { "README.md": "# Big\n" },
      {
        "src/one.ts": numbered(3000),
        "src/two.ts": numbered(2000),
        "src/three.ts": numbered(1000),
        // a wrapped line is taller than the page reckons before it draws it
        ...Object.fromEntries(
          Array.from({ length: 40 }, (_, i) => [
            `src/wide${i + 10}.ts`,
            `// ${"a long line ".repeat(60)}\n`.repeat(200),
          ]),
        ),
        "src/last.ts": numbered(100),
      },
    );
    const longBody = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i + 1} of the summary.`,
    ).join("\n\n");
    prs = [
      pullRequest("alpha", ALPHA_URL, alpha.featSha, ALPHA_BODY),
      pullRequest("beta", BETA_URL, beta.featSha, "Beta's change."),
      pullRequest("alpha", GONE_URL, gone.featSha, ALPHA_BODY),
      pullRequest("alpha", THREADS_URL, threadsOrigin.featSha, "Threads."),
      pullRequest("alpha", NO_DIFF_URL, noDiff.featSha, "No diff."),
      pullRequest(
        "alpha",
        DRAWN_URL,
        alpha.featSha,
        "How it goes:\n\n```mermaid\nflowchart LR\n  Browser --> Server\n```",
      ),
      pullRequest("deep", DEEP_URL, deep.featSha, longBody),
      pullRequest("big", BIG_URL, big.featSha, "Big."),
    ];
    const repos = { alpha: alpha.clone, beta: beta.clone };
    await seedPullRequestRun(storage, pullRequestRun("none"), { alpha: alpha.clone }, []);
    await seedPullRequestRun(storage, pullRequestRun("two"), repos, [
      ["alpha", ALPHA_URL],
      ["beta", BETA_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("gone"), { alpha: gone.clone }, [
      ["alpha", GONE_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("threads"), { alpha: threadsOrigin.clone }, [
      ["alpha", THREADS_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("no-diff"), { alpha: noDiff.clone }, [
      ["alpha", NO_DIFF_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("drawn"), { alpha: alpha.clone }, [
      ["alpha", DRAWN_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("deep"), { deep: deep.clone }, [
      ["deep", DEEP_URL],
    ]);
    await seedPullRequestRun(storage, pullRequestRun("big"), { big: big.clone }, [
      ["big", BIG_URL],
    ]);
    // the threads PR again, with an agent question on src/a.ts:20 and its markdown answer
    await seedPullRequestRun(storage, pullRequestRun("asked"), { alpha: threadsOrigin.clone }, [
      ["alpha", THREADS_URL],
    ]);
    const askedRow = (await storage.artifacts.list("asked")).find(
      (row) => row.type === "pull-request",
    );
    const anchor = {
      repo: "alpha",
      path: "src/a.ts",
      side: "new",
      startLine: 20,
      endLine: 20,
      commit: threadsOrigin.featSha,
      snippet: "export const line20 = 2000;",
    } as const;
    await storage.comments.add(
      "asked",
      [
        {
          artifactId: askedRow?.id ?? null,
          audience: "agent",
          kind: "comment",
          text: "Why 2000?",
          anchor,
        },
      ],
      { runState: "finished" },
    );
    await storage.comments.reply("asked", "c1", {
      status: "answered",
      text: "**Bold** and `code`\n- one\n- two",
    });
    // a going run with a whole-run question on it
    await seedPullRequestRun(
      storage,
      {
        ...pullRequestRun("whole"),
        sessions: [{ agent: "claude", sessionId: "s1" }],
        terminal: "s1",
      },
      repos,
      [
        ["alpha", ALPHA_URL],
        ["beta", BETA_URL],
      ],
    );
    await storage.comments.add(
      "whole",
      [{ artifactId: null, audience: "agent", kind: "global", text: "Why two repos?" }],
      { runState: "running" },
    );
    const { host } = fakeHost("");
    const deps: PullRequestDeps = {
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      sessions: memorySessionStore(),
      log: noopLogger,
      now: () => new Date(),
      storage,
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
      gitHost: async () => ({
        ok: true,
        value: {
          ...fakePullRequests(prs),
          discussion: async (pr) => {
            discussionReads += 1;
            return discussionError === null
              ? { ok: true, value: await discussionOf(pr) }
              : { ok: false, error: discussionError };
          },
          post: (pr, body) => postComment(pr, body),
        },
      }),
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: false,
    };
    const app = new Hono()
      .route("/", viewerRoutes(deps))
      .route("/", pullRequestRoutes(deps))
      .route("/", changesRoutes(deps))
      .route("/", repoCodeRoutes(deps));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: app.fetch,
      websocket,
    });
    origin = `http://localhost:${server.port}`;
    stop = async () => {
      await server.stop(true);
      await storage.close();
    };
  });

  afterAll(() => stop());

  const openTab = async (
    run: string,
    tab: "description" | "code" | "as-opened" = "code",
  ): Promise<void> => {
    await page.goto(`${origin}/runs/${run}`);
    await page.locator("#tabPr").click();
    if (tab !== "as-opened") await page.locator(`.pr-tab[data-tab="${tab}"]`).click();
  };

  const diffBox = (path: string) =>
    page.locator(".diffbox").filter({ has: page.locator(`.file-fold code:text-is("${path}")`) });

  const titles = () => page.locator(".diffbox .file-fold code").allTextContents();

  test("the PR's files stand under their whole folders, one step to the right of them, and an open long summary shows whole with no scrollbar of its own", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openTab("deep");
    await page.locator(".pr-files .file-btn").first().waitFor();
    const lefts = (selector: string): Promise<number[]> =>
      page.locator(selector).evaluateAll((nodes) =>
        nodes.map((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return Math.round(range.getBoundingClientRect().left);
        }),
      );
    const folders = await page.locator(".pr-files button.folder").allTextContents();
    expect(folders[0]).toBe("packages/");
    expect(folders.every((folder) => folder.endsWith("/"))).toBe(true);
    // each folder stands one step right of the one it is in
    const [outer = 0] = await lefts(".pr-files button.folder");
    const [inner = 0] = await lefts(".pr-files .file-list .file-list button.folder");
    expect(inner).toBeGreaterThan(outer);

    await page.locator('.pr-tab[data-tab="description"]').click();
    const body = page.locator(".pr-desc-body");
    await expectPage(body).toContainText("Paragraph 60 of the summary.");
    const overflow = await body.evaluate((node) => node.scrollHeight - node.clientHeight);
    expect(overflow).toBeLessThanOrEqual(1);
  }, 30000);

  test("SC9113: the PR tab shows for a run with pull requests, and draws either PR's description, tree and side-by-side diff with no request off the server", async () => {
    const leaving: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(origin)) leaving.push(request.url());
    });

    const noneList = page.waitForResponse((res) => res.url().endsWith("/runs/none/pull-requests"));
    await page.goto(`${origin}/runs/none`);
    expect((await noneList).status()).toBe(200);
    await expectPage(page.locator("#tabPr")).toBeHidden();

    await openTab("two", "description");
    await expectPage(page.locator(".pr-card-name")).toHaveText(["alpha#3", "beta#9"]);
    expect(await shownRepo()).toBe("alpha");

    const description = page.locator(".pr-desc-body");
    await expectPage(cardFor("alpha")).toContainText("Change alpha");
    await expectPage(cardFor("alpha").locator(".pr-branch")).toHaveText(
      "feat into main · 1 commit · 3 files, +4 −1",
    );
    await expectPage(page.locator(".pr-about")).toHaveText("by ann · #3 on GitHub");
    await expectPage(description.locator("h1")).toHaveText("Why this change");
    await expectPage(description.locator("img")).toHaveCount(0);
    await expectPage(description.locator("[onerror]")).toHaveCount(0);
    const chart = description.locator("a", { hasText: "a chart" });
    await expectPage(chart).toHaveAttribute("href", "https://images.example/chart.png");
    await expectPage(description.locator("a", { hasText: "the plain page" })).toHaveCount(0);
    await expectPage(description).toContainText("the plain page");
    const secure = description.locator("a", { hasText: "the secure page" });
    await expectPage(secure).toHaveAttribute("href", "https://example.com/secure");
    await expectPage(secure).toHaveAttribute("target", "_blank");

    await page.locator('.pr-tab[data-tab="code"]').click();
    const tree = page.locator(".pr-files");
    await expectPage(tree.locator("button.folder")).toHaveText(["src/", "lib/", "docs/"]);
    await expectPage(tree.locator('.file-btn[title="src/a.ts"]')).toHaveText("a.ts+2−1");
    await expectPage(tree.locator('.file-btn[title="docs/y.md"]')).toHaveText("y.md+0−0");
    const src = tree.locator("button.folder", { hasText: "src" });
    await src.click();
    await expectPage(tree.locator('.file-btn[title="src/a.ts"]')).toBeHidden();
    await expectPage(src).toHaveAttribute("aria-expanded", "false");
    await src.click();
    await expectPage(tree.locator('.file-btn[title="src/a.ts"]')).toBeVisible();

    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await titles()).toEqual(["src/a.ts", "lib/tool.rb", "docs/y.md"]);
    const header = diffBox("src/a.ts").locator("[data-diffs-header]");
    expect(await header.evaluate((node) => getComputedStyle(node).position)).toBe("sticky");
    await expectPage(diffBox("src/a.ts").locator('pre[data-diff-type="split"] code')).toHaveCount(
      2,
    );
    const tokens = '[data-line] span[style*="--diffs-token"]';
    await expectPage(diffBox("src/a.ts").locator(tokens)).not.toHaveCount(0);
    await diffBox("lib/tool.rb").locator("[data-line]").first().waitFor();
    await expectPage(diffBox("lib/tool.rb").locator(tokens)).toHaveCount(0);

    await cardFor("beta").click();
    await until("[...document.querySelectorAll('.diffbox')].length === 1");
    expect(await titles()).toEqual(["web/page.css"]);

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator(".diffbox").first().waitFor();
    expect(await shownRepo()).toBe("beta");
    await becomes(() => evaluate("localStorage.getItem('yok-viewer:pull-request:two')"), "beta");
    // the run page already loads its web fonts from Google; the PR tab adds no other origin
    expect(
      leaving.filter((url) => !/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(url)),
    ).toEqual([]);
  }, 30000);

  test("a big pull request shows its code before GitHub's comments arrive, draws only the lines near the window, in colour, and jumps to a comment far down a file further on, or on a whole file", async () => {
    discussion = {
      threads: [
        prThread({
          id: "PRRT_FAR",
          path: "src/two.ts",
          startLine: null,
          line: 1800,
          originalLine: 1800,
        }),
        prThread({
          id: "PRRT_FILE",
          path: "src/last.ts",
          startLine: null,
          line: null,
          originalLine: null,
          onFile: true,
        }),
      ],
      comments: [],
      reviews: [],
    };
    const answered = Promise.withResolvers<void>();
    await page.route("**/pull-requests/big/threads*", async (route) => {
      await answered.promise;
      await route.fallback();
    });
    await openTab("big");
    const first = diffBox("src/one.ts").locator("[data-line]").first();
    await first.waitFor();
    await first.locator('span[style*="--diffs-token"]').first().waitFor();
    await expectPage(teamCards()).toHaveCount(0);
    const drawn = () => page.locator(".diffbox [data-line]").count();
    expect(await drawn()).toBeLessThan(300);

    answered.resolve();
    await openTeam();
    await page.locator(".card-context").filter({ hasText: "two.ts" }).click();
    const mark = page.locator('.diffbox [slot="annotation-additions-1800"] .code-mark.focus');
    await mark.waitFor();
    const place = await mark.boundingBox();
    const pane = await page.locator(".pr-body").boundingBox();
    if (place === null || pane === null) throw new Error("nothing on screen");
    expect(place.y).toBeGreaterThan(pane.y);
    expect(place.y + place.height).toBeLessThan(pane.y + pane.height);
    expect(await drawn()).toBeLessThan(300);

    await page.locator(".card-context").filter({ hasText: "last.ts" }).click();
    await page.locator(".file-threads .code-mark.focus").waitFor();
    await until(
      "(() => { const mark = document.querySelector('.file-threads .code-mark').getBoundingClientRect(); const pane = document.querySelector('.pr-body').getBoundingClientRect(); return mark.top >= pane.top && mark.bottom <= pane.bottom; })()",
    );
    await diffBox("src/last.ts").locator("[data-line]").first().waitFor();

    // in a narrow window the page scrolls, not the code's own pane
    await page.setViewportSize({ width: 800, height: 900 });
    await page.locator('.pr-files .file-btn[title="src/three.ts"]').click();
    await diffBox("src/three.ts").locator('[data-line="5"]').waitFor();
    expect(await drawn()).toBeLessThan(600);
  }, 60_000);

  test("SC9114: one column is remembered, folding and the tree open files, the panel icons switch, unchanged lines load, and a refresh draws one tab", async () => {
    await openTab("two");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    const aTs = diffBox("src/a.ts");
    await expectPage(aTs.locator("pre")).toHaveAttribute("data-diff-type", "split");

    const unified = page.locator('button[data-style="unified"]');
    await unified.click();
    await until(
      "[...document.querySelectorAll('.diffbox diffs-container')].flatMap((box) => [...box.shadowRoot.querySelectorAll('pre')]).every((pre) => pre.dataset.diffType === 'single')",
    );
    await expectPage(unified).toHaveAttribute("aria-pressed", "true");
    await page.reload();
    await page.locator("#tabPr").click();
    await aTs.locator("[data-line]").first().waitFor();
    await expectPage(aTs.locator("pre")).toHaveAttribute("data-diff-type", "single");
    await expectPage(page.locator('button[data-style="unified"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const foldAll = page.locator(".fold-all");
    await foldAll.click();
    await until(
      "[...document.querySelectorAll('.diffbox')].every((box) => !box.querySelector('diffs-container').shadowRoot.querySelector('pre'))",
    );
    await expectPage(foldAll).toHaveAttribute("aria-label", "Expand all");
    await page.locator('button[aria-label="Expand src/a.ts"]').click();
    await aTs.locator("pre").waitFor();
    await expectPage(diffBox("lib/tool.rb").locator("pre")).toHaveCount(0);

    await page.locator('.file-btn[title="lib/tool.rb"]').click();
    await diffBox("lib/tool.rb").locator("pre").waitFor();
    await until(
      "(() => { const box = [...document.querySelectorAll('.diffbox')][1].getBoundingClientRect(); const pane = document.querySelector('.pr-body').getBoundingClientRect(); return box.top >= pane.top - 1 && box.top < pane.bottom; })()",
    );

    // the icons after the layout pair: fold all, files
    const files = page.locator(".pr-code-only > .icon-btn").nth(1);
    await expectPage(files).toHaveAttribute("aria-label", "Hide files");
    await files.click();
    await expectPage(page.locator(".pr-files")).toBeHidden();
    await expectPage(files).toHaveAttribute("aria-label", "Show files");
    await files.click();
    await expectPage(page.locator(".pr-files")).toBeVisible();

    await expectPage(aTs.locator('[data-line="16"]')).toHaveCount(0);
    await aTs.getByRole("button", { name: "Show more lines above" }).click();
    await aTs.locator('[data-line="16"]').waitFor();

    await evaluate("import('/assets/pr-page.js').then((m) => m.refreshPullRequestTab())");
    await aTs.locator("[data-line]").first().waitFor();
    await expectPage(page.locator(".pr-bar")).toHaveCount(1);
    expect(await shownRepo()).toBe("alpha");
    expect(await titles()).toEqual(["src/a.ts", "lib/tool.rb", "docs/y.md"]);
  }, 30000);

  test("SC9115: with the checkout gone, the tab shows the description and says why there is no diff", async () => {
    await openTab("gone");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    rmSync(goneClone, { recursive: true, force: true });

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator(".pr-desc-body").waitFor();
    await expectPage(page.locator(".pr-desc-body h1")).toHaveText("Why this change");
    await expectPage(page.locator(".pr-diffs .empty")).toHaveText(
      "The checkout of alpha is gone, so its changes cannot be shown.",
    );
    // a count it cannot know is left out
    await expectPage(page.locator('.pr-tab[data-tab="commits"]')).toHaveText("Commits");
    await expectPage(cardFor("alpha").locator(".pr-branch")).toHaveText("feat into main");
    await page.locator('.pr-tab[data-tab="commits"]').click();
    await expectPage(page.locator(".pr-commits")).toHaveText(
      "The checkout of alpha is gone, so its commits cannot be shown.",
    );
  }, 30000);

  test("the tab opens on Description with the code controls hidden, Code shows the tree, diffs, counts and controls, and Refresh keeps the tab", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.removeItem("yok-viewer:pr-tab"));
    await openTab("two", "as-opened");
    await page.locator(".pr-tabs").waitFor();
    await expectPage(page.locator("#prPane")).toHaveAttribute("data-tab", "description");
    const tabs = page.locator(".pr-tabs .pr-tab");
    await expectPage(tabs).toHaveText(["Description", "Code 3 files", "Commits 1"]);
    await expectPage(page.locator(".pr-desc-body")).toBeVisible();
    await expectPage(page.locator(".pr-files")).toBeHidden();
    await expectPage(page.locator(".pr-code-only")).toBeHidden();

    await tabs.nth(1).click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    await expectPage(page.locator(".pr-desc-body")).toBeHidden();
    await expectPage(page.locator(".pr-files")).toBeVisible();
    await expectPage(page.locator('.pr-code-only [data-style="split"]')).toBeVisible();
    await expectPage(page.locator(".pr-code-only > .icon-btn")).toHaveCount(2);

    await refresh().click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    await expectPage(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expectPage(page.locator(".pr-desc-body")).toBeHidden();

    await cardFor("beta").click();
    await diffBox("web/page.css").waitFor();
    await expectPage(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  }, 30000);

  const prComment = (id: string, body: string, minutesAgo: number): PRComment => ({
    id,
    author: id === "IC_1" ? "eve" : "sam",
    trusted: true,
    byYok: false,
    body,
    url: `${THREADS_URL}#discussion_r${id}`,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  type Thread = PRDiscussion["threads"][number];
  const prThread = (fields: Partial<Thread>): Thread => ({
    id: "PRRT_RANGE",
    path: "src/a.ts",
    line: 20,
    startLine: 18,
    originalLine: 20,
    side: "new",
    onFile: false,
    originalCommit: threadsOrigin?.featSha ?? "",
    diffHunk:
      "@@ -17,4 +17,4 @@\n export const line17 = 17;\n export const line18 = 18;\n export const line19 = 19;\n-export const line20 = 20;\n+export const line20 = 2000;",
    outdated: false,
    resolved: false,
    comments: [prComment("11", "Why **2000**?", 90), prComment("12", "It is the new limit.", 30)],
    ...fields,
  });
  const rangeThread = () => prThread({});
  const markIn = (slot: string) => diffBox("src/a.ts").locator(`[slot="${slot}"] .code-mark`);
  const teamCount = () => page.locator("#threadsPanel [data-tab=team] .count").textContent();

  test("SC9608: a team comment under the description posts to GitHub as typed to the picked repository's PR, which the open tab shows, and the whole-run question stays under Whole run", async () => {
    const posted: (readonly [string, string])[] = [];
    let refuse = true;
    postComment = async (pr, body) => {
      posted.push([pr, body]);
      if (refuse) return { ok: false, error: "Resource not accessible by integration" };
      const comment = { ...prComment("IC_9", body, 0), url: `${BETA_URL}#issuecomment-9` };
      discussion = { ...discussion, comments: [...discussion.comments, comment] };
      return { ok: true, value: comment };
    };
    discussion = { threads: [], comments: [], reviews: [] };
    await page.goto(`${origin}/runs/whole`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:whole", "beta"));
    await openTab("whole");
    await page.locator(".diffbox").first().waitFor();

    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator("#prCommentBtn").click();
    await expectPage(page.locator("#composerTitle")).toHaveText("Comment on #9 · beta");
    await toTeam();
    await page.locator("#composerText").fill("Looks good overall.");
    await page.locator("#sendNowBtn").click();
    await page
      .locator("#composer .send-error", { hasText: "Resource not accessible by integration" })
      .waitFor();
    await expectPage(page.locator("#composerText")).toHaveValue("Looks good overall.");

    refuse = false;
    await page.locator("#sendNowBtn").click();
    await page.locator("#composer").waitFor({ state: "detached" });
    await page
      .locator("#threadsPanel .card.team.focus", { hasText: "Looks good overall." })
      // the stand-in GitHub gives both pull requests the same comments
      .first()
      .waitFor();
    expect(posted).toEqual([
      [BETA_URL, "Looks good overall."],
      [BETA_URL, "Looks good overall."],
    ]);
    expect((await storage.comments.list("whole")).map((c) => c.text)).toEqual(["Why two repos?"]);

    await refresh().click();
    await page.locator("#tabArtifacts").click();
    await page.locator("#threadsPanel [data-tab=agent]").click();
    await page.locator("#threadsPanel .card", { hasText: "Why two repos?" }).waitFor();
    await expectPage(page.locator("#threadsPanel .card")).toHaveCount(1);
    await expectPage(page.locator("#threadsPanel details[data-fold=Outdated]")).toHaveCount(0);
  }, 30000);

  // the link of a comment, opened as in a new browser tab
  const load = async (id: string, run = "asked") => {
    await page.goto("about:blank");
    await page.goto(`${origin}/runs/${run}#comments/${id}`);
  };
  // the mark under a comment's line, ringed
  const mark = (id: string) =>
    page.locator(`.diffbox .code-mark[data-cid="${id}"]`).and(page.locator(".focus"));
  const shows = async (id: string, side: "agent" | "team", words: string) => {
    const card = page.locator(`#threadsPanel .card[data-cid="${id}"]`);
    await expectPage(card.getByText(words)).toBeInViewport();
    await expectPage(card).toHaveClass(/focus/);
    await expectPage(page.locator(`#threadsPanel [data-tab=${side}]`)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expectPage(page.locator("#prPane")).toBeVisible();
  };

  test("a comment's address opens its line with its thread open beside it, for a question on code and for a GitHub thread, a review and a comment on the whole pull request, and one that is nowhere says so once GitHub was read", async () => {
    discussion = {
      threads: [
        prThread({ id: "PRRT_LINE", startLine: null }),
        prThread({
          id: "PRRT_OLD",
          originalCommit: H0,
          outdated: true,
          comments: [prComment("41", "Old remark.", 300), prComment("42", "Gone since.", 200)],
        }),
        prThread({
          id: "PRRT_DONE",
          resolved: true,
          comments: [prComment("51", "Settled remark.", 300), prComment("52", "Agreed.", 200)],
        }),
      ],
      comments: [prComment("IC_1", "Nice work.", 80)],
      reviews: [{ ...prComment("PRR_1", "Please split this.", 100), state: "CHANGES_REQUESTED" }],
    };
    const write = (id: string) => page.evaluate((to) => location.assign(`#comments/${to}`), id);

    await load("c1");
    await expectPage(mark("c1")).toBeInViewport();
    await shows("c1", "agent", "Bold");

    await load("PRRT_LINE");
    await expectPage(mark("PRRT_LINE")).toBeInViewport();
    await shows("PRRT_LINE", "team", "It is the new limit.");

    await write("c1");
    await expectPage(mark("c1")).toBeInViewport();
    await shows("c1", "agent", "Bold");
    await write("PRRT_LINE");
    await expectPage(mark("PRRT_LINE")).toBeInViewport();
    await shows("PRRT_LINE", "team", "It is the new limit.");

    // these have no line to go to
    await write("PRRT_OLD");
    await shows("PRRT_OLD", "team", "Gone since.");
    await write("PRRT_DONE");
    await shows("PRRT_DONE", "team", "Agreed.");
    await write("PRR_1");
    await shows("PRR_1", "team", "Please split this.");
    await load("IC_1");
    await shows("IC_1", "team", "Nice work.");

    // one made since the page read GitHub
    discussion = { ...discussion, comments: [prComment("IC_2", "One more thing.", 1)] };
    await write("IC_2");
    await shows("IC_2", "team", "One more thing.");

    const notice = page.locator(".notice");
    await write("PRRT_NONE");
    await expectPage(notice).toContainText("not on this run");
    await expectPage(page.locator("#overviewPane")).toBeVisible();
    await expectPage(page).toHaveURL(`${origin}/runs/asked`);
    discussionError = "GitHub is resting";
    try {
      await load("IC_2");
      await expectPage(notice).toContainText("GitHub is resting");
    } finally {
      discussionError = null;
    }
    await page.route("**/pull-requests", (route) =>
      route.fulfill({ status: 500, body: "the list is out of reach" }),
    );
    await load("IC_2");
    await expectPage(notice).toContainText("the list is out of reach");
    await page.unroute("**/pull-requests");
    // the address still names it, so a reload finds it
    await page.reload();
    await shows("IC_2", "team", "One more thing.");
  }, 60000);

  test("a reader who goes to another tab while GitHub is read for a comment's address stays there, and hears nothing of it", async () => {
    const held = Promise.withResolvers<PRDiscussion>();
    discussionOf = () => held.promise;
    discussionReads = 0;
    try {
      await load("IC_1");
      await waitFor(() => discussionReads > 0);
      await page.locator("#tabActivity").click();
      discussion = { threads: [], comments: [prComment("IC_1", "Nice work.", 80)], reviews: [] };
      held.resolve(discussion);
      await becomes(teamCount, "1");
      // the panel and the address share one read
      expect(discussionReads).toBe(1);
      await expectPage(page.locator("#activityPane")).toBeVisible();
      await expectPage(page.locator(".notice")).toHaveCount(0);
      await expectPage(page).toHaveURL(`${origin}/runs/asked#activity`);
    } finally {
      discussionOf = readDiscussion;
    }
  }, 30000);

  test("the address of a comment in the run's second repository opens that repository on its line", async () => {
    const onBeta = prThread({
      id: "PRRT_BETA",
      path: "web/page.css",
      line: 1,
      startLine: null,
      originalLine: 1,
      comments: [prComment("61", "Why red?", 90), prComment("62", "It stands out.", 30)],
    });
    discussion = { threads: [], comments: [], reviews: [] };
    discussionOf = async (pr) =>
      pr === BETA_URL ? { ...discussion, threads: [onBeta] } : discussion;
    try {
      await load("PRRT_BETA", "two");
      await expectPage(mark("PRRT_BETA")).toBeInViewport();
      await shows("PRRT_BETA", "team", "It stands out.");
      await becomes(shownRepo, "beta");
    } finally {
      discussionOf = readDiscussion;
    }
  }, 30000);

  test("SC9705: a GitHub thread and an agent question each leave a mark under their line and no card, their cards stand on the panel's Team and Agent sides, and Go to line rings the mark", async () => {
    discussion = {
      threads: [
        prThread({ id: "PRRT_LINE", startLine: null }),
        prThread({
          id: "PRRT_OLD",
          originalCommit: H0,
          outdated: true,
          comments: [prComment("41", "Old remark.", 300)],
        }),
      ],
      comments: [],
      reviews: [{ ...prComment("PRR_1", "Please split this.", 100), state: "CHANGES_REQUESTED" }],
    };
    await openTab("asked");

    const marks = markIn("annotation-additions-20");
    await marks.nth(1).waitFor();
    await expectPage(marks).toHaveText(["sam · 2", "You · 2"]);
    await expectPage(page.locator(".pr-pane .card.thread")).toHaveCount(0);

    await marks.nth(0).click();
    const github = page.locator("#threadsPanel .card.team.focus");
    await github.waitFor();
    await expectPage(github.locator(".card-place")).toHaveText("src/a.ts:20");
    await expectPage(github.locator(".who")).toHaveText(["sam", "sam"]);
    await expectPage(github.locator(".when").first()).toHaveText(/\d\d:\d\d$/);
    await expectPage(github.locator(".replies .msg .md p")).toHaveText("It is the new limit.");
    const review = teamCard("Please split this.");
    await expectPage(review.locator(".card-place")).toHaveText("Whole pull request");
    await expectPage(review.locator(".chip")).toHaveText("Changes requested");
    await expectPage(outdatedFold().locator("summary")).toHaveText("Outdated 1");
    await expectPage(outdatedFold()).not.toHaveAttribute("open");

    await marks.nth(1).click();
    const question = page.locator("#threadsPanel .card.agent.focus");
    await question.waitFor();
    await expectPage(question.locator(".who")).toHaveText(["You", "Agent"]);
    const answer = question.locator(".replies .msg.agent .md");
    await expectPage(answer.locator("strong")).toHaveText("Bold");
    await expectPage(answer.locator("code")).toHaveText("code");
    await expectPage(answer.locator("li")).toHaveText(["one", "two"]);

    // the thread, the outdated one and the review
    expect(await teamCount()).toBe("3");
    const entry = page.locator("#threadsPanel .card.thread.panel", { hasText: "Why 2000?" });
    await expectPage(entry.locator(".card-place")).toHaveText("a.ts:20");
    // its answer stands under it, so it needs no word
    await expectPage(entry.locator(".status")).toHaveCount(0);

    // O12: Go to line opens Code from Description, scrolls the mark into view and rings it
    await page.locator('.pr-tab[data-tab="description"]').click();
    const mark = marks.nth(1);
    await expectPage(mark).toBeHidden();
    await entry.locator(".card-context").click();
    await page.locator('.pr-tab[data-tab="code"][aria-selected="true"]').waitFor();
    await mark.and(page.locator(".focus")).waitFor();
    // the ring goes by itself, so the next press rings it again
    await mark.and(page.locator(":not(.focus)")).waitFor();
    await page.locator(".pr-body").evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
    await entry.locator(".card-context").click();
    await until(
      "(() => { const card = document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .code-mark.agent'); const pane = document.querySelector('.pr-body').getBoundingClientRect(); const box = card.getBoundingClientRect(); return card.classList.contains('focus') && box.top >= pane.top && box.bottom <= pane.bottom; })()",
    );
  }, 30000);

  test("SC9720 O44: on the PR tab, Resolve on agent question c1's card folds it and fades its mark, and a reload keeps both", async () => {
    discussion = { threads: [], comments: [], reviews: [] };
    try {
      await openTab("asked");
      const question = page.locator("#threadsPanel .card.agent", { hasText: "Why 2000?" });
      await openThread(question);
      await question.locator(".replies").waitFor();

      await question.locator(".card-foot button", { hasText: "Resolve" }).click();
      await openResolved();
      const folded = page.locator("#threadsPanel .card.agent.resolved");
      await folded.waitFor();
      const faded = markIn("annotation-additions-20").and(page.locator(".resolved"));
      await faded.waitFor();
      const looks = async () => ({
        messages: await folded.locator(".msg").count(),
        status: await folded.locator(".status").textContent(),
      });
      const resolved = { messages: 1, status: "Resolved · Answered" };
      expect(await looks()).toEqual(resolved);
      expect((await storage.comments.list("asked"))[0]?.status).toBe("answered");

      await page.reload();
      await openTab("asked");
      await openResolved();
      await folded.waitFor();
      await faded.waitFor();
      expect(await looks()).toEqual(resolved);
    } finally {
      await storage.comments.setResolved("asked", "c1", false);
    }
  }, 30000);

  test("SC9707 (SC9208): every GitHub comment stands on the panel's Team side, with Outdated folded last, with marks under the lines and above the file, and the tab counts all but the resolved", async () => {
    const imageRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://images.example/")) imageRequests.push(request.url());
    });
    let dialogs = 0;
    page.on("dialog", (dialog) => {
      dialogs += 1;
      void dialog.dismiss();
    });
    discussion = {
      threads: [
        rangeThread(),
        prThread({
          id: "PRRT_ONE",
          line: 41,
          startLine: null,
          originalLine: 41,
          resolved: true,
          comments: [prComment("21", "Fine.", 60)],
        }),
        prThread({
          id: "PRRT_FILE",
          path: "lib/tool.rb",
          line: null,
          startLine: null,
          originalLine: null,
          onFile: true,
          diffHunk: "",
          comments: [prComment("31", "Move this into src.", 50)],
        }),
        prThread({
          id: "PRRT_OLD",
          originalCommit: H0,
          outdated: true,
          comments: [prComment("41", "Old remark.", 300)],
        }),
      ],
      comments: [
        prComment(
          "IC_1",
          "<img src=x onerror=alert(1)> [bad](javascript:alert(1)) [good](https://example.com) ![a chart](https://images.example/chart.png) [![a shield](https://images.example/shield.svg)](https://ci.example/run)",
          120,
        ),
      ],
      reviews: [
        { ...prComment("PRR_1", "Looks right.\n\n- [x] Tried it", 100), state: "APPROVED" },
      ],
    };
    await openTab("threads");

    await markIn("annotation-additions-20").waitFor();
    await openTeam();
    const range = teamCard("src/a.ts:18-20").filter({ has: page.locator(".card-fold") });
    await openThread(range);
    await expectPage(range.locator(".card-place")).toHaveText("src/a.ts:18-20");
    await expectPage(range.locator(".who")).toHaveText(["sam", "sam"]);
    await expectPage(range.locator(".when").first()).toHaveText(/\d\d:\d\d$/);
    await expectPage(range.locator(".md strong")).toHaveText("2000");
    await expectPage(range.locator(".replies .md p")).toHaveText("It is the new limit.");
    await expectPage(range.locator(".card-foot button")).toHaveText(["Reply", "Resolve"]);

    await expectPage(markIn("annotation-additions-41")).toHaveAttribute("class", /resolved/);
    await openResolved();
    const one = teamCard("Fine.");
    await expectPage(one.locator(".md p")).toHaveText(["Fine."]);
    await expectPage(one.locator(".who")).toHaveText("sam");
    await expectPage(one.locator(".reply-box")).toHaveCount(0);
    await expectPage(one.locator(".status")).toHaveText("Resolved");
    await expectPage(one.locator(".card-foot button").first()).toHaveText("Unresolve");

    await expectPage(teamCard("Move this into src.").locator(".card-place")).toHaveText(
      "lib/tool.rb · whole file",
    );
    const above = await diffBox("lib/tool.rb").evaluate(
      (box) => box.previousElementSibling?.querySelector(".code-mark")?.textContent ?? "",
    );
    expect(above).toBe("sam");

    const top = teamCards().filter({
      has: page.locator(".card-place", { hasText: "Whole pull request" }),
    });
    await expectPage(top).toHaveCount(2);
    await expectPage(top.locator(".card-foot button")).toHaveText(["Reply", "Reply"]);
    const review = top.filter({ has: page.locator(".chip", { hasText: "Approved" }) });
    await expectPage(review.locator(".md p")).toHaveText("Looks right.");
    await expectPage(review.locator(".md input")).toBeChecked();
    await expectPage(review.locator(".md li")).toHaveCSS("list-style-type", "none");
    const unsafe = top.filter({ has: page.locator(".who", { hasText: "eve" }) });
    await expectPage(unsafe.locator("img")).toHaveCount(0);
    await expectPage(unsafe.locator("[onerror]")).toHaveCount(0);
    await expectPage(unsafe.locator("a", { hasText: "a chart" })).toHaveAttribute(
      "href",
      "https://images.example/chart.png",
    );
    await expectPage(unsafe.locator('a[href="https://ci.example/run"]')).toHaveText("a shield");
    await expectPage(unsafe.locator('a[href="https://images.example/shield.svg"]')).toHaveCount(0);
    expect(imageRequests).toEqual([]);
    await expectPage(unsafe.locator("a", { hasText: "bad" })).toHaveCount(0);
    await expectPage(unsafe).toContainText("bad");
    await expectPage(unsafe.locator("a", { hasText: "good" })).toHaveAttribute(
      "href",
      "https://example.com",
    );

    // all but the resolved thread
    expect(await teamCount()).toBe("5");

    const outdated = outdatedFold();
    await expectPage(outdated.locator("summary")).toHaveText("Outdated 1");
    await expectPage(outdated).not.toHaveAttribute("open");
    await outdated.locator("summary").click();
    const old = outdated.locator(".card.thread");
    await expectPage(old.locator(".card-place")).toHaveText(
      `src/a.ts:18-20 · commit ${H0.slice(0, 7)}`,
    );
    await expectPage(old.locator(".snippet")).toContainText("+export const line20 = 2000;");
    await expectPage(old.locator(".md p")).toHaveText("Old remark.");
    expect(dialogs).toBe(0);
  }, 30000);

  test("with no checkout to diff, each current GitHub thread's card on the Team side shows GitHub's snippet too, with its place, every reply and its Resolve button", async () => {
    discussion = {
      threads: [
        rangeThread(),
        prThread({
          id: "PRRT_FILE",
          path: "lib/tool.rb",
          line: null,
          startLine: null,
          originalLine: null,
          onFile: true,
          diffHunk: "",
          comments: [prComment("31", "Move this into src.", 50)],
        }),
      ],
      comments: [],
      reviews: [],
    };
    await openTab("no-diff");
    await page.locator(".pr-diffs .empty").waitFor();

    await openTeam();
    const cards = teamCards();
    await cards.first().waitFor();
    await expectPage(cards.locator(".card-place")).toHaveText([
      "src/a.ts:18-20",
      "lib/tool.rb · whole file",
    ]);
    const range = cards.filter({ hasText: "src/a.ts:18-20" });
    await expectPage(range.locator(".snippet")).toContainText("+export const line20 = 2000;");
    await openThread(range);
    await expectPage(range.locator(".md strong")).toHaveText("2000");
    await expectPage(range.locator(".replies .md p")).toHaveText("It is the new limit.");
    await expectPage(range.getByRole("button", { name: "Resolve" })).toHaveCount(1);
  }, 30000);

  test("a review written in GitHub's HTML reads as on GitHub: its pictures are links named by their alt text, its details fold, and no raw tag shows", async () => {
    const imageRequests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://images.example/")) imageRequests.push(request.url());
    });
    discussion = {
      threads: [],
      comments: [
        prComment(
          "IC_X",
          [
            '<picture><img alt="Medium" src="https://images.example/medium.svg" align="absmiddle"></picture> **Runs are misreported**',
            "",
            "<details><summary>Commands</summary>",
            "",
            "Re-review: `@xhawk-ai review again`",
            "",
            "</details>",
            "",
            '<sub>Reviewed by <a href="https://xhawk.example">XHawk</a></sub>',
          ].join("\n"),
          30,
        ),
      ],
      reviews: [],
    };
    // on every tab, before Code is opened
    await page.goto(`${origin}/runs/threads`);
    await openTeam();
    await expectPage(page.locator("#askBox")).toBeHidden();
    await page.locator("#seeAll").click();
    const card = teamCard("Runs are misreported");
    await card.waitFor();
    await expectPage(card.locator("a", { hasText: "Medium" })).toHaveAttribute(
      "href",
      "https://images.example/medium.svg",
    );
    await expectPage(card.locator("details summary")).toHaveText("Commands");
    await expectPage(card.locator("sub a", { hasText: "XHawk" })).toHaveAttribute(
      "href",
      "https://xhawk.example",
    );
    await expectPage(card).not.toHaveText(/<picture|<details|<sub/);
    await expectPage(card.locator("img")).toHaveCount(0);
    expect(imageRequests).toEqual([]);
  }, 30000);

  test("a mermaid block in the pull request's description and in a GitHub comment is a drawn diagram", async () => {
    await serveMermaid();
    const body = "Look:\n\n```mermaid\nflowchart LR\n  Queue --> Worker\n```";
    discussion = { threads: [], comments: [prComment("IC_D", body, 30)], reviews: [] };
    await openTab("drawn", "description");
    await page.locator(".pr-desc-body pre.mermaid svg", { hasText: "Server" }).waitFor();
    await openTeam();
    await teamCard("Look:").locator("pre.mermaid svg", { hasText: "Worker" }).waitFor();
  }, 30000);

  test("a press of Light mode recolours the code on screen, with no reload", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await openTab("drawn");
    const line = diffBox("src/a.ts").locator("[data-line]").first();
    await bringIntoView(line);
    const word = line.locator('span[style*="--diffs-token"]').first();
    const brightness = (): Promise<number> =>
      word.evaluate((node) => {
        const parts = getComputedStyle(node).color.match(/[\d.]+/g) ?? [];
        return parts.slice(0, 3).reduce((sum, part) => sum + Number(part), 0) / 3;
      });
    expect(await brightness()).toBeGreaterThan(127);
    await colours.button("Light").click();
    await becomes(async () => (await brightness()) < 127, true);
  }, 30000);

  test("the description links to the pull request on GitHub, in a new tab, and follows the repository picked", async () => {
    const link = page.locator(".pr-about a", { hasText: "on GitHub" });
    await openTab("threads");
    await expectPage(link).toHaveAttribute("href", THREADS_URL);
    await expectPage(link).toHaveAttribute("target", "_blank");
    await expectPage(link).toHaveAttribute("rel", "noreferrer");

    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "beta"));
    await openTab("two");
    await expectPage(link).toHaveAttribute("href", BETA_URL);
  }, 30000);

  test("SC9209: Refresh reads GitHub again and never polls; after a new head a thread stays under its lines while GitHub calls it current, and moves to Outdated once GitHub says so", async () => {
    const source = threadsOrigin;
    if (source === null) throw new Error("no threads origin");
    discussion = { threads: [rangeThread()], comments: [], reviews: [] };
    // the page reads them as it opens, unless the tab is open by then, which reads them itself
    const opened = page.waitForResponse(/\/threads\?latest$/);
    await page.goto(`${origin}/runs/threads`);
    await opened;
    const read = page.waitForResponse(/\/threads$/);
    await page.locator("#tabPr").click();
    await page.locator('.pr-tab[data-tab="code"]').click();
    await read;
    await markIn("annotation-additions-20").waitFor();
    await openTeam();
    discussionReads = 0;
    await refresh().click();
    await markIn("annotation-additions-20").waitFor();
    await page.waitForTimeout(3000);
    expect(discussionReads).toBe(1);

    git(source.source, "checkout", "-q", "feat");
    writeTree(source.source, { "src/b.ts": "export const b = 1;\n" });
    git(source.source, "add", ".");
    git(source.source, "commit", "-qm", "more");
    git(source.source, "push", "-q", source.bare, "feat");
    const newHead = git(source.source, "rev-parse", "HEAD");
    prs = prs.map((pr) => (pr.url === THREADS_URL ? { ...pr, head: newHead } : pr));

    await refresh().click();
    await diffBox("src/b.ts").waitFor();
    await markIn("annotation-additions-20").waitFor();
    await becomes(() => discussionReads, 2);
    await expectPage(outdatedFold()).toHaveCount(0);

    discussion = { ...discussion, threads: [prThread({ line: null, outdated: true })] };
    await refresh().click();
    await until("document.querySelector('#threadsPanel details[data-fold=Outdated]') !== null");
    await expectPage(page.locator(".diffbox [data-annotation-slot] .code-mark")).toHaveCount(0);
    const outdated = outdatedFold();
    await expectPage(outdated.locator("summary")).toHaveText("Outdated 1");
    await outdated.locator("summary").click();
    await expectPage(outdated.locator(".card-place")).toHaveText(
      `src/a.ts:18-20 · commit ${source.featSha.slice(0, 7)}`,
    );
    await expectPage(outdated.locator(".snippet")).toContainText("+export const line20 = 2000;");
  }, 30000);

  test("SC10: a question on the old side of a renamed file keeps the line as src/old.ts had it, filed under src/new.ts", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `export const n${i + 1} = ${i + 1};`);
    const renamed = gitOrigin(
      "renamed",
      { "src/old.ts": `${lines.join("\n")}\n` },
      {
        "src/old.ts": null,
        "src/new.ts": `${lines.map((l, i) => (i === 4 ? "export const n5 = 50;" : l)).join("\n")}\n`,
      },
    );
    const url = "https://github.com/o/alpha/pull/11";
    prs = [...prs, pullRequest("alpha", url, renamed.featSha, "Renames old.ts.")];
    const live = { sessions: [{ agent: "claude" as const, sessionId: "s1" }], terminal: "s1" };
    await seedPullRequestRun(
      storage,
      { ...pullRequestRun("renamed"), ...live },
      { alpha: renamed.clone },
      [["alpha", url]],
    );
    discussion = { threads: [], comments: [], reviews: [] };
    await openTab("renamed");
    const oldLine = diffBox("src/new.ts").locator('code[data-deletions] [data-column-number="5"]');
    await oldLine.waitFor();
    await bringIntoView(oldLine);
    const box = await oldLine.boundingBox();
    if (box === null) throw new Error("the old line 5 is not on screen");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await diffBox("src/new.ts").locator("[data-utility-button]").click();
    await page.locator("#composerText").fill("Why 5?");
    await page.keyboard.press("ControlOrMeta+Enter");

    for (let i = 0; i < 50 && (await storage.comments.list("renamed")).length === 0; i++) {
      await Bun.sleep(100);
    }
    const [asked] = await storage.comments.list("renamed");
    expect(asked?.anchor).toMatchObject({
      path: "src/new.ts",
      side: "old",
      snippet: "export const n5 = 5;",
    });
  }, 30000);

  test("SC10: when two loads of the PR tab overlap, only the one started last draws", async () => {
    const title = (text: string) => (pr: PullRequest) =>
      pr.url === ALPHA_URL ? { ...pr, title: text } : pr;
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const drawn = page.locator(".pr-bar");
    await drawn.waitFor();

    // the first view answer after this is read at once but handed to the page only when released
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = () => {};
    const read = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    let delivered: Promise<void> = Promise.resolve();
    let holding = true;
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      if (!holding) return route.continue();
      holding = false;
      const response = await route.fetch();
      delivered = held.then(() => route.fulfill({ response }));
      fetched();
      await delivered;
    });
    postComment = async (_pr, body) => ({ ok: true, value: prComment("IC_10", body, 0) });
    try {
      // the button goes while the tab reads, so the form is open and filled before Refresh; the
      // press is dispatched, since the form may lie over Refresh
      await page.locator('.pr-tab[data-tab="description"]').click();
      await page.locator("#prCommentBtn").click();
      await toTeam();
      await page.locator("#composerText").fill("Read it again.");
      await refresh().dispatchEvent("click");
      await read;
      prs = prs.map(title("Change alpha, read again"));
      await page.locator("#sendNowBtn").click();
      await cardFor("alpha").filter({ hasText: "read again" }).waitFor();

      release();
      await delivered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      await expectPage(cardFor("alpha")).toContainText("Change alpha, read again");
    } finally {
      prs = prs.map(title("Change alpha"));
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC10: when two re-reads of the run's pull requests overlap, the older list draws nothing once it arrives", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    await page.locator(".pr-bar").waitFor();

    // the list read the first post starts is read at once but handed to the page only when
    // released
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = () => {};
    const read = new Promise<void>((resolve) => {
      fetched = resolve;
    });
    let delivered: Promise<void> = Promise.resolve();
    let holding = false;
    await page.route("**/runs/two/pull-requests", async (route) => {
      if (!holding) return route.continue();
      holding = false;
      const response = await route.fetch();
      delivered = held.then(() => route.fulfill({ response }));
      fetched();
      await delivered;
    });
    let views = 0;
    await page.route("**/runs/two/pull-requests/alpha", (route) => {
      views += 1;
      return route.continue();
    });
    postComment = async (_pr, body) => ({ ok: true, value: prComment("IC_11", body, 0) });
    const comment = async (text: string, hold: boolean) => {
      await page.locator('.pr-tab[data-tab="description"]').click();
      await page.locator("#prCommentBtn").click();
      await toTeam();
      await page.locator("#composerText").fill(text);
      holding = hold;
      await page.locator("#sendNowBtn").click();
      await page.locator("#composer").waitFor({ state: "detached" });
    };
    try {
      await comment("First.", true);
      await read;
      await comment("Second.", false);
      for (let i = 0; i < 50 && views === 0; i++) await Bun.sleep(100);
      expect(views).toBe(1);

      release();
      await delivered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(views).toBe(1);
      await expectPage(page.locator(".pr-bar")).toBeVisible();
    } finally {
      release();
      await page.unroute("**/runs/two/pull-requests");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("a Refresh that the server does not answer keeps the cards and says why, and the next Refresh draws the code again", async () => {
    await openTab("two");
    await diffBox("src/a.ts").waitFor();
    const list = "**/runs/two/pull-requests";
    await page.route(list, (route) => route.abort());
    try {
      await refresh().click();
      await page.locator(".pr-detail .empty", { hasText: "did not answer" }).waitFor();
      await expectPage(page.locator(".pr-card")).toHaveCount(2);
    } finally {
      await page.unroute(list);
    }
    await refresh().click();
    await diffBox("src/a.ts").waitFor();
  }, 30000);

  test("Refresh on a run deleted meanwhile says so, and does not turn its GitHub pull requests into Bitbucket links", async () => {
    await openTab("two");
    await diffBox("src/a.ts").waitFor();
    const deleted = "**/runs/two/{pull-requests,changes}";
    await page.route(deleted, (route) => route.fulfill({ status: 404, body: "not found" }));
    try {
      await refresh().click();
      await page.locator(".pr-detail .empty", { hasText: "This run was deleted." }).waitFor();
      await expectPage(page.locator(".pr-card", { hasText: "Bitbucket" })).toHaveCount(0);
    } finally {
      await page.unroute(deleted);
    }
  }, 30000);

  test("SC5: a merge of alpha that GitHub accepts after the person picked beta leaves beta on screen, unmarked, and reads alpha again for its card alone", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered: Promise<void> = Promise.resolve();
    await page.route("**/runs/two/pull-requests/alpha/merge", async (route) => {
      answered = held.then(() => route.fulfill({ status: 200, json: {} }));
      await answered;
    });
    let views = 0;
    await page.route("**/runs/two/pull-requests/alpha", (route) => {
      views += 1;
      return route.continue();
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await cardFor("beta").click();
      await diffBox("web/page.css").waitFor();
      const viewsBefore = views;

      release();
      await answered;
      await waitFor(() => views === viewsBefore + 1);
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await titles()).toEqual(["web/page.css"]);
      expect(await shownRepo()).toBe("beta");
      await expectPage(
        page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }),
      ).toHaveCount(0);
      expect(views).toBe(viewsBefore + 1);
    } finally {
      release();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC6: a merge of alpha that GitHub accepts while a Refresh of alpha is still reading redraws alpha and says it is queued", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    const mergeHeld = Promise.withResolvers<void>();
    const mergeSent = Promise.withResolvers<void>();
    await page.route("**/runs/two/pull-requests/alpha/merge", async (route) => {
      mergeSent.resolve();
      await mergeHeld.promise;
      await route.fulfill({ status: 200, json: {} });
    });
    // only the Refresh's read is held; the redraw after the merge reads at once
    const readHeld = Promise.withResolvers<void>();
    const readSent = Promise.withResolvers<void>();
    let reads = 0;
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      reads += 1;
      if (reads > 1) return route.continue();
      const response = await route.fetch();
      readSent.resolve();
      await readHeld.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await mergeSent.promise;
      // the open confirm box covers Refresh while the merge is out
      await page.keyboard.press("Escape");
      await refresh().click();
      await readSent.promise;

      mergeHeld.resolve();
      await page
        .locator(".pr-outcome", { hasText: "Queued. GitHub merges it" })
        .waitFor({ timeout: 5000 });
      readHeld.resolve();
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      await expectPage(
        page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }),
      ).toHaveCount(1);
      expect(await shownRepo()).toBe("alpha");
      expect(reads).toBe(2);
    } finally {
      mergeHeld.resolve();
      readHeld.resolve();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC7: picking beta while alpha's redraw after a queued merge still reads its threads leaves beta's card without the queued line", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    const merge = page.locator(".pr-merge-main");
    await merge.waitFor();

    await page.route("**/runs/two/pull-requests/alpha/merge", (route) =>
      route.fulfill({ status: 200, json: {} }),
    );
    // the words that tell alpha's redraw from its first drawing
    const again = "Drawn again";
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      const response = await route.fetch();
      const json = { ...(await response.json()), descriptionHtml: `<p>${again}</p>` };
      await route.fulfill({ response, json });
    });
    // the redraw draws alpha's card, then waits on its threads
    const threadsHeld = Promise.withResolvers<void>();
    const threadsSent = Promise.withResolvers<void>();
    let answered: Promise<void> = Promise.resolve();
    await page.route("**/runs/two/pull-requests/alpha/threads", async (route) => {
      const response = await route.fetch();
      threadsSent.resolve();
      answered = threadsHeld.promise.then(() => route.fulfill({ response }).catch(() => {}));
      await answered;
    });
    try {
      await merge.click();
      await page.locator(".pr-confirm .primary").click();
      await threadsSent.promise;
      await page.locator(".pr-desc-body", { hasText: again }).waitFor({ state: "attached" });
      await cardFor("beta").click();
      await diffBox("web/page.css").waitFor();

      threadsHeld.resolve();
      await answered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await shownRepo()).toBe("beta");
      await expectPage(
        page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }),
      ).toHaveCount(0);
    } finally {
      threadsHeld.resolve();
      await page.unroute("**/runs/two/pull-requests/alpha/merge");
      await page.unroute("**/runs/two/pull-requests/alpha");
      await page.unroute("**/runs/two/pull-requests/alpha/threads");
    }
  }, 30000);
});

// gh as the PR tab's posts reach it: a bun script that logs each call (and the body file it names)
// to calls.jsonl, answers reads from state.json in the shapes discussion() parses, and stores each
// post there. A fail-next file holding N makes the next N REST posts fail as GitHub refuses one,
// and a hold file keeps every REST post waiting until it is removed, as a slow GitHub does.
const GH_SHIM = `#!${process.execPath}
const fs = require("node:fs");
const dir = process.env.GH_SHIM_DIR;
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8"));
const fields = {};
args.forEach((arg, i) => {
  if (args[i - 1] !== "-f" && args[i - 1] !== "-F") return;
  const at = arg.indexOf("=");
  fields[arg.slice(0, at)] = arg.slice(at + 1);
});
const body = fields.body?.startsWith("@") ? fs.readFileSync(fields.body.slice(1), "utf8") : null;
const tokens = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, fields, body, tokens }) + "\\n");
const say = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const save = () => fs.writeFileSync(dir + "/state.json", JSON.stringify(state));
const who = { author: { login: "pat" }, authorAssociation: "MEMBER" };
const url = state.pr.url;
if (args[0] === "pr" && args[1] === "merge") {
  if (state.merge === "refuse") {
    process.stderr.write("Pull request is not mergeable: the base branch policy prohibits the merge.");
    process.exit(1);
  }
  if (state.merge === "moved") {
    process.stderr.write("Head branch was modified. Review and try the merge again.");
    process.exit(1);
  }
  if (state.merge !== "queue") state.pr.state = "MERGED";
  save();
  process.exit(0);
}
if (args.some((arg) => arg.includes("mergeStateStatus"))) {
  const { state: open, isDraft } = state.pr;
  say({ state: open, isDraft, mergeStateStatus: isDraft ? "DRAFT" : "CLEAN", reviewDecision: "", statusCheckRollup: state.checks });
}
if (args.includes("statusCheckRollup")) say({ statusCheckRollup: state.checks });
if (args[0] === "pr") {
  if (!args.includes("comments,reviews")) say(state.pr);
  say({ comments: state.comments.map((c) => ({ ...who, ...c, url: url + "#" + c.id })), reviews: [] });
}
if (args[1] === "graphql") {
  if (fields.query.startsWith("query")) {
    const nodes = state.threads.map((t) => ({
      ...t,
      isOutdated: false,
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: t.comments.map((c) => ({ ...who, ...c, url: url + "#discussion_r" + c.databaseId })),
      },
    }));
    say({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
  }
  const thread = state.threads.find((t) => t.id === fields.id);
  thread.isResolved = !fields.query.includes("unresolveReviewThread");
  save();
  say({ data: {} });
}
while (fs.existsSync(dir + "/hold")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
if (fs.existsSync(dir + "/fail-next")) {
  const left = Number(fs.readFileSync(dir + "/fail-next", "utf8")) - 1;
  if (left > 0) fs.writeFileSync(dir + "/fail-next", String(left));
  else fs.rmSync(dir + "/fail-next");
  process.stderr.write("gh: Validation Failed (HTTP 422)");
  process.exit(1);
}
const id = state.next++;
const createdAt = new Date().toISOString();
const posted = { id, node_id: "IC_" + id, user: { login: "pat" }, author_association: "MEMBER", body, html_url: url + "#c" + id, created_at: createdAt };
const replyTo = /comments\\/(\\d+)\\/replies$/.exec(args[1]);
if (args[1].endsWith("/issues/7/comments")) {
  state.comments.push({ id: "IC_" + id, body, createdAt });
} else if (replyTo !== null) {
  state.threads.find((t) => t.comments[0].databaseId === Number(replyTo[1])).comments.push({ databaseId: id, body, createdAt, originalCommit: { oid: state.pr.headRefOid }, diffHunk: "" });
} else {
  const onFile = fields.subject_type === "file";
  const line = onFile ? null : Number(fields.line);
  state.threads.push({
    id: "PRRT_" + id, isResolved: false, path: fields.path, line,
    originalStartLine: fields.start_line === undefined ? null : Number(fields.start_line),
    originalLine: line, diffSide: fields.side ?? "RIGHT", subjectType: onFile ? "FILE" : "LINE",
    comments: [{ databaseId: id, body, createdAt, originalCommit: { oid: fields.commit_id }, diffHunk: "" }],
  });
}
save();
say(posted);
`;

describe("posting on the PR tab in a browser", () => {
  const PR_URL = "https://github.com/o/alpha/pull/7";
  type ShimCall = Readonly<{
    args: string[];
    fields: Record<string, string>;
    body: string | null;
    tokens: readonly (string | null)[];
  }>;
  const SERVER_GH = "server-gh-login";
  const PERSON_TOKEN = "tok-pat";
  const shellEnv = { ...process.env };
  type ShimThread = Readonly<{
    id: string;
    path: string;
    line: number;
    databaseId: number;
    body: string;
  }>;
  let origin = "";
  let shim = "";
  let featSha = "";
  let home = "";
  let alpha: ReturnType<typeof alphaOrigin>;
  let storage: IStorage;
  let typed: readonly string[] = [];
  let stop: () => Promise<void> = async () => {};
  let posting: WorkflowRun;
  // a going run's agent is alive and takes comments
  const LIVE = { sessions: [{ agent: "claude" as const, sessionId: "s1" }], terminal: "s1" };

  // Run ID over CLONE, with PR 7 and its own folder, whose agent takes comments as asking's does.
  const seedLiveRun = async (id: string, clone: string): Promise<void> => {
    await seedPullRequestRun(storage, { ...posting, ...LIVE, id, name: id }, { alpha: clone }, [
      ["alpha", PR_URL],
    ]);
    mkdirSync(join(posting.cwd, ".yok", id), { recursive: true });
  };

  // Resets GitHub as the shim holds it: PR 7 at feat's head with these threads and comments.
  const seedGitHub = (
    threads: readonly ShimThread[] = [],
    comments: readonly { id: string; body: string }[] = [],
    checks: readonly object[] = [],
    // pr's fields over PR 7's; merge "queue" leaves it open as a merge queue does, "refuse" fails,
    // "moved" fails the way GitHub does when the head moved after the merge was asked for
    {
      pr = {},
      merge = "merge",
    }: { pr?: object; merge?: "merge" | "queue" | "refuse" | "moved" } = {},
  ): void => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const state = {
      pr: {
        number: 7,
        url: PR_URL,
        state: "OPEN",
        title: "Posting",
        body: "",
        headRefName: "feat",
        baseRefName: "main",
        headRefOid: featSha,
        isDraft: false,
        isCrossRepository: false,
        author: { login: "ann" },
        ...pr,
      },
      threads: threads.map((t) => ({
        id: t.id,
        isResolved: false,
        path: t.path,
        line: t.line,
        originalStartLine: null,
        originalLine: t.line,
        diffSide: "RIGHT",
        subjectType: "LINE",
        comments: [
          {
            databaseId: t.databaseId,
            body: t.body,
            createdAt: at,
            originalCommit: { oid: featSha },
            diffHunk: "",
          },
        ],
      })),
      comments: comments.map((c) => ({ ...c, createdAt: at })),
      checks,
      merge,
      next: 1000,
    };
    writeFileSync(join(shim, "state.json"), JSON.stringify(state));
    writeFileSync(join(shim, "calls.jsonl"), "");
    rmSync(join(shim, "fail-next"), { force: true });
  };

  const shimCalls = (): readonly ShimCall[] =>
    readFileSync(join(shim, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as ShimCall);
  const posts = () => shimCalls().filter((call) => call.args[0] === "api");
  const lastMutation = () =>
    posts().findLast((call) => call.fields.query?.startsWith("mutation") === true)?.fields;

  beforeAll(async () => {
    // a file storage: the orchestrate command SC9416 spawns opens the same home's yok.db
    home = tempDir();
    storage = openStorage(home);
    alpha = alphaOrigin();
    featSha = alpha.featSha;
    shim = tempDir();
    writeFileSync(join(shim, "gh"), GH_SHIM, { mode: 0o755 });
    const cwd = tempDir();
    mkdirSync(join(cwd, ".yok", "posting", "artifacts"), { recursive: true });
    posting = {
      id: "posting",
      project: "posting",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [],
      name: "posting",
      terminal: null,
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await seedPullRequestRun(storage, posting, { alpha: alpha.clone }, [["alpha", PR_URL]]);
    await seedLiveRun("asking", alpha.clone);
    // quiet's agent asks nothing: its interaction policy is off
    const quietDir = join(cwd, ".yok", "quiet", "artifacts");
    mkdirSync(quietDir, { recursive: true });
    writeFileSync(join(quietDir, "design.md"), DESIGN);
    const policies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" as const },
    };
    await seedPullRequestRun(
      storage,
      { ...posting, ...LIVE, id: "quiet", name: "quiet", policies },
      { alpha: alpha.clone },
      [["alpha", PR_URL]],
      { files: ["artifacts/design.md"] },
    );
    const { id: designRow } = await storage.artifacts.ensureForPath("quiet", "artifacts/design.md");
    await storage.comments.add(
      "quiet",
      [{ artifactId: designRow, audience: "agent", kind: "global", text: "Why so short?" }],
      { runState: "running" },
    );
    // gone has ended, and has no folder
    const gone = { id: "gone", cwd, name: "gone" };
    await seedPullRequestRun(storage, { ...posting, ...LIVE, ...gone }, { alpha: alpha.clone }, [
      ["alpha", PR_URL],
    ]);
    const completed = { type: "workflow.completed", source: "test", payload: {} };
    const ended = await appendRunEvent(storage, gone, completed);
    if (!ended.ok) throw new Error(ended.error);
    const { host, calls } = fakeHost(EMPTY_BOX);
    typed = calls;
    const deps: PullRequestDeps = {
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      sessions: memorySessionStore(),
      log: noopLogger,
      now: () => new Date(),
      storage,
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
      // the server's own gitHost, over a server env whose gh is the shim, signed in as SERVER_GH
      gitHost: (dir, env = {}) => openPullRequestHost(dir, env, storage),
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: true,
    };
    Object.assign(process.env, {
      PATH: `${shim}:${process.env.PATH ?? ""}`,
      GH_SHIM_DIR: shim,
      GH_TOKEN: SERVER_GH,
      GITHUB_TOKEN: SERVER_GH,
    });
    const caller: Caller = {
      userId: "u1",
      via: "cookie",
      user: {
        name: "Pat",
        email: "",
        accounts: { github: { id: 1, login: "pat", token: PERSON_TOKEN } },
      },
    };
    const app = new Hono<{ Variables: Vars }>()
      .use(async (c, next) => {
        c.set("caller", caller);
        await next();
      })
      .route("/", viewerRoutes(deps))
      .route("/", pullRequestRoutes(deps))
      .route("/", changesRoutes(deps))
      .route("/", repoCodeRoutes(deps));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: app.fetch,
      websocket,
    });
    origin = `http://localhost:${server.port}`;
    stop = async () => {
      await server.stop(true);
      await storage.close();
    };
  });

  afterAll(() => {
    stopDeliveries();
    for (const key of ["PATH", "GH_SHIM_DIR", "GH_TOKEN", "GITHUB_TOKEN"]) {
      const value = shellEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return stop();
  });

  // The threads read redraws every diff, which would drop a line selection made before it lands.
  const threadsDrawnAfter = async (act: () => Promise<void>): Promise<void> => {
    const threads = page.waitForResponse((res) => res.url().endsWith("/threads"));
    await act();
    await threads;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  };

  const openTab = async (
    runId = "posting",
    tab: "description" | "code" = "code",
  ): Promise<void> => {
    await page.goto(`${origin}/runs/${runId}`);
    await threadsDrawnAfter(async () => {
      await page.locator("#tabPr").click();
      await page.locator(`.pr-tab[data-tab="${tab}"]`).click();
    });
  };

  const aTs = () =>
    page.locator(".diffbox").filter({ has: page.locator('.file-fold code:text-is("src/a.ts")') });

  const lineNumber = (line: number) =>
    aTs().locator(`code[data-additions] [data-column-number="${line}"]`);

  const dragLines = async (from: number, to: number): Promise<void> => {
    await bringIntoView(lineNumber(to));
    const start = await lineNumber(from).boundingBox();
    const end = await lineNumber(to).boundingBox();
    if (start === null || end === null) throw new Error("line numbers are not on screen");
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 5 });
    await page.mouse.up();
  };

  const composer = () => page.locator("#composer");
  const quote = () => page.locator("#composerQuote");

  const pressPlus = () => aTs().locator("[data-utility-button]").click();
  const pressPlusOf = async (line: number): Promise<void> => {
    await bringIntoView(lineNumber(line));
    await lineNumber(line).hover();
    await pressPlus();
  };
  const pickedLines = () => aTs().locator("code[data-additions] [data-line][data-selected-line]");

  test("SC3, SC9311: a line's + opens the comment box for it, or for all the lines picked by their numbers, which open nothing by themselves and carry over to no later comment, and for the team it posts the words as typed against the head shown, marks the lines and lists the thread on the panel's Team side", async () => {
    seedGitHub();
    // room for the box under the line it is opened on
    await page.setViewportSize({ width: 1280, height: 1100 });
    await openTab();
    await lineNumber(20).waitFor();

    // with nothing picked yet, a line's + offers that one line
    await pressPlusOf(19);
    await expectPage(quote()).toHaveText("src/a.ts, line 19");
    await page.keyboard.press("Escape");
    await expectPage(composer()).toHaveCount(0);

    // picked lines open nothing by themselves, and the + beside them takes them all
    const asksAbout = await page.locator("#askAnchor").textContent();
    expect(asksAbout).toStartWith("alpha:");
    await dragLines(18, 20);
    await expectPage(pickedLines()).toHaveCount(3);
    await expectPage(composer()).toHaveCount(0);
    await expectPage(page.locator("#askAnchor")).toHaveText(asksAbout ?? "");
    await pressPlus();
    await expectPage(quote()).toHaveText("src/a.ts, lines 18–20");
    await expectPage(pickedLines()).toHaveCount(3);

    // once the box is closed, the + of another line takes that line alone
    await page.locator("#composerCancel").click();
    await expectPage(pickedLines()).toHaveCount(0);
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");

    // a pick made while the box is open stays marked as the box moves to it
    await dragLines(18, 20);
    await pressPlus();
    await expectPage(quote()).toHaveText("src/a.ts, lines 18–20");
    await expectPage(pickedLines()).toHaveCount(3);
    await toTeam();
    await expectPage(page.locator("#sendNowBtn")).toHaveText("Post on GitHub ⌘↵");
    await composer().locator("textarea").fill("Rename this");
    await page.keyboard.press("ControlOrMeta+Enter");

    await aTs().locator('[slot="annotation-additions-20"] .code-mark').waitFor();
    await expectPage(composer()).toHaveCount(0);
    const listed = page.locator("#threadsPanel .card.team.focus", { hasText: "Rename this" });
    await listed.waitFor();
    await expectPage(listed.locator(".card-place")).toHaveText("src/a.ts:18-20");
    await expectPage(pickedLines()).toHaveCount(0);
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");
    const threadPosts = posts().filter((call) => call.args[1] === "repos/o/alpha/pulls/7/comments");
    expect(threadPosts).toHaveLength(1);
    expect(threadPosts[0]?.fields).toMatchObject({
      commit_id: featSha,
      path: "src/a.ts",
      start_line: "18",
      line: "20",
      side: "RIGHT",
    });
    expect(threadPosts[0]?.body).toBe("Rename this");
    expect(threadPosts[0]?.tokens).toEqual([PERSON_TOKEN, PERSON_TOKEN]);
    const reads = shimCalls().filter((call) => call.args.includes("comments,reviews"));
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads.flatMap((call) => call.tokens))).toEqual(new Set([SERVER_GH]));
  }, 30000);

  test("SC3: a drag over the code itself picks every line it passes, up or down, for the + to take, and leaves the words selected to copy, until a press with no drag", async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    await bringIntoView(lineNumber(20));
    const code = (line: number) => aTs().locator(`code[data-additions] [data-line="${line}"]`);
    const dragCode = async (from: number, to: number): Promise<void> => {
      const start = await code(from).boundingBox();
      const end = await code(to).boundingBox();
      if (start === null || end === null) throw new Error("the lines are not on screen");
      // on the first row of a line that wraps: between two rows there is no word to start from
      await page.mouse.move(start.x + 40, start.y + 10);
      await page.mouse.down();
      await page.mouse.move(end.x + 90, end.y + 10, { steps: 5 });
      await page.mouse.up();
    };

    await dragCode(18, 20);
    await expectPage(pickedLines()).toHaveCount(3);
    await becomes(() => page.evaluate(() => String(getSelection()).includes("line19")), true);
    await expectPage(composer()).toHaveCount(0);

    // a press with no drag takes the mark off, even on words still selected
    await code(19).click({ position: { x: 60, y: 10 } });
    await expectPage(pickedLines()).toHaveCount(0);

    await dragCode(20, 19);
    await expectPage(pickedLines()).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expectPage(pickedLines()).toHaveCount(0);

    // a press on words still selected would drag those
    await evaluate("getSelection().removeAllRanges()");
    await dragCode(20, 19);
    await pressPlus();
    await expectPage(quote()).toHaveText("src/a.ts, lines 19–20");
  }, 30000);

  test("SC3: lines picked after the page is drawn anew under an open box are cleared as that box closes", async () => {
    seedGitHub();
    await page.setViewportSize({ width: 1280, height: 1100 });
    await openTab();
    await lineNumber(20).waitFor();
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");

    await threadsDrawnAfter(() => refresh().click());
    await expectPage(composer()).toBeVisible();
    await dragLines(18, 20);
    await expectPage(pickedLines()).toHaveCount(3);
    await page.locator("#composerCancel").click();
    await expectPage(pickedLines()).toHaveCount(0);
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");
  }, 30000);

  test("SC3: lines picked on Code are cleared once a comment box for the whole pull request closes", async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    await dragLines(18, 20);
    await expectPage(pickedLines()).toHaveCount(3);
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator("#prCommentBtn").click();
    await expectPage(composer()).toBeVisible();
    await page.locator("#composerCancel").click();
    await page.locator('.pr-tab[data-tab="code"]').click();
    await lineNumber(20).waitFor();
    await expectPage(pickedLines()).toHaveCount(0);
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");
  }, 30000);

  test("SC3: lines picked on Code are cleared once a comment box opened on Artifacts closes, so the next line's + takes that line alone", async () => {
    seedGitHub();
    await openTab("quiet");
    await lineNumber(20).waitFor();
    await dragLines(18, 20);
    await expectPage(pickedLines()).toHaveCount(3);
    await page.locator("#tabArtifacts").click();
    await until("!!document.querySelector('#docRoot')");
    await selectText(false, "Start small");
    await wordsPlus().click();
    await expectPage(quote()).toHaveText("Start small");
    await page.locator("#composerCancel").click();
    await page.locator("#tabPr").click();
    await pressPlusOf(22);
    await expectPage(quote()).toHaveText("src/a.ts, line 22");
  }, 30000);

  test("SC4: on a touch screen, picking lines opens the comment box on them", async () => {
    seedGitHub();
    await openPhone();
    // a tablet, whose ask box stands beside the code
    await page.setViewportSize({ width: 1180, height: 820 });
    await openTab();
    const number = (line: number) =>
      aTs().locator(`[data-column-number="${line}"]:not([data-line-type="change-deletion"])`);
    await number(20).waitFor();
    await bringIntoView(number(19));
    const from = await number(18).boundingBox();
    const to = await number(20).boundingBox();
    if (from === null || to === null) throw new Error("the line numbers are not on screen");
    const finger = await page.context().newCDPSession(page);
    const at = (box: typeof from) => [{ x: box.x + box.width / 2, y: box.y + 10 }];
    await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
    await finger.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(to) });
    await finger.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expectPage(quote()).toHaveText("src/a.ts, lines 18–20");
  }, 30000);

  test("SC9312: a refused post stays in the composer with GitHub's error, and sending again posts the file thread and marks its file", async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    // the file thread and the conversation comment it falls back to are both refused
    writeFileSync(join(shim, "fail-next"), "2");

    await aTs().locator("button", { hasText: "Comment on file" }).click();
    await expectPage(page.locator("#composerTitle")).toHaveText("Comment on a.ts");
    await expectPage(quote()).toHaveText("src/a.ts");
    await toTeam();
    await composer().locator("textarea").fill("Whole file note");
    await page.locator("#sendNowBtn").click();
    await composer().locator(".send-error", { hasText: "HTTP 422" }).waitFor();
    await expectPage(composer().locator("textarea")).toHaveValue("Whole file note");
    await expectPage(page.locator(".file-threads .code-mark")).toHaveCount(0);

    await page.locator("#sendNowBtn").click();
    await teamCard("Whole file note").waitFor();
    await expectPage(composer()).toHaveCount(0);
    const above = await aTs().evaluate(
      (box) => box.previousElementSibling?.querySelectorAll(".code-mark").length,
    );
    expect(above).toBe(1);
    const filePosts = posts().filter((call) => call.fields.subject_type === "file");
    expect(filePosts).toHaveLength(2);
    expect(filePosts.every((call) => call.fields.line === undefined)).toBe(true);
    const restPosts = posts().filter((call) => call.args[1] !== "graphql");
    expect(restPosts.at(-1)?.fields.subject_type).toBe("file");
  }, 30000);

  test("SC9706 (SC9313): a person replies to, resolves and unresolves a review thread from the shared card, which folds the card, and answers a whole-PR comment", async () => {
    seedGitHub(
      [{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }],
      [{ id: "IC_1", body: "Ship it?" }],
    );
    await openTab();
    await openTeam();
    const card = teamCard("Why?");
    await pressReply(card);
    const box = card.locator(".reply-box");
    const widths = await card.evaluate((node) => ({
      card: node.clientWidth,
      box: node.querySelector(".reply-box")?.getBoundingClientRect().width ?? 0,
    }));
    expect(Math.abs(widths.box - widths.card)).toBeLessThanOrEqual(1);

    const input = box.getByRole("textbox", { name: "Reply to PRRT_1" });
    await expectPage(input).toHaveAttribute(
      "placeholder",
      /^Reply to \S+, or ask the agent about this line$/,
    );
    await input.fill("Because");
    await box.locator("button", { hasText: "Comment on GitHub" }).click();
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    const replies = posts().filter(
      (call) => call.args[1] === "repos/o/alpha/pulls/7/comments/55/replies",
    );
    expect(replies.map((call) => call.body)).toEqual(["Because"]);

    await card.locator(".card-foot button", { hasText: "Resolve" }).click();
    await openResolved();
    await expectPage(card.locator(".status")).toHaveText("Resolved");
    expect(lastMutation()?.id).toBe("PRRT_1");
    expect(lastMutation()?.query).toContain("resolveReviewThread");
    expect(lastMutation()?.query).not.toContain("unresolveReviewThread");
    await expectPage(card.locator(".md p")).toHaveText(["Why?"]);
    await openThread(card);
    await expectPage(card.locator(".md p")).toHaveText(["Why?", "Because"]);
    await expectPage(card.locator(".reply-box")).toHaveCount(0);

    await card.locator(".card-foot button", { hasText: "Unresolve" }).click();
    await card.locator(".reply-box").waitFor();
    expect(lastMutation()?.query).toContain("unresolveReviewThread");
    await expectPage(card.locator(".md p")).toHaveText(["Why?", "Because"]);

    const shipIt = teamCard("Ship it?");
    await pressReply(shipIt);
    await shipIt.locator(".reply-box input").fill("Yes");
    await shipIt.locator(".reply-box input").press("Enter");
    await teamCard("Yes").waitFor();
    const issuePosts = posts().filter((call) => call.args[1] === "repos/o/alpha/issues/7/comments");
    expect(issuePosts.map((call) => call.body)).toEqual(["Yes"]);
    await expectPage(shipIt.locator(".card-foot button")).toHaveCount(0);
  }, 30000);

  test("while a reply posts to GitHub its button reads Sending… and stays busy until the reply shows on the card", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    await openTeam();
    const card = teamCard("Why?");
    await pressReply(card);
    writeFileSync(join(shim, "hold"), "");
    try {
      await card.getByRole("textbox", { name: "Reply to PRRT_1" }).fill("Because");
      await card.locator(".reply-box button", { hasText: "Comment on GitHub" }).click();
      await card.locator('.reply-box button[aria-busy="true"]', { hasText: "Sending…" }).waitFor();
      await expectPage(card.locator(".reply-box button:enabled")).toHaveCount(0);
    } finally {
      rmSync(join(shim, "hold"), { force: true });
    }
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    await expectPage(card.locator(".reply-box button")).toHaveText([
      "Comment on GitHub",
      "Ask agent",
    ]);
    await expectPage(card.locator('[aria-busy="true"]')).toHaveCount(0);
  }, 30000);

  test("a refused reply shows GitHub's error until the person edits the reply, and a redraw does not bring the old error back", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    await openTeam();
    const card = teamCard("Why?");
    await pressReply(card);
    writeFileSync(join(shim, "fail-next"), "1");
    const input = card.getByRole("textbox", { name: "Reply to PRRT_1" });
    await input.fill("Because");
    await card.locator(".reply-box button", { hasText: "Comment on GitHub" }).click();
    const error = card.locator(".reply-box .send-error");
    await error.filter({ hasText: "HTTP 422" }).waitFor();

    await input.fill("Because it is");
    await expectPage(error).toHaveText("");

    await refresh().click();
    await card.getByRole("textbox", { name: "Reply to PRRT_1" }).waitFor();
    await expectPage(card.getByRole("textbox", { name: "Reply to PRRT_1" })).toHaveValue(
      "Because it is",
    );
    await expectPage(card.locator(".reply-box .send-error")).toHaveText("");
  }, 30000);

  test("SC9706 (SC9416): a person asks the run's agent about picked lines, reads its formatted answer in the panel, and a follow-up from the card is stored and answered without a reload or a post to GitHub", async () => {
    seedGitHub();
    await openTab("asking");
    await lineNumber(20).waitFor();

    await dragLines(18, 20);
    await pressPlus();
    await composer().locator("textarea").fill("Why a loop?");
    await page.keyboard.press("ControlOrMeta+Enter");

    await aTs().locator('[slot="annotation-additions-20"] .code-mark.agent').waitFor();
    const card = page.locator("#threadsPanel .card.agent", { hasText: "Why a loop?" });
    await expectPage(card.locator(".md p").first()).toHaveText("Why a loop?");
    await expectPage(card.locator(".card-place")).toHaveText("a.ts:18-20");
    expect(posts().filter((call) => call.args[1]?.endsWith("/comments"))).toEqual([]);

    await until(
      "document.querySelector('#threadsPanel .card.agent .awaited-words')?.textContent.startsWith('Waiting for a reply')",
    );
    const question = typed.find((call) => call.includes("Why a loop?")) ?? "";
    expect(question).toContain(`alpha:src/a.ts:18-20 (new side) at ${featSha}`);
    expect(question).toContain("    export const line20 = 2000;");
    expect(question).not.toContain("This is a question");

    const reply = Bun.spawn(
      [
        "bun",
        ...ORCHESTRATE,
        "comments",
        "reply",
        "--run-id",
        "asking",
        "--id",
        "c1",
        "--status",
        "answered",
        "--text",
        "Because.",
      ],
      {
        cwd: alpha.clone,
        env: { ...process.env, YOK_RUN_ID: undefined, YOK_HOME: home },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    expect(await reply.exited).toBe(0);
    const answer = card.locator(".replies .msg.agent");
    await answer.waitFor();
    await expectPage(answer.locator(".md p")).toHaveText("Because.");

    await pressReply(card);
    const followUp = card.getByRole("textbox", { name: "Reply to c1" });
    await followUp.fill("And why not a map?");
    await followUp.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await until("document.querySelector('[aria-label=\"Reply to c1\"]')?.value === ''");
    const [asked] = await storage.comments.list("asking");
    const followUps = asked?.thread.filter((entry) => entry.text === "And why not a map?");
    expect(followUps).toHaveLength(1);

    await storage.comments.reply("asking", "c1", {
      status: "answered",
      text: "A map **allocates**.",
    });
    await card.locator(".replies .msg.agent strong", { hasText: "allocates" }).waitFor();
    await expectPage(card.locator(".replies .msg .md p")).toHaveText([
      "Because.",
      "And why not a map?",
      "A map allocates.",
    ]);
    expect(posts().filter((call) => /\/(comments|replies)$/.test(call.args[1] ?? ""))).toEqual([]);
  }, 60000);

  test("a person asks the agent about a review comment's line from its card, which posts nothing to GitHub, and on an ended run whose folder is gone that button is off with the reason", async () => {
    const thread = { id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" };
    seedGitHub([thread]);
    await seedLiveRun("thread-ask", alpha.clone);
    await openTab("thread-ask");
    await openTeam();
    const card = teamCard("Why?");
    await pressReply(card);
    const box = card.getByRole("textbox", { name: "Reply to PRRT_1" });
    await box.fill("Is this a real limit?");
    await card.locator(".reply-box button", { hasText: "Ask agent" }).click();
    const question = page.locator("#threadsPanel .card.agent.focus", {
      hasText: "Is this a real limit?",
    });
    await question.waitFor();
    await expectPage(question.locator(".card-place")).toHaveText("a.ts:18");
    await waitFor(() => typed.some((call) => call.includes("Is this a real limit?")));
    await openTeam();
    await expectPage(box).toHaveValue("");
    await expectPage(box).toBeEnabled();
    expect(posts().filter((call) => /\/(comments|replies)$/.test(call.args[1] ?? ""))).toEqual([]);

    await openTab("gone");
    await openTeam();
    await pressReply(card);
    const ways = card.locator(".reply-box");
    await expectPage(ways.locator("button", { hasText: "Ask agent" })).toBeDisabled();
    await expectPage(ways.locator(".hint")).toHaveText(FOLDER_GONE);
    await expectPage(ways.locator("button", { hasText: "Comment on GitHub" })).toBeEnabled();
  }, 60000);

  test("a person comments to the agent on a whole pull request, which reaches the agent with the pull request's address, stands on the panel's Agent side and posts nothing to GitHub", async () => {
    seedGitHub();
    await seedLiveRun("whole-ask", alpha.clone);
    await openTab("whole-ask");
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator("#prCommentBtn").click();
    await composer().locator("textarea").fill("Split this up?");
    await page.locator("#sendNowBtn").click();
    const listed = page.locator("#threadsPanel .card.agent.focus", { hasText: "Split this up?" });
    await listed.waitFor();
    await expectPage(listed.locator(".card-place")).toHaveText("alpha:feat");
    await waitFor(() => typed.some((call) => call.includes("alpha on branch feat")));
    expect(posts().filter((call) => call.args[1]?.endsWith("/comments"))).toEqual([]);
  }, 60000);

  test("in a narrow window, side by side, a comment under a line leaves both sides of the code the same width", async () => {
    const body = "Why?";
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body }]);
    await page.setViewportSize({ width: 1100, height: 720 });
    await openTab();
    await aTs().locator('[slot="annotation-additions-18"] .code-mark').waitFor();
    // a mark is small, so something wide stands in its place
    await page.addStyleTag({ content: ".code-mark { min-width: 400px; }" });
    const widthOf = (selector: string) =>
      aTs()
        .locator(selector)
        .first()
        .evaluate((box) => Math.round(box.getBoundingClientRect().width));
    // a line measured as the code is drawn anew has no width
    await becomes(async () => {
      const [mark, old, added] = await Promise.all([
        widthOf(".code-mark"),
        widthOf("code[data-deletions] [data-line]"),
        widthOf("code[data-additions] [data-line]"),
      ]);
      return mark >= 400 && old > 80 && Math.abs(old - added) <= 1;
    }, true);
  }, 30000);

  test("a GitHub thread in the panel answers from there, and Go to line shows it in the code", async () => {
    const thread = { id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" };
    seedGitHub([thread]);
    await openTab();
    await page.locator("#threadsPanel [data-tab=team]").click();
    const listed = page.locator("#threadsPanel .card.team", { hasText: "Why?" });
    await listed.waitFor();
    await page.locator("#tabArtifacts").click();
    // on another tab it stands in the list of all, and its place leads back to the line
    await page.locator("#seeAll").click();
    await listed.locator(".card-context").click();
    await aTs().locator('[slot="annotation-additions-18"] .code-mark.focus').waitFor();
    await listed.getByRole("button", { name: "Reply" }).click();
    await listed.getByRole("textbox", { name: "Reply to PRRT_1" }).fill("A limit.");
    await listed.getByRole("button", { name: "Comment on GitHub" }).click();
    await listed.locator(".replies", { hasText: "A limit." }).waitFor();
  }, 60000);

  test("on an ended run whose folder is gone, the composer opens on Team with its Agent option struck out and the reason", async () => {
    seedGitHub();
    await openTab("gone");
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator("#prCommentBtn").click();
    const option = (name: string) => page.locator("#composerAudience").getByRole("radio", { name });
    await expectPage(option("Agent")).toBeDisabled();
    await expectPage(option("Team")).toBeChecked();
    const struck = page.locator("#composerAudience label", { hasText: "Agent" });
    await expectPage(struck).toHaveAttribute("title", FOLDER_GONE);
    expect(
      await struck.locator("span").evaluate((el) => getComputedStyle(el).textDecorationLine),
    ).toBe("line-through");
    await becomes(
      async () => (await page.locator("#composerAgentOff").textContent())?.trim(),
      "The agent isn't taking comments: this run's folder is gone",
    );
  }, 60000);

  test("SC9417: on a going run with interaction off, the composer takes a comment for the agent, a team comment stands on the Team side, and an agent comment takes a reply", async () => {
    seedGitHub();
    await page.goto(`${origin}/runs/quiet#artifacts/design.md`);
    await until("!!document.querySelector('#docRoot')");
    await selectText(false, "one file per run");
    await wordsPlus().click();
    await expectPage(page.locator("#composerAgentOff")).toHaveCount(0);
    const toAgent = page.locator("#composerAudience").getByRole("radio", { name: "Agent" });
    await expectPage(toAgent).toBeChecked();
    const use = page.locator("#composer .message-use");
    await expectPage(use).toHaveText("The agent is working. It will see your message right away.");
    await page.fill("#composerText", "Smaller still?");
    await page.keyboard.press("Control+Enter");
    await page.locator("#threadsPanel .card.agent", { hasText: "Smaller still?" }).waitFor();
    await waitFor(() => typed.some((call) => call.includes("Smaller still?")));

    await selectText(false, "Start small");
    await wordsPlus().click();
    await toTeam();
    await expectPage(use).toBeHidden();
    await expectPage(page.locator("#sendNowBtn")).toHaveText("Post for team ⌘↵");
    await page.fill("#composerText", "Looks right");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=team]')?.getAttribute('aria-selected') === 'true'",
    );
    await until(
      "document.querySelector('#threadsPanel [data-tab=team] .count')?.textContent === '1'",
    );
    const team = page.locator("#threadsPanel .card", { hasText: "Looks right" });
    await expectPage(team).toHaveAttribute("class", /team/);
    await expectPage(team).not.toHaveAttribute("class", /agent/);

    await page.click("#threadsPanel [data-tab=agent]");
    const agentCard = page.locator("#threadsPanel .card", { hasText: "Why so short?" });
    if ((await agentCard.locator(".fold-line").count()) > 0) await openThread(agentCard);
    await pressReply(agentCard);
    await expectPage(agentCard.getByRole("textbox")).toBeEnabled();
  }, 60000);

  test("SC9: a teammate's words show their login and the viewer's show You; the ask box sends once while a send is out, and keeps its words after a failed one", async () => {
    seedGitHub();
    const cwd = tempDir();
    const artifacts = join(cwd, ".yok", "names", "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "design.md"), DESIGN);
    const run: WorkflowRun = {
      id: "names",
      project: "names",
      workflow: "w",
      workflowPath: "/w.yaml",
      inputs: {},
      cwd,
      sessions: [{ agent: "claude", sessionId: "s1" }],
      name: "names",
      terminal: "s1",
      config: null,
      tiers: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await seedPullRequestRun(storage, run, { alpha: alpha.clone }, [["alpha", PR_URL]], {
      files: ["artifacts/design.md"],
    });
    await storage.users.importUser("u2", {
      name: "Bo",
      email: "",
      github: { id: 2, login: "bo" },
    });
    const { id: artifactId } = await storage.artifacts.ensureForPath(
      "names",
      "artifacts/design.md",
    );
    const teamNote = { artifactId, audience: "team", kind: "global", text: "Ship it?" } as const;
    await storage.comments.add("names", [teamNote], { userId: "u2", runState: "running" });
    await storage.comments.addUserReply("names", "c1", "Yes, today.", {
      userId: "u1",
      runState: "running",
    });

    await page.goto(`${origin}/runs/names#artifacts/design.md`);
    await page.locator("#tabArtifacts").click();
    await until("!!document.querySelector('#docRoot')");
    await page.click("#threadsPanel [data-tab=team]");
    const card = page.locator("#threadsPanel .card", { hasText: "Ship it?" });
    await card.waitFor();
    await expectPage(card.locator(".who")).toHaveText(["Bo", "You"]);

    // every POST to the run's comments is counted, and the first is held until released
    let posted = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/runs/names/comments", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posted += 1;
      await held;
      return route.continue();
    });
    const send = page.locator("#askSend");
    const box = page.locator("#askText");
    await page.click("#threadsPanel [data-tab=agent]");
    await box.fill("Why ship today?");
    await send.click();
    await until("document.querySelector('#askSend').disabled");
    await send.click({ force: true });
    await box.press("Control+Enter");
    release();
    await until("document.querySelector('#askText').value === ''");
    expect(posted).toBe(1);

    await page.unroute("**/runs/names/comments");
    await page.route("**/runs/names/comments", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, body: "the store is down" })
        : route.continue(),
    );
    await box.fill("And tomorrow?");
    await send.click();
    await page.locator("#askError", { hasText: "the store is down" }).waitFor();
    await expectPage(box).toHaveValue("And tomorrow?");
    await expectPage(send).toBeEnabled();
    await page.unroute("**/runs/names/comments");
  }, 60000);

  test("SC9: on the PR tab, a teammate's question on a line shows their login and the viewer's own shows You", async () => {
    seedGitHub();
    // its own run: the questions it adds must not sit beside SC9416's under the same lines
    await seedLiveRun("people", alpha.clone);
    await storage.users.importUser("u3", {
      name: "Cy",
      email: "",
      github: { id: 3, login: "cy" },
    });
    const { id: prRow } = (await storage.artifacts.list("people")).find(
      (row) => row.type === "pull-request",
    ) ?? { id: null };
    const ask = (text: string) =>
      ({
        artifactId: prRow,
        audience: "agent",
        kind: "comment",
        text,
        anchor: {
          repo: "alpha",
          path: "src/a.ts",
          side: "new",
          startLine: 20,
          endLine: 20,
          commit: featSha,
          snippet: "export const line20 = 2000;",
        },
      }) as const;
    await storage.comments.add("people", [ask("Who wrote this?")], {
      userId: "u3",
      runState: "finished",
    });
    await storage.comments.add("people", [ask("Is it tested?")], {
      userId: "u1",
      runState: "finished",
    });
    await openTab("people");
    const card = (text: string) =>
      page.locator("#threadsPanel .card.agent", { hasText: text }).locator(".byline .who").first();
    await card("Who wrote this?").waitFor();
    await expectPage(card("Who wrote this?")).toHaveText("Cy");
    await expectPage(card("Is it tested?")).toHaveText("You");
  }, 60000);

  test("SC9418: a question keeps its mark under its lines after a commit that leaves them alone, a whole-file question keeps its own above its file, and a commit that changes the lines takes the first mark away and shows the code as asked on its card", async () => {
    // its own origin and run: the heads it pushes to feat must not reach the origin the others read
    const own = alphaOrigin();
    await seedLiveRun("outdated", own.clone);
    seedGitHub([], [], [], { pr: { headRefOid: own.featSha } });
    const { id: prRow } = (await storage.artifacts.list("outdated")).find(
      (row) => row.type === "pull-request",
    ) ?? { id: null };
    const snippet = git(own.source, "show", `${own.featSha}:src/a.ts`)
      .split("\n")
      .slice(17, 20)
      .join("\n");
    const at = { repo: "alpha", path: "src/a.ts", commit: own.featSha };
    await storage.comments.add(
      "outdated",
      [
        {
          artifactId: prRow,
          audience: "agent",
          kind: "comment",
          text: "Is this needed?",
          anchor: { ...at, side: "new", startLine: 18, endLine: 20, snippet },
        },
        {
          artifactId: prRow,
          audience: "agent",
          kind: "global",
          text: "Who owns this?",
          anchor: at,
        },
      ],
      { runState: "finished" },
    );
    await openTab("outdated");
    const onLine = aTs().locator('[slot="annotation-additions-20"] .code-mark.agent');
    const onFile = page.locator(".file-threads .code-mark.agent");
    await onLine.waitFor();
    await onFile.waitFor();

    const pushHead = (files: Readonly<Record<string, string>>) => {
      git(own.source, "checkout", "-q", "feat");
      writeTree(own.source, files);
      git(own.source, "add", ".");
      git(own.source, "commit", "-qm", "more");
      git(own.source, "push", "-q", own.bare, "feat");
      const state = JSON.parse(readFileSync(join(shim, "state.json"), "utf8"));
      state.pr.headRefOid = git(own.source, "rev-parse", "HEAD");
      writeFileSync(join(shim, "state.json"), JSON.stringify(state));
    };

    pushHead({ "src/b.ts": "export const b = 1;\n" });
    await refresh().click();
    await page
      .locator(".diffbox")
      .filter({ has: page.locator('.file-fold code:text-is("src/b.ts")') })
      .waitFor();
    await onLine.waitFor();
    await onFile.waitFor();
    const asked = page.locator("#threadsPanel .card.agent", { hasText: "Is this needed?" });
    await expectPage(asked.locator(".snippet")).toHaveCount(0);

    const edited = git(own.source, "show", `${own.featSha}:src/a.ts`).replace(
      "line20 = 2000",
      "line20 = 3",
    );
    pushHead({ "src/a.ts": `${edited}\n` });
    await refresh().click();
    await until(
      "!document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .code-mark.agent')",
    );
    await onFile.waitFor();
    await expectPage(asked.locator(".card-place")).toHaveText(
      `a.ts:18-20 · commit ${own.featSha.slice(0, 7)}`,
    );
    await expectPage(asked.locator(".snippet")).toHaveText(snippet);
    const onWhole = page.locator("#threadsPanel .card.agent", { hasText: "Who owns this?" });
    await expectPage(onWhole.locator(".snippet")).toHaveCount(0);
  }, 60000);

  const mergeMain = () => page.locator(".pr-merge-main");
  const confirmBox = () => page.locator('.pr-confirm[aria-label="Confirm merge"]');
  const refusal = () => page.locator('.pr-detail > [role="alert"]');

  test("the box over the files lists each CI check with a link to its run, and the merge button merges as the person after the in-page confirm, pinned to the head shown", async () => {
    const run = (name: string, conclusion: string, job: number) => ({
      __typename: "CheckRun",
      name,
      workflowName: "CI",
      status: "COMPLETED",
      conclusion,
      detailsUrl: `https://github.com/o/alpha/actions/runs/1/job/${job}`,
    });
    seedGitHub([], [], [run("test", "FAILURE", 2), run("lint", "SUCCESS", 3)]);
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await openTab();
    const checks = page.locator(".pr-checks .pr-check");
    await checks.first().waitFor();
    await expectPage(cardFor("alpha").locator(".pr-checks-sum")).toHaveText(
      "1 of 2 checks passed, 1 failed",
    );
    await expectPage(page.locator(".pr-checks h3")).toHaveText("Checks on #7");
    await expectPage(checks).toHaveText(["CI / test Failed", "CI / lint Passed"]);
    const details = checks.first().locator("a");
    await expectPage(details).toHaveAttribute(
      "href",
      "https://github.com/o/alpha/actions/runs/1/job/2",
    );
    await expectPage(details).toHaveAttribute("target", "_blank");

    // a failed check keeps the button but names the risk
    await expectPage(mergeMain()).toHaveText("Merge anyway #7");
    const mergeCalls = () => shimCalls().filter((call) => call.args[1] === "merge");

    await mergeMain().click();
    await expectPage(confirmBox().locator(".title")).toHaveText("Merge #7 into main?");
    await expectPage(confirmBox().locator(".hint")).toHaveText(
      "All commits become one commit on main. It goes out under your GitHub name.",
    );
    await confirmBox().locator("button", { hasText: "Cancel" }).click();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(mergeCalls()).toEqual([]);

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();
    await page.locator(".pr-state", { hasText: /^Merged$/ }).waitFor();
    await expectPage(page.locator(".pr-outcome")).toHaveText("Merged into main");
    await expectPage(page.locator(".pr-split")).toHaveCount(0);
    expect(dialogs).toEqual([]);
    expect(mergeCalls().map((call) => [call.args, call.tokens])).toEqual([
      [
        ["pr", "merge", "--squash", "--match-head-commit", featSha, "--", PR_URL],
        [PERSON_TOKEN, PERSON_TOKEN],
      ],
    ]);
  }, 30000);

  test("at phone and tablet widths the bar wraps and the checks, method menu and confirm box stay inside the window", async () => {
    for (const width of [768, 375]) {
      await page.setViewportSize({ width, height: 800 });
      seedGitHub(
        [],
        [],
        [
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/o/alpha/actions/runs/1/job/2",
          },
        ],
      );
      await openTab("posting", "description");
      const inside = async (selector: string): Promise<boolean> => {
        const box = await page.locator(selector).boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= width;
      };
      const arrow = page.locator(".pr-merge-arrow");
      await page.locator(".pr-check").first().waitFor();
      expect(await inside(".pr-checks")).toBe(true);
      await arrow.click();
      expect(await inside(".pr-pop")).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".pr-merge-main").click();
      await page.locator(".pr-confirm").waitFor();
      expect(await inside(".pr-confirm")).toBe(true);
      expect(await inside(".pr-confirm .primary")).toBe(true);
      await page.keyboard.press("Escape");
    }
  }, 30000);

  test("the arrow lists the three methods with their hints, the pick labels the button and is remembered, and Rebase merges with --rebase", async () => {
    seedGitHub();
    await openTab();
    await mergeMain().waitFor();
    await expectPage(mergeMain()).toHaveText("Squash and merge #7");

    await page.locator(".pr-merge-arrow").click();
    await expectPage(page.locator(".pr-method")).toHaveText([
      "Squash and mergeAll commits become one commit on main.",
      "Create a merge commitEvery commit is kept, plus a merge commit.",
      "Rebase and mergeEvery commit is replayed on top of main.",
    ]);
    await page.locator(".pr-method", { hasText: "Rebase and merge" }).click();
    await expectPage(page.locator(".pr-pop")).toHaveCount(0);
    await expectPage(mergeMain()).toHaveText("Rebase and merge #7");

    await page.reload();
    await page.locator("#tabPr").click();
    await expectPage(mergeMain()).toHaveText("Rebase and merge #7");

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Rebase and merge" }).click();
    await page.locator(".pr-state", { hasText: /^Merged$/ }).waitFor();
    expect(
      shimCalls()
        .filter((call) => call.args[1] === "merge")
        .map((call) => call.args[2]),
    ).toEqual(["--rebase"]);
    await page.evaluate(() => localStorage.removeItem("yok-viewer:merge-method"));
  }, 30000);

  test("a merge GitHub queues says so in the merge button's place, since the pull request stays open", async () => {
    seedGitHub([], [], [], { merge: "queue" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await page.locator(".pr-outcome").waitFor();
    await expectPage(page.locator(".pr-outcome")).toHaveText(
      "Queued. GitHub merges it when the queue's checks pass",
    );
    await expectPage(page.locator(".pr-state")).toHaveText("Not merged");
    await expectPage(page.locator(".pr-split")).toHaveCount(0);
  }, 30000);

  test("CI checks that cannot be fetched say so instead of reading for good", async () => {
    seedGitHub();
    await page.route("**/pull-requests/alpha/status", (route) => route.abort());
    try {
      await openTab();
      const sum = page.locator(".pr-checks-sum");
      await sum.filter({ hasText: "could not be read" }).waitFor();
      await expectPage(sum).toHaveText(/^CI checks could not be read: /);
    } finally {
      await page.unrouteAll();
    }
  }, 30000);

  test("until CI checks load, the summary reads 'Reading CI checks…' and the merge button is drawn quiet", async () => {
    seedGitHub();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/pull-requests/alpha/status", async (route) => {
      await held;
      await route.continue();
    });
    try {
      await openTab();
      await expectPage(page.locator(".pr-checks-sum")).toHaveText("Reading CI checks…");
      await expectPage(mergeMain()).toHaveAttribute("class", /quiet/);
      await expectPage(mergeMain()).toHaveText("Squash and merge #7");
      release();
      await page.locator(".pr-checks-sum").filter({ hasText: "No CI checks" }).waitFor();
      await expectPage(mergeMain()).toHaveAttribute("class", /primary/);
    } finally {
      release();
      await page.unroute("**/pull-requests/alpha/status");
    }
  }, 30000);

  test("a running check quiets the merge button, which stays pressable", async () => {
    seedGitHub(
      [],
      [],
      [
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "CI",
          status: "IN_PROGRESS",
          conclusion: "",
          detailsUrl: "https://github.com/o/alpha/actions/runs/1/job/2",
        },
      ],
    );
    await openTab();
    await page.locator(".pr-checks-sum").filter({ hasText: "running" }).waitFor();
    await expectPage(page.locator(".pr-checks-sum")).toHaveText("0 of 1 check passed, 1 running");
    await expectPage(mergeMain()).toHaveAttribute("class", /quiet/);
    await expectPage(mergeMain()).toBeEnabled();
  }, 30000);

  test.each([
    ["a closed", { state: "CLOSED" }],
    ["a closed draft", { state: "CLOSED", isDraft: true }],
  ])(
    "%s pull request is badged Closed, says it closed without merging, and has no merge button",
    async (_label, pr) => {
      seedGitHub([], [], [], { pr });
      await openTab();
      await page.locator(".pr-outcome").waitFor();

      await expectPage(page.locator(".pr-state")).toHaveAttribute("data-state", "cancelled");
      await expectPage(page.locator(".pr-state")).toHaveText("Closed");
      await expectPage(page.locator(".pr-outcome")).toHaveText("Closed without merging");
      await expectPage(page.locator(".pr-split")).toHaveCount(0);
    },
    30000,
  );

  test("an open draft pull request is badged Draft and says to mark it ready on GitHub", async () => {
    seedGitHub([], [], [], { pr: { isDraft: true } });
    await openTab();
    await page.locator(".pr-outcome").waitFor();

    await expectPage(page.locator(".pr-state")).toHaveAttribute("data-state", "none");
    await expectPage(page.locator(".pr-state")).toHaveText("Draft");
    await expectPage(page.locator(".pr-outcome")).toHaveText("Mark it ready on GitHub to merge");
    await expectPage(page.locator(".pr-split")).toHaveCount(0);
  }, 30000);

  test("a merge GitHub refuses shows 'Not merged.' and GitHub's words under the button and gives it back", async () => {
    seedGitHub([], [], [], { merge: "refuse" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "base branch policy" }).waitFor();
    await expectPage(refusal()).toHaveText(
      "Not merged. Pull request is not mergeable: the base branch policy prohibits the merge.",
    );
    await expectPage(mergeMain()).toBeEnabled();
    await expectPage(page.locator(".pr-state")).toHaveText("Not merged");
  }, 30000);

  test("a merge refused because the head moved tells the person to refresh and look again", async () => {
    seedGitHub([], [], [], { merge: "moved" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "Not merged" }).waitFor();
    await expectPage(refusal()).toHaveText(
      "Not merged. New commits were pushed after you opened this page. Refresh, look again, then merge.",
    );
    await expectPage(mergeMain()).toBeEnabled();
  }, 30000);
});

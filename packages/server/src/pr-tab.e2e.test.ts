import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IStorage, PRComment, PRDiscussion, PullRequest, Result, WorkflowRun } from "@yok/sdk";
import { execWithTimeout, noopLogger } from "@yok/sdk";
import { memorySessionStore, memoryStorage, openStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import type { Vars } from "./api.ts";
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
import { openPullRequestHost } from "./server.ts";
import {
  barShown,
  DESIGN,
  ensureCommentMode,
  evaluate,
  ORCHESTRATE,
  openBrowser,
  page,
  QUESTION_HOME,
  selectText,
  tempDir,
  until,
} from "./test-browser.ts";
import { viewerRoutes } from "./viewer.ts";

openBrowser();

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
  const DEEP_URL = "https://github.com/o/deep/pull/17";
  const H0 = "0".repeat(40);
  let origin = "";
  let goneClone = "";
  let stop: () => Promise<void> = async () => {};
  const requests: string[] = [];
  let prs: PullRequest[] = [];
  let threadsOrigin: ReturnType<typeof alphaOrigin> | null = null;
  let discussion: PRDiscussion = { threads: [], comments: [], reviews: [] };
  let discussionReads = 0;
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
      pullRequest("deep", DEEP_URL, deep.featSha, longBody),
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
    await seedPullRequestRun(storage, pullRequestRun("deep"), { deep: deep.clone }, [
      ["deep", DEEP_URL],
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
    // a going run with interaction off and a whole-run question asked before it was turned off
    await seedPullRequestRun(
      storage,
      {
        ...pullRequestRun("whole"),
        sessions: [{ agent: "claude", sessionId: "s1" }],
        terminal: "s1",
        policies: {
          values: { interaction: false, learning: true },
          sources: { interaction: "cli" },
        },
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
          ...fakePullRequests(prs, "github", () => {
            discussionReads += 1;
            return discussion;
          }),
          post: (pr, body) => postComment(pr, body),
        },
      }),
      gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
      gated: false,
    };
    const app = new Hono()
      .use("*", async (c, next) => {
        requests.push(c.req.path);
        await next();
      })
      .route("/", viewerRoutes(deps))
      .route("/", pullRequestRoutes(deps));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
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
    page.locator(".diffbox").filter({ has: page.locator(`[data-title] bdi:text-is("${path}")`) });

  const titles = () => page.locator(".diffbox [data-title]").allTextContents();

  test("each folder level of the PR's file tree sits further right than its parent, and an open long summary shows whole with no scrollbar of its own", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openTab("deep");
    await page.locator(".pr-files .file-btn").first().waitFor();
    const left = (text: string): Promise<number> =>
      page
        .locator(".pr-files :is(button.folder, .file-btn .name)", { hasText: text })
        .first()
        .evaluate((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return Math.round(range.getBoundingClientRect().left);
        });
    const packages = await left("packages");
    const coreSrc = await left("core/src");
    const workflow = await left("workflow");
    const index = await left("index.ts");
    const done = await left("done.ts");
    expect(coreSrc).toBeGreaterThan(packages);
    expect(workflow).toBeGreaterThan(coreSrc);
    expect(index).toBeGreaterThan(coreSrc);
    expect(done).toBeGreaterThan(workflow);

    await page.locator('.pr-tab[data-tab="description"]').click();
    const body = page.locator(".pr-desc-body");
    expect(await body.textContent()).toContain("Paragraph 60 of the summary.");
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
    expect(await page.locator("#tabPr").isHidden()).toBe(true);

    await openTab("two", "description");
    const picker = page.locator(".repo-pick");
    expect(await picker.locator("option").allTextContents()).toEqual([
      "alpha · #3 · feat → main",
      "beta · #9 · feat → main",
    ]);
    expect(await picker.inputValue()).toBe("alpha");

    const description = page.locator(".pr-desc-body");
    expect(await page.locator(".pr-title").textContent()).toBe("Change alpha");
    expect(await page.locator(".pr-about").textContent()).toBe("Openfeat → mainby ann#3 on GitHub");
    expect(await description.locator("h1").textContent()).toBe("Why this change");
    expect(await description.locator("img").count()).toBe(0);
    expect(await description.textContent()).toContain("<img src=x onerror=alert(1)>");
    const chart = description.locator("a", { hasText: "a chart" });
    expect(await chart.getAttribute("href")).toBe("https://images.example/chart.png");
    expect(await description.locator("a", { hasText: "the plain page" }).count()).toBe(0);
    expect(await description.textContent()).toContain("the plain page");
    const secure = description.locator("a", { hasText: "the secure page" });
    expect(await secure.getAttribute("href")).toBe("https://example.com/secure");
    expect(await secure.getAttribute("target")).toBe("_blank");

    await page.locator('.pr-tab[data-tab="code"]').click();
    const tree = page.locator(".pr-files");
    expect(await tree.locator("button.folder").allTextContents()).toEqual([
      "▾ docs",
      "▾ lib",
      "▾ src",
    ]);
    expect(await tree.locator('.file-btn[title="src/a.ts"]').textContent()).toBe("a.ts+2−1");
    expect(await tree.locator('.file-btn[title="docs/y.md"]').textContent()).toBe("y.md+0−0");
    const src = tree.locator("button.folder", { hasText: "src" });
    await src.click();
    expect(await tree.locator('.file-btn[title="src/a.ts"]').isHidden()).toBe(true);
    expect(await src.getAttribute("aria-expanded")).toBe("false");
    await src.click();
    expect(await tree.locator('.file-btn[title="src/a.ts"]').isVisible()).toBe(true);

    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await titles()).toEqual(["docs/y.md", "lib/tool.rb", "src/a.ts"]);
    const header = diffBox("src/a.ts").locator("[data-diffs-header]");
    expect(await header.evaluate((node) => getComputedStyle(node).position)).toBe("sticky");
    expect(await diffBox("src/a.ts").locator('pre[data-diff-type="split"] code').count()).toBe(2);
    const tokens = '[data-line] span[style*="--diffs-token"]';
    expect(await diffBox("src/a.ts").locator(tokens).count()).toBeGreaterThan(0);
    await diffBox("lib/tool.rb").locator("[data-line]").first().waitFor();
    expect(await diffBox("lib/tool.rb").locator(tokens).count()).toBe(0);

    await picker.selectOption("beta");
    await until("[...document.querySelectorAll('.diffbox')].length === 1");
    expect(await titles()).toEqual(["web/page.css"]);

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator(".diffbox").first().waitFor();
    expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
    expect(await evaluate("localStorage.getItem('yok-viewer:pull-request:two')")).toBe("beta");
    // the run page already loads its web fonts from Google; the PR tab adds no other origin
    expect(
      leaving.filter((url) => !/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(url)),
    ).toEqual([]);
  }, 30000);

  test("SC9114: one column is remembered, folding and the tree open files, the panel icons switch, unchanged lines load, and a refresh draws one tab", async () => {
    await openTab("two");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    const aTs = diffBox("src/a.ts");
    expect(await aTs.locator("pre").getAttribute("data-diff-type")).toBe("split");

    const unified = page.locator('button[data-style="unified"]');
    await unified.click();
    await until(
      "[...document.querySelectorAll('.diffbox diffs-container')].flatMap((box) => [...box.shadowRoot.querySelectorAll('pre')]).every((pre) => pre.dataset.diffType === 'single')",
    );
    expect(await unified.getAttribute("aria-pressed")).toBe("true");
    await page.reload();
    await page.locator("#tabPr").click();
    await aTs.locator("[data-line]").first().waitFor();
    expect(await aTs.locator("pre").getAttribute("data-diff-type")).toBe("single");
    expect(await page.locator('button[data-style="unified"]').getAttribute("aria-pressed")).toBe(
      "true",
    );

    const foldAll = page.locator(".fold-all");
    await foldAll.click();
    await until(
      "[...document.querySelectorAll('.diffbox')].every((box) => !box.querySelector('diffs-container').shadowRoot.querySelector('pre'))",
    );
    expect(await foldAll.getAttribute("aria-label")).toBe("Expand all");
    await page.locator('button[aria-label="Expand src/a.ts"]').click();
    await aTs.locator("pre").waitFor();
    expect(await diffBox("lib/tool.rb").locator("pre").count()).toBe(0);

    await page.locator('.file-btn[title="lib/tool.rb"]').click();
    await diffBox("lib/tool.rb").locator("pre").waitFor();
    await until(
      "(() => { const box = [...document.querySelectorAll('.diffbox')][1].getBoundingClientRect(); const pane = document.querySelector('.pr-body').getBoundingClientRect(); return box.top >= pane.top - 1 && box.top < pane.bottom; })()",
    );

    // the bar's own icons after the layout pair: comments in code, fold all, files, comments panel
    const barIcon = (index: number) => page.locator(".pr-code-only > .icon-btn").nth(index);
    for (const [index, name, panel] of [
      [2, "files", ".pr-files"],
      [3, "comments panel", ".pr-panel"],
    ] as const) {
      const button = barIcon(index);
      expect(await button.getAttribute("aria-label")).toBe(`Hide ${name}`);
      await button.click();
      expect(await page.locator(panel).isHidden()).toBe(true);
      expect(await button.getAttribute("aria-label")).toBe(`Show ${name}`);
      await button.click();
      expect(await page.locator(panel).isVisible()).toBe(true);
      expect(await button.getAttribute("aria-label")).toBe(`Hide ${name}`);
    }

    const codeComments = barIcon(0);
    expect(await codeComments.getAttribute("aria-label")).toBe("Hide comments in code");
    await codeComments.click();
    expect(await codeComments.getAttribute("aria-pressed")).toBe("true");
    expect(await codeComments.getAttribute("aria-label")).toBe("Show comments in code");

    requests.length = 0;
    expect(await aTs.locator('[data-line="16"]').count()).toBe(0);
    await aTs.locator("[data-expand-button]:visible").first().click();
    await aTs.locator('[data-line="16"]').waitFor();
    expect(requests.some((path) => path.startsWith("/runs/two/pull-requests/alpha/file"))).toBe(
      true,
    );

    await evaluate("import('/assets/pr-page.js').then((m) => m.refreshPullRequestTab())");
    await aTs.locator("[data-line]").first().waitFor();
    expect(await page.locator(".pr-bar").count()).toBe(1);
    expect(await page.locator(".repo-pick").inputValue()).toBe("alpha");
    expect(await titles()).toEqual(["docs/y.md", "lib/tool.rb", "src/a.ts"]);
  }, 30000);

  test("SC9115: with the checkout gone, the tab shows the description and says why there is no diff", async () => {
    await openTab("gone");
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    rmSync(goneClone, { recursive: true, force: true });

    await page.reload();
    await page.locator("#tabPr").click();
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator(".pr-desc-body").waitFor();
    expect(await page.locator(".pr-desc-body h1").textContent()).toBe("Why this change");
    expect(await page.locator(".pr-diffs .empty").textContent()).toBe(
      "The checkout of alpha is gone, so its changes cannot be shown.",
    );
  }, 30000);

  test("the tab opens on Description with the code controls hidden, Code shows the tree, diffs, counts and controls, and Refresh keeps the tab", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.removeItem("yok-viewer:pr-tab"));
    await openTab("two", "as-opened");
    await page.locator(".pr-tabs").waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
    const tabs = page.locator(".pr-tabs .pr-tab");
    expect(await tabs.allTextContents()).toEqual(["Description", "Code 3 files +4 −1"]);
    expect(await page.locator(".pr-desc-body").isVisible()).toBe(true);
    expect(await page.locator(".pr-files").isHidden()).toBe(true);
    expect(await page.locator(".pr-code-only").isHidden()).toBe(true);
    expect(await page.locator(".pr-panel").isVisible()).toBe(true);

    await tabs.nth(1).click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await page.locator(".pr-desc-body").isHidden()).toBe(true);
    expect(await page.locator(".pr-files").isVisible()).toBe(true);
    expect(await page.locator(".pr-panel").isVisible()).toBe(true);
    expect(await page.locator('.pr-code-only [data-style="split"]').isVisible()).toBe(true);
    expect(await page.locator(".pr-code-only > .icon-btn").count()).toBe(4);

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await diffBox("src/a.ts").locator("[data-line]").first().waitFor();
    expect(await tabs.nth(1).getAttribute("aria-selected")).toBe("true");
    expect(await page.locator(".pr-desc-body").isHidden()).toBe(true);

    await page.locator(".repo-pick").selectOption("beta");
    await diffBox("web/page.css").waitFor();
    expect(await tabs.nth(1).getAttribute("aria-selected")).toBe("true");
    await page.locator(".repo-pick").selectOption("alpha");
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
  const cardIn = (slot: string) => diffBox("src/a.ts").locator(`[slot="${slot}"] .card.thread`);
  const teamCount = () => page.locator('.pr-panel button[data-tab="team"] .count');

  test("SC9608: Comment on GitHub from the top bar posts as typed to the picked repository's PR, which the open tab shows, and the whole-run question stays under Whole run", async () => {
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

    await page.locator("#askBtn").click();
    await page.locator("#askMenu").waitFor();
    expect(await page.locator("#askGitHubPr").textContent()).toBe("#9 · beta");
    expect(await page.locator("#askAgentBtn").isDisabled()).toBe(true);
    await page.locator("#askGitHubBtn").click();
    expect(await page.locator("#askFormTitle").textContent()).toBe("Comment on GitHub · #9 · beta");
    await page.locator("#askFormText").fill("Looks good overall.");
    await page.locator("#askForm button[type=submit]").click();
    await page
      .locator("#askFormError", { hasText: "Resource not accessible by integration" })
      .waitFor();
    expect(await page.locator("#askFormText").inputValue()).toBe("Looks good overall.");

    refuse = false;
    await page.locator("#askForm button[type=submit]").click();
    await page.locator("#askForm").waitFor({ state: "hidden" });
    expect(posted).toEqual([
      [BETA_URL, "Looks good overall."],
      [BETA_URL, "Looks good overall."],
    ]);
    expect((await storage.comments.list("whole")).map((c) => c.text)).toEqual(["Why two repos?"]);
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page
      .locator(".pr-desc-pane > .pr-threads .card.thread", { hasText: "Looks good overall." })
      .waitFor();

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await page.locator("#tabArtifacts").click();
    await page.locator("#threadsPanel .card", { hasText: "Why two repos?" }).waitFor();
    expect(await page.locator("#threadsPanel [data-tab=agent] .count").textContent()).toBe("1");
    expect(await page.locator("#threadsPanel details.outdated").count()).toBe(0);
  }, 30000);

  test("SC9705: on the PR tab a GitHub thread, a review and an agent question are the same card, the agent's markdown shows formatted, the panel's Agent and Team tabs list compact cards, and Go to line rings the inline card", async () => {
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

    // O9: one card shape under the line and above the changes
    const underLine = cardIn("annotation-additions-20");
    await underLine.nth(1).waitFor();
    expect(await underLine.evaluateAll((cards) => cards.map((card) => card.className))).toEqual([
      "card thread team inline",
      "card thread agent inline",
    ]);
    expect(await underLine.locator(".card-head").allTextContents()).toEqual([
      "src/a.ts:20",
      "src/a.ts:20",
    ]);
    const github = underLine.nth(0);
    expect(await github.locator(".avatar").allTextContents()).toEqual(["S", "S"]);
    expect(await github.locator(".who").allTextContents()).toEqual(["sam", "sam"]);
    expect(await github.locator(".when").first().textContent()).toBe("1h ago");
    expect(await github.locator(".replies .msg .md p").textContent()).toBe("It is the new limit.");
    const question = underLine.nth(1);
    expect(await question.locator(".who").allTextContents()).toEqual(["You", "Agent"]);
    expect(await question.locator(".when").allTextContents()).toEqual(["just now", "just now"]);
    expect(await question.locator(".replies .msg.agent .avatar.agent").textContent()).toBe("A");
    const review = page.locator(".pr-desc-pane > .pr-threads .card.thread.inline");
    expect(await review.locator(".card-head").textContent()).toBe("Whole PR");
    expect(await review.locator(".chip").textContent()).toBe("Changes requested");

    // O10: the agent's reply as formatted markdown
    const answer = question.locator(".replies .msg.agent .md");
    expect(await answer.locator("strong").textContent()).toBe("Bold");
    expect(await answer.locator("code").textContent()).toBe("code");
    expect(await answer.locator("li").allTextContents()).toEqual(["one", "two"]);

    // O11: Agent and Team tabs of compact cards, Outdated folded
    const panel = page.locator(".pr-panel");
    expect(await panel.locator(".threads-tabs button").allTextContents()).toEqual([
      "Agent 1",
      "Team 2",
    ]);
    const entries = panel.locator(".threads-body > .card.thread.compact");
    expect(await entries.locator(".card-head").allTextContents()).toEqual([
      "Whole PR",
      "src/a.ts:20",
    ]);
    expect(await entries.locator(".btn.go").allTextContents()).toEqual([
      "Go to comment",
      "Go to line",
    ]);
    const outdated = panel.locator("details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    expect(await outdated.getAttribute("open")).toBeNull();
    expect(await panel.locator(".tab-note").textContent()).toBe(
      "Posted on GitHub. Your team can read these.",
    );
    await panel.locator('button[data-tab="agent"]').click();
    expect(await panel.locator(".tab-note").textContent()).toBe(
      "Between you and the run's agent. Never posted to GitHub.",
    );
    expect(await entries.locator(".card-head").allTextContents()).toEqual(["src/a.ts:20"]);
    expect(await entries.locator(".status").textContent()).toBe("1 reply · Answered");
    await panel.locator('button[data-tab="team"]').click();

    // O12: Go to line scrolls the inline card into view and rings it
    await page.locator(".pr-body").evaluate((pane) => pane.scrollTo(0, pane.scrollHeight));
    await entries.filter({ hasText: "src/a.ts:20" }).locator(".btn.go").click();
    await until(
      "(() => { const card = document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card.thread.team'); const pane = document.querySelector('.pr-body').getBoundingClientRect(); const box = card.getBoundingClientRect(); return card.classList.contains('focus') && box.top >= pane.top && box.bottom <= pane.bottom; })()",
    );
  }, 30000);

  test("SC9720 O44: on the PR tab, Resolve on agent question c1's card folds it, the Agent tab's count drops by one, and a reload keeps it resolved", async () => {
    discussion = { threads: [], comments: [], reviews: [] };
    try {
      await openTab("asked");
      const question = cardIn("annotation-additions-20").and(page.locator(".agent"));
      await question.locator(".replies").waitFor();
      const agentCount = page.locator('.pr-panel button[data-tab="agent"] .count');
      expect(await agentCount.textContent()).toBe("1");

      await question.locator(".card-foot button", { hasText: "Resolve" }).click();
      const folded = cardIn("annotation-additions-20").and(page.locator(".agent.resolved"));
      await folded.waitFor();
      const looks = async () => ({
        messages: await folded.locator(".msg").count(),
        foot: await folded.locator(".card-foot").textContent(),
        agentCount: await agentCount.textContent(),
      });
      const resolved = { messages: 1, foot: "Resolved · AnsweredUnresolve", agentCount: "0" };
      expect(await looks()).toEqual(resolved);
      expect((await storage.comments.list("asked"))[0]?.status).toBe("answered");

      await page.reload();
      await openTab("asked");
      await folded.waitFor();
      expect(await looks()).toEqual(resolved);
    } finally {
      await storage.comments.setResolved("asked", "c1", false);
    }
  }, 30000);

  test("SC9707 (SC9208): GitHub threads sit under their lines and above their file, with whole-PR comments on Description, with an Agent/Team panel and a folded Outdated section", async () => {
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
      reviews: [{ ...prComment("PRR_1", "Looks right.", 100), state: "APPROVED" }],
    };
    await openTab("threads");

    const range = cardIn("annotation-additions-20");
    await range.waitFor();
    expect(await range.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await range.locator(".avatar").first().textContent()).toBe("S");
    expect(await range.locator(".who").allTextContents()).toEqual(["sam", "sam"]);
    expect(await range.locator(".when").first().textContent()).toBe("1h ago");
    expect(await range.locator(".md strong").textContent()).toBe("2000");
    expect(await range.locator(".replies .md p").textContent()).toBe("It is the new limit.");
    expect(await range.locator(".card-foot button").textContent()).toBe("Resolve");

    const one = cardIn("annotation-additions-41");
    expect(await one.locator(".card-head").textContent()).toBe("src/a.ts:41");
    expect(await one.locator(".md p").allTextContents()).toEqual(["Fine."]);
    expect(await one.locator(".who").textContent()).toBe("sam");
    expect(await one.locator(".reply-box").count()).toBe(0);
    expect(await one.locator(".card-foot").textContent()).toBe("ResolvedUnresolve");

    const fileThread = page.locator(".file-threads .card.thread");
    expect(await fileThread.locator(".md p").textContent()).toBe("Move this into src.");
    const above = await diffBox("lib/tool.rb").evaluate(
      (box) => box.previousElementSibling?.querySelector(".card.thread .md")?.textContent ?? "",
    );
    expect(above.trim()).toBe("Move this into src.");

    const top = page.locator(".pr-desc-pane > .pr-threads .card.thread");
    expect(await top.count()).toBe(2);
    expect(await top.locator(".card-foot button").count()).toBe(0);
    const review = top.filter({ has: page.locator(".chip", { hasText: "Approved" }) });
    expect(await review.locator(".md p").textContent()).toBe("Looks right.");
    const unsafe = top.filter({ has: page.locator(".who", { hasText: "eve" }) });
    expect(await unsafe.locator("img").count()).toBe(0);
    expect(await unsafe.textContent()).toContain("<img src=x onerror=alert(1)>");
    expect(await unsafe.locator("a", { hasText: "a chart" }).getAttribute("href")).toBe(
      "https://images.example/chart.png",
    );
    expect(await unsafe.locator('a[href="https://ci.example/run"]').textContent()).toBe("a shield");
    expect(await unsafe.locator('a[href="https://images.example/shield.svg"]').count()).toBe(0);
    expect(imageRequests).toEqual([]);
    expect(await unsafe.locator("a", { hasText: "bad" }).count()).toBe(0);
    expect(await unsafe.textContent()).toContain("bad");
    expect(await unsafe.locator("a", { hasText: "good" }).getAttribute("href")).toBe(
      "https://example.com",
    );

    const panel = page.locator(".pr-panel");
    expect(await teamCount().textContent()).toBe("4");
    const entries = panel.locator(".threads-body > .card.thread.compact");
    expect(await entries.locator(".card-head").allTextContents()).toEqual([
      "Whole PR",
      "Whole PR",
      "lib/tool.rb · whole file",
      "src/a.ts:18-20",
      "src/a.ts:41",
    ]);
    const rangeEntry = entries.filter({ hasText: "src/a.ts:18-20" });
    expect(await rangeEntry.locator(".who").first().textContent()).toBe("sam");
    expect(await rangeEntry.locator(".md p").first().textContent()).toBe("Why 2000?");
    expect(await rangeEntry.locator(".status").textContent()).toBe("1 reply · On GitHub");
    expect(await entries.filter({ hasText: "src/a.ts:41" }).locator(".status").textContent()).toBe(
      "Resolved",
    );

    const outdated = panel.locator("details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    expect(await outdated.getAttribute("open")).toBeNull();
    await outdated.locator("summary").click();
    const old = outdated.locator(".card.thread");
    expect(await old.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${H0.slice(0, 7)}`,
    );
    expect(await old.locator(".snippet").textContent()).toContain("+export const line20 = 2000;");
    expect(await old.locator(".md p").textContent()).toBe("Old remark.");

    await panel.locator('button[data-tab="agent"]').click();
    expect(await panel.locator('button[data-tab="agent"] .count').textContent()).toBe("0");
    expect(await panel.locator(".threads-body .empty").textContent()).toBe(
      "Nothing current. Pick some code and press Ask agent.",
    );
    await panel.locator('button[data-tab="team"]').click();

    const toggle = page.locator(".pr-code-only > .icon-btn").nth(0);
    await toggle.click();
    await until("!document.querySelector('.diffbox [data-annotation-slot] .card.thread')");
    expect(await fileThread.isHidden()).toBe(true);
    expect(await teamCount().textContent()).toBe("4");
    // whole-PR comments sit on the Description tab, which hiding comments in code leaves alone
    await page.locator('.pr-tab[data-tab="description"]').click();
    expect(await top.first().isVisible()).toBe(true);

    // pressed from Description, Go to line brings the Code tab up
    await entries.filter({ hasText: "src/a.ts:18-20" }).locator(".btn.go").click();
    await range.waitFor();
    expect(await toggle.getAttribute("aria-label")).toBe("Hide comments in code");
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("code");
    await until(
      "(() => { const card = document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card'); const pane = document.querySelector('.pr-body').getBoundingClientRect(); const box = card.getBoundingClientRect(); return box.top >= pane.top && box.bottom <= pane.bottom; })()",
    );
    await entries.filter({ hasText: "Whole PR" }).first().locator(".btn.go").click();
    await top.first().waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
    expect(dialogs).toBe(0);
  }, 30000);

  test("with no checkout to diff, each current GitHub thread shows as a whole card on Description, with its place, GitHub's snippet, every reply and its Resolve button", async () => {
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

    await page.locator('.pr-tab[data-tab="description"]').click();
    const cards = page.locator(".pr-desc-pane > .pr-threads .card.thread");
    await cards.first().waitFor();
    expect(await cards.locator(".card-head").allTextContents()).toEqual([
      "lib/tool.rb · whole file",
      "src/a.ts:18-20",
    ]);
    const range = cards.filter({ hasText: "src/a.ts:18-20" });
    expect(await range.locator(".snippet").textContent()).toContain("+export const line20 = 2000;");
    expect(await range.locator(".md strong").textContent()).toBe("2000");
    expect(await range.locator(".replies .md p").textContent()).toBe("It is the new limit.");
    expect(await range.locator(".card-foot button").textContent()).toBe("Resolve");

    // with no diff there is no line to show on Code, so Go to line stays on Description
    await page.locator('.pr-tab[data-tab="code"]').click();
    await page
      .locator(".pr-panel .threads-body > .card.thread.compact")
      .filter({ hasText: "src/a.ts:18-20" })
      .locator(".btn.go")
      .click();
    await cards.first().waitFor();
    expect(await page.locator("#prPane").getAttribute("data-tab")).toBe("description");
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
    await openTab("threads", "description");
    const card = page.locator(".pr-desc-pane > .pr-threads .card.thread", {
      hasText: "Runs are misreported",
    });
    await card.waitFor();
    expect(await card.locator("a", { hasText: "Medium" }).getAttribute("href")).toBe(
      "https://images.example/medium.svg",
    );
    expect(await card.locator("details summary").textContent()).toBe("Commands");
    expect(await card.locator("sub a", { hasText: "XHawk" }).getAttribute("href")).toBe(
      "https://xhawk.example",
    );
    expect(await card.textContent()).not.toMatch(/<picture|<details|<sub/);
    expect(await card.locator("img").count()).toBe(0);
    expect(imageRequests).toEqual([]);
  }, 30000);

  test("the PR tab's header links to the pull request on GitHub, in a new tab, and follows the repository picked", async () => {
    const link = page.locator(".pr-about a", { hasText: "on GitHub" });
    await openTab("threads");
    expect(await link.getAttribute("href")).toBe(THREADS_URL);
    expect(await link.getAttribute("target")).toBe("_blank");
    expect(await link.getAttribute("rel")).toBe("noreferrer");

    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "beta"));
    await openTab("two");
    expect(await link.getAttribute("href")).toBe(BETA_URL);
  }, 30000);

  test("SC9209: Refresh reads GitHub again and never polls; after a new head a thread stays under its lines while GitHub calls it current, and moves to Outdated once GitHub says so", async () => {
    const source = threadsOrigin;
    if (source === null) throw new Error("no threads origin");
    discussion = { threads: [rangeThread()], comments: [], reviews: [] };
    await openTab("threads");
    discussionReads = 0;
    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await cardIn("annotation-additions-20").waitFor();
    expect(await teamCount().textContent()).toBe("1");
    await page.waitForTimeout(3000);
    expect(discussionReads).toBe(1);

    git(source.source, "checkout", "-q", "feat");
    writeTree(source.source, { "src/b.ts": "export const b = 1;\n" });
    git(source.source, "add", ".");
    git(source.source, "commit", "-qm", "more");
    git(source.source, "push", "-q", source.bare, "feat");
    const newHead = git(source.source, "rev-parse", "HEAD");
    prs = prs.map((pr) => (pr.url === THREADS_URL ? { ...pr, head: newHead } : pr));

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await diffBox("src/b.ts").waitFor();
    await cardIn("annotation-additions-20").waitFor();
    expect(discussionReads).toBe(2);
    expect(await teamCount().textContent()).toBe("1");
    expect(await page.locator(".pr-panel details.outdated").count()).toBe(0);

    discussion = { ...discussion, threads: [prThread({ line: null, outdated: true })] };
    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await until("document.querySelector('.pr-panel details.outdated') !== null");
    expect(await page.locator(".diffbox [data-annotation-slot] .card.thread").count()).toBe(0);
    expect(await teamCount().textContent()).toBe("0");
    const outdated = page.locator(".pr-panel details.outdated");
    expect(await outdated.locator("summary").textContent()).toBe("Outdated (1)");
    await outdated.locator("summary").click();
    expect(await outdated.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${source.featSha.slice(0, 7)}`,
    );
    expect(await outdated.locator(".snippet").textContent()).toContain(
      "+export const line20 = 2000;",
    );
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
    const box = await oldLine.boundingBox();
    if (box === null) throw new Error("the old line 5 is not on screen");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    const choices = page.locator("#prChoices");
    await choices.getByRole("menuitem", { name: "Ask agent" }).click();
    await page.locator("#prComposer textarea").fill("Why 5?");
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
    const summary = page.locator(".pr-title");
    await summary.waitFor();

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
      await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
      await read;
      prs = prs.map(title("Change alpha, read again"));
      await page.locator("#askBtn").click();
      await page.locator("#askGitHubBtn").click();
      await page.locator("#askFormText").fill("Read it again.");
      await page.locator("#askForm button[type=submit]").click();
      await page.locator(".pr-title", { hasText: "read again" }).waitFor();

      release();
      await delivered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await summary.textContent()).toBe("Change alpha, read again");
    } finally {
      prs = prs.map(title("Change alpha"));
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC10: when two re-reads of the run's pull requests overlap, the older list draws nothing once it arrives", async () => {
    await page.goto(`${origin}/runs/two`);
    await page.evaluate(() => localStorage.setItem("yok-viewer:pull-request:two", "alpha"));
    await openTab("two");
    await page.locator(".pr-title").waitFor();

    // the list read the first post starts is read at once but handed to the page only when
    // released; the Ask menu reads the list too, so holding is switched on just before that post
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
      await page.locator("#askBtn").click();
      await page.locator("#askGitHubBtn").click();
      await page.locator("#askFormText").fill(text);
      holding = hold;
      await page.locator("#askForm button[type=submit]").click();
      await page.locator("#askForm").waitFor({ state: "hidden" });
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
      expect(await page.locator(".pr-title").isVisible()).toBe(true);
    } finally {
      release();
      await page.unroute("**/runs/two/pull-requests");
      await page.unroute("**/runs/two/pull-requests/alpha");
    }
  }, 30000);

  test("SC5: a merge of alpha that GitHub accepts after the person picked beta leaves beta on screen, unmarked, and alpha unread", async () => {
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
      await page.locator(".repo-pick").selectOption("beta");
      await diffBox("web/page.css").waitFor();
      const viewsBefore = views;

      release();
      await answered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await titles()).toEqual(["web/page.css"]);
      expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(0);
      expect(views).toBe(viewsBefore);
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
      await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
      await readSent.promise;

      mergeHeld.resolve();
      await page
        .locator(".pr-outcome", { hasText: "Queued. GitHub merges it" })
        .waitFor({ timeout: 5000 });
      readHeld.resolve();
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(1);
      expect(await page.locator(".repo-pick").inputValue()).toBe("alpha");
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
    // alpha is redrawn with its checkout gone: a late threads read for drawn diffs throws once
    // beta's pick cleans them up, and that throw would end the merge before its last check
    await page.route("**/runs/two/pull-requests/alpha", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), checkout: false } });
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
      await page.locator(".pr-diffs .empty", { hasText: "checkout of alpha is gone" }).waitFor();
      await page.locator(".repo-pick").selectOption("beta");
      await diffBox("web/page.css").waitFor();

      threadsHeld.resolve();
      await answered;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await page.locator(".repo-pick").inputValue()).toBe("beta");
      expect(
        await page.locator(".pr-outcome", { hasText: "Queued. GitHub merges it" }).count(),
      ).toBe(0);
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
    // quiet's interaction policy is off
    const quietDir = join(cwd, ".yok", "quiet", "artifacts");
    mkdirSync(quietDir, { recursive: true });
    writeFileSync(join(quietDir, "design.md"), DESIGN);
    const policies = {
      values: { interaction: false, learning: true },
      sources: { interaction: "cli" as const },
    };
    await seedPullRequestRun(
      storage,
      { ...posting, ...LIVE, id: "quiet", name: "quiet", policies },
      { alpha: alpha.clone },
      [["alpha", PR_URL]],
    );
    const { id: designRow } = await storage.artifacts.ensureForPath("quiet", "artifacts/design.md");
    await storage.comments.add(
      "quiet",
      [{ artifactId: designRow, audience: "agent", kind: "global", text: "Why so short?" }],
      { runState: "running" },
    );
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
      .route("/", pullRequestRoutes(deps));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: app.fetch });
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

  const openTab = async (
    runId = "posting",
    tab: "description" | "code" = "code",
  ): Promise<void> => {
    await page.goto(`${origin}/runs/${runId}`);
    // the threads read redraws every diff, which would drop a line selection made before it lands
    const threads = page.waitForResponse((res) => res.url().endsWith("/threads"));
    await page.locator("#tabPr").click();
    await page.locator(`.pr-tab[data-tab="${tab}"]`).click();
    await threads;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  };

  const aTs = () =>
    page.locator(".diffbox").filter({ has: page.locator('[data-title] bdi:text-is("src/a.ts")') });

  const lineNumber = (line: number) =>
    aTs().locator(`code[data-additions] [data-column-number="${line}"]`);

  const dragLines = async (from: number, to: number): Promise<void> => {
    const start = await lineNumber(from).boundingBox();
    const end = await lineNumber(to).boundingBox();
    if (start === null || end === null) throw new Error("line numbers are not on screen");
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 5 });
    await page.mouse.up();
  };

  const menu = () => page.locator("#prChoices");
  const composer = () => page.locator("#prComposer");
  const codeCommentsToggle = () => page.locator(".pr-code-only > .icon-btn").nth(0);

  test('SC9311: dragging line numbers or pressing a line\'s + offers "Comment on GitHub", which posts the words as typed against the head shown and draws the thread under the lines', async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    await codeCommentsToggle().click();
    expect(await codeCommentsToggle().getAttribute("aria-label")).toBe("Show comments in code");

    // with nothing picked yet, a line's + offers that one line
    const one = await lineNumber(19).boundingBox();
    if (one === null) throw new Error("line 19 is not on screen");
    await page.mouse.move(one.x + one.width / 2, one.y + one.height / 2);
    await aTs().locator("[data-utility-button]").click();
    expect(await menu().getAttribute("aria-label")).toBe("src/a.ts, line 19");
    await page.keyboard.press("Escape");

    await dragLines(18, 20);
    await menu().waitFor();
    expect(await menu().getByRole("menuitem").allTextContents()).toEqual([
      "Ask agent",
      "Comment on GitHub",
    ]);
    await page.keyboard.press("Escape");
    expect(await menu().count()).toBe(0);

    await dragLines(18, 20);
    await menu().waitFor();
    await page.locator(".pr-title").click();
    expect(await menu().count()).toBe(0);

    await dragLines(18, 20);
    await menu().getByRole("menuitem", { name: "Comment on GitHub" }).click();
    expect(await composer().locator(".hint").textContent()).toBe("src/a.ts, lines 18–20");
    await composer().locator("textarea").fill("Rename this");
    await page.keyboard.press("ControlOrMeta+Enter");

    const card = aTs().locator('[slot="annotation-additions-20"] .card.thread');
    await card.waitFor();
    expect(await composer().count()).toBe(0);
    expect(await card.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await card.locator(".md p").textContent()).toBe("Rename this");
    expect(await codeCommentsToggle().getAttribute("aria-label")).toBe("Hide comments in code");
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

  test("SC9312: a refused post stays in the composer with GitHub's error, and sending again posts the file thread above its file", async () => {
    seedGitHub();
    await openTab();
    await lineNumber(20).waitFor();
    // the file thread and the conversation comment it falls back to are both refused
    writeFileSync(join(shim, "fail-next"), "2");

    await aTs().locator("button", { hasText: "Comment on file" }).click();
    await menu().getByRole("menuitem", { name: "Comment on GitHub" }).click();
    expect(await composer().locator(".hint").textContent()).toBe("src/a.ts");
    await composer().locator("textarea").fill("Whole file note");
    await composer().locator("button", { hasText: "Send" }).click();
    await composer().locator(".send-error", { hasText: "HTTP 422" }).waitFor();
    expect(await composer().locator("textarea").inputValue()).toBe("Whole file note");
    expect(await page.locator(".file-threads .card.thread").count()).toBe(0);

    await composer().locator("button", { hasText: "Send" }).click();
    const fileCard = page.locator(".file-threads .card.thread");
    await fileCard.waitFor();
    expect(await composer().count()).toBe(0);
    expect(await fileCard.locator(".md p").textContent()).toBe("Whole file note");
    const above = await aTs().evaluate(
      (box) => box.previousElementSibling?.querySelector(".card.thread .md")?.textContent ?? "",
    );
    expect(above.trim()).toBe("Whole file note");
    const filePosts = posts().filter((call) => call.fields.subject_type === "file");
    expect(filePosts).toHaveLength(2);
    expect(filePosts.every((call) => call.fields.line === undefined)).toBe(true);
    const restPosts = posts().filter((call) => call.args[1] !== "graphql");
    expect(restPosts.at(-1)?.fields.subject_type).toBe("file");
  }, 30000);

  test("SC9706 (SC9313): a person replies to, resolves and unresolves a review thread from the shared card, which folds the card and fades its panel entry, and answers a whole-PR comment", async () => {
    seedGitHub(
      [{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }],
      [{ id: "IC_1", body: "Ship it?" }],
    );
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    const box = card.locator(".reply-box");
    const widths = await card.evaluate((node) => ({
      card: node.clientWidth,
      box: node.querySelector(".reply-box")?.getBoundingClientRect().width ?? 0,
    }));
    expect(Math.abs(widths.box - widths.card)).toBeLessThanOrEqual(1);

    const input = box.getByRole("textbox", { name: "Reply to PRRT_1" });
    expect(await input.getAttribute("placeholder")).toBe("Write a reply on GitHub");
    await input.fill("Because");
    await box.locator("button", { hasText: "Send" }).click();
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    const replies = posts().filter(
      (call) => call.args[1] === "repos/o/alpha/pulls/7/comments/55/replies",
    );
    expect(replies.map((call) => call.body)).toEqual(["Because"]);

    const entry = page.locator(".pr-panel .card.thread.compact", { hasText: "src/a.ts:18" });
    await card.locator(".card-foot button", { hasText: "Resolve" }).click();
    await card.locator(".card-foot button", { hasText: "Unresolve" }).waitFor();
    expect(lastMutation()?.id).toBe("PRRT_1");
    expect(lastMutation()?.query).toContain("resolveReviewThread");
    expect(lastMutation()?.query).not.toContain("unresolveReviewThread");
    expect(await card.locator(".md p").allTextContents()).toEqual(["Why?"]);
    expect(await card.locator(".replies").count()).toBe(0);
    expect(await card.locator(".reply-box").count()).toBe(0);
    expect(await card.locator(".card-foot .status").textContent()).toBe("Resolved");
    expect(await entry.evaluate((node) => getComputedStyle(node).opacity)).toBe("0.6");

    await card.locator(".card-foot button", { hasText: "Unresolve" }).click();
    await card.locator(".reply-box").waitFor();
    expect(lastMutation()?.query).toContain("unresolveReviewThread");
    expect(await card.locator(".md p").allTextContents()).toEqual(["Why?", "Because"]);
    expect(await entry.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");

    await page.locator('.pr-tab[data-tab="description"]').click();
    const shipIt = page.locator(".pr-desc-pane > .pr-threads .card.thread", {
      hasText: "Ship it?",
    });
    await shipIt.locator(".reply-box input").fill("Yes");
    await shipIt.locator(".reply-box input").press("Enter");
    const yes = page.locator(".pr-desc-pane > .pr-threads .card.thread", { hasText: "Yes" });
    await yes.waitFor();
    const issuePosts = posts().filter((call) => call.args[1] === "repos/o/alpha/issues/7/comments");
    expect(issuePosts.map((call) => call.body)).toEqual(["Yes"]);
    expect(
      await page.locator(".pr-desc-pane > .pr-threads .card.thread .card-foot button").count(),
    ).toBe(0);
  }, 30000);

  test("while a reply posts to GitHub its Send button reads Sending… and stays busy until the reply shows on the card", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    writeFileSync(join(shim, "hold"), "");
    try {
      await card.getByRole("textbox", { name: "Reply to PRRT_1" }).fill("Because");
      await card.locator(".reply-box button[type=submit]").click();
      await card.locator('.reply-box button[aria-busy="true"]', { hasText: "Sending…" }).waitFor();
      expect(await card.locator(".reply-box button[type=submit]").isDisabled()).toBe(true);
    } finally {
      rmSync(join(shim, "hold"), { force: true });
    }
    await card.locator(".replies .msg .md p", { hasText: "Because" }).waitFor();
    expect(await card.locator(".reply-box button[type=submit]").textContent()).toBe("Send");
    expect(await card.locator('[aria-busy="true"]').count()).toBe(0);
  }, 30000);

  test("a refused reply shows GitHub's error until the person edits the reply, and a redraw does not bring the old error back", async () => {
    seedGitHub([{ id: "PRRT_1", path: "src/a.ts", line: 18, databaseId: 55, body: "Why?" }]);
    await openTab();
    const card = aTs().locator('[slot="annotation-additions-18"] .card.thread');
    await card.waitFor();
    writeFileSync(join(shim, "fail-next"), "1");
    const input = card.getByRole("textbox", { name: "Reply to PRRT_1" });
    await input.fill("Because");
    await card.locator(".reply-box button", { hasText: "Send" }).click();
    const error = card.locator(".reply-box .send-error");
    await error.filter({ hasText: "HTTP 422" }).waitFor();

    await input.fill("Because it is");
    expect(await error.textContent()).toBe("");

    await page.locator(".pr-bar button", { hasText: "Refresh" }).click();
    await card.getByRole("textbox", { name: "Reply to PRRT_1" }).waitFor();
    expect(await card.getByRole("textbox", { name: "Reply to PRRT_1" }).inputValue()).toBe(
      "Because it is",
    );
    expect(await card.locator(".reply-box .send-error").textContent()).toBe("");
  }, 30000);

  const agentTab = () => page.locator(".pr-panel .threads-tabs [data-tab=agent]");
  const AGENT_OFF =
    "this run takes no agent comments while it is going: its interaction policy is off";

  test("SC9706 (SC9416): a person asks the run's agent about picked lines, reads its formatted answer under them, and a follow-up from the card is stored and answered without a reload or a post to GitHub", async () => {
    seedGitHub();
    await openTab("asking");
    await lineNumber(20).waitFor();

    await dragLines(18, 20);
    await menu().waitFor();
    expect(await menu().getByRole("menuitem").allTextContents()).toEqual([
      "Ask agent",
      "Comment on GitHub",
    ]);
    await menu().getByRole("menuitem", { name: "Ask agent" }).click();
    expect(await composer().locator("h3").textContent()).toBe("Ask the agent");
    await composer().locator("textarea").fill("Why a loop?");
    await page.keyboard.press("ControlOrMeta+Enter");

    const card = aTs().locator('[slot="annotation-additions-20"] .card.thread.agent');
    await card.waitFor();
    expect(await card.locator(".md p").first().textContent()).toBe("Why a loop?");
    expect(await card.locator(".card-head").textContent()).toBe("src/a.ts:18-20");
    expect(await agentTab().locator(".count").textContent()).toBe("1");
    await agentTab().click();
    expect(
      await page.locator(".pr-panel .card.thread.agent.compact .card-head").textContent(),
    ).toBe("src/a.ts:18-20");
    expect(posts().filter((call) => call.args[1]?.endsWith("/comments"))).toEqual([]);

    await until(
      "document.querySelector('.card.thread.agent.inline .status')?.textContent === 'With the agent'",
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
    expect(await answer.locator(".md p").textContent()).toBe("Because.");
    expect(await card.locator(".status").textContent()).toBe("Answered");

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
    expect(await card.locator(".replies .msg .md p").allTextContents()).toEqual([
      "Because.",
      "And why not a map?",
      "A map allocates.",
    ]);
    expect(posts().filter((call) => /\/(comments|replies)$/.test(call.args[1] ?? ""))).toEqual([]);
  }, 60000);

  test("SC9417: on an unattended going run, asking and commenting to the agent are off with the reason, the composer opens on Team with its Agent option struck out, and team and GitHub comments work", async () => {
    seedGitHub();
    await openTab("quiet");
    await lineNumber(20).waitFor();
    await dragLines(18, 20);
    await menu().waitFor();
    const ask = menu().getByRole("menuitem", { name: "Ask agent" });
    expect(await ask.isDisabled()).toBe(true);
    expect(await menu().locator(".selbar-why").textContent()).toBe(AGENT_OFF);
    expect(await menu().getByRole("menuitem", { name: "Comment on GitHub" }).isEnabled()).toBe(
      true,
    );
    await page.keyboard.press("Escape");

    // the same page with another hash stays on the PR view, so the Artifacts tab is pressed
    await page.goto(`${origin}/runs/quiet#artifacts/design.md`);
    await page.locator("#tabArtifacts").click();
    await until("!!document.querySelector('#docRoot')");
    await ensureCommentMode();
    await selectText(false, "Start small");
    await until(barShown);
    await page.click("#selbar button[data-kind=comment]");
    const option = (name: string) => page.locator("#composerAudience").getByRole("radio", { name });
    expect(await option("Agent").isDisabled()).toBe(true);
    const struck = page.locator("#composerAudience label", { hasText: "Agent" });
    expect(await struck.getAttribute("title")).toBe(AGENT_OFF);
    expect(
      await struck.locator("span").evaluate((el) => getComputedStyle(el).textDecorationLine),
    ).toBe("line-through");
    expect(await option("Team").isChecked()).toBe(true);
    const why = page.locator("#composerAgentOff");
    expect(await why.isVisible()).toBe(true);
    expect(await why.locator("svg").count()).toBe(1);
    expect((await why.textContent())?.trim()).toBe(
      "The agent isn't taking comments: its interaction policy is off",
    );
    expect(await page.locator("#batchBtn").isHidden()).toBe(true);
    expect(await page.locator("#sendNowBtn").textContent()).toBe("Post for team ⌘↵");

    await page.fill("#composerText", "Looks right");
    await page.keyboard.press("Control+Enter");
    await until(
      "document.querySelector('#threadsPanel [data-tab=team]').getAttribute('aria-selected') === 'true'",
    );
    await until(
      "document.querySelector('#threadsPanel [data-tab=team] .count').textContent === '1'",
    );
    const team = page.locator("#docRoot .inline-threads .card", { hasText: "Looks right" });
    expect(await team.getAttribute("class")).toContain("team");
    expect(await team.getAttribute("class")).not.toContain("agent");
    expect(await team.locator(".status").textContent()).toBe("For the team");

    await page.click("#threadsPanel [data-tab=agent]");
    const agentCard = page.locator("#docRoot .inline-threads .card", { hasText: "Why so short?" });
    expect(await agentCard.locator(".reply-box input").isDisabled()).toBe(true);
  }, 60000);

  test("SC9: a teammate's words show their login and the viewer's show You; the top-bar form sends once while a send is out, and stays open after a failed one", async () => {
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
    await seedPullRequestRun(storage, run, { alpha: alpha.clone }, [["alpha", PR_URL]]);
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
    expect(await card.locator(".msg .who").allTextContents()).toEqual(["bo", "You"]);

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
    const send = page.locator("#askForm button[type=submit]");
    await page.click("#askBtn");
    await page.click("#askAgentBtn");
    await page.fill("#askFormText", "Why ship today?");
    await send.click();
    await until("document.querySelector('#askForm button[type=submit]').disabled");
    await send.click({ force: true });
    await page.locator("#askFormText").press("Control+Enter");
    release();
    await page.locator("#askForm").waitFor({ state: "hidden" });
    expect(posted).toBe(1);

    await page.unroute("**/runs/names/comments");
    await page.route("**/runs/names/comments", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 500, body: "the store is down" })
        : route.continue(),
    );
    await page.click("#askBtn");
    await page.click("#askAgentBtn");
    await page.fill("#askFormText", "And tomorrow?");
    await send.click();
    await page.locator("#askFormError", { hasText: "the store is down" }).waitFor();
    expect(await page.locator("#askForm").isVisible()).toBe(true);
    expect(await page.locator("#askFormText").inputValue()).toBe("And tomorrow?");
    expect(await send.isEnabled()).toBe(true);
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
      aTs().locator(".card.thread.agent", { hasText: text }).locator(".byline .who").first();
    await card("Who wrote this?").waitFor();
    expect(await card("Who wrote this?").textContent()).toBe("cy");
    expect(await card("Is it tested?").textContent()).toBe("You");
  }, 60000);

  test("SC9418: a question stays under its lines after a commit that leaves them alone, a whole-file question stays above its file, and a commit that changes the lines moves the first to the Agent tab's Outdated with the code as asked", async () => {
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
    const onLine = aTs().locator('[slot="annotation-additions-20"] .card.thread.agent', {
      hasText: "Is this needed?",
    });
    const onFile = page.locator(".file-threads .card.thread.agent", { hasText: "Who owns this?" });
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
    const refresh = () => page.locator(".pr-bar button", { hasText: "Refresh" }).click();

    pushHead({ "src/b.ts": "export const b = 1;\n" });
    await refresh();
    await page
      .locator(".diffbox")
      .filter({ has: page.locator('[data-title] bdi:text-is("src/b.ts")') })
      .waitFor();
    await onLine.waitFor();
    await onFile.waitFor();
    await agentTab().click();
    const outdated = page.locator(".pr-panel details.outdated");
    const outdatedCard = outdated.locator(".card.thread.agent", { hasText: "Is this needed?" });
    expect(await outdatedCard.count()).toBe(0);

    const edited = git(own.source, "show", `${own.featSha}:src/a.ts`).replace(
      "line20 = 2000",
      "line20 = 3",
    );
    pushHead({ "src/a.ts": `${edited}\n` });
    await refresh();
    await until(
      "!document.querySelector('.diffbox [slot=\"annotation-additions-20\"] .card.thread.agent')",
    );
    await onFile.waitFor();
    await agentTab().click();
    await outdated.locator("summary").click();
    await outdatedCard.waitFor();
    expect(await outdatedCard.locator(".card-head").textContent()).toBe(
      `src/a.ts:18-20 · commit ${own.featSha.slice(0, 7)}`,
    );
    expect(await outdatedCard.locator(".snippet").textContent()).toBe(snippet);
    expect(
      await outdated.locator(".card.thread.agent", { hasText: "Who owns this?" }).count(),
    ).toBe(0);
  }, 60000);

  const mergeMain = () => page.locator(".pr-merge-main");
  const confirmBox = () => page.locator('.pr-confirm[aria-label="Confirm merge"]');
  const refusal = () => page.locator('.pr-head [role="alert"]');

  test("the header lists each CI check with a link to its run, and the merge button merges as the person after the in-page confirm, pinned to the head shown", async () => {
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
    await page.locator(".pr-checks-btn").waitFor();
    expect(await page.locator(".pr-checks-sum").textContent()).toBe("1 failed");

    await page.locator(".pr-checks-btn").click();
    const checks = page.locator(".pr-pop.pr-checks .pr-check");
    expect(await checks.allTextContents()).toEqual([
      "FailedCI / testDetails",
      "PassedCI / lintDetails",
    ]);
    const details = checks.first().locator("a");
    expect(await details.getAttribute("href")).toBe(
      "https://github.com/o/alpha/actions/runs/1/job/2",
    );
    expect(await details.getAttribute("target")).toBe("_blank");
    await page.keyboard.press("Escape");
    expect(await page.locator(".pr-pop").count()).toBe(0);

    // a failed check keeps the button but names the risk
    expect(await mergeMain().textContent()).toBe("Merge anyway");
    const mergeCalls = () => shimCalls().filter((call) => call.args[1] === "merge");

    await mergeMain().click();
    expect(await confirmBox().locator(".title").textContent()).toBe("Merge #7 into main?");
    expect(await confirmBox().locator(".hint").textContent()).toBe(
      "All commits become one commit on main. It goes out under your GitHub name.",
    );
    await confirmBox().locator("button", { hasText: "Cancel" }).click();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(mergeCalls()).toEqual([]);

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();
    await page.locator('.pr-state[data-state="merged"]').waitFor();
    expect(await page.locator(".pr-state").textContent()).toBe("Merged");
    expect(await page.locator(".pr-outcome").textContent()).toBe("Merged into main");
    expect(await page.locator(".pr-split").count()).toBe(0);
    expect(dialogs).toEqual([]);
    expect(mergeCalls().map((call) => [call.args, call.tokens])).toEqual([
      [
        ["pr", "merge", "--squash", "--match-head-commit", featSha, "--", PR_URL],
        [PERSON_TOKEN, PERSON_TOKEN],
      ],
    ]);
  }, 30000);

  test("at phone and tablet widths the header wraps and the checks list, method menu and confirm box stay inside the window", async () => {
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
      await page.locator(".pr-checks-btn").waitFor();
      await arrow.click();
      expect(await inside(".pr-pop")).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".pr-merge-main").click();
      await page.locator(".pr-confirm").waitFor();
      expect(await inside(".pr-confirm")).toBe(true);
      expect(await inside(".pr-confirm .primary")).toBe(true);
      await page.keyboard.press("Escape");
      await page.locator(".pr-checks-btn").click();
      expect(await inside(".pr-checks")).toBe(true);
      await page.keyboard.press("Escape");
    }
  }, 30000);

  test("the arrow lists the three methods with their hints, the pick labels the button and is remembered, and Rebase merges with --rebase", async () => {
    seedGitHub();
    await openTab();
    await mergeMain().waitFor();
    expect(await mergeMain().textContent()).toBe("Squash and merge");

    await page.locator(".pr-merge-arrow").click();
    expect(await page.locator(".pr-method").allTextContents()).toEqual([
      "Squash and mergeAll commits become one commit on main.",
      "Create a merge commitEvery commit is kept, plus a merge commit.",
      "Rebase and mergeEvery commit is replayed on top of main.",
    ]);
    await page.locator(".pr-method", { hasText: "Rebase and merge" }).click();
    expect(await page.locator(".pr-pop").count()).toBe(0);
    expect(await mergeMain().textContent()).toBe("Rebase and merge");

    await page.reload();
    await page.locator("#tabPr").click();
    expect(await mergeMain().textContent()).toBe("Rebase and merge");

    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Rebase and merge" }).click();
    await page.locator('.pr-state[data-state="merged"]').waitFor();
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
    expect(await page.locator(".pr-outcome").textContent()).toBe(
      "Queued. GitHub merges it when the queue's checks pass",
    );
    expect(await page.locator(".pr-state").textContent()).toBe("Open");
    expect(await page.locator(".pr-split").count()).toBe(0);
  }, 30000);

  test("CI checks that cannot be fetched say so instead of reading for good", async () => {
    seedGitHub();
    await page.route("**/pull-requests/alpha/checks", (route) => route.abort());
    try {
      await openTab();
      const sum = page.locator(".pr-checks-sum");
      await sum.filter({ hasText: "could not be read" }).waitFor();
      expect(await sum.textContent()).toStartWith("CI checks could not be read: ");
    } finally {
      await page.unroute("**/pull-requests/alpha/checks");
    }
  }, 30000);

  test("until CI checks load, the summary reads 'Reading CI checks…' and the merge button is drawn quiet", async () => {
    seedGitHub();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/pull-requests/alpha/checks", async (route) => {
      await held;
      await route.continue();
    });
    try {
      await openTab();
      expect(await page.locator(".pr-checks-sum").textContent()).toBe("Reading CI checks…");
      expect(await mergeMain().getAttribute("class")).toContain("quiet");
      expect(await mergeMain().textContent()).toBe("Squash and merge");
      release();
      await page.locator(".pr-checks-sum").filter({ hasText: "No CI checks" }).waitFor();
      expect(await mergeMain().getAttribute("class")).toContain("primary");
    } finally {
      release();
      await page.unroute("**/pull-requests/alpha/checks");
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
    expect(await page.locator(".pr-checks-sum").textContent()).toBe("1 check running");
    expect(await mergeMain().getAttribute("class")).toContain("quiet");
    expect(await mergeMain().isEnabled()).toBe(true);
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

      expect(await page.locator(".pr-state").getAttribute("data-state")).toBe("closed");
      expect(await page.locator(".pr-state").textContent()).toBe("Closed");
      expect(await page.locator(".pr-outcome").textContent()).toBe("Closed without merging");
      expect(await page.locator(".pr-split").count()).toBe(0);
    },
    30000,
  );

  test("an open draft pull request is badged Draft and says to mark it ready on GitHub", async () => {
    seedGitHub([], [], [], { pr: { isDraft: true } });
    await openTab();
    await page.locator(".pr-outcome").waitFor();

    expect(await page.locator(".pr-state").getAttribute("data-state")).toBe("draft");
    expect(await page.locator(".pr-state").textContent()).toBe("Draft");
    expect(await page.locator(".pr-outcome").textContent()).toBe(
      "Mark it ready on GitHub to merge",
    );
    expect(await page.locator(".pr-split").count()).toBe(0);
  }, 30000);

  test("a merge GitHub refuses shows 'Not merged.' and GitHub's words in the header and gives the button back", async () => {
    seedGitHub([], [], [], { merge: "refuse" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "base branch policy" }).waitFor();
    expect(await refusal().textContent()).toBe(
      "Not merged. Pull request is not mergeable: the base branch policy prohibits the merge.",
    );
    expect(await mergeMain().isEnabled()).toBe(true);
    expect(await page.locator(".pr-state").textContent()).toBe("Open");
  }, 30000);

  test("a merge refused because the head moved tells the person to refresh and look again", async () => {
    seedGitHub([], [], [], { merge: "moved" });
    await openTab();
    await mergeMain().click();
    await confirmBox().locator("button", { hasText: "Squash and merge" }).click();

    await refusal().filter({ hasText: "Not merged" }).waitFor();
    expect(await refusal().textContent()).toBe(
      "Not merged. New commits were pushed after you opened this page. Refresh, look again, then merge.",
    );
    expect(await mergeMain().isEnabled()).toBe(true);
  }, 30000);
});

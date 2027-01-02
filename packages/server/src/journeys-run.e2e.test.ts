import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue, State, WorkflowRun } from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import type { Locator } from "playwright";
import {
  API_URL,
  addWorktree,
  EMPTY_BOX,
  fakeGitHub,
  git,
  LONG_CODE,
  menuLinesOf,
  openInbox,
  RULE,
  seedUser,
  WEB_URL,
  writeTree,
} from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTestSession,
  addTwoRepoRun,
  answerQuestion,
  askQuestion,
  blockedOn,
  deliverAnswers,
  emitOn,
  JOURNEY_MS,
  openPullRequest,
  planning,
  start,
  stopAppsAfterEach,
  type TestApp,
  waitsFor,
} from "./test-app.ts";
import {
  becomes,
  expectPage,
  openBrowser,
  openPhone,
  page,
  waitDrawn,
  waitUsed,
} from "./test-browser.ts";
import {
  agentPanel,
  codeTab,
  filePage,
  homePage,
  notices,
  questionForm,
  runPage,
  runsPage,
  sessionsTab,
  standsAt,
} from "./test-pages.ts";

// How a person walks a run's page, and how they answer its questions there.

openBrowser();
stopAppsAfterEach();

// Stands in for the hook that waits beside the agent's menu, until the test ends it.
const hooks: Bun.Subprocess[] = [];

const startHook = (): Bun.Subprocess => {
  const hook = Bun.spawn(["sleep", "600"]);
  hooks.push(hook);
  return hook;
};

const endHook = async (hook: Bun.Subprocess): Promise<void> => {
  hook.kill();
  await hook.exited;
};

afterEach(async () => {
  for (const hook of hooks.splice(0)) await endHook(hook);
});

describe("a run's page", () => {
  test(
    "the Overview names a run's branch and worktree once it has them, a line for each of several repositories, copies each, and crosses out a worktree that was deleted; on a server with sign-in it says the folder is there",
    async () => {
      const app = await start();
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const cwd = await addTestProject(app, "solo");
      const cards = addWorktree("cards");
      const workspace = (repositories: State["workspace"]["repositories"]) => ({
        workspace: { type: "multi" as const, path: runDirOf(cwd, "x"), repositories },
      });
      const add = (name: string, repositories: State["workspace"]["repositories"]) =>
        addTestRun(app, { name, project: "solo", cwd, live: true, state: workspace(repositories) });
      await add("own-folder", { solo: { ...cards, path: cwd } });
      await add("one", { cards });
      const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

      await runPage.open(app.origin, "r-own-folder");
      await expectPage(runPage.fact("Project")).toHaveText("solo");
      for (const name of ["Branch", "Worktree"])
        await expectPage(runPage.fact(name)).toHaveCount(0);

      await runPage.open(app.origin, "r-one");
      await expectPage(runPage.fact("Branch")).toHaveText("cardsfrom main");
      await runPage.fact("Branch").getByRole("button", { name: "Copy branch" }).click();
      await becomes(clipboard, "cards");
      await expectPage(runPage.fact("Worktree")).toHaveText(cards.path);
      await runPage.fact("Worktree").getByRole("button").click();
      await becomes(clipboard, cards.path);

      const { api, web } = await addTwoRepoRun(app);
      await runPage.open(app.origin, "r-gift-cards");
      await expectPage(runPage.fact("Branches").locator(".repo-line")).toHaveText([
        "checkout-apicardsfrom main",
        "checkout-webcardsfrom main",
      ]);
      const worktrees = runPage.fact("Worktrees").locator(".repo-line");
      await expectPage(worktrees).toHaveText([
        `checkout-api${api.path}`,
        `checkout-web${web.path}`,
      ]);
      rmSync(web.path, { recursive: true });
      await expectPage(worktrees.nth(1)).toHaveText(`checkout-web${web.path}deleted`);
      await expectPage(worktrees.nth(1).getByRole("button")).toHaveCount(0);
      await expectPage(worktrees.nth(1).locator("code")).toHaveCSS(
        "text-decoration-line",
        "line-through",
      );
      await expectPage(worktrees.first().getByRole("button")).toHaveCount(1);

      const shared = await start({ gated: true });
      const asha = await seedUser(shared.storage, {
        name: "Asha",
        github: { id: 1, login: "asha" },
      });
      await shared.signIn(asha);
      const state = workspace({ cards });
      await addTestRun(shared, { name: "one", project: "solo", cwd, live: true, state });
      await runPage.open(shared.origin, "r-one");
      await expectPage(runPage.fact("Worktree on the server")).toHaveText(cards.path);
    },
    JOURNEY_MS,
  );

  const REVIEWS = [
    "name: task",
    "nodes:",
    '  - { id: planning, type: exec, runtime: sh, script: "true", input: {} }',
    "  - { id: compact-after-planning, type: context, action: compact }",
    "  - id: review-loop",
    "    type: loop",
    '    until: "{{ false }}"',
    "    maxIterations: 3",
    "    nodes:",
    '      - { id: code-review, type: exec, runtime: sh, script: "true", input: {} }',
    '      - { id: fix, type: exec, runtime: sh, script: "true", input: {} }',
    '  - { id: commit, type: exec, runtime: sh, script: "true", input: {} }',
    "",
  ].join("\n");

  test(
    "the Overview follows a run: the step at hand with its loop's round, an agent gone quiet, the step that ended last, and what each repo changed before and after its pull request; a repo leads to its code and Back returns; the code is read only when it changed; and the end brings the result",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const cwd = await addTestProject(app, "shop");
      const [api, web] = [addWorktree("checkout-api"), addWorktree("checkout-web")];
      const run = await addTestRun(app, {
        name: "gift-cards",
        project: "shop",
        cwd,
        live: true,
        state: {
          workspace: {
            type: "multi",
            path: runDirOf(cwd, "gift-cards"),
            repositories: { "checkout-api": api, "checkout-web": web },
          },
        },
        files: { "workflow.yaml": REVIEWS },
      });
      const emit = async (
        type: string,
        nodeId?: string,
        payload: Record<string, JsonValue> = {},
      ) => {
        const node = nodeId === undefined ? {} : { nodeId, nodeRunId: `n-${nodeId}` };
        const named = { id: run.id, cwd, name: "gift-cards" };
        const event = { source: "workflow", type: `workflow.${type}`, ...node, payload };
        const added = await appendRunEvent(app.storage, named, event);
        if (!added.ok) throw new Error(added.error);
      };
      const finish = async (id: string, about: Record<string, JsonValue>, summary?: string) => {
        await emit("node.started", id, about);
        const said = summary === undefined ? {} : { summary };
        await emit("node.completed", id, { ...about, attempts: 1, ...said });
      };
      const inLoop = { nodeType: "exec", parents: ["review-loop"] };
      const has = (at: ReturnType<typeof runPage.atWork>, words: string | RegExp) =>
        at.filter({ hasText: words }).waitFor();

      await page.clock.install();
      await runPage.open(app.origin, run.id);
      await runPage.atWork().waitFor();
      await expectPage(runPage.justFinished()).toBeHidden();
      await expectPage(runPage.active()).toHaveCount(0);
      await has(runPage.repo("checkout-api"), "No changes yet");

      await finish("planning", { nodeType: "exec" }, "Cards are kept per person.\nTwo new tables.");
      await finish("compact-after-planning", { nodeType: "context" });
      await has(runPage.justFinished(), "Planning");
      await expectPage(runPage.justFinished()).toContainText("person.\nTwo new tables.", {
        useInnerText: true,
      });
      await emit("node.started", "review-loop", { nodeType: "loop" });
      await finish("code-review", inLoop);
      await finish("fix", inLoop, "All 7 problems are fixed.");
      await emit("node.iterated", "review-loop", { nodeType: "loop", iteration: 2, output: {} });
      await emit("node.started", "code-review", inLoop);
      await has(runPage.atWork(), "Code review, round 2");
      await has(runPage.atWork(), "2 of 4 steps");
      await has(runPage.justFinished(), /Fix, round 1.*All 7 problems/s);

      await addTestSession(app, "gift-cards", 1, [["agent", "Reviewing."]], { began: 0 });
      await runPage.active().waitFor();
      // only the page's own clock moves on
      await page.clock.fastForward("12:00");
      await runPage.quiet().waitFor();
      await expectPage(runPage.active()).toHaveCount(0);

      const reads: string[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/changes")) reads.push(new URL(request.url()).pathname);
      });
      writeTree(api.path, { "src/a.ts": "export const a = 2;\n", "src/c.ts": "one\ntwo\n" });
      writeTree(web.path, { "src/b.ts": "export const b = 2;\n" });
      await has(runPage.repo("checkout-api"), /2 files.*\+3.*−1/s);
      await has(runPage.repo("checkout-web"), /1 file.*\+1.*−1/s);
      expect(reads).toEqual([]);
      await runPage.openRepo("checkout-web");
      await codeTab.line("src/b.ts", "b = 2").waitFor();
      await standsAt("Code checkout-web code");
      await runPage.back();
      await standsAt("Overview");
      await runPage.openRepo("checkout-api");
      await codeTab.line("src/a.ts", "a = 2").waitFor();
      const before = reads.length;
      // no timer of the page reads it; worktree-changes.test.ts has when the server does
      await page.clock.fastForward(61_000);
      await waitDrawn();
      expect(reads.length).toBe(before);
      writeTree(api.path, { "src/a.ts": "export const a = 3;\n" });
      await codeTab.line("src/a.ts", "a = 3").waitFor();
      // the code of the repo that did not change is not sent again
      expect(reads.slice(before)).toEqual([
        "/runs/r-gift-cards/changes",
        "/runs/r-gift-cards/code/checkout-api/changes",
      ]);
      await runPage.back();
      await standsAt("Overview");
      // read again once it is on screen, and not before
      const unseen = reads.length;
      writeTree(web.path, { "src/b.ts": "export const b = 3;\nexport const c = 3;\n" });
      await has(runPage.repo("checkout-web"), "+2");
      expect(reads.length).toBe(unseen);
      await runPage.openRepo("checkout-web");
      await codeTab.line("src/b.ts", "b = 3").waitFor();
      await runPage.back();

      git(api.path, "commit", "-qam", "Work");
      git(api.path, "push", "-q", "origin", "cards");
      github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      const link = runPage.repo("checkout-api").getByRole("link");
      await link.waitFor();
      await expectPage(link).toHaveAttribute("href", API_URL);
      await expectPage(runPage.repo("checkout-web").getByRole("link")).toHaveCount(0);

      await emit("node.completed", "code-review", { ...inLoop, attempts: 1 });
      await emit("node.completed", "review-loop", { nodeType: "loop", attempts: 1 });
      await finish("commit", { nodeType: "exec" }, "Gift cards work.");
      await emit("completed");
      await has(runPage.result(), "Gift cards work.");
      await expectPage(runPage.atWork()).toBeHidden();
      // the pull request holds the one file that was committed
      await runPage.reload();
      await has(runPage.repo("checkout-api"), /1 file.*\+1.*−1/s);
      await runPage.repo("checkout-api").locator(".mark").waitFor();

      // nothing reads a finished run's code by itself, and Refresh does
      await runPage.openRepo("checkout-web");
      await codeTab.line("src/b.ts", "b = 3").waitFor();
      const finished = reads.length;
      writeTree(web.path, { "src/b.ts": "export const b = 4;\n" });
      await page.clock.fastForward(61_000);
      await waitDrawn();
      expect(reads.length).toBe(finished);
      await codeTab.refresh();
      await codeTab.line("src/b.ts", "b = 4").waitFor();
    },
    2 * JOURNEY_MS,
  );

  const paragraphs = (words: string, count: number): string[] =>
    Array.from({ length: count }, (_, i) => `${words} ${i + 1}, long enough to fill a line.\n`);

  const LONG_DESIGN = [
    "# Design",
    "",
    "Jump to [the approach](#approach), read [the plan](plan.md) or [the code](../src/a.ts).",
    "",
    ...paragraphs("Design paragraph", 80),
    "## Approach",
    "",
    ...paragraphs("Approach paragraph", 80),
  ].join("\n");

  const LONG_PLAN = ["# Plan", "", ...paragraphs("Plan paragraph", 120)].join("\n");

  // A run that waits for its plan to be approved, with a design a step wrote, a session with a
  // subagent, and two repositories whose pull requests each change two long files.
  const addRunToWalk = async (app: TestApp, github: ReturnType<typeof fakeGitHub>) => {
    const cwd = await addTestProject(app, "shop");
    const [api, web] = [addWorktree("checkout-api"), addWorktree("checkout-web")];
    const design = { type: "design", path: "artifacts/design.md" };
    const run = await addTestRun(app, {
      name: "gift-cards",
      project: "shop",
      cwd,
      live: true,
      state: {
        ...blockedOn(waitsFor("artifacts/plan.md")),
        nodeRuns: { planning },
        workspace: {
          type: "multi",
          path: runDirOf(cwd, "gift-cards"),
          repositories: { "checkout-api": api, "checkout-web": web },
        },
      },
      files: {
        "artifacts/design.md": LONG_DESIGN,
        "artifacts/plan.md": LONG_PLAN,
      },
    });
    for (const [{ path }, repo, url] of [
      [api, "checkout-api", API_URL],
      [web, "checkout-web", WEB_URL],
    ] as const) {
      writeTree(path, {
        "src/a.ts": `${LONG_CODE.join("\n")}\n`,
        "src/b.ts": `${LONG_CODE.join("\n")}\n`,
      });
      git(path, "commit", "-qam", "Work");
      git(path, "push", "-q", "origin", "cards");
      github.heads.set(url, git(path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, [repo, url]);
    }
    const done = { nodeType: "exec", attempts: 1, artifacts: [design] };
    await emitOn(app, run, "workflow.node.started", { nodeType: "exec" }, "design");
    await emitOn(app, run, "workflow.node.completed", done, "design");
    const said = paragraphs("Message", 40).map(
      (words, i) => [i % 2 ? "agent" : "user", words] as const,
    );
    const explorer = {
      name: "Explore the code",
      model: "claude-haiku-5-5",
      seconds: 90,
      calls: 30,
    };
    await addTestSession(app, "gift-cards", 1.2, said, {
      subagents: [{ ...explorer, tokens: 1200 }],
    });
    return run;
  };

  test(
    "Back and Forward walk a run one press at a time through its tabs, files, logs, repositories and code, each where it was scrolled; a press on what is open, a scroll and a search add no step; and Back from the first step leaves for Runs",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
      await addRunToWalk(app, github);
      await page.setViewportSize({ width: 1400, height: 800 });

      await runsPage.open(app.origin);
      await runsPage.openRun("gift-cards");
      await runPage.openTab("Activity");
      await runPage.openTab("Activity");
      await runPage.activityStep("design").locator("summary").click();
      await runPage.chip("design").click();
      await filePage.reads("Design paragraph 1");
      await filePage.scrollTo(600);
      await filePage.open("plan.md");
      await filePage.reads("Plan paragraph 1");
      await filePage.scrollTo(300);
      await becomes(() => filePage.scrollTop(), 300);
      await runPage.openTab("Sessions");
      await sessionsTab.log("Explore the code").waitFor();
      await sessionsTab.search("Message 3");
      await sessionsTab.search("");
      await sessionsTab.scrollTo(200);
      await sessionsTab.open("Explore the code");
      await runPage.openTab("Code");
      await codeTab.mergeButton().waitFor();
      await codeTab.openCode();
      await codeTab.line("src/a.ts", "line1 = 1").waitFor();
      await codeTab.openFile("src/b.ts");
      await codeTab.scrollTo((await codeTab.scrollTop()) + 250);
      const inCode = await codeTab.firstLineBelowTop("src/b.ts");
      expect(inCode).toBeLessThan(-150);
      await codeTab.show("checkout-web");
      await codeTab.line("src/a.ts", "line1 = 1").waitFor();
      await runPage.openTab("Overview");
      await runPage.openTab("Overview");
      await runPage.needs().click();
      await standsAt("Artifacts plan.md");

      const back = async (place: string): Promise<void> => {
        await runPage.back();
        await standsAt(place);
      };
      await back("Overview");
      await back("Code checkout-web code");
      await back("Code checkout-api code src/b.ts");
      await becomes(() => codeTab.firstLineBelowTop("src/b.ts"), inCode, { slack: 4 });
      await back("Code checkout-api code");
      await back("Code checkout-api description");
      await back("Sessions Explore the code");
      await back("Sessions Session 1");
      await becomes(sessionsTab.scrollTop, 200, { slack: 4 });
      await back("Artifacts plan.md");
      await becomes(filePage.scrollTop, 300, { slack: 4 });
      await back("Artifacts design.md");
      await becomes(filePage.scrollTop, 600, { slack: 4 });
      await back("Activity");
      await back("Overview");
      await runPage.back();
      await runsPage.isOpen();

      const forward = async (place: string): Promise<void> => {
        await runPage.forward();
        await standsAt(place);
      };
      await runPage.forward();
      await runPage.isOpen();
      await standsAt("Overview");
      await forward("Activity");
      await forward("Artifacts design.md");
      await becomes(filePage.scrollTop, 600, { slack: 4 });
      await forward("Artifacts plan.md");
      await becomes(filePage.scrollTop, 300, { slack: 4 });
      await forward("Sessions Session 1");
      await forward("Sessions Explore the code");
      await forward("Code checkout-api description");
      await forward("Code checkout-api code");
      await forward("Code checkout-api code src/b.ts");
      await becomes(() => codeTab.firstLineBelowTop("src/b.ts"), inCode, { slack: 4 });
      await forward("Code checkout-web code");
    },
    2 * JOURNEY_MS,
  );

  test(
    "an address opens its place when it is pasted or reloaded: the terminal, a subagent's log, a file of a repository's code, a file and its section; a % that encodes nothing still opens the run, and an address written over the open page opens its place as a step",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host, screen: "ready for input" });
      const run = await addRunToWalk(app, github);
      await page.setViewportSize({ width: 1400, height: 800 });
      const paste = async (address: string): Promise<void> => {
        await page.goto("about:blank");
        await runPage.open(app.origin, run.id, address);
      };

      await paste("#terminal");
      await standsAt("Terminal");
      await runPage.terminalReads("ready for input");
      await runPage.reload();
      await standsAt("Terminal");

      await paste("#sessions/s-gift-cards/s-gift-cards-sub-0");
      await standsAt("Sessions Explore the code");
      await runPage.reload();
      await standsAt("Sessions Explore the code");

      await paste("#code/checkout-web/files/src/b.ts");
      await standsAt("Code checkout-web code src/b.ts");
      await becomes(() => codeTab.firstLineBelowTop("src/b.ts"), 75, { slack: 75 });
      await codeTab.rests();
      await codeTab.scrollTo((await codeTab.scrollTop()) + 250);
      const inCode = await codeTab.firstLineBelowTop("src/b.ts");
      await runPage.savesScroll(".pr-body");
      await runPage.reload();
      await standsAt("Code checkout-web code src/b.ts");
      await becomes(() => codeTab.firstLineBelowTop("src/b.ts"), inCode, { slack: 4 });

      await paste("#code/checkout-api");
      await standsAt("Code checkout-api description");

      await paste("#artifacts/design.md#approach");
      await standsAt("Artifacts design.md");
      await becomes(() => filePage.headingBelowTop("Approach"), 80, { slack: 80 });
      await filePage.scrollTo(900);
      await becomes(() => filePage.scrollTop(), 900);
      await runPage.savesScroll("#docPane");
      await runPage.reload();
      await standsAt("Artifacts design.md");
      await becomes(filePage.scrollTop, 900, { slack: 4 });

      await paste("#artifacts/100%.md");
      await standsAt("Artifacts plan.md");

      await page.evaluate(() => location.assign("#steps"));
      await standsAt("Activity");
      await runPage.back();
      await standsAt("Artifacts plan.md");
    },
    2 * JOURNEY_MS,
  );

  test(
    "a link in a document goes to its section or its file and Back returns from each, a comment's place, pressed on another tab, goes to its words and Back returns there, Back pressed twice while code still loads ends two steps back, Back after the terminal closed on the Overview it was opened from leaves that Overview, and on a phone Back returns the window to where it was",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
      const run = await addRunToWalk(app, github);
      await page.setViewportSize({ width: 1400, height: 800 });
      const back = async (place: string): Promise<void> => {
        await runPage.back();
        await standsAt(place);
      };

      await runPage.open(app.origin, run.id, "#artifacts/design.md");
      await filePage.reads("Design paragraph 1");
      await filePage.link("the approach").click();
      await becomes(() => filePage.headingBelowTop("Approach"), 80, { slack: 80 });
      await back("Artifacts design.md");
      await becomes(filePage.scrollTop, 0, { slack: 4 });
      expect(runPage.address()).toBe("#artifacts/design.md");
      await filePage.link("the plan").click();
      await standsAt("Artifacts plan.md");
      await back("Artifacts design.md");
      await filePage.link("the code").click();
      await waitDrawn();
      expect(new URL(page.url()).pathname).toBe(`/runs/${run.id}`);
      await standsAt("Artifacts design.md");

      await filePage.select("Design paragraph 40");
      await filePage.comment("Is this still true?");
      await runPage.openTab("Activity");
      await agentPanel.seeAll().click();
      await agentPanel.place("Is this still true?").click();
      await standsAt("Artifacts design.md");
      await becomes(async () => (await filePage.scrollTop()) > 300, true);
      await back("Activity");
      await back("Artifacts design.md");

      await runPage.openTab("Sessions");
      await runPage.openTab("Code");
      await codeTab.mergeButton().waitFor();
      const pull = Promise.withResolvers<void>();
      await page.route("**/pull-requests/checkout-web", async (route) => {
        await pull.promise;
        await route.continue();
      });
      const read = page.waitForResponse("**/pull-requests/checkout-web");
      await codeTab.card("checkout-web").click();
      await runPage.back();
      await runPage.back();
      await standsAt("Sessions Session 1");
      pull.resolve();
      await waitUsed(read);
      await becomes(() => runPage.place(), "Sessions Session 1");

      await runPage.openTab("Activity");
      await runPage.openTab("Overview");
      await runPage.openTab("Terminal");
      app.alive.delete("t-gift-cards");
      await standsAt("Overview");
      await back("Activity");

      await page.setViewportSize({ width: 390, height: 800 });
      await runPage.openTab("Artifacts");
      await filePage.open("plan.md");
      await filePage.reads("Plan paragraph 1");
      await runPage.scrollWindowTo(1500);
      const at = await runPage.windowTop();
      expect(at).toBeGreaterThan(1000);
      await runPage.tapTab("Activity");
      await back("Artifacts plan.md");
      await becomes(runPage.windowTop, at, { slack: 4 });
    },
    2 * JOURNEY_MS,
  );

  const readSubmitted = async (app: TestApp, run: WorkflowRun): Promise<readonly JsonValue[]> =>
    (await app.storage.runs.readEvents(run.id))
      .filter(({ type }) => type === "agent.question.submitted")
      .map(({ payload }) => payload);

  // Presses Tab until CONTROL has the focus.
  const tabTo = async (control: Locator): Promise<void> => {
    for (let presses = 0; presses < 80; presses++) {
      if (await control.evaluate((node) => node === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    await expectPage(control).toBeFocused();
  };

  const addAskingRun = async (
    app: TestApp,
    seed: Pick<Parameters<typeof addTestRun>[1], "run" | "state"> = {},
  ): Promise<WorkflowRun> => {
    const run = await addTestRun(app, {
      name: "comment-links",
      project: "shop",
      cwd: await addTestProject(app, "shop"),
      live: true,
      ...seed,
    });
    await emitOn(app, run, "workflow.node.started", { nodeType: "agent" }, "implement");
    return run;
  };

  test(
    "SC15: from Home a person answers three questions with the keyboard, changes one after the page redraws and another tab was open, sends them once, and on a phone answers the next by touch",
    async () => {
      const app = await start();
      const run = await addAskingRun(app);
      const [reload, kinds, icon] = ["What does a reload do?", "Which kinds?", "Where does it go?"];
      await askQuestion(app, run, {
        toolUseId: "t1",
        questions: [
          { question: reload, header: "Reload", options: ["Open it again", "Open the tab only"] },
          {
            question: kinds,
            header: "Kinds",
            options: ["Yok comments", "Review threads", "Whole pull request"],
            multiSelect: true,
          },
          { question: icon, options: ["Before the arrow", "In a menu"] },
        ],
      });
      await page.clock.install();
      await homePage.open(app.origin);
      await expectPage(homePage.waiting("comment-links").locator("a.button")).toHaveText("Answer");
      await homePage.openWaiting("comment-links");

      await expectPage(questionForm.tabs()).toHaveCount(3);
      await expectPage(questionForm.tab("Question 3")).toBeVisible();
      await tabTo(questionForm.choice("Open it again"));
      await page.keyboard.press("ArrowDown");
      await expectPage(questionForm.choice("Open the tab only")).toBeChecked();
      await tabTo(questionForm.main());
      await page.keyboard.press("Enter");
      await expectPage(questionForm.choice("Yok comments")).toBeFocused();
      await page.keyboard.press("Space");
      await tabTo(questionForm.choice("Whole pull request"));
      await page.keyboard.press("Space");
      await tabTo(questionForm.main());
      await page.keyboard.press("Enter");
      await expectPage(questionForm.choice("Before the arrow")).toBeFocused();
      await page.keyboard.press("ArrowUp");
      await expectPage(questionForm.ownWords()).toBeFocused();
      await page.keyboard.type("Beside the");

      const waited = (await questionForm.waited().textContent()) ?? "";
      await page.clock.fastForward("01:00");
      await expectPage(questionForm.waited()).not.toHaveText(waited);
      const [workspaceDir, startSha] = [join(run.cwd, "links"), "a".repeat(40)];
      const repository = { name: "shop", worktreeDir: workspaceDir, checkoutDir: run.cwd };
      await emitOn(app, run, "workspace.created", {
        layout: "mono",
        branch: "links",
        workspaceDir,
        repositories: { shop: { ...repository, baseBranch: "main", startSha } },
      });
      await expectPage(runPage.fact("Branch")).toContainText("links");
      const [terminal = ""] = app.alive;
      app.alive.delete(terminal);
      await expectPage(questionForm.self()).toBeHidden();
      app.alive.add(terminal);
      await expectPage(questionForm.self()).toBeVisible();
      await questionForm.ownWords().focus();
      await page.keyboard.type(" title");
      await questionForm.tab("Question 3").focus();
      await page.keyboard.press("ArrowRight");
      await expectPage(questionForm.tab("Reload")).toBeFocused();
      await expectPage(questionForm.choice("Open the tab only")).toBeChecked();
      await questionForm.choice("Open it again").check();

      await runPage.openTab("Activity");
      await expectPage(runPage.now()).toContainText(reload);
      await runPage.needs().click();
      await expectPage(questionForm.choice("Open it again")).toBeFocused();
      await expectPage(questionForm.choice("Open it again")).toBeChecked();
      await expectPage(runPage.now()).toBeHidden();
      expect(await readSubmitted(app, run)).toEqual([]);

      await page.route("**/questions/t1/answers", (route) => route.abort(), { times: 1 });
      const unsent = page.waitForEvent("requestfailed");
      await questionForm.main().click();
      await unsent;
      await expectPage(questionForm.main()).toBeEnabled();
      await expectPage(questionForm.choice("Open it again")).toBeChecked();
      expect(await readSubmitted(app, run)).toEqual([]);

      await questionForm.main().click();
      const answers = [
        { question: reload, answer: "Open it again" },
        { question: kinds, answer: "Yok comments, Whole pull request" },
        { question: icon, answer: "Beside the title" },
      ];
      await becomes(() => readSubmitted(app, run), [{ toolUseId: "t1", answers }]);
      await deliverAnswers(app, run, "t1");
      await answerQuestion(app, run, { toolUseId: "t1", answers });
      await expectPage(questionForm.self()).toBeHidden();
      await expectPage(runPage.justAnswered()).toHaveText(answers.map(({ answer }) => answer));
      await expectPage(runPage.justAnswered().first()).toBeVisible();

      const ship = "Ship it today?";
      const questions = [{ question: ship, options: ["Yes", "No"] }];
      await askQuestion(app, run, { toolUseId: "t2", questions });
      await openPhone();
      await runPage.open(app.origin, run.id);
      await expectPage(questionForm.self()).toBeVisible();
      await expectPage(questionForm.tabs()).toHaveCount(0);
      await questionForm.choice("Yes").tap();
      await questionForm.main().tap();
      const shipped = [{ question: ship, answer: "Yes" }];
      await becomes(
        async () => (await readSubmitted(app, run)).slice(1),
        [{ toolUseId: "t2", answers: shipped }],
      );
      await deliverAnswers(app, run, "t2");
      await answerQuestion(app, run, { toolUseId: "t2", answers: shipped });
      await expectPage(runPage.justAnswered()).toHaveText(["Yes"]);
    },
    JOURNEY_MS,
  );

  test(
    "a question nobody answers says when yok will reply, then the activity says it was auto-answered and Overview says no person answered",
    async () => {
      const app = await start();
      const run = await addAskingRun(app, {
        state: {
          policies: {
            values: { interaction: true, learning: true, questionTimeout: 1 },
            sources: {},
          },
        },
      });
      const questions = [{ question: "Ship it?", options: ["Yes", "No"] }];
      await askQuestion(app, run, { toolUseId: "t1", questions });
      await runPage.open(app.origin, run.id);
      await expectPage(questionForm.waited()).toHaveText(
        /^Waiting under 1 min · yok replies at (\w{3} )?\d\d:\d\d if nobody answers$/,
      );

      await emitOn(app, run, "agent.question.answered", {
        agent: "claude",
        sessionId: `s-${run.name}`,
        toolUseId: "t1",
        answers: [{ question: "Ship it?", answer: "No one answered in 1 minutes." }],
        autoAfterMinutes: 1,
      });
      await expectPage(questionForm.self()).toBeHidden();
      await expectPage(runPage.justAnswered()).toHaveCount(0);
      await runPage.openTab("Activity");
      await expectPage(runPage.activityStep("implement")).toContainText(
        "Auto-answered after 1 min",
      );
    },
    JOURNEY_MS,
  );

  test(
    "SC16: the form goes when the terminal answers, a late press is told why it does not count and the next question starts with no picks, and a hook that dies leaves the terminal, also when it had an answer in hand",
    async () => {
      const app = await start({ gated: true });
      const asha = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      const maya = await seedUser(app.storage, { name: "Maya", github: { id: 2, login: "maya" } });
      const run = await addAskingRun(app);
      const tables = [{ question: "One table or two?", options: ["One", "Two"] }];
      const keep = [{ question: "Keep the old route?", options: ["Keep it", "Drop it"] }];
      await app.signIn(asha);

      await askQuestion(app, run, { toolUseId: "t1", questions: [...tables, ...keep] });
      await runPage.open(app.origin, run.id);
      await questionForm.choice("Two").check();
      const inTerminal = [
        { question: "One table or two?", answer: "One" },
        { question: "Keep the old route?", answer: "Drop it" },
      ];
      await answerQuestion(app, run, { toolUseId: "t1", answers: inTerminal });
      await expectPage(questionForm.self()).toBeHidden();
      await expectPage(runPage.justAnswered()).toHaveText(["One", "Drop it"]);

      await askQuestion(app, run, { toolUseId: "t2", questions: tables });
      await expectPage(questionForm.self()).toBeVisible();
      await expectPage(questionForm.picked()).toHaveCount(0);
      const mayas = [{ question: "One table or two?", answer: "Two" }];
      const sentByMaya = { toolUseId: "t2", answers: mayas, userId: maya };
      // Maya's answer reaches the server while this person's is on its way
      await page.route("**/questions/t2/answers", async (route) => {
        await emitOn(app, run, "agent.question.submitted", sentByMaya);
        await route.continue();
      });
      await questionForm.choice("One").check();
      await questionForm.main().click();
      await notices.notice("already answered").waitFor();
      expect(await readSubmitted(app, run)).toEqual([sentByMaya]);
      await expectPage(questionForm.self()).toHaveAttribute("inert", "");
      await deliverAnswers(app, run, "t2");
      await answerQuestion(app, run, sentByMaya);
      await expectPage(runPage.justAnswered()).toHaveText(["Two"]);
      await runPage.openTab("Activity");
      await expectPage(runPage.activityStep("implement")).toContainText("Maya answered");

      const first = startHook();
      await askQuestion(app, run, { toolUseId: "t3", questions: keep, hook: first.pid });
      await expectPage(runPage.needs()).toHaveText("Answer");
      await runPage.needs().click();
      await expectPage(questionForm.self()).toBeVisible();
      await expectPage(questionForm.picked()).toHaveCount(0);
      expect(await readSubmitted(app, run)).toHaveLength(1);
      await endHook(first);
      await expectPage(questionForm.self()).toBeHidden();
      await runPage.now().getByRole("button", { name: "Answer in terminal" }).waitFor();
      const kept = [{ question: "Keep the old route?", answer: "Keep it" }];
      await answerQuestion(app, run, { toolUseId: "t3", answers: kept });
      await expectPage(runPage.justAnswered()).toHaveText(["Keep it"]);

      const second = startHook();
      await askQuestion(app, run, { toolUseId: "t4", questions: tables, hook: second.pid });
      await questionForm.choice("One").check();
      await questionForm.main().click();
      await becomes(async () => (await readSubmitted(app, run)).length, 2);
      await endHook(second);
      await expectPage(runPage.now()).toContainText("The answer did not reach the agent");
      await expectPage(questionForm.self()).toBeHidden();
      await runPage.now().getByRole("button", { name: "Answer in terminal" }).waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "SC9734: a comment that does not touch the agent's open question says on its card why it waits, until the question closes, and one that makes the question pointless closes it and takes it off the Overview",
    async () => {
      const question = "Redis or Postgres for the cache?";
      const menu = `${RULE}\n ${question}\n ❯ 1. Redis\n   2. Postgres\n Enter to select · Esc to cancel`;
      const wait = { decision: "wait", reason: "The comment is about a button, not the cache." };
      const cancel = { decision: "cancel", reason: "The comment drops the cache." };
      const terminal = { screen: menu };
      const app: TestApp = await start({
        agentScreen: () => (app.calls.includes("keys:Escape") ? EMPTY_BOX : terminal.screen),
        // the small model's stand-in
        answer: async ({ prompt, outputFormat }) => {
          const decision = prompt.includes("dropping caching") ? cancel : wait;
          const menuLines = menuLinesOf(menu);
          const parsed = outputFormat?.safeParse({ menuOpen: true, menuLines, ...decision });
          return parsed?.success === true
            ? { ok: true, output: parsed.data, sessionId: "s-decide" }
            : { ok: false, error: new Error("not a decision") };
        },
      });
      using inbox = await openInbox();
      const run = await addAskingRun(app, {
        run: {
          sessions: [{ agent: "claude", sessionId: "s-comment-links", inbox: inbox.path }],
        },
      });
      const questions = [{ question, options: ["Redis", "Postgres"] }];
      await askQuestion(app, run, { toolUseId: "t1", questions });

      await runPage.open(app.origin, run.id);
      await expectPage(questionForm.self()).toBeVisible();
      await agentPanel.ask("Rename this button");
      const renameCard = agentPanel.card("Rename this button");
      await expectPage(renameCard).toContainText(`Waiting: ${wait.reason}`);
      await expectPage(questionForm.self()).toBeVisible();

      // a person answers in the terminal
      terminal.screen = EMPTY_BOX;
      const answers = [{ question, answer: "Redis" }];
      await answerQuestion(app, run, { toolUseId: "t1", answers });
      await expectPage(renameCard).toContainText("Waiting for a reply");
      await expectPage(renameCard).not.toContainText(wait.reason);
      await expectPage(questionForm.self()).toBeHidden();
      expect(app.calls).toEqual([]);

      terminal.screen = menu;
      await askQuestion(app, run, { toolUseId: "t2", questions });
      await expectPage(questionForm.self()).toBeVisible();
      await agentPanel.ask("Stop, we're dropping caching");
      await expectPage(questionForm.self()).toBeHidden();
      await expectPage(runPage.now()).toBeHidden();
      await expectPage(agentPanel.card("dropping caching")).toContainText("Waiting for a reply");
      expect(app.calls).toEqual(["keys:Escape"]);
    },
    JOURNEY_MS,
  );
});

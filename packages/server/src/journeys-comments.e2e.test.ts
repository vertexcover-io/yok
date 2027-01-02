import { describe, expect, test } from "bun:test";
import type { WorkflowRun } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import type { Locator } from "playwright";
import { type HeadlessCall, MERGE_WAIT, seedUser } from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTwoRepoRun,
  askQuestion,
  JOURNEY_MS,
  start,
  stopAppsAfterEach,
  type TestApp,
} from "./test-app.ts";
import { becomes, DESIGN, expectPage, openBrowser, page, waitUsed } from "./test-browser.ts";
import {
  agentPanel,
  codeTab,
  conversation,
  filePage,
  notices,
  runPage,
  savedChanges,
  standsAt,
} from "./test-pages.ts";

// What a person does with the comments beside a run's page.

openBrowser();
stopAppsAfterEach();

describe("a run's comments", () => {
  const PAGE = "<!doctype html><html><body><p>Sign in to go on</p></body></html>";

  test(
    "SC5, SC13: selected words offer a comment with no switch and still copy, and C opens the box for them or the whole file, whatever its kind, but never while typing; Escape closes it and puts the + away",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: true,
        files: {
          "artifacts/design.md": DESIGN,
          "artifacts/data.json": "{}\n",
          "artifacts/mock.html": PAGE,
        },
      });
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      const isBoxOpen = () => filePage.composer().isVisible();

      await runPage.open(app.origin, "r-saved-cards", "#artifacts/design.md");
      await filePage.isOpen("design.md");
      await expectPage(filePage.commentOnFile()).toBeVisible();
      await filePage.select("Start small");
      await page.keyboard.press("ControlOrMeta+c");
      await becomes(() => page.evaluate(() => navigator.clipboard.readText()), "Start small");
      expect(await isBoxOpen()).toBe(false);

      await page.keyboard.press("c");
      await expectPage(filePage.quote()).toHaveText("Start small");
      await expectPage(filePage.words()).toHaveValue("");
      await page.keyboard.press("Escape");
      await expectPage(filePage.composer()).toBeHidden();
      await expectPage(filePage.plus()).toBeHidden();

      // with no box open, Escape puts the + away
      await filePage.select("Start small");
      await page.keyboard.press("Escape");
      await expectPage(filePage.plus()).toBeHidden();

      await filePage.clearSelection();
      await page.keyboard.press("c");
      expect(await isBoxOpen()).toBe(true);
      await expectPage(filePage.quote()).toBeHidden();
      await becomes(() => filePage.composerTitle(), "Comment on design.md");
      await filePage.closeComposer();

      await agentPanel.box().click();
      await page.keyboard.type("c");
      await expectPage(agentPanel.box()).toHaveValue("c");
      expect(await isBoxOpen()).toBe(false);

      await filePage.open("data.json");
      await page.keyboard.press("c");
      await becomes(() => filePage.composerTitle(), "Comment on data.json");
      await filePage.closeComposer();

      await filePage.open("mock.html");
      await page.frameLocator("#htmlFrame").getByText("Sign in to go on").click();
      await filePage.select("Sign in", { inFrame: true });
      await page.keyboard.press("c");
      await filePage.composer().waitFor();
      await expectPage(filePage.quote()).toHaveText("Sign in");
    },
    JOURNEY_MS,
  );

  // The headless call, which takes a comment that says Rename for a change request.
  const sortComments: HeadlessCall = async ({ prompt }) => {
    const said = prompt.includes("Rename")
      ? { status: "requested", text: "" }
      : { status: "answered", text: "Yes." };
    const answers = (prompt.match(/^c\d+/gm) ?? []).map((id) => ({ id, ...said }));
    return { ok: true, sessionId: "s-question", output: JSON.stringify({ answers }) };
  };

  test(
    "SC23: the agent panel keeps its words and place on every tab, answers during and after the run, takes a change on a run that waits for its merge, and takes questions on a run that asks none",
    async () => {
      const app = await start({ answer: sortComments });
      const cwd = await addTestProject(app, "shop");
      // the terminal's own script comes from a CDN, which this journey does not need
      await page.route("https://cdn.jsdelivr.net/**", (route) => route.abort());
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: true,
        files: { "artifacts/design.md": DESIGN },
      });
      await app.storage.comments.add(
        run.id,
        Array.from({ length: 30 }, (_, i) => ({
          artifactId: null,
          audience: "agent" as const,
          kind: "global" as const,
          text: `Question ${i + 1}`,
        })),
        { runState: "running" },
      );
      const asked = async (words: string) =>
        (await app.storage.comments.list(run.id)).find((comment) => comment.text === words);

      await runPage.open(app.origin, run.id);
      await agentPanel.card("Question 30").waitFor();
      await agentPanel.box().fill("Half a thought");
      await agentPanel.scrollTo(180);
      for (const tab of [
        "Artifacts",
        "Sessions",
        "Code",
        "Terminal",
        "Activity",
        "Overview",
      ] as const) {
        await runPage.openTab(tab);
        await becomes(async () => [tab, await agentPanel.self().isVisible()], [tab, true]);
        await becomes(
          async () => [tab, await agentPanel.box().inputValue()],
          [tab, "Half a thought"],
        );
        // the file and the repository have lists of their own
        if (tab === "Artifacts" || tab === "Code") continue;
        expect([tab, await agentPanel.scrollTop()]).toEqual([tab, 180]);
      }

      await agentPanel.ask("Why a new column?");
      const during = await asked("Why a new column?");
      expect(during?.artifactId).toBeNull();
      await app.storage.comments.reply(run.id, during?.id ?? "", {
        status: "answered",
        text: "The gateway does not store the choice.",
      });
      await agentPanel
        .card("Why a new column?")
        .filter({ hasText: "The gateway does not store the choice." })
        .waitFor();

      app.alive.delete("t-saved-cards");
      const named = { id: run.id, cwd, name: "saved-cards" };
      const finished = { type: "workflow.completed", source: "workflow", payload: {} };
      const ended = await appendRunEvent(app.storage, named, finished);
      if (!ended.ok) throw new Error(ended.error);
      await runPage.status().filter({ hasText: "Done" }).waitFor();
      await agentPanel.ask("Did it ship?");
      await agentPanel.card("Did it ship?").filter({ hasText: "Yes." }).waitFor();
      expect((await asked("Did it ship?"))?.artifactId).toBeNull();

      const review = await addTestRun(app, {
        name: "in-review",
        project: "shop",
        cwd,
        live: false,
        state: { status: "blocked", blockers: [MERGE_WAIT] },
      });
      await runPage.open(app.origin, review.id);
      await runPage.status().filter({ hasText: "Waiting for merge" }).waitFor();
      await agentPanel.ask("Is it safe to merge?");
      await agentPanel.card("Is it safe to merge?").filter({ hasText: "Yes." }).waitFor();
      await agentPanel.ask("Rename total to sum");
      const change = agentPanel.card("Rename total to sum");
      await change.filter({ hasText: "Not started" }).waitFor();
      await change.filter({ hasText: "Press Start when you're ready." }).waitFor();
      await expectPage(runPage.status()).toHaveText("Waiting for merge");
      const done = { status: "changed", text: "Renamed in abc1234." } as const;
      await app.storage.comments.reply(review.id, "c2", done);
      await change.filter({ hasText: "Renamed in abc1234." }).waitFor();
      await expectPage(agentPanel.header("Rename total to sum")).toContainText("Changed");

      await addTestRun(app, {
        name: "nightly",
        project: "shop",
        cwd,
        live: true,
        run: {
          policies: {
            values: { interaction: false, learning: true, questionTimeout: 0 },
            sources: { interaction: "cli" },
          },
        },
      });
      await runPage.open(app.origin, "r-nightly");
      // this run has no session whose cost is known
      await runPage.fact("Cost").filter({ hasText: "Not available" }).waitFor();
      await expectPage(runPage.fact("Asks questions")).toHaveText("No");
      await expectPage(agentPanel.note()).toHaveText("");
      await agentPanel.ask("Is it nearly done?");
    },
    JOURNEY_MS,
  );

  const addRunWaitingForMerge = async (app: TestApp): Promise<WorkflowRun> =>
    addTestRun(app, {
      name: "in-review",
      project: "shop",
      cwd: await addTestProject(app, "shop"),
      live: false,
      state: { status: "blocked", blockers: [MERGE_WAIT] },
      files: { "artifacts/design.md": DESIGN },
    });

  test(
    "a question written under an earlier approval, on a run that waits for its merge, is answered",
    async () => {
      const app = await start({ answer: sortComments });
      const run = await addRunWaitingForMerge(app);
      const { id: artifactId } = await app.storage.artifacts.ensureForPath(
        run.id,
        "artifacts/design.md",
      );
      const approval = {
        artifactId,
        audience: "agent",
        kind: "approve",
        text: "Approved",
      } as const;
      await app.storage.comments.add(run.id, [approval], { runState: "running" });
      const thanks = { status: "answered", text: "Going on." } as const;
      await app.storage.comments.reply(run.id, "c1", thanks);

      await runPage.open(app.origin, run.id, "#artifacts/design.md");
      await agentPanel.replies("Approved").click();
      await agentPanel.reply("Approved", "Are prices rounded?");
      await agentPanel.card("Approved").filter({ hasText: "Yes." }).waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "a second comment on a run that waits for its merge is on its way while the first is answered, and its card does not say the agent is away",
    async () => {
      const first = Promise.withResolvers<void>();
      const app = await start({
        answer: async (request) => {
          await first.promise;
          return sortComments(request);
        },
      });
      const run = await addRunWaitingForMerge(app);
      await runPage.open(app.origin, run.id);
      await agentPanel.ask("Is it safe to merge?");
      await agentPanel
        .card("Is it safe to merge?")
        .filter({ hasText: "Waiting for a reply" })
        .waitFor();
      await agentPanel.ask("And tomorrow?");
      await expectPage(agentPanel.card("And tomorrow?")).toContainText("Sending");
      await expectPage(agentPanel.card("And tomorrow?")).not.toContainText("the agent is away");
      first.resolve();
      await agentPanel.card("And tomorrow?").filter({ hasText: "Yes." }).waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "a comment's card keeps the answer the live stream brought when the list fetched as it was sent comes in after it",
    async () => {
      const app = await start();
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
      });
      await runPage.open(app.origin, run.id);
      const [read, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      await page.route("**/comments", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const response = await route.fetch();
        read.resolve();
        await answered.promise;
        await route.fulfill({ response });
      });
      const late = page.waitForResponse(
        (r) => r.request().method() === "GET" && r.url().endsWith("/comments"),
      );
      await agentPanel.ask("Is it ready?");
      await read.promise;
      // with the delivery done, nothing but the answer changes the list again
      await expectPage(agentPanel.card("Is it ready?")).toContainText("Waiting for a reply");
      const reply = { status: "answered", text: "Yes." } as const;
      await app.storage.comments.reply(run.id, "c1", reply);
      await expectPage(agentPanel.card("Is it ready?")).toContainText("Yes.");
      answered.resolve();
      await waitUsed(late);
      await expectPage(agentPanel.card("Is it ready?")).toContainText("Yes.");
    },
    JOURNEY_MS,
  );

  test(
    "changes asked for on a run that waits for its merge collect in a list, one can be removed, and Start starts the rest; one asked for before the agent came back by itself waits until it is done",
    async () => {
      const app = await start({ answer: sortComments });
      const run = await addRunWaitingForMerge(app);
      await page.clock.install();
      await runPage.open(app.origin, run.id);
      await expectPage(agentPanel.use()).not.toBeEmpty();
      await expectPage(savedChanges.self()).toBeHidden();

      const asked = ["Rename total to sum", "Rename the test", "Rename the file"];
      for (const words of asked) {
        await agentPanel.ask(words);
        await agentPanel.card(words).filter({ hasText: "Not started" }).waitFor();
      }
      await agentPanel.ask("Is it safe to merge?");
      await agentPanel.card("Is it safe to merge?").filter({ hasText: "Yes." }).waitFor();
      await expectPage(savedChanges.title()).toHaveText("3 changes ready to start");
      await expectPage(savedChanges.words()).toHaveText(asked);

      // on this 720-pixel-high window the list neither hides its rows nor the comments over it
      expect(await savedChanges.rowsInView()).toBeGreaterThanOrEqual(2);
      expect((await agentPanel.list().boundingBox())?.height ?? 0).toBeGreaterThan(130);
      await agentPanel.scrollTo(0);
      await agentPanel.ask("Rename the folder");
      await expectPage(savedChanges.title()).toHaveText("4 changes ready to start");
      await expectPage(notices.notice("Rename")).toHaveCount(0);
      await savedChanges.remove("Rename the folder");
      await savedChanges.remove("Rename the test");
      await expectPage(savedChanges.words()).toHaveText(["Rename total to sum", "Rename the file"]);
      await savedChanges.start().click();
      await notices.notice("2 changes started. The agent is coming back.").waitFor();
      await expectPage(savedChanges.self()).toBeHidden();
      await expectPage(agentPanel.card("Rename the file")).toContainText("Change requested");
      // nothing was answered: past the time in which the page gathers answers, no notice says so
      await page.clock.fastForward(1000);
      await expectPage(notices.notice("Rename")).toHaveCount(0);
      await expectPage(notices.notice("questions")).toHaveCount(0);
      const started = (await app.storage.runs.readEvents(run.id)).filter(
        ({ type }) => type === "artifact.comment.started",
      );
      expect(started.map(({ payload }) => payload)).toEqual([
        { requests: ["request c1 0", "request c3 0"] },
      ]);

      const woken = await addTestRun(app, {
        name: "woken",
        project: "shop",
        cwd: run.cwd,
        live: true,
      });
      const folder = { artifactId: null, audience: "agent", kind: "global" } as const;
      await app.storage.comments.add(woken.id, [{ ...folder, text: "Rename the folder" }], {
        runState: "running",
      });
      const saved = { status: "requested", text: "Added to the list." } as const;
      await app.storage.comments.reply(woken.id, "c1", saved);
      await runPage.open(app.origin, woken.id);
      await expectPage(savedChanges.words()).toHaveText(["Rename the folder"]);
      await expectPage(savedChanges.note()).toHaveText(
        "You can start these when the agent is done.",
      );
      await expectPage(savedChanges.start()).toBeDisabled();

      // page-shared.test.ts has every line of the panel; here it follows the run
      await expectPage(agentPanel.use()).not.toContainText("asked you a question");
      await askQuestion(app, woken, {
        toolUseId: "tu1",
        questions: [{ question: "Keep the name?", options: ["Yes", "No"] }],
      });
      await expectPage(agentPanel.use()).toContainText("asked you a question");
    },
    JOURNEY_MS,
  );

  test(
    "a saved change is listed by what its last message asks, opens the document it is on, and an error of Start goes once the list changes",
    async () => {
      const app = await start({ answer: sortComments });
      const run = await addRunWaitingForMerge(app);
      await runPage.open(app.origin, run.id, "#artifacts/design.md");
      await agentPanel.ask("Is total the right name?");
      const card = agentPanel.card("Is total the right name?");
      await card.filter({ hasText: "Yes." }).waitFor();
      await agentPanel.reply("Is total the right name?", "Rename it to sum");
      const row = "Rename it to sum (after: Is total the right name?)";
      await expectPage(savedChanges.words()).toHaveText([row]);

      await runPage.openTab("Overview");
      await expectPage(card).toBeHidden();
      await savedChanges.words().click();
      await card.waitFor();
      expect(new URL(page.url()).hash).toBe("#artifacts/design.md");

      const refusal = "The list changed. Check it, then press Start again.";
      await page.route("**/changes/start", (route) =>
        route.fulfill({ status: 409, body: refusal }),
      );
      await savedChanges.start().click();
      await expectPage(savedChanges.error()).toHaveText(refusal);
      await agentPanel.ask("Rename the file");
      await expectPage(savedChanges.title()).toHaveText("2 changes ready to start");
      await expectPage(savedChanges.error()).toBeHidden();
    },
    JOURNEY_MS,
  );

  const LONG_ANSWER = Array.from({ length: 60 }, (_, i) => `- Reason ${i + 1} to start small`).join(
    "\n",
  );

  const ON_WORDS = { quote: "Start small", before: "", after: " and grow." };

  // A live run with a document, and a question on its words that the agent answered at length.
  const addAnsweredRun = async (app: TestApp): Promise<WorkflowRun> => {
    const run = await addTestRun(app, {
      name: "saved-cards",
      project: "shop",
      cwd: await addTestProject(app, "shop"),
      live: true,
      files: { "artifacts/design.md": `${DESIGN}\n${"More words.\n\n".repeat(80)}` },
    });
    const { id: artifactId } = await app.storage.artifacts.ensureForPath(
      run.id,
      "artifacts/design.md",
    );
    const asked = { artifactId, kind: "comment", text: "Why small?", anchor: ON_WORDS } as const;
    await app.storage.comments.add(run.id, [{ ...asked, audience: "agent" }], {
      runState: "running",
    });
    await answerFirst(app, run, LONG_ANSWER);
    return run;
  };

  const answerFirst = async (app: TestApp, run: WorkflowRun, text: string): Promise<void> => {
    const [first] = await app.storage.comments.list(run.id);
    await app.storage.comments.reply(run.id, first?.id ?? "", { status: "answered", text });
  };

  const hasFocus = (target: Locator) => target.evaluate((node) => node === document.activeElement);

  test(
    "the closed comments panel leaves a strip with the count of the open ones, stays closed over a reload, and gets a dot for an agent's or a teammate's new words alone, which opening it clears",
    async () => {
      const app = await start({ gated: true });
      const github = (id: number, login: string) => ({ id, login });
      const asha = await seedUser(app.storage, { name: "Asha Rao", github: github(1, "asha") });
      const bo = await seedUser(app.storage, { name: "Bo", github: github(2, "bo") });
      const run = await addAnsweredRun(app);
      const say = (userId: string, text: string, audience: "agent" | "team" = "team") =>
        app.storage.comments.add(run.id, [{ artifactId: null, audience, kind: "global", text }], {
          userId,
          runState: "running",
        });
      await say(bo, "Looks fine");
      await app.signIn(asha);
      await runPage.open(app.origin, run.id, "#artifacts/design.md");
      await agentPanel.card("Why small?").waitFor();
      await expectPage(agentPanel.strip()).toBeHidden();

      await agentPanel.close().click();
      await expectPage(agentPanel.self()).toBeHidden();
      expect(await hasFocus(agentPanel.strip())).toBe(true);
      await runPage.reload();
      await agentPanel.strip().filter({ hasText: "2" }).waitFor();
      await expectPage(agentPanel.self()).toBeHidden();
      // the person's own words, once the page has them, are not new
      await say(asha, "Mine too");
      await agentPanel.strip().filter({ hasText: "3" }).waitFor();
      await becomes(
        async () => [await agentPanel.hasDot(), await agentPanel.news().textContent()],
        [false, ""],
      );

      const [asked, note] = await app.storage.comments.list(run.id);
      for (const arrive of [
        () => answerFirst(app, run, "And it is cheaper."),
        () =>
          app.storage.comments.addUserReply(run.id, note?.id ?? "", "Ship it", {
            userId: bo,
            runState: "running",
          }),
        () => say(bo, "One more"),
        () => say(bo, "And for the agent", "agent"),
      ]) {
        await arrive();
        await agentPanel.news().filter({ hasText: /\w/ }).waitFor({ state: "attached" });
        await becomes(() => agentPanel.hasDot(), true);
        await agentPanel.strip().click();
        await expectPage(agentPanel.self()).toBeVisible();
        await agentPanel.close().click();
        await becomes(() => agentPanel.hasDot(), false);
        await expectPage(agentPanel.news()).toHaveText("");
      }

      // a mark opens the panel on its comment
      await page.locator(`mark[data-cid="${asked?.id}"]`).click();
      await agentPanel.thread("Why small?").waitFor();
      await expectPage(agentPanel.strip()).toBeHidden();
    },
    JOURNEY_MS,
  );

  test(
    "a conversation opens over four fifths of the window in its middle, no narrower than 820px where that fits, takes a follow-up while an answer arrives, says why a post failed, resolves, and goes to its words with Back leading home; Escape, a press outside and Back close it, and a selection dragged out does not",
    async () => {
      const app = await start();
      const run = await addAnsweredRun(app);
      const thread = async () => (await app.storage.comments.list(run.id))[0];
      await page.setViewportSize({ width: 1280, height: 800 });
      await runPage.open(app.origin, run.id);
      await agentPanel.seeAll().click();

      await conversation.open("Why small?");
      await expectPage(conversation.message("Reason 60")).toHaveCount(1);
      await expectPage(conversation.self().locator(".clip-btn, .fold-line")).toHaveCount(0);
      for (const [window, box] of [
        [
          { width: 1280, height: 4000 },
          { x: 128, y: 400, width: 1024, height: 3200 },
        ],
        [
          { width: 900, height: 800 },
          { x: 40, y: 80, width: 820, height: 640 },
        ],
        [
          { width: 1280, height: 800 },
          { x: 128, y: 80, width: 1024, height: 640 },
        ],
      ] as const) {
        await page.setViewportSize(window);
        await becomes(() => conversation.self().boundingBox(), box);
      }
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press("Tab");
        await becomes(() => page.evaluate(() => !document.activeElement?.closest("main")), true);
      }
      await conversation.box().fill("Half a");
      await conversation.scrollTo(200);
      await answerFirst(app, run, "It is cheaper too.");
      await conversation.message("It is cheaper too.").waitFor();
      expect(await hasFocus(conversation.box())).toBe(true);
      expect(await conversation.scrollTop()).toBe(200);
      await page.keyboard.type(" thought");
      await page.keyboard.press("Escape");
      await conversation.isGone();
      expect(await hasFocus(conversation.opener("Why small?"))).toBe(true);
      const panelBox = agentPanel.card("Why small?").getByRole("textbox");
      await expectPage(panelBox).toHaveValue("Half a thought");
      await panelBox.fill("Half a thought more");

      await conversation.open("Why small?");
      await expectPage(conversation.box()).toHaveValue("Half a thought more");
      await page.route("**/reply", (route) => route.fulfill({ status: 502, body: "Not now" }));
      await conversation.send().click();
      await conversation.error().filter({ hasText: "Not now" }).waitFor();
      await expectPage(conversation.box()).toHaveValue("Half a thought more");
      await page.unroute("**/reply");
      await conversation.send().click();
      await conversation.message("Half a thought more").waitFor();
      // the last redraw the reply brings: one that comes during the drag below takes its selection away
      await conversation.self().locator(".awaited", { hasText: "Waiting for a reply" }).waitFor();
      expect((await thread())?.thread.at(-1)?.text).toBe("Half a thought more");
      await page.waitForFunction(() =>
        document.activeElement?.matches("dialog .reply-box :is(input, textarea)"),
      );
      await expectPage(conversation.box()).toHaveValue("");

      await conversation.scrollTo(0);
      const words = await conversation.message("Reason 3").locator("li").nth(2).boundingBox();
      if (words === null) throw new Error("the answer is not on screen");
      await page.mouse.move(words.x + 20, words.y + 8);
      await page.mouse.down();
      await page.mouse.move(20, words.y + 60, { steps: 5 });
      await page.mouse.up();
      await becomes(() => page.evaluate(() => getSelection()?.toString() !== ""), true);
      await expectPage(conversation.self()).toBeVisible();

      await conversation.resolve().click();
      await becomes(async () => (await thread())?.resolvedAt !== undefined, true);
      await conversation.box().waitFor({ state: "detached" });
      await expectPage(conversation.message("Reason 60")).toHaveCount(1);
      await conversation.resolve().click();
      await conversation.box().waitFor();
      await page.mouse.click(20, 400);
      await conversation.isGone();

      await conversation.open("Why small?");
      await conversation.goTo().click();
      await conversation.isGone();
      await standsAt("Artifacts design.md");
      await conversation.open("Why small?");
      await runPage.back();
      await conversation.isGone();
      await standsAt("Overview");
    },
    JOURNEY_MS,
  );

  test(
    "an open thread keeps its header at the top while its answer scrolls, with the question once that is out of view, and only its arrow closes it, back at its top",
    async () => {
      const app = await start({ gated: true });
      const asha = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      const run = await addAnsweredRun(app);
      const more = { artifactId: null, kind: "global", text: "Why a new column?" } as const;
      await app.storage.comments.add(run.id, [{ ...more, audience: "agent" }], {
        userId: asha,
        runState: "running",
      });
      await app.signIn(asha);

      const boxOf = async (target: Locator) => {
        const box = await target.boundingBox();
        if (box === null) throw new Error("not on screen");
        return { ...box, bottom: box.y + box.height };
      };
      const panelTop = async () => (await boxOf(page.locator("#threadsPanel"))).y;
      const tabsEnd = async () => (await boxOf(page.locator(".threads-tabs"))).bottom;
      const header = agentPanel.header("Why small?");
      const asked = agentPanel.askedInHeader("Why small?");
      // how far something stands under what sticks over it
      const gapUnder = async (end: () => Promise<number>, target = header) =>
        Math.round((await boxOf(target)).y - (await end()));
      const card = agentPanel.card("Why small?");
      const isExpanded = () => agentPanel.thread("Why small?").getAttribute("aria-expanded");
      // the page keeps what was opened until it loads again
      const load = async (address?: string) => {
        await runPage.open(app.origin, run.id, address);
        await runPage.reload();
      };
      const openAnswer = async () => {
        await agentPanel.replies("Why small?").click();
        await agentPanel.card("Why small?").getByRole("button", { name: "Show more" }).click();
      };

      for (const size of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(size);
        await load("#artifacts/design.md");
        if (size.width < 860) await agentPanel.strip().click();
        await openAnswer();
        const answer = agentPanel.card("Why small?").locator(".replies li");
        // where the answer stands in the panel's whole length
        const answerTop = async () =>
          Math.round((await boxOf(answer.first())).y + (await agentPanel.scrollTop()));
        await agentPanel.scrollTo(0);
        await expectPage(asked).toBeHidden();
        const before = await answerTop();

        // no team comment yet, so no tabs
        await agentPanel.scrollTo(500);
        await expectPage(asked).toBeVisible();
        await expectPage(asked).toHaveText("Why small?");
        expect(await answerTop()).toBe(before);
        await becomes(() => gapUnder(panelTop), 0);
        await answer.nth(25).click();
        await answer.nth(25).dblclick();
        await header.click({ position: { x: 30, y: 10 } });
        expect(await isExpanded()).toBe("true");

        await agentPanel.thread("Why small?").click();
        expect(await isExpanded()).toBe("false");
        await becomes(() => gapUnder(panelTop, card), 0);
        await expectPage(asked).toBeHidden();
      }

      await page.setViewportSize({ width: 1280, height: 800 });
      await app.storage.comments.add(run.id, [{ ...more, text: "Note", audience: "team" }], {
        userId: asha,
        runState: "running",
      });
      await load("#artifacts/design.md");
      await agentPanel.tab("agent").click();
      await openAnswer();
      await agentPanel.scrollTo(500);
      await becomes(() => gapUnder(tabsEnd), 0);

      // a comment from someone else draws the panel anew
      await expectPage(asked).toBeVisible();
      await app.storage.comments.add(run.id, [{ ...more, text: "Another", audience: "team" }], {
        userId: asha,
        runState: "running",
      });
      await expectPage(agentPanel.tab("team")).toContainText("2");
      await expectPage(asked).toBeVisible();
      await agentPanel.thread("Why small?").click();
      await becomes(() => gapUnder(tabsEnd, card), 0);

      // from the run's page the thread stands under the heading of its tab, which sticks too
      await load();
      await agentPanel.tab("agent").click();
      await agentPanel.seeAll().click();
      await openAnswer();
      await agentPanel.scrollTo(600);
      const groupEnd = async () => (await boxOf(page.locator(".panel-group").first())).bottom;
      await becomes(() => gapUnder(groupEnd), 0);
      expect((await boxOf(page.locator(".panel-group").first())).y).toBe(await tabsEnd());
      await agentPanel.thread("Why small?").click();
      await becomes(() => gapUnder(groupEnd, card), 0);
    },
    JOURNEY_MS,
  );

  test(
    "on a phone the comments stand in a sheet that the row over the menu, a mark or a comment just sent opens and Go to text closes, and a conversation fills the screen above the keyboard",
    async () => {
      const app = await start();
      const run = await addAnsweredRun(app);
      await page.setViewportSize({ width: 390, height: 844 });
      await runPage.open(app.origin, run.id, "#artifacts/design.md");
      const [strip, sheet] = [agentPanel.strip(), agentPanel.self()];
      await strip.filter({ hasText: "1" }).waitFor();
      await expectPage(sheet).toBeHidden();
      const menuTop = async () => (await page.locator(".side-links").boundingBox())?.y ?? 0;
      const row = await strip.boundingBox();
      expect((row?.y ?? 0) + (row?.height ?? 0)).toBe(await menuTop());

      await answerFirst(app, run, "It is cheaper too.");
      await agentPanel.news().filter({ hasText: /\w/ }).waitFor({ state: "attached" });
      await becomes(() => agentPanel.hasDot(), true);

      for (const close of [
        () => agentPanel.close().click(),
        () => page.keyboard.press("Escape"),
        () => page.mouse.click(200, 20),
      ]) {
        await strip.click();
        await sheet.waitFor();
        await expectPage(strip).toBeHidden();
        await close();
        await sheet.waitFor({ state: "hidden" });
        expect(await hasFocus(strip)).toBe(true);
        await becomes(() => agentPanel.hasDot(), false);
      }

      await page.locator("#docRoot mark").first().click();
      await agentPanel.card("Why small?").waitFor();
      await agentPanel.place("Why small?").click();
      await sheet.waitFor({ state: "hidden" });
      await filePage.select("Keep one file");
      await filePage.comment("Which file?");
      await expectPage(sheet).toBeVisible();

      await conversation.open("Why small?");
      const size = async () => {
        const { width = 0, height = 0 } = (await conversation.self().boundingBox()) ?? {};
        return [width, height].map(Math.round);
      };
      expect(await size()).toEqual([390, 844]);
      await conversation.box().click();
      // a keyboard leaves the page its size and takes the lower part of what shows of it
      const showKeyboard = (height: number) =>
        page.evaluate((shown) => {
          Object.defineProperty(visualViewport, "height", { configurable: true, value: shown });
          visualViewport?.dispatchEvent(new Event("resize"));
        }, height);
      await showKeyboard(420);
      const bottomOf = async (box: Locator) => {
        const at = await box.boundingBox();
        return (at?.y ?? 0) + (at?.height ?? 0);
      };
      expect(await bottomOf(conversation.box())).toBeLessThan(420);
      await page.keyboard.press("Escape");
      await conversation.isGone();
      await expectPage(sheet).toBeVisible();
      await agentPanel.box().click();
      expect(await bottomOf(agentPanel.box())).toBeLessThan(420);
    },
    JOURNEY_MS,
  );

  // A live run with two questions nobody has answered: on the run, and on words of its document.
  const addAskedRun = async (app: TestApp) => {
    const run = await addTestRun(app, {
      name: "saved-cards",
      project: "shop",
      cwd: await addTestProject(app, "shop"),
      live: true,
      files: { "artifacts/design.md": `${DESIGN}\n${"More words.\n\n".repeat(80)}` },
    });
    const { id: artifactId } = await app.storage.artifacts.ensureForPath(
      run.id,
      "artifacts/design.md",
    );
    const ask = async (text: string, isOnFile = false): Promise<string> => {
      const at = isOnFile
        ? ({ artifactId, kind: "comment", anchor: ON_WORDS } as const)
        : ({ artifactId: null, kind: "global" } as const);
      const draft = { ...at, audience: "agent" as const, text };
      const [added] = await app.storage.comments.add(run.id, [draft], { runState: "running" });
      return added?.id ?? "";
    };
    const answer = (id: string, text: string, status: "answered" | "declined" = "answered") =>
      app.storage.comments.reply(run.id, id, { status, text });
    return { run, ask, answer };
  };

  test(
    "an answer the reader cannot see arrive says so with a link to it, one for several that come together, and goes once they get there another way; one they see, one from before the page and the same one again say nothing",
    async () => {
      const app = await start();
      const { run, ask, answer } = await addAskedRun(app);
      const early = await ask("Asked early");
      await answer(early, "Answered early.");
      const onRun = await ask("Why a new column?");
      const onFile = await ask("Why small?", true);
      await page.clock.install();
      await runPage.open(app.origin, run.id);
      await agentPanel.card("Why a new column?").waitFor();

      await answer(onRun, "Seen as it came.");
      await agentPanel.card("Seen as it came.").waitFor();
      // past the time in which the page gathers answers
      await page.clock.fastForward(1000);
      await expectPage(notices.all()).toHaveCount(0);

      await answer(onFile, "I will not.", "declined");
      await notices.notice("Why small?").filter({ hasText: "design.md" }).waitFor();
      await notices.link("Why small?").click();
      await notices.isGone("Why small?");
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("I will not.");
      await becomes(async () => runPage.address() === "#artifacts/design.md", true);
      await runPage.back();
      await standsAt("Overview");

      // together, and reached one by one without the link
      await answer(onFile, "Or maybe.");
      const second = await ask("And why now?", true);
      await answer(second, "It was asked for.");
      await notices.notice("And why now?").filter({ hasText: "2" }).waitFor();
      await runPage.openTab("Artifacts");
      await agentPanel.card("Why small?").scrollIntoViewIfNeeded();
      await agentPanel.card("And why now?").scrollIntoViewIfNeeded();
      await notices.isGone("And why now?");

      // scrolled until no more of an open thread shows than its header, which covers what lands there
      const long = await ask("And at length?", true);
      await agentPanel.card("And at length?").waitFor();
      await answer(long, LONG_ANSWER);
      await agentPanel.card("Reason 60 to start small").waitFor();
      await agentPanel.card("Why small?").evaluate((card) => {
        const [panel, head] = [card.closest("#threadsPanel"), card.querySelector(".card-head")];
        if (!panel || !head) throw new Error("the thread is not in the panel");
        const end = panel.getBoundingClientRect().top + head.getBoundingClientRect().height;
        panel.scrollTop += card.getBoundingClientRect().bottom - end;
      });
      await answer(onFile, "Under the header.");
      await notices.link("Why small?").click();
      await notices.isGone("Why small?");

      // a hidden browser tab shows it to nobody
      const setTab = (state: "hidden" | "visible") =>
        page.evaluate((now) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: now });
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);
      await runPage.openTab("Overview");
      await setTab("hidden");
      await answer(onRun, "While you were away.");
      await notices.notice("Why a new column?").waitFor();
      await setTab("visible");
      await notices.isGone("Why a new column?");

      // open large, it is seen there alone
      await conversation.open("Why a new column?");
      await answer(onRun, "Read in the dialog.");
      await conversation.message("Read in the dialog.").waitFor();
      await answer(early, "One more thing.");
      await notices.link("Asked early").click();
      await conversation.isGone();
      await agentPanel.isInView("One more thing.");
      await standsAt("Overview");
      await notices.all().waitFor({ state: "detached" });
    },
    JOURNEY_MS,
  );

  test(
    "a comment's own address opens its tab, its file and its thread, in its fold when it is settled and in the sheet on a phone, and one that is not there opens the Overview",
    async () => {
      const app = await start();
      const { run, ask, answer } = await addAskedRun(app);
      const onFile = await ask("Why small?", true);
      await answer(onFile, "It is cheaper.");
      const onRun = await ask("How long will it take?");
      await answer(onRun, "An hour.");
      const settled = await ask("Settled long ago", true);
      await answer(settled, "Done.");
      await app.storage.comments.setResolved(run.id, settled, true);

      await runPage.open(app.origin, run.id, `#comments/${onFile}`);
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("It is cheaper.");

      // the address stays the comment's until the reader goes to another place
      await runPage.reload();
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("It is cheaper.");
      await runPage.openTab("Activity");
      await becomes(async () => runPage.address() === "#activity", true);
      await runPage.back();
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("It is cheaper.");
      await becomes(async () => runPage.address() === `#comments/${onFile}`, true);

      // the link its card copies is that address in full
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await agentPanel.copyLink("Why small?").click();
      await notices.notice("Link copied").waitFor();
      const link = `${app.origin}/runs/${run.id}#comments/${onFile}`;
      await becomes(() => page.evaluate(() => navigator.clipboard.readText()), link);
      await expectPage(agentPanel.copyLink("Why small?")).toHaveClass(/done/);
      await expectPage(agentPanel.thread("Why small?")).toHaveAttribute("aria-expanded", "true");

      await page.evaluate(() => {
        navigator.clipboard.writeText = () => Promise.reject(new Error("refused"));
      });
      await page.evaluate((id) => location.assign(`#comments/${id}`), onRun);
      await standsAt("Overview");
      await agentPanel.isInView("An hour.");
      await agentPanel.copyLink("How long").click();
      await notices.notice("Could not copy").waitFor();
      await expectPage(agentPanel.copyLink("How long")).not.toHaveClass(/done/);

      await runPage.open(app.origin, "r-saved-cards", "#activity");
      await page.evaluate((id) => location.assign(`#comments/${id}`), settled);
      await agentPanel.isInView("Done.");
      await runPage.back();
      await standsAt("Activity");

      await page.evaluate(() => location.assign("#comments/c999"));
      await notices.notice("not on this run").waitFor();
      await standsAt("Overview");
      await becomes(async () => runPage.address() === "", true);

      await page.setViewportSize({ width: 390, height: 844 });
      // another address of the page that is open would not load it anew
      await page.goto("about:blank");
      await runPage.open(app.origin, run.id, `#comments/${onFile}`);
      await agentPanel.self().waitFor();
      await agentPanel.isInView("It is cheaper.");
    },
    JOURNEY_MS,
  );

  test(
    "the panel opens on the newest thread and stays at its end as more come, keeps the place of a reader who scrolled away, and a question that waits counts on by itself",
    async () => {
      const app = await start();
      const { run, ask, answer } = await addAskedRun(app);
      const [first = ""] = [await ask("Question one")];
      for (let i = 2; i <= 20; i++) await ask(`Question ${i} of many`);
      await page.setViewportSize({ width: 1400, height: 800 });
      await runPage.open(app.origin, run.id);
      await agentPanel.isInView("Question 20 of many");
      await ask("Question 21 of many");
      await agentPanel.isInView("Question 21 of many");

      const waited = await agentPanel.waited("Question 21").textContent();
      await agentPanel
        .waited("Question 21")
        .filter({ hasNotText: waited ?? "" })
        .waitFor();

      await agentPanel.scrollTo(900);
      const topOf = async (words: string) =>
        (await agentPanel.card(words).boundingBox())?.y ?? Number.NaN;
      const before = await topOf("Question 10 of many");
      await answer(first, LONG_ANSWER);
      await notices.notice("Question one").waitFor();
      expect(Math.abs((await topOf("Question 10 of many")) - before)).toBeLessThanOrEqual(2);
      await ask("Question 22 of many");
      await agentPanel.card("Question 22 of many").waitFor({ state: "attached" });
      expect(Math.abs((await topOf("Question 10 of many")) - before)).toBeLessThanOrEqual(2);
    },
    JOURNEY_MS,
  );

  test(
    "each tab lists the comments on what it shows and asks about that: the run, a whole file whatever is selected in it, and a repository before it has a pull request; the rest are one press away, and lead back to their place",
    async () => {
      const app = await start();
      const { run } = await addTwoRepoRun(app, { "artifacts/plan.md": DESIGN });
      await page.setViewportSize({ width: 1400, height: 900 });
      await runPage.open(app.origin, run.id);
      const cards = () => page.locator("#threadsPanel .card").count();

      await agentPanel.askPlace().filter({ hasText: "Entire Run" }).waitFor();
      await agentPanel.ask("Why two repositories?");
      await expectPage(agentPanel.seeAll()).toBeHidden();

      await runPage.openTab("Artifacts");
      await filePage.open("plan.md");
      await filePage.reads("Start small");
      await expectPage(agentPanel.askPlace()).toHaveText("plan.md");
      expect(await cards()).toBe(0);
      await agentPanel.ask("Is it all needed?");
      // words selected in the file stay out of the box
      await filePage.select("Start small");
      await expectPage(agentPanel.askPlace()).toHaveText("plan.md");
      await agentPanel.ask("How small?");

      await runPage.openTab("Code");
      await codeTab.show("checkout-api");
      await agentPanel.askPlace().filter({ hasText: "checkout-api:cards" }).waitFor();
      expect(await cards()).toBe(0);
      await agentPanel.ask("Is the balance cached?");
      await codeTab.show("checkout-web");
      await agentPanel.askPlace().filter({ hasText: "checkout-web:cards" }).waitFor();
      expect(await cards()).toBe(0);

      const stored = await app.storage.comments.list(run.id);
      expect(stored.map(({ kind, file, anchor }) => [kind, file, anchor])).toMatchObject([
        ["global", "", undefined],
        ["global", "artifacts/plan.md", undefined],
        ["global", "artifacts/plan.md", undefined],
        ["global", "", { repo: "checkout-api", branch: "cards" }],
      ]);

      const bar = async () => (await agentPanel.seeAll().textContent())?.replaceAll("\u00a0", " ");
      expect(await bar()).toBe("4 comments elsewhereOverview 1 · Artifacts 2 · Code 1");
      await agentPanel.seeAll().click();
      expect(await cards()).toBe(4);
      await becomes(() => agentPanel.groups(), ["Overview", "Artifacts", "Code"]);
      expect(await bar()).toBe("Hide comments from elsewhere");
      await agentPanel.seeAll().click();
      expect(await cards()).toBe(0);
      await agentPanel.seeAll().click();
      await agentPanel.place("Is the balance cached?").click();
      await standsAt("Code checkout-api code");
      expect(await cards()).toBe(1);
      await agentPanel.seeAll().click();
      await agentPanel.place("How small?").click();
      await standsAt("Artifacts plan.md");
      expect(await cards()).toBe(2);
      expect(await bar()).toBe("2 comments elsewhereOverview 1 · Code 1");
    },
    JOURNEY_MS,
  );
});

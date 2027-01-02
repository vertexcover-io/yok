import { describe, expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PRStatus } from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import type { Route } from "playwright";
import {
  API_URL,
  addWorktree,
  fakeGitHub,
  fakePullRequests,
  git,
  LONG_CODE,
  WEB_URL,
  writeTree,
} from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTwoRepoRun,
  emitOn,
  JOURNEY_MS,
  openPullRequest,
  start,
  type startTestApp,
  stopAppsAfterEach,
} from "./test-app.ts";
import {
  becomes,
  expectPage,
  openBrowser,
  page,
  waitDrawn,
  waitFor,
  waitUsed,
} from "./test-browser.ts";
import { agentPanel, codeTab, filePage, runPage, standsAt } from "./test-pages.ts";

// What a person does on the Code tab, with a worktree's changes and with pull requests.

openBrowser();
stopAppsAfterEach();

describe("a run's code", () => {
  // a run whose two repositories each have a pull request that adds src/b.ts
  const openTwoPullRequests = async () => {
    const github = fakeGitHub();
    const app = await start({ gitHost: github.host });
    const { run, api, web } = await addTwoRepoRun(app);
    for (const [{ path }, repo, url] of [
      [api, "checkout-api", API_URL],
      [web, "checkout-web", WEB_URL],
    ] as const) {
      writeTree(path, { "src/b.ts": "// b\n" });
      git(path, "add", ".");
      git(path, "commit", "-qm", "Work");
      git(path, "push", "-q", "origin", "cards");
      github.heads.set(url, git(path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, [repo, url]);
    }
    return { app, run, api, github };
  };

  // Holds each request back until UNTIL is there.
  const hold = (until: Promise<void>) => async (route: Route) => {
    await until;
    await route.continue();
  };

  test(
    "while the pull request list cannot be read, the Code tab says why, and never that there is no pull request",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      writeTree(api.path, { "src/a.ts": "export const a = 2;\n" });
      const why = "gh: not logged in";
      await page.route("**/pull-requests", (route) => route.fulfill({ status: 502, body: why }));
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.self().getByText(why).waitFor();
      // newer changes are read as they come, which redraws the strip
      const read = page.waitForResponse("**/changes");
      writeTree(api.path, { "src/a.ts": "export const a = 3;\n" });
      await read;
      await codeTab.self().getByText(why).waitFor();
      await expectPage(codeTab.self()).not.toContainText("No pull request yet");

      // a connection that drops while the answer is on its way does not stop the reads after it
      const dropped = page.waitForResponse("**/pull-requests");
      await page.route("**/pull-requests", (route) => route.fulfill({ status: 200, body: "{" }));
      writeTree(api.path, { "src/a.ts": "export const a = 4;\n" });
      await dropped;
      await page.unroute("**/pull-requests");
      writeTree(api.path, { "src/a.ts": "export const a = 5;\n" });
      await codeTab.line("src/a.ts", "a = 5").waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "a press on one repository shows its code while GitHub is slow with another's comments",
    async () => {
      const { app, run } = await openTwoPullRequests();
      await runPage.open(app.origin, run.id);
      await runPage.openRepo("checkout-api");
      await standsAt("Code checkout-api code");
      // the threads of the first repository never come
      await page.route("**/pull-requests/checkout-api/threads*", () => {});
      await codeTab.refresh();
      await codeTab.mergeButton().waitFor();
      await runPage.openTab("Overview");
      await runPage.openRepo("checkout-web");
      await standsAt("Code checkout-web code");
    },
    JOURNEY_MS,
  );

  test(
    "a pull request's code shows before GitHub answers, what GitHub says joins it without drawing the code anew, and an error from GitHub stands over the code",
    async () => {
      const { app, run, api } = await openTwoPullRequests();
      writeTree(api.path, { "src/a.ts": `${LONG_CODE.join("\n")}\n` });
      const pull = /\/pull-requests\/checkout-api$/;
      const answered = Promise.withResolvers<void>();
      await page.route(pull, hold(answered.promise));
      await runPage.open(app.origin, run.id, "#code/checkout-api/files/src/a.ts");
      await codeTab.line("src/a.ts", "line1 = 1").waitFor();
      await expectPage(codeTab.card("checkout-api")).toContainText("Reading the pull request…");
      await expectPage(codeTab.mergePlace()).toHaveCount(0);
      await codeTab.rests();
      await codeTab.scrollTo(400);
      await codeTab.rests();
      expect(await codeTab.scrollTop()).toBeGreaterThan(0);
      const place = await codeTab.rowBelowTop(codeTab.code("src/a.ts"), 30);
      const drawn = await codeTab.code("src/a.ts").elementHandle();

      answered.resolve();
      await codeTab.mergeButton().waitFor();
      await expectPage(codeTab.card("checkout-api")).toContainText("Not merged");
      await codeTab.rests();
      expect(await codeTab.rowBelowTop(codeTab.code("src/a.ts"), 30)).toBe(place);
      expect(await drawn?.evaluate((box) => box.isConnected)).toBe(true);

      const why = "gh: not logged in";
      await page.route(pull, (route) => route.fulfill({ status: 502, body: why }));
      await codeTab.refresh();
      await expectPage(codeTab.refusal()).toHaveText(why);
      await expectPage(codeTab.mergePlace()).toHaveCount(0);
      await becomes(() => codeTab.rowBelowTop(codeTab.code("src/a.ts"), 30), place, { slack: 4 });

      await page.unroute(pull);
      await codeTab.refresh();
      await codeTab.mergeButton().waitFor();
      await expectPage(codeTab.refusal()).toHaveText("");
    },
    JOURNEY_MS,
  );

  test(
    "a merge GitHub refuses once another pull request is on screen leaves that one as it was",
    async () => {
      const { app, run, github } = await openTwoPullRequests();
      github.refusals.set(API_URL, () => {
        github.standing.set(API_URL, "conflicts");
        return "gh pr failed: Pull request #418 is not mergeable: the merge commit cannot be cleanly created.";
      });
      const answered = Promise.withResolvers<void>();
      await page.route("**/pull-requests/checkout-api/merge", hold(answered.promise));
      await runPage.open(app.origin, run.id, "#code/checkout-api");
      await codeTab.mergeButton().click();
      await codeTab.confirmButton().and(page.locator(":enabled")).click();
      await codeTab.show("checkout-web");
      await expectPage(codeTab.mergeButton()).toContainText("#207");

      const read = page.waitForResponse("**/pull-requests/checkout-api/status");
      answered.resolve();
      await waitUsed(read);
      await expectPage(codeTab.mergeButton()).toContainText("#207");
      await expectPage(codeTab.refusal()).toHaveText("");
    },
    JOURNEY_MS,
  );

  test(
    "the Code tab is drawn on the file its address names though the run moves on while its changes are first read",
    async () => {
      const { app, run } = await openTwoPullRequests();
      const moved = Promise.withResolvers<void>();
      await page.route("**/changes", hold(moved.promise));
      const asked = page.waitForRequest("**/changes");
      await runPage.open(app.origin, run.id, "#code/checkout-web/files/src/b.ts");
      await asked;
      await emitOn(app, run, "workflow.node.started", { nodeType: "exec" }, "design");
      await runPage.activityStep("design").waitFor({ state: "attached" });
      moved.resolve();
      await codeTab.mergeButton().waitFor();
      await standsAt("Code checkout-web code src/b.ts");
    },
    JOURNEY_MS,
  );

  test(
    "Back to code that still loads leaves the reader on what they pressed since",
    async () => {
      const { app, run } = await openTwoPullRequests();
      await runPage.open(app.origin, run.id, "#code/checkout-web");
      await standsAt("Code checkout-web description");
      await codeTab.openCode();
      await standsAt("Code checkout-web code");
      const [pull, talk] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      await page.route("**/pull-requests/checkout-web", hold(pull.promise));
      await page.route("**/pull-requests/checkout-web/threads*", hold(talk.promise));
      await codeTab.refresh();
      await codeTab.mergeButton().waitFor({ state: "detached" });
      await runPage.openTab("Overview");
      await runPage.back();
      pull.resolve();
      await codeTab.mergeButton().waitFor();
      const threads = page.waitForResponse("**/pull-requests/checkout-web/threads*");
      await codeTab.openDescription();
      talk.resolve();
      await waitUsed(threads);
      await becomes(() => runPage.place(), "Code checkout-web description");
    },
    JOURNEY_MS,
  );

  test(
    "an address to a file opens on it though newer changes come while the tab still reads its pull requests",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const { run, web } = await addTwoRepoRun(app);
      writeTree(web.path, { "src/a.ts": "export const a = 2;\n", "src/b.ts": "// b\n" });
      git(web.path, "add", ".");
      git(web.path, "commit", "-qm", "Work");
      git(web.path, "push", "-q", "origin", "cards");
      github.heads.set(WEB_URL, git(web.path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, ["checkout-web", WEB_URL]);
      let lists = 0;
      // the page asks once whether the run has code, and the tab asks once it opens
      await page.route("**/pull-requests", async (route) => {
        lists += 1;
        if (lists === 2) {
          writeTree(web.path, { "src/c.ts": "// c\n" });
          await expectPage(runPage.repo("checkout-web")).toContainText("3 files");
        }
        await route.continue();
      });
      await runPage.open(app.origin, run.id, "#code/checkout-web/files/src/b.ts");
      await codeTab.mergeButton().waitFor();
      await standsAt("Code checkout-web code src/b.ts");
    },
    JOURNEY_MS,
  );

  describe("whether a pull request can be merged", () => {
    const { conflicts, unknown, ready } = {
      conflicts: "conflicts",
      unknown: "unknown",
      ready: "ready",
    } as const;

    // The Code tab of a run with one pull request that GitHub says MERGE of. The page's clock can be
    // moved on. isGoing: the run still works.
    const openCodeTab = async (
      merge: PRStatus["merge"],
      {
        isGoing = false,
        workflow,
        ...given
      }: { isGoing?: boolean; workflow?: string } & Parameters<typeof startTestApp>[0] = {},
    ) => {
      const github = fakeGitHub();
      github.standing.set(API_URL, merge);
      const app = await start({ gitHost: github.host, ...given });
      const { run, api } = await addTwoRepoRun(app, {}, workflow);
      writeTree(api.path, { "src/b.ts": "// b\n" });
      git(api.path, "add", ".");
      git(api.path, "commit", "-qm", "Work");
      git(api.path, "push", "-q", "origin", "cards");
      github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      if (!isGoing) await emitOn(app, run, "workflow.completed", {});
      await page.clock.install();
      await runPage.open(app.origin, run.id, "#code/checkout-api");
      await codeTab.mergePlace().waitFor();
      // the top of the page and the tab each ask as they open; what a test changes comes after both
      await waitFor(() => github.asked.length >= 2);
      return { app, run, api, github };
    };
    const top = () => runPage.line().locator(".pull-line .mark");

    test(
      "conflicts take the merge button's place until they are gone, and the top of the page says the same",
      async () => {
        const { github } = await openCodeTab(conflicts);
        await codeTab.resolveConflicts().waitFor();
        await expectPage(codeTab.mergePlace()).toContainText("Conflicts with main");
        await expectPage(codeTab.mergeButton()).toHaveCount(0);
        await expectPage(top()).toHaveText("Has conflicts");

        github.standing.set(API_URL, ready);
        await page.clock.fastForward(61_000);
        await codeTab.mergeButton().waitFor();
        await expectPage(codeTab.resolveConflicts()).toHaveCount(0);
        await expectPage(top()).toHaveText("Ready to merge");

        // a page that was hidden is told as it shows again
        github.standing.set(API_URL, conflicts);
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await codeTab.resolveConflicts().waitFor();
      },
      JOURNEY_MS,
    );

    test(
      "a page opened while GitHub still works the state out reads it again within seconds",
      async () => {
        const { github } = await openCodeTab(unknown);
        await expectPage(top()).toHaveText("Open");
        github.standing.set(API_URL, ready);
        await page.clock.fastForward(6_000);
        await expectPage(top()).toHaveText("Ready to merge");
      },
      JOURNEY_MS,
    );

    test(
      "a push that resolves the conflicts is drawn by itself, so the merge that follows goes out, and words being typed stay",
      async () => {
        const { api, github } = await openCodeTab(conflicts);
        await codeTab.resolveConflicts().waitFor();
        const count = codeTab.parts().filter({ hasText: "Code" });
        await expectPage(count).toContainText("1 file");
        await codeTab.openDescription();
        await page.locator("#prCommentBtn").click();
        await filePage.words().fill("Is this still needed?");

        writeTree(api.path, { "src/c.ts": "// c\n" });
        git(api.path, "add", ".");
        git(api.path, "commit", "-qm", "Merge main");
        git(api.path, "push", "-q", "origin", "cards");
        github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
        github.standing.set(API_URL, ready);
        await page.clock.fastForward(61_000);
        await expectPage(count).toContainText("2 files");
        await expectPage(filePage.words()).toHaveValue("Is this still needed?");

        await page.locator("#composerCancel").click();
        await codeTab.mergeButton().click();
        await codeTab.confirmButton().and(page.locator(":enabled")).click();
        await expectPage(codeTab.mergePlace()).toHaveText("Merged into main");
        expect(github.merged).toEqual([[API_URL, "squash"]]);
      },
      JOURNEY_MS,
    );

    test.each([conflicts, "blocked"] as const)(
      "%s, found as the merge button is pressed, leaves no way to merge",
      async (found) => {
        const { github } = await openCodeTab(ready);
        await expectPage(top()).toHaveText("Ready to merge");
        github.standing.set(API_URL, found);
        await codeTab.mergeButton().click();

        await expectPage(codeTab.confirmButton()).toBeHidden();
        await codeTab.confirmBox().waitFor();
        await expectPage(top()).not.toHaveText("Ready to merge");
        const words = found === conflicts ? "Conflicts with main" : await top().innerText();
        await expectPage(codeTab.confirmBox()).toContainText(words);
        if (found !== conflicts) return;
        await codeTab.resolveConflicts().waitFor();
        await expectPage(codeTab.mergeButton()).toHaveCount(0);
      },
      JOURNEY_MS,
    );

    test(
      "a state GitHub still works out holds the merge back until it is ready",
      async () => {
        const { github } = await openCodeTab(ready);
        github.standing.set(API_URL, unknown);
        await codeTab.mergeButton().click();
        await expectPage(codeTab.confirmBox()).toContainText("Checking…");
        await expectPage(codeTab.confirmButton()).toBeDisabled();

        github.standing.set(API_URL, ready);
        await codeTab.confirmButton().and(page.locator(":enabled")).click();
        await expectPage(codeTab.mergePlace()).toHaveText("Merged into main");
        expect(github.merged).toEqual([[API_URL, "squash"]]);
      },
      JOURNEY_MS,
    );

    test(
      "an answer that comes after a newer one changes neither the merge button nor the top of the page",
      async () => {
        const { github } = await openCodeTab(ready);
        await expectPage(top()).toHaveText("Ready to merge");
        const late = Promise.withResolvers<void>();
        const delivered = Promise.withResolvers<void>();
        const before = github.asked.length;
        let asks = 0;
        await page.route("**/status", async (route) => {
          asks += 1;
          const isFirst = asks === 1;
          const response = await route.fetch();
          if (isFirst) await late.promise;
          await route.fulfill({ response });
          if (isFirst) delivered.resolve();
        });
        await codeTab.refresh();
        await waitFor(() => github.asked.length > before);
        github.failing.add(API_URL);
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await expectPage(top()).toHaveText("1 check failed");

        late.resolve();
        await delivered.promise;
        await waitDrawn();
        await expectPage(top()).toHaveText("1 check failed");
        await expectPage(codeTab.mergeButton()).toHaveText("Merge anyway #418");
      },
      JOURNEY_MS,
    );

    test.each([
      ["never works out", async () => {}],
      ["does not answer", () => page.route("**/status", (route) => route.abort())],
    ] as const)(
      "a state GitHub %s is left to the person after 20 seconds, and closing the box stops the asking",
      async (_label, lose) => {
        const { github } = await openCodeTab(ready);
        github.standing.set(API_URL, unknown);
        await lose();
        const asks: string[] = [];
        page.on("request", (request) => {
          if (request.url().endsWith("/status")) asks.push(request.url());
        });
        await codeTab.mergeButton().click();
        await expectPage(codeTab.confirmButton()).toBeDisabled();
        // it asks again every 2 seconds, once the answer before is there
        await expectPage(async () => {
          await page.clock.fastForward(2_000);
          expect(asks.length).toBeGreaterThanOrEqual(2);
        }).toPass({ timeout: 10_000 });
        await page.clock.fastForward(20_000);
        await expectPage(codeTab.confirmButton()).toBeEnabled();
        await expectPage(codeTab.confirmBox()).not.toContainText("Checking…");

        await codeTab.mergeButton().click();
        await expectPage(codeTab.confirmBox()).toHaveCount(0);
        await codeTab.mergeButton().click();
        await expectPage(codeTab.confirmButton()).toBeDisabled();
        await page.keyboard.press("Escape");
        await expectPage(codeTab.confirmBox()).toHaveCount(0);
        // the page's own reads start with the list, and are not the box's
        await page.route("**/pull-requests", (route) => route.abort());
        const before = asks.length;
        for (let again = 0; again < 3; again++) {
          await page.clock.fastForward(2_000);
          await waitDrawn();
        }
        // the read that was out as the box closed
        expect(asks.length - before).toBeLessThanOrEqual(1);
      },
      JOURNEY_MS,
    );

    test(
      "a queued pull request says so until it conflicts, and gets its merge button back once that is resolved",
      async () => {
        const { github } = await openCodeTab(ready);
        github.queues.add(API_URL);
        await codeTab.mergeButton().click();
        await codeTab.confirmButton().and(page.locator(":enabled")).click();
        await expectPage(codeTab.mergePlace()).toContainText("Queued");
        const say = async (merge: PRStatus["merge"], words: string): Promise<void> => {
          github.standing.set(API_URL, merge);
          // a read still out when the clock moves puts the next one a minute later
          await expectPage(async () => {
            await page.clock.fastForward(61_000);
            await expectPage(top()).toHaveText(words, { timeout: 1000 });
          }).toPass({ timeout: 10_000 });
        };
        await say("blocked", "Can't be merged yet");
        await expectPage(codeTab.mergePlace()).toContainText("Queued");

        await say(conflicts, "Has conflicts");
        await codeTab.resolveConflicts().waitFor();
        await say(ready, "Ready to merge");
        await codeTab.mergeButton().waitFor();
      },
      JOURNEY_MS,
    );

    test(
      "while the confirm box waits for GitHub the page asks nothing else, and goes on by itself after an answer that failed",
      async () => {
        const { github } = await openCodeTab(ready);
        github.standing.set(API_URL, unknown);
        const lost = Promise.withResolvers<void>();
        let asks = 0;
        await page.route("**/status", async (route) => {
          asks += 1;
          if (asks === 2) {
            await lost.promise;
            await route.abort();
            return;
          }
          await route.continue();
        });
        await codeTab.mergeButton().click();
        await waitFor(() => asks === 2);
        // past the read the first answer had the page plan
        await page.clock.fastForward(10_000);
        await waitDrawn();
        expect(asks).toBe(2);

        await page.keyboard.press("Escape");
        const failed = page.waitForEvent("requestfailed");
        lost.resolve();
        await failed;
        await waitDrawn();
        github.standing.set(API_URL, "blocked");
        await page.clock.fastForward(61_000);
        await expectPage(top()).toHaveText("Can't be merged yet");
      },
      JOURNEY_MS,
    );

    test(
      "a merge GitHub refuses for a conflict that came meanwhile says so, in the button's place and at the top too",
      async () => {
        const { github } = await openCodeTab(ready);
        github.refusals.set(API_URL, () => {
          github.standing.set(API_URL, conflicts);
          return "gh pr failed: Pull request #418 is not mergeable: the merge commit cannot be cleanly created.";
        });
        await codeTab.mergeButton().click();
        await codeTab.confirmButton().and(page.locator(":enabled")).click();

        await expectPage(codeTab.refusal()).toHaveText("Not merged. This now conflicts with main.");
        await codeTab.resolveConflicts().waitFor();
        await expectPage(codeTab.confirmBox()).toHaveCount(0);
        await expectPage(top()).toHaveText("Has conflicts");
      },
      JOURNEY_MS,
    );

    test.each([
      ["keeps GitHub's words", ready, "Not merged. Squash merges are not allowed."],
      ["is told as the conflict", unknown, "Not merged. This now conflicts with main."],
    ] as const)(
      "a refused merge %s when it was %s right after and conflicts later",
      async (_label, after, words) => {
        const { github } = await openCodeTab(ready);
        github.refusals.set(API_URL, () => {
          github.standing.set(API_URL, after);
          return "gh pr failed: Squash merges are not allowed.";
        });
        await codeTab.mergeButton().click();
        await codeTab.confirmButton().and(page.locator(":enabled")).click();
        await expectPage(codeTab.refusal()).toHaveText(
          "Not merged. Squash merges are not allowed.",
        );

        github.standing.set(API_URL, conflicts);
        await page.clock.fastForward(61_000);
        await codeTab.resolveConflicts().waitFor();
        await expectPage(codeTab.refusal()).toHaveText(words);
        if (after === unknown) return;
        github.standing.set(API_URL, ready);
        await page.clock.fastForward(61_000);
        await codeTab.mergeButton().waitFor();
        await expectPage(codeTab.refusal()).toHaveText(words);
      },
      JOURNEY_MS,
    );

    test(
      "Resolve conflicts starts one pr-fix run on the pull request, which stands in the button's place after a reload too",
      async () => {
        const { app } = await openCodeTab(conflicts);
        await codeTab.resolveConflicts().click();
        await codeTab.confirmBox().getByRole("button", { name: "Cancel" }).click();
        await codeTab.resolveConflicts().click();
        await codeTab.confirmButton().click();
        const link = codeTab.mergePlace().getByRole("link");
        await link.waitFor();
        await expectPage(codeTab.resolveConflicts()).toHaveCount(0);

        const fixes = (await app.storage.runs.listRuns()).filter(
          ({ workflow }) => workflow === "pr-fix",
        );
        expect(fixes).toMatchObject([{ source: "web", project: "shop", inputs: { pr: API_URL } }]);
        await expectPage(link).toHaveAttribute("href", `/runs/${fixes[0]?.id}`);

        await runPage.reload();
        await link.waitFor();
        await expectPage(codeTab.resolveConflicts()).toHaveCount(0);
      },
      JOURNEY_MS,
    );

    test(
      "a run whose start was answered only in part is still found and linked",
      async () => {
        await openCodeTab(conflicts);
        await page.route("**/api/runs", async (route) => {
          const status = (await route.fetch()).status();
          await route.fulfill({ status, body: "{" });
        });
        await codeTab.resolveConflicts().click();
        await codeTab.confirmButton().click();
        await codeTab.mergePlace().getByRole("link").waitFor();
        await expectPage(codeTab.refusal()).toHaveText("");
      },
      JOURNEY_MS,
    );

    test(
      "no second agent is offered until the runs could be read",
      async () => {
        await page.route("**/api/runs?*", (route) => route.abort());
        const lost = page.waitForEvent("requestfailed", (request) =>
          request.url().includes("/api/runs?"),
        );
        await openCodeTab(conflicts);
        await lost;
        await waitDrawn();
        await expectPage(codeTab.mergePlace()).toHaveText("Conflicts with main");

        await page.unroute("**/api/runs?*");
        await page.clock.fastForward(61_000);
        await codeTab.resolveConflicts().waitFor();
      },
      JOURNEY_MS,
    );

    test(
      "a start that is refused says why and gives the button back, until the conflicts are gone",
      async () => {
        const { github } = await openCodeTab(conflicts, {
          checks: [
            { name: "git-host", status: "fail", optional: false, detail: "gh is missing", fix: [] },
          ],
        });
        await codeTab.resolveConflicts().click();
        await codeTab.confirmButton().click();
        await expectPage(codeTab.refusal()).toContainText("gh is missing");
        await expectPage(codeTab.resolveConflicts()).toBeEnabled();

        github.standing.set(API_URL, ready);
        await page.clock.fastForward(61_000);
        await codeTab.mergeButton().waitFor();
        await expectPage(codeTab.refusal()).toHaveText("");
      },
      JOURNEY_MS,
    );

    test.each(["task", "pr-fix"])(
      "conflicts while the page's own %s run still works offer no second agent until it ends",
      async (workflow) => {
        const runs = page.waitForResponse("**/api/runs?*");
        const { app, run } = await openCodeTab(conflicts, { isGoing: true, workflow });
        await waitUsed(runs);
        await expectPage(codeTab.mergePlace()).toContainText("This run is still working");
        await expectPage(codeTab.mergePlace().getByRole("link")).toHaveCount(0);
        await expectPage(codeTab.resolveConflicts()).toHaveCount(0);
        await emitOn(app, run, "workflow.completed", {});
        await codeTab.resolveConflicts().waitFor();
      },
      JOURNEY_MS,
    );
  });

  test(
    "a pull request whose status cannot be read says why beside its checks, and is read again after one answer that broke off",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const { run, api } = await addTwoRepoRun(app);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
      const why = "gh: not logged in";
      await page.route("**/status", (route) => route.fulfill({ status: 502, body: why }));
      await runPage.open(app.origin, run.id, "#code/checkout-api");
      await expectPage(codeTab.self()).toContainText(`CI checks could not be read: ${why}`);

      await page.unroute("**/status");
      const broken = page.waitForResponse("**/status");
      await page.route("**/status", (route) => route.fulfill({ status: 200, body: "{" }));
      await runPage.open(app.origin, run.id);
      await broken;
      await page.unroute("**/status");
      const again = page.waitForResponse("**/status", { timeout: 5000 });
      // what the Code tab sends after a merge
      await page.evaluate(() => document.dispatchEvent(new Event("yok:merged")));
      expect((await again).ok()).toBe(true);
    },
    JOURNEY_MS,
  );

  test(
    "a repo git can no longer read keeps the code on screen and says why, and the other repo still shows its own",
    async () => {
      const app = await start();
      const { run, api, web } = await addTwoRepoRun(app);
      writeTree(api.path, { "src/a.ts": "export const a = 2;\n" });
      writeTree(web.path, { "src/a.ts": "export const a = 3;\n" });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.show("checkout-web");
      await codeTab.line("src/a.ts", "a = 3").waitFor();

      writeTree(web.path, { "secret.txt": "x\n" });
      chmodSync(join(web.path, "secret.txt"), 0);
      const words = "Its changes could not be read";
      await codeTab.card("checkout-web").filter({ hasText: words }).waitFor();
      await expectPage(codeTab.line("src/a.ts", "a = 3")).toHaveCount(1);
      await codeTab.show("checkout-api");
      await codeTab.line("src/a.ts", "a = 2").waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "pressing a file in the list brings its first line under the top of the code",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      const numbered = (name: string, count: number) =>
        Array.from({ length: count }, (_, i) => `export const ${name}${i} = ${i};\n`).join("");
      writeTree(api.path, {
        "src/a.ts": numbered("a", 40),
        "src/b.ts": numbered("b", 30),
        "src/c.ts": numbered("c", 20),
        "src/d.ts": numbered("d", 60),
        "src/e.ts": numbered("e", 60),
      });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.line("src/d.ts", "d0 = 0").waitFor();
      await codeTab.openFile("src/a.ts");
      const below = await codeTab.firstLineBelowTop("src/a.ts");
      expect(below).toBeGreaterThan(0);
      expect(below).toBeLessThan(150);
    },
    JOURNEY_MS,
  );

  test(
    "a person who scrolls right after pressing a file stays where they scrolled",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      writeTree(api.path, {
        "src/a.ts": `${LONG_CODE.join("\n")}\n`,
        "src/b.ts": `${LONG_CODE.join("\n")}\n`,
      });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.line("src/a.ts", "line120 = 120").waitFor();
      await codeTab.pressFile("src/a.ts");
      await codeTab.wheel(600);
      await codeTab.rests();
      await becomes(async () => (await codeTab.firstLineBelowTop("src/a.ts")) < -300, true);
    },
    JOURNEY_MS,
  );

  test(
    "a Bitbucket pull request is one card with a link, matched to its repo by the host's name for it, and a repo whose worktree is gone says so",
    async () => {
      const app = await start({ gitHost: fakePullRequests([], "bitbucket") });
      const cwd = await addTestProject(app, "shop");
      const [cards, web] = [addWorktree("gift_cards"), addWorktree("web")];
      const run = await addTestRun(app, {
        name: "gift-cards",
        project: "shop",
        cwd,
        live: true,
        state: {
          workspace: {
            type: "multi",
            path: runDirOf(cwd, "gift-cards"),
            // the workspace's key is a cleaned name
            repositories: { "gift-cards": { ...cards, repo: "acme/gift_cards" }, web },
          },
        },
      });
      const url = "https://bitbucket.org/acme/gift_cards/pull-requests/7";
      await openPullRequest(app, run, ["gift-cards", url]);
      rmSync(web.path, { recursive: true });

      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.card("gift-cards").filter({ hasText: "on Bitbucket" }).waitFor();
      await becomes(() => codeTab.cards(), ["gift-cards#7", "web"]);
      const link = codeTab.self().getByRole("link", { name: "Open pull request #7" });
      await expectPage(link).toHaveAttribute("href", url);

      await expectPage(codeTab.card("web")).toContainText("Its worktree is gone");
      await codeTab.show("web");
      const gone = "The worktree of web is gone, so its changes and commits cannot be shown.";
      await codeTab.self().getByText(gone, { exact: true }).waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "SC17: a person watches the code change with no review controls, sees one repo's pull request beside the other's changes, still gets the agent's answers, then sees two pull requests, comments on the second and merges only that one",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const { run, api, web } = await addTwoRepoRun(app);

      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.self().getByText("No changes yet", { exact: true }).waitFor();

      writeTree(api.path, {
        "src/a.ts": `${LONG_CODE.join("\n")}\n`,
        "src/b.ts": "export const b = 2;\n",
      });
      await codeTab.line("src/a.ts", "line120 = 120").waitFor();
      await codeTab.openFile("src/b.ts");
      await codeTab.line("src/b.ts", "b = 2").waitFor();
      await expectPage(codeTab.reviewControls()).toHaveCount(0);

      await codeTab.openFile("src/a.ts");
      await codeTab.scrollTo(400);
      await agentPanel.box().fill("Half a thought");
      const place = await codeTab.scrollTop();
      expect(place).toBeGreaterThan(0);
      // a line more, which the file list counts while b.ts is too far down to be drawn
      writeTree(api.path, { "src/b.ts": "export const b = 3;\nexport const more = 1;\n" });
      await codeTab.added("src/b.ts", 2).waitFor();
      await becomes(() => codeTab.openPath(), "src/a.ts");
      await becomes(() => codeTab.scrollTop(), place);
      await expectPage(agentPanel.box()).toHaveValue("Half a thought");

      const reads = "**/runs/r-gift-cards/changes";
      await page.route(reads, (route) => route.abort());
      writeTree(api.path, { "src/b.ts": "export const b = 4;\n" });
      await codeTab.strip().filter({ hasText: "The code could not be read again" }).waitFor();
      await becomes(() => codeTab.scrollTop(), place);
      await page.unroute(reads);
      writeTree(api.path, { "src/b.ts": "export const b = 3;\n" });
      await codeTab.strip().filter({ hasNotText: "could not be read" }).waitFor();
      await codeTab.openFile("src/b.ts");
      await codeTab.line("src/b.ts", "b = 3").waitFor();

      writeTree(web.path, { "src/a.ts": "export const a = 2;\n" });
      for (const [{ path }, url] of [
        [api, API_URL],
        [web, WEB_URL],
      ] as const) {
        git(path, "commit", "-qam", "Work");
        git(path, "push", "-q", "origin", "cards");
        github.heads.set(url, git(path, "rev-parse", "HEAD"));
      }
      await openPullRequest(app, run, ["checkout-web", WEB_URL]);
      await codeTab.card("checkout-web").filter({ hasText: "1 of 2 checks passed" }).waitFor();
      await expectPage(codeTab.card("checkout-api")).toContainText("No pull request yet");
      await codeTab.show("checkout-web");
      await codeTab.mergeButton().waitFor();
      await codeTab.show("checkout-api");
      await codeTab.openFile("src/b.ts");
      await codeTab.line("src/b.ts", "b = 3").waitFor();
      await expectPage(codeTab.reviewControls()).toHaveCount(0);
      await agentPanel.ask("Is the balance cached?");
      await agentPanel.box().fill("Half a thought");

      await openPullRequest(app, run, ["checkout-api", API_URL]);
      await codeTab.card("checkout-api").filter({ hasText: "2 of 2 checks passed" }).waitFor();
      await becomes(() => codeTab.cards(), ["checkout-api#418", "checkout-web#207"]);
      await codeTab.card("checkout-web").filter({ hasText: "1 of 2 checks passed" }).waitFor();
      await expectPage(agentPanel.box()).toHaveValue("Half a thought");

      await codeTab.show("checkout-web");
      await codeTab.mergeButton().filter({ hasText: "Squash and merge #207" }).waitFor();
      await codeTab.comment("Looks good.");
      expect(github.posted).toEqual([[WEB_URL, "Looks good."]]);

      await codeTab.merge();
      await codeTab.card("checkout-web").filter({ hasText: "Merged" }).waitFor();
      await expectPage(codeTab.card("checkout-api")).toContainText("Not merged");
      expect(github.merged).toEqual([[WEB_URL, "squash"]]);
    },
    JOURNEY_MS,
  );

  const commitNumber = (folder: string, number: number, ...message: readonly string[]) => {
    const said = message.flatMap((part) => ["-m", part]);
    git(folder, "commit", "-q", "--allow-empty", "-m", `Commit ${number}`, ...said);
  };

  // Every row stands between the list's header and its pager, and those stay where they are.
  const staysFramed = async (
    scrollTo: (top: number) => Promise<unknown>,
    wanted: Readonly<{ top: number; bottom: number }>,
  ): Promise<void> => {
    for (const top of [250, 420]) {
      await scrollTo(top);
      const { head, pager } = await codeTab.commitsFrame();
      expect(pager.bottom).toBe(wanted.bottom);
      // --bar-h is a few pixels more than the bar, which the header's shadow covers
      expect(head.top - wanted.top).toBeGreaterThanOrEqual(0);
      expect(head.top - wanted.top).toBeLessThanOrEqual(4);
    }
  };

  test(
    "before a pull request, a person reads the branch's commits a page at a time beside its code, with the header and the pager in place while the rows scroll, on a desktop, in a narrow window and on a phone; a new commit leaves them on their page at their row, and the address opens the list again",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      for (let i = 1; i <= 45; i++) {
        commitNumber(
          api.path,
          i,
          ...(i === 18 ? ["It was slow.", "Signed-off-by: A <a@x.io>"] : []),
        );
      }
      writeTree(api.path, { "src/b.ts": "export const b = 2;\n", "new.md": "x\n" });
      await page.setViewportSize({ width: 1400, height: 700 });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.line("src/b.ts", "b = 2").waitFor();
      await expectPage(codeTab.parts()).toHaveText(["Code 2 files", "Commits 45"]);
      await expectPage(codeTab.card("checkout-api")).toContainText(
        "cards into main · 45 commits · 2 files, +2 −1",
      );
      await codeTab.openCommits();
      await standsAt("Code checkout-api commits");
      expect(runPage.address()).toBe("#code/checkout-api/commits");
      await expectPage(codeTab.uncommitted()).toHaveText("2 changed files are not committed yet");
      await expectPage(codeTab.commitTitles()).toHaveCount(20);
      await expectPage(codeTab.commitTitles().first()).toHaveText("Commit 45");
      await expectPage(codeTab.commitRange()).toHaveText("1 to 20 of 45");

      await codeTab.scrollTo(300);
      await codeTab.turnCommits("Next");
      await expectPage(codeTab.commitRange()).toHaveText("21 to 40 of 45");
      await becomes(() => codeTab.scrollTop(), 0);
      // a row with nothing more to show does not open
      await expectPage(codeTab.commit("Commit 25").getByRole("button")).toHaveCount(1);
      const opened = codeTab.commit("Commit 18");
      await opened.locator(".commit-title").click();
      await expectPage(opened.locator(".commit-message")).toHaveText("It was slow.");
      await expectPage(opened.getByRole("link")).toHaveCount(0);
      const { pane } = await codeTab.commitsFrame();
      await staysFramed(codeTab.scrollTo, pane);

      const topOf = async () => (await opened.boundingBox())?.y ?? 0;
      const place = await topOf();
      // another window of yok leaves its own choice behind
      await page.evaluate(() => localStorage.setItem("yok-viewer:pr-tab", "code"));
      git(api.path, "add", "new.md");
      git(api.path, "commit", "-qm", "Commit 46");
      await expectPage(codeTab.commitRange()).toHaveText("21 to 40 of 46");
      await expectPage(codeTab.uncommitted()).toHaveText("1 changed file is not committed yet");
      await expectPage(opened.locator(".commit-message")).toBeVisible();
      await becomes(topOf, place, { slack: 1 });

      // an amended commit changes nothing on this page, and the page before it shows the new one
      git(api.path, "commit", "-q", "--amend", "-m", "Commit 46 again");
      writeTree(api.path, { "src/b.ts": "export const b = 2;\nexport const c = 3;\n" });
      await expectPage(codeTab.card("checkout-api")).toContainText("46 commits · 2 files, +3 −1");
      await codeTab.turnCommits("Previous");
      await expectPage(codeTab.commitTitles().first()).toHaveText("Commit 46 again");

      await standsAt("Code checkout-api commits");
      await runPage.reload();
      await standsAt("Code checkout-api commits");
      await expectPage(codeTab.commitTitles().first()).toHaveText("Commit 46 again");
      // a reader at the top of the list sees what comes in
      await codeTab.scrollTo(0);
      commitNumber(api.path, 47);
      await expectPage(codeTab.commitTitles().first()).toHaveText("Commit 47");
      await becomes(() => codeTab.scrollTop(), 0);
      await codeTab.openCode();
      await codeTab.line("src/b.ts", "b = 2").waitFor();
      await runPage.back();
      await standsAt("Code checkout-api commits");

      // the page itself scrolls here, under the run's bar and over the Comments row
      for (const [width, height, newest] of [
        [800, 700, 48],
        [390, 844, 49],
      ] as const) {
        await page.setViewportSize({ width, height });
        // past the two cards, which stand over each other on a phone
        await runPage.scrollWindowTo(600);
        const { tabs } = await codeTab.commitsFrame();
        const bottom = (await agentPanel.strip().boundingBox())?.y ?? 0;
        await staysFramed((by) => runPage.scrollWindowTo(600 + by), { top: tabs.bottom, bottom });
        const read = async () => (await codeTab.commit("Commit 38").boundingBox())?.y ?? 0;
        const at = await read();
        commitNumber(api.path, newest);
        await expectPage(codeTab.commitRange()).toHaveText(`1 to 20 of ${newest}`);
        await becomes(read, at, { slack: 1 });
        await codeTab.turnCommits("Next");
        await becomes(async () => {
          const { head, tabs: bar } = await codeTab.commitsFrame();
          const first = await codeTab.commitTitles().first().boundingBox();
          return head.top >= bar.bottom && (first?.y ?? 0) > head.bottom;
        }, true);
        await codeTab.turnCommits("Previous");
      }
    },
    JOURNEY_MS,
  );

  test(
    "a link to the commits of a branch with nothing on it yet waits there: a changed file shows that none holds it, and commits that undo each other still show, beside code with no changes",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      await runPage.open(app.origin, run.id, "#code/checkout-api/commits");
      await expectPage(codeTab.self().getByText("No changes yet", { exact: true })).toBeVisible();
      await standsAt("Code checkout-api commits");
      expect(runPage.address()).toBe("#code/checkout-api/commits");

      writeTree(api.path, { "src/b.ts": "export const b = 2;\n" });
      await expectPage(codeTab.noCommits()).toHaveText("No commits yet");
      await expectPage(codeTab.uncommitted()).toHaveText("1 changed file is not committed yet");
      await expectPage(codeTab.parts()).toHaveText(["Code 1 file", "Commits 0"]);
      expect(runPage.address()).toBe("#code/checkout-api/commits");

      git(api.path, "commit", "-qam", "Cache the balance");
      git(api.path, "revert", "--no-edit", "HEAD");
      await expectPage(codeTab.parts()).toHaveText(["Code 0 files", "Commits 2"]);
      await expectPage(codeTab.commitTitles()).toHaveText([
        'Revert "Cache the balance"',
        "Cache the balance",
      ]);
      await codeTab.openCode();
      await becomes(() => codeTab.noCode(), '"No changes"');
    },
    JOURNEY_MS,
  );

  test(
    "the commits a person has open stay open as their repository gets its pull request, which adds each one's link to GitHub; a press copies a commit's whole id and says whether it did; a press on a row closes it again, and one inside its message or a drag over its words does not",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const { run, api } = await addTwoRepoRun(app);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      writeTree(api.path, { "src/b.ts": "export const b = 2;\n" });
      git(api.path, "commit", "-qam", "Cache the balance", "-m", "It was slow.");
      const sha = git(api.path, "rev-parse", "HEAD");
      git(api.path, "commit", "-q", "--allow-empty", "-m", "Try again", "-m", "It timed out.");
      const head = git(api.path, "rev-parse", "HEAD");
      await runPage.open(app.origin, run.id, "#code/checkout-api/commits");
      const opened = codeTab.commit("Cache the balance");
      await opened.locator(".commit-title").click();
      await expectPage(opened.locator(".commit-by")).toHaveText("t · just now");
      await expectPage(codeTab.uncommitted()).toHaveCount(0);
      await expectPage(opened.locator(".commit-id code")).toHaveText(sha.slice(0, 8));
      const copy = opened.getByRole("button", { name: "Copy" });
      await copy.click();
      await expectPage(copy).toHaveAttribute("data-state", "copied");
      await becomes(() => page.evaluate(() => navigator.clipboard.readText()), sha);
      // as on a page served over plain http from another machine
      await page.evaluate(() =>
        Object.defineProperty(navigator, "clipboard", { value: undefined }),
      );
      await expectPage(copy).toHaveAttribute("data-tip", "Copy");
      await copy.click();
      await expectPage(copy).toHaveAttribute("data-state", "failed");

      const message = opened.locator(".commit-message");
      const by = opened.locator(".commit-by");
      await by.click();
      await expectPage(message).toHaveCount(0);
      await by.click();
      await expectPage(message).toBeVisible();
      const selected = () => page.evaluate(() => getSelection()?.toString().trim());
      const words = await by.boundingBox();
      if (words === null) throw new Error("the commit's author is not on the page");
      await page.mouse.move(words.x + 1, words.y + words.height / 2);
      await page.mouse.down();
      await page.mouse.move(words.x + 60, words.y + words.height / 2, { steps: 5 });
      await page.mouse.up();
      await becomes(async () => (await selected()) !== "", true);
      await expectPage(message).toBeVisible();
      // words selected in one message leave it open, and do not keep another commit shut
      await message.dblclick({ position: { x: 16, y: 8 } });
      await becomes(selected, "It");
      await expectPage(message).toBeVisible();
      const other = codeTab.commit("Try again");
      await other.locator(".commit-title").press("Enter");
      await expectPage(other.locator(".commit-message")).toHaveText("It timed out.");

      git(api.path, "push", "-q", "origin", "cards");
      github.heads.set(API_URL, head);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      const link = opened.getByRole("link", { name: "Open on GitHub" });
      await expectPage(link).toHaveAttribute(
        "href",
        API_URL.replace(/pull\/\d+$/, `commit/${sha}`),
      );
      await expectPage(opened.locator(".commit-message")).toContainText("It was slow.");
      await expectPage(codeTab.parts()).toHaveText(["Description", "Code 1 file", "Commits 2"]);
      await standsAt("Code checkout-api commits");
      await codeTab.refresh();
      await expectPage(link).toBeVisible();
    },
    JOURNEY_MS,
  );
});

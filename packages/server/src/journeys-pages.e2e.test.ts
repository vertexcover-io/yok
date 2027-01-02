import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeRun, State } from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import { seedUser, since } from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addWaitingRun,
  blockedOn,
  JOURNEY_MS,
  start,
  stopAppsAfterEach,
  type TestApp,
  waitsFor,
} from "./test-app.ts";
import { becomes, DESIGN, expectPage, openBrowser, page, waitFor } from "./test-browser.ts";
import {
  agentPanel,
  automationsPage,
  colours,
  filePage,
  homePage,
  notices,
  reconnecting,
  runPage,
  runsPage,
  settingsPage,
} from "./test-pages.ts";

// What a person does on the pages around a run: Home, Settings, Runs and Automations, and what every
// page does by itself.

openBrowser();
stopAppsAfterEach();

// What a page's alert() says, answered at once so the page goes on.
const collectAlerts = (): string[] => {
  const said: string[] = [];
  page.on("dialog", (dialog) => {
    said.push(dialog.message());
    void dialog.accept();
  });
  return said;
};

describe("Home", () => {
  test(
    "SC20: Home lists only my waiting run, and everyone's working runs with my paused one",
    async () => {
      const app = await start({ gated: true });
      const me = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      const maya = await seedUser(app.storage, { name: "Maya", github: { id: 2, login: "maya" } });
      const cwd = await addTestProject(app, "shop");
      const run = (name: string, user: string, state: Partial<State>) =>
        addTestRun(app, { name, project: "shop", cwd, live: true, run: { user }, state });
      const [y, m, d] = [new Date().getFullYear(), new Date().getMonth(), new Date().getDate()];
      const question = { question: "Keep the filters after a reload?", options: ["Yes", "No"] };
      await run(
        "search-filters",
        me,
        blockedOn({
          reason: "question",
          node: "design",
          since,
          details: { questions: [question] },
        }),
      );
      await run("price-rounding", maya, blockedOn(waitsFor("artifacts/plan.md")));
      await run("onboarding-copy", maya, {});
      await run(
        "login-case",
        me,
        blockedOn({
          reason: "usage-limit",
          node: "qa",
          since,
          details: { resumeAt: new Date(y, m, d, 14, 30).toISOString() },
        }),
      );

      await app.signIn(me);
      await homePage.open(app.origin);

      await becomes(() => homePage.needs(), ["search-filters"]);
      const waiting = homePage.waiting("search-filters");
      await expectPage(waiting).toContainText("Keep the filters after a reload?");
      await expectPage(waiting.locator("a.button")).toHaveText("Answer");
      expect((await homePage.working()).toSorted()).toEqual(["login-case", "onboarding-copy"]);
      await expectPage(homePage.live("login-case")).toContainText("Paused, resumes 14:30");
      await expectPage(homePage.badge()).toHaveText("1");
    },
    JOURNEY_MS,
  );

  test(
    "on a server with no runs, Home shows four workflow cards and the rest in the menu, and a refused start says why and starts nothing",
    async () => {
      const app = await start({
        checks: [
          {
            name: "GH_TOKEN",
            status: "fail",
            optional: false,
            detail: "not set",
            fix: ["add it to .env"],
          },
        ],
      });
      const workflow = (name: string, inputs: string) =>
        `name: ${name}\ninputs: ${inputs}\nnodes:\n  - { id: a, type: exec, runtime: sh, script: "true", input: {} }\n`;
      const text = "{ type: string, required: true }";
      await addTestProject(app, "shop", {
        "orchestrate.config.yaml": "version: 2\nworkflowPath: flows\n",
        "flows/triage.yaml": workflow("triage", `{ prompt: ${text} }`),
        "flows/release.yaml": workflow("release", `{ prompt: ${text}, version: ${text} }`),
      });
      await homePage.open(app.origin);

      await homePage.workflowCards().first().waitFor();
      const names = await homePage.workflowCards().locator(".run-name").allTextContents();
      expect(names).toEqual(["task", "quick", "pr-fix", "regression"]);
      // release also needs a version, and setup takes no task; the box has a field for neither
      const offered = await homePage.offeredWorkflows();
      expect(offered).toEqual([...names, "co-design", "create-skill", "flows/triage.yaml"]);

      const quick = homePage.workflowCards().filter({ hasText: "quick" });
      await quick.click();
      await expectPage(quick).toHaveAttribute("aria-pressed", "true");
      const choices = { project: "shop", workflow: "quick", asks: true };
      await homePage.pressStart("Retry a declined card once", choices);
      const refusal = homePage.startError();
      await refusal.filter({ hasText: "GH_TOKEN: not set" }).waitFor();
      await expectPage(refusal).toContainText("fix: add it to .env");
      expect(new URL(page.url()).pathname).toBe("/");
      await expectPage(page.locator("#task")).toHaveValue("Retry a declined card once");
      expect(await app.storage.runs.listRuns()).toEqual([]);
    },
    JOURNEY_MS,
  );

  test(
    "a project's two broken workflow files show on Home as one line, and pressing it names each file",
    async () => {
      const app = await start();
      await addTestProject(app, "shop", {
        "orchestrate.config.yaml": "version: 2\nworkflowPath: flows\n",
        "flows/old.yaml": "name: [old\n",
        "flows/older.yaml": "name: [older\n",
      });
      await homePage.open(app.origin);

      const problems = homePage.workflowProblems();
      await problems.waitFor();
      await expectPage(problems).toHaveText("2 problems with this project's workflows", {
        useInnerText: true,
      });
      await problems.locator("summary").click();
      const lines = await problems.locator("li").allInnerTexts();
      expect(lines.map((line) => line.split(" ")[0])).toEqual(["old.yaml", "older.yaml"]);
    },
    JOURNEY_MS,
  );

  test(
    "a person whose GitHub is not connected starts a run, and Home stays open to say it will stop at push",
    async () => {
      const app = await start({ gated: true });
      const me = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      await addTestProject(app, "shop");
      await app.signIn(me);
      await homePage.open(app.origin);

      const choices = { project: "shop", workflow: "quick", asks: true };
      await homePage.pressStart("Retry a declined card once", choices);

      const note = homePage.startNote();
      await note.filter({ hasText: "GitHub is not connected for Asha Rao" }).waitFor();
      expect(new URL(page.url()).pathname).toBe("/");
      const [run] = await app.storage.runs.listRuns();
      await expectPage(note.locator("a")).toHaveAttribute("href", `/runs/${run?.id}`);
    },
    JOURNEY_MS,
  );

  test(
    "after another project is picked, Start run waits for that project's workflows",
    async () => {
      const app = await start();
      const own = (name: string) => ({
        "orchestrate.config.yaml": "version: 2\nworkflowPath: flows\n",
        [`flows/${name}.yaml`]: `name: ${name}\ninputs: { prompt: { type: string, required: true } }\nnodes:\n  - { id: a, type: exec, runtime: sh, script: "true", input: {} }\n`,
      });
      await addTestProject(app, "alpha", own("triage"));
      await addTestProject(app, "beta", own("digest"));
      await homePage.open(app.origin);
      await homePage.pickProject("alpha");
      await page.locator("#workflow option", { hasText: "triage" }).waitFor({ state: "attached" });

      const { promise: isAnswered, resolve: answer } = Promise.withResolvers<void>();
      await page.route("**/api/projects/beta/workflows", async (route) => {
        await isAnswered;
        await route.continue();
      });
      await homePage.pickProject("beta");
      await expectPage(homePage.startButton()).toBeDisabled();
      answer();
      await page.locator("#workflow option", { hasText: "digest" }).waitFor({ state: "attached" });
      await expectPage(homePage.startButton()).toBeEnabled();
      await becomes(
        async () => (await homePage.offeredWorkflows()).includes("flows/triage.yaml"),
        false,
      );
    },
    JOURNEY_MS,
  );

  test(
    "SC16: a person starts a run with questions off, then opens the run that waits for them, comments on its plan and approves it",
    async () => {
      const app = await start();
      await addWaitingRun(app);

      await homePage.open(app.origin);
      const id = await homePage.startRun("Retry a declined card once", {
        project: "shop",
        workflow: "quick",
        asks: false,
      });
      await expectPage(runPage.fact("Started by")).toContainText("the web");
      await expectPage(runPage.fact("Asks questions")).toHaveText("No");
      await becomes(async () => (await runPage.policies())?.includes("interaction: false"), true);
      expect((await app.storage.runs.findRun(id))?.source).toBe("web");

      await homePage.open(app.origin);
      await becomes(() => homePage.needs(), ["retry-bug"]);
      await becomes(() => homePage.working(), [id]);

      await runsPage.open(app.origin);
      await runsPage.row("retry-bug").locator(".state a").click();
      await filePage.isOpen("plan.md");

      await homePage.open(app.origin);
      await homePage.openWaiting("retry-bug");
      expect(new URL(page.url()).pathname + new URL(page.url()).hash).toBe(
        "/runs/r-retry-bug#artifacts/plan.md",
      );
      await filePage.isOpen("plan.md");
      await runPage.openTab("Activity");
      await runPage.now().getByRole("button", { name: "Review plan.md" }).click();
      await filePage.isOpen("plan.md");
      await filePage.select("Start small");
      await filePage.comment("How small?");
      // with nothing for the team there is one list, and no tab to pick it by
      await expectPage(agentPanel.tab("agent")).toHaveCount(0);

      await filePage.approve().click();
      await filePage.approve().waitFor({ state: "hidden" });
      await agentPanel.card("Approved").waitFor();
      await homePage.open(app.origin);
      await becomes(() => homePage.needs(), []);
      await becomes(async () => (await homePage.working()).includes("retry-bug"), true);
    },
    JOURNEY_MS,
  );

  const START = "yok:start";
  const readStart = () => page.evaluate((key) => localStorage.getItem(key), START);
  const keepStart = (text: string) =>
    page.evaluate(([key, value]) => localStorage.setItem(key, value), [START, text] as const);

  test(
    "Home opens on the choices of the last run started, each project on its own last workflow, and a change of menu or a refused start is not remembered",
    async () => {
      const app = await start();
      await addTestProject(app, "alpha");
      await addTestProject(app, "beta");
      const first = { project: "alpha", workflow: "task", asks: true };
      await homePage.open(app.origin);
      await becomes(() => homePage.choices(), first);

      await homePage.startRun("Retry a declined card once", {
        project: "alpha",
        workflow: "regression",
        asks: true,
      });
      const last = { project: "beta", workflow: "quick", asks: false };
      await homePage.open(app.origin);
      await homePage.pickProject("beta");
      await becomes(async () => (await homePage.choices()).project, "beta");
      await homePage.startRun("Round the price", last);

      await homePage.open(app.origin);
      await becomes(() => homePage.choices(), last);
      await homePage.pickProject("alpha");
      await becomes(() => homePage.choices(), {
        project: "alpha",
        workflow: "regression",
        asks: false,
      });

      const { promise: isAnswered, resolve: answer } = Promise.withResolvers<void>();
      await page.route("**/api/projects/beta/workflows", async (route) => {
        await isAnswered;
        await route.continue();
      });
      await homePage.pickProject("beta");
      await page.locator("#workflow").selectOption("pr-fix");
      answer();
      await becomes(() => homePage.choices(), { ...last, workflow: "pr-fix" });

      await page.route("**/api/runs", (route) =>
        route.fulfill({ status: 409, json: { error: { message: "not now" } } }),
      );
      await homePage.pressStart("Say no", { project: "alpha", workflow: "pr-fix", asks: true });
      await homePage.startError().waitFor();
      await homePage.open(app.origin);
      await becomes(() => homePage.choices(), last);
      expect(JSON.parse((await readStart()) ?? "")).toEqual({
        project: "beta",
        workflows: { alpha: "regression", beta: "quick" },
        interaction: false,
      });
    },
    JOURNEY_MS,
  );

  test(
    "a workflow picked while a project's list loads stands, even the one the menu was already on",
    async () => {
      const app = await start();
      await addTestProject(app, "alpha");
      await addTestProject(app, "beta");
      await homePage.open(app.origin);
      await keepStart(
        JSON.stringify({
          project: "alpha",
          workflows: { alpha: "task", beta: "quick" },
          interaction: true,
        }),
      );
      const menu = page.locator("#workflow");
      const picks = [
        async () => {
          await menu.selectOption("pr-fix");
          await menu.selectOption("task");
        },
        () => homePage.workflowCards().filter({ hasText: "task" }).first().click(),
      ];
      for (const pick of picks) {
        await homePage.open(app.origin);
        await becomes(() => homePage.choices(), { project: "alpha", workflow: "task", asks: true });
        const { promise: isAnswered, resolve: answer } = Promise.withResolvers<void>();
        await page.route("**/api/projects/beta/workflows", async (route) => {
          await isAnswered;
          await route.continue();
        });
        await homePage.pickProject("beta");
        await pick();
        answer();
        await becomes(() => homePage.choices(), { project: "beta", workflow: "task", asks: true });
        await page.unroute("**/api/projects/beta/workflows");
      }
    },
    JOURNEY_MS,
  );

  test(
    "a remembered project that is gone, a workflow Home does not offer and text that is no start each open Home on its first choice",
    async () => {
      const app = await start();
      await addTestProject(app, "alpha");
      await addTestProject(app, "beta");
      const first = { project: "alpha", workflow: "task", asks: true };
      await homePage.open(app.origin);
      const opensOn = async (saved: string, choices: typeof first) => {
        await keepStart(saved);
        await homePage.open(app.origin);
        await becomes(() => homePage.choices(), choices);
      };

      const workflows = { alpha: "quick", beta: "setup", gone: "quick" };
      const saved = { project: "beta", workflows, interaction: false };
      await opensOn(JSON.stringify(saved), { ...first, project: "beta", asks: false });
      await opensOn(JSON.stringify({ ...saved, project: "gone" }), {
        project: "alpha",
        workflow: "quick",
        asks: false,
      });
      await opensOn('{"project":"beta"}', first);
    },
    JOURNEY_MS,
  );
});

describe("light and dark", () => {
  const shows = (mode: "light" | "dark", tab = page): Promise<void> =>
    becomes(() => colours.shown(tab), mode);

  test(
    "on a computer set to dark, Light mode turns every page and every open tab light, also after a reload, and Dark mode gives the pages back to the computer's setting",
    async () => {
      const app = await start();
      const run = await addWaitingRun(app);
      await page.emulateMedia({ colorScheme: "dark" });
      await runsPage.open(app.origin);
      await shows("dark");
      const other = await page.context().newPage();
      await other.emulateMedia({ colorScheme: "dark" });
      await other.goto(`${app.origin}/integrations`);
      await shows("dark", other);

      await colours.button("Light").click();
      await shows("light");
      await shows("light", other);
      await expectPage(colours.button("Dark")).toBeVisible();
      await runsPage.reload();
      await shows("light");
      await homePage.open(app.origin);
      await shows("light");
      for (const path of ["/automations", "/integrations"]) {
        await page.goto(`${app.origin}${path}`);
        await shows("light");
      }
      await runPage.open(app.origin, run.id);
      await shows("light");

      await colours.button("Dark").click();
      await shows("dark");
      await shows("dark", other);
      await page.emulateMedia({ colorScheme: "light" });
      await shows("light");
      await expectPage(colours.button("Dark")).toBeVisible();
      await page.emulateMedia({ colorScheme: "dark" });
      await shows("dark");
      await runPage.reload();
      await shows("dark");
    },
    JOURNEY_MS,
  );

  test(
    "with light saved on a computer set to dark, every page is light from the moment its body starts, also sign-in and Settings",
    async () => {
      const app = await start({ gated: true });
      const run = await addWaitingRun(app);
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto(`${app.origin}/login`);
      await page.evaluate(() => localStorage.setItem("yok:theme", "light"));
      await page.addInitScript(() => {
        new MutationObserver((_, observer) => {
          if (document.body === null) return;
          observer.disconnect();
          const first = getComputedStyle(document.body).backgroundColor;
          Object.assign(window, { firstColour: first });
        }).observe(document, { childList: true, subtree: true });
      });
      const firstColour = async (path: string): Promise<unknown> => {
        await page.goto(`${app.origin}${path}`);
        return page.evaluate("window.firstColour");
      };
      expect(await firstColour("/login")).toBe("rgb(246, 246, 244)");
      await app.signIn(
        await seedUser(app.storage, { name: "Asha Rao", github: { id: 1, login: "asha" } }),
      );
      const paths = ["/", "/runs", "/automations", "/integrations", "/settings", `/runs/${run.id}`];
      for (const path of paths)
        expect([path, await firstColour(path)]).toEqual([path, "rgb(246, 246, 244)"]);
    },
    JOURNEY_MS,
  );

  test(
    "the button is an icon with a name in a folded menu and at the right of a phone's top bar, and works from the keyboard",
    async () => {
      const app = await start();
      await page.emulateMedia({ colorScheme: "light" });
      await runsPage.open(app.origin);
      const words = colours.button("Dark").locator("span");
      await expectPage(words).toBeVisible();
      await page.getByRole("button", { name: "Collapse menu" }).click();
      await expectPage(words).toBeHidden();
      await colours.button("Dark").press("Enter");
      await shows("dark");

      await page.setViewportSize({ width: 390, height: 844 });
      await expectPage(colours.button("Light").locator("span")).toBeHidden();
      const [version, button] = await Promise.all([
        page.locator(".side-brand .version").boundingBox(),
        colours.button("Light").boundingBox(),
      ]);
      if (version === null || button === null) throw new Error("the top bar is not drawn");
      expect(button.x).toBeGreaterThanOrEqual(version.x + version.width);
      expect(button.x + button.width).toBeLessThanOrEqual(390);
      expect(button.y + button.height).toBeLessThan(60);
      await colours.button("Light").press("Enter");
      await shows("light");
    },
    JOURNEY_MS,
  );
});

describe("notices", () => {
  type Notice = Parameters<typeof import("./page-shared.ts")["notify"]>[0];
  const notify = (notice: Notice): Promise<void> =>
    page.evaluate(
      async ([given, src]) => {
        const shared: typeof import("./page-shared.ts") = await import(src);
        shared.notify(given);
      },
      [notice, "/assets/shared.js"] as const,
    );

  test(
    "any page can say something in its corner: plain words that go by themselves unless the pointer holds them or they ask to be handled, three at most, one for a key, and a link the browser follows",
    async () => {
      const app = await start();
      await page.clock.install();
      await homePage.open(app.origin);
      await page.locator("#task").focus();

      await notify({ title: "<b>Saved</b>", body: "To <i>disk</i>" });
      await notices.notice("<b>Saved</b>").filter({ hasText: "To <i>disk</i>" }).waitFor();
      await notify({ title: "Held", duration: 1000 });
      await notify({ title: "Handle me", duration: "until-handled" });
      await becomes(() => page.evaluate(() => document.activeElement?.id), "task");
      await notices.notice("Held").hover();
      await page.clock.runFor(10_000);
      await notices.isGone("Saved");
      await notices.notice("Held").waitFor();
      await page.mouse.move(0, 0);
      await page.clock.runFor(2000);
      await notices.isGone("Held");
      await notices.close("Handle me");
      await notices.isGone("Handle me");

      for (const title of ["One", "Two", "Three", "Four"]) {
        await notify({ title, key: title, duration: "until-handled" });
      }
      await notices.isGone("One");
      await notify({ title: "Two again", key: "Two", duration: "until-handled" });
      const listed = page.locator("#notices", { hasText: /^ThreeFourTwo again$/ });
      await listed.waitFor();

      await page.setViewportSize({ width: 390, height: 844 });
      const [stack, menu] = [page.locator("#notices"), page.locator(".side-links")];
      const box = await stack.boundingBox();
      expect(box?.width).toBeGreaterThan(350);
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThan((await menu.boundingBox())?.y ?? 0);

      const button = { text: "Open runs", link: "/runs" };
      await notify({ title: "Look", button, duration: "until-handled" });
      await notices.link("Look").click();
      await runsPage.isOpen();
      await runPage.back();
      await page.locator("#start").waitFor();
    },
    JOURNEY_MS,
  );
});

describe("Settings", () => {
  test(
    "at 768 pixels wide a token's name stands on one line and its Revoke button inside the box",
    async () => {
      const app = await start({ gated: true });
      const me = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      await app.storage.users.createToken(me, "CLI on asha-mbp", "hash-1");
      await app.signIn(me);
      await page.setViewportSize({ width: 768, height: 900 });
      await settingsPage.open(app.origin);

      const token = settingsPage.token("CLI on asha-mbp");
      const row = await token.boundingBox();
      const revoke = await token.getByRole("button").boundingBox();
      if (row === null || revoke === null) throw new Error("the token's row is not drawn");
      expect(row.height).toBeLessThan(100);
      expect(revoke.x + revoke.width).toBeLessThanOrEqual(row.x + row.width);
    },
    JOURNEY_MS,
  );
});

describe("Runs", () => {
  test(
    "SC19: a project picked in the address stays through a reload, All projects takes it out, and an unknown one shows every run",
    async () => {
      const app = await start();
      for (const project of ["shop", "web"]) {
        const cwd = await addTestProject(app, project);
        await addTestRun(app, { name: `${project}-one`, project, cwd, live: true });
        await addTestRun(app, { name: `${project}-two`, project, cwd, live: true });
      }
      const every = ["shop-one", "shop-two", "web-one", "web-two"];
      const shown = async () => (await runsPage.names()).toSorted();

      await runsPage.open(app.origin, "?project=shop");
      expect(await shown()).toEqual(["shop-one", "shop-two"]);
      await runsPage.reload();
      expect(await shown()).toEqual(["shop-one", "shop-two"]);
      await becomes(() => runsPage.project(), "shop");

      await runsPage.pickProject("");
      expect(await shown()).toEqual(every);
      expect(runsPage.projectInAddress()).toBeNull();

      await runsPage.open(app.origin, "?project=nobody");
      expect(await shown()).toEqual(every);
    },
    JOURNEY_MS,
  );

  test(
    "a press on Started or Duration sorts every page's runs, a second press turns the order round, coming back keeps it, and a phone sorts from a menu",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      // run-1 is the newest and took the least time
      const names = Array.from({ length: 25 }, (_, n) => `run-${n + 1}`);
      const now = Date.now();
      for (const [n, name] of names.entries()) {
        const createdAt = new Date(now - (n + 1) * 3_600_000).toISOString();
        const completedAt = new Date(Date.parse(createdAt) + (n + 1) * 60_000).toISOString();
        const state = { status: "completed", completedAt } as const;
        await addTestRun(app, {
          name,
          project: "shop",
          cwd,
          live: false,
          run: { createdAt },
          state,
        });
      }
      const oldest = names.toReversed();

      await page.setViewportSize({ width: 1700, height: 900 });
      await runsPage.open(app.origin);
      await becomes(() => runsPage.names(), names.slice(0, 20));
      await runsPage.turn("Next");
      await runsPage.sortBy("Started").click();
      await becomes(() => runsPage.names(), oldest.slice(0, 20));
      await runsPage.sortBy("Duration").click();
      await becomes(() => runsPage.names(), oldest.slice(0, 20));
      await page.keyboard.press("Enter");
      await becomes(() => runsPage.names(), names.slice(0, 20));

      await runsPage.sortBy("Duration").click();
      await runsPage.row("run-25").locator(".state").click();
      await runPage.isOpen();
      await page.goBack();
      await runsPage.isOpen();
      await becomes(() => runsPage.names(), oldest.slice(0, 20));

      await page.setViewportSize({ width: 390, height: 800 });
      await page.getByRole("combobox", { name: "Sort" }).selectOption("Newest first");
      await becomes(() => runsPage.names(), names.slice(0, 20));
    },
    JOURNEY_MS,
  );

  test(
    "Runs lists 20 at a time, coming back from a run opens the page it was on, and a search looks through every page",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      // run-1 is the newest
      const names = Array.from({ length: 45 }, (_, n) => `run-${n + 1}`);
      for (const [n, name] of names.entries()) {
        const createdAt = new Date(Date.now() - (n + 1) * 60_000).toISOString();
        await addTestRun(app, { name, project: "shop", cwd, live: false, run: { createdAt } });
      }

      await runsPage.open(app.origin);
      await becomes(() => runsPage.names(), names.slice(0, 20));
      await runsPage.turn("Next");
      await becomes(() => runsPage.names(), names.slice(20, 40));
      await runsPage.turn("Next");
      await becomes(() => runsPage.names(), names.slice(40));
      await expectPage(runsPage.pager().getByRole("button", { name: "Next" })).toBeDisabled();

      await runsPage.row("run-45").locator(".state").click();
      await runPage.isOpen();
      await page.goBack();
      await runsPage.isOpen();
      await becomes(() => runsPage.names(), names.slice(40));

      await runsPage.search("run-3");
      await becomes(
        () => runsPage.names(),
        names.filter((name) => name.includes("run-3")),
      );
      await expectPage(runsPage.pager()).toBeHidden();

      await runsPage.open(app.origin, "?page=9");
      await becomes(() => runsPage.names(), names.slice(40));
    },
    JOURNEY_MS,
  );

  test(
    "only the rows of Runs scroll: the filters, column names and Next stay in view, a redraw keeps the place, and another page starts at its top",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      for (let n = 1; n <= 45; n += 1) {
        const createdAt = new Date(Date.now() - n * 60_000).toISOString();
        await addTestRun(app, {
          name: `run-${n}`,
          project: "shop",
          cwd,
          live: false,
          run: { createdAt },
        });
      }
      const around = ["#search", "#project", "#tabs", ".head", "#next"];

      await page.setViewportSize({ width: 1500, height: 900 });
      await runsPage.open(app.origin);
      await becomes(() => runsPage.inView(), around);
      await runsPage.scrollRowsToEnd();
      await becomes(() => runsPage.inView(), around);
      await becomes(() => runsPage.windowScrolls(), { by: 0, at: 0 });

      const place = await runsPage.scrollTop();
      expect(place).toBeGreaterThan(0);
      const remove = runsPage.row("run-19").locator('[data-act="delete"]');
      await remove.focus();
      await addTestRun(app, { name: "newest", project: "shop", cwd, live: false });
      await runsPage.row("newest").waitFor();
      await becomes(() => runsPage.scrollTop(), place);
      await becomes(
        () =>
          page.evaluate(() =>
            document.activeElement?.closest("[data-run]")?.getAttribute("data-run"),
          ),
        "r-run-19",
      );

      await runsPage.turn("Next");
      await becomes(() => runsPage.scrollTop(), 0);
      await becomes(() => runsPage.inView(), around);

      await page.setViewportSize({ width: 390, height: 844 });
      expect((await runsPage.windowScrolls()).by).toBeGreaterThan(0);
      await becomes(async () => (await runsPage.inView()).includes("#next"), true);
    },
    JOURNEY_MS,
  );

  test(
    "a search that finds nothing says so and clears, a press on the row opens the run, and the run says what it came to and shows its whole prompt",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const prompt = `Save cards. ${"Keep every card a person has paid with. ".repeat(30)}The end.`;
      await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: false,
        run: { inputs: { prompt }, source: "web" },
        state: {
          status: "completed",
          completedAt: new Date().toISOString(),
          nodeRuns: {
            ship: {
              nodeRunId: "n-ship",
              nodeType: "agent",
              status: "completed",
              startedAt: since,
              completedAt: since,
              artifacts: [],
              summary: "Cards are saved, and 12 tests pass.",
            },
          },
        },
      });

      await runsPage.open(app.origin);
      await runsPage.search("zzz");
      await runsPage.empty().waitFor();
      await runsPage.empty().getByRole("button").click();
      const row = runsPage.row("saved-cards");
      await expectPage(row.locator(".project, .flow, .pulls, .by, .from")).toHaveText([
        "shop",
        "task",
        "–",
        "You",
        "Web",
      ]);

      await row.locator(".state").click();
      await runPage.isOpen();
      await expectPage(runPage.result()).toContainText("Cards are saved, and 12 tests pass.");
      const shown = () =>
        page.locator("#runPrompt").evaluate((node) => node.scrollHeight <= node.clientHeight + 1);
      expect(await shown()).toBe(false);
      await page.locator("#promptBtn").click();
      expect(await shown()).toBe(true);
      const size = await page.locator("#runPrompt").evaluate((node) => ({
        fitsColumn: node.getBoundingClientRect().width <= (node.parentElement?.clientWidth ?? 0),
        endsWithItsText: node.getBoundingClientRect().height < innerHeight / 2,
      }));
      expect(size).toEqual({ fitsColumn: true, endsWithItsText: true });
    },
    JOURNEY_MS,
  );

  test(
    "SC21: Retry and Resume bring stopped runs back in the list, and a refused Retry says why and leaves its run failed",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const workflow =
        'name: task\nnodes:\n  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }\n';
      const failedStep: NodeRun = {
        nodeRunId: "n-two",
        nodeType: "exec",
        status: "failed",
        startedAt: since,
        completedAt: since,
        artifacts: [],
        output: { kind: "exit", message: "exit 1" },
      };
      const stopped = (name: string, status: "failed" | "cancelled", terminal: string | null) =>
        addTestRun(app, {
          name,
          project: "shop",
          cwd,
          live: false,
          run: { terminal },
          state: {
            status,
            nodeRuns: { two: { ...failedStep, status } },
          },
          files: { "workflow.yaml": workflow },
        });
      await stopped("refund-emails", "failed", "t-refund-emails");
      await stopped("dark-mode", "cancelled", "t-dark-mode");
      // its agent session never opened, so there is none to bring back
      await stopped("export-csv", "failed", null);
      const alerts = collectAlerts();
      const reads = (run: string, words: string) =>
        runsPage.status(run).filter({ hasText: words }).waitFor();

      await runsPage.open(app.origin);
      await runsPage.press("refund-emails", "retry");
      await reads("refund-emails", "Running");
      await runsPage.press("dark-mode", "resume");
      await reads("dark-mode", "Running");
      expect(alerts).toEqual([]);

      await runsPage.press("export-csv", "retry");
      await waitFor(() => alerts.length === 1);
      await reads("export-csv", "Failed");
    },
    JOURNEY_MS,
  );
  test(
    "coming back from a run opens Runs on the same status, search, page and row, a turned page is no step back, a phone comes back to where its window was, as Home does, and Back never opens a run that was deleted",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      // run-1 is the newest, and the even ones are done
      for (let n = 1; n <= 45; n++) {
        const createdAt = new Date(Date.now() - n * 60_000).toISOString();
        const done = { status: "completed", completedAt: createdAt } as const;
        await addTestRun(app, {
          name: `run-${n}`,
          project: "shop",
          cwd,
          live: false,
          run: { createdAt },
          state: n % 2 === 0 ? done : {},
        });
      }
      const failed = Array.from({ length: 23 }, (_, n) => `run-${2 * n + 1}`);
      // older than every other run, and still working, so Home lists them
      const createdAt = new Date(Date.now() - 7_200_000).toISOString();
      for (let n = 1; n <= 30; n++) {
        const name = `live-${n}`;
        await addTestRun(app, { name, project: "shop", cwd, live: true, run: { createdAt } });
      }

      await page.setViewportSize({ width: 1400, height: 640 });
      await homePage.open(app.origin);
      await runsPage.open(app.origin);
      await runsPage.filter("failed");
      await runsPage.search("run-");
      await runsPage.turn("Next");
      await becomes(() => runsPage.names(), failed.slice(20));
      await runsPage.turn("Previous");
      await runsPage.scrollRowsTo(300);
      // a press brings its row whole into view first
      await runsPage.row("run-21").scrollIntoViewIfNeeded();
      const row = await runsPage.scrollTop();
      expect(row).toBeGreaterThan(40);
      await runsPage.openRun("run-21");
      await runPage.back();
      await runsPage.isOpen();
      await becomes(() => runsPage.filtered(), "failed");
      await becomes(() => runsPage.searched(), "run-");
      await becomes(() => runsPage.names(), failed.slice(0, 20));
      await becomes(runsPage.scrollTop, row, { slack: 4 });
      await runsPage.reload();
      await becomes(() => runsPage.names(), failed.slice(0, 20));
      await becomes(runsPage.scrollTop, row, { slack: 4 });

      await runsPage.turn("Next");
      await runsPage.openRun("run-45");
      await runPage.back();
      await runsPage.isOpen();
      await becomes(() => runsPage.names(), failed.slice(20));
      await runPage.back();
      await homePage.startButton().waitFor();
      await runPage.forward();
      await runsPage.isOpen();
      await becomes(() => runsPage.names(), failed.slice(20));

      const said = collectAlerts();
      await runsPage.openRun("run-45");
      await runPage.openTab("Activity");
      await runPage.remove();
      expect(said).toHaveLength(1);
      await becomes(async () => (await runsPage.names()).includes("run-45"), false);
      await runPage.back();
      await runsPage.isOpen();
      await becomes(() => runsPage.names(), failed.slice(20, 22));

      await page.setViewportSize({ width: 390, height: 700 });
      await runsPage.open(app.origin);
      await runsPage.scrollWindowTo(900);
      await runsPage.row("run-12").scrollIntoViewIfNeeded();
      const at = (await runsPage.windowScrolls()).at;
      expect(at).toBeGreaterThan(200);
      await runsPage.openRun("run-12");
      await runPage.back();
      await runsPage.isOpen();
      await becomes(async () => (await runsPage.windowScrolls()).at, at, { slack: 4 });

      await homePage.open(app.origin);
      // the workflows come after the page, and a phone gives their box a row of its own
      await page.locator("#workflow option").first().waitFor({ state: "attached" });
      // a press brings its link into view first, and so does the pointer over it
      await homePage.live("live-20").locator("a.run-name").hover();
      const home = await runPage.windowTop();
      expect(home).toBeGreaterThan(200);
      await homePage.openRun("live-20");
      await runPage.back();
      await homePage.live("live-20").waitFor();
      await becomes(runPage.windowTop, home, { slack: 4 });
    },
    2 * JOURNEY_MS,
  );

  // shop and web hold a run of Asha's and one of Maya's each
  const startTwoTeams = async (): Promise<TestApp & Readonly<{ asha: string; maya: string }>> => {
    const app = await start();
    const asha = await seedUser(app.storage, { name: "Asha", github: { id: 1, login: "asha" } });
    const maya = await seedUser(app.storage, { name: "Maya", github: { id: 2, login: "maya" } });
    for (const project of ["shop", "web"]) {
      const cwd = await addTestProject(app, project);
      for (const [name, user] of [
        ["asha", asha],
        ["maya", maya],
      ]) {
        const run = { user };
        await addTestRun(app, { name: `${project}-${name}`, project, cwd, live: true, run });
      }
    }
    return { ...app, asha, maya };
  };
  const EVERY = ["shop-asha", "shop-maya", "web-asha", "web-maya"];
  const listed = async () => (await runsPage.names()).toSorted();
  const menus = async () => ({
    project: await runsPage.project(),
    person: await runsPage.person(),
    names: await listed(),
  });
  const everything = { project: "", person: "", names: EVERY };

  test(
    "Runs opens on the person and project picked last, in the address and with no step added to Back, never on the last sort, and Everyone and All projects forget them",
    async () => {
      const app = await startTwoTeams();
      const mayaOnWeb = { project: "web", person: app.maya, names: ["web-maya"] };
      await page.setViewportSize({ width: 1700, height: 900 });
      await runsPage.open(app.origin);
      await runsPage.pickPerson("Maya");
      await runsPage.pickProject("web");
      await runsPage.sortBy("Duration").click();
      await becomes(menus, mayaOnWeb);

      await homePage.open(app.origin);
      await runsPage.open(app.origin);
      await becomes(menus, mayaOnWeb);
      await becomes(() => Object.fromEntries(new URLSearchParams(runsPage.query())), {
        project: "web",
        who: app.maya,
      });
      await runsPage.reload();
      await becomes(menus, mayaOnWeb);
      await page.goBack();
      await homePage.startButton().waitFor();
      await page.goForward();
      await runsPage.isOpen();
      await becomes(menus, mayaOnWeb);

      await runsPage.pickPerson("Everyone");
      await runsPage.reload();
      await becomes(menus, { project: "web", person: "", names: ["web-asha", "web-maya"] });
      await runsPage.pickProject("");
      await runsPage.reload();
      await becomes(menus, everything);
      await runsPage.open(app.origin);
      await becomes(menus, everything);
    },
    JOURNEY_MS,
  );

  test(
    "a link to Runs with any filter of its own shows just that, through a reload and after its filter is cleared, and leaves what was picked last alone",
    async () => {
      const app = await startTwoTeams();
      await runsPage.open(app.origin);
      await runsPage.pickPerson("Maya");
      await runsPage.pickProject("web");

      await runsPage.open(app.origin, "?project=shop");
      const shop = { project: "shop", person: "", names: ["shop-asha", "shop-maya"] };
      await becomes(menus, shop);
      expect(runsPage.query()).toBe("?project=shop");
      await runsPage.open(app.origin, `?who=${app.asha}`);
      const asha = { project: "", person: app.asha, names: ["shop-asha", "web-asha"] };
      await becomes(menus, asha);
      // the page leaves its first sort and page out of the address
      for (const query of ["?q=a", "?status=active", "?sort=started-down", "?page=1"]) {
        await runsPage.open(app.origin, query);
        await becomes(menus, everything);
        await runsPage.reload();
        await becomes(menus, everything);
      }
      await runsPage.open(app.origin, "?status=active");
      await runsPage.filter("all");
      await runsPage.reload();
      await becomes(menus, everything);

      await homePage.open(app.origin);
      await runsPage.open(app.origin);
      await becomes(menus, { project: "web", person: app.maya, names: ["web-maya"] });
    },
    JOURNEY_MS,
  );

  test(
    "Clear filters on a link forgets the person and project picked last as well",
    async () => {
      const app = await startTwoTeams();
      await runsPage.open(app.origin);
      await runsPage.pickPerson("Maya");
      await runsPage.pickProject("web");
      await runsPage.open(app.origin, "?q=zzz");
      await runsPage.empty().getByRole("button").click();
      await becomes(menus, everything);
      await runsPage.reload();
      await becomes(menus, everything);
      await homePage.open(app.origin);
      await runsPage.open(app.origin);
      await becomes(menus, everything);
    },
    JOURNEY_MS,
  );

  test(
    "a remembered project that is gone and a remembered person with no runs left count as none, in the menus, the list and the address",
    async () => {
      const app = await startTwoTeams();
      await runsPage.open(app.origin);
      const keep = (project: string, person: string) =>
        page.evaluate(
          (picked) => {
            localStorage.setItem("yok:project", picked.project);
            localStorage.setItem("yok:person", picked.person);
          },
          { project, person },
        );
      await keep("gone", "nobody");
      await runsPage.open(app.origin);
      await becomes(menus, everything);
      expect(runsPage.query()).toBe("");

      await keep("shop", "nobody");
      await runsPage.open(app.origin);
      await becomes(menus, { project: "shop", person: "", names: ["shop-asha", "shop-maya"] });
      expect(runsPage.query()).toBe("?project=shop");
    },
    JOURNEY_MS,
  );
});

describe("live updates", () => {
  test(
    "a run opens in a ninth tab within 3 seconds while 8 tabs of the same browser are live on the runs list and on run pages",
    async () => {
      const app = await start();
      const run = await addWaitingRun(app);
      for (let count = 0; count < 4; count++) {
        const list = await page.context().newPage();
        await list.goto(`${app.origin}/runs`, { timeout: 5000 });
        await expectPage(list.locator("#list .item")).toHaveCount(1);
        const open = await page.context().newPage();
        await open.goto(`${app.origin}/runs/${run.id}`, { timeout: 5000 });
        await expectPage(open.locator("#runStatus .mark")).toBeVisible();
      }

      await page.goto(`${app.origin}/runs/${run.id}`, { timeout: 3000 });
      await expectPage(runPage.status()).toHaveText("Blocked: approve plan.md", {
        timeout: 3000,
      });
    },
    JOURNEY_MS,
  );

  test(
    "each page says so while the server is down, comes back by itself once it is up, and shows what changed meanwhile",
    async () => {
      const app = await start();
      const run = await addTestRun(app, {
        name: "gift-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "artifacts/plan.md": DESIGN },
      });
      const context = page.context();
      const [home, runs, automations] = [
        await context.newPage(),
        await context.newPage(),
        await context.newPage(),
      ];
      await home.goto(app.origin);
      await runs.goto(`${app.origin}/runs`);
      await automations.goto(`${app.origin}/automations`);
      // a run's page says so beside the name of the open file
      await runPage.open(app.origin, run.id, "#artifacts/plan.md");
      await filePage.reads("Start small and grow.");
      await expectPage(home.locator("#working .run-name")).toHaveText(["gift-cards"]);
      await expectPage(runs.locator("#list .item")).toHaveCount(1);
      const tabs = [home, runs, automations, page];
      for (const tab of tabs) await expectPage(reconnecting(tab)).toBeHidden();

      await app.goDown();
      for (const tab of tabs) await expectPage(reconnecting(tab)).toBeVisible();
      await addTestRun(app, {
        name: "retry-bug",
        project: "shop",
        cwd: run.cwd,
        live: true,
        state: blockedOn(waitsFor("artifacts/plan.md")),
      });
      const ended = await appendRunEvent(
        app.storage,
        { id: run.id, cwd: run.cwd, name: "gift-cards" },
        { type: "workflow.completed", source: "workflow", payload: {} },
      );
      expect(ended.ok).toBe(true);
      const plan = join(runDirOf(run.cwd, "gift-cards"), "artifacts/plan.md");
      writeFileSync(plan, `${DESIGN}\nWritten while the server was down.\n`);
      app.comeBack();

      for (const tab of tabs) await expectPage(reconnecting(tab)).toBeHidden({ timeout: 20_000 });
      await expectPage(home.locator("#needs .run-name")).toHaveText(["retry-bug"]);
      await expectPage(home.locator("#working .run-name")).toHaveCount(0);
      await expectPage(runs.locator("#list .item")).toHaveCount(2);
      await expectPage(automations.locator("#needsBadge")).toHaveText("1");
      await expectPage(runPage.status()).toHaveText("Done");
      await filePage.reads("Written while the server was down.");
    },
    JOURNEY_MS,
  );

  test(
    "on a gated server, a page whose sign-in ended goes to /login once its connection drops",
    async () => {
      const app = await start({ gated: true });
      const github = { id: 1, login: "asha" };
      const asha = await seedUser(app.storage, { name: "Asha Rao", github });
      const run = await addWaitingRun(app);
      await app.signIn(asha);
      await runPage.open(app.origin, run.id);
      await page.context().clearCookies();
      await app.goDown();
      app.comeBack();

      await page.waitForURL(`${app.origin}/login?next=%2Fruns%2F${run.id}`, { timeout: 20_000 });
    },
    JOURNEY_MS,
  );
});

describe("Automations", () => {
  const NIGHTLY = [
    "name: nightly",
    "inputs:",
    "  prompt: { type: string, required: true }",
    "trigger:",
    '  cron: "30 1 * * 1-5"',
    "  timezone: UTC",
    "  inputs: { prompt: run the slow tests }",
    "nodes:",
    '  - { id: a, type: exec, runtime: sh, script: "true", input: {} }',
    "",
  ].join("\n");

  const addSchedule = async (app: TestApp, project: string, name: string, cwd: string) => {
    const saved = await app.storage.triggers.save({
      name,
      project,
      workflow: join(cwd, `${name}.yaml`),
      config: null,
      cron: "30 1 * * 1-5",
      timezone: "UTC",
      nextFireAt: new Date(Date.now() + 5 * 3_600_000).toISOString(),
    });
    if (!saved.ok) throw new Error(`${name} was not saved`);
    return saved.value;
  };

  test(
    "Automations opens on the project picked last, there or on Runs, but a link shows its own, and All projects and a project that is gone show every schedule",
    async () => {
      const app = await start();
      for (const [project, name] of [
        ["shop", "nightly"],
        ["web", "digest"],
      ] as const) {
        const cwd = await addTestProject(app, project);
        await addSchedule(app, project, name, cwd);
        await addTestRun(app, { name: `${project}-one`, project, cwd, live: true });
      }
      const shown = async () => ({
        project: await automationsPage.project(),
        names: (await automationsPage.names()).toSorted(),
      });
      const every = { project: "", names: ["digest", "nightly"] };

      await automationsPage.open(app.origin);
      await automationsPage.pickProject("shop");
      await runsPage.open(app.origin);
      await becomes(() => runsPage.names(), ["shop-one"]);
      await runsPage.pickProject("web");
      await automationsPage.open(app.origin);
      await becomes(shown, { project: "web", names: ["digest"] });
      expect(automationsPage.query()).toBe("?project=web");

      await automationsPage.open(app.origin, "?project=shop");
      await becomes(shown, { project: "shop", names: ["nightly"] });
      await automationsPage.open(app.origin);
      await becomes(shown, { project: "web", names: ["digest"] });

      await automationsPage.pickProject("");
      await automationsPage.reload();
      await becomes(shown, every);
      await automationsPage.open(app.origin);
      await becomes(shown, every);

      await page.evaluate(() => localStorage.setItem("yok:project", "gone"));
      await automationsPage.open(app.origin);
      await becomes(shown, every);
      expect(automationsPage.query()).toBe("");
    },
    JOURNEY_MS,
  );

  test(
    "SC22: each schedule shows its next run and last result, a run that could not start says why, the picked project stays through a reload, and Run now links the run it started",
    async () => {
      const app = await start();
      const shop = await addTestProject(app, "shop", { "nightly.yaml": NIGHTLY });
      const web = await addTestProject(app, "web");
      await addSchedule(app, "shop", "nightly", shop);
      const digest = await addSchedule(app, "web", "digest", web);
      const audit = await addSchedule(app, "web", "audit", web);
      await app.storage.triggers.appendFire({
        triggerId: audit.id,
        slot: since,
        status: "failed",
        reason: "BLOCKED GH_TOKEN",
        at: since,
      });
      const ended = await addTestRun(app, {
        name: "digest-dec-14",
        project: "web",
        cwd: web,
        live: false,
        run: { source: "trigger" },
        state: { status: "completed", completedAt: new Date().toISOString() },
      });
      await app.storage.triggers.appendFire({
        triggerId: digest.id,
        slot: since,
        status: "started",
        runId: ended.id,
        runName: "digest-dec-14",
        at: since,
      });

      await automationsPage.open(app.origin);
      expect((await automationsPage.names()).toSorted()).toEqual(["audit", "digest", "nightly"]);
      for (const name of ["audit", "digest", "nightly"]) {
        await expectPage(automationsPage.row(name)).toContainText("in 5 h");
      }
      await expectPage(automationsPage.lastRun("digest")).toContainText("Done");
      await expectPage(automationsPage.lastRun("nightly")).toContainText("Not run yet");
      const refused = automationsPage.lastRun("audit");
      await expectPage(refused.locator(".mark")).toHaveText("Not started");
      await expectPage(refused.locator(".reason")).toHaveText("BLOCKED GH_TOKEN");

      await automationsPage.pickProject("shop");
      await becomes(() => automationsPage.names(), ["nightly"]);
      await automationsPage.reload();
      await becomes(() => automationsPage.names(), ["nightly"]);
      expect(automationsPage.projectInAddress()).toBe("shop");

      await automationsPage.runNow("nightly");
      const link = automationsPage.lastRun("nightly").locator("a");
      await link.waitFor();
      const [started] = (await app.storage.runs.listRuns()).filter((run) => run.project === "shop");
      await expectPage(link).toHaveAttribute("href", `/runs/${started?.id}`);
      expect(started?.source).toBe("trigger");

      // the web project holds no audit.yaml, so its Run now starts nothing and the row says why
      const alerts = collectAlerts();
      await automationsPage.pickProject("web");
      await automationsPage.runNow("audit");
      await refused.locator(".reason", { hasText: "audit.yaml" }).waitFor();
      expect(alerts).toEqual([]);
      // a schedule removed meanwhile is refused
      await app.storage.triggers.remove(digest.id);
      await automationsPage.runNow("digest");
      await waitFor(() => alerts.length === 1);
      expect(alerts[0]).toContain("digest");
    },
    JOURNEY_MS,
  );
});

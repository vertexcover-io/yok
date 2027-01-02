import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type {
  Blocker,
  IPullRequests,
  JsonValue,
  NodeRun,
  PRCheck,
  PRComment,
  PRDiscussion,
  PRStatus,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import type { Locator, Route } from "playwright";
import { stopDeliveries } from "./delivery.ts";
import {
  commitAll,
  EMPTY_BOX,
  fakePullRequests,
  git,
  gitOrigin,
  type HeadlessCall,
  MERGE_WAIT,
  menuLinesOf,
  openInbox,
  RULE,
  seedUser,
  writeTree,
} from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTestSession,
  answerQuestion,
  askQuestion,
  deliverAnswers,
  emitOn,
  startTestApp,
  type TestApp,
} from "./test-app.ts";
import {
  becomes,
  DESIGN,
  expectPage,
  openBrowser,
  openPhone,
  page,
  tempDir,
  waitFor,
} from "./test-browser.ts";
import {
  agentPanel,
  automationsPage,
  codeTab,
  colours,
  conversation,
  filePage,
  homePage,
  notices,
  questionForm,
  reconnecting,
  runPage,
  runsPage,
  savedChanges,
  sessionsTab,
  settingsPage,
} from "./test-pages.ts";

openBrowser();

const JOURNEY_MS = 60_000;
const since = new Date(Date.now() - 12 * 60_000).toISOString();

const apps: TestApp[] = [];
const start = async (given: Parameters<typeof startTestApp>[0] = {}): Promise<TestApp> => {
  const app = await startTestApp(given);
  apps.push(app);
  return app;
};
afterEach(async () => {
  stopDeliveries();
  for (const app of apps.splice(0)) await app.stop();
});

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

const blockedOn = (blocker: Blocker): Partial<State> => ({
  status: "blocked",
  blockers: [blocker],
});
const waitsFor = (file: string): Blocker => ({
  reason: "approval",
  node: "planning",
  since,
  details: { nodeRunId: "n-planning", file },
});
const planning: NodeRun = {
  nodeRunId: "n-planning",
  nodeType: "agent",
  status: "running",
  startedAt: since,
  completedAt: null,
  artifacts: [],
};

const addWaitingRun = async (app: TestApp): Promise<WorkflowRun> =>
  addTestRun(app, {
    name: "retry-bug",
    project: "shop",
    cwd: await addTestProject(app, "shop"),
    live: true,
    state: { ...blockedOn(waitsFor("artifacts/plan.md")), nodeRuns: { planning } },
    files: { "artifacts/plan.md": DESIGN },
  });

// What a page's alert() says, answered at once so the page goes on.
const collectAlerts = (): string[] => {
  const said: string[] = [];
  page.on("dialog", (dialog) => {
    said.push(dialog.message());
    void dialog.accept();
  });
  return said;
};

// Waits until the reader stands at PLACE, as runPage.place words it, and fails with where they stand.
const standsAt = (place: string): Promise<void> => becomes(() => runPage.place(), place);

// Waits until READ answers a number within SLACK of WANTED twice in a row, since a place can move for
// a frame while code is drawn, and fails with how far off it stays.
const comesTo = async (read: () => Promise<number>, wanted: number, slack = 4): Promise<void> => {
  const readOff = async (): Promise<number> => Math.abs((await read()) - wanted);
  const deadline = Date.now() + 8000;
  let off = await readOff();
  let before = off;
  do {
    await Bun.sleep(50);
    before = off;
    off = await readOff();
  } while (Math.max(before, off) > slack && Date.now() < deadline);
  expect(Math.max(before, off)).toBeLessThanOrEqual(slack);
};

const waitForAsync = async (check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 8000;
  while (!(await check()) && Date.now() < deadline) await Bun.sleep(50);
  expect(await check()).toBe(true);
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

  const quick = { project: "shop", workflow: "quick", asks: true };

  test(
    "a run on a Bitbucket project opens at once, with no word about GitHub, which it never pushes to",
    async () => {
      const app = await start({ gated: true });
      const me = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha" },
      });
      await addTestProject(app, "shop", {
        "orchestrate.config.yaml": "version: 2\ngitHost: bitbucket\n",
      });
      await app.signIn(me);
      await homePage.open(app.origin);
      const id = await homePage.startRun("Retry a declined card once", quick);
      expect((await app.storage.runs.findRun(id))?.source).toBe("web");
    },
    JOURNEY_MS,
  );

  test(
    "Start run opens the run within 10 seconds while GitHub does not answer",
    async () => {
      const app = await start({
        gated: true,
        githubFetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      });
      const me = await seedUser(app.storage, {
        name: "Asha Rao",
        github: { id: 1, login: "asha", token: "gho_asha" },
      });
      await addTestProject(app, "shop");
      await app.signIn(me);
      await homePage.open(app.origin);
      await homePage.startRun("Retry a declined card once", quick);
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
      expect(alerts[0]).toContain("never started its agent session");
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
      await comesTo(runsPage.scrollTop, row);
      await runsPage.reload();
      await becomes(() => runsPage.names(), failed.slice(0, 20));
      await comesTo(runsPage.scrollTop, row);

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
      await comesTo(async () => (await runsPage.windowScrolls()).at, at);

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
      await comesTo(runPage.windowTop, home);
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

describe("a run's page", () => {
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
    "changes asked for on a run that waits for its merge collect in a list, one can be removed, and Start starts the rest; one asked for before the agent came back by itself waits until it is done",
    async () => {
      const app = await start({ answer: sortComments });
      const run = await addRunWaitingForMerge(app);
      await runPage.open(app.origin, run.id);
      await expectPage(agentPanel.use()).toHaveText(
        "Ask a question or request a change. Changes wait until you press Start.",
      );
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
      await page.waitForTimeout(1500);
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
      await expectPage(agentPanel.use()).toHaveText(
        "The agent is working. It will see your message right away.",
      );
      await expectPage(savedChanges.words()).toHaveText(["Rename the folder"]);
      await expectPage(savedChanges.note()).toHaveText(
        "You can start these when the agent is done.",
      );
      await expectPage(savedChanges.start()).toBeDisabled();

      await askQuestion(app, woken, {
        toolUseId: "tu1",
        questions: [{ question: "Keep the name?", options: ["Yes", "No"] }],
      });
      await expectPage(agentPanel.use()).toHaveText(
        "The agent asked you a question. It sees your message after you answer.",
      );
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
      // before a post: its thread is drawn again once the agent has it, and a selection goes with that
      await conversation.scrollTo(0);
      const words = await conversation.message("Reason 3").locator("li").nth(2).boundingBox();
      if (words === null) throw new Error("the answer is not on screen");
      await page.mouse.move(words.x + 20, words.y + 8);
      await page.mouse.down();
      await page.mouse.move(20, words.y + 60, { steps: 5 });
      await page.mouse.up();
      await becomes(() => page.evaluate(() => getSelection()?.toString() !== ""), true);
      await expectPage(conversation.self()).toBeVisible();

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
      await conversation.self().locator(".awaited").waitFor();
      expect((await thread())?.thread.at(-1)?.text).toBe("Half a thought more");
      await page.waitForFunction(() =>
        document.activeElement?.matches("dialog .reply-box :is(input, textarea)"),
      );
      await expectPage(conversation.box()).toHaveValue("");

      await conversation.resolve().click();
      await waitForAsync(async () => (await thread())?.resolvedAt !== undefined);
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
      await runPage.open(app.origin, run.id);
      await agentPanel.card("Why a new column?").waitFor();

      await answer(onRun, "Seen as it came.");
      await agentPanel.card("Seen as it came.").waitFor();
      await page.waitForTimeout(1500);
      await notices.all().waitFor({ state: "detached" });

      await answer(onFile, "I will not.", "declined");
      await notices.notice("Why small?").filter({ hasText: "design.md" }).waitFor();
      await notices.link("Why small?").click();
      await notices.isGone("Why small?");
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("I will not.");
      await waitForAsync(async () => runPage.address() === "#artifacts/design.md");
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
      await waitForAsync(async () => runPage.address() === "#activity");
      await runPage.back();
      await standsAt("Artifacts design.md");
      await agentPanel.isInView("It is cheaper.");
      await waitForAsync(async () => runPage.address() === `#comments/${onFile}`);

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
      await waitForAsync(async () => runPage.address() === "");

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

  const FAILS = [
    "name: task",
    "nodes:",
    '  - { id: planning, type: exec, runtime: sh, script: "true", input: {} }',
    "  - { id: compact-after-planning, type: context, action: compact }",
    "  - id: qa-loop",
    "    type: loop",
    '    until: "{{ false }}"',
    "    maxIterations: 2",
    "    nodes:",
    '      - { id: fix, type: exec, runtime: sh, script: "true", input: {} }',
    '      - { id: qa, type: exec, runtime: sh, script: "false", input: {} }',
    '  - { id: commit, type: exec, runtime: sh, script: "true", input: {} }',
    '  - { id: retro, type: exec, runtime: sh, script: "true", input: {}, always: true, allowFailure: true }',
    "",
  ].join("\n");

  // Emits the steps of a run of FAILS: qa fails twice, which is the loop's limit, then retro runs.
  const failInLoop = async (
    app: TestApp,
    run: Readonly<{ id: string; cwd: string; name: string }>,
  ) => {
    const emit = async (outcome: string, nodeId: string, payload: Record<string, JsonValue>) => {
      const node = { source: "workflow", nodeId, nodeRunId: `n-${nodeId}` };
      const event = { ...node, type: `workflow.node.${outcome}`, payload };
      const added = await appendRunEvent(app.storage, run, event);
      if (!added.ok) throw new Error(added.error);
    };
    const finish = async (id: string, at: Record<string, JsonValue>, done: object = {}) => {
      await emit("started", id, at);
      await emit("completed", id, { ...at, attempts: 1, ...done });
    };
    const wrote = (path: string) => ({ artifacts: [{ type: "file", path }] });
    const inLoop = { nodeType: "exec", parents: ["qa-loop"] };
    await finish("planning", { nodeType: "exec" }, wrote("artifacts/plan.md"));
    await finish("compact-after-planning", { nodeType: "context" });
    await emit("started", "qa-loop", { nodeType: "loop" });
    await finish("fix", inLoop);
    await finish("qa", inLoop, { summary: "2 bugs open" });
    await emit("iterated", "qa-loop", { nodeType: "loop", iteration: 2, output: {} });
    await finish("fix", inLoop, wrote("artifacts/fixes/qa-2.json"));
    const error = { kind: "exit", message: "One bug is still open." };
    await emit("started", "qa", inLoop);
    await emit("failed", "qa", { ...inLoop, attempts: 1, error });
    await emit("failed", "qa-loop", { nodeType: "loop", attempts: 1, error });
    await finish("retro", { nodeType: "exec" }, wrote("artifacts/retro.md"));
    const failed = { type: "workflow.failed", source: "workflow", payload: {} };
    const ended = await appendRunEvent(app.storage, run, failed);
    if (!ended.ok) throw new Error(ended.error);
  };

  test(
    "a failed run shows what its sessions cost together, its loop's rounds, its context step on one line, the reason under the step that stopped it, and the way back beside its name",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const run = await addTestRun(app, {
        name: "refund-emails",
        project: "shop",
        cwd,
        live: false,
        files: { "workflow.yaml": FAILS, "artifacts/plan.md": DESIGN },
      });
      await failInLoop(app, { id: run.id, cwd, name: "refund-emails" });

      await addTestSession(app, "refund-emails", 4.25, [["agent", "The email is wrong."]]);
      await addTestSession(app, "refund-emails", 1.5, [["agent", "Fixed."]], {
        sessionId: "s-refund-emails-2",
      });

      await runPage.open(app.origin, run.id);
      await runPage.status().filter({ hasText: "Failed at QA loop" }).waitFor();
      await runPage.fact("Cost").filter({ hasText: "$5.75" }).waitFor();
      const retry = page.locator("#retryBtn");
      await expectPage(retry).toHaveText("Retry from QA loop");
      await expectPage(retry).toHaveAttribute("title", /Steps 1 to 2 are kept\./);

      await runPage.openTab("Activity");
      await expectPage(page.locator("#stepCount")).toHaveText("2/5");
      const qa = runPage.activityStep("qa-loop.qa");
      await qa.last().waitFor();
      await expectPage(qa).toHaveCount(2);
      await expectPage(qa.first()).toContainText("2 bugs open", { useInnerText: true });
      await expectPage(qa.last()).toContainText("One bug is still open.", { useInnerText: true });
      // commit never ran, and the retro ran after the failure
      expect((await runPage.activityNames()).slice(-2)).toEqual(["retro", "commit"]);
      await expectPage(runPage.activityStep("compact-after-planning")).toHaveCount(0);
    },
    JOURNEY_MS,
  );

  test(
    "a run blocked on a question says so with the question, its choices and how long it has waited, on every tab, and a comment for the team brings the tabs",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const questions = [{ question: "Keep the filters after a reload?", options: ["Yes", "No"] }];
      const asks: Blocker = { reason: "question", node: "design", since, details: { questions } };
      const run = await addTestRun(app, {
        name: "search-filters",
        project: "shop",
        cwd,
        live: true,
        state: blockedOn(asks),
      });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Sessions");
      await expectPage(runPage.status()).toHaveText("Blocked: question");
      const now = runPage.now();
      await expectPage(now.locator("p")).toHaveText("Keep the filters after a reload?");
      await expectPage(now.locator("li")).toHaveText(["Yes", "No"]);
      await expectPage(now.locator("small")).toHaveText(/^Waiting \d+ min$/);
      await now.getByRole("button", { name: "Answer in terminal" }).waitFor();

      await expectPage(agentPanel.tab("team")).toHaveCount(0);
      const note = { artifactId: null, audience: "team", kind: "global", text: "Mine" } as const;
      await app.storage.comments.add(run.id, [note], { runState: "running" });
      await agentPanel.tab("team").click();
      await agentPanel.card("Mine").waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "a finished run is Pending review while a pull request of it is open, with what holds each one back beside its link, and Merged once all are in",
    async () => {
      const standing = new Map<number, PRStatus>();
      const check = (state: "passed" | "pending") => ({
        name: "ci",
        state,
        url: null,
        tookMs: null,
      });
      const open = { state: "open", draft: false, merge: "ready" } as const;
      standing.set(1, { ...open, checks: [check("passed")] });
      standing.set(2, { ...open, checks: [check("passed"), check("pending")] });
      const gitHost: IPullRequests = {
        ...fakePullRequests([]),
        status: async (url) => {
          const value = standing.get(Number(url.split("/").at(-1)));
          return value === undefined ? { ok: false, error: "lost" } : { ok: true, value };
        },
      };
      const app = await start({ gitHost });
      const { run } = await addTwoRepoRun(app);
      const urlOf = (number: number) => `https://github.com/shop/repo-${number}/pull/${number}`;
      await openPullRequest(app, run, ["checkout-api", urlOf(1)]);
      await openPullRequest(app, run, ["checkout-web", urlOf(2)]);
      const finished = { type: "workflow.completed", source: "workflow", payload: {} };
      const named = { id: run.id, cwd: run.cwd, name: "gift-cards" };
      const ended = await appendRunEvent(app.storage, named, finished);
      if (!ended.ok) throw new Error(ended.error);

      await runPage.open(app.origin, run.id);
      await runPage.status().filter({ hasText: "Pending review" }).waitFor();
      const marks = () => runPage.line().locator(".pull-line .mark").allTextContents();
      expect((await marks()).toSorted()).toEqual(["1 of 2 checks still running", "Ready to merge"]);
      const links = runPage.line().locator("a");
      const hrefs = await links.evaluateAll((all) => all.map((a) => a.getAttribute("href")));
      expect(hrefs.toSorted()).toEqual([urlOf(1), urlOf(2)]);

      for (const number of [1, 2]) standing.set(number, { ...open, state: "merged", checks: [] });
      await page.reload();
      await runPage.status().filter({ hasText: "Merged" }).waitFor();
      expect(await marks()).toEqual([]);
    },
    JOURNEY_MS,
  );

  test(
    "a finished step is closed to its summary, line by line, and opens to its log, whose file opens",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: false,
        files: { "artifacts/design.md": DESIGN },
      });
      const question = "One table or two?";
      const asks = { agent: "claude", sessionId: "s-saved-cards", toolUseId: "t1" };
      const agent = { nodeType: "agent" };
      const questions = [{ question, header: "Tables", options: ["One", "Two"] }];
      const summary = "One card per saved payment.\nPassed: 44";
      const artifacts = [{ type: "design", path: "artifacts/design.md" }];
      const done = { ...agent, attempts: 1, summary, artifacts };
      await emitOn(app, run, "workflow.node.started", agent, "design");
      await emitOn(app, run, "agent.question.asked", { ...asks, questions });
      const answers = [{ question, answer: "One" }];
      await emitOn(app, run, "agent.question.answered", { ...asks, answers });
      await emitOn(app, run, "workflow.node.completed", done, "design");
      await emitOn(app, run, "workflow.completed", {});

      await runPage.open(app.origin, run.id, "#steps");
      const design = runPage.activityStep("design");
      await design.waitFor();
      await expectPage(design).toContainText("One card per saved payment.\nPassed: 44", {
        useInnerText: true,
      });
      await expectPage(design).toContainText("1 question", { useInnerText: true });
      await expectPage(design.getByText(question)).toBeHidden();

      await design.locator("summary").focus();
      await page.keyboard.press("Enter");
      await design.getByText(question).waitFor();
      await expectPage(design.getByText(summary).filter({ visible: true })).toHaveCount(1);
      await design.getByRole("button", { name: "design.md" }).click();
      await filePage.isOpen("design.md");
    },
    JOURNEY_MS,
  );

  test(
    "a live run opens on the step at work and grows as it happens, keeps the box a reader opened, and takes them back down on a press",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const steps = ["design", "implement", "pr"].map(
        (id) => `  - { id: ${id}, type: exec, runtime: sh, script: "true", input: {} }`,
      );
      const workflow = ["name: small", "version: 1", "nodes:", ...steps, ""].join("\n");
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: true,
        files: { "workflow.yaml": workflow },
      });
      const exec = { nodeType: "exec" };
      await emitOn(app, run, "workflow.node.started", exec, "design");
      const checks = { agent: "claude", sessionId: "s-saved-cards" };
      for (let i = 0; i < 30; i += 1) {
        const file = `artifacts/note-${i}.md`;
        await emitOn(app, run, "artifact.approval.requested", { path: file }, "design");
      }
      await emitOn(app, run, "workflow.node.completed", { ...exec, attempts: 1 }, "design");
      await emitOn(app, run, "workflow.node.started", exec, "implement");

      await page.setViewportSize({ width: 1280, height: 700 });
      await runPage.open(app.origin, run.id, "#activity");
      const design = runPage.activityStep("design");
      const implement = runPage.activityStep("implement");
      await implement.waitFor();
      await becomes(() => runPage.activityNames(), ["design", "implement", "pr"]);
      const isOpen = async (box: typeof design) => (await box.getAttribute("open")) !== null;
      expect([await isOpen(design), await isOpen(implement)]).toEqual([false, true]);
      await expectPage(runPage.toLatest()).toBeHidden();

      await design.locator("summary").click();
      await runPage.toLatest().waitFor();
      const scrollTop = () => page.locator("#activityPane").evaluate((pane) => pane.scrollTop);
      const before = await scrollTop();
      const limit = { ...checks, error: "rate_limit", message: "Back at 4:10" };
      await emitOn(app, run, "agent.limit.reached", limit);
      await implement.getByText("Back at 4:10").waitFor();
      expect([await scrollTop(), await isOpen(design)]).toEqual([before, true]);

      await runPage.toLatest().click();
      await runPage.toLatest().waitFor({ state: "hidden" });
      // the question's box over the tabs takes room from the list, which keeps to the live step
      const questions = [{ question: "One table or two?", options: ["One", "Two"] }];
      await emitOn(app, run, "agent.question.asked", { ...checks, questions });
      await runPage.now().waitFor();
      await implement.getByText("One table or two?").waitFor();
      await page.waitForTimeout(300);
      await expectPage(runPage.toLatest()).toBeHidden();
      await emitOn(app, run, "workflow.node.completed", { ...exec, attempts: 1 }, "implement");
      await emitOn(app, run, "workflow.node.started", exec, "pr");
      await runPage.activityStep("pr").waitFor();
      expect([await isOpen(design), await isOpen(implement)]).toEqual([true, false]);
      expect(await isOpen(runPage.activityStep("pr"))).toBe(true);
    },
    JOURNEY_MS,
  );

  const says = (line: number, value: string, called?: string) => ({
    ...{ id: `e${line}`, lineUuid: `u${line}`, subIndex: 0, agentId: "main", lineNumber: line },
    ...{ timestamp: new Date(Date.now() - 120_000).toISOString(), sourceSchemaVersion: 1 },
    ...{ msgType: called === undefined ? ("message" as const) : ("toolCall" as const) },
    ...{ role: "agent" as const, content: { type: "text", value } },
  });
  // What the agent's log holds as it says WORDS and then runs a command, described as DESCRIPTION.
  const logWork = async (
    app: TestApp,
    run: WorkflowRun,
    { line, words, command }: Readonly<{ line: number; words: string; command?: JsonValue }>,
  ): Promise<void> => {
    const sessionId = `s-${run.name}`;
    await app.sessions.linkLog({ id: sessionId, runId: run.id, agent: "claude" });
    const called = { ...says(line + 1, "", "Bash"), content: null };
    const call = { toolId: `t${line}`, entryId: called.id, toolName: "Bash" };
    const toolCalls =
      command === undefined ? [] : [{ ...call, toolInput: command, metadata: { type: "shell" } }];
    const entries = [says(line, words), ...(command === undefined ? [] : [called])];
    const none = { raw: [], toolResults: [], responses: [], subagents: [], log: {} };
    await app.sessions.save(sessionId, { ...none, entries, toolCalls }, `c${line}`);
  };
  const listSteps = (ids: readonly string[]): string => {
    const nodes = ids.map(
      (id) => `  - { id: ${id}, type: exec, runtime: sh, script: "true", input: {} }`,
    );
    return ["name: small", "version: 1", "nodes:", ...nodes, ""].join("\n");
  };

  test(
    "one Now line over two steps at work follows what the agent says and the command it describes, a folded one shows its latest progress until the run ends, the line goes with the run, and it moves no one who reads the steps to come",
    async () => {
      const app = await start();
      const later = Array.from({ length: 20 }, (_, at) => `later-${at}`);
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "workflow.yaml": listSteps(["design", "implement", "pr", ...later]) },
      });
      const exec = { nodeType: "exec" };
      await emitOn(app, run, "workflow.node.started", exec, "design");
      await emitOn(app, run, "workflow.node.started", exec, "implement");
      await runPage.open(app.origin, run.id, "#activity");
      const implement = runPage.activityStep("implement");
      await implement.waitFor();
      await expectPage(runPage.nowLine()).toBeHidden();

      const described = { command: "bun test", description: "Run all tests" };
      await logWork(app, run, { line: 1, words: "The **save** path is done.", command: described });
      await expectPage(runPage.nowLine()).toHaveCount(1);
      await expectPage(runPage.nowLine()).toHaveText(
        /^Now: The save path is done\.Running: Run all tests · 2m \d\ds$/,
      );
      await logWork(app, run, { line: 3, words: "Looking around", command: { command: "ls" } });
      await expectPage(runPage.nowLine()).toHaveText("Now: Looking around");

      await implement.locator("summary").click();
      const text = "Part 2 of 4 done: the save path";
      const links = [{ name: "CI", url: "https://ci.test/1" }];
      const files = ["artifacts/plan.md"];
      await emitOn(app, run, "workflow.node.progressed", { text, files, links }, "implement");
      await expectPage(implement.locator("summary")).toContainText(
        /Part 2 of 4 done: the save path \d+s ago/,
      );
      await implement.locator("summary").click();
      await implement.getByRole("button", { name: "plan.md" }).waitFor();
      await expectPage(implement.getByRole("link", { name: "CI" })).toHaveAttribute(
        "href",
        "https://ci.test/1",
      );

      await page.setViewportSize({ width: 1280, height: 600 });
      const pane = page.locator("#activityPane");
      const scrollDown = (node: HTMLElement | SVGElement) => {
        node.scrollTop = node.scrollHeight;
        return node.scrollTop;
      };
      const place = await pane.evaluate(scrollDown);
      expect(place).toBeGreaterThan(0);
      await logWork(app, run, { line: 5, words: "Reading the steps to come" });
      await expectPage(runPage.nowLine()).toHaveText("Now: Reading the steps to come");
      expect(await pane.evaluate(({ scrollTop }) => scrollTop)).toBe(place);

      await implement.locator("summary").click();
      await expectPage(implement.locator("summary")).toContainText("Part 2 of 4 done");
      await emitOn(app, run, "workflow.completed", {});
      await expectPage(runPage.nowLine()).toBeHidden();
      await expectPage(implement.locator("summary")).not.toContainText("Part 2 of 4 done");
    },
    JOURNEY_MS,
  );

  test(
    "green, red and the default colour say how each line and step went, amber only that a question is open, and a finished run whose session log is gone keeps every line",
    async () => {
      const app = await start();
      const loop = [
        ...["name: small", "version: 1", "nodes:", "  - id: review-loop", "    type: loop"],
        ...['    until: "{{ false }}"', "    maxIterations: 2", "    nodes:"],
        '      - { id: code-review, type: exec, runtime: sh, script: "true", input: {} }',
        '  - { id: commit, type: exec, runtime: sh, script: "true", input: {} }',
        "",
      ].join("\n");
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "workflow.yaml": loop },
      });
      const agent = { nodeType: "agent", parents: ["review-loop"] };
      await emitOn(app, run, "workflow.node.started", { nodeType: "loop" }, "review-loop");
      await emitOn(app, run, "workflow.node.started", agent, "code-review");
      // as runs of older versions have it
      await emitOn(
        app,
        run,
        "workflow.node.progressed",
        { text: "Reviewers started" },
        "code-review",
      );
      const questions = [{ question: "Keep the old route?", options: ["Keep", "Drop"] }];
      await askQuestion(app, run, { toolUseId: "t1", questions });
      await runPage.open(app.origin, run.id, "#activity");
      const review = runPage.activityStep("review-loop.code-review");
      const head = review.locator(".act-head");
      const mark = review.locator("summary .mark");
      await expectPage(head).toContainText(/Waiting for your answer · \d+s/);
      await expectPage(mark).toHaveAttribute("data-state", "needs");

      const colors = await page.evaluate(() => {
        const read = (name: string) => {
          const probe = document.createElement("i");
          probe.style.color = `var(${name})`;
          document.body.append(probe);
          const { color } = getComputedStyle(probe);
          probe.remove();
          return color;
        };
        return { good: read("--ok"), bad: read("--del"), plain: read("--fg") };
      });
      const colorOf = (within: Locator) => within.evaluate((node) => getComputedStyle(node).color);
      const answers = [{ question: "Keep the old route?", answer: "Keep" }];
      await answerQuestion(app, run, { toolUseId: "t1", answers });
      await expectPage(head).not.toContainText("Waiting for your");
      expect(await colorOf(mark)).toBe(colors.plain);

      const sentBack = { verdict: "CHANGES_REQUESTED" };
      const done = { ...agent, attempts: 1, output: sentBack, summary: "5 medium, 1 low" };
      await emitOn(app, run, "workflow.node.completed", done, "code-review");
      const error = { kind: "exit", message: "No remote." };
      const exec = { nodeType: "exec" };
      await emitOn(app, run, "workflow.node.started", exec, "commit");
      const failed = { ...exec, attempts: 1, error };
      await emitOn(app, run, "workflow.node.failed", failed, "commit");
      await emitOn(app, run, "workflow.failed", {});
      const commit = runPage.activityStep("commit");
      await expectPage(commit.locator(".act-head")).toContainText("did not pass");
      expect(await colorOf(commit.locator("summary .mark"))).toBe(colors.bad);
      expect(await colorOf(commit.locator(".act-said"))).toBe(colors.bad);
      expect(await colorOf(mark)).toBe(colors.good);
      await expectPage(review.locator(".act-said")).toHaveText("asked for changes");
      expect(await colorOf(review.locator(".act-said"))).toBe(colors.plain);
      await expectPage(runPage.nowLine()).toBeHidden();

      for (const box of [review, commit])
        if ((await box.getAttribute("open")) === null) await box.locator("summary").click();
      const dots = await page.locator("#activityList .act-line").evaluateAll((lines) =>
        lines.map((line) => {
          const sign = line.querySelector(".act-sign");
          if (sign === null) throw new Error("a line with no dot");
          const { width, height, backgroundColor } = getComputedStyle(sign, "::before");
          const size = getComputedStyle(line.querySelector(".act-words") ?? line).fontSize;
          return { text: line.textContent ?? "", dot: `${width} ${height}`, backgroundColor, size };
        }),
      );
      expect(new Set(dots.map(({ dot, size }) => `${dot} ${size}`)).size).toBe(1);
      const dotOf = (words: string) =>
        dots.find(({ text }) => text.includes(words))?.backgroundColor;
      expect([dotOf("Started"), dotOf("Reviewers started"), dotOf("Keep the old route?")]).toEqual([
        colors.good,
        colors.plain,
        colors.plain,
      ]);
      expect(dotOf("No remote.")).toBe(colors.bad);
    },
    JOURNEY_MS,
  );

  test(
    "on a phone, Activity opened from far down a long file shows the step at work, above the steps to come",
    async () => {
      const app = await start();
      const later = Array.from({ length: 20 }, (_, at) => `later-${at}`);
      const plan = Array.from({ length: 80 }, (_, at) => `## Part ${at}\n\nWords.\n`).join("\n");
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "workflow.yaml": listSteps(["implement", ...later]), "artifacts/plan.md": plan },
      });
      await emitOn(app, run, "workflow.node.started", { nodeType: "exec" }, "implement");
      await openPhone();
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Artifacts");
      await filePage.reads("Part 79");
      await runPage.scrollWindowTo(3000);
      await runPage.tapTab("Activity");
      await expectPage(runPage.activityStep("implement")).toBeInViewport();
    },
    JOURNEY_MS,
  );

  test(
    "of two steps that wait for approval side by side, approving one file leaves the other step amber, and so does the agent's answer to a comment on it",
    async () => {
      const app = await start();
      const steps = ["cards", "rules"].map(
        (id) => `      - { id: ${id}, type: exec, runtime: sh, script: "true", input: {} }`,
      );
      const both = ["nodes:", "  - id: both", "    type: parallel", "    nodes:", ...steps, ""];
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "workflow.yaml": ["name: small", "version: 1", ...both].join("\n") },
      });
      const inBoth = { nodeType: "agent", mode: "subagent", parents: ["both"] };
      await emitOn(app, run, "workflow.node.started", { nodeType: "parallel" }, "both");
      for (const id of ["cards", "rules"]) {
        await emitOn(app, run, "workflow.node.started", inBoth, id);
        const asked = { path: `artifacts/${id}.md`, parents: ["both"] };
        await emitOn(app, run, "artifact.approval.requested", asked, id);
      }
      await runPage.open(app.origin, run.id, "#activity");
      const headOf = (id: string) => runPage.activityStep(`both.${id}`).locator(".act-head");
      await expectPage(headOf("cards")).toContainText("Waiting for your approval");
      await expectPage(headOf("rules")).toContainText("Waiting for your approval");

      const said = { platform: "yok", audience: "agent" };
      const approved = { ...said, id: "c1", kind: "approve", text: "Approved" };
      const onCards = { ...approved, file: "artifacts/cards.md" };
      await emitOn(app, run, "artifact.comment.added", { comments: [onCards] });
      await expectPage(headOf("cards")).not.toContainText("Waiting for your approval");
      await expectPage(headOf("rules")).toContainText("Waiting for your approval");

      const asks = { ...said, id: "c2", kind: "global", text: "Add expiry" };
      const onRules = { ...asks, file: "artifacts/rules.md" };
      await emitOn(app, run, "artifact.comment.added", { comments: [onRules] });
      await expectPage(headOf("rules")).not.toContainText("Waiting for your approval");
      const answer = { id: "c2", text: "Added it.", by: "agent", file: "artifacts/rules.md" };
      await emitOn(app, run, "artifact.comment.replied", answer);
      await emitOn(app, run, "hooks.stop.called", {
        ...{ agent: "claude", sessionId: `s-${run.name}`, touchedRun: null, blockStreak: 0 },
        ...{ decision: "allow", reason: "background-task", nodeRunId: "n-cards" },
      });
      await expectPage(headOf("rules")).toContainText("Waiting for your approval");
    },
    JOURNEY_MS,
  );

  test(
    "a long comment shows its first lines as formatted text with its HTML off, and all of it on a press that a new line does not undo; on a phone Comments is a row over the menu that covers no step",
    async () => {
      const app = await start();
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd: await addTestProject(app, "shop"),
        live: true,
        files: { "workflow.yaml": listSteps(["design", "implement", "pr"]) },
      });
      const exec = { nodeType: "exec" };
      await emitOn(app, run, "workflow.node.started", exec, "implement");
      const long = Array.from({ length: 30 }, (_, at) => `- point ${at}`).join("\n");
      const text = `# Cards\n\nUse **one** table <img src=x>\n\n${long}`;
      const said = { id: "c1", kind: "global", text, platform: "yok", audience: "agent" };
      await emitOn(app, run, "artifact.comment.added", { comments: [said] });
      await runPage.open(app.origin, run.id, "#activity");
      const implement = runPage.activityStep("implement");
      await implement.locator("strong", { hasText: "one" }).waitFor();
      await expectPage(implement.locator("img")).toHaveCount(0);
      const sizeOf = (within: Locator) =>
        within.evaluate((node) => getComputedStyle(node).fontSize);
      expect(await sizeOf(implement.getByRole("heading", { name: "Cards" }))).toBe(
        await sizeOf(implement.locator(".act-words").first()),
      );
      const clip = implement.locator(".clip");
      const heightOf = async () => (await clip.boundingBox())?.height ?? 0;
      expect(await heightOf()).toBeLessThan(150);
      await implement.getByRole("button", { name: "Show more" }).click();
      expect(await heightOf()).toBeGreaterThan(400);
      // the new line draws the step again: read at once, as the page does to keep a reader at its end
      const drawn = page.evaluate(
        () =>
          new Promise<number | undefined>((done) => {
            const list = document.querySelector("#activityList");
            if (list === null) throw new Error("the page has no Activity list");
            new MutationObserver(() => {
              done(list.querySelector(".act-step[open]")?.getBoundingClientRect().height);
            }).observe(list, { childList: true });
          }),
      );
      await emitOn(app, run, "workflow.node.progressed", { text: "Part 1 of 2 done" }, "implement");
      await implement.getByText("Part 1 of 2 done", { exact: true }).waitFor();
      await expectPage(implement.getByRole("button", { name: "Show less" })).toBeVisible();
      expect((await implement.boundingBox())?.height).toBe(await drawn);
      expect(await heightOf()).toBeGreaterThan(400);

      await page.setViewportSize({ width: 390, height: 844 });
      const row = agentPanel.strip();
      await expectPage(row).toContainText("Comments");
      const menu = page.locator(".side-links");
      const edges = async () => {
        const [at, under] = [await row.boundingBox(), await menu.boundingBox()];
        if (at === null || under === null) throw new Error("the row or the menu is not shown");
        return { left: at.x, width: at.width, gap: Math.round(under.y - at.y - at.height), at };
      };
      expect(await edges()).toMatchObject({ left: 0, width: 390, gap: 0 });
      // a reader at the live step stays there, clear of that row
      const isClear = async () => {
        const [box, { at }] = [await implement.boundingBox(), await edges()];
        return box !== null && Math.round(box.y + box.height) <= at.y;
      };
      for (const part of [2, 3, 4]) {
        const words = `Part ${part} of 4 done`;
        await emitOn(app, run, "workflow.node.progressed", { text: words }, "implement");
        await implement.getByText(words, { exact: true }).waitFor();
      }
      await becomes(isClear, true);
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      const last = await page.locator("#activityList > li").last().boundingBox();
      const { at } = await edges();
      expect((last?.y ?? 0) + (last?.height ?? 0)).toBeLessThanOrEqual(at.y);
      await expectPage(runPage.toLatest()).toBeHidden();
      await row.click();
      await agentPanel.close().click();
      await expectPage(row).toBeFocused();
    },
    JOURNEY_MS,
  );

  test(
    "on a wide window a run's page never scrolls: its head is short, each tab scrolls in its own box, and the ask box stays in view",
    async () => {
      const app = await start();
      const cwd = await addTestProject(app, "shop");
      const run = await addTestRun(app, {
        name: "saved-cards",
        project: "shop",
        cwd,
        live: false,
        state: { status: "completed", completedAt: since },
        files: { "artifacts/design.md": `# Design\n\n${"A long paragraph.\n\n".repeat(200)}` },
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await runPage.open(app.origin, run.id);
      for (const tab of ["Overview", "Activity", "Artifacts", "Sessions"] as const) {
        await runPage.openTab(tab);
        const { scrolls, head, ask } = await runPage.layout();
        expect([tab, scrolls]).toEqual([tab, 0]);
        expect(head).toBeLessThanOrEqual(130);
        expect(ask).toBeLessThanOrEqual(900);
      }

      await runPage.openTab("Artifacts");
      await filePage.isOpen("design.md");
      await page.locator("#docHost").hover();
      await page.mouse.wheel(0, 600);
      await page.waitForFunction(() => (document.querySelector("#docPane")?.scrollTop ?? 0) > 0);
      expect((await runPage.layout()).head).toBeLessThanOrEqual(130);

      await page.setViewportSize({ width: 390, height: 844 });
      expect((await runPage.layout()).scrolls).toBeGreaterThan(0);
    },
    JOURNEY_MS,
  );

  test(
    "scrolling a run's page leaves its name, status and main button over the tabs, and the menu folds to icons on every page until it is opened again",
    async () => {
      const app = await start();
      const run = await addWaitingRun(app);
      await page.setViewportSize({ width: 1200, height: 500 });
      await runPage.open(app.origin, run.id, "#artifacts/plan.md");
      await filePage.isOpen("plan.md");
      await expectPage(runPage.mini()).toBeHidden();
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await runPage.mini().waitFor();
      await expectPage(runPage.mini()).toContainText("retry-bug");
      await expectPage(runPage.mini()).toContainText("Blocked: approve plan.md");
      await expectPage(runPage.mini().getByRole("button")).toHaveText("Review plan.md");
      const top = (selector: string) =>
        page.locator(selector).evaluate((node) => node.getBoundingClientRect().top);
      expect(await top("#mini")).toBe(0);

      const menuWidth = () => page.locator(".side").evaluate((menu) => menu.clientWidth);
      const open = await menuWidth();
      await page.getByRole("button", { name: "Collapse menu" }).click();
      expect(await menuWidth()).toBeLessThan(80);
      // only the menu's own words go: who wrote a comment stays
      await agentPanel.ask("Why small?");
      await expectPage(
        agentPanel.card("Why small?").getByText("You", { exact: true }),
      ).toBeVisible();
      await runsPage.open(app.origin);
      expect(await menuWidth()).toBeLessThan(80);
      await page.getByRole("button", { name: "Expand menu" }).click();
      expect(await menuWidth()).toBe(open);
    },
    JOURNEY_MS,
  );

  test(
    "a thread's answer comes open, and the keyboard closes and opens it",
    async () => {
      const app = await start();
      const run = await addWaitingRun(app);
      await runPage.open(app.origin, run.id, "#artifacts/plan.md");
      await filePage.isOpen("plan.md");
      await filePage.select("Start small");
      await filePage.comment("Why small?");
      const [asked] = await app.storage.comments.list(run.id);
      await app.storage.comments.reply(run.id, asked?.id ?? "", {
        status: "answered",
        text: "It ships sooner.",
      });
      const answer = agentPanel.card("Why small?").getByText("It ships sooner.");
      await answer.waitFor();
      await agentPanel.thread("Why small?").focus();
      await page.keyboard.press("Enter");
      await answer.waitFor({ state: "hidden" });
      await page.keyboard.press("Enter");
      await answer.waitFor();
    },
    JOURNEY_MS,
  );

  test(
    "on a phone the ways back from a failed run and the merge button are at least 44 pixels tall",
    async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const cwd = await addTestProject(app, "mail");
      const failed = await addTestRun(app, {
        name: "broke",
        project: "mail",
        cwd,
        live: false,
        files: { "workflow.yaml": FAILS },
      });
      await failInLoop(app, { id: failed.id, cwd, name: "broke" });
      const heights = (selector: string) =>
        page
          .locator(selector)
          .evaluateAll((all) => all.map((button) => button.getBoundingClientRect().height));
      await runPage.open(app.origin, failed.id);
      await page.locator("#retryBtn").waitFor();
      const back = await heights(".run-actions button:visible");
      expect(back.length).toBeGreaterThan(1);
      expect(Math.min(...back)).toBeGreaterThanOrEqual(44);

      const { run, api } = await addTwoRepoRun(app);
      writeTree(api.path, { "src/a.ts": "export const a = 2;\n" });
      git(api.path, "commit", "-qam", "Work");
      git(api.path, "push", "-q", "origin", "cards");
      github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.mergeButton().waitFor();
      const merge = await heights(".pr-merge button:visible");
      expect(merge.length).toBeGreaterThan(1);
      expect(Math.min(...merge)).toBeGreaterThanOrEqual(44);
    },
    JOURNEY_MS,
  );

  const API_URL = "https://github.com/o/checkout-api/pull/418";
  const WEB_URL = "https://github.com/o/checkout-web/pull/207";
  const LONG = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1};`);

  // A GitHub that holds pull requests, and keeps what is posted to one and which are merged.
  const fakeGitHub = () => {
    const posted: (readonly [string, string])[] = [];
    // the review threads on the code of checkout-api's pull request, and the words of each one yok starts
    const threads: PRDiscussion["threads"] = [];
    const started: string[] = [];
    const merged: (readonly [string, string])[] = [];
    const heads = new Map<string, string>();
    // what GitHub says of merging each one, ready when not given, how often it was asked, and its
    // answer to a merge it refuses
    const standing = new Map<string, PRStatus["merge"]>();
    const asked: string[] = [];
    const refusals = new Map<string, () => string>();
    // the ones with a merge queue, which a merge only joins
    const queues = new Set<string>();
    // the ones whose lint check failed
    const failing = new Set<string>();
    const checksOf = (url: string): readonly PRCheck[] => [
      { name: "lint", state: failing.has(url) ? "failed" : "passed", url: null, tookMs: 22_000 },
      { name: "tests", state: url === API_URL ? "passed" : "pending", url: null, tookMs: null },
    ];
    const discuss = (url: string): PRDiscussion => ({
      threads: url === API_URL ? threads : [],
      reviews: [],
      comments: posted
        .filter(([to]) => to === url)
        .map(
          ([, body], i): PRComment => ({
            id: `IC_${i + 1}`,
            author: "asha",
            trusted: true,
            byYok: false,
            body,
            url: `${url}#issuecomment-${i + 1}`,
            createdAt: since,
          }),
        ),
    });
    const view = (url: string) => ({
      repo: url === API_URL ? "o/checkout-api" : "o/checkout-web",
      number: Number(url.split("/").at(-1)),
      url,
      state: merged.some(([done]) => done === url) ? ("merged" as const) : ("open" as const),
      title: url === API_URL ? "Add the balance" : "Show the balance",
      body: "",
      branch: "cards",
      base: "main",
      head: heads.get(url) ?? "",
      draft: false,
      fromFork: false,
      author: "asha",
    });
    const host: IPullRequests = {
      ...fakePullRequests([]),
      view: async (url) => ({ ok: true, value: view(url) }),
      status: async (url) => {
        asked.push(url);
        const { state, draft } = view(url);
        const merge = standing.get(url) ?? "ready";
        return { ok: true, value: { state, draft, merge, checks: checksOf(url) } };
      },
      discussion: async (url) => ({ ok: true, value: discuss(url) }),
      checks: async (url) => ({ ok: true, value: checksOf(url) }),
      startThread: async (_url, { body }) => {
        started.push(body);
        return { ok: false, error: "no thread was to be started" };
      },
      post: async (url, body) => {
        posted.push([url, body]);
        const comment = discuss(url).comments.at(-1);
        return comment === undefined ? { ok: false, error: "lost" } : { ok: true, value: comment };
      },
      merge: async (url, method, head) => {
        const refuse = refusals.get(url);
        if (refuse !== undefined) return { ok: false, error: refuse() };
        if (head !== heads.get(url)) {
          return { ok: false, error: "gh pr failed: GraphQL: Head branch was modified." };
        }
        if (!queues.has(url)) merged.push([url, method]);
        return { ok: true, value: undefined };
      },
    };
    return {
      host,
      posted,
      threads,
      started,
      merged,
      heads,
      standing,
      asked,
      refusals,
      queues,
      failing,
    };
  };

  const TWO_FILES = { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" };

  // NAME's worktree on branch cards, checked out from its own origin, whose main holds FILES.
  const addWorktree = (name: string, files: Readonly<Record<string, string>> = TWO_FILES) => {
    const { clone } = gitOrigin(name, files, { "unrelated.md": "x\n" });
    const path = join(clone, ".worktrees", "cards");
    git(clone, "worktree", "add", "-q", "-b", "cards", path, "origin/main");
    return { path, git: { branch: "cards", baseBranch: "main", startSha: "main" } };
  };

  // A step of RUN ends having opened REPO's pull request.
  const openPullRequest = async (
    app: TestApp,
    { id, cwd, name }: WorkflowRun,
    [repo, url]: readonly [string, string],
  ): Promise<void> => {
    const node = { source: "workflow", nodeId: `pr-${repo}`, nodeRunId: `n-pr-${repo}` };
    const artifacts = [{ type: "pull-request", name: repo, url }];
    const done = { nodeType: "exec", attempts: 1, artifacts };
    for (const event of [
      { ...node, type: "workflow.node.started", payload: { nodeType: "exec" } },
      { ...node, type: "workflow.node.completed", payload: done },
    ]) {
      const added = await appendRunEvent(app.storage, { id, cwd, name: name ?? id }, event);
      if (!added.ok) throw new Error(added.error);
    }
  };

  // A live run on REPOSITORIES, each in its own worktree.
  const addRunOn = async (
    app: TestApp,
    repositories: State["workspace"]["repositories"],
    about: Pick<Parameters<typeof addTestRun>[1], "files" | "run"> = {},
  ): Promise<WorkflowRun> => {
    const cwd = await addTestProject(app, "shop");
    const path = runDirOf(cwd, "gift-cards");
    return addTestRun(app, {
      name: "gift-cards",
      project: "shop",
      cwd,
      live: true,
      ...about,
      state: { workspace: { type: "multi", path, repositories } },
    });
  };

  // A run on two repositories with nothing changed yet.
  const addTwoRepoRun = async (
    app: TestApp,
    files: Readonly<Record<string, string>> = {},
    workflow = "task",
  ) => {
    const [api, web] = [addWorktree("checkout-api"), addWorktree("checkout-web")];
    const repositories = { "checkout-api": api, "checkout-web": web };
    const run = await addRunOn(app, repositories, { files, run: { workflow } });
    return { run, api, web };
  };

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
  const slowly = (ms: number) => async (route: Route) => {
    await Bun.sleep(ms);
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
      writeTree(api.path, { "src/a.ts": `${LONG.join("\n")}\n` });
      const pull = /\/pull-requests\/checkout-api$/;
      const answered = Promise.withResolvers<void>();
      await page.route(pull, async (route) => {
        await answered.promise;
        await route.continue();
      });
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
      await comesTo(() => codeTab.rowBelowTop(codeTab.code("src/a.ts"), 30), place);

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
      await page.route("**/pull-requests/checkout-api/merge", async (route) => {
        await answered.promise;
        await route.continue();
      });
      await runPage.open(app.origin, run.id, "#code/checkout-api");
      await codeTab.mergeButton().click();
      await codeTab.confirmButton().and(page.locator(":enabled")).click();
      await codeTab.show("checkout-web");
      await expectPage(codeTab.mergeButton()).toContainText("#207");

      const read = page.waitForResponse("**/pull-requests/checkout-api/status");
      answered.resolve();
      await read;
      await page.waitForTimeout(300);
      await expectPage(codeTab.mergeButton()).toContainText("#207");
      await expectPage(codeTab.refusal()).toHaveText("");
    },
    JOURNEY_MS,
  );

  test(
    "the Code tab is drawn on the file its address names though the run moves on while its changes are first read",
    async () => {
      const { app, run } = await openTwoPullRequests();
      await page.route("**/changes", slowly(1500));
      const asked = page.waitForRequest("**/changes");
      await runPage.open(app.origin, run.id, "#code/checkout-web/files/src/b.ts");
      await asked;
      await emitOn(app, run, "workflow.node.started", { nodeType: "exec" }, "design");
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
      await page.route("**/pull-requests/checkout-web", slowly(1000));
      await page.route("**/pull-requests/checkout-web/threads*", slowly(2000));
      await codeTab.refresh();
      await codeTab.mergeButton().waitFor({ state: "detached" });
      await runPage.openTab("Overview");
      await runPage.back();
      await codeTab.mergeButton().waitFor();
      const threads = page.waitForResponse("**/pull-requests/checkout-web/threads*");
      await codeTab.openDescription();
      await threads;
      await page.waitForTimeout(300);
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
        if (lists > 1) {
          writeTree(web.path, { "src/c.ts": `// ${lists}\n` });
          await Bun.sleep(1500);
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

    test.each([conflicts, "review", "changes-requested", "behind", "blocked"] as const)(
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
        await page.waitForTimeout(300);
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
        await becomes(() => asks.length >= 2, true);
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
        await page.waitForTimeout(5_000);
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
        await page.waitForTimeout(500);
        expect(asks).toBe(2);

        await page.keyboard.press("Escape");
        lost.resolve();
        await page.waitForTimeout(300);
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
        await page.waitForTimeout(300);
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
        await runs;
        await page.waitForTimeout(300);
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
        "src/a.ts": `${LONG.join("\n")}\n`,
        "src/b.ts": `${LONG.join("\n")}\n`,
      });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.line("src/a.ts", "line120 = 120").waitFor();
      await codeTab.pressFile("src/a.ts");
      await codeTab.wheel(600);
      await page.waitForTimeout(1000);
      await becomes(async () => (await codeTab.firstLineBelowTop("src/a.ts")) < -300, true);
    },
    JOURNEY_MS,
  );

  // a grey picture one pixel high
  const pngOf = (width: number): Uint8Array => {
    const chunk = (type: string, data: Uint8Array): Uint8Array => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const edges = Buffer.alloc(8);
      edges.writeUInt32BE(data.length, 0);
      edges.writeUInt32BE(crc32(body), 4);
      return Buffer.concat([edges.subarray(0, 4), body, edges.subarray(4)]);
    };
    const size = Buffer.alloc(13);
    size.writeUInt32BE(width, 0);
    size.writeUInt32BE(1, 4);
    size.writeUInt8(8, 8);
    return Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      chunk("IHDR", size),
      chunk("IDAT", deflateSync(new Uint8Array(width + 1))),
      chunk("IEND", new Uint8Array()),
    ]);
  };

  test(
    "a person sees the pictures, documents and data a run made as they look, turns each to its lines and back, downloads what has no picture, and all of it follows the agent's next edit",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      const font = new Uint8Array([0, 1, 0, 0, 255]);
      writeTree(api.path, { "docs/old.png": pngOf(9), "docs/plan.md": "# Plan\n" });
      git(api.path, "add", "docs");
      git(api.path, "commit", "-qm", "Before the run");
      git(api.path, "push", "-q", "origin", "cards:main");
      git(api.path, "mv", "docs/plan.md", "docs/moved.md");
      symlinkSync("shot.png", join(api.path, "docs/link.png"));
      const wideRow = `|${"a_long_word_that_stays_whole|".repeat(12)}\n`;
      // half a second of silence
      const sound = Buffer.alloc(44 + 4000);
      sound.write("RIFF\x24\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0", "latin1");
      sound.writeUInt32LE(36 + 4000, 4);
      sound.writeUInt32LE(8000, 24);
      sound.writeUInt32LE(8000, 28);
      sound.writeUInt16LE(1, 32);
      sound.writeUInt16LE(8, 34);
      sound.write("data", 36);
      sound.writeUInt32LE(4000, 40);
      writeTree(api.path, {
        "docs/shot.png": pngOf(2),
        "docs/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>\n',
        "docs/notes.md": `---\nowner: cards\n---\n\n# Gift cards\n\n[![The card](./shot.png)](./shot.png)\n\n![Not here](./none.png)\n\n![Odd](%ff.png)\n\n![Before the run](./old.png)\n\n<img src="./shot.png" width="300"> <img src="//a.example/b.png" alt="Elsewhere">\n\n<details><summary>More</summary>\n\nHidden words\n\n</details>\n\n${wideRow}|${"-|".repeat(12)}\n${wideRow}`,
        "data/cards.json":
          '{"cards":[{"code":"A-1","balance":20}],"empty":{},"id":1234567890123456789}\n',
        "data/broken.json": "{ oops\n",
        "docs/empty.md": "",
        "data/credentials.json": '{"key":1}\n',
        "media/card.p12": font,
        "media/clip.mp4": new Uint8Array([0, 0, 0, 1, 255]),
        "media/card.woff2": font,
        "media/card.pdf": "%PDF-1.4\n",
        "media/ring.wav": sound,
        "media/kept.png":
          "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a\nsize 12345\n",
      });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");

      await codeTab.openFile("docs/shot.png");
      await becomes(() => codeTab.pictureWidths("docs/shot.png"), [2]);
      await expectPage(codeTab.view("docs/shot.png", "Raw")).toHaveCount(0);
      await codeTab.openFile("docs/logo.svg");
      await becomes(() => codeTab.pictureWidths("docs/logo.svg"), [7]);
      await codeTab.view("docs/logo.svg", "Raw").click();
      await codeTab.line("docs/logo.svg", "<svg").waitFor();

      await codeTab.openFile("docs/notes.md");
      await codeTab.line("docs/notes.md", "# Gift cards").waitFor();
      const notes = codeTab.preview("docs/notes.md");
      await page.route(/file\?.*notes\.md/, (route) => route.abort(), { times: 1 });
      await codeTab.view("docs/notes.md", "Preview").press("Enter");
      await expectPage(notes).toContainText("could not be read");
      await page.route(/old\.png/, (route) => route.abort(), { times: 1 });
      await codeTab.view("docs/notes.md", "Preview").press("Enter");
      await expectPage(notes).toContainText("Before the run");
      await codeTab.view("docs/notes.md", "Preview").press("Enter");
      await notes.getByRole("heading", { name: "Gift cards" }).waitFor();
      // the header is drawn anew under a person who works by keyboard
      await expectPage(codeTab.view("docs/notes.md", "Preview")).toBeFocused();
      await becomes(() => codeTab.pictureWidths("docs/notes.md"), [2, 9, 2]);
      await expectPage(notes).toContainText("Elsewhere");
      await expectPage(notes).toContainText("Not here");
      await expectPage(notes.locator("pre")).toHaveText("owner: cards\n");
      const scrolled = await notes.locator("table").evaluate((table) => {
        table.scrollLeft = 50;
        return table.scrollLeft;
      });
      expect(scrolled).toBe(50);
      await expectPage(codeTab.code("docs/notes.md").locator("[data-line]")).toHaveCount(0);

      await notes.getByText("More", { exact: true }).click();
      await expectPage(notes.getByText("Hidden words")).toBeVisible();

      await codeTab.openFile("docs/empty.md");
      await expectPage(codeTab.preview("docs/empty.md")).toContainText("This file is empty.");
      // a document the run only moved has no lines to open on, and a link is no picture
      await codeTab.openFile("docs/moved.md");
      await codeTab.preview("docs/moved.md").getByRole("heading", { name: "Plan" }).waitFor();
      await codeTab.openFile("docs/link.png");
      await codeTab.line("docs/link.png", "shot.png").waitFor();

      await codeTab.openFile("data/cards.json");
      await codeTab.view("data/cards.json", "Preview").click();
      const cards = codeTab.preview("data/cards.json");
      await expectPage(cards).toContainText("empty: {}");
      await expectPage(cards).toContainText("id: 1234567890123456789");
      await expectPage(cards.getByText("balance")).toHaveCount(0);
      await cards.getByText("0: ").click();
      await expectPage(cards).toContainText('code: "A-1"');
      await expectPage(cards).toContainText("balance: 20");

      await codeTab.openFile("data/broken.json");
      await codeTab.view("data/broken.json", "Preview").click();
      await expectPage(codeTab.preview("data/broken.json")).toContainText("is not valid JSON");

      // a file that may hold secrets is not opened, nor offered
      await codeTab.openFile("data/credentials.json");
      await codeTab.view("data/credentials.json", "Preview").click();
      await expectPage(codeTab.preview("data/credentials.json")).toContainText("may hold secrets");
      await codeTab.openFile("media/card.p12");
      await expectPage(codeTab.preview("media/card.p12")).toContainText("may hold secrets");

      await codeTab.openFile("media/clip.mp4");
      const clip = codeTab.preview("media/clip.mp4");
      await expectPage(clip).toContainText("could not show");
      await clip.getByRole("link", { name: "Download" }).waitFor();
      await codeTab.openFile("media/card.pdf");
      await expectPage(codeTab.preview("media/card.pdf").locator("iframe")).toBeVisible();
      await codeTab.openFile("media/ring.wav");
      const sounds = codeTab.preview("media/ring.wav").locator("audio");
      await expectPage(sounds).toHaveJSProperty("duration", 0.5);
      await codeTab.openFile("media/kept.png");
      await expectPage(codeTab.preview("media/kept.png")).toContainText("kept in Git LFS");
      await codeTab.openFile("media/card.woff2");
      const download = page.waitForEvent("download");
      const link = codeTab.preview("media/card.woff2").getByRole("link", { name: "Download" });
      await link.click();
      const saved = await (await download).path();
      expect(new Uint8Array(readFileSync(saved))).toEqual(font);

      writeTree(api.path, {
        "docs/shot.png": pngOf(3),
        "docs/none.png": pngOf(4),
        "data/cards.json": '{"cards":[{"code":"A-1","balance":35}]}\n',
        "docs/moved.md": "# Plan\n\nStep two\n",
      });
      await becomes(() => codeTab.pictureWidths("docs/shot.png"), [3]);
      await becomes(() => codeTab.pictureWidths("docs/notes.md"), [3, 4, 9, 3]);
      // what a person opened stays open
      await expectPage(cards.getByText("balance: 35")).toBeVisible();
      await expectPage(notes.getByText("Hidden words")).toBeVisible();
      await codeTab.openFile("docs/moved.md");
      await codeTab.line("docs/moved.md", "Step two").waitFor();
      await codeTab.view("data/cards.json", "Raw").click();
      await codeTab.line("data/cards.json", '"balance":35').waitFor();
      await expectPage(cards).toBeHidden();
    },
    JOURNEY_MS,
  );

  test(
    "a long list in a JSON file comes a part at a time, its file's header stays over it, and a press on Raw there shows the lines from the first",
    async () => {
      const app = await start();
      const { run, api } = await addTwoRepoRun(app);
      const codes = Array.from({ length: 450 }, (_, i) => `card-${i}`);
      writeTree(api.path, { "codes.json": `${JSON.stringify({ codes }, null, 2)}\n` });
      // in the second one the page is what scrolls
      for (const size of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(size);
        await runPage.open(app.origin, run.id);
        await runPage.openTab("Code");
        await codeTab.openFile("codes.json");
        await codeTab.view("codes.json", "Preview").click();
        const list = codeTab.preview("codes.json");
        await list.getByText("codes: ").click();
        await list.getByRole("button", { name: "Show more (250 left)" }).click();
        await list.getByRole("button", { name: "Show more (50 left)" }).click();
        await list.getByText("card-449").scrollIntoViewIfNeeded();
        // a scroll draws the header anew, and the button measured may be the one just taken out
        const isUnderTabs = async () => {
          const raw = await codeTab.view("codes.json", "Raw").boundingBox();
          const tabs = await page.locator("#runBar").boundingBox();
          if (raw === null || tabs === null) return false;
          return raw.y > tabs.y + tabs.height && raw.y < size.height / 2;
        };
        await becomes(isUnderTabs, true);
        await codeTab.view("codes.json", "Raw").click();
        await expectPage(codeTab.line("codes.json", '"codes"')).toBeInViewport();
      }
    },
    JOURNEY_MS,
  );

  test(
    "a pull request shows a changed picture before and after, a removed one as it was, and a document that folds away with its file and turns to its lines for a comment on one",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const { run, api } = await addTwoRepoRun(app);
      const commit = (...args: readonly string[]) => {
        git(api.path, "add", "-A");
        git(api.path, "commit", "-qm", "Work");
        git(api.path, "push", "-q", "origin", ...args);
      };
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>\n';
      writeTree(api.path, {
        "a.png": pngOf(2),
        "gone.png": pngOf(5),
        "notes.md": "# One\n",
        "same.png": pngOf(6),
      });
      commit("cards:main");
      writeTree(api.path, {
        "a.png": pngOf(3),
        "gone.png": null,
        "notes.md": "# Two\n\n![Same](same.png)\n",
        "logo.svg": svg,
        "last.md": "# Last\n",
      });
      commit("cards");
      const head = git(api.path, "rev-parse", "HEAD");
      github.heads.set(API_URL, head);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      const ask = async (path: string, snippet: string, text: string) => {
        const line = { side: "new", startLine: 1, endLine: 1, commit: head, snippet } as const;
        const anchor = { repo: "checkout-api", path, ...line };
        const artifacts = await app.storage.artifacts.list(run.id);
        const artifactId = artifacts.find(({ url }) => url === API_URL)?.id ?? null;
        const question = { artifactId, audience: "agent", kind: "comment", text, anchor } as const;
        await app.storage.comments.add(run.id, [question], { runState: "running" });
      };
      await ask("logo.svg", svg.trim(), "Why so small?");

      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");
      await codeTab.show("checkout-api");
      await codeTab.openCode();
      await codeTab.openFile("a.png");
      await becomes(() => codeTab.pictureWidths("a.png"), [2, 3]);
      // a picture with a comment on its lines opens on them, until the person picks the other
      await codeTab.openFile("logo.svg");
      await codeTab.line("logo.svg", "<svg").waitFor();
      await codeTab.view("logo.svg", "Preview").click();
      await becomes(() => codeTab.pictureWidths("logo.svg"), [7]);
      await expectPage(codeTab.preview("a.png").locator("figcaption")).toHaveText([
        "Before",
        "After",
      ]);
      await codeTab.openFile("gone.png");
      await becomes(() => codeTab.pictureWidths("gone.png"), [5]);

      await codeTab.openFile("notes.md");
      await codeTab.fileTab("notes.md", "Whole file").click();
      await codeTab.view("notes.md", "Preview").click();
      const notes = codeTab.preview("notes.md");
      // these two pick which lines show, and a preview shows none
      await expectPage(codeTab.tabs(codeTab.code("notes.md"))).toHaveCount(0);
      await notes.getByRole("heading", { name: "Two" }).waitFor();
      await becomes(() => codeTab.pictureWidths("notes.md"), [6]);
      await codeTab
        .code("notes.md")
        .getByRole("button", { name: /^Collapse/ })
        .click();
      await expectPage(notes).toBeHidden();
      await codeTab
        .code("notes.md")
        .getByRole("button", { name: /^Expand/ })
        .click();
      await expectPage(notes).toBeVisible();

      await ask("notes.md", "# Two", "Why two?");
      await agentPanel.place("Why two?").click();
      await codeTab.line("notes.md", "# Two").waitFor();
      await expectPage(notes).toBeHidden();
      await expectPage(codeTab.fileTab("notes.md", "Whole file")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expectPage(codeTab.view("logo.svg", "Preview")).toHaveAttribute("aria-pressed", "true");

      const last = codeTab.preview("last.md");
      await codeTab.openFile("last.md");
      await page.route(/file\?.*last\.md/, (route) => route.fulfill({ status: 404 }), { times: 1 });
      await codeTab.view("last.md", "Preview").click();
      await expectPage(last).toContainText("press Refresh");

      // Refresh draws the code anew, and each file shows as the person left it
      const drawn = await codeTab.code("logo.svg").elementHandle();
      writeTree(api.path, { "last.md": "# Newest\n" });
      commit("cards");
      github.heads.set(API_URL, git(api.path, "rev-parse", "HEAD"));
      await last.getByRole("heading", { name: "Newest" }).waitFor();
      await codeTab.refresh();
      await becomes(async () => drawn?.evaluate((box) => box.isConnected), false);
      await last.getByRole("heading", { name: "Newest" }).waitFor();
      await codeTab.openFile("logo.svg");
      await becomes(() => codeTab.pictureWidths("logo.svg"), [7]);
      await codeTab.openFile("notes.md");
      await codeTab.line("notes.md", "# Two").waitFor();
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
        "src/a.ts": `${LONG.join("\n")}\n`,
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

  const numbered = (word: string, count: number): readonly string[] =>
    Array.from({ length: count }, (_, i) => `export const ${word}${i + 1} = ${i + 1};`);
  const asText = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

  const pushAll = (
    github: ReturnType<typeof fakeGitHub>,
    { path }: Readonly<{ path: string }>,
    url: string,
  ): void => {
    const head = commitAll(path, "Work");
    git(path, "push", "-q", "origin", "cards");
    github.heads.set(url, head);
  };

  // Holds back every answer with the text of a whole file until the function it returns is called.
  const FILE_READ = /\/code\/[^/]+\/file\?/;
  const holdFileReads = async (): Promise<() => void> => {
    const held = Promise.withResolvers<void>();
    await page.route(FILE_READ, async (route) => {
      await held.promise;
      await route.continue();
    });
    return held.resolve;
  };

  test(
    "SC22: a reviewer follows a run from its first edit to its pull request: more lines around a change, whole files, a file with no changes and a question on it, then what is not pushed",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const [cart, total, rates] = [
        numbered("cart", 200),
        numbered("total", 200),
        numbered("rate", 400),
      ];
      const api = addWorktree("checkout-api", {
        "src/cart.ts": asText(cart),
        "src/total.ts": asText(total),
        "src/rates.ts": asText(rates),
        ".env": "TOKEN=x\n",
      });
      const run = await addRunOn(app, { "checkout-api": api });
      const editedCart = cart
        .with(59, "export const cart60 = 6000;")
        .toSpliced(150, 0, "export const added = 1;");
      const editedTotal = total
        .with(39, "export const total40 = 4000;")
        .with(119, "export const total120 = 1;");
      writeTree(api.path, {
        "src/cart.ts": asText(editedCart),
        "src/total.ts": asText(editedTotal),
        "src/zones.ts": asText(numbered("zone", 60)),
        ".env": "TOKEN=y\n",
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await runPage.open(app.origin, run.id);
      await runPage.openTab("Code");

      await codeTab.openFile("src/cart.ts");
      const cartCode = codeTab.code("src/cart.ts");
      await expectPage(codeTab.row(cartCode, 63)).toHaveCount(1);
      await expectPage(codeTab.row(cartCode, 64)).toHaveCount(0);
      const lastCartBar = async () => (await codeTab.bars("src/cart.ts")).at(-1);
      expect(await lastCartBar()).toBe("47 unchanged lines");
      const [down, up] = await codeTab.arrowBoxes("src/cart.ts", 1);
      expect([down?.top, down?.isFull, up?.top, up?.isFull]).toEqual([0, true, 0, true]);
      expect(up?.left).toBe(down?.right ?? 0);
      await codeTab.arrow("src/cart.ts", "below").first().click();
      await expectPage(codeTab.row(cartCode, 83)).toHaveCount(1);
      expect(await lastCartBar()).toBe("47 unchanged lines");
      await expectPage(codeTab.row(cartCode, 83)).toHaveText("export const cart83 = 83;");
      await expectPage(codeTab.number(cartCode, 83)).toHaveAttribute("data-old", "83");
      await expectPage(codeTab.row(cartCode, 84)).toHaveCount(0);
      await codeTab.arrow("src/cart.ts", "below").last().press("Enter");
      await expectPage(codeTab.row(cartCode, 174)).toHaveText("export const cart173 = 173;");
      await expectPage(codeTab.number(cartCode, 174)).toHaveAttribute("data-old", "173");
      await expectPage(codeTab.row(cartCode, 175)).toHaveCount(0);

      await codeTab.openFile("src/total.ts");
      const totalCode = codeTab.code("src/total.ts");
      const release = await holdFileReads();
      const late = "export const late = 1;";
      writeTree(api.path, { "src/total.ts": asText(editedTotal.toSpliced(19, 0, late)) });
      await codeTab.fileTab("src/total.ts", "Whole file").click();
      await expectPage(codeTab.fileTab("src/total.ts", "Reading…")).toBeVisible();
      release();
      await expectPage(codeTab.fileTab("src/total.ts", "Whole file")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expectPage(codeTab.row(totalCode, 20)).toHaveText(late);
      await expectPage(codeTab.row(totalCode, 20)).toHaveAttribute(
        "data-line-type",
        "change-addition",
      );
      await expectPage(codeTab.row(totalCode, 10)).toHaveCount(1);
      await codeTab.fileTab("src/total.ts", "Changes").click();
      await expectPage(codeTab.row(totalCode, 10)).toHaveCount(0);

      await codeTab.openFile(".env");
      await codeTab.fileTab(".env", "Whole file").click();
      await expectPage(notices.notice("No more of .env to show")).toContainText(
        "yok does not open a file that may hold secrets.",
      );
      await expectPage(codeTab.fileTab(".env", "Changes")).toHaveAttribute("aria-selected", "true");
      await codeTab.openFile("src/zones.ts");
      const zones = codeTab.code("src/zones.ts");
      await expectPage(codeTab.row(zones, 1)).toHaveCount(1);
      await expectPage(codeTab.tabs(zones)).toHaveCount(0);

      await codeTab.scrollTo(300);
      const inZones = await codeTab.rowBelowTop(zones, 20);
      await codeTab.filter("All files").click();
      await codeTab.folder("src/").click();
      await codeTab.openFile("src/rates.ts");
      await expectPage(codeTab.openedHeader()).toHaveText(/src\/rates\.ts\s*400 lines/);
      await expectPage(codeTab.tabs(codeTab.opened())).toHaveCount(0);
      await expectPage(codeTab.row(codeTab.opened(), 1)).toHaveText("export const rate1 = 1;");
      await codeTab.filter("Changed").click();
      await standsAt("Code checkout-api code");
      await comesTo(() => codeTab.rowBelowTop(zones, 20), inZones);
      await codeTab.rests();
      await codeTab.filter("All files").click();
      await codeTab.openFile("src/rates.ts");
      await runPage.reload();
      await standsAt("Code checkout-api code src/rates.ts");
      await expectPage(codeTab.row(codeTab.opened(), 1)).toBeVisible();
      await runPage.back();
      await standsAt("Code checkout-api code");
      await expectPage(codeTab.opened()).toHaveCount(0);
      await comesTo(() => codeTab.rowBelowTop(zones, 20), inZones);

      await codeTab.rests();
      await codeTab.filter("All files").click();
      await codeTab.openFile("src/rates.ts");
      await codeTab.askAbout(codeTab.opened(), 6, "Why six?");
      await expectPage(codeTab.opened().locator(".code-mark")).toHaveCount(1);
      writeTree(api.path, {
        "src/rates.ts": asText(rates.toSpliced(3, 0, "export const above = 1;")),
      });
      await expectPage(codeTab.opened()).toHaveCount(0);
      await standsAt("Code checkout-api code src/rates.ts");
      await expectPage(codeTab.marksAt("src/rates.ts", 7)).toHaveCount(1);
      await expectPage(codeTab.marksAt("src/rates.ts", 6)).toHaveCount(0);
      await expectPage(codeTab.parts()).toHaveText(["Code 5 files", "Commits 0"]);

      pushAll(github, api, API_URL);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      await codeTab.mergeButton().waitFor();
      await expectPage(codeTab.self()).toHaveAttribute("data-tab", "code");
      await expectPage(codeTab.parts()).toHaveText(["Description", "Code 5 files", "Commits 1"]);
      await codeTab.openFile("src/rates.ts");
      await expectPage(codeTab.marksAt("src/rates.ts", 7)).toHaveCount(1);
      await expectPage(codeTab.pushLine()).toHaveText("");
      await expectPage(codeTab.pushMarks()).toHaveCount(0);

      writeTree(api.path, {
        "src/cart.ts": asText(editedCart.with(61, "export const cart62 = 6200;")),
        "src/extra.ts": "export const extra = 1;\n",
        "src/zones.ts": null,
        "src/total.ts": asText(total),
      });
      await expectPage(codeTab.pushLine()).toHaveText(
        "4 files here are not pushed to pull request #418.",
      );
      await codeTab.filter("Changed").click();
      for (const path of ["src/cart.ts", "src/extra.ts", "src/total.ts"]) {
        await expectPage(codeTab.pushDot(path)).toHaveCount(1);
      }
      await expectPage(codeTab.pushDot("src/rates.ts")).toHaveCount(0);
      await expectPage(codeTab.filter("Changed")).toHaveText("Changed 6");
      await expectPage(codeTab.parts()).toHaveText(["Description", "Code 6 files", "Commits 1"]);
      await codeTab.openFile("src/total.ts");
      await expectPage(codeTab.openedHeader()).toContainText("not pushed");
      await expectPage(codeTab.tabs(codeTab.opened())).toHaveCount(0);
      await codeTab.mergeButton().click();
      await expectPage(codeTab.confirmBox()).toContainText(
        "4 files have changes that are not pushed. Those changes will not be merged.",
      );
      await codeTab.confirmBox().getByRole("button", { name: "Cancel" }).click();
      await expectPage(codeTab.confirmBox()).toHaveCount(0);

      expect(github.merged).toEqual([]);

      // the first read of GitHub after the push fails, and the merge still goes out at the new head
      const reads = /\/pull-requests\/checkout-api$/;
      await page.route(reads, (route) => route.abort(), { times: 1 });
      const readAgain = page.waitForResponse(reads);
      pushAll(github, api, API_URL);
      await expectPage(codeTab.pushLine()).toHaveText("");
      await expectPage(codeTab.pushMarks()).toHaveCount(0);
      await (await readAgain).finished();
      await codeTab.rests();
      await codeTab.merge();
      await codeTab.card("checkout-api").filter({ hasText: "Merged" }).waitFor();
      expect(github.merged).toEqual([[API_URL, "squash"]]);
    },
    3 * JOURNEY_MS,
  );

  const CART_NAMES = [
    "add",
    "apply",
    "clear",
    "count",
    "find",
    "list",
    "remove",
    "save",
    "total",
  ] as const;

  test(
    "SC23: a reviewer finds code by its file's name, its words and a pattern, asks the agent where GitHub lacks the line, sees a teammate's comment follow its line, and hears of a teammate's push",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const [add, total] = [numbered("add", 40), numbered("total", 200)];
      const api = addWorktree("checkout-api", {
        ...Object.fromEntries(
          CART_NAMES.map((name) => [`src/cart/${name}.ts`, `export const ${name} = 1;\n`]),
        ),
        "src/cart/add.ts": asText(add),
        "src/cart/total.ts": asText(total),
        "src/rates.ts": asText(numbered("rate", 400)),
        "docs/cart.md": "# Orders\n",
        "notes.md": "RATE251 is the old name.\n",
      });
      const run = await addRunOn(app, { "checkout-api": api });
      const pushedAdd = add.with(9, "export const add10 = 1000;");
      const pushedTotal = total.with(59, "export const total60 = 6000;");
      writeTree(api.path, {
        "src/cart/add.ts": asText(pushedAdd),
        "src/cart/total.ts": asText(pushedTotal),
      });
      pushAll(github, api, API_URL);
      github.threads.push({
        id: "PRRT_1",
        path: "src/cart/total.ts",
        line: 60,
        startLine: null,
        originalLine: 60,
        side: "new",
        onFile: false,
        originalCommit: github.heads.get(API_URL) ?? "",
        diffHunk: "@@ -60 +60 @@\n-export const total60 = 60;\n+export const total60 = 6000;",
        outdated: false,
        resolved: false,
        comments: [
          {
            id: "11",
            author: "dev",
            trusted: true,
            byYok: false,
            body: "Why 6000?",
            url: `${API_URL}#discussion_r11`,
            createdAt: since,
          },
        ],
      });
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      await page.setViewportSize({ width: 1440, height: 900 });
      await runPage.open(app.origin, run.id, "#code/checkout-api/files");
      await codeTab.mergeButton().waitFor();

      await codeTab.searchBox().fill("cart");
      await expectPage(codeTab.foundNames()).toHaveCount(6);
      await expectPage(codeTab.foundNames().first().locator(".found-path")).toHaveText(
        "src/cart/add.ts",
      );
      await codeTab.moreNames().click();
      await expectPage(codeTab.foundNames()).toHaveCount(10);
      await codeTab.searchBox().fill("rate250 =");
      await codeTab.foundLine("src/rates.ts:250").click();
      await expectPage(codeTab.openedHeader()).toContainText("src/rates.ts");
      await expectPage(codeTab.row(codeTab.opened(), 250)).toBeInViewport();
      await expectPage(codeTab.row(codeTab.opened(), 250)).toHaveAttribute("data-found");
      await becomes(() => codeTab.markedWords(), ["rate250 ="]);

      await codeTab.searchBox().fill("rate25[0-2]");
      await expectPage(codeTab.nothingFound()).toHaveText("No line of code matches.");
      await codeTab.searchSwitch("Regular expression").click();
      await expectPage(codeTab.foundLines()).toHaveCount(4);
      await codeTab.searchSwitch("Match case").click();
      await expectPage(codeTab.foundLines()).toHaveCount(3);
      await expectPage(codeTab.foundLine("notes.md")).toHaveCount(0);

      await codeTab.searchBox().fill("total150 =");
      await codeTab.foundLine("src/cart/total.ts:150").click();
      const totalCode = codeTab.code("src/cart/total.ts");
      await expectPage(codeTab.fileTab("src/cart/total.ts", "Whole file")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expectPage(codeTab.row(totalCode, 150)).toBeInViewport();
      const readAgain = page.waitForResponse(/\/pull-requests\/checkout-api$/);
      await codeTab.refresh();
      await readAgain;
      await codeTab.mergeButton().waitFor();
      await expectPage(codeTab.searchBox()).toHaveValue("total150 =");
      await expectPage(codeTab.foundLines()).toHaveCount(1);
      await codeTab.clearSearch().click();
      await expectPage(codeTab.searchBox()).toHaveValue("");
      await expectPage(codeTab.searchBox()).toBeFocused();
      await expectPage(codeTab.clearSearch()).toBeHidden();
      await expectPage(codeTab.foundLines()).toHaveCount(0);
      await codeTab.filter("Changed").click();
      await becomes(
        async () => (await codeTab.listed()).toSorted(),
        ["src/cart/add.ts", "src/cart/total.ts"],
      );

      await codeTab.openFile("src/cart/total.ts");
      await expectPage(codeTab.marksAt("src/cart/total.ts", 60)).toContainText("dev");
      await codeTab.pressPlus(totalCode, 60);
      await expectPage(filePage.audiences()).toHaveCount(2);
      await filePage.closeComposer();
      const offersAgentAlone = async (): Promise<void> => {
        await expectPage(filePage.composer()).toContainText("To the agent");
        await expectPage(filePage.audiences()).toHaveCount(0);
      };
      // the file still shows every line, as before the refresh
      await codeTab.fileTab("src/cart/total.ts", "Changes").click();
      await codeTab.arrow("src/cart/total.ts", "above").first().click();
      await codeTab.pressPlus(totalCode, 45);
      await offersAgentAlone();
      await filePage.closeComposer();

      writeTree(api.path, {
        "src/cart/add.ts": asText(pushedAdd.with(11, "export const add12 = 1200;")),
        "src/cart/extra.ts": asText(numbered("extra", 3)),
      });
      await codeTab.openFile("src/cart/add.ts");
      const addCode = codeTab.code("src/cart/add.ts");
      await expectPage(codeTab.row(addCode, 12)).toHaveText("export const add12 = 1200;");
      await codeTab.pressPlus(addCode, 12);
      await offersAgentAlone();
      await filePage.words().fill("Why 1200?");
      await filePage.sendComment().click();
      await agentPanel.card("Why 1200?").waitFor();
      await becomes(
        async () =>
          (await app.storage.comments.list(run.id)).map(({ status, audience, anchor }) => ({
            status,
            audience,
            line: anchor !== undefined && "startLine" in anchor ? anchor.startLine : null,
            snippet: anchor !== undefined && "snippet" in anchor ? anchor.snippet : null,
          })),
        [
          {
            status: "delivered",
            audience: "agent",
            line: 12,
            snippet: "export const add12 = 1200;",
          },
        ],
      );
      await codeTab.openFile("src/cart/extra.ts");
      await codeTab.pressPlus(codeTab.code("src/cart/extra.ts"), 1);
      await offersAgentAlone();
      await filePage.closeComposer();
      expect(github.posted).toEqual([]);
      expect(github.started).toEqual([]);

      const moved = pushedTotal.toSpliced(57, 0, "export const above = 1;");
      writeTree(api.path, { "src/cart/total.ts": asText(moved) });
      await codeTab.openFile("src/cart/total.ts");
      await expectPage(codeTab.marksAt("src/cart/total.ts", 61)).toContainText("dev");
      await expectPage(codeTab.marksAt("src/cart/total.ts", 60)).toHaveCount(0);
      writeTree(api.path, {
        "src/cart/total.ts": asText(moved.with(60, "export const total60 = 6001;")),
      });
      await expectPage(codeTab.row(totalCode, 61)).toHaveText("export const total60 = 6001;");
      await expectPage(totalCode.locator(".code-mark")).toHaveCount(0);
      await agentPanel.tab("team").click();
      await agentPanel.fold("Outdated").click();
      await expectPage(agentPanel.snippet("Why 6000?")).toContainText("total60 = 6000;");

      const teammate = join(tempDir(), "teammate");
      git(
        api.path,
        "clone",
        "-q",
        "-b",
        "cards",
        git(api.path, "remote", "get-url", "origin"),
        teammate,
      );
      writeTree(teammate, { "docs/cart.md": "# Orders and carts\n" });
      pushAll(github, { path: teammate }, API_URL);
      await codeTab.refresh();
      await expectPage(codeTab.pushLine()).toContainText(
        "Pull request #418 has 1 commit that is not here.",
      );
      await expectPage(codeTab.pushLine().getByRole("link")).toHaveAttribute(
        "href",
        `${API_URL}/commits`,
      );
    },
    3 * JOURNEY_MS,
  );

  test(
    "SC24: the tab keeps what the reader chose when an answer is late or missing: each repository's file and search, a press made before a slow file came, and code that git cannot read for a moment",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const big = numbered("big", 400);
      const api = addWorktree("checkout-api", {
        "src/big.ts": asText(big),
        "src/rates.ts": asText(numbered("rate", 400)),
        ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`note-${i + 10}.md`, "x\n"])),
      });
      const web = addWorktree("checkout-web");
      const run = await addRunOn(app, { "checkout-api": api, "checkout-web": web });
      const fresh = numbered("fresh", 60);
      writeTree(api.path, {
        "src/big.ts": asText(big.with(9, "export const big10 = 1000;")),
        "src/new.ts": asText(fresh),
      });
      writeTree(web.path, { "src/a.ts": "export const a = 2;\n" });
      pushAll(github, api, API_URL);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      await page.setViewportSize({ width: 1440, height: 900 });
      await runPage.open(app.origin, run.id, "#code/checkout-api/files");
      await codeTab.mergeButton().waitFor();
      const found = codeTab.row(codeTab.opened(), 250);

      await codeTab.searchBox().fill("rate250 =");
      await codeTab.foundLine("src/rates.ts:250").click();
      await expectPage(found).toBeInViewport();
      await codeTab.rests();
      const place = await codeTab.rowBelowTop(codeTab.opened(), 250);
      await codeTab.show("checkout-web");
      await expectPage(codeTab.searchBox()).toHaveValue("");
      await becomes(() => codeTab.listed(), ["src/a.ts"]);
      await codeTab.show("checkout-api");
      await expectPage(codeTab.searchBox()).toHaveValue("rate250 =");
      await expectPage(codeTab.openedHeader()).toContainText("src/rates.ts");
      await comesTo(() => codeTab.rowBelowTop(codeTab.opened(), 250), place);

      const showsChanges = async (): Promise<void> => {
        await codeTab.searchBox().fill("");
        await codeTab.filter("Changed").click();
        await expectPage(codeTab.opened()).toHaveCount(0);
      };
      await showsChanges();
      for (const [words, line] of [
        ["big300 =", "src/big.ts:300"],
        ["rate250 =", "src/rates.ts:250"],
      ] as const) {
        await codeTab.searchBox().fill(words);
        await codeTab.foundLine(line).waitFor();
        const release = await holdFileReads();
        const asked = page.waitForRequest(FILE_READ);
        await codeTab.foundLine(line).click();
        await asked;
        await showsChanges();
        const read = page.waitForResponse(FILE_READ);
        release();
        await (await read).finished();
        await codeTab.rests();
        await expectPage(codeTab.opened()).toHaveCount(0);
      }

      // Refresh draws the code anew while the file is still read, and the reader had scrolled the changes
      await codeTab.scrollTo(200);
      await codeTab.searchBox().fill("rate250 =");
      await codeTab.foundLine("src/rates.ts:250").waitFor();
      const release = await holdFileReads();
      const asked = page.waitForRequest(FILE_READ);
      await codeTab.foundLine("src/rates.ts:250").click();
      await asked;
      const askedAgain = page.waitForRequest(FILE_READ);
      writeTree(api.path, { "src/new.ts": asText(fresh.with(0, "export const fresh1 = 0;")) });
      pushAll(github, api, API_URL);
      await codeTab.refresh();
      await askedAgain;
      release();
      await expectPage(found).toBeInViewport();
      await codeTab.rests();
      await expectPage(found).toBeInViewport();

      const index = git(api.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
      const readable = readFileSync(index);
      writeFileSync(index, "not an index");
      await notices.notice("src/rates.ts could not be read again").waitFor();
      const card = codeTab.card("checkout-api");
      await expectPage(card).toContainText("Its code could not be read again");
      await expectPage(found).toBeInViewport();
      writeFileSync(index, readable);
      await expectPage(card).not.toContainText("could not be read");
      await expectPage(found).toBeInViewport();
      await showsChanges();
      await codeTab.openFile("src/big.ts");
      await expectPage(codeTab.fileTab("src/big.ts", "Changes")).toHaveAttribute(
        "aria-selected",
        "true",
      );

      // after a push, and once Refresh drew the code anew, the file still shows every line
      await codeTab.fileTab("src/big.ts", "Whole file").click();
      const pullRead = page.waitForResponse(/\/pull-requests\/checkout-api$/);
      writeTree(api.path, { "src/new.ts": asText(fresh.with(0, "export const fresh1 = 2;")) });
      pushAll(github, api, API_URL);
      await (await pullRead).finished();
      await codeTab.rests();
      await codeTab.refresh();
      await codeTab.rests();
      await expectPage(codeTab.fileTab("src/big.ts", "Whole file")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expectPage(codeTab.row(codeTab.code("src/big.ts"), 1)).toHaveCount(1);

      // the agent deletes the open file, and the page asks for it before it hears of new changes
      await codeTab.filter("All files").click();
      await codeTab.openFile("note-10.md");
      const releaseNote = await holdFileReads();
      const noteAsked = page.waitForRequest(FILE_READ);
      writeTree(api.path, { "src/new.ts": asText(fresh) });
      await noteAsked;
      const changesHeld = Promise.withResolvers<void>();
      const changesRead = "**/runs/*/changes";
      await page.route(changesRead, async (route) => {
        await changesHeld.promise;
        await route.continue();
      });
      writeTree(api.path, { "note-10.md": null });
      releaseNote();
      await expectPage(notices.notice("note-10.md cannot be shown")).toContainText(
        "There is no such file here now.",
      );
      await expectPage(codeTab.opened()).toHaveCount(0);
      changesHeld.resolve();
      await page.unroute(changesRead);

      writeTree(api.path, { "src/new.ts": null, "note-10.md": "x\n" });
      await expectPage(codeTab.pushLine()).toHaveText(
        "1 file here is not pushed to pull request #418.",
      );
      await page.goto("about:blank");
      await runPage.open(app.origin, run.id, "#code/checkout-api/files/src/new.ts");
      await expectPage(notices.notice("src/new.ts cannot be shown")).toContainText(
        "There is no such file here now. The pull request still has it.",
      );

      await page.goto("about:blank");
      await runPage.open(app.origin, run.id, "#code/checkout-api/files/note-69.md");
      await expectPage(codeTab.fileInList("note-69.md")).toBeInViewport();

      await page.goto("about:blank");
      const names = /\/code\/checkout-api\/files$/;
      await page.route(names, (route) => route.abort());
      await runPage.open(app.origin, run.id, "#code/checkout-api/files");
      await codeTab.searchBox().fill("note-69");
      await expectPage(codeTab.nothingFound().first()).toContainText("The files could not be read");
      await page.unroute(names);
    },
    3 * JOURNEY_MS,
  );

  test(
    "SC23: a found file's path starts at the edge of the list, a found line is bright, and the + follows the mouse to any other line, there and under Changes",
    async () => {
      const app = await start();
      const files = {
        "src/keep.ts": asText(numbered("keep", 120)),
        "src/plain.ts": asText(numbered("plain", 120).with(29, "// what plain30 was")),
        "src/some/folders/that/go/deep/plain-table.ts": "export const table = 1;\n",
      };
      const api = addWorktree("checkout-api", files);
      const run = await addRunOn(app, { "checkout-api": api });
      const edited = numbered("keep", 120).with(59, "export const keep60 = 6000;");
      writeTree(api.path, { "src/keep.ts": asText(edited) });
      await runPage.open(app.origin, run.id, "#code/checkout-api/files");
      const file = codeTab.code("src/keep.ts");

      await codeTab.searchBox().fill("plain20 =");
      await codeTab.foundLine("src/plain.ts:20").click();
      const room = await codeTab.roomAroundPlus(codeTab.opened(), 24);
      expect(Math.min(room.number, room.code)).toBeGreaterThanOrEqual(0);

      const comment = "// what plain30 was";
      await codeTab.searchBox().fill(comment);
      await codeTab.foundLine("src/plain.ts:30").click();
      await becomes(() => codeTab.markedWords(), [comment]);
      const ink = await page.evaluate(() => getComputedStyle(document.body).color);
      await becomes(() => codeTab.inks(codeTab.opened(), 30), [ink]);
      expect(await codeTab.inks(codeTab.opened(), 31)).not.toContain(ink);

      await codeTab.searchBox().fill("plain");
      await expectPage(codeTab.foundNames()).toHaveCount(2);
      // a cut path stands about a pixel in, by the font; a part of a letter would leave a gap to see
      expect(Math.max(...(await codeTab.nameStarts()))).toBeLessThan(2);

      await codeTab.searchBox().fill("keep20 =");
      await codeTab.foundLine("src/keep.ts:20").click();
      await codeTab.pressPlus(file, 24);
      await expectPage(filePage.quote()).toHaveText("src/keep.ts, line 24");
      await page.keyboard.press("Escape");

      await codeTab.foundLine("src/keep.ts:20").click();
      await codeTab.fileTab("src/keep.ts", "Changes").click();
      await codeTab.pressPlus(file, 60);
      await expectPage(filePage.quote()).toHaveText("src/keep.ts, line 60");
    },
    JOURNEY_MS,
  );

  test(
    "SC25: on a run whose agent takes no comments, the + beside a line GitHub lacks says why, takes no words and sends nothing",
    async () => {
      const github = fakeGitHub();
      const app = await start({ gitHost: github.host });
      const api = addWorktree("checkout-api");
      const run = await addRunOn(app, { "checkout-api": api });
      writeTree(api.path, { "src/b.ts": "export const b = 2;\n" });
      pushAll(github, api, API_URL);
      await openPullRequest(app, run, ["checkout-api", API_URL]);
      const finished = { type: "workflow.completed", source: "workflow", payload: {} };
      const named = { id: run.id, cwd: run.cwd, name: "gift-cards" };
      const ended = await appendRunEvent(app.storage, named, finished);
      if (!ended.ok) throw new Error(ended.error);
      rmSync(runDirOf(run.cwd, "gift-cards"), { recursive: true });
      await runPage.open(app.origin, run.id, "#code/checkout-api/files/src/a.ts");
      await codeTab.mergeButton().waitFor();
      await codeTab.pressPlus(codeTab.opened(), 1);
      await expectPage(filePage.agentOff()).toHaveText(
        "The agent isn't taking comments: this run's folder is gone",
      );
      await expectPage(filePage.audiences()).toHaveCount(0);
      await expectPage(filePage.words()).toBeDisabled();
      await expectPage(filePage.sendComment()).toBeDisabled();
      await filePage.closeComposer();
      expect(await app.storage.comments.list(run.id)).toEqual([]);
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
      await comesTo(topOf, place, 1);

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
        await comesTo(read, at, 1);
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
      await page.waitForTimeout(1500);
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
      writeTree(web.path, { "src/b.ts": "export const b = 4;\n" });
      await page.waitForTimeout(1500);
      await expectPage(codeTab.line("src/b.ts", "b = 4")).toHaveCount(0);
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
        "artifacts/100% done #1.md": "# Odd\n",
      },
    });
    for (const [{ path }, repo, url] of [
      [api, "checkout-api", API_URL],
      [web, "checkout-web", WEB_URL],
    ] as const) {
      writeTree(path, { "src/a.ts": `${LONG.join("\n")}\n`, "src/b.ts": `${LONG.join("\n")}\n` });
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
      await comesTo(() => codeTab.firstLineBelowTop("src/b.ts"), inCode);
      await back("Code checkout-api code");
      await back("Code checkout-api description");
      await back("Sessions Explore the code");
      await back("Sessions Session 1");
      await comesTo(sessionsTab.scrollTop, 200);
      await back("Artifacts plan.md");
      await comesTo(filePage.scrollTop, 300);
      await back("Artifacts design.md");
      await comesTo(filePage.scrollTop, 600);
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
      await comesTo(filePage.scrollTop, 600);
      await forward("Artifacts plan.md");
      await comesTo(filePage.scrollTop, 300);
      await forward("Sessions Session 1");
      await forward("Sessions Explore the code");
      await forward("Code checkout-api description");
      await forward("Code checkout-api code");
      await forward("Code checkout-api code src/b.ts");
      await comesTo(() => codeTab.firstLineBelowTop("src/b.ts"), inCode);
      await forward("Code checkout-web code");
    },
    2 * JOURNEY_MS,
  );

  test(
    "an address opens its place when it is pasted or reloaded: the terminal, a subagent's log, a file of a repository's code, a file and its section; a name with % and # in it opens its file, a % that encodes nothing still opens the run, and an address written over the open page opens its place as a step",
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
      await comesTo(() => codeTab.firstLineBelowTop("src/b.ts"), 75, 75);
      await codeTab.rests();
      await codeTab.scrollTo((await codeTab.scrollTop()) + 250);
      const inCode = await codeTab.firstLineBelowTop("src/b.ts");
      // the place is written down a moment after the scroll ends
      await page.waitForTimeout(400);
      await runPage.reload();
      await standsAt("Code checkout-web code src/b.ts");
      await comesTo(() => codeTab.firstLineBelowTop("src/b.ts"), inCode);

      await paste("#code/checkout-api");
      await standsAt("Code checkout-api description");

      await paste("#artifacts/design.md#approach");
      await standsAt("Artifacts design.md");
      await comesTo(() => filePage.headingBelowTop("Approach"), 80, 80);
      await filePage.scrollTo(900);
      await becomes(() => filePage.scrollTop(), 900);
      await page.waitForTimeout(400);
      await runPage.reload();
      await standsAt("Artifacts design.md");
      await comesTo(filePage.scrollTop, 900);

      await filePage.open("100% done #1.md");
      await paste(runPage.address());
      await standsAt("Artifacts 100% done #1.md");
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
      await comesTo(() => filePage.headingBelowTop("Approach"), 80, 80);
      await back("Artifacts design.md");
      await comesTo(filePage.scrollTop, 0);
      expect(runPage.address()).toBe("#artifacts/design.md");
      await filePage.link("the plan").click();
      await standsAt("Artifacts plan.md");
      await back("Artifacts design.md");
      await filePage.link("the code").click();
      await page.waitForTimeout(300);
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
      await page.route("**/pull-requests/checkout-web", async (route) => {
        await Bun.sleep(600);
        await route.continue();
      });
      await codeTab.card("checkout-web").click();
      await runPage.back();
      await runPage.back();
      await standsAt("Sessions Session 1");
      await page.waitForTimeout(1500);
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
      await comesTo(runPage.windowTop, at);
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
    "SC9734: a comment that does not touch the agent's open question says on its card why it waits, until the question closes, and one that makes the question pointless closes it, takes it off the Overview and shows in Activity",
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

      await runPage.openTab("Activity");
      const step = runPage.activityStep("implement");
      await expectPage(step).toContainText("Closed the agent's menu so it could read a comment");
      await expectPage(step).toContainText(cancel.reason);
    },
    JOURNEY_MS,
  );
});

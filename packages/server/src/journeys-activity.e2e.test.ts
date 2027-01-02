import { describe, expect, test } from "bun:test";
import type { Blocker, IPullRequests, JsonValue, PRStatus, WorkflowRun } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import type { Locator } from "playwright";
import { API_URL, fakeGitHub, fakePullRequests, git, since, writeTree } from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTestSession,
  addTwoRepoRun,
  addWaitingRun,
  answerQuestion,
  askQuestion,
  blockedOn,
  emitOn,
  JOURNEY_MS,
  openPullRequest,
  start,
  stopAppsAfterEach,
  type TestApp,
} from "./test-app.ts";
import {
  becomes,
  DESIGN,
  expectPage,
  openBrowser,
  openPhone,
  page,
  waitDrawn,
} from "./test-browser.ts";
import { agentPanel, codeTab, filePage, runPage, runsPage } from "./test-pages.ts";

// What a run's page tells of the run's steps, while it goes on and after.

openBrowser();
stopAppsAfterEach();

describe("a run's activity", () => {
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
      await waitDrawn();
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
      const noted = await page.evaluateHandle(() => {
        const list = document.querySelector("#activityList");
        if (list === null) throw new Error("the page has no Activity list");
        const heights: (number | undefined)[] = [];
        new MutationObserver(() => {
          heights.push(list.querySelector(".act-step[open]")?.getBoundingClientRect().height);
        }).observe(list, { childList: true });
        return heights;
      });
      await emitOn(app, run, "workflow.node.progressed", { text: "Part 1 of 2 done" }, "implement");
      await implement.getByText("Part 1 of 2 done", { exact: true }).waitFor();
      await expectPage(implement.getByRole("button", { name: "Show less" })).toBeVisible();
      expect((await noted.jsonValue()).at(-1)).toBe((await implement.boundingBox())?.height);
      expect(await heightOf()).toBeGreaterThan(400);

      // a window that narrows under the reader can lose the live step, so the phone opens the run itself
      await openPhone();
      await runPage.open(app.origin, run.id, "#activity");
      const live = runPage.activityStep("implement");
      await live.waitFor();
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
        const [box, { at }] = [await live.boundingBox(), await edges()];
        return box !== null && Math.round(box.y + box.height) <= at.y;
      };
      for (const part of [2, 3, 4]) {
        const words = `Part ${part} of 4 done`;
        await emitOn(app, run, "workflow.node.progressed", { text: words }, "implement");
        await live.getByText(words, { exact: true }).waitFor();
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
});

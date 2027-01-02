import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runDirOf } from "@yok/sdk";
import type { WebSocketRoute } from "playwright";
import { EMPTY_BOX } from "./fake-host.ts";
import {
  addChat,
  addTestProject,
  addTestRun,
  askForRun,
  RUN_REQUEST,
  startTestApp,
  type TestApp,
} from "./test-app.ts";
import { becomes, expectPage, openBrowser, openPhone, page, waitFor } from "./test-browser.ts";
import { chatsPage, filePage, homePage, notices, runsPage } from "./test-pages.ts";

openBrowser();

const WORKING = `✻ Reading… (3s · esc to interrupt)\n\n${EMPTY_BOX}`;
const SPEC = "# Spec: saved cards\n\nA saved card is removed 12 months after its last use.\n";

let app: TestApp;
// what each terminal shows; an empty input box when a test says nothing else
let screens: Map<string, string>;
afterEach(() => app.stop());

const start = async (given: Parameters<typeof startTestApp>[0] = {}): Promise<string> => {
  screens = new Map();
  app = await startTestApp({
    agentScreen: (name) => screens.get(name) ?? EMPTY_BOX,
    screen: "the agent's own screen",
    ...given,
  });
  return addTestProject(app, "shop");
};
const artifact = (cwd: string, chat: string, path: string) =>
  join(runDirOf(cwd, chat), "artifacts", path);
const typed = () => app.calls.filter((call) => call.startsWith("text:"));

describe("a new chat", () => {
  test("with no chats the page is the start box, and a chat starts in the project and on the agent picked", async () => {
    await start();
    await addTestProject(app, "billing");
    await chatsPage.open(app.origin);
    await expectPage(chatsPage.newChat()).toBeHidden();

    await chatsPage.idea().fill("Should a customer keep a card?");
    await chatsPage.project().selectOption("billing");
    await chatsPage.agent().selectOption("codex");
    await chatsPage.start().click();

    await expectPage(chatsPage.name()).toHaveText("New chat");
    await expectPage(chatsPage.head()).toContainText("billing · Codex");
    await expectPage(chatsPage.row("New chat")).toContainText("Working");
    await expectPage(chatsPage.terminal().locator(".xterm")).toBeVisible();
    await expectPage(page).toHaveURL(/\/chats\/.+/);
    expect(app.launches).toHaveLength(1);
  });

  test("at the hard limit the start box says why the chat did not start, and keeps the idea", async () => {
    const cwd = await start({ env: "YOK_CHATS_SOFT_LIMIT=1\nYOK_CHATS_HARD_LIMIT=1\n" });
    await addChat(app, "cards", { cwd });
    await chatsPage.open(app.origin);
    await chatsPage.newChat().click();
    await chatsPage.idea().fill("One more idea");
    await chatsPage.start().click();
    await expectPage(chatsPage.startError()).toHaveText(
      "This chat did not start. You have 1 chat running, which is the most you can run at once. Stop one, or wait for one to finish, and then press Start chat again.",
    );
    await expectPage(chatsPage.idea()).toHaveValue("One more idea");
  });

  test("a start that is refused for another reason says it, and to press Start chat again", async () => {
    const fix = ["brew install tmux"];
    await start({
      checks: [{ name: "tmux", status: "fail", optional: false, detail: "not on PATH", fix }],
    });
    await chatsPage.open(app.origin);
    await chatsPage.idea().fill("One more idea");
    await chatsPage.start().click();
    await expectPage(chatsPage.startError()).toHaveText(
      "This chat did not start. BLOCKED tmux\ntmux: not on PATH\n  fix: brew install tmux\nThen press Start chat again.",
    );
  });
});

describe("the list", () => {
  test("search narrows it by name, project and agent as it is typed, and / goes to it", async () => {
    const cwd = await start();
    await addChat(app, "saved-cards", { cwd, used: 1 });
    await addChat(app, "email-copy", {
      cwd,
      used: 2,
      run: { inputs: { prompt: "x", agent: "codex" } },
    });
    await chatsPage.open(app.origin);
    await chatsPage.newChat().click();
    await chatsPage.idea().blur();
    await page.keyboard.press("/");
    await page.keyboard.type("codex");
    await expectPage(chatsPage.names()).toHaveText(["email-copy"]);
    await chatsPage.search().fill("SAVED");
    await expectPage(chatsPage.names()).toHaveText(["saved-cards"]);
    await chatsPage.search().fill("invoice");
    await expectPage(chatsPage.list()).toHaveText(
      'No chat matches "invoice". Search looks at a chat\'s name, project and agent.',
    );
  });

  test("the menu counts the chats that wait for the person, and no list of runs shows one", async () => {
    const cwd = await start();
    await addTestRun(app, { name: "fix-login", project: "shop", cwd, live: true });
    await addChat(app, "quiet", { cwd });
    await askForRun(app, await addChat(app, "cards", { cwd }));
    await homePage.open(app.origin);
    await expectPage(chatsPage.badge()).toHaveText("1");
    await runsPage.open(app.origin);
    await expectPage(page.getByText("fix-login")).toBeVisible();
    await expectPage(page.getByText("quiet")).toHaveCount(0);
  });
});

describe("a chat's artifacts", () => {
  test("a file shows as the agent writes it, and a comment on its words goes to the terminal and stays marked", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await chatsPage.open(app.origin);
    await expectPage(chatsPage.artifacts()).toContainText("No files yet.");

    await Bun.write(artifact(cwd, "cards", "notes/spec.md"), SPEC);
    await expectPage(chatsPage.file("Spec: saved cards")).toContainText("new");
    await chatsPage.file("Spec: saved cards").click();
    await expectPage(page.locator("#docRoot")).toBeVisible();
    await filePage.select("12 months");
    await filePage.plus().click();
    await expectPage(filePage.quote()).toHaveText("12 months");
    await filePage.words().fill("Make it 24 months");
    await chatsPage.sendToTerminal().click();

    await waitFor(() => typed().some((call) => call.includes("Make it 24 months")));
    await expectPage(page.locator("mark.hl")).toHaveText("12 months");
    await expectPage(page.locator("mark.hl")).toHaveAttribute("data-number", "1");
    await chatsPage.allFiles().click();
    await expectPage(chatsPage.file("Spec: saved cards")).not.toContainText("new");
  });

  test("words typed in a comment stay there when the terminal connects again", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await Bun.write(artifact(cwd, "cards", "spec.md"), SPEC);
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/terminal\?/, (socket) => {
      sockets.push(socket);
      socket.connectToServer();
    });
    await chatsPage.open(app.origin);
    await chatsPage.file("Spec: saved cards").click();
    await chatsPage.commentOnFile().click();
    await filePage.words().pressSequentially("Please say how ");

    await sockets[0]?.close({ code: 1012 });
    await expectPage(chatsPage.terminalLine()).toContainText("Connection lost");
    await expectPage(chatsPage.terminalLine()).toBeHidden();
    await page.keyboard.type("long it is kept");

    await expectPage(filePage.words()).toHaveValue("Please say how long it is kept");
  });

  test("a page takes a comment on the part that is pressed, and a whole file on itself", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await Bun.write(
      artifact(cwd, "cards", "options.html"),
      "<title>Three ways</title><h2>The vault</h2><p>We keep a token only.</p>",
    );
    await chatsPage.open(app.origin);
    await chatsPage.file("Three ways").click();
    await page.frameLocator("#htmlFrame").getByText("We keep a token only.").hover();
    await filePage.plus().click();
    await expectPage(filePage.quote()).toHaveText("We keep a token only.");
    await page.keyboard.press("Escape");
    await expectPage(filePage.composer()).toHaveCount(0);

    await chatsPage.commentOnFile().click();
    await expectPage(page.locator("#composerTitle")).toHaveText("Comment on options.html");
    await filePage.words().fill("Drop the third one");
    await chatsPage.sendToTerminal().click();
    await waitFor(() => typed().some((call) => call.includes("Drop the third one")));
  });

  test("a link in a file opens the chat's file it names, says when there is none, and leaves other sites to a tab of their own", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await Bun.write(
      artifact(cwd, "cards", "notes/links.md"),
      "# Links\n\n[the spec](../spec.md) [a lost one](gone%.md) [the docs](https://example.com/) [the code](/src/checkout.ts)\n",
    );
    await Bun.write(artifact(cwd, "cards", "spec.md"), SPEC);
    await chatsPage.open(app.origin);
    await chatsPage.file("Links").click();
    const words = page.locator("#docRoot");
    const docs = words.getByRole("link", { name: "the docs" });
    await expectPage(docs).toHaveAttribute("target", "_blank");
    await words.getByRole("link", { name: "a lost one" }).click();
    await expectPage(notices.notice("gone%.md is not one of this chat's files")).toBeVisible();
    await words.getByRole("link", { name: "the code" }).click();
    await expectPage(notices.notice("checkout.ts is not one of this chat's files")).toBeVisible();
    await words.getByRole("link", { name: "the spec" }).click();
    await expectPage(words).toContainText("A saved card is removed 12 months");
    await expectPage(chatsPage.name()).toHaveText("cards");
  });

  test("the pane folds to a strip, and stays folded after a reload", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await chatsPage.open(app.origin);
    await page.getByRole("button", { name: "Hide the artifacts" }).click();
    await expectPage(chatsPage.artifacts()).toBeHidden();
    await page.reload();
    await expectPage(chatsPage.artifacts()).toBeHidden();
    await page.getByTitle("Show the artifacts").click();
    await expectPage(chatsPage.artifacts()).toBeVisible();
  });
});

describe("the run the agent asks for", () => {
  test("the box opens filled in, takes changes, starts the run and says so", async () => {
    const cwd = await start();
    const chat = await addChat(app, "cards", { cwd });
    await chatsPage.open(app.origin);
    await expectPage(chatsPage.pill()).toHaveText("Agent waits for you");

    await askForRun(app, chat);

    const box = chatsPage.runBox();
    await expectPage(box.getByLabel("Prompt")).toHaveValue(RUN_REQUEST.prompt);
    await expectPage(box.getByLabel("Workflow")).toHaveValue("task");
    await expectPage(chatsPage.row("cards")).toContainText("Wants to start a run");
    await box.getByLabel("Prompt").fill("Build sections 1 and 2");
    await box.getByLabel("Workflow").selectOption("quick");
    await box.getByLabel("Ask me questions along the way").uncheck();
    await box.getByRole("button", { name: "Start run" }).click();

    await expectPage(notices.notice("Run started")).toContainText("cards-api · quick in shop");
    await expectPage(box).toBeHidden();
    await waitFor(() => typed().some((call) => call.includes("yok: started run cards-api")));
    const run = (await app.storage.runs.listRuns()).find(({ source }) => source === "web");
    expect(run?.inputs).toEqual({ prompt: "Build sections 1 and 2" });
    await expectPage(notices.link("Run started")).toHaveAttribute("href", `/runs/${run?.id}`);
  });

  test("another project offers its own workflows, and the run starts there", async () => {
    const cwd = await start();
    await addTestProject(app, "billing", {
      "orchestrate.config.yaml": "version: 2\nworkflowPath: flows\n",
      "flows/invoices.yaml":
        "name: invoices\ninputs:\n  prompt: { type: string, required: true }\nnodes:\n  - { id: send, type: exec, runtime: sh, script: echo sent, input: {} }\n",
    });
    await askForRun(app, await addChat(app, "cards", { cwd }));
    await chatsPage.open(app.origin);

    const box = chatsPage.runBox();
    await expectPage(box.getByLabel("Workflow")).toHaveValue("task");
    await box.getByLabel("Project").selectOption("billing");
    await expectPage(box.getByLabel("Workflow")).toContainText("invoices");
    await expectPage(box.getByLabel("Prompt")).toHaveValue(RUN_REQUEST.prompt);
    await box.getByLabel("Workflow").selectOption("quick");
    await box.getByRole("button", { name: "Start run" }).click();

    await expectPage(notices.notice("Run started")).toContainText("cards-api · quick in billing");
    const run = (await app.storage.runs.listRuns()).find(({ source }) => source === "web");
    expect(run?.project).toBe("billing");
  });

  test("a run that cannot start says why in the box, and Cancel tells the agent", async () => {
    const cwd = await start({
      checks: [
        {
          name: "gh",
          status: "fail",
          optional: false,
          detail: "not signed in",
          fix: ["gh auth login"],
        },
      ],
    });
    await askForRun(app, await addChat(app, "cards", { cwd }));
    await chatsPage.open(app.origin);
    const box = chatsPage.runBox();
    await box.getByRole("button", { name: "Start run" }).click();
    await expectPage(box.getByRole("alert")).toContainText("The run did not start.");
    await expectPage(box.getByRole("alert")).toContainText("gh auth login");
    await expectPage(box.getByRole("alert")).toContainText("then press Start run again.", {
      ignoreCase: true,
    });
    await page.keyboard.press("Escape");
    await box.getByRole("button", { name: "Cancel" }).click();
    await expectPage(box).toBeHidden();
    await waitFor(() => typed().includes("text:yok: you cancelled the run"));
  });
});

describe("stopping, resuming and the limits", () => {
  test("Stop chat goes to the chat used before it, and opening the stopped one resumes it", async () => {
    const gate = Promise.withResolvers<void>();
    const cwd = await start({ launching: () => gate.promise });
    await addChat(app, "cards", { cwd, used: 1 });
    await addChat(app, "emails", { cwd, used: 5 });
    await chatsPage.open(app.origin);
    await expectPage(chatsPage.name()).toHaveText("cards");

    await chatsPage.stop().click();
    await expectPage(chatsPage.name()).toHaveText("emails");
    await expectPage(chatsPage.row("cards")).toContainText("Stopped");

    await chatsPage.row("cards").click();
    await expectPage(chatsPage.name()).toHaveText("cards");
    await expectPage(chatsPage.terminalLine()).toContainText(
      "Resuming this chat. It picks up where it stopped.",
    );
    await expectPage(chatsPage.stop()).toBeHidden();
    // nothing of the chat before it is left to see
    await expectPage(chatsPage.terminal().locator(".xterm")).toBeHidden();
    gate.resolve();
    await expectPage(chatsPage.pill()).toHaveText("Agent waits for you");
    await expectPage(chatsPage.terminalLine()).toBeHidden();
    await expectPage(chatsPage.terminal().locator("textarea")).toBeFocused();
  });

  test.each([
    ["another chat", () => chatsPage.row("emails").click(), "emails"],
    ["the browser's Back", () => page.goBack(), "emails"],
  ])(
    "a chat left for %s while it resumes does not come back on screen",
    async (_way, leave, next) => {
      const gate = Promise.withResolvers<void>();
      const cwd = await start({ launching: () => gate.promise });
      await addChat(app, "cards", { cwd, live: false, used: 5 });
      await addChat(app, "emails", { cwd, used: 1 });
      await chatsPage.open(app.origin);
      await chatsPage.row("cards").click();
      await expectPage(chatsPage.terminalLine()).toContainText("Resuming this chat.");

      await leave();
      await expectPage(chatsPage.name()).toHaveText(next);
      // a change to the list, which the page draws as it arrives
      await addChat(app, "invoices", { cwd });
      await expectPage(chatsPage.row("invoices")).toBeVisible();
      await expectPage(chatsPage.name()).toHaveText(next);
      gate.resolve();
    },
  );

  test("a stopped chat opened by its address shows that it resumes", async () => {
    const gate = Promise.withResolvers<void>();
    const cwd = await start({ launching: () => gate.promise });
    const cards = await addChat(app, "cards", { cwd, live: false });
    await chatsPage.open(app.origin, cards.id);
    await expectPage(chatsPage.name()).toHaveText("cards");
    await expectPage(chatsPage.terminalLine()).toContainText("Resuming this chat.");
    gate.resolve();
    await expectPage(chatsPage.pill()).toHaveText("Agent waits for you");
  });

  test("stopping the only running chat leads to the New chat box", async () => {
    const cwd = await start();
    await addChat(app, "cards", { cwd });
    await chatsPage.open(app.origin);
    await chatsPage.stop().click();
    await expectPage(chatsPage.idea()).toBeVisible();
    await expectPage(page).toHaveURL(/\/chats$/);
  });

  test("at the hard limit the box says why over the chat on screen, and Try again opens it once there is room", async () => {
    const cwd = await start({ env: "YOK_CHATS_SOFT_LIMIT=1\nYOK_CHATS_HARD_LIMIT=2\n" });
    await addChat(app, "cards", { cwd, used: 1 });
    await addChat(app, "busy", { cwd, used: 5 });
    screens.set("t-busy", WORKING);
    await addChat(app, "email-copy", { cwd, live: false, used: 9 });
    await chatsPage.open(app.origin);

    await chatsPage.row("email-copy").click();
    await expectPage(chatsPage.limit()).toContainText(
      'You have 2 chats running, which is the most you can run at once. Stop one, or wait for one to finish, and then open "email-copy" again.',
    );
    await expectPage(chatsPage.name()).toHaveText("cards");
    await chatsPage.limit().getByRole("button", { name: "Cancel" }).click();
    await expectPage(chatsPage.current()).toHaveText("cards");

    await chatsPage.row("email-copy").click();
    app.alive.delete("t-busy");
    await chatsPage.limit().getByRole("button", { name: "Try again" }).click();
    await expectPage(chatsPage.name()).toHaveText("email-copy");
  });
});

test("the terminal of a chat opened after a switch to dark mode is dark", async () => {
  const cwd = await start();
  await addChat(app, "cards", { cwd });
  await chatsPage.open(app.origin);
  const background = () => page.evaluate(() => window.yokTerminal?.options.theme);
  await expectPage(chatsPage.terminal().locator(".xterm")).toBeVisible();
  await chatsPage.newChat().click();
  await page.getByRole("button", { name: "Dark mode" }).click();
  await chatsPage.row("cards").click();
  await becomes(background, expect.objectContaining({ background: "rgb(27, 27, 27)" }));
});

test("a phone shows the list first, then one chat with a tab for its terminal and one for its files", async () => {
  const cwd = await start();
  await addChat(app, "cards", { cwd });
  await Bun.write(artifact(cwd, "cards", "spec.md"), SPEC);
  await openPhone();
  await chatsPage.open(app.origin);
  await expectPage(chatsPage.head()).toBeHidden();

  await chatsPage.row("cards").click();
  await expectPage(chatsPage.list()).toBeHidden();
  await expectPage(chatsPage.terminal()).toBeVisible();
  await expectPage(chatsPage.tab("Artifacts")).toContainText("1");
  await chatsPage.tab("Artifacts").click();
  await expectPage(chatsPage.terminal()).toBeHidden();
  await chatsPage.file("Spec: saved cards").click();
  await expectPage(page.locator("#docRoot")).toContainText("12 months");
  await chatsPage.back().click();
  await expectPage(chatsPage.list()).toBeVisible();
});

test("a narrow window keeps the chat's name beside a long project, and shows the terminal and the files as tabs", async () => {
  const cwd = await start();
  const project = "customer-facing-storefront-and-billing-monorepo";
  const other = await addTestProject(app, project);
  await addChat(app, "cards", { cwd, used: 5 });
  await addChat(app, "where-a-saved-card-lives", { cwd: other, run: { project } });
  await chatsPage.open(app.origin);
  await page.getByRole("button", { name: "Hide the artifacts" }).click();

  await page.setViewportSize({ width: 800, height: 600 });

  await expectPage(chatsPage.name()).toBeVisible();
  await expectPage(chatsPage.list()).toBeVisible();
  await expectPage(page.getByTitle("Show the artifacts")).toBeHidden();
  await chatsPage.tab("Artifacts").click();
  await expectPage(chatsPage.artifacts()).toBeVisible();
  await expectPage(chatsPage.terminal()).toBeHidden();
  const overflow = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
  await becomes(overflow, 0);
});

test("an open chat's address opens it again, and Back goes to the chat before it", async () => {
  const cwd = await start();
  const cards = await addChat(app, "cards", { cwd, used: 5 });
  await addChat(app, "emails", { cwd, used: 1 });
  await chatsPage.open(app.origin, cards.id);
  await expectPage(chatsPage.name()).toHaveText("cards");
  await chatsPage.row("emails").click();
  await expectPage(chatsPage.name()).toHaveText("emails");
  await page.goBack();
  await expectPage(chatsPage.name()).toHaveText("cards");
});

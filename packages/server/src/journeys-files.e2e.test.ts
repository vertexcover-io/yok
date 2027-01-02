import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { runDirOf } from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import { API_URL, addWorktree, commitAll, fakeGitHub, git, since, writeTree } from "./fake-host.ts";
import {
  addRunOn,
  addTwoRepoRun,
  JOURNEY_MS,
  openPullRequest,
  start,
  stopAppsAfterEach,
} from "./test-app.ts";
import { becomes, expectPage, openBrowser, page, tempDir } from "./test-browser.ts";
import { agentPanel, codeTab, filePage, notices, runPage, standsAt } from "./test-pages.ts";

// What a person does on the Code tab with a run's files: browses, searches and asks about them.

openBrowser();
stopAppsAfterEach();

describe("a run's files", () => {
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
      await becomes(() => codeTab.rowBelowTop(zones, 20), inZones, { slack: 4 });
      await codeTab.rests();
      await codeTab.filter("All files").click();
      await codeTab.openFile("src/rates.ts");
      await runPage.reload();
      await standsAt("Code checkout-api code src/rates.ts");
      await expectPage(codeTab.row(codeTab.opened(), 1)).toBeVisible();
      await runPage.back();
      await standsAt("Code checkout-api code");
      await expectPage(codeTab.opened()).toHaveCount(0);
      await becomes(() => codeTab.rowBelowTop(zones, 20), inZones, { slack: 4 });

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
      await becomes(() => codeTab.rowBelowTop(codeTab.opened(), 250), place, { slack: 4 });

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
});

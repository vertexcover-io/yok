import { afterAll, afterEach, beforeAll, beforeEach, describe, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright";
import { expect as playwrightExpect } from "playwright/test";
import { checkChapters, cutHunk, parseDiffRows, publishLevel, takeSnapshot } from "./explain.ts";

const expectPage = playwrightExpect.configure({ timeout: 10_000 });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

// map goes into the Chapters section, above the chapters
type Parts = Readonly<{ glance?: string; tour?: string; deepDive?: string; map?: string }>;

// Publishes a deep-dive page for a change of two files, one per chapter, and returns the page's
// path. Chapter 1 is a skim read and chapter 2 is read with care. Chapter 1's deep-dive holds its
// file's hunk with a note pinned to its line.
const publishPage = async ({
  glance = "",
  tour = "",
  deepDive = "",
  map = "",
}: Parts): Promise<string> => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "explain-kit-")));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
  git(repo, "commit", "-q", "-am", "feature");
  const dir = join(repo, ".yok", "demo", "artifacts", "explanation");
  await takeSnapshot({ repo, dir, target: ["main", "feature"] });
  const chapters = [
    { id: 1, title: "One", does: "Changes a.", effort: "skim", files: ["a.ts"] },
    { id: 2, title: "Two", does: "Changes b.", effort: "read with care", files: ["b.ts"] },
  ];
  writeFileSync(join(dir, "chapters.json"), JSON.stringify({ chapters }));
  await checkChapters(dir);
  const counts = (files: number): string =>
    `<span class="counts" data-files="${files}" data-added="${files}" data-removed="${files}"></span>`;
  const blocks = chapters.map(
    ({ id, title, effort }) =>
      `<section class="chapter" id="chapter-${id}" data-effort="${effort}"><header><span class="number">${id}</span><h3>${title}</h3>${counts(1)}</header><div data-level="tour"><p>What changed in ${title}.</p></div></section>`,
  );
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>One explained</title></head>
<body><main>
<nav class="levels"><button data-show="skim">Skim</button><button data-show="tour">Tour</button><button data-show="deep-dive">Deep-dive</button></nav>
<section id="problem" data-level="skim"><h2>The problem</h2><p>Why.</p>${counts(2)}${glance}</section>
<section id="how-it-works" data-level="tour"><h2>How it works</h2><p>Walk.</p>${tour}</section>
<section id="chapters"><h2>Chapters</h2>${map}
${blocks.join("\n")}
</section>
<section id="check-yourself" data-level="deep-dive"><h2>Check yourself</h2><p>Questions.</p></section>
</main></body></html>
`;
  writeFileSync(join(dir, "deep-dive.wip.html"), html);
  mkdirSync(join(dir, "chapters"));
  const rows = parseDiffRows(git(repo, "diff", "-U1000000", "main", "feature", "--", "a.ts"));
  const hunk = cutHunk(rows, "a.ts", "1").replace(
    "</figure>",
    '<ol class="notes"><li data-line="1">Why 2?</li></ol></figure>',
  );
  writeFileSync(join(dir, "chapters", "1.html"), `<p id="files">a.ts</p>${hunk}${deepDive}`);
  writeFileSync(join(dir, "chapters", "2.html"), '<p id="care">b.ts</p>');
  const result = await publishLevel(dir, "deep-dive");
  if (!result.ok) throw new Error(JSON.stringify(result.failures));
  return result.page;
};

// A step-through with two stories, a stage, and two views that three steps share.
const STORIES = [
  '<div class="stepper" data-example><div class="branches">',
  '<button data-branch="menu">A menu is open</button><button data-branch="idle">The agent is idle</button>',
  '</div><div class="stage"><figure><div class="flow">',
  '<div class="box" data-box="page">Page</div><div class="box" data-box="inbox">Inbox</div>',
  '</div></figure><div class="views">',
  '<div class="view" data-view="typed"><span class="label">On the screen</span>',
  '<div class="mock"><div class="mock-bar">Run</div><div class="mock-body"><p data-box="field">use v2</p></div></div></div>',
  '<div class="view" data-view="sent"><span class="label">On the wire</span><pre>{"text":"use v2"}</pre></div>',
  '</div></div><ol class="steps" data-branch="menu">',
  '<li data-lit="page field" data-view="typed">The reviewer sends it.</li>',
  '<li data-lit="inbox" data-view="sent">The server stores it.</li>',
  '<li data-lit="inbox">The agent reads it.</li>',
  '</ol><ol class="steps" data-branch="idle">',
  '<li data-lit="page" data-view="typed">The reviewer sends it while idle.</li>',
  '<li data-lit="inbox" data-view="sent">The agent answers at once.</li>',
  "</ol></div>",
].join("");

let chrome: Browser;
let page: Page;
let errors: string[];

beforeAll(async () => {
  chrome = await chromium.launch();
}, 30000);
afterAll(() => chrome.close());
beforeEach(async () => {
  page = await (await chrome.newContext()).newPage();
  errors = [];
  page.on("pageerror", (error) => void errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
});
afterEach(() => page.context().close());

describe("the published page's script", () => {
  test("switches level, follows a link into the deep-dive and steps through a flow", async () => {
    const steps = [
      '<div class="stepper"><figure><div class="flow">',
      '<div class="box" data-box="page">Page</div><div class="box" data-box="inbox">Inbox</div>',
      "</div></figure>",
      '<ol class="steps"><li data-lit="page">First</li><li data-lit="page inbox">Second</li></ol></div>',
    ].join("");
    const file = await publishPage({ tour: steps });
    const count = page.locator(".stepper-nav span");
    const inbox = page.locator('[data-box="inbox"]');
    await page.goto(`file://${file}`);

    await expectPage(page.locator("#how-it-works")).toBeHidden();
    await page.getByRole("button", { name: "Tour" }).click();
    await expectPage(page.locator("#how-it-works")).toBeVisible();
    await expectPage(page.locator("#check-yourself")).toBeHidden();

    await expectPage(page.getByText("First", { exact: true })).toBeVisible();
    await expectPage(page.getByText("Second")).toBeHidden();
    await page.getByRole("button", { name: "Next" }).click();
    await expectPage(count).toHaveText("Step 2 of 2");
    await expectPage(page.getByText("Second")).toBeVisible();
    await expectPage(inbox).toHaveClass(/lit/);
    await page.getByRole("button", { name: "Back" }).click();
    await expectPage(count).toHaveText("Step 1 of 2");
    await expectPage(inbox).not.toHaveClass(/lit/);

    await page.getByRole("button", { name: "Skim", exact: true }).click();
    await page.evaluate("location.hash = '#files'");
    await expectPage(page.locator("#files")).toBeVisible();
    await expectPage(page.getByRole("button", { name: "Deep-dive" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expectPage(page.locator('.hunk .line[data-new="1"]')).toHaveClass(/pinned/);
    expectPage(errors).toEqual([]);
  });

  test("an address that names an id in a fold of a deeper level shows it, with the fold open", async () => {
    const fold =
      '<details data-open-at="deep-dive"><summary>More</summary><p id="inside">Inside.</p></details>';
    const file = await publishPage({ tour: fold });

    await page.goto(`file://${file}#inside`);

    await expectPage(page.locator("#inside")).toBeVisible();
    await expectPage(page.getByRole("button", { name: "Tour" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("shows one step at a time, each with the view it names, and the dots move between steps", async () => {
    await page.goto(`file://${await publishPage({ tour: STORIES })}`);
    await page.getByRole("button", { name: "Tour" }).click();
    const dots = page.locator(".stepper-dots button");
    const typed = page.locator('.view[data-view="typed"]');
    const sent = page.locator('.view[data-view="sent"]');

    await expectPage(page.getByText("The reviewer sends it.")).toBeVisible();
    await expectPage(page.getByText("The server stores it.")).toBeHidden();
    await expectPage(typed).toBeVisible();
    await expectPage(sent).toBeHidden();
    await expectPage(dots).toHaveCount(3);
    await expectPage(dots.nth(0)).toHaveAttribute("aria-current", "step");

    await page.getByRole("button", { name: "Step 3", exact: true }).click();

    await expectPage(page.getByText("The agent reads it.")).toBeVisible();
    await expectPage(page.getByText("The reviewer sends it.")).toBeHidden();
    await expectPage(sent).toBeVisible();
    await expectPage(typed).toBeHidden();
    await expectPage(page.locator('.mock [data-box="field"]')).not.toHaveClass(/lit/);
    await expectPage(page.locator('[data-box="inbox"]')).toHaveClass(/lit/);
    await expectPage(dots.nth(2)).toHaveAttribute("aria-current", "step");
    await expectPage(page.locator(".stepper-nav [aria-live]")).toHaveText("Step 3 of 3");

    await page.keyboard.press("ArrowLeft");

    await expectPage(page.getByText("The server stores it.")).toBeVisible();
    await expectPage(sent).toBeVisible();
    await expectPage(dots.nth(1)).toBeFocused();
    expectPage(errors).toEqual([]);
  });

  test("a second story shows its own steps, dots and view from its first step", async () => {
    await page.goto(`file://${await publishPage({ tour: STORIES })}`);
    await page.getByRole("button", { name: "Tour" }).click();
    await page.getByRole("button", { name: "Next" }).click();

    await page.getByRole("button", { name: "The agent is idle" }).click();

    await expectPage(page.getByText("The reviewer sends it while idle.")).toBeVisible();
    await expectPage(page.getByText("The server stores it.")).toBeHidden();
    await expectPage(page.locator(".stepper-dots button")).toHaveCount(2);
    await expectPage(page.locator('.view[data-view="typed"]')).toBeVisible();
    await expectPage(page.locator('.view[data-view="sent"]')).toBeHidden();
    await page.getByRole("button", { name: "Next" }).click();
    await expectPage(page.getByText("The agent answers at once.")).toBeVisible();
    await expectPage(page.locator('.view[data-view="sent"]')).toBeVisible();
    expectPage(errors).toEqual([]);
  });

  test("without the script every step and every view shows", async () => {
    const file = await publishPage({ tour: STORIES });
    const plain = await (await chrome.newContext({ javaScriptEnabled: false })).newPage();
    await plain.goto(`file://${file}`);

    await expectPage(plain.locator(".steps li")).toHaveCount(5);
    for (const step of await plain.locator(".steps li").all()) await expectPage(step).toBeVisible();
    await expectPage(plain.locator('.view[data-view="typed"]')).toBeVisible();
    await expectPage(plain.locator('.view[data-view="sent"]')).toBeVisible();
    await expectPage(plain.locator(".stepper-dots")).toHaveCount(0);
    await expectPage(plain.locator(".contents, .fold, .page-tools")).toHaveCount(0);
    await expectPage(plain.locator(".chapter-strip, .chapter-flags, .chapter-tick")).toHaveCount(0);
    await expectPage(plain.getByText("What changed in Two.")).toBeVisible();
    await expectPage(plain.getByText("What changed in One.")).toBeVisible();
    await plain.context().close();
  });

  test("the stage puts the drawing beside the views, and above them on a phone", async () => {
    await page.goto(`file://${await publishPage({ tour: STORIES })}`);
    await page.getByRole("button", { name: "Tour" }).click();
    const tops = async (): Promise<readonly number[]> =>
      Promise.all(
        [".stage > figure", ".stage > .views"].map(
          async (each) => (await page.locator(each).boundingBox())?.y ?? -1,
        ),
      );

    const [figure, views] = await tops();
    expectPage(figure).toBe(views);

    await page.setViewportSize({ width: 390, height: 800 });
    const [above, below] = await tops();
    expectPage(above).toBeLessThan(below ?? 0);
    const width = await page.evaluate<number>("document.documentElement.scrollWidth");
    expectPage(width).toBeLessThanOrEqual(390);
  });

  test("the contents list names the sections of the level shown, and marks the one being read", async () => {
    const tall = '<div style="height: 2000px"></div>';
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto(`file://${await publishPage({ glance: tall, tour: tall })}`);
    const links = page.locator(".contents a");

    const headings = page.locator("main > section > h2").filter({ visible: true });

    await expectPage(links.filter({ visible: true })).toHaveText([
      "1. The problem",
      "2. Chapters",
      "1 One",
      "2 Two",
    ]);
    await expectPage(headings).toHaveText(["1. The problem", "2. Chapters"]);
    await page.getByRole("button", { name: "Tour" }).click();
    await expectPage(links.filter({ visible: true })).toHaveText([
      "1. The problem",
      "2. How it works",
      "3. Chapters",
      "1 One",
      "2 Two",
    ]);
    await expectPage(headings).toHaveText(["1. The problem", "2. How it works", "3. Chapters"]);

    await page.getByRole("link", { name: "2. How it works" }).click();

    await expectPage(page.locator("#how-it-works h2")).toBeInViewport();
    await expectPage(page.locator(".contents a[aria-current]")).toHaveText("2. How it works");
    await page.getByRole("button", { name: "Deep-dive" }).click();
    await expectPage(headings.last()).toHaveText("4. Check yourself");
    expectPage(errors).toEqual([]);
  });

  test("on a narrow screen the contents list opens from a Contents control", async () => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(`file://${await publishPage({})}`);
    const link = page.getByRole("link", { name: "2. Chapters" });

    await expectPage(link).toBeHidden();
    await page.getByRole("button", { name: "Contents" }).click();
    await expectPage(link).toBeVisible();
    await link.click();

    await expectPage(link).toBeHidden();
    await expectPage(page.getByRole("button", { name: "Contents" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    const width = await page.evaluate<number>("document.documentElement.scrollWidth");
    expectPage(width).toBeLessThanOrEqual(390);
  });

  test("a section folds and unfolds from the control in its heading", async () => {
    await page.goto(`file://${await publishPage({})}`);
    const section = page.getByRole("button", { name: "The problem" });

    await section.click();

    await expectPage(section).toHaveAttribute("aria-expanded", "false");
    await expectPage(page.getByText("Why.")).toBeHidden();
    await expectPage(page.getByRole("heading", { name: "1. The problem" })).toBeVisible();

    await section.click();

    await expectPage(section).toHaveAttribute("aria-expanded", "true");
    await expectPage(page.getByText("Why.")).toBeVisible();
    expectPage(errors).toEqual([]);
  });

  test("one control folds every section, the chapters with theirs, then unfolds them", async () => {
    await page.goto(`file://${await publishPage({})}`);
    await page.getByRole("button", { name: "Tour" }).click();

    await page.getByRole("button", { name: "Fold all" }).click();

    await expectPage(page.getByText("Why.")).toBeHidden();
    await expectPage(page.getByText("Walk.")).toBeHidden();
    await expectPage(page.locator("#chapter-2")).toBeHidden();
    await expectPage(page.locator(".chapter-strip")).toBeHidden();
    await expectPage(page.locator(".fold[aria-expanded='true']")).toHaveCount(0);

    await page.getByRole("button", { name: "Unfold all" }).click();

    await expectPage(page.getByText("Why.")).toBeVisible();
    await expectPage(page.getByText("What changed in Two.")).toBeVisible();
    await expectPage(page.getByRole("button", { name: "Fold all" })).toBeVisible();
  });

  test("a link into a chapter that is not open chooses it, from the page and from an address", async () => {
    const link = '<span data-level="deep-dive"><a href="#files">The files</a></span>';
    const file = await publishPage({ glance: link });
    await page.goto(`file://${file}`);
    await page.getByRole("button", { name: "Deep-dive" }).click();

    await expectPage(page.locator("#files")).toBeHidden();
    await expectPage(page.locator("#care")).toBeVisible();

    await page.getByRole("link", { name: "The files" }).click();

    await expectPage(page.locator("#files")).toBeVisible();
    await expectPage(page.locator("#care")).toBeHidden();
    await expectPage(page.locator(".chapter-strip button").first()).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await page.goto("about:blank");
    await page.goto(`file://${file}#files`);
    await expectPage(page.locator("#files")).toBeVisible();
    expectPage(errors).toEqual([]);
  });

  test("the chapters are a strip of tiles over the one chapter chosen", async () => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto(`file://${await publishPage({})}`);
    const tiles = page.locator(".chapter-strip button");

    await expectPage(tiles).toHaveCount(2);
    await expectPage(tiles.nth(0)).toContainText("One");
    await expectPage(tiles.nth(0)).toContainText("1 file · +1 −1");
    await expectPage(tiles.nth(1)).toHaveAttribute("aria-pressed", "true");
    await expectPage(page.locator("#chapter-2")).toBeVisible();
    await expectPage(page.locator("#chapter-1")).toBeHidden();

    await tiles.nth(0).click();

    await expectPage(tiles.nth(0)).toHaveAttribute("aria-pressed", "true");
    await expectPage(page.locator("#chapter-1")).toBeVisible();
    await expectPage(page.locator("#chapter-2")).toBeHidden();

    await page.keyboard.press("ArrowRight");
    await expectPage(tiles.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expectPage(page.locator("#chapter-2")).toBeVisible();

    await page.getByRole("link", { name: "1 One" }).click();
    await expectPage(page.locator("#chapter-1")).toBeVisible();

    await page.getByRole("button", { name: "Show all chapters" }).click();
    await expectPage(page.locator("#chapter-1")).toBeVisible();
    await expectPage(page.locator("#chapter-2")).toBeVisible();
    expectPage(errors).toEqual([]);
  });

  const FLAGS = [
    '<ol class="look"><li id="look-1"><span class="chip warn">risk</span> The sender trusts the path. <a href="#chapter-2">Chapter 2</a></li></ol>',
    '<ul class="open"><li id="open-1"><span class="chip warn">medium</span> A long file freezes it. <a href="#chapter-2">Chapter 2</a></li></ul>',
  ].join("");

  test("most risk first reorders the chapters, and each keeps its number", async () => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto(`file://${await publishPage({ glance: FLAGS })}`);
    const tiles = page.locator(".chapter-strip button");
    const reading = page.getByRole("button", { name: "Reading order" });
    const risk = page.getByRole("button", { name: "Most risk first" });

    await expectPage(reading).toHaveAttribute("aria-pressed", "true");
    await expectPage(tiles.nth(0)).toContainText("One");
    await expectPage(page.locator(".chapter-strip .chapter-arrow")).toHaveCount(1);

    await risk.click();

    await expectPage(risk).toHaveAttribute("aria-pressed", "true");
    await expectPage(tiles.nth(0)).toContainText("2");
    await expectPage(tiles.nth(0)).toContainText("Two");
    await expectPage(tiles.nth(0)).toContainText("1 look here · 1 open");
    await expectPage(page.locator(".chapter-strip .chapter-arrow")).toHaveCount(0);
    await expectPage(page.locator("section.chapter").first()).toHaveAttribute("id", "chapter-2");

    await page.getByRole("button", { name: "Tour" }).click();

    await expectPage(risk).toHaveAttribute("aria-pressed", "true");
    await expectPage(tiles.nth(0)).toContainText("Two");
    await expectPage(page.locator(".contents a").filter({ hasText: /One|Two/ })).toHaveText([
      "1 One",
      "2 Two",
    ]);

    await reading.click();
    await expectPage(page.locator("section.chapter").first()).toHaveAttribute("id", "chapter-1");
    expectPage(errors).toEqual([]);
  });

  test("a chapter shows the look-here and open items that point at it, copied without their ids", async () => {
    await page.goto(`file://${await publishPage({ glance: FLAGS })}`);
    const flags = page.locator("#chapter-2 .chapter-flags");

    await expectPage(flags).toContainText("Look here");
    await expectPage(flags).toContainText("The sender trusts the path.");
    await expectPage(flags).toContainText("Open here");
    await expectPage(flags).toContainText("A long file freezes it.");
    await expectPage(flags.locator("[id]")).toHaveCount(0);
    await expectPage(flags.locator('a[href="#chapter-2"]')).toHaveCount(0);
    await expectPage(page.locator("#chapter-1 .chapter-flags")).toHaveCount(0);
    expectPage(errors).toEqual([]);
  });

  const MAP =
    '<figure class="chapter-map"><div class="flow"><div class="box" data-chapter="2">Sender</div></div><figcaption>The pieces.</figcaption></figure>';

  test("a map lights the chosen chapter's piece, and a piece chooses its chapter", async () => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.goto(`file://${await publishPage({ map: MAP })}`);
    const piece = page.locator('.chapter-map [data-chapter="2"]');
    const where = page.locator(".chapter-where > .label");

    await expectPage(piece).toHaveClass(/lit/);
    await expectPage(where).toHaveText("Where it sits");
    const [map, chapter] = await Promise.all(
      [".chapter-where", "#chapter-2"].map(
        async (each) => (await page.locator(each).boundingBox())?.y ?? -1,
      ),
    );
    expectPage(map).toBe(chapter);

    await page.locator(".chapter-strip button").first().click();

    await expectPage(piece).not.toHaveClass(/lit/);
    await expectPage(where).toHaveText("Not a piece of the feature");

    await piece.focus();
    await page.keyboard.press("Enter");

    await expectPage(page.locator("#chapter-2")).toBeVisible();
    await expectPage(piece).toHaveAttribute("aria-pressed", "true");
    expectPage(errors).toEqual([]);
  });

  test("a chapter ticked as reviewed dims its tile, and the tick is there on the next visit", async () => {
    const file = await publishPage({});
    await page.goto(`file://${file}`);
    const tile = page.locator(".chapter-strip button").nth(1);

    await expectPage(page.locator(".chapter-reviewed")).toHaveText("0 of 2 reviewed");
    await page.locator("#chapter-2").getByLabel("Reviewed").check();

    await expectPage(tile).toHaveClass(/done/);
    await expectPage(page.locator(".chapter-reviewed")).toHaveText("1 of 2 reviewed");

    await page.reload();

    await expectPage(page.locator(".chapter-strip button").nth(1)).toHaveClass(/done/);
    await expectPage(page.locator("#chapter-2").getByLabel("Reviewed")).toBeChecked();
    expectPage(errors).toEqual([]);
  });

  test("print shows every chapter in reading order, with no strip", async () => {
    await page.goto(`file://${await publishPage({ glance: FLAGS })}`);
    await page.getByRole("button", { name: "Most risk first" }).click();

    await page.emulateMedia({ media: "print" });

    await expectPage(page.locator("#chapter-1")).toBeVisible();
    await expectPage(page.locator("#chapter-2")).toBeVisible();
    await expectPage(page.locator(".chapter-strip")).toBeHidden();
    const tops = await Promise.all(
      ["#chapter-1", "#chapter-2"].map(
        async (each) => (await page.locator(each).boundingBox())?.y ?? -1,
      ),
    );
    expectPage(tops[0]).toBeLessThan(tops[1] ?? 0);
  });

  test("a step list with no items leaves the step-throughs after it working", async () => {
    const steps =
      '<div class="stepper"><ol class="steps"></ol></div><div class="stepper"><ol class="steps"><li>First</li><li>Second</li></ol></div>';
    await page.goto(`file://${await publishPage({ tour: steps })}`);
    await page.getByRole("button", { name: "Tour" }).click();

    await page.getByRole("button", { name: "Next" }).click();

    await expectPage(page.locator(".stepper-nav span")).toHaveText("Step 2 of 2");
    expectPage(errors).toEqual([]);
  });
});

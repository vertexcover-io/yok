import { afterAll, afterEach, beforeAll, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IStorage, processEnv, type State, type WorkflowRun } from "@yok/sdk";
import {
  type Browser,
  type BrowserContextOptions,
  chromium,
  type Locator,
  type Page,
  type Response,
} from "playwright";
import { expect as playwrightExpect } from "playwright/test";
import { seedRun } from "./fake-host.ts";

// What the viewer's browser test files share: the browser and its page, the page helpers, and
// the runs and files their servers are seeded with.

export const ORCHESTRATE = [
  join(import.meta.dir, "..", "..", "cli", "src", "index.ts"),
  "orchestrate",
] as const;

export const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "yok-viewer-e2e-")));
// The yok home a test's question call writes its shim into.
export const QUESTION_HOME = tempDir();

export const DESIGN = [
  "# Design",
  "",
  "Start small and grow.",
  "",
  "## Approach",
  "",
  "Keep one file per run so the page stays simple. A second sentence follows here.",
  "",
].join("\n");

const {
  YOK_SHOTS_OUT: shotsOut,
  YOK_SHOTS_FRAMES: shotsFrames = "",
  // a folder for one video per test, numbered in the order the tests ran
  YOK_E2E_VIDEOS: videosOut,
} = processEnv();

let chrome: Browser;
export let page: Page;
let filmed = 0;

const openPage = async (options: BrowserContextOptions = {}): Promise<Page> => {
  // Bun runs tests in UTC, and the browser would take the machine's zone.
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const recordVideo = videosOut === undefined ? {} : { recordVideo: { dir: videosOut } };
  const context = await chrome.newContext({ timezoneId: timeZone, ...recordVideo, ...options });
  const opened = await context.newPage();
  // Below a test's own limit: Bun closes the browser on a test that passes it, failing the rest.
  opened.setDefaultTimeout(15_000);
  return opened;
};

const closePage = async (): Promise<void> => {
  await page.context().close();
  if (videosOut === undefined) return;
  filmed += 1;
  await page.video()?.saveAs(join(videosOut, `${String(filmed).padStart(3, "0")}.webm`));
  await page.video()?.delete();
};

// Goes on with the test on a phone, which a person touches: a browser of its own, in place of the
// one before.
export const openPhone = async (): Promise<void> => {
  await closePage();
  page = await openPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
};

// Answers the page's request for the diagram library with the repo's own copy.
export const serveMermaid = async (): Promise<void> => {
  await page.route("https://cdn.jsdelivr.net/**", (route) =>
    route.fulfill({
      path: join(import.meta.dir, "../../../node_modules/mermaid/dist/mermaid.min.js"),
      contentType: "text/javascript",
      headers: { "access-control-allow-origin": "*" },
    }),
  );
};

// Called once at the top of a test file: one browser for the file, and every test gets its own
// context, so no tab, storage or viewport leaks from one test into the next.
export const openBrowser = (): void => {
  beforeAll(async () => {
    chrome = await chromium.launch();
  }, 30000);
  afterAll(() => chrome.close());
  beforeEach(async () => {
    page = await openPage();
  });
  afterEach(closePage);
};

// The expect for what the page shows: it looks again until it holds. bun:test's looks once, and so
// fails when the page is slower than the test. The lint rule in scripts/wait-for-page.grit asks for it.
export const expectPage = playwrightExpect.configure({ timeout: 10_000 });

export const evaluate = (js: string): Promise<unknown> => page.evaluate<unknown>(js);

export const until = async (js: string, ms = 5000): Promise<void> => {
  await page.waitForFunction(js, undefined, { timeout: ms }).catch(() => {
    throw new Error(`still false after ${ms}ms: ${js}`);
  });
};

// For what expectPage has no check for, such as how far a page is scrolled, the clipboard or
// localStorage: reads until the answer equals WANTED, and fails with the last one. READ only looks:
// it runs many times. A place on the page is given a SLACK: then a number that near WANTED will do,
// twice in a row, since a place can move for a frame while code is drawn.
export const becomes = async (
  read: () => unknown,
  wanted: unknown,
  { ms = 10_000, slack }: Readonly<{ ms?: number; slack?: number }> = {},
): Promise<void> => {
  const deadline = Date.now() + ms;
  const times = slack === undefined ? 1 : 2;
  let held = 0;
  for (;;) {
    try {
      const found = await read();
      if (slack === undefined) expect(found).toEqual(wanted);
      else expect(Math.abs(Number(found) - Number(wanted))).toBeLessThanOrEqual(slack);
      held += 1;
      if (held === times) return;
    } catch (error) {
      held = 0;
      if (Date.now() > deadline) throw error;
    }
    await Bun.sleep(50);
  }
};

// Polls CHECK in this process, for state the page cannot read, such as a server's or tmux's.
export const waitFor = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(100);
  }
};

// Waits until the page has drawn what it was told before, for a check that nothing changed by it.
export const waitDrawn = (): Promise<void> =>
  page.evaluate(
    () => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(() => drawn()))),
  );

// The same, for an answer to a request of the page.
export const waitUsed = async (answer: Promise<Response>): Promise<void> => {
  await (await answer).finished();
  await waitDrawn();
};

// Scrolls to a line of a diff and waits until it is drawn and coloured, ready for the mouse. The
// colours come from a worker and put every line of the file in anew, which takes away what the mouse
// is over. The scroll is one step, since scrollIntoViewIfNeeded() fails when that happens meanwhile.
export const bringIntoView = async (line: Locator): Promise<void> => {
  const scroll = () => line.evaluate((node) => node.scrollIntoView({ block: "center" }));
  await scroll();
  const isColoured = () =>
    line.evaluate((node) => {
      const file = node.getRootNode();
      if (!(file instanceof ShadowRoot)) throw new Error("not a line of a diff");
      return file.querySelector('[data-line] span[style*="--diffs-token"]') !== null;
    });
  await becomes(isColoured, true);
  await scroll();
  await waitDrawn();
};

// Selects words in the open file, on screen as they are for the person who selects them.
export const selectText = async (inFrame: boolean, text: string): Promise<void> => {
  const doc = inFrame ? "document.querySelector('#htmlFrame').contentDocument" : "document";
  const root = inFrame ? `${doc}.body` : "document.querySelector('#docRoot')";
  await evaluate(`(() => {
    const doc = ${doc}; const root = ${root};
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.data.indexOf(${JSON.stringify(text)});
      if (at === -1) continue;
      n.parentElement.scrollIntoView({ block: "center" });
      const range = doc.createRange();
      range.setStart(n, at); range.setEnd(n, at + ${text.length});
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      return true;
    }
    return false;
  })()`);
};

// Whether this run is asked for a picture of FRAME, a design frame's file name with no extension.
export const isFrameWanted = (frame: string): boolean =>
  shotsOut !== undefined && shotsFrames.split(",").includes(frame);

// A picture of the whole page, once two in a row are the same.
const shootSettled = async (): Promise<Buffer> => {
  const shoot = () => page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
  let [last, next] = [await shoot(), await shoot()];
  for (let tries = 0; tries < 20 && !last.equals(next); tries++) {
    await page.waitForTimeout(250);
    [last, next] = [next, await shoot()];
  }
  return next;
};

const hasCutPane = (): Promise<boolean> =>
  page.evaluate(() =>
    [document.documentElement, ...document.querySelectorAll("main *")].some(
      (node) =>
        node.tagName !== "TEXTAREA" &&
        node.scrollHeight > node.clientHeight + 1 &&
        (node === document.documentElement ||
          ["auto", "scroll"].includes(getComputedStyle(node).overflowY)),
    ),
  );

const fitWindow = async (width: number): Promise<void> => {
  const height = await page.evaluate(() => {
    scrollTo(0, 0);
    return document.documentElement.scrollHeight;
  });
  await page.setViewportSize({ width, height });
};

// Saves the whole page as it stands, for qa to put beside the design: YOK_SHOTS_OUT/WIDTH/FRAME.png,
// with the width in points beside it. KEEPS_WINDOW leaves the panes as this window shows them, for a
// frame that draws one part of a long pane.
export const capture = async (frame: string, keepsWindow = false): Promise<void> => {
  const width = page.viewportSize()?.width;
  if (shotsOut === undefined || width === undefined) return;
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.mouse.move(0, 0);
  // The window ends as tall as the page, as the frames are drawn, so the pinned menu reaches its
  // end. Panes that take their height from the window keep the one they have first: in a phone's
  // own window, or on a desktop in one tall enough to show them whole.
  if (width > 760 && !keepsWindow) {
    await shootSettled();
    // each fit makes the panes taller, and the page with them
    for (let tries = 0; tries < 8 && (await hasCutPane()); tries++) await fitWindow(width);
  }
  // Code off screen counts with a guessed height until it is drawn. No picture is taken before the
  // panes are fixed: a whole-page one makes the window taller, which moves what a pane shows.
  await page.evaluate(async () => {
    for (let frame = 0; frame < 10; frame++) await new Promise(requestAnimationFrame);
  });
  await page.evaluate(() => {
    const scrolls = (node: Element) =>
      ["auto", "scroll"].includes(getComputedStyle(node).overflowY);
    const panes = [...document.querySelectorAll<HTMLElement>("main *")].filter(
      (node) =>
        node.className === "terminal-pane" || (node.tagName !== "TEXTAREA" && scrolls(node)),
    );
    for (const [pane, height] of panes.map((node) => [node, node.offsetHeight] as const)) {
      if (height > 0) Object.assign(pane.style, { height: `${height}px`, maxHeight: "none" });
    }
  });
  await fitWindow(width);
  const next = await shootSettled();
  const folder = join(shotsOut, String(width));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${frame}.png`), next);
  writeFileSync(join(folder, "width.txt"), String(width));
};

// The + beside the words selected in the open file, once it shows.
export const wordsPlus = () => page.getByRole("button", { name: "Comment on the selected words" });

// Stores the run afresh, with STATE or none: a seeded state starts at event 0, so events left
// from another test would replay onto it.
export const storeRun = async (
  storage: IStorage,
  run: WorkflowRun,
  state?: State,
  files: readonly string[] = [],
): Promise<void> => {
  await storage.runs.removeRun(run.id);
  await seedRun(storage, run, state, files);
};

import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IStorage, State, WorkflowRun } from "@yok/sdk";
import { type Browser, chromium, type Page } from "playwright";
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

let chrome: Browser;
export let page: Page;

// Called once at the top of a test file: one browser for the file, and every test gets its own
// context, so no tab, storage or viewport leaks from one test into the next.
export const openBrowser = (): void => {
  beforeAll(async () => {
    chrome = await chromium.launch();
  }, 30000);
  afterAll(() => chrome.close());
  beforeEach(async () => {
    page = await (await chrome.newContext()).newPage();
  });
  afterEach(() => page.context().close());
};

export const evaluate = (js: string): Promise<unknown> => page.evaluate<unknown>(js);

export const until = async (js: string, ms = 5000): Promise<void> => {
  await page.waitForFunction(js, undefined, { timeout: ms }).catch(() => {
    throw new Error(`still false after ${ms}ms: ${js}`);
  });
};

// Polls CHECK in this process, for state the page cannot read, such as a server's or tmux's.
export const waitFor = async (check: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(100);
  }
};

export const selectText = async (inFrame: boolean, text: string): Promise<void> => {
  const doc = inFrame ? "document.querySelector('#htmlFrame').contentDocument" : "document";
  const root = inFrame ? `${doc}.body` : "document.querySelector('#docRoot')";
  await evaluate(`(() => {
    const doc = ${doc}; const root = ${root};
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = n.data.indexOf(${JSON.stringify(text)});
      if (at === -1) continue;
      const range = doc.createRange();
      range.setStart(n, at); range.setEnd(n, at + ${text.length});
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      return true;
    }
    return false;
  })()`);
};

export const barShown = "!document.querySelector('#selbar').hidden";
export const commenting = "document.querySelector('#docPane').classList.contains('commenting')";

export const ensureCommentMode = async (): Promise<void> => {
  if ((await evaluate(commenting)) !== true) await page.click("#modeBtn");
  await until(commenting);
};

// Stores the run afresh, with STATE or none: a seeded state starts at event 0, so events left
// from another test would replay onto it.
export const storeRun = async (
  storage: IStorage,
  run: WorkflowRun,
  state?: State,
): Promise<void> => {
  await storage.runs.removeRun(run.id);
  await seedRun(storage, run, state);
};

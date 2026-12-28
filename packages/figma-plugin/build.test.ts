import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { unzipSync } from "fflate";
import { type Browser, chromium, type Page } from "playwright";
import { build } from "./build.ts";
import type { Manifest } from "./format.ts";

const DIST = mkdtempSync(join(tmpdir(), "figma-dist-"));

// The manifest is source; everything under dist/ is read from the temp build folder.
const read = (path: string): Promise<string> =>
  readFile(
    path.startsWith("dist/") ? join(DIST, path.slice("dist/".length)) : join(import.meta.dir, path),
    "utf8",
  );

// The build runs once, before every test here: the tests below drive what it wrote.
beforeAll(() => build(DIST), 60_000);
afterAll(() => rmSync(DIST, { recursive: true, force: true }));

test("SC8: the build writes the plugin bundle the manifest names, the window with its script inlined, and a run-code bundle under 50,000 characters", async () => {
  const manifest: unknown = JSON.parse(await read("manifest.json"));
  expect(manifest).toMatchObject({ main: "dist/code.js", ui: "dist/ui.html" });
  expect((await read("dist/code.js")).length).toBeGreaterThan(0);

  const page = await read("dist/ui.html");
  expect(page.match(/<script>/g)).toHaveLength(1);
  expect(page).not.toContain("<!-- ui.js -->");

  expect((await read("dist/run-code.js")).length).toBeLessThan(50_000);
});

type Node = { [key: string]: unknown; parent: Node | null; children?: Node[] };

// A file with one page holding 375 x 812 frames (Home by default), shaped like Figma's nodes.
const homeFile = (names: readonly string[] = ["Home"]): Node => {
  const tree = (props: Record<string, unknown>, children: Node[] = []): Node => {
    const node: Node = {
      visible: true,
      x: 0,
      y: 0,
      width: 375,
      height: 812,
      ...props,
      parent: null,
    };
    node.children = children;
    node.findAll = () => [];
    for (const child of children) child.parent = node;
    return node;
  };
  const frames = names.map((name, index) =>
    tree({
      id: `1:${index + 1}`,
      type: "FRAME",
      name,
      resolvedVariableModes: {},
      fills: [],
      fillStyleId: "",
      strokes: [],
      exportAsync: async () => new Uint8Array([137, 80, 78, 71]),
    }),
  );
  const page = tree(
    { id: "0:1", type: "PAGE", name: "Page 1", flowStartingPoints: [], loadAsync: async () => {} },
    frames,
  );
  return tree({ id: "0:0", type: "DOCUMENT", name: "Sample App" }, [page]);
};

// A `figma` global for a bundle: it records what the bundle posts to its window and the
// handlers it registers.
const fakeFigma = (root: Node, selection: readonly Node[] = []) => {
  const posted: Record<string, unknown>[] = [];
  const sizes: [number, number][] = [];
  const ui: {
    postMessage: (m: Record<string, unknown>) => void;
    resize: (width: number, height: number) => void;
    onmessage?: (m: unknown) => void;
  } = {
    postMessage: (message) => posted.push(message),
    resize: (width, height) => sizes.push([width, height]),
  };
  const figma = {
    root,
    currentPage: { selection },
    ui,
    showUI: () => {},
    on: (_event: string, _handler: () => void) => {},
    base64Encode: (bytes: Uint8Array) => Buffer.from(bytes).toString("base64"),
    getNodeByIdAsync: async (id: string) =>
      [root, ...(root.children ?? []), ...(root.children?.[0]?.children ?? [])].find(
        (node) => node.id === id,
      ) ?? null,
  };
  return { figma, posted, ui, sizes };
};

const HOME = [{ id: "1:1", name: "Home", group: "Page 1", width: 375, height: 812 }];

const until = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await Bun.sleep(5);
};

describe("dist/code.js against a fake figma", () => {
  test("it sizes the window to the height its content asks for, within 100 to 480", async () => {
    const { figma, ui, sizes } = fakeFigma(homeFile());
    vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));

    for (const height of [137, 20, 2000]) ui.onmessage?.({ type: "height", height });

    expect(sizes).toEqual([
      [320, 137],
      [320, 100],
      [320, 480],
    ]);
  });

  test("it posts the scope on start, and on Export the progress, the screen's file and the result", async () => {
    const { figma, posted, ui } = fakeFigma(homeFile());
    vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));
    await until(() => posted.length > 0);
    expect(posted).toEqual([{ type: "scope", whole: true, pages: 1, screens: HOME }]);

    ui.onmessage?.({ type: "export", exclude: [] });
    await until(() => posted.some((m) => m.type === "done" || m.type === "error"));

    expect(posted.slice(1).map((m) => [m.type, m.path ?? m.root ?? m.done])).toEqual([
      ["start", "Sample-App"],
      ["progress", 0],
      ["file", "screens/1-1.png"],
      ["file", "nodes/1-1.json"],
      ["progress", 1],
      ...[
        "canvas.json",
        "styles.json",
        "variables.json",
        "components.json",
        "notes.json",
        "links.json",
        "manifest.json",
      ].map((path) => ["file", path]),
      ["done", "Sample-App"],
    ]);
    expect(posted.at(-1)).toMatchObject({
      manifest: { file: "Sample App", screens: [{ id: "1:1" }] },
      counts: { screens: 1 },
    });
  });

  test("a screen left out of the list is not exported, and the rest are", async () => {
    const { figma, posted, ui } = fakeFigma(homeFile(["Home", "Profile"]));
    vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));
    await until(() => posted.length > 0);

    ui.onmessage?.({ type: "export", exclude: ["1:1"] });
    await until(() => posted.some((m) => m.type === "done" || m.type === "error"));

    expect(
      posted.filter((m) => m.type === "file" && String(m.path).startsWith("screens/")),
    ).toMatchObject([{ path: "screens/1-2.png" }]);
  });

  test("leaving every screen out exports nothing, rather than the whole file", async () => {
    const { figma, posted, ui } = fakeFigma(homeFile());
    vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));
    await until(() => posted.length > 0);

    ui.onmessage?.({ type: "export", exclude: ["1:1"] });
    await until(() => posted.some((m) => m.type === "error"));

    expect(posted.map((m) => m.type)).toEqual(["scope", "error"]);
  });

  test("Cancel stops the export before its next screen and says so", async () => {
    const { figma, posted, ui } = fakeFigma(homeFile());
    vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));
    await until(() => posted.length > 0);

    ui.onmessage?.({ type: "export", exclude: [] });
    ui.onmessage?.({ type: "cancel" });
    await until(() => posted.some((m) => ["done", "error", "cancelled"].includes(String(m.type))));

    expect(posted.map((m) => m.type)).toEqual(["scope", "start", "cancelled"]);
  });
});

test("a selection made while the whole file's scope is still being read is the scope the window shows last", async () => {
  const root = homeFile();
  const [page] = root.children ?? [];
  const [home] = page?.children ?? [];
  let pagesLoaded = () => {};
  if (page !== undefined) {
    page.loadAsync = () => new Promise<void>((resolve) => (pagesLoaded = resolve));
  }
  const { figma, posted } = fakeFigma(root);
  const handlers = new Map<string, () => void>();
  figma.on = (event: string, handler: () => void) => void handlers.set(event, handler);
  vm.runInContext(await read("dist/code.js"), vm.createContext({ figma, __html__: "" }));

  figma.currentPage.selection = home === undefined ? [] : [home];
  handlers.get("selectionchange")?.();
  await until(() => posted.length > 0);
  pagesLoaded();
  await Bun.sleep(20);

  expect(posted.at(-1)).toEqual({ type: "scope", whole: false, pages: 1, screens: HOME });
});

test("both bundles set skipInvisibleInstanceChildren, so Design and Dev Mode read the same layers", async () => {
  const set = await Promise.all(
    ["dist/code.js", "dist/run-code.js"].map(async (bundle) => {
      const { figma } = fakeFigma(homeFile());
      vm.runInContext(await read(bundle), vm.createContext({ figma, __html__: "" }));
      return Reflect.get(figma, "skipInvisibleInstanceChildren");
    }),
  );

  expect(set).toEqual([true, true]);
});

describe("dist/run-code.js against a fake figma", () => {
  const run = async (root: Node, call: string) => {
    const context = vm.createContext({ figma: fakeFigma(root).figma });
    vm.runInContext(await read("dist/run-code.js"), context);
    return vm.runInContext(call, context);
  };

  test("an id that names no layer, or names a page, is refused, naming it, and a layer's page is loaded first", async () => {
    const root = homeFile();
    const loads: string[] = [];
    const [page] = root.children ?? [];
    if (page !== undefined) page.loadAsync = async () => void loads.push(String(page.id));

    const unknown = String(await run(root, 'yokExport(["9:9"])').catch((e: unknown) => e));
    const pageId = String(await run(root, 'yokExport(["0:1"])').catch((e: unknown) => e));
    const home = await run(root, 'yokExport(["1:1"])');

    expect(unknown).toContain("9:9");
    expect(pageId).toContain("0:1");
    expect(home.manifest.screens.map((screen: { id: string }) => screen.id)).toEqual(["1:1"]);
    expect(loads).toEqual(["0:1"]);
  });

  test("yokExport with no ids exports the whole file and, asked for data, returns each file's bytes", async () => {
    const { figma } = fakeFigma(homeFile());
    const context = vm.createContext({ figma });
    vm.runInContext(await read("dist/run-code.js"), context);

    const result = await vm.runInContext("yokExport([], true)", context);

    expect(result.manifest.scope).toBe("file");
    expect(result.files[0]).toEqual({
      path: "screens/1-1.png",
      bytes: 4,
      base64: Buffer.from([137, 80, 78, 71]).toString("base64"),
    });
    const manifest = result.files.find((file: { path: string }) => file.path === "manifest.json");
    expect(JSON.parse(manifest.text)).toEqual(result.manifest);
  });

  test("yokExport not asked for data encodes no file, and lists each file's path and size", async () => {
    const { figma } = fakeFigma(homeFile());
    const encoded: number[] = [];
    figma.base64Encode = (bytes) => String(encoded.push(bytes.length));
    const context = vm.createContext({ figma });
    vm.runInContext(await read("dist/run-code.js"), context);

    const result = await vm.runInContext("yokExport()", context);

    expect(encoded).toEqual([]);
    expect(result.files[0]).toEqual({ path: "screens/1-1.png", bytes: 4 });
    expect(result.files.map((file: object) => Object.keys(file))).toEqual(
      result.files.map(() => ["path", "bytes"]),
    );
  });
});

describe("dist/ui.html in a browser", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(() => browser.close());

  const send = (message: unknown) =>
    page.evaluate((m) => window.postMessage({ pluginMessage: m }, "*"), message);
  const text = (selector: string) => page.locator(selector).textContent();
  const exportOn = () =>
    page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#export")?.disabled);

  // A fresh window that records every message it sends to the plugin.
  const open = async (): Promise<void> => {
    page = await browser.newPage();
    await page.setContent(await read("dist/ui.html"));
    await page.evaluate(() => {
      Object.assign(window, { sent: [] });
      window.addEventListener("message", (event) => {
        const message = event.data?.pluginMessage;
        if (message?.type === "export" || message?.type === "cancel") {
          (Reflect.get(window, "sent") as unknown[]).push(message);
        }
      });
    });
  };
  const sent = () =>
    page.evaluate(() => Reflect.get(window, "sent") as { type: string; exclude?: string[] }[]);

  const screens = (count: number, group = "Page 1") =>
    Array.from({ length: count }, (_, index) => ({
      id: `1:${index + 1}`,
      name: `Screen ${index + 1}`,
      group,
      width: 390,
      height: 844,
    }));
  const scope = (count: number, whole = true) => ({
    type: "scope",
    whole,
    pages: 2,
    screens: screens(count),
  });

  const doneWith = (annotations: Manifest["annotations"]) => {
    const manifest: Manifest = {
      format: "yok-figma-export",
      version: 1,
      file: "Sample App",
      exported_at: "2026-12-03T10:00:00.000Z",
      scope: "file",
      annotations,
      note_label: "Note",
      pages: [{ id: "0:1", name: "Page 1" }],
      sections: [],
      screens: [],
    };
    const counts = {
      screens: 1,
      icons: 0,
      images: 0,
      components: 0,
      styles: 0,
      variables: 0,
      starts: 0,
      reactions: 0,
      notes: 0,
    };
    return { type: "done", root: "Sample-App", manifest, counts };
  };
  const done = doneWith("read");

  // Export pressed and finished; the zip saves itself, so the download is awaited with it.
  const exportAndFinish = async (message: unknown = done) => {
    await exportOn();
    await page.click("#export");
    await send({ type: "start", root: "Sample-App" });
    const [download] = await Promise.all([page.waitForEvent("download"), send(message)]);
    return download;
  };

  test("it lists the screens under their page with their size, and says how many will be exported", async () => {
    await open();
    await send(scope(3));
    await exportOn();

    expect(await text("#scope")).toBe("Whole file · 2 pages · 3 screens");
    expect(await text(".group-row")).toBe("Page 13");
    expect(await page.locator(".screen").allTextContents()).toEqual([
      "Screen 1390×844",
      "Screen 2390×844",
      "Screen 3390×844",
    ]);
    expect(await text("#selected")).toBe("All 3 screens");
  });

  test("a screen unticked is left out of the export, and a page unticked leaves out all of its screens", async () => {
    await open();
    await send(scope(3));
    await exportOn();

    await page.locator('.screen input[data-id="1:2"]').uncheck();
    expect(await text("#selected")).toBe("2 of 3 screens");
    await page.click("#export");
    await page.waitForFunction(() => (Reflect.get(window, "sent") as unknown[]).length === 1);
    expect((await sent()).at(-1)).toEqual({ type: "export", exclude: ["1:2"] });

    await send({ type: "cancelled" });
    await page.waitForSelector("#notice:not([hidden])");
    // Half ticked while one screen is out: the first click takes the whole page back in.
    await page.locator(".group-row input").check();
    expect(await text("#selected")).toBe("All 3 screens");
    await page.locator(".group-row input").uncheck();
    expect(await text("#selected")).toBe("0 of 3 screens");
    expect(await page.locator("#export").isDisabled()).toBe(true);
  });

  test("a file with many screens opens with its pages folded, and a page opens on a click", async () => {
    await open();
    await send(scope(20));
    await exportOn();
    expect(await page.locator(".screen").count()).toBe(0);

    await page.click(".toggle");

    expect(await page.locator(".screen").count()).toBe(20);
  });

  test("a selection with no screens explains what to select instead of showing an error", async () => {
    await open();
    await send(scope(0, false));

    await page.waitForSelector("#hint:not([hidden])");
    expect(await text("#hint")).toContain("Select frames or sections");
    expect(await page.locator("#error").isHidden()).toBe(true);
    expect(await page.locator("#export").isDisabled()).toBe(true);
  });

  test("while it exports it names the screen it is on, shows the time, and offers Cancel", async () => {
    await open();
    await send(scope(3));
    await exportOn();
    await page.click("#export");
    await send({ type: "start", root: "Sample-App" });
    await send({ type: "progress", done: 1, total: 3 });
    await page.waitForFunction(
      () => document.querySelector("#progress-text")?.textContent !== "Starting",
    );

    expect(await text("#progress-text")).toBe("2 of 3 · Page 1 / Screen 2");
    expect(await text("#elapsed")).toBe("0:00");
    expect(await page.locator("#export").isVisible()).toBe(false);

    await page.click("#cancel");
    await page.waitForFunction(() => (Reflect.get(window, "sent") as unknown[]).length === 2);
    expect((await sent()).at(-1)).toEqual({ type: "cancel" });
    await send({ type: "cancelled" });
    await page.waitForSelector("#notice:not([hidden])");
    expect(await text("#notice")).toBe("Export cancelled. Nothing was saved.");
    expect(await page.locator("#export").isEnabled()).toBe(true);
  });

  test("a selection change during an export updates the scope but leaves Export off until it ends", async () => {
    await open();
    await send(scope(3));
    await exportOn();
    await page.click("#export");

    await send(scope(1, false));
    await page.waitForFunction(
      () => document.querySelector("#scope")?.textContent === "Selection · 1 screen",
    );
    expect(await page.locator("#export").isDisabled()).toBe(true);

    await send({ type: "start", root: "Sample-App" });
    await Promise.all([page.waitForEvent("download"), send(done)]);
    await exportOn();
  });

  test("a selection with no screens made during an export leaves Export off after it ends, done or failed", async () => {
    for (const end of [done, { type: "error", message: "exportAsync failed" }]) {
      await open();
      await send(scope(3));
      await exportOn();
      await page.click("#export");
      await send(scope(0, false));
      await send({ type: "start", root: "Sample-App" });

      await send(end);
      await page.waitForSelector(
        end.type === "done" ? "#ready:not([hidden])" : "#error:not([hidden])",
      );

      expect(await page.locator("#export").isDisabled()).toBe(true);
    }
  });

  test("a failure names the screen it stopped at, says nothing was saved, and Export retries it", async () => {
    await open();
    await send(scope(2));
    await exportOn();
    await page.click("#export");
    await send({ type: "progress", done: 1, total: 2 });
    await send({ type: "error", message: "exportAsync failed" });
    await page.waitForSelector("#error:not([hidden])");

    expect(await text("#error")).toContain("Nothing was saved");
    expect(await text("#error-text")).toBe(
      "Stopped at screen 2 of 2, Page 1 / Screen 2: exportAsync failed. Untick that screen to export the rest.",
    );

    await page.click("#export");

    expect(await page.locator("#error").isHidden()).toBe(true);
    expect(await page.locator("#bar").evaluate((bar: HTMLElement) => bar.style.width)).toBe("0%");
  });

  test("it asks for a taller window when a long error appears", async () => {
    await open();
    await page.evaluate(() => {
      Object.assign(window, { heights: [] });
      window.addEventListener("message", (event) => {
        if (event.data?.pluginMessage?.type === "height") {
          (Reflect.get(window, "heights") as number[]).push(event.data.pluginMessage.height);
        }
      });
    });
    await send(scope(2));
    const idle = await page.evaluate(() => document.body.scrollHeight);

    await send({ type: "error", message: "Figma could not export a layer. ".repeat(6) });

    await page.waitForFunction(
      (start) => ((Reflect.get(window, "heights") as number[]).at(-1) ?? 0) > start + 40,
      idle,
    );
  });

  test("folding a page back shrinks the window to its first height, even when the page is stretched to the window", async () => {
    page = await browser.newPage({ viewport: { width: 320, height: 160 } });
    const asked: number[] = [];
    await page.exposeFunction("asked", async (height: number) => {
      asked.push(height);
      await page.setViewportSize({ width: 320, height: Math.min(Math.max(height, 100), 480) });
    });
    const html = (await read("dist/ui.html")).replace(
      "</head>",
      "<style>html, body { height: 100% }</style></head>",
    );
    await page.setContent(html);
    await page.evaluate(() =>
      window.addEventListener("message", (event) => {
        if (event.data?.pluginMessage?.type === "height") {
          Reflect.get(window, "asked")(event.data.pluginMessage.height);
        }
      }),
    );
    await send({ ...scope(20), screens: screens(20) });
    const settled = async () => {
      await page.waitForTimeout(150);
      return asked.at(-1);
    };
    const folded = await settled();

    await page.click(".toggle");
    const open = await settled();
    await page.click(".toggle");

    expect(open).toBeGreaterThan(folded ?? 0);
    expect(await settled()).toBe(folded);
  });

  test("when done it saves the zip by itself, named for the file and day, and says what it holds", async () => {
    await open();
    await send(scope(3));
    await exportOn();
    await page.click("#export");
    await send({ type: "start", root: "Sample-App" });
    await send({ type: "progress", done: 0, total: 1 });
    await send({ type: "file", path: "screens/1-1.png", data: new Uint8Array([1, 2, 3]) });
    await send({ type: "file", path: "manifest.json", data: JSON.stringify(done.manifest) });
    const [download] = await Promise.all([page.waitForEvent("download"), send(done)]);

    expect(download.suggestedFilename()).toBe("Sample-App-2026-12-03.zip");
    const entries = unzipSync(new Uint8Array(await Bun.file(await download.path()).arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      "Sample-App/manifest.json",
      "Sample-App/screens/1-1.png",
    ]);
    expect(await text("#file-name")).toBe("Sample-App-2026-12-03.zip");
    expect(await text("#file-meta")).toMatch(/^\d+ KB$/);
    expect(await page.locator("#counts dt").allTextContents()).toEqual([
      "Screens",
      "Icons",
      "Images",
      "Components",
      "Styles and variables",
      "Prototype flows",
      "Notes",
    ]);
    expect(await page.locator("#counts dd").allTextContents()).toEqual([
      "1",
      "0",
      "0",
      "0",
      "0",
      "None",
      "0",
    ]);
    expect(await page.locator("#warning").isHidden()).toBe(true);
    expect(await page.locator("#again").isVisible()).toBe(true);
  });

  test("when Dev Mode annotations could not be read, the done view warns that they are missing", async () => {
    await open();
    await send(scope(1));
    await exportAndFinish(doneWith("refused"));

    expect(await page.locator("#warning").isVisible()).toBe(true);
  });

  test("Download again holds one copy of the zip, and the next export lets that copy go", async () => {
    await open();
    await page.evaluate(() => {
      const made: string[] = [];
      const freed: string[] = [];
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = create(blob);
        made.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        freed.push(url);
        revoke(url);
      };
      Object.assign(window, { made, freed });
    });
    const urls = () =>
      page.evaluate(() => ({
        made: Reflect.get(window, "made"),
        freed: Reflect.get(window, "freed"),
      }));
    await send(scope(1));
    await exportAndFinish();

    for (const _ of [1, 2]) {
      await Promise.all([page.waitForEvent("download"), page.click("#save")]);
    }
    const saved = await urls();
    expect(saved.made).toHaveLength(1);
    await page.click("#again");
    await page.click("#export");
    await send({ type: "start", root: "Sample-App" });
    await page.waitForFunction(() => Reflect.get(window, "freed").length > 0);

    expect((await urls()).freed).toEqual(saved.made);
  });
});

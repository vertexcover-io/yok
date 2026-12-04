import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";
import { unzipSync } from "fflate";
import { type Browser, chromium, type Page } from "playwright";
import { build } from "./build.ts";
import { buildSpec } from "./spec.ts";

const read = (path: string): Promise<string> => readFile(join(import.meta.dir, path), "utf8");

// The build runs once, before every test here: the tests below drive what it wrote.
beforeAll(() => build(), 60_000);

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

// A file with one page holding one 375 x 812 frame, Home, shaped like Figma's nodes.
const homeFile = (): Node => {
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
  const home = tree({
    id: "1:1",
    type: "FRAME",
    name: "Home",
    resolvedVariableModes: {},
    fills: [],
    fillStyleId: "",
    strokes: [],
    exportAsync: async () => new Uint8Array([137, 80, 78, 71]),
  });
  const page = tree(
    { id: "0:1", type: "PAGE", name: "Page 1", flowStartingPoints: [], loadAsync: async () => {} },
    [home],
  );
  return tree({ id: "0:0", type: "DOCUMENT", name: "Logo Maker" }, [page]);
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
    expect(posted).toEqual([{ type: "scope", whole: true, pages: 1, screens: 1 }]);

    ui.onmessage?.("export");
    await until(() => posted.some((m) => m.type === "done" || m.type === "error"));

    expect(posted.slice(1).map((m) => [m.type, m.path ?? m.root ?? m.done])).toEqual([
      ["start", "Logo-Maker"],
      ["progress", 0],
      ["file", "screens/001-Home.png"],
      ["progress", 1],
      ["done", "Logo-Maker"],
    ]);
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

  expect(posted.at(-1)).toEqual({ type: "scope", whole: false, pages: 1, screens: 1 });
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
    expect(home.spec.screens.map((screen: { node: string }) => screen.node)).toEqual(["1:1"]);
    expect(loads).toEqual(["0:1"]);
  });

  test("yokExport with no ids exports the whole file and, asked for data, returns each file's bytes", async () => {
    const { figma } = fakeFigma(homeFile());
    const context = vm.createContext({ figma });
    vm.runInContext(await read("dist/run-code.js"), context);

    const result = await vm.runInContext("yokExport([], true)", context);

    expect(result.spec.meta.scope).toBe("file");
    expect(result.files).toEqual([
      {
        path: "screens/001-Home.png",
        bytes: 4,
        base64: Buffer.from([137, 80, 78, 71]).toString("base64"),
      },
    ]);
  });

  test("yokExport not asked for data encodes no file, and lists each file's path and size", async () => {
    const { figma } = fakeFigma(homeFile());
    const encoded: number[] = [];
    figma.base64Encode = (bytes) => String(encoded.push(bytes.length));
    const context = vm.createContext({ figma });
    vm.runInContext(await read("dist/run-code.js"), context);

    const result = await vm.runInContext("yokExport()", context);

    expect(encoded).toEqual([]);
    expect(result.files).toEqual([{ path: "screens/001-Home.png", bytes: 4 }]);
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
  const text = (id: string) => page.locator(`#${id}`).textContent();

  // A fresh window that counts the Export requests it sends to the plugin.
  const open = async (): Promise<void> => {
    page = await browser.newPage();
    await page.setContent(await read("dist/ui.html"));
    await page.evaluate(() => {
      Object.assign(window, { exportsSent: 0 });
      window.addEventListener("message", (event) => {
        if (event.data?.pluginMessage === "export") {
          Object.assign(window, { exportsSent: Number(Reflect.get(window, "exportsSent")) + 1 });
        }
      });
    });
  };

  const spec = buildSpec({
    file: "Logo Maker",
    exportedAt: "2026-12-03T10:00:00.000Z",
    scope: "file",
    pages: [{ id: "0:1", name: "Page 1" }],
    sections: [],
    screens: [],
    properties: {},
    icons: {},
    images: {},
    components: {},
    flows: { starts: [], links: [] },
    notes: [],
    annotations: "read",
  });

  test("a selection change during an export updates the scope text but leaves Export off until the export ends", async () => {
    await open();
    await send({ type: "scope", whole: true, pages: 1, screens: 3 });
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
    );
    await page.click("#export");

    await send({ type: "scope", whole: false, pages: 1, screens: 1 });
    await page.waitForFunction(
      () => document.querySelector("#scope")?.textContent === "Selection · 1 screen",
    );
    expect(await page.locator("#export").isDisabled()).toBe(true);

    await send({ type: "start", root: "Logo-Maker" });
    await send({ type: "done", root: "Logo-Maker", spec });
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
    );
  });

  test("a selection with no screens made during an export leaves Export off after it ends, done or failed", async () => {
    for (const end of [
      { type: "done", root: "Logo-Maker", spec },
      { type: "error", message: "exportAsync failed" },
    ]) {
      await open();
      await send({ type: "scope", whole: true, pages: 1, screens: 3 });
      await page.waitForFunction(
        () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
      );
      await page.click("#export");
      await send({ type: "scope", whole: false, pages: 1, screens: 0 });
      await send({ type: "start", root: "Logo-Maker" });

      await send(end);
      await page.waitForSelector(
        end.type === "done" ? "#ready:not([hidden])" : "#error:not([hidden])",
      );

      expect(await page.locator("#export").isDisabled()).toBe(true);
    }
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
    await send({ type: "scope", whole: true, pages: 1, screens: 2 });
    const idle = await page.evaluate(() => document.body.scrollHeight);

    await send({ type: "error", message: "Figma could not export a layer. ".repeat(6) });

    await page.waitForFunction(
      (start) => ((Reflect.get(window, "heights") as number[]).at(-1) ?? 0) > start + 40,
      idle,
    );
  });

  test("a retry after a failed export clears the error and starts the progress bar again", async () => {
    await open();
    await send({ type: "scope", whole: true, pages: 1, screens: 2 });
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
    );
    await page.click("#export");
    await send({ type: "progress", done: 1, total: 2 });
    await send({ type: "error", message: "exportAsync failed" });
    await page.waitForSelector("#error:not([hidden])");

    await page.click("#export");

    expect(await page.locator("#error").isHidden()).toBe(true);
    expect(await page.locator("#bar").evaluate((bar: HTMLElement) => bar.style.width)).toBe("0%");
  });

  test("it shows the scope, asks the plugin to export, and saves a zip of the files it was sent", async () => {
    await open();
    await send({ type: "scope", whole: true, pages: 2, screens: 3 });
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
    );
    expect(await text("scope")).toBe("Whole file · 2 pages · 3 screens");

    await page.click("#export");
    await page.waitForFunction(() => Reflect.get(window, "exportsSent") === 1);
    await send({ type: "start", root: "Logo-Maker" });
    await send({ type: "progress", done: 0, total: 1 });
    await send({ type: "file", path: "screens/001-Home.png", data: new Uint8Array([1, 2, 3]) });
    await send({ type: "done", root: "Logo-Maker", spec });
    await page.waitForSelector("#ready:not([hidden])");
    expect(await text("counts")).toBe("Ready · 1 screen · 0 icons · 0 images");

    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#save")]);
    const path = await download.path();
    const entries = unzipSync(new Uint8Array(await Bun.file(path).arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual([
      "Logo-Maker/screens/001-Home.png",
      "Logo-Maker/spec.yaml",
    ]);
    expect(download.suggestedFilename()).toBe("Logo-Maker.zip");
  });

  test("Save clicked twice holds one copy of the zip, and the next export lets that copy go", async () => {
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
    await send({ type: "scope", whole: true, pages: 1, screens: 1 });
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#export")?.disabled,
    );
    await page.click("#export");
    await send({ type: "start", root: "Logo-Maker" });
    await send({ type: "done", root: "Logo-Maker", spec });
    await page.waitForSelector("#ready:not([hidden])");

    for (const _ of [1, 2]) {
      await Promise.all([page.waitForEvent("download"), page.click("#save")]);
    }
    const saved = await urls();
    expect(saved.made).toHaveLength(1);
    await page.click("#export");
    await send({ type: "start", root: "Logo-Maker" });
    await page.waitForFunction(() => Reflect.get(window, "freed").length > 0);

    expect((await urls()).freed).toEqual(saved.made);
  });
});

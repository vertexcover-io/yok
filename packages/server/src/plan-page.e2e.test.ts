import { beforeEach, describe, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPlanPage, repoFiles } from "@yok/core";
import { expectPage, openBrowser, page, serveMermaid, tempDir } from "./test-browser.ts";

openBrowser();

const DARK = { bg: "rgb(26, 26, 26)", panel: "rgb(36, 36, 36)", fg: "rgb(237, 237, 237)" };
const LIGHT = { bg: "rgb(246, 246, 244)", panel: "rgb(255, 255, 255)", fg: "rgb(19, 19, 19)" };

const diagram = (source: string): string => `\`\`\`mermaid\n${source}\n\`\`\`\n`;
const flow = (from: string, to: string): string => diagram(`flowchart LR\n  ${from} --> ${to}`);

const planFile = async (overview = flow("Browser", "Server")): Promise<string> => {
  const artifacts = tempDir();
  mkdirSync(join(artifacts, "phases"));
  writeFileSync(join(artifacts, "plan.md"), `# Plan: Export\n\n## Flow\n\n${overview}`);
  writeFileSync(
    join(artifacts, "phases/phase-1.md"),
    `# Phase 1: First\n\n## Goal\n\n${flow("Queue", "Worker")}`,
  );
  const file = join(artifacts, "plan.html");
  writeFileSync(file, await buildPlanPage(artifacts, repoFiles(artifacts)));
  return file;
};

describe("plan.html in the dashboard's design", () => {
  const box = (words: string) => page.locator("pre.mermaid .node", { hasText: words });
  const expectLook = async (words: string, colours: typeof DARK): Promise<void> => {
    await expectPage(page.locator("body")).toHaveCSS("background-color", colours.bg);
    await expectPage(box(words).locator(".label-container")).toHaveCSS("fill", colours.panel);
    await expectPage(box(words).locator("p")).toHaveCSS("color", colours.fg);
  };

  beforeEach(async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
    await serveMermaid();
    await page.goto(`file://${await planFile()}`);
  });

  test("Switch theme turns a dark page light and back, and redraws its diagrams, the one in a file opened later too", async () => {
    await expectLook("Browser", DARK);

    await page.getByRole("button", { name: "Switch theme" }).click();
    await expectLook("Browser", LIGHT);
    await page.getByRole("button", { name: /Phase 1/ }).click();
    await expectLook("Queue", LIGHT);

    await page.getByRole("button", { name: "Switch theme" }).click();
    await expectLook("Queue", DARK);
    await page.getByRole("button", { name: /plan\.md/ }).click();
    await expectLook("Browser", DARK);
  });

  test("a change of the system's theme redraws the diagrams until the button has picked one", async () => {
    await expectLook("Browser", DARK);
    await page.emulateMedia({ colorScheme: "light" });
    await expectLook("Browser", LIGHT);

    await page.getByRole("button", { name: "Switch theme" }).click();
    await expectLook("Browser", DARK);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.emulateMedia({ colorScheme: "light" });
    await expectLook("Browser", DARK);
  });

  test("the open file is marked in the text colour, and headings take the dashboard's font", async () => {
    await expectPage(page.locator(".file-btn.on")).toHaveCSS("border-left-color", DARK.fg);
    await expectPage(page.locator(".file-btn.on b")).toHaveCSS("color", DARK.fg);
    await expectPage(page.locator("#plan h1")).toHaveCSS("font-family", /^Marcellus/);
  });

  test("words in a box marked new, the way the design skill marks it, are dark on its light green in either theme", async () => {
    const guide = join(import.meta.dir, "../../../skills/design/references/design-doc.md");
    const markNew = readFileSync(guide, "utf8").match(/classDef new [^`]+/)?.[0];
    const source = `flowchart LR\n  Browser --> Server\n  ${markNew}\n  class Server new`;
    await page.goto(`file://${await planFile(diagram(source))}`);

    await expectPage(box("Server").locator("p")).toHaveCSS("color", LIGHT.fg);
    await page.getByRole("button", { name: "Switch theme" }).click();
    await expectLook("Browser", LIGHT);
    await expectPage(box("Server").locator("p")).toHaveCSS("color", LIGHT.fg);
  });

  test("pie slices, git branches and the Gantt task under way each take a colour of their own, with words that read on it", async () => {
    const info = "rgb(143, 184, 242)";
    const series = [info, "rgb(195, 166, 245)", "rgb(111, 207, 207)", "rgb(124, 199, 154)"];
    const branches = ["one", "two", "three"].map((name) => ` branch ${name}\n commit`);
    const charts = [
      'pie\n "Plan": 40\n "Build": 30\n "Test": 20\n "Fix": 6\n "Ship": 4',
      `gitGraph\n commit\n${branches.join("\n")}`,
      "gantt\n dateFormat YYYY-MM-DD\n Finished :done, a, 2026-01-01, 5d\n Under way :active, after a, 5d",
    ];
    await page.goto(`file://${await planFile(charts.map(diagram).join("\n"))}`);

    const slices = page.locator("path.pieCircle");
    for (const [i, colour] of series.entries()) {
      await expectPage(slices.nth(i)).toHaveCSS("fill", colour);
      await expectPage(page.locator(`circle.commit${i}`)).toHaveCSS("fill", colour);
      await expectPage(page.locator(`.branch-label${i} text`)).toHaveCSS("fill", DARK.bg);
    }
    await expectPage(slices.nth(4)).not.toHaveCSS("fill", info);
    await expectPage(page.locator("text.slice").first()).toHaveCSS("fill", DARK.bg);
    await expectPage(page.locator("rect.active0")).toHaveCSS("stroke", info);
    await expectPage(page.locator("rect.done0")).toHaveCSS("fill", "rgb(47, 47, 47)");
  });

  test("a diagram waits for a font that arrives as the page finishes loading, and is still drawn right", async () => {
    await page.route("https://fonts.googleapis.com/**", (route) =>
      route.fulfill({
        contentType: "text/css",
        body: "@font-face { font-family: Jost; src: url(https://fonts.gstatic.com/jost.woff2); }",
      }),
    );
    await page.route("https://fonts.gstatic.com/**", async (route) => {
      await Bun.sleep(300);
      await route.abort();
    });
    await page.reload();
    await expectLook("Browser", DARK);
  });

  test("a drawn diagram carries no data-source, which the run page would quote in a comment in place of the drawn words", async () => {
    await expectLook("Browser", DARK);
    await page.getByRole("button", { name: "Switch theme" }).click();
    await expectLook("Browser", LIGHT);
    await expectPage(page.locator("[data-source]")).toHaveCount(0);
  });
});

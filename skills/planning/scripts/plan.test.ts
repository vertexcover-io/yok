import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { yokHome } from "@yok/sdk";
import { appendRunEvent, createState, withStorage } from "@yok/sdk/internal";
import {
  checkDesignCoverage,
  checkFrameRoutes,
  checkIconCoverage,
  checkOutcomeHomes,
  checkQaAccess,
  checkScreenDecisions,
  checkSpecCoverage,
} from "./plan.ts";

const INDEX = `| Screen | Local file | Width | Source | Source of truth for |
|---|---|---|---|---|
| Home, desktop | \`design/a.png\` | 1440 | mockup | layout |
| Home, mobile | \`design/b.png\` | 390 | mockup | layout |
`;

// The logo maker's export lists its frames here, beside icons that are no frames, and has no INDEX.md.
const SPEC_YAML = `assets:
  icons:
    close: { file: assets/icons/close.svg, size: [24, 24] }
screens:
  home:
    frames:
      - { file: screens/001-Home.png, node: "1:2", size: [375, 812], shows: home }
      - { file: screens/002-Menu.png, node: "1:3", size: [375, 812], shows: menu }
  menu:
    frames:
      - { file: screens/002-Menu.png, node: "1:3", size: [375, 812], shows: menu }
`;

// An artifacts/ folder holding plan.md and, when given, phases/phase-1.md and the design's frame list.
const artifactsWith = (files: {
  plan: string;
  phase?: string;
  index?: string;
  specYaml?: string;
}): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "plan-")), "artifacts");
  mkdirSync(join(dir, "phases"), { recursive: true });
  writeFileSync(join(dir, "plan.md"), files.plan);
  if (files.phase !== undefined) writeFileSync(join(dir, "phases", "phase-1.md"), files.phase);
  if (files.index !== undefined) {
    mkdirSync(join(dir, "design"));
    writeFileSync(join(dir, "design", "INDEX.md"), files.index);
  }
  if (files.specYaml !== undefined) {
    mkdirSync(join(dir, "design"), { recursive: true });
    writeFileSync(join(dir, "design", "spec.yaml"), files.specYaml);
  }
  return dir;
};

const check = (dir: string) =>
  checkDesignCoverage({
    run: "r",
    nodeRunId: "nr-1",
    output: null,
    artifacts: [{ type: "plan", name: "plan", path: join(dir, "plan.md") }],
    args: null,
    nodeInput: null,
  });

describe("checkDesignCoverage", () => {
  test("SC8: a plan whose phase steps build to design/a.png and design/b.png passes", async () => {
    const dir = artifactsWith({
      plan: "# Plan\n",
      phase: "- build to design/a.png at 1440px\n- build to design/b.png at 390px\n",
      index: INDEX,
    });

    expect(await check(dir)).toEqual({ pass: true, findings: [] });
  });

  test("SC9: a plan that builds only design/a.png fails with one finding naming design/b.png, both claims and the index", async () => {
    const dir = artifactsWith({ plan: "- build to design/a.png at 1440px\n", index: INDEX });

    const result = await check(dir);

    expect(result.pass).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.message).toContain("design/b.png");
    expect(result.findings[0]?.message).toContain('"build to design/b.png at 390px"');
    expect(result.findings[0]?.message).toContain('"design/b.png — not built: REASON"');
    expect(result.findings[0]?.path).toBe(join(dir, "design", "INDEX.md"));
  });

  const indexAt = (width: string): string =>
    `| Home | \`design/b.png\` | ${width} | mockup | layout |\n`;
  const withWidth = indexAt("390");

  test.each([
    [
      "SC10: as the dash form with a reason",
      "design/b.png — not built: same screen as a.png",
      withWidth,
      true,
    ],
    ["SC10: as the hyphen form with a reason", "design/b.png - not built: same", withWidth, true],
    [
      "SC10: as the dash form with nothing after the colon, even with a line below it",
      "design/b.png — not built:\n## Next section\n",
      withWidth,
      false,
    ],
    [
      "SC10: as a not-built bullet below a bare listing of the frame",
      "- design/b.png\n- Not built: the empty state, which no frame draws\n",
      withWidth,
      false,
    ],
    [
      "as a build claim with the path in backticks",
      "- build to `design/b.png` at 390px\n",
      withWidth,
      true,
    ],
    [
      "as a not-built line with the path in backticks",
      "`design/b.png` — not built: same screen as a.png\n",
      withWidth,
      true,
    ],
    ["with a capital B", "- Build to design/b.png at 390px\n", withWidth, true],
    [
      "wrapped after build to",
      "- the header, build to\n  design/b.png at 390px\n",
      withWidth,
      true,
    ],
    [
      "as a not-built line wrapped after the dash",
      "design/b.png —\n  Not built: same screen as a.png\n",
      withWidth,
      true,
    ],
    [
      "as a build claim with no width when the index gives one",
      "- build to design/b.png\n",
      withWidth,
      false,
    ],
    [
      "as a build claim with no width when the index gives none",
      "- build to design/b.png\n",
      indexAt(""),
      true,
    ],
    [
      "as a build claim at a width the index does not give",
      "- build to design/b.png at 1024px\n",
      withWidth,
      false,
    ],
    [
      "as a build claim on a longer path that starts with the frame's",
      "- build to design/b.png.old\n",
      indexAt(""),
      false,
    ],
  ])("a claim for design/b.png written %s passes %p", async (_name, plan, index, pass) => {
    expect((await check(artifactsWith({ plan, index }))).pass).toBe(pass);
  });

  test("with only a spec.yaml, a frame no step builds fails, naming the file that lists it", async () => {
    const plan = "- build to design/screens/001-Home.png at 375px\n";
    const dir = artifactsWith({ plan, specYaml: SPEC_YAML });

    const result = await check(dir);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.message).toContain("design/screens/002-Menu.png is in design/spec");
    expect(result.findings[0]?.path).toBe(join(dir, "design/spec.yaml"));
  });

  test("SC11 (regression): a plan with no design/INDEX.md beside it passes untouched", async () => {
    const dir = artifactsWith({ plan: "# Plan\n- build the API\n" });

    expect(await check(dir)).toEqual({ pass: true, findings: [] });
  });
});

const MATRIX_HEAD = "## Test Matrix\n\n| Outcome | Source | Type | Home |\n|---|---|---|---|\n";
const SCENARIO_HEAD =
  "## Test Scenarios\n\n| ID | Scenario | Given | Expected | Level | Traces |\n|---|---|---|---|---|---|\n";
const scenarioAt = (level: string, id: string, ...outcomes: string[]): string =>
  `| ${id} | s | g | ${outcomes.map((outcome) => `• ${outcome} holds`).join("<br>")} | ${level} | R1 |\n`;
const scenario = (id: string, ...outcomes: string[]): string => scenarioAt("unit", id, ...outcomes);

// An artifacts/ folder holding plan.md and one phase file per entry of `phases`.
const planWith = (plan: string, ...phases: string[]): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "plan-")), "artifacts");
  mkdirSync(join(dir, "phases"), { recursive: true });
  writeFileSync(join(dir, "plan.md"), plan);
  phases.forEach((phase, index) => {
    writeFileSync(join(dir, "phases", `phase-${index + 1}.md`), phase);
  });
  return dir;
};

const checkHomes = (dir: string) =>
  checkOutcomeHomes({
    run: "r",
    nodeRunId: "nr-1",
    output: null,
    artifacts: [{ type: "plan", name: "plan", path: join(dir, "plan.md") }],
    args: null,
    nodeInput: null,
  });

const messages = async (dir: string): Promise<string[]> =>
  (await checkHomes(dir)).findings.map((finding) => finding.message);

describe("checkOutcomeHomes", () => {
  test("every outcome with one home passes: a scenario with or without its regression mark, an existing test, a deploy check", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 shows a \\| b | R1 | unit | \`SC1\` |\n| O2 two | R1 | unit | SC2 (regression) |\n| O3 three | R1 | e2e | SC3 |\n| O4 four | R2 | integration | existing: a.test.ts "keeps x" |\n| O5 five | K1 | deploy | deploy: publish the package first |\n\n## Acceptance\n| SC9 | not a matrix row |\n- O5 the new version is on npm\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
      `${SCENARIO_HEAD}${scenario("SC2 (regression)", "O2")}${scenarioAt("e2e", "SC3", "O3")}`,
    );

    expect(await checkHomes(dir)).toEqual({ pass: true, findings: [] });
  });

  test("a separator line with trailing spaces is not read as an outcome", async () => {
    const dir = planWith(
      "## Test Matrix\n\n| Outcome | Source | Type | Home |\n|---|---|---|---|  \n| O1 one | R1 | unit | SC1 |\n",
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    expect(await checkHomes(dir)).toEqual({ pass: true, findings: [] });
  });

  test.each([
    ["no home", "| O2 two | R1 | unit | |\n", "O2"],
    ["two homes", "| O2 two | R1 | unit | SC1, SC2 |\n", "O2"],
    ["a question still open", "| O2 two | R1 | unit | ask: one line or two? |\n", "O2"],
    ["no outcome id", "| two | R1 | unit | SC1 |\n", "two"],
    ["no type", "| O2 two | R1 | | existing: a.test.ts |\n", "O2"],
    [
      "a deploy check typed as a test level",
      "| O2 two | R1 | unit | deploy: run the migration |\n\n## Acceptance\n- O2 the column exists\n",
      "O2",
    ],
  ])("an outcome with %s fails, naming it", async (_name, row, named) => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n${row}`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    const found = await messages(dir);

    expect(found).toHaveLength(1);
    expect(found[0]).toContain(named);
  });

  test("a type its scenario's Level does not have fails, naming the outcome", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | e2e | SC1 |\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    const found = await messages(dir);

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("O1");
  });

  test("a deploy outcome with no line in ## Acceptance fails, naming it", async () => {
    const plan = `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n| O2 two | K1 | deploy | deploy: run the migration |\n`;
    const phase = `${SCENARIO_HEAD}${scenario("SC1", "O1")}`;

    const missing = await messages(planWith(plan, phase));
    const elsewhere = await messages(planWith(`${plan}\n## Notes\n- O2 is risky\n`, phase));

    expect(missing).toEqual([expect.stringContaining("O2")]);
    expect(missing[0]).toContain("## Acceptance");
    expect(elsewhere).toEqual([expect.stringContaining("## Acceptance")]);
  });

  test.each([
    ["a level outside unit, integration, e2e and qa-agent", "smoke", "smoke"],
    ["no Level", "", "unit"],
  ])("a scenario row with %s fails, naming it", async (_name, level, type) => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | ${type} | SC1 |\n`,
      `${SCENARIO_HEAD}${scenarioAt(level, "SC1", "O1")}`,
    );

    const found = await messages(dir);

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("SC1");
  });

  test("an Expected line that does not open with its outcome id fails, though another line does", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n`,
      `${SCENARIO_HEAD}| SC1 | s | g | • O1 saves<br>• an error shows, as in O1 | unit | R1 |\n`,
    );

    const found = await messages(dir);

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("SC1");
  });

  test("an outcome id used on two matrix rows, and a scenario id held by two phase rows, each give one finding", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n| O1 again | R2 | unit | SC1 |\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    expect(await messages(dir)).toEqual([
      expect.stringContaining("O1"),
      expect.stringContaining("SC1"),
    ]);
  });

  test("a home naming a scenario no phase holds, or a scenario whose Expected lacks the outcome, fails", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n| O2 two | R1 | unit | SC1 |\n| O3 three | R1 | unit | SC7 |\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    expect(await messages(dir)).toEqual([
      expect.stringContaining("O2"),
      expect.stringContaining("SC7"),
    ]);
  });

  test("an Expected line naming an outcome the matrix lacks or homes elsewhere, and a scenario naming no outcome, fail", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | unit | SC1 |\n| O2 two | R1 | unit | existing: a.test.ts |\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O1", "O2", "O9")}${scenario("SC2")}`,
    );

    expect(await messages(dir)).toEqual([
      expect.stringContaining("O2"),
      expect.stringContaining("O9"),
      expect.stringContaining("SC2"),
    ]);
  });

  test("ids out of number order down the matrix fail with one finding", async () => {
    const found = await messages(
      planWith(
        `${MATRIX_HEAD}| O2 one | R1 | unit | SC1 |\n| O1 two | R1 | e2e | SC2 |\n`,
        `${SCENARIO_HEAD}${scenario("SC1", "O2")}${scenarioAt("e2e", "SC2", "O1")}`,
      ),
    );

    expect(found).toHaveLength(1);
    expect(found[0]).toContain("O1");
  });

  test("rows in any order of type pass when numbered down the matrix", async () => {
    const dir = planWith(
      `${MATRIX_HEAD}| O1 one | R1 | e2e | SC2 |\n| O2 two | R1 | unit | SC1 |\n`,
      `${SCENARIO_HEAD}${scenario("SC1", "O2")}${scenarioAt("e2e", "SC2", "O1")}`,
    );

    expect(await checkHomes(dir)).toEqual({ pass: true, findings: [] });
  });

  test("a plan with no Test Matrix, or one without the Outcome, Type and Home columns, fails with one finding", async () => {
    const none = planWith("# Plan\n", `${SCENARIO_HEAD}${scenario("SC1", "O1")}`);
    const old = planWith(
      "## Test Matrix\n\n| Requirement | Level | Strategy | Phase |\n|---|---|---|---|\n| R1 | unit | x | 1 |\n",
    );

    const untyped = planWith(
      "## Test Matrix\n\n| Outcome | Source | Home |\n|---|---|---|\n| O1 one | R1 | SC1 |\n",
      `${SCENARIO_HEAD}${scenario("SC1", "O1")}`,
    );

    expect(await messages(none)).toHaveLength(1);
    expect(await messages(old)).toHaveLength(1);
    expect(await messages(untyped)).toHaveLength(1);
  });
});

const FRAMES_HEAD =
  "## Design Frames\n\nFidelity: exact\n\n| Screen | File | Width | Route |\n|---|---|---|---|\n";
const frameRow = (file: string, route: string): string => `| Home | ${file} | 390 | ${route} |\n`;

const checkRoutes = (dir: string) =>
  checkFrameRoutes({
    run: "r",
    nodeRunId: "nr-1",
    output: null,
    artifacts: [{ type: "plan", name: "plan", path: join(dir, "plan.md") }],
    args: null,
    nodeInput: null,
  });

describe("checkFrameRoutes", () => {
  test("a plan with no design and no Design Frames section passes", async () => {
    expect(await checkRoutes(artifactsWith({ plan: "# Plan\n- build the API\n" }))).toEqual({
      pass: true,
      findings: [],
    });
  });

  test("every indexed frame on one row with a route passes, a not-built row included", async () => {
    const plan =
      FRAMES_HEAD +
      frameRow(
        "design/a.png",
        "Launch with the home screen opened directly; sign in as a free user.",
      ) +
      frameRow("design/b.png — not built: the device draws it", "The row above, then tap Enable.");

    expect(await checkRoutes(artifactsWith({ plan, index: INDEX }))).toEqual({
      pass: true,
      findings: [],
    });
  });

  test("a row with an empty Route fails, naming its frame", async () => {
    const plan =
      FRAMES_HEAD + frameRow("design/a.png", "Launch home.") + frameRow("design/b.png", "");

    const result = await checkRoutes(artifactsWith({ plan, index: INDEX }));

    expect(result.pass).toBe(false);
    expect(result.findings.map(({ message }) => message)).toEqual([
      "design/b.png has no Route: say how to reach the state it draws, or why it cannot be reached",
    ]);
  });

  test("an indexed frame with no row fails, and a frame listed twice fails", async () => {
    const plan =
      FRAMES_HEAD +
      frameRow("design/a.png", "Launch home.") +
      frameRow("design/a.png", "Launch home again.");

    const result = await checkRoutes(artifactsWith({ plan, index: INDEX }));

    expect(result.findings.map(({ message }) => message)).toEqual([
      "design/a.png is on more than one Design Frames row: list each frame once",
      "design/b.png is in design/INDEX.md, but has no Design Frames row",
    ]);
  });

  test("with only a spec.yaml, a missing section fails, and so does a missing row", async () => {
    const plan =
      FRAMES_HEAD + frameRow("design/screens/001-Home.png", "Launch with the home screen open.");

    const noSection = await checkRoutes(artifactsWith({ plan: "# Plan\n", specYaml: SPEC_YAML }));
    const noRow = await checkRoutes(artifactsWith({ plan, specYaml: SPEC_YAML }));

    expect(noSection.findings[0]?.message).toContain('"## Design Frames"');
    expect(noRow.findings.map(({ message }) => message)).toEqual([
      "design/screens/002-Menu.png is in design/spec.yaml, but has no Design Frames row",
    ]);
  });

  test.each([
    [
      "Route",
      "## Design Frames\n\n| Screen | File | Width |\n|---|---|---|\n| Home | design/a.png | 390 |\n",
      '"Route"',
    ],
    [
      "Screen and Width",
      "## Design Frames\n\n| File | Route |\n|---|---|\n| design/a.png | Launch. |\n",
      'needs "Screen", "Width"',
    ],
  ])("a table missing %s fails, naming them", async (_name, plan, named) => {
    const result = await checkRoutes(artifactsWith({ plan }));

    expect(result.pass).toBe(false);
    expect(result.findings[0]?.message).toContain(named);
  });

  test("a built row with an empty Screen or Width fails; a not-built row may leave them out", async () => {
    const plan =
      FRAMES_HEAD +
      "|  | design/a.png |  | Launch home. |\n" +
      "|  | design/b.png — not built: the device draws it |  | Tap Enable. |\n";

    const result = await checkRoutes(artifactsWith({ plan, index: INDEX }));

    expect(result.findings.map(({ message }) => message)).toEqual([
      "design/a.png has no Screen: name the screen it draws",
      "design/a.png has no Width: give the width it is drawn at, in points",
    ]);
  });
});

const DESIGN_SPEC = `
meta: { base_frame: { width: 375, height: 812 }, scaling: null, devices: [{ name: Phone, width: 402 }] }
properties: {}
assets: {}
components:
  Card: { children: { title: { type: label } } }
  Unused: { children: { badge: { type: view } } }
screens:
  Home:
    frames: [{ file: screens/1.png, node: "1:1", size: [375, 812], shows: home }]
    props: { background: "#121212" }
    children:
      card: { use: Card, layout: { top: 0, leading: 16 } }
  Prompt:
    frames: [{ file: screens/2.png, node: "2:2", size: [375, 812], shows: the system prompt }]
    children:
      allow: { type: button, layout: { top: 0, leading: 16 } }
flows: {}
`;

describe("checkSpecCoverage", () => {
  const NOT_BUILT = "design/screens/2.png — not built: the device draws it";
  const row = (id: string): string => `   | \`${id}\` | new, \`Home.swift\` | new |`;
  const checkSpec = async (phase: string, specYaml = DESIGN_SPEC) => {
    const dir = artifactsWith({ plan: `# Plan\n\n${NOT_BUILT}\n`, phase, specYaml });
    const plan = { type: "plan", name: "plan", path: join(dir, "plan.md") };
    const at = { run: "r", nodeRunId: "nr-1", output: null, args: null, nodeInput: null };
    const { findings } = await checkSpecCoverage({ ...at, artifacts: [plan] });
    return findings.map(({ message }) => message.split(" ")[0]);
  };

  test("a plan naming every element of the built screens and their components passes", async () => {
    const phase = [row("Home.background"), row("Home.card"), row("Card.title")].join("\n");
    expect(await checkSpec(phase)).toEqual([]);
  });

  test("a background no step names is missing, and a longer id does not name its parent", async () => {
    const phase = [row("Home.card.shadow"), row("Card.title")].join("\n");
    expect(await checkSpec(phase)).toEqual(["Home.background", "Home.card"]);
  });

  test("an id is matched whole, whatever characters its names hold", async () => {
    const spec = DESIGN_SPEC.replaceAll("Home", "home").replaceAll("card:", "primary-card:");
    const named = [row("home.background"), row("home.primary-card"), row("Card.title")].join("\n");
    expect(await checkSpec(named, spec)).toEqual([]);
    const cut = [row("home.background"), row("home.primary"), row("Card.title")].join("\n");
    expect(await checkSpec(cut, spec)).toEqual(["home.primary-card"]);
  });

  test("a spec.yaml in another shape is not checked", async () => {
    expect(await checkSpec("", SPEC_YAML)).toEqual([]);
  });
});

const checkIcons = (dir: string) =>
  checkIconCoverage({
    run: "r",
    nodeRunId: "nr-1",
    output: null,
    artifacts: [{ type: "plan", name: "plan", path: join(dir, "plan.md") }],
    args: null,
    nodeInput: null,
  });

// An artifacts/ folder whose plugin export holds the given icons.
const withIcons = (plan: string, icons: string[]): string => {
  const dir = artifactsWith({ plan });
  mkdirSync(join(dir, "figma", "icons"), { recursive: true });
  for (const icon of icons) writeFileSync(join(dir, "figma", "icons", icon), "<svg/>");
  return dir;
};

const ICON_REUSE = `## Icon Reuse

3 icons: 1 reuse · 1 reuse-with-change · 1 new.

| Icon | Call | Image set | How | Other candidates |
|---|---|---|---|---|
| \`camera.svg\` ![](figma/icons/camera.svg) | reuse *(agent)* | \`cameraAlert\` ![](design/icon-reuse/cameraAlert.png) | — | \`ic_camera_old\` |
| \`send.svg\` ![](figma/icons/send.svg) | reuse-with-change *(agent)* | \`ic_send\` ![](design/icon-reuse/ic_send.png) | Template image, tint #FFFFFF; place on a 40 pt circle, fill #343434 | — |
| \`wand.svg\` ![](figma/icons/wand.svg) | new *(agent)* | — | — | \`search_tag_close\` |

## Phase Breakdown
`;

const ICONS = ["camera.svg", "send.svg", "wand.svg"];

describe("checkIconCoverage", () => {
  test("a plan with a row for every icon in the export passes", async () => {
    const result = await checkIcons(withIcons(ICON_REUSE, ICONS));

    expect(result).toEqual({ pass: true, findings: [] });
  });

  test("icons in the folder a plugin export unpacks to need rows too", async () => {
    const dir = artifactsWith({ plan: "# Plan" });
    mkdirSync(join(dir, "design", "icons"), { recursive: true });
    writeFileSync(join(dir, "design", "icons", "plus.svg"), "<svg/>");
    expect((await checkIcons(dir)).findings[0]?.message).toBe(
      'design/icons holds 1 icons, but plan.md has no "## Icon Reuse" section: one row per icon',
    );
  });

  test("an icon with no row fails and names the icon", async () => {
    const result = await checkIcons(withIcons(ICON_REUSE, [...ICONS, "plus.svg"]));

    expect(result.pass).toBe(false);
    expect(result.findings.map((f) => f.message)).toEqual([
      'figma/icons/plus.svg has no "## Icon Reuse" row: add one with its call',
    ]);
  });

  test("a call outside the three, a reuse with no image set or a change with no How fails", async () => {
    const plan = ICON_REUSE.replace(
      "reuse *(agent)* | `cameraAlert`",
      "possible *(agent)* | `cameraAlert`",
    )
      .replace("| Template image, tint #FFFFFF; place on a 40 pt circle, fill #343434 |", "| — |")
      .replace(
        "| `wand.svg` ![](figma/icons/wand.svg) | new *(agent)* | — |",
        "| `wand.svg` ![](figma/icons/wand.svg) | reuse *(agent)* | — |",
      );

    const result = await checkIcons(withIcons(plan, ICONS));

    expect(result.findings.map((f) => f.message)).toEqual([
      'camera.svg\'s Call is "possible": it opens with reuse, reuse-with-change or new',
      "send.svg is reuse-with-change but has no How: say what the developer changes",
      "wand.svg is reuse but names no image set: put its name first in the Image set cell",
    ]);
  });

  test("a design with no icons folder passes with no section", async () => {
    const result = await checkIcons(artifactsWith({ plan: "# Plan\n" }));

    expect(result).toEqual({ pass: true, findings: [] });
  });
});

type Project = Readonly<{ root: string; planPath: string }>;

// A checkout with the artifacts/ of its run feat-x and its plan.md. With `interaction` given, the run is stored in the yok home with that policy, as init
// leaves it; without it, no such run exists. autoAnswered: the step in which yok answered a question by itself.
const projectWith = async (files: {
  plan: string;
  interaction?: boolean;
  autoAnswered?: "design" | "planning";
}): Promise<Project> => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plan-")));
  const runDir = join(root, ".yok", "feat-x");
  const planPath = join(runDir, "artifacts", "plan.md");
  mkdirSync(join(runDir, "artifacts"), { recursive: true });
  writeFileSync(planPath, files.plan);
  if (files.interaction === undefined) return { root, planPath };
  writeFileSync(join(runDir, "workflow.yaml"), "name: task\nnodes: []\n");
  const id = `r-${randomUUID().slice(0, 8)}`;
  const first = await createState({
    runId: id,
    runDir,
    version: "1.0.0",
    eventHandlers: {},
    policies: {
      values: { interaction: files.interaction, learning: true, questionTimeout: 0 },
      sources: {},
    },
  });
  // The checkout is no git repo, so the state is given the commit createState could not read.
  const git = { branch: "main", startSha: "0000000", baseBranch: "main" };
  const state = {
    ...first,
    workspace: { ...first.workspace, repositories: { app: { path: root, git } } },
  };
  await withStorage(yokHome(), async (storage) => {
    const project = { path: root, addedBy: { channel: "cli" }, addedAt: state.startedAt };
    const added = await storage.projects.add(id, project);
    if (!added.ok) throw new Error(added.error);
    await storage.runs.addRun({
      id,
      project: id,
      workflow: "task",
      workflowPath: join(root, "task.yaml"),
      inputs: {},
      sessions: [],
      name: null,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: state.startedAt,
    });
    const named = await storage.runs.initRun(id, "feat-x", state);
    if (!named.ok) throw new Error(named.error);
    const payload = {
      agent: "claude",
      sessionId: "s-1",
      answers: [{ question: "Which side wins?", answer: "No one answered in 30 minutes." }],
      autoAfterMinutes: 30,
    };
    for (const nodeId of ["design", "planning"]) {
      const node = { source: "orchestrate", nodeId, nodeRunId: `nr-${nodeId}` };
      const events = [
        { ...node, type: "workflow.node.started", payload: { nodeType: "agent" } },
        ...(files.autoAnswered === nodeId
          ? [{ type: "agent.question.answered", source: "hooks", payload }]
          : []),
      ];
      for (const event of events) {
        const stored = await appendRunEvent(storage, { id, cwd: root, name: "feat-x" }, event);
        if (!stored.ok) throw new Error(stored.error);
      }
    }
  });
  return { root, planPath };
};

const planInput = (planPath: string) => ({
  run: "feat-x",
  nodeRunId: "nr-planning",
  output: null,
  artifacts: [{ type: "plan", name: "plan", path: planPath }],
  args: null,
  nodeInput: null,
});

const BUILT_FRAMES = `## Design Frames

Fidelity: exact

| Screen | File | Width | Route |
|---|---|---|---|
| Home, signed in | design/a.png | 390 | Launch as a free user. |
| Home, empty | design/b.png | 390 | Launch as a new user. |
| Home, permission prompt | design/c.png — not built: the device draws it | 390 | The row above, then tap Enable. |
`;

const HOME_DECISIONS = `## Screen Decisions

### Home
Regions: header, feed, tab bar
Reused: tab bar

| ID | Question | Answer | Source |
|---|---|---|---|
| S1 | absorbs height | the feed | guide docs/layout.md |
| S2 | picture: avatar | whole, never cropped | app Views/Avatar.swift:12 |
| S3 | keyboard up | n/a: the screen has no text input | frame design/a.png |
| S4 | frames differ: signed in and empty place the header differently | signed in wins | user, 2026-12-28 |

`;

describe("checkScreenDecisions", () => {
  const decisionMessages = async (files: Parameters<typeof projectWith>[0]): Promise<string[]> => {
    const { root, planPath } = await projectWith(files);
    const result = await checkScreenDecisions(planInput(planPath), { cwd: root });
    expect(result.pass).toBe(result.findings.length === 0);
    return result.findings.map((finding) => finding.message);
  };

  test("an entry for the screen of every built frame, with both rows, its reused regions and a known source on every row, passes", async () => {
    const plan = `# Plan\n\n${HOME_DECISIONS}${BUILT_FRAMES}`;

    expect(await decisionMessages({ plan })).toEqual([]);
  });

  test("a plan with no built frame owes no Screen Decisions", async () => {
    const notBuilt = `${FRAMES_HEAD}${frameRow("design/a.png — not built: the device draws it", "Tap Enable.")}`;

    expect(await decisionMessages({ plan: "# Plan\n- build the API\n" })).toEqual([]);
    expect(await decisionMessages({ plan: notBuilt })).toEqual([]);
  });

  test("a screen with a built frame and no entry fails once, naming the screen and its first frame", async () => {
    const plan = `${HOME_DECISIONS.replace("### Home", "### Settings")}${BUILT_FRAMES}`;

    expect(await decisionMessages({ plan })).toEqual([
      'design/a.png is a built frame of "Home", but ## Screen Decisions has no "### Home" entry: head an entry with the screen\'s name, its Screen cell in ## Design Frames up to the first comma',
    ]);
    expect(await decisionMessages({ plan: BUILT_FRAMES })).toHaveLength(1);
  });

  test("every fault of the section is named in one pass", async () => {
    const plan = `## Screen Decisions

### Home

| ID | Question | Answer | Source |
|---|---|---|---|
| S1 | absorbs height | | R9 |
| S1 | picture: avatar | whole | design.md |
| 3 | scrolls | yes | frame design/a.png |

### Settings
Regions: header, list
Reused: none

| ID | Question | Answer | Source |
|---|---|---|---|
| S5 | keyboard up | the list scrolls under it | frame design/a.png |

${BUILT_FRAMES}`;

    expect(await decisionMessages({ plan })).toEqual([
      '"Home" has no "Regions:" line: name each part of the screen once, top to bottom',
      '"Home" has no "Reused:" line: name the regions the task leaves as the app has them, or write "Reused: none"',
      '"Home" has no "keyboard up" row',
      'S1 has an empty Answer cell: no cell is empty, and a question that does not apply is answered "n/a: REASON"',
      'S1\'s Source is "R9": it is "guide PATH", "app FILE:LINE", "frame PATH", "user, DATE" or "assumed: REASON"',
      'S1\'s Source is "design.md": it is "guide PATH", "app FILE:LINE", "frame PATH", "user, DATE" or "assumed: REASON"',
      '"3" in "Home" is not an id: write S and a number',
      '3\'s Question is "scrolls": it opens with absorbs height, picture: NAME, keyboard up or frames differ: WHAT',
      '"Settings" has no "absorbs height" row',
      "S1 is the id of more than one Screen Decisions row",
    ]);
  });

  test("an assumed source fails in a run with interaction on, passes with it off, and is not judged outside a run", async () => {
    const plan = `${HOME_DECISIONS.replace("user, 2026-12-28", "assumed: the newer frame")}${BUILT_FRAMES}`;

    expect(await decisionMessages({ plan, interaction: true })).toEqual([
      "S4's Source is assumed, but this run's interaction policy is on: ask the user in the question round, then write \"user, DATE\"",
    ]);
    expect(await decisionMessages({ plan, interaction: false })).toEqual([]);
    expect(await decisionMessages({ plan })).toEqual([]);
  });

  test("with interaction on, an assumed source passes once yok answered a question of this step, not of an earlier one", async () => {
    const plan = `${HOME_DECISIONS.replace("user, 2026-12-28", "assumed: nobody answered")}${BUILT_FRAMES}`;

    const answered = { plan, interaction: true };
    expect(await decisionMessages({ ...answered, autoAnswered: "planning" })).toEqual([]);
    expect(await decisionMessages({ ...answered, autoAnswered: "design" })).toEqual([
      "S4's Source is assumed, but this run's interaction policy is on: ask the user in the question round, then write \"user, DATE\"",
    ]);
  });
});

const ACCESS_HEAD = "## QA Access\n\n| Name | Kind | Tried | Result |\n|---|---|---|---|\n";
const FREE_USER =
  "| Free test user | account | signed in on the staging app, 2026-12-28 14:05 | works |\n";
const PAID_USER_FAILS =
  "| Paid test user | account | signed in on the staging app, 2026-12-28 14:07 | fails: 401 wrong password |\n";

describe("checkQaAccess", () => {
  const accessMessages = async (files: Parameters<typeof projectWith>[0]): Promise<string[]> => {
    const { root, planPath } = await projectWith(files);
    const result = await checkQaAccess(planInput(planPath), { cwd: root });
    expect(result.pass).toBe(result.findings.length === 0);
    return result.findings.map((finding) => finding.message);
  };

  test("a row for each account, key and device, each tried and working, passes", async () => {
    const plan = `${ACCESS_HEAD}${FREE_USER}| Maps key | key | called the geocode route once, 2026-12-28 14:06 | works |\n| iPhone 17 | device | booted the simulator, 2026-12-28 14:08 | works |\n`;

    expect(await accessMessages({ plan })).toEqual([]);
  });

  test("a section that says none is needed, with the reason, passes", async () => {
    const plan =
      "## QA Access\n\nNone needed: the scenarios run against the local stack as a guest.\n";

    expect(await accessMessages({ plan })).toEqual([]);
  });

  test("a plan with no QA Access section, or a section with neither rows nor a reason, fails with one finding", async () => {
    expect(await accessMessages({ plan: "# Plan\n\n## Decisions\n" })).toEqual([
      'plan.md needs a "## QA Access" section: one row per account, key and device the scenarios need, or "None needed: REASON"',
    ]);
    expect(
      await accessMessages({ plan: "## QA Access\n\nNone needed:\n\n## Decisions\n" }),
    ).toEqual(['## QA Access holds no row and no "None needed: REASON" line']);
  });

  test("every fault of a row is named in one pass", async () => {
    const plan = `${ACCESS_HEAD}| Free test user | account | | works |\n| Maps key | secret | called the geocode route once | ok |\n| | device | booted the simulator | works |\n`;

    expect(await accessMessages({ plan })).toEqual([
      "Free test user has nothing in Tried: use it, then say how and when",
      'Maps key\'s Kind is "secret": it is account, key or device',
      'Maps key\'s Result is "ok": it is works or "fails: ERROR"',
      "a QA Access row has no Name",
    ]);
  });

  test("with interaction on, a row that fails needs an answer of the user's under ## Decisions that names it", async () => {
    const plan = `${ACCESS_HEAD}${FREE_USER}${PAID_USER_FAILS}`;
    const answered = `${plan}\n## Decisions\n\n- Asked: the paid test user's password is refused. Answer: go on without it; qa leaves SC4 not verified.\n`;

    expect(await accessMessages({ plan, interaction: true })).toEqual([
      'Paid test user fails, and no answer of the user\'s settles it: ask in the question round, then record the answer under ## Decisions, naming "Paid test user"',
    ]);
    expect(await accessMessages({ plan: answered, interaction: true })).toEqual([]);
  });

  test("a row that fails passes with interaction off or once yok answered a question of this step, not of an earlier one, and is not judged outside a run", async () => {
    const plan = `${ACCESS_HEAD}${FREE_USER}${PAID_USER_FAILS}`;

    expect(await accessMessages({ plan, interaction: false })).toEqual([]);
    expect(await accessMessages({ plan, interaction: true, autoAnswered: "planning" })).toEqual([]);
    expect(await accessMessages({ plan, interaction: true, autoAnswered: "design" })).toEqual([
      expect.stringMatching(/^Paid test user fails, and no answer/),
    ]);
    expect(await accessMessages({ plan })).toEqual([]);
  });
});

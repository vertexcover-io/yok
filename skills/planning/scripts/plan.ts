import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import {
  type FileArtifact,
  isBuiltTo,
  isNotBuilt,
  type MarkdownTable,
  markdownTables,
  type PlanFrameRow,
  planFrameTable,
  readDesignFrames,
  readPlanText,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import {
  builtParts,
  parseSpec,
  SPEC_FILE,
  specElements,
} from "../../ticket-fetcher/scripts/spec.ts";

// The planning stage's verifier: every frame of the design is built by a step or recorded as not built.
export const checkDesignCoverage = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const artifactsDir = dirname(plan.path);
  const design = await readDesignFrames(artifactsDir);
  if (design === undefined) return { pass: true, findings: [] };
  const text = await readPlanText(artifactsDir);
  const findings = design.frames
    .filter((row) => !isBuiltTo(row, text) && !isNotBuilt(row.frame, text))
    .map(({ frame, width }) => ({
      message: `${frame} is in ${design.source}, but no step says "build to ${frame}${width === "" ? "" : ` at ${width}px`}" and plan.md has no "${frame} — not built: REASON" line`,
      path: join(artifactsDir, design.source),
    }));
  return { pass: findings.length === 0, findings };
};

const NAMED_FINDINGS = 40;

// The planning stage's verifier: every element of the design's spec.yaml that a built screen shows is
// named by its id in the plan or a phase, so none is left for the coder to notice in a picture. A
// component no built screen uses, and a screen with no built frame, owe nothing.
export const checkSpecCoverage = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const artifactsDir = dirname(plan.path);
  const path = join(artifactsDir, "design", SPEC_FILE);
  const yaml = await readFile(path, "utf8").catch(() => undefined);
  if (yaml === undefined) return { pass: true, findings: [] };
  const parsed = parseSpec(yaml);
  // A spec.yaml ticket-fetcher did not write is in another shape: it is read as a design, not checked.
  if ("problems" in parsed) return { pass: true, findings: [] };
  const text = await readPlanText(artifactsDir);
  const owed = builtParts(parsed.spec, (file) => !isNotBuilt(`design/${file}`, text));
  // The id whole, whatever characters its names hold: not the start of a longer id, nor the end of one.
  const isNamed = (id: string): boolean =>
    new RegExp(`(?<![\\w.-])${RegExp.escape(id)}(?![\\w-]|\\.\\w)`).test(text);
  const missing = specElements(parsed.spec)
    .filter(({ id, owner }) => owed.has(owner) && !isNamed(id))
    .map(({ id }) => `${id} is in design/${SPEC_FILE}, but no UI mapping row or step names it`);
  const more = missing.length - NAMED_FINDINGS;
  const messages = [
    ...missing.slice(0, NAMED_FINDINGS),
    ...(more > 0 ? [`and ${more} more elements of design/${SPEC_FILE}`] : []),
  ];
  return { pass: messages.length === 0, findings: messages.map((message) => ({ message, path })) };
};

type Outcome = { id: string; label: string; type: string; home: string };
// `unopened` counts the Expected lines that do not open with an outcome id.
type Scenario = { id: string; level: string; outcomes: string[]; unopened: number };

const LEVELS = ["unit", "integration", "e2e", "qa-agent"];

const matrixOutcomes = (plan: string): Outcome[] | undefined => {
  const section = plan.split(/^## Test Matrix\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  const table = markdownTables(section)[0];
  const outcome = table?.header.indexOf("Outcome") ?? -1;
  const type = table?.header.indexOf("Type") ?? -1;
  const home = table?.header.indexOf("Home") ?? -1;
  if (table === undefined || outcome === -1 || type === -1 || home === -1) return undefined;
  return table.rows.map((row) => ({
    id: /^O\d+\b/.exec(row[outcome] ?? "")?.[0] ?? "",
    label: row[outcome] ?? "",
    type: row[type] ?? "",
    home: (row[home] ?? "").replace(/^(SC\d+) \(regression\)$/, "$1"),
  }));
};

const phaseScenarios = async (artifactsDir: string): Promise<Scenario[]> => {
  const dir = join(artifactsDir, "phases");
  const files = (await readdir(dir).catch((): string[] => [])).filter((file) =>
    file.endsWith(".md"),
  );
  const texts = await Promise.all(files.map((file) => readFile(join(dir, file), "utf8")));
  return texts.flatMap(markdownTables).flatMap(({ header, rows }) => {
    const id = header.indexOf("ID");
    const expected = header.indexOf("Expected");
    const level = header.indexOf("Level");
    if (id === -1 || expected === -1) return [];
    return rows.map((row) => {
      const lines = (row[expected] ?? "")
        .split(/<br\s*\/?>/i)
        .map((line) => line.trim())
        .filter((line) => line !== "");
      const opening = lines.map((line) => /^(?:•\s*)?(O\d+)\b/.exec(line)?.[1]);
      return {
        id: /^SC\d+/.exec(row[id] ?? "")?.[0] ?? "",
        level: row[level] ?? "",
        outcomes: opening.filter((outcome) => outcome !== undefined),
        unopened: opening.filter((outcome) => outcome === undefined).length,
      };
    });
  });
};

const repeated = (ids: string[]): string[] => [
  ...new Set(ids.filter((id, index) => ids.indexOf(id) !== index)),
];

const hasText = (home: string): boolean => /^(existing|deploy):\s*\S/.test(home);

// What an outcome's Type must be, given its home: the scenario row's Level, a test level, or deploy.
const typeProblem = ({ id, type, home }: Outcome, scenarios: Scenario[]): string[] => {
  if (/^SC\d+$/.test(home)) {
    const level = scenarios.find((scenario) => scenario.id === home)?.level;
    // a level outside LEVELS is named on its scenario row
    return level === undefined || !LEVELS.includes(level) || level === type
      ? []
      : [`${id} has the type "${type}", but its home ${home} is at level ${level}`];
  }
  if (home.startsWith("deploy:")) {
    return type === "deploy" ? [] : [`${id} has a deploy: home, so its type is "deploy"`];
  }
  if (home.startsWith("existing:")) {
    return LEVELS.includes(type)
      ? []
      : [`${id} needs the level of its existing test as its type: ${LEVELS.join(", ")}`];
  }
  return [];
};

// The ids of the outcomes ## Acceptance names: the checks a person runs for each deploy: home.
const acceptanceIds = (plan: string): Set<string> =>
  new Set(
    plan
      .split(/^## Acceptance\s*$/m)[1]
      ?.split(/^## /m)[0]
      ?.match(/\bO\d+\b/g) ?? [],
  );

const numberProblems = (outcomes: Outcome[]): string[] => {
  const ids = outcomes.map(({ id }) => id);
  if (ids.includes("") || repeated(ids).length > 0) return [];
  const wrong = ids.find((id, index) => id !== `O${index + 1}`);
  return wrong === undefined
    ? []
    : [`${wrong} is out of number order: number the outcomes O1, O2, … down the matrix`];
};

// The planning stage's verifier: every outcome in the Test Matrix has one home and the type of that home, the
// matrix is numbered in order, and every scenario row carries exactly the outcomes whose home it is.
export const checkOutcomeHomes = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const planText = await readFile(plan.path, "utf8").catch(() => "");
  const outcomes = matrixOutcomes(planText);
  if (outcomes === undefined) {
    return {
      pass: false,
      findings: [
        {
          message:
            'plan.md needs a "## Test Matrix" table with "Outcome", "Type" and "Home" columns',
          path: plan.path,
        },
      ],
    };
  }
  const scenarios = await phaseScenarios(dirname(plan.path));
  const homeOf = new Map(outcomes.map(({ id, home }) => [id, home]));
  const accepted = acceptanceIds(planText);
  const found = [
    ...outcomes
      .filter(({ id }) => id === "")
      .map(({ label }) => `matrix row "${label}" opens with no outcome id`),
    ...repeated(outcomes.map(({ id }) => id).filter((id) => id !== "")).map(
      (id) => `${id} is on more than one matrix row`,
    ),
    ...repeated(scenarios.map(({ id }) => id)).map(
      (id) => `${id} is the id of more than one scenario row`,
    ),
    ...outcomes
      .filter(({ id, home }) => id !== "" && !/^SC\d+$/.test(home) && !hasText(home))
      .map(({ id, home }) =>
        home.startsWith("ask:")
          ? `${id} still holds a question: ask the user, then give it a home`
          : `${id} needs one home: one scenario id, "existing: TEST" or "deploy: CHECK"`,
      ),
    ...outcomes
      .filter(({ id, home }) => id !== "" && /^SC\d+$/.test(home))
      .flatMap(({ id, home }) => {
        const row = scenarios.find((scenario) => scenario.id === home);
        if (row === undefined) return [`${id} has the home ${home}, which no phase file holds`];
        return row.outcomes.includes(id)
          ? []
          : [`${id} has the home ${home}, whose Expected has no ${id} line`];
      }),
    ...scenarios.flatMap(({ id, outcomes: named }) =>
      [...new Set(named)]
        .filter((outcome) => homeOf.get(outcome) !== id)
        .map((outcome) =>
          homeOf.has(outcome)
            ? `${id} carries ${outcome}, whose home in the matrix is elsewhere`
            : `${id} carries ${outcome}, which the Test Matrix does not list`,
        ),
    ),
    ...outcomes.filter(({ id }) => id !== "").flatMap((outcome) => typeProblem(outcome, scenarios)),
    ...outcomes
      .filter(({ id, home }) => id !== "" && home.startsWith("deploy:") && !accepted.has(id))
      .map(
        ({ id }) =>
          `${id} has a deploy: home, but ## Acceptance has no ${id} check a person can run`,
      ),
    ...scenarios
      .filter(({ level }) => !LEVELS.includes(level))
      .map(({ id, level }) =>
        level === ""
          ? `${id} has no Level: give it one of ${LEVELS.join(", ")}`
          : `${id} has the level "${level}": use one of ${LEVELS.join(", ")}`,
      ),
    ...scenarios
      .filter(({ unopened }) => unopened > 0)
      .map(
        ({ id }) =>
          `${id} has an Expected line that does not open with its outcome id: open every line with "• On"`,
      ),
    ...numberProblems(outcomes),
    ...scenarios
      .filter(({ outcomes: named }) => named.length === 0)
      .map(
        ({ id }) =>
          `${id} carries no outcome id: open each Expected line with the outcome it proves`,
      ),
  ];
  return {
    pass: found.length === 0,
    findings: found.map((message) => ({ message, path: plan.path })),
  };
};

const failing = (path: string, messages: string[]): VerifierResult => ({
  pass: false,
  findings: messages.map((message) => ({ message, path })),
});

const FRAME_COLUMNS = ["Screen", "File", "Width", "Route"] as const;

// What one row leaves out. Every row says how to reach its state; a built one also names its screen
// and the width qa captures it at.
const rowProblems = ({ frame, screen, width, route, built }: PlanFrameRow): readonly string[] => [
  ...(route === ""
    ? [`${frame} has no Route: say how to reach the state it draws, or why it cannot be reached`]
    : []),
  ...(built && screen === "" ? [`${frame} has no Screen: name the screen it draws`] : []),
  ...(built && width === ""
    ? [`${frame} has no Width: give the width it is drawn at, in points`]
    : []),
];

// The planning stage's verifier: every frame of the design has one row in plan.md's "## Design Frames"
// table, and every row says how to reach the state its frame draws.
export const checkFrameRoutes = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const design = await readDesignFrames(dirname(plan.path));
  const table = planFrameTable(await readFile(plan.path, "utf8").catch(() => ""));
  if (table === undefined) {
    return design === undefined
      ? { pass: true, findings: [] }
      : failing(plan.path, [
          'plan.md needs a "## Design Frames" section: one row per frame of the design, with its route',
        ]);
  }
  const missing = FRAME_COLUMNS.filter((column) => !table.columns.includes(column));
  if (missing.length > 0) {
    return failing(plan.path, [
      `the "## Design Frames" table needs ${missing.map((column) => `"${column}"`).join(", ")}: its columns are Screen, File, Width and Route`,
    ]);
  }
  const listed = table.rows.map(({ frame }) => frame);
  const messages = [
    ...table.rows.flatMap(rowProblems),
    ...repeated(listed).map(
      (frame) => `${frame} is on more than one Design Frames row: list each frame once`,
    ),
    ...(design?.frames ?? [])
      .filter(({ frame }) => !listed.includes(frame))
      .map(({ frame }) => `${frame} is in ${design?.source}, but has no Design Frames row`),
  ];
  return messages.length === 0 ? { pass: true, findings: [] } : failing(plan.path, messages);
};

// Where a design export keeps its icons, under artifacts/: a plugin export, then a spec.yaml export.
const ICON_FOLDERS = [
  join("design", "icons"),
  join("figma", "icons"),
  join("design", "assets", "icons"),
] as const;
const ICON_SUFFIXES = new Set([".svg", ".png", ".jpg", ".jpeg", ".pdf"]);

const iconFiles = async (dir: string): Promise<string[] | undefined> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(
    () => undefined,
  );
  return entries
    ?.filter((e) => e.isFile() && ICON_SUFFIXES.has(extname(e.name).toLowerCase()))
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
};

const ICON_CALLS = new Set(["reuse", "reuse-with-change", "new"]);

// What one "## Icon Reuse" row leaves out: a call outside the three, a reuse with no image set
// named first in its Image set cell, or a reuse-with-change with no How.
const iconRowProblems = (table: MarkdownTable): string[] => {
  const cell = (row: readonly string[], name: string): string =>
    (row[table.header.indexOf(name)] ?? "").trim();
  const filled = (text: string): boolean => text !== "" && text !== "—" && text !== "-";
  return table.rows.flatMap((row) => {
    const icon = cell(row, "Icon").split(/\s+/)[0] ?? "";
    const call = cell(row, "Call").split(/\s+/)[0] ?? "";
    if (!ICON_CALLS.has(call)) {
      return [`${icon}'s Call is "${call}": it opens with reuse, reuse-with-change or new`];
    }
    const missingSet =
      call !== "new" && !filled(cell(row, "Image set").split(/\s+/)[0] ?? "")
        ? [`${icon} is ${call} but names no image set: put its name first in the Image set cell`]
        : [];
    const missingHow =
      call === "reuse-with-change" && !filled(cell(row, "How"))
        ? [`${icon} is reuse-with-change but has no How: say what the developer changes`]
        : [];
    return [...missingSet, ...missingHow];
  });
};

// The planning stage's verifier: every icon in the design export's icons folder has a row in
// plan.md's "## Icon Reuse" table, its file name opening the Icon cell, and every row's call is
// complete.
export const checkIconCoverage = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const artifactsDir = dirname(plan.path);
  const found = await Promise.all(
    ICON_FOLDERS.map(async (folder) => ({
      folder,
      icons: await iconFiles(join(artifactsDir, folder)),
    })),
  );
  const export_ = found.find(({ icons }) => icons !== undefined && icons.length > 0);
  if (export_?.icons === undefined) return { pass: true, findings: [] };
  const planText = await readFile(plan.path, "utf8").catch(() => "");
  const parts = planText.split(/^## Icon Reuse\s*$/m);
  if (parts.length < 2) {
    return failing(plan.path, [
      `${export_.folder} holds ${export_.icons.length} icons, but plan.md has no "## Icon Reuse" section: one row per icon`,
    ]);
  }
  const table = markdownTables(parts[1]?.split(/^## /m)[0] ?? "")[0];
  const column = table?.header.indexOf("Icon") ?? -1;
  // markdownTables drops the backticks, so a cell's first word is the icon's file name.
  const named = new Set(
    table === undefined || column === -1
      ? []
      : table.rows.map((row) => (row[column] ?? "").trim().split(/\s+/)[0] ?? ""),
  );
  const missing = export_.icons.filter((icon) => !named.has(icon) && !named.has(basename(icon)));
  const messages = [
    ...missing.map(
      (icon) => `${export_.folder}/${icon} has no "## Icon Reuse" row: add one with its call`,
    ),
    ...(table === undefined ? [] : iconRowProblems(table)),
  ];
  return messages.length === 0 ? { pass: true, findings: [] } : failing(plan.path, messages);
};

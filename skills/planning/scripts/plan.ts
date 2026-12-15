import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type FileArtifact,
  indexedFrames,
  isBuiltTo,
  isNotBuilt,
  readPlanText,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";

// The planning stage's verifier: every frame in design/INDEX.md is built by a step or recorded as not built.
export const checkDesignCoverage = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const artifactsDir = dirname(plan.path);
  const indexPath = join(artifactsDir, "design", "INDEX.md");
  const index = await readFile(indexPath, "utf8").catch(() => undefined);
  if (index === undefined) return { pass: true, findings: [] };
  const text = await readPlanText(artifactsDir);
  const findings = indexedFrames(index)
    .filter((row) => !isBuiltTo(row, text) && !isNotBuilt(row.frame, text))
    .map(({ frame, width }) => ({
      message: `${frame} is in design/INDEX.md, but no step says "build to ${frame}${width === "" ? "" : ` at ${width}px`}" and plan.md has no "${frame} — not built: REASON" line`,
      path: indexPath,
    }));
  return { pass: findings.length === 0, findings };
};

type Table = { header: string[]; rows: string[][] };

const cells = (line: string): string[] =>
  line
    .trim()
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((cell) => cell.replaceAll("`", "").trim());

const isSeparator = (line: string): boolean => /^\|[\s:|-]+\|$/.test(line.trim());

// Every markdown table in the text: runs of lines that open with a pipe.
const tables = (text: string): Table[] =>
  text
    .split(/\n(?!\|)/)
    .map((block) => block.split("\n").filter((line) => line.startsWith("|") && !isSeparator(line)))
    .filter((lines) => lines.length > 0)
    .map((lines) => ({ header: cells(lines[0] ?? ""), rows: lines.slice(1).map(cells) }));

type Outcome = { id: string; label: string; type: string; home: string };
// `unopened` counts the Expected lines that do not open with an outcome id.
type Scenario = { id: string; level: string; outcomes: string[]; unopened: number };

const LEVELS = ["unit", "integration", "e2e", "qa-agent"];

const matrixOutcomes = (plan: string): Outcome[] | undefined => {
  const section = plan.split(/^## Test Matrix\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  const table = tables(section)[0];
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
  return texts.flatMap(tables).flatMap(({ header, rows }) => {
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

// The design/ path in a File cell, which may go on to "— not built: REASON".
const frameIn = (cell: string): string => /design\/[^\s—]+/.exec(cell)?.[0] ?? cell;

// The planning stage's verifier: every frame of the design has one row in plan.md's "## Design Frames"
// table, and every row says how to reach the state its frame draws.
export const checkFrameRoutes = async (input: VerifierInput): Promise<VerifierResult> => {
  const plan = input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === "plan" && "path" in artifact,
  );
  if (plan === undefined) return { pass: true, findings: [] };
  const planText = await readFile(plan.path, "utf8").catch(() => "");
  const index = await readFile(join(dirname(plan.path), "design", "INDEX.md"), "utf8").catch(
    () => "",
  );
  const indexed = indexedFrames(index).map(({ frame }) => frame);
  const section = planText.split(/^## Design Frames\s*$/m)[1]?.split(/^## /m)[0];
  if (section === undefined) {
    return indexed.length === 0
      ? { pass: true, findings: [] }
      : failing(plan.path, [
          'plan.md needs a "## Design Frames" section: one row per frame of the design, with its route',
        ]);
  }
  const table = tables(section)[0];
  const file = table?.header.indexOf("File") ?? -1;
  const route = table?.header.indexOf("Route") ?? -1;
  if (table === undefined || file === -1 || route === -1) {
    return failing(plan.path, ['the "## Design Frames" table needs "File" and "Route" columns']);
  }
  const rows = table.rows.map((row) => ({
    frame: frameIn(row[file] ?? ""),
    route: row[route] ?? "",
  }));
  const listed = rows.map(({ frame }) => frame);
  const messages = [
    ...rows
      .filter(({ route: text }) => text === "")
      .map(
        ({ frame }) =>
          `${frame} has no Route: say how to reach the state it draws, or why it cannot be reached`,
      ),
    ...repeated(listed).map(
      (frame) => `${frame} is on more than one Design Frames row: list each frame once`,
    ),
    ...indexed
      .filter((frame) => !listed.includes(frame))
      .map((frame) => `${frame} is in design/INDEX.md, but has no Design Frames row`),
  ];
  return messages.length === 0 ? { pass: true, findings: [] } : failing(plan.path, messages);
};

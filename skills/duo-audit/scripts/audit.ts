import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  type Finding,
  NonEmptyStringSchema,
  parseJson,
  type Result,
  readIfExists,
  readText,
  spawn,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";
import { CATEGORY_REFERENCES, type Category, PATTERNS, type Pattern } from "./patterns.ts";

export const CategorySchema = z.enum(Object.keys(CATEGORY_REFERENCES) as [Category, ...Category[]]);
export const CATEGORIES: readonly Category[] = CategorySchema.options;

// Answered once for the whole app, by a ready run. Every other category is answered per unit.
const APP_CATEGORIES: readonly Category[] = ["project-setup", "scene-lifecycle"];
export const SCREEN_CATEGORIES: readonly Category[] = CATEGORIES.filter(
  (category) => !APP_CATEGORIES.includes(category),
);

export const IssueSchema = z
  .strictObject({
    id: NonEmptyStringSchema,
    // a unit's name, or "app" for an app-wide category
    screen: NonEmptyStringSchema,
    category: CategorySchema,
    level: z.enum(["blocker", "major", "polish"]),
    summary: NonEmptyStringSchema,
    root: z.strictObject({ file: NonEmptyStringSchema, symbol: NonEmptyStringSchema.nullable() }),
    // the exact text to fix, or null when the defect is something missing
    code: NonEmptyStringSchema.nullable(),
    also: z.array(NonEmptyStringSchema),
    // the run's other units the same fix changes
    affects: z.array(NonEmptyStringSchema),
    // the shared helper left as it was, beside its new version, for screens outside the run
    keepsOld: z
      .strictObject({
        file: NonEmptyStringSchema,
        symbol: NonEmptyStringSchema,
        usedBy: z.array(NonEmptyStringSchema).min(1),
      })
      .nullable(),
    hits: z.array(NonEmptyStringSchema),
    choice: NonEmptyStringSchema,
    why: NonEmptyStringSchema,
    sure: z.enum(["high", "low"]),
    question: NonEmptyStringSchema.nullable(),
    choices: z.array(NonEmptyStringSchema).nullable(),
    answer: NonEmptyStringSchema.nullable(),
    check: z.strictObject({
      where: z.enum(["simulator", "device"]),
      pose: NonEmptyStringSchema,
      expect: NonEmptyStringSchema,
    }),
    approved: z.boolean(),
  })
  .refine((issue) => issue.sure === "high" || issue.question !== null, "sure: low needs a question")
  .refine(
    (issue) => issue.question === null || (issue.choices ?? []).length >= 2,
    "a question needs at least two choices, the recommended one first",
  );
export type Issue = z.infer<typeof IssueSchema>;

export const AuditSchema = z
  .strictObject({
    mode: z.enum(["ready", "screens"]),
    appDir: NonEmptyStringSchema,
    sdk: z.strictObject({ xcode: NonEmptyStringSchema, sdk: NonEmptyStringSchema }),
    units: z.array(
      z.strictObject({ name: NonEmptyStringSchema, files: z.array(NonEmptyStringSchema).min(1) }),
    ),
    sdkChanges: z.array(NonEmptyStringSchema).default([]),
    issues: z.array(IssueSchema).default([]),
    clean: z.record(NonEmptyStringSchema, z.array(CategorySchema)).default({}),
    notChecked: z
      .array(
        z.strictObject({
          unit: NonEmptyStringSchema,
          category: CategorySchema,
          reason: NonEmptyStringSchema,
        }),
      )
      .default([]),
    dismissed: z
      .array(
        z.strictObject({
          hits: z.array(NonEmptyStringSchema).min(1),
          reason: NonEmptyStringSchema,
        }),
      )
      .default([]),
    frames: z
      .array(
        z.strictObject({
          frame: NonEmptyStringSchema,
          screen: NonEmptyStringSchema.nullable(),
          pose: NonEmptyStringSchema.nullable(),
          findings: z.array(NonEmptyStringSchema),
        }),
      )
      .default([]),
  })
  .refine(
    (audit) => audit.mode === "screens" || audit.units.length === 0,
    "a ready run has no units",
  )
  .refine(
    (audit) => audit.mode === "ready" || audit.units.length > 0,
    "a screens run needs at least one unit",
  );
export type Audit = z.infer<typeof AuditSchema>;

const ScanSchema = z.strictObject({
  hits: z.array(
    z.strictObject({
      id: NonEmptyStringSchema,
      file: NonEmptyStringSchema,
      line: z.int().positive(),
      text: z.string(),
      categories: z.array(CategorySchema).min(1),
    }),
  ),
  clues: z.array(
    z.strictObject({
      file: NonEmptyStringSchema,
      category: CategorySchema,
      find: NonEmptyStringSchema,
      lines: z.array(z.int().positive()),
      count: z.int().positive(),
    }),
  ),
});
export type Scan = z.infer<typeof ScanSchema>;

export const DuoAuditOutputSchema = z.strictObject({
  approved: z.int().nonnegative(),
  rejected: z.int().nonnegative(),
});
export const schemas = { "duo-audit.output.v1": DuoAuditOutputSchema };

export const readJsonAs = async <T>(path: string, schema: z.ZodType<T>): Promise<Result<T>> => {
  const text = await readText(path);
  if (!text.ok) return text;
  const json = parseJson(text.value);
  if (!json.ok) return { ok: false, error: `${path}: ${json.error}` };
  const parsed = schema.safeParse(json.value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const problems = parsed.error.issues.map(
    (problem) => `${path}: ${problem.path.join(".") || "(root)"}: ${problem.message}`,
  );
  return { ok: false, error: problems.join("\n") };
};

// The iOS 27.1 SDK is the first with the Duo layout and its APIs.
export const isSdkReady = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > 27 || (major === 27 && minor >= 1);
};

type CompiledPattern = Pick<Pattern, "category" | "strength"> &
  Readonly<{ find: string; regex: RegExp }>;

// A name matches whole: `isPad` is not found inside `isPadded`, nor `.pad` inside `.padding`.
const matchWhole = (find: string): RegExp => {
  const before = /^\w/.test(find) ? "(?<!\\w)" : "";
  const after = /\w$/.test(find) ? "(?!\\w)" : "";
  return new RegExp(`${before}${RegExp.escape(find)}${after}`);
};

const COMPILED: readonly CompiledPattern[] = PATTERNS.flatMap(({ category, strength, find }) =>
  find.map((text) => ({ category, strength, find: text, regex: matchWhole(text) })),
);

export const findMatches = (
  line: string,
  categories: readonly Category[],
): readonly CompiledPattern[] => {
  if (line.trimStart().startsWith("//")) return [];
  return COMPILED.filter(
    ({ category, regex }) => categories.includes(category) && regex.test(line),
  );
};

type LineMatches = Readonly<{
  file: string;
  line: number;
  text: string;
  matches: readonly CompiledPattern[];
}>;

const matchFile = async (
  appDir: string,
  file: string,
  categories: readonly Category[],
): Promise<readonly LineMatches[]> => {
  const text = await readText(join(appDir, file));
  if (!text.ok) return [];
  return text.value
    .split("\n")
    .map((line, index) => ({
      file,
      line: index + 1,
      text: line.trim().slice(0, 200),
      matches: findMatches(line, categories),
    }))
    .filter(({ matches }) => matches.length > 0);
};

const SOURCE_FILE =
  /\.(swift|m|mm|h|plist|pbxproj|xcconfig|ya?ml|storyboard|xib)$|\.xcode-version$/;
const THIRD_PARTY = /(^|\/)(Pods|Carthage|vendor|node_modules|\.build)\//;

const listSourceFiles = async (appDir: string): Promise<Result<readonly string[]>> => {
  const listed = await spawn("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: appDir,
  });
  if (listed.code !== 0) return { ok: false, error: `${appDir}: ${listed.stderr.trim()}` };
  const files = [...new Set(listed.stdout.split("\0"))];
  return {
    ok: true,
    value: files.filter((file) => SOURCE_FILE.test(file) && !THIRD_PARTY.test(file)).sort(),
  };
};

const CLUE_LINES = 10;

const buildScan = (lines: readonly LineMatches[]): Scan => {
  const hits = lines
    .map((line) => ({
      ...line,
      categories: line.matches
        .filter(({ strength }) => strength === "hit")
        .map(({ category }) => category),
    }))
    .filter(({ categories }) => categories.length > 0)
    .map(({ file, line, text, categories }, index) => ({
      id: `H${index + 1}`,
      file,
      line,
      text,
      categories: [...new Set(categories)],
    }));
  const clueMatches = lines.flatMap(({ file, line, matches }) =>
    matches
      .filter(({ strength }) => strength === "clue")
      .map(({ category, find }) => ({ file, line, category, find })),
  );
  const grouped = Map.groupBy(clueMatches, ({ file, category, find }) =>
    [file, category, find].join("\0"),
  );
  const clues = [...grouped.values()].flatMap((group) => {
    const [first] = group;
    if (first === undefined) return [];
    const { file, category, find } = first;
    const found = group.map(({ line }) => line);
    return [{ file, category, find, lines: found.slice(0, CLUE_LINES), count: found.length }];
  });
  return { hits, clues };
};

// A ready run searches every file for the app-wide categories. A screens run searches its screens'
// files for every category.
const runScan = async (audit: Audit): Promise<Result<Scan>> => {
  const listed = await listSourceFiles(audit.appDir);
  if (!listed.ok) return listed;
  const unitFiles = [...new Set(audit.units.flatMap(({ files }) => files))].sort();
  const missing = unitFiles.filter((file) => !listed.value.includes(file));
  if (missing.length > 0) {
    return { ok: false, error: `not a source file under ${audit.appDir}: ${missing.join(", ")}` };
  }
  const [files, categories] =
    audit.mode === "ready" ? [listed.value, APP_CATEGORIES] : [unitFiles, CATEGORIES];
  const matched = await Promise.all(files.map((file) => matchFile(audit.appDir, file, categories)));
  return { ok: true, value: buildScan(matched.flat()) };
};

const checkHits = (audit: Audit, scan: Scan): readonly string[] => {
  const answered = new Set([...audit.issues, ...audit.dismissed].flatMap((answer) => answer.hits));
  const known = new Set(scan.hits.map(({ id }) => id));
  return [
    ...scan.hits
      .filter(({ id }) => !answered.has(id))
      .map(
        ({ id, file, line }) => `${id} ${file}:${line} is neither in an issue's hits nor dismissed`,
      ),
    ...[...answered].filter((id) => !known.has(id)).map((id) => `${id} is not in the scan`),
  ];
};

const checkCoverage = (audit: Audit): readonly string[] => {
  const expected =
    audit.mode === "ready"
      ? [{ name: "app", categories: APP_CATEGORIES }]
      : audit.units.map(({ name }) => ({ name, categories: SCREEN_CATEGORIES }));
  return expected.flatMap(({ name, categories }) => {
    const answered = new Set([
      ...(audit.clean[name] ?? []),
      ...audit.issues
        .filter(({ screen, affects }) => screen === name || affects.includes(name))
        .map(({ category }) => category),
      ...audit.notChecked.filter(({ unit }) => unit === name).map(({ category }) => category),
    ]);
    const open = categories.filter((category) => !answered.has(category));
    if (open.length === 0) return [];
    return [
      `${name} has no answer for: ${open.join(", ")}. Add an issue, list it under clean, or under notChecked with a reason`,
    ];
  });
};

const checkIssue = async (issue: Issue, audit: Audit): Promise<readonly string[]> => {
  const units = audit.units.map(({ name }) => name);
  const hasText = async (file: string, text: string): Promise<boolean> =>
    (await readIfExists(join(audit.appDir, file)))?.includes(text) === true;
  const { code, keepsOld, root } = issue;
  return [
    ...([...units, "app"].includes(issue.screen)
      ? []
      : [`${issue.id}: screen "${issue.screen}" is not a unit or "app"`]),
    ...issue.affects
      .filter((screen) => !units.includes(screen))
      .map(
        (screen) =>
          `${issue.id} affects "${screen}", which is not in this run: keep the old helper for it and name it in keepsOld`,
      ),
    ...(code === null || (await hasText(root.file, code))
      ? []
      : [`${issue.id}: its code is not in ${root.file}; copy the exact text`]),
    ...(keepsOld === null || (await hasText(keepsOld.file, keepsOld.symbol))
      ? []
      : [`${issue.id}: keepsOld names ${keepsOld.symbol}, which is not in ${keepsOld.file}`]),
  ];
};

const checkIssues = async (audit: Audit): Promise<readonly string[]> => {
  const ids = audit.issues.map(({ id }) => id);
  const repeated = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  const problems = await Promise.all(audit.issues.map((issue) => checkIssue(issue, audit)));
  return [...repeated.map((id) => `${id} is used by more than one issue`), ...problems.flat()];
};

// ticket-fetcher puts a ticket's designs in the run's artifacts/design, beside the audit.
const checkFrames = async (audit: Audit, artifactsDir: string): Promise<readonly string[]> => {
  const named = new Set(audit.frames.map(({ frame }) => basename(frame)));
  const images = await Array.fromAsync(
    new Bun.Glob("design/*.{png,jpg,jpeg,webp}").scan({ cwd: artifactsDir }),
  );
  return images
    .map((image) => basename(image))
    .filter((image) => !named.has(image))
    .sort()
    .map((image) => `design frame ${image} is not in frames`);
};

const findProblems = async (
  audit: Audit,
  scan: Scan,
  artifactsDir: string,
): Promise<readonly string[]> => [
  ...checkHits(audit, scan),
  ...checkCoverage(audit),
  ...(await checkIssues(audit)),
  ...(await checkFrames(audit, artifactsDir)),
];

const checkAnswers = (audit: Audit): readonly string[] =>
  audit.issues
    .filter((issue) => issue.approved && issue.question !== null && issue.answer === null)
    .map(({ id }) => `${id} is approved but its question has no answer`);

const checkCounts = (audit: Audit, output: unknown): readonly string[] => {
  const reply = DuoAuditOutputSchema.safeParse(output);
  if (!reply.success) return [];
  const approved = audit.issues.filter((issue) => issue.approved).length;
  const rejected = audit.issues.length - approved;
  if (reply.data.approved === approved && reply.data.rejected === rejected) return [];
  return [
    `the reply says ${reply.data.approved} approved and ${reply.data.rejected} rejected; the file has ${approved} and ${rejected}`,
  ];
};

const failWith = (messages: readonly string[]): VerifierResult => ({
  pass: messages.length === 0,
  findings: messages.map((message): Finding => ({ message })),
});

// The duo-audit stage's verifier: every hit, category and design frame has an answer, every issue
// points at code that is there, and every approved question was answered.
export const checkDuoAudit = async (input: VerifierInput): Promise<VerifierResult> => {
  const pathOf = (type: string): string =>
    input.artifacts.flatMap((artifact) =>
      artifact.type === type && "path" in artifact ? [artifact.path] : [],
    )[0] ?? "";
  const auditPath = pathOf("duo-issues");
  const audit = await readJsonAs(auditPath, AuditSchema);
  if (!audit.ok) return failWith([audit.error]);
  const scan = await readJsonAs(pathOf("duo-scan"), ScanSchema);
  if (!scan.ok) return failWith([scan.error]);
  return failWith([
    ...(await findProblems(audit.value, scan.value, dirname(auditPath))),
    ...checkAnswers(audit.value),
    ...checkCounts(audit.value, input.output),
  ]);
};

const formatQuestion = (issue: Issue): readonly string[] => {
  if (issue.question === null) return [];
  const choices = (issue.choices ?? [])
    .map((choice, index) => `(${index + 1}) ${choice}${index === 0 ? " (recommended)" : ""}`)
    .join(" · ");
  const answer = issue.answer === null ? [] : [`  - Answer: ${issue.answer}`];
  return [`  - **Question:** ${issue.question} ${choices}`, ...answer];
};

const endSentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

const formatIssue = (issue: Issue): string => {
  const also = issue.also.length === 0 ? "" : `, also ${issue.also.join(", ")}`;
  return [
    `- [${issue.approved ? "x" : " "}] **${issue.id}** · ${issue.level} · ${issue.category}: ${issue.summary}`,
    `  - Where: \`${issue.root.file}\`${also}`,
    ...(issue.affects.length === 0 ? [] : [`  - Also fixes: ${issue.affects.join(", ")}`]),
    ...(issue.keepsOld === null
      ? []
      : [
          `  - Old version stays: \`${issue.keepsOld.symbol}\` in \`${issue.keepsOld.file}\`, for ${issue.keepsOld.usedBy.join(", ")}`,
        ]),
    `  - Fix: ${endSentence(issue.choice)} Why: ${endSentence(issue.why)}`,
    `  - Check (${issue.check.where}): ${issue.check.pose}: ${issue.check.expect}`,
    ...formatQuestion(issue),
  ].join("\n");
};

const formatSection = (title: string, lines: readonly string[]): readonly string[] =>
  lines.length === 0 ? [] : [`## ${title}\n\n${lines.join("\n")}`];

const formatCount = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export const renderReport = (audit: Audit): string => {
  const { issues } = audit;
  const countLevel = (level: Issue["level"]): number =>
    issues.filter((issue) => issue.level === level).length;
  const questions = issues.filter(({ question }) => question !== null);
  const screens = [...new Set(["app", ...audit.units.map(({ name }) => name)])];
  const title =
    audit.mode === "ready" ? "is the app ready?" : audit.units.map(({ name }) => name).join(", ");
  const summary = [
    `Built with Xcode ${audit.sdk.xcode}, iOS ${audit.sdk.sdk} SDK.`,
    `${formatCount(issues.length, "issue")}: ${formatCount(countLevel("blocker"), "blocker")}, ${countLevel("major")} major, ${countLevel("polish")} polish. ${formatCount(questions.length, "question")} for you.`,
    ...(audit.mode === "ready" && issues.length === 0
      ? ["The app is ready for the iOS 27.1 SDK. Port its screens with `yok run duo-screens`."]
      : []),
  ].join("\n");
  return `${[
    `# Duo audit: ${title}`,
    summary,
    ...formatSection(
      "Questions for you",
      questions.map(({ id, question }) => `- **${id}**: ${question}`),
    ),
    ...screens.flatMap((screen) =>
      formatSection(screen, issues.filter((issue) => issue.screen === screen).map(formatIssue)),
    ),
    ...formatSection(
      "What moving to the new SDK changes",
      audit.sdkChanges.map((change) => `- ${change}`),
    ),
    ...formatSection(
      "Design frames",
      audit.frames.map(
        ({ frame, screen, pose, findings }) =>
          `- \`${frame}\`: ${screen ?? "no matching screen"}${pose === null ? "" : `, ${pose}`}. ${findings.join(" ") || "Nothing found."}`,
      ),
    ),
    ...formatSection(
      "Not checked",
      audit.notChecked.map(({ unit, category, reason }) => `- ${unit}, ${category}: ${reason}`),
    ),
    ...formatSection(
      "Matches that are fine",
      audit.dismissed.map(({ hits, reason }) => `- ${hits.join(", ")}: ${reason}`),
    ),
  ].join("\n\n")}\n`;
};

const writeText = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};

type SourceText = Readonly<{ file: string; text: string }>;

const LAUNCH_SCREEN =
  /<key>UILaunch(Screens?|StoryboardName|Storyboards)<\/key>|INFOPLIST_KEY_UILaunch(Screen_Generation = YES|StoryboardName)/;
const SCENE_DELEGATE = /UISceneDelegateClassName|\bdelegateClass\s*=/;
const SWIFTUI_APP = /@main\s+(?:\w+\s+)*(?:struct|class)\s+\w+\s*:\s*(?:SwiftUI\.)?App\b/;

// What the source lacks for an app built with the iOS 27.1 SDK to launch and be uploaded.
export const findMissing = (sources: readonly SourceText[]): readonly string[] => {
  const has = (pattern: RegExp): boolean => sources.some(({ text }) => pattern.test(text));
  return [
    ...(has(SCENE_DELEGATE) || has(SWIFTUI_APP)
      ? []
      : ["scene lifecycle: without it the app does not launch when built with the iOS 27 SDK"]),
    ...(has(LAUNCH_SCREEN) ? [] : ["launch screen: without one the App Store rejects the upload"]),
  ];
};

const reportReadiness = async (appDir: string): Promise<Result<string>> => {
  const listed = await listSourceFiles(appDir);
  if (!listed.ok) return listed;
  const sources = await Promise.all(
    listed.value.map(async (file) => ({
      file,
      text: (await readIfExists(join(appDir, file))) ?? "",
    })),
  );
  const options = { cwd: appDir };
  const [xcode, sdk, selected] = await Promise.all([
    spawn("xcodebuild", ["-version"], options),
    spawn("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"], options),
    spawn("xcode-select", ["-p"], options),
  ]);
  const installed = await Array.fromAsync(
    new Bun.Glob("Xcode*.app").scan({ cwd: "/Applications", onlyFiles: false }),
  );
  const version = sdk.stdout.trim();
  const report = {
    xcode: /Xcode (\S+)/.exec(xcode.stdout)?.[1] ?? null,
    sdk: version || null,
    sdkReady: isSdkReady(version),
    selected: selected.stdout.trim(),
    installed: installed.sort().map((name) => join("/Applications", name)),
    missing: findMissing(sources),
  };
  return { ok: true, value: JSON.stringify(report, null, 2) };
};

const USAGE = `usage: audit.ts ready --app DIR
       audit.ts scan --audit duo-issues.json --out duo-scan.json
       audit.ts report --audit duo-issues.json --scan duo-scan.json --out duo-audit.md`;

const scanApp = async (auditPath: string, out: string): Promise<Result<string>> => {
  const audit = await readJsonAs(auditPath, AuditSchema);
  if (!audit.ok) return audit;
  const scan = await runScan(audit.value);
  if (!scan.ok) return scan;
  await writeText(out, `${JSON.stringify(scan.value, null, 2)}\n`);
  const { hits, clues } = scan.value;
  return { ok: true, value: `${out}: ${hits.length} hits, ${clues.length} clues` };
};

const writeReport = async (
  auditPath: string,
  scanPath: string,
  out: string,
): Promise<Result<string>> => {
  const audit = await readJsonAs(auditPath, AuditSchema);
  if (!audit.ok) return audit;
  const scan = await readJsonAs(scanPath, ScanSchema);
  if (!scan.ok) return scan;
  const problems = await findProblems(audit.value, scan.value, dirname(auditPath));
  if (problems.length > 0) return { ok: false, error: problems.join("\n") };
  await writeText(out, renderReport(audit.value));
  return { ok: true, value: out };
};

const runCommand = async (argv: readonly string[]): Promise<Result<string>> => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      app: { type: "string" },
      audit: { type: "string" },
      scan: { type: "string" },
      out: { type: "string" },
    },
  });
  const [command] = positionals;
  const { app, audit, scan, out } = values;
  if (command === "ready" && app) return reportReadiness(app);
  if (command === "scan" && audit && out) return scanApp(audit, out);
  if (command === "report" && audit && scan && out) return writeReport(audit, scan, out);
  return { ok: false, error: USAGE };
};

// `yok orchestrate skill run` imports this file and calls main; bun can also run it directly.
export const main = async (argv: readonly string[]): Promise<number> => {
  const result = await runCommand(argv);
  if (!result.ok) {
    console.error(result.error);
    return 1;
  }
  console.log(result.value);
  return 0;
};

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

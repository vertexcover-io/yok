import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  type Finding,
  NonEmptyStringSchema,
  type Result,
  readIfExists,
  spawn,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";
import {
  type Audit,
  AuditSchema,
  CATEGORIES,
  type Issue,
  readJsonAs,
} from "../../duo-audit/scripts/audit.ts";
import { CATEGORY_REFERENCES } from "../../duo-audit/scripts/patterns.ts";

const FixOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({
    id: NonEmptyStringSchema,
    status: z.literal("fixed"),
    commit: z.string().regex(/^[0-9a-f]{7,40}$/, "a commit hash"),
    // why the old code is still in the file, such as a deprecated wrapper that must stay
    kept: NonEmptyStringSchema.optional(),
  }),
  z.strictObject({
    id: NonEmptyStringSchema,
    status: z.enum(["skipped", "blocked"]),
    reason: NonEmptyStringSchema,
  }),
]);
type FixOutcome = z.infer<typeof FixOutcomeSchema>;
const FixOutcomesSchema = z.array(FixOutcomeSchema);

export const DuoFixOutputSchema = z.strictObject({
  fixed: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  blocked: z.int().nonnegative(),
  qaTask: NonEmptyStringSchema,
});
export const schemas = { "duo-fix.output.v1": DuoFixOutputSchema };

const readOutcomes = async (path: string): Promise<Result<readonly FixOutcome[]>> =>
  (await readIfExists(path)) === null
    ? { ok: true, value: [] }
    : readJsonAs(path, FixOutcomesSchema);

const listApproved = (audit: Audit): readonly Issue[] =>
  audit.issues.filter(({ approved }) => approved);

const listOpen = (audit: Audit, outcomes: readonly FixOutcome[]): readonly Issue[] =>
  listApproved(audit).filter((issue) => !outcomes.some(({ id }) => id === issue.id));

const describeOpen = (issues: readonly Issue[]): readonly string[] =>
  issues.map(({ id }) => `${id} is approved and has no outcome`);

const pickNext = (audit: Audit, outcomes: readonly FixOutcome[]): object => {
  const open = listOpen(audit, outcomes);
  const category = CATEGORIES.find((name) => open.some((issue) => issue.category === name));
  if (category === undefined) return { left: 0 };
  return {
    left: open.length,
    category,
    reference: `duo-fix.${CATEGORY_REFERENCES[category]}`,
    appDir: audit.appDir,
    issues: open.filter((issue) => issue.category === category),
  };
};

const DEVICE_CHECK = /\b(isDuo|isIPhoneDuo|iPhoneDuo|hasMultipleDisplays)\b|iPhone19,4/;

const checkCommit = async (appDir: string, commit: string): Promise<readonly string[]> => {
  const shown = await spawn("git", ["show", "--format=", "--unified=0", commit, "--"], {
    cwd: appDir,
  });
  if (shown.code !== 0) return [`commit ${commit} is not in ${appDir}`];
  return shown.stdout
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++") && DEVICE_CHECK.test(line))
    .map(
      (line) =>
        `commit ${commit} adds a device check: ${line.slice(1).trim()}. Branch on the size class or the space instead`,
    );
};

const checkOldCode = async (
  audit: Audit,
  outcomes: readonly FixOutcome[],
): Promise<readonly string[]> => {
  const checked = outcomes.map(async (outcome) => {
    const issue = audit.issues.find(({ id }) => id === outcome.id);
    if (outcome.status !== "fixed" || outcome.kept !== undefined) return [];
    if (issue === undefined || issue.code === null) return [];
    const text = await readIfExists(join(audit.appDir, issue.root.file));
    if (!text?.includes(issue.code)) return [];
    return [
      `${issue.id} is fixed but its old code is still in ${issue.root.file}; fix it, or record --kept with the reason`,
    ];
  });
  return (await Promise.all(checked)).flat();
};

// duo-fix puts this in the comment above a helper it leaves for screens not ported yet.
const OLD_MARK = "DUO-OLD";

const checkOldHelpers = async (
  audit: Audit,
  outcomes: readonly FixOutcome[],
): Promise<readonly string[]> => {
  const checked = outcomes.map(async (outcome) => {
    const keepsOld = audit.issues.find(({ id }) => id === outcome.id)?.keepsOld;
    if (outcome.status !== "fixed" || !keepsOld) return [];
    const text = (await readIfExists(join(audit.appDir, keepsOld.file))) ?? "";
    if (text.includes(keepsOld.symbol) && text.includes(OLD_MARK)) return [];
    return [
      `${outcome.id} keeps ${keepsOld.symbol} for ${keepsOld.usedBy.join(", ")}: it must still be in ${keepsOld.file}, with a ${OLD_MARK} comment`,
    ];
  });
  return (await Promise.all(checked)).flat();
};

const failWith = (messages: readonly string[]): VerifierResult => ({
  pass: messages.length === 0,
  findings: messages.map((message): Finding => ({ message })),
});

// The duo-fix stage's verifier: every approved issue has an outcome, a fixed one's old code is
// gone, and no commit adds a check for the device itself.
export const checkDuoFixes = async (input: VerifierInput): Promise<VerifierResult> => {
  const pathOf = (type: string): string =>
    input.artifacts.flatMap((artifact) =>
      artifact.type === type && "path" in artifact ? [artifact.path] : [],
    )[0] ?? "";
  const resultsPath = pathOf("duo-fixes");
  const outcomes = await readJsonAs(resultsPath, FixOutcomesSchema);
  if (!outcomes.ok) return failWith([outcomes.error]);
  // duo-audit wrote the issues beside this file
  const audit = await readJsonAs(join(dirname(resultsPath), "duo-issues.json"), AuditSchema);
  if (!audit.ok) return failWith([audit.error]);
  const commits = new Set(
    outcomes.value.flatMap((outcome) => (outcome.status === "fixed" ? [outcome.commit] : [])),
  );
  const { appDir } = audit.value;
  return failWith([
    ...describeOpen(listOpen(audit.value, outcomes.value)),
    ...(await checkOldCode(audit.value, outcomes.value)),
    ...(await checkOldHelpers(audit.value, outcomes.value)),
    ...(await Promise.all([...commits].map((commit) => checkCommit(appDir, commit)))).flat(),
  ]);
};

const writeText = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
};

type RecordFlags = Readonly<{
  id?: string[] | undefined;
  status?: string | undefined;
  commit?: string | undefined;
  kept?: string | undefined;
  reason?: string | undefined;
}>;

const recordOutcomes = async (
  audit: Audit,
  outcomes: readonly FixOutcome[],
  flags: RecordFlags,
  resultsPath: string,
): Promise<Result<string>> => {
  const { id: ids = [], ...fields } = flags;
  const approved = listApproved(audit).map(({ id }) => id);
  const unknown = ids.filter((id) => !approved.includes(id));
  if (ids.length === 0) return { ok: false, error: "name at least one --id" };
  if (unknown.length > 0) {
    return { ok: false, error: `not an approved issue: ${unknown.join(", ")}` };
  }
  const recorded = FixOutcomesSchema.safeParse(ids.map((id) => ({ id, ...fields })));
  if (!recorded.success) return { ok: false, error: z.prettifyError(recorded.error) };
  const kept = outcomes.filter(({ id }) => !ids.includes(id));
  await writeText(resultsPath, `${JSON.stringify([...kept, ...recorded.data], null, 2)}\n`);
  return { ok: true, value: `${ids.join(", ")}: ${fields.status}` };
};

const buildQaTask = (mode: Audit["mode"], fixed: readonly Issue[]): string => {
  if (fixed.length === 0) return "No Duo issue was fixed, so there is nothing to verify.";
  const inSimulator = fixed.filter(({ check }) => check.where === "simulator");
  const onDevice = fixed.filter(({ check }) => check.where === "device");
  const screens = [...new Set(fixed.flatMap(({ screen, affects }) => [screen, ...affects]))];
  const formatCheck = ({ id, screen, affects, check }: Issue): string =>
    `- ${id} · ${[screen, ...affects].join(", ")} · ${check.pose}: ${check.expect}`;
  const always =
    mode === "ready"
      ? [
          "- duo-launch · app: the app launches to its first screen on the iPhone Duo simulator, closed and then open, and stays running through a fold.",
          "- duo-ordinary-iphone · app: the app launches and its main flow works as before on an ordinary iPhone on iOS 27.2 or newer.",
        ]
      : [
          `- duo-poses · ${screens.join(", ")}: each of these screens is walked through every pose in that reference's pose grid, and nothing is cut off, covered or lost.`,
          `- duo-ordinary-iphone · ${screens.join(", ")}: each of these screens looks and works as before on an ordinary iPhone on iOS 27.2 or newer, apart from what a line above says changes there.`,
        ];
  return [
    "Verify the iPhone Duo fixes on the iPhone Duo simulator. Read `yok orchestrate skill ref duo-fix.simulator` first: it has the poses, how to fold the simulator, and its traps.",
    `Each line below is one requirement, named by its id:\n${inSimulator.map(formatCheck).join("\n")}`,
    ...always,
    ...(onDevice.length === 0
      ? []
      : [
          `The simulator cannot show these. Grade them NOT VERIFIED, needing a real iPhone Duo:\n${onDevice.map(formatCheck).join("\n")}`,
        ]),
  ].join("\n");
};

const reportFixes = async (
  audit: Audit,
  outcomes: readonly FixOutcome[],
  out: string,
): Promise<Result<string>> => {
  const open = listOpen(audit, outcomes);
  if (open.length > 0) return { ok: false, error: describeOpen(open).join("\n") };
  const fixes = outcomes.flatMap((outcome) => (outcome.status === "fixed" ? [outcome] : []));
  const skipped = outcomes.flatMap((outcome) => (outcome.status === "skipped" ? [outcome] : []));
  const blocked = outcomes.flatMap((outcome) => (outcome.status === "blocked" ? [outcome] : []));
  const issueOf = (id: string): Issue | undefined => audit.issues.find((issue) => issue.id === id);
  const fixedIssues = fixes.flatMap(({ id }) => issueOf(id) ?? []);
  const qaTask = buildQaTask(audit.mode, fixedIssues);
  const formatLeft = (left: ReadonlyArray<Readonly<{ id: string; reason: string }>>): string =>
    left.map(({ id, reason }) => `- **${id}**: ${reason}`).join("\n") || "None.";
  const fixedLines = fixes.map(
    ({ id, commit, kept }) =>
      `- **${id}** (${commit.slice(0, 8)}): ${issueOf(id)?.summary} Fix: ${issueOf(id)?.choice}${kept === undefined ? "" : ` Old code kept: ${kept}.`}`,
  );
  const report = [
    "# iPhone Duo fixes",
    `## Fixed\n\n${fixedLines.join("\n") || "None."}`,
    `## Skipped\n\n${formatLeft(skipped)}`,
    `## Blocked\n\n${formatLeft(blocked)}`,
    `## What to verify\n\n${qaTask}`,
  ].join("\n\n");
  await writeText(out, `${report}\n`);
  const reply: z.infer<typeof DuoFixOutputSchema> = {
    fixed: fixes.length,
    skipped: skipped.length,
    blocked: blocked.length,
    qaTask,
  };
  return { ok: true, value: JSON.stringify(reply) };
};

const USAGE = `usage: fix.ts next --issues duo-issues.json --results duo-fixes.json
       fix.ts record --issues … --results … --id ID [--id ID] --status fixed --commit SHA [--kept REASON]
       fix.ts record --issues … --results … --id ID [--id ID] --status skipped|blocked --reason TEXT
       fix.ts report --issues … --results … --out implementation.md`;

const runCommand = async (argv: readonly string[]): Promise<Result<string>> => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      issues: { type: "string" },
      results: { type: "string" },
      out: { type: "string" },
      id: { type: "string", multiple: true },
      status: { type: "string" },
      commit: { type: "string" },
      kept: { type: "string" },
      reason: { type: "string" },
    },
  });
  const [command] = positionals;
  const { issues: issuesPath, results: resultsPath, out, ...flags } = values;
  if (!issuesPath || !resultsPath) return { ok: false, error: USAGE };
  const audit = await readJsonAs(issuesPath, AuditSchema);
  if (!audit.ok) return audit;
  const outcomes = await readOutcomes(resultsPath);
  if (!outcomes.ok) return outcomes;
  if (command === "next") {
    return { ok: true, value: JSON.stringify(pickNext(audit.value, outcomes.value), null, 2) };
  }
  if (command === "record") {
    return recordOutcomes(audit.value, outcomes.value, flags, resultsPath);
  }
  if (command === "report" && out) return reportFixes(audit.value, outcomes.value, out);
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

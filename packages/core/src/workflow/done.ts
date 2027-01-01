import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, posix, relative } from "node:path";
import type { ArtifactRef, ArtifactRow, FileArtifact, JsonValue, NodeRun, Result } from "@yok/sdk";
import { findNewestArtifacts, isGroupPattern } from "@yok/sdk/internal";
import * as z from "zod";
import type { PlanAgentNode, PlanStage } from "./types.ts";
import { VerifierIssueSchema } from "./verifiers.ts";

// Whether a done is acceptable: the checks every done gets, and the artifacts a stage reads.
// runs.ts reads and writes the run's records in yok.db; this file never does.

// Why a done is rejected; each issue names what to fix.
export const CompletionIssueSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("output-schema"),
    schema: z.string(),
    path: z.string(),
    message: z.string(),
  }),
  z.strictObject({ kind: z.literal("required-artifact"), name: z.string() }),
  z.strictObject({
    kind: z.literal("artifact-file"),
    name: z.string(),
    path: z.string(),
    reason: z.enum(["missing", "not-file", "outside-run", "invalid-artifacts-dir"]),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("summary"),
    reason: z.enum(["missing", "too-many-lines", "too-long", "not-prose"]),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("artifact-name"),
    type: z.string(),
    name: z.string(),
    reason: z.literal("duplicate"),
  }),
  z.strictObject({
    kind: z.literal("artifact-path"),
    path: z.string(),
    reason: z.literal("duplicate"),
    message: z.string(),
  }),
  ...VerifierIssueSchema.options,
]);
export type CompletionIssue = z.infer<typeof CompletionIssueSchema>;

// Each file's path, and each link's type and name, passed again after its first time.
const duplicateIssues = (artifacts: readonly ArtifactRef[]): readonly CompletionIssue[] =>
  artifacts.flatMap((artifact, index): CompletionIssue[] => {
    const earlier = artifacts.slice(0, index);
    if ("path" in artifact) {
      const { path } = artifact;
      if (!earlier.some((other) => "path" in other && other.path === path)) return [];
      const message = `${path} is passed twice: pass each file once, under one type`;
      return [{ kind: "artifact-path", path, reason: "duplicate", message }];
    }
    const { type, name } = artifact;
    return earlier.some((other) => "url" in other && other.type === type && other.name === name)
      ? [{ kind: "artifact-name", type, name, reason: "duplicate" }]
      : [];
  });

export const SUMMARY_LIMIT = 700;
export const SUMMARY_LINES = 10;
const SUMMARY_RULE =
  "pass --summary with a headline for a person who has not read the run, and under it a line for each fact that matters";

const summaryIssue = (
  reason: Extract<CompletionIssue, { kind: "summary" }>["reason"],
  problem: string,
): readonly CompletionIssue[] => [
  { kind: "summary", reason, message: `summary ${problem}; ${SUMMARY_RULE}` },
];

// The thread and the run's page show the summary as it is, so it must be short and in plain words.
export const summaryIssues = (summary: string | undefined): readonly CompletionIssue[] => {
  if (summary === undefined) return summaryIssue("missing", "is missing");
  if (summary.trim().split("\n").length > SUMMARY_LINES) {
    return summaryIssue("too-many-lines", `has more than ${SUMMARY_LINES} lines`);
  }
  if (summary.length > SUMMARY_LIMIT) {
    return summaryIssue("too-long", `is over ${SUMMARY_LIMIT} characters`);
  }
  if (/^[[{`<]/.test(summary.trim())) return summaryIssue("not-prose", "reads as JSON or code");
  return [];
};

const requiredIssues = (
  stage: PlanStage | undefined,
  artifacts: readonly ArtifactRef[],
): readonly CompletionIssue[] =>
  (stage?.produces ?? [])
    .filter((produced) => !produced.optional)
    .filter((produced) => !artifacts.some((artifact) => artifact.type === produced.artifact))
    .map((produced) => ({ kind: "required-artifact", name: produced.artifact }));

// The run's artifacts/ folder, resolved, or undefined when it is not a real folder in the run.
const findArtifactsDir = async (runDir: string): Promise<string | undefined> => {
  try {
    const [dir, run] = await Promise.all([realpath(join(runDir, "artifacts")), realpath(runDir)]);
    return dir === join(run, "artifacts") ? dir : undefined;
  } catch {
    return undefined;
  }
};

// Whether `child` sits inside `parent`. Pass real paths (realpath) so a symlink cannot lead out.
export const isInsideDir = (parent: string, child: string): boolean => {
  const fromParent = relative(parent, child);
  return !(isAbsolute(fromParent) || fromParent === ".." || fromParent.startsWith("../"));
};

// Decides which files are safe to send off this machine. It checks where each file really is at the
// moment of sending, and keeps only files inside this run's artifacts/ folder. A file that was
// deleted, or replaced by a shortcut pointing elsewhere (say, to the .env secrets file), is left out.
// So is the artifacts/ folder itself, which would send everything.
export const realPathsInArtifacts = async (
  runDir: string,
  paths: readonly string[],
): Promise<readonly string[]> => {
  const root = await findArtifactsDir(runDir);
  if (root === undefined || paths.length === 0) return [];
  const real = await Promise.all(
    paths.map((path) => realpath(join(runDir, path)).catch(() => null)),
  );
  return real.filter(
    (path): path is string => path !== null && path !== root && isInsideDir(root, path),
  );
};

type ArtifactFileIssue = Extract<CompletionIssue, { kind: "artifact-file" }>;

const fileIssue = async (
  runDir: string,
  artifactsDir: string,
  artifact: Readonly<{ name: string; path: string }>,
): Promise<readonly ArtifactFileIssue[]> => {
  const path = join(runDir, artifact.path);
  const { name } = artifact;
  try {
    const actual = await realpath(path);
    const outside = !isInsideDir(artifactsDir, actual);
    if (!outside && (await stat(actual)).isFile()) return [];
    const reason = outside ? "outside-run" : "not-file";
    const message = `artifact ${name}: ${path} must be a file inside artifacts/`;
    return [{ kind: "artifact-file", name, path, reason, message }];
  } catch {
    const message = `artifact ${name}: ${path} does not exist`;
    return [{ kind: "artifact-file", name, path, reason: "missing", message }];
  }
};

const invalidArtifactsDirIssue = (runDir: string): ArtifactFileIssue => ({
  kind: "artifact-file",
  name: "artifacts",
  path: join(runDir, "artifacts"),
  reason: "invalid-artifacts-dir",
  message: `run artifacts/ must be a real directory inside ${runDir}`,
});

// What done would refuse about one artifact file, or undefined when done would take it.
export const findArtifactFileIssue = async (
  runDir: string,
  artifact: Readonly<{ name: string; path: string }>,
): Promise<ArtifactFileIssue | undefined> => {
  const artifactsDir = await findArtifactsDir(runDir);
  if (artifactsDir === undefined) return invalidArtifactsDirIssue(runDir);
  return (await fileIssue(runDir, artifactsDir, artifact))[0];
};

const verifyArtifacts = async (
  runDir: string,
  stage: PlanStage | undefined,
  artifacts: readonly ArtifactRef[],
): Promise<readonly CompletionIssue[]> => {
  const named = [...duplicateIssues(artifacts), ...requiredIssues(stage, artifacts)];
  const artifactsDir = await findArtifactsDir(runDir);
  if (artifactsDir === undefined) return [...named, invalidArtifactsDirIssue(runDir)];
  const files = await Promise.all(
    artifacts.flatMap((artifact) =>
      "path" in artifact
        ? [fileIssue(runDir, artifactsDir, { name: artifact.type, path: artifact.path })]
        : [],
    ),
  );
  return [...named, ...files.flat()];
};

// What is wrong with a done before any verifier runs: its artifact files and its output's schema.
// The schema a node's output must match, or undefined when the node takes plain text.
const findOutputSchema = (
  node: PlanAgentNode,
): Readonly<{ name: string; schema: z.ZodType }> | undefined => {
  if (node.stage !== undefined) return node.stage.output;
  if (node.output === undefined || node.outputSchema === undefined) return undefined;
  return { name: node.output.zodSchema, schema: node.outputSchema };
};

// The output a done hands in: kept as text, or parsed as JSON when the node names a schema.
export const readOutput = (
  node: PlanAgentNode,
  text: string,
): Result<JsonValue, CompletionIssue> => {
  const declared = findOutputSchema(node);
  if (declared === undefined) return { ok: true, value: text };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    const message = "output is not valid JSON";
    return {
      ok: false,
      error: { kind: "output-schema", schema: declared.name, path: "", message },
    };
  }
};

export const findDefaultIssues = async (
  node: PlanAgentNode,
  output: JsonValue,
  artifacts: readonly ArtifactRef[],
  runDir: string,
): Promise<readonly CompletionIssue[]> => {
  const artifactIssues = await verifyArtifacts(runDir, node.stage, artifacts);
  const declared = findOutputSchema(node);
  const parsed = declared?.schema.safeParse(output);
  const name = declared?.name ?? "text";
  const schemaIssues: CompletionIssue[] =
    parsed === undefined || parsed.success
      ? []
      : parsed.error.issues.map(
          (issue): CompletionIssue => ({
            kind: "output-schema",
            schema: name,
            path: issue.path.map(String).join("."),
            message: issue.message,
          }),
        );
  return [...artifactIssues, ...schemaIssues];
};

// The files a pattern such as artifacts/phases/* names now, in number order: phase-2 before phase-10.
export const listMatchingFiles = async (
  runDir: string,
  pattern: string,
): Promise<readonly string[]> => {
  const folder = posix.dirname(pattern);
  const names = new Bun.Glob(posix.basename(pattern));
  const entries = await readdir(join(runDir, folder), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && names.match(entry.name))
    .map((entry) => posix.join(folder, entry.name))
    .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }));
};

// The newest row of a file last written at WRITTEN_AT, in ms, except that a draft counts only once its
// step has written the file: until then a loop's next pass leaves the file as the pass before it did.
// A file written before it was registered has its draft alone. ROWS are oldest first.
export const pickWrittenRow = <Row extends Pick<ArtifactRow, "status" | "createdAt">>(
  rows: readonly Row[],
  writtenAt: number,
): Row | undefined =>
  rows.findLast(
    ({ status, createdAt }) => status !== "draft" || Date.parse(createdAt) <= writtenAt,
  ) ?? rows.at(-1);

// What yok registers as a stage starts: each file and group its SKILL.md gives a path.
export const listRegisteredArtifacts = (stage: PlanStage): FileArtifact[] =>
  stage.produces.flatMap(({ artifact, path, title, internal }) =>
    path === undefined
      ? []
      : [
          {
            type: artifact,
            path: `artifacts/${path}`,
            ...(title === undefined ? {} : { title }),
            ...(internal ? { internal } : {}),
          },
        ],
  );

// What a finished node's artifacts are saved as: a file its stage calls internal, or does not name,
// is marked so, one handed over with no title gets its stage's, and each group the stage names is
// added once it holds a file. A node whose stage names nothing keeps every file as it is.
export const markArtifacts = async (
  runDir: string,
  stage: PlanStage | undefined,
  artifacts: readonly ArtifactRef[],
): Promise<readonly ArtifactRef[]> => {
  if (stage === undefined || stage.produces.length === 0) return artifacts;
  const marked = artifacts.map((artifact) => {
    if (!("path" in artifact)) return artifact;
    const ofType = stage.produces.filter((produced) => produced.artifact === artifact.type);
    const title = artifact.title ?? ofType.find((produced) => produced.title)?.title;
    const isMain = ofType.some((produced) => !produced.internal);
    return {
      ...artifact,
      ...(title === undefined ? {} : { title }),
      ...(isMain ? {} : { internal: true as const }),
    };
  });
  const groups = await Promise.all(
    listRegisteredArtifacts(stage)
      .filter(({ path }) => isGroupPattern(path))
      .map(async (group) =>
        (await listMatchingFiles(runDir, group.path)).length === 0 ? [] : [group],
      ),
  );
  return [...marked, ...groups.flat()];
};

// The artifacts a stage consumes that a completed node listed; when several did, the latest wins.
export const findConsumedArtifacts = (
  stage: PlanStage,
  nodeRuns: Readonly<Record<string, NodeRun>>,
): readonly ArtifactRef[] =>
  stage.consumes.flatMap(({ artifact }) => findNewestArtifacts(artifact, nodeRuns));

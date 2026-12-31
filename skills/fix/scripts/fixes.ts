import { readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
  type Finding,
  type FixResult,
  FixResultsSchema,
  NonEmptyStringSchema,
  parseJson,
  type Result,
  readRunEvents,
  readText,
  resolveRun,
  type VerifierInput,
  type VerifierResult,
  wasAutoAnswered,
} from "@yok/sdk";
import * as z from "zod";

const readResults = async (path: string): Promise<Result<readonly FixResult[], Finding[]>> => {
  const text = await readText(path);
  if (!text.ok) return { ok: false, error: [{ message: text.error, path }] };
  const json = parseJson(text.value);
  if (!json.ok) return { ok: false, error: [{ message: json.error, path }] };
  const parsed = FixResultsSchema.safeParse(json.value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const error = parsed.error.issues.map((issue) => ({
    message: `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    path,
  }));
  return { ok: false, error };
};

// A node handed source and round owes a result file; one without them reports in its reply.
// fixes may also be a path to a list, which this check does not open.
const LoopRoundSchema = z.looseObject({
  source: NonEmptyStringSchema,
  round: z.number(),
  unanswered: z.string().optional().catch(undefined),
  fixes: z
    .array(z.looseObject({ id: NonEmptyStringSchema, askUser: z.boolean().optional() }))
    .optional()
    .catch(undefined),
});
type Requested = NonNullable<z.infer<typeof LoopRoundSchema>["fixes"]>;

// The skill gives this exact reason when nobody can answer and the workflow lets the item be left.
const isLeftUnasked = (result: FixResult): boolean =>
  result.status === "left" && result.reason === "nobody to ask";

// An assumption stands in for the user's answer only once yok answered a question of this step
// itself. Outside a run nothing records that, so it is taken as given.
const canAssume = async ({ run, nodeRunId }: VerifierInput, cwd: string): Promise<boolean> => {
  const ref = await resolveRun({ root: cwd, name: run });
  return !ref.ok || wasAutoAnswered(await readRunEvents(ref.value), nodeRunId);
};

// The round's file answers each requested item once, in order.
const findOrderFaults = (
  path: string,
  results: readonly FixResult[],
  requested: Requested,
): readonly Finding[] => {
  const want = requested.map((item) => item.id);
  const got = results.map((item) => item.id);
  const inOrder = want.length === got.length && want.every((id, index) => id === got[index]);
  if (inOrder) return [];
  const message = `expected one entry per requested item, in order: ${want.join(", ")}; got ${got.join(", ") || "none"}`;
  return [{ message, path }];
};

// An askUser item is settled by the user's decision, or by an assumption where one may stand in.
const findUnsettled = (
  path: string,
  results: readonly FixResult[],
  requested: Requested,
  mayAssume: boolean,
  mayLeaveUnasked: boolean,
): readonly Finding[] =>
  requested
    .filter((item) => item.askUser)
    .filter((item) =>
      results.some(
        (result) =>
          result.id === item.id &&
          !result.decision &&
          !(mayAssume && result.assumption) &&
          !(mayLeaveUnasked && isLeftUnasked(result)),
      ),
    )
    .map((item) => ({
      message: `${item.id} has askUser: ask the user and record the answer as its decision, or its assumption when nobody answered in time`,
      path,
    }));

// A look item is a fix request whose id names a bug of qa's design check: qa's own verifier keeps
// every such bug in the round's bugs under that id, and the bug names the frames that draw it.
const DesignBugsSchema = z.looseObject({
  bugs: z.array(z.looseObject({ id: z.string(), frames: z.array(z.string()) })),
});

// What one run of qa's frame-shots script printed: each frame it shot or could not shoot, per device.
const frameOnDevice = z.looseObject({ frame: z.string(), device: z.string() });
const ShotsSchema = z.looseObject({
  status: z.string(),
  shots: z.array(frameOnDevice).default([]),
  left: z.array(frameOnDevice).default([]),
});

// A blind reviewer's answer to each check asked of one frame, per device.
const VerdictsSchema = z.looseObject({
  checks: z.array(
    z.looseObject({
      id: z.string(),
      devices: z.array(z.looseObject({ device: z.string(), answer: z.string() })),
    }),
  ),
});

// Undefined when the file is missing, is not JSON or is not in the schema's shape.
const readShape = async <T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> => {
  const text = await readText(path);
  const json = text.ok ? parseJson(text.value) : undefined;
  return json?.ok ? schema.safeParse(json.value).data : undefined;
};

type Pass = Readonly<{ dir: string; runs: readonly z.infer<typeof ShotsSchema>[] }>;

// The round's review passes in the order they ran, each with what its frame-shots runs printed.
const readPasses = async (reviewDir: string): Promise<readonly Pass[]> => {
  const names = await readdir(reviewDir).catch(() => []);
  const numbered = names
    .flatMap((name) => {
      const number = /^pass-(\d+)$/.exec(name)?.[1];
      return number === undefined ? [] : [{ dir: join(reviewDir, name), number: Number(number) }];
    })
    .toSorted((a, b) => a.number - b.number);
  return Promise.all(
    numbered.map(async ({ dir }) => {
      const files = (await readdir(dir)).filter((file) => /^shots-\d+\.json$/.test(file));
      const runs = await Promise.all(files.map((file) => readShape(join(dir, file), ShotsSchema)));
      return { dir, runs: runs.flatMap((run) => (run === undefined ? [] : [run])) };
    }),
  );
};

// A closed look item's frame, in the last pass that shot it: the reviewer answered the item's
// check `holds` on every device the frame was shot on. A frame no pass could shoot is not judged.
const findUnheldCheck = async (
  id: string,
  frame: string,
  passes: readonly Pass[],
): Promise<readonly Finding[]> => {
  const isFrame = (shot: z.infer<typeof frameOnDevice>): boolean => shot.frame === frame;
  const last = passes.findLast(({ runs }) => runs.some(({ shots }) => shots.some(isFrame)));
  if (last === undefined) {
    const couldNotShoot = passes.some(({ runs }) =>
      runs.some(({ status, left }) => status === "SKIPPED" || left.some(isFrame)),
    );
    if (couldNotShoot) return [];
    const message = `${id} is closed, but ${frame} was never shot: run the review pass of step 3 and save what frame-shots prints, or mark ${id} left`;
    return [{ message }];
  }
  const devices = [
    ...new Set(last.runs.flatMap(({ shots }) => shots.filter(isFrame).map(({ device }) => device))),
  ];
  const path = join(last.dir, `${basename(frame, extname(frame))}.verdicts.json`);
  const check = (await readShape(path, VerdictsSchema))?.checks.find((entry) => entry.id === id);
  if (check === undefined) {
    const message = `${id} is closed, but no reviewer answered its check on ${frame} as this pass shot it: start a fresh reviewer for the frame, or mark ${id} left`;
    return [{ message, path }];
  }
  const unheld = devices.flatMap((device) => {
    const answer = check.devices.find((seen) => seen.device === device)?.answer ?? "no answer";
    return answer === "holds" ? [] : [`${device}: ${answer}`];
  });
  if (unheld.length === 0) return [];
  const message = `${id} is closed, but its check does not hold on ${frame} (${unheld.join(", ")}): rework it and review it in a new pass when this was the first, else mark ${id} left with what the reviewer saw`;
  return [{ message, path }];
};

// PATH is artifacts/fixes/SOURCE-ROUND.json: the design check and the round's passes sit beside it.
const findUnheldChecks = async (
  path: string,
  results: readonly FixResult[],
): Promise<readonly Finding[]> => {
  const designCheck = join(dirname(dirname(path)), "verification", "design", "design-check.json");
  const bugs = (await readShape(designCheck, DesignBugsSchema))?.bugs ?? [];
  const passes = await readPasses(path.replace(/\.json$/, ""));
  const closed = results.filter((result) => result.status === "closed");
  const findings = await Promise.all(
    closed.flatMap(({ id }) =>
      (bugs.find((bug) => bug.id === id)?.frames ?? []).map((frame) =>
        findUnheldCheck(id, frame, passes),
      ),
    ),
  );
  return findings.flat();
};

// The fix stage's verifier: every fix-result artifact the stage names holds a valid result list,
// and the round's own file answers each requested item and closes no look item unseen.
export const checkFixResults = async (
  input: VerifierInput,
  { cwd }: Readonly<{ cwd: string }>,
): Promise<VerifierResult> => {
  const paths = input.artifacts.flatMap((artifact) =>
    artifact.type === "fix-result" && "path" in artifact ? [artifact.path] : [],
  );
  const round = LoopRoundSchema.safeParse(input.nodeInput);
  const file = round.success && `artifacts/fixes/${round.data.source}-${round.data.round}.json`;
  if (file && !paths.some((path) => path.endsWith(`/${file}`))) {
    const message = `this round's fix-result artifact is ${file}: write it and pass it with --artifact`;
    return { pass: false, findings: [{ message }] };
  }
  const requested = round.success ? round.data.fixes : undefined;
  const mayLeaveUnasked = round.success && round.data.unanswered === "leave";
  const mayAssume = requested !== undefined && (await canAssume(input, cwd));
  const check = async (path: string): Promise<readonly Finding[]> => {
    const results = await readResults(path);
    if (!results.ok) return results.error;
    if (!file || !path.endsWith(`/${file}`)) return [];
    const unheld = await findUnheldChecks(path, results.value);
    if (requested === undefined) return unheld;
    return [
      ...findOrderFaults(path, results.value, requested),
      ...findUnsettled(path, results.value, requested, mayAssume, mayLeaveUnasked),
      ...unheld,
    ];
  };
  const findings = (await Promise.all(paths.map(check))).flat();
  return { pass: findings.length === 0, findings };
};

import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type DesignFrame,
  type FileArtifact,
  FixRequestSchema,
  isNotBuilt,
  loadConfigFile,
  loadRunConfig,
  NonEmptyStringSchema,
  planFrameTable,
  type RunRef,
  readDesignFrames,
  readState,
  resolveRun,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";
import { parseReportData } from "./report-media.ts";

// A scenario the pass could not drive, and why; for a design frame, req is the frame's path.
const GapSchema = z.strictObject({
  scenario: NonEmptyStringSchema,
  req: NonEmptyStringSchema,
  mechanism: NonEmptyStringSchema,
});

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

// A difference no design rule, screen decision or frame settles: a question for a person, not a
// bug. `checked` names every rule and decision it was held against.
const needsRuleFields = {
  id: z.string().regex(/^Q\d+$/, { error: "write Q and a number" }),
  screen: NonEmptyStringSchema,
  region: NonEmptyStringSchema,
  question: NonEmptyStringSchema,
  saw: NonEmptyStringSchema,
  checked: z.array(NonEmptyStringSchema),
};
const NeedsRuleSchema = z.strictObject(needsRuleFields);

export const QaOutputSchema = z
  .strictObject({
    status: z.enum(["PASS", "PARTIAL", "FAIL", "BLOCKED"]),
    reason: NonEmptyStringSchema.optional(),
    report: NonEmptyStringSchema.nullable(),
    // one entry per requirement the coverage table marks NOT VERIFIED, so the PR and Asana list each
    gaps: z.array(GapSchema).refine((gaps) => unique(gaps.map((gap) => gap.req)), {
      message: "each gap req appears once",
    }),
    // the fix stage records one result per id, so two bugs sharing one could never both be closed
    bugs: z
      .array(FixRequestSchema.extend({ askUser: z.boolean() }))
      .refine((bugs) => unique(bugs.map((bug) => bug.id)), { message: "each bug id appears once" }),
    // open questions change no verdict: a clean round that has some is still a PASS
    needsRule: z
      .array(NeedsRuleSchema)
      .refine((items) => unique(items.map(({ id }) => id)), {
        message: "each needsRule id appears once",
      })
      .optional(),
  })
  .refine((output) => output.status === "PASS" || output.reason !== undefined, {
    path: ["reason"],
    message: "reason is required unless status is PASS",
  })
  // A FAIL may defer its report to a later round and a BLOCKED pass drove nothing; any other
  // verdict without the report it rests on is unproven.
  .refine((output) => ["FAIL", "BLOCKED"].includes(output.status) || output.report !== null, {
    path: ["report"],
    message: "report is required when status is PASS or PARTIAL",
  })
  .refine((output) => output.status !== "FAIL" || output.bugs.length > 0, {
    path: ["bugs"],
    message: "a FAIL names at least one bug for the fix round",
  })
  // A bug's scenario is a FAILURE, which makes the derived verdict FAIL; any other verdict that
  // carries one would ship it unfixed, since only a FAIL enters the fix round.
  .refine((output) => output.status === "FAIL" || output.bugs.length === 0, {
    path: ["bugs"],
    message: "only a FAIL names bugs: a bug makes the derived verdict FAIL",
  })
  .refine((output) => output.status !== "PARTIAL" || output.gaps.length > 0, {
    path: ["gaps"],
    message: "a PARTIAL names at least one gap it could not verify",
  });

export const schemas = { "qa.output.v1": QaOutputSchema };

// What the reviewer wrote for one frame on every device at once: whether each device's build shows
// the frame's state, and each difference with the severity the reviewer gave it and the devices it
// shows on, knowing nothing of the plan.
export const ReviewSchema = z
  .looseObject({
    devices: z
      .array(z.looseObject({ device: NonEmptyStringSchema, sameState: z.boolean() }))
      .min(1)
      .refine((devices) => unique(devices.map(({ device }) => device)), {
        message: "each device appears once",
      }),
    differences: z
      .array(
        z.looseObject({
          id: NonEmptyStringSchema,
          severity: z.enum(["defect", "polish", "not-app"]),
          devices: z.array(NonEmptyStringSchema).min(1),
        }),
      )
      .refine((differences) => unique(differences.map(({ id }) => id)), {
        message: "each difference id appears once",
      }),
  })
  .refine(
    (review) =>
      review.differences.every((difference) =>
        difference.devices.every((name) => review.devices.some(({ device }) => device === name)),
      ),
    { path: ["differences"], message: "a difference names only devices the review covers" },
  );

// One frame of the plan's Design Frames table on one device, as the triage runner settled it:
// reviewed, with the screen as built, its pair and the reviewer's answer beside the report; or not
// reached, naming the step tried and what stopped it. A frame carries no grade of its own: its bugs
// are the whole verdict. `device` is the device's name, or "browser" on a browser walk.
const FrameEntrySchema = z.discriminatedUnion("status", [
  z.strictObject({
    frame: NonEmptyStringSchema,
    device: NonEmptyStringSchema,
    screen: NonEmptyStringSchema,
    status: z.literal("reviewed"),
    build: NonEmptyStringSchema,
    pair: NonEmptyStringSchema,
    review: NonEmptyStringSchema,
    // the screenshot did not change since the last round, so that round's review stands
    carried: z.boolean().optional(),
    bugs: z.array(NonEmptyStringSchema).optional(),
  }),
  z.strictObject({
    frame: NonEmptyStringSchema,
    device: NonEmptyStringSchema,
    screen: NonEmptyStringSchema,
    status: z.literal("not reached"),
    tried: NonEmptyStringSchema,
    stopped: NonEmptyStringSchema,
    bugs: z.array(NonEmptyStringSchema).optional(),
  }),
]);

// The review differences a bug or an approval answers for, per frame and device, since each review
// numbers its own.
const CoverListSchema = z.array(
  z.strictObject({
    frame: NonEmptyStringSchema,
    device: NonEmptyStringSchema,
    differences: z.array(NonEmptyStringSchema).min(1),
  }),
);
const CoversSchema = CoverListSchema.min(1);

// One review is one frame on one device.
const pairKey = ({ frame, device }: Readonly<{ frame: string; device: string }>): string =>
  JSON.stringify([frame, device]);

// The same fault seen on several frames is one bug naming all of them.
const DesignBugSchema = z
  .strictObject({
    id: NonEmptyStringSchema,
    summary: NonEmptyStringSchema,
    trigger: NonEmptyStringSchema,
    hint: NonEmptyStringSchema,
    frames: z.array(NonEmptyStringSchema).min(1),
    // empty for a bug the fix stage's check kept open while the new review lists no difference for it
    covers: CoverListSchema,
    // where the defect shows, and every device its hint's relation must hold on
    devices: z.strictObject({
      seenOn: z.array(NonEmptyStringSchema).min(1),
      mustHoldOn: z.array(NonEmptyStringSchema).min(1),
    }),
    // the fix request's own field: the stage's bugs carry this value on, so the two take one rule
    file: FixRequestSchema.shape.file,
    // what the build breaks: a design rule, a screen decision or a frame. Optional here so a check
    // written before bugs cited anything still reads; findCitationFaults requires it.
    cites: z.array(NonEmptyStringSchema).optional(),
  })
  .refine((bug) => bug.covers.every(({ frame }) => bug.frames.includes(frame)), {
    path: ["covers"],
    message: "a bug covers differences only on the frames it names",
  });

// A difference somebody outside the build decided, with the decision quoted, once per decision.
const ApprovalSchema = z.strictObject({
  text: NonEmptyStringSchema,
  approvedBy: NonEmptyStringSchema,
  covers: CoversSchema,
});

// A bug that was raised and then withdrawn, with why. It is no bug any more, and the differences
// it covered stay answered for.
const DroppedBugSchema = z.strictObject({
  id: NonEmptyStringSchema,
  summary: NonEmptyStringSchema,
  reason: NonEmptyStringSchema,
  covers: CoverListSchema,
});

// The stage output's item, with the review differences it answers for.
const OpenQuestionSchema = z.strictObject({ ...needsRuleFields, covers: CoversSchema });

// The round's design check, verification/design/design-check.json, as the triage runner writes it
// and the report's design block carries it.
export const DesignCheckSchema = z
  .strictObject({
    round: z.int().positive(),
    fidelity: z.enum(["exact", "approximate", "sketch"]),
    frames: z.array(FrameEntrySchema).refine((frames) => unique(frames.map(pairKey)), {
      message: "each frame appears once per device",
    }),
    bugs: z
      .array(DesignBugSchema)
      .refine((bugs) => unique(bugs.map((bug) => bug.id)), { message: "each bug id appears once" }),
    // small drifts, listed once per screen, never a bug
    polish: z.array(
      z.strictObject({ screen: NonEmptyStringSchema, items: z.array(NonEmptyStringSchema) }),
    ),
    approved: z.array(ApprovalSchema),
    // a design check written before bugs could be dropped has no list
    dropped: z.array(DroppedBugSchema).default([]),
    // a design check written before there were open questions has no list
    needsRule: z
      .array(OpenQuestionSchema)
      .refine((items) => unique(items.map(({ id }) => id)), {
        message: "each needsRule id appears once",
      })
      .optional(),
  })
  .refine((check) => check.dropped.every(({ id }) => check.bugs.every((bug) => bug.id !== id)), {
    path: ["dropped"],
    message: "a dropped bug is not also in bugs",
  });

const readOptional = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch(() => undefined);

// Undefined when RAW is not JSON.
export const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

// The rows of plan.md's "## Design Frames" table that name a frame, leaving out one marked not built.
export const planFrames = (plan: string): readonly DesignFrame[] =>
  (planFrameTable(plan)?.rows ?? [])
    .filter(({ frame, built }) => built && frame.startsWith("design/"))
    .map(({ frame, width }) => ({ frame, width: /^\d+/.exec(width)?.[0] ?? "" }));

// The frames the round owes: the plan's table, else the design's own list, less what the plan
// records as not built.
const frameList = async (artifactsDir: string): Promise<readonly DesignFrame[]> => {
  const plan = (await readOptional(join(artifactsDir, "plan.md"))) ?? "";
  const fromPlan = planFrames(plan);
  if (fromPlan.length > 0) return fromPlan;
  const design = await readDesignFrames(artifactsDir);
  return (design?.frames ?? []).filter(({ frame }) => !isNotBuilt(frame, plan));
};

// ticket-fetcher heads each spec attachment with its name, so an empty attachment still leaves a
// spec.md; only a line that is neither blank nor a heading can state a rule.
const statesRules = (spec: string): boolean =>
  spec.split("\n").some((line) => line.trim() !== "" && !/^\s*#/.test(line));

type Finding = VerifierResult["findings"][number];
type DesignCheck = z.infer<typeof DesignCheckSchema>;
type Cover = z.infer<typeof CoversSchema>[number];

// One issue as where it sits and what is wrong there: `bugs[2].file: MESSAGE`.
const writeIssue = ({ path, message }: z.core.$ZodIssue): string => {
  const where = path.reduce<string>((written, key) => {
    if (typeof key === "number") return `${written}[${key}]`;
    return written === "" ? String(key) : `${written}.${String(key)}`;
  }, "");
  return where === "" ? message : `${where}: ${message}`;
};

// VALUE without the keys an unrecognized-keys issue names at PATH.
const removeKeysAt = (
  value: unknown,
  path: readonly PropertyKey[],
  keys: readonly string[],
): unknown => {
  const [head, ...rest] = path;
  if (Array.isArray(value))
    return value.map((item, i) => (i === head ? removeKeysAt(item, rest, keys) : item));
  const fields = z.record(z.string(), z.unknown()).safeParse(value).data;
  if (fields === undefined) return value;
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, item]) => {
      if (head === undefined) return keys.includes(key) ? [] : [[key, item]];
      return [[key, key === head ? removeKeysAt(item, rest, keys) : item]];
    }),
  );
};

// A bug's file names the one file its cause was traced to. Only a checkout can tell a folder from
// a file, so this is asked of the disk and not of the schema.
const findFolderFiles = async (
  bugs: readonly Readonly<{ file?: string | undefined }>[],
  checkouts: readonly string[],
): Promise<readonly string[]> => {
  const isFolder = (path: string): Promise<boolean> =>
    stat(path).then(
      (found) => found.isDirectory(),
      () => false,
    );
  const faults = await Promise.all(
    bugs.map(async ({ file }, i) => {
      if (file === undefined) return [];
      const folders = await Promise.all(
        checkouts.map((checkout) => isFolder(join(checkout, file))),
      );
      return folders.includes(true)
        ? [
            `bugs[${i}].file: ${file} is a folder: name the one file the cause was traced to, or leave file out`,
          ]
        : [];
    }),
  );
  return faults.flat();
};

// The checkouts a bug's file is relative to: each repo of the run's workspace, else CWD.
export const listCheckouts = async (
  run: RunRef | undefined,
  cwd: string,
): Promise<readonly string[]> => {
  const state = run === undefined ? null : await readState(run).catch(() => null);
  const repos = Object.values(state?.workspace.repositories ?? {}).map(({ path }) => path);
  return repos.length > 0 ? repos : [cwd];
};

// What the coverage checks read of design-check.json: the entries in shape, and what the others
// still name. A field is undefined where an entry cannot be read that far, so nothing is concluded
// from what that entry leaves out.
type PartialCheck = Readonly<{
  frames: DesignCheck["frames"];
  bugs: DesignCheck["bugs"];
  otherFrames: readonly Readonly<{ frame: string; device: string }>[] | undefined;
  otherBugs: readonly string[] | undefined;
  // every difference a bug, an approval, a dropped bug or an open question answers for
  covers: readonly Cover[] | undefined;
}>;

const splitByShape = <T>(value: unknown, schema: z.ZodType<T>) => {
  const entries = z.array(z.unknown()).safeParse(value).data;
  const read = (entries ?? []).map((entry) => ({ entry, parsed: schema.safeParse(entry) }));
  return {
    isList: entries !== undefined,
    inShape: read.flatMap(({ parsed }) => (parsed.success ? [parsed.data] : [])),
    others: read.flatMap(({ entry, parsed }) => (parsed.success ? [] : [entry])),
  };
};

const readEvery = <T>(
  entries: readonly unknown[],
  schema: z.ZodType<T>,
): readonly T[] | undefined => {
  const read = entries.flatMap((entry) => schema.safeParse(entry).data ?? []);
  return read.length === entries.length ? read : undefined;
};

const readPartialCheck = (raw: unknown): PartialCheck => {
  const file = z.record(z.string(), z.unknown()).safeParse(raw).data ?? {};
  const frames = splitByShape(file["frames"], FrameEntrySchema);
  const bugs = splitByShape(file["bugs"], DesignBugSchema);
  const approved = splitByShape(file["approved"], ApprovalSchema);
  const dropped = splitByShape(file["dropped"] ?? [], DroppedBugSchema);
  const questions = splitByShape(file["needsRule"] ?? [], OpenQuestionSchema);
  const otherCovers = readEvery(
    [...bugs.others, ...approved.others, ...dropped.others, ...questions.others],
    z.looseObject({ covers: CoverListSchema }),
  );
  const answering = [
    ...bugs.inShape,
    ...approved.inShape,
    ...dropped.inShape,
    ...questions.inShape,
  ];
  return {
    frames: frames.inShape,
    bugs: bugs.inShape,
    otherFrames: frames.isList
      ? readEvery(
          frames.others,
          z.looseObject({ frame: NonEmptyStringSchema, device: NonEmptyStringSchema }),
        )
      : undefined,
    otherBugs: bugs.isList
      ? readEvery(bugs.others, z.looseObject({ id: NonEmptyStringSchema }))?.map(({ id }) => id)
      : undefined,
    covers:
      bugs.isList &&
      approved.isList &&
      dropped.isList &&
      questions.isList &&
      otherCovers !== undefined
        ? [...answering, ...otherCovers].flatMap(({ covers }) => covers)
        : undefined,
  };
};

// design-check.json as its JSON was read, undefined when it is missing or is not JSON: every way
// it departs from its shape, each as where and what, and what the coverage checks can still read.
// An entry whose only fault is a key the shape does not know is read without that key, so its
// coverage is checked in the same pass.
const readDesignCheck = async (
  raw: unknown,
  checkouts: readonly string[],
): Promise<Readonly<{ faults: readonly string[]; check: PartialCheck }>> => {
  if (raw === undefined)
    return { faults: ["it is missing or is not JSON"], check: readPartialCheck(raw) };
  const issues = DesignCheckSchema.safeParse(raw).error?.issues ?? [];
  const known = issues.reduce<unknown>(
    (value, issue) =>
      issue.code === "unrecognized_keys" ? removeKeysAt(value, issue.path, issue.keys) : value,
    raw,
  );
  // read by position, so a folder is named by the place its bug has in the file
  const bugs = z.looseObject({ bugs: z.array(z.unknown()) }).safeParse(known).data?.bugs ?? [];
  const files = bugs.map(
    (bug) => z.looseObject({ file: FixRequestSchema.shape.file }).safeParse(bug).data ?? {},
  );
  const folders = await findFolderFiles(files, checkouts);
  return { faults: [...issues.map(writeIssue), ...folders], check: readPartialCheck(known) };
};

// Every fault design-check.json is refused for before its coverage is read.
export const findDesignCheckFaults = async (
  raw: unknown,
  checkouts: readonly string[],
): Promise<readonly string[]> => (await readDesignCheck(raw, checkouts)).faults;

const DESIGN_RULES = join("docs", "design-rules.md");
// Beside design-check.json: what the second agent answered about each open question.
export const RULE_CHECK = "needs-rule.json";

const RuleCheckSchema = z.array(
  z.looseObject({
    id: NonEmptyStringSchema,
    coveredBy: NonEmptyStringSchema.nullable(),
    why: NonEmptyStringSchema,
  }),
);

// The ids a bug may cite beside its frames: each "### R1:" heading of the project's design rules,
// and each S-numbered row of plan.md's "## Screen Decisions".
const readRuleIds = async (
  artifactsDir: string,
  checkouts: readonly string[],
): Promise<ReadonlySet<string>> => {
  const rules = await Promise.all(
    checkouts.map(async (checkout) => (await readOptional(join(checkout, DESIGN_RULES))) ?? ""),
  );
  const plan = (await readOptional(join(artifactsDir, "plan.md"))) ?? "";
  const decisions = plan.split(/^## Screen Decisions[ \t]*$/m)[1]?.split(/^## /m)[0] ?? "";
  const firstGroups = (text: string, pattern: RegExp): readonly string[] =>
    [...text.matchAll(pattern)].map((match) => match[1] ?? "");
  return new Set([
    ...rules.flatMap((text) => firstGroups(text, /^### (R\d+):/gm)),
    ...firstGroups(decisions, /^\|\s*(S\d+)\s*\|/gm),
  ]);
};

// Every bug says what it breaks, and every open question was held against ids that exist and
// confirmed by a second agent. DIR is the folder design-check.json is in.
export const findCitationFaults = async (
  raw: unknown,
  dir: string,
  checkouts: readonly string[],
): Promise<readonly string[]> => {
  const check = DesignCheckSchema.safeParse(raw).data;
  if (check === undefined) return [];
  const known = await readRuleIds(dirname(dirname(dir)), checkouts);
  const answers =
    RuleCheckSchema.safeParse(parseJson((await readOptional(join(dir, RULE_CHECK))) ?? "")).data ??
    [];
  const ofBugs = check.bugs.flatMap(({ id, cites = [], frames }) => {
    if (cites.length === 0)
      return [
        `${id} cites nothing: name in cites the design rule, the screen decision or the frame the build breaks, or make it a needsRule item`,
      ];
    const stray = cites.filter((cite) => !known.has(cite) && !frames.includes(cite));
    return stray.length === 0
      ? []
      : [
          `${id} cites ${stray.join(", ")}, which is no rule of ${DESIGN_RULES}, no screen decision of plan.md and no frame of the bug`,
        ];
  });
  const ofQuestions = (check.needsRule ?? []).flatMap(({ id, checked }) => {
    const stray = checked.filter((cite) => !known.has(cite));
    const answer = answers.find((entry) => entry.id === id);
    return [
      ...(stray.length === 0
        ? []
        : [
            `${id} was checked against ${stray.join(", ")}, which is no design rule and no screen decision`,
          ]),
      ...(checked.length === 0 && known.size > 0
        ? [
            `${id} names nothing in checked: name every rule and screen decision it was held against`,
          ]
        : []),
      ...(answer === undefined
        ? [
            `${id} was not confirmed: have a second agent answer it in ${RULE_CHECK}, as "Needs a rule" says`,
          ]
        : answer.coveredBy === null
          ? []
          : [
              `${id} is covered by ${answer.coveredBy} (${answer.why}): make it a bug that cites it`,
            ]),
    ];
  });
  return [...ofBugs, ...ofQuestions];
};

type Verdict = {
  needsRule: readonly z.infer<typeof NeedsRuleSchema>[];
  status: string;
  gaps: readonly z.infer<typeof GapSchema>[];
  bugs: readonly { id: string }[];
};

// The ways one reviewed frame on one device departs from what a passing design check owes: the
// frame's review is beside the report, is the reviewer's answer, covers this device in the frame's
// state, and every defect it lists on this device is a bug, an approval or a dropped bug.
const reviewProblems = async (
  entry: Extract<DesignCheck["frames"][number], { status: "reviewed" }>,
  covers: PartialCheck["covers"],
  verificationDir: string,
): Promise<readonly string[]> => {
  const raw = await readOptional(resolve(verificationDir, entry.review));
  const on = `${entry.frame} on ${entry.device}`;
  if (raw === undefined)
    return [`${on} names the review ${entry.review}, which is not beside the report`];
  const review = ReviewSchema.safeParse(parseJson(raw));
  if (!review.success)
    return [
      `${on} has a review, ${entry.review}, that is not the reviewer's answer: have it reviewed again`,
    ];
  const state = review.data.devices.find(({ device }) => device === entry.device);
  if (state === undefined)
    return [
      `${on}: the review ${entry.review} does not cover ${entry.device}: have the frame reviewed again with every device's pair`,
    ];
  if (!state.sameState)
    return [
      `${on} was reviewed in another state than the design draws: capture it in that state on ${entry.device} and have the frame reviewed again, or mark it not reached there`,
    ];
  if (covers === undefined) return [];
  const covered = new Set(
    covers
      .filter((cover) => pairKey(cover) === pairKey(entry))
      .flatMap(({ differences }) => differences),
  );
  const open = review.data.differences
    .filter(
      ({ id, severity, devices }) =>
        severity === "defect" && devices.includes(entry.device) && !covered.has(id),
    )
    .map(({ id }) => id);
  return open.length === 0
    ? []
    : [
        `${on}: the review lists the defect(s) ${open.join(", ")}, which no bug, approval, dropped bug or needsRule item covers: name each in the covers of a bug, or in the differences of an approval that quotes the decision`,
      ];
};

// The device list of each environment entry of the run's config that names devices: the config
// recorded when the run started, else the one in CWD. None when neither can be read.
const configuredDevices = async (run: string, cwd: string): Promise<readonly string[][]> => {
  const ref = await resolveRun({ root: cwd, name: run }).catch(() => undefined);
  const loaded = ref?.ok
    ? await loadRunConfig(ref.value).catch(() => undefined)
    : await loadConfigFile(cwd).catch(() => undefined);
  if (!loaded?.ok) return [];
  return Object.values(loaded.value.config.environments?.entries ?? {}).flatMap(({ devices }) =>
    devices === undefined ? [] : [[...new Set(devices)]],
  );
};

const findCheckouts = async (run: string, cwd: string): Promise<readonly string[]> => {
  const ref = await resolveRun({ root: cwd, name: run }).catch(() => undefined);
  return listCheckouts(ref?.ok ? ref.value : undefined, cwd);
};

// The devices every frame owes an entry on. A verifier is not told which environment entry the
// round ran on, so it is the entry whose devices the check names: when the check names every
// device of one entry, those; when it names only some, the shortest list that holds them all,
// so a device left out of every frame is still owed. With no such list, the devices the check names.
const owedDevices = (
  checked: readonly string[],
  configured: readonly (readonly string[])[],
): readonly string[] => {
  if (checked.length === 0) return checked;
  const lists = configured
    .filter((list) => checked.every((device) => list.includes(device)))
    .toSorted((a, b) => a.length - b.length);
  return lists[0] ?? checked;
};

// Every frame the plan builds has its entry on every device the environment lists, reviewed or not
// reached, and the round's verdict carries what the entries say: a bug makes it FAIL and is in its
// bugs, and a frame not reached keeps it from PASS and has a gap naming the frame.
const checkFrames = async (
  frames: readonly DesignFrame[],
  check: PartialCheck,
  verdict: Verdict,
  verificationDir: string,
  configured: readonly (readonly string[])[],
): Promise<readonly string[]> => {
  const listed = [...check.frames, ...(check.otherFrames ?? [])];
  const entries = new Set(listed.map(pairKey));
  const checked = [...new Set(listed.map(({ device }) => device))];
  const devices = owedDevices(checked, configured);
  const named = new Set(listed.map(({ frame }) => frame));
  const missing =
    check.otherFrames === undefined
      ? []
      : frames.flatMap(({ frame }) =>
          !named.has(frame)
            ? [
                `${frame} is a frame the plan builds, but design-check.json has no entry for it: capture and review it on every device, or mark it not reached with the step tried and what stopped it`,
              ]
            : devices
                .filter((device) => !entries.has(pairKey({ frame, device })))
                .map(
                  (device) =>
                    `${frame} has no entry on ${device}, which ${checked.includes(device) ? "other frames were checked on" : "the environment lists in its devices"}: capture and review every frame on every device, or mark it not reached there`,
                ),
        );
  const reviews = await Promise.all(
    check.frames.map((entry) =>
      entry.status === "reviewed" ? reviewProblems(entry, check.covers, verificationDir) : [],
    ),
  );
  const unreached = [
    ...new Set(
      check.frames.flatMap((entry) => (entry.status === "not reached" ? [entry.frame] : [])),
    ),
  ];
  const excused = new Set(verdict.gaps.map(({ req }) => req));
  const gapProblems =
    verdict.status === "PASS" && unreached.length > 0
      ? [
          `${unreached.join(", ")} not reached makes the round PARTIAL: name each in gaps[] with the frame as its req`,
        ]
      : unreached
          .filter((frame) => !excused.has(frame))
          .map((frame) => `${frame} was not reached but no gaps[] entry has it as its req`);
  const reported = new Set(verdict.bugs.map(({ id }) => id));
  // an out-of-shape bug that names its id is still a bug the fix stage is owed
  const owed = [...check.bugs.map(({ id }) => id), ...(check.otherBugs ?? [])];
  const bugProblems =
    owed.length > 0 && verdict.status !== "FAIL"
      ? [
          `design-check.json names ${owed.length} bug(s), which makes the round FAIL: report FAIL with them in bugs[]`,
        ]
      : owed
          .filter((id) => !reported.has(id))
          .map(
            (id) =>
              `design-check.json names the bug ${id}, but bugs[] has no ${id}: add it, so the fix stage receives it`,
          );
  // A frame's bug is one the fix stage receives: a design bug of this check, or a bug of the verdict.
  const known = new Set([...reported, ...owed]);
  const strayBugs =
    check.otherBugs === undefined
      ? []
      : check.frames.flatMap(({ frame, device, bugs = [] }) =>
          bugs
            .filter((id) => !known.has(id))
            .map(
              (id) =>
                `${frame} on ${device} names the bug ${id}, but neither design-check.json's bugs nor bugs[] has ${id}: report the bug, or take the id off the frame`,
            ),
        );
  // A hint tuned to the devices that show the defect breaks the others, so it must hold on all.
  const narrowBugs = check.bugs.flatMap(({ id, devices: note }) => {
    const left = devices.filter((device) => !note.mustHoldOn.includes(device));
    return left.length === 0
      ? []
      : [
          `${id}'s devices.mustHoldOn leaves out ${left.join(", ")}: its hint must name a relation that holds on every device of the environment`,
        ];
  });
  return [
    ...missing,
    ...reviews.flat(),
    ...gapProblems,
    ...bugProblems,
    ...strayBugs,
    ...narrowBugs,
  ];
};

// The stage's output carries the design check's open questions, each without its covers.
const findQuestionFaults = (raw: unknown, verdict: Verdict): readonly string[] => {
  const check = DesignCheckSchema.safeParse(raw).data;
  if (check === undefined) return [];
  const owed = (check.needsRule ?? []).map(({ covers: _covers, ...item }) => item);
  const byId = (items: Verdict["needsRule"]) => items.toSorted((a, b) => a.id.localeCompare(b.id));
  return isDeepStrictEqual(byId(owed), byId(verdict.needsRule))
    ? []
    : [
        "the output's needsRule is not design-check.json's: copy every item across, without its covers",
      ];
};

// spec.md has no fixed format, so its rules cannot be counted; a ledger with no spec row at all
// means the pass never read the spec.
const checkSpecRows = (data: unknown, reportPath: string): Finding[] => {
  const ledger = z
    .looseObject({ coverage: z.array(z.looseObject({ req: z.string() })).default([]) })
    .safeParse(data);
  const specRows = ledger.data?.coverage.filter(({ req }) => /^SPEC:/i.test(req)) ?? [];
  if (specRows.length > 0) return [];
  const message =
    "design/spec.md exists, but coverage[] has no SPEC: row: walk spec.md and give every rule it states its own row";
  return [{ message, path: reportPath }];
};

// The report's design block carries the design check as triage wrote it.
const checkReportDesign = (data: unknown, check: DesignCheck, reportPath: string): Finding[] => {
  const block = z.looseObject({ design: DesignCheckSchema.optional() }).safeParse(data)
    .data?.design;
  return isDeepStrictEqual(block, check)
    ? []
    : [
        {
          message:
            "the report's design block is not the design check: copy design-check.json whole into the report's design",
          path: reportPath,
        },
      ];
};

const fileArtifact = (input: VerifierInput, type: string): FileArtifact | undefined =>
  input.artifacts.find(
    (artifact): artifact is FileArtifact => artifact.type === type && "path" in artifact,
  );

// The qa stage's verifier, on every verdict but BLOCKED: every frame the plan builds is in the
// round's design check, reviewed in its state or not reached with the step tried and what stopped
// it, and on a PASS or PARTIAL the report carries the design block and a SPEC: row per spec rule.
// It names every fault in one pass: a check out of shape is still read as far as it parses.
export const checkDesignCoverage = async (
  input: VerifierInput,
  context?: Readonly<{ cwd: string }>,
): Promise<VerifierResult> => {
  const verdict = z
    .looseObject({
      status: z.enum(["PASS", "PARTIAL", "FAIL", "BLOCKED"]),
      gaps: z.array(GapSchema).default([]),
      bugs: z.array(z.looseObject({ id: z.string() })).default([]),
      needsRule: z.array(NeedsRuleSchema).default([]),
    })
    .safeParse(input.output);
  if (!verdict.success || verdict.data.status === "BLOCKED") return { pass: true, findings: [] };
  const designCheck = fileArtifact(input, "design-check");
  const report = fileArtifact(input, "proof-report");
  const artifactsDir =
    designCheck !== undefined
      ? dirname(dirname(dirname(designCheck.path)))
      : report !== undefined
        ? dirname(dirname(report.path))
        : context === undefined
          ? undefined
          : join(context.cwd, ".yok", input.run, "artifacts");
  if (artifactsDir === undefined) return { pass: true, findings: [] };
  const frames = await frameList(artifactsDir);
  const shipped = report !== undefined && ["PASS", "PARTIAL"].includes(verdict.data.status);
  const data =
    report === undefined ? undefined : parseReportData((await readOptional(report.path)) ?? "");
  const spec = await readOptional(join(artifactsDir, "design", "spec.md"));
  const specFindings =
    shipped && report !== undefined && spec !== undefined && statesRules(spec)
      ? checkSpecRows(data, report.path)
      : [];
  if (frames.length === 0) return { pass: specFindings.length === 0, findings: specFindings };
  if (designCheck === undefined)
    return {
      pass: false,
      findings: [
        ...specFindings,
        {
          message: `the plan builds ${frames.length} design frame(s): run the design check, write verification/design/design-check.json and pass it with --artifact as design-check`,
        },
      ],
    };
  const raw = parseJson((await readOptional(designCheck.path)) ?? "");
  const checkouts = context === undefined ? [] : await findCheckouts(input.run, context.cwd);
  const { faults, check } = await readDesignCheck(raw, checkouts);
  const configured = context === undefined ? [] : await configuredDevices(input.run, context.cwd);
  const frameMessages = await checkFrames(
    frames,
    check,
    verdict.data,
    dirname(dirname(designCheck.path)),
    configured,
  );
  const checkFindings = [
    ...faults.map((fault) => `design-check.json is out of shape: ${fault}`),
    ...frameMessages,
    ...(await findCitationFaults(raw, dirname(designCheck.path), checkouts)),
    ...findQuestionFaults(raw, verdict.data),
  ].map((message) => ({ message, path: designCheck.path }));
  // a check out of shape is rewritten, so the report's copy is compared once it is in shape
  const whole = DesignCheckSchema.safeParse(raw);
  const reportFindings =
    shipped && report !== undefined && whole.success
      ? checkReportDesign(data, whole.data, report.path)
      : [];
  const all = [...checkFindings, ...reportFindings, ...specFindings];
  return { pass: all.length === 0, findings: all };
};

// The qa stage's verifier for a bug's file, on every verdict that names a bug: the schema holds
// its form, and this refuses one that is a folder in a checkout.
export const checkBugFiles = async (
  input: VerifierInput,
  context?: Readonly<{ cwd: string }>,
): Promise<VerifierResult> => {
  const bugs =
    z
      .looseObject({ bugs: z.array(z.looseObject({ file: z.string().optional() })) })
      .safeParse(input.output).data?.bugs ?? [];
  if (context === undefined || bugs.length === 0) return { pass: true, findings: [] };
  const faults = await findFolderFiles(bugs, await findCheckouts(input.run, context.cwd));
  return { pass: faults.length === 0, findings: faults.map((message) => ({ message })) };
};

// What the report page shows a reader is held loosely here, so that every departure from the
// contract is named in one pass rather than the first one failing the parse.
const record = z.looseObject({});
const list = (value: unknown): readonly Record<string, unknown>[] =>
  z.array(record).safeParse(value).data ?? [];
const strings = (value: unknown): readonly string[] =>
  z.array(z.string()).safeParse(value).data ?? [];
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

// What only a proof's raw may carry: code, a computed colour, a request line.
const GROUP_WORDS = 5;
const RAW_LINES = 15;
const SCRIPT = /=>|\bfunction\s*\(|\bconst\s|\beval\b|querySelector|getBoundingClientRect/;
const TECHNICAL = /`|rgb\(|#[0-9a-f]{6}\b|getComputedStyle|\b(GET|POST|PUT|PATCH|DELETE) \//i;

const checksOf = (scenario: Record<string, unknown>): readonly Record<string, unknown>[] =>
  [
    ...list(scenario["parts"]).flatMap((part) => list(part["steps"])),
    ...list(scenario["steps"]),
  ].flatMap((step) => list(step["checks"]));

// The ways one scenario departs from the shape its verdict owes, each as what to do about it.
const shapeProblems = (scenario: Record<string, unknown>): readonly string[] => {
  const driven = ["SUCCESS", "FAILURE"].includes(text(scenario["verdict"]));
  const given = strings(scenario["given"]);
  // A scenario told in parts keeps each part's steps and takes; read together, they are its own.
  const parts = list(scenario["parts"]);
  const topSteps = list(scenario["steps"]);
  const steps = [...parts.flatMap((part) => list(part["steps"])), ...topSteps];
  const checks = checksOf(scenario);
  const proofs = list(scenario["proofs"]);
  const ids = proofs.map((proof) => text(proof["id"]));
  const group = text(scenario["group"]);
  const recordings = [
    ...parts.flatMap((part) => list(part["recordings"])),
    ...list(scenario["recordings"]),
  ];
  const phoneOnly = (part: Record<string, unknown>): boolean => {
    const takes = list(part["recordings"]);
    return takes.length > 0 && takes.every((recording) => recording["size"] === "phone");
  };
  const hasFrames = recordings.some((recording) => list(recording["frames"]).length > 0);
  const phone = record.safeParse(scenario["phone"]).data ?? {};
  const phoneDecided =
    ["required", "not needed"].includes(text(phone["replay"])) && text(phone["why"]) !== "";
  const filmedOnPhone = recordings.some(
    (recording) => recording["size"] === "phone" && list(recording["frames"]).length > 0,
  );
  const thirdParty = text(scenario["thirdParty"]);
  const filmedOnThirdParty = recordings.some(
    (recording) =>
      text(recording["thirdParty"]) === thirdParty && list(recording["frames"]).length > 0,
  );
  const raws = proofs.map((proof) => text(proof["raw"]));
  const cited = checks.flatMap((check) => strings(check["proofs"]));
  const failed = checks.filter((check) => check["result"] === "fail");
  // a check left without a result was never reached, so it has nothing to cite
  const unproven = checks.filter(
    (check) => text(check["result"]) !== "" && strings(check["proofs"]).length === 0,
  );
  const unknown = [...new Set(cited.filter((id) => !ids.includes(id)))];
  const uncited = ids.filter((id) => id !== "" && !cited.includes(id));
  const shared = [...new Set(cited.filter((id, i) => cited.indexOf(id) !== i))];
  const unsourced = proofs.filter(
    (proof) => text(proof["raw"]) === "" && text(proof["image"]) === "",
  );
  const pictured = new Set(
    proofs.filter((proof) => text(proof["image"]) !== "").map((proof) => text(proof["id"])),
  );
  const doubled = checks.filter((check) => {
    const own = strings(check["proofs"]);
    return own.some((id) => pictured.has(id)) && own.some((id) => !pictured.has(id));
  });
  const shown = [
    text(scenario["title"]),
    group,
    ...given,
    ...steps.map((step) => text(step["when"])),
    ...checks.flatMap((check) => [text(check["text"]), text(check["saw"]), text(check["note"])]),
    ...proofs.flatMap((proof) => [text(proof["claim"]), text(proof["found"])]),
  ].filter((line) => TECHNICAL.test(line));
  const problems: readonly (readonly [boolean, string])[] = [
    [text(scenario["title"]) === "", "has no title: write the question the scenario answers"],
    [
      text(scenario["title"]) !== "" && !text(scenario["title"]).endsWith("?"),
      "has a title that is not a question: ask whether the user's action gets the exact outcome expected",
    ],
    [
      parts.some((part) => text(part["title"]) === ""),
      "has a part with no title: name the stretch of the flow each part covers",
    ],
    [
      parts.length > 0 && topSteps.length > 0,
      "has both parts and top-level steps: put every step in the part it belongs to",
    ],
    [
      parts.length > 0 && list(scenario["recordings"]).length > 0,
      "has both parts and top-level recordings: put every recording in the part it films",
    ],
    [
      parts.some(phoneOnly),
      "has a phone replay written as a part of its own: add it as a recording of the part it replays, with its checks under that part's steps",
    ],
    [
      group === "",
      "has no group: set group to journey for a primary journey, else to the heading its group is listed under",
    ],
    [
      group.split(/\s+/).length > GROUP_WORDS,
      `has a group heading longer than ${GROUP_WORDS} words: name what its scenarios share in a few words`,
    ],
    [
      group === "journey" && recordings.length > 0 && !hasFrames,
      "is a primary journey whose recording has no frames[]: take one out of the video at each moment a check rests on, or list it under the heading of the group it belongs to",
    ],
    [
      recordings.some((recording) => text(recording["browser"]) !== "") && !phoneDecided,
      "has no phone decision: set phone.replay to required where it shows a screen this change adds or lays out anew, else to not needed, and give the reason in phone.why",
    ],
    [
      driven && phone["replay"] === "required" && !filmedOnPhone,
      "owes a phone replay it does not have: film it on the phone as a recording whose size is phone, or grade it NOT VERIFIED",
    ],
    [
      driven && thirdParty !== "" && !filmedOnThirdParty,
      `reads the screen of ${thirdParty} with no take of it: film it on that screen, signed in, as a recording whose thirdParty names it, or grade it NOT VERIFIED`,
    ],
    [
      !driven && thirdParty !== "" && checks.some((check) => text(check["result"]) !== ""),
      `carries a result on a check of ${thirdParty}'s screen it could not open: leave every check of a NOT VERIFIED scenario without a result`,
    ],
    [
      given.length === 0 || given.some((line) => line.trim() === ""),
      "given is not a list of setup lines: write each fact the scenario starts from as its own line",
    ],
    [
      steps.length === 0,
      "has no steps: drive it again and write each thing the user does as a step with its checks",
    ],
    [
      steps.some((step) => text(step["when"]) === ""),
      "has a step with no when: say what the user does at that step",
    ],
    [
      steps.some((step) => list(step["checks"]).length === 0) ||
        checks.some((check) => text(check["text"]) === ""),
      "has a step without at least one check that says what should be true: give every step its checks, or fold it into the next step",
    ],
    [
      driven && checks.some((check) => !["pass", "fail"].includes(text(check["result"]))),
      "has a check with no result: set pass or fail on every check of a driven scenario",
    ],
    [
      failed.some((check) => text(check["saw"]) === ""),
      "has a failed check with no saw: say what was seen instead",
    ],
    [
      scenario["verdict"] === "SUCCESS" && failed.length > 0,
      "is a SUCCESS with a failed check: a failed check makes the scenario a FAILURE",
    ],
    [
      scenario["verdict"] === "FAILURE" && failed.length === 0,
      "is a FAILURE with no failed check: mark the check that failed and say what was seen",
    ],
    [
      unproven.length > 0,
      "has a check with a result that cites no proof: cite the frame that shows it or a reading from its source",
    ],
    [
      unknown.length > 0,
      `cites ${unknown.join(", ")}, which is not the id of one of its proofs: cite each proof by its id`,
    ],
    [
      uncited.length > 0,
      `has proofs no check cites (${uncited.join(", ")}): cite each under the check it backs, or drop it`,
    ],
    [
      shared.length > 0,
      `has proofs cited by more than one check (${shared.join(", ")}): give each check a proof of its own`,
    ],
    [
      unsourced.length > 0,
      "has a proof with no reading and no picture: give it the raw read from its source or the frame that shows the check, or drop it",
    ],
    [
      doubled.length > 0,
      "has a check citing both a picture and a reading: the frame that shows a check is its whole proof, so drop the reading",
    ],
    [ids.includes(""), "has a proof with no id: give every proof an id its checks can cite"],
    [
      proofs.some((proof) => typeof proof["holds"] !== "boolean"),
      "has a proof whose holds is not true or false: set holds on each",
    ],
    [
      raws.some((raw) => raw.split("\n").length > RAW_LINES),
      `has a proof whose raw runs past ${RAW_LINES} lines: keep the values its checks rest on and drop the rest`,
    ],
    [
      raws.some((raw) => SCRIPT.test(raw)),
      "has a proof whose raw carries a script: say what was read in the plain first line and keep the values that came back",
    ],
    [
      shown.length > 0,
      `shows the reader a technical original ("${shown[0]}"): say it in plain words and keep the original in a proof's raw`,
    ],
  ];
  return problems.flatMap(([broken, message]) => (broken ? [message] : []));
};

// The verdict is read off coverage[] and the design block, never chosen: a FAILURE row or a
// design bug fails the feature, else a NOT VERIFIED row or a frame not reached leaves it PARTIAL.
const derivedVerdict = (
  coverage: readonly Record<string, unknown>[],
  design: Record<string, unknown> | undefined,
): string => {
  const verdicts = coverage.map((row) => text(row["verdict"]));
  const frames = list(design?.["frames"]).map((frame) => text(frame["status"]));
  const designBugs = list(design?.["bugs"]);
  if (verdicts.includes("FAILURE") || designBugs.length > 0) return "FAIL";
  return verdicts.includes("NOT VERIFIED") || frames.includes("not reached") ? "PARTIAL" : "PASS";
};

// A row's verdict comes from the checks that prove its requirement, so one failed check does not
// fail every requirement that shares its scenario.
const rowVerdict = (checks: readonly Record<string, unknown>[]): string => {
  const results = checks.map((check) => text(check["result"]));
  if (results.includes("fail")) return "FAILURE";
  return results.every((result) => result === "pass") ? "SUCCESS" : "NOT VERIFIED";
};

const coverageProblems = (data: unknown): readonly string[] => {
  const report = z
    .looseObject({ coverage: z.unknown(), scenarios: z.unknown() })
    .safeParse(data).data;
  const checks = list(report?.scenarios).flatMap(checksOf);
  const rows = list(report?.coverage);
  const listed = new Set(rows.map((row) => text(row["req"])));
  // a requirement with no row drops out of the derived verdict, failed checks and all
  const unlisted = [...new Set(checks.flatMap((check) => strings(check["req"])))]
    .filter((req) => !listed.has(req))
    .map(
      (req) =>
        `checks carry ${req}, but coverage[] has no ${req} row: give every requirement a check carries its row`,
    );
  return [
    ...unlisted,
    ...rows.flatMap((row) => {
      const req = text(row["req"]);
      const written = text(row["verdict"]);
      // a requirement proved only by how a screen looks is graded by the design block
      if (req === "" || written === "INVALID" || text(row["scenario"]) === "design") return [];
      const proving = checks.filter((check) => strings(check["req"]).includes(req));
      if (proving.length === 0)
        return written === "NOT VERIFIED"
          ? []
          : [
              `coverage row ${req} names no check: put ${req} in the req of every check that proves it`,
            ];
      const derived = rowVerdict(proving);
      return derived === written
        ? []
        : [
            `coverage row ${req} is ${written} but the checks carrying ${req} give ${derived}: grade each row by its own checks`,
          ];
    }),
  ];
};

const verdictProblems = (data: unknown, status: string): readonly string[] => {
  const report = z
    .looseObject({ coverage: z.unknown(), verdict: z.unknown(), design: z.unknown().optional() })
    .safeParse(data).data;
  const coverage = list(report?.coverage);
  const design = record.safeParse(report?.design).data;
  if (coverage.length === 0 && design === undefined) return [];
  const derived = derivedVerdict(coverage, design);
  const written = text(report?.verdict);
  return [
    ...(derived === status
      ? []
      : [
          `the stage returned ${status} but coverage[] derives ${derived}: return the verdict coverage[] gives`,
        ]),
    ...(written === "" || written === derived
      ? []
      : [
          `the report's verdict is ${written} but coverage[] derives ${derived}: write the verdict coverage[] gives`,
        ]),
  ];
};

// The qa stage's second verifier, for a PASS or PARTIAL. The report page shows whatever it is
// given, so the contract is held here. A scenario an older round wrote in another shape fails it,
// and is driven again.
export const checkReportShape = async (input: VerifierInput): Promise<VerifierResult> => {
  const report = fileArtifact(input, "proof-report");
  const shipped = z.looseObject({ status: z.enum(["PASS", "PARTIAL"]) }).safeParse(input.output);
  if (report === undefined || !shipped.success) return { pass: true, findings: [] };
  const data = parseReportData((await readOptional(report.path)) ?? "");
  const scenarios = list(z.looseObject({ scenarios: z.unknown() }).safeParse(data).data?.scenarios);
  const findings: Finding[] = scenarios.flatMap((scenario, i) =>
    shapeProblems(scenario).map((problem) => ({
      message: `scenario ${String(scenario["n"] ?? i + 1)} ${problem}`,
      path: report.path,
    })),
  );
  for (const message of [...coverageProblems(data), ...verdictProblems(data, shipped.data.status)])
    findings.push({ message, path: report.path });
  // The reader opens the report to see the happy paths first.
  if (scenarios.length > 0 && !scenarios.some((scenario) => scenario["group"] === "journey"))
    findings.push({
      message:
        "no scenario is a primary journey: set group to journey on each flow a user carries through to what the feature is for",
      path: report.path,
    });
  return { pass: findings.length === 0, findings };
};

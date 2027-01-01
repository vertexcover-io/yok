import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Glob } from "bun";
import { FileArtifactSchema, LinkArtifactSchema } from "./contracts";

// Several checks sweep the same sources, so each file is read once for the whole file.
const texts = new Map<string, string>();
const readOnce = (file: string): string => {
  const known = texts.get(file);
  if (known !== undefined) return known;
  const text = readFileSync(file, "utf8");
  texts.set(file, text);
  return text;
};

const filesContaining = (
  pattern: string,
  needle: string | RegExp,
  options?: { excludeTests?: boolean },
): string[] => {
  const matches: string[] = [];
  for (const file of new Glob(pattern).scanSync(".")) {
    if (options?.excludeTests === true && file.includes(".test.")) continue;
    const text = readOnce(file);
    if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) matches.push(file);
  }
  return matches.sort();
};

const PUBLIC_RUNTIME_NAMES = [
  "AbsolutePathSchema",
  "AgentInputUnreachableEvent",
  "AgentResumedEvent",
  "AgentStateSchema",
  "AgentStoppedEvent",
  "AgentStuckEvent",
  "AgentTypeSchema",
  "AnsweredQuestionSchema",
  "ApiErrorReachedEvent",
  "ApiErrorResumedEvent",
  "ApiErrorWaitingEvent",
  "ArtifactRefSchema",
  "AskedQuestionSchema",
  "BlockerSchema",
  "CheckStatusSchema",
  "ConfigSchema",
  "ContextOutputSchema",
  "ContextStartedEvent",
  "CustomStateUpdatedEvent",
  "ERROR_MESSAGE_LIMIT",
  "EffortSchema",
  "EmitInputSchema",
  "EnvLayerSchema",
  "ErrorSchema",
  "EventHandlerRefSchema",
  "EventHandlerRefsSchema",
  "EventSchema",
  "EventTypeSchema",
  "FileArtifactSchema",
  "FindingSchema",
  "FixRequestSchema",
  "FixResultSchema",
  "FixResultsSchema",
  "GitStateSchema",
  "JsonObjectSchema",
  "LayoutSchema",
  "LimitReachedEvent",
  "LimitResumedEvent",
  "LimitWaitingEvent",
  "LinkArtifactSchema",
  "LogLevelSchema",
  "McpServerSchema",
  "McpServersSchema",
  "MergeMethodSchema",
  "ModelAppliedEvent",
  "ModelRequestedEvent",
  "NOTIFIER_SUBSCRIBER",
  "NOT_FOUND",
  "NameSchema",
  "NewThreadSchema",
  "NodeIteratedEvent",
  "NodeRunSchema",
  "NodeStartedEvent",
  "NodeTypeSchema",
  "NonEmptyStringSchema",
  "NotificationSchema",
  "NotificationThreadStartedEvent",
  "NotifierSchema",
  "POLICY_NAMES",
  "PRCommentSchema",
  "PRDiscussionSchema",
  "PermissionModeSchema",
  "PoliciesSchema",
  "PolicyLayerSchema",
  "PreToolUseCalledEvent",
  "ProcessRecordSchema",
  "PullRequestItemSchema",
  "PullRequestSchema",
  "QuestionAnsweredEvent",
  "QuestionAskedEvent",
  "QuestionSubmittedEvent",
  "QuestionWaitingEvent",
  "RepositorySchema",
  "ResolvedTiersSchema",
  "SAMSKARA_SUBSCRIBER",
  "SUBSCRIBER_TIMEOUT_S",
  "SamskaraSchema",
  "SavedPoliciesSchema",
  "SessionRefSchema",
  "SessionReplacedEvent",
  "SessionStartCalledEvent",
  "SkillNameSchema",
  "SkipOutputSchema",
  "SlugSchema",
  "StateSchema",
  "StopCalledEvent",
  "StopReasonSchema",
  "SubscriberCalledEvent",
  "SubscriberEntrySchema",
  "SubscriberRefSchema",
  "SubscriberRefsSchema",
  "SubscribersSchema",
  "SystemPromptSchema",
  "SystemPromptSettingSchema",
  "TicketSchema",
  "TierModelSchema",
  "TiersConfigSchema",
  "TokenUsageSchema",
  "VerifierErrorReasonSchema",
  "VerifierResultSchema",
  "VerifierRunSchema",
  "WorkflowBlockedEvent",
  "WorkflowEndedEvent",
  "WorkflowRefSchema",
  "WorkflowRunSchema",
  "WorkflowStartedEvent",
  "WorkspaceCreateFailedEvent",
  "WorkspaceCreatedEvent",
  "WorkspaceRemoveFailedEvent",
  "WorkspaceRemovedEvent",
  "WorkspaceRepositoryAddFailedEvent",
  "WorkspaceRepositoryAddedEvent",
  "WorkspaceRepositoryRemoveFailedEvent",
  "WorkspaceRepositoryRemovedEvent",
  "WorkspaceSchema",
  "YOK_PREFIX",
  "answerComment",
  "answers",
  "bitbucketAccount",
  "bitbucketStatusError",
  "bodyOf",
  "checkBinary",
  "checkoutPullRequest",
  "closingLine",
  "collectEventSessions",
  "createGit",
  "diffPullRequest",
  "emitRunEvent",
  "eventError",
  "execWithTimeout",
  "fail",
  "findConfigRoot",
  "findRoot",
  "findRunPane",
  "findTranscript",
  "humanMessages",
  "indexedFrames",
  "isAutoReply",
  "isBuiltTo",
  "isNormalizedRelativePath",
  "isNotBuilt",
  "jsonLogger",
  "killRunning",
  "loadCheckoutConfig",
  "loadConfig",
  "loadConfigAt",
  "loadConfigFile",
  "loadConfigOrDefault",
  "loadEnv",
  "loadNamedConfig",
  "loadPickedConfig",
  "loadRecordedConfig",
  "loadRecords",
  "loadRunConfig",
  "loadStartConfig",
  "markdownTables",
  "missingBitbucketAuth",
  "missingMcpEnv",
  "noopLogger",
  "ok",
  "openGitHost",
  "openGitHostForUrl",
  "parseBitbucketRemote",
  "parseFrontmatter",
  "parseJson",
  "parseStoredState",
  "parseTime",
  "parseYaml",
  "pickRun",
  "planFrameTable",
  "processEnv",
  "pullRequestConflicts",
  "pullRequestRepo",
  "readBitbucketAuth",
  "readDesignFrames",
  "readIfExists",
  "readPlanText",
  "readPolicies",
  "readProjectEnv",
  "readRunEvents",
  "readRunSessions",
  "readState",
  "readText",
  "remoteRepo",
  "requireRun",
  "resolveAgentSettings",
  "resolveMcpServers",
  "resolveRun",
  "resolveSystemPrompt",
  "runDirOf",
  "sessionEnv",
  "spawn",
  "spawnDetached",
  "spawnInteractive",
  "specFrames",
  "stackOf",
  "stopRunningOnSignal",
  "tierLaunch",
  "toRepoId",
  "unknownPackage",
  "warn",
  "wasAutoAnswered",
  "withLock",
  "yokHome",
];

describe("source boundaries", () => {
  test.each<[string, string, string | RegExp, boolean, string[]]>([
    [
      'SC33: only packages/sdk/src/git.ts calls exec("git"',
      "packages/*/src/**/*.ts",
      'exec("git"',
      true,
      ["packages/sdk/src/git.ts"],
    ],
    // excludeTests: true, so this row's own needle text can't match itself.
    [
      "SC40: sdk src never import pino directly",
      "packages/sdk/src/**/*.ts",
      'from "pino',
      true,
      [],
    ],
    [
      "core's stage.ts never imports the workflow compiler, which imports it",
      "packages/core/src/stage.ts",
      /from "\.\/workflow\/compile\.ts"/,
      false,
      [],
    ],
    [
      "sdk never imports core, so it installs as a library on its own",
      "packages/sdk/**/*.ts",
      // Built from parts so this file's own needle text can't match itself.
      `from "${["@yok", "core"].join("/")}"`,
      false,
      [],
    ],
    [
      "EH12 — no skill script imports @yok/core; skills act on a run through the orchestrate script or the sdk",
      "skills/**/*.{ts,mts,js,mjs}",
      /["']@yok\/core["'/]/,
      false,
      [],
    ],
    [
      "SC105: only db.ts, schema.ts, sessions-schema.ts, storage.ts and storage/ import bun:sqlite or drizzle-orm",
      "packages/*/src/**/*.ts",
      new RegExp(`from "(${["bun", "sqlite"].join(":")}|${["drizzle", "orm"].join("-")})`),
      true,
      [
        "packages/sdk/src/db.ts",
        "packages/sdk/src/schema.ts",
        "packages/sdk/src/sessions-schema.ts",
        "packages/sdk/src/storage.ts",
        "packages/sdk/src/storage/artifacts.ts",
        "packages/sdk/src/storage/comments.ts",
        "packages/sdk/src/storage/common.ts",
        "packages/sdk/src/storage/projects.ts",
        "packages/sdk/src/storage/runs.ts",
        "packages/sdk/src/storage/session-logs.ts",
        "packages/sdk/src/storage/triggers.ts",
        "packages/sdk/src/storage/users.ts",
      ],
    ],
    [
      // The learn sim builds its fake run in yok.db before any agent starts.
      "SC7, SC404: no skill script but the learn sim's seed imports the sdk's internal entry",
      "skills/**/*.{ts,mts,js,mjs}",
      ["@yok/sdk", "internal"].join("/"),
      true,
      ["skills/learn/evals/sim/seed.ts"],
    ],
  ])("%s", (_rule, glob, needle, excludeTests, allowed) => {
    expect(filesContaining(glob, needle, { excludeTests })).toEqual(allowed);
  });

  test("SC25: no skill, demo stage or engine source tells anyone to run orchestrate through bun run", () => {
    // Built from parts so this file's own needle text can't match itself.
    const bunRun = new RegExp(["bun run", "(--silent )?orchestrate"].join(" "));
    const sources = ["skills/**/*", "demo-workflows/**/*", "packages/*/src/**/*.ts"].flatMap(
      (pattern) => filesContaining(pattern, bunRun, { excludeTests: true }),
    );
    expect(sources).toEqual([]);
  });

  test("every --artifact a skill or demo stage tells the agent to pass is one artifact JSON object", () => {
    const files = ["skills/**/*.md", "demo-workflows/**/*"].flatMap((pattern) => [
      ...new Glob(pattern).scanSync("."),
    ]);
    const texts = files.map((file) => readFileSync(file, "utf8"));
    expect(files.filter((_, index) => /--artifact [\w-]+=/.test(texts[index] ?? ""))).toEqual([]);
    const objects = texts.flatMap((text) =>
      [...text.matchAll(/--artifact '([^']*)'/g)].map((match) => match[1] ?? ""),
    );
    expect(objects.length).toBeGreaterThan(0);
    const invalid = objects.filter(
      (object) =>
        !FileArtifactSchema.or(LinkArtifactSchema).safeParse(
          JSON.parse(object.replace(/[A-Z]+_URL/, "https://pr.example")),
        ).success,
    );
    expect(invalid).toEqual([]);
  });

  test("SC44: no skill text runs a script through bun run, node or orchestrate script --skill, and every script a skill declares as a reference exports main", () => {
    // Built from parts so this file's own needle text can't match itself.
    const oldRunners = new RegExp(
      [
        ...["workspace", "ticket", "linear", "baseline", "retro"].map((name) => `bun run ${name}`),
        ["node", "--experimental-strip-types"].join(" "),
        ["orchestrate script", "--skill"].join(" "),
      ].join("|"),
    );
    expect(filesContaining("skills/**/*.md", oldRunners)).toEqual([]);
    const scripts = [...new Glob("skills/*/SKILL.md").scanSync(".")].flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/^ +path: (scripts\/\S+\.[cm]?[jt]s)$/gm)].map(
        ([, script]) => join(dirname(file), script ?? ""),
      ),
    );
    expect(scripts.length).toBeGreaterThan(0);
    const broken = scripts.filter(
      (path) =>
        !existsSync(path) ||
        !/export (const|(async )?function) main\b/.test(readFileSync(path, "utf8")),
    );
    expect(broken).toEqual([]);
  });

  // A write can name the file through a variable or helper, so the check is on the path itself.
  // yok import-files reads the old files once, and its test helper writes them.
  test("EH11, SC404 — no source or skill script but yok import-files builds a path to state.json, event.jsonl or registry.json: a run's records live in yok.db", () => {
    const oldRecordPath = /[/"'`](state\.json|event\.jsonl|registry\.json)["'`]/;
    const sources = ["packages/*/src/**/*.ts", "skills/**/*.{ts,mts,js,mjs}"].flatMap((pattern) =>
      filesContaining(pattern, oldRecordPath, { excludeTests: true }),
    );
    expect(sources).toEqual(["packages/cli/src/import-files.ts", "packages/cli/src/test-runs.ts"]);
  });

  test("SC5, SC7, SC215: @yok/sdk exports exactly the agreed runtime names, minus the registry reader, and never the storage openers", async () => {
    const names = Object.keys(await import("@yok/sdk")).sort();
    expect(names).toEqual(PUBLIC_RUNTIME_NAMES);
    expect(names).toEqual(
      expect.arrayContaining(["emitRunEvent", "resolveRun", "readState", "VerifierResultSchema"]),
    );
    for (const hidden of [
      "createRegistry",
      "createRegistryReader",
      "registryPath",
      "openStorage",
      "memoryStorage",
      "withStorage",
      "useStorage",
      "syncState",
      "createState",
      "appendRunEvent",
      "builtInHandlers",
      "jsonlEventStore",
      "continueWorkflow",
      "recordGuard",
    ]) {
      expect(names).not.toContain(hidden);
    }
  });

  test("SC6: the public index and the internal entry name every export", () => {
    const star = ["export", "*"].join(" ");
    expect(
      ["packages/sdk/src/index.ts", "packages/sdk/src/internal.ts"].filter((file) =>
        readFileSync(file, "utf8").includes(star),
      ),
    ).toEqual([]);
  });
});

describe("environment", () => {
  test("SC3: only processEnv reads process.env in source", () => {
    // a read outside a comment; the YOK_SELF write in packages/cli/src/index.ts is allowed
    const reads = /^(?!\s*(\/\/|\*)).*process\.env\b(?!\.YOK_SELF = )/m;
    const readers = [
      ...filesContaining("packages/*/src/**/*.ts", reads, { excludeTests: true }),
      ...filesContaining("skills/*/scripts/*.ts", reads, { excludeTests: true }),
    ].filter(
      (file) =>
        file !== "packages/sdk/src/process.ts" &&
        !file.includes("/fixtures/") &&
        !file.startsWith("packages/agent-sessions/"),
    );
    expect(readers).toEqual([]);
  });
});

import { join } from "node:path";
import * as z from "zod";
import { type AgentType, AgentTypeSchema } from "./agent.ts";
import {
  EventHandlerRefSchema,
  EventTypeSchema,
  isNormalizedRelativePath,
  LayoutSchema,
  NameSchema,
  NonEmptyStringSchema,
  type ResolvedTiers,
  type Result,
  SkillNameSchema,
  SlugSchema,
  type TierModel,
  TierModelSchema,
} from "./contracts.ts";
import { parseYaml, readIfExists } from "./files.ts";
import { McpServersSchema } from "./mcp-servers.ts";
import { PolicyLayerSchema } from "./policies.ts";
import { SystemPromptSettingSchema } from "./system-prompt.ts";

const CONFIG_FILES = [
  "orchestrate.config.yaml",
  "orchestrate.config.yml",
  "orchestrate.config.json",
] as const;

const EnvNameSchema = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "Expected an UPPER_SNAKE name");

// "." is the repository root itself, the path of a single-package repository.
const isRepoPath = (value: string): boolean => value === "." || isNormalizedRelativePath(value);

const RepoPathSchema = NonEmptyStringSchema.refine(
  isRepoPath,
  "Expected a path relative to the repository root",
);

// Without its own message, Zod reports a bad record key as "Invalid key in record" and hides the reason.
const recordOf = <T extends z.ZodType>(key: z.ZodType<string>, value: T) =>
  z.record(key, value, {
    error: (issue) =>
      issue.code === "invalid_key"
        ? `Invalid key "${String(issue.input)}": ${issue.issues[0]?.message ?? "invalid"}`
        : undefined,
  });

// A command is a string, or an object that also sets the folder it runs in (relative to the
// workspace folder) and how long it may run. Both load as the object.
const CommandSchema = z
  .union([
    NonEmptyStringSchema,
    z.strictObject({
      command: NonEmptyStringSchema,
      cwd: RepoPathSchema.optional(),
      timeoutSeconds: z.int().positive().optional(),
    }),
  ])
  .transform((value) => (typeof value === "string" ? { command: value } : value));

// null means the project has no such command (NOT_APPLICABLE); callers never fall back to another key.
const CommandsSchema = recordOf(NameSchema, CommandSchema.nullable());

// One layer of tiers, the config's per agent or a workflow's: the tier a run launches on and the
// model each tier runs on.
export const TiersConfigSchema = z.strictObject({
  default: NameSchema.optional(),
  models: recordOf(NameSchema, TierModelSchema).optional(),
});
export type TiersConfig = z.infer<typeof TiersConfigSchema>;

const BUILT_IN_TIERS: Readonly<Partial<Record<AgentType, TiersConfig>>> = {
  claude: {
    default: "deep",
    models: {
      fast: { model: "claude-sonnet-5-6" },
      deep: { model: "claude-opus-5-6", effort: "high" },
    },
  },
  codex: {
    default: "deep",
    models: {
      fast: { model: "gpt-6-luna" },
      deep: { model: "gpt-6.2-sol", effort: "high" },
    },
  },
};

const AgentConfigSchema = z.strictObject({
  tiers: TiersConfigSchema.default({}),
});

const PackageSchema = z.strictObject({
  path: RepoPathSchema,
  runner: NonEmptyStringSchema.optional(),
  timeoutSeconds: z.int().positive().default(300),
  commands: CommandsSchema.default({}),
  // For a package whose testAll runs every kind of test: the globs that mark integration and
  // e2e test files, relative to the package. A test file no glob marks is a unit test.
  testTypes: z
    .partialRecord(z.enum(["integration", "e2e"]), z.array(NonEmptyStringSchema).min(1))
    .optional(),
  description: NonEmptyStringSchema.optional(),
});

const DEVICE_PLATFORMS = ["ios", "android"] as const;

const ENVIRONMENT_FIELDS = new Set(["platform", "app", "devices"]);

// An environment entry is written flat: its steps, one command each, beside the surface qa
// drives — web when platform is absent, or the app named by `app` on an ios or android device,
// on the named `devices` (the first is the main walk, each later one a replay) or on whichever
// device is booted. It loads with the steps under `steps`, so the surface fields and the step
// names never mix.
const EnvironmentEntryWrittenSchema = z
  .object({
    platform: z.enum(["web", ...DEVICE_PLATFORMS]).default("web"),
    app: NonEmptyStringSchema.optional(),
    devices: z.array(NonEmptyStringSchema).min(1).optional(),
  })
  .catchall(CommandSchema.nullable())
  .check((ctx) => {
    for (const key of Object.keys(ctx.value)) {
      if (ENVIRONMENT_FIELDS.has(key)) continue;
      const name = NameSchema.safeParse(key);
      if (name.success) continue;
      ctx.issues.push({
        code: "custom",
        input: key,
        path: [key],
        message: `Invalid key "${key}": ${name.error.issues[0]?.message ?? "invalid"}`,
      });
    }
  })
  .refine((entry) => entry.platform === "web" || entry.app !== undefined, {
    path: ["app"],
    message: "Required when platform is ios or android",
  })
  .refine((entry) => entry.platform !== "web" || entry.devices === undefined, {
    path: ["devices"],
    message: "Only on ios or android",
  });

// The entry as it is written in the file, spelled out: the SDK's emitted types name it. Inferred,
// tsc prints the flattened shape, an index signature beside keys of other types, and rejects it.
export type EnvironmentEntryWritten = {
  platform: "web" | (typeof DEVICE_PLATFORMS)[number];
  app?: string | undefined;
  devices?: string[] | undefined;
} & Record<string, z.output<typeof CommandSchema> | null>;

const EnvironmentEntrySchema = EnvironmentEntryWrittenSchema.pipe(
  z.transform(({ platform, app, devices, ...steps }: EnvironmentEntryWritten) => ({
    platform,
    app,
    devices,
    steps,
  })),
);

const EnvironmentsSchema = z
  .strictObject({
    default: NameSchema,
    entries: recordOf(NameSchema, EnvironmentEntrySchema),
  })
  .refine((value) => Object.hasOwn(value.entries, value.default), {
    path: ["default"],
    message: "Must name one of the entries",
  });

// setup and teardown run in every repo's worktree; a package's commands.workspaceSetup/workspaceTeardown override them in multi layout.
// baseBranch is what new branches start from when --base is not given; without it, origin's default branch.
const WorkspaceConfigSchema = z.strictObject({
  layout: LayoutSchema.default("mono"),
  path: NonEmptyStringSchema.optional(),
  baseBranch: NonEmptyStringSchema.optional(),
  setup: NonEmptyStringSchema.optional(),
  teardown: NonEmptyStringSchema.optional(),
});

// replace uses the project's file instead of the skill's; extend appends it after the skill's; add names a reference the skill does not have, with a description to list it by;
// command runs a command line in place of a script reference, in any language.
const ReferenceExtensionSchema = z.union([
  z.strictObject({ replace: RepoPathSchema }),
  z.strictObject({ extend: RepoPathSchema }),
  z.strictObject({ add: RepoPathSchema, description: NonEmptyStringSchema.optional() }),
  z.strictObject({ command: NonEmptyStringSchema }),
]);

const ExtensionSchema = z.strictObject({
  skill: RepoPathSchema.optional(),
  references: recordOf(SlugSchema, ReferenceExtensionSchema).default({}),
});

// Env vars a run's agent sessions start with, set by the config and by the workflow. envFile is
// read beneath env; a relative one resolves against the config's folder or the folder the run
// starts in, and a missing file fails when it is read.
export const EnvLayerSchema = z.object({
  env: recordOf(EnvNameSchema, z.string()).default({}),
  envFile: NonEmptyStringSchema.optional(),
});
export type EnvLayer = z.output<typeof EnvLayerSchema>;

// Each event type's handlers run in list order, after the built-in handler for that type.
const EventHandlerSchema = EventHandlerRefSchema.extend({ module: RepoPathSchema });

const entryFields = {
  name: SlugSchema,
  blocking: z.boolean().optional(),
  timeoutSeconds: z.int().positive().optional(),
};

// A subscriber's timeout when it names none. A blocking subscriber may run inside an agent's hook, which the
// agent kills at 30 seconds, so it gets less.
export const SUBSCRIBER_TIMEOUT_S = { blocking: 20, detached: 60 } as const;
const BLOCKING_TIMEOUT_MAX_S = 25;

// A subscriber runs a module's export, or a shell command that reads the subscriber input as JSON on
// stdin. Relative paths resolve against the config's folder, or the workflow's for a workflow's
// subscribers.
export const SubscriberEntrySchema = z
  .union(
    [
      z.strictObject({ ...entryFields, module: RepoPathSchema, handler: NonEmptyStringSchema }),
      z.strictObject({
        ...entryFields,
        command: NonEmptyStringSchema,
        cwd: RepoPathSchema.optional(),
      }),
    ],
    {
      error:
        "a subscriber is { name, module, handler } or { name, command, cwd? }, with optional blocking: boolean and timeoutSeconds: positive integer",
    },
  )
  .refine(
    (entry) => entry.blocking === false || (entry.timeoutSeconds ?? 0) <= BLOCKING_TIMEOUT_MAX_S,
    `a blocking subscriber's timeoutSeconds is at most ${BLOCKING_TIMEOUT_MAX_S}, under the agent's 30-second hook limit; set blocking: false for a longer one`,
  );
export type SubscriberEntry = z.infer<typeof SubscriberEntrySchema>;

const SubscriberTypeSchema = EventTypeSchema.refine(
  (type) => type !== "subscriber.called",
  "no subscriber may listen to subscriber.called, the record of subscriber calls",
);
// The built-in notifier's subscriber name, which no project subscriber may take.
export const NOTIFIER_SUBSCRIBER = "notifier";
// The built-in samskara upload's subscriber name, which no project subscriber may take.
export const SAMSKARA_SUBSCRIBER = "samskara";

// Each built-in subscriber's name, which no project subscriber may take, and what it is.
const BUILT_IN_SUBSCRIBERS: Readonly<Record<string, string>> = {
  [NOTIFIER_SUBSCRIBER]: "notifier",
  [SAMSKARA_SUBSCRIBER]: "samskara upload",
};

export const uniqueNames = (entries: readonly Readonly<{ name: string }>[]): boolean =>
  new Set(entries.map((entry) => entry.name)).size === entries.length;

export const SubscribersSchema = recordOf(
  SubscriberTypeSchema,
  z
    .array(SubscriberEntrySchema)
    .refine(uniqueNames, "subscriber names must be unique for one event type")
    .superRefine((entries, context) => {
      for (const { name } of entries) {
        // hasOwn, so a subscriber named "constructor" is not read off Object.prototype
        if (!Object.hasOwn(BUILT_IN_SUBSCRIBERS, name)) continue;
        const builtIn = BUILT_IN_SUBSCRIBERS[name];
        context.addIssue({
          code: "custom",
          message: `"${name}" is the built-in ${builtIn}'s name`,
        });
      }
    }),
).default({});
export type Subscribers = z.infer<typeof SubscribersSchema>;

export const NotifierSchema = z.strictObject({
  enabled: z.boolean().default(true),
  type: z.enum(["slack"]).default("slack"),
});
export type Notifier = z.infer<typeof NotifierSchema>;

// Uploads each completed node's artifact files to the run's samskara session.
export const SamskaraSchema = z.strictObject({ enabled: z.boolean().default(true) });
export type Samskara = z.infer<typeof SamskaraSchema>;

// "90s" or "2m", loaded as milliseconds
const DurationSchema = z
  .string()
  .regex(/^\d+[sm]$/, 'Expected a duration such as "90s" or "2m"')
  .transform((text) => Number.parseInt(text, 10) * (text.endsWith("m") ? 60_000 : 1000));

// How the server checks the pull requests of a waiting run: how often it looks at each, and how
// long people must have been quiet before their comments wake the run.
export const PullRequestSettingsSchema = z.strictObject({
  checkEvery: DurationSchema.refine((ms) => ms >= 60_000, "Must be at least 1m").optional(),
  waitAfterComment: DurationSchema.refine(
    (ms) => ms <= 30 * 60_000,
    "Must be at most 30m",
  ).optional(),
});

// The top-level baseline runs once for the workspace; a package's commands.baseline runs for that package.
export const ConfigSchema = z.strictObject({
  version: z.literal(2),
  doctor: NonEmptyStringSchema.optional(),
  baseline: CommandSchema.optional(),
  agents: z.partialRecord(AgentTypeSchema, AgentConfigSchema).default({}),
  packages: recordOf(NameSchema, PackageSchema).default({}),
  environments: EnvironmentsSchema.optional(),
  extensions: recordOf(SkillNameSchema, ExtensionSchema).default({}),
  // the folder of the project's own workflows, relative to this file's root; `yok orchestrate
  // workflows` lists them beside yok's, and each runs by its path from the root
  workflowPath: NonEmptyStringSchema.optional(),
  ...EnvLayerSchema.shape,
  workspace: WorkspaceConfigSchema.prefault({}),
  eventHandlers: recordOf(EventTypeSchema, z.array(EventHandlerSchema)).default({}),
  subscribers: SubscribersSchema,
  notifier: NotifierSchema.optional(),
  samskara: SamskaraSchema.optional(),
  // the run policies every run in this checkout starts with; a workflow or `yok run` overrides each
  policies: PolicyLayerSchema.optional(),
  // the system prompt of every run in this checkout whose workflow sets none of its own; file is
  // relative to this file's folder
  systemPrompt: SystemPromptSettingSchema.optional(),
  // the MCP servers every run in this checkout gives its agent; a workflow's entry of the same name
  // replaces one here whole
  mcpServers: McpServersSchema.optional(),
  // where the project's pull requests live; every pull request action yok takes goes there
  gitHost: z.enum(["github", "bitbucket"]).default("github"),
  // a workflow's wait step may set its own over these
  pullRequest: PullRequestSettingsSchema.optional(),
});

export type ConfigInput = z.input<typeof ConfigSchema>;
export type Config = z.output<typeof ConfigSchema>;

// Yok's built-in tiers, then the config's, then the workflow's: a later layer's model
// replaces an earlier one's of the same name, and the last layer that sets default wins.
export const resolveTiers = (
  config: Config,
  agent: AgentType,
  workflow: TiersConfig,
): Result<ResolvedTiers | null> => {
  const layers = [BUILT_IN_TIERS[agent] ?? {}, config.agents[agent]?.tiers ?? {}, workflow];
  const models: Record<string, TierModel> = Object.fromEntries(
    layers.flatMap((layer) => Object.entries(layer.models ?? {})),
  );
  const names = Object.keys(models).join(", ");
  const launch = layers.findLast((layer) => layer.default !== undefined)?.default;
  if (launch !== undefined && !Object.hasOwn(models, launch)) {
    return {
      ok: false,
      error: `default tier "${launch}" is not one of the ${agent} tiers: ${names}`,
    };
  }
  if (names === "") return { ok: true, value: null };
  if (launch === undefined) {
    return { ok: false, error: `the ${agent} tiers set no default: name one of ${names}` };
  }
  return { ok: true, value: { default: launch, models } };
};

export const unknownPackage = (config: Config, names: readonly string[]): string | undefined =>
  names.find((name) => !Object.hasOwn(config.packages, name));

type ConfigFile = { readonly path: string; readonly text: string };

const findConfigFiles = async (repoRoot: string): Promise<readonly ConfigFile[]> => {
  const files = await Promise.all(
    CONFIG_FILES.map(async (name) => {
      const path = join(repoRoot, name);
      const text = await readIfExists(path);
      return text === null ? null : { path, text };
    }),
  );
  return files.filter((file) => file !== null);
};

export type ConfigError = {
  readonly code: "CONFIG_MISSING" | "CONFIG_AMBIGUOUS" | "CONFIG_INVALID";
  readonly message: string;
};

const invalid = (message: string): Result<never, ConfigError> => ({
  ok: false,
  error: { code: "CONFIG_INVALID", message },
});

// A v1 file would otherwise fail on whichever v1-only key Zod meets first.
const checkVersion = (value: unknown, path: string): Result<unknown, ConfigError> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(`${path}: expected a mapping holding version: 2`);
  }
  if ("version" in value && value.version === 2) return { ok: true, value };
  const found = "version" in value ? `version ${JSON.stringify(value.version)}` : "no version";
  return invalid(
    `${path}: expected "version: 2" but found ${found}. A file without it is a v1 config; rewrite it in the v2 shape that ConfigSchema in @yok/sdk defines`,
  );
};

const declaresVersion2 = (file: ConfigFile): boolean => {
  const yaml = parseYaml(file.text, file.path);
  return yaml.ok && checkVersion(yaml.value, file.path).ok;
};

// A v1 file can sit beside the v2 one while a repo migrates, so only v2 files compete.
const contenders = (files: readonly ConfigFile[]): readonly ConfigFile[] =>
  files.length > 1 ? files.filter(declaresVersion2) : files;

export type LoadedConfig = Readonly<{ config: Config; path: string }>;

export const loadConfigFile = async (
  repoRoot: string,
): Promise<Result<LoadedConfig, ConfigError>> => {
  const files = await findConfigFiles(repoRoot);
  if (files.length === 0) {
    return {
      ok: false,
      error: {
        code: "CONFIG_MISSING",
        message: `${repoRoot} has no ${CONFIG_FILES.join(", ")}. Write orchestrate.config.yaml (version: 2)`,
      },
    };
  }
  const candidates = contenders(files);
  const [file] = candidates;
  if (file === undefined || candidates.length > 1) {
    return {
      ok: false,
      error: {
        code: "CONFIG_AMBIGUOUS",
        message: `${files.map(({ path }) => path).join(" and ")} both exist. Keep one`,
      },
    };
  }
  return parseConfigFile(file);
};

const parseConfigFile = (file: ConfigFile): Result<LoadedConfig, ConfigError> => {
  const yaml = parseYaml(file.text, file.path);
  if (!yaml.ok) return invalid(yaml.error);
  const versioned = checkVersion(yaml.value, file.path);
  if (!versioned.ok) return versioned;
  const parsed = ConfigSchema.safeParse(versioned.value);
  if (!parsed.success) return invalid(`${file.path}: ${z.prettifyError(parsed.error)}`);
  return { ok: true, value: { config: parsed.data, path: file.path } };
};

const readConfigAt = async (path: string): Promise<Result<string>> => {
  try {
    const text = await readIfExists(path);
    if (text === null) return { ok: false, error: `${path}: no such config file` };
    return { ok: true, value: text };
  } catch (error) {
    return { ok: false, error: `${path}: cannot read config file: ${String(error)}` };
  }
};

// A file named outright, as `yok run --config` does: its name need not be one of CONFIG_FILES.
export const loadConfigAt = async (path: string): Promise<Result<LoadedConfig>> => {
  const text = await readConfigAt(path);
  if (!text.ok) return text;
  const loaded = parseConfigFile({ path, text: text.value });
  return loaded.ok ? loaded : { ok: false, error: loaded.error.message };
};

export const defaultConfig = (): Config => ConfigSchema.parse({ version: 2 });

export const loadConfig = async (repoRoot: string): Promise<Result<Config, ConfigError>> => {
  const loaded = await loadConfigFile(repoRoot);
  return loaded.ok ? { ok: true, value: loaded.value.config } : loaded;
};

// A repo with no config file still gets plain worktrees; any other config problem stops the command.
export const loadConfigOrDefault = async (root: string): Promise<Result<Config>> => {
  const loaded = await loadConfig(root);
  if (loaded.ok) return loaded;
  if (loaded.error.code === "CONFIG_MISSING") {
    return { ok: true, value: defaultConfig() };
  }
  return { ok: false, error: loaded.error.message };
};

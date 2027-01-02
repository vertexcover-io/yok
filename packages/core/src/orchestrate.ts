import { appendFileSync, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Command, Option } from "@commander-js/extra-typings";
import {
  type AgentAdapter,
  type AgentType,
  AgentTypeSchema,
  type ArtifactRef,
  type ArtifactRow,
  answerComment,
  checkoutPullRequest,
  createGit,
  diffPullRequest,
  emitRunEvent,
  FileArtifactSchema,
  type HookDeps,
  type ILogger,
  type IPullRequests,
  type IStorage,
  type JsonValue,
  LinkArtifactSchema,
  loadRunConfig,
  openGitHost,
  type PickRunInput,
  pickRun,
  pullRequestConflicts,
  type Result,
  type RunRef,
  readRunEvents,
  readRunSessions,
  readState,
  readText,
  requireRun,
  runDirOf,
  spawnInteractive,
  stopRunningOnSignal,
  type WorkflowRun,
  yokHome,
} from "@yok/sdk";
import {
  AgentStatusSchema,
  callMode,
  commentRepliedEvent,
  devPluginDir,
  findSavedComments,
  fromOlderArtifact,
  type ISessionStore,
  isGroupPattern,
  isOpen,
  messageText,
  openSessionStoreReadOnly,
  openStorage,
  processEnv,
  runMode,
  runScriptFile,
  STILL_SAVED_REPLY,
  StartRunRequestSchema,
  type StepOutcome,
  workflowSessions,
} from "@yok/sdk/internal";
import * as z from "zod";
import { unwrap } from "./agents/common.ts";
import {
  agentAdapters,
  agentProvider,
  findSessionAgent,
  HOOK_AGENTS,
  type HookAgent,
} from "./agents/index.ts";
import { currentTerminal, yokTerminalHost } from "./agents/tmux.ts";
import { runAutoResume } from "./auto-resume.ts";
import { type HelperLaunch, runContextStep, runModelStep } from "./context-step.ts";
import { findEnvRun } from "./hooks/common.ts";
import { permissionRequestHandlers } from "./hooks/permission-request.ts";
import { postToolUseHandlers } from "./hooks/post-tool-use.ts";
import { preToolUseHandlers } from "./hooks/pre-tool-use.ts";
import { sessionStartHandlers } from "./hooks/session-start.ts";
import { stopHandlers } from "./hooks/stop.ts";
import { stopFailureHandlers } from "./hooks/stop-failure.ts";
import { createLogger, resolveLevel } from "./logging.ts";
import {
  addSkip,
  allowQuestion,
  checkStep,
  type DoneError,
  DoneErrorSchema,
  execStep,
  finishStep,
  getNodeFacts,
  grantApproval,
  initializeRun,
  interruptOpenSteps,
  linkRunSession,
  nextStep,
  notifyThreadFromEnv,
  readStateKey,
  registerArtifact,
  reportProgress,
  requestApproval,
  requestRun,
  retryFailedSteps,
} from "./runs.ts";
import {
  findReference,
  loadProjectConfig,
  loadSkill,
  orchestrateArgv,
  type Ref,
  type Skill,
  type SkillRef,
  type SkillScope,
} from "./stage.ts";
import { renderStatusline, toTmuxStyles } from "./statusline.ts";
import { findProjectWorkflows, listWorkflows, runStageDirs } from "./workflow/compile.ts";
import { listMatchingFiles, pickWrittenRow } from "./workflow/done.ts";
import { WorkflowCompileErrorSchema, WorkflowError } from "./workflow/types.ts";

const RUN_HELP = "spec name of the run, as given to init (default: $YOK_RUN_ID)";
const RUN_ID_HELP = "id of the run, instead of its name (default: $YOK_RUN_ID)";
const EMPTY_NODE_RUN_ID = "nodeRunId must not be empty";

// stdout carries only command output, so skills can parse it; logs go to stderr.
const log = createLogger(
  { service: "yok-orchestrate" },
  {
    destination: { write: (chunk: string) => void process.stderr.write(chunk) },
    level: resolveLevel("warn"),
  },
);

const fail = (error: string): void => {
  console.error(error);
  process.exitCode = 1;
};

const failJson = (error: unknown): void => {
  console.error(JSON.stringify(error, null, 2));
  process.exitCode = 1;
};

const failDone = (error: DoneError): void => failJson(DoneErrorSchema.parse(error));

const runWorkflowCommand = async (work: () => Promise<void>): Promise<void> => {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof WorkflowError)) throw error;
    failJson(
      WorkflowCompileErrorSchema.parse({
        kind: "compile",
        retryable: false,
        code: error.code,
        path: error.path,
        message: error.message,
      }),
    );
  }
};

const printJson = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};

const printResult = (result: Result<unknown>): void =>
  result.ok ? printJson(result.value) : fail(result.error);

let opened: IStorage | undefined;

// Each orchestrate command is a process of its own; it opens yok.db on first use and keeps it.
const storage = (): IStorage => {
  opened ??= openStorage(yokHome());
  return opened;
};

// The agents the yok can restart in their pane, which is how a session switches models.
const MODEL_SWITCH_AGENTS: ReadonlySet<AgentType> = new Set(
  HOOK_AGENTS.filter((agent) => agentAdapters[agent].contextSteps),
);

const parseJsonFlag = (text: string, flag: string): Result<JsonValue> => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: `${flag} is not valid JSON` };
  }
};

const initCommand = () =>
  new Command("init")
    .description("Give the run started by yok run its name and folder, .yok/NAME")
    .argument("<name>", "spec name of the run, used for its folder")
    .option("--run-id <id>", "run id (default: $YOK_RUN_ID)")
    .action(async (name, opts) => {
      const runId = opts.runId ?? processEnv().YOK_RUN_ID;
      if (!runId) return fail("no run: pass --run-id or run inside a yok session");
      await runWorkflowCommand(async () => {
        const linked = await storage().runs.findRun(runId);
        const result = await initializeRun({
          storage: storage(),
          runId,
          name,
          git: createGit(),
          log,
          terminal: currentTerminal(),
          provider: sessionProvider(linked, linked?.sessions[0]?.sessionId ?? "", log),
          modelSwitchAgents: MODEL_SWITCH_AGENTS,
          notifyThread: notifyThreadFromEnv(),
        });
        printResult(result.ok ? { ok: true, value: { runId, dir: result.value.dir } } : result);
      });
    });

type RunFlags = Readonly<{ run?: string | undefined; runId?: string | undefined }>;

const runInputFromFlags = (flags: RunFlags): PickRunInput => ({
  // a getter, so pickRun opens yok.db only once it knows a run is named
  get storage() {
    return storage();
  },
  name: flags.run,
  id: flags.runId,
  cwd: process.cwd(),
});

const linkSessionCommand = () =>
  new Command("link-session")
    .description("Add an agent session to the run")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .addOption(
      new Option("--agent <type>", "agent type")
        .choices(AgentTypeSchema.options)
        .makeOptionMandatory(),
    )
    .requiredOption("--session-id <id>", "agent session id")
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      const { agent, sessionId } = opts;
      printResult(await linkRunSession({ storage: storage(), run: run.value, agent, sessionId }));
    });

const emitCommand = () =>
  new Command("emit")
    .description("Add an event to the run's event log")
    .argument("<type>", "event type, e.g. custom.review.note")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--source <name>", "who sent the event, e.g. the skill's name")
    .option("--payload <json>", "event payload as JSON", "{}")
    .option("--id <id>", "event id; a repeated id returns the event stored first")
    .option("--node-id <id>", "node the event belongs to; needs --node-run-id")
    .option("--node-run-id <id>", "node run the event belongs to; needs --node-id")
    .option("--stage <name>", "stage the event belongs to")
    .action(async (type, opts) => {
      const payload = parseJsonFlag(opts.payload, "--payload");
      if (!payload.ok) return fail(payload.error);
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      const { source, id, nodeId, nodeRunId, stage } = opts;
      const input = { type, payload: payload.value, source, id, nodeId, nodeRunId, stage };
      printResult(await emitRunEvent(run.value, input, storage()));
    });

const nextCommand = () =>
  new Command("next")
    .description("Move the run to its next step and print that step as JSON")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await nextStep(storage(), run.value, agentAdapters));
      }),
    );

const resumeCommand = () =>
  new Command("resume")
    .description(
      "End the steps a dead session left open as interrupted, so next hands them out again. Run it only when nothing is working on them: a step it ends is handed out a second time",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await interruptOpenSteps(storage(), run.value));
      }),
    );

const skipCommand = () =>
  new Command("skip")
    .description(
      "Skip a stage of the run that has not started, named by its id or its path through containers (prep.baseline). Refused when a later stage needs its output",
    )
    .argument("<path>", "the stage's id, or its path through the containers around it")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (path: string, opts) =>
      runWorkflowCommand(async () => {
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await addSkip(storage(), run.value, path));
      }),
    );

const retryCommand = () =>
  new Command("retry")
    .description(
      "Reopen the steps a failed run failed on and set it running again, so next hands them out. Refuses a failure that waits on a person's answer unless --answered",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .option("--answered", "a person has dealt with what the failed step asked")
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        // The run's own agent must not reopen the step it failed: that would reset its done cap.
        const terminal = (await storage().runs.findRun(run.value.id))?.terminal ?? null;
        if (terminal !== null && (await yokTerminalHost(log).find(terminal).isAlive())) {
          const { name } = run.value;
          return fail(`run ${name} still has its agent session; use yok attach ${name}`);
        }
        printResult(await retryFailedSteps(storage(), run.value, opts.answered === true));
      }),
    );

const execCommand = () =>
  new Command("exec")
    .description("Run an exec or wait node that next handed out, and record how it ended")
    .argument("<nodeRunId>", "node run id from next")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (nodeRunId, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        const report = await execStep(storage(), run.value, nodeRunId);
        printResult(report);
        if (report.ok && report.value.status === "failed") process.exitCode = 1;
      }),
    );

const awaitApprovalCommand = () =>
  new Command("await-approval")
    .description("Mark an agent node as waiting for the user to approve an artifact")
    .argument("<nodeRunId>", "node run id from next")
    .requiredOption(
      "--file <path>",
      "the artifact to approve, such as artifacts/design.md; artifacts/plan.html is rebuilt from the plan files first",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (nodeRunId, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await requestApproval(storage(), run.value, nodeRunId, opts.file));
      }),
    );

const approveCommand = () =>
  new Command("approve")
    .description("Record that the user typed approve for the artifact a node is waiting on")
    .argument("<nodeRunId>", "node run id from next")
    .requiredOption(
      "--file <path>",
      "the artifact await-approval named, such as artifacts/design.md",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (nodeRunId, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await grantApproval(storage(), run.value, nodeRunId, opts.file));
      }),
    );

const collect = (value: string, acc: readonly string[]): string[] => [...acc, value];

const parseLink = (text: string): Readonly<{ name: string; url: string }> | undefined => {
  const [, name = "", url = ""] = /^([^=]+)=(https:\/\/.+)$/.exec(text) ?? [];
  return name === "" ? undefined : { name, url };
};

const progressCommand = () =>
  new Command("progress")
    .description("Record one short line saying what a running agent node is doing")
    .argument("<nodeRunId>", "node run id from next")
    .argument("<text>", "one line of at most 200 characters, such as: Phase 2 of 3 done")
    .option(
      "--file <path>",
      "a file the line is about, such as artifacts/review.md; repeatable",
      collect,
      [] as string[],
    )
    .option(
      "--link <name=url>",
      "a link the line is about, as NAME=https://…; repeatable",
      collect,
      [] as string[],
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (nodeRunId, text, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        const links = opts.link.map(parseLink);
        const badLink = opts.link.find((_, at) => links[at] === undefined);
        if (badLink !== undefined) {
          return fail(`--link must be NAME=URL with an https URL; got ${badLink}`);
        }
        printResult(
          await reportProgress(storage(), run.value, nodeRunId, text, {
            ...(opts.file.length === 0 ? {} : { files: opts.file }),
            ...(links.length === 0 ? {} : { links: links.filter((link) => link !== undefined) }),
          }),
        );
      }),
    );

const artifactCommand = () => {
  const artifact = new Command("artifact").description("The files a running node is writing");
  artifact
    .command("add")
    .description(
      "List a file, or a group of files, on the run's page as a draft; it need not exist yet",
    )
    .argument("<nodeRunId>", "node run id from next")
    .requiredOption("--type <type>", "what it is, such as review; for a file, the type done gets")
    .requiredOption(
      "--path <path>",
      "the file, such as artifacts/review-2.md, or a group's files, such as 'artifacts/shots/*'",
    )
    .option("--title <title>", "what the page calls it, such as Screenshots")
    .option("--internal", "put it under Internal files")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (nodeRunId, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const { type, path, title, internal } = opts;
        const draft = FileArtifactSchema.safeParse({
          type,
          path,
          ...(title === undefined ? {} : { title }),
          ...(internal === undefined ? {} : { internal }),
        });
        if (!draft.success) {
          return fail(draft.error.issues.map(({ message }) => message).join("; "));
        }
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await registerArtifact(storage(), run.value, nodeRunId, draft.data));
      }),
    );
  return artifact;
};

const allowQuestionCommand = () =>
  new Command("allow-question")
    .description(
      "With interaction off, let the running agent step ask the person one question call",
    )
    .requiredOption("--reason <text>", "why the step cannot decide alone, such as askUser: 03")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await allowQuestion(storage(), run.value, opts.reason));
      }),
    );

const startRunCommand = () =>
  new Command("start-run")
    .description("In a chat, ask the person to start a run; they confirm it on the Chats page")
    .requiredOption("--workflow <workflow>", "a workflow, as `workflows` lists its workflow field")
    .requiredOption("--prompt <text>", "the task, whole; - reads stdin")
    .option("--project <name>", "the project the run works in (default: the chat's own)")
    .option("--name <name>", "what to call the run")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const request = StartRunRequestSchema.partial({ project: true }).safeParse({
          workflow: opts.workflow,
          prompt: await readValue(opts.prompt),
          ...(opts.project === undefined ? {} : { project: opts.project }),
          ...(opts.name === undefined ? {} : { name: opts.name }),
        });
        if (!request.success) return fail(z.prettifyError(request.error));
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printResult(await requestRun(storage(), run.value, request.data));
      }),
    );

const ARTIFACT_SHAPE =
  '{"type":"TYPE","path":"artifacts/PATH"} or {"type":"TYPE","name":"NAME","url":"https://…"}';

// Whether a file is internal, and which files are a group, is for the stage to say.
const HandedArtifactSchema = FileArtifactSchema.omit({ internal: true }).or(LinkArtifactSchema);

const parseArtifact = (text: string): ArtifactRef | undefined => {
  try {
    return HandedArtifactSchema.safeParse(fromOlderArtifact(JSON.parse(text))).data;
  } catch {
    return undefined;
  }
};

const parseArtifacts = (texts: readonly string[]): Result<ArtifactRef[]> => {
  const refs = texts.map((text) => ({ text, ref: parseArtifact(text) }));
  const bad = refs.find(({ ref }) => ref === undefined);
  if (bad !== undefined) {
    return {
      ok: false,
      error: `--artifact must be one JSON object, ${ARTIFACT_SHAPE}; got ${bad.text}`,
    };
  }
  return { ok: true, value: refs.flatMap(({ ref }) => (ref === undefined ? [] : [ref])) };
};

// "-" reads stdin, so an agent can pass text in a quoted heredoc and the shell never touches its
// quotes, backticks or $(…).
const readValue = async (value: string): Promise<string> =>
  value === "-" ? (await Bun.stdin.text()).trimEnd() : value;

const parseOutcome = async (
  flags: Readonly<{ output?: string; error?: string; summary?: string }>,
): Promise<Result<StepOutcome>> => {
  if ((flags.output === undefined) === (flags.error === undefined)) {
    return { ok: false, error: "pass exactly one of --output and --error" };
  }
  if (flags.error !== undefined)
    return { ok: true, value: { error: await readValue(flags.error) } };
  const output = await readValue(flags.output ?? "");
  const summary = flags.summary?.trim();
  return { ok: true, value: summary ? { output, summary } : { output } };
};

const checkCommand = () =>
  new Command("check")
    .description(
      "Name everything done would refuse this output for, without handing it in: it never counts as a try",
    )
    .argument("<nodeRunId>", "node run id from next")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--output <text>", "the output done would be given; - reads stdin")
    .option("--summary <text>", "the summary done would be given")
    .option(
      "--artifact <json>",
      `an artifact done would be given, as one JSON object: ${ARTIFACT_SHAPE}; repeatable`,
      collect,
      [] as string[],
    )
    .action(async (nodeRunId, opts) =>
      runWorkflowCommand(async () => {
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const artifacts = parseArtifacts(opts.artifact);
        if (!artifacts.ok) return fail(artifacts.error);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        const output = await readValue(opts.output);
        const summary = opts.summary?.trim();
        const outcome = summary ? { output, summary } : { output };
        const report = await checkStep(storage(), run.value, nodeRunId, outcome, artifacts.value);
        printResult(report);
        if (report.ok && !report.value.ok) process.exitCode = 1;
      }),
    );

const doneCommand = () =>
  new Command("done")
    .description("Finish an agent or stage node that next handed out, with its output or error")
    .argument("<nodeRunId>", "node run id from next")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .option(
      "--output <text>",
      "the node's output: plain text, or JSON when the node names an output schema; - reads stdin",
    )
    .option(
      "--summary <text>",
      "for a person who has not read the run: a headline of what the node did, then up to 9 lines of labelled facts (10 lines and 700 characters in all)",
    )
    .option("--error <message>", "why the node failed, or - to read it from stdin")
    .option(
      "--artifact <json>",
      `an artifact the node wrote or links to, as one JSON object: ${ARTIFACT_SHAPE}; repeatable`,
      collect,
      [] as string[],
    )
    .action(async (nodeRunId, opts) => {
      if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
      const outcome = await parseOutcome(opts);
      if (!outcome.ok)
        return failDone({
          kind: "input",
          retryable: true,
          flag: "--output/--error",
          message: outcome.error,
        });
      const artifacts = parseArtifacts(opts.artifact);
      if (!artifacts.ok)
        return failDone({
          kind: "input",
          retryable: true,
          flag: "--artifact",
          message: artifacts.error,
        });
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok)
        return failDone({
          kind: "configuration",
          retryable: false,
          code: "run",
          path: opts.runId ?? opts.run ?? (processEnv().YOK_RUN_ID || ""),
          message: run.error,
        });
      const report = await finishStep(
        storage(),
        run.value,
        nodeRunId,
        outcome.value,
        artifacts.value,
      );
      if (!report.ok) return failDone(report.error);
      printJson(report.value);
      if (report.ok && report.value.status !== "completed") process.exitCode = 1;
    });

const nodeCommand = () => {
  const node = new Command("node").description("Facts about a node run, for verifier scripts");
  node
    .command("show")
    .description("Print the node run's id, stage, input, attempt, consumed artifacts and run dirs")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--node-run <id>", "node run id from next")
    .action(async (opts) =>
      runWorkflowCommand(async () => {
        const nodeRunId = opts.nodeRun;
        if (nodeRunId === "") return fail(EMPTY_NODE_RUN_ID);
        const run = await requireRun(runInputFromFlags(opts));
        if (!run.ok) return fail(run.error);
        printJson(await getNodeFacts(storage(), run.value, nodeRunId));
      }).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error))),
    );
  return node;
};

const skillScope = async (flags: RunFlags): Promise<Result<SkillScope>> => {
  const run = await pickRun(runInputFromFlags(flags));
  if (!run.ok) return run;
  if (run.value === undefined) {
    const config = await loadProjectConfig(null, process.cwd());
    return config.ok
      ? { ok: true, value: { root: config.value.root, config: config.value } }
      : config;
  }
  const config = await loadRunConfig(run.value, storage());
  if (!config.ok) return config;
  const stages = await runStageDirs(run.value, config.value);
  return {
    ok: true,
    value: { root: run.value.cwd, config: config.value, run: { name: run.value.name, stages } },
  };
};

const loadScopedSkill = async (name: string, flags: RunFlags): Promise<Result<Skill>> => {
  const scope = await skillScope(flags);
  return scope.ok ? loadSkill(name, scope.value) : scope;
};

const loadTarget = async (target: string, flags: RunFlags): Promise<Result<SkillRef>> => {
  const dot = target.lastIndexOf(".");
  if (dot <= 0 || dot === target.length - 1) {
    return { ok: false, error: `expected STAGE.REF, such as baseline.script; got "${target}"` };
  }
  const skill = await loadScopedSkill(target.slice(0, dot), flags);
  return skill.ok ? findReference(skill.value, target.slice(dot + 1)) : skill;
};

const runInstead = (target: string): Result<never> => ({
  ok: false,
  error: `${target} is a command; run it with skill run`,
});

const readRef = async (target: string, ref: SkillRef): Promise<Result<string>> => {
  if (ref.kind === "command") return runInstead(target);
  const base = await readText(ref.path);
  if (!base.ok || ref.extraPath === undefined) return base;
  const extra = await readText(ref.extraPath);
  return extra.ok ? { ok: true, value: `${base.value.trimEnd()}\n\n${extra.value}` } : extra;
};

const refPath = (target: string, ref: SkillRef): Result<string> => {
  if (ref.kind === "command") return runInstead(target);
  if (ref.extraPath === undefined) return { ok: true, value: ref.path };
  return { ok: false, error: `${target} is extended by the project, so it has no single file` };
};

const printText = (text: Result<string>): void =>
  text.ok ? void process.stdout.write(text.value) : fail(text.error);

const printReferences = async (name: string, flags: RunFlags): Promise<void> => {
  const skill = await loadScopedSkill(name, flags);
  if (!skill.ok) return fail(skill.error);
  const listed = Object.entries(skill.value.references).map(([key, ref]) => ({
    name: key,
    description: ref.description,
  }));
  process.stdout.write(`${JSON.stringify(listed)}\n`);
};

const printExtension = async (name: string, flags: RunFlags): Promise<void> => {
  const skill = await loadScopedSkill(name, flags);
  if (!skill.ok) return fail(skill.error);
  const doc = skill.value.extensionDoc;
  printText(doc === undefined ? { ok: true, value: "" } : await readText(doc));
};

// "$@" keeps each argument one word, even one with spaces.
const runTarget = async (ref: Ref, args: readonly string[]): Promise<void> => {
  if (ref.kind === "command") {
    const shell = ["-c", `${ref.command} "$@"`, "sh", ...args];
    process.exitCode = await spawnInteractive("sh", shell, { cwd: process.cwd() });
    return;
  }
  try {
    const ran = await runScriptFile(ref.path, args);
    if (!ran.ok) return fail(ran.error.message);
    if (ran.value !== undefined) process.exitCode = ran.value;
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
};

const isRunnable = (ref: Ref): boolean =>
  ref.kind === "command" || (ref.extraPath === undefined && /\.(ts|js|mjs)$/.test(ref.path));

const skillCommand = () => {
  const skill = new Command("skill")
    .description("Read or run a skill's references with the project's extensions applied")
    .enablePositionalOptions();
  skill
    .command("ref")
    .argument("<STAGE.REF>", "skill name, a dot, and a reference from its frontmatter")
    .option("--path", "print where the reference's file is instead of its text")
    .option("--list", "take a skill name and print its references, the project's added ones too")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action((target: string, flags) =>
      runWorkflowCommand(async () => {
        if (flags.list) return printReferences(target, flags);
        const ref = await loadTarget(target, flags);
        if (!ref.ok) return fail(ref.error);
        printText(flags.path ? refPath(target, ref.value) : await readRef(target, ref.value));
      }),
    );
  skill
    .command("extension")
    .argument("<skill>", "skill name")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action((name, flags) => runWorkflowCommand(() => printExtension(name, flags)));
  // Options after STAGE.REF are the script's own, so passThroughOptions leaves them in args.
  skill
    .command("run")
    .description("Run a skill's script reference, or the project's replacement for it")
    .argument("<STAGE.REF>", "skill name, a dot, and a script reference from its frontmatter")
    .argument("[args...]", "passed to the script unchanged")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .passThroughOptions()
    .action((target, args, flags) =>
      runWorkflowCommand(async () => {
        const ref = await loadTarget(target, flags);
        if (!ref.ok) return fail(ref.error);
        if (!isRunnable(ref.value)) return fail(`${target} is text; read it with skill ref`);
        await runTarget(ref.value, args);
      }),
    );
  return skill;
};

const scriptCommand = () =>
  new Command("script")
    .description("Run a script file with its arguments")
    .argument("<file>", "the .ts, .js or .mjs file to run")
    .argument("[args...]", "passed to the script unchanged")
    .passThroughOptions()
    .action(async (file, args) => {
      const path = resolve(process.cwd(), file);
      if (!existsSync(path)) return fail(`no script at ${path}`);
      await runTarget({ kind: "file", path }, args);
    });

type HookSpec<H> = Readonly<{
  name: string;
  description: string;
  handlers: Readonly<Record<string, H>>;
  answer: (
    adapter: AgentAdapter,
  ) => ((stdin: string, deps: HookDeps, handler: H) => Promise<string>) | undefined;
}>;

export const HOOKS = {
  stop: {
    name: "stop",
    description: "Decide whether the agent may end its turn",
    handlers: stopHandlers,
    answer: (adapter: AgentAdapter) => adapter.stop,
  },
  sessionStart: {
    name: "session-start",
    description: "Link a newly started agent session to its run",
    handlers: sessionStartHandlers,
    answer: (adapter: AgentAdapter) => adapter.sessionStart,
  },
  preToolUse: {
    name: "pre-tool-use",
    description: "Decide whether the agent may make a tool call",
    handlers: preToolUseHandlers,
    answer: (adapter: AgentAdapter) => adapter.preToolUse,
  },
  stopFailure: {
    name: "stop-failure",
    description: "Log a turn an API error ended, and wait out a usage limit",
    handlers: stopFailureHandlers,
    answer: (adapter: AgentAdapter) => adapter.stopFailure,
  },
  postToolUse: {
    name: "post-tool-use",
    description: "Record what a tool call returned, such as the person's answers",
    handlers: postToolUseHandlers,
    answer: (adapter: AgentAdapter) => adapter.postToolUse,
  },
  permissionRequest: {
    name: "permission-request",
    description: "Wait beside the agent's question for an answer sent to yok",
    handlers: permissionRequestHandlers,
    answer: (adapter: AgentAdapter) => adapter.permissionRequest,
  },
} as const;

// What AGENT's hook call is answered with, in that agent's own format. An unknown handler and any
// failure, such as a yok.db that cannot open, answer with nothing: an error here must never trap a
// session.
export const answerHook = async <H>(
  spec: HookSpec<H>,
  agent: HookAgent,
  handlerName: string,
  stdin: string,
  deps: HookDeps,
): Promise<string> => {
  const answer = spec.answer(agentAdapters[agent]);
  const handler = Object.hasOwn(spec.handlers, handlerName)
    ? spec.handlers[handlerName]
    : undefined;
  if (answer === undefined || handler === undefined) return "";
  return Promise.resolve()
    .then(() => answer(stdin, deps, handler))
    .catch((error: unknown) => {
      deps.log.error({ err: error }, `hook ${spec.name} failed`);
      return "";
    });
};

// Always exits 0: an error here must never trap a session.
const addHookCommand = <H>(hook: Command, spec: HookSpec<H>): void => {
  hook
    .command(spec.name)
    .description(spec.description)
    .addOption(
      new Option("--agent <type>", "agent that called the hook")
        .choices(HOOK_AGENTS)
        .makeOptionMandatory(),
    )
    .requiredOption("--handler <name>", `one of: ${Object.keys(spec.handlers).join(", ")}`)
    .action(async (opts) => {
      if (!Object.hasOwn(spec.handlers, opts.handler)) return;
      // a getter, so a hook outside a yok run never opens yok.db
      const deps: HookDeps = {
        get storage() {
          return storage();
        },
        log,
      };
      const stdin = await Bun.stdin.text();
      process.stdout.write(await answerHook(spec, opts.agent, opts.handler, stdin, deps));
    });
};

const hookCommand = () => {
  const hook = new Command("hook").description(
    "Answer an agent's hook call with the named handler, in that agent's own format",
  );
  addHookCommand(hook, HOOKS.stop);
  addHookCommand(hook, HOOKS.sessionStart);
  addHookCommand(hook, HOOKS.preToolUse);
  addHookCommand(hook, HOOKS.stopFailure);
  addHookCommand(hook, HOOKS.postToolUse);
  addHookCommand(hook, HOOKS.permissionRequest);
  return hook;
};

const renderRunStatusline = async (runId: string, stdin: string): Promise<string> => {
  const deps = { storage: storage(), log };
  const found = await findEnvRun(deps, runId);
  return renderStatusline(deps.storage, stdin, found?.ref);
};

// Always exits 0: Claude shows whatever this prints, and a failure here must not reach the run.
const statuslineCommand = () =>
  new Command("statusline")
    .description("Print the status line Claude Code shows for this run's session")
    .option("--run-id <id>", "look the run up by id and read no stdin (the tmux status bar)")
    .action(async (options: { runId?: string }) => {
      const runId = options.runId ?? processEnv().YOK_RUN_ID;
      if (!runId) return;
      const stdin = options.runId === undefined ? await Bun.stdin.text().catch(() => "") : "";
      const line = await renderRunStatusline(runId, stdin).catch((error: unknown) => {
        log.error({ err: error }, "statusline failed");
        return "yok · starting";
      });
      process.stdout.write(`${options.runId === undefined ? line : toTmuxStyles(line)}\n`);
    });

const sessionProvider = (
  linked: WorkflowRun | undefined,
  sessionId: string,
  helperLog: ILogger,
) => {
  const agent = findSessionAgent(linked?.sessions ?? [], sessionId);
  if (agent === undefined) return undefined;
  const host = yokTerminalHost(helperLog);
  return agentProvider({ agent, host, log: helperLog });
};

type HelperFlags = RunFlags & Readonly<{ sessionId: string }>;

// How a helper launches the agent again: in the run's folder, with what the run saved when it
// started, never what its workflow or config files say now.
export const buildHelperLaunch = (run: RunRef, linked: WorkflowRun | undefined): HelperLaunch => {
  const { permissionMode, systemPrompt, mcpServers } = linked ?? {};
  return {
    cwd: run.cwd,
    orchestrateArgv: orchestrateArgv(),
    pluginDir: devPluginDir(),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
};

// What a helper a hook starts works with: its run, a log file in the run's folder, the provider of
// the session the hook ran for, when the run linked it, and how to launch it. Undefined with no run.
const loadHelper = async (flags: HelperFlags, service: string, file: string) => {
  const picked = await requireRun(runInputFromFlags(flags));
  if (!picked.ok) {
    fail(picked.error);
    return undefined;
  }
  const run = picked.value;
  const log = helperLogger(run, service, file);
  const linked = await storage().runs.findRun(run.id);
  const provider = sessionProvider(linked, flags.sessionId, log);
  return { run, log, provider, launch: buildHelperLaunch(run, linked) };
};

// loadHelper for a helper that cannot act without the session's provider.
const loadHelperRun = async (flags: HelperFlags, service: string, file: string) => {
  const helper = await loadHelper(flags, service, file);
  if (helper === undefined) return undefined;
  const { provider } = helper;
  if (provider === undefined) {
    helper.log.error({ sessionId: flags.sessionId }, "no provider for the session's agent");
    return undefined;
  }
  return { ...helper, provider };
};

const contextCommand = () =>
  new Command("context")
    .description(
      "Carry out an open context node: start a new session in the agent's pane, or compact it (started by the Stop hook)",
    )
    .argument("<nodeRunId>", "node run id of the open context node")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--session-id <id>", "the agent session whose turn just ended")
    .action(async (nodeRunId, opts) => {
      const helper = await loadHelperRun(opts, "yok-context", "context.log");
      if (helper === undefined) return;
      const { run, log, provider, launch } = helper;
      await runContextStep({
        run,
        nodeRunId,
        oldSessionId: opts.sessionId,
        terminal: currentTerminal(log),
        storage: storage(),
        provider,
        launch,
        home: yokHome(),
        log,
      });
    });

const modelCommand = () =>
  new Command("model")
    .description(
      "Switch the agent's model before a stage whose tier maps to another (started by the Stop hook)",
    )
    .argument("<seq>", "seq of the workflow.model.requested event")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--session-id <id>", "the agent session whose turn just ended")
    .action(async (seq, opts) => {
      const helper = await loadHelperRun(opts, "yok-model", "model.log");
      if (helper === undefined) return;
      const { run, log, provider, launch } = helper;
      await runModelStep({
        run,
        seq: Number(seq),
        sessionId: opts.sessionId,
        terminal: currentTerminal(log),
        provider,
        launch,
        storage: storage(),
        home: yokHome(),
        log,
      });
    });

// stderr is detached, so a helper logs to a file in the run's folder.
const helperLogger = (run: RunRef, service: string, file: string) => {
  const path = join(runDirOf(run.cwd, run.name), file);
  return createLogger(
    { service, run: run.name },
    { destination: { write: (chunk: string) => void appendFileSync(path, chunk) }, level: "debug" },
  );
};

const autoResumeCommand = () =>
  new Command("auto-resume")
    .description(
      "Wait out a usage limit or an API error that may pass, then restart the agent on its session after a limit, or have it continue after an error (started by the StopFailure hook)",
    )
    .argument("<eventId>", "id of the agent.limit.reached or agent.error.reached event")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--session-id <id>", "the agent session the limit or API error stopped")
    .action(async (eventId, opts) => {
      // With no provider it still runs, to record agent.stopped so a person is told.
      const helper = await loadHelper(opts, "yok-auto-resume", "auto-resume.log");
      if (helper === undefined) return;
      const { run, log, provider, launch } = helper;
      await runAutoResume({
        storage: storage(),
        run,
        sessionId: opts.sessionId,
        eventId,
        agents: provider === undefined ? {} : { [provider.type]: provider },
        // the hook that started this helper ran in the agent's terminal and left it in env
        terminal: currentTerminal(log),
        launch,
        home: yokHome(),
        log,
      }).catch((error: unknown) => log.error({ err: error }, "auto-resume threw"));
    });

type AgentReply = Readonly<{
  id: string;
  status: (typeof AgentStatusSchema.options)[number];
  text: string;
}>;

// Stores the run's agent's reply to a comment and records it in the run's event log. A question
// answered on a saved change leaves the change to be started, so the comment stays requested.
export const replyToComment = async (storage: IStorage, run: RunRef, reply: AgentReply) => {
  const { id, status, text } = reply;
  const isStillSaved =
    status === "answered" && findSavedComments(await storage.runs.readEvents(run.id)).has(id);
  const asked = (await storage.comments.list(run.id)).find((comment) => comment.id === id);
  const isListed = isStillSaved && asked?.resolvedAt === undefined && text.trim() !== "";
  const replied = await storage.comments.reply(run.id, id, {
    status: isStillSaved ? "requested" : status,
    text: isListed ? `${text.trim()}\n\n${STILL_SAVED_REPLY}` : text,
  });
  if (!replied.ok) return replied;
  const sessions = (await storage.runs.findRun(run.id))?.sessions ?? [];
  const logged = await emitRunEvent(
    run,
    commentRepliedEvent("orchestrate", replied.value, workflowSessions(sessions)),
    storage,
  );
  return logged.ok ? replied : logged;
};

const commentsCommand = () => {
  const comments = new Command("comments").description("Review comments from the viewer on a run");
  comments
    .command("list")
    .description("Print the run's open comments (sent or delivered) as JSON")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .option("--all", "include requested, answered, changed and declined comments")
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      const comments = await storage().comments.list(run.value.id);
      // A team comment is for people, so the agent never lists it.
      const forAgent = comments.filter((c) => c.audience === "agent");
      printJson({ comments: forAgent.filter((c) => opts.all || isOpen(c)) });
    });
  comments
    .command("reply")
    .description("Answer a comment and record the reply in the run's event log")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .requiredOption("--id <id>", "comment id from the message, e.g. c4")
    .addOption(
      new Option("--status <status>", "what you did about it")
        .choices(AgentStatusSchema.options)
        .makeOptionMandatory(),
    )
    .requiredOption("--text <text>", "the reply; - reads stdin")
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      const { id, status } = opts;
      const text = await readValue(opts.text);
      printResult(await replyToComment(storage(), run.value, { id, status, text }));
    });
  return comments;
};

const NO_SESSIONS = "no sessions recorded";

// When a file, or the newest file of a group, was last written, in ms; null when there is none.
const readWrittenAt = async (runDir: string, path: string): Promise<number | null> => {
  const files = isGroupPattern(path) ? await listMatchingFiles(runDir, path) : [path];
  const found = await Promise.all(files.map((file) => stat(join(runDir, file)).catch(() => null)));
  const times = found.flatMap((info) => (info?.isFile() ? [info.mtimeMs] : []));
  return times.length === 0 ? null : Math.max(...times);
};

// Every link, and the one row that stands for each file or group: the row the run page shows it by. A
// file handed over and deleted since stays; a draft nobody wrote and an empty group do not.
const pickHistoryRows = async (
  runDir: string,
  rows: readonly ArtifactRow[],
): Promise<readonly ArtifactRow[]> => {
  const picked = await Promise.all(
    [...Map.groupBy(rows, ({ id, path }) => path ?? id).values()].map(async (ofPath) => {
      const path = ofPath[0]?.path ?? null;
      if (path === null) return ofPath;
      const writtenAt = await readWrittenAt(runDir, path);
      if (writtenAt === null) {
        return isGroupPattern(path) ? [] : ofPath.filter((r) => r.status !== "draft").slice(-1);
      }
      const row = pickWrittenRow(ofPath, writtenAt);
      return row === undefined ? [] : [row];
    }),
  );
  return picked.flat();
};

// What a chat reads first: what the run was asked, the sessions that worked on it and the chats
// since, where its code is, and where each artifact lies on disk.
export const showHistory = async (storage: IStorage, run: RunRef) => {
  const [found, state, sessions, artifacts] = await Promise.all([
    storage.runs.findRun(run.id),
    readState(run, storage),
    readRunSessions(run, storage),
    storage.artifacts.list(run.id),
  ]);
  const runDir = runDirOf(run.cwd, run.name);
  return {
    run: { id: run.id, name: run.name, status: state?.status ?? null },
    inputs: found?.inputs ?? {},
    sessions,
    folder: state?.workspace.path ?? run.cwd,
    artifacts: (await pickHistoryRows(runDir, artifacts)).map((row) => ({
      type: row.type,
      ...(row.path === null
        ? { name: row.name, url: row.url }
        : { title: row.title, path: join(runDir, row.path) }),
    })),
  };
};

// sessions.db opened read-only for one command; with no file there, it says so and opens nothing.
const withSessionLogs = async (use: (sessions: ISessionStore) => Promise<void>): Promise<void> => {
  const sessions = openSessionStoreReadOnly(yokHome());
  if (sessions === null) {
    process.stdout.write(`${NO_SESSIONS}\n`);
    return;
  }
  try {
    await use(sessions);
  } finally {
    await sessions.close();
  }
};

const parseCount = (text: string, flag: string, least: number): Result<number> => {
  const count = Number(text);
  return Number.isInteger(count) && count >= least
    ? { ok: true, value: count }
    : { ok: false, error: `${flag} must be a whole number of at least ${least}` };
};

const historyCommand = () => {
  const history = new Command("history").description(
    "Read what a run left behind, for the agent that answers questions after it",
  );
  history
    .command("show")
    .description(
      "Print the run's inputs, its sessions, its code folder and each artifact's absolute path as JSON",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      printJson(await showHistory(storage(), run.value));
    });
  history
    .command("search")
    .description(
      "Print the message lines of the run's sessions that hold TEXT, oldest first, as JSON",
    )
    .argument("<text>", "the words to find; ASCII letters match in either case")
    .option("--limit <n>", "the most lines to print", "50")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (text, opts) => {
      const limit = parseCount(opts.limit, "--limit", 1);
      if (!limit.ok) return fail(limit.error);
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      await withSessionLogs(async (sessions) =>
        printJson({ matches: await sessions.search(run.value.id, text, limit.value) }),
      );
    });
  history
    .command("read")
    .description("Print one of the run's sessions as its messages, oldest first, as JSON")
    .argument("<sessionId>", "a session id from history show")
    .option("--from <n>", "the first message to print, counted from 0", "0")
    .option("--limit <n>", "the most messages to print", "200")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (sessionId, opts) => {
      const from = parseCount(opts.from, "--from", 0);
      if (!from.ok) return fail(from.error);
      const limit = parseCount(opts.limit, "--limit", 1);
      if (!limit.ok) return fail(limit.error);
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      await withSessionLogs(async (sessions) => {
        const log = await sessions.readLog(run.value.id, sessionId);
        if (log === undefined) return fail(`run ${run.value.name} has no session ${sessionId}`);
        const messages = log.entries.flatMap((entry) => {
          const text = messageText(entry.content ?? null);
          const { timestamp: at, agentId: agent, role } = entry;
          return text === null ? [] : [{ at, agent, role, text }];
        });
        printJson({
          sessionId,
          agent: log.session.agent,
          total: messages.length,
          from: from.value,
          messages: messages.slice(from.value, from.value + limit.value),
        });
      });
    });
  return history;
};

const PR_HELP = "the pull request's number in origin's repo, or its URL";

// Every action opens the host from the checkout the command runs in.
const withHost = async (work: (host: IPullRequests) => Promise<Result<unknown>>): Promise<void> => {
  const host = await openGitHost(process.cwd());
  if (!host.ok) return fail(host.error);
  printResult(await work(host.value));
};

// The pull request with whether it conflicts with its base and everything said on it.
const viewDiscussion = async (host: IPullRequests, pr: string): Promise<Result<unknown>> => {
  try {
    const viewed = unwrap(await host.view(pr));
    const discussion = unwrap(await host.discussion(pr));
    const hasConflicts = unwrap(await pullRequestConflicts(host, process.cwd(), pr));
    return { ok: true, value: { ...viewed, hasConflicts, discussion } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const prCommand = () => {
  const pr = new Command("pr").description(
    "Work with a pull request on the project's git host (the config's gitHost: github or bitbucket)",
  );
  pr.command("find")
    .description("Print the open pull request whose head is BRANCH as JSON, or null")
    .requiredOption("--head <branch>", "the pull request's head branch")
    .action((opts) => withHost((host) => host.find(opts.head)));
  pr.command("open")
    .description("Open a pull request, or update the head branch's open one; print { action, pr }")
    .requiredOption("--head <branch>", "the branch to merge")
    .requiredOption("--base <branch>", "the branch it merges into")
    .requiredOption("--title <title>", "the title")
    .requiredOption("--body <text>", "the description; - reads stdin")
    .option("--draft", "open it as a draft")
    .action(async (opts) => {
      const body = await readValue(opts.body);
      const request = { branch: opts.head, base: opts.base, title: opts.title, body };
      await withHost((host) => host.open({ ...request, draft: opts.draft === true }));
    });
  pr.command("edit")
    .description("Change a pull request's title or description; print it as JSON")
    .argument("<pr>", PR_HELP)
    .option("--title <title>", "the new title")
    .option("--body <text>", "the new description; - reads stdin")
    .action(async (number, opts) => {
      if (opts.title === undefined && opts.body === undefined) {
        return fail("pr edit needs --title, --body or both");
      }
      const body = opts.body === undefined ? undefined : await readValue(opts.body);
      await withHost((host) => host.edit(number, { title: opts.title, body }));
    });
  pr.command("view")
    .description(
      "Print a pull request as JSON; with --discussion, also hasConflicts and its discussion",
    )
    .argument("<pr>", PR_HELP)
    .option("--discussion", "add hasConflicts, and every thread, comment and review")
    .action((number, opts) =>
      withHost((host) =>
        opts.discussion === true ? viewDiscussion(host, number) : host.view(number),
      ),
    );
  pr.command("checkout")
    .description(
      "Switch this checkout to a pull request's branch, tracking origin's; print the pull request",
    )
    .argument("<pr>", PR_HELP)
    .action((number) => withHost((host) => checkoutPullRequest(host, process.cwd(), number)));
  pr.command("diff")
    .description("Print a pull request's diff against its merge base")
    .argument("<pr>", PR_HELP)
    .action(async (number) => {
      const host = await openGitHost(process.cwd());
      if (!host.ok) return fail(host.error);
      const diff = await diffPullRequest(host.value, process.cwd(), number);
      if (!diff.ok) return fail(diff.error);
      process.stdout.write(diff.value);
    });
  pr.command("check")
    .description(
      "Print one check of a pull request: its state, its state on the base branch, and the failed job's log",
    )
    .argument("<pr>", PR_HELP)
    .argument("<name>", "the check's name, as the run's list gives it")
    .action((number, name) => withHost((host) => host.readCheck(number, name)));
  pr.command("comment")
    .description("Post a comment marked as yok's on a pull request; print { url }")
    .argument("<pr>", PR_HELP)
    .requiredOption("--body <text>", "the comment; - reads stdin")
    .option("--reply-to <url>", "a review-thread comment's link: the reply goes inside that thread")
    .option("--answer <id>", "the id of the comment or review it answers; yok finds the place")
    .action(async (number, opts) => {
      if (opts.answer !== undefined && opts.replyTo !== undefined) {
        return fail("pr comment takes --answer or --reply-to, not both");
      }
      const body = await readValue(opts.body);
      if (body.trim() === "") return fail("pr comment needs a non-empty --body");
      await withHost(async (host) => {
        const posted = await (opts.answer === undefined
          ? host.comment(number, body, opts.replyTo)
          : answerComment(host, number, opts.answer, body));
        return posted.ok ? { ok: true, value: { url: posted.value } } : posted;
      });
    });
  return pr;
};

const getCommand = () =>
  new Command("get")
    .description(
      "Print one value of the run's state as JSON, by dotted path such as workspace.path; with no key, the whole state",
    )
    .argument("[key]", "dotted path into the run's state")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (key, opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      const state = await readState(run.value, storage());
      if (state === null) return fail(`run ${run.value.name} has no state; run orchestrate init`);
      printResult(key === undefined ? { ok: true, value: state } : readStateKey(state, key));
    });

const sessionsCommand = () =>
  new Command("sessions")
    .description(
      "Print the agent sessions linked to the run, first linked first, as a JSON list of { agent, sessionId }; a chat that answered questions after the run also has mode chat",
    )
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      printJson(await readRunSessions(run.value, storage()));
    });

const eventsCommand = () =>
  new Command("events")
    .description("Print the run's events, oldest first, as one JSON list")
    .option("--run <name>", RUN_HELP)
    .option("--run-id <id>", RUN_ID_HELP)
    .action(async (opts) => {
      const run = await requireRun(runInputFromFlags(opts));
      if (!run.ok) return fail(run.error);
      printJson(await readRunEvents(run.value, storage()));
    });

const exitWith = (work: Promise<number>): Promise<never> =>
  work.then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );

// The sdk starts these to call one subscriber in a process of its own; skills never run them.
const runSubscriberCommand = () => {
  const runSubscriber = new Command("run-subscriber").description(
    "Call one subscriber (started by the sdk)",
  );
  runSubscriber
    .command("call")
    .description(
      "Call the module subscriber given as { subscriber, input } on stdin; print its output",
    )
    .action(() => exitWith(callMode()));
  runSubscriber
    .command("run")
    .description("Run one non-blocking subscriber for one stored event, and record the call")
    .argument("<cwd>")
    .argument("<name>")
    .argument("<runId>")
    .argument("<eventId>")
    .argument("<subscriber>")
    .action((cwd, name, runId, eventId, subscriber) =>
      exitWith(runMode(storage(), { cwd, name, id: runId, eventId, subscriber })),
    );
  return runSubscriber;
};

const workflowsCommand = () =>
  new Command("workflows")
    .description(
      "List the workflows yok ships and the project's own, each with its name, description, the argument yok run takes, its file, step count and required inputs, as JSON",
    )
    .action(async () => {
      const project = await findProjectWorkflows(process.cwd());
      if (!project.ok) return fail(project.error);
      const { workflows, warnings } = await listWorkflows(process.cwd());
      for (const warning of warnings) console.error(warning);
      printJson(workflows);
    });

export const orchestrateCommand = () =>
  new Command("orchestrate")
    .description("Actions a skill takes on a yok run; each one calls core directly")
    // passThroughOptions on a subcommand throws unless every parent parses options positionally.
    .enablePositionalOptions()
    .hook("preAction", () => stopRunningOnSignal())
    .addCommand(initCommand())
    .addCommand(linkSessionCommand())
    .addCommand(emitCommand())
    .addCommand(nextCommand())
    .addCommand(resumeCommand())
    .addCommand(skipCommand())
    .addCommand(retryCommand())
    .addCommand(execCommand())
    .addCommand(checkCommand())
    .addCommand(doneCommand())
    .addCommand(awaitApprovalCommand())
    .addCommand(approveCommand())
    .addCommand(allowQuestionCommand())
    .addCommand(startRunCommand())
    .addCommand(progressCommand())
    .addCommand(artifactCommand())
    .addCommand(nodeCommand())
    .addCommand(skillCommand())
    .addCommand(scriptCommand())
    .addCommand(hookCommand())
    .addCommand(statuslineCommand())
    .addCommand(contextCommand())
    .addCommand(modelCommand())
    .addCommand(autoResumeCommand())
    .addCommand(commentsCommand())
    .addCommand(historyCommand())
    .addCommand(prCommand())
    .addCommand(getCommand())
    .addCommand(sessionsCommand())
    .addCommand(eventsCommand())
    .addCommand(workflowsCommand())
    .addCommand(runSubscriberCommand(), { hidden: true });

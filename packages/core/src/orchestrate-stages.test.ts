import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ArtifactRef,
  type EmitInput,
  type IStorage,
  type Result,
  runDirOf,
  type SavedPolicies,
  type State,
  type WorkflowRun,
} from "@yok/sdk";
import { appendRunEvent, commentRepliedEvent, withStorage } from "@yok/sdk/internal";
import { validateTicketDir } from "../../../skills/ticket-fetcher/scripts/ticket.ts";
import { unwrap } from "./agents/common.ts";
import { agentAdapters } from "./agents/index.ts";
import { replyToComment } from "./orchestrate.ts";
import {
  checkStep,
  type DoneError,
  execStep,
  finishStep,
  getNodeFacts,
  interruptOpenSteps,
  nextStep,
  registerArtifact,
  retryFailedSteps,
} from "./runs.ts";
import {
  endRuns,
  eventsOf,
  initializedRun,
  onlyStep,
  openHome,
  STAGES_WORKFLOW,
  type StartedRun,
  stageSkills,
  startRun,
  tempDir,
  tempRepo,
  useEnv,
  waitFor,
  withContext,
} from "./test-orchestrate.ts";
import { DEMO_STAGES, writeStages } from "./workflow/test-stages.ts";

afterEach(endRuns);

const PLAN: ArtifactRef = { type: "plan", path: "artifacts/plan.md" };
const COMPLETED = { ok: true, value: { status: "completed" } };

const handOut = async ({ storage, run }: StartedRun) =>
  unwrap(await nextStep(storage, run, agentAdapters));

const handOutStep = async (started: StartedRun) => onlyStep(await handOut(started));

const done = (
  { storage, run }: StartedRun,
  nodeRunId: string,
  output: string,
  artifacts: readonly ArtifactRef[] = [],
) => finishStep(storage, run, nodeRunId, { output, summary: "Did the work." }, artifacts);

const refusal = <T>(result: Result<T, DoneError>): DoneError => {
  if (result.ok) throw new Error("done was accepted");
  return result.error;
};

const readRunState = async ({ storage, run }: StartedRun): Promise<State> => {
  const state = await storage.runs.readState(run.id);
  if (state === null) throw new Error(`run ${run.id} has no state`);
  return state;
};

describe("SC26: stage verifiers", () => {
  // A run whose producer finished with its plan, and whose consumer, `use`, is handed out.
  const verifiedRun = async (verifiers: string | undefined, workflow = STAGES_WORKFLOW) => {
    const skills = tempDir();
    writeStages(skills, {
      producer: { produces: DEMO_STAGES.producer.produces },
      consumer: { consumes: DEMO_STAGES.consumer.consumes, ...(verifiers ? { verifiers } : {}) },
    });
    const started = await startRun(workflow);
    useEnv(started.home, { YOK_SKILLS_DIR: skills });
    const artifactsDir = join(runDirOf(started.repo, "feat-x"), "artifacts");
    const make = await handOutStep(started);
    writeFileSync(join(artifactsDir, "plan.md"), "plan\n");
    expect(await done(started, make.nodeRunId, "{}", [PLAN])).toMatchObject(COMPLETED);
    const use = await handOutStep(started);
    return { ...started, use, artifactsDir };
  };

  const fn = (id: string, functionName: string, extra = "") =>
    `{ id: ${id}, module: ../verifiers.ts, functionName: ${functionName}${extra} }`;

  test("SC31: a function verifier receives its input, args and context", async () => {
    const file = join(tempDir(), "seen.json");
    const args = `, args: { file: ${JSON.stringify(file)} }`;
    const workflow = STAGES_WORKFLOW.replace("input: {}", "input: { source: review, round: 2 }");
    const started = await verifiedRun(`[${fn("rec", "record", args)}]`, workflow);
    const { repo, use } = started;
    const pr = { type: "pull-request", name: "api", url: "https://github.com/o/r/pull/1" };

    const finished = await done(started, use.nodeRunId, '{"ok":true}', [PLAN, pr]);

    expect(finished).toMatchObject(COMPLETED);
    const seen = JSON.parse(readFileSync(file, "utf8"));
    expect(seen.input).toEqual({
      run: "feat-x",
      nodeRunId: use.nodeRunId,
      output: { ok: true },
      artifacts: [{ type: "plan", path: join(runDirOf(repo, "feat-x"), "artifacts/plan.md") }, pr],
      args: { file },
      nodeInput: { source: "review", round: 2 },
    });
    expect(seen.cwd).toBe(repo);
    expect(seen.attempt).toBe(1);
  });

  test("SC31: the third rejected done fails the node for good, whatever the rejections were, however long", async () => {
    const file = join(tempDir(), "seen.json");
    const record = fn("rec", "record", `, args: { file: ${JSON.stringify(file)} }`);
    const started = await verifiedRun(`[${fn("lint", "failLong")}, ${record}]`);
    const { storage, run, use } = started;
    const finish = () => done(started, use.nodeRunId, '{"ok":true}');

    const schemaRefusal = await done(started, use.nodeRunId, "[]");
    expect(refusal(schemaRefusal).retryable).toBe(true);
    expect((await getNodeFacts(storage, run, use.nodeRunId)).attempt).toBe(2);

    const second = refusal(await finish());
    expect(JSON.stringify(second).length).toBeGreaterThan(500);
    expect(second.retryable).toBe(true);
    const seen = JSON.parse(readFileSync(file, "utf8"));
    expect(seen.attempt).toBe(2);

    expect(refusal(await finish())).toMatchObject({
      kind: "verify-exhausted",
      retryable: false,
      nodeRunId: use.nodeRunId,
      issues: [{ kind: "verifier", verifier: "lint" }],
    });
    expect((await readRunState(started)).nodeRuns.use?.status).toBe("failed");
    expect(refusal(await finish())).toMatchObject({ kind: "not-running", retryable: false });
    expect(await handOut(started)).toEqual({ kind: "finished", status: "failed" });
  });

  test("check names every fault and leaves done its tries", async () => {
    const started = await verifiedRun(`[${fn("lint", "failLong")}]`);
    const { storage, run, use } = started;
    for (const _ of [1, 2, 3]) {
      const outcome = { output: "[]", summary: "Did the work." };
      const checked = await checkStep(storage, run, use.nodeRunId, outcome, []);
      expect(checked).toMatchObject({
        ok: true,
        value: {
          ok: false,
          issues: [{ kind: "output-schema" }, { kind: "verifier", verifier: "lint" }],
        },
      });
    }
    expect(refusal(await done(started, use.nodeRunId, '{"ok":true}')).retryable).toBe(true);
  });

  test("node show gives the node run's facts", async () => {
    const { repo, storage, run, use, artifactsDir } = await verifiedRun(undefined);

    expect(await getNodeFacts(storage, run, use.nodeRunId)).toEqual({
      nodeRunId: use.nodeRunId,
      nodeId: "use",
      stage: "consumer",
      input: {},
      attempt: 1,
      consumed: { plan: join(artifactsDir, "plan.md") },
      runDir: runDirOf(repo, "feat-x"),
      artifactsDir,
    });
    await expect(getNodeFacts(storage, run, "nr-nope")).rejects.toThrow("nr-nope");
  });
});

describe("SC26: orchestrate next and done with stages", () => {
  const stageRun = async (
    produces?: string,
    config?: object,
    files: Readonly<Record<string, string>> = {},
  ) => {
    const skills = stageSkills(produces);
    const started = await startRun(STAGES_WORKFLOW, config, {}, { files });
    useEnv(started.home, { YOK_SKILLS_DIR: skills });
    return { ...started, skills };
  };

  test("SC9: IW17, SC23 — next replies with the stage's skill path, the project's extension path, its input, a done command and mode inline only", async () => {
    const started = await stageRun(
      undefined,
      { extensions: { producer: { skill: "docs/producer-ext.md" } } },
      { "docs/producer-ext.md": "use short names\n" },
    );
    const { repo, skills } = started;

    const reply = await handOutStep(started);

    expect(reply).toEqual({
      kind: "stage",
      nodeRunId: expect.stringMatching(/^nr-[0-9a-f]{16}$/),
      nodeId: "make",
      mode: "inline",
      stage: "producer",
      skill: join(skills, "producer/SKILL.md"),
      extension: join(repo, "docs/producer-ext.md"),
      input: { request: "hi" },
      variables: {},
      policies: { interaction: true, learning: true, questionTimeout: 0 },
      done: `yok orchestrate done ${reply.nodeRunId} --run feat-x`,
    });
  });

  const listRows = async (storage: IStorage) =>
    (await storage.artifacts.list("r-1")).map((row) => [
      row.type,
      row.title,
      row.path,
      row.internal,
      row.status,
    ]);

  test("a stage's plan.md is a draft from its start, stays one row when the agent registers it too, and is final once done takes it", async () => {
    const started = await stageRun("[{ artifact: plan, path: plan.md }]");
    const { repo, storage, run } = started;
    const { nodeRunId } = await handOutStep(started);
    const draft = ["plan", null, "artifacts/plan.md", false, "draft"];
    expect(await listRows(storage)).toEqual([draft]);

    const before = await storage.runs.readEvents(run.id);
    const again = await registerArtifact(storage, run, nodeRunId, { ...PLAN, internal: true });
    expect(again.ok).toBe(true);
    expect(await listRows(storage)).toEqual([draft]);
    expect(await storage.runs.readEvents(run.id)).toEqual(before);

    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"), "# d");
    const gone = { type: "plan", path: "artifacts/gone.md" };
    expect((await done(started, nodeRunId, "{}", [gone])).ok).toBe(false);
    expect(await listRows(storage)).toEqual([draft]);
    expect(await done(started, nodeRunId, "{}", [PLAN])).toMatchObject(COMPLETED);
    expect(await listRows(storage)).toEqual([["plan", null, "artifacts/plan.md", false, "final"]]);
  });

  test("artifact add registers a file and a group that are not there yet, each once, and a stage that then fails leaves them drafts", async () => {
    const started = await stageRun();
    const { storage, run } = started;
    const { nodeRunId } = await handOutStep(started);
    const file = { type: "review", path: "artifacts/rounds/review-1.md", internal: true } as const;
    const group = { type: "shots", path: "artifacts/shots/*", title: "Shots" };

    const added = await registerArtifact(storage, run, nodeRunId, file);
    expect(added).toEqual({ ok: true, value: { nodeRunId, artifact: file } });
    for (const artifact of [group, file, group]) {
      expect((await registerArtifact(storage, run, nodeRunId, artifact)).ok).toBe(true);
    }
    const rows = [
      ["review", null, "artifacts/rounds/review-1.md", true, "draft"],
      ["shots", "Shots", "artifacts/shots/*", false, "draft"],
    ];
    expect(await listRows(storage)).toEqual(rows);
    const registered = (await storage.runs.readEvents(run.id)).filter(
      ({ type }) => type === "artifact.registered",
    );
    expect(registered.map((event) => event.nodeRunId)).toEqual([nodeRunId, nodeRunId]);

    await finishStep(storage, run, nodeRunId, { error: "no access" }, []);
    expect((await readRunState(started)).nodeRuns.make?.status).toBe("failed");
    expect(await listRows(storage)).toEqual(rows);
  });

  test("artifact add refuses a running node that is not an agent step, and stores nothing", async () => {
    const started = await startRun(`name: w
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
`);
    const { storage, run } = started;
    const { nodeRunId } = await handOutStep(started);
    const before = await storage.runs.readEvents(run.id);

    const design = { type: "design", path: "artifacts/design.md" };
    const refused = await registerArtifact(storage, run, nodeRunId, design);

    expect(refused).toEqual({
      ok: false,
      error: expect.stringContaining("only an agent node registers artifacts"),
    });
    expect(await storage.runs.readEvents(run.id)).toEqual(before);
  });

  test("SC508: init copies the saved policies into state.json, and the stage and agent replies carry interaction false", async () => {
    const POLICED = `name: policed
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: make, type: agent, stage: plain, input: {} }
  - { id: plan, type: agent, prompt: plan it, input: {} }
`;
    const policies: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "workflow" },
    };
    const started = await startRun(POLICED, undefined, { policies });
    expect((await readRunState(started)).policies).toEqual(policies);

    const make = await handOutStep(started);
    expect(make).toMatchObject({ kind: "stage", policies: { interaction: false } });

    expect(await done(started, make.nodeRunId, "{}")).toMatchObject(COMPLETED);
    const plan = await handOutStep(started);
    expect(plan).toMatchObject({ kind: "agent", policies: { interaction: false } });

    const unsaved = await startRun(POLICED);
    expect(await handOutStep(unsaved)).toMatchObject({ policies: { interaction: true } });
  });

  test("next hands a stage its summary hint, and done records the summary in state", async () => {
    const started = await startRun(`name: hinted
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: edit, type: agent, stage: summarized, input: {} }
  - { id: check, type: agent, stage: plain, notify: false, input: {} }
`);
    const { storage, run } = started;
    const edit = await handOutStep(started);
    expect(edit).toMatchObject({ nodeId: "edit", summaryHint: "Say how many files changed." });

    const outcome = { output: "{}", summary: "Changed three files." };
    expect(await finishStep(storage, run, edit.nodeRunId, outcome, [])).toMatchObject(COMPLETED);
    const check = await handOutStep(started);
    expect(check).not.toHaveProperty("summaryHint");

    const nodes = (await readRunState(started)).nodeRuns;
    expect(nodes.edit).toMatchObject({ notify: true, summary: "Changed three files." });
    expect(nodes.check).toMatchObject({ notify: false });
  });

  test("IW18 — done records a stage's output and artifacts, and refuses an artifact file that does not exist", async () => {
    const started = await stageRun();
    const { repo, storage, run } = started;
    const reply = await handOutStep(started);
    expect(reply).toMatchObject({ kind: "stage", nodeId: "make", extension: null });
    const finish = (artifacts: readonly ArtifactRef[]) =>
      done(started, reply.nodeRunId, '{"ok":true}', artifacts);

    expect(refusal(await finish([]))).toMatchObject({
      kind: "validation",
      retryable: true,
      nodeRunId: reply.nodeRunId,
      issues: [{ kind: "required-artifact", name: "plan" }],
    });
    expect((await readRunState(started)).nodeRuns.make?.status).toBe("running");

    const missing = refusal(await finish([PLAN]));
    expect(JSON.stringify(missing)).toContain(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"));
    expect((await storage.runs.readEvents(run.id)).map((event) => event.type)).toEqual([
      "workflow.started",
      "workflow.node.started",
      "orchestrate.next",
      "orchestrate.done",
      "orchestrate.done",
    ]);

    mkdirSync(join(runDirOf(repo, "feat-x"), "artifacts"), { recursive: true });
    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"), "plan\n");
    expect(await finish([PLAN])).toMatchObject({
      ok: true,
      value: { nodeId: "make", status: "completed" },
    });
    expect((await readRunState(started)).nodeRuns.make).toMatchObject({
      nodeRunId: reply.nodeRunId,
      output: { ok: true },
      artifacts: [{ type: "plan", path: "artifacts/plan.md" }],
    });
  });

  test("SC10: yok orchestrate next hands out a subagent prompt node with its mode", async () => {
    const started = await startRun(`name: delegated
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: ask, type: agent, prompt: check it, mode: subagent, input: {} }
`);

    expect(await handOutStep(started)).toMatchObject({
      kind: "agent",
      mode: "subagent",
      prompt: "check it",
      input: {},
    });
  });

  const ALLOWED_TO_FAIL = `name: allowed
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: make, type: agent, stage: plain, allowFailure: true, input: {} }
  - { id: after, type: agent, prompt: go on, input: {} }
`;
  // Starts ALLOWED_TO_FAIL with OVERRIDES on its registry entry, and fails `make` with QUESTION.
  const failMake = async (overrides: Partial<WorkflowRun>) => {
    const started = await startRun(ALLOWED_TO_FAIL, undefined, overrides);
    const make = await handOutStep(started);
    const question = "Which region? Only a person knows.";
    await finishStep(started.storage, started.run, make.nodeRunId, { error: question }, []);
    return { started, question };
  };

  test("SC516: with interaction off, done --error fails an allowFailure stage as needs-input and next ends the run failed", async () => {
    const policies: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    };
    const { started, question } = await failMake({ policies });

    expect((await readRunState(started)).nodeRuns.make?.output).toEqual({
      kind: "needs-input",
      message: question,
    });
    expect(await handOut(started)).toEqual({ kind: "finished", status: "failed" });
    expect((await readRunState(started)).nodeRuns.after).toBeUndefined();
  });

  test("SC517: with no saved policies, done --error fails an allowFailure stage as exception and next starts the following node", async () => {
    const { started, question } = await failMake({});

    expect((await readRunState(started)).nodeRuns.make?.output).toEqual({
      kind: "exception",
      message: question,
    });
    expect(await handOutStep(started)).toMatchObject({ kind: "agent", nodeId: "after" });
  });
});

describe("SC26: the task workflow's ticket-fetcher stage", () => {
  const TASK = readFileSync(
    join(import.meta.dir, "..", "..", "..", "workflows", "task.yaml"),
    "utf8",
  );
  const TICKET = {
    schemaVersion: 1,
    provider: "linear",
    id: "id-1",
    key: "ENG-1",
    url: "https://linear.app/x/issue/ENG-1",
    title: "Add export",
    body: "Export to CSV",
    properties: {},
    comments: [],
    references: [],
    assets: [],
    complete: true,
    fetchedAt: "2026-09-30T12:00:00Z",
  };

  test("a ticket bundle registers as an artifact and its task text reaches create-workspace", async () => {
    // Registered with no tiers, so its stages need no model switch; they are the yok's own skills.
    const started = await startRun(
      TASK,
      {},
      { inputs: { prompt: "work on ENG-1" } },
      { env: { YOK_SKILLS_DIR: undefined } },
    );
    const dir = join(runDirOf(started.repo, "feat-x"), "artifacts", "ticket");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.json"), JSON.stringify(TICKET));
    expect(await validateTicketDir(dir)).toMatchObject({ ok: true });
    const task = "Add export\n\nExport to CSV";
    const output = {
      task,
      ticket: {
        provider: "linear",
        key: "ENG-1",
        url: TICKET.url,
        path: "artifacts/ticket/ticket.json",
        complete: true,
      },
    };

    const fetcher = await handOutStep(started);
    const fetched = await done(started, fetcher.nodeRunId, JSON.stringify(output), [
      { type: "ticket", path: "artifacts/ticket/ticket.json" },
    ]);
    const workspace = await handOutStep(started);

    expect(fetcher).toMatchObject({
      nodeId: "ticket-fetcher",
      input: expect.anything(),
      variables: { provider: "auto" },
    });
    expect(fetched).toMatchObject(COMPLETED);
    expect(workspace).toMatchObject({ nodeId: "create-workspace", input: { request: task } });
  });
});

describe("the shipped create-skill workflow", () => {
  const CREATE_SKILL = readFileSync(
    join(import.meta.dir, "..", "..", "..", "workflows", "create-skill.yaml"),
    "utf8",
  );

  // Drives a run to its end with a clean audit; returns the input each stage was given, in order.
  const stagesOf = async (inputs: Readonly<Record<string, string>>) => {
    const started = await startRun(
      CREATE_SKILL,
      {},
      { inputs },
      { env: { YOK_SKILLS_DIR: undefined } },
    );
    const report = "artifacts/skill-audit/round-1.md";
    const runDir = runDirOf(started.repo, "feat-x");
    mkdirSync(join(runDir, "artifacts", "skill-audit"), { recursive: true });
    writeFileSync(join(runDir, report), "# clean");
    const outputs: Readonly<Record<string, unknown>> = {
      "create-workspace": WORKSPACE,
      "skill-author": { name: "notes", path: "/work/feat-x/.claude/skills/notes" },
      "skill-audit": { clean: true, report, findings: [] },
    };
    const seen: [string, unknown][] = [];
    for (;;) {
      const reply = await handOut(started);
      if (reply.kind !== "steps") return { seen, reply };
      const step = onlyStep(reply);
      seen.push([step.nodeId, "input" in step ? step.input : undefined]);
      const output = JSON.stringify(outputs[step.nodeId] ?? "Done.");
      const artifacts =
        step.nodeId === "skill-audit" ? [{ type: "skill-audit", path: report }] : [];
      expect((await done(started, step.nodeRunId, output, artifacts)).ok).toBe(true);
    }
  };
  const WORKSPACE = {
    layout: "mono",
    branch: "feat-x",
    workspaceDir: "/work/feat-x",
    repos: [{ name: "app", worktreeDir: "/work/feat-x" }],
  };
  const prompt = "Write a skill that takes notes";

  test("a project skill is written in the run's own worktree, audited, committed and opened as a pull request", async () => {
    const { seen, reply } = await stagesOf({ prompt });

    expect(seen).toEqual([
      ["create-workspace", { request: prompt }],
      ["skill-author", expect.objectContaining({ prompt, workspace: WORKSPACE, scope: "project" })],
      ["skill-audit", expect.objectContaining({ path: "/work/feat-x/.claude/skills/notes" })],
      ["commit", { workspace: WORKSPACE }],
      ["pr", { workspace: WORKSPACE, task: prompt }],
    ]);
    expect(reply).toMatchObject({ status: "completed" });
  }, 30_000);

  test("a skill for the home folder is written and audited with no worktree, commit or pull request", async () => {
    const { seen, reply } = await stagesOf({ prompt, scope: "user" });

    expect(seen.map(([id]) => id)).toEqual(["skill-author", "skill-audit"]);
    expect(seen[0]?.[1]).toMatchObject({ workspace: null, scope: "user" });
    expect(reply).toMatchObject({ status: "completed" });
  }, 30_000);
});

describe("the run's agent replies to a question on a change that was saved", () => {
  const STILL = "Only cart.ts.\n\nThe change is still on the list.";
  test.each([
    ["answers it: the change stays saved", "answered", "open", "requested", STILL],
    [
      "answers it on a thread resolved meanwhile: the reply does not call it listed",
      "answered",
      "resolved",
      "requested",
      "Only cart.ts.",
    ],
    ["made the change: it is saved no more", "changed", "open", "changed", "Only cart.ts."],
    ["declines the change: it is saved no more", "declined", "open", "declined", "Only cart.ts."],
    [
      "answers, on a change it was sent: it was not saved",
      "answered",
      "sent",
      "answered",
      "Only cart.ts.",
    ],
  ] as const)("%s", async (_name, status, thread, stored, text) => {
    const repo = tempRepo();
    const home = tempDir();
    await initializedRun(home, repo);
    await withStorage(home, async (storage) => {
      const draft = {
        artifactId: null,
        audience: "agent",
        kind: "global",
        text: "Rename",
      } as const;
      await storage.comments.add("r-1", [draft], { runState: "running" });
      const saved = await storage.comments.reply("r-1", "c1", { status: "requested", text: "Ok." });
      if (!saved.ok) throw new Error(saved.error);
      const run = { id: "r-1", cwd: repo, name: "feat-x" };
      const log = async (event: EmitInput) => {
        const logged = await appendRunEvent(storage, run, event);
        if (!logged.ok) throw new Error(logged.error);
      };
      await log(commentRepliedEvent("viewer", saved.value, []));
      const items = [{ type: "request", id: "request c1 0", comment: "c1", body: "Rename" }];
      const fired = { state: "open", prs: [], items };
      const node = { nodeId: "pr-update", nodeRunId: "nr-wait" };
      if (thread === "sent")
        await log({ type: "workflow.trigger.fired", source: "test", ...node, payload: fired });
      await storage.comments.addUserReply("r-1", "c1", "Which files?", { runState: "running" });
      if (thread === "resolved") await storage.comments.setResolved("r-1", "c1", true);
    });

    const storage = openHome(home);

    const reply = await replyToComment(
      storage,
      { id: "r-1", cwd: repo, name: "feat-x" },
      { id: "c1", status, text: "Only cart.ts." },
    );

    expect(reply.ok).toBe(true);
    const [comment] = await storage.comments.list("r-1");
    expect([comment?.status, comment?.thread.at(-1)?.text]).toEqual([stored, text]);
    const last = (await eventsOf(home)).findLast((e) => e.type === "artifact.comment.replied");
    expect(last?.payload).toMatchObject({ status: stored, text });
  });
});

describe("SC26: orchestrate resume", () => {
  const nodeEventTypes = async ({ storage, run }: StartedRun) =>
    (await storage.runs.readEvents(run.id))
      .map((event) => event.type)
      .filter((type) => type.startsWith("workflow.node."));

  test("SC311: resume interrupts the open stage, records it as an event, and next hands the stage out again under a new id", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const { storage, run } = started;
    const first = await handOutStep(started);

    const resumed = await interruptOpenSteps(storage, run);
    expect(resumed).toEqual({
      ok: true,
      value: { interrupted: [{ nodeRunId: first.nodeRunId, nodeId: "make" }] },
    });
    const interrupted = (await storage.runs.readEvents(run.id)).filter(
      (event) => event.type === "workflow.node.interrupted",
    );
    expect(interrupted).toEqual([
      expect.objectContaining({ nodeId: "make", nodeRunId: first.nodeRunId }),
    ]);
    expect((await readRunState(started)).nodeRuns.make?.status).toBe("interrupted");

    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "stage", nodeId: "make" });
    expect(again.nodeRunId).not.toBe(first.nodeRunId);
  });

  test("SC312: resume with no step open gives an empty list and records no node event", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const before = await nodeEventTypes(started);

    const resumed = await interruptOpenSteps(started.storage, started.run);

    expect(resumed).toEqual({ ok: true, value: { interrupted: [] } });
    expect(await nodeEventTypes(started)).toEqual(before);
  });

  test("SC313: resume leaves an open context step running, since its helper finishes it", async () => {
    const started = await startRun(withContext("action: new"));
    const first = await handOutStep(started);
    expect(await done(started, first.nodeRunId, "ok")).toMatchObject(COMPLETED);
    const context = await handOut(started);
    if (context.kind !== "context") throw new Error(`next handed out ${context.kind}`);
    expect(context.nodeId).toBe("fresh");

    const resumed = await interruptOpenSteps(started.storage, started.run);

    expect(resumed).toEqual({ ok: true, value: { interrupted: [] } });
    expect((await readRunState(started)).nodeRuns.fresh).toMatchObject({
      nodeRunId: context.nodeRunId,
      status: "running",
    });
  });

  test("SC315: a late exec result for an interrupted run is refused and leaves the newer run open", async () => {
    const started = await startRun(`name: slow
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: a, type: exec, runtime: sh, script: "touch started; until [ -f go ]; do sleep 0.05; done", input: {} }
`);
    const { repo, storage, run } = started;
    const first = await handOutStep(started);
    const late = execStep(storage, run, first.nodeRunId);
    await waitFor(() => existsSync(join(repo, "started")));
    await interruptOpenSteps(storage, run);
    const again = await handOutStep(started);
    writeFileSync(join(repo, "go"), "");

    expect(await late).toEqual({ ok: false, error: expect.stringMatching(/./) });
    expect((await readRunState(started)).nodeRuns.a).toMatchObject({
      nodeRunId: again.nodeRunId,
      status: "running",
    });
  });

  test("SC318: resume interrupts a step inside a loop in place, and next hands it out again in the same pass", async () => {
    const started = await startRun(`name: looped
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: fix
    type: loop
    until: "{{ iteration.index >= 2 }}"
    maxIterations: 2
    input: {}
    nodes:
      - { id: test, type: exec, runtime: sh, script: cat, input: "pass {{ iteration.index }}" }
`);
    const { storage, run } = started;
    const first = await handOutStep(started);
    expect(await execStep(storage, run, first.nodeRunId)).toMatchObject(COMPLETED);
    const second = await handOutStep(started);

    expect(await interruptOpenSteps(storage, run)).toEqual({
      ok: true,
      value: { interrupted: [{ nodeRunId: second.nodeRunId, nodeId: "test" }] },
    });
    const nodes = (await readRunState(started)).nodeRuns;
    expect(Object.keys(nodes)).toEqual(["fix"]);
    expect(nodes.fix).toMatchObject({ status: "running", iteration: 2 });
    expect(nodes.fix?.nodes?.test).toMatchObject({
      nodeRunId: second.nodeRunId,
      status: "interrupted",
    });

    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "exec", nodeId: "test" });
    expect(again.nodeRunId).not.toBe(second.nodeRunId);
    expect((await readRunState(started)).nodeRuns.fix?.nodes?.test).toMatchObject({
      nodeRunId: again.nodeRunId,
      status: "running",
      input: "pass 2",
    });
  });
});

describe("SC26: orchestrate retry", () => {
  const workflowEventTypes = async ({ storage, run }: StartedRun) =>
    (await storage.runs.readEvents(run.id))
      .map((event) => event.type)
      .filter((type) => type.startsWith("workflow."));

  // Hands out each step with next and runs it with exec until next reports the run finished.
  const driveToEnd = async (started: StartedRun) => {
    const steps: ReturnType<typeof onlyStep>[] = [];
    for (;;) {
      const reply = await handOut(started);
      if (reply.kind === "finished") return steps;
      const step = onlyStep(reply);
      steps.push(step);
      await execStep(started.storage, started.run, step.nodeRunId);
    }
  };

  test("SC6: retry reopens the exec that failed the run, next hands it out under a new id, and the node before it stays completed", async () => {
    const started = await startRun(`name: three
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }
  - { id: three, type: exec, runtime: sh, script: "true", input: {} }
`);
    const [one, two] = await driveToEnd(started);
    if (one === undefined || two === undefined) throw new Error("the run ended before two");
    expect((await readRunState(started)).status).toBe("failed");

    const retried = await retryFailedSteps(started.storage, started.run, false);
    expect(retried).toEqual({
      ok: true,
      value: { retried: [{ nodeRunId: two.nodeRunId, nodeId: "two" }] },
    });
    expect((await readRunState(started)).status).toBe("running");

    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "exec", nodeId: "two" });
    expect(again.nodeRunId).not.toBe(two.nodeRunId);
    expect((await readRunState(started)).nodeRuns.one).toMatchObject({
      nodeRunId: one.nodeRunId,
      status: "completed",
    });
  });

  test("SC7: a loop pass that failed reruns in the same pass, reading the same iteration.previous", async () => {
    const started = await startRun(`name: looped
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: fix
    type: loop
    until: "{{ iteration.index >= 3 }}"
    maxIterations: 3
    input: {}
    nodes:
      - id: test
        type: exec
        runtime: sh
        script: "cat; [ ! -f broken ]"
        input: { index: "{{ iteration.index }}", previous: "{{ iteration.previous }}" }
`);
    const { repo, storage, run } = started;
    const first = await handOutStep(started);
    expect(await execStep(storage, run, first.nodeRunId)).toMatchObject(COMPLETED);
    writeFileSync(join(repo, "broken"), "");
    const second = await handOutStep(started);
    const failedInput = (await readRunState(started)).nodeRuns.fix?.nodes?.test?.input;
    expect(failedInput).toMatchObject({
      index: 2,
      previous: expect.stringContaining('"index":1'),
    });
    expect(await execStep(storage, run, second.nodeRunId)).toMatchObject({
      ok: true,
      value: { status: "failed" },
    });
    expect(await handOut(started)).toEqual({ kind: "finished", status: "failed" });

    expect((await retryFailedSteps(storage, run, false)).ok).toBe(true);
    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "exec", nodeId: "test" });
    expect(again.nodeRunId).not.toBe(second.nodeRunId);
    const fix = (await readRunState(started)).nodeRuns.fix;
    expect(fix).toMatchObject({ status: "running", iteration: 2 });
    expect(fix?.nodes?.test?.input).toEqual(failedInput);
  });

  test("SC8: retry refuses a run that has not failed and stores no workflow event", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    await handOut(started);
    const before = await workflowEventTypes(started);

    const refused = await retryFailedSteps(started.storage, started.run, false);

    expect(refused).toEqual({
      ok: false,
      error: expect.stringContaining("run feat-x is running; retry brings back only a failed run"),
    });
    expect(await workflowEventTypes(started)).toEqual(before);
  });

  test("SC9: retry refuses a needs-input failure, quoting the question, until --answered says a person dealt with it", async () => {
    const policies: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    };
    const started = await startRun(
      `name: asks
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: ask, type: agent, prompt: pick a database, input: {} }
`,
      undefined,
      { policies },
    );
    const { storage, run } = started;
    const ask = await handOutStep(started);
    await finishStep(storage, run, ask.nodeRunId, { error: "Which database?" }, []);
    expect(await handOut(started)).toMatchObject({ status: "failed" });
    const before = await workflowEventTypes(started);

    const refused = await retryFailedSteps(storage, run, false);
    const reason = refused.ok ? "" : refused.error;
    expect(reason).toContain("Which database?");
    expect(reason).toContain("--answered");
    expect(await workflowEventTypes(started)).toEqual(before);

    expect((await retryFailedSteps(storage, run, true)).ok).toBe(true);
    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "agent", nodeId: "ask" });
    expect(again.nodeRunId).not.toBe(ask.nodeRunId);
  });

  test("SC10: retry refuses a loop that ran out of passes, since nothing inside it failed", async () => {
    const started = await startRun(`name: endless
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: fix
    type: loop
    until: "{{ iteration.index >= 9 }}"
    maxIterations: 2
    input: {}
    nodes:
      - { id: test, type: exec, runtime: sh, script: "true", input: {} }
`);
    await driveToEnd(started);
    expect((await readRunState(started)).status).toBe("failed");
    const before = await workflowEventTypes(started);

    const refused = await retryFailedSteps(started.storage, started.run, false);

    expect(refused).toEqual({
      ok: false,
      error: expect.stringContaining("has no failed step to retry: fix failed on its own"),
    });
    expect(await workflowEventTypes(started)).toEqual(before);
  });

  // prep, then unit and the loop polish side by side; unit passes once the file fixed exists.
  const besideLoop = (until: string) => `name: beside
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: prep, type: exec, runtime: sh, script: "true", input: {} }
  - id: side
    type: parallel
    nodes:
      - { id: unit, type: exec, runtime: sh, script: "[ -f fixed ]", input: {} }
      - id: polish
        type: loop
        until: "${until}"
        maxIterations: 1
        input: {}
        nodes:
          - { id: lint, type: exec, runtime: sh, script: "true", input: {} }
`;

  // Runs prep, then lint, then unit, which fails; with closeLoopFirst a next between lint and
  // unit lets polish end its pass before unit fails.
  const failBesideLoop = async (started: StartedRun, closeLoopFirst: boolean) => {
    const { storage, run } = started;
    const prep = await handOutStep(started);
    await execStep(storage, run, prep.nodeRunId);
    const side = await handOut(started);
    if (side.kind !== "steps") throw new Error(`next handed out ${side.kind}`);
    const exec = async (nodeId: string) => {
      const step = side.steps.find((candidate) => candidate.nodeId === nodeId);
      if (step === undefined) throw new Error(`next handed out no ${nodeId}`);
      await execStep(storage, run, step.nodeRunId);
    };
    await exec("lint");
    if (closeLoopFirst) await handOut(started);
    await exec("unit");
    expect(await handOut(started)).toEqual({ kind: "finished", status: "failed" });
  };

  test("a step that failed beside a loop it stopped is handed out again after retry, and the run completes once the step passes", async () => {
    const started = await startRun(besideLoop("{{ iteration.index >= 1 }}"));
    const { repo, storage, run } = started;
    await failBesideLoop(started, false);
    const side = (await readRunState(started)).nodeRuns.side?.nodes;
    expect(side?.polish?.output).toMatchObject({ kind: "drained" });

    expect((await retryFailedSteps(storage, run, false)).ok).toBe(true);
    writeFileSync(join(repo, "fixed"), "");
    const again = await handOutStep(started);
    expect(again).toMatchObject({ kind: "exec", nodeId: "unit" });
    await execStep(storage, run, again.nodeRunId);
    expect(await handOut(started)).toEqual({ kind: "finished", status: "completed" });
  });

  test("retry refuses a run where a loop beside the failed step ran out of passes on its own, and stores no workflow event", async () => {
    const started = await startRun(besideLoop("{{ false }}"));
    await failBesideLoop(started, true);
    const side = (await readRunState(started)).nodeRuns.side?.nodes;
    expect(side?.polish?.output).toMatchObject({ kind: "exhausted" });
    const before = await workflowEventTypes(started);

    const refused = await retryFailedSteps(started.storage, started.run, false);

    expect(refused).toEqual({
      ok: false,
      error: expect.stringContaining(
        "run feat-x has no failed step to retry: polish failed on its own, so it would fail again",
      ),
    });
    expect(await workflowEventTypes(started)).toEqual(before);
  });

  test("a retry that stopped after reopening two but before resuming the run is finished by a second retry", async () => {
    const started = await startRun(`name: two
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }
`);
    const { storage, run } = started;
    const [, two] = await driveToEnd(started);
    const reopened = await appendRunEvent(storage, run, {
      type: "workflow.node.retried",
      source: "workflow",
      nodeId: "two",
      nodeRunId: two?.nodeRunId,
      payload: { nodeType: "exec", attempts: 1 },
    });
    expect(reopened.ok).toBe(true);
    expect((await readRunState(started)).status).toBe("failed");

    const retried = await retryFailedSteps(storage, run, false);

    expect(retried.ok).toBe(true);
    expect((await workflowEventTypes(started)).slice(-2)).toEqual([
      "workflow.node.retried",
      "workflow.resumed",
    ]);
    expect((await readRunState(started)).status).toBe("running");
    expect(await handOutStep(started)).toMatchObject({ kind: "exec", nodeId: "two" });
  });
});

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type EmitInput, runDirOf, type SavedPolicies, type WorkflowRun } from "@yok/sdk";
import {
  appendRunEvent,
  commentRepliedEvent,
  createState,
  type StoredDraft,
  withStorage,
} from "@yok/sdk/internal";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import { validateTicketDir } from "../../../skills/ticket-fetcher/scripts/ticket.ts";
import {
  eventsOf,
  fileArtifact,
  initializedRun,
  orchestrate,
  orchestrateAsync,
  parseStep,
  STAGE_SKILLS,
  STAGES_WORKFLOW,
  savedRun,
  seedRuns,
  seedState,
  stageSkills,
  startedRun,
  stateIn,
  tempDir,
  tempRepo,
  waitFor,
  withContext,
} from "./test-orchestrate.ts";
import { DEMO_STAGES, writeStages } from "./workflow/test-stages.ts";

describe("SC26: stage verifiers", () => {
  const verifiedRun = async (verifiers: string | undefined, workflow = STAGES_WORKFLOW) => {
    const skills = tempDir();
    writeStages(skills, {
      producer: { produces: DEMO_STAGES.producer.produces },
      consumer: { consumes: DEMO_STAGES.consumer.consumes, ...(verifiers ? { verifiers } : {}) },
    });
    const run = await startedRun(workflow);
    const env = { YOK_SKILLS_DIR: skills };
    const step = (args: readonly string[]) => orchestrate(run.repo, run.home, args, env);
    const artifactsDir = join(runDirOf(run.repo, "feat-x"), "artifacts");
    const finishProducer = () => {
      const make = parseStep(step(["next", "--run", "feat-x"]).stdout);
      writeFileSync(join(artifactsDir, "plan.md"), "plan\n");
      const done = step([
        ...[
          "done",
          make.nodeRunId,
          "--run",
          "feat-x",
          "--summary",
          "Did the work.",
          "--output",
          "{}",
        ],
        ...["--artifact", fileArtifact("plan", "artifacts/plan.md")],
      ]);
      expect(done.code).toBe(0);
      return parseStep(step(["next", "--run", "feat-x"]).stdout);
    };
    const finish = (nodeRunId: string) =>
      step([
        "done",
        nodeRunId,
        "--run",
        "feat-x",
        "--summary",
        "Did the work.",
        "--output",
        '{"ok":true}',
      ]);
    return { ...run, step, finishProducer, finish, artifactsDir };
  };

  const fn = (id: string, functionName: string, extra = "") =>
    `{ id: ${id}, module: ../verifiers.ts, functionName: ${functionName}${extra} }`;

  const refusal = (stderr: string) => JSON.parse(stderr);

  test("SC31: a function verifier receives its input, args and context", async () => {
    const file = join(tempDir(), "seen.json");
    const args = `, args: { file: ${JSON.stringify(file)} }`;
    const workflow = STAGES_WORKFLOW.replace("input: {}", "input: { source: review, round: 2 }");
    const { repo, finishProducer, step } = await verifiedRun(
      `[${fn("rec", "record", args)}]`,
      workflow,
    );
    const use = finishProducer();
    const pr = { type: "pull-request", name: "api", url: "https://github.com/o/r/pull/1" };
    const done = step([
      ...["done", use.nodeRunId, "--run", "feat-x", "--summary", "Did the work."],
      ...["--output", '{"ok":true}', "--artifact", fileArtifact("plan", "artifacts/plan.md")],
      ...["--artifact", JSON.stringify(pr)],
    ]);
    expect(done.code).toBe(0);
    const seen = JSON.parse(readFileSync(file, "utf8"));
    expect(seen.input).toEqual({
      run: "feat-x",
      nodeRunId: use.nodeRunId,
      output: { ok: true },
      artifacts: [
        { type: "plan", name: "plan", path: join(runDirOf(repo, "feat-x"), "artifacts/plan.md") },
        pr,
      ],
      args: { file },
      nodeInput: { source: "review", round: 2 },
    });
    expect(seen.cwd).toBe(repo);
    expect(seen.attempt).toBe(1);
  });

  test("SC31: the third rejected done fails the node for good, whatever the rejections were, however long", async () => {
    const file = join(tempDir(), "seen.json");
    const record = fn("rec", "record", `, args: { file: ${JSON.stringify(file)} }`);
    const { home, finishProducer, finish, step } = await verifiedRun(
      `[${fn("lint", "failLong")}, ${record}]`,
    );
    const use = finishProducer();
    const show = () =>
      JSON.parse(step(["node", "show", "--run", "feat-x", "--node-run", use.nodeRunId]).stdout);
    const schemaRefusal = step([
      "done",
      use.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      "[]",
    ]);
    expect(refusal(schemaRefusal.stderr).retryable).toBe(true);
    expect(show().attempt).toBe(2);

    const second = finish(use.nodeRunId);
    expect(second.stderr.length).toBeGreaterThan(500);
    expect(refusal(second.stderr).retryable).toBe(true);
    const seen = JSON.parse(readFileSync(file, "utf8"));
    expect(seen.attempt).toBe(2);

    const last = finish(use.nodeRunId);
    expect(last.code).toBe(1);
    expect(refusal(last.stderr)).toMatchObject({
      kind: "verify-exhausted",
      retryable: false,
      nodeRunId: use.nodeRunId,
      issues: [{ kind: "verifier", verifier: "lint" }],
    });
    expect((await stateIn(home)).nodeRuns.use?.status).toBe("failed");
    const again = finish(use.nodeRunId);
    expect(refusal(again.stderr)).toMatchObject({ kind: "not-running", retryable: false });
    const next = step(["next", "--run", "feat-x"]);
    expect(parseStep(next.stdout)).toEqual({ kind: "finished", status: "failed" });
  });

  test("check prints every fault as JSON and leaves done its tries", async () => {
    const { finishProducer, finish, step } = await verifiedRun(`[${fn("lint", "failLong")}]`);
    const use = finishProducer();
    const check = (output: string) =>
      step([
        ...["check", use.nodeRunId, "--run", "feat-x", "--summary", "Did the work."],
        ...["--output", output],
      ]);
    for (const _ of [1, 2, 3]) {
      const checked = check("[]");
      expect(checked.code).toBe(1);
      expect(JSON.parse(checked.stdout)).toMatchObject({
        ok: false,
        issues: [{ kind: "output-schema" }, { kind: "verifier", verifier: "lint" }],
      });
    }
    expect(refusal(finish(use.nodeRunId).stderr).retryable).toBe(true);
  });

  test("node show prints the node run's facts as JSON", async () => {
    const { repo, finishProducer, step, artifactsDir } = await verifiedRun(undefined);
    const use = finishProducer();
    const shown = step(["node", "show", "--run", "feat-x", "--node-run", use.nodeRunId]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toEqual({
      nodeRunId: use.nodeRunId,
      nodeId: "use",
      stage: "consumer",
      input: {},
      attempt: 1,
      consumed: { plan: join(artifactsDir, "plan.md") },
      runDir: runDirOf(repo, "feat-x"),
      artifactsDir,
    });
    const unknown = step(["node", "show", "--run", "feat-x", "--node-run", "nr-nope"]);
    expect(unknown.code).toBe(1);
  });
});

describe("SC26: orchestrate next and done with stages", () => {
  const stageRun = async (
    produces?: string,
    config?: object,
    files: Readonly<Record<string, string>> = {},
  ) => {
    const skills = stageSkills(produces);
    const run = await startedRun(STAGES_WORKFLOW, config, {}, { files });
    const env = { YOK_SKILLS_DIR: skills };
    const step = (args: readonly string[]) => orchestrate(run.repo, run.home, args, env);
    return { ...run, skills, step };
  };

  test("SC9: IW17, SC23 — next replies with the stage's skill path, the project's extension path, its input, a done command and mode inline only", async () => {
    const { repo, skills, step } = await stageRun(
      undefined,
      { extensions: { producer: { skill: "docs/producer-ext.md" } } },
      { "docs/producer-ext.md": "use short names\n" },
    );
    const next = step(["next", "--run", "feat-x"]);
    expect(next.code).toBe(0);
    const reply = parseStep(next.stdout);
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

  test("done saves a stage's internal mark and its group of files with what the agent hands in, and refuses a mark from the agent", async () => {
    const { repo, home, step } = await stageRun(
      "[{ artifact: plan, internal: true }, { files: phases/*, name: Phases, internal: true }]",
    );
    const next = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const runDir = join(repo, ".yok", "feat-x");
    mkdirSync(join(runDir, "artifacts", "phases"), { recursive: true });
    writeFileSync(join(runDir, "artifacts", "plan.md"), "# p");
    writeFileSync(join(runDir, "artifacts", "phases", "phase-1.md"), "# 1");
    const done = (artifact: object) =>
      step([
        ...["done", next.nodeRunId, "--run", "feat-x", "--summary", "Made it.", "--output", "{}"],
        ...["--artifact", JSON.stringify(artifact)],
      ]);
    const plan = { type: "plan", name: "plan", path: "artifacts/plan.md" };
    expect(done({ ...plan, internal: true }).code).toBe(1);
    expect(done(plan).code).toBe(0);
    const run = (await stateIn(home)).nodeRuns.make;
    expect(run?.artifacts).toEqual([
      { ...plan, internal: true },
      { type: "files", name: "Phases", files: "artifacts/phases/*", internal: true },
    ]);
  });

  const listRows = async (home: string) =>
    (await withStorage(home, (storage) => storage.artifacts.list("r-1"))).map((row) => [
      row.type,
      row.name,
      row.path,
      row.internal,
      row.status,
    ]);

  test("a stage's plan.md is a draft from its start, stays one row when the agent registers it too, and is final once done takes it", async () => {
    const { repo, home, step } = await stageRun("[{ artifact: plan, path: plan.md }]");
    const { nodeRunId } = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const draft = ["plan", null, "artifacts/plan.md", false, "draft"];
    expect(await listRows(home)).toEqual([draft]);

    const before = await eventsOf(home);
    const again = step([
      ...["artifact", "add", nodeRunId, "--run", "feat-x"],
      ...["--type", "plan", "--path", "artifacts/plan.md", "--internal"],
    ]);
    expect([again.code, again.stderr]).toEqual([0, ""]);
    expect(await listRows(home)).toEqual([draft]);
    expect(await eventsOf(home)).toEqual(before);

    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"), "# d");
    const done = (artifact: string) =>
      step([
        ...["done", nodeRunId, "--run", "feat-x", "--summary", "Made it.", "--output", "{}"],
        ...["--artifact", artifact],
      ]);
    expect(done(fileArtifact("plan", "artifacts/gone.md")).code).toBe(1);
    expect(await listRows(home)).toEqual([draft]);
    expect(done(fileArtifact("plan", "artifacts/plan.md")).code).toBe(0);
    expect(await listRows(home)).toEqual([["plan", "plan", "artifacts/plan.md", false, "final"]]);
  });

  test("artifact add registers a file and a group that are not there yet, each once, and a stage that then fails leaves them drafts", async () => {
    const { home, step } = await stageRun();
    const { nodeRunId } = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const add = (...flags: readonly string[]) =>
      step(["artifact", "add", nodeRunId, "--run", "feat-x", ...flags]);
    const file = ["--type", "review", "--path", "artifacts/rounds/review-1.md", "--internal"];
    const added = add(...file);
    expect([added.code, added.stderr]).toEqual([0, ""]);
    expect(JSON.parse(added.stdout)).toEqual({
      nodeRunId,
      artifact: { type: "review", path: "artifacts/rounds/review-1.md", internal: true },
    });
    expect(add("--name", "Shots", "--files", "artifacts/shots/*").code).toBe(0);
    expect(add(...file).code).toBe(0);
    expect(add("--name", "Shots", "--files", "artifacts/shots/*").code).toBe(0);
    const rows = [
      ["review", null, "artifacts/rounds/review-1.md", true, "draft"],
      ["files", "Shots", "artifacts/shots/*", false, "draft"],
    ];
    expect(await listRows(home)).toEqual(rows);
    const registered = (await eventsOf(home)).filter(({ type }) => type === "artifact.registered");
    expect(registered.map((event) => event.nodeRunId)).toEqual([nodeRunId, nodeRunId]);

    step(["done", nodeRunId, "--run", "feat-x", "--error", "no access"]);
    expect((await stateIn(home)).nodeRuns.make?.status).toBe("failed");
    expect(await listRows(home)).toEqual(rows);
  });

  test("artifact add refuses a path outside artifacts/, a group with no *, a single file with one or of type files, half or both of its forms, a taken group name and a node run that is not running, and stores nothing", async () => {
    const { home, step } = await stageRun();
    const { nodeRunId } = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const add = (id: string, ...flags: readonly string[]) =>
      step(["artifact", "add", id, "--run", "feat-x", ...flags]);
    expect(add(nodeRunId, "--name", "Shots", "--files", "artifacts/shots/*").code).toBe(0);
    const before = await eventsOf(home);
    const refusals: readonly (readonly [readonly string[], string])[] = [
      [["--type", "design", "--path", "design.md"], "artifacts/"],
      [["--type", "design", "--path", "artifacts/../state.json"], "normalized"],
      [["--name", "All", "--files", "artifacts/shots"], "*"],
      [["--name", "All", "--files", "artifacts/*/shot.png"], "*"],
      [["--type", "design", "--path", "artifacts/shots/*"], "group"],
      [["--type", "files", "--path", "artifacts/design.md"], "group"],
      [["--type", "design"], "--type and --path"],
      [
        ["--type", "design", "--path", "artifacts/design.md", "--name", "design"],
        "--type and --path",
      ],
      [["--type", "design", "--files", "artifacts/shots/*"], "--type and --path"],
      [[], "--type and --path"],
      [["--name", "Shots", "--files", "artifacts/clips/*"], "Shots"],
    ];
    for (const [flags, message] of refusals) {
      const refused = add(nodeRunId, ...flags);
      expect([flags, refused.code]).toEqual([flags, 1]);
      expect(refused.stderr).toContain(message);
    }
    const unknown = add("nr-nope", "--type", "design", "--path", "artifacts/design.md");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("nr-nope");
    expect(await eventsOf(home)).toEqual(before);
  });

  test("artifact add refuses a running node that is not an agent step, and stores nothing", async () => {
    const { repo, home } = await startedRun(`name: w
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
`);
    const step = (...args: readonly string[]) =>
      orchestrate(repo, home, [...args, "--run", "feat-x"]);
    const { nodeRunId } = parseStep(step("next").stdout);
    const before = await eventsOf(home);

    const file = ["--type", "design", "--path", "artifacts/design.md"];
    const refused = step("artifact", "add", nodeRunId, ...file);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("only an agent node registers artifacts");
    expect(await eventsOf(home)).toEqual(before);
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
    const run = await startedRun(POLICED, undefined, { policies });
    const step = (args: readonly string[]) =>
      orchestrate(run.repo, run.home, args, { YOK_SKILLS_DIR: STAGE_SKILLS });
    expect((await stateIn(run.home)).policies).toEqual(policies);

    const make = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(make).toMatchObject({ kind: "stage", policies: { interaction: false } });

    const summary = ["--summary", "Made it.", "--output", "{}"];
    expect(step(["done", make.nodeRunId, "--run", "feat-x", ...summary]).code).toBe(0);
    const plan = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(plan).toMatchObject({ kind: "agent", policies: { interaction: false } });

    const unsaved = await startedRun(POLICED);
    const first = orchestrate(unsaved.repo, unsaved.home, ["next", "--run", "feat-x"], {
      YOK_SKILLS_DIR: STAGE_SKILLS,
    });
    expect(parseStep(first.stdout)).toMatchObject({ policies: { interaction: true } });
  });

  test("next hands a stage its summary hint, and done records the summary in state", async () => {
    const run = await startedRun(`name: hinted
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: edit, type: agent, stage: summarized, input: {} }
  - { id: check, type: agent, stage: plain, notify: false, input: {} }
`);
    const step = (args: readonly string[]) =>
      orchestrate(run.repo, run.home, args, { YOK_SKILLS_DIR: STAGE_SKILLS });
    const edit = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(edit).toMatchObject({ nodeId: "edit", summaryHint: "Say how many files changed." });

    const summary = ["--summary", "Changed three files."];
    expect(
      step(["done", edit.nodeRunId, "--run", "feat-x", ...summary, "--output", "{}"]).code,
    ).toBe(0);
    const check = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(check).not.toHaveProperty("summaryHint");

    const nodes = (await stateIn(run.home)).nodeRuns;
    expect(nodes.edit).toMatchObject({ notify: true, summary: "Changed three files." });
    expect(nodes.check).toMatchObject({ notify: false });
  });

  test("init returns a typed compile error for a workflow with a broken output schema and makes no run folder", async () => {
    const repo = tempRepo();
    const home = tempDir();
    const workflowPath = join(repo, "broken.yaml");
    writeFileSync(
      workflowPath,
      `name: broken\nnodes:\n  - id: ask\n    type: agent\n    prompt: Ask\n    input: null\n    output: { module: ./missing-schema.ts, zodSchema: answer }\n`,
    );
    await seedRuns(home, [savedRun(repo, { workflowPath })]);

    const init = orchestrate(repo, home, ["init", "feat-x", "--run-id", "r-1"]);

    expect(init.code).toBe(1);
    expect(JSON.parse(init.stderr)).toMatchObject({
      kind: "compile",
      retryable: false,
      code: "missing-module",
    });
    expect(existsSync(runDirOf(repo, "feat-x"))).toBe(false);
  });

  test("IW18 — done records a stage's output and artifacts, and refuses an artifact file that does not exist", async () => {
    const { repo, home, step } = await stageRun();
    const reply = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(reply).toMatchObject({ kind: "stage", nodeId: "make", extension: null });
    const done = [
      "done",
      reply.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      '{"ok":true}',
    ];
    const artifact = ["--artifact", fileArtifact("plan", "artifacts/plan.md")];

    const omitted = step(done);
    expect(omitted.code).toBe(1);
    expect(JSON.parse(omitted.stderr)).toMatchObject({
      kind: "validation",
      retryable: true,
      nodeRunId: reply.nodeRunId,
      issues: [{ kind: "required-artifact", name: "plan" }],
    });
    expect((await stateIn(home)).nodeRuns.make?.status).toBe("running");

    const missing = step([...done, ...artifact]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"));
    expect((await eventsOf(home)).map((event) => event.type)).toEqual([
      "workflow.started",
      "workflow.node.started",
      "orchestrate.next",
      "orchestrate.done",
      "orchestrate.done",
    ]);

    mkdirSync(join(runDirOf(repo, "feat-x"), "artifacts"), { recursive: true });
    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"), "plan\n");
    const recorded = step([...done, ...artifact]);
    expect(recorded.code).toBe(0);
    expect(JSON.parse(recorded.stdout)).toMatchObject({ nodeId: "make", status: "completed" });
    expect((await stateIn(home)).nodeRuns.make).toMatchObject({
      nodeRunId: reply.nodeRunId,
      output: { ok: true },
      artifacts: [{ type: "plan", name: "plan", path: "artifacts/plan.md" }],
    });
  });

  test("concurrent done calls record exactly one completion", async () => {
    const { repo, home, skills, step } = await stageRun();
    const reply = parseStep(step(["next", "--run", "feat-x"]).stdout);
    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts", "plan.md"), "plan\n");
    const args = [
      "done",
      reply.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      '{"ok":true}',
      "--artifact",
      fileArtifact("plan", "artifacts/plan.md"),
    ];
    const results = await Promise.all([
      orchestrateAsync(repo, home, args, { YOK_SKILLS_DIR: skills }),
      orchestrateAsync(repo, home, args, { YOK_SKILLS_DIR: skills }),
    ]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
    const rejected = results.find((result) => result.code === 1);
    expect(JSON.parse(rejected?.stderr ?? "")).toMatchObject({
      kind: "not-running",
      retryable: false,
      nodeRunId: reply.nodeRunId,
    });
    expect(
      (await eventsOf(home)).filter((event) => event.type === "workflow.node.completed"),
    ).toHaveLength(1);
  });

  test("SC10: yok orchestrate next prints a subagent prompt node with its mode", async () => {
    const run = await startedRun(`name: delegated
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: ask, type: agent, prompt: check it, mode: subagent, input: {} }
`);
    const next = orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]);
    expect(next.code, next.stderr).toBe(0);
    expect(parseStep(next.stdout)).toMatchObject({
      kind: "agent",
      mode: "subagent",
      prompt: "check it",
      input: {},
    });
  });

  test("IW30 — done reads --output - and --error - from stdin, keeping quotes and $(…) as plain text", async () => {
    const { repo, home, skills } = await stageRun();
    const env = { YOK_SKILLS_DIR: skills };
    const next = () => parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);
    const make = next();
    const output = '{"note":"can\'t stop; $(touch PWNED)"}';
    mkdirSync(join(runDirOf(repo, "feat-x"), "artifacts"), { recursive: true });
    writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts/plan.md"), "plan\n");
    const artifact = ["--artifact", fileArtifact("plan", "artifacts/plan.md")];
    const doneArgs = [
      "done",
      make.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      "-",
      ...artifact,
    ];
    const done = orchestrate(repo, home, doneArgs, env, output);
    expect(done.code).toBe(0);
    expect((await stateIn(home)).nodeRuns.make?.output).toEqual({
      note: "can't stop; $(touch PWNED)",
    });

    const use = next();
    const reason = "couldn't read the plan; `rm -rf x`\n";
    const failed = orchestrate(
      repo,
      home,
      ["done", use.nodeRunId, "--run", "feat-x", "--error", "-"],
      env,
      reason,
    );
    expect(failed.code).toBe(1);
    expect((await stateIn(home)).nodeRuns.use?.output).toEqual({
      kind: "exception",
      message: reason.trim(),
    });
    expect(existsSync(join(repo, "PWNED"))).toBe(false);
  });

  test("IW20 — done refuses bad flags before touching the run, and done --error fails the node", async () => {
    const { home, step } = await stageRun();
    const reply = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const done = ["done", reply.nodeRunId, "--run", "feat-x"];
    const before = (await eventsOf(home)).length;
    const refusals = [
      {
        flags: ["--summary", "Did the work.", "--output", "{}", "--error", "no"],
        names: ["--output", "--error"],
      },
      { flags: [], names: ["--output", "--error"] },
      { flags: ["--error", "x", "--artifact", "plan"], names: ["--artifact", "plan"] },
      { flags: ["--error", "x", "--artifact", "artifacts/plan.md"], names: ["--artifact"] },
    ];
    for (const { flags, names } of refusals) {
      const refused = step([...done, ...flags]);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stderr)).toMatchObject({ kind: "input", retryable: true });
      for (const name of names) expect(refused.stderr).toContain(name);
    }
    expect(await eventsOf(home)).toHaveLength(before);

    const wrongCommand = step(["exec", reply.nodeRunId, "--run", "feat-x"]);
    expect(wrongCommand.code).toBe(1);
    expect(wrongCommand.stderr).toContain(reply.nodeRunId);

    const failed = step([...done, "--error", "could not"]);
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({
      status: "failed",
      error: { message: "could not" },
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
    const run = await startedRun(ALLOWED_TO_FAIL, undefined, overrides);
    const step = (args: readonly string[], input = "") =>
      orchestrate(run.repo, run.home, args, { YOK_SKILLS_DIR: STAGE_SKILLS }, input);
    const make = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const question = "Which region? Only a person knows.";
    step(["done", make.nodeRunId, "--run", "feat-x", "--error", "-"], question);
    return { ...run, step, question };
  };

  test("SC516: with interaction off, done --error fails an allowFailure stage as needs-input and next ends the run failed", async () => {
    const policies: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    };
    const { home, step, question } = await failMake({ policies });

    expect((await stateIn(home)).nodeRuns.make?.output).toEqual({
      kind: "needs-input",
      message: question,
    });
    expect(parseStep(step(["next", "--run", "feat-x"]).stdout)).toEqual({
      kind: "finished",
      status: "failed",
    });
    expect((await stateIn(home)).nodeRuns.after).toBeUndefined();
  });

  test("SC517: with no saved policies, done --error fails an allowFailure stage as exception and next starts the following node", async () => {
    const { home, step, question } = await failMake({});

    expect((await stateIn(home)).nodeRuns.make?.output).toEqual({
      kind: "exception",
      message: question,
    });
    expect(parseStep(step(["next", "--run", "feat-x"]).stdout)).toMatchObject({
      kind: "agent",
      nodeId: "after",
    });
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

  // Registered with no tiers, so its stages need no model switch; they are the yok's own skills.
  const taskRun = async (prompt: string) => {
    const run = await startedRun(
      TASK,
      {},
      { inputs: { prompt } },
      { env: { YOK_SKILLS_DIR: undefined } },
    );
    const step = (args: readonly string[]) => orchestrate(run.repo, run.home, args);
    return { ...run, step };
  };

  const finishFetcher = (
    step: (args: readonly string[]) => ReturnType<typeof orchestrate>,
    output: unknown,
    artifact: readonly string[] = [],
  ) => {
    const fetcher = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(fetcher).toMatchObject({
      nodeId: "ticket-fetcher",
      input: expect.anything(),
      variables: { provider: "auto" },
    });
    const done = step([
      "done",
      fetcher.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      JSON.stringify(output),
      ...artifact,
    ]);
    expect(done.stderr).toBe("");
    expect(done.code).toBe(0);
    return parseStep(step(["next", "--run", "feat-x"]).stdout);
  };

  test("a ticket bundle registers as an artifact and its task text reaches create-workspace", async () => {
    const { repo, step } = await taskRun("work on ENG-1");
    const dir = join(runDirOf(repo, "feat-x"), "artifacts", "ticket");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.json"), JSON.stringify(TICKET));
    expect(await validateTicketDir(dir)).toMatchObject({ ok: true });
    const task = "Add export\n\nExport to CSV";

    const workspace = finishFetcher(
      step,
      {
        task,
        ticket: {
          provider: "linear",
          key: "ENG-1",
          url: TICKET.url,
          path: "artifacts/ticket/ticket.json",
          complete: true,
        },
      },
      ["--artifact", fileArtifact("ticket", "artifacts/ticket/ticket.json")],
    );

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
    const { repo, home } = await startedRun(
      CREATE_SKILL,
      {},
      { inputs },
      { env: { YOK_SKILLS_DIR: undefined } },
    );
    const report = "artifacts/skill-audit/round-1.md";
    mkdirSync(join(runDirOf(repo, "feat-x"), "artifacts", "skill-audit"), { recursive: true });
    writeFileSync(join(runDirOf(repo, "feat-x"), report), "# clean");
    const outputs: Readonly<Record<string, unknown>> = {
      "create-workspace": WORKSPACE,
      "skill-author": { name: "notes", path: "/work/feat-x/.claude/skills/notes" },
      "skill-audit": { clean: true, report, findings: [] },
    };
    const step = (args: readonly string[]) => orchestrate(repo, home, args);
    const seen: [string, unknown][] = [];
    for (;;) {
      const reply = parseStep(step(["next", "--run", "feat-x"]).stdout);
      if (reply.nodeId === undefined) return { seen, reply };
      seen.push([reply.nodeId, reply.input]);
      const output = JSON.stringify(outputs[reply.nodeId] ?? "Done.");
      const artifact =
        reply.nodeId === "skill-audit" ? ["--artifact", fileArtifact("skill-audit", report)] : [];
      const args = ["--run", "feat-x", "--summary", "Did it.", "--output", output, ...artifact];
      const done = step(["done", reply.nodeRunId, ...args]);
      expect(done.stderr).toBe("");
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

describe("SC26: orchestrate statusline", () => {
  const runWithRunningNode = async () => {
    const repo = tempRepo();
    const home = tempDir();
    await seedRuns(home, [savedRun(repo)]);
    const dir = runDirOf(repo, "feat-x");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "workflow.yaml"),
      "name: ok\nnodes:\n  - id: design\n    type: agent\n    input: {}\n    prompt: do it\n  - id: plan\n    type: agent\n    input: {}\n    prompt: do it\n",
    );
    const design = {
      nodeRunId: "nr-1",
      nodeType: "agent" as const,
      status: "running" as const,
      startedAt: new Date().toISOString(),
      completedAt: null,
      artifacts: [],
    };
    const state = await createState({
      runId: "r-1",
      runDir: dir,
      version: "0.0.0",
      eventHandlers: {},
    });
    const seeded = await seedState(home, "r-1", "feat-x", { ...state, nodeRuns: { design } });
    if (!seeded.ok) throw new Error(seeded.error);
    return { repo, home };
  };

  test("SC9: prints the run and its running node from Claude's stdin, and exits 0", async () => {
    const { repo, home } = await runWithRunningNode();
    const stdin = JSON.stringify({ model: { display_name: "Opus" } });

    const result = orchestrate(repo, home, ["statusline"], { YOK_RUN_ID: "r-1" }, stdin);

    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toMatch(
      /^yok feat-x ▸ design \[░░░░░░░░░░\] 0\/2 · \d+s · Opus\n$/,
    );
  });

  test("SC14, SC17: --run-id prints the running node of that run with empty stdin and no YOK_RUN_ID, in tmux styles", async () => {
    const { repo, home } = await runWithRunningNode();

    const result = orchestrate(repo, home, ["statusline", "--run-id", "r-1"], {}, "");

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("\x1b");
    expect(result.stdout).toMatch(
      /^yok feat-x ▸ #\[fg=green\]design#\[default\] \[░░░░░░░░░░\] 0\/2 · \d+s\n$/,
    );
  });

  test.each([
    ["with YOK_RUN_ID unset it prints nothing", {}, false, ""],
    ["a corrupt yok.db prints the starting line", { YOK_RUN_ID: "r-1" }, true, "yok · starting\n"],
  ])("SC9: %s and exits 0", async (_case, env, corrupt, stdout) => {
    const { repo, home } = await runWithRunningNode();
    if (corrupt) {
      rmSync(join(home, "yok.db-wal"), { force: true });
      writeFileSync(join(home, "yok.db"), "corrupt");
    }

    const result = orchestrate(repo, home, ["statusline"], env, "{}");

    expect(result).toMatchObject({ code: 0, stdout });
  });
});

describe("SC26: orchestrate comments", () => {
  test("SC323 (SC27): the agent lists open comments and replies from the command line, on a run that also has a chat session, and an unknown id or status exits 1", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await initializedRun(home, repo);
    const lines: [number, number] = [14, 16];
    const anchor = { quote: "one file", before: "a", after: "b", lines };
    await withStorage(home, async (storage) => {
      const { id } = await storage.artifacts.ensureForPath("r-1", "artifacts/design.md");
      const base: StoredDraft = {
        artifactId: id,
        audience: "agent",
        kind: "comment",
        text: "Why?",
        anchor,
      };
      const added = await storage.comments.add("r-1", [base, base], { runState: "running" });
      await storage.comments.markDelivered("r-1", added.slice(0, 1));
      await storage.comments.reply("r-1", "c2", { status: "answered", text: "Because." });
      await storage.runs.linkSession("r-1", { agent: "claude", sessionId: "q1", mode: "chat" });
    });
    const ids = (stdout: string): string[] =>
      JSON.parse(stdout).comments.map((c: { id: string }) => c.id);

    const open = orchestrate(repo, home, ["comments", "list", "--run", "feat-x"]);
    const all = orchestrate(repo, home, ["comments", "list", "--run", "feat-x", "--all"]);
    const reply = orchestrate(
      repo,
      home,
      ["comments", "reply", "--run", "feat-x", "--id", "c1", "--status", "changed", "--text", "-"],
      {},
      "Bundled it.\n",
    );
    const missing = orchestrate(repo, home, [
      "comments",
      "reply",
      "--run",
      "feat-x",
      "--id",
      "c9",
      "--status",
      "answered",
      "--text",
      "x",
    ]);
    const badStatus = orchestrate(repo, home, [
      "comments",
      "reply",
      "--run",
      "feat-x",
      "--id",
      "c1",
      "--status",
      "maybe",
      "--text",
      "x",
    ]);

    expect([ids(open.stdout), ids(all.stdout)]).toEqual([["c1"], ["c1", "c2"]]);
    expect(reply.code).toBe(0);
    expect(JSON.parse(reply.stdout)).toMatchObject({ id: "c1", status: "changed" });
    const replied = (await eventsOf(home)).filter((e) => e.type === "artifact.comment.replied");
    expect(replied.map((e) => e.payload)).toEqual([
      {
        id: "c1",
        by: "agent",
        status: "changed",
        text: "Bundled it.",
        file: "artifacts/design.md",
        anchor,
        platform: "yok",
        audience: "agent",
        sessions: [],
      },
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("c9");
    expect(badStatus.code).toBe(1);
  });

  test("SC9415: the agent lists only agent comments, and its reply's event names the run's sessions", async () => {
    const repo = tempRepo();
    const home = tempDir();
    const sessions = [{ agent: "claude" as const, sessionId: "s1" }];
    await seedRuns(home, [savedRun(repo, { name: "feat-x", sessions })]);
    mkdirSync(runDirOf(repo, "feat-x"), { recursive: true });
    await withStorage(home, async (storage) => {
      const { id } = await storage.artifacts.ensureForPath("r-1", "artifacts/design.md");
      const note = { artifactId: id, kind: "global", text: "x" } as const;
      await storage.comments.add(
        "r-1",
        [
          { ...note, audience: "team" },
          { ...note, audience: "agent" },
        ],
        { runState: "running" },
      );
    });

    const listed = orchestrate(repo, home, ["comments", "list", "--run", "feat-x", "--all"]);
    const reply = orchestrate(
      repo,
      home,
      ["comments", "reply", "--run", "feat-x", "--id", "c2", "--status", "answered", "--text", "-"],
      {},
      "Done.\n",
    );

    expect(JSON.parse(listed.stdout).comments.map((c: { id: string }) => c.id)).toEqual(["c2"]);
    expect(reply.code).toBe(0);
    const replied = (await eventsOf(home)).filter((e) => e.type === "artifact.comment.replied");
    expect(replied.map((e) => e.payload)).toEqual([
      expect.objectContaining({ id: "c2", platform: "yok", audience: "agent", sessions }),
    ]);
  });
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

    const reply = orchestrate(
      repo,
      home,
      ["comments", "reply", "--run", "feat-x", "--id", "c1", "--status", status, "--text", "-"],
      {},
      "Only cart.ts.\n",
    );

    expect(reply.code).toBe(0);
    const [comment] = await withStorage(home, (storage) => storage.comments.list("r-1"));
    expect([comment?.status, comment?.thread.at(-1)?.text]).toEqual([stored, text]);
    const last = (await eventsOf(home)).findLast((e) => e.type === "artifact.comment.replied");
    expect(last?.payload).toMatchObject({ status: stored, text });
  });
});

describe("SC26: orchestrate resume", () => {
  const env = { YOK_SKILLS_DIR: STAGE_SKILLS };
  const nodeEventTypes = async (home: string) =>
    (await eventsOf(home))
      .map((event) => event.type)
      .filter((type) => type.startsWith("workflow.node."));

  test("SC311: resume interrupts the open stage, records it as an event, and next hands the stage out again under a new id", async () => {
    const { repo, home } = await startedRun(STAGES_WORKFLOW);
    const first = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);

    const resumed = orchestrate(repo, home, ["resume", "--run", "feat-x"], env);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout)).toEqual({
      interrupted: [{ nodeRunId: first.nodeRunId, nodeId: "make" }],
    });
    const interrupted = (await eventsOf(home)).filter(
      (event) => event.type === "workflow.node.interrupted",
    );
    expect(interrupted).toEqual([
      expect.objectContaining({ nodeId: "make", nodeRunId: first.nodeRunId }),
    ]);
    expect((await stateIn(home)).nodeRuns.make?.status).toBe("interrupted");

    const again = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);
    expect(again).toMatchObject({ kind: "stage", nodeId: "make" });
    expect(again.nodeRunId).not.toBe(first.nodeRunId);
  });

  test("SC312: resume with no step open prints an empty list and records no node event", async () => {
    const { repo, home } = await startedRun(STAGES_WORKFLOW);
    const before = await nodeEventTypes(home);

    const resumed = orchestrate(repo, home, ["resume", "--run", "feat-x"], env);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout)).toEqual({ interrupted: [] });
    expect(await nodeEventTypes(home)).toEqual(before);
  });

  test("SC313: resume leaves an open context step running, since its helper finishes it", async () => {
    const { repo, home } = await startedRun(withContext("action: new"));
    const first = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);
    const done = [
      "done",
      first.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did it.",
      "--output",
      "-",
    ];
    expect(orchestrate(repo, home, done, env, "ok").code).toBe(0);
    const context = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);
    expect(context).toMatchObject({ kind: "context", nodeId: "fresh" });

    const resumed = orchestrate(repo, home, ["resume", "--run", "feat-x"], env);
    expect(JSON.parse(resumed.stdout)).toEqual({ interrupted: [] });
    expect((await stateIn(home)).nodeRuns.fresh).toMatchObject({
      nodeRunId: context.nodeRunId,
      status: "running",
    });
  });

  test("SC315: a late exec result for an interrupted run is refused and leaves the newer run open", async () => {
    const { repo, home } = await startedRun(`name: slow
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: a, type: exec, runtime: sh, script: "touch started; until [ -f go ]; do sleep 0.05; done", input: {} }
`);
    const first = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
    const late = orchestrateAsync(repo, home, ["exec", first.nodeRunId, "--run", "feat-x"]);
    await waitFor(() => existsSync(join(repo, "started")));
    orchestrate(repo, home, ["resume", "--run", "feat-x"]);
    const again = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
    writeFileSync(join(repo, "go"), "");

    const refused = await late;
    expect(refused.code).toBe(1);
    expect(refused.stderr.length).toBeGreaterThan(0);
    expect((await stateIn(home)).nodeRuns.a).toMatchObject({
      nodeRunId: again.nodeRunId,
      status: "running",
    });
  });

  test("SC318: resume interrupts a step inside a loop in place, and next hands it out again in the same pass", async () => {
    const { repo, home } = await startedRun(`name: looped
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
    const step = (args: readonly string[]) => orchestrate(repo, home, args, env);
    const first = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(step(["exec", first.nodeRunId, "--run", "feat-x"]).code).toBe(0);
    const second = parseStep(step(["next", "--run", "feat-x"]).stdout);

    expect(JSON.parse(step(["resume", "--run", "feat-x"]).stdout)).toEqual({
      interrupted: [{ nodeRunId: second.nodeRunId, nodeId: "test" }],
    });
    const nodes = (await stateIn(home)).nodeRuns;
    expect(Object.keys(nodes)).toEqual(["fix"]);
    expect(nodes.fix).toMatchObject({ status: "running", iteration: 2 });
    expect(nodes.fix?.nodes?.test).toMatchObject({
      nodeRunId: second.nodeRunId,
      status: "interrupted",
    });

    const again = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(again).toMatchObject({ kind: "exec", nodeId: "test" });
    expect(again.nodeRunId).not.toBe(second.nodeRunId);
    expect((await stateIn(home)).nodeRuns.fix?.nodes?.test).toMatchObject({
      nodeRunId: again.nodeRunId,
      status: "running",
      input: "pass 2",
    });
  });
});

describe("SC26: orchestrate retry", () => {
  const workflowEventTypes = async (home: string) =>
    (await eventsOf(home))
      .map((event) => event.type)
      .filter((type) => type.startsWith("workflow."));

  // Hands out each step with next and runs it with exec until next reports the run finished.
  const driveToEnd = (repo: string, home: string) => {
    const steps: ReturnType<typeof parseStep>[] = [];
    for (;;) {
      const step = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
      if (step.kind === "finished") return { steps };
      steps.push(step);
      orchestrate(repo, home, ["exec", step.nodeRunId, "--run", "feat-x"]);
    }
  };

  test("SC6: retry reopens the exec that failed the run, next hands it out under a new id, and the node before it stays completed", async () => {
    const { repo, home } = await startedRun(`name: three
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }
  - { id: three, type: exec, runtime: sh, script: "true", input: {} }
`);
    const { steps } = driveToEnd(repo, home);
    const [one, two] = steps;
    expect((await stateIn(home)).status).toBe("failed");

    const retried = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    expect(retried.code).toBe(0);
    expect(JSON.parse(retried.stdout)).toEqual({
      retried: [{ nodeRunId: two?.nodeRunId, nodeId: "two" }],
    });
    expect((await stateIn(home)).status).toBe("running");

    const again = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
    expect(again).toMatchObject({ kind: "exec", nodeId: "two" });
    expect(again.nodeRunId).not.toBe(two?.nodeRunId);
    expect((await stateIn(home)).nodeRuns.one).toMatchObject({
      nodeRunId: one?.nodeRunId,
      status: "completed",
    });
  });

  test("SC7: a loop pass that failed reruns in the same pass, reading the same iteration.previous", async () => {
    const { repo, home } = await startedRun(`name: looped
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
    const step = (args: readonly string[]) => orchestrate(repo, home, args);
    const first = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(step(["exec", first.nodeRunId, "--run", "feat-x"]).code).toBe(0);
    writeFileSync(join(repo, "broken"), "");
    const second = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const failedInput = (await stateIn(home)).nodeRuns.fix?.nodes?.test?.input;
    expect(failedInput).toMatchObject({
      index: 2,
      previous: expect.stringContaining('"index":1'),
    });
    expect(step(["exec", second.nodeRunId, "--run", "feat-x"]).code).toBe(1);
    expect(parseStep(step(["next", "--run", "feat-x"]).stdout)).toEqual({
      kind: "finished",
      status: "failed",
    });

    expect(step(["retry", "--run", "feat-x"]).code).toBe(0);
    const again = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(again).toMatchObject({ kind: "exec", nodeId: "test" });
    expect(again.nodeRunId).not.toBe(second.nodeRunId);
    const fix = (await stateIn(home)).nodeRuns.fix;
    expect(fix).toMatchObject({ status: "running", iteration: 2 });
    expect(fix?.nodes?.test?.input).toEqual(failedInput);
  });

  test("SC8: retry refuses a run that has not failed and stores no workflow event", async () => {
    const { repo, home } = await startedRun(STAGES_WORKFLOW);
    orchestrate(repo, home, ["next", "--run", "feat-x"], { YOK_SKILLS_DIR: STAGE_SKILLS });
    const before = await workflowEventTypes(home);

    const refused = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("run feat-x is running; retry brings back only a failed run");
    expect(await workflowEventTypes(home)).toEqual(before);
  });

  test("SC9: retry refuses a needs-input failure, quoting the question, until --answered says a person dealt with it", async () => {
    const policies: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    };
    const { repo, home } = await startedRun(
      `name: asks
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: ask, type: agent, prompt: pick a database, input: {} }
`,
      undefined,
      { policies },
    );
    const step = (args: readonly string[], input = "") => orchestrate(repo, home, args, {}, input);
    const ask = parseStep(step(["next", "--run", "feat-x"]).stdout);
    step(["done", ask.nodeRunId, "--run", "feat-x", "--error", "-"], "Which database?");
    expect(parseStep(step(["next", "--run", "feat-x"]).stdout)).toMatchObject({ status: "failed" });
    const before = await workflowEventTypes(home);

    const refused = step(["retry", "--run", "feat-x"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Which database?");
    expect(refused.stderr).toContain("--answered");
    expect(await workflowEventTypes(home)).toEqual(before);

    expect(step(["retry", "--run", "feat-x", "--answered"]).code).toBe(0);
    const again = parseStep(step(["next", "--run", "feat-x"]).stdout);
    expect(again).toMatchObject({ kind: "agent", nodeId: "ask" });
    expect(again.nodeRunId).not.toBe(ask.nodeRunId);
  });

  test("SC10: retry refuses a loop that ran out of passes, since nothing inside it failed", async () => {
    const { repo, home } = await startedRun(`name: endless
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
    driveToEnd(repo, home);
    expect((await stateIn(home)).status).toBe("failed");
    const before = await workflowEventTypes(home);

    const refused = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("has no failed step to retry: fix failed on its own");
    expect(await workflowEventTypes(home)).toEqual(before);
  });

  test("retry refuses while the run's agent session is still alive, and reopens the run once that session is gone", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    const tmux = (...args: string[]) =>
      execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
    const { repo, home } = await startedRun(
      `name: two
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }
`,
      undefined,
      { terminal: "agent-x" },
    );
    driveToEnd(repo, home);
    tmux("new-session", "-d", "-s", "agent-x", "--", "sleep", "60");
    try {
      const env = { YOK_TMUX_SOCKET: socket };
      const refused = orchestrate(repo, home, ["retry", "--run", "feat-x"], env);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("run feat-x still has its agent session");
      expect((await stateIn(home)).status).toBe("failed");

      tmux("kill-session", "-t", "agent-x");
      expect(orchestrate(repo, home, ["retry", "--run", "feat-x"], env).code).toBe(0);
      expect((await stateIn(home)).status).toBe("running");
    } finally {
      killTmuxServer(socket);
    }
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
  const failBesideLoop = (repo: string, home: string, closeLoopFirst: boolean) => {
    const step = (args: readonly string[]) => orchestrate(repo, home, args);
    const prep = parseStep(step(["next", "--run", "feat-x"]).stdout);
    step(["exec", prep.nodeRunId, "--run", "feat-x"]);
    const side = JSON.parse(step(["next", "--run", "feat-x"]).stdout).steps;
    const idOf = (nodeId: string) =>
      side.find((s: { nodeId: string }) => s.nodeId === nodeId).nodeRunId;
    step(["exec", idOf("lint"), "--run", "feat-x"]);
    if (closeLoopFirst) step(["next", "--run", "feat-x"]);
    step(["exec", idOf("unit"), "--run", "feat-x"]);
    expect(parseStep(step(["next", "--run", "feat-x"]).stdout)).toEqual({
      kind: "finished",
      status: "failed",
    });
  };

  test("a step that failed beside a loop it stopped is handed out again after retry, and the run completes once the step passes", async () => {
    const { repo, home } = await startedRun(besideLoop("{{ iteration.index >= 1 }}"));
    failBesideLoop(repo, home, false);
    const side = (await stateIn(home)).nodeRuns.side?.nodes;
    expect(side?.polish?.output).toMatchObject({ kind: "drained" });

    expect(orchestrate(repo, home, ["retry", "--run", "feat-x"]).code).toBe(0);
    writeFileSync(join(repo, "fixed"), "");
    const again = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
    expect(again).toMatchObject({ kind: "exec", nodeId: "unit" });
    orchestrate(repo, home, ["exec", again.nodeRunId, "--run", "feat-x"]);
    expect(parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout)).toEqual({
      kind: "finished",
      status: "completed",
    });
  });

  test("retry refuses a run where a loop beside the failed step ran out of passes on its own, and stores no workflow event", async () => {
    const { repo, home } = await startedRun(besideLoop("{{ false }}"));
    failBesideLoop(repo, home, true);
    const side = (await stateIn(home)).nodeRuns.side?.nodes;
    expect(side?.polish?.output).toMatchObject({ kind: "exhausted" });
    const before = await workflowEventTypes(home);

    const refused = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "run feat-x has no failed step to retry: polish failed on its own, so it would fail again",
    );
    expect(await workflowEventTypes(home)).toEqual(before);
  });

  test("a retry that stopped after reopening two but before resuming the run is finished by a second retry", async () => {
    const { repo, home } = await startedRun(`name: two
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: one, type: exec, runtime: sh, script: "true", input: {} }
  - { id: two, type: exec, runtime: sh, script: "exit 1", input: {} }
`);
    const [, two] = driveToEnd(repo, home).steps;
    const run = { id: (await stateIn(home)).runId, cwd: repo, name: "feat-x" };
    const reopened = await withStorage(home, (storage) =>
      appendRunEvent(storage, run, {
        type: "workflow.node.retried",
        source: "workflow",
        nodeId: "two",
        nodeRunId: two?.nodeRunId,
        payload: { nodeType: "exec", attempts: 1 },
      }),
    );
    expect(reopened.ok).toBe(true);
    expect((await stateIn(home)).status).toBe("failed");

    const retried = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    expect(retried.code).toBe(0);
    expect((await workflowEventTypes(home)).slice(-2)).toEqual([
      "workflow.node.retried",
      "workflow.resumed",
    ]);
    expect((await stateIn(home)).status).toBe("running");
    expect(parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout)).toMatchObject({
      kind: "exec",
      nodeId: "two",
    });
  });
});

describe("a qa round refused at its hand-off", () => {
  test("is offered to the retried node with fresh tries, until a done is accepted", async () => {
    const env = { YOK_SKILLS_DIR: join(import.meta.dir, "../../../skills") };
    const { repo, home } = await startedRun(
      "name: t\nnodes:\n  - { id: qa, type: agent, stage: qa, input: { round: 1 } }\n",
      undefined,
      { inputs: {} },
      { env },
    );
    const step = (args: readonly string[], input = "") =>
      orchestrate(repo, home, [...args, "--run", "feat-x"], env, input);
    const round = (args: readonly string[], input = "") =>
      JSON.parse(step(["skill", "run", "qa.round", ...args, "--round", "1"], input).stdout);
    const bug = { id: "01", summary: "s", trigger: "t", hint: "h", askUser: false };
    const outputWith = (bugs: readonly object[]) =>
      JSON.stringify({ status: "FAIL", reason: "it's broken", report: null, gaps: [], bugs });
    const refused = outputWith([{ ...bug, file: "" }]);
    const done = (nodeRunId: string, output: string) =>
      step(["done", nodeRunId, "--summary", "It failed.", "--output", "-"], output);
    const first = parseStep(step(["next"]).stdout).nodeRunId;

    round(["save", "--summary", "It failed."], refused);
    for (const _ of [1, 2, 3]) done(first, refused);
    step(["next"]);
    expect(step(["retry"]).code).toBe(0);
    const again = parseStep(step(["next"]).stdout).nodeRunId;

    expect(round(["saved"])).toMatchObject({
      resume: true,
      round: 1,
      output: JSON.parse(refused),
      summary: "It failed.",
    });
    expect(JSON.parse(done(again, refused).stderr).kind).toBe("validation");
    expect(done(again, outputWith([bug])).code).toBe(0);
    expect(round(["saved"])).toMatchObject({ resume: false });
  });
});

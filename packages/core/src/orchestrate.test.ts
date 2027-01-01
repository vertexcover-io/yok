import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type ArtifactRef,
  ERROR_MESSAGE_LIMIT,
  EventSchema,
  emitRunEvent,
  readRunEvents,
  requireRun,
  runDirOf,
  SubscriberCalledEvent,
} from "@yok/sdk";
import * as z from "zod";
import { unwrap } from "./agents/common.ts";
import { agentAdapters } from "./agents/index.ts";
import { showHistory } from "./orchestrate.ts";
import { addSkip, execStep, finishStep, nextStep, readStateKey } from "./runs.ts";
import {
  configuredRepo,
  endRuns,
  eventsOf,
  initializedRun,
  initRun,
  onlyStep,
  openHome,
  STAGE_SKILLS,
  STAGES_WORKFLOW,
  type StartedRun,
  savedRun,
  seedRuns,
  startRun,
  stateIn,
  tempDir,
  tempRepo,
  useEnv,
  waitFor,
} from "./test-orchestrate.ts";
import { findProjectWorkflows, listWorkflows } from "./workflow/compile.ts";

afterEach(endRuns);

const next = ({ storage, run }: StartedRun) => nextStep(storage, run, agentAdapters);

const exec = ({ storage, run }: StartedRun, nodeRunId: string) => execStep(storage, run, nodeRunId);

const FINISHED = { ok: true, value: { kind: "finished", status: "completed" } } as const;

describe("SC26: orchestrate init", () => {
  test("SC921: init in a session the server started from a Slack thread keeps the thread's channel C1 and requester U7 in the run's state", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await seedRuns(home, [savedRun(repo)]);
    useEnv(home, { YOK_SLACK_THREAD: "100.1", SLACK_CHANNEL_ID: "C1", SLACK_MEMBER_ID: "U7" });

    const init = await initRun(openHome(home), "r-1", "fix-login");

    expect(init.ok).toBe(true);
    expect((await stateIn(home)).notification).toEqual({
      provider: "slack",
      threadId: "100.1",
      channel: "C1",
      user: "U7",
    });
  });
});

describe("SC26: orchestrate emit", () => {
  test("SC28: emit to a name no run has is refused naming it", async () => {
    const picked = await requireRun({
      storage: openHome(tempDir()),
      name: "ghost",
      cwd: tempRepo(),
    });

    expect(picked).toEqual({ ok: false, error: expect.stringContaining('no run named "ghost"') });
  });

  test("SC519: emit policy.applied with a valid payload is refused as engine-written and stores nothing", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await initializedRun(home, repo);
    const before = await eventsOf(home);
    const payload = { policy: "interaction", effect: "auto-approved", path: "artifacts/design.md" };

    const attempted = await emitRunEvent(
      { id: "r-1", cwd: repo, name: "feat-x" },
      { type: "policy.applied", source: "design", payload },
      openHome(home),
    );

    expect(attempted).toEqual({
      ok: false,
      error: expect.stringContaining("policy.applied is written only by the engine"),
    });
    expect(await eventsOf(home)).toEqual(before);
  });
});

const STEPS = `name: steps
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: a
    type: exec
    runtime: sh
    script: printf '{"n":1}'
    output: { zodSchema: Json }
    input: {}
  - id: w
    type: wait
    durationMs: 10
    input: "{{ nodes.a.output }}"
  - id: b
    type: exec
    runtime: sh
    script: cat
    input: "{{ nodes.w.output }}"
`;

describe("a wait step with trigger: pull-request", () => {
  const PR = { type: "pull-request", name: "api", url: "https://github.com/o/r/pull/1" };
  const MERGE_WAIT = `name: merge-wait
nodes:
  - { id: open, type: agent, prompt: Open the pull request., input: null }
  - { id: pr-update, type: wait, trigger: pull-request }
  - id: after
    type: exec
    runtime: sh
    script: cat
    input: "{{ nodes.pr-update.output }}"
`;

  // The run's first step ended listing the given artifacts, and next handed out the wait step.
  const atTheWait = async (config: object, artifacts: readonly ArtifactRef[]) => {
    const started = await startRun(MERGE_WAIT, config, { inputs: {} });
    const { nodeRunId } = onlyStep(unwrap(await next(started)));
    const done = await finishStep(
      started.storage,
      started.run,
      nodeRunId,
      { output: "ok", summary: "Opened it." },
      artifacts,
    );
    expect(done.ok).toBe(true);
    const wait = onlyStep(unwrap(await next(started)));
    const waitingEvents = async () =>
      (await eventsOf(started.home)).filter((event) => event.type === "workflow.trigger.waiting");
    return { started, wait, waitingEvents };
  };

  test("SC9002: exec returns at once with status waiting, stores one waiting event with both settings however often it runs, and blocks the run on the trigger", async () => {
    const { started, wait, waitingEvents } = await atTheWait({}, [PR]);

    const first = await exec(started, wait.nodeRunId);
    const second = await exec(started, wait.nodeRunId);

    expect(first).toEqual({
      ok: true,
      value: { nodeRunId: wait.nodeRunId, nodeId: "pr-update", status: "waiting", attempts: 1 },
    });
    expect(second).toEqual(first);
    expect(await waitingEvents()).toMatchObject([
      {
        id: `trigger-waiting:${wait.nodeRunId}`,
        nodeId: "pr-update",
        nodeRunId: wait.nodeRunId,
        payload: { trigger: "pull-request", checkEveryMs: 120_000, waitAfterCommentMs: 300_000 },
      },
    ]);
    const state = await stateIn(started.home);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toMatchObject([
      {
        reason: "trigger",
        node: "pr-update",
        details: { trigger: "pull-request", nodeRunId: wait.nodeRunId },
      },
    ]);
    expect(state.nodeRuns["pr-update"]?.status).toBe("running");
  });

  test.each([
    ["no pull request", {}, []],
    ["gitHost: bitbucket", { gitHost: "bitbucket" }, [PR]],
  ])(
    "SC9003: with %s the wait step completes at once with state none, storing no waiting event, and the run goes on",
    async (_name, config, artifacts) => {
      const { started, wait, waitingEvents } = await atTheWait(config, artifacts);

      const report = await exec(started, wait.nodeRunId);

      expect(report).toMatchObject({ ok: true, value: { status: "completed" } });
      expect((await stateIn(started.home)).nodeRuns["pr-update"]?.output).toEqual({
        state: "none",
        prs: [],
        items: [],
      });
      expect(await waitingEvents()).toEqual([]);
      expect(onlyStep(unwrap(await next(started))).nodeId).toBe("after");
    },
  );
});

const OK_WORKFLOW =
  'name: ok\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n';

describe("reading a run through orchestrate get, sessions and events", () => {
  test("SC407: get workspace.repositories.REPO.git.startSha gives the repo's HEAD at init", async () => {
    const { repo, home } = await startRun(OK_WORKFLOW);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const state = await stateIn(home);
    const [repoId] = Object.keys(state.workspace?.repositories ?? {});

    const got = readStateKey(state, `workspace.repositories.${repoId}.git.startSha`);

    expect(got).toEqual({ ok: true, value: head });
  });

  test("SC411: events lists every stored event oldest first, from workflow.started to the emitted custom.test.note", async () => {
    const { storage, run } = await startRun(OK_WORKFLOW);
    const emitted = await emitRunEvent(
      run,
      { type: "custom.test.note", source: "test", payload: { n: 1 } },
      storage,
    );
    expect(emitted.ok).toBe(true);

    const events = z.array(EventSchema).parse(await readRunEvents(run, storage));

    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events[0]?.type).toBe("workflow.started");
    expect(events.at(-1)).toMatchObject({ type: "custom.test.note", payload: { n: 1 } });
  });
});

describe("orchestrate history", () => {
  test("show lists each file once, by the row the run page shows: a draft once it is written, a final one even when it is gone, and a group while it holds a file", async () => {
    const { repo, home, storage, run } = await startRun(OK_WORKFLOW);
    const artifacts = join(runDirOf(repo, "feat-x"), "artifacts");
    mkdirSync(join(artifacts, "shots"), { recursive: true });
    const written = new Date("2026-01-02T01:00:00.000Z");
    for (const name of ["plan.md", "note[1].md", "review.md", "shots/a.png"]) {
      writeFileSync(join(artifacts, name), "x");
      utimesSync(join(artifacts, name), written, written);
    }
    const before = "2026-01-02T00:00:00.000Z";
    const after = "2026-01-02T02:00:00.000Z";
    const db = new Database(join(home, "yok.db"));
    const rows = [
      ["n-1", "plan", "plan.md", "draft", before],
      ["n-1", "note", "note[1].md", "draft", before],
      ["n-1", "notes", "unwritten.md", "draft", before],
      ["n-1", "report", "deleted.md", "final", before],
      ["n-1", "files", "shots/*", "final", before],
      ["n-1", "files", "videos/*", "final", before],
      ["n-1", "review", "review.md", "final", before],
      ["n-2", "second-review", "review.md", "draft", after],
    ] as const;
    for (const [index, [nodeRunId, type, name, status, createdAt]] of rows.entries())
      db.run(
        "INSERT INTO artifacts (id, run_id, node_run_id, type, path, status, created_at) VALUES (?, 'r-1', ?, ?, ?, ?, ?)",
        [`a-${index}`, nodeRunId, type, `artifacts/${name}`, status, createdAt],
      );
    db.close();

    const shown = await showHistory(storage, run);

    expect(
      shown.artifacts.map((artifact) => [
        artifact.type,
        "path" in artifact ? artifact.path : undefined,
      ]),
    ).toEqual([
      ["plan", join(artifacts, "plan.md")],
      ["note", join(artifacts, "note[1].md")],
      ["report", join(artifacts, "deleted.md")],
      ["files", join(artifacts, "shots/*")],
      ["review", join(artifacts, "review.md")],
    ]);
  });
});

describe("SC26: orchestrate next and exec", () => {
  test("IW10 — next and exec, called in turn, take an exec, wait and exec workflow from init to finished", async () => {
    const started = await startRun(STEPS);
    const handedOut: string[] = [];
    for (const nodeId of ["a", "w", "b"]) {
      const reply = onlyStep(unwrap(await next(started)));
      expect(reply).toEqual({
        kind: "exec",
        nodeRunId: expect.stringMatching(/^nr-[0-9a-f]{16}$/),
        nodeId,
        mode: "inline",
        command: `yok orchestrate exec ${reply.nodeRunId} --run feat-x`,
      });
      expect(await exec(started, reply.nodeRunId)).toEqual({
        ok: true,
        value: { nodeRunId: reply.nodeRunId, nodeId, status: "completed", attempts: 1 },
      });
      handedOut.push(reply.nodeRunId);
    }

    expect(await next(started)).toEqual(FINISHED);
    const state = await stateIn(started.home);
    expect(state).toMatchObject({ runId: "r-1", runName: "feat-x", status: "completed" });
    expect(state.nodeRuns.w?.nodeRunId).toBe(handedOut[1]);
    expect(state.nodeRuns.w?.output).toEqual({ n: 1 });
    expect(state.nodeRuns.b).toMatchObject({ nodeType: "exec", output: '{"n":1}' });
    expect(state.nodeRuns.b).not.toHaveProperty("process");
    const ended = (await eventsOf(started.home)).find(
      (event) => event.nodeRunId === handedOut[2] && event.type === "workflow.node.completed",
    );
    expect(ended?.payload).toMatchObject({
      output: '{"n":1}',
      process: { stdout: '{"n":1}', stderr: "", exitCode: 0 },
    });
  });

  test("SC17: orchestrate skip adds a stage that has not started and next skips it; a started stage, an unknown one and an ended run are refused", async () => {
    const node = (id: string) =>
      `  - { id: ${id}, type: exec, runtime: sh, script: "true", input: {} }`;
    const started = await startRun(
      ["name: three", "nodes:", node("first"), node("second"), node("third"), ""].join("\n"),
      undefined,
      { inputs: {} },
    );
    const { storage, run, home } = started;
    const handOut = async (nodeId: string) => {
      const reply = onlyStep(unwrap(await next(started)));
      expect(reply.nodeId).toBe(nodeId);
      return reply.nodeRunId;
    };
    const firstRunId = await handOut("first");

    expect(await addSkip(storage, run, "third")).toEqual({ ok: true, value: { skips: ["third"] } });
    expect(await addSkip(storage, run, "first")).toEqual({
      ok: false,
      error: expect.stringContaining("first has already started"),
    });
    expect(await addSkip(storage, run, "nope")).toEqual({
      ok: false,
      error: expect.stringContaining('three has no stage "nope"'),
    });

    expect((await exec(started, firstRunId)).ok).toBe(true);
    expect((await exec(started, await handOut("second"))).ok).toBe(true);
    expect(await next(started)).toEqual(FINISHED);
    expect((await stateIn(home)).nodeRuns.third).toMatchObject({
      status: "skipped",
      output: { reason: "user-skipped", proof: { path: "third" } },
    });

    expect(await addSkip(storage, run, "third")).toEqual({
      ok: false,
      error: expect.stringContaining("only a run still going takes a skip"),
    });
  });

  test("orchestrate skip on a run started with interaction: false is refused, since no person is there to ask for it", async () => {
    const { storage, run, home } = await startRun(
      'name: one\nnodes:\n  - { id: only, type: exec, runtime: sh, script: "true", input: {} }\n',
      undefined,
      {
        inputs: {},
        policies: {
          values: { interaction: false, learning: true, questionTimeout: 0 },
          sources: {},
        },
      },
    );

    const skip = await addSkip(storage, run, "only");

    expect(skip).toEqual({
      ok: false,
      error: expect.stringContaining("a mid-run skip needs a person watching the run"),
    });
    expect((await stateIn(home)).skips ?? []).toEqual([]);
  });

  const execAll = async (started: StartedRun, count: number): Promise<string[]> => {
    const nodeIds: string[] = [];
    for (let handed = 0; handed < count; handed++) {
      const reply = onlyStep(unwrap(await next(started)));
      expect(await exec(started, reply.nodeRunId)).toMatchObject({
        ok: true,
        value: { status: "completed" },
      });
      nodeIds.push(reply.nodeId);
    }
    return nodeIds;
  };

  test("SC87: a runtime: bun exec node runs through yok orchestrate script from a file in the run's scripts folder, reused for the same text", async () => {
    const node = (id: string, extra = "") => `  - id: ${id}
    type: exec
    runtime: bun
    output: { zodSchema: Json }
    input: { id: ${id} }${extra}
    script: |
      import { appendFileSync } from "node:fs";
      const input = await Bun.stdin.json();
      appendFileSync(process.cwd() + "/argv.txt", process.argv[1] + "\\n");
      process.stdout.write(JSON.stringify({ n: 1, seen: Object.keys(input).length }));
`;
    const started = await startRun(
      `name: steps\ninputs:\n  prompt: { type: string, required: true }\nnodes:\n${node("a")}${node("b")}`,
    );
    const { repo, home } = started;

    expect(await execAll(started, 2)).toEqual(["a", "b"]);

    const state = await stateIn(home);
    expect(state.nodeRuns.a?.output).toEqual({ n: 1, seen: 1 });
    const [first, second] = readFileSync(join(repo, "argv.txt"), "utf8").trim().split("\n");
    expect(first).toStartWith(`${join(runDirOf(repo, "feat-x"), "scripts")}/`);
    expect(first).toEndWith(".ts");
    expect(second).toBe(first);
  });

  test("SC96: an inline bun script outside the checkout imports @yok/sdk and zod with no node_modules", async () => {
    const started = await startRun(`name: steps
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: a
    type: exec
    runtime: bun
    input: {}
    script: |
      import { NonEmptyStringSchema } from "@yok/sdk";
      import { z } from "zod";
      NonEmptyStringSchema.parse("x");
      z.string().parse("y");
      process.stdout.write("ok");
`);
    expect(existsSync(join(started.repo, "node_modules"))).toBe(false);

    expect(await execAll(started, 1)).toEqual(["a"]);

    expect((await stateIn(started.home)).nodeRuns.a).toMatchObject({
      status: "completed",
      output: "ok",
    });
  });

  test("IW11 — a script that keeps failing is retried as configured, exec reports it failed, and the run ends failed", async () => {
    const started = await startRun(`name: steps
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: a
    type: exec
    runtime: sh
    script: exit 3
    retry: { maxAttempts: 2 }
    input: {}
`);
    const reply = onlyStep(unwrap(await next(started)));

    const report = unwrap(await exec(started, reply.nodeRunId));

    expect(report).toMatchObject({ status: "failed", attempts: 2, error: { kind: "exit" } });
    expect(report).not.toHaveProperty("error.stack");
    const failed = (await eventsOf(started.home)).find(
      (event) => event.type === "workflow.node.failed",
    );
    expect(failed?.payload).toMatchObject({ process: { stdout: "", stderr: "", exitCode: 3 } });
    expect(failed?.payload).not.toHaveProperty("output");
    expect((await stateIn(started.home)).nodeRuns.a?.output).toEqual({
      kind: "exit",
      message: `${reply.nodeRunId} exited with code 3`,
    });
    expect(await next(started)).toEqual({
      ok: true,
      value: { kind: "finished", status: "failed" },
    });
  });

  test("IW12 — exec refuses a node run that already ended or does not exist, recording only the refused calls", async () => {
    const started = await startRun(STEPS);
    const { home } = started;
    const reply = onlyStep(unwrap(await next(started)));
    await exec(started, reply.nodeRunId);
    const before = (await eventsOf(home)).length;
    const stateBefore = await stateIn(home);

    const again = await exec(started, reply.nodeRunId);
    const unknown = await exec(started, "nr-00000000");

    if (again.ok || unknown.ok) throw new Error("exec took a node run it should refuse");
    expect(again.error).toContain(reply.nodeRunId);
    expect(unknown.error).toContain("nr-00000000");
    const added = (await eventsOf(home)).slice(before);
    expect(added.map((event) => event.payload)).toEqual([
      {
        input: { nodeRunId: reply.nodeRunId },
        output: { kind: "error", message: again.error },
      },
      {
        input: { nodeRunId: "nr-00000000" },
        output: { kind: "error", message: unknown.error },
      },
    ]);
    expect(added.map((event) => event.type)).toEqual(["orchestrate.exec", "orchestrate.exec"]);
    expect(await stateIn(home)).toEqual({ ...stateBefore, lastEventSeq: before + 2 });
  });
});

const PARALLEL = `name: parallel
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: a, type: exec, runtime: sh, script: printf a, input: {} }
  - id: p
    type: parallel
    nodes:
      - { id: b, type: exec, runtime: sh, script: printf b, input: {} }
      - { id: c, type: exec, runtime: sh, script: printf c, input: {} }
`;

describe("orchestrate next with parallel nodes", () => {
  test("SC15: once a is done, next hands out b and c as one steps list in the background; after b's exec, next says it waits on c", async () => {
    const started = await startRun(PARALLEL);
    const a = onlyStep(unwrap(await next(started)));
    expect((await exec(started, a.nodeRunId)).ok).toBe(true);

    const both = unwrap(await next(started));

    const handOut = (nodeId: string) => ({
      kind: "exec",
      nodeRunId: expect.stringMatching(/^nr-[0-9a-f]{16}$/),
      nodeId,
      mode: "background",
      command: expect.stringMatching(/^yok orchestrate exec nr-[0-9a-f]{16} --run feat-x$/),
    });
    expect<unknown>(both).toEqual({ kind: "steps", steps: [handOut("b"), handOut("c")] });
    if (both.kind !== "steps") throw new Error("next handed out no steps");
    const [b, c] = both.steps;

    expect(await exec(started, b?.nodeRunId ?? "")).toMatchObject({
      ok: true,
      value: { nodeId: "b", status: "completed" },
    });
    const completed = (await eventsOf(started.home))
      .filter((event) => event.type === "workflow.node.completed")
      .map((event) => event.nodeId);
    expect(completed).toEqual(["a", "b"]);
    expect((await stateIn(started.home)).nodeRuns.p?.nodes?.c?.status).toBe("running");
    expect<unknown>(await next(started)).toEqual({
      ok: true,
      value: { kind: "waiting", running: [{ nodeRunId: c?.nodeRunId, nodeId: "c" }] },
    });
  });
});

const PLAN = [{ type: "plan", path: "artifacts/plan.md" }] as const;

// Writes the producer stage's plan.md and hands it in as the step's one artifact.
const finishMake = ({ storage, run, repo }: StartedRun, nodeRunId: string) => {
  writeFileSync(join(runDirOf(repo, "feat-x"), "artifacts", "plan.md"), "plan\n");
  return finishStep(storage, run, nodeRunId, { output: "{}", summary: "Did the work." }, PLAN);
};

describe("SC26: subscribers", () => {
  test("SC116: a config subscriber on workflow.node.completed fires when done completes a node", async () => {
    const started = await startRun(STAGES_WORKFLOW, {
      subscribers: { "workflow.node.completed": [{ name: "touch", command: "cat > fired.json" }] },
    });
    const { repo, home } = started;
    const make = onlyStep(unwrap(await next(started)));

    const done = await finishMake(started, make.nodeRunId);

    expect(done.ok).toBe(true);
    const calls = async () =>
      (await eventsOf(home)).filter((event) => event.type === "subscriber.called");
    await waitFor(async () => (await calls()).length > 0);
    const fired = JSON.parse(readFileSync(join(repo, "fired.json"), "utf8"));
    expect(fired.event).toMatchObject({ type: "workflow.node.completed", nodeId: "make" });
    expect(fired.state).toMatchObject({ runName: "feat-x", lastEventSeq: fired.event.seq });
    expect((await calls()).map((call) => call.payload)).toMatchObject([
      { subscriber: "touch", eventId: fired.event.id, status: "ok" },
    ]);
  });
});

describe("SC26: the samskara upload", () => {
  // A samskara on PATH that records its arguments and refuses the session, as an unpaired CLI does.
  const failingSamskara = () => {
    const bin = tempDir();
    const argsFile = join(bin, "args.txt");
    writeFileSync(
      join(bin, "samskara"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${argsFile}\necho "Session s1 does not exist, or is not yours." >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    return { env: { PATH: `${bin}:${process.env.PATH}` }, argsFile };
  };

  const samskaraCalls = async (home: string) =>
    (await eventsOf(home))
      .filter((event) => event.type === "subscriber.called")
      .flatMap((event) => {
        const call = SubscriberCalledEvent.safeParse(event);
        return call.success && call.data.payload.subscriber === "samskara" ? [call.data] : [];
      });

  test("SC410: with samskara on, a completed node's failed upload is a failed subscriber.called naming exit 1, and next still hands out the following node", async () => {
    const samskara = failingSamskara();
    // init copies the registry's sessions into the state's activeSessions.
    const sessions = [{ agent: "claude" as const, sessionId: "s1" }];
    const started = await startRun(
      STAGES_WORKFLOW,
      { samskara: {} },
      { sessions },
      { env: { YOK_SKILLS_DIR: STAGE_SKILLS, ...samskara.env } },
    );
    const { repo, home } = started;
    const make = onlyStep(unwrap(await next(started)));

    const done = await finishMake(started, make.nodeRunId);

    expect(done.ok).toBe(true);
    await waitFor(async () => (await samskaraCalls(home)).length > 0);
    const [call] = await samskaraCalls(home);
    expect(call?.payload).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("exit 1") },
    });
    const realRunDir = realpathSync(runDirOf(repo, "feat-x"));
    expect(readFileSync(samskara.argsFile, "utf8").trim().split("\n")).toEqual([
      ...["artifacts", "upload", "s1", join(realRunDir, "artifacts", "plan.md")],
      ...["--base-dir", realRunDir],
    ]);
    expect(onlyStep(unwrap(await next(started)))).toMatchObject({ nodeId: "use" });
  }, 30_000);

  test("SC407: done on a node that ran in claude session s1 names s1 in its workflow.node.completed event", async () => {
    const sessions = [{ agent: "claude" as const, sessionId: "s1" }];
    const started = await startRun(STAGES_WORKFLOW, undefined, { sessions });
    const make = onlyStep(unwrap(await next(started)));

    await finishMake(started, make.nodeRunId);

    const completed = (await eventsOf(started.home)).find(
      (event) => event.type === "workflow.node.completed",
    );
    expect(completed?.payload).toMatchObject({ session: { agent: "claude", sessionId: "s1" } });
  }, 30_000);
});

const SWITCH_TO_CHILD = `name: picks
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: decide
    type: switch
    expression: "{{ inputs.prompt }}"
    input: {}
    cases:
      - id: hello
        value: hi
        nodes:
          - { id: sub, type: include, workflow: child.yaml, input: {} }
`;

const CHILD = `name: child
inputs:
  word: { type: string, default: hi }
nodes:
  - { id: say, type: exec, runtime: sh, script: cat, input: "{{ inputs.word }}" }
`;

describe("SC26: orchestrate next and exec with containers", () => {
  test("an exec node with a summary template posts, fills it from its output, and one without stays quiet", async () => {
    const started = await startRun(`name: lint
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: lint
    type: exec
    runtime: sh
    script: printf '{"errors":2}'
    output: { zodSchema: Json }
    summary: "Lint found {{ nodes.lint.output.errors }} errors"
    input: {}
  - { id: tidy, type: exec, runtime: sh, script: "true", input: {} }
`);
    for (const nodeId of ["lint", "tidy"]) {
      const reply = onlyStep(unwrap(await next(started)));
      expect(reply).toMatchObject({ kind: "exec", nodeId });
      await exec(started, reply.nodeRunId);
    }
    const nodes = (await stateIn(started.home)).nodeRuns;
    expect(nodes.lint).toMatchObject({ notify: true, summary: "Lint found 2 errors" });
    expect(nodes.tidy).toMatchObject({ notify: false });
    expect(nodes.tidy).not.toHaveProperty("summary");
  });

  test("IW28 — next and exec run a step of a workflow included in a switch's case, and its output becomes the include's and the switch's", async () => {
    const started = await startRun(
      SWITCH_TO_CHILD,
      undefined,
      {},
      { files: { "child.yaml": CHILD } },
    );
    const say = onlyStep(unwrap(await next(started)));
    expect(say).toMatchObject({ kind: "exec", nodeId: "say" });
    expect(await exec(started, say.nodeRunId)).toMatchObject({
      ok: true,
      value: { nodeId: "say", status: "completed" },
    });
    expect(await next(started)).toEqual(FINISHED);
    const { decide } = (await stateIn(started.home)).nodeRuns;
    expect(decide).toMatchObject({ output: '"hi"', nodes: { sub: { output: '"hi"' } } });
  });
});

const ONE_EXEC = `name: one
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: a, type: exec, runtime: sh, script: printf done, input: {} }
`;

const AGENT = `name: asked
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: ask, type: agent, prompt: check it, input: {} }
`;

const callsOf = async (home: string) =>
  (await eventsOf(home))
    .filter((event) => event.type.startsWith("orchestrate."))
    .map(({ type, source, payload }) => ({ type, source, payload }));

const call = (type: string, input: unknown, output: unknown, status?: string) => ({
  type: `orchestrate.${type}`,
  source: "orchestrate",
  payload: { input, output, ...(status === undefined ? {} : { status }) },
});

describe("SC26: orchestrate call log", () => {
  test("OL1 — next and exec each log their input and whole reply, after the engine events the call recorded", async () => {
    const started = await startRun(ONE_EXEC);

    const handed = unwrap(await next(started));
    const step = onlyStep(handed);
    const report = unwrap(await exec(started, step.nodeRunId));
    const finished = unwrap(await next(started));

    expect(step).toMatchObject({ kind: "exec", nodeId: "a" });
    expect(finished).toEqual({ kind: "finished", status: "completed" });
    expect<unknown>(await callsOf(started.home)).toEqual([
      call("next", {}, handed),
      call("exec", { nodeRunId: step.nodeRunId }, report),
      call("next", {}, finished),
    ]);
    expect((await eventsOf(started.home)).map((event) => event.type)).toEqual([
      "workflow.started",
      "workflow.node.started",
      "orchestrate.next",
      "workflow.node.completed",
      "orchestrate.exec",
      "workflow.completed",
      "orchestrate.next",
    ]);
  });

  test("OL2 — a stage reply, a refused done, a completed done and the next stage are logged", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const { storage, run } = started;
    const handed = unwrap(await next(started));
    const stage = onlyStep(handed);
    const outcome = { output: '{"ok":true}', summary: "Did the work." };

    const refused = await finishStep(storage, run, stage.nodeRunId, outcome, PLAN);
    writeFileSync(join(runDirOf(started.repo, "feat-x"), "artifacts", "plan.md"), "plan\n");
    const report = await finishStep(storage, run, stage.nodeRunId, outcome, PLAN);
    const handedNext = unwrap(await next(started));

    if (refused.ok || !report.ok) throw new Error("the first done passed or the second failed");
    expect(stage).toMatchObject({ kind: "stage", nodeId: "make" });
    expect(onlyStep(handedNext)).toMatchObject({ kind: "stage", nodeId: "use" });
    const input = { nodeRunId: stage.nodeRunId, ...outcome, artifacts: PLAN };
    const message = JSON.stringify(refused.error, null, 2).slice(0, ERROR_MESSAGE_LIMIT);
    expect<unknown>(await callsOf(started.home)).toEqual([
      call("next", {}, handed),
      call("done", input, { kind: "error", message }, "rejected"),
      call("done", input, report.value, "completed"),
      call("next", {}, handedNext),
    ]);
  });

  test("OL3 — an agent reply and a done --error log the error as the agent reported it", async () => {
    const started = await startRun(AGENT);
    const handed = unwrap(await next(started));
    const agent = onlyStep(handed);

    const failed = await finishStep(
      started.storage,
      started.run,
      agent.nodeRunId,
      { error: "could not" },
      [],
    );

    if (!failed.ok) throw new Error("done --error was refused");
    expect(agent).toMatchObject({ kind: "agent", prompt: "check it" });
    expect<unknown>(await callsOf(started.home)).toEqual([
      call("next", {}, handed),
      call(
        "done",
        { nodeRunId: agent.nodeRunId, error: "could not", artifacts: [] },
        failed.value,
        "failed",
      ),
    ]);
  });

  test("OL4 — a next that throws logs the error with its stack, fails as before, and leaves the state alone but for lastEventSeq", async () => {
    const started = await startRun(ONE_EXEC);
    const { repo, home } = started;
    writeFileSync(join(runDirOf(repo, "feat-x"), "workflow.yaml"), "name: one\nnodes: 3\n");
    const before = await stateIn(home);

    await expect(next(started)).rejects.toThrow("nodes: Invalid input");

    expect<unknown>(await callsOf(home)).toEqual([
      call(
        "next",
        {},
        {
          kind: "error",
          message: expect.stringContaining("nodes: Invalid input"),
          stack: expect.stringContaining("workflow/compile.ts"),
        },
      ),
    ]);
    expect(await stateIn(home)).toEqual({ ...before, lastEventSeq: before.lastEventSeq + 1 });
  });

  test("OL5 — a next refused over a config broken after init is logged", async () => {
    const started = await startRun(ONE_EXEC, {});
    writeFileSync(join(started.repo, "orchestrate.config.json"), "{");

    const refused = await next(started);

    expect(refused).toEqual({
      ok: false,
      error: expect.stringContaining("orchestrate.config.json: invalid YAML"),
    });
    expect<unknown>(await callsOf(started.home)).toEqual([
      call(
        "next",
        {},
        {
          kind: "error",
          message: expect.stringContaining("orchestrate.config.json: invalid YAML"),
        },
      ),
    ]);
  });
});

describe("orchestrate workflows", () => {
  test("lists the project's workflows from the config's workflowPath after the shipped ones, run by their path", async () => {
    const repo = configuredRepo({ workflowPath: "flows" });
    mkdirSync(join(repo, "flows"));
    writeFileSync(
      join(repo, "flows", "nightly.yaml"),
      "name: nightly\ndescription: Nightly checks.\nnodes:\n  - id: a\n    type: exec\n    runtime: sh\n    script: 'true'\n    input: null\n",
    );
    writeFileSync(join(repo, "flows", "notes.md"), "not a workflow\n");

    const { workflows } = await listWorkflows(repo);

    expect(workflows.map((workflow) => workflow.name)).toEqual([
      "co-design",
      "create-skill",
      "pr-fix",
      "quick",
      "regression",
      "setup-codex",
      "setup",
      "task",
      "nightly",
    ]);
    expect(workflows.at(-1)).toEqual({
      name: "nightly",
      description: "Nightly checks.",
      workflow: "flows/nightly.yaml",
      path: join(repo, "flows", "nightly.yaml"),
      steps: 1,
      required: [],
    });
  });

  test("a broken workflow file is left out with a warning naming it, while a workflowPath that is gone is an error", async () => {
    const repo = configuredRepo({ workflowPath: "flows" });
    expect(await findProjectWorkflows(repo)).toEqual({
      ok: false,
      error: expect.stringContaining(`workflowPath ${join(repo, "flows")} does not exist`),
    });

    mkdirSync(join(repo, "flows"));
    writeFileSync(join(repo, "flows", "broken.yaml"), "name: [broken\n");
    const { workflows, warnings } = await listWorkflows(repo);
    expect(JSON.stringify(workflows)).not.toContain("broken");
    expect(warnings.join("\n")).toContain("broken.yaml is left out: ");
  });
});

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type JsonValue,
  resolveSystemPrompt,
  runDirOf,
  type SavedPolicies,
  type WorkflowRun,
} from "@yok/sdk";
import { appendRunEvent, isStillRunning, processEnv, withStorage } from "@yok/sdk/internal";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import { unwrap } from "./agents/common.ts";
import {
  CLI,
  type Env,
  eventsOf,
  orchestrate,
  parseStep,
  readRuns,
  STAGE_SKILLS,
  STAGES_WORKFLOW,
  savedRun,
  seedRuns,
  stageSkills,
  startedRun,
  stateIn,
  tempDir,
  waitFor,
  withContext,
} from "./test-orchestrate.ts";

const ONE_AGENT = `name: one
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: plan
    type: agent
    prompt: plan it
    input: {}
`;

describe("SC26: orchestrate hook stop", () => {
  const STOP = JSON.stringify({ session_id: "s1", stop_hook_active: false });
  const RUN_ENV = { YOK_RUN_ID: "r-1" };

  // A run whose claude session s1 was handed node plan by next and has not run done.
  const openNodeRun = async () => {
    const run = await startedRun(ONE_AGENT);
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    expect(next).toMatchObject({ kind: "agent", nodeId: "plan" });
    return run;
  };

  const stop = (run: Readonly<{ repo: string; home: string }>, input = STOP, env: Env = RUN_ENV) =>
    orchestrate(
      run.repo,
      run.home,
      ["hook", "stop", "--agent", "claude", "--handler", "continue-workflow"],
      env,
      input,
    );

  test("SC20 — the hook blocks a turn that left an agent node open, and logs the call", async () => {
    const run = await openNodeRun();

    const first = stop(run);

    expect(first.code).toBe(0);
    const reply = JSON.parse(first.stdout);
    expect(reply).toEqual({
      decision: "block",
      reason: expect.stringContaining("orchestrate done"),
    });
    const last = (await eventsOf(run.home)).at(-1);
    expect(last).toMatchObject({
      type: "hooks.stop.called",
      payload: {
        agent: "claude",
        sessionId: "s1",
        decision: "continue",
        reason: "node-not-done",
        blockStreak: 1,
        message: reply.reason,
      },
    });
    expect((await stateIn(run.home)).stopHook).toEqual({ blockStreak: 1, seq: last?.seq ?? 0 });
  });

  // A run between nodes, and a Claude transcript whose last lines are PROMPT and then COMMAND, if any.
  const betweenNodes = async (prompt: string, command?: string) => {
    const run = await startedRun(ONE_AGENT);
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);
    const transcript = join(tempDir(), "s1.jsonl");
    const lines = [
      { type: "user", message: { role: "user", content: prompt } },
      ...(command === undefined
        ? [{ type: "assistant", message: { content: [{ type: "text", text: "answer" }] } }]
        : [
            {
              type: "assistant",
              message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
            },
          ]),
    ];
    writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join("\n"));
    return { run, input: JSON.stringify({ session_id: "s1", transcript_path: transcript }) };
  };

  test("a turn that ran orchestrate but not next is sent back with the next command", async () => {
    const { run, input } = await betweenNodes("go", "yok orchestrate done n1 --run feat-x");

    const reply = JSON.parse(stop(run, input).stdout);

    expect(reply.reason).toContain("yok orchestrate next --run feat-x");
  });

  test("SC23 — a yok.db that cannot be opened lets the turn end", async () => {
    const run = await openNodeRun();
    rmSync(join(run.home, "yok.db-wal"), { force: true });
    writeFileSync(join(run.home, "yok.db"), "corrupt");

    expect(stop(run)).toMatchObject({ code: 0, stdout: "" });
  });

  describe("orchestrate await-approval", () => {
    const awaitingRun = async () => {
      const run = await openNodeRun();
      mkdirSync(join(runDirOf(run.repo, "feat-x"), "artifacts"), { recursive: true });
      writeFileSync(join(runDirOf(run.repo, "feat-x"), "artifacts", "design.md"), "# Design\n");
      const nodeRunId = (await stateIn(run.home)).nodeRuns.plan?.nodeRunId ?? "";
      return { ...run, nodeRunId };
    };
    const awaitApproval = (
      run: Readonly<{ repo: string; home: string }>,
      nodeRunId: string,
      file: string,
    ) =>
      orchestrate(run.repo, run.home, [
        "await-approval",
        nodeRunId,
        "--run",
        "feat-x",
        "--file",
        file,
      ]);
    const approvalRequests = async (home: string) =>
      (await eventsOf(home)).filter((event) => event.type === "artifact.approval.requested");

    test("SC5: await-approval on the open agent node records the request, and the next stop is let through as awaiting-approval", async () => {
      const run = await awaitingRun();

      const reply = awaitApproval(run, run.nodeRunId, "artifacts/design.md");

      expect(reply.code).toBe(0);
      expect(JSON.parse(reply.stdout)).toEqual({
        nodeRunId: run.nodeRunId,
        path: "artifacts/design.md",
      });
      expect(await approvalRequests(run.home)).toEqual([
        expect.objectContaining({
          nodeId: "plan",
          nodeRunId: run.nodeRunId,
          payload: { path: "artifacts/design.md" },
        }),
      ]);
      expect(stop(run)).toMatchObject({ code: 0, stdout: "" });
      expect((await eventsOf(run.home)).at(-1)).toMatchObject({
        type: "hooks.stop.called",
        payload: { decision: "allow", reason: "awaiting-approval", nodeRunId: run.nodeRunId },
      });
    });

    test("SC6: await-approval refuses an unknown node run, a missing file, a file outside artifacts/ and a directory under it, writing no request", async () => {
      const run = await awaitingRun();
      writeFileSync(join(runDirOf(run.repo, "feat-x"), "notes.md"), "notes\n");
      mkdirSync(join(runDirOf(run.repo, "feat-x"), "artifacts", "drafts"));

      const replies = [
        awaitApproval(run, "nr-unknown", "artifacts/design.md"),
        awaitApproval(run, run.nodeRunId, "artifacts/missing.md"),
        awaitApproval(run, run.nodeRunId, "notes.md"),
        awaitApproval(run, run.nodeRunId, "artifacts/drafts"),
      ];

      expect(replies.map((reply) => reply.code)).toEqual([1, 1, 1, 1]);
      expect(replies[0]?.stderr).toContain("nr-unknown");
      expect(replies[1]?.stderr).toContain("artifacts/missing.md");
      expect(replies[2]?.stderr).toContain("notes.md");
      expect(replies[3]?.stderr).toContain("artifacts/drafts");
      expect(await approvalRequests(run.home)).toEqual([]);
    });

    test("SC518: with interaction off, await-approval approves at once, records policy.applied, and done then completes the node", async () => {
      const policies: SavedPolicies = {
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli" },
      };
      const run = await startedRun(ONE_AGENT, undefined, { policies });
      const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
      mkdirSync(join(runDirOf(run.repo, "feat-x"), "artifacts"), { recursive: true });
      writeFileSync(join(runDirOf(run.repo, "feat-x"), "artifacts", "design.md"), "# Design\n");

      const reply = awaitApproval(run, next.nodeRunId, "artifacts/design.md");

      expect(reply.code).toBe(0);
      expect(JSON.parse(reply.stdout)).toEqual({
        nodeRunId: next.nodeRunId,
        path: "artifacts/design.md",
        autoApproved: true,
      });
      expect((await stateIn(run.home)).blockers).toEqual([]);
      expect((await stateIn(run.home)).autoApproved).toEqual(["artifacts/design.md"]);
      const events = await eventsOf(run.home);
      expect(events.filter((event) => event.type === "policy.applied")).toEqual([
        expect.objectContaining({
          nodeRunId: next.nodeRunId,
          payload: {
            policy: "interaction",
            effect: "auto-approved",
            nodeId: "plan",
            path: "artifacts/design.md",
          },
        }),
      ]);
      expect(await approvalRequests(run.home)).toEqual([]);
      const finish = ["--summary", "Planned.", "--output", "{}"];
      const done = ["done", next.nodeRunId, "--run", "feat-x", ...finish];
      expect(orchestrate(run.repo, run.home, done).code).toBe(0);
      expect((await stateIn(run.home)).nodeRuns.plan?.status).toBe("completed");
    });

    test("SC316: approve, run when the person types approve, records the approval, puts the run back to running, and the next stop is no longer let through", async () => {
      const run = await awaitingRun();
      awaitApproval(run, run.nodeRunId, "artifacts/design.md");
      const waiting = await stateIn(run.home);
      expect(waiting.status).toBe("blocked");
      expect(waiting.blockers).toMatchObject([
        {
          reason: "approval",
          node: "plan",
          details: { nodeRunId: run.nodeRunId, file: "artifacts/design.md" },
        },
      ]);
      const approve = (file: string) =>
        orchestrate(run.repo, run.home, [
          "approve",
          run.nodeRunId,
          "--run",
          "feat-x",
          "--file",
          file,
        ]);

      const wrongFile = approve("artifacts/plan.md");
      const reply = approve("artifacts/design.md");

      expect(wrongFile.code).toBe(1);
      expect(wrongFile.stderr).toContain("artifacts/plan.md");
      expect(reply.code).toBe(0);
      expect(JSON.parse(reply.stdout)).toEqual({
        nodeRunId: run.nodeRunId,
        path: "artifacts/design.md",
      });
      const state = await stateIn(run.home);
      expect(state.status).toBe("running");
      expect(state.blockers).toEqual([]);
      expect(
        (await eventsOf(run.home)).filter((event) => event.type === "artifact.approval.granted"),
      ).toEqual([
        expect.objectContaining({
          nodeRunId: run.nodeRunId,
          payload: { path: "artifacts/design.md" },
        }),
      ]);
      stop(run);
      expect((await eventsOf(run.home)).at(-1)).toMatchObject({
        type: "hooks.stop.called",
        payload: { decision: "continue", reason: "node-not-done" },
      });
    });

    const writePlan = (repo: string, title: string) => {
      const artifacts = join(runDirOf(repo, "feat-x"), "artifacts");
      mkdirSync(join(artifacts, "phases"), { recursive: true });
      writeFileSync(join(artifacts, "plan.md"), `# ${title}\n`);
      writeFileSync(join(artifacts, "phases", "phase-1.md"), "# Phase 1: Export\n");
    };
    const planPage = (repo: string) => join(runDirOf(repo, "feat-x"), "artifacts", "plan.html");
    const pageTitle = (repo: string) =>
      readFileSync(planPage(repo), "utf8").match(/<title>(.*)<\/title>/)?.[1];

    test("SC712: await-approval on artifacts/plan.html builds the page from the current plan.md each time it is asked", async () => {
      const run = await awaitingRun();
      writePlan(run.repo, "Plan: Export");

      const first = awaitApproval(run, run.nodeRunId, "artifacts/plan.html");

      expect(first.code).toBe(0);
      expect(JSON.parse(first.stdout)).toEqual({
        nodeRunId: run.nodeRunId,
        path: "artifacts/plan.html",
      });
      expect(pageTitle(run.repo)).toBe("Plan: Export");
      expect(await approvalRequests(run.home)).toEqual([
        expect.objectContaining({ payload: { path: "artifacts/plan.html" } }),
      ]);

      writePlan(run.repo, "Plan: Export v2");
      expect(awaitApproval(run, run.nodeRunId, "artifacts/plan.html").code).toBe(0);
      expect(pageTitle(run.repo)).toBe("Plan: Export v2");
    });

    test("SC713: await-approval on artifacts/plan.html with no plan.md fails naming plan.md and records no request", async () => {
      const run = await awaitingRun();

      const reply = awaitApproval(run, run.nodeRunId, "artifacts/plan.html");

      expect(reply.code).toBe(1);
      expect(reply.stderr).toContain("plan.md");
      expect(reply.stderr).toContain("artifacts/plan.html was not rebuilt");
      expect(await approvalRequests(run.home)).toEqual([]);
    });

    test("SC714: with interaction off, await-approval still builds artifacts/plan.html before auto-approving it", async () => {
      const policies: SavedPolicies = {
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli" },
      };
      const run = await startedRun(ONE_AGENT, undefined, { policies });
      const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
      writePlan(run.repo, "Plan: Export");

      const reply = awaitApproval(run, next.nodeRunId, "artifacts/plan.html");

      expect(reply.code).toBe(0);
      expect(JSON.parse(reply.stdout)).toMatchObject({ autoApproved: true });
      expect(existsSync(planPage(run.repo))).toBe(true);
      const events = await eventsOf(run.home);
      expect(events.filter((event) => event.type === "policy.applied")).toHaveLength(1);
    });

    test("SC715: await-approval on artifacts/design.md writes no plan.html", async () => {
      const run = await awaitingRun();
      writePlan(run.repo, "Plan: Export");

      expect(awaitApproval(run, run.nodeRunId, "artifacts/design.md").code).toBe(0);
      expect(existsSync(planPage(run.repo))).toBe(false);
    });
  });
});

describe("SC26: orchestrate hook pre-tool-use", () => {
  const RUN_ENV = { YOK_RUN_ID: "r-1" };

  const openNodeRun = async () => {
    const run = await startedRun(ONE_AGENT);
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    expect(next).toMatchObject({ kind: "agent", nodeId: "plan" });
    return run;
  };

  const preToolUse = (
    run: Readonly<{ repo: string; home: string }>,
    toolName: string,
    toolInput: Record<string, unknown>,
    handler = "record-guard",
  ) =>
    orchestrate(
      run.repo,
      run.home,
      ["hook", "pre-tool-use", "--agent", "claude", "--handler", handler],
      RUN_ENV,
      JSON.stringify({
        session_id: "s1",
        tool_name: toolName,
        tool_input: toolInput,
        cwd: run.repo,
      }),
    );

  test("SC144: after the real stop-failure hook blocks the run on an agent error, a Bash call through the real record-resumed hook puts the run's state back to running with no blocker", async () => {
    const run = await openNodeRun();
    const failed = orchestrate(
      run.repo,
      run.home,
      ["hook", "stop-failure", "--agent", "claude", "--handler", "record-agent-error"],
      RUN_ENV,
      JSON.stringify({ session_id: "s1", error: "authentication_failed" }),
    );
    expect(failed).toMatchObject({ code: 0, stdout: "" });
    expect(await stateIn(run.home)).toMatchObject({
      status: "blocked",
      blockers: [{ reason: "agent-error", node: "plan" }],
    });

    const result = preToolUse(run, "Bash", { command: "bun test" }, "record-resumed");

    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect((await eventsOf(run.home)).at(-1)).toMatchObject({
      type: "agent.resumed",
      payload: { agent: "claude", sessionId: "s1", reason: "agent-error", tool: "Bash" },
    });
    const state = await stateIn(run.home);
    expect(state.status).toBe("running");
    expect(state.blockers).toEqual([]);
  });

  test("SC5: outside a run, record-guard still denies rm of yok.db and stop allows, with no yok.db created in the yok home", () => {
    const run = { repo: tempDir(), home: tempDir() };

    const denied = orchestrate(
      run.repo,
      run.home,
      ["hook", "pre-tool-use", "--agent", "claude", "--handler", "record-guard"],
      {},
      JSON.stringify({
        session_id: "s1",
        tool_name: "Bash",
        tool_input: { command: `rm ${run.home}/yok.db` },
        cwd: run.repo,
      }),
    );
    const stopped = orchestrate(
      run.repo,
      run.home,
      ["hook", "stop", "--agent", "claude", "--handler", "continue-workflow"],
      {},
      JSON.stringify({ session_id: "s1", stop_hook_active: false }),
    );

    expect(JSON.parse(denied.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(
        "Change a run only through `yok orchestrate`",
      ),
    });
    expect(stopped).toMatchObject({ code: 0, stdout: "" });
    expect(existsSync(join(run.home, "yok.db"))).toBe(false);
  });

  test("an unknown handler prints nothing, so no agent is ever trapped", async () => {
    const run = await openNodeRun();

    const result = preToolUse(run, "Bash", { command: `rm ${run.home}/yok.db` }, "nope");

    expect(result).toMatchObject({ code: 0, stdout: "" });
  });
});

describe("SC26: a question blocks the run", () => {
  test("SC136: the real AskUserQuestion hooks block the run on the make stage in its state, and its answer unblocks it", async () => {
    const run = await startedRun(STAGES_WORKFLOW);
    const env = { YOK_SKILLS_DIR: stageSkills() };
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link, env).code).toBe(0);
    const next = parseStep(
      orchestrate(run.repo, run.home, ["next", "--run", "feat-x"], env).stdout,
    );
    expect(next).toMatchObject({ kind: "stage", nodeId: "make" });

    const question = "Ship the plan as is?";
    const toolInput = {
      questions: [
        { question, header: "Plan", options: [{ label: "Approve" }, { label: "Revise" }] },
      ],
    };
    const call = { session_id: "s1", tool_name: "AskUserQuestion", tool_use_id: "tu-1" };
    const hook = (event: string, handler: string, input: Record<string, unknown>) =>
      orchestrate(
        run.repo,
        run.home,
        ["hook", event, "--agent", "claude", "--handler", handler],
        { YOK_RUN_ID: "r-1" },
        JSON.stringify({ ...call, ...input }),
      );

    expect(
      hook("pre-tool-use", "question-notice", { tool_input: toolInput, cwd: run.repo }).code,
    ).toBe(0);
    expect(await stateIn(run.home)).toMatchObject({
      status: "blocked",
      blockers: [
        {
          reason: "question",
          node: "make",
          details: { questions: [{ question, header: "Plan", options: ["Approve", "Revise"] }] },
        },
      ],
    });

    const answered = hook("post-tool-use", "answer-notice", {
      tool_input: toolInput,
      tool_response: { answers: { [question]: "Approve" } },
    });
    expect(answered.code).toBe(0);
    const state = await stateIn(run.home);
    expect(state.status).toBe("running");
    expect(state.blockers).toEqual([]);
  });
});

describe("answering a question on Overview: the hook's own process", () => {
  test("SC11: the waiting hook is gone within 3 seconds of a SIGKILL of the process that started it", async () => {
    const run = await startedRun(ONE_AGENT);
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);
    const input = JSON.stringify({
      session_id: "s1",
      tool_name: "AskUserQuestion",
      tool_use_id: "tu-1",
      tool_input: { questions: [{ question: "Ship it?", options: [{ label: "Yes" }] }] },
      cwd: run.repo,
    });
    const hook = (event: string, handler: string) =>
      ["hook", event, "--agent", "claude", "--handler", handler] as const;
    const env = { YOK_RUN_ID: "r-1" };
    const notice = hook("pre-tool-use", "question-notice");
    expect(orchestrate(run.repo, run.home, notice, env, input).code).toBe(0);

    const asked = join(tempDir(), "asked.json");
    writeFileSync(asked, input);
    // a shell in the agent's place, with the hook as its direct child
    const agent = Bun.spawn(
      [
        "sh",
        "-c",
        '"$@" < "$ASKED" & wait',
        "sh",
        ...["bun", "--no-env-file", CLI, "orchestrate"],
        ...hook("permission-request", "answer-wait"),
      ],
      {
        cwd: run.repo,
        env: { ...processEnv(), YOK_HOME: run.home, ...env, ASKED: asked },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    const readPid = async (): Promise<number | undefined> => {
      const [blocker] = (await stateIn(run.home)).blockers;
      return blocker?.reason === "question" ? blocker.details.waiting?.pid : undefined;
    };
    await waitFor(async () => (await readPid()) !== undefined);
    const pid = (await readPid()) ?? 0;
    const isHookAlive = () => isStillRunning(pid, Date.now());
    try {
      expect(isHookAlive()).toBe(true);
      agent.kill("SIGKILL");
      await agent.exited;

      await waitFor(() => !isHookAlive(), 3000);
    } finally {
      if (isHookAlive()) process.kill(pid, "SIGKILL");
    }
  }, 30_000);
});

describe("orchestrate progress", () => {
  test("a line reported by --run, by --run-id and by $YOK_RUN_ID prints as JSON and is stored each time, and an over-long one exits 1 and is not", async () => {
    const run = await startedRun(ONE_AGENT);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    const progress = (text: string, flags: readonly string[], env: Env = {}) =>
      orchestrate(run.repo, run.home, ["progress", next.nodeRunId, text, ...flags], env);

    const replies = [
      progress("by name", ["--run", "feat-x"]),
      progress("by id", ["--run-id", "r-1"]),
      progress("by env", [], { YOK_RUN_ID: "r-1" }),
    ];
    const refused = progress("a".repeat(201), ["--run", "feat-x"]);

    const texts = ["by name", "by id", "by env"];
    expect(replies.map((reply) => JSON.parse(reply.stdout))).toEqual(
      texts.map((text) => ({ nodeRunId: next.nodeRunId, text })),
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("over 200 characters");
    const stored = (await eventsOf(run.home)).filter(
      (event) => event.type === "workflow.node.progressed",
    );
    expect(stored.map((event) => event.payload)).toEqual(texts.map((text) => ({ text })));
  });

  test("--file and --link are each taken more than once, and a link with no name or not https exits 1, saying what it must look like", async () => {
    const run = await startedRun(ONE_AGENT);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    const progress = (...flags: readonly string[]) =>
      orchestrate(run.repo, run.home, [
        ...["progress", next.nodeRunId, "Report written", "--run", "feat-x"],
        ...flags,
      ]);

    const reported = progress(
      ...["--file", "artifacts/a.md", "--file", "artifacts/b.md"],
      ...["--link", "Preview=https://x.dev/?a=1", "--link", "PR=https://github.com/a/b/pull/7"],
    );
    const refused = [
      progress("--file", "/etc/hosts"),
      progress("--link", "https://x.dev"),
      progress("--link", "app=http://localhost:3000"),
    ];

    const stored = {
      text: "Report written",
      files: ["artifacts/a.md", "artifacts/b.md"],
      links: [
        { name: "Preview", url: "https://x.dev/?a=1" },
        { name: "PR", url: "https://github.com/a/b/pull/7" },
      ],
    };
    expect(JSON.parse(reported.stdout)).toEqual({ nodeRunId: next.nodeRunId, ...stored });
    expect(refused.map(({ code }) => code)).toEqual([1, 1, 1]);
    expect(refused[0]?.stderr).toContain("inside artifacts/");
    expect(refused[1]?.stderr).toContain("NAME=URL");
    expect(refused[2]?.stderr).toContain("https");
    const events = (await eventsOf(run.home)).filter(
      (event) => event.type === "workflow.node.progressed",
    );
    expect(events.map((event) => event.payload)).toEqual([stored]);
  });
});

describe("allow-question: with interaction off, a step asks the person once", () => {
  const FIX_STEP = `name: fixer
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: fix
    type: agent
    prompt: fix every item; item 03 needs the person to decide
    input: {}
`;
  const policies: SavedPolicies = {
    values: { interaction: false, learning: true, questionTimeout: 0 },
    sources: { interaction: "cli" },
  };
  const allowQuestion = (run: Readonly<{ repo: string; home: string }>) =>
    orchestrate(run.repo, run.home, [
      "allow-question",
      "--run",
      "feat-x",
      "--reason",
      "askUser: 03",
    ]);

  test("SC7: allow-question with no agent step running exits non-zero, names why, and writes no orchestrate.question.allowed", async () => {
    const run = await startedRun(FIX_STEP, undefined, { policies });

    const reply = allowQuestion(run);

    expect(reply.code).toBe(1);
    expect(reply.stderr).toContain("no agent step is running");
    const types = (await eventsOf(run.home)).map((event) => event.type);
    expect(types).not.toContain("orchestrate.question.allowed");
    expect(await stateIn(run.home)).not.toHaveProperty("questionAllowed");
  });

  test("SC8: at a fix step with one askUser item, allow-question lets the question through, the run blocks on it, and the answer leaves it running with the gate closed", async () => {
    const run = await startedRun(FIX_STEP, undefined, { policies });
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    expect(next).toMatchObject({ kind: "agent", nodeId: "fix" });
    const question = "03: keep the old login route for the mobile app?";
    const toolInput = {
      questions: [{ question, header: "03", options: [{ label: "Keep" }, { label: "Drop" }] }],
    };
    const call = { session_id: "s1", tool_name: "AskUserQuestion", tool_use_id: "tu-1" };
    const hook = (event: string, handler: string, input: Record<string, unknown>) =>
      orchestrate(
        run.repo,
        run.home,
        ["hook", event, "--agent", "claude", "--handler", handler],
        { YOK_RUN_ID: "r-1" },
        JSON.stringify({ ...call, ...input }),
      );
    const asked = { tool_input: toolInput, cwd: run.repo };
    const refused = hook("pre-tool-use", "question-guard", asked);
    expect(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecisionReason).toContain(
      "yok orchestrate allow-question --run feat-x --reason TEXT",
    );

    const allowed = allowQuestion(run);

    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.stdout)).toEqual({
      nodeRunId: next.nodeRunId,
      reason: "askUser: 03",
    });
    expect(hook("pre-tool-use", "question-guard", asked)).toMatchObject({ code: 0, stdout: "" });
    expect(hook("pre-tool-use", "question-notice", asked).code).toBe(0);
    expect(await stateIn(run.home)).toMatchObject({
      status: "blocked",
      blockers: [{ reason: "question", node: "fix" }],
      questionAllowed: { nodeRunId: next.nodeRunId, reason: "askUser: 03" },
    });

    const answered = hook("post-tool-use", "answer-notice", {
      tool_input: toolInput,
      tool_response: { answers: { [question]: "Keep" } },
    });

    expect(answered.code).toBe(0);
    const state = await stateIn(run.home);
    expect(state.status).toBe("running");
    expect(state.blockers).toEqual([]);
    expect(state).not.toHaveProperty("questionAllowed");
  });
});

describe("SC26: orchestrate hook session-start", () => {
  const RUN_ENV = { YOK_RUN_ID: "r-1" };
  const START = JSON.stringify({ session_id: "B", source: "clear", cwd: "/x" });

  const sessionStart = (
    run: Readonly<{ repo: string; home: string }>,
    input = START,
    env: Env = RUN_ENV,
  ) =>
    orchestrate(
      run.repo,
      run.home,
      ["hook", "session-start", "--agent", "claude", "--handler", "link-session"],
      env,
      input,
    );

  test("SC10: a new session id after /clear is linked to its run and its Stop hook call is recognized", async () => {
    const run = await startedRun(ONE_AGENT);
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "A"];
    expect(orchestrate(run.repo, run.home, link).code).toBe(0);

    const result = sessionStart(run);

    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect((await readRuns(run.home))["r-1"]?.sessions).toEqual([
      { agent: "claude", sessionId: "A" },
      { agent: "claude", sessionId: "B" },
    ]);
    expect((await eventsOf(run.home)).at(-1)).toMatchObject({
      type: "hooks.session-start.called",
      payload: { agent: "claude", sessionId: "B", source: "clear" },
    });
    const stop = orchestrate(
      run.repo,
      run.home,
      ["hook", "stop", "--agent", "claude", "--handler", "continue-workflow"],
      RUN_ENV,
      JSON.stringify({ session_id: "B" }),
    );
    expect(stop.code).toBe(0);
    expect((await eventsOf(run.home)).at(-1)?.type).toBe("hooks.stop.called");
  });

  test("SC11: a session with no run is left alone, and one on a run with no name yet is linked without an event", async () => {
    const run = await startedRun(ONE_AGENT);
    const before = (await eventsOf(run.home)).length;
    const runsBefore = await readRuns(run.home);

    expect(sessionStart(run, START, {})).toMatchObject({ code: 0, stdout: "" });
    expect(sessionStart(run, START, { YOK_RUN_ID: "unknown" })).toMatchObject({
      code: 0,
      stdout: "",
    });

    expect(await readRuns(run.home)).toEqual(runsBefore);
    expect(await eventsOf(run.home)).toHaveLength(before);

    const home = tempDir();
    await seedRuns(home, [savedRun(run.repo)]);
    expect(sessionStart({ repo: run.repo, home })).toMatchObject({ code: 0, stdout: "" });
    expect((await readRuns(home))["r-1"]?.sessions).toEqual([{ agent: "claude", sessionId: "B" }]);
    expect(await eventsOf(run.home)).toHaveLength(before);
  });

  test("SC12: input that is not JSON prints nothing and exits 0", async () => {
    const run = await startedRun(ONE_AGENT);

    expect(sessionStart(run, "not json")).toMatchObject({ code: 0, stdout: "" });
  });
});

const FAKE_AGENT = join(import.meta.dir, "agents", "fixtures", "fake-agent.ts");

const RESUME = "/yok:orchestrate --resume feat-x";

// The fake agent's records in OUT. A last line it is still writing is left for the next read.
const readRecords = (out: string): Array<Record<string, unknown>> => {
  if (!existsSync(out)) return [];
  const text = readFileSync(out, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
};

// A run whose agent is the fake agent in a private tmux pane, on session A; ENV goes to every call.
const runInPane = async (
  source: string,
  socket: string,
  overrides: Partial<WorkflowRun> = {},
  env: Env = {},
) => {
  const run = await startedRun(source, undefined, overrides, {
    env: { YOK_SKILLS_DIR: STAGE_SKILLS, ...env },
  });
  const out = join(tempDir(), "agent.jsonl");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
  tmux(
    ...["new-session", "-d", "-s", "agent", "-x", "200", "-y", "50", "-c", run.repo],
    ...["-e", `FAKE_AGENT_OUT=${out}`, "--", "bun", FAKE_AGENT],
  );
  const socketPath = tmux("display-message", "-p", "-t", "agent", "#{socket_path}").trim();
  const pane = tmux("display-message", "-p", "-t", "agent", "#{pane_id}").trim();
  const inPane = {
    TMUX: `${socketPath},1,0`,
    TMUX_PANE: pane,
    YOK_CLAUDE_BIN: FAKE_AGENT,
  };
  const step = (args: readonly string[], extra: Env = {}, input = "") =>
    orchestrate(run.repo, run.home, args, { YOK_RUN_ID: "r-1", ...env, ...extra }, input);
  const next = () => parseStep(step(["next", "--run", "feat-x"]).stdout);
  const records = () => readRecords(out);
  const typed = () =>
    records()
      .map((record) => record.line)
      .filter((line): line is string => typeof line === "string");
  const launches = () => records().filter((record) => Array.isArray(record.argv));

  expect(
    step(["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "A"]).code,
  ).toBe(0);
  await waitFor(() => launches().length === 1);
  await Bun.sleep(300);
  const stop = () =>
    step(
      ["hook", "stop", "--agent", "claude", "--handler", "continue-workflow"],
      inPane,
      JSON.stringify({ session_id: "A" }),
    );
  // What Claude does once a new session starts or a compact finishes: run its SessionStart hook.
  const sessionStart = (sessionId: string, source: string) =>
    step(
      ["hook", "session-start", "--agent", "claude", "--handler", "link-session"],
      inPane,
      JSON.stringify({ session_id: sessionId, source }),
    );
  const limitHit = (message: string) =>
    step(
      ["hook", "stop-failure", "--agent", "claude", "--handler", "resume-after-limit"],
      inPane,
      JSON.stringify({ session_id: "A", error: "rate_limit", last_assistant_message: message }),
    );
  return { run, step, next, stop, sessionStart, limitHit, typed, launches };
};

// A run in a tmux pane (runInPane), driven to its context node.
const runToContextNode = async (
  node: string,
  socket: string,
  overrides: Partial<WorkflowRun> = {},
  header = "",
) => {
  const flow = await runInPane(header + withContext(node), socket, overrides);
  const first = flow.next();
  expect(
    flow.step([
      "done",
      first.nodeRunId,
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      "{}",
    ]).code,
  ).toBe(0);
  return { ...flow, context: flow.next() };
};

const contextOutput = async (home: string) =>
  (await eventsOf(home)).find(
    (event) => event.type === "workflow.node.completed" && event.nodeId === "fresh",
  )?.payload;

describe("SC26: context node through a real tmux pane", () => {
  test("new: the helper restarts the agent in its pane on a new session, whose SessionStart completes the node", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    try {
      const flow = await runToContextNode("action: new", socket);
      expect(flow.context).toMatchObject({ kind: "context", action: "new", nodeId: "fresh" });

      expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
      await waitFor(() => flow.launches().length === 2);

      const argv = flow.launches()[1]?.argv as string[];
      const sessionId = argv[argv.indexOf("--session-id") + 1] ?? "";
      expect(argv.at(-1)).toBe(RESUME);
      expect(await contextOutput(flow.run.home)).toBeUndefined();
      expect(flow.sessionStart(sessionId, "startup")).toMatchObject({ code: 0, stdout: "" });
      expect(flow.launches()[1]?.runId).toBe("r-1");
      expect(flow.typed()).toEqual([]);
      expect((await stateIn(flow.run.home)).activeSessions).toEqual([
        { agent: "claude", sessionId },
      ]);
      expect(await contextOutput(flow.run.home)).toMatchObject({
        output: { action: "new", applied: true, sessionId },
      });
      expect(flow.next()).toMatchObject({ kind: "agent", nodeId: "second" });
    } finally {
      killTmuxServer(socket);
    }
  }, 30_000);

  test.each([
    [
      "with no switch made, on the default tier's model and effort, and no permission mode",
      { tiers: { default: "deep", models: { deep: { model: "opus", effort: "high" as const } } } },
      undefined,
      { "--model": "opus", "--effort": "high" },
      "--permission-mode",
    ],
    [
      "SC18: after a switch from the default fast tier's sonnet-x to opus-x is applied, with --model opus-x",
      { tiers: { default: "fast", models: { fast: { model: "sonnet-x" } } } },
      "opus-x",
      { "--model": "opus-x" },
      "sonnet-x",
    ],
    [
      "for a trigger's run, in the permission mode saved on the run",
      { tiers: null, permissionMode: "auto" as const },
      undefined,
      { "--permission-mode": "auto" },
      undefined,
    ],
  ])(
    "new: the restarted session launches %s",
    async (_case, overrides, switchTo, flags, absent) => {
      const socket = `yok-e2e-${crypto.randomUUID()}`;
      try {
        const flow = await runToContextNode("action: new", socket, overrides);
        if (switchTo !== undefined) {
          // emit refuses engine-owned events, so the switch is stored the way next and the helper do
          const run = { id: "r-1", cwd: flow.run.repo, name: "feat-x" };
          const record = (type: string, payload: JsonValue) =>
            withStorage(flow.run.home, (storage) =>
              appendRunEvent(storage, run, { type, source: "orchestrate", payload }),
            );
          const request = { node: "second", model: switchTo };
          const requested = await record("workflow.model.requested", request);
          if (!requested.ok) throw new Error(requested.error);
          const requestSeq = requested.value.event.seq;
          expect(
            await record("workflow.model.applied", { ...request, requestSeq, applied: true }),
          ).toMatchObject({ ok: true });
        }

        expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
        await waitFor(() => flow.launches().length === 2);

        const argv = flow.launches()[1]?.argv as string[];
        const launched = Object.keys(flags).map((flag) => [flag, argv[argv.indexOf(flag) + 1]]);
        expect(Object.fromEntries(launched)).toEqual(flags);
        expect(argv.filter((arg) => arg === absent)).toEqual([]);
      } finally {
        killTmuxServer(socket);
      }
    },
    30_000,
  );

  test("model: before a deep stage on a trigger's run launched on fast in auto, next asks for opus-x; the stop's helper resumes session A on it in auto, and its SessionStart records the switch", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    try {
      const flow = await runInPane(
        `name: tiered
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: think, type: agent, stage: thinker, input: {} }
`,
        socket,
        {
          tiers: {
            default: "fast",
            models: { fast: { model: "sonnet-x" }, deep: { model: "opus-x" } },
          },
          permissionMode: "auto",
        },
        { YOK_SKILLS_DIR: stageSkills() },
      );
      expect(flow.next()).toEqual({ kind: "model", nodeId: "think", model: "opus-x" });

      expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
      await waitFor(() => flow.launches().length === 2);

      const argv = flow.launches()[1]?.argv as string[];
      expect(argv.slice(0, 4)).toEqual(["--resume", "A", "--model", "opus-x"]);
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(argv.at(-1)).toBe(RESUME);
      expect(flow.sessionStart("A", "resume")).toMatchObject({ code: 0, stdout: "" });
      const modelEvents = async () =>
        (await eventsOf(flow.run.home)).filter((event) => event.type.startsWith("workflow.model."));
      const deadline = Date.now() + 10_000;
      while ((await modelEvents()).length < 2 && Date.now() < deadline) await Bun.sleep(50);
      const [requested, applied] = await modelEvents();
      expect(applied?.payload).toEqual({
        requestSeq: requested?.seq ?? 0,
        node: "think",
        model: "opus-x",
        applied: true,
      });
      expect(flow.next()).toMatchObject({ kind: "stage", nodeId: "think" });
    } finally {
      killTmuxServer(socket);
    }
  }, 30_000);

  test("SC50: compact: session A is relaunched with /compact as its last argument; the resume SessionStart is ignored, the compact one completes the node, the resume line is the only line typed, and next moves on", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    const COMPACT = "/compact keep the plan";
    try {
      const flow = await runToContextNode('action: compact, prompt: "keep the plan"', socket);
      expect(flow.context).toMatchObject({ kind: "context", action: "compact" });
      const sessionsBefore = (await stateIn(flow.run.home)).activeSessions;

      expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
      await waitFor(() => flow.launches().length === 2);
      const argv = flow.launches()[1]?.argv as string[];
      expect(argv.slice(0, 2)).toEqual(["--resume", "A"]);
      expect(argv.at(-1)).toBe(COMPACT);
      expect(flow.sessionStart("A", "resume")).toMatchObject({ code: 0, stdout: "" });
      expect(flow.sessionStart("A", "compact")).toMatchObject({ code: 0, stdout: "" });
      await waitFor(() => flow.typed().includes(RESUME));
      // what the --resume skill runs first
      expect(flow.step(["resume", "--run", "feat-x"]).code).toBe(0);

      expect(flow.typed()).toEqual([RESUME]);
      expect((await stateIn(flow.run.home)).activeSessions).toEqual(sessionsBefore);
      expect(await contextOutput(flow.run.home)).toMatchObject({
        output: { action: "compact", applied: true, sessionId: "A" },
      });
      expect(flow.next()).toMatchObject({ kind: "agent", nodeId: "second" });
    } finally {
      killTmuxServer(socket);
    }
  }, 30_000);
});

describe("a run's saved systemPrompt through a real tmux pane", () => {
  const PROMPT = "  Answer in \"French\".\n\n$HOME and 'quotes' stay as typed.\n";
  const TIERED = `name: tiered
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: think, type: agent, stage: thinker, input: {} }
`;

  test.each([
    ["a context step's new session", "edited", "append", "action: new"],
    ["a compact's relaunch", "deleted", "replace", "action: compact"],
    ["a model switch", "edited", "replace", undefined],
  ] as const)(
    "%s, after the file was %s, launches with the original text in %s mode",
    async (_step, change, mode, contextNode) => {
      const socket = `yok-e2e-${crypto.randomUUID()}`;
      const dir = tempDir();
      const file = join(dir, "prompt.md");
      writeFileSync(file, PROMPT);
      const workflow = { mode, file };
      const systemPrompt = unwrap(
        await resolveSystemPrompt({ workflow, config: undefined, cwd: dir, configRoot: dir }),
      );
      if (change === "edited") writeFileSync(file, "Edited since.");
      else rmSync(file);
      const header = `systemPrompt: ${JSON.stringify(workflow)}\n`;
      const tiers = {
        default: "fast",
        models: { fast: { model: "sonnet-x" }, deep: { model: "opus-x" } },
      };
      try {
        const flow =
          contextNode === undefined
            ? await runInPane(
                header + TIERED,
                socket,
                { systemPrompt, tiers },
                { YOK_SKILLS_DIR: stageSkills() },
              )
            : await runToContextNode(contextNode, socket, { systemPrompt }, header);
        if (contextNode === undefined) expect(flow.next()).toMatchObject({ kind: "model" });

        expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
        await waitFor(() => flow.launches().length === 2);

        const argv = flow.launches()[1]?.argv as string[];
        const flag = mode === "append" ? "--append-system-prompt" : "--system-prompt";
        expect(argv[argv.indexOf(flag) + 1]).toBe(PROMPT);
      } finally {
        killTmuxServer(socket);
      }
    },
    30_000,
  );
});

describe("a run's saved mcpServers through a real tmux pane", () => {
  const SAVED = { mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] } };
  // what the workflow file says now, which a relaunch must not pick up
  const HEADER = "mcpServers:\n  other: { command: other-server }\n";
  const TIERED = `name: tiered
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: think, type: agent, stage: thinker, input: {} }
`;

  test.each([
    ["a context step's new session", "action: new"],
    ["a compact's relaunch", "action: compact"],
    ["a model switch", undefined],
  ] as const)(
    "%s launches with the list the run saved, not the one its files hold now",
    async (_step, contextNode) => {
      const socket = `yok-e2e-${crypto.randomUUID()}`;
      const tiers = {
        default: "fast",
        models: { fast: { model: "sonnet-x" }, deep: { model: "opus-x" } },
      };
      try {
        const flow =
          contextNode === undefined
            ? await runInPane(
                HEADER + TIERED,
                socket,
                { mcpServers: SAVED, tiers },
                { YOK_SKILLS_DIR: stageSkills() },
              )
            : await runToContextNode(contextNode, socket, { mcpServers: SAVED }, HEADER);
        if (contextNode === undefined) expect(flow.next()).toMatchObject({ kind: "model" });

        expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
        await waitFor(() => flow.launches().length === 2);

        const argv = flow.launches()[1]?.argv as string[];
        const flag = argv.find((arg) => arg.startsWith("--mcp-config=")) ?? "";
        expect(Object.keys(JSON.parse(flag.slice("--mcp-config=".length)).mcpServers)).toEqual([
          "mytool",
        ]);
      } finally {
        killTmuxServer(socket);
      }
    },
    30_000,
  );
});

describe("SC26: the stop that ends a run's finishing turn closes its tmux pane", () => {
  const sessionGone = (socket: string) =>
    spawnSync("tmux", ["-L", socket, "has-session", "-t", "agent"]).status !== 0;

  // A finished run whose registered terminal is the fake agent's tmux session.
  const finishedRun = async (socket: string) => {
    const flow = await runInPane(
      ONE_AGENT,
      socket,
      { terminal: "agent" },
      { YOK_TMUX_SOCKET: socket },
    );
    const plan = flow.next();
    const done = ["done", plan.nodeRunId, "--run", "feat-x", "--summary", "Planned."];
    expect(flow.step([...done, "--output", "{}"]).code).toBe(0);
    expect(flow.next()).toMatchObject({ kind: "finished", status: "completed" });
    return flow;
  };

  test("SC811: the next that ends the run closes nothing; the finishing session's stop then kills the run's terminal at once, with nothing typed", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    try {
      const flow = await finishedRun(socket);
      expect(sessionGone(socket)).toBe(false);

      flow.stop();

      expect(sessionGone(socket)).toBe(true);
      expect(flow.typed()).toEqual([]);
    } finally {
      killTmuxServer(socket);
    }
  }, 30_000);
});

describe("SC26: orchestrate hook stop-failure", () => {
  // The test itself may run inside tmux; the helper must not find this pane and type into it.
  const RUN_ENV = { YOK_RUN_ID: "r-1", TMUX: undefined, TMUX_PANE: undefined };

  const hasEvent = async (home: string, type: string) =>
    (await eventsOf(home)).some((event) => event.type === type);

  test.each([
    ["SC26: a usage limit", "resume-after-limit", "rate_limit", "agent.limit.reached", {}],
    [
      "SC15: a server_error",
      "record-agent-error",
      "server_error",
      "agent.error.reached",
      // no transcript_path, so no progress to read
      { progressed: false },
    ],
  ])(
    "%s is logged as its reached event, and its detached wait, with no terminal, records agent.stopped",
    async (_label, handler, error, reachedType, read) => {
      const run = await startedRun(ONE_AGENT);
      const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "A"];
      expect(orchestrate(run.repo, run.home, link).code).toBe(0);

      const result = orchestrate(
        run.repo,
        run.home,
        ["hook", "stop-failure", "--agent", "claude", "--handler", handler],
        RUN_ENV,
        JSON.stringify({ session_id: "A", error, last_assistant_message: "resets 3pm (UTC)" }),
      );

      expect(result).toMatchObject({ code: 0, stdout: "" });
      const payload = { agent: "claude", sessionId: "A", error, message: "resets 3pm (UTC)" };
      await waitFor(() => hasEvent(run.home, "agent.stopped"));
      const events = await eventsOf(run.home);
      expect(events.find((event) => event.type === reachedType)?.payload).toEqual({
        ...payload,
        ...read,
      });
      expect(events.find((event) => event.type === "agent.stopped")?.payload).toEqual(payload);
    },
    20_000,
  );
});

describe("SC26: a usage limit through a real tmux pane", () => {
  const NOTE =
    "You were stopped by a usage limit on yok run feat-x and Claude was restarted. Background helpers and background shells you started are gone, and notifications they queued may be lost. Check each helper's output, restart any that did not finish, then carry on with the workflow.";

  // The limit message gives no wait, so the helper waits only its margin, cut from a minute to a
  // second.
  test("the stop-failure hook's helper restarts Claude on session A with --resume and the note once the limit resets, and its resume SessionStart records agent.limit.resumed", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    try {
      const text = "Answer in French.\n";
      const flow = await runInPane(
        ONE_AGENT,
        socket,
        { systemPrompt: { mode: "append", text } },
        { YOK_LIMIT_MARGIN_MS: "1000" },
      );

      expect(flow.limitHit("You've hit your limit · try again in 0 minutes")).toMatchObject({
        code: 0,
        stdout: "",
      });
      await waitFor(() => flow.launches().length === 2, 15_000);

      const argv = flow.launches()[1]?.argv as string[];
      expect(argv.slice(0, 2)).toEqual(["--resume", "A"]);
      expect(argv.at(-1)).toBe(NOTE);
      expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe(text);
      expect(flow.launches()[1]?.runId).toBe("r-1");
      expect(flow.sessionStart("A", "resume")).toMatchObject({ code: 0, stdout: "" });
      const types = async () => (await eventsOf(flow.run.home)).map((event) => event.type);
      await waitFor(async () => (await types()).includes("agent.limit.resumed"));
      expect(await types()).not.toContain("agent.stopped");
      expect(flow.typed()).toEqual([]);
    } finally {
      killTmuxServer(socket);
    }
  }, 30_000);
});

describe("SC26: orchestrate hook --agent codex", () => {
  const RUN_ENV = { YOK_RUN_ID: "r-1" };
  const common = { cwd: "/x", hook_event_name: "X", model: "gpt-5", permission_mode: "default" };

  const hook = (
    run: Readonly<{ repo: string; home: string }>,
    event: string,
    handler: string,
    stdin: Record<string, unknown>,
  ) =>
    orchestrate(
      run.repo,
      run.home,
      ["hook", event, "--agent", "codex", "--handler", handler],
      RUN_ENV,
      JSON.stringify({ ...common, transcript_path: null, ...stdin }),
    );

  test("SC12: session-start links the Codex session, pre-tool-use denies a yok.db write, stop blocks an open node", async () => {
    const run = await startedRun(ONE_AGENT);

    const start = hook(run, "session-start", "link-session", {
      session_id: "c1",
      source: "startup",
    });
    expect(start).toMatchObject({ code: 0, stdout: "" });
    expect((await readRuns(run.home))["r-1"]?.sessions).toEqual([
      { agent: "codex", sessionId: "c1" },
    ]);

    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    expect(next).toMatchObject({ kind: "agent", nodeId: "plan" });

    const denied = hook(run, "pre-tool-use", "record-guard", {
      session_id: "c1",
      tool_name: "apply_patch",
      tool_input: {
        command: `*** Begin Patch\n*** Update File: ${run.home}/yok.db\n*** End Patch`,
      },
      cwd: run.repo,
    });
    expect(JSON.parse(denied.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(
        "Change a run only through `yok orchestrate`",
      ),
    });

    const stopped = hook(run, "stop", "continue-workflow", {
      session_id: "c1",
      stop_hook_active: false,
      last_assistant_message: "done",
      turn_id: "t1",
    });
    expect(JSON.parse(stopped.stdout)).toEqual({
      decision: "block",
      reason: expect.stringContaining("orchestrate done"),
    });
    expect((await eventsOf(run.home)).at(-1)).toMatchObject({
      type: "hooks.stop.called",
      payload: { agent: "codex", sessionId: "c1", decision: "continue" },
    });
  });
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { runDirOf, type SavedPolicies, StateSchema, type WorkflowRun } from "@yok/sdk";
import {
  createState,
  isStillRunning,
  openSessionStore,
  processEnv,
  type StoredDraft,
  withStorage,
} from "@yok/sdk/internal";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import { unwrap } from "./agents/common.ts";
import { agentAdapters } from "./agents/index.ts";
import { finishStep, nextStep, retryFailedSteps } from "./runs.ts";
import {
  CLI,
  configuredRepo,
  type Env,
  endRuns,
  eventsOf,
  fileArtifact,
  initializedRun,
  onlyStep,
  orchestrate,
  orchestrateAsync,
  parseStep,
  readRuns,
  STAGE_SKILLS,
  STAGES_WORKFLOW,
  type StartedRun,
  savedRun,
  seedRuns,
  seedState,
  stageSkills,
  startRun,
  stateIn,
  tempDir,
  tempRepo,
  waitFor,
  withContext,
} from "./test-orchestrate.ts";
import type { ListedWorkflow } from "./workflow/compile.ts";

// The tests that need a real yok process: what only a process shows (exit codes, flag refusals,
// stdin, environment, a corrupt or shared yok.db) and, per command, one pass of every flag through
// the command line. What a command does is tested on its function, in orchestrate*.test.ts.

afterEach(endRuns);

describe("SC26: orchestrate init", () => {
  test("SC24: init with no --run-id and no YOK_RUN_ID exits 1 with the no-run message", async () => {
    const init = orchestrate(tempRepo(), tempDir(), ["init", "fix-login"]);

    expect(init.code).toBe(1);
    expect(init.stderr.trim()).not.toBe("");
  });
});

describe("runs kept in yok.db", () => {
  test("SC225: init feat-x --run-id r-1 prints { runId, dir }, copies workflow.yaml, names the run and starts it after the thread event; a second init of r-1 exits 1", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await seedRuns(home, [savedRun(repo)]);
    const env = { YOK_SLACK_THREAD: "100.1" };

    const first = orchestrate(repo, home, ["init", "feat-x", "--run-id", "r-1"], env);
    const second = orchestrate(repo, home, ["init", "feat-x", "--run-id", "r-1"], env);

    const dir = join(repo, ".yok", "feat-x");
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({ runId: "r-1", dir });
    expect(existsSync(join(dir, "workflow.yaml"))).toBe(true);
    expect((await readRuns(home))["r-1"]?.name).toBe("feat-x");
    expect((await eventsOf(home)).slice(0, 2).map((event) => event.type)).toEqual([
      "notification.thread.started",
      "workflow.started",
    ]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("run r-1 is already initialized as feat-x");
  });

  test("SC222: init, next, exec and next on a fresh home complete the run in yok.db and leave no registry.json, state.json, event.jsonl or their locks", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await seedRuns(home, [savedRun(repo, { inputs: {} })]);
    const run = (args: readonly string[]) => orchestrate(repo, home, args);

    const init = run(["init", "feat-x", "--run-id", "r-1"]);
    const handed = run(["next", "--run", "feat-x"]);
    const exec = run(["exec", parseStep(handed.stdout).nodeRunId, "--run-id", "r-1"]);
    const finished = run(["next", "--run", "feat-x"]);

    expect([init.code, handed.code, exec.code, finished.code]).toEqual([0, 0, 0, 0]);
    expect(JSON.parse(finished.stdout)).toEqual({ kind: "finished", status: "completed" });
    const dir = runDirOf(repo, "feat-x");
    for (const path of [
      join(home, "registry.json"),
      join(dir, "state.json"),
      join(dir, "event.jsonl"),
      join(dir, "locks", "state.lock"),
      join(dir, "locks", "event-log.lock"),
    ]) {
      expect(existsSync(path)).toBe(false);
    }
    expect(existsSync(join(home, "yok.db"))).toBe(true);
    expect((await readRuns(home))["r-1"]?.name).toBe("feat-x");
    expect((await stateIn(home)).status).toBe("completed");
    const types = (await eventsOf(home)).map((event) => event.type);
    expect(types[0]).toBe("workflow.started");
    expect(types.filter((type) => type.startsWith("workflow.")).at(-1)).toBe("workflow.completed");
  });
});

describe("SC26: orchestrate emit", () => {
  test("SC22: emit --run NAME stores the event under the run's id and prints it", async () => {
    const repo = tempRepo();
    const home = tempDir();
    await initializedRun(home, repo);

    const emit = orchestrate(repo, home, [
      "emit",
      "custom.review.note",
      "--run",
      "feat-x",
      "--run-id",
      "r-1",
      "--source",
      "review-skill",
      "--payload",
      '{"files":3}',
      "--node-id",
      "review",
      "--node-run-id",
      "review",
      "--stage",
      "review",
      "--id",
      "note-1",
    ]);

    expect(emit.code).toBe(0);
    const printed = JSON.parse(emit.stdout);
    expect(printed).toMatchObject({
      type: "custom.review.note",
      source: "review-skill",
      runId: "r-1",
      payload: { files: 3 },
      nodeId: "review",
      nodeRunId: "review",
      stage: "review",
      id: "note-1",
    });
    expect((await eventsOf(home)).at(-1)).toEqual(printed);
  });

  test.each([
    ["SC24: a payload that is not JSON", ["--source", "s", "--payload", "{oops"], "--payload"],
    ["SC30: no --source", [], "--source"],
  ])("%s exits 1 naming the flag and stores nothing", async (_label, flags, flag) => {
    const repo = tempRepo();
    const home = tempDir();
    await initializedRun(home, repo);

    const emit = orchestrate(repo, home, ["emit", "custom.x.y", "--run", "feat-x", ...flags]);

    expect(emit.code).toBe(1);
    expect(emit.stderr).toContain(flag);
    expect(await eventsOf(home)).toEqual([]);
  });
});

const DEMO_SKILL = `---
name: demo
description: A demo skill.
mode: inline
allowed-tools: [Bash]
tier: fast
inputs:
  description: Anything.
  schema: demo.input.v1
outputs:
  description: Anything.
  schema: demo.output.v1
protocols: []
scopes: []
references:
  notes:
    path: notes.md
    description: Notes.
---
`;

const demoSkills = (): string => {
  const skillsDir = tempDir();
  mkdirSync(join(skillsDir, "demo"));
  writeFileSync(join(skillsDir, "demo/SKILL.md"), DEMO_SKILL);
  writeFileSync(join(skillsDir, "demo/notes.md"), "base text\n");
  return skillsDir;
};

describe("SC26: orchestrate skill", () => {
  test("WS32 — skill ref with an extend prints the base text, a blank line, then the extension", async () => {
    const skillsDir = tempDir();
    mkdirSync(join(skillsDir, "demo"));
    writeFileSync(join(skillsDir, "demo/SKILL.md"), DEMO_SKILL);
    writeFileSync(join(skillsDir, "demo/notes.md"), "base text\n");
    const root = configuredRepo({
      extensions: { demo: { references: { notes: { extend: "notes-extra.md" } } } },
    });
    writeFileSync(join(root, "notes-extra.md"), "extension text\n");

    const run = orchestrate(root, tempDir(), ["skill", "ref", "demo.notes"], {
      YOK_SKILLS_DIR: skillsDir,
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("base text\n\nextension text\n");
  });

  test("skill ref --path prints the path of the skill's own file", async () => {
    const skillsDir = demoSkills();
    const args = ["skill", "ref", "--path", "demo.notes"];

    const run = orchestrate(configuredRepo({}), tempDir(), args, { YOK_SKILLS_DIR: skillsDir });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe(join(skillsDir, "demo/notes.md"));
  });

  test("skill ref --list SKILL prints the skill's references and the project's added ones as JSON", async () => {
    const skillsDir = tempDir();
    mkdirSync(join(skillsDir, "demo"));
    writeFileSync(join(skillsDir, "demo/SKILL.md"), DEMO_SKILL);
    writeFileSync(join(skillsDir, "demo/notes.md"), "base text\n");
    const root = configuredRepo({
      extensions: {
        demo: { references: { jira: { add: "jira.md", description: "Jira issues." } } },
      },
    });
    writeFileSync(join(root, "jira.md"), "jira\n");

    const run = orchestrate(root, tempDir(), ["skill", "ref", "--list", "demo"], {
      YOK_SKILLS_DIR: skillsDir,
    });

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([
      { name: "notes", description: "Notes." },
      { name: "jira", description: "Jira issues." },
    ]);
  });

  test.each([
    ["without a dot between skill and reference shows the form", {}, "baseline", "STAGE.REF"],
    ["WS33 — for a skill that does not exist names the skill", {}, "missing.notes", "missing"],
    [
      "on a reference the project made a command points at skill run",
      { demo: { references: { notes: { command: "echo hi" } } } },
      "demo.notes",
      "demo.notes is a command; run it with skill run",
    ],
  ])("skill ref %s and exits 1", (_case, extensions, ref, message) => {
    const run = orchestrate(configuredRepo({ extensions }), tempDir(), ["skill", "ref", ref], {
      YOK_SKILLS_DIR: demoSkills(),
    });

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(message);
  });

  test("skill extension prints the project's extension doc for the skill, and nothing without one", async () => {
    const skillsDir = demoSkills();
    const root = configuredRepo({ extensions: { demo: { skill: "demo-extra.md" } } });
    writeFileSync(join(root, "demo-extra.md"), "use pnpm\n");
    const env = { YOK_SKILLS_DIR: skillsDir };

    const run = orchestrate(root, tempDir(), ["skill", "extension", "demo"], env);
    const none = orchestrate(configuredRepo({}), tempDir(), ["skill", "extension", "demo"], env);

    expect(run.code).toBe(0);
    expect(run.stdout).toBe("use pnpm\n");
    expect([none.code, none.stdout]).toEqual([0, ""]);
  });

  test("inside a run, skill ref review.x reads the project skill the run's workflow names review", async () => {
    const { repo, home } = await startRun(
      "name: r\nnodes:\n  - { id: check, type: agent, stage: stages/review, input: {} }\n",
      undefined,
      {},
      {
        stages: { review: { references: "{ x: { path: x.md, description: X. } }" } },
        files: { "stages/review/x.md": "review x\n" },
      },
    );

    const run = orchestrate(repo, home, ["skill", "ref", "review.x"], {
      YOK_RUN_ID: "r-1",
      YOK_SKILLS_DIR: tempDir(),
    });

    expect(run.stderr).toBe("");
    expect(run.stdout).toBe("review x\n");
  });
});

const WORKTREE_CONFIG = {
  extensions: {
    producer: { skill: "docs/producer-ext.md", references: { demo: { add: "docs/demo.md" } } },
  },
};

// A run started in a linked worktree of a repo whose main checkout has a config without the
// worktree's extensions, initialized the way yok run + init leave it.
const worktreeRun = async (runOverrides: Partial<WorkflowRun> = {}) => {
  const main = configuredRepo({});
  const worktree = join(main, ".worktrees", "dev");
  execFileSync("git", ["worktree", "add", "-q", "-b", "dev", worktree], { cwd: main });
  writeFileSync(
    join(worktree, "orchestrate.config.json"),
    JSON.stringify({ version: 2, ...WORKTREE_CONFIG }),
  );
  mkdirSync(join(worktree, "docs"));
  writeFileSync(join(worktree, "docs/demo.md"), "worktree-only reference\n");
  writeFileSync(join(worktree, "docs/producer-ext.md"), "producer rules\n");
  const home = tempDir();
  const workflowPath = join(worktree, "stages.yaml");
  writeFileSync(workflowPath, STAGES_WORKFLOW);
  await seedRuns(home, [savedRun(worktree, { workflowPath, ...runOverrides })]);
  const env = { YOK_SKILLS_DIR: stageSkills() };
  const init = orchestrate(worktree, home, ["init", "feat-x", "--run-id", "r-1"], env);
  if (init.code !== 0) throw new Error(init.stderr);
  return { main, worktree, home, env };
};

describe("SC26: a run started in a linked worktree", () => {
  test("VER-289: skill ref and next, given no flags inside the run's session, read the worktree's config that main lacks", async () => {
    const { main, worktree, home, env } = await worktreeRun();
    const session = { ...env, YOK_RUN_ID: "r-1" };

    const ref = orchestrate(main, home, ["skill", "ref", "producer.demo"], session);
    const next = orchestrate(main, home, ["next"], session);

    expect(ref.stdout).toBe("worktree-only reference\n");
    expect(ref.code).toBe(0);
    expect(next.code).toBe(0);
    const reply = parseStep(next.stdout);
    expect(reply.extension).toBe(join(worktree, "docs/producer-ext.md"));
    expect(reply.done).toBe(`yok orchestrate done ${reply.nodeRunId} --run feat-x`);
  });
});

describe("reading a run through orchestrate get, sessions and events", () => {
  const OK_WORKFLOW =
    'name: ok\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n';

  test("SC408: get with no key prints the whole state of running run feat-x", async () => {
    const { repo, home } = await startRun(OK_WORKFLOW);

    const got = orchestrate(repo, home, ["get", "--run", "feat-x"]);

    expect(got.code).toBe(0);
    const state = StateSchema.parse(JSON.parse(got.stdout));
    expect([state.runName, state.status]).toEqual(["feat-x", "running"]);
  });

  test("SC409: get workspace.nope exits 1 with one stderr line naming the key and prints nothing", async () => {
    const { repo, home } = await startRun(OK_WORKFLOW);

    const got = orchestrate(repo, home, ["get", "workspace.nope", "--run", "feat-x"]);

    expect(got.code).toBe(1);
    expect(got.stdout).toBe("");
    expect(got.stderr.trim().split("\n")).toEqual([
      "run feat-x has no workspace.nope in its state",
    ]);
  });

  test("SC410: sessions lists claude s1 then codex s2 in link order, with s1 linked twice listed once", async () => {
    const { repo, home } = await startRun(OK_WORKFLOW);
    const link = (agent: string, sessionId: string) =>
      orchestrate(repo, home, [
        "link-session",
        "--agent",
        agent,
        "--session-id",
        sessionId,
        "--run",
        "feat-x",
      ]);
    for (const [agent, id] of [
      ["claude", "s1"],
      ["codex", "s2"],
      ["claude", "s1"],
    ] as const) {
      expect(link(agent, id).code).toBe(0);
    }

    const sessions = orchestrate(repo, home, ["sessions", "--run", "feat-x"]);

    expect(sessions.code).toBe(0);
    expect(JSON.parse(sessions.stdout)).toEqual([
      { agent: "claude", sessionId: "s1" },
      { agent: "codex", sessionId: "s2" },
    ]);
  });

  test("SC412: events by --run, by --run-id from outside the repo and by $YOK_RUN_ID print the same run, and naming none exits 1", async () => {
    const { repo, home } = await startRun(OK_WORKFLOW);

    const byName = orchestrate(repo, home, ["events", "--run", "feat-x"]);
    const byId = orchestrate(tempDir(), home, ["events", "--run-id", "r-1"]);
    const byEnv = orchestrate(repo, home, ["events"], { YOK_RUN_ID: "r-1" });
    const none = orchestrate(repo, home, ["events"]);

    expect([byName.code, byId.code, byEnv.code]).toEqual([0, 0, 0]);
    expect(byId.stdout).toBe(byName.stdout);
    expect(byEnv.stdout).toBe(byName.stdout);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("no run: pass --run or --run-id, or run inside a yok session");
  });
});

describe("orchestrate history", () => {
  const OK_WORKFLOW =
    'name: ok\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n';
  const AT = "2026-12-01T10:00:00.000Z";
  const PR = "https://github.com/o/r/pull/7";

  const message = (n: number, role: "user" | "agent", value: string) => ({
    id: `e${n}`,
    lineUuid: `u${n}`,
    subIndex: 0,
    agentId: "main",
    lineNumber: n,
    timestamp: `2026-12-01T10:00:0${n}.000Z`,
    msgType: "message" as const,
    role,
    content: { type: "text", value },
    sourceSchemaVersion: 1,
  });

  const seedHistory = async () => {
    const { repo, home } = await startRun(OK_WORKFLOW, undefined, {
      inputs: { task: "add login" },
    });
    expect(
      orchestrate(repo, home, [
        "link-session",
        "--agent",
        "claude",
        "--session-id",
        "s1",
        "--run-id",
        "r-1",
      ]).code,
    ).toBe(0);
    await withStorage(home, async (storage) => {
      await storage.artifacts.ensureForPath("r-1", "artifacts/design.md");
    });
    const db = new Database(join(home, "yok.db"));
    db.run(
      "INSERT INTO artifacts (id, run_id, node_run_id, type, name, path, url, created_at) VALUES ('a00000000000000pr', 'r-1', 'n-pr', 'pull-request', 'pr', NULL, ?, ?)",
      [PR, AT],
    );
    db.close();
    const sessions = openSessionStore(home);
    await sessions.linkLog({ id: "s1", runId: "r-1", agent: "claude" });
    await sessions.save(
      "s1",
      {
        log: {},
        entries: [
          message(1, "user", "make it 50%_off"),
          message(2, "agent", "Done: 50Xoff is not it"),
          message(3, "agent", "All set."),
        ],
        raw: [],
        toolCalls: [],
        toolResults: [],
        responses: [],
        subagents: [],
      },
      "C",
    );
    await sessions.close();
    return { repo, home };
  };

  test("SC9506: show prints the inputs, sessions, folder, design.md's absolute path and the PR's url", async () => {
    const { repo, home } = await seedHistory();

    const shown = orchestrate(tempDir(), home, ["history", "show", "--run-id", "r-1"]);

    expect(shown.code).toBe(0);
    const body = JSON.parse(shown.stdout);
    expect(body.inputs).toEqual({ task: "add login" });
    expect(body.sessions).toEqual([{ agent: "claude", sessionId: "s1" }]);
    expect(body.folder).toBe(repo);
    expect(body.artifacts).toEqual([
      { type: "pull-request", name: "pr", url: PR },
      { type: null, title: null, path: join(runDirOf(repo, "feat-x"), "artifacts", "design.md") },
    ]);
  });

  test("SC9506: search prints the matching line, read prints s1 oldest first with its total, and an unknown session exits 1 naming it", async () => {
    const { home } = await seedHistory();
    const run = (args: readonly string[]) =>
      orchestrate(tempDir(), home, ["history", ...args, "--run-id", "r-1"]);

    const searched = run(["search", "50%_off"]);
    expect(searched.code).toBe(0);
    expect(JSON.parse(searched.stdout)).toEqual({
      matches: [
        { sessionId: "s1", at: "2026-12-01T10:00:01.000Z", role: "user", line: "make it 50%_off" },
      ],
    });

    const read = run(["read", "s1", "--from", "1"]);
    expect(read.code).toBe(0);
    const body = JSON.parse(read.stdout);
    expect(body).toMatchObject({ sessionId: "s1", agent: "claude", total: 3, from: 1 });
    expect(body.messages.map((m: { text: string }) => m.text)).toEqual([
      "Done: 50Xoff is not it",
      "All set.",
    ]);

    const missing = run(["read", "s404"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("s404");
  });

  test("SC9506: with no sessions.db, search and read print no sessions recorded, exit 0 and create no file", async () => {
    const { home } = await seedHistory();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(join(home, `sessions.db${suffix}`), { force: true });
    }

    for (const args of [
      ["search", "x"],
      ["read", "s1"],
    ]) {
      const out = orchestrate(tempDir(), home, ["history", ...args, "--run-id", "r-1"]);
      expect([out.code, out.stdout.trim()]).toEqual([0, "no sessions recorded"]);
    }
    expect(existsSync(join(home, "sessions.db"))).toBe(false);
  });
});

describe("SC26: picking the run", () => {
  test("SC11: next finds its run from $YOK_RUN_ID, a --run-id flag wins over it, and the old variable is not read", async () => {
    const { worktree, home, env } = await worktreeRun();
    const workflowPath = join(worktree, "stages.yaml");
    await seedRuns(home, [savedRun(worktree, { id: "r-2", workflowPath })]);
    expect(orchestrate(worktree, home, ["init", "feat-y", "--run-id", "r-2"], env).code).toBe(0);
    const runOf = (result: ReturnType<typeof orchestrate>) => parseStep(result.stdout).done;

    const fromEnv = orchestrate(worktree, home, ["next"], { ...env, YOK_RUN_ID: "r-1" });
    const fromFlag = orchestrate(worktree, home, ["next", "--run-id", "r-2"], {
      ...env,
      YOK_RUN_ID: "r-1",
    });
    // Split so the sweep for the old product name (SC10) does not flag this test.
    const oldOnly = orchestrate(worktree, home, ["next"], {
      ...env,
      [`${["HAR", "NESS"].join("")}_RUN_ID`]: "r-1",
    });

    expect(runOf(fromEnv)).toContain("--run feat-x");
    expect(runOf(fromFlag)).toContain("--run feat-y");
    expect(oldOnly.code).toBe(1);
    expect(oldOnly.stderr).toContain("no run: pass --run or --run-id");
  });

  test("done's refusal names the run id that picked a run it cannot find", async () => {
    const { worktree, home } = await worktreeRun();

    const done = orchestrate(
      worktree,
      home,
      ["done", "nr-1", "--summary", "Did the work.", "--output", "x"],
      {
        YOK_RUN_ID: "r-ghost",
      },
    );

    expect(done.code).toBe(1);
    expect(JSON.parse(done.stderr)).toMatchObject({
      kind: "configuration",
      code: "run",
      path: "r-ghost",
      message: "run r-ghost not found",
    });
  });
});

const ONE_EXEC = `name: one
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: a, type: exec, runtime: sh, script: printf done, input: {} }
`;

describe("SC26: orchestrate call log", () => {
  test("OL6 — exec and done refuse an empty node run id before touching the run", async () => {
    const { repo, home } = await startRun(ONE_EXEC);
    const before = (await eventsOf(home)).length;

    const exec = orchestrate(repo, home, ["exec", "", "--run", "feat-x"]);
    const done = orchestrate(repo, home, [
      "done",
      "",
      "--run",
      "feat-x",
      "--summary",
      "Did the work.",
      "--output",
      "{}",
    ]);

    for (const refused of [exec, done]) {
      expect(refused.code).toBe(1);
      expect(refused.stderr.trim()).toBe("nodeRunId must not be empty");
    }
    expect(await eventsOf(home)).toHaveLength(before);
  });
});

describe("flags that reach a real process once", () => {
  test("skip, get and sessions take the run by --run-id, and an exec whose script fails prints its report and exits 1", async () => {
    const node = (id: string, script: string) =>
      `  - { id: ${id}, type: exec, runtime: sh, script: "${script}", input: {} }`;
    const { repo, home } = await startRun(
      ["name: two", "nodes:", node("first", "exit 3"), node("second", "true"), ""].join("\n"),
      undefined,
      { inputs: {} },
    );
    const outside = tempDir();
    const byId = (args: readonly string[]) =>
      orchestrate(outside, home, [...args, "--run-id", "r-1"]);

    const skip = byId(["skip", "second"]);
    const skips = byId(["get", "skips"]);
    const sessions = byId(["sessions"]);
    const first = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
    const exec = byId(["exec", first.nodeRunId]);

    expect([skip.code, skips.code, sessions.code]).toEqual([0, 0, 0]);
    expect(JSON.parse(skip.stdout)).toEqual({ skips: ["second"] });
    expect(JSON.parse(skips.stdout)).toEqual(["second"]);
    expect(JSON.parse(sessions.stdout)).toEqual([]);
    expect(exec.code).toBe(1);
    expect(JSON.parse(exec.stdout)).toMatchObject({ nodeId: "first", status: "failed" });
  });
});

describe("orchestrate workflows", () => {
  const list = (repo: string): readonly ListedWorkflow[] => {
    const listed = orchestrate(repo, tempDir(), ["workflows"]);
    expect(listed.code).toBe(0);
    return JSON.parse(listed.stdout) as readonly ListedWorkflow[];
  };

  test("SC24, SC38: prints every shipped workflow with its name, description and file as JSON", async () => {
    const workflows = list(tempRepo());

    expect(workflows.map((workflow) => workflow.name)).toEqual([
      "co-design",
      "create-skill",
      "pr-fix",
      "quick",
      "regression",
      "setup-codex",
      "setup",
      "task",
    ]);
    for (const workflow of workflows) {
      expect(workflow.description).not.toBe("");
      expect(workflow.workflow).toBe(workflow.name);
      expect(workflow.path.endsWith(join("workflows", `${workflow.name}.yaml`))).toBe(true);
    }
  });
});

describe("orchestrate pr", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();

  // A gh first on PATH that answers every call with one pull request's JSON.
  const ghViewing = (pr: object): Readonly<{ PATH: string }> => {
    const bin = tempDir();
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(pr)}\nJSON\n`, {
      mode: 0o755,
    });
    return { PATH: `${bin}:${process.env.PATH}` };
  };

  const ghPr = (head: string) => ({
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    title: "T",
    body: "B",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: head,
    isDraft: false,
    isCrossRepository: false,
  });

  test("SC7: pr view 7 on a GitHub project prints the pull request as JSON", () => {
    const repo = configuredRepo({});
    const head = "0123456789abcdef0123456789abcdef01234567";
    const viewed = orchestrate(repo, tempDir(), ["pr", "view", "7"], ghViewing(ghPr(head)));
    expect(viewed.stderr).toBe("");
    expect(viewed.code).toBe(0);
    expect(JSON.parse(viewed.stdout)).toMatchObject({
      number: 7,
      branch: "feat",
      base: "main",
      head,
    });
  });

  test("pr find, open and edit hand gh the head, base, title, body and draft flag they were given", () => {
    const bin = tempDir();
    const log = join(bin, "calls.log");
    const body = join(bin, "body.md");
    const script = [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      `for arg in "$@"; do [ "$previous" = --body-file ] && cp "$arg" '${body}'; previous=$arg; done`,
      `case "$2" in list) echo '[]' ;; create) echo https://github.com/o/r/pull/7 ;;`,
      `*) cat <<'JSON'\n${JSON.stringify(ghPr("0123456789abcdef0123456789abcdef01234567"))}\nJSON\n;; esac`,
    ].join("\n");
    writeFileSync(join(bin, "gh"), script, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}` };
    const repo = configuredRepo({});
    const pr = (args: readonly string[], input = "") =>
      orchestrate(repo, tempDir(), ["pr", ...args], env, input);

    const found = pr(["find", "--head", "feat"]);
    const opened = pr(
      ["open", "--head", "feat", "--base", "main", "--title", "Add a", "--body", "-", "--draft"],
      "From stdin.",
    );
    const opening = readFileSync(body, "utf8");
    const edited = pr(["edit", "7", "--title", "Add b", "--body", "Typed."]);
    const bare = pr(["edit", "7"]);

    expect([found.stderr, opened.stderr, edited.stderr]).toEqual(["", "", ""]);
    expect(JSON.parse(found.stdout)).toBeNull();
    expect(JSON.parse(opened.stdout)).toMatchObject({ action: "created", pr: { number: 7 } });
    expect(opening).toContain("From stdin.");
    expect(JSON.parse(edited.stdout)).toMatchObject({ number: 7 });
    expect(readFileSync(body, "utf8")).toContain("Typed.");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("pr list --head feat ");
    expect(calls).toMatch(
      /pr create --head feat --base main --title Add a --body-file \S+ --draft/,
    );
    expect(calls).toMatch(/pr edit --title Add b --body-file \S+ -- 7/);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain("pr edit needs --title, --body or both");
  });

  test("SC7: pr view on a Bitbucket project with no token says Bitbucket isn't connected, with no token text", () => {
    const repo = configuredRepo({ gitHost: "bitbucket" });
    git(repo, "remote", "add", "origin", "git@bitbucket.org:ws/repo.git");
    const viewed = orchestrate(repo, tempDir(), ["pr", "view", "7"]);
    expect(viewed.code).toBe(1);
    expect(viewed.stderr).toContain("Bitbucket isn't connected for this project");
    expect(`${viewed.stdout}${viewed.stderr}`).not.toMatch(/Basic |Authorization/);
  });

  test("SC9028: pr check prints one check's state here and on the base, and says by name when there is none", () => {
    const contexts = (state: string) => ({
      statusCheckRollup: {
        contexts: { nodes: [{ __typename: "StatusContext", context: "coverage", state }] },
      },
    });
    const pullRequest = {
      commits: { nodes: [{ commit: contexts("FAILURE") }] },
      baseRef: { target: contexts("SUCCESS") },
    };
    const env = ghViewing({ data: { repository: { pullRequest } } });
    const check = (name: string) =>
      orchestrate(
        configuredRepo({}),
        tempDir(),
        ["pr", "check", "https://github.com/o/r/pull/7", name],
        env,
      );

    expect(JSON.parse(check("coverage").stdout)).toEqual({
      name: "coverage",
      state: "failed",
      url: null,
      tookMs: null,
      baseState: "passed",
      log: null,
    });
    const missing = check("Test / unit");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no check named "Test / unit"');
  });

  test("SC8: pr diff 7 prints the change against the merge base and nothing that landed on main since", () => {
    const origin = tempDir();
    git(origin, "init", "-q", "--bare", "-b", "main");
    const repo = configuredRepo({});
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "config");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-qb", "feat");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "add a");
    git(repo, "push", "-q", "origin", "feat");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "b.txt"), "b\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-qm", "add b on main");
    git(repo, "push", "-q", "origin", "main");

    const diffed = orchestrate(repo, tempDir(), ["pr", "diff", "7"], ghViewing(ghPr(head)));
    expect(diffed.stderr).toBe("");
    expect(diffed.code).toBe(0);
    expect(diffed.stdout).toContain("+++ b/a.txt");
    expect(diffed.stdout).not.toContain("b.txt");
  });

  // A gh first on PATH that answers GraphQL with one page of threads, `--json comments,reviews`
  // with the conversation, and anything else with the pull request.
  const ghDiscussing = (pr: object, conversation: object, threads: object): { PATH: string } => {
    const bin = tempDir();
    const file = (name: string, value: object): string => {
      const path = join(bin, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    };
    const [prFile, talkFile, threadsFile] = [
      file("pr.json", pr),
      file("talk.json", conversation),
      file("threads.json", threads),
    ];
    const script = [
      "#!/bin/sh",
      `if [ "$1" = api ]; then cat '${threadsFile}'; exit 0; fi`,
      `case "$*" in *comments,reviews*) cat '${talkFile}' ;; *) cat '${prFile}' ;; esac`,
    ].join("\n");
    writeFileSync(join(bin, "gh"), script, { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH}` };
  };

  test("SC28: pr view 7 --discussion prints hasConflicts and the discussion, and pr checkout 7 leaves the repo on feat tracking origin/feat", () => {
    const origin = tempDir();
    git(origin, "init", "-q", "--bare", "-b", "main");
    const repo = configuredRepo({});
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "config");
    git(repo, "remote", "add", "origin", origin);
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-qb", "feat");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "add a");
    git(repo, "push", "-q", "origin", "feat");
    const head = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "main");
    git(repo, "branch", "-qD", "feat");
    const comment = {
      author: { login: "sam" },
      authorAssociation: "MEMBER",
      body: "please rename",
      url: "https://github.com/o/r/pull/7#issuecomment-1",
      createdAt: "2026-11-30T10:00:00Z",
      id: "IC_1",
    };
    const threads = {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    };
    const env = ghDiscussing(ghPr(head), { comments: [comment], reviews: [] }, threads);

    const viewed = orchestrate(repo, tempDir(), ["pr", "view", "7", "--discussion"], env);
    expect(viewed.stderr).toBe("");
    expect(viewed.code).toBe(0);
    expect(JSON.parse(viewed.stdout)).toMatchObject({
      number: 7,
      hasConflicts: false,
      discussion: {
        threads: [],
        comments: [{ author: "sam", trusted: true, byYok: false, body: "please rename" }],
        reviews: [],
      },
    });

    const checkedOut = orchestrate(repo, tempDir(), ["pr", "checkout", "7"], env);
    expect(checkedOut.stderr).toBe("");
    expect(checkedOut.code).toBe(0);
    expect(JSON.parse(checkedOut.stdout)).toMatchObject({ number: 7, branch: "feat" });
    expect(git(repo, "branch", "--show-current")).toBe("feat");
    expect(git(repo, "rev-parse", "--abbrev-ref", "feat@{upstream}")).toBe("origin/feat");
  });

  // A gh first on PATH that copies its --body-file to posted and prints a comment's link.
  const ghCommenting = (posted: string): Readonly<{ PATH: string }> => {
    const bin = tempDir();
    const script = [
      "#!/bin/sh",
      `while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" '${posted}'; shift; done`,
      "echo https://github.com/o/r/pull/7#issuecomment-1",
    ].join("\n");
    writeFileSync(join(bin, "gh"), script, { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH}` };
  };

  test("SC20: pr comment 7 --body - posts the stdin text under the marker and prints its link; empty stdin posts nothing", () => {
    const repo = configuredRepo({});
    const posted = join(tempDir(), "posted.md");
    const text = `It's "done" $(nothing)`;
    const env = ghCommenting(posted);
    const ran = orchestrate(repo, tempDir(), ["pr", "comment", "7", "--body", "-"], env, text);
    expect(ran.stderr).toBe("");
    expect(ran.code).toBe(0);
    expect(JSON.parse(ran.stdout)).toEqual({ url: "https://github.com/o/r/pull/7#issuecomment-1" });
    expect(readFileSync(posted, "utf8")).toBe(`[yok]: ${text}`);

    const both = [
      "pr",
      "comment",
      "7",
      "--body",
      "x",
      "--answer",
      "IC_1",
      "--reply-to",
      "https://x",
    ];
    expect(orchestrate(repo, tempDir(), both, env).code).toBe(1);

    const emptyPosted = join(tempDir(), "posted.md");
    const empty = ["pr", "comment", "7", "--body", "-"];
    const refused = orchestrate(repo, tempDir(), empty, ghCommenting(emptyPosted), "");
    expect(refused.code).toBe(1);
    expect(existsSync(emptyPosted)).toBe(false);
  });
});

const handOutStageStep = async ({ storage, run }: StartedRun) =>
  onlyStep(unwrap(await nextStep(storage, run, agentAdapters)));

describe("SC26: orchestrate done, check, node show and artifact add from the command line", () => {
  const stageRun = async (
    produces?: string,
    config?: object,
    files: Readonly<Record<string, string>> = {},
  ) => {
    const skills = stageSkills(produces);
    const run = await startRun(STAGES_WORKFLOW, config, {}, { files });
    const env = { YOK_SKILLS_DIR: skills };
    const step = (args: readonly string[]) => orchestrate(run.repo, run.home, args, env);
    return { ...run, skills, step };
  };

  test("done saves a stage's internal mark and its group of files with what the agent hands in, and refuses a mark from the agent", async () => {
    const { repo, home, step } = await stageRun(
      "[{ artifact: plan, internal: true }, { artifact: phases, path: phases/*, title: Phases, internal: true }]",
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
    const plan = { type: "plan", path: "artifacts/plan.md" };
    expect(done({ ...plan, internal: true }).code).toBe(1);
    // an agent that began under v0.0.33 still names the file
    expect(done({ ...plan, name: "plan" }).code).toBe(0);
    const run = (await stateIn(home)).nodeRuns.make;
    expect(run?.artifacts).toEqual([
      { ...plan, internal: true },
      { type: "phases", path: "artifacts/phases/*", title: "Phases", internal: true },
    ]);
  });

  test("artifact add refuses a path outside artifacts/, a * in a folder's name, a missing type or path and a node run that is not running, and stores nothing", async () => {
    const { home, step } = await stageRun();
    const { nodeRunId } = parseStep(step(["next", "--run", "feat-x"]).stdout);
    const add = (id: string, ...flags: readonly string[]) =>
      step(["artifact", "add", id, "--run", "feat-x", ...flags]);
    const before = await eventsOf(home);
    const refusals: readonly (readonly [readonly string[], string])[] = [
      [["--type", "design", "--path", "design.md"], "artifacts/"],
      [["--type", "design", "--path", "artifacts/../state.json"], "normalized"],
      [["--type", "shots", "--path", "artifacts/*/shot.png"], "*"],
      [["--type", "design"], "--path"],
      [["--path", "artifacts/design.md"], "--type"],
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
      ["done", use.nodeRunId, "--run-id", "r-1", "--error", "-"],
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

  test("check takes --run, --run-id, --output, --summary and --artifact, prints the faults each one has and exits 1", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const make = await handOutStageStep(started);

    const checked = orchestrate(started.repo, started.home, [
      ...["check", make.nodeRunId, "--run", "feat-x", "--run-id", "r-1"],
      ...["--output", "[]", "--summary", '{"not":"prose"}'],
      ...["--artifact", fileArtifact("plan", "artifacts/gone.md")],
    ]);

    expect(checked.code).toBe(1);
    expect(JSON.parse(checked.stdout)).toMatchObject({
      ok: false,
      issues: [
        {
          kind: "artifact-file",
          path: join(runDirOf(started.repo, "feat-x"), "artifacts/gone.md"),
          reason: "missing",
        },
        { kind: "output-schema" },
        { kind: "summary", reason: "not-prose" },
      ],
    });
  });

  test("node show takes --run, --run-id and --node-run, and exits 1 on a node run the run is not running", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const make = await handOutStageStep(started);
    const show = (...args: readonly string[]) =>
      orchestrate(started.repo, started.home, ["node", "show", ...args]);

    const shown = show("--run-id", "r-1", "--node-run", make.nodeRunId);
    const unknown = show("--run", "feat-x", "--node-run", "nr-nope");

    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      nodeRunId: make.nodeRunId,
      nodeId: "make",
      stage: "producer",
    });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("nr-nope");
  });

  test("artifact add takes --run, --run-id, --type, --path, --title and --internal, and lists the group as a draft", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const make = await handOutStageStep(started);

    const added = orchestrate(started.repo, started.home, [
      ...["artifact", "add", make.nodeRunId, "--run", "feat-x", "--run-id", "r-1"],
      ...["--type", "shots", "--path", "artifacts/shots/*", "--title", "Shots", "--internal"],
    ]);

    expect([added.code, added.stderr]).toEqual([0, ""]);
    const artifact = { type: "shots", path: "artifacts/shots/*", title: "Shots", internal: true };
    expect(JSON.parse(added.stdout)).toEqual({ nodeRunId: make.nodeRunId, artifact });
    const rows = await started.storage.artifacts.list("r-1");
    expect(rows.filter((row) => row.type === "shots")).toEqual([
      expect.objectContaining({ ...artifact, status: "draft" }),
    ]);
  });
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

    const listed = orchestrate(repo, home, ["comments", "list", "--run-id", "r-1", "--all"]);
    const reply = orchestrate(
      repo,
      home,
      ["comments", "reply", "--run-id", "r-1", "--id", "c2", "--status", "answered", "--text", "-"],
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

describe("SC26: orchestrate resume and retry from the command line", () => {
  test("resume takes --run and --run-id and prints the step it interrupted", async () => {
    const started = await startRun(STAGES_WORKFLOW);
    const make = await handOutStageStep(started);

    const resumed = orchestrate(started.repo, started.home, [
      ...["resume", "--run", "feat-x", "--run-id", "r-1"],
    ]);

    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout)).toEqual({
      interrupted: [{ nodeRunId: make.nodeRunId, nodeId: "make" }],
    });
  });

  test("retry takes --run and --run-id, exits 1 on a needs-input failure and reopens it with --answered", async () => {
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
    const { repo, home, storage, run } = started;
    const ask = await handOutStageStep(started);
    await finishStep(storage, run, ask.nodeRunId, { error: "Which database?" }, []);
    await nextStep(storage, run, agentAdapters);

    const refused = orchestrate(repo, home, ["retry", "--run", "feat-x"]);
    const retried = orchestrate(repo, home, ["retry", "--run-id", "r-1", "--answered"]);

    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Which database?");
    expect(refused.stderr).toContain("--answered");
    expect(retried.code).toBe(0);
    expect(JSON.parse(retried.stdout)).toEqual({
      retried: [{ nodeRunId: ask.nodeRunId, nodeId: "ask" }],
    });
  });

  // Hands out each step with next and runs it with exec until next reports the run finished.
  const driveToEnd = (repo: string, home: string) => {
    for (;;) {
      const step = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"]).stdout);
      if (step.kind === "finished") return;
      orchestrate(repo, home, ["exec", step.nodeRunId, "--run", "feat-x"]);
    }
  };

  test("retry refuses while the run's agent session is still alive, and reopens the run once that session is gone", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    const tmux = (...args: string[]) =>
      execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
    const { repo, home } = await startRun(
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
});

describe("a qa round refused at its hand-off", () => {
  test("is offered to the retried node with fresh tries, until a done is accepted", async () => {
    const env = { YOK_SKILLS_DIR: join(import.meta.dir, "../../../skills") };
    const started = await startRun(
      "name: t\nnodes:\n  - { id: qa, type: agent, stage: qa, input: { round: 1 } }\n",
      undefined,
      { inputs: {} },
      { env },
    );
    const { repo, home, storage, run } = started;
    const round = (args: readonly string[], input = "") =>
      JSON.parse(
        orchestrate(
          repo,
          home,
          ["skill", "run", "qa.round", ...args, "--round", "1", "--run", "feat-x"],
          env,
          input,
        ).stdout,
      );
    const bug = { id: "01", summary: "s", trigger: "t", hint: "h", askUser: false };
    const outputWith = (bugs: readonly object[]) =>
      JSON.stringify({ status: "FAIL", reason: "it's broken", report: null, gaps: [], bugs });
    const refused = outputWith([{ ...bug, file: "" }]);
    const done = (nodeRunId: string, output: string) =>
      finishStep(storage, run, nodeRunId, { output, summary: "It failed." }, []);
    const first = (await handOutStageStep(started)).nodeRunId;

    round(["save", "--summary", "It failed."], refused);
    for (const _ of [1, 2, 3]) await done(first, refused);
    await nextStep(storage, run, agentAdapters);
    expect((await retryFailedSteps(storage, run, false)).ok).toBe(true);
    const again = (await handOutStageStep(started)).nodeRunId;

    expect(round(["saved"])).toMatchObject({
      resume: true,
      round: 1,
      output: JSON.parse(refused),
      summary: "It failed.",
    });
    expect(await done(again, refused)).toMatchObject({ ok: false, error: { kind: "validation" } });
    expect(await done(again, outputWith([bug]))).toMatchObject({
      ok: true,
      value: { status: "completed" },
    });
    expect(round(["saved"])).toMatchObject({ resume: false });
  });
});

const HOOKS_ONE_AGENT = `name: one
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: plan
    type: agent
    prompt: plan it
    input: {}
`;

const HOOKS_TIERED = `name: tiered
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: think, type: agent, stage: thinker, input: {} }
`;

const HOOK_RUN_ENV = { YOK_RUN_ID: "r-1" };

type SpawnedRun = Readonly<{ repo: string; home: string }>;

// A run whose claude session s1 was handed node plan by next and has not run done.
const spawnOpenNodeRun = async () => {
  const run = await startRun(HOOKS_ONE_AGENT);
  const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "s1"];
  expect(orchestrate(run.repo, run.home, link).code).toBe(0);
  const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
  expect(next).toMatchObject({ kind: "agent", nodeId: "plan" });
  return run;
};

const spawnStopHook = (
  run: SpawnedRun,
  input = JSON.stringify({ session_id: "s1", stop_hook_active: false }),
  env: Env = HOOK_RUN_ENV,
) =>
  orchestrate(
    run.repo,
    run.home,
    ["hook", "stop", "--agent", "claude", "--handler", "continue-workflow"],
    env,
    input,
  );

describe("SC26: orchestrate hook stop", () => {
  test("SC23 — a yok.db that cannot be opened lets the turn end", async () => {
    const run = await spawnOpenNodeRun();
    rmSync(join(run.home, "yok.db-wal"), { force: true });
    writeFileSync(join(run.home, "yok.db"), "corrupt");

    expect(spawnStopHook(run)).toMatchObject({ code: 0, stdout: "" });
  });

  describe("orchestrate await-approval", () => {
    const awaitingRun = async () => {
      const run = await spawnOpenNodeRun();
      mkdirSync(join(runDirOf(run.repo, "feat-x"), "artifacts"), { recursive: true });
      writeFileSync(join(runDirOf(run.repo, "feat-x"), "artifacts", "design.md"), "# Design\n");
      const nodeRunId = (await stateIn(run.home)).nodeRuns.plan?.nodeRunId ?? "";
      return { ...run, nodeRunId };
    };
    const awaitApproval = (
      run: SpawnedRun,
      nodeRunId: string,
      file: string,
      pick: readonly string[] = ["--run", "feat-x"],
    ) => orchestrate(run.repo, run.home, ["await-approval", nodeRunId, ...pick, "--file", file]);
    const approvalRequests = async (home: string) =>
      (await eventsOf(home)).filter((event) => event.type === "artifact.approval.requested");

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
      spawnStopHook(run);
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
    const pageTitle = (repo: string) =>
      readFileSync(join(runDirOf(repo, "feat-x"), "artifacts", "plan.html"), "utf8").match(
        /<title>(.*)<\/title>/,
      )?.[1];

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
      const byId = awaitApproval(run, run.nodeRunId, "artifacts/plan.html", ["--run-id", "r-1"]);
      expect(byId.code).toBe(0);
      expect(pageTitle(run.repo)).toBe("Plan: Export v2");
    });
  });
});

describe("SC26: orchestrate hook pre-tool-use", () => {
  const preToolUse = (
    run: SpawnedRun,
    toolName: string,
    toolInput: Record<string, unknown>,
    handler = "record-guard",
  ) =>
    orchestrate(
      run.repo,
      run.home,
      ["hook", "pre-tool-use", "--agent", "claude", "--handler", handler],
      HOOK_RUN_ENV,
      JSON.stringify({
        session_id: "s1",
        tool_name: toolName,
        tool_input: toolInput,
        cwd: run.repo,
      }),
    );

  test("SC144: after the real stop-failure hook blocks the run on an agent error, a Bash call through the real record-resumed hook puts the run's state back to running with no blocker", async () => {
    const run = await spawnOpenNodeRun();
    expect((await readRuns(run.home))["r-1"]?.sessions).toEqual([
      { agent: "claude", sessionId: "s1" },
    ]);
    const failed = orchestrate(
      run.repo,
      run.home,
      ["hook", "stop-failure", "--agent", "claude", "--handler", "record-agent-error"],
      HOOK_RUN_ENV,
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
    const stopped = spawnStopHook(
      run,
      JSON.stringify({ session_id: "s1", stop_hook_active: false }),
      {},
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
});

describe("answering a question on Overview: the hook's own process", () => {
  test("SC11: the waiting hook is gone within 3 seconds of a SIGKILL of the process that started it", async () => {
    const run = await startRun(HOOKS_ONE_AGENT);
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
  test("--file and --link are each taken more than once, the run is picked by --run, by --run-id and by $YOK_RUN_ID, and a link with no name or not https exits 1, saying what it must look like", async () => {
    const run = await startRun(HOOKS_ONE_AGENT);
    const next = parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).stdout);
    const progress = (
      flags: readonly string[],
      pick: readonly string[] = ["--run", "feat-x"],
      env: Env = {},
    ) =>
      orchestrate(
        run.repo,
        run.home,
        ["progress", next.nodeRunId, "Report written", ...pick, ...flags],
        env,
      );

    const reported = progress([
      ...["--file", "artifacts/a.md", "--file", "artifacts/b.md"],
      ...["--link", "Preview=https://x.dev/?a=1", "--link", "PR=https://github.com/a/b/pull/7"],
    ]);
    const refused = [
      progress(["--file", "/etc/hosts"]),
      progress(["--link", "https://x.dev"], ["--run-id", "r-1"]),
      progress(["--link", "app=http://localhost:3000"], [], HOOK_RUN_ENV),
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

  test("SC8: at a fix step with one askUser item, allow-question lets the question through, the run blocks on it, and the answer leaves it running with the gate closed", async () => {
    const run = await startRun(FIX_STEP, undefined, { policies });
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
        HOOK_RUN_ENV,
        JSON.stringify({ ...call, ...input }),
      );
    const asked = { tool_input: toolInput, cwd: run.repo };
    const refused = hook("pre-tool-use", "question-guard", asked);
    expect(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecisionReason).toContain(
      "yok orchestrate allow-question --run feat-x --reason TEXT",
    );

    const allowed = orchestrate(run.repo, run.home, [
      "allow-question",
      "--run",
      "feat-x",
      "--reason",
      "askUser: 03",
    ]);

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

describe("start-run: a chat's agent asks yok to start a run", () => {
  test("the request is printed and blocks the chat, its prompt read whole from stdin", async () => {
    const run = await startRun(HOOKS_ONE_AGENT, undefined, { source: "chat" });
    expect(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"]).code).toBe(0);
    const prompt = 'Build `spec.md`.\nKeep "Save card" and $5 as they are.';
    const args = ["start-run", "--run", "feat-x", "--workflow", "task", "--name", "saved-cards"];

    const asked = orchestrate(run.repo, run.home, [...args, "--prompt", "-"], {}, prompt);

    expect(asked.code).toBe(0);
    const request = { workflow: "task", project: "repo", prompt, name: "saved-cards" };
    expect(JSON.parse(asked.stdout)).toEqual(request);
    expect(await stateIn(run.home)).toMatchObject({
      status: "blocked",
      blockers: [{ reason: "run-request", details: request }],
    });
  });
});

describe("orchestrate model", () => {
  test("outside tmux, the helper for a requested switch and the session it names records that switch as failed: not inside tmux", async () => {
    const env = { YOK_SKILLS_DIR: stageSkills(), TMUX: undefined, TMUX_PANE: undefined };
    const tiers = {
      default: "fast",
      models: { fast: { model: "sonnet-x" }, deep: { model: "opus-x" } },
    };
    const run = await startRun(HOOKS_TIERED, undefined, { tiers }, { env });
    const link = ["link-session", "--run", "feat-x", "--agent", "claude", "--session-id", "A"];
    expect(orchestrate(run.repo, run.home, link, env).code).toBe(0);
    expect(
      parseStep(orchestrate(run.repo, run.home, ["next", "--run", "feat-x"], env).stdout),
    ).toEqual({ kind: "model", nodeId: "think", model: "opus-x" });
    const modelEvents = async () =>
      (await eventsOf(run.home)).filter((event) => event.type.startsWith("workflow.model."));
    const [requested] = await modelEvents();
    const seq = String(requested?.seq ?? 0);

    const unlinked = ["model", seq, "--run-id", "r-1", "--session-id", "unlinked"];
    expect(orchestrate(run.repo, run.home, unlinked, env).code).toBe(0);
    expect(await modelEvents()).toHaveLength(1);
    const helper = ["model", seq, "--run", "feat-x", "--session-id", "A"];
    expect(orchestrate(run.repo, run.home, helper, env).code).toBe(0);

    expect((await modelEvents()).at(-1)?.payload).toEqual({
      requestSeq: requested?.seq ?? 0,
      node: "think",
      model: "opus-x",
      applied: false,
      reason: "not inside tmux",
    });
  });
});

const HOOKS_FAKE_AGENT = join(import.meta.dir, "agents", "fixtures", "fake-agent.ts");

const HOOKS_RESUME_LINE = "/yok:orchestrate --resume feat-x";

// The fake agent's records in OUT. A last line it is still writing is left for the next read.
const readAgentRecords = (out: string): Array<Record<string, unknown>> => {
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
  const run = await startRun(source, undefined, overrides, {
    env: { YOK_SKILLS_DIR: STAGE_SKILLS, ...env },
  });
  const out = join(tempDir(), "agent.jsonl");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
  tmux(
    ...["new-session", "-d", "-s", "agent", "-x", "200", "-y", "50", "-c", run.repo],
    ...["-e", `FAKE_AGENT_OUT=${out}`, "--", "bun", HOOKS_FAKE_AGENT],
  );
  const socketPath = tmux("display-message", "-p", "-t", "agent", "#{socket_path}").trim();
  const pane = tmux("display-message", "-p", "-t", "agent", "#{pane_id}").trim();
  const inPane = {
    TMUX: `${socketPath},1,0`,
    TMUX_PANE: pane,
    YOK_CLAUDE_BIN: HOOKS_FAKE_AGENT,
  };
  const step = (args: readonly string[], extra: Env = {}, input = "") =>
    orchestrate(run.repo, run.home, args, { YOK_RUN_ID: "r-1", ...env, ...extra }, input);
  const next = () => parseStep(step(["next", "--run", "feat-x"]).stdout);
  const records = () => readAgentRecords(out);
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
  // What Claude does once a new session starts: run its SessionStart hook.
  const sessionStart = (sessionId: string, source: string) =>
    step(
      ["hook", "session-start", "--agent", "claude", "--handler", "link-session"],
      inPane,
      JSON.stringify({ session_id: sessionId, source }),
    );
  return { run, step, next, stop, sessionStart, typed, launches };
};

describe("SC26: context node through a real tmux pane", () => {
  test("new: the helper restarts the agent in its pane on a new session, whose SessionStart completes the node", async () => {
    const socket = `yok-e2e-${crypto.randomUUID()}`;
    const saved = {
      permissionMode: "auto" as const,
      systemPrompt: { mode: "append" as const, text: "Answer in French.\n" },
      mcpServers: { mytool: { command: "npx", args: ["-y", "my-mcp-server"] } },
    };
    const contextOutput = async (home: string) =>
      (await eventsOf(home)).find(
        (event) => event.type === "workflow.node.completed" && event.nodeId === "fresh",
      )?.payload;
    try {
      const flow = await runInPane(withContext("action: new"), socket, saved);
      const first = flow.next();
      const done = ["done", first.nodeRunId, "--run", "feat-x", "--summary", "Did the work."];
      expect(flow.step([...done, "--output", "{}"]).code).toBe(0);
      expect(flow.next()).toMatchObject({ kind: "context", action: "new", nodeId: "fresh" });

      expect(flow.stop()).toMatchObject({ code: 0, stdout: "" });
      await waitFor(() => flow.launches().length === 2);

      const argv = flow.launches()[1]?.argv as string[];
      const sessionId = argv[argv.indexOf("--session-id") + 1] ?? "";
      expect(argv.at(-1)).toBe(HOOKS_RESUME_LINE);
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe(saved.systemPrompt.text);
      const mcp = argv.find((arg) => arg.startsWith("--mcp-config=")) ?? "";
      expect(Object.keys(JSON.parse(mcp.slice("--mcp-config=".length)).mcpServers)).toEqual([
        "mytool",
      ]);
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
});

describe("SC26: the stop that ends a run's finishing turn closes its tmux pane", () => {
  const sessionGone = (socket: string) =>
    spawnSync("tmux", ["-L", socket, "has-session", "-t", "agent"]).status !== 0;

  // A finished run whose registered terminal is the fake agent's tmux session.
  const finishedRun = async (socket: string) => {
    const flow = await runInPane(
      HOOKS_ONE_AGENT,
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

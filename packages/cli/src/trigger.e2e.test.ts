import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "@yok/sdk/internal";
import * as z from "zod";

const TIMEOUT_MS = 40_000;
const NO_DOTENV = "--env-file=/dev/null";
const CLI = join(import.meta.dir, "index.ts");
const FAKE_AGENT = join(
  import.meta.dir,
  "..",
  "..",
  "core",
  "src",
  "agents",
  "fixtures",
  "fake-agent.ts",
);

const DIGEST = [
  "name: digest",
  "inputs:",
  "  prompt: { type: string, required: true }",
  "trigger:",
  '  cron: "0 9 * * *"',
  "  timezone: UTC",
  "  inputs: { prompt: summarise yesterday }",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "",
].join("\n");

// A checkout in a folder named NAME, so the project yok names after it is predictable.
const makeRepo = (name = "repo"): string => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-trigger-e2e-"))), name);
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".yok/\n");
  writeFileSync(join(dir, "orchestrate.config.json"), '{ "version": 2 }\n');
  writeFileSync(join(dir, "digest.yaml"), DIGEST);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const makeEnv = () => {
  const home = mkdtempSync(join(tmpdir(), "yok-trigger-e2e-home-"));
  const socket = `yok-e2e-${randomUUID()}`;
  const fakeOut = join(mkdtempSync(join(tmpdir(), "yok-trigger-e2e-out-")), "out.jsonl");
  const env = {
    ...process.env,
    // orchestrate init renames the tmux session it runs in: never the one these tests run in
    TMUX: undefined,
    TMUX_PANE: undefined,
    YOK_HOME: home,
    YOK_TMUX_SOCKET: socket,
    YOK_CLAUDE_BIN: FAKE_AGENT,
    FAKE_AGENT_OUT: fakeOut,
  };
  cleanups.push(() => {
    spawnSync("bun", [NO_DOTENV, CLI, "server", "stop"], { env });
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    rmSync(home, { recursive: true, force: true });
  });
  return { home, fakeOut, env, socket };
};

const yok = (cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) => {
  const run = spawnSync("bun", [NO_DOTENV, CLI, ...args], { cwd, env, encoding: "utf8" });
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
};

// The doctor runs the fake agent with --version; the launch is the call that carries the hooks.
const launches = (fakeOut: string): Array<Record<string, unknown>> =>
  existsSync(fakeOut)
    ? readFileSync(fakeOut, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => Array.isArray(record.argv) && record.argv.includes("--settings"))
    : [];

const ReplySchema = z.looseObject({
  kind: z.string(),
  steps: z.array(z.looseObject({ nodeRunId: z.string() })).default([]),
});

const waitFor = (predicate: () => boolean, timeoutMs = 10_000): void => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    Bun.sleepSync(100);
  }
};

describe("yok trigger", () => {
  test(
    "SC3016: add in checkout digest-repo makes it a project; list, fire from the checkout; log and rm from outside need --project",
    () => {
      const repo = makeRepo("digest-repo");
      const outside = realpathSync(mkdtempSync(join(tmpdir(), "yok-trigger-e2e-outside-")));
      const { env, fakeOut } = makeEnv();

      const added = yok(repo, env, "trigger", "add", "digest.yaml");
      expect(added.code).toBe(0);
      expect(added.stdout).toContain("digest in digest-repo: 0 9 * * * (UTC), next fire ");
      expect(yok(repo, env, "project", "list").stdout).toMatch(
        new RegExp(`digest-repo\\s+ready\\s+${repo}`),
      );

      const listed = yok(repo, env, "trigger", "list");
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("digest  digest-repo");
      expect(listed.stdout).toContain("never fired");

      const fired = yok(repo, env, "trigger", "fire", "digest");
      expect(fired.code).toBe(0);
      const runId = fired.stdout.match(/r-[0-9a-f]{8}/)?.[0];
      expect(runId).toBeDefined();
      waitFor(() => launches(fakeOut).length === 1);
      const launched = launches(fakeOut)[0]?.argv;
      const argv = Array.isArray(launched) ? launched.map(String) : [];
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(argv.at(-1)).toContain('--inputs {"prompt":"summarise yesterday"} --name digest-');

      const lost = yok(outside, env, "trigger", "log", "digest");
      expect(lost.code).not.toBe(0);
      expect(lost.stderr).toContain("pass --project NAME");

      const log = yok(outside, env, "trigger", "log", "digest", "--project", "digest-repo");
      expect(log.code).toBe(0);
      expect(log.stdout).toContain("started");
      expect(log.stdout).toContain(String(runId));

      expect(yok(outside, env, "trigger", "rm", "digest", "--project", "digest-repo").code).toBe(0);
      expect(yok(repo, env, "trigger", "list").stdout).not.toContain("digest");
    },
    TIMEOUT_MS,
  );

  test(
    "SC525: a server started over a yok.db holding a due trigger fires it, leaves an old triggers.json alone, and refuses to remove that project",
    async () => {
      const repo = makeRepo("nightly");
      const { env, home, fakeOut, socket } = makeEnv();
      expect(yok(repo, env, "project", "add").code).toBe(0);
      yok(repo, env, "server", "stop");
      const storage = openStorage(home);
      const saved = await storage.triggers.save({
        kind: "cron",
        name: "digest",
        project: "nightly",
        workflow: join(repo, "digest.yaml"),
        config: null,
        cron: "0 9 * * *",
        timezone: "UTC",
        nextFireAt: new Date(Date.now() - 60_000).toISOString(),
      });
      await storage.close();
      expect(saved.ok).toBe(true);
      const legacy = {
        id: "t-0000aaaa",
        name: "weekly",
        workflowPath: join(repo, "digest.yaml"),
        cwd: repo,
        config: null,
        cron: "0 9 * * 1",
        timezone: "UTC",
        nextFireAt: new Date(Date.now() - 60_000).toISOString(),
        createdAt: "2026-10-01T00:00:00.000Z",
      };
      const oldFile = JSON.stringify({ version: 1, triggers: { [legacy.id]: legacy } });
      writeFileSync(join(home, "triggers.json"), oldFile);

      const listed = yok(repo, env, "trigger", "list");
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain("digest  nightly");
      expect(listed.stdout).not.toContain("weekly");

      waitFor(() => launches(fakeOut).length === 1);
      waitFor(() => yok(repo, env, "trigger", "log", "digest").stdout.includes("started"));
      expect(readFileSync(join(home, "triggers.json"), "utf8")).toBe(oldFile);

      // The run's session ends first, so the trigger is all that holds the project.
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      const removed = yok(repo, env, "project", "remove", "nightly");
      expect(removed.code).not.toBe(0);
      expect(removed.stderr).toContain("digest");
    },
    TIMEOUT_MS,
  );

  test(
    "SC9726: add of yok's standard audit in checkout p is listed, audits a task run that passes, logs that fire for the run, and is removed",
    async () => {
      const repo = makeRepo("p");
      const { env, home, fakeOut } = makeEnv();
      const workflowPath = join(repo, "task.yaml");
      writeFileSync(
        workflowPath,
        'name: task\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n',
      );
      const when = "when a run of task passes or fails";

      const added = yok(repo, env, "trigger", "add", "standard");
      expect(added.code).toBe(0);
      expect(added.stdout).toContain(`standard in p: ${when}`);

      // A task run that passes once the trigger is there: a row as yok run leaves it, then driven.
      yok(repo, env, "server", "stop");
      const storage = openStorage(home);
      await storage.runs.addRun({
        id: "r-0000aaaa",
        project: "p",
        workflow: "task",
        workflowPath,
        inputs: {},
        sessions: [],
        name: null,
        terminal: null,
        config: null,
        tiers: null,
        createdAt: new Date().toISOString(),
      });
      await storage.close();
      const orchestrate = (...args: string[]) => {
        const run = yok(repo, { ...env, YOK_RUN_ID: undefined }, "orchestrate", ...args);
        expect(run.stderr).toBe("");
        return run.stdout;
      };
      orchestrate("init", "feat-x", "--run-id", "r-0000aaaa");
      const next = () => ReplySchema.parse(JSON.parse(orchestrate("next", "--run", "feat-x")));
      const [step] = next().steps;
      orchestrate("exec", String(step?.nodeRunId), "--run", "feat-x");
      expect(next().kind).toBe("finished");

      // The server's first tick, on the next call that needs it, starts the audit.
      const listed = yok(repo, env, "trigger", "list");
      expect(listed.code).toBe(0);
      expect(listed.stdout).toContain(`standard  p  ${when}`);
      waitFor(() => launches(fakeOut).length === 1);

      const log = yok(repo, env, "trigger", "log", "standard");
      expect(log.code).toBe(0);
      expect(log.stdout).toContain("started");
      expect(log.stdout).toContain("for run r-0000aaaa");
      const auditRun = /standard-feat-x-\d{8}-\d{6}/.exec(log.stdout)?.[0];
      expect(auditRun).toBeDefined();
      // each metric that fits the run is one agent step, and no step writes a wrapper
      const built = z
        .looseObject({ nodes: z.array(z.looseObject({ id: z.string(), type: z.string() })) })
        .parse(
          JSON.parse(readFileSync(join(repo, ".yok", String(auditRun), "workflow.yaml"), "utf8")),
        );
      expect(built.nodes.map((node) => `${node.id}:${node.type}`)).toEqual([
        "audit-start:exec",
        "audit-workspace:exec",
        "coverage:agent",
        "audit-cleanup:exec",
      ]);
      expect(yok(repo, env, "trigger", "list").stdout).toMatch(
        /standard {2}p {2}.* {2}last started/,
      );

      expect(yok(repo, env, "trigger", "rm", "standard").code).toBe(0);
      expect(yok(repo, env, "trigger", "list").stdout).not.toContain("standard");
    },
    TIMEOUT_MS,
  );

  test(
    "add for a workflow with no trigger block fails and says why",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();
      writeFileSync(join(repo, "plain.yaml"), DIGEST.replace(/trigger:\n( {2}.*\n){3}/, ""));

      const added = yok(repo, env, "trigger", "add", "plain.yaml");

      expect(added.code).not.toBe(0);
      expect(added.stderr).toContain("has no trigger block");
    },
    TIMEOUT_MS,
  );
});

// Gives REPO, project NAME, a run of task.yaml named feat-x with id ID that has passed, and the
// audits mine.yaml and other.yaml. The server is stopped, so the next yok call starts it again.
const finishedRun = async (
  repo: string,
  env: NodeJS.ProcessEnv,
  home: string,
  name: string,
  id: string,
): Promise<void> => {
  const workflowPath = join(repo, "task.yaml");
  writeFileSync(
    workflowPath,
    'name: task\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n',
  );
  mkdirSync(join(repo, "audits"));
  for (const audit of ["mine", "other"]) {
    writeFileSync(
      join(repo, "audits", `${audit}.yaml`),
      `name: ${audit}\ntype: per-run\nworkflows: [task]\nmetrics: [coverage]\n`,
    );
  }
  mkdirSync(join(repo, "sub"));
  expect(yok(repo, env, "project", "add").code).toBe(0);
  yok(repo, env, "server", "stop");
  const storage = openStorage(home);
  await storage.runs.addRun({
    id,
    project: name,
    workflow: "task",
    workflowPath,
    inputs: {},
    sessions: [],
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: new Date().toISOString(),
  });
  await storage.close();
  const orchestrate = (...args: string[]) =>
    yok(repo, { ...env, YOK_RUN_ID: undefined }, "orchestrate", ...args).stdout;
  orchestrate("init", "feat-x", "--run-id", id);
  const next = () => ReplySchema.parse(JSON.parse(orchestrate("next", "--run", "feat-x")));
  const [step] = next().steps;
  orchestrate("exec", String(step?.nodeRunId), "--run", "feat-x");
  expect(next().kind).toBe("finished");
};

// The run id `yok audit` printed, and the run it audits.
const auditedRun = async (home: string, stdout: string): Promise<unknown> => {
  const runId = /\((r-[0-9a-f]+)\)/.exec(stdout)?.[1] ?? "";
  const storage = openStorage(home);
  const run = await storage.runs.findRun(runId);
  await storage.close();
  return run?.inputs.forRun;
};

describe("yok audit", () => {
  test(
    "with run feat-x in projects p and q, it audits this checkout's p by default, q with --project q, and with --remote reads a relative audit path from the project's root",
    async () => {
      const { env, home } = makeEnv();
      const p = makeRepo("p");
      const q = makeRepo("q");
      await finishedRun(p, env, home, "p", "r-0000aaaa");
      await finishedRun(q, env, home, "q", "r-0000bbbb");
      const sub = join(p, "sub");

      const plain = yok(sub, env, "audit", "../audits/mine.yaml", "--run", "feat-x");
      expect(plain.stderr).toBe("");
      expect(await auditedRun(home, plain.stdout)).toBe("r-0000aaaa");

      const other = ["audit", "../audits/other.yaml", "--run", "feat-x", "--project", "q"];
      const inQ = yok(sub, env, ...other);
      expect(inQ.stderr).toBe("");
      expect(await auditedRun(home, inQ.stdout)).toBe("r-0000bbbb");

      const login = {
        ...env,
        YOK_SERVER_URL: `http://127.0.0.1:${readFileSync(join(home, "server.port"), "utf8").trim()}`,
        YOK_SERVER_TOKEN: "local",
      };
      const remote = ["--remote", "audit", "audits/other.yaml", "--run", "feat-x"];
      const viaRemote = yok(sub, login, ...remote, "--project", "p");
      expect(viaRemote.stderr).toBe("");
      expect(await auditedRun(home, viaRemote.stdout)).toBe("r-0000aaaa");
    },
    TIMEOUT_MS,
  );

  test(
    "SC9708: from subfolder sub, audit ../audits/mine.yaml is read from the cwd and starts on the passed run",
    async () => {
      const repo = makeRepo("p");
      const { env, home } = makeEnv();
      await finishedRun(repo, env, home, "p", "r-0000bbbb");

      const started = yok(
        join(repo, "sub"),
        env,
        "audit",
        "../audits/mine.yaml",
        "--run",
        "feat-x",
      );

      expect(started.stderr).toBe("");
      expect(started.stdout).toContain(
        "started audit ../audits/mine.yaml of feat-x as run mine-feat-x-",
      );
    },
    TIMEOUT_MS,
  );
});

// A finished task run whose one stage is code-review and whose pull request has a comment from
// someone other than yok and the PR's author, read through a gh stand-in first on PATH.
const reviewedRun = async (repo: string, env: NodeJS.ProcessEnv, home: string) => {
  const url = "https://github.com/o/r/pull/7";
  writeFileSync(
    join(repo, "task.yaml"),
    'name: task\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n',
  );
  expect(yok(repo, env, "project", "add").code).toBe(0);
  yok(repo, env, "server", "stop");
  const storage = openStorage(home);
  await storage.runs.addRun({
    id: "r-0000cccc",
    project: "repo",
    workflow: "task",
    workflowPath: join(repo, "task.yaml"),
    inputs: {},
    sessions: [],
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: new Date().toISOString(),
  });
  await storage.close();
  const orchestrate = (...args: string[]) =>
    yok(repo, { ...env, YOK_RUN_ID: undefined }, "orchestrate", ...args).stdout;
  orchestrate("init", "feat-x", "--run-id", "r-0000cccc");
  const [step] = ReplySchema.parse(JSON.parse(orchestrate("next", "--run", "feat-x"))).steps;
  orchestrate("exec", String(step?.nodeRunId), "--run", "feat-x");
  expect(ReplySchema.parse(JSON.parse(orchestrate("next", "--run", "feat-x"))).kind).toBe(
    "finished",
  );
  // the run's pull request, as an agent's done would have recorded it
  const after = openStorage(home);
  const state = await after.runs.readState("r-0000cccc");
  if (state === null) throw new Error("the run has no state");
  const [first] = Object.values(state.nodeRuns);
  if (first === undefined) throw new Error("the run has no node run");
  const pr = {
    ...first,
    nodeRunId: "pr",
    stage: "code-review",
    agentState: { agent: "claude", tier: "deep", model: "m", sessionId: "s1", tokens: null },
    artifacts: [{ type: "pull-request", name: "repo", url }],
  };
  const base = state.lastEventSeq;
  const reviewEvent = (
    offset: number,
    type: "workflow.node.started" | "workflow.node.completed",
  ) => ({
    schemaVersion: 1 as const,
    seq: base + offset,
    id: `e-review-${offset}`,
    ts: new Date().toISOString(),
    type,
    source: "test",
    runId: "r-0000cccc",
    nodeId: "review",
    nodeRunId: "pr",
    payload:
      type === "workflow.node.started"
        ? { nodeType: "agent", stage: "code-review" }
        : { nodeType: "agent", attempts: 1 },
  });
  const withPr = { ...state, nodeRuns: { ...state.nodeRuns, pr } };
  for (const [offset, type] of [
    [1, "workflow.node.started"],
    [2, "workflow.node.completed"],
  ] as const) {
    await after.runs.appendEvent("r-0000cccc", {
      event: reviewEvent(offset, type),
      state: { ...withPr, lastEventSeq: base + offset },
      expectedSeq: base + offset - 1,
    });
  }
  await after.close();
  const shim = mkdtempSync(join(tmpdir(), "yok-gh-"));
  const author = { login: "ann" };
  const said = (login: string, body: string) => ({
    id: `c-${login}`,
    author: { login },
    authorAssociation: "MEMBER",
    body,
    url,
    createdAt: "2026-12-24T09:00:00Z",
  });
  const files = {
    "pr.json": {
      number: 7,
      url,
      state: "OPEN",
      title: "Say hello",
      body: "",
      headRefName: "feat",
      baseRefName: "main",
      headRefOid: "a".repeat(40),
      isDraft: false,
      isCrossRepository: false,
      author,
    },
    "conversation.json": { comments: [said("bob", "this loop never ends")], reviews: [] },
    "threads.json": {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    },
  };
  for (const [file, body] of Object.entries(files))
    writeFileSync(join(shim, file), JSON.stringify(body));
  const script = [
    "#!/bin/sh",
    `dir=${JSON.stringify(shim)}`,
    'case "$*" in',
    '  *"--json comments,reviews"*) cat "$dir/conversation.json";;',
    '  *"api graphql"*) cat "$dir/threads.json";;',
    '  *"pr view"*) cat "$dir/pr.json";;',
    '  *) echo "unexpected gh $*" >&2; exit 1;;',
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(shim, "gh"), script);
  chmodSync(join(shim, "gh"), 0o755);
  return { ...env, TZ: "UTC", PATH: `${shim}:${process.env.PATH ?? ""}` };
};

describe("yok trigger for a nightly audit", () => {
  test(
    "SC9840: trigger add review stores an audit-cron trigger, and fire audits the run with an outside comment once, not twice",
    async () => {
      const repo = makeRepo("repo");
      const { env: baseEnv, home } = makeEnv();
      const env = await reviewedRun(repo, baseEnv, home);

      const added = yok(repo, env, "trigger", "add", "review");
      expect(added.stderr).toBe("");
      expect(added.stdout).toContain("review in repo: 30 23 * * *");
      const listed = yok(repo, env, "trigger", "list");
      expect(listed.stdout).toContain("each run of task that ended that day or the day before");
      expect(listed.stdout).toMatch(/next \d{4}-\d{2}-\d{2}T23:30:00\.000Z/);

      const first = yok(repo, env, "trigger", "fire", "review");
      expect([first.code, first.stderr]).toEqual([0, ""]);
      const second = yok(repo, env, "trigger", "fire", "review");
      expect(second.code).toBe(0);

      const log = yok(repo, env, "trigger", "log", "review");
      expect(log.stdout.match(/for run r-0000cccc/g)).toHaveLength(1);
      expect(log.stdout).toContain("started");
      const storage = openStorage(home);
      const audits = (await storage.runs.listRuns()).filter((run) => run.source === "audit");
      await storage.close();
      expect(audits.map((run) => run.inputs.forRun)).toEqual(["r-0000cccc"]);

      expect(yok(repo, env, "trigger", "rm", "review").code).toBe(0);
      expect(yok(repo, env, "trigger", "list").stdout).not.toContain("review");
    },
    TIMEOUT_MS * 2,
  );
});

describe("yok trigger for a weekly audit", () => {
  test(
    "SC9919: trigger add weekly is listed with its cron and next fire, and fire starts a weekly audit run that log shows started",
    async () => {
      const repo = makeRepo("repo");
      const { env, home } = makeEnv();

      const added = yok(repo, env, "trigger", "add", "weekly");
      expect([added.code, added.stderr]).toEqual([0, ""]);
      const listed = yok(repo, env, "trigger", "list");
      expect(listed.stdout).toContain("weekly");
      expect(listed.stdout).toContain("0 2 * * 6");
      expect(listed.stdout).toMatch(/next \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z/);

      const fired = yok(repo, env, "trigger", "fire", "weekly");
      expect([fired.code, fired.stderr]).toEqual([0, ""]);

      const storage = openStorage(home);
      const audits = (await storage.runs.listRuns()).filter((run) => run.source === "audit");
      await storage.close();
      expect(audits).toHaveLength(1);
      expect(audits[0]?.inputs).toMatchObject({ type: "weekly" });
      const log = yok(repo, env, "trigger", "log", "weekly");
      expect(log.stdout).toContain("started");
      expect(log.stdout).toContain(`run ${audits[0]?.id}`);
    },
    TIMEOUT_MS * 2,
  );
});

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "@yok/sdk";
import { github } from "./github.ts";
import type { GhRun } from "./index.ts";

const run = (id: number) => ({
  id,
  path: ".github/workflows/test.yml@refs/pull/7/merge",
  head_branch: "fix-a",
  head_sha: "a1b2c3",
  run_attempt: 2,
  status: "completed",
  conclusion: "success",
  created_at: "2026-12-01T10:00:00Z",
  html_url: `https://github.com/acme/web/actions/runs/${id}`,
});

const page = (from: number, count: number) =>
  JSON.stringify({
    total_count: 130,
    workflow_runs: Array.from({ length: count }, (_, index) => run(from + index)),
  });

const LOG = [
  "2026-12-01T10:00:00.0000000Z ##[group]Run actions/checkout@v4",
  "2026-12-01T10:00:01.0000000Z cloning",
  "2026-12-01T10:00:02.0000000Z ##[group]Run bun install",
  "2026-12-01T10:00:03.0000000Z installed 4 packages",
  "2026-12-01T10:00:04.0000000Z ##[group]Run bun test",
  "2026-12-01T10:00:05.0000000Z (fail) refunds > rounds [0.1ms]",
].join("\n");

const calls: string[][] = [];
const gh: GhRun = (args) => {
  calls.push([...args]);
  const text = args.join(" ");
  if (text.startsWith("pr list")) {
    return {
      ok: true,
      value: JSON.stringify([
        {
          number: 7,
          url: "https://github.com/acme/web/pull/7",
          title: "Fix a",
          createdAt: "2026-12-01T09:00:00Z",
          mergedAt: "2026-12-02T09:00:00Z",
          headRefName: "fix-a",
          headRefOid: "a1b2c3",
        },
        {
          number: 8,
          url: "https://github.com/acme/web/pull/8",
          title: "Fix b",
          createdAt: "2026-12-01T09:30:00Z",
          mergedAt: "2026-12-02T09:30:00Z",
          headRefName: "fix-b",
          headRefOid: "d4e5f6",
        },
      ]),
    };
  }
  if (text.includes("actions/runs?") && text.endsWith("&page=1"))
    return { ok: true, value: page(1, 100) };
  if (text.includes("actions/runs?") && text.endsWith("&page=2"))
    return { ok: true, value: page(101, 30) };
  if (text.includes("attempts/1/jobs")) {
    return {
      ok: true,
      value: JSON.stringify({
        jobs: [
          {
            id: 55,
            name: "test",
            conclusion: "failure",
            steps: [
              { name: "Run actions/checkout@v4", conclusion: "success" },
              { name: "Run bun install", conclusion: "success" },
              { name: "Run bun test", conclusion: "failure" },
            ],
          },
        ],
      }),
    };
  }
  return { ok: false, error: `unexpected gh ${text}` };
};

describe("github provider", () => {
  test("SC9301: GitHub's replies become changes, runs, jobs and one step's log", () => {
    const changes = github.mergedChanges(
      gh,
      "acme/web",
      "2026-12-01T00:00:00.123Z",
      "2026-12-08T00:00:00.456Z",
    );
    expect(changes).toEqual({
      ok: true,
      value: [
        {
          number: 7,
          url: "https://github.com/acme/web/pull/7",
          title: "Fix a",
          createdAt: "2026-12-01T09:00:00Z",
          mergedAt: "2026-12-02T09:00:00Z",
          branch: "fix-a",
          sha: "a1b2c3",
        },
        {
          number: 8,
          url: "https://github.com/acme/web/pull/8",
          title: "Fix b",
          createdAt: "2026-12-01T09:30:00Z",
          mergedAt: "2026-12-02T09:30:00Z",
          branch: "fix-b",
          sha: "d4e5f6",
        },
      ],
    });
    const listed = calls.find((args) => args[0] === "pr") ?? [];
    const search = listed[listed.indexOf("--search") + 1];
    expect(search).toBe("merged:2026-12-01T00:00:00Z..2026-12-08T00:00:00Z");
    expect(listed[listed.indexOf("--limit") + 1]).toBe("1000");

    calls.length = 0;
    const runs = github.runs(gh, "acme/web", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z");
    expect(runs.ok && runs.value).toHaveLength(130);
    expect(calls).toHaveLength(2);
    expect(runs.ok && runs.value[0]).toMatchObject({
      workflow: ".github/workflows/test.yml",
      attempt: 2,
      sha: "a1b2c3",
    });

    const jobs = github.jobs(gh, "acme/web", 1, 1);
    expect(jobs.ok && jobs.value[0]?.steps[2]).toEqual({
      name: "Run bun test",
      conclusion: "failure",
    });

    const step = { workflow: "w", job: "j", step: "Run bun install", run: "bun install", cwd: "." };
    expect(github.stepLog(LOG, step)).toBe("##[group]Run bun install\ninstalled 4 packages");
  });

  test("a step's log is the part whose marker is its whole first line, and none without a marker", () => {
    const log = [
      "2026-12-01T10:00:00.0000000Z ##[group]Run bun run test:e2e",
      "2026-12-01T10:00:01.0000000Z (fail) e2e > opens",
      "2026-12-01T10:00:02.0000000Z ##[group]Run bun run test",
      "2026-12-01T10:00:03.0000000Z (fail) unit > adds",
    ].join("\n");
    const step = (run: string) => ({ workflow: "w", job: "j", step: `Run ${run}`, run, cwd: "." });
    expect(github.stepLog(log, step("bun run test"))).toBe(
      "##[group]Run bun run test\n(fail) unit > adds",
    );
    expect(github.stepLog(log, step("bun test"))).toBe("");
  });

  test("a job log gh refuses for its escape sequences is read again with --allow-escape-sequences", () => {
    const logCalls: string[] = [];
    const refusing: GhRun = (args) => {
      logCalls.push(args.join(" "));
      if (args.includes("--allow-escape-sequences")) return { ok: true, value: LOG };
      return {
        ok: false,
        error:
          "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
      };
    };
    expect(github.jobLog(refusing, "acme/web", 55)).toEqual({ ok: true, value: LOG });
    expect(logCalls).toEqual([
      "api repos/acme/web/actions/jobs/55/logs",
      "api repos/acme/web/actions/jobs/55/logs --allow-escape-sequences",
    ]);
    const failing: GhRun = () => ({ ok: false, error: "HTTP 404: Not Found" });
    expect(github.jobLog(failing, "acme/web", 55)).toEqual({
      ok: false,
      error: "HTTP 404: Not Found",
    });
  });

  test("more runs or pull requests than GitHub returns is an error, not a short list", () => {
    const pageCalls: string[] = [];
    const full: GhRun = (args) => {
      const text = args.join(" ");
      pageCalls.push(text);
      if (text.startsWith("pr list")) {
        const pr = {
          number: 1,
          url: "u",
          title: "t",
          createdAt: "c",
          mergedAt: "m",
          headRefName: "b",
          headRefOid: "s",
        };
        return { ok: true, value: JSON.stringify(Array.from({ length: 1000 }, () => pr)) };
      }
      return {
        ok: true,
        value: JSON.stringify({
          total_count: 1500,
          workflow_runs: Array.from({ length: 100 }, (_, index) => run(index)),
        }),
      };
    };
    const runs = github.runs(full, "acme/web", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z");
    expect(runs).toEqual({ ok: false, error: "GitHub listed 1500 runs but returns at most 1000" });
    expect(pageCalls).toHaveLength(10);
    const changes = github.mergedChanges(
      full,
      "acme/web",
      "2026-12-01T00:00:00Z",
      "2026-12-08T00:00:00Z",
    );
    expect(changes).toEqual({
      ok: false,
      error: "GitHub listed more merged pull requests than it returns (1000)",
    });
  });

  test("a reply that is not JSON or has the wrong shape is an error naming what was read", () => {
    const answer =
      (value: string): GhRun =>
      () => ({ ok: true, value });
    expect(github.jobs(answer("<html>"), "acme/web", 1, 1)).toEqual({
      ok: false,
      error: "GitHub's jobs reply is not JSON",
    });
    const wrong = github.jobs(answer('{"jobs": [{"id": "x"}]}'), "acme/web", 1, 1);
    expect(!wrong.ok && wrong.error).toStartWith("GitHub's jobs reply: ");
  });

  test.each<readonly [string, Result<string>]>([
    ["git@github.com:acme/web.git", { ok: true, value: "acme/web" }],
    ["https://github.com/acme/web", { ok: true, value: "acme/web" }],
    ["https://gitlab.com/acme/web.git", { ok: false, error: "the repo's origin is not on GitHub" }],
  ])("ready reads origin %s", (origin, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "github-ready-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
    expect(github.ready(() => ({ ok: true, value: "" }), dir)).toEqual(expected);
  });

  test("testSteps keeps workflows that run on pull requests, as a word, a list or a mapping", async () => {
    const dir = mkdtempSync(join(tmpdir(), "github-steps-"));
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    const workflow = (on: string, run: string) =>
      `on: ${on}\njobs:\n  t:\n    steps:\n      - run: ${run}\n`;
    writeFileSync(join(dir, ".github/workflows/a.yml"), workflow("[push, pull_request]", "a"));
    writeFileSync(join(dir, ".github/workflows/b.yaml"), workflow("{ pull_request: {} }", "b"));
    writeFileSync(join(dir, ".github/workflows/c.yml"), workflow("push", "c"));
    writeFileSync(join(dir, ".github/workflows/d.yml"), workflow("[push]", "d"));
    writeFileSync(join(dir, ".github/workflows/notes.txt"), workflow("pull_request", "e"));
    const steps = await github.testSteps(dir);
    expect(steps.map((step) => step.run)).toEqual(["a", "b"]);
  });
});

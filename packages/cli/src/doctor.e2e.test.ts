import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoctorJsonSchema } from "@yok/core";

const CLI = join(import.meta.dir, "index.ts");

const WORKFLOW = [
  "name: needs-key",
  "doctor:",
  "  - check: env",
  "    key: DOCTOR_E2E_KEY",
  "    fix: Set DOCTOR_E2E_KEY in .env",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "",
].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const doctor = (files: Record<string, string>, args: readonly string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "yok-doctor-e2e-"));
  dirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const {
    DOCTOR_E2E_KEY: _unset,
    SLACK_BOT_TOKEN: _token,
    SLACK_CHANNEL_ID: _channel,
    ...env
  } = process.env;
  const result = spawnSync("bun", [CLI, "doctor", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...env, LOG_LEVEL: "" },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

const rowOf = (stdout: string, name: string) =>
  DoctorJsonSchema.parse(JSON.parse(stdout)).results.find((row) => row.name === name);

describe("yok doctor --workflow", () => {
  test("a declared env key missing from .env blocks and shows the declared fix", () => {
    const { code, stdout } = doctor({ "wf.yaml": WORKFLOW }, ["--workflow", "wf.yaml", "--json"]);
    expect(code).toBe(1);
    expect(rowOf(stdout, "env:DOCTOR_E2E_KEY")).toMatchObject({
      status: "fail",
      optional: false,
      fix: ["Set DOCTOR_E2E_KEY in .env"],
    });
  });

  test("the same key set in .env passes without printing its value", () => {
    const { stdout } = doctor({ "wf.yaml": WORKFLOW, ".env": "DOCTOR_E2E_KEY=top-secret\n" }, [
      "--workflow",
      "wf.yaml",
      "--json",
    ]);
    expect(rowOf(stdout, "env:DOCTOR_E2E_KEY")).toMatchObject({ status: "ok" });
    expect(stdout).not.toContain("top-secret");
  });

  test("a workflow envFile that is missing fails the env check naming the file", () => {
    const { stdout } = doctor({ "wf.yaml": `envFile: gone.env\n${WORKFLOW}` }, [
      "--workflow",
      "wf.yaml",
      "--json",
    ]);
    const row = rowOf(stdout, "env:DOCTOR_E2E_KEY");
    expect(row?.status).toBe("fail");
    expect(row?.detail).toContain("gone.env");
  });

  test("a workflow on pi gets pi's checks in place of Claude's", () => {
    const piWorkflow = `agent: pi\n${WORKFLOW}`;
    const { stdout } = doctor({ "wf.yaml": piWorkflow }, ["--workflow", "wf.yaml", "--json"]);
    expect(rowOf(stdout, "pi")).toBeDefined();
    expect(rowOf(stdout, "pi-plugin")).toBeDefined();
    expect(rowOf(stdout, "claude")).toBeUndefined();
  });

  test("SC17: without --workflow the tmux and claude rows are present and the declared checks do not run", () => {
    const { stdout } = doctor({ "wf.yaml": WORKFLOW }, ["--json"]);
    expect(rowOf(stdout, "tmux")).toBeDefined();
    expect(rowOf(stdout, "claude")).toBeDefined();
    expect(rowOf(stdout, "env:DOCTOR_E2E_KEY")).toBeUndefined();
  });

  test("a workflow that does not compile prints its error and exits 1", () => {
    const { code, stderr } = doctor({}, ["--workflow", "missing.yaml"]);
    expect(code).toBe(1);
    expect(stderr).toContain("missing-workflow:");
  });
});

describe("yok doctor's notifier row", () => {
  test("a config notifier, without --workflow, with the Slack keys in the config's env is ok", () => {
    const config = {
      version: 2,
      notifier: {},
      env: { SLACK_BOT_TOKEN: "xoxb-e2e", SLACK_CHANNEL_ID: "C1" },
    };
    const { stdout } = doctor({ "orchestrate.config.json": JSON.stringify(config) }, ["--json"]);
    expect(rowOf(stdout, "notifier")?.status).toBe("ok");
  });
});

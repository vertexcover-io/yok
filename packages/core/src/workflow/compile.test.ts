import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, type Notifier, runDirOf, type Samskara } from "@yok/sdk";
import { createState } from "@yok/sdk/internal";
import { noProjectConfig } from "../stage.ts";
import { buildWaitingPayload } from "../trigger-wait.ts";
import { checkSkips, compileWorkflow, readWorkflowFile, runStageDirs } from "./compile.ts";
import { evaluateBoolean, type NodeResult, resolveValue, type Scope } from "./evaluate.ts";
import { DEMO_STAGES, type DemoStage, writeStages } from "./test-stages.ts";
import {
  type InputDeclarations,
  NodeFailure,
  type PlanNode,
  resolveWorkflowInputs,
  WorkflowError,
  type WorkflowErrorCode,
  type WorkflowPlan,
} from "./types.ts";

let workflowCount = 0;
const workflowDir = mkdtempSync(join(tmpdir(), "wf-yaml-"));
type Plan = Awaited<ReturnType<typeof compileWorkflow>>;

const compile = (source: string) => {
  workflowCount += 1;
  const path = join(workflowDir, `workflow-${workflowCount}.yml`);
  writeFileSync(path, source);
  return compileWorkflow(path);
};

const rejection = async (source: string): Promise<WorkflowError> => {
  try {
    await compile(source);
  } catch (error) {
    if (error instanceof WorkflowError) return error;
    throw error;
  }
  throw new Error("expected compileWorkflow to reject");
};

const script = (id: string, extra = ""): string => `
  - id: ${id}
    type: exec
    runtime: sh
    script: "true"
    input: null${extra}`;

const workflow = (nodes: string): string => `name: test\nnodes:${nodes}\n`;

const resolveFailure = (value: string, scope: Scope): NodeFailure => {
  try {
    resolveValue(value, scope);
  } catch (error) {
    if (error instanceof NodeFailure) return error;
    throw error;
  }
  throw new Error(`expected ${value} to fail`);
};

describe("compile", () => {
  test("SC1: a top-level agent: codex reaches the plan, a missing key means claude, and agent: pi reaches the plan", async () => {
    expect((await compile(`agent: codex\n${workflow(script("a"))}`)).agent).toBe("codex");
    expect((await compile(workflow(script("a")))).agent).toBe("claude");
    expect((await compile(`agent: pi\n${workflow(script("a"))}`)).agent).toBe("pi");
  });

  test("SC19: a top-level tiers: set reaches the plan, a missing key compiles to {}, and a bad entry or a top-level tier is a schema error", async () => {
    const tiers = "tiers:\n  default: deep\n  models:\n    deep: { model: opus-x, effort: high }\n";
    expect((await compile(`${tiers}${workflow(script("a"))}`)).tiers).toEqual({
      default: "deep",
      models: { deep: { model: "opus-x", effort: "high" } },
    });
    expect((await compile(workflow(script("a")))).tiers).toEqual({});
    const bad = [
      "tiers:\n  models:\n    deep: { effort: high }\n",
      "tiers:\n  models:\n    deep: { model: opus-x, effort: extreme }\n",
      "tiers:\n  models:\n    deep-think: { model: opus-x }\n",
      "tiers:\n  deep: { model: opus-x }\n",
      "tier: deep\n",
    ];
    for (const entry of bad) {
      expect((await rejection(`${entry}${workflow(script("a"))}`)).code).toBe("schema");
    }
  });

  test("SC504: policies.interaction false reaches the plan, and 3 is a schema error naming policies.interaction and the allowed values", async () => {
    const plan = await compile(`policies: { interaction: false }\n${workflow(script("a"))}`);
    expect(plan.policies).toEqual({ interaction: false });
    const bad = await rejection(`policies: { interaction: 3 }\n${workflow(script("a"))}`);
    expect(bad.code).toBe("schema");
    expect(bad.message).toContain("policies.interaction");
    expect(bad.message).toContain("must be true or false");
  });

  test("a top-level env and envFile reach the plan, a missing env is empty, and a lowercase env name is a schema error", async () => {
    const plan = await compile(
      `env: { API_URL: "http://x" }\nenvFile: ../shared/dev.env\n${workflow(script("a"))}`,
    );
    expect(plan.env).toEqual({ API_URL: "http://x" });
    expect(plan.envFile).toBe("../shared/dev.env");
    expect((await compile(workflow(script("a")))).env).toEqual({});
    expect((await rejection(`env: { apiUrl: x }\n${workflow(script("a"))}`)).code).toBe("schema");
    expect((await compile(`envFile: /etc/x.env\n${workflow(script("a"))}`)).envFile).toBe(
      "/etc/x.env",
    );
  });

  const wait = (fields: string): string => workflow(`\n  - { id: merged, type: wait${fields} }`);

  test.each([
    ["a trigger", ", trigger: pull-request", { trigger: "pull-request", input: null }],
    ["a duration", ", durationMs: 5, input: null", { durationMs: 5, input: null }],
  ])("SC9001: a wait step with %s compiles", async (_name, fields, expected) => {
    expect((await compile(wait(fields))).nodes).toMatchObject([{ type: "wait", ...expected }]);
  });

  test.each([
    ["both a trigger and a duration", ", trigger: pull-request, durationMs: 5"],
    ["neither a trigger nor a duration", ""],
  ])(
    "SC9001: a wait step with %s is refused, saying it needs one of them",
    async (_name, fields) => {
      const refused = await rejection(wait(fields));
      expect(refused.code).toBe("schema");
      expect(refused.message).toContain("wait needs durationMs or trigger, not both");
    },
  );

  test.each([
    ["the step's over the config's", ", checkEvery: 1m, waitAfterComment: 0s", "3m", 60_000, 0],
    ["the config's over the default", "", "3m", 180_000, 300_000],
    ["the default", "", undefined, 120_000, 300_000],
  ])(
    "SC9026: a waiting run uses %s setting",
    async (_name, fields, checkEvery, checkEveryMs, waitAfterCommentMs) => {
      const source = wait(`, trigger: pull-request${fields}`);
      const [node] = (await compile(source)).nodes;
      if (node?.type !== "wait") throw new Error("expected a wait step");
      const config = ConfigSchema.parse({ version: 2, pullRequest: { checkEvery } });
      const opened = {
        nodeRunId: "nr-open",
        nodeType: "agent" as const,
        status: "completed" as const,
        startedAt: "2026-12-27T09:00:00.000Z",
        completedAt: "2026-12-27T09:00:00.000Z",
        artifacts: [
          { type: "pull-request" as const, name: "r", url: "https://github.com/o/r/pull/1" },
        ],
      };
      writeFileSync(join(workflowDir, "workflow.yaml"), source);
      const created = await createState({
        runId: "r-1",
        runDir: workflowDir,
        version: "1.0.0",
        eventHandlers: {},
      });
      const state = { ...created, nodeRuns: { open: opened } };

      expect(buildWaitingPayload(node, state, config)).toEqual({
        trigger: "pull-request",
        checkEveryMs,
        waitAfterCommentMs,
      });
    },
  );

  test("SC9026: a wait step keeps its settings as written, so its saved plan compiles again", async () => {
    const fields = ", trigger: pull-request, checkEvery: 1m, waitAfterComment: 30m";
    expect((await compile(wait(fields))).nodes).toMatchObject([
      { checkEvery: "1m", waitAfterComment: "30m" },
    ]);
  });

  test.each([
    ["checkEvery: 30s", ", trigger: pull-request, checkEvery: 30s", "Must be at least 1m"],
    [
      "waitAfterComment: 31m",
      ", trigger: pull-request, waitAfterComment: 31m",
      "Must be at most 30m",
    ],
    [
      "checkEvery beside durationMs",
      ", durationMs: 5, checkEvery: 2m",
      "checkEvery and waitAfterComment need trigger",
    ],
  ])("SC9026: a wait step with %s is refused", async (_name, fields, message) => {
    const refused = await rejection(wait(fields));
    expect(refused.code).toBe("schema");
    expect(refused.message).toContain(message);
  });

  const includedChild = (name: string, settings: string): string => {
    const childPath = join(workflowDir, `${name}.yml`);
    writeFileSync(childPath, `name: child\n${settings}nodes:${script("c")}\n`);
    return workflow(
      `\n  - id: child\n    type: include\n    workflow: ${childPath}\n    input: null`,
    );
  };

  test.each([
    {
      name: "env and envFile",
      child: "envFile: child.env\nenv: { FOO_TOKEN: abc }\n",
      top: 'env: { TOP: "1" }\n',
      read: (plan: Plan) => ({ env: plan.env, envFile: plan.envFile }),
      unset: { env: {}, envFile: undefined },
      topValue: { env: { TOP: "1" }, envFile: undefined },
    },
    {
      name: "systemPrompt",
      child: "systemPrompt: { mode: replace, file: child.md }\n",
      top: "systemPrompt: { mode: append, file: top.md }\n",
      read: (plan: Plan) => plan.systemPrompt,
      unset: undefined,
      topValue: { mode: "append", file: "top.md" },
    },
    {
      name: "mcpServers",
      child: "mcpServers:\n  child: { command: child-server }\n",
      top: "mcpServers:\n  top: { command: top-server }\n",
      read: (plan: Plan) => plan.mcpServers,
      unset: undefined,
      topValue: { top: { command: "top-server" } },
    },
  ])(
    "an included workflow's $name is ignored: the plan keeps only the top workflow's, set or unset",
    async ({ name, child, top, read, unset, topValue }) => {
      const included = includedChild(`child-with-${name.replace(/\W+/g, "-")}`, child);
      expect(read(await compile(included))).toEqual(unset);
      expect(read(await compile(`${top}${included}`))).toEqual(topValue);
    },
  );

  test.each([
    {
      name: "systemPrompt",
      sets: [
        [
          "systemPrompt: { mode: replace, file: prompts/rules.md }\n",
          { mode: "replace", file: "prompts/rules.md" },
        ],
        ["systemPrompt: none\n", "none"],
      ] as const,
      bad: "systemPrompt: { mode: prepend, file: a.md }\n",
      read: (plan: Plan) => plan.systemPrompt,
    },
    {
      name: "mcpServers",
      sets: [
        [
          "mcpServers:\n  mytool: { command: npx, args: [-y, my-mcp-server], env: [MYTOOL_KEY] }\n",
          { mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] } },
        ],
      ] as const,
      bad: 'mcpServers:\n  "my.tool": { command: npx }\n',
      read: (plan: Plan) => plan.mcpServers,
    },
  ])(
    "a top-level $name reaches the plan, a missing one is undefined, and a bad one is a schema error naming it",
    async ({ name, sets, bad, read }) => {
      for (const [setting, expected] of sets) {
        expect(read(await compile(`${setting}${workflow(script("a"))}`))).toEqual(expected);
      }
      expect(read(await compile(workflow(script("a"))))).toBeUndefined();
      const error = await rejection(`${bad}${workflow(script("a"))}`);
      expect(error.code).toBe("schema");
      expect(error.path).toContain(name);
    },
  );

  test("rejects broken workflow.yaml schema references in nested and included nodes", async () => {
    const missing = join(workflowDir, "missing-output-schema.ts");
    const nested = workflow(
      `\n  - id: repeat\n    type: loop\n    input: null\n    maxIterations: 1\n    until: "{{ true }}"\n    nodes:\n      - id: inner\n        type: exec\n        runtime: sh\n        script: "true"\n        input: null\n        output: { module: ${missing}, zodSchema: answer }`,
    );
    expect((await rejection(nested)).code).toBe("missing-module");

    const includedPath = join(workflowDir, "included-with-missing-schema.yml");
    writeFileSync(
      includedPath,
      workflow(script("inside", `\n    output: { module: ${missing}, zodSchema: answer }`)),
    );
    const included = workflow(
      `\n  - id: child\n    type: include\n    workflow: ${includedPath}\n    input: null`,
    );
    expect((await rejection(included)).code).toBe("missing-module");
  });

  test("SC1 — an unknown node field is rejected with its path", async () => {
    const error = await rejection(workflow(script("a", "\n    comand: x")));
    expect(error.code).toBe("schema");
    expect(error.message).toContain("nodes.0");
    expect(error.message).toContain("comand");
  });

  test("SC2 — malformed YAML is rejected before any shape check", async () => {
    const error = await rejection("name: test\nnodes:\n  - id: a\n    input: { from: x\n");
    expect(error.code).toBe("yaml");
  });

  test("SC3 — a node without input is rejected", async () => {
    const error = await rejection(
      workflow("\n  - id: a\n    type: exec\n    runtime: sh\n    script: 'true'"),
    );
    expect(error.code).toBe("schema");
    expect(error.message).toContain("input");
    await expect(compile(workflow(script("a")))).resolves.toBeDefined();
  });

  test("SC4 — an exec node must be exactly a script or exactly a function", async () => {
    const both = workflow(script("a", "\n    module: ./x.ts\n    functionName: f"));
    const neither = workflow("\n  - id: a\n    type: exec\n    input: null");
    for (const source of [both, neither]) {
      expect((await rejection(source)).code).toBe("schema");
    }
    const fn = workflow(
      "\n  - id: a\n    type: exec\n    module: ./x.ts\n    functionName: f\n    input: null",
    );
    await expect(compile(fn)).resolves.toBeDefined();
    await expect(compile(workflow(script("a")))).resolves.toBeDefined();
  });

  test("IW7 — an exec node runs inline unless it asks for background, and any other mode is rejected", async () => {
    const [plain, background] = await Promise.all([
      compile(workflow(script("a"))),
      compile(workflow(script("a", "\n    mode: background"))),
    ]);
    expect(plain.nodes[0]).toMatchObject({ mode: "inline" });
    expect(background.nodes[0]).toMatchObject({ mode: "background" });
    const error = await rejection(workflow(script("a", "\n    mode: later")));
    expect(error.code).toBe("schema");
  });

  test("SC6: an agent node accepts mode: inline or subagent and rejects any other", async () => {
    const agent = (extra = ""): string =>
      workflow(`\n  - id: ask\n    type: agent\n    prompt: p\n    input: null${extra}`);
    const [plain, subagent] = await Promise.all([
      compile(agent()),
      compile(agent("\n    mode: subagent")),
    ]);
    expect(plain.nodes[0]).not.toHaveProperty("mode");
    expect(subagent.nodes[0]).toMatchObject({ mode: "subagent" });
    const error = await rejection(agent("\n    mode: background"));
    expect(error.code).toBe("schema");
  });

  test("SC5 — two nodes with the same id are rejected", async () => {
    const error = await rejection(workflow(script("build") + script("build")));
    expect(error.code).toBe("duplicate-id");
    expect(error.message).toContain("build");
  });

  test.each(["a.b", "'fix[1]'", "__proto__", "prototype", "constructor"])(
    "SC6, SC61 — the id %s, holding a dot or brackets or naming an object prototype key, is rejected",
    async (id) => {
      expect((await rejection(workflow(script(id)))).code).toBe("schema");
    },
  );

  test("an always: true node that reads another node is rejected, since that node may never have run", async () => {
    const error = await rejection(
      workflow(
        `${script("a")}${script("c", "\n    always: true\n    when: \"{{ nodes.a.status == 'failed' }}\"")}`,
      ),
    );
    expect(error.code).toBe("invalid-reference");
    expect(error.message).toContain("always");
    expect(error.message).toContain("nodes.a.status");
  });

  test("SC1: a workflow whose second node names dependsOn is refused at nodes.1.dependsOn, showing the parallel and group form", async () => {
    const error = await rejection(workflow(script("a") + script("b", "\n    dependsOn: [a]")));
    expect(error.code).toBe("schema");
    expect(error.path).toBe("nodes.1.dependsOn");
    expect(error.message).toContain("type: parallel");
    expect(error.message).toContain("type: group");
  });

  test("SC3: compile refuses a read the written order does not allow, and allows a walk into a container above", async () => {
    const reader = (path: string): string =>
      script("r").replace("input: null", `input: "{{ ${path} }}"`);
    const block = (id: string, type: string, nodes: string): string =>
      `\n  - id: ${id}\n    type: ${type}\n    nodes:${nodes.replaceAll("\n  ", "\n      ")}`;
    const below = await rejection(workflow(reader("nodes.b.output") + script("b")));
    expect(below.code).toBe("invalid-reference");
    expect(below.message).toContain('"b" is not above it in its list');

    const sibling = await rejection(
      workflow(block("p", "parallel", script("a") + reader("nodes.a.output"))),
    );
    expect(sibling.code).toBe("invalid-reference");
    expect(sibling.message).toContain('"a" runs beside it in a parallel');

    const missing = await rejection(
      workflow(block("p", "parallel", script("a")) + reader("nodes.p.nodes.missing.output")),
    );
    expect(missing.code).toBe("invalid-reference");
    expect(missing.message).toContain('"p" has no node "missing"');

    const nested = block("p", "parallel", block("g", "group", script("x")));
    await expect(
      compile(workflow(nested + reader("nodes.p.nodes.g.nodes.x.output"))),
    ).resolves.toBeDefined();
  });
});

describe("workflow trigger", () => {
  const PROMPT_INPUT = "inputs:\n  prompt: { type: string, required: true }\n";
  const triggered = (trigger: string): string =>
    `${PROMPT_INPUT}trigger:\n${trigger}${workflow(script("a"))}`;

  test("a trigger with cron, timezone and inputs reaches the plan with permissionMode auto", async () => {
    const plan = await compile(
      triggered('  cron: "0 9 * * 1-5"\n  timezone: Asia/Kolkata\n  inputs: { prompt: digest }\n'),
    );
    expect(plan.trigger).toEqual({
      cron: "0 9 * * 1-5",
      timezone: "Asia/Kolkata",
      permissionMode: "auto",
      inputs: { prompt: "digest" },
    });
  });

  test("a trigger on a codex workflow is a schema error at trigger, since Codex launches unsandboxed and must not run unattended", async () => {
    const error = await rejection(
      `agent: codex\n${triggered('  cron: "0 9 * * *"\n  inputs: { prompt: x }\n')}`,
    );
    expect(error.code).toBe("schema");
    expect(error.path).toBe("trigger");
    expect(error.message).toContain("agent: claude");
  });

  test("a workflow with no trigger block compiles with no trigger", async () => {
    expect((await compile(workflow(script("a")))).trigger).toBeUndefined();
  });

  test.each([
    [
      "a cron that does not parse",
      '  cron: "every day"\n  inputs: { prompt: x }\n',
      "trigger.cron",
    ],
    [
      "a 6-part cron with seconds",
      '  cron: "0 0 9 * * *"\n  inputs: { prompt: x }\n',
      "trigger.cron",
    ],
    [
      "a cron for February 30, which never comes",
      '  cron: "0 9 30 2 *"\n  inputs: { prompt: x }\n',
      "trigger.cron",
    ],
    [
      "a timezone that is not a real zone",
      '  cron: "0 9 * * *"\n  timezone: Mars/Olympus\n  inputs: { prompt: x }\n',
      "trigger.timezone",
    ],
  ])("%s is a schema error at its field", async (_label, trigger, path) => {
    const error = await rejection(triggered(trigger));
    expect(error.code).toBe("schema");
    expect(error.path).toBe(path);
  });

  test.each([
    ["missing the required prompt", "  inputs: {}\n", "trigger.inputs.prompt"],
    ["giving a number for the string prompt", "  inputs: { prompt: 3 }\n", "trigger.inputs.prompt"],
    [
      "giving an input the workflow does not declare",
      "  inputs: { prompt: x, extra: y }\n",
      "trigger.inputs",
    ],
  ])("trigger inputs %s is an input error naming the input", async (_label, inputs, where) => {
    const error = await rejection(triggered(`  cron: "0 9 * * *"\n${inputs}`));
    expect(error.code).toBe("input");
    expect(error.message).toStartWith(`${where}:`);
  });
});

describe("evaluate", () => {
  test("SC12 — a whole-value expression keeps its type; an embedded one becomes text", () => {
    const scope: Scope = { inputs: { count: 3, tags: ["a"] }, nodes: {} };
    expect(resolveValue("{{ inputs.count }}", scope)).toBe(3);
    expect(resolveValue("{{ inputs.tags }}", scope)).toEqual(["a"]);
    expect(resolveValue("count={{ inputs.count }} tags={{ inputs.tags }}", scope)).toBe(
      'count=3 tags=["a"]',
    );
    expect(resolveValue({ from: "{{ inputs.count }}" }, scope)).toEqual({ from: 3 });
    expect(resolveValue("{{ inputs }}", scope)).toEqual({ count: 3, tags: ["a"] });
  });

  test("SC13 — prototype keys and inherited properties never resolve", () => {
    const scope: Scope = { inputs: { a: {} }, nodes: {} };
    for (const value of [
      "{{ inputs.a.__proto__ }}",
      "{{ inputs.constructor }}",
      "{{ inputs.a.toString }}",
    ]) {
      expect(resolveFailure(value, scope).kind).toBe("resolution");
    }
  });

  test("SC14 — a missing field or a non-completed node's output fails resolution", () => {
    const scope: Scope = {
      inputs: {},
      nodes: {
        a: { nodeType: "exec", status: "completed", output: { x: 1, y: null } },
        b: { nodeType: "exec", status: "skipped" },
      },
    };
    expect(resolveValue("{{ nodes.a.output.x }}", scope)).toBe(1);
    expect(resolveValue("{{ nodes.a.output.y }}", scope)).toBeNull();
    const missing = resolveFailure("{{ nodes.a.output.z }}", scope);
    expect(missing.kind).toBe("resolution");
    expect(missing.message).toContain("z");
    const skipped = resolveFailure("{{ nodes.b.output }}", scope);
    expect(skipped.kind).toBe("resolution");
    expect(skipped.message).toContain("skipped");
    expect(resolveValue("{{ nodes.b.status }}", scope)).toBe("skipped");
  });

  test("SC5: an expression walks into a group, a parallel, a switch and a loop by id, and old one-level paths read as before", () => {
    const run = (nodeType: NodeResult["nodeType"], status: NodeResult["status"], extra = {}) => ({
      nodeType,
      status,
      ...extra,
    });
    const planning = run("agent", "completed", { output: { ok: 1 } });
    const scope: Scope = {
      inputs: {},
      nodes: {
        prep: run("parallel", "completed", {
          nodes: { plan: run("group", "completed", { nodes: { planning } }) },
        }),
        route: run("switch", "completed", {
          nodes: { "docs-draft": run("exec", "completed", { output: "docs" }) },
        }),
        publish: run("group", "skipped"),
        loop: run("loop", "completed", {
          nodes: { check: run("exec", "completed", { output: { pass: 2 } }) },
        }),
        x: run("exec", "completed", { output: "plain" }),
      },
      iteration: {
        index: 1,
        max: 2,
        previous: null,
        nodes: { x: run("exec", "completed", { output: "in-loop" }) },
      },
    };
    expect(resolveValue("{{ nodes.prep.nodes.plan.nodes.planning.output.ok }}", scope)).toBe(1);
    expect(resolveValue("{{ nodes.route.nodes.code-draft.status }}", scope)).toBe("skipped");
    expect(resolveValue("{{ nodes.publish.nodes.commit.status }}", scope)).toBe("skipped");
    expect(resolveValue("{{ nodes.loop.nodes.check.output }}", scope)).toEqual({ pass: 2 });
    expect(resolveValue("{{ nodes.x.output }}", scope)).toBe("plain");
    expect(resolveValue("{{ iteration.nodes.x.output }}", scope)).toBe("in-loop");
  });

  test("SC11: ?? falls back when the left read fails or is null, and binds tighter than ==", () => {
    const scope: Scope = {
      inputs: {},
      nodes: {
        q: { nodeType: "agent", status: "skipped" },
        c: { nodeType: "exec", status: "completed", output: { v: null, w: 1 } },
      },
    };
    expect(resolveValue("{{ nodes.q.output ?? null }}", scope)).toBeNull();
    expect(resolveValue("{{ nodes.c.output.v ?? 'x' }}", scope)).toBe("x");
    expect(resolveValue("{{ nodes.c.output.w ?? 'x' }}", scope)).toBe(1);
    expect(resolveValue("{{ nodes.q.output.status ?? 'none' == 'none' }}", scope)).toBe(true);
  });
});

const switchWorkflow = (cases: string, childInput = '"{{ inputs }}"'): string => `name: t
nodes:
  - id: inspect
    type: exec
    runtime: sh
    script: "true"
    input: null
  - id: decide
    type: switch
    input: "{{ nodes.inspect.output }}"
    expression: "{{ nodes.inspect.output.exitCode }}"
    cases:
${cases}
      - id: repair
        value: needs-fix
        nodes:
          - id: fix
            type: exec
            runtime: sh
            script: "true"
            input: ${childInput}
`;

const switchCase = (id: string, value: string): string => `      - id: ${id}
        value: ${value}
        nodes:
          - id: child
            type: exec
            runtime: sh
            script: "true"
            input: null`;

describe("conditions and switch", () => {
  test("SC25 — conditions evaluate comparisons, and/or/not and parentheses", () => {
    const scope: Scope = { inputs: { n: 3, s: "a", flag: true }, nodes: {} };
    expect(evaluateBoolean("{{ inputs.n > 2 and not inputs.flag }}", scope)).toBe(false);
    expect(evaluateBoolean("{{ (inputs.n == 3 or false) and inputs.s == 'a' }}", scope)).toBe(true);
    expect(evaluateBoolean("{{ inputs.n == '3' }}", scope)).toBe(false);
    for (const text of ["{{ inputs.n < 'b' }}", "{{ inputs.flag and 1 }}"]) {
      expect(() => evaluateBoolean(text, scope)).toThrow(NodeFailure);
    }
  });

  test.each([
    ["when", "{{ inputs.n + 1 }}"],
    ["when", "{{ run(inputs.n) }}"],
    ["when", "{{ inputs.a }} and {{ inputs.b }}"],
    ["until", "{{ inputs.n + 1 }}"],
  ])(
    "SC26, SC62 — a %s of %s, outside the grammar, is rejected at compile",
    async (field, text) => {
      const source =
        field === "when"
          ? workflow(script("a", `\n    when: "${text}"`))
          : workflow(
              `\n  - id: fix\n    type: loop\n    maxIterations: 3\n    until: "${text}"\n    input: null\n    nodes:${script("step").replaceAll("\n  ", "\n      ")}`,
            );
      expect((await rejection(source)).code).toBe("invalid-expression");
    },
  );

  test("SC27 — repeated case ids or values, and a case named default, are rejected", async () => {
    const sources = [
      switchWorkflow(`${switchCase("one", "1")}\n${switchCase("two", "1")}`),
      switchWorkflow(`${switchCase("a", "1")}\n${switchCase("a", "2")}`),
      switchWorkflow(switchCase("default", "1")),
    ];
    for (const source of sources) {
      expect((await rejection(source)).code).toBe("schema");
    }
    await expect(
      compile(switchWorkflow(`${switchCase("one", "1")}\n${switchCase("two", '"1"')}`)),
    ).resolves.toBeDefined();
  });

  test("SC28 — a switch child reads the switch input and its siblings, never outer nodes", async () => {
    const error = await rejection(switchWorkflow("", '"{{ nodes.inspect.output }}"'));
    expect(error.code).toBe("invalid-reference");
    expect(error.path).toBe("decide.repair.fix");
    await expect(compile(switchWorkflow(""))).resolves.toBeDefined();
  });

  test("SC29 — an output schema is a zodSchema from output.module, or the built-in Json with no module", async () => {
    const exec = (output: string) =>
      workflow(
        `\n  - id: a\n    type: exec\n    module: ./x.ts\n    functionName: f\n    input: null\n    output: ${output}`,
      );
    const agent = (output: string) =>
      workflow(
        `\n  - id: a\n    type: agent\n    prompt: p\n    input: null\n    output: ${output}`,
      );
    const rejected: [string, string][] = [
      ["{ module: ./schemas.ts }", "zodSchema"],
      ["{ zodSchema: inspection }", "output.module is required unless zodSchema is Json"],
      ["{}", "zodSchema"],
    ];
    for (const [output, message] of rejected) {
      for (const source of [exec(output), agent(output)]) {
        const error = await rejection(source);
        expect(error.code).toBe("schema");
        expect(error.message).toContain("output");
        expect(error.message).toContain(message);
      }
    }
    const schemaPath = join(workflowDir, "sc29-schemas.ts");
    writeFileSync(
      schemaPath,
      `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};\nexport const schemas = { inspection: z.object({ status: z.string() }) };\n`,
    );
    for (const output of [
      "{ zodSchema: Json }",
      `{ module: ${schemaPath}, zodSchema: inspection }`,
    ]) {
      await expect(compile(exec(output))).resolves.toBeDefined();
      await expect(compile(agent(output))).resolves.toBeDefined();
    }
    await expect(
      compile(workflow(script("a", "\n    output: { zodSchema: Json }"))),
    ).resolves.toBeDefined();
  });

  test("output.format is not a field of an exec node", async () => {
    const error = await rejection(
      workflow(script("a", "\n    output: { zodSchema: Json, format: json }")),
    );
    expect(error.code).toBe("schema");
    expect(error.message).toContain("format");
  });
});

describe("workflow files", () => {
  test("SC60 — a workflow path that cannot be read is rejected", async () => {
    const missing = join(workflowDir, "nope.yml");
    await expect(compileWorkflow(missing)).rejects.toMatchObject({
      code: "missing-workflow",
      path: missing,
    });
  });
});

const includeNode = (id: string, file: string): string => `
  - id: ${id}
    type: include
    workflow: ${file}
    input: {}`;

const writeIn = (dir: string, name: string, source: string): string => {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
};

const compileRejection = async (path: string, cwd: string): Promise<WorkflowError> => {
  try {
    await compileWorkflow(path, { cwd });
  } catch (error) {
    if (error instanceof WorkflowError) return error;
    throw error;
  }
  throw new Error("expected compileWorkflow to reject");
};

describe("workflow doctor declarations", () => {
  const declared = (check: string, key: string, fix = "fix it"): string =>
    `  - check: ${check}\n    key: ${key}\n    fix: ${fix}\n`;

  test("declarations are kept in order", async () => {
    const plan = await compile(
      `name: test\ndoctor:\n${declared("env", "A")}${declared("binary", "bun")}nodes:${script("a")}\n`,
    );
    expect(plan.doctor.map((d) => `${d.check}:${d.key}`)).toEqual(["env:A", "binary:bun"]);
  });

  test.each<[string, Notifier | undefined]>([
    ["notifier: { type: slack }", { enabled: true, type: "slack" }],
    ["notifier: { enabled: false }", { enabled: false, type: "slack" }],
    ["", undefined],
  ])(
    "SC208: a workflow with %p carries its notifier on the plan and declares nothing to the doctor",
    async (block, expected) => {
      const plan = await compile(`name: test\n${block}\nnodes:${script("a")}\n`);

      expect(plan.notifier).toEqual(expected);
      expect(plan.doctor).toEqual([]);
    },
  );

  test.each<[string, Samskara | undefined]>([
    ["samskara: {}", { enabled: true }],
    ["samskara: { enabled: false }", { enabled: false }],
    ["", undefined],
  ])(
    "SC208, SC401, SC416: a workflow with %p carries its samskara block on the plan",
    async (block, expected) => {
      const plan = await compile(`name: test\n${block}\nnodes:${script("a")}\n`);

      expect(plan.samskara).toEqual(expected);
    },
  );

  test.each([
    ["a non-boolean enabled", 'samskara: { enabled: "yes" }'],
    ["an unknown key", "samskara: { enabled: true, url: x }"],
  ])(
    "SC401: a workflow's samskara block with %s is a schema error naming samskara",
    async (_label, block) => {
      const error = await rejection(`name: test\n${block}\nnodes:${script("a")}\n`);

      expect(error.code).toBe("schema");
      expect(error.message).toContain("samskara");
    },
  );

  test.each([
    ["an unknown check kind", "  - check: network\n    key: x\n    fix: y\n"],
    ["an unknown field", "  - check: env\n    key: x\n    fix: y\n    optional: true\n"],
    ["an empty key", '  - check: env\n    key: ""\n    fix: y\n'],
    ["a missing fix", "  - check: env\n    key: x\n"],
  ])("%s is a schema error", async (_label, entry) => {
    const error = await rejection(`name: test\ndoctor:\n${entry}nodes:${script("a")}\n`);
    expect(error.code).toBe("schema");
  });

  test("included workflows add their checks, recursively, without identical duplicates", async () => {
    const leaf = join(workflowDir, "doctor-leaf.yml");
    writeFileSync(
      leaf,
      `name: leaf\ndoctor:\n${declared("env", "SHARED")}${declared("file", "leaf.txt")}nodes:${script("x")}\n`,
    );
    const mid = join(workflowDir, "doctor-mid.yml");
    writeFileSync(
      mid,
      `name: mid\ndoctor:\n${declared("env", "SHARED")}${declared("binary", "mid")}nodes:\n  - id: leaf\n    type: include\n    workflow: ${leaf}\n    input: null\n`,
    );
    const plan = await compile(
      `name: top\ndoctor:\n${declared("env", "TOP")}nodes:\n  - id: mid\n    type: include\n    workflow: ${mid}\n    input: null\n`,
    );
    expect(plan.doctor.map((d) => `${d.check}:${d.key}`)).toEqual([
      "env:TOP",
      "env:SHARED",
      "binary:mid",
      "file:leaf.txt",
    ]);
  });

  test("the same key with a different fix is kept as a separate entry", async () => {
    const other = join(workflowDir, "doctor-other-fix.yml");
    writeFileSync(
      other,
      `name: o\ndoctor:\n${declared("env", "K", "second")}nodes:${script("x")}\n`,
    );
    const plan = await compile(
      `name: top\ndoctor:\n${declared("env", "K", "first")}nodes:\n  - id: o\n    type: include\n    workflow: ${other}\n    input: null\n`,
    );
    expect(plan.doctor).toHaveLength(2);
  });
});

describe("includes, loops and agents", () => {
  test("SC46 — a recursive include is rejected with its chain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-inc-"));
    const root = writeIn(dir, "root.yml", workflow(includeNode("a", "./a.yml")));
    writeIn(dir, "a.yml", workflow(includeNode("b", "./b.yml")));
    writeIn(dir, "b.yml", workflow(includeNode("a", "./a.yml")));
    const error = await compileRejection(root, dir);
    expect(error.code).toBe("include-recursion");
    expect(error.message).toMatch(/root\.yml -> .*a\.yml -> .*b\.yml -> .*a\.yml/);
  });

  test("SC47 — includes past the depth or size limit are rejected", async () => {
    const deep = mkdtempSync(join(tmpdir(), "wf-deep-"));
    for (let level = 0; level < 10; level += 1) {
      writeIn(deep, `w${level}.yml`, workflow(includeNode("next", `./w${level + 1}.yml`)));
    }
    writeIn(deep, "w10.yml", workflow(script("leaf")));
    expect((await compileRejection(join(deep, "w0.yml"), deep)).code).toBe("include-limit");

    const wide = mkdtempSync(join(tmpdir(), "wf-wide-"));
    writeIn(
      wide,
      "big.yml",
      workflow(Array.from({ length: 600 }, (_, i) => script(`n${i}`)).join("")),
    );
    const root = writeIn(
      wide,
      "root.yml",
      workflow(includeNode("one", "./big.yml") + includeNode("two", "./big.yml")),
    );
    expect((await compileRejection(root, wide)).code).toBe("include-limit");
  });

  test("SC48 — an include whose file cannot be read is rejected at compile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-miss-"));
    const root = writeIn(dir, "root.yml", workflow(includeNode("a", "./missing.yml")));
    const error = await compileRejection(root, dir);
    expect(error.code).toBe("missing-workflow");
    expect(error.message).toContain("missing.yml");
  });

  test("SC49 — an include node holds the included workflow, compiled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-include-"));
    const root = writeIn(dir, "root.yml", workflow(includeNode("a", "./child.yml")));
    writeIn(
      dir,
      "child.yml",
      `name: child\ninputs:\n  word: { type: string, default: hi }\nnodes:${script("x")}\n`,
    );
    const [include] = (await compileWorkflow(root, { cwd: dir })).nodes;
    expect(include).toMatchObject({
      type: "include",
      plan: { name: "child", inputs: { word: { type: "string" } }, nodes: [{ id: "x" }] },
    });
  });

  test("an include by a bare name finds a yok workflow, else one in the project's workflowPath folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-named-"));
    mkdirSync(join(dir, "flows"));
    writeIn(join(dir, "flows"), "nightly.yaml", workflow(script("sweep")));
    const root = writeIn(
      dir,
      "root.yml",
      workflow(includeNode("shipped", "regression") + includeNode("own", "nightly")),
    );
    const project = noProjectConfig(dir);
    const config = { ...project, config: { ...project.config, workflowPath: "flows" } };

    const plan = await compileWorkflow(root, { cwd: dir, config });

    expect(plan.nodes).toMatchObject([
      { id: "shipped", plan: { name: "regression" } },
      { id: "own", plan: { name: "test", nodes: [{ id: "sweep" }] } },
    ]);
  });

  test("an include by a name no workflow has is refused as missing-workflow, naming it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-ghost-"));
    const root = writeIn(dir, "root.yml", workflow(includeNode("a", "ghost")));
    const error = await compileRejection(root, dir);
    expect(error.code).toBe("missing-workflow");
    expect(error.message).toContain("no workflow ghost");
  });

  test("SC50 — an agent node needs a stage or a prompt", async () => {
    const agent = (fields: string) =>
      workflow(`\n  - id: a\n    type: agent\n    input: null${fields}`);
    for (const fields of [
      "",
      "\n    prompt: hi\n    command: go",
      "\n    prompt: hi\n    skills: [x]",
      "\n    prompt: hi\n    adapter: claude",
    ]) {
      expect((await rejection(agent(fields))).code).toBe("schema");
    }
    for (const fields of [
      "\n    prompt: hi",
      "\n    stage: create-workspace",
      "\n    stage: create-workspace\n    prompt: hi",
    ]) {
      await expect(compile(agent(fields))).resolves.toBeDefined();
    }
  });

  test("SC51 — until reads the iteration, never outer nodes, and iteration is loop-only", async () => {
    const loop = workflow(
      `${script("inspect")}\n  - id: fix\n    type: loop\n    maxIterations: 3\n    until: "{{ nodes.inspect.output.done }}"\n    input: null\n    nodes:${script("step").replaceAll("\n  ", "\n      ")}`,
    );
    expect((await rejection(loop)).code).toBe("invalid-reference");
    const outside = workflow(script("a").replace("input: null", 'input: "{{ iteration.index }}"'));
    expect((await rejection(outside)).code).toBe("invalid-reference");
  });
});

const stageNode = (id: string, stage: string, extra = ""): string => `
  - { id: ${id}, type: agent, stage: ${stage}, input: {}${extra} }`;

// Compiles SOURCE in a fresh project whose stages/ folder holds the demo stages.
const compileWithStages = async (
  source: string,
  stages: Readonly<Record<string, DemoStage>> = DEMO_STAGES,
) => {
  const project = mkdtempSync(join(tmpdir(), "wf-project-"));
  writeStages(join(project, "stages"), stages);
  const path = join(project, "workflow.yml");
  writeFileSync(path, source);
  return { project, plan: await compileWorkflow(path, { cwd: project }) };
};

const stagesRejection = async (
  source: string,
  stages: Readonly<Record<string, DemoStage>> = DEMO_STAGES,
): Promise<WorkflowError> => {
  try {
    await compileWithStages(source, stages);
  } catch (error) {
    if (error instanceof WorkflowError) return error;
    throw error;
  }
  throw new Error("expected compileWorkflow to reject");
};

describe("compile with stages", () => {
  test("an agent node's tier: deep reaches the plan beside its stage's tier: fast, and a prompt agent node's tier: fast too", async () => {
    const { plan } = await compileWithStages(
      workflow(
        `${stageNode("make", "stages/quick", ", tier: deep")}\n  - { id: ask, type: agent, prompt: hi, input: {}, tier: fast }`,
      ),
    );
    expect(plan.nodes).toMatchObject([
      { id: "make", tier: "deep", stage: { tier: "fast" } },
      { id: "ask", tier: "fast" },
    ]);
  });

  test.each([
    ["an exec node", script("a", "\n    tier: deep")],
    ["a context node", "\n  - { id: a, type: context, action: new, tier: deep }"],
    [
      "a loop node",
      `\n  - id: fix\n    type: loop\n    tier: deep\n    maxIterations: 1\n    until: "{{ true }}"\n    input: null\n    nodes:${script("step").replaceAll("\n  ", "\n      ")}`,
    ],
    ["an agent node, when not camelCase", stageNode("make", "stages/quick", ", tier: deep-think")],
  ])("a tier on %s is a schema error", async (_label, nodes) => {
    expect((await stagesRejection(workflow(nodes))).code).toBe("schema");
  });

  test("a stage with no outputs compiles with no output schema, so its output is plain text", async () => {
    const project = mkdtempSync(join(tmpdir(), "wf-stage-no-outputs-"));
    writeStages(join(project, "stages"), DEMO_STAGES);
    const skill = join(project, "stages", "producer", "SKILL.md");
    const source = await Bun.file(skill).text();
    writeFileSync(skill, source.replace(/^(inputs|outputs): .*\n/gm, ""));
    const path = join(project, "workflow.yml");
    writeFileSync(path, workflow(stageNode("make", "stages/producer")));

    const plan = await compileWorkflow(path, { cwd: project });
    const make = plan.nodes.find((node) => node.id === "make");
    if (make?.type !== "agent" || make.stage === undefined) throw new Error("expected a stage");
    expect(make.stage.output).toBeUndefined();
  });

  test("a stage without a resolvable output schema is rejected before execution", async () => {
    const project = mkdtempSync(join(tmpdir(), "wf-stage-schema-"));
    writeStages(join(project, "stages"), DEMO_STAGES);
    const skill = join(project, "stages", "producer", "SKILL.md");
    const source = await Bun.file(skill).text();
    writeFileSync(skill, source.replace(", module: ../schemas.ts", ""));
    const path = join(project, "workflow.yml");
    writeFileSync(path, workflow(stageNode("make", "stages/producer")));

    try {
      await compileWorkflow(path, { cwd: project });
      throw new Error("expected a missing schema error");
    } catch (error) {
      if (!(error instanceof WorkflowError)) throw error;
      expect(error.code).toBe("missing-schema");
      expect(error.message).toContain("outputs.module");
    }
  });

  test.each<[string, string, WorkflowErrorCode]>([
    ["a missing module", "{ id: v, module: ../nope.ts, functionName: pass }", "missing-module"],
    [
      "a missing function",
      "{ id: v, module: ../verifiers.ts, functionName: nope }",
      "missing-export",
    ],
  ])("a verifier with %s fails compile", async (_name, verifier, code) => {
    const project = mkdtempSync(join(tmpdir(), "wf-verifier-"));
    writeStages(join(project, "stages"), { producer: { verifiers: `[${verifier}]` } });
    const path = join(project, "workflow.yml");
    writeFileSync(path, workflow(stageNode("make", "stages/producer")));
    const error = await compileWorkflow(path, { cwd: project }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkflowError);
    expect((error as WorkflowError).code).toBe(code);
  });

  test.each([
    ["both", "{ id: v, module: ../verifiers.ts, functionName: pass, runtime: sh, script: ok }"],
    ["neither", "{ id: v }"],
    ["a module without a function", "{ id: v, module: ../verifiers.ts }"],
    ["a runtime without a script", "{ id: v, runtime: sh }"],
  ])("a verifier needs a function or a script, so %s fails compile", async (_name, verifier) => {
    const project = mkdtempSync(join(tmpdir(), "wf-verifier-shape-"));
    writeStages(join(project, "stages"), { producer: { verifiers: `[${verifier}]` } });
    const path = join(project, "workflow.yml");
    writeFileSync(path, workflow(stageNode("make", "stages/producer")));
    const error = await compileWorkflow(path, { cwd: project }).catch((caught: unknown) => caught);
    expect((error as WorkflowError).code).toBe("missing-stage");
    expect((error as WorkflowError).message).toContain(
      "runtime + script, or module + functionName",
    );
  });

  test("the tools a stage requires join the plan's doctor checks, once however many nodes run it", async () => {
    const project = mkdtempSync(join(tmpdir(), "wf-requires-"));
    const tool = "{ check: binary, key: some-tool, fix: install some-tool }";
    writeStages(join(project, "stages"), { producer: { requires: `[${tool}]` } });
    const path = join(project, "workflow.yml");
    writeFileSync(
      path,
      workflow(`${stageNode("a", "stages/producer")}${stageNode("b", "stages/producer")}`),
    );

    const plan = await compileWorkflow(path, { cwd: project });

    expect(plan.doctor).toEqual([{ check: "binary", key: "some-tool", fix: "install some-tool" }]);
  });

  test("a stage cannot override its own output schema in the workflow node", async () => {
    const error = await stagesRejection(
      workflow(
        stageNode("make", "stages/producer", ", output: { module: ./other.ts, zodSchema: other }"),
      ),
    );
    expect(error.code).toBe("schema");
    expect(error.message).toContain("SKILL.md");
  });

  test.each<[string, string, string, Readonly<Record<string, DemoStage>>]>([
    [
      "an optional producer",
      `${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer")}`,
      "optional",
      {
        producer: { produces: "[{ artifact: plan, optional: true }]" },
        consumer: DEMO_STAGES.consumer,
      },
    ],
    [
      "a producer that may fail",
      `${stageNode("make", "stages/producer", ", allowFailure: true")}${stageNode("use", "stages/consumer")}`,
      "allowFailure",
      DEMO_STAGES,
    ],
    [
      "a container that may fail",
      `
  - id: retry
    type: loop
    allowFailure: true
    until: "{{ iteration.index >= 1 }}"
    maxIterations: 2
    input: {}
    nodes:
      - { id: make, type: agent, stage: stages/producer, input: {} }${stageNode("use", "stages/consumer")}`,
      "allowFailure",
      DEMO_STAGES,
    ],
    [
      "a producer in only one switch case",
      `
  - id: choice
    type: switch
    expression: "{{ inputs.route }}"
    input: {}
    cases:
      - id: make
        value: make
        nodes:
          - { id: producer, type: agent, stage: stages/producer, input: {} }
      - id: skip
        value: skip
        nodes:
          - { id: noop, type: wait, durationMs: 1, input: null }
  - { id: use, type: agent, stage: stages/consumer, input: {} }`,
      "plan",
      DEMO_STAGES,
    ],
  ])(
    "a required consumed artifact cannot come only from %s above it",
    async (_label, nodes, message, stages) => {
      const error = await stagesRejection(workflow(nodes), stages);
      expect(error.code).toBe("missing-artifact");
      expect(error.message).toContain(message);
    },
  );

  test("SC6: an always: true stage that needs a required artifact is refused, naming the node, the artifact and always", async () => {
    const error = await stagesRejection(
      workflow(
        `${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer", ", always: true")}`,
      ),
    );
    expect(error.code).toBe("missing-artifact");
    expect(error.path).toBe("use");
    expect(error.message).toContain('"plan"');
    expect(error.message).toContain("may never be written before it starts: it is always: true");
    expect(error.message).not.toContain("no node above it produces it");
  });

  test("an always: true loop around a stage that needs a required artifact is refused at that stage", async () => {
    const error = await stagesRejection(
      workflow(`${stageNode("make", "stages/producer")}
  - id: retry
    type: loop
    always: true
    until: "{{ iteration.index >= 1 }}"
    maxIterations: 2
    input: {}
    nodes:
      - { id: use, type: agent, stage: stages/consumer, input: {} }`),
    );
    expect(error.code).toBe("missing-artifact");
    expect(error.path).toBe("retry.use");
    expect(error.message).toContain(
      "may never be written before it starts: it is inside an always: true node",
    );
    expect(error.message).not.toContain("no node above it produces it");
  });

  test("IW31 — a stage that needs an artifact compiles when the node producing it is above it, and the plan lists each stage's artifacts", async () => {
    const { project, plan } = await compileWithStages(
      workflow(`${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer")}`),
    );
    const [make, use] = plan.nodes;
    expect(make).toMatchObject({ stage: { produces: [{ artifact: "plan" }] } });
    expect(use).toMatchObject({
      stage: {
        ref: "stages/consumer",
        name: "consumer",
        skill: join(project, "stages/consumer/SKILL.md"),
        consumes: [{ artifact: "plan" }],
      },
    });
  });

  test("IW32 — a stage that needs an artifact no node before it produces is rejected, naming the stage, the artifact and the fix", async () => {
    const error = await stagesRejection(
      workflow(`${stageNode("use", "stages/consumer")}${stageNode("make", "stages/producer")}`),
    );
    expect(error.code).toBe("missing-artifact");
    expect(error.message).toContain("use");
    expect(error.message).toContain("plan");
    expect(error.message).toContain("move make above it");
  });

  test.each([
    [
      "a consumer inside a loop below the producer",
      `${stageNode("make", "stages/producer")}
  - id: fix
    type: loop
    until: "{{ true }}"
    maxIterations: 1
    input: {}
    nodes:${stageNode("use", "stages/consumer").replaceAll("\n  ", "\n      ")}`,
    ],
    [
      "a consumer below a switch whose case holds the producer",
      `
  - id: pick
    type: switch
    expression: "{{ 'a' }}"
    input: {}
    cases:
      - id: a
        value: a
        nodes:${stageNode("make", "stages/producer").replaceAll("\n  ", "\n          ")}${stageNode("use", "stages/consumer")}`,
    ],
    ["a stage whose artifact is optional", stageNode("read", "stages/reader")],
  ])(
    "IW33 — artifacts reach every node that is guaranteed to come after their producer: %s",
    async (_label, nodes) => {
      await expect(compileWithStages(workflow(nodes))).resolves.toBeDefined();
    },
  );

  test("SC4: a stage reads an artifact from a stage above it in a group, never from a sibling in a parallel", async () => {
    const inside = (nodes: string): string => nodes.replaceAll("\n  ", "\n      ");
    const lane = `\n  - id: g\n    type: group\n    nodes:${inside(stageNode("make", "stages/producer") + stageNode("use", "stages/consumer"))}`;
    await expect(compileWithStages(workflow(lane))).resolves.toBeDefined();

    const side = `\n  - id: p\n    type: parallel\n    nodes:${inside(stageNode("make", "stages/producer") + stageNode("use", "stages/consumer"))}`;
    const error = await stagesRejection(workflow(side));
    expect(error.code).toBe("missing-artifact");
    expect(error.message).toContain("no node above it produces it");
  });

  test("IW34 — a stage name reads yok's own skills folder, a stage path reads the project root, and a stage in neither is rejected", async () => {
    const { plan } = await compileWithStages(workflow(stageNode("ws", "create-workspace")));
    expect(plan.nodes[0]).toMatchObject({
      stage: { skill: expect.stringMatching(/\/skills\/create-workspace\/SKILL\.md$/) },
    });
    for (const stage of ["nowhere", "stages/nowhere"]) {
      const error = await stagesRejection(workflow(stageNode("x", stage)));
      expect(error.code).toBe("missing-stage");
      expect(error.message).toContain(stage);
    }
  });
});

describe("runStageDirs", () => {
  test("SC58: maps each stage of the run's workflow to its folder, inside a loop, a switch case and an included workflow", async () => {
    const project = mkdtempSync(join(tmpdir(), "wf-run-stages-"));
    writeStages(join(project, "stages"), { looped: {}, switched: {}, included: {} });
    const child = join(project, "child.yaml");
    writeFileSync(
      child,
      "name: child\nnodes:\n  - { id: inner, type: agent, stage: stages/included, input: {} }\n",
    );
    const run = { cwd: project, name: "feat-x" };
    mkdirSync(runDirOf(project, run.name), { recursive: true });
    writeFileSync(
      join(runDirOf(project, run.name), "workflow.yaml"),
      `name: test
nodes:
  - id: fetch
    type: loop
    maxIterations: 1
    until: "{{ true }}"
    input: null
    nodes:
      - { id: ticket, type: agent, stage: stages/looped, input: {} }
  - id: route
    type: switch
    expression: "{{ 'a' }}"
    input: {}
    cases:
      - id: a
        value: a
        nodes:
          - { id: picked, type: agent, stage: stages/switched, input: {} }
  - { id: sub, type: include, workflow: ${child}, input: null }
`,
    );
    expect(await runStageDirs(run, noProjectConfig(project))).toEqual({
      looped: join(project, "stages", "looped"),
      switched: join(project, "stages", "switched"),
      included: join(project, "stages", "included"),
    });
  });
});

describe("stage variables", () => {
  const tuned = (variables: string, extra = "") =>
    workflow(stageNode("say", "stages/tuned", `, variables: ${variables}${extra}`));

  test("a node setting a variable its skill does not declare is rejected, naming the known ones", async () => {
    const error = await stagesRejection(tuned("{ audience: devs, volume: loud }"));
    expect(error.code).toBe("schema");
    expect(error.message).toContain('"volume"');
    expect(error.message).toContain("tone, audience");
  });

  test("a node leaving out a variable its skill gives no default is rejected, naming it", async () => {
    const error = await stagesRejection(tuned("{ tone: loud }"));
    expect(error.code).toBe("schema");
    expect(error.message).toContain('"audience"');
  });

  test("a prompt-only agent node cannot set variables", async () => {
    const error = await rejection(
      workflow(
        "\n  - { id: ask, type: agent, prompt: hi, input: null, variables: { tone: loud } }",
      ),
    );
    expect(error.code).toBe("schema");
    expect(error.message).toContain("variables");
    expect(error.message).toContain("stage");
  });

  test.each([
    [
      "reads a node it does not depend on",
      '{ audience: "{{ nodes.other.output }}" }',
      "invalid-reference",
    ],
    ["mixes text and an expression", '{ audience: "all {{ inputs.who }}" }', "invalid-expression"],
  ] as const)("a variable that %s is rejected", async (_label, variables, code) => {
    const other = "\n  - { id: other, type: wait, durationMs: 1, input: null }";
    const error = await stagesRejection(`${tuned(variables)}${other}\n`);
    expect(error.code).toBe(code);
    expect(error.message).toContain("say");
  });
});

describe("compiled node placement", () => {
  test("IW42 — every compiled node lists the ids of the containers around it, through switches, loops and includes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-parents-"));
    writeIn(dir, "child.yml", workflow(script("c")));
    const root = writeIn(
      dir,
      "root.yml",
      `name: t
nodes:
  - id: top
    type: exec
    runtime: sh
    script: "true"
    input: null
  - id: fix
    type: loop
    until: "{{ true }}"
    maxIterations: 1
    input: null
    nodes:
      - id: pick
        type: switch
        expression: "{{ 'a' }}"
        input: null
        cases:
          - id: a
            value: a
            nodes:
              - { id: sub, type: include, workflow: ./child.yml, input: {} }
`,
    );
    const plan = await compileWorkflow(root, { cwd: dir });
    const [top, fix] = plan.nodes;
    expect(top?.parents).toEqual([]);
    expect(fix?.parents).toEqual([]);
    if (fix?.type !== "loop") throw new Error("fix is not a loop");
    const [pick] = fix.nodes;
    expect(pick?.parents).toEqual(["fix"]);
    if (pick?.type !== "switch") throw new Error("pick is not a switch");
    const [sub] = pick.cases[0]?.nodes ?? [];
    expect(sub?.parents).toEqual(["fix", "pick"]);
    if (sub?.type !== "include") throw new Error("sub is not an include");
    expect(sub.plan.nodes[0]?.parents).toEqual(["fix", "pick", "sub"]);
  });

  test("a context node compiles with action new or compact; agent nodes take no context", async () => {
    const plan = await compile(workflow("\n  - id: fresh\n    type: context\n    action: new"));
    expect(plan.nodes[0]).toMatchObject({
      id: "fresh",
      type: "context",
      action: "new",
      input: null,
    });
    const badAction = await rejection(
      workflow("\n  - id: fresh\n    type: context\n    action: clear"),
    );
    expect(badAction.message).toContain("action");
    const steered = await compile(
      workflow("\n  - id: slim\n    type: context\n    action: compact\n    prompt: keep the plan"),
    );
    expect(steered.nodes[0]).toMatchObject({ action: "compact", prompt: "keep the plan" });
    const promptOnNew = await rejection(
      workflow("\n  - id: fresh\n    type: context\n    action: new\n    prompt: x"),
    );
    expect(promptOnNew.message).toContain("prompt");
    const agent =
      "\n  - id: ask\n    type: agent\n    prompt: hi\n    input: null\n    context: clear";
    expect((await rejection(workflow(agent))).message).toContain("context");
  });
});

const REVIEW_LOOP = {
  type: "loop",
  until:
    "{{ iteration.nodes.code-review.output.verdict == 'APPROVED' or iteration.index == iteration.max }}",
  maxIterations: 2,
  input: { workspace: "{{ nodes.create-workspace.output }}" },
  nodes: [
    {
      id: "fix-round",
      type: "group",
      when: "{{ iteration.index > 1 }}",
      nodes: [
        { id: "compact-before-fix", type: "context", action: "compact" },
        {
          id: "fix",
          stage: { ref: "fix" },
          input: {
            workspace: "{{ inputs.workspace }}",
            fixes: "{{ iteration.previous.findings }}",
            source: "review",
            round: "{{ iteration.index }}",
          },
        },
      ],
    },
    {
      id: "code-review",
      stage: { ref: "code-review", output: { name: "review.output.v1" } },
      input: {
        workspace: "{{ inputs.workspace }}",
        round: "{{ iteration.index }}",
        rounds: "{{ iteration.max }}",
        previous: "{{ iteration.previous }}",
      },
    },
  ],
};

describe("the shipped quick workflow", () => {
  const QUICK_WORKFLOW = join(import.meta.dir, "..", "..", "..", "..", "workflows", "quick.yaml");

  test("SC12: runs the same review loop after implement, and commit waits for it", async () => {
    const plan = await compileWorkflow(QUICK_WORKFLOW);

    const ids = plan.nodes.map((node) => node.id);
    expect(ids.slice(ids.indexOf("implement"))).toEqual([
      "implement",
      "review-loop",
      "qa-loop",
      "commit",
      "pr",
      "merge-loop",
    ]);
    expect(plan.nodes.find((node) => node.id === "review-loop")).toMatchObject(REVIEW_LOOP);
  });
});

describe("the shipped task workflow", () => {
  const TASK = join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml");
  // The plan lane inside prep: design, planning, learn, compact-after-planning.
  const planLane = (plan: WorkflowPlan): readonly PlanNode[] => {
    const prep = plan.nodes.find((node) => node.id === "prep");
    const lane = prep?.type === "parallel" ? prep.nodes.find((n) => n.id === "plan") : undefined;
    if (lane?.type !== "group") throw new Error("task.yaml has no prep.plan group");
    return lane.nodes;
  };

  test("SC2: task.yaml compiles to prep (baseline beside the plan group), review-loop.fix-round and publish holding commit, pr and merge-loop", async () => {
    const plan = await compileWorkflow(TASK);

    expect(plan.nodes.map((node) => node.id)).toEqual([
      "ticket-fetcher",
      "create-workspace",
      "prep",
      "implement",
      "compact-after-implement",
      "review-loop",
      "compact-after-review",
      "qa-loop",
      "publish",
      "retro",
      "learn-after-qa",
    ]);
    expect(plan.nodes.find((node) => node.id === "learn-after-qa")).toMatchObject({
      stage: { ref: "learn" },
      allowFailure: true,
      when: "{{ (nodes.qa-loop.output.needsRule.0.id ?? '') != '' }}",
      input: { needsRule: "{{ nodes.qa-loop.output.needsRule ?? null }}" },
    });
    expect(plan.nodes.find((node) => node.id === "prep")).toMatchObject({
      type: "parallel",
      nodes: [{ id: "baseline" }, { id: "plan", type: "group" }],
    });
    expect(planLane(plan).map((node) => node.id)).toEqual([
      "mockup",
      "design",
      "planning",
      "learn",
      "compact-after-planning",
    ]);
    expect(plan.nodes.find((node) => node.id === "review-loop")).toMatchObject({
      nodes: [
        { id: "fix-round", type: "group", when: "{{ iteration.index > 1 }}" },
        { id: "code-review" },
      ],
    });
    const publish = plan.nodes.find((node) => node.id === "publish");
    expect(publish).toMatchObject({
      type: "group",
      nodes: [{ id: "commit" }, { id: "pr" }, { id: "merge-loop", type: "loop" }],
    });
    expect(publish).not.toHaveProperty("when");
  });

  test("checks bun, and the browser and video tools its qa stage requires, and no ticket key", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );

    expect(plan.doctor.map((d) => `${d.check}:${d.key}`)).toEqual([
      "binary:bun",
      "binary:agent-browser",
      "binary:ffmpeg",
    ]);
  });

  test("runs learn after planning, before the compact, and a learn failure never stops the run", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );

    const lane = planLane(plan);
    const ids = lane.map((node) => node.id);
    expect(ids.indexOf("learn")).toBe(ids.indexOf("planning") + 1);
    expect(ids.indexOf("compact-after-planning")).toBe(ids.indexOf("learn") + 1);
    expect(lane.find((node) => node.id === "learn")).toMatchObject({
      stage: { ref: "learn" },
      allowFailure: true,
    });
  });

  test("SC12 (design): the planning stage loads the design-coverage and frame-routes function verifiers and consumes design-refs as optional", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );

    const planning = planLane(plan).find((node) => node.id === "planning");
    expect(planning).toMatchObject({
      stage: {
        verifiers: [
          { id: "design-coverage", kind: "function" },
          { id: "outcome-homes", kind: "function" },
          { id: "frame-routes", kind: "function" },
          { id: "icon-coverage", kind: "function" },
          { id: "spec-coverage", kind: "function" },
          { id: "screen-decisions", kind: "function" },
          { id: "qa-access", kind: "function" },
        ],
        consumes: expect.arrayContaining([{ artifact: "design-refs", optional: true }]),
      },
    });
  });

  test("SC19 (design): the qa stage inside qa-loop loads the design-coverage, report-shape and bug-files function verifiers and consumes design-refs as optional", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );

    expect(plan.nodes.find((node) => node.id === "qa-loop")).toMatchObject({
      nodes: expect.arrayContaining([
        expect.objectContaining({
          id: "qa",
          stage: expect.objectContaining({
            verifiers: [
              expect.objectContaining({ id: "design-coverage", kind: "function" }),
              expect.objectContaining({ id: "report-shape", kind: "function" }),
              expect.objectContaining({ id: "bug-files", kind: "function" }),
            ],
            consumes: expect.arrayContaining([{ artifact: "design-refs", optional: true }]),
          }),
        }),
      ]),
    });
  });
});

describe("the shipped pr-fix workflow", () => {
  test("SC31: requires the prompt, takes pr optionally (else from the prompt's Pull request line), checks bun, and design follows an unconditional resolve-conflicts, with no git-commit or visual-pr stage", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "pr-fix.yaml"),
    );

    expect(plan.inputs).toMatchObject({ pr: { default: "" }, prompt: { required: true } });
    expect(plan.inputs.pr).not.toHaveProperty("required", true);
    expect(plan.doctor.map((d) => `${d.check}:${d.key}`)).toEqual([
      "binary:bun",
      "binary:agent-browser",
      "binary:ffmpeg",
    ]);
    const ids = plan.nodes.map((node) => node.id);
    expect(ids.indexOf("design")).toBe(ids.indexOf("resolve-conflicts") + 1);
    expect(plan.nodes.find((node) => node.id === "resolve-conflicts")).not.toHaveProperty("when");
    const stages = JSON.stringify(plan.nodes);
    expect(stages).not.toContain('"ref":"git-commit"');
    expect(stages).not.toContain('"ref":"visual-pr"');
  });

  test("the review loop tells fix that qa follows, so the e2e tests run once, in qa", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "pr-fix.yaml"),
    );

    expect(plan.nodes.find((node) => node.id === "review-loop")).toMatchObject({
      nodes: [
        { nodes: [{ id: "compact-before-fix" }, { id: "fix", input: { qa: true } }] },
        { id: "code-review" },
      ],
    });
  });

  test("SC42: pr-reply compiles as an always, allowFailure node after qa-loop that reads only the workflow's inputs", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "pr-fix.yaml"),
    );

    const ids = plan.nodes.map((node) => node.id);
    expect(ids.indexOf("pr-reply")).toBe(ids.indexOf("qa-loop") + 1);
    expect(plan.nodes.find((node) => node.id === "pr-reply")).toMatchObject({
      stage: { ref: "pr-reply" },
      always: true,
      allowFailure: true,
      input: { pr: "{{ inputs.pr }}", prompt: "{{ inputs.prompt }}" },
    });
  });

  test("SC9029: pr-fix hands resolve-merge-conflict and fix what it did before, and implement, which pushes, still always runs after resolve-conflicts", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "pr-fix.yaml"),
    );
    const ids = plan.nodes.map((node) => node.id);

    expect(plan.nodes.find((node) => node.id === "resolve-conflicts")).toMatchObject({
      stage: { ref: "resolve-merge-conflict" },
      input: {
        workspace: "{{ nodes.create-workspace.output }}",
        base: "{{ nodes.pr-triage.output.pr.base }}",
        hasConflicts: "{{ nodes.pr-triage.output.hasConflicts }}",
      },
    });
    const implement = plan.nodes.find((node) => node.id === "implement");
    expect(implement).toMatchObject({ stage: { ref: "implement" } });
    expect(implement).not.toHaveProperty("when");
    expect(ids.indexOf("implement")).toBeGreaterThan(ids.indexOf("resolve-conflicts"));
    expect(JSON.stringify(plan.nodes)).toContain('"source":"review"');
    expect(JSON.stringify(plan.nodes)).toContain('"source":"qa"');
  });
});

describe("the shipped workflows", () => {
  const ROOT = join(import.meta.dir, "..", "..", "..", "..");
  // kitchen-sink-include.yaml needs the brief its includer writes, so it compiles through kitchen-sink.yaml.
  const INCLUDED_ONLY = new Set(["demo-workflows/kitchen-sink-include.yaml"]);
  const WORKFLOW_FILES = ["workflows", "demo-workflows"].flatMap((dir) =>
    [...new Bun.Glob("*.yaml").scanSync(join(ROOT, dir))]
      .map((file) => `${dir}/${file}`)
      .filter((file) => !INCLUDED_ONLY.has(file)),
  );

  test.each(WORKFLOW_FILES)("SC2: %s compiles with no error", async (file) => {
    await expect(compileWorkflow(file, { cwd: ROOT })).resolves.toBeDefined();
  });

  test.each(["task", "pr-fix", "quick", "regression", "create-skill"])(
    "SC14: %s declares no gh check; the built-in git-host row checks the PR host",
    async (name) => {
      const file = join(import.meta.dir, "..", "..", "..", "..", "workflows", `${name}.yaml`);
      const plan = await compileWorkflow(file);
      expect(plan.doctor).not.toContainEqual(expect.objectContaining({ key: "gh" }));
    },
  );
});

describe("the shipped regression workflow", () => {
  const REGRESSION_WORKFLOW = join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "..",
    "workflows",
    "regression.yaml",
  );

  test("SC6: the review loop reviews the tests, then has write-regression-tests fix the findings unless approved or on the last pass", async () => {
    const plan = await compileWorkflow(REGRESSION_WORKFLOW);

    expect(plan.nodes.find((node) => node.id === "review-loop")).toMatchObject({
      type: "loop",
      until:
        "{{ iteration.nodes.review-regression-tests.output.verdict == 'APPROVED' or iteration.index == iteration.max }}",
      maxIterations: 2,
      input: { workspace: "{{ nodes.create-workspace.output }}" },
      nodes: [
        {
          id: "review-regression-tests",
          stage: {
            ref: "review-regression-tests",
            output: { name: "review-regression-tests.output.v1" },
          },
          input: {
            workspace: "{{ inputs.workspace }}",
            round: "{{ iteration.index }}",
            rounds: "{{ iteration.max }}",
          },
        },
        {
          id: "fix-round",
          type: "group",
          when: "{{ nodes.review-regression-tests.output.verdict != 'APPROVED' and iteration.index < iteration.max }}",
          input: {
            workspace: "{{ inputs.workspace }}",
            findings: "{{ nodes.review-regression-tests.output.findings }}",
          },
          nodes: [
            { id: "compact-before-fix", type: "context", action: "compact" },
            {
              id: "fix-tests",
              stage: { ref: "write-regression-tests" },
              input: {
                workspace: "{{ inputs.workspace }}",
                fixes: "{{ inputs.findings }}",
                round: "{{ iteration.index }}",
              },
            },
          ],
        },
      ],
    });
  });
});

// `yok run --input KEY=VALUE` hands every value over as text, so a typed input reads its text the
// way a YAML file would.
describe("resolveWorkflowInputs", () => {
  const declarations: InputDeclarations = {
    prompt: { type: "string", required: true },
    yok: { type: "boolean", required: false, default: false },
    count: { type: "number", required: false, default: 0 },
  };

  test("reads a typed input's text as YAML and keeps a string input as it is", () => {
    expect(
      resolveWorkflowInputs(declarations, { prompt: "true", yok: "true", count: "3" }),
    ).toEqual({ prompt: "true", yok: true, count: 3 });
  });

  test("text that is not the declared type is an input error naming the input", () => {
    expect(() => resolveWorkflowInputs(declarations, { prompt: "x", yok: "nope" })).toThrow(
      /^inputs\.yok:/,
    );
  });
});

describe("the shipped task workflow", () => {
  test("SC13: the task workflow runs learn as a subagent", async () => {
    const task = await readWorkflowFile(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );
    const prep = task.nodes.find((node) => node.id === "prep");
    const lane = prep?.type === "parallel" ? prep.nodes.find((n) => n.id === "plan") : undefined;
    const learn =
      lane?.type === "group" ? lane.nodes.find((node) => node.id === "learn") : undefined;
    expect(learn).toMatchObject({ stage: "learn", mode: "subagent" });
  });
});

describe("the merge loop", () => {
  const ROOT = join(import.meta.dir, "..", "..", "..", "..");
  const readMergeLoop = async (file: string) => {
    const { nodes } = await readWorkflowFile(join(ROOT, file));
    const publish = nodes.find((node) => node.id === "publish");
    const siblings = publish?.type === "group" ? publish.nodes : nodes;
    const loop = siblings.find((node) => node.id === "merge-loop");
    if (loop?.type !== "loop") throw new Error(`${file} has no merge-loop`);
    return loop;
  };

  test("SC9039: task and quick hold the loop the demo workflow tries out, with task's fix in a subagent", async () => {
    const demo = await readMergeLoop("demo-workflows/merge-loop.yaml");
    const quick = await readMergeLoop("workflows/quick.yaml");
    const { input: _, ...withoutInput } = demo;
    const inTask = JSON.parse(JSON.stringify(withoutInput), (_key, value) =>
      value?.stage === "fix" ? { ...value, mode: "subagent" } : value,
    );

    expect(quick).toEqual(demo);
    expect(await readMergeLoop("workflows/task.yaml")).toEqual(inTask);
  });
});

describe("checkSkips", () => {
  const shipped = (name: string): string =>
    join(import.meta.dir, "..", "..", "..", "..", "workflows", `${name}.yaml`);

  test("SC12: the skip check refuses what would break and allows the rest", async () => {
    const task = await compileWorkflow(shipped("task"));
    const regression = await compileWorkflow(shipped("regression"));

    expect(checkSkips(task, ["qa-loop"])).toBeUndefined();
    expect(checkSkips(task, ["prep.baseline"])).toBeUndefined();
    expect(checkSkips(task, ["qa-loop", "prep.baseline"])).toBeUndefined();

    const unknown = checkSkips(task, ["nope"]);
    expect(unknown).toContain('task has no stage "nope"');
    expect(unknown).toContain("ticket-fetcher, create-workspace, prep, implement");

    expect(checkSkips(task, ["qa-loop", "nope"])).toContain('no stage "nope"');

    expect(checkSkips(task, ["create-workspace"])).toContain(
      "prep reads nodes.create-workspace.output",
    );
    expect(checkSkips(task, ["review-loop.code-review"])).toContain(
      "review-loop reads iteration.nodes.code-review.output",
    );
    expect(checkSkips(regression, ["find-factors"])).toContain(
      'write-scenarios needs artifact "factors"',
    );
  });

  test.each([
    [["prep.plan.design"]],
    [["prep.plan.planning"]],
    [["prep.plan.design", "prep.plan.planning"]],
    [["prep.plan.design", "prep.plan.planning", "qa-loop"]],
    [["prep"]],
  ])("the shipped task workflow accepts skipping %j", async (paths) => {
    expect(checkSkips(await compileWorkflow(shipped("task")), paths)).toBeUndefined();
  });

  test("quick can skip pr or its qa loop, co-design can skip both inside its build, and cannot skip its brainstorm step", async () => {
    const quick = await compileWorkflow(shipped("quick"));
    expect(checkSkips(quick, ["pr"])).toBeUndefined();
    expect(checkSkips(quick, ["qa-loop"])).toBeUndefined();
    const coDesign = await compileWorkflow(shipped("co-design"));
    expect(checkSkips(coDesign, ["build.pr"])).toBeUndefined();
    expect(checkSkips(coDesign, ["build.qa-loop"])).toBeUndefined();
    expect(checkSkips(coDesign, ["brainstorm"])).toBe(
      "brainstorm is skippable: false, so brainstorm cannot be skipped",
    );
  });

  test("a skippable: false step is refused, and so is the block around it, while its sibling can be skipped", async () => {
    const plan = await compile(`name: test
nodes:
  - id: checks
    type: group
    nodes:
      - { id: lint, type: exec, runtime: sh, script: "true", input: {} }
      - { id: audit, type: exec, runtime: sh, script: "true", input: {}, skippable: false }
`);

    expect(checkSkips(plan, ["checks.lint"])).toBeUndefined();
    expect(checkSkips(plan, ["checks.audit"])).toBe(
      "checks.audit is skippable: false, so checks.audit cannot be skipped",
    );
    expect(checkSkips(plan, ["checks"])).toBe(
      "checks.audit is skippable: false, so checks cannot be skipped",
    );
  });

  test("SC3: a skip request is checked as one set, so a reader or consumer inside it does not count", async () => {
    const reader = `
  - id: b
    type: exec
    runtime: sh
    script: "true"
    input: { seen: "{{ nodes.a.output }}" }`;
    const plan = await compile(workflow(`${script("a")}${reader}${script("c")}`));
    const regression = await compileWorkflow(shipped("regression"));

    expect(checkSkips(plan, ["a"])).toContain("b reads nodes.a.output");
    expect(checkSkips(plan, ["a", "b"])).toBeUndefined();
    expect(checkSkips(plan, ["b", "a"])).toBeUndefined();

    const both = checkSkips(regression, ["find-factors", "write-scenarios"]);
    expect(both).toContain('write-regression-tests needs artifact "plan"');
    expect(both).not.toContain('needs artifact "factors"');
  });
});

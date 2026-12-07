import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Notifier, runDirOf, type Samskara, TEST_AUDIT_METRICS } from "@yok/sdk";
import { noProjectConfig } from "../stage.ts";
import { compileWorkflow, readWorkflowFile, runStageDirs } from "./compile.ts";
import { evaluateBoolean, resolveValue, type Scope } from "./evaluate.ts";
import { DEMO_STAGES, type DemoStage, writeStages } from "./test-stages.ts";
import {
  type InputDeclarations,
  NodeFailure,
  resolveWorkflowInputs,
  WorkflowError,
  type WorkflowErrorCode,
} from "./types.ts";

let workflowCount = 0;
const workflowDir = mkdtempSync(join(tmpdir(), "wf-yaml-"));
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
  test("SC1: a top-level agent: codex reaches the plan, a missing key means claude, and agent: pi is a schema error", async () => {
    expect((await compile(`agent: codex\n${workflow(script("a"))}`)).agent).toBe("codex");
    expect((await compile(workflow(script("a")))).agent).toBe("claude");
    expect((await rejection(`agent: pi\n${workflow(script("a"))}`)).code).toBe("schema");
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

  test("an included workflow's env and envFile are ignored: the plan keeps only the top workflow's", async () => {
    const childPath = join(workflowDir, "child-with-env.yml");
    writeFileSync(
      childPath,
      `name: child\nenvFile: child.env\nenv: { FOO_TOKEN: abc }\nnodes:${script("c")}\n`,
    );
    const plan = await compile(
      `env: { TOP: "1" }\n${workflow(`\n  - id: child\n    type: include\n    workflow: ${childPath}\n    input: null`)}`,
    );
    expect(plan.env).toEqual({ TOP: "1" });
    expect(plan.envFile).toBeUndefined();
  });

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
        `${script("a")}${script("c", "\n    always: true\n    dependsOn: [a]\n    when: \"{{ nodes.a.status == 'failed' }}\"")}`,
      ),
    );
    expect(error.code).toBe("invalid-reference");
    expect(error.message).toContain("always");
    expect(error.message).toContain("nodes.a.status");
  });

  test("SC7 — a dependency on a node that does not exist is rejected", async () => {
    const error = await rejection(workflow(script("b", "\n    dependsOn: [a]")));
    expect(error.code).toBe("missing-dependency");
    expect(error.message).toContain("b");
    expect(error.message).toContain('"a"');
  });

  test("SC8 — a cycle is rejected and no module is imported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-sc8-"));
    const marker = join(dir, "imported");
    const modulePath = join(dir, "side-effect.ts");
    writeFileSync(
      modulePath,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\nexport const f = () => 1;\n`,
    );
    const source = workflow(`
  - id: a
    type: exec
    module: ${modulePath}
    functionName: f
    input: null
    dependsOn: [b]
${script("b", "\n    dependsOn: [a]").slice(1)}`);
    const error = await rejection(source);
    expect(error.code).toBe("cycle");
    expect(error.message).toContain("a");
    expect(error.message).toContain("b");
    expect(existsSync(marker)).toBe(false);
  });

  test("SC9 — reading a node that is not a dependency is rejected", async () => {
    const source = workflow(
      script("a") +
        script("b", "\n    dependsOn: [a]") +
        '\n  - id: d\n    type: exec\n    runtime: sh\n    script: "true"\n    input: "{{ nodes.b.output }}"',
    );
    const error = await rejection(source);
    expect(error.code).toBe("invalid-reference");
    expect(error.message).toContain("d");
    expect(error.message).toContain('"b"');
  });

  test("SC10 — a node may read any transitive dependency", async () => {
    const source = workflow(
      script("a") +
        script("b", "\n    dependsOn: [a]") +
        '\n  - id: c\n    type: exec\n    runtime: sh\n    script: "true"\n    dependsOn: [b]\n    input: "{{ nodes.a.output }}"',
    );
    await expect(compile(source)).resolves.toBeDefined();
  });

  test("SC11 — compiled nodes come out in dependency order, stable by declaration", async () => {
    const plan = await compile(
      workflow(script("b", "\n    dependsOn: [a]") + script("a") + script("c")),
    );
    expect(plan.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
  });

  test("SC13: the order edge comes from run order, not written order: b written above a waits on nothing extra, and c waits for b", async () => {
    const plan = await compile(
      workflow(script("b", "\n    dependsOn: [a]") + script("a") + script("c")),
    );
    expect(plan.nodes.map(({ id, after }) => ({ id, after }))).toEqual([
      { id: "a", after: [] },
      { id: "b", after: [] },
      { id: "c", after: ["b"] },
    ]);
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
      nodes: { a: { status: "completed", output: { x: 1, y: null } }, b: { status: "skipped" } },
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
    dependsOn: [inspect]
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
      `${script("inspect")}\n  - id: fix\n    type: loop\n    dependsOn: [inspect]\n    maxIterations: 3\n    until: "{{ nodes.inspect.output.done }}"\n    input: null\n    nodes:${script("step").replaceAll("\n  ", "\n      ")}`,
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
      `${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer", ", dependsOn: [make]")}`,
      "optional",
      {
        producer: { produces: "[{ artifact: plan, optional: true }]" },
        consumer: DEMO_STAGES.consumer,
      },
    ],
    [
      "a producer that may fail",
      `${stageNode("make", "stages/producer", ", allowFailure: true")}${stageNode("use", "stages/consumer", ", dependsOn: [make]")}`,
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
      - { id: make, type: agent, stage: stages/producer, input: {} }${stageNode("use", "stages/consumer", ", dependsOn: [retry]")}`,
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
  - { id: use, type: agent, stage: stages/consumer, input: {}, dependsOn: [choice] }`,
      "plan",
      DEMO_STAGES,
    ],
  ])(
    "a required consumed artifact cannot depend only on %s",
    async (_label, nodes, message, stages) => {
      const error = await stagesRejection(workflow(nodes), stages);
      expect(error.code).toBe("missing-artifact");
      expect(error.message).toContain(message);
    },
  );

  test("SC6: an always: true stage that needs a required artifact is refused, naming the node, the artifact and always", async () => {
    const error = await stagesRejection(
      workflow(
        `${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer", ", always: true, dependsOn: [make]")}`,
      ),
    );
    expect(error.code).toBe("missing-artifact");
    expect(error.path).toBe("use");
    expect(error.message).toContain('"plan"');
    expect(error.message).toContain("may never be written before it starts: it is always: true");
    expect(error.message).not.toContain("no node it depends on produces it");
  });

  test("an always: true loop around a stage that needs a required artifact is refused at that stage", async () => {
    const error = await stagesRejection(
      workflow(`${stageNode("make", "stages/producer")}
  - id: retry
    type: loop
    always: true
    dependsOn: [make]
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
    expect(error.message).not.toContain("no node it depends on produces it");
  });

  test("IW31 — a stage that needs an artifact compiles when it depends on the node producing it, and the plan lists each stage's artifacts", async () => {
    const { project, plan } = await compileWithStages(
      workflow(
        `${stageNode("make", "stages/producer")}${stageNode("use", "stages/consumer", ", dependsOn: [make]")}`,
      ),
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
    expect(error.message).toContain("dependsOn");
  });

  test.each([
    [
      "a consumer inside a loop that depends on the producer",
      `${stageNode("make", "stages/producer")}
  - id: fix
    type: loop
    dependsOn: [make]
    until: "{{ true }}"
    maxIterations: 1
    input: {}
    nodes:${stageNode("use", "stages/consumer").replaceAll("\n  ", "\n      ")}`,
    ],
    [
      "a consumer depending on a switch whose case holds the producer",
      `
  - id: pick
    type: switch
    expression: "{{ 'a' }}"
    input: {}
    cases:
      - id: a
        value: a
        nodes:${stageNode("make", "stages/producer").replaceAll("\n  ", "\n          ")}${stageNode("use", "stages/consumer", ", dependsOn: [pick]")}`,
    ],
    ["a stage whose artifact is optional", stageNode("read", "stages/reader")],
  ])(
    "IW33 — artifacts reach every node that is guaranteed to come after their producer: %s",
    async (_label, nodes) => {
      await expect(compileWithStages(workflow(nodes))).resolves.toBeDefined();
    },
  );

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
      id: "compact-before-fix",
      type: "context",
      action: "compact",
      when: "{{ iteration.index > 1 }}",
    },
    {
      id: "fix",
      stage: { ref: "fix" },
      dependsOn: ["compact-before-fix"],
      input: {
        workspace: "{{ inputs.workspace }}",
        fixes: "{{ iteration.previous.findings }}",
        source: "review",
        round: "{{ iteration.index }}",
      },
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

    expect(plan.nodes.find((node) => node.id === "review-loop")).toMatchObject({
      dependsOn: ["implement"],
      ...REVIEW_LOOP,
    });
    expect(plan.nodes.find((node) => node.id === "commit")?.dependsOn).toEqual(["review-loop"]);
  });
});

describe("the shipped setup workflow", () => {
  const SETUP_WORKFLOW = join(import.meta.dir, "..", "..", "..", "..", "workflows", "setup.yaml");

  test("SC4: compiles to one node, setup on the setup stage, with the Slack notifier off", async () => {
    const plan = await compileWorkflow(SETUP_WORKFLOW);

    expect(plan.nodes).toHaveLength(1);
    expect(plan.nodes[0]).toMatchObject({ id: "setup", stage: { name: "setup" } });
    expect(plan.notifier).toEqual({ enabled: false, type: "slack" });
    expect(plan.doctor).toEqual([]);
  });

  test("its Codex twin runs the same setup stage on Codex, with the Slack notifier off", async () => {
    const plan = await compileWorkflow(join(dirname(SETUP_WORKFLOW), "setup-codex.yaml"));

    expect(plan.agent).toBe("codex");
    expect(plan.nodes).toHaveLength(1);
    expect(plan.nodes[0]).toMatchObject({ id: "setup", stage: { name: "setup" } });
    expect(plan.notifier).toEqual({ enabled: false, type: "slack" });
  });
});

describe("the shipped skill workflow", () => {
  const SKILL_WORKFLOW = join(import.meta.dir, "..", "..", "..", "..", "workflows", "skill.yaml");

  test("runs every step on the high tier, mapped to Fable 5.1 at high effort", async () => {
    const plan = await compileWorkflow(SKILL_WORKFLOW);

    expect(plan.tiers).toEqual({
      default: "high",
      models: { high: { model: "claude-fable-5-1", effort: "high" } },
    });
  });

  test("hands the prompt, the skill to edit, the yok-stage switch, and the optional path, scope and folder to skill-author", async () => {
    const plan = await compileWorkflow(SKILL_WORKFLOW);

    expect(plan.inputs).toMatchObject({
      skill: { type: "string", default: "" },
      yok: { type: "boolean", default: false },
      prompt: { type: "string", required: true },
      path: { type: "string", default: "" },
      scope: { type: "string", default: "" },
      folder: { type: "string", default: "" },
    });
    expect(plan.nodes[0]).toMatchObject({
      id: "skill-author",
      stage: { ref: "skill-author", output: { name: "skill-author.output.v1" } },
      input: {
        skill: "{{ inputs.skill }}",
        yok: "{{ inputs.yok }}",
        prompt: "{{ inputs.prompt }}",
        path: "{{ inputs.path }}",
        scope: "{{ inputs.scope }}",
        folder: "{{ inputs.folder }}",
      },
    });
  });

  test("audits then fixes the skill, two passes at most, and skips the fix once the audit is clean", async () => {
    const plan = await compileWorkflow(SKILL_WORKFLOW);

    expect(plan.nodes.find((node) => node.id === "audit-loop")).toMatchObject({
      type: "loop",
      dependsOn: ["skill-author"],
      maxIterations: 2,
      until: "{{ iteration.nodes.skill-audit.output.clean or iteration.index == iteration.max }}",
      input: { path: "{{ nodes.skill-author.output.path }}" },
      nodes: [
        {
          id: "skill-audit",
          stage: { ref: "skill-audit", output: { name: "skill-audit.output.v1" } },
          input: { path: "{{ inputs.path }}", round: "{{ iteration.index }}" },
        },
        {
          id: "skill-fix",
          stage: { ref: "skill-fix" },
          dependsOn: ["skill-audit"],
          when: "{{ not nodes.skill-audit.output.clean }}",
          input: {
            path: "{{ inputs.path }}",
            findings: "{{ nodes.skill-audit.output.findings }}",
            round: "{{ iteration.index }}",
          },
        },
      ],
    });
  });
});

describe("the shipped task workflow", () => {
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

    expect(plan.nodes.find((node) => node.id === "learn")).toMatchObject({
      stage: { ref: "learn" },
      dependsOn: ["planning"],
      allowFailure: true,
    });
    expect(plan.nodes.find((node) => node.id === "compact-after-planning")?.dependsOn).toEqual([
      "learn",
    ]);
  });

  test("SC12 (design): the planning stage loads the design-coverage function verifier and consumes design-refs as optional", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "task.yaml"),
    );

    const planning = plan.nodes.find((node) => node.id === "planning");
    expect(planning).toMatchObject({
      stage: {
        verifiers: [
          { id: "design-coverage", kind: "function" },
          { id: "outcome-homes", kind: "function" },
        ],
        consumes: expect.arrayContaining([{ artifact: "design-refs", optional: true }]),
      },
    });
  });

  test("SC19 (design): the qa stage inside qa-loop loads the design-coverage and report-shape function verifiers and consumes design-refs as optional", async () => {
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
            ],
            consumes: expect.arrayContaining([{ artifact: "design-refs", optional: true }]),
          }),
        }),
      ]),
    });
  });
});

describe("the shipped pr-fix workflow", () => {
  test("SC31: requires the prompt, takes pr optionally (else from the prompt's Pull request line), checks bun, and design depends on an unconditional resolve-conflicts, with no git-commit or visual-pr stage", async () => {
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
    expect(plan.nodes.find((node) => node.id === "design")?.dependsOn).toEqual([
      "resolve-conflicts",
    ]);
    expect(plan.nodes.find((node) => node.id === "resolve-conflicts")).not.toHaveProperty("when");
    const stages = JSON.stringify(plan.nodes);
    expect(stages).not.toContain('"ref":"git-commit"');
    expect(stages).not.toContain('"ref":"visual-pr"');
  });

  test("SC42: pr-reply compiles as an always, allowFailure node after qa-loop that reads only the workflow's inputs", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "pr-fix.yaml"),
    );

    expect(plan.nodes.find((node) => node.id === "pr-reply")).toMatchObject({
      stage: { ref: "pr-reply" },
      dependsOn: ["qa-loop"],
      always: true,
      allowFailure: true,
      input: { pr: "{{ inputs.pr }}", prompt: "{{ inputs.prompt }}" },
    });
  });
});

describe("the shipped workflows", () => {
  test.each(["task", "pr-fix", "quick", "regression", "test-audit", "test-audit-apply"])(
    "SC14: %s declares no gh check; the built-in git-host row checks the PR host",
    async (name) => {
      const file = join(import.meta.dir, "..", "..", "..", "..", "workflows", `${name}.yaml`);
      const plan = await compileWorkflow(file);
      expect(plan.doctor).not.toContainEqual(expect.objectContaining({ key: "gh" }));
    },
  );
});

describe("the shipped test-audit workflow", () => {
  const TEST_AUDIT = join(import.meta.dir, "..", "..", "..", "..", "workflows", "test-audit.yaml");

  test("SC22: fires on Saturday at 02:00 with interaction off, runs its nodes in order, and always closes its audit", async () => {
    const plan = await compileWorkflow(TEST_AUDIT);

    expect(plan.trigger).toMatchObject({ cron: "0 2 * * 6" });
    expect(plan.policies).toMatchObject({ interaction: false });
    expect(plan.nodes.map((node) => node.id)).toEqual([
      "create-workspace",
      "audit-start",
      "run-tests",
      "test-duplicates",
      "audit-sort",
      "autofix",
      "audit-publish",
      "audit-close",
    ]);
    expect(plan.nodes.find((node) => node.id === "audit-close")).toMatchObject({
      always: true,
      allowFailure: true,
      input: {},
    });
  });

  test("SC14: checks for python3 before it starts; the built-in git-host row checks the PR host", async () => {
    const plan = await compileWorkflow(TEST_AUDIT);
    expect(plan.doctor).toContainEqual(
      expect.objectContaining({ check: "binary", key: "python3" }),
    );
  });
  test("the auto-fix stage gets run-tests' output and is told a test it found flaky or failing is no new failure", async () => {
    const plan = await compileWorkflow(TEST_AUDIT);
    const autofix = plan.nodes.find((node) => node.id === "autofix");
    if (autofix?.type !== "switch") throw new Error("autofix is not a switch");
    const fix = autofix.cases[0]?.nodes.find((node) => node.id === "fix");
    if (fix?.type !== "agent") throw new Error("no fix agent");

    expect(autofix.input).toMatchObject({ tests: "{{ nodes.run-tests.output }}" });
    expect(fix.input).toMatchObject({ tests: "{{ inputs.tests }}" });
    expect(fix.prompt).toContain("flaky or failing");
  });

  test("SC23: each limit input defaults to its metric's limit in TEST_AUDIT_METRICS", async () => {
    const plan = await compileWorkflow(TEST_AUDIT);

    const limits = Object.entries(TEST_AUDIT_METRICS).flatMap(([metric, info]) =>
      info.limit === null ? [] : [[`${metric}Limit`, info.limit] as const],
    );
    expect(limits).not.toHaveLength(0);
    for (const [input, limit] of limits) {
      expect(plan.inputs[input]).toMatchObject({ type: "number", default: limit });
    }
  });
});

describe("the shipped test-audit-apply workflow", () => {
  test("SC36: takes only project and results, both required, runs unattended with no trigger, and runs its nodes in order", async () => {
    const plan = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "test-audit-apply.yaml"),
    );

    expect(Object.keys(plan.inputs).sort()).toEqual(["project", "results"]);
    expect(plan.inputs).toMatchObject({ project: { required: true }, results: { required: true } });
    expect(plan.policies).toMatchObject({ interaction: false });
    expect(plan.trigger).toBeUndefined();
    expect(plan.nodes.map((node) => node.id)).toEqual([
      "audit-work",
      "workspace",
      "fix",
      "visual-pr",
      "audit-record",
    ]);
  });

  test("the apply run's fix commits never share test-audit's fix(audit-1 …) subject, and an earlier run's commit is not taken as already fixed", async () => {
    const apply = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "test-audit-apply.yaml"),
    );
    const audit = await compileWorkflow(
      join(import.meta.dir, "..", "..", "..", "..", "workflows", "test-audit.yaml"),
    );
    const autofix = audit.nodes.find((node) => node.id === "autofix");
    if (autofix?.type !== "switch") throw new Error("autofix is not a switch");
    const auditFix = autofix.cases[0]?.nodes.find((node) => node.id === "fix");
    const applyFix = apply.nodes.find((node) => node.id === "fix");
    if (auditFix?.type !== "agent" || applyFix?.type !== "agent") throw new Error("no fix agent");

    expect(auditFix.input).toMatchObject({ source: "audit" });
    expect(applyFix.input).toMatchObject({ source: "audit-apply" });
    expect(applyFix.prompt).toContain("startSha");
  });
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

  test("SC3: runs find-factors then write-scenarios right after create-workspace, each fed the task and the workspace, with baseline after them", async () => {
    const plan = await compileWorkflow(REGRESSION_WORKFLOW);
    const input = {
      flow: "{{ nodes.ticket-fetcher.output.task }}",
      workspace: "{{ nodes.create-workspace.output }}",
    };

    expect(plan.inputs.prompt).toMatchObject({ type: "string", required: true });
    expect(plan.nodes.slice(0, 5)).toMatchObject([
      { id: "ticket-fetcher" },
      { id: "create-workspace" },
      {
        id: "find-factors",
        stage: { ref: "find-factors" },
        dependsOn: ["create-workspace"],
        input,
      },
      {
        id: "write-scenarios",
        stage: { ref: "write-scenarios" },
        dependsOn: ["find-factors"],
        input,
      },
      { id: "baseline", dependsOn: ["write-scenarios"] },
    ]);
  });

  test("SC5: writes the tests, reviews them in a loop, then commits, opens the PR and runs retro, with no implement or code-review node", async () => {
    const plan = await compileWorkflow(REGRESSION_WORKFLOW);
    const workspace = "{{ nodes.create-workspace.output }}";

    expect(plan.nodes.map((node) => node.id)).toEqual([
      "ticket-fetcher",
      "create-workspace",
      "find-factors",
      "write-scenarios",
      "baseline",
      "compact-after-scenarios",
      "write-regression-tests",
      "compact-after-tests",
      "review-loop",
      "compact-after-review",
      "commit",
      "pr",
      "retro",
    ]);
    expect(plan.nodes.slice(-7)).toMatchObject([
      {
        id: "write-regression-tests",
        stage: { ref: "write-regression-tests" },
        input: { workspace },
      },
      { id: "compact-after-tests", type: "context", action: "compact" },
      { id: "review-loop", dependsOn: ["compact-after-tests"] },
      { id: "compact-after-review", type: "context", action: "compact" },
      { id: "commit", stage: { ref: "git-commit" }, input: { workspace } },
      {
        id: "pr",
        stage: { ref: "visual-pr" },
        input: { workspace, task: "{{ nodes.ticket-fetcher.output.task }}" },
      },
      { id: "retro", stage: { ref: "retro" }, always: true, allowFailure: true },
    ]);
  });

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
          id: "compact-before-fix",
          type: "context",
          action: "compact",
          dependsOn: ["review-regression-tests"],
          when: "{{ nodes.review-regression-tests.output.verdict != 'APPROVED' and iteration.index < iteration.max }}",
        },
        {
          id: "fix-tests",
          stage: { ref: "write-regression-tests" },
          dependsOn: ["compact-before-fix"],
          input: {
            workspace: "{{ inputs.workspace }}",
            fixes: "{{ nodes.review-regression-tests.output.findings }}",
            round: "{{ iteration.index }}",
          },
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
    const learn = task.nodes.find((node) => node.id === "learn");
    expect(learn).toMatchObject({ stage: "learn", mode: "subagent" });
  });
});

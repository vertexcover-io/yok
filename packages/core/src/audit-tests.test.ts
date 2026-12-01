import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditTestsSchema, type HealthRepo } from "@yok/sdk";
import { expandCommand, planTests, sortTests, type TestPlan } from "./audit-tests.ts";

const HELPERS = { unittest: "/h/unittest_junit.py", nodeReporter: "/h/node_junit.mjs" };
const ROOT = join(import.meta.dir, "../../..");

const tempRepo = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(join(tmpdir(), "audit-tests-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};

const plan = (dir: string) =>
  planTests([{ name: "yok", worktreeDir: dir }], join(dir, ".out"), HELPERS, [1, 2, 3]);

const YOK_SCRIPTS = JSON.stringify({
  scripts: {
    test: "bun test --parallel --timeout 20000 ./packages ./skills ./hooks",
    "test:scripts": "node --test scripts/*.test.ts",
    "test:scripts:bun": "bun test ./scripts/",
    "test:hooks": "node --test hooks/*.test.mjs",
    "test:python":
      "python3 -B -m unittest discover -s skills/test-audit/scripts -p 'test_*.py' && python3 -B skills/skill-audit/scripts/test_check.py",
    typecheck: "tsc",
    lint: "biome check",
  },
});

describe("planTests", () => {
  test("SC9101: yok's CI gives its six test commands with their runners, run lines and coverage lines", async () => {
    const dir = tempRepo({
      "package.json": YOK_SCRIPTS,
      ".github/workflows/test.yml": readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8"),
    });
    const [repo] = (await plan(dir)).repos;
    expect(repo?.source).toBe("ci");
    expect(repo?.commands.map((c) => [c.name, c.runner])).toEqual([
      ["test-scripts", "node"],
      ["test-scripts-bun", "bun"],
      ["test-hooks", "node"],
      ["test-python", "unittest"],
      ["test-python-2", "unittest"],
      ["test", "bun"],
    ]);
    for (const command of repo?.commands ?? []) {
      expect(command.lines.slice(0, 3).every((line, i) => line.endsWith(`run${i + 1}/exit'`))).toBe(
        true,
      );
      expect(command.lines).toHaveLength(command.runner === "unittest" ? 3 : 4);
    }
  });

  test("SC9102: the config's list wins, package scripts are the fallback, and nothing found is source none", async () => {
    const withConfig = tempRepo({
      "orchestrate.config.yaml":
        "version: 2\ntests:\n  commands:\n    - name: api\n      run: vitest run\n      cwd: packages/api\n",
      "package.json": YOK_SCRIPTS,
      ".github/workflows/t.yml":
        "on: pull_request\njobs:\n  t:\n    steps:\n      - run: bun test\n",
    });
    const [a] = (await plan(withConfig)).repos;
    expect(a?.source).toBe("config");
    expect(a?.commands.map((c) => [c.name, c.runner, c.cwd])).toEqual([
      ["api", "vitest", join(withConfig, "packages/api")],
    ]);

    const scripts = tempRepo({ "package.json": JSON.stringify({ scripts: { test: "jest" } }) });
    const [b] = (await plan(scripts)).repos;
    expect([b?.source, b?.commands.map((c) => [c.name, c.runner])]).toEqual([
      "packages",
      [["test", "jest"]],
    ]);

    const none = tempRepo({ "package.json": JSON.stringify({ scripts: { lint: "biome check" } }) });
    const [c] = (await plan(none)).repos;
    expect([c?.source, c?.commands]).toEqual(["none", []]);
  });

  test("one suite run from two CI steps is planned once, while another command or cwd stays apart", async () => {
    const dir = tempRepo({
      ".github/workflows/t.yml":
        "on: pull_request\njobs:\n  a:\n    steps:\n      - run: bun test\n      - run: bun test ./x\n  b:\n    steps:\n      - run: bun test\n",
    });
    const [repo] = (await plan(dir)).repos;
    expect(repo?.commands.map((c) => c.run)).toEqual(["bun test", "bun test ./x"]);
  });

  test("a CI step's working-directory and leading cd set its cwd, and a step with a GitHub expression is left out", async () => {
    const dir = tempRepo({
      ".github/workflows/t.yml": [
        "on: pull_request",
        "jobs:",
        "  a:",
        "    steps:",
        "      - run: vitest run",
        "        working-directory: packages/api",
        "      - run: cd packages/web && jest",
        "      - run: bun test --filter \u0024{{ matrix.part }}",
        "      - run: bun test",
      ].join("\n"),
    });
    const [repo] = (await plan(dir)).repos;
    expect(repo?.commands.map((c) => [c.run, c.cwd])).toEqual([
      ["vitest run", join(dir, "packages/api")],
      ["jest", join(dir, "packages/web")],
      ["bun test", dir],
    ]);
  });

  test("a CI line only mentioning a runner, as an install or after a ;, is not a test command", async () => {
    const dir = tempRepo({
      ".github/workflows/t.yml": [
        "on: pull_request",
        "jobs:",
        "  a:",
        "    steps:",
        "      - run: pip install pytest",
        "      - run: npm install --save-dev vitest",
        "      - run: npm i -D jest",
        "      - run: bun add -d vitest",
        "      - run: python -m pip install pytest",
        "      - run: deploy.sh; bun test",
        "      - run: FOO=1 bun test",
        "      - run: npx vitest run",
        "      - run: python -m pytest",
        "      - run: cd x && pytest",
      ].join("\n"),
    });
    const [repo] = (await plan(dir)).repos;
    expect(repo?.commands.map((c) => c.run)).toEqual([
      "FOO=1 bun test",
      "npx vitest run",
      "python -m pytest",
      "pytest",
    ]);
  });

  test("a run line whose cwd is missing writes its failure with a few seconds, not the epoch's", async () => {
    const dir = tempRepo({
      "orchestrate.config.yaml":
        "version: 2\ntests:\n  commands:\n    - name: api\n      run: bun test\n      cwd: missing\n",
    });
    const [command] = (await plan(dir)).repos[0]?.commands ?? [];
    execFileSync("sh", ["-c", command?.lines[0] ?? "false"]);
    const [code, seconds] = readFileSync(join(command?.folder ?? "", "run1", "exit"), "utf8")
      .trim()
      .split(" ");
    expect(code).not.toBe("0");
    expect(Number(seconds)).toBeLessThan(60);
  });
});

describe("expandCommand", () => {
  test("SC9103: script calls open into the commands they run, a missing script stays and a loop stops", () => {
    const dir = tempRepo({
      "package.json": JSON.stringify({
        workspaces: ["packages/*"],
        scripts: { "test:python": "a && b", loop: "npm run loop" },
      }),
      "packages/x/package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
      "packages/y/package.json": JSON.stringify({ scripts: { test: "jest" } }),
    });
    const runs = (line: string) => expandCommand(dir, line, ".").map((e) => [e.run, e.cwd]);
    expect(runs("npm run test:python")).toEqual([
      ["a", "."],
      ["b", "."],
    ]);
    expect(runs("bun run --cwd packages/x test")).toEqual([["vitest run", "packages/x"]]);
    expect(runs("turbo run test")).toEqual([
      ["vitest run", "packages/x"],
      ["jest", "packages/y"],
    ]);
    expect(runs("npm run missing")).toEqual([["npm run missing", "."]]);
    expect(runs("npm run loop")).toEqual([["npm run loop", "."]]);
  });
});

const NO_HEALTH = { repos: [] };

const REPLY = {
  coverage: 71.5,
  coverageChanged: null,
  skipped: [],
  notMeasured: { coverageChanged: "none changed" },
  errors: [],
};

const report = (cases: readonly (readonly [string, "pass" | "fail"])[]): string =>
  `<testsuites><testsuite name="f.test.ts" file="f.test.ts">${cases
    .map(([name, outcome]) =>
      outcome === "pass"
        ? `<testcase name="${name}" time="1"/>`
        : `<testcase name="${name}" time="1"><failure message="nope"/></testcase>`,
    )
    .join("")}</testsuite></testsuites>`;

const sortFixture = (
  perRun: Readonly<Record<string, readonly (string | null)[]>>,
  exits: Readonly<Record<string, string>> = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "sort-tests-"));
  const commandOf = (name: string, runner: string | null) => ({
    name,
    cwd: dir,
    run: name,
    runner,
    type: null,
    ci: null,
    folder: join(dir, name),
    lines: ["a", "b", "c"],
    lcov: null,
  });
  for (const [name, reports] of Object.entries(perRun)) {
    reports.forEach((xml, index) => {
      const run = join(dir, name, `run${index + 1}`);
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "exit"), exits[name] ?? "0 2");
      if (xml !== null) writeFileSync(join(run, "report.xml"), xml);
    });
  }
  const testPlan: TestPlan = {
    repos: [
      {
        repo: "yok",
        worktreeDir: dir,
        source: "ci",
        typeGlobs: {},
        commands: [commandOf("main", "bun"), commandOf("hooks", "node"), commandOf("script", null)],
      },
    ],
  };
  return { dir, testPlan };
};

describe("sortTests", () => {
  const passing = report([
    ["a", "pass"],
    ["b", "pass"],
  ]);

  test("SC9108: counts every command, times the first runs and sorts failing and flaky tests", () => {
    const { testPlan } = sortFixture(
      {
        main: [
          report([
            ["x", "pass"],
            ["y", "fail"],
            ["z", "pass"],
          ]),
          report([
            ["x", "pass"],
            ["y", "fail"],
            ["z", "fail"],
          ]),
          report([
            ["x", "pass"],
            ["y", "fail"],
            ["z", "pass"],
          ]),
        ],
        hooks: [passing, passing, passing],
        script: [null, null, null],
      },
      { script: "0 4" },
    );
    const [repo] = sortTests({
      plan: testPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect(repo?.tests.all).toBe(5);
    expect(repo?.commands.find((c) => c.name === "script")).toMatchObject({
      tests: null,
      seconds: 4,
    });
    expect(repo?.failing).toEqual([
      { command: "main", file: "f.test.ts", name: "y", key: "f.test.ts | y", message: "nope" },
    ]);
    expect(repo?.flaky).toEqual([
      {
        command: "main",
        file: "f.test.ts",
        name: "z",
        key: "f.test.ts | z",
        runs: ["pass", "fail", "pass"],
        source: "local",
      },
    ]);
    expect([repo?.seconds, repo?.coverage]).toEqual([8, 71.5]);
  });

  test("a run that failed without a report is not timed, while a failing suite that wrote one keeps its time", () => {
    const { testPlan } = sortFixture(
      { main: [passing, passing, passing], hooks: [null, null, null], script: [null] },
      { main: "1 7", hooks: "127 0", script: "1 3" },
    );
    const [repo] = sortTests({
      plan: testPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect(repo?.commands.map((c) => [c.name, c.seconds])).toEqual([
      ["main", 7],
      ["hooks", null],
      ["script", null],
    ]);
  });

  test("slow files and test types come from the first run's times and the type globs", () => {
    const timed = (big: number) =>
      `<testsuites>${[
        ["big.test.ts", big],
        ["small.test.ts", 0.2],
        ["e2e/a.test.ts", 1],
      ]
        .map(
          ([file, time]) =>
            `<testsuite name="${file}" file="${file}"><testcase name="t" time="${time}"/></testsuite>`,
        )
        .join("")}</testsuites>`;
    const { testPlan } = sortFixture({
      main: [timed(10), timed(50), timed(30)],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    });
    const typed: TestPlan = {
      repos: testPlan.repos.map((repo) => ({ ...repo, typeGlobs: { e2e: ["e2e/**"] } })),
    };
    const [repo] = sortTests({
      plan: typed,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect([repo?.tests.e2e, repo?.tests.unit]).toEqual([1, 4]);
    expect(repo?.slow.filter((file) => file.file !== "f.test.ts")).toEqual([
      { file: "big.test.ts", seconds: 10, share: 10 / 11.2 },
      { file: "e2e/a.test.ts", seconds: 1, share: 1 / 11.2 },
    ]);
  });

  test("a file two commands run is listed slow once, with the slower command's seconds", () => {
    const timed = (seconds: number) =>
      `<testsuites><testsuite name="s.test.ts" file="s.test.ts"><testcase name="t" time="${seconds}"/></testsuite></testsuites>`;
    const { testPlan } = sortFixture({
      main: [timed(2), timed(2), timed(2)],
      hooks: [timed(5), timed(5), timed(5)],
      script: [null, null, null],
    });
    const [repo] = sortTests({
      plan: testPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect(repo?.slow).toEqual([{ file: "s.test.ts", seconds: 5, share: 1 }]);
  });

  test("sortTests' output for reported, unreported and skipped commands passes AuditTestsSchema", () => {
    const reported = sortFixture({
      main: [passing, passing, passing],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    }).testPlan;
    const unreported = sortFixture({
      main: [null, null, null],
      hooks: [null, null, null],
      script: [null, null, null],
    }).testPlan;
    const skipAll = ["main", "hooks", "script"].map((command) => ({ command, reason: "no" }));
    const outputs = [
      sortTests({
        plan: reported,
        tests: { repos: [{ repo: "yok", ...REPLY }] },
        health: NO_HEALTH,
      }),
      sortTests({ plan: unreported, tests: { repos: [] }, health: NO_HEALTH }),
      sortTests({
        plan: reported,
        tests: { repos: [{ repo: "yok", ...REPLY, skipped: skipAll }] },
        health: NO_HEALTH,
      }),
    ];
    for (const output of outputs) expect(AuditTestsSchema.safeParse(output).error).toBeUndefined();
  });

  test("SC9204: a flaky nested test carries its key beside the file and name that make its id", () => {
    const nested = (outcome: "pass" | "fail") =>
      `<testsuites><testsuite name="a.test.ts" file="a.test.ts"><testcase name="leaf" classname="inner &gt; outer" time="1">${
        outcome === "fail" ? '<failure message="nope"/>' : ""
      }</testcase></testsuite></testsuites>`;
    const { testPlan } = sortFixture({
      main: [nested("pass"), nested("fail"), nested("pass")],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    });
    const [repo] = sortTests({
      plan: testPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect(repo?.flaky[0]).toMatchObject({
      file: "a.test.ts",
      name: "leaf",
      key: "a.test.ts | outer > inner > leaf",
    });
  });

  test("SC9205: a jest report with no file attribute keys on its classname, the file a CI log names", () => {
    const jestCase = (outcome: "pass" | "fail") =>
      `<testsuites><testsuite name="undefined"><testcase classname="a.test.js" name="outer &gt; leaf" time="1">${
        outcome === "fail" ? '<failure message="nope"/>' : ""
      }</testcase></testsuite></testsuites>`;
    const { testPlan } = sortFixture({
      main: [jestCase("pass"), jestCase("fail"), jestCase("pass")],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    });
    const jestPlan: TestPlan = {
      repos: testPlan.repos.map((repo) => ({
        ...repo,
        commands: repo.commands.map((command) =>
          command.name === "main" ? { ...command, runner: "jest" } : command,
        ),
      })),
    };
    const [repo] = sortTests({
      plan: jestPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos;
    expect(repo?.flaky[0]).toMatchObject({ file: "a.test.js", key: "a.test.js | outer > leaf" });
  });

  test("SC9109: a run without a report is an error and a skipped command is counted out", () => {
    const { testPlan } = sortFixture({
      main: [passing, null, passing],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    });
    const missing = sortTests({
      plan: testPlan,
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: NO_HEALTH,
    }).repos[0];
    expect(missing?.errors).toContain("main run 2 wrote no test report");

    const skipped = sortTests({
      plan: testPlan,
      tests: {
        repos: [{ repo: "yok", ...REPLY, skipped: [{ command: "main", reason: "needs Docker" }] }],
      },
      health: NO_HEALTH,
    }).repos[0];
    expect(skipped?.commands.find((c) => c.name === "main")?.tests).toBeNull();
    expect(skipped?.tests.all).toBe(2);
  });

  const ciFlaky = (leaf: string, file: string | null, pr = 108): HealthRepo["flaky"][number] => ({
    key: `${file ?? "?"} | ${leaf}`,
    file,
    path: null,
    leaf,
    pr,
    url: `https://github.com/o/yok/actions/runs/${pr}/attempts/1`,
    sha: `sha${pr}`,
  });
  const healthOf = (flaky: HealthRepo["flaky"]) => ({
    repos: [
      {
        repo: "yok",
        provider: "github",
        status: "measured" as const,
        reason: null,
        value: 100,
        green: 1,
        red: 0,
        notChecked: 0,
        prs: [],
        flaky,
      },
    ],
  });
  const joinFixture = () => {
    const wCase = (file: string) =>
      `<testsuite name="${file}" file="${file}"><testcase name="w" classname="w" time="1"/></testsuite>`;
    const run = (z: "pass" | "fail") =>
      report([
        ["y", "fail"],
        ["z", z],
        ["s", "pass"],
      ]).replace("</testsuites>", `${wCase("a.test.ts")}${wCase("b.test.ts")}</testsuites>`);
    return sortFixture({
      main: [run("pass"), run("fail"), run("pass")],
      hooks: [passing, passing, passing],
      script: [null, null, null],
    }).testPlan;
  };

  test("SC9401: failing and flaky locally win, a CI-flaky test is added, and an ambiguous key is skipped", () => {
    const [repo] = sortTests({
      plan: joinFixture(),
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: healthOf([
        ciFlaky("s", "f.test.ts"),
        ciFlaky("z", "f.test.ts"),
        ciFlaky("y", "f.test.ts"),
        ciFlaky("gone", "ghost.test.ts"),
        ciFlaky("w", null),
      ]),
    }).repos;
    expect(repo?.failing.map((test) => test.name)).toEqual(["y"]);
    expect(repo?.flaky.map((test) => [test.name, test.source])).toEqual([
      ["z", "local"],
      ["s", "ci"],
      ["gone", "ci"],
    ]);
    expect(repo?.flaky[1]).toMatchObject({
      file: "f.test.ts",
      ci: [{ pr: 108, url: "https://github.com/o/yok/actions/runs/108/attempts/1", sha: "sha108" }],
    });
    expect(repo?.flaky[2]).toMatchObject({ command: "ci", key: "ghost.test.ts | gone" });
  });

  test("SC9402: two PRs proving one test make one flaky entry listing both", () => {
    const [repo] = sortTests({
      plan: joinFixture(),
      tests: { repos: [{ repo: "yok", ...REPLY }] },
      health: healthOf([ciFlaky("s", "f.test.ts", 108), ciFlaky("s", "f.test.ts", 111)]),
    }).repos;
    const added = repo?.flaky.filter((test) => test.name === "s");
    expect(added).toHaveLength(1);
    expect(added?.[0]?.ci?.map((proof) => proof.pr)).toEqual([108, 111]);
  });
});

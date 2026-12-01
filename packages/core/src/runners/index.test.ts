import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJunit } from "../junit.ts";
import { formatKey, keysMatch, pickRunner, type RunnerHelpers, type TestKey } from "./index.ts";

const fixture = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8");

const helpers: RunnerHelpers = {
  unittest: "/h/unittest_junit.py",
  nodeReporter: "/h/node_junit.mjs",
};

const junit = (command: string) => pickRunner(command)?.junit(command, "/o/r.xml", 7, helpers);

describe("runners", () => {
  test("SC9104: each command is detected by its own runner and eslint by none", () => {
    const names = [
      "bun test ./x",
      "node --test a.ts",
      "python3 -B -m unittest discover -s d -p 'test_*.py'",
      "python3 -B d/test_check.py",
      "vitest run",
      "npx jest",
      "pytest tests",
      "eslint .",
    ].map((command) => pickRunner(command)?.name);
    expect(names).toEqual([
      "bun",
      "node",
      "unittest",
      "unittest",
      "vitest",
      "jest",
      "pytest",
      undefined,
    ]);
    expect(pickRunner("npx jest-junit")).toBeUndefined();
  });

  test("SC9104: bun, node and unittest get their JUnit, seed and helper flags", () => {
    expect(junit("bun test ./x")).toBe(
      "bun test ./x --reporter=junit --reporter-outfile='/o/r.xml' --randomize --seed=7 --retry=0",
    );
    expect(junit("node --test a.ts")).toBe(
      "node --test-reporter='file:///h/node_junit.mjs' --test-reporter-destination='/o/r.xml' --test a.ts",
    );
    expect(junit("python3 -B -m unittest discover -s d -p 'test_*.py'")).toBe(
      "python3 -B '/h/unittest_junit.py' --out '/o/r.xml' --seed 7 discover -s d -p 'test_*.py'",
    );
    expect(junit("python3 -B d/test_check.py")).toBe(
      "python3 -B '/h/unittest_junit.py' --out '/o/r.xml' --seed 7 d/test_check.py",
    );
  });

  test("SC9104: unittest has no coverage and the others write DIR/lcov.info", () => {
    const coverage = (command: string) => pickRunner(command)?.coverage(command, "/o/cov");
    expect(coverage("python3 -m unittest")).toBeNull();
    for (const command of [
      "bun test",
      "node --test a.ts",
      "vitest run",
      "npx jest",
      "pytest tests",
    ]) {
      expect(coverage(command)).toContain("/o/cov");
    }
    expect(coverage("node --test a.ts")).toContain("'/o/cov/lcov.info'");
  });
});

const failureKey = (runnerName: string): { fromReport: TestKey; fromLog: readonly TestKey[] } => {
  const runner = pickRunner("", runnerName);
  const failed = readJunit(fixture(`${runnerName}.xml`)).find((test) => test.outcome === "fail");
  if (runner === undefined || failed === undefined) throw new Error(`no ${runnerName} fixture`);
  return {
    // jest and vitest write the file as classname, the others as a file attribute
    fromReport: { file: failed.file ?? failed.classname, ...runner.keyFromReport(failed) },
    fromLog: runner.failuresFromLog(fixture(`${runnerName}.log`)),
  };
};

describe("test keys", () => {
  test("SC9201: bun's log and report give a.test.ts | outer > inner > leaf, with the report's classname reversed", () => {
    const { fromReport, fromLog } = failureKey("bun");
    expect(formatKey(fromReport)).toBe("a.test.ts | outer > inner > leaf");
    expect(fromLog.map(formatKey)).toContain("a.test.ts | outer > inner > leaf");
  });

  test("SC9201: vitest, jest and pytest give the same key from log and report", () => {
    const expected = {
      vitest: "a.test.ts | outer > inner > leaf",
      jest: "a.test.js | outer > inner > leaf",
      pytest: "ptest/test_a.py | TestOuter > test_leaf",
    };
    for (const [name, key] of Object.entries(expected)) {
      const { fromReport, fromLog } = failureKey(name);
      expect(formatKey(fromReport)).toBe(key);
      const found = fromLog.find((logKey) => keysMatch(logKey, fromReport));
      expect(found?.leaf).toBe(fromReport.leaf);
      expect(found?.path).toEqual(fromReport.path);
    }
    expect(formatKey(failureKey("vitest").fromLog[0] as TestKey)).toBe(
      "a.test.ts | outer > inner > leaf",
    );
    expect(formatKey(failureKey("pytest").fromLog[0] as TestKey)).toBe(
      "ptest/test_a.py | TestOuter > test_leaf",
    );
  });

  test("SC9201: node's log has the file and leaf and a null path, and matches the report's key", () => {
    const { fromReport, fromLog } = failureKey("node");
    expect(fromLog).toEqual([{ file: "a.test.mjs", path: null, leaf: "leaf" }]);
    expect(fromReport.path).toEqual(["outer", "inner"]);
    expect(keysMatch(fromLog[0] as TestKey, fromReport)).toBe(true);
  });

  test("SC9201: unittest's log names the module's .py file and matches the report's longer path", () => {
    const { fromReport, fromLog } = failureKey("unittest");
    expect(fromLog).toEqual([{ file: "pkg/test_a.py", path: ["Outer"], leaf: "test_leaf" }]);
    expect(keysMatch(fromLog[0] as TestKey, fromReport)).toBe(true);
    const older = pickRunner("", "unittest")?.failuresFromLog(
      "FAIL: test_leaf (pkg.test_a.Outer)\n",
    );
    expect(older).toEqual(fromLog);
  });

  const bunLog = fixture("bun.log");

  test("SC9202: bun's two failing files each give one key under their own file", () => {
    const keys = pickRunner("", "bun")?.failuresFromLog(bunLog) ?? [];
    expect(keys.map(formatKey)).toEqual([
      "a.test.ts | outer > inner > leaf",
      "b.test.ts | outer > inner > leaf",
    ]);
  });

  test("SC9202: the recap after the last file adds no key and no wrong file", () => {
    const recap = `${bunLog}\n2 tests failed:\n(fail) outer > inner > leaf [0.15ms]\n(fail) outer > inner > ok [0.04ms]\n`;
    const keys = pickRunner("", "bun")?.failuresFromLog(recap) ?? [];
    expect(keys).toHaveLength(2);
  });

  test("SC9202: a GitHub log with timestamps and ANSI colours gives the same keys as the clean one", () => {
    const decorated = bunLog
      .split("\n")
      .map((line) => `2026-11-30T10:00:01.1234567Z \x1b[31m${line}\x1b[0m`)
      .join("\n");
    const bun = pickRunner("", "bun");
    expect(bun?.failuresFromLog(decorated)).toEqual(bun?.failuresFromLog(bunLog));
  });

  test("SC9202: a GitHub Actions log, which opens each file as a group, keys the file without the group marker", () => {
    const grouped = [
      "2026-11-28T07:29:17.6474669Z ##[endgroup]",
      "2026-11-28T07:29:17.6475560Z ##[group]packages/sdk/src/state.test.ts:",
      "2026-11-28T07:29:17.6484476Z error: expect(received).toEqual(expected)",
      "      at <anonymous> (/home/runner/work/yok/yok/packages/sdk/src/state.test.ts:661:33)",
      "2026-11-28T07:29:17.6583774Z (fail) storing events through storage > twenty processes each storing ten events [6728.02ms]",
      "2026-11-28T07:29:17.6584941Z ##[endgroup]",
      "2026-11-28T07:29:17.6585467Z ##[group]packages/server/src/trigger.test.ts:",
      "2026-11-28T07:29:17.6586692Z (pass) storage.projects.findOrAddFolder > returns a new project [2.84ms]",
      "2026-11-28T07:29:17.7035534Z ##[endgroup]",
    ].join("\n");
    const keys = pickRunner("", "bun")?.failuresFromLog(grouped) ?? [];
    expect(keys.map(formatKey)).toEqual([
      "packages/sdk/src/state.test.ts | storing events through storage > twenty processes each storing ten events",
    ]);
  });

  test("SC9203: two keys match only when leaf, path and file agree", () => {
    const key = (file: string | null, path: readonly string[] | null, leaf = "leaf"): TestKey => ({
      file,
      path,
      leaf,
    });
    const base = key("a.test.ts", ["outer"]);
    expect([
      keysMatch(base, key("a.test.ts", ["outer"])),
      keysMatch(base, key("a.test.ts", ["other"])),
      keysMatch(base, key("a.test.ts", ["outer"], "else")),
      keysMatch(key("skills/x/test_a.py", ["outer"]), key("test_a.py", ["outer"])),
      keysMatch(base, key("b.test.ts", ["outer"])),
      keysMatch(base, key("a.test.ts", null)),
    ]).toEqual([true, false, false, true, false, true]);
  });
});

import { describe, expect, test } from "bun:test";
import { pickRunner, type RunnerHelpers } from "./index.ts";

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

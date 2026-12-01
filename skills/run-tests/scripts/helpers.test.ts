import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readJunit } from "../../../packages/core/src/junit.ts";

const here = import.meta.dir;
const tempDir = (): string => mkdtempSync(join(tmpdir(), "run-tests-helpers-"));

describe("unittest_junit.py", () => {
  test("SC9106: discover writes file and classname per case with a failure, and a plain script's test_ functions are cases", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "test_cls.py"),
      "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n    def test_bad(self): self.assertEqual(1, 2)\n",
    );
    const out = join(dir, "out.xml");
    const discover = spawnSync(
      "python3",
      [
        join(here, "unittest_junit.py"),
        "--out",
        out,
        "--seed",
        "3",
        "discover",
        "-s",
        dir,
        "-p",
        "test_*.py",
      ],
      { encoding: "utf8" },
    );
    const cases = readJunit(readFileSync(out, "utf8"));
    expect(discover.status).toBe(1);
    expect(cases).toHaveLength(2);
    expect(cases.every((c) => c.classname === "T" && (c.file ?? "").endsWith("test_cls.py"))).toBe(
      true,
    );
    expect(cases.map((c) => c.outcome).sort()).toEqual(["fail", "pass"]);

    writeFileSync(
      join(dir, "test_plain.py"),
      "def test_a(): pass\ndef test_b(): raise ValueError('x')\n",
    );
    const out2 = join(dir, "out2.xml");
    spawnSync("python3", [
      join(here, "unittest_junit.py"),
      "--out",
      out2,
      join(dir, "test_plain.py"),
    ]);
    const plain = readJunit(readFileSync(out2, "utf8"));
    expect(plain.map((c) => [c.name, c.classname, c.outcome])).toEqual([
      ["test_a", "", "pass"],
      ["test_b", "", "fail"],
    ]);
  });
});

describe("node_junit.mjs", () => {
  test("SC9107: nested describes in two files give 4 cases with their file, 'outer > inner' classname and failures", () => {
    const dir = tempDir();
    const body = `import { describe, test } from "node:test";
describe("outer", () => { describe("inner", () => { test("leaf", () => { throw new Error("boom"); }); test("ok", () => {}); }); });
`;
    writeFileSync(join(dir, "a.test.mjs"), body);
    writeFileSync(join(dir, "b.test.mjs"), body);
    const out = join(dir, "out.xml");
    spawnSync(
      "node",
      [
        `--test-reporter=${pathToFileURL(join(here, "node_junit.mjs")).href}`,
        `--test-reporter-destination=${out}`,
        "--test",
        "a.test.mjs",
        "b.test.mjs",
      ],
      { cwd: dir },
    );
    const cases = readJunit(readFileSync(out, "utf8"));
    expect(cases).toHaveLength(4);
    expect(cases.map((c) => c.file).sort()).toEqual([
      "a.test.mjs",
      "a.test.mjs",
      "b.test.mjs",
      "b.test.mjs",
    ]);
    expect(cases.every((c) => c.classname === "outer > inner")).toBe(true);
    expect(cases.filter((c) => c.outcome === "fail").map((c) => c.name)).toEqual(["leaf", "leaf"]);
  });
});

import { describe, expect, test } from "bun:test";
import { readJunit } from "./junit.ts";

const BUN_REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4" failures="1" skipped="1" time="0.01">
  <testsuite name="a.test.ts" file="a.test.ts" tests="3">
    <testsuite name="outer" file="a.test.ts" tests="3">
      <testsuite name="inner" file="a.test.ts" tests="3">
        <testcase name="passes &#x2713;" classname="inner &gt; outer" time="0.002" file="a.test.ts" line="3">
          <system-out><![CDATA[noise <failure> in output]]></system-out>
        </testcase>
        <testcase name="breaks" classname="inner &gt; outer" time="0.001" file="a.test.ts">
          <failure type="AssertionError" message="expected 1&#10;got 2"><![CDATA[Error: expected <1>
  at a.test.ts:5]]></failure>
        </testcase>
        <testcase name="later" classname="inner &gt; outer" time="0">
          <skipped/>
        </testcase>
      </testsuite>
    </testsuite>
  </testsuite>
  <testsuite name="empty.test.ts" file="empty.test.ts" tests="0"/>
  <testsuite name="b.test.ts" file="b.test.ts" tests="1">
    <testcase name="plain" classname="b" time="0.5"/>
  </testsuite>
</testsuites>`;

describe("readJunit", () => {
  const cases = readJunit(BUN_REPORT);

  test("SC9105: classname reads 'inner > outer', numeric entities decode and the CDATA text is the message", () => {
    expect(cases[0]).toMatchObject({ classname: "inner > outer", name: "passes ✓" });
    expect(cases[1]?.message).toContain("expected 1\ngot 2");
    expect(cases[1]?.message).toContain("Error: expected <1>");
  });

  test("SC9105: suites are [a.test.ts, outer, inner] for the nested case and the empty suite adds none", () => {
    expect(cases[0]?.suites).toEqual(["a.test.ts", "outer", "inner"]);
    expect(cases[3]?.suites).toEqual(["b.test.ts"]);
    expect(cases[3]?.file).toBe("b.test.ts");
  });

  test("SC9105: outcomes are pass, fail and skip, and system-out text is in no message", () => {
    expect(cases.map((c) => c.outcome)).toEqual(["pass", "fail", "skip", "pass"]);
    expect(cases.map((c) => c.message).join("")).not.toContain("noise");
    expect(cases[3]?.seconds).toBe(0.5);
  });
});

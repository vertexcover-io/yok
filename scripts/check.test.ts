import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { summarizeLint, summarizeTests, summarizeTypecheck } from "./check.ts"

const tsc = "src/runs.ts(698,7): error TS2322: Type 'x' is not assignable."

describe("summarizeTypecheck", () => {
  for (const [name, output, expected] of [
    [
      "counts the lines tsc reports as errors",
      [
        `@yok/core typecheck: ${tsc}`,
        `@yok/cli typecheck: ../core/${tsc}`,
        "@yok/sdk typecheck: Exited with code 0",
      ].join("\n"),
      { errors: 2 },
    ],
    ["a clean run has no errors", "@yok/core typecheck: Exited with code 0", { errors: 0 }],
  ] as const) {
    test(name, () => assert.deepEqual(summarizeTypecheck(output), expected))
  }
})

describe("summarizeLint", () => {
  for (const [name, output, expected] of [
    [
      "reads Biome's error and warning counts",
      "Checked 124 files in 82ms. No fixes applied.\nFound 1 error.\nFound 3 warnings.",
      { errors: 1, warnings: 3 },
    ],
    [
      "a clean run has no errors or warnings",
      "Checked 124 files in 64ms. No fixes applied.",
      { errors: 0, warnings: 0 },
    ],
  ] as const) {
    test(name, () => assert.deepEqual(summarizeLint(output), expected))
  }
})

describe("summarizeTests", () => {
  for (const [name, output, expected] of [
    [
      "reads bun test's pass and fail counts, ignoring its colour codes",
      "\x1b[0m\x1b[32m 644 pass\x1b[0m\n\x1b[0m\x1b[2m 2 fail\x1b[0m\n 1552 expect() calls",
      { passed: 644, failed: 2 },
    ],
    [
      "a run that never reached the summary reports nothing passed",
      "error: script not found",
      { passed: 0, failed: 0 },
    ],
  ] as const) {
    test(name, () => assert.deepEqual(summarizeTests(output), expected))
  }
})

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSpec } from "./verify.ts";

const run = (artifacts: { type: string; name: string; path: string }[]) =>
  checkSpec({ run: "r", nodeRunId: "nr-1", output: null, artifacts, args: null, nodeInput: null });

const SECTIONS = ["meta", "conventions", "properties", "assets", "components", "screens", "flows"];

const specFolder = (body: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "spec-"));
  writeFileSync(join(dir, "spec.yaml"), body);
  return dir;
};

describe("checkSpec", () => {
  test("a spec with every section and nothing to fix passes", async () => {
    const dir = specFolder(SECTIONS.map((s) => `${s}: {}`).join("\n"));

    expect(
      await run([{ type: "design-context", name: "spec", path: join(dir, "spec.yaml") }]),
    ).toEqual({
      pass: true,
      findings: [],
    });
  });

  test("each problem the checker prints is a finding on the spec", async () => {
    const dir = specFolder(
      SECTIONS.filter((s) => s !== "flows")
        .map((s) => `${s}: {}`)
        .join("\n"),
    );
    const spec = join(dir, "spec.yaml");

    expect(await run([{ type: "design-context", name: "spec", path: spec }])).toEqual({
      pass: false,
      findings: [{ message: "spec.yaml has no `flows` section", path: spec }],
    });
  });

  test("a run that registers no spec is told to pass it", async () => {
    const result = await run([]);

    expect(result.pass).toBe(false);
    expect(result.findings[0]?.message).toContain("--artifact");
  });
});

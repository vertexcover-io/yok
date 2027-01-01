import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, JsonValue } from "@yok/sdk";
import { checkApprovedMockup, schemas } from "./output.ts";

const schema = schemas["mockup.output.v1"];

describe("mockup.output.v1", () => {
  test.each([true, false])("mockup %p parses", (mockup) => {
    expect(schema.safeParse({ mockup }).success).toBe(true);
  });

  test.each(["yes", 1, null])(
    "mockup %p, which is not a boolean, is rejected on mockup",
    (mockup) => {
      const result = schema.safeParse({ mockup });

      expect(result.error?.issues.map((issue) => issue.path)).toEqual([["mockup"]]);
    },
  );

  test("a reply without mockup is rejected on it", () => {
    expect(schema.safeParse({}).error?.issues.map((issue) => issue.path)).toEqual([["mockup"]]);
  });

  test("a key the schema does not name is rejected", () => {
    const result = schema.safeParse({ mockup: true, agreed: "a new tab" });

    expect(result.error?.issues.map((issue) => issue.code)).toEqual(["unrecognized_keys"]);
  });
});

const dir = mkdtempSync(join(tmpdir(), "mockup-"));
const HEADER =
  "# Design index\n\n| Screen | Local file | Width | Source | Source of truth for |\n|---|---|---|---|---|\n";
const row = (file: string): string =>
  `| Runs, desktop | \`design/${file}\` | 1440 | mockup | layout |\n`;

type Run = Readonly<{ report: ArtifactRef; index: ArtifactRef }>;

// One run's artifacts folder: the report, and design/ with the page, its screenshots and the index.
const runHolding = (name: string, link: string, index: string | null): Run => {
  const design = join(dir, name, "design");
  mkdirSync(design, { recursive: true });
  writeFileSync(join(design, "mockup.html"), "<!doctype html>");
  for (const shot of ["runs.png", "no-match.png"]) writeFileSync(join(design, shot), "");
  if (index !== null) writeFileSync(join(design, "INDEX.md"), index);
  const report = join(dir, name, "mockup-report.md");
  writeFileSync(report, `# Mockup report\n\n## Request\n\nA search box.\n\n## Mockup\n\n${link}\n`);
  return {
    report: { type: "mockup-report", name: "mockup-report", path: report },
    index: { type: "design-refs", name: "design-refs", path: join(design, "INDEX.md") },
  };
};

const LINK = "[mockup.html](design/mockup.html)";
const WHOLE_INDEX = `${HEADER}${row("runs.png")}${row("no-match.png")}`;

const check = (artifacts: ArtifactRef[], output: JsonValue) =>
  checkApprovedMockup({
    run: "r",
    nodeRunId: "nr-1",
    output,
    artifacts,
    args: null,
    nodeInput: null,
  });

const messagesOf = async (artifacts: ArtifactRef[], output: JsonValue) =>
  (await check(artifacts, output)).findings.map((finding) => finding.message);

describe("checkApprovedMockup", () => {
  test("a stage that made no mockup passes with no artifact", async () => {
    expect(await check([], { mockup: false })).toEqual({ pass: true, findings: [] });
  });

  test("a report that links the page, with an index that lists every screenshot, passes", async () => {
    const { report, index } = runHolding("ok", LINK, WHOLE_INDEX);

    expect(await check([report, index], { mockup: true })).toEqual({ pass: true, findings: [] });
  });

  test("a reply that is not a mockup.output.v1 object is refused", async () => {
    expect(await messagesOf([], { mockup: "yes" })).toEqual([
      "the reply is not a mockup.output.v1 object",
    ]);
  });

  test("a mockup without its report is refused", async () => {
    const { index } = runHolding("no-report", LINK, WHOLE_INDEX);

    expect(await messagesOf([index], { mockup: true })).toEqual([
      "pass the report with --artifact, type mockup-report",
    ]);
  });

  test("a report whose file is missing is refused, naming the path", async () => {
    const { index } = runHolding("gone-report", LINK, WHOLE_INDEX);
    const path = join(dir, "missing.md");
    const report: ArtifactRef = { type: "mockup-report", name: "mockup-report", path };

    expect((await check([report, index], { mockup: true })).findings).toEqual([
      { message: "the mockup-report artifact cannot be read", path },
    ]);
  });

  test("a report with no link to a page is refused", async () => {
    const { report, index } = runHolding("no-link", "See the design folder.", WHOLE_INDEX);

    expect(await messagesOf([report, index], { mockup: true })).toEqual([
      "the report links no mockup page; link it, as in [mockup.html](design/mockup.html)",
    ]);
  });

  test("a report that links a page which is not there is refused, naming the link", async () => {
    const { report, index } = runHolding(
      "dead-link",
      "[mockup.html](design/gone.html)",
      WHOLE_INDEX,
    );

    expect(await messagesOf([report, index], { mockup: true })).toEqual([
      "the report links design/gone.html, which does not exist beside it",
    ]);
  });

  test("a mockup without its index is refused", async () => {
    const { report } = runHolding("no-index", LINK, WHOLE_INDEX);

    expect(await messagesOf([report], { mockup: true })).toEqual([
      "pass the index with --artifact, type design-refs",
    ]);
  });

  test("an index whose file is missing is refused, naming the path", async () => {
    const { report, index } = runHolding("gone-index", LINK, null);

    expect((await check([report, index], { mockup: true })).findings).toEqual([
      {
        message: "the design-refs artifact cannot be read",
        path: "path" in index ? index.path : "",
      },
    ]);
  });

  test("an index with no table of frames is refused", async () => {
    const { report, index } = runHolding("no-table", LINK, "# Design index\n\nTwo screenshots.\n");

    expect(await messagesOf([report, index], { mockup: true })).toEqual([
      "the index has no table with the columns Screen, Local file, Width, Source, Source of truth for",
    ]);
  });

  test("a screenshot with no row in the index is refused, naming it", async () => {
    const { report, index } = runHolding("short-index", LINK, `${HEADER}${row("runs.png")}`);

    expect(await messagesOf([report, index], { mockup: true })).toEqual([
      "no-match.png has no row in the index",
    ]);
  });

  test("a missing report and a missing index are both reported", async () => {
    expect(await messagesOf([], { mockup: true })).toHaveLength(2);
  });
});

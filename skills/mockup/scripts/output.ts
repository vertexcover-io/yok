import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ArtifactRef, Finding, VerifierInput, VerifierResult } from "@yok/sdk";
import * as z from "zod";

export const MockupOutputSchema = z.strictObject({
  // false when the stage made no mockup: frames came with the task, no screen changes, or no one could approve one
  mockup: z.boolean(),
});

export const schemas = { "mockup.output.v1": MockupOutputSchema };

// the design index's columns, which the stages after this one parse
const INDEX_COLUMNS = ["Screen", "Local file", "Width", "Source", "Source of truth for"];

const findPath = (artifacts: readonly ArtifactRef[], type: string): string | undefined =>
  artifacts.flatMap((artifact) =>
    artifact.type === type && "path" in artifact ? [artifact.path] : [],
  )[0];

// The stages that follow read the approved choices from the report, and the page from its link.
const findReportFaults = async (path: string): Promise<Finding[]> => {
  const report = await readFile(path, "utf8").catch(() => undefined);
  if (report === undefined) return [{ message: "the mockup-report artifact cannot be read", path }];
  const link = /\]\(([^)\s]+\.html)\)/.exec(report)?.[1];
  if (link === undefined) {
    const message =
      "the report links no mockup page; link it, as in [mockup.html](design/mockup.html)";
    return [{ message }];
  }
  const isThere = await access(join(dirname(path), link)).then(
    () => true,
    () => false,
  );
  return isThere ? [] : [{ message: `the report links ${link}, which does not exist beside it` }];
};

// implement and qa build and check against the frames the index lists, so a screenshot it leaves out is never checked.
const findIndexFaults = async (path: string): Promise<Finding[]> => {
  const index = await readFile(path, "utf8").catch(() => undefined);
  if (index === undefined) return [{ message: "the design-refs artifact cannot be read", path }];
  const hasTable = index.split("\n").some((line) => {
    const cells = line.split("|").flatMap((cell) => (cell.trim() === "" ? [] : [cell.trim()]));
    return cells.join("|") === INDEX_COLUMNS.join("|");
  });
  if (!hasTable) {
    return [{ message: `the index has no table with the columns ${INDEX_COLUMNS.join(", ")}` }];
  }
  const shots = (await readdir(dirname(path))).filter((file) => file.endsWith(".png"));
  return shots
    .filter((shot) => !index.includes(`design/${shot}`))
    .map((shot) => ({ message: `${shot} has no row in the index` }));
};

export const checkApprovedMockup = async (input: VerifierInput): Promise<VerifierResult> => {
  const output = MockupOutputSchema.safeParse(input.output);
  if (!output.success) {
    return { pass: false, findings: [{ message: "the reply is not a mockup.output.v1 object" }] };
  }
  if (!output.data.mockup) return { pass: true, findings: [] };
  const report = findPath(input.artifacts, "mockup-report");
  const index = findPath(input.artifacts, "design-refs");
  const findings = [
    ...(report === undefined
      ? [{ message: "pass the report with --artifact, type mockup-report" }]
      : await findReportFaults(report)),
    ...(index === undefined
      ? [{ message: "pass the index with --artifact, type design-refs" }]
      : await findIndexFaults(index)),
  ];
  return { pass: findings.length === 0, findings };
};

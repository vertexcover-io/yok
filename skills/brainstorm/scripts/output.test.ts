import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArtifactRef, JsonValue } from "@yok/sdk";
import { checkApprovedPage, schemas } from "./output.ts";

const schema = schemas["brainstorm.output.v1"];
const task = "Let a customer save a card at checkout and pay with it later.";

describe("brainstorm.output.v1", () => {
  test.each([true, false])("a task with qa %p parses", (qa) => {
    expect(schema.safeParse({ task, qa }).success).toBe(true);
  });

  test("an empty task is rejected on task", () => {
    const result = schema.safeParse({ task: "", qa: true });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([["task"]]);
  });

  test.each(["Yes", "true", 1, null])("qa %p, which is not a boolean, is rejected on qa", (qa) => {
    const result = schema.safeParse({ task, qa });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([["qa"]]);
  });

  test.each(["task", "qa"])("a reply without %s is rejected on it", (key) => {
    const { [key]: _, ...rest } = { task, qa: true };

    expect(schema.safeParse(rest).error?.issues.map((issue) => issue.path)).toEqual([[key]]);
  });

  test("a key the schema does not name is rejected", () => {
    const result = schema.safeParse({ task, qa: true, status: "approved" });

    expect(result.error?.issues.map((issue) => issue.code)).toEqual(["unrecognized_keys"]);
  });
});

const dir = mkdtempSync(join(tmpdir(), "brainstorm-"));

const pageHolding = (name: string, status: string, qaLine: string): ArtifactRef => {
  const path = join(dir, name);
  const page = `---\nstatus: ${status}\nroute: full\n---\n\n# Saved cards\n\n## QA\n\n${qaLine}\n\n## Done when\n\n- Yes: not the QA line\n`;
  writeFileSync(path, page);
  return { type: "design", name: "design", path };
};

const check = (artifacts: ArtifactRef[], output: JsonValue) =>
  checkApprovedPage({
    run: "r",
    nodeRunId: "nr-1",
    output,
    artifacts,
    args: null,
    nodeInput: null,
  });

const messagesOf = async (artifacts: ArtifactRef[], output: JsonValue) =>
  (await check(artifacts, output)).findings.map((finding) => finding.message);

describe("checkApprovedPage", () => {
  test.each([
    ["Yes: checkout shows a new saved-card row", true],
    ["No: only the retry timer changes, which no user sees", false],
    ["**Yes**: checkout shows a new saved-card row", true],
  ])("an approved page whose QA line is %p passes with qa %p", async (qaLine, qa) => {
    const page = pageHolding("ok.md", "approved", qaLine);

    expect(await check([page], { task, qa })).toEqual({ pass: true, findings: [] });
  });

  test("a status with a comment after it is still read", async () => {
    const page = pageHolding("comment.md", "approved   # the user confirmed", "Yes: a new row");

    expect((await check([page], { task, qa: true })).pass).toBe(true);
  });

  test("a page still in draft is refused, naming the status", async () => {
    const page = pageHolding("draft.md", "draft", "Yes: a new row");

    expect(await messagesOf([page], { task, qa: true })).toEqual([
      "design.md says status: draft; set status: approved once the user approved",
    ]);
  });

  test.each([
    ["Yes: a new row", false],
    ["No: nothing a user sees", true],
  ])("a QA line %p with qa %p is refused, naming both", async (qaLine, qa) => {
    const page = pageHolding("clash.md", "approved", qaLine);

    expect(await messagesOf([page], { task, qa })).toEqual([
      `the reply says qa: ${qa}, but the page's QA line says ${qa ? "No" : "Yes"}`,
    ]);
  });

  test("a QA block that starts with neither Yes nor No is refused", async () => {
    const page = pageHolding("vague.md", "approved", "Probably, since the screen changes");

    expect(await messagesOf([page], { task, qa: true })).toEqual([
      "design.md has no ## QA block whose first line starts with Yes or No",
    ]);
  });

  test("a draft page with a clashing QA line reports both", async () => {
    const page = pageHolding("both.md", "draft", "No: nothing a user sees");

    expect((await check([page], { task, qa: true })).findings).toHaveLength(2);
  });

  test("a done without the design artifact is refused", async () => {
    expect(await messagesOf([], { task, qa: true })).toEqual([
      "pass the approved page with --artifact, type design",
    ]);
  });

  test("a design artifact whose file is missing is refused, naming the path", async () => {
    const path = join(dir, "missing.md");
    const result = await check([{ type: "design", name: "design", path }], { task, qa: true });

    expect(result.findings).toEqual([{ message: "the design artifact cannot be read", path }]);
  });

  test("an approved spec that still has an Open questions section is refused", async () => {
    const path = join(dir, "open.md");
    writeFileSync(
      path,
      "---\nstatus: approved\n---\n\n# Saved cards\n\n## Open questions\n\n- Q1: one card or many?\n\n## QA\n\nYes: a new row\n",
    );

    expect(
      await messagesOf([{ type: "design", name: "design", path }], { task, qa: true }),
    ).toEqual([
      "design.md still has an Open questions section; close each question before finishing",
    ]);
  });

  const specWithMockup = (name: string): ArtifactRef => {
    const folder = join(dir, name);
    mkdirSync(join(folder, "design"), { recursive: true });
    writeFileSync(join(folder, "design", "mockup.html"), "<!doctype html>");
    const path = join(folder, "design.md");
    writeFileSync(path, "---\nstatus: approved\n---\n\n# Saved cards\n\n## QA\n\nYes: a new row\n");
    return { type: "design", name: "design", path };
  };

  test("a spec with a mockup beside it and no index passed is refused", async () => {
    expect(await messagesOf([specWithMockup("no-refs")], { task, qa: true })).toEqual([
      "a mockup was made; pass its index with --artifact, type design-refs",
    ]);
  });

  test("a spec with a mockup beside it passes once the index is passed too", async () => {
    const spec = specWithMockup("with-refs");
    const path = join(dir, "with-refs", "design", "INDEX.md");
    const index: ArtifactRef = { type: "design-refs", name: "design-refs", path };

    expect((await check([spec, index], { task, qa: true })).pass).toBe(true);
  });
});

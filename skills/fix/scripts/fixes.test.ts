import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ArtifactRef, type JsonValue, yokHome } from "@yok/sdk";
import { appendRunEvent, createState, withStorage } from "@yok/sdk/internal";
import { checkFixResults } from "./fixes.ts";

const dir = mkdtempSync(join(tmpdir(), "fixes-"));

const fileHolding = (name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const check = (artifacts: ArtifactRef[], nodeInput: JsonValue = null, cwd = dir) =>
  checkFixResults(
    { run: "r", nodeRunId: "nr-1", output: null, artifacts, args: null, nodeInput },
    { cwd },
  );

// A checkout whose run r is in its fix step nr-1, where a question was asked and answered.
const checkoutAsked = async (answer: Readonly<{ autoAfterMinutes?: number }>): Promise<string> => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "fixes-run-")));
  const runDir = join(cwd, ".yok", "r");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "workflow.yaml"), "name: quick\nnodes: []\n");
  const id = `r-${randomUUID().slice(0, 8)}`;
  const first = await createState({ runId: id, runDir, version: "1.0.0", eventHandlers: {} });
  // The checkout is no git repo, so the state is given the commit createState could not read.
  const git = { branch: "main", startSha: "0000000", baseBranch: "main" };
  const repositories = { app: { path: cwd, git } };
  const state = { ...first, workspace: { ...first.workspace, repositories } };
  await withStorage(yokHome(), async (storage) => {
    const project = { path: cwd, addedBy: { channel: "cli" }, addedAt: state.startedAt };
    const added = await storage.projects.add(id, project);
    if (!added.ok) throw new Error(added.error);
    await storage.runs.addRun({
      id,
      project: id,
      workflow: "quick",
      workflowPath: join(cwd, "quick.yaml"),
      inputs: {},
      sessions: [],
      name: null,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: state.startedAt,
    });
    const named = await storage.runs.initRun(id, "r", state);
    if (!named.ok) throw new Error(named.error);
    const answers = [{ question: "Do refunds count?", answer: "Yes" }];
    const events = [
      {
        type: "workflow.node.started",
        source: "orchestrate",
        nodeId: "fix",
        nodeRunId: "nr-1",
        payload: { nodeType: "agent" },
      },
      {
        type: "agent.question.answered",
        source: "hooks",
        payload: { agent: "claude", sessionId: "s-1", answers, ...answer },
      },
    ];
    for (const event of events) {
      const stored = await appendRunEvent(storage, { id, cwd, name: "r" }, event);
      if (!stored.ok) throw new Error(stored.error);
    }
  });
  return cwd;
};

const resultIn = (name: string, items: readonly object[]) =>
  check([fixResult("review-2", fileHolding(name, JSON.stringify(items)))]);

// Round 2's fix node handed `fixes`, with its result file at the path done resolves.
const roundResult = (
  fixes: JsonValue[],
  items: readonly object[],
  source = "review",
  more: Readonly<Record<string, string>> = {},
  cwd?: string,
) => {
  const fixesDir = join(dir, "artifacts", "fixes");
  mkdirSync(fixesDir, { recursive: true });
  const path = join(fixesDir, `${source}-2.json`);
  writeFileSync(path, JSON.stringify(items));
  return check([fixResult(`${source}-2`, path)], { fixes, source, round: 2, ...more }, cwd);
};

const fixResult = (name: string, path: string): ArtifactRef => ({ type: "fix-result", name, path });

// A qa-2 fix node whose run has a design check naming the bug D1 on design/home.png, and one folder
// per review pass: what frame-shots printed, and the reviewer's answers to the frame's checks.
type Pass = Readonly<{ shots?: object; verdicts?: object }>;
const lookRound = (items: readonly object[], passes: readonly Pass[]) => {
  const artifacts = join(mkdtempSync(join(tmpdir(), "fixes-look-")), "artifacts");
  const designDir = join(artifacts, "verification", "design");
  mkdirSync(designDir, { recursive: true });
  mkdirSync(join(artifacts, "fixes"));
  const bug = { id: "D1", frames: ["design/home.png"] };
  writeFileSync(join(designDir, "design-check.json"), JSON.stringify({ round: 1, bugs: [bug] }));
  passes.forEach(({ shots, verdicts }, index) => {
    const passDir = join(artifacts, "fixes", "qa-2", `pass-${index + 1}`);
    mkdirSync(passDir, { recursive: true });
    if (shots) writeFileSync(join(passDir, "shots-1.json"), JSON.stringify(shots));
    if (verdicts) writeFileSync(join(passDir, "home.verdicts.json"), JSON.stringify(verdicts));
  });
  const path = join(artifacts, "fixes", "qa-2.json");
  writeFileSync(path, JSON.stringify(items));
  return check([fixResult("qa-2", path)], { fixes: "bugs.json", source: "qa", round: 2 });
};

const shotOn = (...devices: string[]) => ({
  status: "SHOT",
  shots: devices.map((device) => ({ frame: "design/home.png", device })),
  left: [],
  failed: [],
});
const notShot = {
  status: "SHOT",
  shots: [],
  left: [{ frame: "design/home.png", device: "iPhone SE", why: "no e2e test saves home.png" }],
  failed: [],
};
const answered = (answers: Readonly<Record<string, string>>) => ({
  checks: [
    {
      id: "D1",
      devices: Object.entries(answers).map(([device, answer]) => ({ device, answer, saw: "s" })),
    },
  ],
});
const lookClosed = { id: "D1", status: "closed", commit: "abc1234" };
const holdsOnBoth = answered({ "iPhone SE": "holds", "iPad Air": "holds" });

const closed = { id: "a", status: "closed", commit: "abc1234" };
const left = { id: "b", status: "left", reason: "grew past small", decision: "leave it" };

describe("checkFixResults", () => {
  test("SC3: closed, left-with-decision and closed items pass", async () => {
    const third = { id: "c", status: "closed", commit: "def5678" };

    expect(await resultIn("ok.json", [closed, left, third])).toEqual({ pass: true, findings: [] });
  });

  test("SC3: a node without source and round that names no fix-result artifact passes", async () => {
    expect(
      await check([{ type: "plan", name: "plan", path: join(dir, "plan.md") }], { fixes: [] }),
    ).toEqual({
      pass: true,
      findings: [],
    });
  });

  test.each([
    ["names no fix-result artifact", [], []],
    [
      "passes only fixes/review-1.json",
      [fixResult("review-1", fileHolding("review-1.json", "[]"))],
      [],
    ],
    ["is handed fixes as a file path and names no fix-result artifact", [], "fixes-list.json"],
  ])(
    "a node with source review and round 2 that %s fails on fixes/review-2.json",
    async (_, artifacts, fixes) => {
      const result = await check(artifacts, { fixes, source: "review", round: 2 });

      expect(result.pass).toBe(false);
      expect(result.findings.map((finding) => finding.message)).toEqual([
        "this round's fix-result artifact is artifacts/fixes/review-2.json: write it and pass it with --artifact",
      ]);
    },
  );

  test.each([
    ["a left item with no reason", [closed, { id: "b", status: "left" }], /^1\.reason: /],
    ["a closed item with no commit", [{ id: "a", status: "closed" }], /^0\.commit: /],
    ["a left item with an extra key", [{ ...left, fix: "x" }], /^0: /],
    ["status skipped", [{ id: "a", status: "skipped" }], /^0\.status: /],
    ["two items with one id", [closed, { ...closed, commit: "fff0000" }], /each id appears once/],
  ])("SC3: %s fails with one finding", async (_label, items, message) => {
    const result = await resultIn("bad.json", items);

    expect(result.pass).toBe(false);
    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringMatching(message),
    ]);
  });

  test("a round file holding one entry per requested item, in order, passes", async () => {
    const asked = { id: "b", summary: "s", trigger: "t", hint: "h", askUser: true };

    expect(await roundResult([{ id: "a" }, asked], [closed, left])).toEqual({
      pass: true,
      findings: [],
    });
  });

  test("SC9029: the items pr-fix's review and qa loops hand over pass with the result file they had before", async () => {
    const asked = { id: "b", summary: "s", trigger: "t", hint: "h", askUser: true };

    for (const source of ["review", "qa"]) {
      expect(await roundResult([{ id: "a" }, asked], [closed, left], source)).toEqual({
        pass: true,
        findings: [],
      });
    }
  });

  const stuck = { id: "check CI / test", askUser: true };
  const leftAs = (reason: string) => ({ id: stuck.id, status: "left", reason });

  test("SC9032: a pull request round with no result file is refused", async () => {
    const result = await check([], { fixes: [], source: "pr", round: 2 });
    expect(result.findings.map((finding) => finding.message)).toEqual([
      "this round's fix-result artifact is artifacts/fixes/pr-2.json: write it and pass it with --artifact",
    ]);
  });

  test.each([
    ["with nothing to fix and [] as its file", [], []],
    ["whose stuck check is left with nobody to ask", [stuck], [leftAs("nobody to ask")]],
  ])(
    "SC9032: a round that may leave a question unanswered, %s, passes whatever its source",
    async (_name, fixes, items) => {
      for (const source of ["pr", "nightly"]) {
        const result = await roundResult(fixes, items, source, { unanswered: "leave" });
        expect(result).toEqual({ pass: true, findings: [] });
      }
    },
  );

  test.each([
    ["left for another reason", leftAs("nobody answered"), { unanswered: "leave" }],
    ["left with nobody to ask where the workflow does not allow it", leftAs("nobody to ask"), {}],
  ])("SC9032: an item to ask about, %s, still needs a decision", async (_name, item, more) => {
    const result = await roundResult([stuck], [item], "pr", more);
    expect(result.findings.map((finding) => finding.message)).toEqual([
      "check CI / test has askUser: ask the user and record the answer as its decision, or its assumption when nobody answered in time",
    ]);
  });

  test.each([
    ["is empty", []],
    ["omits b", [closed]],
    ["swaps the order", [left, closed]],
    ["invents id c", [closed, { ...left, id: "c" }]],
  ])("a round file for requested a, b that %s fails naming both lists", async (_, items) => {
    const result = await roundResult([{ id: "a" }, { id: "b" }], items);
    const got = items.map((item) => item.id).join(", ") || "none";

    expect(result.findings.map((finding) => finding.message)).toEqual([
      `expected one entry per requested item, in order: a, b; got ${got}`,
    ]);
  });

  test.each([
    ["closed", { ...closed, assumption: "the total counts refunds" }],
    [
      "left",
      {
        id: "a",
        status: "left",
        reason: "No one answered in 30 minutes, and the change drops a column",
        assumption: "the column stays",
      },
    ],
  ])(
    "an askUser item %s on an assumption passes when nobody answered in time, and outside a run, but not when a person answered",
    async (_, item) => {
      const requested = [{ id: "a", askUser: true }];
      const nobody = await checkoutAsked({ autoAfterMinutes: 30 });
      const person = await checkoutAsked({});

      expect((await roundResult(requested, [item], "review", {}, nobody)).findings).toEqual([]);
      expect((await roundResult(requested, [item])).findings).toEqual([]);
      expect((await roundResult(requested, [item], "review", {}, person)).findings).toMatchObject([
        {
          message:
            "a has askUser: ask the user and record the answer as its decision, or its assumption when nobody answered in time",
        },
      ]);
    },
  );

  test("an askUser item recorded with no decision fails naming it", async () => {
    const leftUnasked = { id: "b", status: "left", reason: "intended" };
    const result = await roundResult(
      [{ id: "a" }, { id: "b", askUser: true }],
      [closed, leftUnasked],
    );

    expect(result.findings.map((finding) => finding.message)).toEqual([
      "b has askUser: ask the user and record the answer as its decision, or its assumption when nobody answered in time",
    ]);
  });

  test("a round file in the wrong order with an unasked askUser item names both in one check", async () => {
    const leftUnasked = { id: "b", status: "left", reason: "intended" };
    const result = await roundResult(
      [{ id: "a" }, { id: "b", askUser: true }],
      [leftUnasked, closed],
    );

    expect(result.findings.map((finding) => finding.message)).toEqual([
      "expected one entry per requested item, in order: a, b; got b, a",
      "b has askUser: ask the user and record the answer as its decision, or its assumption when nobody answered in time",
    ]);
  });

  test.each([
    ["a missing file", join(dir, "absent.json"), /cannot read file/],
    ["a directory", dir, /cannot read file/],
    ["a file holding {", fileHolding("broken.json", "{"), /invalid JSON|JSON/],
  ])("SC3: %s fails with one finding naming the path, without throwing", async (_l, path, msg) => {
    const result = await check([fixResult("qa-2", path)]);

    expect(result.findings).toEqual([{ message: expect.stringMatching(msg), path }]);
  });

  test("a closed look item whose check holds on every device its frame was shot on passes", async () => {
    const pass = { shots: shotOn("iPhone SE", "iPad Air"), verdicts: holdsOnBoth };

    expect(await lookRound([lookClosed], [pass])).toEqual({ pass: true, findings: [] });
  });

  test.each([
    ["does_not_hold", "iPhone SE: does_not_hold"],
    ["cannot_tell", "iPhone SE: cannot_tell"],
  ])("a closed look item whose check is %s on one device fails naming it", async (answer, seen) => {
    const verdicts = answered({ "iPhone SE": answer, "iPad Air": "holds" });
    const result = await lookRound(
      [lookClosed],
      [{ shots: shotOn("iPhone SE", "iPad Air"), verdicts }],
    );

    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining(
        `D1 is closed, but its check does not hold on design/home.png (${seen})`,
      ),
    ]);
  });

  test("a closed look item answered without a device its frame was shot on fails naming it", async () => {
    const pass = {
      shots: shotOn("iPhone SE", "iPad Air"),
      verdicts: answered({ "iPad Air": "holds" }),
    };
    const result = await lookRound([lookClosed], [pass]);

    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining("(iPhone SE: no answer)"),
    ]);
  });

  test("a closed look item whose frame was shot and never reviewed fails", async () => {
    const result = await lookRound([lookClosed], [{ shots: shotOn("iPhone SE") }]);

    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining(
        "D1 is closed, but no reviewer answered its check on design/home.png",
      ),
    ]);
  });

  test("a closed look item in a round that shot nothing fails", async () => {
    const result = await lookRound([lookClosed], []);

    expect(result.findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining("D1 is closed, but design/home.png was never shot"),
    ]);
  });

  test("the last pass that shot the frame decides: a check that holds after rework passes", async () => {
    const first = {
      shots: shotOn("iPhone SE"),
      verdicts: answered({ "iPhone SE": "does_not_hold" }),
    };
    const second = { shots: shotOn("iPhone SE"), verdicts: answered({ "iPhone SE": "holds" }) };

    expect(await lookRound([lookClosed], [first, second])).toEqual({ pass: true, findings: [] });
  });

  test("a frame shot again in the second pass is not closed on the first pass's answer", async () => {
    const first = { shots: shotOn("iPhone SE"), verdicts: answered({ "iPhone SE": "holds" }) };
    const result = await lookRound([lookClosed], [first, { shots: shotOn("iPhone SE") }]);

    expect(result.pass).toBe(false);
  });

  test.each([
    ["could not be shot on any device", notShot],
    ["is in an environment with no e2eShots step", { status: "SKIPPED", reason: "no e2eShots" }],
  ])("a closed look item whose frame %s passes with no review", async (_, shots) => {
    expect(await lookRound([lookClosed], [{ shots }])).toEqual({ pass: true, findings: [] });
  });

  test("a left look item and a closed item the design check does not name need no review", async () => {
    const items = [{ id: "D1", status: "left", reason: "the title is still cut off" }, closed];

    expect(await lookRound(items, [])).toEqual({ pass: true, findings: [] });
  });
});

test("a check that failed in the pass that last shot the frame still counts when a later pass could not shoot it", async () => {
  const failed = {
    shots: shotOn("iPhone SE"),
    verdicts: answered({ "iPhone SE": "does_not_hold" }),
  };
  const result = await lookRound([lookClosed], [failed, { shots: notShot }]);

  expect(result.pass).toBe(false);
  expect(result.findings[0]?.message).toContain("iPhone SE: does_not_hold");
});

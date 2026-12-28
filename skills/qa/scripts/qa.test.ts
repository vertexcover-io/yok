import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { VerifierInput } from "@yok/sdk";
import {
  checkBugFiles,
  checkDesignCoverage,
  checkReportShape,
  DesignCheckSchema,
  findCitationFaults,
  planFrames,
  QaOutputSchema,
  ReviewSchema,
} from "./qa.ts";
import { parseReportData } from "./report-media.ts";

const bug = {
  id: "03",
  summary: "the total skips refunds",
  trigger: "check out with a refund",
  hint: "subtract refunds",
};
const report = "verification/proof-report.html";
const gap = { scenario: "07", req: "R5", mechanism: "runs in a nightly job" };

describe("QaOutputSchema", () => {
  test("SC1: a PASS verdict with no reason parses", () => {
    const result = QaOutputSchema.safeParse({ status: "PASS", report, gaps: [], bugs: [] });

    expect(result.success).toBe(true);
  });

  test.each([
    { status: "PARTIAL", report, gaps: [gap], bugs: [] },
    { status: "FAIL", report: null, gaps: [], bugs: [{ ...bug, askUser: false }] },
    { status: "BLOCKED", report: null, gaps: [], bugs: [] },
  ])("SC2: a $status verdict fails on reason without one and parses with one", (verdict) => {
    const missing = QaOutputSchema.safeParse(verdict);
    const given = QaOutputSchema.safeParse({
      ...verdict,
      reason: "no-infra: podman is down",
    });

    expect(missing.error?.issues.map((issue) => issue.path)).toEqual([["reason"]]);
    expect(given.success).toBe(true);
  });

  test.each([
    ["SC11: a PASS verdict with no report", "PASS", null, [], ["report"]],
    ["SC11: a PARTIAL verdict with no report", "PARTIAL", null, [gap], ["report"]],
    ["SC12: a FAIL verdict with no bugs", "FAIL", null, [], ["bugs"]],
    ["a PARTIAL verdict with no gaps", "PARTIAL", report, [], ["gaps"]],
  ])("%s is rejected on that field", (_label, status, givenReport, gaps, path) => {
    const result = QaOutputSchema.safeParse({
      status,
      reason: "why",
      report: givenReport,
      gaps,
      bugs: [],
    });

    expect(result.error?.issues.map((issue) => issue.path)).toEqual([path]);
  });

  test("SC4 (review-loop SC2): a FAIL whose bug is a fix request parses unchanged, and one without askUser or in the old scenario/cause/fix shape is rejected", () => {
    const verdict = { status: "FAIL", reason: "one bug", report: null, gaps: [] };
    const parse = (bugs: readonly object[]) => QaOutputSchema.safeParse({ ...verdict, bugs });

    const given = parse([{ ...bug, askUser: false }]);
    const old = { scenario: "03", cause: "skips refunds", fix: "subtract", needsDecision: false };

    expect(given.data?.bugs[0]).toEqual({ ...bug, askUser: false });
    expect(parse([bug]).success).toBe(false);
    expect(parse([old]).success).toBe(false);
  });

  test.each(["PASS", "PARTIAL", "BLOCKED"])(
    "a %s verdict that names a bug is rejected on bugs, since a bug makes the verdict FAIL",
    (status) => {
      const result = QaOutputSchema.safeParse({
        status,
        reason: "why",
        report: status === "BLOCKED" ? null : report,
        gaps: status === "PARTIAL" ? [gap] : [],
        bugs: [{ ...bug, askUser: false }],
      });

      expect(result.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([
        [["bugs"], "only a FAIL names bugs: a bug makes the derived verdict FAIL"],
      ]);
    },
  );

  test("a PARTIAL with two gaps naming R5 is rejected on gaps, and one gap per requirement of a scenario parses", () => {
    const parse = (gaps: readonly object[]) =>
      QaOutputSchema.safeParse({ status: "PARTIAL", reason: "why", report, gaps, bugs: [] });

    const twice = parse([gap, { ...gap, mechanism: "no browser path" }]);
    const perRequirement = parse([gap, { ...gap, req: "EC1" }]);

    expect(twice.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([
      [["gaps"], "each gap req appears once"],
    ]);
    expect(perRequirement.success).toBe(true);
  });

  test("a FAIL with two bugs sharing id 03 is rejected on bugs", () => {
    const result = QaOutputSchema.safeParse({
      status: "FAIL",
      reason: "SC3 failed twice",
      report: null,
      gaps: [],
      bugs: [
        { ...bug, askUser: false },
        { ...bug, summary: "refunds double count", askUser: false },
      ],
    });

    expect(result.error?.issues.map((issue) => [issue.path, issue.message])).toEqual([
      [["bugs"], "each bug id appears once"],
    ]);
  });
});

const PLAN = `# Plan

## Design Frames

Fidelity: approximate — from AGENTS.md, Design fidelity.

| Screen | File | Width | Route |
|---|---|---|---|
| Home | design/a.png | 1440 | Open the home route signed in. |
| Home, menu open | \`design/b.png\` | 390 | The row above, then tap the menu button. |
| Home, permission prompt | design/c.png — not built: the device draws it | 390 | The row above, then tap Enable. |

- design/d.png — not built: the existing welcome layout.
`;

const INDEX = `| Screen | Local file | Width | Source | Source of truth for |
|---|---|---|---|---|
| Home, desktop | \`design/a.png\` | 1440 | mockup | layout |
| Home, mobile | \`design/b.png\` | 390 | mockup | layout |
`;

const SPEC = `meta:
  base_frame: { width: 375, height: 812 }
screens:
  home:
    frames:
      - { file: screens/001-Home.png, node: "1:2", size: [375, 812], shows: the home screen }
    states:
      menu:
        frames:
          - file: screens/002-Home-Menu.png
            node: "1:3"
            size: [375, 900]
            shows: the menu open
`;

describe("the frame list", () => {
  test("planFrames reads each Design Frames row's file and width, with or without backticks, and skips a not-built row", () => {
    expect(planFrames(PLAN)).toEqual([
      { frame: "design/a.png", width: "1440" },
      { frame: "design/b.png", width: "390" },
    ]);
  });

  test("planFrames reads only the Design Frames section, and a plan without one gives no frames", () => {
    const elsewhere =
      "# Plan\n\n## Steps\n\n| Screen | File | Width |\n|---|---|---|\n| X | design/x.png | 390 |\n";

    expect(planFrames(elsewhere)).toEqual([]);
    expect(planFrames(`${elsewhere}\n${PLAN}\n## Next\n\n| Y | design/y.png | 390 |\n`)).toEqual(
      planFrames(PLAN),
    );
  });
});

const PHONE = "iPhone 17 Pro";
const SE = "iPhone SE (3rd generation)";
const TABLET = "iPad Air 13-inch (M3)";

// One frame's review on the given devices, each difference with its severity and the devices it
// shows on.
const reviewOf = (
  devices: readonly string[],
  differences: readonly { severity: string; devices: readonly string[] }[],
  wrongState: readonly string[] = [],
) =>
  JSON.stringify({
    designState: "home",
    devices: devices.map((device) => ({
      device,
      buildState: "home",
      sameState: !wrongState.includes(device),
    })),
    differences: differences.map((difference, i) => ({
      id: `d${i + 1}`,
      ...difference,
      where: "the header",
      design: "a",
      build: "b",
    })),
  });
const review = (...severities: readonly string[]) =>
  reviewOf(
    [PHONE],
    severities.map((severity) => ({ severity, devices: [PHONE] })),
  );

const reviewed = (frame: string, more: Record<string, unknown> = {}) => ({
  frame,
  device: PHONE,
  screen: "Home",
  status: "reviewed",
  build: "design/a.png",
  pair: "design/a/pair.png",
  review: "design/a.review.json",
  ...more,
});
const notReached = (frame: string, device: string = PHONE) => ({
  frame,
  device,
  screen: "Home",
  status: "not reached",
  tried: "tapped the menu button",
  stopped: "the menu did not open: the button is disabled while the list loads",
});
const designBug = {
  id: "D1",
  summary: "the header is smaller than the design",
  trigger: "open the home route",
  hint: "use the title text style",
  frames: ["design/a.png"],
  covers: [{ frame: "design/a.png", device: PHONE, differences: ["d1"] }],
  devices: { seenOn: [PHONE], mustHoldOn: [PHONE] },
  cites: ["design/a.png"],
};
const droppedBug = {
  id: "D1",
  summary: designBug.summary,
  reason: "the header is drawn by the system and the app cannot size it",
  covers: designBug.covers,
};
const failWithBug = { status: "FAIL", bugs: [{ id: "D1" }] };
const designCheck = (frames: readonly unknown[], more: Record<string, unknown> = {}) => ({
  round: 1,
  fidelity: "approximate",
  frames,
  bugs: [],
  polish: [],
  approved: [],
  dropped: [],
  ...more,
});

describe("DesignCheckSchema and ReviewSchema", () => {
  test("a design check with a reviewed frame, a not-reached frame, a bug naming its frames, polish per screen and a quoted approval parses", () => {
    const whole = designCheck(
      [reviewed("design/a.png", { bugs: ["D1"] }), notReached("design/b.png")],
      {
        bugs: [designBug],
        polish: [{ screen: "Home", items: ["The chevron sits 4 pt lower."] }],
        approved: [
          {
            text: "no badge",
            approvedBy: "ticket: drop the badge",
            covers: [{ frame: "design/a.png", device: PHONE, differences: ["d2"] }],
          },
        ],
      },
    );

    expect(DesignCheckSchema.safeParse(whole).success).toBe(true);
  });

  test("a bug's file is the fix request's own field: a path from the repo's root parses in the design check and in the stage's bugs, and an empty, absolute, backslashed or slash-ended one is rejected in both", () => {
    const inCheck = (file: string) =>
      DesignCheckSchema.safeParse(
        designCheck([reviewed("design/a.png")], { bugs: [{ ...designBug, file }] }),
      ).success;
    const inOutput = (file: string) =>
      QaOutputSchema.safeParse({
        status: "FAIL",
        reason: "one bug",
        report: null,
        gaps: [],
        bugs: [{ ...bug, file, askUser: false }],
      }).success;
    const refused = [
      "",
      "/repo/src/Home.swift",
      "src\\Home.swift",
      "src/views/",
      "./src/Home.swift",
    ];

    expect([inCheck("src/views/Home.swift"), inOutput("src/views/Home.swift")]).toEqual([
      true,
      true,
    ]);
    expect(refused.map(inCheck)).toEqual(refused.map(() => false));
    expect(refused.map(inOutput)).toEqual(refused.map(() => false));
    expect(DesignCheckSchema.safeParse(designCheck([], { bugs: [designBug] })).success).toBe(true);
  });

  test("a design check written before dropped bugs existed parses with none, and a dropped bug carries its id, summary, reason and the covers it had", () => {
    const { dropped: _none, ...older } = designCheck([reviewed("design/a.png")]);
    const withDrop = designCheck([reviewed("design/a.png")], { dropped: [droppedBug] });
    const noReason = designCheck([], { dropped: [{ ...droppedBug, reason: "" }] });
    const noCovers = designCheck([], { dropped: [{ ...droppedBug, covers: [] }] });

    expect(DesignCheckSchema.parse(older).dropped).toEqual([]);
    expect(DesignCheckSchema.parse(withDrop).dropped).toEqual([droppedBug]);
    expect(DesignCheckSchema.safeParse(noReason).success).toBe(false);
    expect(DesignCheckSchema.safeParse(noCovers).success).toBe(true);
  });

  test("a bug that is also listed as dropped is rejected: it is one or the other", () => {
    const both = designCheck([reviewed("design/a.png")], {
      bugs: [designBug],
      dropped: [droppedBug],
    });

    expect(DesignCheckSchema.safeParse(both).success).toBe(false);
  });

  test.each([
    ["a not-reached frame with no tried", { ...notReached("design/b.png"), tried: "" }],
    ["a not-reached frame with no stopped", { ...notReached("design/b.png"), stopped: undefined }],
    ["a reviewed frame with no review file", { ...reviewed("design/a.png"), review: undefined }],
    ["a frame with a grade of its own", { ...reviewed("design/a.png"), grade: "defect" }],
  ])("%s is rejected", (_name, frame) => {
    expect(DesignCheckSchema.safeParse(designCheck([frame])).success).toBe(false);
  });

  test("a bug naming no frame, or two bugs sharing an id, is rejected", () => {
    const noFrames = designCheck([reviewed("design/a.png")], {
      bugs: [{ ...designBug, frames: [] }],
    });
    const twice = designCheck([reviewed("design/a.png")], { bugs: [designBug, designBug] });

    expect(DesignCheckSchema.safeParse(noFrames).success).toBe(false);
    expect(DesignCheckSchema.safeParse(twice).success).toBe(false);
  });

  test("a bug with no devices note is rejected, so its must-hold-on check cannot be skipped", () => {
    const { devices: _left, ...noDevices } = designBug;

    expect(
      DesignCheckSchema.safeParse(designCheck([reviewed("design/a.png")], { bugs: [noDevices] }))
        .success,
    ).toBe(false);
  });

  test("a frame listed twice, or a bug covering a frame it does not name, is rejected", () => {
    const twice = designCheck([reviewed("design/a.png"), notReached("design/a.png")]);
    const elsewhere = designCheck([reviewed("design/a.png")], {
      bugs: [
        { ...designBug, covers: [{ frame: "design/b.png", device: PHONE, differences: ["d1"] }] },
      ],
    });

    expect(DesignCheckSchema.safeParse(twice).success).toBe(false);
    expect(DesignCheckSchema.safeParse(elsewhere).success).toBe(false);
  });

  test("one frame on several devices is one entry per device, and a frame missing its device is rejected", () => {
    const threeDevices = designCheck(
      [PHONE, SE, TABLET].map((device) => reviewed("design/a.png", { device })),
    );
    const noDevice = designCheck([{ ...reviewed("design/a.png"), device: undefined }]);

    expect(DesignCheckSchema.safeParse(threeDevices).success).toBe(true);
    expect(DesignCheckSchema.safeParse(noDevice).success).toBe(false);
  });

  test("an approval that answers for no review difference is rejected, and a bug is not: a failed check can keep one open with none", () => {
    const bugCoversNothing = designCheck([reviewed("design/a.png")], {
      bugs: [{ ...designBug, covers: [] }],
    });
    const approvalCoversNothing = designCheck([reviewed("design/a.png")], {
      approved: [{ text: "no badge", approvedBy: "ticket: drop the badge", covers: [] }],
    });

    expect(DesignCheckSchema.safeParse(bugCoversNothing).success).toBe(true);
    expect(DesignCheckSchema.safeParse(approvalCoversNothing).success).toBe(false);
  });

  test("a review that gives two differences one id is rejected, since a bug covers them by id", () => {
    const difference = { id: "d1", severity: "defect", devices: [PHONE] };

    expect(
      ReviewSchema.safeParse({
        devices: [{ device: PHONE, sameState: true }],
        differences: [difference, difference],
      }).success,
    ).toBe(false);
  });

  test("a review carries each device's sameState and a severity per difference, and nothing a reviewer did not write", () => {
    expect(ReviewSchema.safeParse(JSON.parse(review("defect", "polish", "not-app"))).success).toBe(
      true,
    );
    expect(ReviewSchema.safeParse(JSON.parse(review("minor"))).success).toBe(false);
    expect(ReviewSchema.safeParse({ differences: [] }).success).toBe(false);
  });

  test("a review of one frame on three devices names each difference's devices, and a difference on a device it was not given is rejected", () => {
    const onSE = reviewOf([PHONE, SE, TABLET], [{ severity: "defect", devices: [SE] }]);
    const noDevices = reviewOf([PHONE, SE], [{ severity: "defect", devices: [] }]);
    const elsewhere = reviewOf([PHONE], [{ severity: "defect", devices: [SE] }]);

    expect(ReviewSchema.safeParse(JSON.parse(onSE)).success).toBe(true);
    expect(ReviewSchema.safeParse(JSON.parse(noDevices)).success).toBe(false);
    expect(ReviewSchema.safeParse(JSON.parse(elsewhere)).success).toBe(false);
  });
});

// An artifacts/ folder holding plan.md, verification/proof-report.html when given, and the design
// check's files: verification/design/design-check.json, a review file and design/INDEX.md or spec.yaml.
const artifactsWith = (files: {
  report?: string;
  plan?: string;
  index?: string;
  spec?: string;
  specYaml?: string;
  check?: unknown;
  review?: string;
  // more review files, by their path under verification/
  reviews?: Readonly<Record<string, string>>;
}): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "qa-")), "artifacts");
  mkdirSync(join(dir, "verification", "design"), { recursive: true });
  mkdirSync(join(dir, "design"), { recursive: true });
  if (files.plan !== undefined) writeFileSync(join(dir, "plan.md"), files.plan);
  if (files.report !== undefined)
    writeFileSync(join(dir, "verification", "proof-report.html"), files.report);
  if (files.check !== undefined)
    writeFileSync(
      join(dir, "verification", "design", "design-check.json"),
      JSON.stringify(files.check),
    );
  writeFileSync(join(dir, "verification", "design", "a.review.json"), files.review ?? review());
  writeFileSync(join(dir, "verification", "design", "b.review.json"), review());
  for (const [path, body] of Object.entries(files.reviews ?? {})) {
    mkdirSync(dirname(join(dir, "verification", path)), { recursive: true });
    writeFileSync(join(dir, "verification", path), body);
  }
  if (files.index !== undefined) writeFileSync(join(dir, "design", "INDEX.md"), files.index);
  if (files.spec !== undefined) writeFileSync(join(dir, "design", "spec.md"), files.spec);
  if (files.specYaml !== undefined) writeFileSync(join(dir, "design", "spec.yaml"), files.specYaml);
  return dir;
};

const reportPath = (dir: string): string => join(dir, "verification", "proof-report.html");
const checkPath = (dir: string): string => join(dir, "verification", "design", "design-check.json");

const islandOf = (data: unknown): string =>
  `<html><body><script type="application/json" id="report-data">${JSON.stringify(data)}</script></body></html>`;

const verify = (
  artifacts: { type: string; name: string; path: string }[],
  output: VerifierInput["output"] = { status: "PASS" },
) =>
  checkDesignCoverage({
    run: "r",
    nodeRunId: "nr-1",
    output,
    artifacts,
    args: null,
    nodeInput: null,
  });

// The round's artifacts: the design check always, the report when the folder has one.
const verifyRound = (dir: string, output: VerifierInput["output"] = { status: "PASS" }) => {
  const hasReport = (() => {
    try {
      readFileSync(reportPath(dir));
      return true;
    } catch {
      return false;
    }
  })();
  return verify(
    [
      { type: "design-check", name: "design-check", path: checkPath(dir) },
      ...(hasReport ? [{ type: "proof-report", name: "proof-report", path: reportPath(dir) }] : []),
    ],
    output,
  );
};

const messagesOf = async (result: Promise<{ findings: { message: string }[] }>): Promise<string> =>
  (await result).findings.map(({ message }) => message).join(" ");

const bothReviewed = [
  reviewed("design/a.png"),
  reviewed("design/b.png", {
    build: "design/b.png",
    pair: "design/b/pair.png",
    review: "design/b.review.json",
  }),
];
const COVERAGE = [{ req: "R1", scenario: "01", verdict: "SUCCESS" }];

describe("checkDesignCoverage", () => {
  test("a round whose design check reviews every frame the plan builds passes, with or without a report", async () => {
    const check = designCheck(bothReviewed);
    const deferred = artifactsWith({ plan: PLAN, check });
    const reported = artifactsWith({
      plan: PLAN,
      check,
      report: islandOf({ coverage: COVERAGE, design: check }),
    });

    expect(await verifyRound(deferred, { status: "FAIL" })).toEqual({ pass: true, findings: [] });
    expect(await verifyRound(reported)).toEqual({ pass: true, findings: [] });
  });

  test.each(["PASS", "PARTIAL", "FAIL"])(
    "a %s round with a frame the plan builds and no entry for it fails, naming the frame, so no frame is skipped on any verdict",
    async (status) => {
      const dir = artifactsWith({ plan: PLAN, check: designCheck([reviewed("design/a.png")]) });

      const result = await verifyRound(dir, { status, gaps: [] });

      expect(result.pass).toBe(false);
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]?.message).toContain("design/b.png");
      expect(result.findings[0]?.path).toBe(checkPath(dir));
    },
  );

  test("a round with frames and no design-check artifact fails naming the file to write, and a BLOCKED round passes untouched", async () => {
    const dir = artifactsWith({ plan: PLAN, report: islandOf({ coverage: COVERAGE }) });
    const artifacts = [{ type: "proof-report", name: "proof-report", path: reportPath(dir) }];

    const result = await verify(artifacts, { status: "FAIL" });

    expect(result.pass).toBe(false);
    expect(result.findings.map(({ message }) => message).join(" ")).toContain("design-check.json");
    expect(await verify(artifacts, { status: "BLOCKED" })).toEqual({ pass: true, findings: [] });
  });

  test("with no artifact at all, the run's own artifacts folder is read: frames there without a design check fail, and a run with no frames passes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "qa-cwd-"));
    const artifacts = join(cwd, ".yok", "r", "artifacts");
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "plan.md"), PLAN);

    const result = await checkDesignCoverage(
      {
        run: "r",
        nodeRunId: "nr-1",
        output: { status: "FAIL" },
        artifacts: [],
        args: null,
        nodeInput: null,
      },
      { cwd },
    );

    expect(result.pass).toBe(false);
    expect(result.findings.map(({ message }) => message).join(" ")).toContain("design-check.json");
    writeFileSync(join(artifacts, "plan.md"), "# Plan\n\nNo frames.\n");
    expect(
      await checkDesignCoverage(
        {
          run: "r",
          nodeRunId: "nr-1",
          output: { status: "FAIL" },
          artifacts: [],
          args: null,
          nodeInput: null,
        },
        { cwd },
      ),
    ).toEqual({ pass: true, findings: [] });
  });

  test("a not-reached frame names the step tried and what stopped it; a PASS is rejected, and a PARTIAL or a FAIL needs a gap whose req is the frame", async () => {
    const check = designCheck([reviewed("design/a.png"), notReached("design/b.png")]);
    const dir = artifactsWith({ plan: PLAN, check });
    const withGap = {
      status: "PARTIAL",
      gaps: [{ scenario: "design", req: "design/b.png", mechanism: "x" }],
    };
    const otherGap = {
      status: "PARTIAL",
      gaps: [{ scenario: "03", req: "R9", mechanism: "no sandbox" }],
    };

    expect(await messagesOf(verifyRound(dir, { status: "FAIL" }))).toContain("design/b.png");
    expect(await verifyRound(dir, { ...withGap, status: "FAIL" })).toEqual({
      pass: true,
      findings: [],
    });
    expect(await messagesOf(verifyRound(dir, { status: "PASS" }))).toContain("PARTIAL");
    expect(await verifyRound(dir, withGap)).toEqual({ pass: true, findings: [] });
    expect(await messagesOf(verifyRound(dir, otherGap))).toContain("design/b.png");
  });

  test("a design check with keys its shape does not know names each one and, in the same pass, what the coverage finds in those entries", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck([reviewed("design/a.png", { note: "retaken" }), bothReviewed[1]], {
        bugs: [{ ...designBug, notes: ["seen twice"] }],
      }),
      review: reviewOf([PHONE], [{ severity: "defect", devices: [PHONE] }], [PHONE]),
    });

    const result = await verifyRound(dir, failWithBug);

    expect(result.pass).toBe(false);
    expect(result.findings.map(({ message }) => message)).toEqual([
      expect.stringContaining("design-check.json is out of shape: frames[0]: Unrecognized key"),
      expect.stringContaining("design-check.json is out of shape: bugs[0]: Unrecognized key"),
      expect.stringContaining("design/a.png on iPhone 17 Pro was reviewed in another state"),
    ]);
    expect(result.findings.map(({ path }) => path)).toEqual([
      checkPath(dir),
      checkPath(dir),
      checkPath(dir),
    ]);
  });

  test("an entry missing a field is named, the entries that parse are still checked, and nothing is found in what the bad entry would have said", async () => {
    const { hint: _none, ...noHint } = designBug;
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(
        [
          { frame: "design/a.png", device: PHONE, status: "reviewed", bugs: ["D1"] },
          bothReviewed[1],
        ],
        { bugs: [noHint] },
      ),
      review: review("defect"),
      reviews: { "design/b.review.json": review("defect") },
    });

    const messages = (await verifyRound(dir, failWithBug)).findings.map(({ message }) => message);
    const shape = messages.filter((message) =>
      message.startsWith("design-check.json is out of shape"),
    );
    const coverage = messages.filter((message) => !shape.includes(message));

    expect(shape.join(" ")).toContain("frames[0].review");
    expect(shape.join(" ")).toContain("bugs[0].hint");
    expect(coverage).toEqual([
      expect.stringContaining("design/b.png on iPhone 17 Pro: the review lists the defect(s) d1"),
    ]);
  });

  test("an out-of-shape bug is still a bug: a PASS carrying one is told the round is a FAIL in the same pass", async () => {
    const { hint: _none, ...noHint } = designBug;
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [noHint] }),
      review: review("defect"),
    });

    expect(await messagesOf(verifyRound(dir, { status: "PASS" }))).toContain(
      "names 1 bug(s), which makes the round FAIL",
    );
  });

  test("a bad entry that names no frame, or covers that cannot be read, leave their findings out: no frame is called missing and no defect uncovered", async () => {
    const noFrame = artifactsWith({
      plan: PLAN,
      check: designCheck([{ device: PHONE, status: "reviewed" }]),
    });
    const noCovers = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [{ ...designBug, covers: "d1" }] }),
      review: review("defect"),
    });
    const outOfShape = (dir: string) =>
      verifyRound(dir, failWithBug).then(({ findings }) =>
        findings.every(({ message }) => message.startsWith("design-check.json is out of shape")),
      );

    expect(await outOfShape(noFrame)).toBe(true);
    expect(await outOfShape(noCovers)).toBe(true);
  });

  test("a design check that is not JSON is one finding, not a crash", async () => {
    const dir = artifactsWith({ plan: PLAN, check: designCheck(bothReviewed) });
    writeFileSync(checkPath(dir), "{ not json");

    const result = await verifyRound(dir, { status: "FAIL" });

    expect(result.findings.map(({ message }) => message)).toEqual([
      "design-check.json is out of shape: it is missing or is not JSON",
    ]);
  });

  test("a defect a dropped bug covered is answered for, and a dropped bug is no bug: the round need not FAIL or name it in bugs[]", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { dropped: [droppedBug] }),
      review: review("defect"),
    });
    const stillNamed = artifactsWith({
      plan: PLAN,
      check: designCheck([reviewed("design/a.png", { bugs: ["D1"] }), bothReviewed[1]], {
        dropped: [droppedBug],
      }),
      review: review("defect"),
    });

    expect(await verifyRound(dir, { status: "PASS" })).toEqual({ pass: true, findings: [] });
    expect(await messagesOf(verifyRound(stillNamed, { status: "PASS" }))).toContain(
      "names the bug D1",
    );
  });

  test("a design bug whose file is a folder in the checkout is named, and one naming a file there, or a path the checkout does not have, passes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "qa-cwd-"));
    mkdirSync(join(cwd, "src", "views"), { recursive: true });
    writeFileSync(join(cwd, "src", "views", "Home.swift"), "");
    const round = (file: string) => {
      const dir = artifactsWith({
        plan: PLAN,
        check: designCheck(bothReviewed, { bugs: [{ ...designBug, file }] }),
        review: review("defect"),
      });
      return checkDesignCoverage(
        {
          run: "r",
          nodeRunId: "nr-1",
          output: failWithBug,
          artifacts: [{ type: "design-check", name: "design-check", path: checkPath(dir) }],
          args: null,
          nodeInput: null,
        },
        { cwd },
      );
    };

    expect((await round("src/views")).findings.map(({ message }) => message)).toEqual([
      "design-check.json is out of shape: bugs[0].file: src/views is a folder: name the one file the cause was traced to, or leave file out",
    ]);
    expect(await round("src/views/Home.swift")).toEqual({ pass: true, findings: [] });
    expect(await round("src/gone/Old.swift")).toEqual({ pass: true, findings: [] });
  });

  test("a reviewed frame whose review file is missing, is not a reviewer's answer, or shows another state fails", async () => {
    const elsewhere = artifactsWith({
      plan: PLAN,
      check: designCheck([
        reviewed("design/a.png", { review: "design/gone.review.json" }),
        reviewed("design/b.png"),
      ]),
    });
    const garbage = artifactsWith({ plan: PLAN, check: designCheck(bothReviewed), review: "{}" });
    const otherState = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed),
      review: reviewOf([PHONE], [], [PHONE]),
    });

    expect(await messagesOf(verifyRound(elsewhere, { status: "FAIL" }))).toContain(
      "gone.review.json",
    );
    expect(await messagesOf(verifyRound(garbage, { status: "FAIL" }))).toContain("reviewed again");
    expect(await messagesOf(verifyRound(otherState, { status: "FAIL" }))).toContain(
      "another state",
    );
  });

  test("a review that lists a defect no bug and no approval covers fails; a bug covering its id, or a quoted approval, passes", async () => {
    const defect = review("defect", "polish");
    const unhandled = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed),
      review: defect,
    });
    const asBug = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [designBug] }),
      review: defect,
    });
    const asApproved = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, {
        approved: [
          {
            text: "no badge",
            approvedBy: "ticket line 4: drop the badge",
            covers: [{ frame: "design/a.png", device: PHONE, differences: ["d1"] }],
          },
        ],
      }),
      review: defect,
    });

    expect(await messagesOf(verifyRound(unhandled, { status: "FAIL" }))).toContain("design/a.png");
    expect(await verifyRound(asBug, failWithBug)).toEqual({ pass: true, findings: [] });
    expect(await verifyRound(asApproved, { status: "FAIL" })).toEqual({ pass: true, findings: [] });
  });

  test("one bug on a frame does not answer for the frame's other defects: each uncovered id is named", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [designBug] }),
      review: review("defect", "defect", "polish", "defect"),
    });

    expect(await messagesOf(verifyRound(dir, failWithBug))).toContain("defect(s) d2, d4,");
  });

  test("a FAIL whose bugs[] leaves out a design bug fails naming it, so the fix stage receives it", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [designBug] }),
      review: review("defect"),
    });

    const result = verifyRound(dir, { status: "FAIL", bugs: [{ id: "03" }] });

    expect(await messagesOf(result)).toContain("bugs[] has no D1");
  });

  test("a design check with a bug makes the round FAIL: a PASS or PARTIAL carrying one is rejected", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { bugs: [designBug] }),
      review: review("defect"),
    });

    expect(await messagesOf(verifyRound(dir, { status: "PASS" }))).toContain("FAIL");
    expect(await verifyRound(dir, failWithBug)).toEqual({ pass: true, findings: [] });
  });

  test("a PASS whose report's design block is not the whole design check fails, even with the same frames", async () => {
    const check = designCheck(bothReviewed);
    const dir = artifactsWith({
      plan: PLAN,
      check,
      report: islandOf({ coverage: COVERAGE, design: designCheck([reviewed("design/a.png")]) }),
    });
    const noPolish = artifactsWith({
      plan: PLAN,
      check: designCheck(bothReviewed, { polish: [{ screen: "Home", items: ["4 pt lower"] }] }),
      report: islandOf({ coverage: COVERAGE, design: check }),
    });

    expect(await messagesOf(verifyRound(dir))).toContain("design block");
    expect(await messagesOf(verifyRound(noPolish))).toContain("design block");
  });

  test("every frame is checked on every device: three devices and two frames pass with six entries sharing one review per frame, and a frame missing one device fails naming it", async () => {
    const devices = [PHONE, SE, TABLET];
    const onEvery = devices.flatMap((device) =>
      bothReviewed.map((entry) => ({ ...entry, device })),
    );
    const clean = reviewOf(devices, []);
    const whole = artifactsWith({
      plan: PLAN,
      check: designCheck(onEvery),
      review: clean,
      reviews: { "design/b.review.json": clean },
    });
    const short = artifactsWith({
      plan: PLAN,
      check: designCheck(
        onEvery.filter(({ frame, device }) => !(frame === "design/b.png" && device === TABLET)),
      ),
      review: clean,
      reviews: { "design/b.review.json": clean },
    });

    expect(await verifyRound(whole, { status: "FAIL" })).toEqual({ pass: true, findings: [] });
    const result = await verifyRound(short, { status: "FAIL" });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.message).toContain(`design/b.png has no entry on ${TABLET}`);
  });

  test("a device the environment lists and no frame was checked on is owed by every frame, and a check on every device of one entry passes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "qa-cwd-"));
    const entry = (devices: readonly string[]) => ({ platform: "ios", app: "a", devices });
    writeFileSync(
      join(cwd, "orchestrate.config.json"),
      JSON.stringify({
        version: 2,
        environments: {
          default: "ios",
          entries: { ios: entry([PHONE, SE, TABLET]), other: entry(["Pixel 9"]) },
        },
      }),
    );
    const clean = reviewOf([PHONE, SE, TABLET], []);
    const round = (devices: readonly string[]) => {
      const dir = artifactsWith({
        plan: PLAN,
        check: designCheck(
          devices.flatMap((device) => bothReviewed.map((frame) => ({ ...frame, device }))),
        ),
        review: clean,
        reviews: { "design/b.review.json": clean },
      });
      return checkDesignCoverage(
        {
          run: "r",
          nodeRunId: "nr-1",
          output: { status: "FAIL" },
          artifacts: [{ type: "design-check", name: "design-check", path: checkPath(dir) }],
          args: null,
          nodeInput: null,
        },
        { cwd },
      );
    };

    const short = await round([PHONE]);
    expect(short.findings.map(({ message }) => message)).toEqual([
      expect.stringContaining(`design/a.png has no entry on ${SE}, which the environment lists`),
      expect.stringContaining(
        `design/a.png has no entry on ${TABLET}, which the environment lists`,
      ),
      expect.stringContaining(`design/b.png has no entry on ${SE}, which the environment lists`),
      expect.stringContaining(
        `design/b.png has no entry on ${TABLET}, which the environment lists`,
      ),
    ]);
    expect(await round([PHONE, SE, TABLET])).toEqual({ pass: true, findings: [] });
  });

  test("a frame's review that leaves out a device the check reviewed it on fails naming the device", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck([...bothReviewed, reviewed("design/a.png", { device: SE })]),
    });

    expect(await messagesOf(verifyRound(dir, { status: "FAIL" }))).toContain(
      `the review design/a.review.json does not cover ${SE}`,
    );
  });

  test("a defect the review names on the SE only is answered for on the SE alone; a bug covering it on another device does not", async () => {
    const devices = [PHONE, SE, TABLET];
    const entries = devices.flatMap((device) =>
      bothReviewed.map((entry) => ({ ...entry, device })),
    );
    const files = {
      plan: PLAN,
      review: reviewOf(devices, [
        { severity: "defect", devices: [SE] },
        { severity: "not-app", devices: [TABLET] },
      ]),
      reviews: { "design/b.review.json": reviewOf(devices, []) },
    };
    const onSE = artifactsWith({
      ...files,
      check: designCheck(entries, {
        bugs: [
          {
            ...designBug,
            covers: [{ frame: "design/a.png", device: SE, differences: ["d1"] }],
            devices: { seenOn: [SE], mustHoldOn: devices },
          },
        ],
      }),
    });
    const onPhone = artifactsWith({
      ...files,
      check: designCheck(entries, { bugs: [designBug] }),
    });

    expect(await verifyRound(onSE, failWithBug)).toEqual({ pass: true, findings: [] });
    const result = await messagesOf(verifyRound(onPhone, failWithBug));
    expect(result).toContain(`design/a.png on ${SE}: the review lists the defect(s) d1`);
    expect(result).not.toContain(`design/a.png on ${PHONE}`);
    expect(result).not.toContain(`design/a.png on ${TABLET}`);
  });

  test("a bug seen on the SE whose devices note leaves out a device the check covers fails, and one naming every device passes", async () => {
    const devices = [PHONE, SE, TABLET];
    const entries = devices.flatMap((device) =>
      bothReviewed.map((entry) => ({ ...entry, device })),
    );
    const onSE = {
      ...designBug,
      covers: [{ frame: "design/a.png", device: SE, differences: ["d1"] }],
    };
    const files = {
      plan: PLAN,
      review: reviewOf(devices, [{ severity: "defect", devices: [SE] }]),
      reviews: { "design/b.review.json": reviewOf(devices, []) },
    };
    const narrow = artifactsWith({
      ...files,
      check: designCheck(entries, {
        bugs: [{ ...onSE, devices: { seenOn: [SE], mustHoldOn: [SE] } }],
      }),
    });
    const every = artifactsWith({
      ...files,
      check: designCheck(entries, {
        bugs: [{ ...onSE, devices: { seenOn: [SE], mustHoldOn: devices } }],
      }),
    });

    expect(await messagesOf(verifyRound(narrow, failWithBug))).toContain(
      `D1's devices.mustHoldOn leaves out ${PHONE}, ${TABLET}`,
    );
    expect(await verifyRound(every, failWithBug)).toEqual({ pass: true, findings: [] });
  });

  test("a review naming one device in another state fails that device's entry alone", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck([...bothReviewed, reviewed("design/a.png", { device: SE })]),
      review: reviewOf([PHONE, SE], [], [SE]),
    });

    const result = await messagesOf(verifyRound(dir, { status: "FAIL" }));

    expect(result).toContain(`design/a.png on ${SE} was reviewed in another state`);
    expect(result).not.toContain(`design/a.png on ${PHONE}`);
  });

  test("a frame not reached on two devices owes one gap, whose req is the frame", async () => {
    const tablet = TABLET;
    const dir = artifactsWith({
      plan: PLAN,
      review: reviewOf([PHONE, TABLET], []),
      check: designCheck([
        reviewed("design/a.png"),
        reviewed("design/a.png", { device: tablet }),
        notReached("design/b.png"),
        notReached("design/b.png", tablet),
      ]),
    });
    const oneGap = {
      status: "PARTIAL",
      gaps: [{ scenario: "design", req: "design/b.png", mechanism: "x" }],
    };

    expect(await verifyRound(dir, oneGap)).toEqual({ pass: true, findings: [] });
  });

  test("a frame not reached may name the bug that stopped it", async () => {
    const dir = artifactsWith({
      plan: PLAN,
      check: designCheck([
        reviewed("design/a.png"),
        { ...notReached("design/b.png"), bugs: ["B1"] },
      ]),
    });
    const gaps = [{ scenario: "design", req: "design/b.png", mechanism: "x" }];

    expect(await verifyRound(dir, { status: "FAIL", bugs: [{ id: "B1" }], gaps })).toEqual({
      pass: true,
      findings: [],
    });
    const { pass, findings } = await verifyRound(dir, { status: "PARTIAL", gaps });
    expect(pass).toBe(false);
    expect(findings[0]?.message).toContain("names the bug B1");
  });

  test("with no plan the frames come from design/INDEX.md, and with neither from spec.yaml", async () => {
    const indexed = artifactsWith({ index: INDEX, check: designCheck([reviewed("design/a.png")]) });
    const specced = artifactsWith({
      specYaml: SPEC,
      check: designCheck([reviewed("design/screens/001-Home.png")]),
    });

    expect(await messagesOf(verifyRound(indexed, { status: "FAIL" }))).toContain("design/b.png");
    expect(await messagesOf(verifyRound(specced, { status: "FAIL" }))).toContain(
      "design/screens/002-Home-Menu.png",
    );
  });

  test("SC718: a PASS on a run with design/spec.md whose coverage has no SPEC: row fails, and passes once one is added", async () => {
    const spec = "# Spec\n\nThe modal is 420px wide.\n";
    const check = designCheck(bothReviewed);
    const specRow = { req: "SPEC: modal is 420px wide", scenario: "02", verdict: "SUCCESS" };
    const noSpecRow = artifactsWith({
      plan: PLAN,
      check,
      spec,
      report: islandOf({ coverage: COVERAGE, design: check }),
    });
    const withSpecRow = artifactsWith({
      plan: PLAN,
      check,
      spec,
      report: islandOf({ coverage: [...COVERAGE, specRow], design: check }),
    });

    const result = await verifyRound(noSpecRow);

    expect(result.pass).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.message).toContain("SPEC:");
    expect(result.findings[0]?.path).toBe(reportPath(noSpecRow));
    expect(await verifyRound(withSpecRow)).toEqual({ pass: true, findings: [] });
  });

  test("a spec.md that holds only headings states no rule, so a PASS needs no SPEC: row", async () => {
    const dir = artifactsWith({
      plan: "# Plan\n",
      spec: "## Clear all spec\n\n\n## Notes\n",
      report: islandOf({ coverage: COVERAGE }),
    });

    expect(
      await verify([{ type: "proof-report", name: "proof-report", path: reportPath(dir) }]),
    ).toEqual({ pass: true, findings: [] });
  });
});

describe("checkBugFiles", () => {
  const verifyBugs = (bugs: readonly Readonly<{ id: string; file?: string }>[], cwd?: string) =>
    checkBugFiles(
      {
        run: "r",
        nodeRunId: "nr-1",
        output: { status: "FAIL", bugs: [...bugs] },
        artifacts: [],
        args: null,
        nodeInput: null,
      },
      cwd === undefined ? undefined : { cwd },
    );

  test("a bug of the stage's output whose file is a folder in the checkout is named, and a bug naming a file, or no file, passes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "qa-cwd-"));
    mkdirSync(join(cwd, "src", "views"), { recursive: true });
    writeFileSync(join(cwd, "src", "views", "Home.swift"), "");

    const folder = await verifyBugs([{ id: "03", file: "src/views" }, { id: "04" }], cwd);

    expect(folder.findings.map(({ message }) => message)).toEqual([
      "bugs[0].file: src/views is a folder: name the one file the cause was traced to, or leave file out",
    ]);
    expect(
      await verifyBugs([{ id: "03", file: "src/views/Home.swift" }, { id: "04" }], cwd),
    ).toEqual({ pass: true, findings: [] });
  });

  test("an output with no bugs passes, and so does one whose shape the schema will refuse", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "qa-cwd-"));

    expect(await verifyBugs([], cwd)).toEqual({ pass: true, findings: [] });
    expect(
      await checkBugFiles(
        { run: "r", nodeRunId: "nr-1", output: "PASS", artifacts: [], args: null, nodeInput: null },
        { cwd },
      ),
    ).toEqual({ pass: true, findings: [] });
  });
});

test("the proof-report template's design scaffold has exactly the design check's fields", () => {
  const template = readFileSync(
    join(import.meta.dir, "../references/proof-report-template.html"),
    "utf8",
  );
  const design = parseReportData(template)?.design;

  expect(DesignCheckSchema.safeParse(design).success).toBe(true);
});

const checkShape = (
  scenarios: unknown[],
  output: VerifierInput["output"] = { status: "PASS" },
  top: Record<string, unknown> = {},
) => {
  const dir = artifactsWith({ report: islandOf({ scenarios, ...top }) });
  return checkReportShape({
    run: "r",
    nodeRunId: "nr-1",
    output,
    artifacts: [{ type: "proof-report", name: "proof-report", path: reportPath(dir) }],
    args: null,
    nodeInput: null,
  });
};

const proof = { id: "p1", label: "Database", claim: "The row is stored.", holds: true, raw: "row" };
const passed = { text: "The total updates.", result: "pass", proofs: ["p1"] };
const failed = {
  text: "The total updates.",
  result: "fail",
  saw: "It stays the same.",
  proofs: ["p1"],
};
const step = (...checks: unknown[]) => ({ when: "The user saves the invoice.", checks });
const scenario = (more: Record<string, unknown>) => ({
  n: "01",
  group: "journey",
  verdict: "SUCCESS",
  title: "Does saving an invoice update its total?",
  given: ["An invoice has one line."],
  steps: [step(passed)],
  proofs: [proof],
  ...more,
});

const take = { browser: "Chrome", video: "a.mp4", frames: [{ src: "a.png", label: "Saved" }] };
const phoneTake = { ...take, size: "phone", video: "a-phone.mp4" };
const spared = { replay: "not needed", why: "Only a label changed." };

const messages = async (given: Record<string, unknown>): Promise<string[]> =>
  (await checkShape([scenario(given), scenario({ n: "02" })])).findings.map(
    ({ message }) => message,
  );

describe("checkReportShape", () => {
  test("a passed scenario, a failed one and one nothing could drive each pass in the shape their verdict owes", async () => {
    const result = await checkShape([
      scenario({}),
      scenario({ n: "02", verdict: "FAILURE", steps: [step(failed)] }),
      scenario({
        n: "03",
        verdict: "NOT VERIFIED",
        steps: [step({ text: "The total updates." })],
        proofs: [],
      }),
    ]);

    expect(result).toEqual({ pass: true, findings: [] });
  });

  test("a scenario carried over as four paragraphs is named for its given and its steps", async () => {
    const result = await checkShape([
      { n: "04", verdict: "SUCCESS", given: "g", when: "w", output: "o" },
      scenario({}),
    ]);

    expect(result.pass).toBe(false);
    expect(result.findings.every(({ message }) => message.startsWith("scenario 04"))).toBe(true);
    expect(result.findings.map(({ message }) => message).join(" ")).toContain("steps");
  });

  test.each([
    ["no title", { title: "" }, "title"],
    ["given written as a paragraph", { given: "An invoice has one line." }, "given"],
    ["a step with no check", { steps: [step()], proofs: [] }, "at least one check"],
    ["a step with no when", { steps: [{ checks: [passed] }] }, "when"],
    [
      "a driven check with no result",
      { steps: [step({ text: "It saves." })], proofs: [] },
      "result",
    ],
    ["a failed check on a SUCCESS", { steps: [step(failed)], proofs: [] }, "FAILURE"],
    ["no failed check on a FAILURE", { verdict: "FAILURE" }, "no failed check"],
    [
      "a failed check that does not say what was seen",
      { verdict: "FAILURE", steps: [step({ ...failed, saw: "" })], proofs: [] },
      "saw",
    ],
    ["a check citing a proof the scenario lacks", { proofs: [] }, "p1"],
    ["a proof no check cites", { proofs: [proof, { ...proof, id: "p2" }] }, "p2"],
    [
      "a proof two checks cite",
      { steps: [step(passed), { ...step(passed), when: "The user reopens the invoice." }] },
      "more than one check",
    ],
    [
      "a proof with neither a reading nor a picture",
      { proofs: [{ ...proof, raw: undefined }] },
      "no reading and no picture",
    ],
    ["a proof with no id", { proofs: [proof, { ...proof, id: undefined }] }, "id"],
    ["a proof whose holds is a string", { proofs: [{ ...proof, holds: "true" }] }, "holds"],
    [
      "a passed check citing no proof",
      { steps: [step({ ...passed, proofs: undefined })], proofs: [] },
      "cites no proof",
    ],
    [
      "a failed check citing no proof",
      { verdict: "FAILURE", steps: [step({ ...failed, proofs: [] })], proofs: [] },
      "cites no proof",
    ],
    ["a proof whose holds is omitted", { proofs: [{ ...proof, holds: undefined }] }, "holds"],
    ["no group", { group: undefined }, "group"],
    [
      "a group heading that runs long",
      { group: "Everything that can go wrong with names" },
      "5 words",
    ],
    [
      "the journey group on a scenario only a test recorded",
      { recordings: [{ video: "a.mp4" }] },
      "primary journey",
    ],
    ["a browser recording and no phone decision", { recordings: [take] }, "no phone decision"],
    [
      "a phone decision that gives no reason",
      { recordings: [take], phone: { replay: "not needed", why: " " } },
      "no phone decision",
    ],
    [
      "a phone replay it owes and did not film",
      { recordings: [take], phone: { replay: "required", why: "It shows a new screen." } },
      "owes a phone replay",
    ],
    [
      "a third party's screen it graded without filming it",
      { thirdParty: "the chat service" },
      "the chat service",
    ],
    [
      "a third party's screen it graded from a take of the product's own page",
      { thirdParty: "the chat service", recordings: [take], phone: spared },
      "the chat service",
    ],
    [
      "a third party's screen it could not open, with a result on its check",
      { verdict: "NOT VERIFIED", thirdParty: "the chat service", proofs: [] },
      "carries a result",
    ],
    [
      "a proof whose raw runs long",
      {
        proofs: [{ ...proof, raw: Array.from({ length: 16 }, (_, i) => `value ${i}`).join("\n") }],
      },
      "15 lines",
    ],
    [
      "a proof whose raw carries the script that read the page",
      {
        proofs: [{ ...proof, raw: "(() => document.querySelector('h1').innerText)()\n→ Invoices" }],
      },
      "script",
    ],
    [
      "a computed style in a check",
      { steps: [step({ ...passed, text: "The header is rgb(255, 255, 255)." })] },
      "plain words",
    ],
    [
      "a request line in a step",
      { steps: [{ ...step(passed), when: "POST /invoices is sent." }] },
      "plain words",
    ],
    [
      "a title that is not a question",
      { title: "Saving an invoice updates its total." },
      "question",
    ],
    [
      "a part with no title",
      { steps: undefined, parts: [{ title: "", steps: [step(passed)] }] },
      "part",
    ],
    [
      "parts beside top-level steps",
      { parts: [{ title: "Save", steps: [step({ ...passed, proofs: [] })] }] },
      "both",
    ],
    [
      "parts beside a top-level recording",
      {
        steps: undefined,
        parts: [{ title: "Save", steps: [step(passed)] }],
        recordings: [take],
        phone: spared,
      },
      "top-level recordings",
    ],
    [
      "a phone replay written as a part of its own",
      {
        steps: undefined,
        phone: { replay: "required", why: "It shows a new screen." },
        parts: [
          { title: "Save", steps: [step(passed)], recordings: [take] },
          {
            title: "On a phone",
            steps: [step({ ...passed, proofs: [] })],
            recordings: [phoneTake],
          },
        ],
      },
      "phone",
    ],
  ])("a scenario with %s is named for it", async (_name, given, expected) => {
    const found = await messages(given);

    expect(found.length).toBeGreaterThan(0);
    expect(found.every((message) => message.startsWith("scenario 01"))).toBe(true);
    expect(found.join(" ")).toContain(expected);
  });

  test("a scenario told in parts, each with its own steps and take, passes", async () => {
    const parts = [
      { title: "Sign in", steps: [step(passed)], recordings: [take, phoneTake] },
      {
        title: "Link the account",
        steps: [step({ ...passed, proofs: ["p2"] })],
        recordings: [{ ...take, video: "b.mp4" }],
      },
    ];
    const owed = { replay: "required", why: "It shows a new screen." };

    expect(
      await messages({
        steps: undefined,
        parts,
        phone: owed,
        proofs: [proof, { ...proof, id: "p2" }],
      }),
    ).toEqual([]);
  });

  test("a proof that is a frame of the take, with no reading, passes", async () => {
    const frame = { id: "p1", label: "Screenshot", claim: "Saved", holds: true, image: "a.png" };

    expect(await messages({ proofs: [frame] })).toEqual([]);
  });

  test("a verdict that is not the one coverage[] derives is named for it", async () => {
    const result = await checkShape(
      [scenario({ steps: [step({ ...passed, req: ["R1"] })] })],
      { status: "PASS" },
      {
        verdict: "PASS",
        coverage: [
          { req: "R1", scenario: "01", verdict: "SUCCESS" },
          { req: "R2", scenario: "02", verdict: "NOT VERIFIED" },
        ],
      },
    );
    const found = result.findings.map(({ message }) => message).join(" ");

    expect(found).toContain("the stage returned PASS but coverage[] derives PARTIAL");
    expect(found).toContain("the report's verdict is PASS but coverage[] derives PARTIAL");
  });

  test("the design block joins the derivation: a design bug makes FAIL and a not-reached frame PARTIAL, whatever coverage[] says", async () => {
    const coverage = [{ req: "R1", scenario: "01", verdict: "SUCCESS" }];
    const withBug = designCheck(bothReviewed, { bugs: [designBug] });
    const unreached = designCheck([reviewed("design/a.png"), notReached("design/b.png")]);
    const proved = scenario({ steps: [step({ ...passed, req: ["R1"] })] });
    const found = async (design: unknown, status: string) =>
      (await checkShape([proved], { status }, { verdict: status, coverage, design })).findings
        .map(({ message }) => message)
        .join(" ");

    expect(await found(withBug, "PASS")).toContain("derives FAIL");
    expect(await found(unreached, "PASS")).toContain("derives PARTIAL");
    expect(await found(designCheck(bothReviewed), "PASS")).toBe("");
  });

  test("a coverage row is graded by the checks that carry its id, not by its scenario's verdict, and a row the design check grades needs no check", async () => {
    const scenarios = [
      scenario({
        verdict: "FAILURE",
        steps: [step({ ...passed, req: ["R1"] }, { ...failed, req: ["R2"] })],
      }),
      scenario({ n: "02", steps: [step({ ...passed, req: ["R3"] })] }),
    ];
    const shapeOf = async (rows: readonly { req: string; scenario: string; verdict: string }[]) =>
      (
        await checkShape(scenarios, { status: "PASS" }, { verdict: "FAIL", coverage: rows })
      ).findings.map(({ message }) => message);

    const graded = await shapeOf([
      { req: "R1", scenario: "01", verdict: "SUCCESS" },
      { req: "R2", scenario: "01", verdict: "FAILURE" },
      { req: "R3", scenario: "02", verdict: "SUCCESS" },
      { req: "R5", scenario: "design", verdict: "SUCCESS" },
    ]);
    const byScenario = await shapeOf([
      { req: "R1", scenario: "01", verdict: "FAILURE" },
      { req: "R2", scenario: "01", verdict: "FAILURE" },
      { req: "R4", scenario: "02", verdict: "SUCCESS" },
    ]);

    expect(graded.filter((message) => message.startsWith("coverage"))).toEqual([]);
    expect(byScenario).toContain(
      "coverage row R1 is FAILURE but the checks carrying R1 give SUCCESS: grade each row by its own checks",
    );
    expect(byScenario).toContain(
      "coverage row R4 names no check: put R4 in the req of every check that proves it",
    );
  });

  test("a requirement a check carries with no coverage row is named, so its failure cannot be left out", async () => {
    const result = await checkShape(
      [
        scenario({
          verdict: "FAILURE",
          steps: [step({ ...passed, req: ["R1"] }, { ...failed, req: ["R2"], proofs: ["p2"] })],
          proofs: [proof, { ...proof, id: "p2" }],
        }),
      ],
      { status: "PASS" },
      { verdict: "PASS", coverage: [{ req: "R1", scenario: "01", verdict: "SUCCESS" }] },
    );

    expect(result.findings.map(({ message }) => message)).toContain(
      "checks carry R2, but coverage[] has no R2 row: give every requirement a check carries its row",
    );
  });

  test("a check citing a frame and a reading of the same fact is named for it", async () => {
    const frame = { id: "p2", label: "Screenshot", claim: "Saved", holds: true, image: "a.png" };
    const found = await messages({
      steps: [step({ ...passed, proofs: ["p1", "p2"] })],
      proofs: [proof, frame],
    });

    expect(found.join(" ")).toContain("both a picture and a reading");
  });

  test("a scenario passes with the phone replay it owes, with none where none is owed, and unverified on a third party's screen", async () => {
    const owed = { replay: "required", why: "It shows a new screen." };

    expect(await messages({ recordings: [take, phoneTake], phone: owed })).toEqual([]);
    expect(await messages({ recordings: [take], phone: spared })).toEqual([]);
    expect(
      await messages({
        thirdParty: "the chat service",
        recordings: [{ ...take, thirdParty: "the chat service" }],
        phone: spared,
      }),
    ).toEqual([]);
    expect(
      await messages({
        verdict: "NOT VERIFIED",
        thirdParty: "the chat service",
        steps: [step({ text: "The message shows its link." })],
        proofs: [],
      }),
    ).toEqual([]);
  });

  test("a report whose scenarios are all in named groups is asked for its primary journeys", async () => {
    const result = await checkShape([scenario({ group: "Name checks" })]);

    expect(result.findings.map(({ message }) => message).join(" ")).toContain("primary journey");
  });

  test("a FAIL passes whatever its report holds, so its bugs reach the fix loop", async () => {
    const result = await checkShape([{ n: "07", verdict: "FAILURE" }], { status: "FAIL" });

    expect(result).toEqual({ pass: true, findings: [] });
  });
});

describe("findCitationFaults", () => {
  const question = {
    id: "Q1",
    screen: "Home",
    region: "header",
    question: "Should the header grow on a tablet?",
    saw: "it keeps its height",
    checked: ["R1", "S1"],
    covers: [{ frame: "design/a.png", device: PHONE, differences: ["d1"] }],
  };
  // A checkout with the rule R1 and a plan with the decision S1, and what the second agent answered.
  const faultsOf = async (more: Record<string, unknown>, answers?: readonly unknown[]) => {
    const artifacts = artifactsWith({
      plan: "## Screen Decisions\n\n### Home\nRegions: header\n\n| ID | Question | Answer | Source |\n|---|---|---|---|\n| S1 | absorbs height | the list | R1 |\n\n## Steps\n\n| S9 | x | y | z |\n",
    });
    const checkout = mkdtempSync(join(tmpdir(), "qa-rules-"));
    mkdirSync(join(checkout, "docs"));
    writeFileSync(join(checkout, "docs", "design-rules.md"), "# Design rules\n\n### R1: A rule\n");
    const dir = join(artifacts, "verification", "design");
    if (answers !== undefined) writeFileSync(join(dir, "needs-rule.json"), JSON.stringify(answers));
    return findCitationFaults(designCheck([reviewed("design/a.png")], more), dir, [checkout]);
  };
  const bugCiting = (...cites: readonly string[]) => ({ bugs: [{ ...designBug, cites }] });

  test("a bug may cite a rule, a screen decision or one of its own frames, and nothing else", async () => {
    expect(await faultsOf(bugCiting("R1", "S1", "design/a.png"))).toEqual([]);
    for (const stray of ["R2", "S9", "design/b.png"])
      expect(await faultsOf(bugCiting("R1", stray))).toEqual([expect.stringContaining(stray)]);
    expect(await faultsOf(bugCiting())).toEqual([expect.stringContaining("D1 cites nothing")]);
  });

  test("an open question stands once a second agent found nothing that covers it", async () => {
    const asked = { needsRule: [question] };

    expect(await faultsOf(asked, [{ id: "Q1", coveredBy: null, why: "no rule" }])).toEqual([]);
    expect(await faultsOf(asked)).toEqual([expect.stringContaining("Q1 was not confirmed")]);
    expect(await faultsOf(asked, [{ id: "Q1", coveredBy: "R1", why: "it says so" }])).toEqual([
      expect.stringContaining("Q1 is covered by R1"),
    ]);
  });

  test("an open question names what it was checked against, while the project has rules", async () => {
    const confirmed = [{ id: "Q1", coveredBy: null, why: "no rule" }];

    expect(await faultsOf({ needsRule: [{ ...question, checked: [] }] }, confirmed)).toEqual([
      expect.stringContaining("names nothing in checked"),
    ]);
    expect(await faultsOf({ needsRule: [{ ...question, checked: ["R7"] }] }, confirmed)).toEqual([
      expect.stringContaining("R7"),
    ]);
  });

  test("a round with an open question passes with it in the output, answers for its defect, and fails when the output leaves it out", async () => {
    const { covers: _covers, ...item } = question;
    const written = designCheck([reviewed("design/a.png")], {
      needsRule: [{ ...question, checked: [] }],
    });
    const dir = artifactsWith({
      check: written,
      review: review("defect"),
      plan: "## Design Frames\n\n| Screen | File | Width | Route |\n|---|---|---|---|\n| Home | design/a.png | 390 | open it |\n",
      report: islandOf({ design: written }),
      reviews: {
        "design/needs-rule.json": JSON.stringify([{ id: "Q1", coveredBy: null, why: "no rule" }]),
      },
    });
    const artifacts = [
      { type: "design-check", name: "design-check", path: checkPath(dir) },
      { type: "proof-report", name: "proof-report", path: reportPath(dir) },
    ];
    const output = { status: "PASS", needsRule: [{ ...item, checked: [] }] };

    expect(await verify(artifacts, output)).toEqual({ pass: true, findings: [] });
    expect((await verify(artifacts, { status: "PASS" })).findings).toEqual([
      expect.objectContaining({ message: expect.stringContaining("the output's needsRule") }),
    ]);
  });

  test("the stage output carries open questions on a PASS, each id once", () => {
    const { covers: _covers, ...item } = question;
    const output = (needsRule: readonly unknown[]) =>
      QaOutputSchema.safeParse({ status: "PASS", report: "r.html", gaps: [], bugs: [], needsRule });

    expect(output([item]).success).toBe(true);
    expect(output([item, item]).success).toBe(false);
  });
});

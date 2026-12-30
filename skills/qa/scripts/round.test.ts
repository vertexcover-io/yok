import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesignCheckSchema } from "./qa.ts";
import {
  adoptFixReview,
  checkDesignFile,
  dropBugInFile,
  findQaCompletions,
  judgeSavedRound,
  readSavedRound,
  saveRound,
  shareReview,
} from "./round.ts";

const PHONE = "iPhone 17 Pro";
const frame = (name: string, bugs: readonly string[]) => ({
  frame: `design/${name}.png`,
  device: PHONE,
  screen: "Home",
  status: "reviewed",
  build: `design/${name}.png`,
  pair: `design/${name}/pair.png`,
  review: `design/${name}.review.json`,
  bugs,
});
const bug = (id: string, difference: string) => ({
  id,
  summary: `${id}: the header is smaller than the design`,
  trigger: "open the home route",
  hint: "use the title text style",
  frames: ["design/a.png"],
  covers: [{ frame: "design/a.png", device: PHONE, differences: [difference] }],
  devices: { seenOn: [PHONE], mustHoldOn: [PHONE] },
  cites: ["design/a.png"],
});
const check = {
  round: 1,
  fidelity: "approximate",
  frames: [frame("a", ["D1", "D2"]), frame("b", ["D2"])],
  bugs: [bug("D1", "d1"), bug("D2", "d2")],
  differs: [],
  approved: [],
};

// A checkout holding src/views/Home.swift, and a design-check.json beside it.
const folderWith = (written: unknown): Readonly<{ file: string; checkout: string }> => {
  const checkout = mkdtempSync(join(tmpdir(), "qa-round-"));
  mkdirSync(join(checkout, "src", "views"), { recursive: true });
  writeFileSync(join(checkout, "src", "views", "Home.swift"), "");
  const file = join(checkout, "design-check.json");
  writeFileSync(file, typeof written === "string" ? written : JSON.stringify(written));
  return { file, checkout };
};

describe("check-design", () => {
  test("a design check in shape has no fault", async () => {
    const { file, checkout } = folderWith(check);

    expect(await checkDesignFile(file, [checkout])).toEqual([]);
  });

  test("every fault is listed at once: an empty file, a folder, a key the shape does not know and a missing field", async () => {
    const [first, second] = check.bugs;
    const { hint: _none, ...noHint } = bug("D3", "d3");
    const { file, checkout } = folderWith({
      ...check,
      frames: [{ ...frame("a", ["D1"]), note: "retaken" }],
      bugs: [{ ...first, file: "" }, { ...second, file: "src/views" }, noHint],
    });

    const faults = await checkDesignFile(file, [checkout]);

    expect(faults).toEqual([
      expect.stringContaining("frames[0]: Unrecognized key"),
      expect.stringContaining("bugs[0].file: Too small"),
      "bugs[0].file: Expected a path relative to the repo",
      expect.stringContaining("bugs[2].hint: "),
      "bugs[1].file: src/views is a folder: name the one file the cause was traced to, or leave file out",
    ]);
  });

  test("a file that is missing or is not JSON is one fault", async () => {
    const { file, checkout } = folderWith("{ not json");

    expect(await checkDesignFile(file, [checkout])).toEqual(["it is missing or is not JSON"]);
    expect(await checkDesignFile(join(checkout, "gone.json"), [checkout])).toEqual([
      "it is missing or is not JSON",
    ]);
  });
});

describe("drop-bug", () => {
  test("the bug leaves bugs and every frame entry, and is recorded under dropped with its summary, the reason and the covers it had", async () => {
    const { file, checkout } = folderWith(check);

    const result = await dropBugInFile({
      file,
      id: "D2",
      reason: " the system draws this header ",
      checkouts: [checkout],
    });
    const written = DesignCheckSchema.parse(JSON.parse(readFileSync(file, "utf8")));

    expect(result.ok).toBe(true);
    expect(written.bugs.map(({ id }) => id)).toEqual(["D1"]);
    expect(written.frames.map(({ bugs }) => bugs)).toEqual([["D1"], []]);
    expect(written.dropped).toEqual([
      {
        id: "D2",
        summary: "D2: the header is smaller than the design",
        reason: "the system draws this header",
        covers: [{ frame: "design/a.png", device: PHONE, differences: ["d2"] }],
      },
    ]);
  });

  test.each([
    ["an id the file does not have", "D9", "not a fault", "has no bug D9"],
    ["an empty reason", "D1", "  ", "reason"],
  ])("%s is an error that leaves the file as it was", async (_name, id, reason, said) => {
    const { file, checkout } = folderWith(check);
    const before = readFileSync(file, "utf8");

    const result = await dropBugInFile({ file, id, reason, checkouts: [checkout] });

    expect(result.ok ? "" : result.error.join(" ")).toContain(said);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a file with a fault is not written: its faults are returned and it stays as it was", async () => {
    const { file, checkout } = folderWith({ ...check, note: "triage ran twice" });
    const before = readFileSync(file, "utf8");

    const result = await dropBugInFile({
      file,
      id: "D1",
      reason: "not a fault",
      checkouts: [checkout],
    });

    expect(result.ok ? "" : result.error.join(" ")).toContain("Unrecognized key");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

const saved = {
  round: 2,
  savedAt: "2026-01-02T10:00:00.000Z",
  commits: { "/work/app": "abc123" },
  output: { status: "FAIL", reason: "one bug", report: null, gaps: [], bugs: [] },
  summary: "FAIL on round 2 with one bug left.",
  artifacts: [
    {
      type: "design-check",
      name: "design-check",
      path: "artifacts/verification/design/design-check.json",
    },
  ],
};
const now = { round: 2, commits: { "/work/app": "abc123" }, qaCompletedAt: [] };

describe("the saved round", () => {
  test("a round saved to the run folder reads back whole, and a folder with none reads as none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qa-round-"));
    const file = join(dir, "qa", "saved-round.json");

    await saveRound(file, saved);

    expect(await readSavedRound(file)).toEqual(saved);
    expect(await readSavedRound(join(dir, "qa", "other.json"))).toBeUndefined();
  });

  test("this round's saved round, not accepted and at the saved commit, is resumed with what the hand-off needs", () => {
    expect(judgeSavedRound(saved, now)).toEqual({
      resume: true,
      round: 2,
      output: saved.output,
      summary: saved.summary,
      artifacts: saved.artifacts,
    });
  });

  test("with no round in the input, a saved round that was not accepted gives the round its number", () => {
    expect(judgeSavedRound(saved, { ...now, round: undefined })).toMatchObject({
      resume: true,
      round: 2,
    });
  });

  test.each([
    ["no saved round", undefined, now, "no round is saved"],
    ["a round of an earlier number", saved, { ...now, round: 3 }, "round 2, and this is round 3"],
    [
      "a round the run accepted after it was saved",
      saved,
      { ...now, qaCompletedAt: ["2026-01-02T10:05:00.000Z"] },
      "accepted",
    ],
    [
      "a round saved at another commit",
      saved,
      { ...now, commits: { "/work/app": "def456" } },
      "/work/app",
    ],
  ])("%s is not resumed, and says why", (_name, round, state, why) => {
    const verdict = judgeSavedRound(round, state);

    expect(verdict.resume).toBe(false);
    expect(verdict.resume ? "" : verdict.why).toContain(why);
  });

  test("a qa node that completed before the save is an earlier round's, so the saved round still resumes", () => {
    const earlier = { ...now, qaCompletedAt: ["2026-01-02T09:00:00.000Z"] };

    expect(judgeSavedRound(saved, earlier).resume).toBe(true);
  });

  test("the run's events give when each qa node completed, and leave out a qa node that failed and every other stage", () => {
    const started = (nodeRunId: string, stage: string) => ({
      type: "workflow.node.started",
      ts: "2026-01-02T08:00:00.000Z",
      nodeRunId,
      payload: { nodeType: "agent", stage },
    });
    const ended = (nodeRunId: string, status: string, ts: string) => ({
      type: `workflow.node.${status}`,
      ts,
      nodeRunId,
      payload: { nodeType: "agent" },
    });

    const completions = findQaCompletions([
      started("nr-1", "qa"),
      ended("nr-1", "completed", "2026-01-02T09:00:00.000Z"),
      started("nr-2", "fix"),
      ended("nr-2", "completed", "2026-01-02T09:30:00.000Z"),
      started("nr-3", "qa"),
      ended("nr-3", "failed", "2026-01-02T10:05:00.000Z"),
    ]);

    expect(completions).toEqual(["2026-01-02T09:00:00.000Z"]);
  });
});

describe("adopt-review", () => {
  const SE = "iPhone SE";
  const onBoth = (name: string, bugs: readonly string[] = []) =>
    [PHONE, SE].map((device) => ({ ...frame(name, bugs), device }));
  // One fix pass: each frame's shot, pair and capture record per device, and its review.
  const writePass = (fixDir: string, pass: string, name: string, devices: readonly string[]) => {
    for (const device of devices) {
      const folder = join(fixDir, pass, device.toLowerCase().replaceAll(" ", "-"));
      mkdirSync(join(folder, name), { recursive: true });
      writeFileSync(join(folder, `${name}.png`), `${pass} ${device}`);
      writeFileSync(join(folder, name, "pair.png"), "pair");
      writeFileSync(
        join(folder, `${name}.capture.json`),
        JSON.stringify({
          frame: `design/${name}.png`,
          device,
          build: `${pass}/x.png`,
          sha256: "h",
        }),
      );
    }
    const review = {
      devices: devices.map((device) => ({ device, sameState: true })),
      differences: [],
    };
    writeFileSync(join(fixDir, pass, `${name}.review.json`), JSON.stringify(review));
  };
  const setUp = (frames: readonly unknown[]) => {
    const root = mkdtempSync(join(tmpdir(), "qa-adopt-"));
    const designDir = join(root, "design");
    mkdirSync(designDir);
    const written = { ...check, frames, bugs: [] };
    writeFileSync(join(designDir, "design-check.json"), JSON.stringify(written));
    return { designDir, fixDir: join(root, "fixes") };
  };

  test("the last pass that shot a frame is copied over the design check's files, its capture record naming their new place", async () => {
    const { designDir, fixDir } = setUp(onBoth("a", ["D1"]));
    writePass(fixDir, "pass-1", "a", [PHONE, SE]);
    writePass(fixDir, "pass-10", "a", [PHONE, SE]);

    expect(await adoptFixReview(fixDir, designDir)).toEqual({
      adopted: [{ frame: "design/a.png", pass: "pass-10", devices: [PHONE, SE], rejected: [] }],
      owed: [],
    });
    expect(readFileSync(join(designDir, "iphone-se", "a.png"), "utf8")).toBe("pass-10 iPhone SE");
    expect(
      JSON.parse(readFileSync(join(designDir, "iphone-se", "a.capture.json"), "utf8")),
    ).toEqual({
      frame: "design/a.png",
      device: SE,
      build: "design/iphone-se/a.png",
      pair: "design/iphone-se/a/pair.png",
      sha256: "h",
    });
  });

  test("a frame its last pass left a device out of is owed and nothing of it is copied; so is a failed frame no pass shot, and a clean one is not", async () => {
    const { designDir, fixDir } = setUp([...onBoth("a"), ...onBoth("b", ["D1"]), ...onBoth("c")]);
    writePass(fixDir, "pass-1", "a", [PHONE]);

    const { adopted, owed } = await adoptFixReview(fixDir, designDir);

    expect(adopted).toEqual([]);
    expect(owed.map((entry) => entry.frame).toSorted()).toEqual(["design/a.png", "design/b.png"]);
    expect(owed.find((entry) => entry.frame === "design/a.png")?.why).toContain(SE);
    expect(existsSync(join(designDir, "a.review.json"))).toBe(false);
  });

  test("with no fix review at all, every failed frame is owed", async () => {
    const { designDir, fixDir } = setUp(onBoth("a", ["D1"]));

    expect(await adoptFixReview(fixDir, designDir)).toEqual({
      adopted: [],
      owed: [{ frame: "design/a.png", why: "the fix stage did not shoot it" }],
    });
  });

  test("a frame whose code changed after its last review, or that the last pass could not shoot, is owed and not taken from an older pass", async () => {
    const { designDir, fixDir } = setUp([...onBoth("a", ["D1"]), ...onBoth("b", ["D2"])]);
    writePass(fixDir, "pass-1", "a", [PHONE, SE]);
    writePass(fixDir, "pass-1", "b", [PHONE, SE]);
    writeFileSync(join(fixDir, "stale.json"), JSON.stringify(["design/a.png"]));
    mkdirSync(join(fixDir, "pass-2"));
    writeFileSync(
      join(fixDir, "pass-2", "shots-1.json"),
      JSON.stringify({ left: [{ frame: "design/b.png", device: SE }] }),
    );

    const { adopted, owed } = await adoptFixReview(fixDir, designDir);

    expect(adopted).toEqual([]);
    expect(owed.map(({ why }) => why).toSorted()).toEqual([
      "its code changed after the fix stage last looked at it",
      "pass-2 could not shoot it",
    ]);
  });

  test("the defects a second reviewer did not see are named with the frame", async () => {
    const { designDir, fixDir } = setUp(onBoth("a", ["D1"]));
    writePass(fixDir, "pass-1", "a", [PHONE, SE]);
    writeFileSync(
      join(fixDir, "pass-1", "new-differences.json"),
      JSON.stringify({ rejected: [{ frame: "a", differences: [{ id: "d4" }] }] }),
    );

    expect((await adoptFixReview(fixDir, designDir)).adopted[0]?.rejected).toEqual(["d4"]);
  });
});

describe("share-review", () => {
  const review = {
    devices: [{ device: PHONE, sameState: true }],
    differences: [{ id: "d1", severity: "report", devices: [PHONE] }],
  };

  test("the other frames get each answer the reviewer wrote, saying whose it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qa-share-"));
    writeFileSync(join(dir, "a.review.json"), JSON.stringify(review));
    writeFileSync(join(dir, "a.verdicts.json"), JSON.stringify({ checks: [] }));

    const shared = await shareReview(dir, "design/a.png", ["design/b.png", "design/c.png"]);

    expect(shared.ok && shared.value).toHaveLength(4);
    const read = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), "utf8"));
    expect(read("c.review.json")).toEqual({ sharedFrom: "design/a.png", ...review });
    expect(read("b.verdicts.json")).toEqual({ sharedFrom: "design/a.png", checks: [] });
    expect(existsSync(join(dir, "b.second.json"))).toBe(false);
  });

  test("with no review to share, nothing is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qa-share-"));
    expect((await shareReview(dir, "design/a.png", ["design/b.png"])).ok).toBe(false);
    expect(existsSync(join(dir, "b.review.json"))).toBe(false);
  });
});

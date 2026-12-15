import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { JsonValue } from "@yok/sdk";
import {
  type Audit,
  AuditSchema,
  CATEGORIES,
  checkDuoAudit,
  DuoAuditOutputSchema,
  findMatches,
  findMissing,
  isSdkReady,
  main,
  renderReport,
  SCREEN_CATEGORIES,
  type Scan,
} from "./audit.ts";

let dir = "";
let appDir = "";
let auditPath = "";
let scanPath = "";
let reportPath = "";

const write = (path: string, text: string): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

const readScan = (): Scan => JSON.parse(readFileSync(scanPath, "utf8"));

const issue = {
  id: "settings-idiom-1",
  screen: "Settings",
  category: "idiom-size-class",
  level: "major",
  summary: "The sidebar never shows on the open display.",
  root: { file: "Settings.swift", symbol: "viewDidLoad" },
  code: "if traitCollection.userInterfaceIdiom == .pad {",
  also: [],
  affects: [],
  keepsOld: null,
  hits: ["H1"],
  choice: "use the size class",
  why: "the branch only calls showSidebar()",
  sure: "high",
  question: null,
  choices: null,
  answer: null,
  check: { where: "simulator", pose: "open flat, sideways", expect: "the sidebar shows" },
  approved: true,
};

const draft = (over: object = {}) => ({
  mode: "screens",
  appDir,
  sdk: { xcode: "27.2", sdk: "27.2" },
  units: [{ name: "Settings", files: ["Settings.swift"] }],
  ...over,
});

// The whole Settings screen answered: one issue, every other category clean.
const finished = (over: object = {}) =>
  draft({
    issues: [issue],
    clean: { Settings: SCREEN_CATEGORIES.filter((category) => category !== "idiom-size-class") },
    ...over,
  });

const scan = async (audit: object): Promise<number> => {
  write(auditPath, JSON.stringify(audit));
  return main(["scan", "--audit", auditPath, "--out", scanPath]);
};

const check = async (audit: object, output: JsonValue = { approved: 1, rejected: 0 }) => {
  write(auditPath, JSON.stringify(audit));
  const result = await checkDuoAudit({
    run: "r",
    nodeRunId: "nr-1",
    output,
    args: null,
    nodeInput: null,
    artifacts: [
      { type: "duo-issues", name: "duo-issues", path: auditPath },
      { type: "duo-scan", name: "duo-scan", path: scanPath },
      { type: "duo-audit", name: "duo-audit", path: reportPath },
    ],
  });
  return result.findings.map((finding) => finding.message);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "duo-audit-"));
  appDir = join(dir, "app");
  auditPath = join(dir, "artifacts", "duo-issues.json");
  scanPath = join(dir, "artifacts", "duo-scan.json");
  reportPath = join(dir, "artifacts", "duo-audit.md");
  write(
    join(appDir, "Settings.swift"),
    "import UIKit\nif traitCollection.userInterfaceIdiom == .pad {\n  VStack {}\n}\n",
  );
  write(reportPath, "# report\n");
  execFileSync("git", ["init", "-q"], { cwd: appDir });
});

describe("isSdkReady", () => {
  test.each([
    ["26.4", false],
    ["27.0", false],
    ["27.1", true],
    ["27.2.1", true],
    ["28.0", true],
  ])("SDK %s gives %p", (version, ready) => {
    expect(isSdkReady(version)).toBe(ready);
  });
});

describe("findMissing", () => {
  const sources = (files: Record<string, string>) =>
    Object.entries(files).map(([file, text]) => ({ file, text }));
  const launch = "<key>UILaunchScreen</key><dict/>";
  const scene = "<key>UISceneDelegateClassName</key><string>SceneDelegate</string>";

  test.each([
    ["a plist that names a scene delegate", { "Info.plist": launch + scene }],
    [
      "a SwiftUI app with a generated launch screen",
      {
        "App.swift": "@main\nstruct MyApp: App {}",
        "project.pbxproj": "INFOPLIST_KEY_UILaunchScreen_Generation = YES;",
      },
    ],
    [
      "a scene delegate set in code",
      { "Info.plist": launch, "AppDelegate.swift": "config.delegateClass = SceneDelegate.self" },
    ],
  ])("%s is ready", (_label, files) => {
    expect(findMissing(sources(files))).toEqual([]);
  });

  test("an app with an empty scene list, and a UIKit @main, misses the scene lifecycle", () => {
    const files = {
      "Info.plist": `${launch}<key>UISceneConfigurations</key><dict/>`,
      "AppDelegate.swift": "@main\nclass AppDelegate: UIResponder, UIApplicationDelegate {}",
    };

    expect(findMissing(sources(files))).toEqual([expect.stringContaining("scene lifecycle")]);
  });

  test("an app with neither names both", () => {
    expect(findMissing([])).toHaveLength(2);
  });
});

describe("findMatches", () => {
  const found = (line: string) =>
    findMatches(line, CATEGORIES).map(({ category, find, strength }) => [category, find, strength]);

  test("a whole API name matches, and a longer name that contains it does not", () => {
    expect(found("let s = UIScreen.main.scale")).toContainEqual([
      "screen-main",
      "UIScreen.main",
      "hit",
    ]);
    expect(found("let x = isPadded").map(([, find]) => find)).not.toContain("isPad");
    expect(found("Text(x).padding(4)").map(([, find]) => find)).not.toContain(".pad");
  });

  test("an Objective-C spelling matches", () => {
    expect(found("CGFloat s = [UIScreen mainScreen].scale;").map(([category]) => category)).toEqual(
      ["screen-main"],
    );
  });

  test("a commented-out line has no match", () => {
    expect(found("  // let s = UIScreen.main.scale")).toEqual([]);
  });
});

describe("scan", () => {
  test("a specific API becomes one numbered hit per line, a common word becomes a clue", async () => {
    expect(await scan(draft())).toBe(0);

    const { hits, clues } = readScan();
    expect(hits).toEqual([
      {
        id: "H1",
        file: "Settings.swift",
        line: 2,
        text: "if traitCollection.userInterfaceIdiom == .pad {",
        categories: ["idiom-size-class"],
      },
    ]);
    expect(clues).toContainEqual({
      file: "Settings.swift",
      category: "containers",
      find: "VStack",
      lines: [3],
      count: 1,
    });
  });

  test("a screens run reads only the screens' files", async () => {
    write(join(appDir, "Other.swift"), "let s = UIScreen.main.scale\n");

    await scan(draft());

    expect(readScan().hits.map((hit) => hit.file)).toEqual(["Settings.swift"]);
  });

  test("a ready run searches the whole app for the app-wide categories only, skipping Pods", async () => {
    write(join(appDir, "Info.plist"), "<key>UIRequiresFullScreen</key>\n");
    write(join(appDir, "Pods", "X", "Info.plist"), "<key>UIRequiresFullScreen</key>\n");

    await scan(draft({ mode: "ready", units: [] }));

    expect(readScan().hits.map(({ file, categories }) => [file, categories])).toEqual([
      ["Info.plist", ["project-setup"]],
    ]);
  });

  test("a screen file that is not there stops the scan and names it", async () => {
    expect(await scan(draft({ units: [{ name: "Home", files: ["Home.swift"] }] }))).toBe(1);
  });
});

describe("AuditSchema", () => {
  const errors = (over: object) =>
    AuditSchema.safeParse(finished({ issues: [{ ...issue, ...over }] })).error?.issues.map(
      ({ message }) => message,
    );

  test("an unsure issue needs a question, and a question needs two choices", () => {
    expect(errors({ sure: "low" })).toEqual(["sure: low needs a question"]);
    expect(errors({ question: "Keep it?", choices: ["yes"] })).toEqual([
      "a question needs at least two choices, the recommended one first",
    ]);
  });

  test("a ready run names no screens, and a screens run needs one", () => {
    const errorsOf = (audit: object) =>
      AuditSchema.safeParse(audit).error?.issues.map(({ message }) => message);

    expect(errorsOf(draft({ mode: "ready" }))).toEqual(["a ready run has no units"]);
    expect(errorsOf(draft({ units: [] }))).toEqual(["a screens run needs at least one unit"]);
  });
});

describe("checkDuoAudit", () => {
  beforeEach(() => scan(draft()));

  test("an audit that answers every hit and category passes", async () => {
    expect(await check(finished())).toEqual([]);
  });

  test("a hit may be dismissed with a reason instead", async () => {
    const audit = finished({
      issues: [],
      clean: { Settings: SCREEN_CATEGORIES },
      dismissed: [{ hits: ["H1"], reason: "analytics only" }],
    });

    expect(await check(audit, { approved: 0, rejected: 0 })).toEqual([]);
  });

  test.each<[string, object, string]>([
    [
      "an unanswered hit",
      { issues: [{ ...issue, hits: [] }] },
      "H1 Settings.swift:2 is neither in an issue's hits nor dismissed",
    ],
    [
      "a hit id the scan never printed",
      { dismissed: [{ hits: ["H9"], reason: "x" }] },
      "H9 is not in the scan",
    ],
    [
      "code that is not in the file",
      { issues: [{ ...issue, code: "isPad()" }] },
      "settings-idiom-1: its code is not in Settings.swift; copy the exact text",
    ],
    [
      "an unknown screen",
      {
        issues: [
          { ...issue, screen: "Nope" },
          { ...issue, id: "b" },
        ],
      },
      'settings-idiom-1: screen "Nope" is not a unit or "app"',
    ],
    [
      "two issues with one id",
      { issues: [issue, issue] },
      "settings-idiom-1 is used by more than one issue",
    ],
    [
      "an approved question with no answer",
      { issues: [{ ...issue, question: "Which?", choices: ["a", "b"] }] },
      "settings-idiom-1 is approved but its question has no answer",
    ],
  ])("%s fails", async (_label, over, message) => {
    expect(await check(finished(over))).toContain(message);
  });

  test("a category with no issue, clean mark or reason fails", async () => {
    const clean = { Settings: SCREEN_CATEGORIES.filter((name) => name !== "bars") };

    expect(await check(finished({ clean }))).toEqual([
      "Settings has no answer for: bars. Add an issue, list it under clean, or under notChecked with a reason",
    ]);
    expect(
      await check(
        finished({
          clean,
          notChecked: [{ unit: "Settings", category: "bars", reason: "needs a device" }],
        }),
      ),
    ).toEqual([]);
  });

  test("an issue answers its category for each other screen of the run it affects", async () => {
    const units = [
      { name: "Settings", files: ["Settings.swift"] },
      { name: "Profile", files: ["Settings.swift"] },
    ];
    const clean = SCREEN_CATEGORIES.filter((category) => category !== "idiom-size-class");
    const audit = (affects: string[]) =>
      finished({
        units,
        issues: [{ ...issue, affects }],
        clean: { Settings: clean, Profile: clean },
      });

    expect(await check(audit(["Profile"]))).toEqual([]);
    expect(await check(audit([]))).toEqual([
      "Profile has no answer for: idiom-size-class. Add an issue, list it under clean, or under notChecked with a reason",
    ]);
  });

  test("an issue may not change a screen outside the run", async () => {
    expect(await check(finished({ issues: [{ ...issue, affects: ["Home"] }] }))).toEqual([
      'settings-idiom-1 affects "Home", which is not in this run: keep the old helper for it and name it in keepsOld',
    ]);
  });

  test("an old helper kept for other screens must be in the file it names", async () => {
    write(join(appDir, "Device.swift"), "func isPad() -> Bool { true }\n");
    const keeping = (symbol: string) =>
      finished({
        issues: [{ ...issue, keepsOld: { file: "Device.swift", symbol, usedBy: ["Home"] } }],
      });

    expect(await check(keeping("isPad"))).toEqual([]);
    expect(await check(keeping("isTablet"))).toEqual([
      "settings-idiom-1: keepsOld names isTablet, which is not in Device.swift",
    ]);
  });

  test("a design frame the audit never names fails", async () => {
    write(join(dir, "artifacts", "design", "figma--settings.png"), "x");

    expect(await check(finished())).toEqual(["design frame figma--settings.png is not in frames"]);
    expect(
      await check(
        finished({
          frames: [{ frame: "figma--settings.png", screen: "Settings", pose: null, findings: [] }],
        }),
      ),
    ).toEqual([]);
  });

  test("a reply whose counts differ from the file fails", async () => {
    expect(await check(finished(), { approved: 3, rejected: 0 })).toEqual([
      "the reply says 3 approved and 0 rejected; the file has 1 and 0",
    ]);
  });
});

describe("report", () => {
  test("shows each issue as a tick box, unticked when rejected, with its question", () => {
    const audit = AuditSchema.parse(
      finished({
        issues: [
          issue,
          {
            ...issue,
            id: "settings-idiom-2",
            approved: false,
            question: "Keep it?",
            choices: ["drop", "keep"],
          },
        ],
      }),
    );

    const report = renderReport(audit);

    expect(report).toContain("- [x] **settings-idiom-1** · major · idiom-size-class:");
    expect(report).toContain("- [ ] **settings-idiom-2**");
    expect(report).toContain("Keep it? (1) drop (recommended) · (2) keep");
  });

  test("ends each line with one full stop, whatever the issue's text ends with", () => {
    const audit = AuditSchema.parse(
      finished({ issues: [{ ...issue, choice: "Delete it.", why: "Nothing reads it." }] }),
    );

    expect(renderReport(audit)).toContain("- Fix: Delete it. Why: Nothing reads it.\n");
  });

  test("says which screens stay on the old helper", () => {
    const keepsOld = { file: "Device.swift", symbol: "isPad", usedBy: ["Home", "Profile"] };

    expect(
      renderReport(AuditSchema.parse(finished({ issues: [{ ...issue, keepsOld }] }))),
    ).toContain("- Old version stays: `isPad` in `Device.swift`, for Home, Profile");
  });

  test("a ready report with no issue says the app is ready", () => {
    const audit: Audit = AuditSchema.parse(draft({ mode: "ready", units: [] }));

    expect(renderReport(audit)).toContain("The app is ready for the iOS 27.1 SDK.");
  });

  test("refuses to write while the audit has problems", async () => {
    await scan(draft());
    write(auditPath, JSON.stringify(finished({ issues: [] })));

    expect(
      await main(["report", "--audit", auditPath, "--scan", scanPath, "--out", reportPath]),
    ).toBe(1);
    expect(readFileSync(reportPath, "utf8")).toBe("# report\n");
  });
});

test("the stage's reply needs whole counts", () => {
  expect(DuoAuditOutputSchema.safeParse({ approved: 1.5, rejected: 0 }).success).toBe(false);
});

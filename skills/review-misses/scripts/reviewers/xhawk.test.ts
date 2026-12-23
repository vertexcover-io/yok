import { describe, expect, test } from "bun:test";
import type { PRComment, PRDiscussion } from "@yok/sdk";
import { collectComments } from "./index.ts";
import { readXhawk } from "./xhawk.ts";

const COMMIT = "afa2a5b11519273ab1e89377c338dd5ce41da763";
const AT = "2026-11-30T10:00:00Z";

const badge = (kind: "severity" | "category", name: string): string =>
  `<picture><img alt="${name}" src="https://xhawk.ai/review/v3/${kind}/${name.toLowerCase()}.svg" align="absmiddle"></picture>`;

const lineBody = (severity: string, title: string): string =>
  `${badge("severity", severity)} ${badge("category", "Correctness")}\n\n**${title}**\n\nThis diff is fed to \`parseChangedLines\`.\n\n<sub>Reviewed by [XHawk](https://app.xhawk.ai) for commit [\`afa2a5b\`](https://github.com/o/r/commit/${COMMIT})</sub>`;

const OFF_DIFF = `<!-- xhawk-ai:off-diff-findings -->
## Findings Outside the Diff

<details>
<summary>${badge("severity", "High")} ${badge("category", "Security")} <strong>Isolate HTML artifacts before adding authenticated GitHub writes</strong> — <code>packages/server/src/viewer.html:1006</code></summary>
<br>

**Bug:** artifacts run with the viewer's origin.

</details>

<details>
<summary>Fix with agent prompt</summary>
Open the file and fix it.
</details>`;

const note = (id: string, body: string, createdAt = AT): PRComment => ({
  id,
  author: "bot",
  trusted: false,
  byYok: false,
  body,
  url: "",
  createdAt,
});

const thread = (path: string, comments: PRComment[]): PRDiscussion["threads"][number] => ({
  id: `T_${path}`,
  path,
  line: 60,
  startLine: null,
  originalLine: 58,
  side: "new",
  onFile: false,
  originalCommit: COMMIT,
  diffHunk: "",
  outdated: false,
  resolved: false,
  comments,
});

const DISCUSSION: PRDiscussion = {
  threads: [
    thread("metrics/coverage.ts", [
      note("11", lineBody("Medium", "Force machine-readable git diff paths")),
      note("12", "Thanks, will do"),
    ]),
    thread("src/low.ts", [note("13", lineBody("Low", "Rename it"))]),
  ],
  comments: [note("CID", OFF_DIFF), note("C2", "Looks good to me")],
  reviews: [
    { ...note("R1", `${badge("severity", "High")} summary of the review`), state: "COMMENTED" },
  ],
};

describe("xhawk adapter", () => {
  test("SC9821: line comments and off-diff findings come back in the shared shape; replies, people, summaries and the agent prompt give nothing, and Low is dropped", () => {
    const all = readXhawk(DISCUSSION);
    expect(all.map((comment) => comment.id)).toEqual(["xhawk-11", "xhawk-13", "xhawk-CID-1"]);

    const kept = collectComments(DISCUSSION, ["xhawk"]);
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.value).toEqual([
      {
        id: "xhawk-11",
        source: "xhawk",
        title: "Force machine-readable git diff paths",
        body: "**Force machine-readable git diff paths**\n\nThis diff is fed to `parseChangedLines`.",
        severity: "Medium",
        category: "Correctness",
        path: "metrics/coverage.ts",
        line: 58,
        reviewedCommit: COMMIT,
      },
      {
        id: "xhawk-CID-1",
        source: "xhawk",
        title: "Isolate HTML artifacts before adding authenticated GitHub writes",
        body: "**Bug:** artifacts run with the viewer's origin.",
        severity: "High",
        category: "Security",
        path: "packages/server/src/viewer.html",
        line: 1006,
        reviewedCommit: COMMIT,
      },
    ]);
  });

  test("SC9822: an unknown reviewer name is refused naming yok's adapters", () => {
    expect(collectComments(DISCUSSION, ["ghost"])).toEqual({
      ok: false,
      error: "no reviewer adapter ghost; yok has xhawk",
    });
  });

  test.each([
    "$(touch pwned).ts",
    "a.ts; rm -rf x",
    "../secrets.env",
    "/etc/passwd",
    "a b.ts",
    "`id`",
    "-rf",
    "a/../b.ts",
    "it's.ts",
  ])("a finding whose path is %p keeps its text but loses the path", (path) => {
    const forged = OFF_DIFF.replace("packages/server/src/viewer.html", path);
    const found = collectComments({ ...DISCUSSION, threads: [], comments: [note("CID", forged)] }, [
      "xhawk",
    ]);
    if (!found.ok) throw new Error(found.error);
    expect(found.value.map((comment) => [comment.id, comment.path, comment.line])).toEqual([
      ["xhawk-CID-1", null, null],
    ]);
  });

  test.each([
    ".github/workflows/ci.yml",
    ".claude/settings.json",
    "src/app/[id]/page.tsx",
    "src/(g)/a.ts",
  ])("a finding whose path is %p keeps its path and line", (path) => {
    const named = OFF_DIFF.replace("packages/server/src/viewer.html", path);
    const found = collectComments({ ...DISCUSSION, threads: [], comments: [note("CID", named)] }, [
      "xhawk",
    ]);
    if (!found.ok) throw new Error(found.error);
    expect(found.value.map((comment) => [comment.path, comment.line])).toEqual([[path, 1006]]);
  });
});

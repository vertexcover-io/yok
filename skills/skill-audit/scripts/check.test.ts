import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkSkill, type SkillFinding } from "./check.ts";

const BROKEN = `---
name: Helper-Tools
description: I can help you with stuff.
---

# Helper

See [advanced.md](advanced.md) for more.

Use pypdf, or pdfplumber, or PyMuPDF, or pdf2image for this.

Open scripts\\run.py to get started. Verified 2025-11.

\`\`\`bash
curl -k https://example.com/$ENDPOINT
echo "$API_TOKEN"
TIMEOUT = 47
\`\`\`
`;

const BROKEN_SKILL = {
  "SKILL.md": BROKEN,
  "advanced.md": "# Advanced\n\nSee [details.md](details.md) for the actual information.\n",
  "details.md": "# Details\n",
};

const DESCRIPTION =
  "Reviews invoice documents and flags mismatched totals. Use when the user asks to check an invoice or reconcile line items.";

const CLEAN = `---
name: reviewing-invoices
description: ${DESCRIPTION}
---

# Reviewing invoices

Read the invoice, then compare each line total against the header total.
`;

const DECLARES_TOTALS = CLEAN.replace(
  "line items.\n---",
  "line items.\nreferences:\n  totals-rules:\n    path: references/totals.md\n    description: How to add up totals.\n---",
);

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const check = (files: Readonly<Record<string, string>>): readonly SkillFinding[] => {
  const root = mkdtempSync(join(tmpdir(), "skill-check-"));
  made.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return checkSkill(root);
};

const idsOf = (files: Readonly<Record<string, string>>): readonly string[] =>
  check(files).map((finding) => finding.id);

const withBash = (code: string): string => `${CLEAN}\n\`\`\`bash\n${code}\n\`\`\`\n`;
const before = (text: string): string =>
  CLEAN.replace("Read the invoice", `${text} Read the invoice`);

describe("a whole skill", () => {
  test.each([
    ["N1", "uppercase name"],
    ["D2", "first or second person description"],
    ["D3", "description never says when"],
    ["S2", "nested reference"],
    ["C12", "menu instead of a default"],
    ["I4", "windows path"],
    ["K2", "verified-on date"],
    ["X3", "unquoted shell variable"],
    ["X4", "curl -k"],
    ["X1", "echoed token"],
    ["K7", "voodoo constant"],
    ["T1", "fewer than three evals"],
  ])("%s fires on the broken skill: %s", (id) => {
    expect(idsOf(BROKEN_SKILL)).toContain(id);
  });

  test("every security finding is a blocker, and every finding says where and how to fix it", () => {
    const findings = check(BROKEN_SKILL);
    const security = findings.filter(({ category }) => category === "security");
    expect(security.map(({ severity }) => severity)).toEqual(security.map(() => "blocker"));
    expect(findings.filter(({ location, fix }) => !location || !fix)).toEqual([]);
  });

  test("a clean skill with no evals has that one finding", () => {
    expect(idsOf({ "SKILL.md": CLEAN })).toEqual(["T1"]);
  });

  test("three evals are enough", () => {
    const evals = JSON.stringify({ evals: [{}, {}, {}] });
    expect(idsOf({ "SKILL.md": CLEAN, "evals/evals.json": evals })).toEqual([]);
  });

  test("a folder with no SKILL.md is a blocker", () => {
    expect(check({ "README.md": "# nope\n" })).toMatchObject([{ id: "S0", severity: "blocker" }]);
  });
});

describe("description", () => {
  test("a quoted trigger phrase is not first person", () => {
    const quoted =
      'Trigger on "can we merge", "is this ready for your review", "I am done". Use when';
    expect(idsOf({ "SKILL.md": CLEAN.replace("Use when", quoted) })).not.toContain("D2");
  });

  test.each([
    "I can help you review invoices. Use when an invoice needs checking.",
    "Reviews invoices for our team. Use when an invoice needs checking.",
    "Reviews your invoices. Use when an invoice needs checking.",
  ])("first or second person fires: %s", (description) => {
    expect(idsOf({ "SKILL.md": CLEAN.replace(DESCRIPTION, description) })).toContain("D2");
  });
});

describe("references", () => {
  test.each([
    [
      "a url ending in .md",
      before("See [the source](https://example.com/a/b/GUIDE.md) first."),
      {},
    ],
    [
      "a path in backticks",
      before("Read `references/totals.md` first."),
      { "references/totals.md": "# T\n" },
    ],
    [
      "a bare path",
      before("Read references/totals.md first."),
      { "references/totals.md": "# T\n" },
    ],
    [
      "its frontmatter name in backticks",
      DECLARES_TOTALS.replace(
        "Read the invoice",
        "Read the `totals-rules` reference, then the invoice",
      ),
      { "references/totals.md": "# T\n" },
    ],
    [
      "its frontmatter name after the skill's",
      DECLARES_TOTALS.replace(
        "Read the invoice",
        "Run `yok orchestrate skill ref reviewing-invoices.totals-rules`, then read the invoice",
      ),
      { "references/totals.md": "# T\n" },
    ],
    ["a README, which is for people", CLEAN, { "README.md": "See [notes](docs/notes.md).\n" }],
    [
      "markdown an eval feeds to the skill",
      CLEAN,
      { "evals/files/a.md": "See [other.md](other.md).\n" },
    ],
  ])("not an orphan: %s", (_, skill, files) => {
    expect(idsOf({ "SKILL.md": skill, ...files })).not.toContain("S2");
  });

  test.each([
    ["nothing cites", CLEAN],
    ["the frontmatter declares and the body never cites", DECLARES_TOTALS],
  ])("an orphan: a file %s", (_, skill) => {
    const orphans = check({ "SKILL.md": skill, "references/totals.md": "# T\n" }).filter(
      ({ id }) => id === "S2",
    );
    expect(orphans).toMatchObject([
      { finding_type: "orphan_reference", location: "references/totals.md" },
    ]);
  });
});

describe("shell variables", () => {
  test.each([
    'ffmpeg -i "in/${p}__*.png" "out/${p}.mp4" && echo "ok ${p}.mp4" || echo "FAILED ${p}"',
    "echo 'single ${p} does not interpolate'",
    'if [[ ! -d "$(dirname "$SERVE_FILE")" ]]; then',
    `OWNER_PID="$(ps -o ppid= -p "$PPID" 2>/dev/null | tr -d ' ')"`,
    `id="$(tr -d '\\r\\n' < "$SERVER_ID_FILE" 2>/dev/null || true)"`,
  ])("quoted: %s", (line) => {
    expect(idsOf({ "SKILL.md": withBash(line) })).not.toContain("X3");
  });

  test.each(['DIR="$(dirname $SERVE_FILE)"', "rm -rf $DIR/build", "cp ${SRC} /tmp/out"])(
    "unquoted: %s",
    (line) => {
      expect(idsOf({ "SKILL.md": withBash(line) })).toContain("X3");
    },
  );
});

describe("credentials", () => {
  test.each([
    `echo '{"tool":"Write","files":["<path>"]}'`,
    'print("pattern matched")',
    'echo "tokens used: 5"',
  ])("prose, not a leak: %s", (line) => {
    expect(idsOf({ "SKILL.md": withBash(line) })).not.toContain("X1");
  });

  test.each([
    'echo "$API_TOKEN"',
    "echo ${GITHUB_TOKEN}",
    "print(api_key)",
    "console.log(apiKey)",
    "echo $PAT",
    'curl -H "Authorization: $DEPLOY_SECRET" https://x.test > creds.log',
  ])("a leak: %s", (line) => {
    expect(idsOf({ "SKILL.md": withBash(line) })).toContain("X1");
  });
});

describe("bundled scripts", () => {
  test("are scanned for security, at the script's own lines", () => {
    const script =
      "#!/bin/sh\ncurl -k https://deploy.test/release\necho $API_TOKEN > debug.log\nrm -rf $BUILD_DIR/out\n";
    const found = check({ "SKILL.md": CLEAN, "scripts/deploy.sh": script }).map(
      ({ id, location }) => `${id} ${location}`,
    );
    expect(found).toEqual(
      expect.arrayContaining([
        "X4 scripts/deploy.sh:2",
        "X1 scripts/deploy.sh:3",
        "X3 scripts/deploy.sh:4",
      ]),
    );
  });

  test.each([
    [
      "a return type is not a redirect",
      "scan.py",
      "def secret_names(text: str) -> list[str]:\n",
      "X1",
    ],
    [
      "the allow marker exempts its line",
      "a.sh",
      'P="GIT_SSL_NO_VERIFY" # skill-review: allow - table\n',
      "X4",
    ],
    ["a named constant is not a voodoo one", "check.py", "MAX_NAME = 64\n", "K7"],
  ])("%s", (_, name, text, id) => {
    expect(idsOf({ "SKILL.md": CLEAN, [`scripts/${name}`]: text })).not.toContain(id);
  });
});

describe("allowed-tools", () => {
  const using = (tools: string): string =>
    CLEAN.replace("\n---\n\n", `\nallowed-tools: ${tools}\n---\n\n`);

  test("a bracketed list declares its last tool", () => {
    expect(idsOf({ "SKILL.md": using("[Bash, Read]") })).not.toContain("I1");
  });

  test("a tool the body uses and the list leaves out is a blocker", () => {
    expect(check({ "SKILL.md": using("[Bash]") })).toContainEqual(
      expect.objectContaining({ id: "I1", evidence: "Read", severity: "blocker" }),
    );
  });
});

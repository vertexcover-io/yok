// The mechanical half of the skill-audit rubric: same input, same findings, no model judgment.
//   check.ts SKILL_PATH          a summary for people
//   check.ts SKILL_PATH --json   the findings as JSON
// Exits 1 when a blocker fires, so CI can gate on it.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { SkillAuditOutput } from "./audit.ts";

export type SkillFinding = SkillAuditOutput["findings"][number];
type Severity = SkillFinding["severity"];
type NumberedLine = Readonly<{ number: number; text: string }>;
type Frontmatter = Readonly<Record<string, string>>;

const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const MAX_BODY_LINES = 500;
const TOC_REQUIRED_OVER = 100;
const EVIDENCE_CHARS = 160;

const VAGUE_NAMES = [
  "helper",
  "helpers",
  "utils",
  "util",
  "tools",
  "data",
  "files",
  "misc",
  "stuff",
];
const RESERVED = ["anthropic", "claude"];
const LAZY_FILENAMES = /^(doc|file|page|notes?|temp|tmp|untitled|new)[-_]?\d*\.md$/i;

const FIRST_PERSON = /\b(I|I'm|I'll|we|we'll|our)\b/i;
const SECOND_PERSON = /\byou(r|'ll|'re)?\b/i;
// A trigger list quotes what a user says, and "can we merge" is first person by construction.
// Person is a property of the skill's own prose, so quoted words come out before the test.
const QUOTED_SPAN = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’/g;

const WINDOWS_PATH = /[\w.-]+\\[\w.-]+\.(md|py|sh|json|ts|tsx|js)/;
const TIME_SENSITIVE =
  /\b(as of|before|after|until|since)\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|q[1-4]|20\d\d)/i;
const SPEC_SMELL = /\bverified\s+20\d\d[-/]\d\d\b|\blast checked\s+20\d\d\b/i;
const HARDCODED_ID = /\b(?:[0-9a-f]{24,}|\d{12,})\b/;
const MENU =
  /\bor\b[^.\n]{0,40}\bor\b[^.\n]{0,40}\bor\b|\b(both|either) (work|works|are fine|is fine|options?)\b|\byou (can|could) (use|pick|choose) [^.\n]{0,30}\bor\b/i;

const INSECURE = [
  /curl\s[^\n|]*(-k\b|--insecure)/i,
  /verify\s*=\s*False/i,
  /rejectUnauthorized\s*:\s*false/i,
  /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0/i,
  /GIT_SSL_NO_VERIFY/i, // skill-review: allow - this is the pattern table itself
];
const SECRET_PARTS = ["token", "secret", "password", "passwd", "credential", "credentials", "pat"];
const SECRET_PAIRS = ["api key", "private key", "access key", "secret key"];
const PRINTER = /\b(?:echo|print|printf|console\.log)\b/;
// The sigil of `$VAR` or `${VAR}` is captured, since it is one sign that a word is a variable.
const NAME_REF = /(\$\{?)?\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
// A real leak writes the secret somewhere durable. /dev/null and file descriptors (2>, 2>&1)
// carry nothing, and `->` and `=>` are types and functions, not redirects.
const WRITE_TARGET = /(?<![\d=<>-])>>?\s*(?!\/dev\/null|&\d)\S+|\|\s*tee\b/;
const SCRIPT_SUFFIXES = [".py", ".sh", ".js", ".ts"];
const SHELL_LANGS = ["bash", "sh", "shell", "zsh", "console", "text"];
const TEST_FOLDERS = ["evals", "tests", "__tests__", "fixtures", "__pycache__"];
const TEST_FILENAME = /(^|[._-])(test|tests|spec)([._-]|$)/i;
// Deliberately bad code says so on its own line, so the exemption is visible where it applies.
const ALLOW_LINE = /skill-review:\s*allow\b/;

const VAR_REF = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/y;
const VOODOO = /^\s*([A-Z][A-Z0-9_]{2,})\s*[:=]\s*(\d+)\s*$/;

// Local links only: a URL that ends in .md is a citation, not a bundled file.
const MD_LINK = /\[[^\]]*\]\((?!\w+:\/\/)([^)#][^)]*\.md)\)/g;
const MD_MENTION = /[\w./-]*[\w.-]+\.md\b/g;
const URL = /\w+:\/\/\S+/g;
const FENCE = /^```([a-zA-Z0-9_+-]*)\s*$/;
const TOOLS = /\b(Bash|Read|Write|Edit|Glob|Grep|WebFetch|WebSearch|Agent|Task)\b/g;

const cut = (text: string): string => {
  const flat = text.trim().split(/\s+/).join(" ");
  return flat.length > EVIDENCE_CHARS ? `${flat.slice(0, EVIDENCE_CHARS - 1)}…` : flat;
};

const finding = (
  id: string,
  category: string,
  finding_type: string,
  severity: Severity,
  location: string,
  evidence: string,
  fix: string,
): SkillFinding => ({
  id,
  category,
  finding_type,
  severity,
  location,
  evidence: cut(evidence),
  fix,
  deterministic: true,
});

const read = (path: string): string => readFileSync(path, "utf8");

const splitLines = (text: string): readonly string[] => {
  const lines = text.split(/\r\n|\r|\n/);
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
};

const numbered = (text: string, offset = 0): readonly NumberedLine[] =>
  splitLines(text).map((line, i) => ({ number: offset + i + 1, text: line }));

const capturesOf = (text: string, pattern: RegExp, group: number): readonly string[] =>
  [...text.matchAll(pattern)].map((match) => match[group] ?? "");

const isTestData = (path: string): boolean => {
  const file = basename(path);
  return (
    path.split("/").some((part) => TEST_FOLDERS.includes(part)) ||
    TEST_FILENAME.test(file.slice(0, file.length - extname(file).length))
  );
};

const listFiles = (root: string): readonly string[] =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => statSync(join(root, path), { throwIfNoEntry: false })?.isFile())
    .sort();

// Flat `key: value` lines; an indented block is joined into its key's value.
const parseFrontmatter = (block: string): Frontmatter => {
  const entries: [string, string[]][] = [];
  for (const line of splitLines(block)) {
    const [, key, value] = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line) ?? [];
    if (key !== undefined) entries.push([key, [value ?? ""]]);
    else if (line.trim()) entries.at(-1)?.[1].push(line.trim());
  }
  return Object.fromEntries(
    entries.map(([key, parts]) => [
      key,
      parts
        .join(" ")
        .trim()
        .replace(/^["']+|["']+$/g, ""),
    ]),
  );
};

const splitSkill = (
  raw: string,
): Readonly<{ frontmatter: Frontmatter | undefined; body: string; offset: number }> => {
  const [whole, block] = /^---\n([\s\S]*?)\n---\n?/.exec(raw) ?? [];
  if (whole === undefined) return { frontmatter: undefined, body: raw, offset: 0 };
  return {
    frontmatter: parseFrontmatter(block ?? ""),
    body: raw.slice(whole.length),
    offset: whole.split("\n").length - 1,
  };
};

const checkName = (name: string): readonly SkillFinding[] => {
  const at = "SKILL.md:name";
  if (!name)
    return [
      finding(
        "N1",
        "convention",
        "missing_name",
        "blocker",
        "SKILL.md:2",
        "(no name)",
        "Add a `name` field.",
      ),
    ];
  const lower = name.toLowerCase();
  return [
    ...(name.length > MAX_NAME
      ? [
          finding(
            "N1",
            "convention",
            "name_too_long",
            "blocker",
            at,
            `${name.length} chars`,
            `Trim to ${MAX_NAME} characters or fewer.`,
          ),
        ]
      : []),
    ...(/^[a-z0-9-]+$/.test(name)
      ? []
      : [
          finding(
            "N1",
            "convention",
            "name_bad_charset",
            "blocker",
            at,
            name,
            "Use lowercase letters, digits and hyphens only.",
          ),
        ]),
    ...(RESERVED.some((word) => lower.includes(word))
      ? [
          finding(
            "N1",
            "convention",
            "name_reserved_word",
            "blocker",
            at,
            name,
            'Remove the reserved words "anthropic" and "claude".',
          ),
        ]
      : []),
    ...(VAGUE_NAMES.includes(lower.split("-").at(-1) ?? "")
      ? [
          finding(
            "N3",
            "convention",
            "name_vague",
            "major",
            at,
            name,
            "Name the activity, not a bucket. Prefer gerund form.",
          ),
        ]
      : []),
    ...(name.includes("<")
      ? [
          finding(
            "N1",
            "convention",
            "name_has_xml",
            "blocker",
            at,
            name,
            "Remove angle-bracket tags from the name.",
          ),
        ]
      : []),
  ];
};

const checkDescription = (description: string): readonly SkillFinding[] => {
  const at = "SKILL.md:description";
  if (!description)
    return [
      finding(
        "D1",
        "description",
        "missing_description",
        "blocker",
        "SKILL.md:3",
        "(no description)",
        "Add a description saying what the skill does and when to use it.",
      ),
    ];
  const ownWords = description.replace(QUOTED_SPAN, " ");
  return [
    ...(description.length > MAX_DESCRIPTION
      ? [
          finding(
            "D1",
            "description",
            "description_too_long",
            "blocker",
            at,
            `${description.length} chars`,
            `Trim to ${MAX_DESCRIPTION} characters.`,
          ),
        ]
      : []),
    ...(description.includes("<") && description.includes(">")
      ? [
          finding(
            "D1",
            "description",
            "description_has_xml",
            "blocker",
            at,
            description,
            "Remove angle-bracket tags from the description.",
          ),
        ]
      : []),
    ...(FIRST_PERSON.test(ownWords) || SECOND_PERSON.test(ownWords)
      ? [
          finding(
            "D2",
            "description",
            "description_not_third_person",
            "blocker",
            at,
            description,
            'Write in third person. "Reviews X", not "I can help you review X".',
          ),
        ]
      : []),
    ...(/\b(use|trigger|when|whenever|before|after)\b/i.test(description)
      ? []
      : [
          finding(
            "D3",
            "description",
            "description_missing_when",
            "blocker",
            at,
            description,
            "State when to use it, not only what it does.",
          ),
        ]),
  ];
};

const checkFrontmatter = (
  frontmatter: Frontmatter | undefined,
  raw: string,
): readonly SkillFinding[] => {
  if (frontmatter === undefined) {
    const first = raw.trim() ? (splitLines(raw)[0] ?? "") : "(empty file)";
    return [
      finding(
        "N1",
        "convention",
        "missing_frontmatter",
        "blocker",
        "SKILL.md:1",
        first,
        "Add YAML frontmatter with `name` and `description`.",
      ),
    ];
  }
  return [...checkName(frontmatter.name ?? ""), ...checkDescription(frontmatter.description ?? "")];
};

const checkBody = (body: string, offset: number): readonly SkillFinding[] => {
  const lines = numbered(body, offset);
  const perLine = lines.flatMap(({ number, text }) => {
    const at = `SKILL.md:${number}`;
    return [
      ...(WINDOWS_PATH.test(text)
        ? [
            finding(
              "I4",
              "integrity",
              "windows_path",
              "major",
              at,
              text,
              "Use forward slashes; backslash paths break on Unix.",
            ),
          ]
        : []),
      ...(TIME_SENSITIVE.test(text)
        ? [
            finding(
              "C4",
              "content",
              "time_sensitive",
              "major",
              at,
              text,
              'Move to an "Old patterns" section or state the rule without the date.',
            ),
          ]
        : []),
      ...(SPEC_SMELL.test(text)
        ? [
            finding(
              "K2",
              "cost",
              "spec_smell_verified_date",
              "major",
              at,
              text,
              "A verified-on date means this is a spec. Make it a script.",
            ),
          ]
        : []),
      ...(HARDCODED_ID.test(text) && !text.includes("```")
        ? [
            finding(
              "K2",
              "cost",
              "spec_smell_hardcoded_id",
              "minor",
              at,
              text,
              "Hardcoded IDs go stale. Look them up, or move to a script.",
            ),
          ]
        : []),
      ...(MENU.test(text)
        ? [
            finding(
              "C12",
              "content",
              "menu_not_default",
              "major",
              at,
              text,
              "Give one default plus a named condition for the alternative.",
            ),
          ]
        : []),
    ];
  });
  if (lines.length <= MAX_BODY_LINES) return perLine;
  return [
    finding(
      "S1",
      "structure",
      "body_too_long",
      "major",
      `SKILL.md:${offset + lines.length}`,
      `${lines.length} lines`,
      "Push reference material into files under references/.",
    ),
    ...perLine,
  ];
};

// A credential is always a variable: `$TOKEN`, `api_key`, `apiKey`, `GITHUB_TOKEN`. A bare
// lowercase word is prose, which is what separates a leak from `echo "<path>"`.
const isVariable = (name: string, hasSigil: boolean): boolean =>
  hasSigil ||
  name.includes("_") ||
  (/[A-Z]/.test(name) && name === name.toUpperCase()) ||
  /[a-z][A-Z]/.test(name);

// Compared part by part, so `PAT` inside "path" or "pattern" names no secret.
const isSecretName = (name: string): boolean => {
  const parts = name
    .split(/_|(?<=[a-z0-9])(?=[A-Z])/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  return parts.some(
    (part, i) => SECRET_PARTS.includes(part) || SECRET_PAIRS.includes(`${part} ${parts[i + 1]}`),
  );
};

const namesSecret = (text: string): boolean =>
  [...text.matchAll(NAME_REF)].some(
    ([, sigil, name = ""]) => isVariable(name, sigil !== undefined) && isSecretName(name),
  );

// Printed to stdout, or redirected somewhere durable.
const leaksCredential = (line: string): boolean => {
  if (PRINTER.test(line) && namesSecret(line)) return true;
  const target = WRITE_TARGET.exec(line);
  return target !== null && namesSecret(line.slice(0, target.index));
};

// Whether a variable sits outside every quoted span. Quote state is a stack, not a flag: `$( )`
// restarts quoting, so both inner `"` of `"$(dirname "$F")"` belong to a string of their own.
const hasUnquotedVariable = (line: string): boolean => {
  const stack: string[] = [];
  let i = 0;
  while (i < line.length) {
    const char = line.charAt(i);
    const top = stack.at(-1);
    if (top === "'") {
      if (char === "'") stack.pop();
      i += 1;
    } else if (char === "\\") {
      i += 2;
    } else if (line.startsWith("$(", i)) {
      stack.push("(");
      i += 2;
    } else if ((top === '"' && char === '"') || (top === "(" && char === ")")) {
      stack.pop();
      i += 1;
    } else if (char === '"' || char === "'") {
      stack.push(char);
      i += 1;
    } else {
      VAR_REF.lastIndex = i;
      if (top !== '"' && VAR_REF.test(line)) return true;
      i += 1;
    }
  }
  return false;
};

const scanSecurity = (
  lines: readonly NumberedLine[],
  file: string,
  isShell: boolean,
): readonly SkillFinding[] =>
  lines
    .filter(({ text }) => !ALLOW_LINE.test(text))
    .flatMap(({ number, text }) => {
      const at = `${file}:${number}`;
      return [
        ...(INSECURE.some((pattern) => pattern.test(text))
          ? [
              finding(
                "X4",
                "security",
                "tls_verification_disabled",
                "blocker",
                at,
                text,
                "Never disable certificate verification.",
              ),
            ]
          : []),
        ...(leaksCredential(text)
          ? [
              finding(
                "X1",
                "security",
                "credential_in_output",
                "blocker",
                at,
                text,
                'Keep credentials in the command environment: eval "$(auth --machine <scope>)" && <cmd>',
              ),
            ]
          : []),
        ...(isShell && !text.trimStart().startsWith("#") && hasUnquotedVariable(text)
          ? [
              finding(
                "X3",
                "security",
                "unquoted_shell_variable",
                "blocker",
                at,
                text,
                'Quote it: "$VAR". Unquoted values word-split.',
              ),
            ]
          : []),
      ];
    });

const scanFence = (
  lang: string,
  lines: readonly NumberedLine[],
  file: string,
): readonly SkillFinding[] => [
  ...scanSecurity(lines, file, SHELL_LANGS.includes(lang)),
  ...lines.flatMap(({ number, text }, i) => {
    const value = VOODOO.exec(text)?.[2];
    if (value === undefined || /^\s*(#|\/\/)/.test(lines[i - 1]?.text ?? "")) return [];
    return [
      finding(
        "K7",
        "cost",
        "voodoo_constant",
        "major",
        `${file}:${number}`,
        text,
        `Say why ${value}. If you cannot, the model cannot either.`,
      ),
    ];
  }),
];

const checkFences = (text: string, file: string, offset = 0): readonly SkillFinding[] => {
  const findings: SkillFinding[] = [];
  let open: Readonly<{ lang: string; lines: NumberedLine[] }> | undefined;
  for (const line of numbered(text, offset)) {
    if (open === undefined) {
      const lang = FENCE.exec(line.text)?.[1];
      if (lang !== undefined) open = { lang: (lang || "text").toLowerCase(), lines: [] };
    } else if (line.text.trim() === "```") {
      findings.push(...scanFence(open.lang, open.lines, file));
      open = undefined;
    } else {
      open.lines.push(line);
    }
  }
  return findings;
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The file names the body cites: as a link, in backticks, bare, or by the name the frontmatter's
// `references` gives it, written `NAME` or SKILL.NAME.
const citedFiles = (body: string, declared: string): ReadonlySet<string> =>
  new Set(
    [
      ...capturesOf(body, MD_LINK, 1),
      ...capturesOf(body.replace(URL, " "), MD_MENTION, 0),
      ...[...declared.matchAll(/([\w-]+):\s+path:\s*(\S+)/g)]
        .filter(([, name = ""]) =>
          new RegExp(`(?:\`|\\w\\.)${escapeRegExp(name)}(?![\\w-])`).test(body),
        )
        .map(([, , path = ""]) => path),
    ].map((path) => basename(path)),
  );

const checkReference = (
  path: string,
  text: string,
  cited: ReadonlySet<string>,
): readonly SkillFinding[] => {
  const name = basename(path);
  const lines = splitLines(text);
  // A README is for people; the agent never needs a way to it.
  const isReadme = name === "README.md";
  const nested = isReadme
    ? []
    : capturesOf(text, MD_LINK, 1).filter((link) => !cited.has(basename(link)));
  return [
    ...(LAZY_FILENAMES.test(name)
      ? [
          finding(
            "N4",
            "convention",
            "undescriptive_filename",
            "minor",
            path,
            name,
            "Name the file after its content, e.g. form_validation_rules.md.",
          ),
        ]
      : []),
    ...(cited.has(name) || isReadme
      ? []
      : [
          finding(
            "S2",
            "structure",
            "orphan_reference",
            "major",
            path,
            name,
            "Link it directly from SKILL.md, or delete it.",
          ),
        ]),
    ...nested.map((link) =>
      finding(
        "S2",
        "structure",
        "nested_reference",
        "major",
        path,
        link,
        "Keep references one level deep; nested files get partially read.",
      ),
    ),
    ...(lines.length > TOC_REQUIRED_OVER && !/contents/i.test(lines.slice(0, 30).join("\n"))
      ? [
          finding(
            "S3",
            "structure",
            "missing_toc",
            "minor",
            path,
            `${lines.length} lines`,
            "Add a Contents list so partial reads still show the full scope.",
          ),
        ]
      : []),
    ...checkFences(text, path),
  ];
};

const isReference = (path: string): boolean =>
  path.endsWith(".md") &&
  path !== "SKILL.md" &&
  (!path.includes("/") || path.startsWith("references/")) &&
  !isTestData(path);

const countEvals = (raw: string): number => {
  try {
    const data: unknown = JSON.parse(raw);
    const items = data !== null && typeof data === "object" && "evals" in data ? data.evals : data;
    return Array.isArray(items) ? items.length : 0;
  } catch {
    return 0;
  }
};

const checkTests = (root: string, files: readonly string[]): readonly SkillFinding[] => {
  const evals = files
    .filter((path) => /^(evals\/[^/]+|evals)\.json$/.test(path))
    .reduce((sum, path) => sum + countEvals(read(join(root, path))), 0);
  const code = files.filter((path) => SCRIPT_SUFFIXES.includes(extname(path)));
  const scripts = code.filter((path) => /^scripts\/[^/]+$/.test(path));
  const hasTests = code.some((path) => basename(path).toLowerCase().includes("test"));
  return [
    ...(evals < 3
      ? [
          finding(
            "T1",
            "tests",
            "insufficient_evals",
            "blocker",
            "evals/",
            `${evals} found`,
            "Write at least three evals. Build them before the prose, not after.",
          ),
        ]
      : []),
    ...(scripts.length > 0 && !hasTests
      ? [
          finding(
            "T8",
            "tests",
            "untested_script",
            "major",
            "scripts/",
            scripts.map((path) => basename(path)).join(", "),
            "A script that runs cleanly and returns the wrong answer is the worst failure mode.",
          ),
        ]
      : []),
  ];
};

// Test files and eval fixtures are left out: their bad code is input, not something the skill does.
const checkScripts = (root: string, files: readonly string[]): readonly SkillFinding[] =>
  files
    .filter((path) => SCRIPT_SUFFIXES.includes(extname(path)) && !isTestData(path))
    .flatMap((path) =>
      scanSecurity(numbered(read(join(root, path))), path, extname(path) === ".sh"),
    );

const checkTools = (frontmatter: Frontmatter, body: string): readonly SkillFinding[] => {
  const allowed = frontmatter["allowed-tools"] || frontmatter.allowed_tools;
  const declared = allowed?.split(/[,\s[\]]+/) ?? [];
  const used = allowed ? [...new Set(capturesOf(body, TOOLS, 0))].sort() : [];
  return [
    ...used
      .filter((tool) => !declared.includes(tool))
      .map((tool) =>
        finding(
          "I1",
          "integrity",
          "tool_not_allowed",
          "blocker",
          "SKILL.md",
          tool,
          `\`${tool}\` is used but missing from allowed-tools.`,
        ),
      ),
    ...[...new Set(capturesOf(body, /\bmcp__[a-zA-Z0-9_]+/g, 0))].map((tool) =>
      finding(
        "I2",
        "integrity",
        "mcp_tool_unqualified",
        "minor",
        "SKILL.md",
        tool,
        "Reference MCP tools as ServerName:tool_name so they resolve.",
      ),
    ),
  ];
};

const SEVERITIES: readonly Severity[] = ["blocker", "major", "minor"];

const compareFindings = (a: SkillFinding, b: SkillFinding): number =>
  SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const checkSkill = (root: string): readonly SkillFinding[] => {
  const skillMd = join(root, "SKILL.md");
  if (!existsSync(skillMd))
    return [
      finding(
        "S0",
        "structure",
        "no_skill_md",
        "blocker",
        root,
        "SKILL.md missing",
        "Every skill needs a SKILL.md at its root.",
      ),
    ];
  const raw = read(skillMd);
  const { frontmatter, body, offset } = splitSkill(raw);
  const files = listFiles(root);
  const cited = citedFiles(body, frontmatter?.references ?? "");
  return [
    ...checkFrontmatter(frontmatter, raw),
    ...checkBody(body, offset),
    ...checkFences(body, "SKILL.md", offset),
    ...files
      .filter(isReference)
      .flatMap((path) => checkReference(path, read(join(root, path)), cited)),
    ...checkTests(root, files),
    ...checkScripts(root, files),
    ...checkTools(frontmatter ?? {}, body),
  ].toSorted(compareFindings);
};

const summarize = (name: string, findings: readonly SkillFinding[]): string => {
  const [blockers, major, minor] = SEVERITIES.map(
    (severity) => findings.filter((found) => found.severity === severity).length,
  );
  return [
    `${name}: ${blockers} blockers, ${major} major, ${minor} minor`,
    ...findings.map(
      (found) =>
        `[${found.severity}] ${found.id} ${found.finding_type} (${found.location})\n  ${found.evidence}\n  -> ${found.fix}`,
    ),
    ...(findings.length === 0 ? ["Clean. Every judgment check still has to run."] : []),
  ].join("\n\n");
};

// `yok orchestrate skill run` imports this file and calls main; bun can also run it directly.
export const main = (argv: readonly string[]): number => {
  const path = argv.find((arg) => !arg.startsWith("--"));
  if (path === undefined) {
    console.error("usage: yok orchestrate skill run skill-audit.check SKILL_PATH [--json]");
    return 2;
  }
  const root = resolve(path);
  const findings = checkSkill(root);
  console.log(
    argv.includes("--json")
      ? JSON.stringify({ skill: basename(root), path: root, findings }, null, 2)
      : summarize(basename(root), findings),
  );
  return findings.some(({ severity }) => severity === "blocker") ? 1 : 0;
};

if (import.meta.main) process.exitCode = main(process.argv.slice(2));

// One <testcase> of a JUnit report. file is the case's own file attribute, else the nearest
// enclosing suite's; suites are the enclosing <testsuite> names, outermost first.
export type JunitCase = Readonly<{
  file: string | null;
  suites: readonly string[];
  classname: string;
  name: string;
  seconds: number;
  outcome: "pass" | "fail" | "skip";
  message: string;
}>;

const NAMED: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

export const decodeXml = (text: string): string =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, code: string) => {
    if (code.startsWith("#x")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    return NAMED[code] ?? whole;
  });

// A CDATA section, an element this reader keeps (open, close or self-closing), or text. Any
// other markup (<?xml?>, <properties>, <system-out>) matches none and is skipped.
const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)(testsuites|testsuite|testcase|failure|error|skipped)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const readAttributes = (raw: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    [...raw.matchAll(ATTRIBUTE)].map((m) => [m[1] ?? "", decodeXml(m[2] ?? m[3] ?? "")]),
  );

type Suite = Readonly<{ name: string; file: string | null }>;
type OpenCase = {
  attributes: Readonly<Record<string, string>>;
  outcome: JunitCase["outcome"];
  message: string;
};

const closeCase = (open: OpenCase, suites: readonly Suite[]): JunitCase => ({
  file: open.attributes.file ?? suites.findLast((suite) => suite.file !== null)?.file ?? null,
  suites: suites.map((suite) => suite.name),
  classname: open.attributes.classname ?? "",
  name: open.attributes.name ?? "",
  seconds: Number(open.attributes.time ?? 0) || 0,
  outcome: open.outcome,
  message: open.message.trim(),
});

export const readJunit = (xml: string): readonly JunitCase[] => {
  const cases: JunitCase[] = [];
  const suites: Suite[] = [];
  let open: OpenCase | null = null;
  let inFailure = false;
  for (const [, cdata, closing, tag, raw, selfClosing, text] of xml.matchAll(TOKEN)) {
    if (tag === undefined) {
      if (open !== null && inFailure) open.message += cdata ?? decodeXml(text ?? "");
      continue;
    }
    const attributes = readAttributes(raw ?? "");
    if (tag === "testsuite" && closing === "") {
      if (selfClosing === "")
        suites.push({ name: attributes.name ?? "", file: attributes.file ?? null });
    } else if (tag === "testsuite") {
      suites.pop();
    } else if (tag === "testcase" && closing === "") {
      open = { attributes, outcome: "pass", message: "" };
      if (selfClosing === "/") {
        cases.push(closeCase(open, suites));
        open = null;
      }
    } else if (tag === "testcase") {
      if (open !== null) cases.push(closeCase(open, suites));
      open = null;
    } else if (open !== null && closing === "" && tag === "skipped") {
      open.outcome = "skip";
    } else if (open !== null && closing === "") {
      open.outcome = "fail";
      open.message = attributes.message ?? "";
      inFailure = selfClosing === "";
      if (inFailure && open.message !== "") open.message += "\n";
    } else {
      inFailure = false;
    }
  }
  return cases;
};

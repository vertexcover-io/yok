// A node --test reporter that writes JUnit with each test's file, which node's own junit
// reporter leaves out. Pass it as --test-reporter=FILE_URL --test-reporter-destination=OUT.
import { relative } from "node:path";

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escapeXml = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);

const caseXml = ({ file, path, name, seconds, outcome, message }) => {
  const head = `<testcase file="${escapeXml(file)}" classname="${escapeXml(path.join(" > "))}" name="${escapeXml(name)}" time="${seconds}"`;
  if (outcome === "pass") return `    ${head}/>`;
  if (outcome === "skip") return `    ${head}><skipped/></testcase>`;
  return `    ${head}><failure message="${escapeXml(message.split("\n")[0])}">${escapeXml(message)}</failure></testcase>`;
};

// Each file keeps its own stack of open suite names, because events from several files
// interleave when node runs them at once.
export default async function* junit(source) {
  const open = new Map();
  const cases = [];
  for await (const event of source) {
    const data = event.data ?? {};
    const file = data.file === undefined ? "" : relative(process.cwd(), data.file);
    if (event.type === "test:start") {
      const stack = (open.get(file) ?? []).slice(0, data.nesting);
      open.set(file, [...stack, data.name]);
    }
    if (
      (event.type === "test:pass" || event.type === "test:fail") &&
      data.details?.type !== "suite"
    ) {
      const path = (open.get(file) ?? []).slice(0, data.nesting);
      const skipped = data.skip !== undefined || data.todo !== undefined;
      const error = data.details?.error;
      cases.push({
        file,
        path,
        name: data.name,
        seconds: (data.details?.duration_ms ?? 0) / 1000,
        outcome: skipped ? "skip" : event.type === "test:pass" ? "pass" : "fail",
        message: String(error?.cause?.message ?? error?.message ?? ""),
      });
    }
  }
  const failures = cases.filter((c) => c.outcome === "fail").length;
  yield `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n  <testsuite name="node" tests="${cases.length}" failures="${failures}">\n${cases.map(caseXml).join("\n")}\n  </testsuite>\n</testsuites>\n`;
}

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanLog, insertAfter, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

const AT = /^test at (?:file:\/\/)?(.+?):\d+:\d+$/;
const FAILED = /^✖ (.+?) \([\d.]+m?s\)$/;

// Only the recap after "✖ failing tests:" pairs a file with its test; the tree above it has no file.
const failuresFromLog = (log: string): readonly TestKey[] => {
  const lines = cleanLog(log).map((line) => line.trim());
  const start = lines.indexOf("✖ failing tests:");
  if (start === -1) return [];
  const keys = lines.slice(start + 1).flatMap((line, index, rest) => {
    const at = AT.exec(line);
    const failed = at === null ? null : FAILED.exec(rest[index + 1] ?? "");
    return at === null || failed === null
      ? []
      : [{ file: at[1] ?? null, path: null, leaf: failed[1] ?? "" }];
  });
  return uniqueKeys(keys);
};

// node reads its options before the first file, so flags go right after the program word.
const NODE = /(^|[\s;&|(])node\b/;

export const node: Runner = {
  name: "node",
  detect: (command) => /(^|[\s;&|(])node\s+(?:\S+\s+)*?--test(?=\s|$)/.test(command),
  // node's own junit reporter writes no file name, so yok's reporter writes the report.
  junit: (command, file, _seed, helpers) =>
    insertAfter(
      command,
      NODE,
      `--test-reporter=${quote(pathToFileURL(helpers.nodeReporter).href)} --test-reporter-destination=${quote(file)}`,
    ),
  coverage: (command, dir) =>
    insertAfter(
      command,
      NODE,
      `--experimental-test-coverage --test-reporter=lcov --test-reporter-destination=${quote(join(dir, "lcov.info"))}`,
    ),
  keyFromReport: (test) => ({
    path: test.classname === "" ? [] : test.classname.split(" > "),
    leaf: test.name,
  }),
  failuresFromLog,
};

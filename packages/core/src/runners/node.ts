import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { insertAfter, quote, type Runner } from "./index.ts";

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
};

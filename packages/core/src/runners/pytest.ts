import { join } from "node:path";
import { cleanLog, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

const FAILED = /^(?:FAILED|ERROR) (\S+?\.py)::(\S+?)(?: - .*)?$/;

const failuresFromLog = (log: string): readonly TestKey[] =>
  uniqueKeys(
    cleanLog(log).flatMap((line) => {
      const failed = FAILED.exec(line.trim());
      if (failed === null) return [];
      const parts = (failed[2] ?? "").split("::");
      return [{ file: failed[1] ?? null, path: parts.slice(0, -1), leaf: parts.at(-1) ?? "" }];
    }),
  );

// classname is "pkg.mod.Class": the part after the file's own module is the path.
const keyFromReport: Runner["keyFromReport"] = (test) => {
  const module = (test.file ?? "").replace(/\.py$/, "").replaceAll("/", ".");
  const rest =
    module !== "" && test.classname.startsWith(`${module}.`)
      ? test.classname.slice(module.length + 1)
      : "";
  return { path: rest === "" ? [] : rest.split("."), leaf: test.name };
};

// xunit1 keeps each case's file attribute; random order needs pytest-randomly, which a project
// may not have, so pytest runs in its own order.
export const pytest: Runner = {
  name: "pytest",
  detect: (command) => /\bpytest\b/.test(command),
  junit: (command, file) =>
    `${command} --junitxml=${quote(file)} -o junit_family=xunit1 -p no:rerunfailures`,
  coverage: (command, dir) => `${command} --cov --cov-report=lcov:${quote(join(dir, "lcov.info"))}`,
  keyFromReport,
  failuresFromLog,
};

import { join } from "node:path";
import { quote, type Runner } from "./index.ts";

// xunit1 keeps each case's file attribute; random order needs pytest-randomly, which a project
// may not have, so pytest runs in its own order.
export const pytest: Runner = {
  name: "pytest",
  detect: (command) => /\bpytest\b/.test(command),
  junit: (command, file) =>
    `${command} --junitxml=${quote(file)} -o junit_family=xunit1 -p no:rerunfailures`,
  coverage: (command, dir) => `${command} --cov --cov-report=lcov:${quote(join(dir, "lcov.info"))}`,
};

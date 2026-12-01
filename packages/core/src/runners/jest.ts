import { quote, type Runner } from "./index.ts";

// jest-junit, the project's own reporter package: file path as classname, describe blocks then
// the test as name, joined by " > " so the key code reads them like every other runner.
const JUNIT_ENV = [
  "JEST_JUNIT_CLASSNAME='{filepath}'",
  "JEST_JUNIT_TITLE='{classname} > {title}'",
  "JEST_JUNIT_ANCESTOR_SEPARATOR=' > '",
].join(" ");

export const jest: Runner = {
  name: "jest",
  detect: (command) => /(^|[\s;&|(/])jest(\s|$)/.test(command),
  junit: (command, file, seed) =>
    `JEST_JUNIT_OUTPUT_FILE=${quote(file)} ${JUNIT_ENV} ${command} --reporters=default --reporters=jest-junit --randomize --seed=${seed}`,
  coverage: (command, dir) =>
    `${command} --coverage --coverageReporters=lcov --coverageDirectory=${quote(dir)}`,
};

import { cleanLog, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

const FILE = /^FAIL\s+(\S+)/;
const BULLET = /^● (.+)$/;

const failuresFromLog = (log: string): readonly TestKey[] => {
  const lines = cleanLog(log).map((line) => line.trim());
  const keys = lines.flatMap((line, index) => {
    const bullet = BULLET.exec(line);
    if (bullet === null || bullet[1]?.startsWith("Test suite failed to run")) return [];
    const file = lines.slice(0, index).findLast((before) => FILE.test(before));
    const names = (bullet[1] ?? "").split(" › ");
    return [
      {
        file: file === undefined ? null : (FILE.exec(file)?.[1] ?? null),
        path: names.slice(0, -1),
        leaf: names.at(-1) ?? "",
      },
    ];
  });
  return uniqueKeys(keys);
};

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
  keyFromReport: (test) => {
    const parts = test.name
      .split(" > ")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    return { path: parts.slice(0, -1), leaf: parts.at(-1) ?? "" };
  },
  failuresFromLog,
};

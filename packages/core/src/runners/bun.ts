import { cleanLog, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

// Under GitHub Actions bun opens each file as a log group: "##[group]a.test.ts:".
const FILE_LINE = /^(?:##\[group\])?(\S+\.[cm]?[jt]sx?):$/;
const FAIL_LINE = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?(?: \(attempt \d+\))?$/;
const RECAP = /^\d+ tests? failed:$/;

// The recap after the last file repeats names under the wrong file, so reading stops there.
const failuresFromLog = (log: string): readonly TestKey[] => {
  const all = cleanLog(log).map((line) => line.trim());
  const end = all.findIndex((line) => RECAP.test(line));
  const lines = end === -1 ? all : all.slice(0, end);
  const keys = lines.flatMap((line, index) => {
    const failed = FAIL_LINE.exec(line);
    if (failed === null) return [];
    const file = lines.slice(0, index).findLast((before) => FILE_LINE.test(before));
    const names = (failed[1] ?? "").split(" > ");
    return [
      {
        file: file === undefined ? null : (FILE_LINE.exec(file)?.[1] ?? null),
        path: names.slice(0, -1),
        leaf: names.at(-1) ?? "",
      },
    ];
  });
  return uniqueKeys(keys);
};

// bun names its lcov file DIR/lcov.info on its own.
export const bun: Runner = {
  name: "bun",
  detect: (command) => /(^|[\s;&|(])bun\s+test\b/.test(command),
  junit: (command, file, seed) =>
    `${command} --reporter=junit --reporter-outfile=${quote(file)} --randomize --seed=${seed} --retry=0`,
  coverage: (command, dir) =>
    `${command} --coverage --coverage-reporter=lcov --coverage-dir=${quote(dir)}`,
  // classname is "inner > outer": the groups, innermost first.
  keyFromReport: (test) => ({
    path: test.classname === "" ? [] : test.classname.split(" > ").reverse(),
    leaf: test.name,
  }),
  failuresFromLog,
};

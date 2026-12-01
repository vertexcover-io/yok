import { cleanLog, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

const FAILED = /^(?:FAIL|ERROR): (\w+) \(([\w.]+)\)/;

// "(pkg.mod.Class.test_x)" since Python 3.11, "(pkg.mod.Class)" before it.
const keyOf = (leaf: string, dotted: string): TestKey => {
  const parts = dotted.split(".");
  const owner = parts.at(-1) === leaf ? parts.slice(0, -1) : parts;
  return { file: `${owner.slice(0, -1).join("/")}.py`, path: owner.slice(-1), leaf };
};

const failuresFromLog = (log: string): readonly TestKey[] =>
  uniqueKeys(
    cleanLog(log).flatMap((line) => {
      const failed = FAILED.exec(line.trim());
      return failed === null ? [] : [keyOf(failed[1] ?? "", failed[2] ?? "")];
    }),
  );

// python [flags] -m unittest ARGS, or python [flags] path/test_x.py: yok's helper runs the same
// tests and takes the same ARGS or file.
const PYTHON = /^(\s*\S*python3?)((?:\s+-(?!m\b)[A-Za-z]+)*)\s+(?:-m\s+unittest\b\s*)?(.*)$/;

export const unittest: Runner = {
  name: "unittest",
  detect: (command) =>
    /(^|[\s;&|(])\S*python3?(\s+-[A-Za-z]+)*\s+(-m\s+unittest\b|\S*test[^\s/]*\.py\b)/.test(
      command,
    ),
  junit: (command, file, seed, helpers) =>
    command.replace(PYTHON, (_whole, python: string, flags: string, rest: string) =>
      `${python}${flags} ${quote(helpers.unittest)} --out ${quote(file)} --seed ${seed} ${rest}`.trimEnd(),
    ),
  // unittest has no coverage of its own; coverage.py is not part of the standard library.
  coverage: () => null,
  keyFromReport: (test) => ({
    path: test.classname === "" ? [] : [test.classname],
    leaf: test.name,
  }),
  failuresFromLog,
};

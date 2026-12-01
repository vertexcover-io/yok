import { quote, type Runner } from "./index.ts";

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
};

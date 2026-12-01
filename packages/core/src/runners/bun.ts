import { quote, type Runner } from "./index.ts";

// bun names its lcov file DIR/lcov.info on its own.
export const bun: Runner = {
  name: "bun",
  detect: (command) => /(^|[\s;&|(])bun\s+test\b/.test(command),
  junit: (command, file, seed) =>
    `${command} --reporter=junit --reporter-outfile=${quote(file)} --randomize --seed=${seed} --retry=0`,
  coverage: (command, dir) =>
    `${command} --coverage --coverage-reporter=lcov --coverage-dir=${quote(dir)}`,
};

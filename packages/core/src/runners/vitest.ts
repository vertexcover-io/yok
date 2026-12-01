import { quote, type Runner } from "./index.ts";

export const vitest: Runner = {
  name: "vitest",
  detect: (command) => /\bvitest\b/.test(command),
  junit: (command, file, seed) =>
    `${command} --reporter=junit --outputFile.junit=${quote(file)} --sequence.shuffle --sequence.seed=${seed} --retry=0`,
  coverage: (command, dir) =>
    `${command} --coverage.enabled --coverage.reporter=lcov --coverage.reportsDirectory=${quote(dir)}`,
};

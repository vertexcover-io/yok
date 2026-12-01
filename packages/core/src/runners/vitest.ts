import { cleanLog, quote, type Runner, type TestKey, uniqueKeys } from "./index.ts";

const FAILED = /^FAIL\s+(\S+)\s+>\s+(.+?)(?:\s+\d+m?s)?$/;

const splitNames = (names: string): Readonly<{ path: readonly string[]; leaf: string }> => {
  const parts = names
    .split(" > ")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return { path: parts.slice(0, -1), leaf: parts.at(-1) ?? "" };
};

const failuresFromLog = (log: string): readonly TestKey[] =>
  uniqueKeys(
    cleanLog(log).flatMap((line) => {
      const failed = FAILED.exec(line.trim());
      return failed === null ? [] : [{ file: failed[1] ?? null, ...splitNames(failed[2] ?? "") }];
    }),
  );

export const vitest: Runner = {
  name: "vitest",
  detect: (command) => /\bvitest\b/.test(command),
  junit: (command, file, seed) =>
    `${command} --reporter=junit --outputFile.junit=${quote(file)} --sequence.shuffle --sequence.seed=${seed} --retry=0`,
  coverage: (command, dir) =>
    `${command} --coverage.enabled --coverage.reporter=lcov --coverage.reportsDirectory=${quote(dir)}`,
  keyFromReport: (test) => splitNames(test.name),
  failuresFromLog,
};

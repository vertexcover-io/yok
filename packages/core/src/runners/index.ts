import { bun } from "./bun.ts";
import { jest } from "./jest.ts";
import { node } from "./node.ts";
import { pytest } from "./pytest.ts";
import { unittest } from "./unittest.ts";
import { vitest } from "./vitest.ts";

// The files yok ships in the run-tests skill for runners that write no JUnit of their own.
export type RunnerHelpers = Readonly<{ unittest: string; nodeReporter: string }>;

export type Runner = Readonly<{
  name: string;
  // does this command line start the runner?
  detect: (command: string) => boolean;
  // the command writing a JUnit report to file, shuffled by seed where the runner can shuffle,
  // with retries off where the runner has them
  junit: (command: string, file: string, seed: number, helpers: RunnerHelpers) => string;
  // the command writing DIR/lcov.info; null when the runner has no coverage of its own
  coverage: (command: string, dir: string) => string | null;
}>;

export const RUNNERS: readonly Runner[] = [bun, node, unittest, vitest, jest, pytest];

// A runner the config names wins over detection; an unknown name finds none.
export const pickRunner = (command: string, name?: string): Runner | undefined =>
  name === undefined
    ? RUNNERS.find((runner) => runner.detect(command))
    : RUNNERS.find((runner) => runner.name === name);

export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

// Where a runner reads its options only before its file arguments, they go right after the
// program word.
export const insertAfter = (command: string, program: RegExp, flags: string): string =>
  command.replace(program, (word) => `${word} ${flags}`);

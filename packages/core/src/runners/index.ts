import type { JunitCase } from "../junit.ts";
import { bun } from "./bun.ts";
import { jest } from "./jest.ts";
import { node } from "./node.ts";
import { pytest } from "./pytest.ts";
import { unittest } from "./unittest.ts";
import { vitest } from "./vitest.ts";

// The files yok ships in the run-tests skill for runners that write no JUnit of their own.
export type RunnerHelpers = Readonly<{ unittest: string; nodeReporter: string }>;

// One test, named the same from a CI log and a local report. path is the enclosing groups,
// outermost first; null when the log cannot show them. file is null when the log names none.
export type TestKey = Readonly<{
  file: string | null;
  path: readonly string[] | null;
  leaf: string;
}>;

export type Runner = Readonly<{
  name: string;
  // does this command line start the runner?
  detect: (command: string) => boolean;
  // the command writing a JUnit report to file, shuffled by seed where the runner can shuffle,
  // with retries off where the runner has them
  junit: (command: string, file: string, seed: number, helpers: RunnerHelpers) => string;
  // the command writing DIR/lcov.info; null when the runner has no coverage of its own
  coverage: (command: string, dir: string) => string | null;
  // the groups and leaf of a report's test case; the caller adds the repo-relative file
  keyFromReport: (test: JunitCase) => Readonly<{ path: readonly string[]; leaf: string }>;
  // the failing tests a CI step's whole log names, once each; files are as the log writes them
  failuresFromLog: (log: string) => readonly TestKey[];
}>;

export const formatKey = (key: TestKey): string =>
  `${key.file ?? "?"} | ${[...(key.path ?? []), key.leaf].join(" > ")}`;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts every ANSI sequence
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
// GitHub prefixes every log line with its time; a runner's own timing suffix is not the name.
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
export const cleanLog = (log: string): readonly string[] =>
  log.split(/\r?\n/).map((line) => line.replace(ANSI, "").replace(STAMP, ""));

const sameFile = (a: string | null, b: string | null): boolean =>
  a === null || b === null || a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

// Loose on purpose: a caller must refuse a CI key that matches two local tests, and never use
// this to merge two local tests.
export const keysMatch = (a: TestKey, b: TestKey): boolean =>
  a.leaf === b.leaf &&
  sameFile(a.file, b.file) &&
  (a.path === null || b.path === null || a.path.join("\u0000") === b.path.join("\u0000"));

// A log names a failing test more than once (the tree, then a summary); each counts once.
export const uniqueKeys = (keys: readonly TestKey[]): readonly TestKey[] =>
  keys.filter(
    (key, index) => keys.findIndex((other) => formatKey(other) === formatKey(key)) === index,
  );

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

import type { MetricInput, MetricRow, Pass } from "@yok/sdk";
import { printRows } from "./print-rows.ts";

// Run as a script: yok orchestrate script metrics/duration.ts, with { run, needs } as JSON on
// stdin; prints the rows.

type EndedPass = Pass & { end: string };

const rawMinutes = (pass: EndedPass): number =>
  (Date.parse(pass.end) - Date.parse(pass.start)) / 60_000;

const toTenths = (value: number): number => Math.round(value * 10) / 10;

const minutes = (pass: EndedPass): number => toTenths(rawMinutes(pass));

const isEnded = (pass: Pass): pass is EndedPass => pass.end !== null;

// The row a pass counts toward: its stage, or an exec node's own id. Any other node (a loop, a
// context step) has none, its time inside the stages it holds.
const findRowName = (pass: Pass): string | null => {
  if (pass.stage !== undefined) return pass.stage;
  if (pass.nodeType !== "exec") return null;
  return pass.path.split(".").at(-1) ?? null;
};

// One row per stage and per exec node: all its passes' minutes together, and each path's pass
// minutes in details, e.g. { "qa-loop.qa": [31, 21] }.
export const measure = ({ run }: MetricInput): readonly MetricRow[] => {
  const named = run.passes.filter(isEnded).flatMap((pass) => {
    const name = findRowName(pass);
    return name === null ? [] : [{ name, pass }];
  });
  const names = [...new Set(named.map(({ name }) => name))];
  return names.map((stage) => {
    const own = named.filter(({ name }) => name === stage).map(({ pass }) => pass);
    const paths = [...new Set(own.map((pass) => pass.path))];
    const details = Object.fromEntries(
      paths.map((path) => [path, own.filter((pass) => pass.path === path).map(minutes)]),
    );
    // summed unrounded, so many short passes do not pile up rounding
    const total = own.reduce((sum, pass) => sum + rawMinutes(pass), 0);
    return { stage, value: toTenths(total), details };
  });
};

// yok orchestrate script imports the file and calls main; bun FILE runs it as the main module.
export const main = (): Promise<void> => printRows(measure);

if (import.meta.main) await main();

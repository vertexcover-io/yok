import type { MetricInput, MetricRow, Pass } from "@yok/sdk";

const minutes = (pass: Pass & { end: string }): number =>
  Math.round(((Date.parse(pass.end) - Date.parse(pass.start)) / 60_000) * 10) / 10;

const isEnded = (pass: Pass): pass is Pass & { end: string; stage: string } =>
  pass.end !== null && pass.stage !== undefined;

// One row per stage: all its passes' minutes together, and each node's pass minutes in details,
// e.g. { "qa-loop.qa": [31, 21] }. A loop or a context step has no stage, so its time shows only
// in the stages inside it.
export const measure = ({ run }: MetricInput): readonly MetricRow[] => {
  const passes = run.passes.filter(isEnded);
  const stages = [...new Set(passes.map((pass) => pass.stage))];
  return stages.map((stage) => {
    const own = passes.filter((pass) => pass.stage === stage);
    const paths = [...new Set(own.map((pass) => pass.path))];
    const details = Object.fromEntries(
      paths.map((path) => [path, own.filter((pass) => pass.path === path).map(minutes)]),
    );
    const total = own.reduce((sum, pass) => sum + minutes(pass), 0);
    return { stage, value: Math.round(total * 10) / 10, details };
  });
};

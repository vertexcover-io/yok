import type { MetricInput, MetricRow, Pass } from "@yok/sdk";

type EndedPass = Pass & { end: string };

const minutes = (pass: EndedPass): number =>
  Math.round(((Date.parse(pass.end) - Date.parse(pass.start)) / 60_000) * 10) / 10;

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
    const total = own.reduce((sum, pass) => sum + minutes(pass), 0);
    return { stage, value: Math.round(total * 10) / 10, details };
  });
};

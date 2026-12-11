import type { MetricInput, MetricRow } from "@yok/sdk";

// How many times qa ran: its passes that ended, an interrupted one not counted.
export const measure = ({ run }: MetricInput): MetricRow => ({
  value: run.passes.filter(
    (pass) => pass.stage === "qa" && pass.end !== null && pass.status !== "interrupted",
  ).length,
});

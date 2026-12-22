import type { MetricInput, MetricRow } from "@yok/sdk";
import { printRows } from "./schemas.ts";

// Run as a script: bun metrics/qa-cycles.ts, with { run, needs } as JSON on stdin; prints the row.

// How many times qa ran: its passes that ended, an interrupted one not counted.
export const measure = ({ run }: MetricInput): MetricRow => ({
  value: run.passes.filter(
    (pass) => pass.stage === "qa" && pass.end !== null && pass.status !== "interrupted",
  ).length,
});

if (import.meta.main) await printRows(measure);

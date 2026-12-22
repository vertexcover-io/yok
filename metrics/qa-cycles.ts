import type { MetricInput, MetricRow } from "@yok/sdk";
import { printRows } from "./print-rows.ts";

// Run as a script: yok orchestrate script metrics/qa-cycles.ts, with { run, needs } as JSON on
// stdin; prints the row.

// How many times qa ran: its passes that ended, an interrupted one not counted.
export const measure = ({ run }: MetricInput): MetricRow => ({
  value: run.passes.filter(
    (pass) => pass.stage === "qa" && pass.end !== null && pass.status !== "interrupted",
  ).length,
});

// yok orchestrate script imports the file and calls main; bun FILE runs it as the main module.
export const main = (): Promise<void> => printRows(measure);

if (import.meta.main) await main();

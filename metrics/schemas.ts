import { type MetricInput, MetricInputSchema, MetricOutputSchema } from "@yok/sdk";

// The registry every metric node's output is checked against, under the name the builder uses.
export const schemas = { "metric.output.v1": MetricOutputSchema };

// Runs one of yok's metric files as a script, the way the audit run's agent runs it from the
// project root: { run, needs } as JSON on stdin, the rows as JSON on stdout.
export const printRows = async (
  measure: (input: MetricInput, context: Readonly<{ cwd: string }>) => unknown,
): Promise<void> => {
  const input = MetricInputSchema.parse(await Bun.stdin.json());
  const rows = await measure(input, { cwd: process.cwd() });
  process.stdout.write(`${JSON.stringify(rows)}\n`);
};

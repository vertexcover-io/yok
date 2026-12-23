import { type MetricInput, MetricInputSchema } from "@yok/sdk";

// Runs one of yok's metric files as a script, the way the audit run's agent runs it from the
// project root: { run, needs } as JSON on stdin, the rows as JSON on stdout.
export const printRows = async (
  measure: (input: MetricInput, context: Readonly<{ cwd: string }>) => unknown,
): Promise<void> => {
  const input = MetricInputSchema.parse(await Bun.stdin.json());
  const rows = await measure(input, { cwd: process.cwd() });
  process.stdout.write(`${JSON.stringify(rows)}\n`);
};

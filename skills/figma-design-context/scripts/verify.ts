import { dirname, join } from "node:path";
import { NonEmptyStringSchema, type VerifierInput, type VerifierResult } from "@yok/sdk";
import * as z from "zod";

export const FigmaDesignContextInputSchema = z.strictObject({
  export: NonEmptyStringSchema,
  task: NonEmptyStringSchema,
});

export const schemas = { "figma-design-context.input.v1": FigmaDesignContextInputSchema };

const CHECKER = join(import.meta.dir, "check_spec.py");

// Runs check_spec.py on the folder the registered spec.yaml sits in; each line it prints is a finding.
export const checkSpec = async (input: VerifierInput): Promise<VerifierResult> => {
  const spec = input.artifacts.find((artifact) => artifact.type === "design-context");
  if (spec === undefined || !("path" in spec)) {
    return {
      pass: false,
      findings: [{ message: "pass the spec with --artifact of type design-context" }],
    };
  }
  const child = Bun.spawn(["python3", CHECKER, dirname(spec.path)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code === 0) return { pass: true, findings: [] };
  const lines = (code === 1 ? out : err).split("\n").filter((line) => line.trim() !== "");
  return { pass: false, findings: lines.map((message) => ({ message, path: spec.path })) };
};

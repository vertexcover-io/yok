import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type Finding,
  NonEmptyStringSchema,
  type VerifierInput,
  type VerifierResult,
} from "@yok/sdk";
import * as z from "zod";

export const BrainstormOutputSchema = z.strictObject({
  // what to build as finally agreed: the later steps build from this and the approved page
  task: NonEmptyStringSchema,
  // the QA answer on the approved page: true when a user would see or do something new
  qa: z.boolean(),
});

export const schemas = { "brainstorm.output.v1": BrainstormOutputSchema };

const readStatus = (page: string): string | undefined => {
  const frontMatter = /^---\n([\s\S]*?)\n---/.exec(page)?.[1] ?? "";
  return /^status:[ \t]*(\S+)/m.exec(frontMatter)?.[1];
};

const readQaAnswer = (page: string): boolean | undefined => {
  const answer = /^## QA[ \t]*\n\s*\**(yes|no)\b/im.exec(page)?.[1];
  return answer === undefined ? undefined : answer.toLowerCase() === "yes";
};

const findStatusFault = (page: string): Finding[] => {
  const status = readStatus(page);
  if (status === "approved") return [];
  const message = `design.md says status: ${status ?? "nothing"}; set status: approved once the user approved`;
  return [{ message }];
};

const findQaFault = (page: string, qa: boolean): Finding[] => {
  const answer = readQaAnswer(page);
  if (answer === undefined) {
    return [{ message: "design.md has no ## QA block whose first line starts with Yes or No" }];
  }
  if (answer === qa) return [];
  const message = `the reply says qa: ${qa}, but the page's QA line says ${answer ? "Yes" : "No"}`;
  return [{ message }];
};

const findOpenFault = (page: string): Finding[] => {
  if (!/^## Open questions[ \t]*$/m.test(page)) return [];
  const message =
    "design.md still has an Open questions section; close each question before finishing";
  return [{ message }];
};

// A mockup made for this spec sits beside it, and the stages after this one find its frames through the index.
const findIndexFault = async (
  path: string,
  artifacts: VerifierInput["artifacts"],
): Promise<Finding[]> => {
  const hasMockup = await access(join(dirname(path), "design", "mockup.html")).then(
    () => true,
    () => false,
  );
  if (!hasMockup || artifacts.some((artifact) => artifact.type === "design-refs")) return [];
  return [{ message: "a mockup was made; pass its index with --artifact, type design-refs" }];
};

const refuse = (finding: Finding): VerifierResult => ({ pass: false, findings: [finding] });

// The page a later step builds from is the one the user approved, and qa says what its QA line says.
export const checkApprovedPage = async (input: VerifierInput): Promise<VerifierResult> => {
  const output = BrainstormOutputSchema.safeParse(input.output);
  if (!output.success) return refuse({ message: "the reply is not a brainstorm.output.v1 object" });
  const path = input.artifacts.flatMap((artifact) =>
    artifact.type === "design" && "path" in artifact ? [artifact.path] : [],
  )[0];
  if (path === undefined) {
    return refuse({ message: "pass the approved page with --artifact, type design" });
  }
  const page = await readFile(path, "utf8").catch(() => undefined);
  if (page === undefined) return refuse({ message: "the design artifact cannot be read", path });
  const findings = [
    ...findStatusFault(page),
    ...findOpenFault(page),
    ...findQaFault(page, output.data.qa),
    ...(await findIndexFault(path, input.artifacts)),
  ];
  return { pass: findings.length === 0, findings };
};

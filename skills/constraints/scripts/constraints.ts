import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  NonEmptyStringSchema,
  parseYaml,
  type Result,
  readText,
  requireRun,
  runDirOf,
} from "@yok/sdk";
import * as z from "zod";

export const CONSTRAINTS_PATH = "artifacts/constraints.yaml";

const EDGES = ["left", "right", "top", "bottom", "width", "height", "centerX", "centerY"] as const;
export type Edge = (typeof EDGES)[number];

// One signed part of a side: a number, or an element's edge times a factor.
export type Term = Readonly<{
  factor: number;
  ref: Readonly<{ element: string; edge: Edge }> | null;
}>;
export type Comparison = Readonly<{
  left: readonly Term[];
  operator: "=" | "<=" | ">=";
  right: readonly Term[];
}>;

const NUMBER = /^\d+(\.\d+)?$/;
const REF = new RegExp(`^([A-Za-z0-9_-]+)\\.(${EDGES.join("|")})$`);

const parseTerm = (text: string, sign: number): Term | null => {
  if (NUMBER.test(text)) return { factor: sign * Number(text), ref: null };
  const [first = "", second, ...rest] = text.split(/\s*\*\s*/);
  if (rest.length > 0 || (second !== undefined && !NUMBER.test(first))) return null;
  const [, element, edge] = REF.exec(second ?? first) ?? [];
  const known = EDGES.find((name) => name === edge);
  if (element === undefined || known === undefined) return null;
  return {
    factor: second === undefined ? sign : sign * Number(first),
    ref: { element, edge: known },
  };
};

// Terms are joined by " + " and " - ", spaces included, since an element's id may hold a hyphen.
export const parseSide = (text: string): readonly Term[] | null => {
  const [first = "", ...rest] = text.trim().split(/\s+([+-])\s+/);
  const terms = [parseTerm(first, 1)];
  for (let index = 0; index < rest.length; index += 2) {
    terms.push(parseTerm(rest[index + 1] ?? "", rest[index] === "-" ? -1 : 1));
  }
  const parsed = terms.filter((term) => term !== null);
  return parsed.length === terms.length ? parsed : null;
};

export const parseRule = (text: string): Comparison | null => {
  const [left, operator, right, ...rest] = text.split(/\s+(<=|>=|=)\s+/);
  if (left === undefined || right === undefined || rest.length > 0) return null;
  if (operator !== "=" && operator !== "<=" && operator !== ">=") return null;
  const sides = [parseSide(left), parseSide(right)] as const;
  if (sides[0] === null || sides[1] === null) return null;
  return { left: sides[0], operator, right: sides[1] };
};

export const elementsIn = (terms: readonly Term[]): readonly string[] =>
  terms.flatMap(({ ref }) => (ref === null || ref.element === "screen" ? [] : [ref.element]));

const RULE_HELP =
  'Expected a comparison of edges, such as "logo.width = mockup.width" or "plus.left - logo.right >= 8"';
const IdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/, "Expected letters, digits, - and _ only");

const RuleSchema = z.strictObject({
  id: IdSchema,
  says: NonEmptyStringSchema,
  rule: z.string().refine((text) => parseRule(text) !== null, RULE_HELP),
  within: z.number().nonnegative().default(1.5),
  states: z.array(IdSchema).min(1).optional(),
});

const ElementSchema = z.strictObject({
  layout: NonEmptyStringSchema,
  picture: z.enum(["fits", "crops"]).optional(),
  // the element may reach past the screen's sides, as a row that scrolls sideways does
  scrolls: z.boolean().default(false),
  // the element's size is the same in every state
  steady: z.boolean().default(false),
});

const ScreenSchema = z
  .strictObject({
    screen: IdSchema,
    states: z.record(
      IdSchema,
      z.strictObject({ shows: NonEmptyStringSchema, frame: NonEmptyStringSchema.nullable() }),
    ),
    elements: z.record(IdSchema, ElementSchema),
    rules: z.array(RuleSchema).min(1),
  })
  .check(({ value, issues }) => {
    const report = (path: (string | number)[], message: string): void => {
      issues.push({ code: "custom", input: value, path, message });
    };
    if (Object.keys(value.states).length === 0) report(["states"], "name at least one state");
    value.rules.forEach((rule, index) => {
      const parsed = parseRule(rule.rule);
      const named =
        parsed === null ? [] : [...elementsIn(parsed.left), ...elementsIn(parsed.right)];
      for (const element of named.filter((name) => !Object.hasOwn(value.elements, name))) {
        report(["rules", index, "rule"], `"${element}" is not one of this screen's elements`);
      }
      for (const state of (rule.states ?? []).filter(
        (name) => !Object.hasOwn(value.states, name),
      )) {
        report(["rules", index, "states"], `"${state}" is not one of this screen's states`);
      }
      if (value.rules.findIndex(({ id }) => id === rule.id) !== index) {
        report(["rules", index, "id"], `"${rule.id}" is used twice`);
      }
    });
  });
export type ScreenConstraints = z.infer<typeof ScreenSchema>;

export const ConstraintsSchema = z
  .strictObject({ screens: z.array(ScreenSchema).min(1) })
  .refine(({ screens }) => new Set(screens.map(({ screen }) => screen)).size === screens.length, {
    path: ["screens"],
    message: "each screen appears once",
  });
export type Constraints = z.infer<typeof ConstraintsSchema>;

export const ConstraintsOutputSchema = z.strictObject({
  path: NonEmptyStringSchema.nullable(),
  sha256: NonEmptyStringSchema.nullable(),
  screens: z.array(IdSchema),
});
export const schemas = { "constraints.output.v1": ConstraintsOutputSchema };

export type ConstraintsFile = Readonly<{ constraints: Constraints; sha256: string }>;

export const readConstraints = async (path: string): Promise<Result<ConstraintsFile>> => {
  const text = await readText(path);
  if (!text.ok) return text;
  const yaml = parseYaml(text.value, path);
  if (!yaml.ok) return yaml;
  const parsed = ConstraintsSchema.safeParse(yaml.value);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    return { ok: false, error: `${path}\n${lines.join("\n")}` };
  }
  const sha256 = createHash("sha256").update(text.value).digest("hex");
  return { ok: true, value: { constraints: parsed.data, sha256 } };
};

const USAGE = `usage: constraints.ts [--run NAME | --run-id ID]

Checks the run's ${CONSTRAINTS_PATH} and prints the stage's output, { path, sha256, screens }.
`;

const fail = (error: string): void => {
  console.error(error);
  process.exitCode = 1;
};

export const main = async (argv: readonly string[]): Promise<void> => {
  if (argv.includes("--help") || argv.includes("-h")) return void process.stdout.write(USAGE);
  const flags = parseArgs({
    args: [...argv],
    options: { run: { type: "string" }, "run-id": { type: "string" } },
  }).values;
  const run = await requireRun({ name: flags.run, id: flags["run-id"], cwd: process.cwd() });
  if (!run.ok) return fail(run.error);
  const file = await readConstraints(
    join(runDirOf(run.value.cwd, run.value.name), CONSTRAINTS_PATH),
  );
  if (!file.ok) return fail(file.error);
  const { constraints, sha256 } = file.value;
  const screens = constraints.screens.map(({ screen }) => screen);
  console.log(JSON.stringify({ path: CONSTRAINTS_PATH, sha256, screens }));
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

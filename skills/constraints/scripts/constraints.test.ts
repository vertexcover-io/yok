import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConstraintsSchema, parseRule, readConstraints } from "./constraints.ts";

const screen = {
  screen: "ChooseMockup",
  states: {
    empty: { shows: "nothing chosen", frame: "design/screens/061.png" },
    tall: { shows: "a tall picture chosen", frame: null },
  },
  elements: {
    logo_slot: { layout: "left of the plus" },
    mockup_slot: { layout: "right of the plus", picture: "fits", steady: true },
  },
  rules: [
    {
      id: "slots-equal",
      says: "the slots are one size",
      rule: "logo_slot.width = mockup_slot.width",
    },
  ],
};
const withRule = (rule: object) => ({
  screens: [{ ...screen, rules: [{ id: "r", says: "s", rule: "logo_slot.top = 0", ...rule }] }],
});
const messages = (value: object): readonly string[] =>
  ConstraintsSchema.safeParse(value).error?.issues.map(({ message }) => message) ?? [];

describe("parseRule", () => {
  test("reads edges, numbers, factors and signs on both sides", () => {
    expect(parseRule("a-b.left - 0.5 * screen.width >= c_1.right + 8")).toEqual({
      left: [
        { factor: 1, ref: { element: "a-b", edge: "left" } },
        { factor: -0.5, ref: { element: "screen", edge: "width" } },
      ],
      operator: ">=",
      right: [
        { factor: 1, ref: { element: "c_1", edge: "right" } },
        { factor: 8, ref: null },
      ],
    });
  });

  test.each([
    ["no comparison", "a.left"],
    ["two comparisons", "a.left = b.left = c.left"],
    ["an unknown edge", "a.middle = b.left"],
    ["an element with no edge", "a = b.left"],
    ["words", "the logo is centred"],
    ["a side that ends in a sign", "a.left + = b.left"],
  ])("refuses %s", (_, text) => {
    expect(parseRule(text)).toBeNull();
  });
});

describe("ConstraintsSchema", () => {
  test("fills a rule's tolerance and an element's flags", () => {
    const parsed = ConstraintsSchema.parse({ screens: [screen] });
    expect(parsed.screens[0]?.rules[0]?.within).toBe(1.5);
    expect(parsed.screens[0]?.elements.logo_slot).toMatchObject({ scrolls: false, steady: false });
  });

  test.each([
    ["an element the screen does not list", { rule: "plus.left = 0" }, '"plus" is not one of'],
    ["a state the screen does not list", { states: ["wide"] }, '"wide" is not one of'],
    ["a rule that is not a comparison", { rule: "centred" }, "Expected a comparison"],
  ])("names %s", (_, rule, message) => {
    expect(messages(withRule(rule)).join("\n")).toContain(message);
  });

  test("refuses two rules with one id and two screens with one name", () => {
    const [rule] = screen.rules;
    expect(messages({ screens: [{ ...screen, rules: [rule, rule] }] })).toEqual([
      '"slots-equal" is used twice',
    ]);
    expect(messages({ screens: [screen, screen] })).toEqual(["each screen appears once"]);
  });
});

test("readConstraints gives a changed file another hash", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "constraints-")), "constraints.yaml");
  writeFileSync(path, JSON.stringify({ screens: [screen] }));
  const before = await readConstraints(path);
  writeFileSync(path, JSON.stringify({ screens: [{ ...screen, screen: "Other" }] }));
  const after = await readConstraints(path);
  if (!before.ok || !after.ok) throw new Error("both files are valid");
  expect(after.value.sha256).not.toBe(before.value.sha256);
});

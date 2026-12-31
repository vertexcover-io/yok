import { describe, expect, test } from "bun:test";
import {
  isAutoReply,
  type PolicyLayers,
  parsePolicyFlags,
  policyFlag,
  readPolicies,
  readQuestionDeadline,
  resolvePolicies,
  type SavedPolicies,
  SavedPoliciesSchema,
  writeAutoReply,
} from "./policies.ts";

describe("resolvePolicies", () => {
  test.each<[string, PolicyLayers, SavedPolicies]>([
    [
      "nothing set gives the default",
      {},
      {
        values: { interaction: true, learning: true, questionTimeout: 0 },
        sources: { interaction: "default", learning: "default", questionTimeout: "default" },
      },
    ],
    [
      "the config's value wins over the default",
      { config: { interaction: false } },
      {
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "config", learning: "default", questionTimeout: "default" },
      },
    ],
    [
      "the workflow's value wins over the config's",
      { config: { interaction: false }, workflow: { interaction: true } },
      {
        values: { interaction: true, learning: true, questionTimeout: 0 },
        sources: { interaction: "workflow", learning: "default", questionTimeout: "default" },
      },
    ],
    [
      "the CLI's value wins over the workflow's",
      {
        config: { interaction: false },
        workflow: { interaction: true },
        cli: { interaction: false },
      },
      {
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli", learning: "default", questionTimeout: "default" },
      },
    ],
  ])("SC501: %s", (_title, layers, expected) => {
    expect(resolvePolicies(layers)).toEqual(expected);
  });

  test("SC502: an empty workflow layer over the config's false keeps false from the config, not the default", () => {
    expect(resolvePolicies({ config: { interaction: false }, workflow: {} })).toEqual({
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "config", learning: "default", questionTimeout: "default" },
    });
  });

  test("SC2: --learning false turns learning off for the run", () => {
    const flags = parsePolicyFlags({ learning: "false" });
    if (!flags.ok) throw new Error(flags.error);
    const { values, sources } = resolvePolicies({ cli: flags.value });
    expect(values.learning).toBe(false);
    expect(sources.learning).toBe("cli");
  });
});

describe("readPolicies", () => {
  test("SC3: a run saved before the learning and questionTimeout policies existed reads learning as on and the timeout as 0", () => {
    const saved = SavedPoliciesSchema.parse({
      values: { interaction: false },
      sources: { interaction: "cli" },
    });
    expect(readPolicies(saved)).toEqual({ interaction: false, learning: true, questionTimeout: 0 });
  });
});

describe("readQuestionDeadline", () => {
  const since = "2026-10-02T23:50:00.000Z";
  test.each([
    ["30 minutes give a question asked at 23:50 until 00:20", 30, "2026-10-03T00:20:00.000Z"],
    ["0 minutes give it no deadline", 0, null],
  ])("%s", (_title, questionTimeout, expected) => {
    const { values } = resolvePolicies({ config: { questionTimeout } });
    expect(readQuestionDeadline(values, since)?.toISOString() ?? null).toBe(expected);
  });
});

test("yok's own reply is told from a person's words", () => {
  const texts = [writeAutoReply(30), `"Ship it?"="${writeAutoReply(1440)}"`, "No one answered me"];
  expect(texts.map(isAutoReply)).toEqual([true, true, false]);
});

test("a policy's flag is its name in dashed form", () => {
  expect([policyFlag("interaction"), policyFlag("questionTimeout")]).toEqual([
    "interaction",
    "question-timeout",
  ]);
});

describe("parsePolicyFlags", () => {
  test.each([
    ["the text false is the boolean false", { interaction: "false" }, { interaction: false }],
    ["no flag sets nothing", {}, {}],
    ["the text 0 is no timeout", { questionTimeout: "0" }, { questionTimeout: 0 }],
    ["a whole day is the longest timeout", { questionTimeout: "1440" }, { questionTimeout: 1440 }],
  ])("SC503: %s", (_title, flags, expected) => {
    expect(parsePolicyFlags(flags)).toEqual({ ok: true, value: expected });
  });

  test("SC503: --interaction maybe is refused with the flag, its text and the allowed values", () => {
    const parsed = parsePolicyFlags({ interaction: "maybe" });
    if (parsed.ok) throw new Error("expected --interaction maybe to be refused");
    expect(parsed.error).toContain("--interaction maybe");
    expect(parsed.error).toContain("must be true or false");
  });

  test.each(["-1", "1441", "1.5", "soon"])(
    "a question timeout of %s is refused under its dashed flag, with the allowed range",
    (text) => {
      expect(parsePolicyFlags({ questionTimeout: text })).toEqual({
        ok: false,
        error: `--question-timeout ${text}: must be a whole number of minutes from 0 to 1440`,
      });
    },
  );
});

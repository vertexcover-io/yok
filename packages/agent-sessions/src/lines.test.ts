import { describe, expect, test } from "bun:test";
import { completeLines, parseJsonLines, redactJson } from "./lines.ts";

describe("redactJson", () => {
  test("SC4: values under secret-looking keys become [Redacted] at every depth, in every spelling, and plain text is left alone", () => {
    const secrets = {
      access_token: "a",
      "API-Key": "b",
      clientSecret: "c",
      Authorization: "d",
      password: "e",
    };
    const input = {
      ...secrets,
      nested: { ...secrets },
      list: [{ ...secrets }],
      note: "key is sk-123",
    };
    const blank = Object.fromEntries(Object.keys(secrets).map((key) => [key, "[Redacted]"]));
    expect(redactJson(input)).toEqual({
      ...blank,
      nested: blank,
      list: [blank],
      note: "key is sk-123",
    });
  });
});

describe("parseJsonLines", () => {
  test("SC2: a line that is not JSON, an empty line and the unfinished last line are skipped, with byte offsets kept", () => {
    const content = '{"a":1}\nnot json\n\n{"b":"é"}\n{"c":3';
    const lines = parseJsonLines(completeLines(content));
    expect(lines).toEqual([
      { lineNumber: 1, byteOffset: 0, data: { a: 1 } },
      { lineNumber: 4, byteOffset: 18, data: { b: "é" } },
    ]);
  });
});

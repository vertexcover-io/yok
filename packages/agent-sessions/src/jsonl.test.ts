import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendedLines, completeLines, parseJsonLines, redactJson } from "./jsonl.ts";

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
      { lineNumber: 1, data: { a: 1 } },
      { lineNumber: 4, data: { b: "é" } },
    ]);
  });
});

describe("appendedLines", () => {
  test("SC2: the byte offset counts the bytes of multi-byte text and stops before the unfinished last line", async () => {
    const content = '{"a":1}\nnot json\n\n{"b":"é"}\n{"c":3';
    const path = join(mkdtempSync(join(tmpdir(), "jsonl-")), "log.jsonl");
    writeFileSync(path, content);
    const size = Buffer.byteLength(content);

    const first = await appendedLines(path, 0, size, 0);
    expect(first.offset).toBe(size - Buffer.byteLength('{"c":3'));
    expect(first.offset).toBe(29);
    expect(first.lines.map((line) => line.lineNumber)).toEqual([1, 2, 3, 4]);

    writeFileSync(path, `${content}}\n`);
    const next = await appendedLines(path, first.offset, size + 2, 4);
    expect(next.lines).toEqual([{ lineNumber: 5, text: '{"c":3}' }]);
    expect(next.offset).toBe(size + 2);
  });
});

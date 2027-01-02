import { expect, test } from "bun:test";
import { readText } from "./code-files.ts";

test("a file up to 2 MB reads as text, an empty one too; a larger one and a binary one say why they are not shown", async () => {
  const whole = "é".repeat(1_000_000);
  expect(await readText(new Response(whole))).toBe(whole);
  expect(await readText(new Response(""))).toBe("");
  const tooBig = "This file is over 2 MB, too big to show.";
  expect(readText(new Response(`${whole}x`))).rejects.toThrow(tooBig);
  expect(readText(new Response("PNG\0\0"))).rejects.toThrow("This is a binary file.");
});

test("no more of a file is read once it is known to be over 2 MB", async () => {
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull: (out) => {
      sent += 1;
      out.enqueue(new Uint8Array(500_000).fill(65));
    },
  });
  await expect(readText(new Response(endless))).rejects.toThrow("over 2 MB");
  expect(sent).toBeLessThan(10);
});

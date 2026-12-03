import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Glob } from "bun";

const PACKAGE = "packages/agent-sessions";

describe("agent-sessions boundaries", () => {
  test("SC6: imports no other yok package, so it can move out of this repo unchanged", () => {
    const yokImport = /from "(@yok\/|\.\.\/\.\.\/)/;
    const offenders = [...new Glob(`${PACKAGE}/src/**/*.ts`).scanSync(".")].filter((file) =>
      yokImport.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  test("SC6: depends on zod alone", () => {
    const manifest = JSON.parse(readFileSync(`${PACKAGE}/package.json`, "utf8"));
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(["zod"]);
  });
});

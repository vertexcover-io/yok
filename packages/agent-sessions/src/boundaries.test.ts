import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const PACKAGE = join(import.meta.dir, "..");

describe("agent-sessions boundaries", () => {
  test("SC6: imports no other yok package, so it can move out of this repo unchanged", () => {
    const yokImport = /from "(@yok\/|\.\.\/\.\.\/)/;
    const files = [...new Glob("src/**/*.ts").scanSync({ cwd: PACKAGE, absolute: true })];
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => yokImport.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  test("SC6: depends on zod alone", () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(["zod"]);
  });
});

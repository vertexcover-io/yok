import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveSystemPrompt,
  SystemPromptSchema,
  SystemPromptSettingSchema,
} from "./system-prompt.ts";

let cwd: string;
let configRoot: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "yok-prompt-cwd-"));
  configRoot = mkdtempSync(join(tmpdir(), "yok-prompt-config-"));
  writeFileSync(join(cwd, "rules.md"), "cwd rules\n");
  writeFileSync(join(configRoot, "rules.md"), "config rules\n");
});
afterEach(() => {
  for (const dir of [cwd, configRoot]) rmSync(dir, { recursive: true, force: true });
});

const append = { mode: "append", file: "rules.md" } as const;
const replace = { mode: "replace", file: "rules.md" } as const;

describe("resolveSystemPrompt", () => {
  test("no setting in the workflow or the config resolves to undefined", async () => {
    expect(
      await resolveSystemPrompt({ workflow: undefined, config: undefined, cwd, configRoot }),
    ).toEqual({ ok: true, value: undefined });
  });

  test("the config's setting alone is used, its file read from the config's folder", async () => {
    expect(
      await resolveSystemPrompt({ workflow: undefined, config: append, cwd, configRoot }),
    ).toEqual({ ok: true, value: { mode: "append", text: "config rules\n" } });
  });

  test("a workflow append beats a config replace whole: the text is the workflow's file from cwd, with no config text", async () => {
    expect(
      await resolveSystemPrompt({ workflow: append, config: replace, cwd, configRoot }),
    ).toEqual({ ok: true, value: { mode: "append", text: "cwd rules\n" } });
  });

  test('a workflow\'s "none" skips the config default, without reading its missing file', async () => {
    const config = { mode: "append", file: "gone.md" } as const;
    expect(await resolveSystemPrompt({ workflow: "none", config, cwd, configRoot })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test("an absolute path is read as it is, from the workflow and from the config", async () => {
    const workflow = { mode: "append", file: join(configRoot, "rules.md") } as const;
    const config = { mode: "append", file: join(cwd, "rules.md") } as const;
    expect(await resolveSystemPrompt({ workflow, config, cwd, configRoot })).toEqual({
      ok: true,
      value: { mode: "append", text: "config rules\n" },
    });
    expect(await resolveSystemPrompt({ workflow: undefined, config, cwd, configRoot })).toEqual({
      ok: true,
      value: { mode: "append", text: "cwd rules\n" },
    });
  });

  test("replace passes the file's text alone, with nothing of yok's put before it", async () => {
    expect(
      await resolveSystemPrompt({ workflow: replace, config: undefined, cwd, configRoot }),
    ).toEqual({ ok: true, value: { mode: "replace", text: "cwd rules\n" } });
  });

  test("a setting's own text is used as written, in place of a file, from the workflow and from the config", async () => {
    const text = '  Say "hi".\n$HOME stays.\n';
    expect(
      await resolveSystemPrompt({
        workflow: { mode: "replace", text },
        config: append,
        cwd,
        configRoot,
      }),
    ).toEqual({ ok: true, value: { mode: "replace", text } });
    expect(
      await resolveSystemPrompt({
        workflow: undefined,
        config: { mode: "append", text },
        cwd,
        configRoot,
      }),
    ).toEqual({ ok: true, value: { mode: "append", text } });
  });

  test("a setting's own text that is only whitespace fails as empty", async () => {
    const workflow = { mode: "append", text: " \n\t" } as const;
    expect(await resolveSystemPrompt({ workflow, config: undefined, cwd, configRoot })).toEqual({
      ok: false,
      error: "systemPrompt text is empty",
    });
  });

  test.each([
    ["missing", "gone.md", "does not exist"],
    ["a folder", "folder", "cannot be read"],
    ["empty", "empty.md", "is empty"],
    ["only whitespace", "blank.md", "is empty"],
  ])(
    "a file that is %s fails, naming its absolute path and the reason",
    async (_, file, reason) => {
      mkdirSync(join(cwd, "folder"));
      writeFileSync(join(cwd, "empty.md"), "");
      writeFileSync(join(cwd, "blank.md"), " \n\t\n");
      const workflow = { mode: "replace", file } as const;
      const result = await resolveSystemPrompt({ workflow, config: append, cwd, configRoot });
      if (result.ok) throw new Error("expected a failure");
      expect(result.error).toContain(join(cwd, file));
      expect(result.error).toContain(reason);
    },
  );

  // "é" is 2 bytes, so a limit counted in characters would let the 8,001-byte texts through.
  test("a text of exactly 8000 UTF-8 bytes resolves, and one byte more fails, naming the path, the size and the limit", async () => {
    const path = join(cwd, "long.md");
    const workflow = { mode: "append", file: "long.md" } as const;
    const resolveText = (text: string) => {
      writeFileSync(path, text);
      return resolveSystemPrompt({ workflow, config: undefined, cwd, configRoot });
    };

    expect((await resolveText("é".repeat(4000))).ok).toBe(true);
    const result = await resolveText(`${"é".repeat(4000)}a`);

    if (result.ok) throw new Error("expected a failure");
    expect(result.error).toContain(path);
    expect(result.error).toContain("8001 bytes");
    expect(result.error).toContain("8000");
  });

  test("a setting's own text over 8000 bytes fails, naming its size and the limit", async () => {
    const workflow = { mode: "replace", text: "a".repeat(8_001) } as const;
    expect(await resolveSystemPrompt({ workflow, config: undefined, cwd, configRoot })).toEqual({
      ok: false,
      error: "systemPrompt text is too long: 8001 bytes, and the limit is 8000",
    });
  });
});

describe("the schemas", () => {
  test.each([
    ["an unknown mode", { mode: "prepend", file: "a.md" }],
    ["both a file and a text", { mode: "append", file: "a.md", text: "x" }],
    ["an extra key", { mode: "append", file: "a.md", path: "b.md" }],
    ["an empty file name", { mode: "append", file: "" }],
    ["an empty text", { mode: "append", text: "" }],
    ["neither a file nor a text", { mode: "append" }],
  ])("a setting with %s is rejected", (_, setting) => {
    expect(SystemPromptSettingSchema.safeParse(setting).success).toBe(false);
  });

  test("a resolved prompt with empty text is rejected", () => {
    expect(SystemPromptSchema.safeParse({ mode: "append", text: "" }).success).toBe(false);
  });
});

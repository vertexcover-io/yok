import { resolve } from "node:path";
import * as z from "zod";
import { NonEmptyStringSchema, type Result } from "./contracts.ts";
import { readIfExists } from "./files.ts";

const ModeSchema = z.enum(["append", "replace"]);

// The setting as a config or workflow file holds it: the text itself, or a file holding it.
export const SystemPromptSettingSchema = z.union([
  z.strictObject({ mode: ModeSchema, file: NonEmptyStringSchema }),
  z.strictObject({ mode: ModeSchema, text: NonEmptyStringSchema }),
]);
export type SystemPromptSetting = z.infer<typeof SystemPromptSettingSchema>;

// The resolved copy saved with the run; every launch uses it, so later edits to the file change
// nothing in that run.
export const SystemPromptSchema = z.strictObject({ mode: ModeSchema, text: NonEmptyStringSchema });
export type SystemPrompt = z.infer<typeof SystemPromptSchema>;

// The text travels in the tmux command that starts the agent, and tmux refuses a command over about
// 16 KB. The session's env, hooks and inputs share that room, so a shorter text can still not fit.
export const MAX_SYSTEM_PROMPT_BYTES = 8_000;

const readPromptFile = async (path: string): Promise<Result<string>> => {
  try {
    const text = await readIfExists(path);
    if (text === null) return { ok: false, error: `systemPrompt file ${path} does not exist` };
    if (text.trim() === "") return { ok: false, error: `systemPrompt file ${path} is empty` };
    return { ok: true, value: text };
  } catch (error) {
    return { ok: false, error: `systemPrompt file ${path} cannot be read: ${String(error)}` };
  }
};

type SystemPromptSources = Readonly<{
  workflow: SystemPromptSetting | "none" | undefined;
  config: SystemPromptSetting | undefined;
  // the folder the run starts in, which the workflow's file is relative to
  cwd: string;
  // the config's folder, which the config's file is relative to
  configRoot: string;
}>;

const readSettingText = async (
  setting: SystemPromptSetting,
  root: string,
): Promise<Result<Readonly<{ text: string; source: string }>>> => {
  if ("text" in setting) {
    const source = "systemPrompt text";
    return setting.text.trim() === ""
      ? { ok: false, error: `${source} is empty` }
      : { ok: true, value: { text: setting.text, source } };
  }
  const path = resolve(root, setting.file);
  const file = await readPromptFile(path);
  return file.ok
    ? { ok: true, value: { text: file.value, source: `systemPrompt file ${path}` } }
    : file;
};

// The workflow's setting, else the config's; the two are never merged.
export const resolveSystemPrompt = async ({
  workflow,
  config,
  cwd,
  configRoot,
}: SystemPromptSources): Promise<Result<SystemPrompt | undefined>> => {
  const setting = workflow ?? config;
  if (setting === undefined || setting === "none") return { ok: true, value: undefined };
  const read = await readSettingText(setting, workflow === undefined ? configRoot : cwd);
  if (!read.ok) return read;
  const { text, source } = read.value;
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_SYSTEM_PROMPT_BYTES) {
    return {
      ok: false,
      error: `${source} is too long: ${bytes} bytes, and the limit is ${MAX_SYSTEM_PROMPT_BYTES}`,
    };
  }
  return { ok: true, value: { mode: setting.mode, text } };
};

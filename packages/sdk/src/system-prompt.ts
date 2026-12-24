import { resolve } from "node:path";
import * as z from "zod";
import { NonEmptyStringSchema, type Result } from "./contracts.ts";
import { readIfExists } from "./files.ts";

const ModeSchema = z.enum(["append", "replace"]);

// The setting as a config or workflow file holds it.
export const SystemPromptSettingSchema = z.strictObject({
  mode: ModeSchema,
  file: NonEmptyStringSchema,
});
export type SystemPromptSetting = z.infer<typeof SystemPromptSettingSchema>;

// The resolved copy saved with the run; every launch uses it, so later edits to the file change
// nothing in that run.
export const SystemPromptSchema = z.strictObject({ mode: ModeSchema, text: NonEmptyStringSchema });
export type SystemPrompt = z.infer<typeof SystemPromptSchema>;

// replace drops the agent's own rules, so yok puts these back. A replaced prompt is for non-coding
// workflows: keep every word about coding out.
export const REPLACE_STARTER = `You are an agent doing a task for a person, inside a yok run.

Using tools:
- Use your tools to act and to check facts. Do not guess what a tool can tell you.
- Follow each tool's description and read its result. When a call fails, find out why before you try again.
- Report only what you did and checked. Say plainly what failed or was skipped.

Risky actions:
- Ask the person, and wait for the answer, before any action that is risky or cannot be undone, such as deleting or overwriting data, sending a message, publishing, spending money or changing who has access.
- A yes to one action is not a yes to the next.

The run's steps:
- The yok orchestrate commands drive the run. Follow the orchestrate instructions you are given: do the step the command hands you, report it as they say, then ask for the next one, until the run ends.
- Do not skip, reorder or invent steps, and do not report a step as done before it is.`;

// The text travels in the tmux command that starts the agent, and tmux refuses a command over about
// 16 KB. The session's env, hooks and inputs share that room, so a shorter text can still not fit.
const MAX_SYSTEM_PROMPT_BYTES = 8_000;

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

// The workflow's setting, else the config's; the two are never merged.
export const resolveSystemPrompt = async ({
  workflow,
  config,
  cwd,
  configRoot,
}: SystemPromptSources): Promise<Result<SystemPrompt | undefined>> => {
  const setting = workflow ?? config;
  if (setting === undefined || setting === "none") return { ok: true, value: undefined };
  const root = workflow === undefined ? configRoot : cwd;
  const path = resolve(root, setting.file);
  const file = await readPromptFile(path);
  if (!file.ok) return file;
  const text = setting.mode === "replace" ? `${REPLACE_STARTER}\n\n${file.value}` : file.value;
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_SYSTEM_PROMPT_BYTES) {
    const starter = setting.mode === "replace" ? " with yok's starter text" : "";
    return {
      ok: false,
      error: `systemPrompt file ${path} is too long: ${bytes} bytes${starter}, and the limit is ${MAX_SYSTEM_PROMPT_BYTES}`,
    };
  }
  return { ok: true, value: { mode: setting.mode, text } };
};

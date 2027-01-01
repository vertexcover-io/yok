// The yok extension for the pi coding agent.
//
// pi has no settings-file hooks like Claude/Codex, so this extension is the transport: it maps
// pi's in-process events onto the same `yok orchestrate hook … --agent pi --handler …` subcommands
// the other agents reach through their settings. It runs inside pi and loads only when `yok run`
// launches pi with `--extension <this file> --skill <orchestrate>` and `YOK_ORCHESTRATE_ARGV` set.
//
// Each handler builds the JSON the matching adapter in packages/core/src/agents/pi-hooks.ts parses,
// spawns the hook subcommand, and translates its reply back into pi's event result.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The argv of the `yok orchestrate` program, passed by the provider at launch (JSON array).
const orchestrateArgv: readonly string[] = (() => {
  const raw = process.env.YOK_ORCHESTRATE_ARGV;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
})();

// Whether this pi process was launched by yok; without it, every handler is a no-op.
const inYokRun = orchestrateArgv.length > 0 && process.env.YOK_RUN_ID !== undefined;

type HookOut = Readonly<{ stdout: string; error?: string }>;

// Runs one hook subcommand and returns its stdout. A hook must never trap the session, so every
// failure (spawn error, timeout, non-zero exit) returns empty output, which the adapter treats as
// "allow" or "no reply".
const runHook = (event: string, handler: string, input: unknown): HookOut => {
  if (!inYokRun) return { stdout: "" };
  const [program, ...rest] = orchestrateArgv;
  const result = spawnSync(
    program,
    [...rest, "hook", event, "--agent", "pi", "--handler", handler],
    { input: JSON.stringify(input), encoding: "utf8", env: process.env, timeout: 30_000, maxBuffer: 1024 * 1024 },
  );
  return { stdout: result.stdout ?? "", error: result.error?.message };
};

// A block reply from the stop hook is `{"decision":"block","reason":"…"}`; from pre-tool-use it is
// `{"block":true,"reason":"…"}`. Any other output means the handler allowed the call.
type BlockReply = Readonly<{ reason: string }>;
const parseBlock = (out: HookOut): BlockReply | undefined => {
  if (!out.stdout) return undefined;
  try {
    const json = JSON.parse(out.stdout.trim());
    const reason = typeof json?.reason === "string" ? json.reason : undefined;
    if (reason === undefined) return undefined;
    if (json.decision === "block" || json.block === true) return { reason };
  } catch {
    // not a block
  }
  return undefined;
};

// What the session-start hook adds to the agent's context: `{"context":"…"}`, or nothing.
const parseContext = (out: HookOut): string | undefined => {
  if (!out.stdout) return undefined;
  try {
    const context = JSON.parse(out.stdout.trim())?.context;
    return typeof context === "string" ? context : undefined;
  } catch {
    return undefined;
  }
};

// --- transcript: pi's session entries mapped to yok's TranscriptEntry --------------------------

type TextBlock = { type: "text"; text?: unknown };
type ToolBlock = { type: "toolCall" | "tool_use"; name?: unknown; arguments?: unknown; input?: unknown };

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((block): block is TextBlock => !!block && (block as TextBlock).type === "text")
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("\n")
      .trim();
  }
  return "";
};

// The last thing the agent said in this turn, which yok stores when a node fails for want of an
// answer. The walk stops at the turn's user message, so an earlier turn's text is never returned.
export const lastAssistantText = (entries: readonly unknown[]): string | undefined => {
  for (const entry of [...entries].reverse()) {
    const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (e.type !== "message") continue;
    if (e.message?.role === "user") return undefined;
    if (e.message?.role !== "assistant") continue;
    const text = textOf(e.message.content);
    if (text !== "") return text;
  }
  return undefined;
};

const bashCommandOf = (block: ToolBlock): string | undefined => {
  const input = block.input ?? block.arguments;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      return typeof parsed?.command === "string" ? parsed.command : undefined;
    } catch {
      return undefined;
    }
  }
  if (input && typeof input === "object" && typeof (input as { command?: unknown }).command === "string") {
    return (input as { command: string }).command;
  }
  return undefined;
};

// A user message contributes a prompt; an assistant message contributes its tool calls, as Claude
// and Codex transcripts do. Tool results, system messages and custom entries are skipped.
const entriesToTranscript = (entries: readonly unknown[]): unknown[] => {
  const out: unknown[] = [];
  for (const entry of entries) {
    const e = entry as { type?: unknown; message?: unknown };
    if (e.type !== "message" || !e.message || typeof e.message !== "object") continue;
    const msg = e.message as { role?: unknown; content?: unknown };
    if (msg.role === "user") {
      const text = textOf(msg.content);
      if (text !== "") out.push({ kind: "prompt", text });
      continue;
    }
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    for (const block of msg.content as ToolBlock[]) {
      if (!block || (block.type !== "toolCall" && block.type !== "tool_use")) continue;
      if (typeof block.name !== "string") continue;
      if (block.name === "bash") {
        const command = bashCommandOf(block);
        if (command !== undefined) out.push({ kind: "command", command });
      } else if (block.name === "ask_user_question") {
        out.push({ kind: "question" });
      } else {
        out.push({ kind: "tool", name: block.name });
      }
    }
  }
  return out;
};

// --- the run's MCP servers ----------------------------------------------------------------------

// One entry of the list yok saved with the run (McpServersSchema in @yok/sdk), which this file
// cannot import: it runs inside pi.
type YokMcpServer = Readonly<
  { url: string; tokenEnv?: string } | { command: string; args?: string[]; env?: string[] }
>;

// Read when pi loads the extension, as YOK_ORCHESTRATE_ARGV is; yok checked the list at launch.
const yokMcpServers = (): Readonly<Record<string, YokMcpServer>> => {
  try {
    return JSON.parse(process.env.YOK_MCP_SERVERS ?? "{}");
  } catch {
    return {};
  }
};

// pi expands ${NAME} from its own env, so only names travel. `direct` declares the tools to the
// model, as Claude and Codex do; pi's default needs codemode, which --no-extensions turns off.
const piMcpConfig = (server: YokMcpServer) =>
  "url" in server
    ? {
        url: server.url,
        ...(server.tokenEnv === undefined
          ? {}
          : { headers: { Authorization: `Bearer \${${server.tokenEnv}}` } }),
        exposure: "direct" as const,
      }
    : {
        command: server.command,
        ...(server.args === undefined ? {} : { args: server.args }),
        ...(server.env === undefined
          ? {}
          : { env: Object.fromEntries(server.env.map((key) => [key, `\${${key}}`])) }),
        exposure: "direct" as const,
      };

// --- the inbox: messages yok sends while pi runs ------------------------------------------------

// The text of the line writeToInbox in packages/core/src/agents/common.ts sends.
const messageText = (line: string): string | undefined => {
  try {
    const content = JSON.parse(line)?.message?.content;
    return typeof content === "string" ? content : undefined;
  } catch {
    return undefined;
  }
};

// hold and release: pi refuses a message during a /compact, so what comes then waits for its end.
type Inbox = Readonly<{ path: string; hold: () => void; release: () => void; close: () => void }>;

// pi has no inbox of its own, so this opens a socket and submits what arrives. The input box is left
// alone. While pi works, the message goes in after the running tool call, a question's included.
export const openInbox = (pi: Pick<ExtensionAPI, "sendUserMessage">, isIdle: () => boolean): Inbox => {
  // a new folder is closed to other users, and so is the socket in it
  const dir = mkdtempSync(join(tmpdir(), "yok-pi-"));
  const path = join(dir, "inbox.sock");
  let held: string[] | undefined;
  const submit = (text: string): void => {
    if (held !== undefined) held.push(text);
    else pi.sendUserMessage(text, isIdle() ? undefined : { deliverAs: "steer" });
  };
  const server = createServer((socket) => {
    let line = "";
    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      line += part;
    });
    socket.on("end", () => {
      const text = messageText(line);
      if (text !== undefined) submit(text);
    });
    socket.on("error", () => undefined);
  });
  server.on("error", () => undefined);
  server.listen(path);
  return {
    path,
    hold: () => {
      held ??= [];
    },
    // pi still refuses messages while its handlers for the compaction's end run
    release: () => {
      setTimeout(() => {
        const texts = held ?? [];
        held = undefined;
        if (texts.length > 0) submit(texts.join("\n\n"));
      }, 0);
    },
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

// --- the extension ------------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // A server of the same name in pi's mcp.json wins over one registered here. pi throws on an
  // entry it refuses, and a throw here would unload every hook below, so that entry is skipped.
  for (const [name, server] of Object.entries(yokMcpServers())) {
    try {
      pi.registerMcpServer(name, piMcpConfig(server));
    } catch {
      // skipped: the hooks matter more than one server
    }
  }

  const sessionIdOf = (ctx: { sessionManager: { getSessionId(): string } }) => ctx.sessionManager.getSessionId();

  let inbox: Inbox | undefined;

  // SessionStart: link the session to its run. pi reports reason "startup" for a fresh process and
  // "resume" for an interactive resume; a context node's new session also arrives as "startup". A
  // "reload" is the same session, whose shutdown closed its inbox.
  pi.on("session_start", (event, ctx) => {
    if (!inYokRun) return;
    inbox?.close();
    inbox = openInbox(pi, () => ctx.isIdle());
    runHook("session-start", "link-session", {
      session_id: sessionIdOf(ctx),
      source: event.reason,
      inbox: inbox.path,
    });
  });

  pi.on("session_shutdown", () => {
    inbox?.close();
    inbox = undefined;
  });

  pi.on("session_before_compact", (event) => {
    if (event.reason === "manual") inbox?.hold();
  });

  // A compaction completes in place, so its success is reported as the SessionStart source
  // "compact", which is how completeContextOnSessionStart knows a context node's compact is done.
  // Only a typed /compact is a context node's; pi's own threshold or overflow compactions are not.
  // The reminder follows every kind.
  pi.on("session_compact", (event, ctx) => {
    if (!inYokRun) return;
    const input = { session_id: sessionIdOf(ctx), source: "compact" };
    if (event.reason === "manual") {
      inbox?.release();
      runHook("session-start", "link-session", input);
    }
    const reminder = parseContext(runHook("session-start", "remind-progress", input));
    if (reminder !== undefined) pi.sendMessage({ customType: "yok", content: reminder, display: true });
  });

  // A compact that could not happen (e.g. "Nothing to compact") completes the node as not applied,
  // so the run carries on in the fuller session instead of waiting out the helper's cap.
  pi.on("session_compact_failed", (event, ctx) => {
    if (!inYokRun || event.reason !== "manual") return;
    inbox?.release();
    runHook("session-start", "link-session", { session_id: sessionIdOf(ctx), source: "compact-failed" });
  });

  // Stop: the end-of-turn boundary. The shared stop handlers decide whether the agent may settle;
  // any block keeps it going with the reason as its next message.
  pi.on("agent_before_settle", (event, ctx) => {
    if (!inYokRun) return undefined;
    const entries = ctx.sessionManager.getEntries();
    const lastMessage = lastAssistantText(entries);
    const input = {
      session_id: sessionIdOf(ctx),
      transcript: entriesToTranscript(entries),
      ...(lastMessage === undefined ? {} : { last_assistant_message: lastMessage }),
      // pi reports no in-flight background tasks; the orchestrate reference keeps background
      // commands inline with polling (see references/pi.md).
      waiting_on_background: false,
    };
    for (const handler of ["continue-workflow", "offer-learn"]) {
      const block = parseBlock(runHook("stop", handler, input));
      if (block !== undefined) {
        return {
          continue: true,
          // the returned list replaces the event's, so entries other extensions added are kept
          entries: [
            ...event.entries,
            { type: "custom_message", customType: "yok", content: block.reason, display: true },
          ],
        };
      }
    }
    return undefined;
  });

  // PreToolUse: the shared guards (record-guard, record-resumed, bash-antipatterns, question-guard,
  // question-notice) run for the tools that write files, run shells, or ask the user.
  const PRE_TOOL_HANDLERS: Readonly<Record<string, readonly string[]>> = {
    bash: ["record-guard", "record-resumed", "bash-antipatterns"],
    edit: ["record-guard", "record-resumed"],
    write: ["record-guard", "record-resumed"],
    ask_user_question: ["question-guard", "question-notice"],
  };

  pi.on("tool_call", (event, ctx) => {
    if (!inYokRun) return undefined;
    const handlers = PRE_TOOL_HANDLERS[event.toolName];
    if (handlers === undefined) return undefined;
    const input = {
      session_id: sessionIdOf(ctx),
      tool_name: event.toolName,
      tool_input: event.input,
      tool_call_id: event.toolCallId,
      cwd: ctx.cwd,
    };
    // pi runs a call only when the handler's result has no `block: true`
    for (const handler of handlers) {
      const block = parseBlock(runHook("pre-tool-use", handler, input));
      if (block !== undefined) return { block: true, reason: block.reason };
    }
    return undefined;
  });

  // PostToolUse: record the person's answers to ask_user_question. The tool itself is not
  // registered here — `ask_user_question` is an ecosystem convention (e.g. the
  // rpiv-ask-user-question extension), and registering it again would collide. The guards above
  // hook `tool_call` events by name, so whichever extension owns the tool reaches them.
  pi.on("tool_result", (event, ctx) => {
    if (!inYokRun || event.toolName !== "ask_user_question") return undefined;
    runHook("post-tool-use", "answer-notice", {
      session_id: sessionIdOf(ctx),
      tool_name: event.toolName,
      tool_input: event.input,
      tool_response: event.details,
      tool_call_id: event.toolCallId,
    });
    return undefined;
  });
}

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  type Exec,
  type ITerminal,
  type ITerminalHost,
  McpServersSchema,
  noopLogger,
  resolveMcpServers,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import * as z from "zod";
import { WorkflowAgentSchema } from "../workflow/types.ts";
import { claudeArgs } from "./claude.ts";
import { codexArgs } from "./codex.ts";
import MENU_SCREENS from "./fixtures/menu-screens.json";
import { agentProvider, findSessionAgent } from "./index.ts";
import { yokTerminalHost } from "./tmux.ts";

describe("findSessionAgent", () => {
  const sessions = [
    { agent: "claude" as const, sessionId: "c1" },
    { agent: "codex" as const, sessionId: "x1" },
    { agent: "pi" as const, sessionId: "p1" },
    { agent: "opencode" as const, sessionId: "o1" },
    { agent: "claude" as const, sessionId: "q1", mode: "chat" as const },
  ];

  test.each([
    ["a linked codex session", "x1", "codex"],
    ["a linked claude session", "c1", "claude"],
    ["a linked pi session", "p1", "pi"],
    ["an unlinked session", "nope", undefined],
    ["a session whose agent has no provider", "o1", undefined],
    ["a chat session, which is not a workflow session", "q1", undefined],
  ] as const)("%s gives %p", (_label, sessionId, agent) => {
    expect(findSessionAgent(sessions, sessionId)).toBe(agent);
  });
});

describe("agentProvider", () => {
  test("each workflow agent gets a provider of its own type", () => {
    const host = yokTerminalHost(noopLogger);
    for (const agent of ["claude", "codex", "pi"] as const) {
      expect(agentProvider({ agent, host, log: noopLogger }).type).toBe(agent);
    }
  });
});

// Whole visible screens of Claude Code 2.1.358, Codex 0.180.0 and pi 1.11.0. draft: what the input box
// holds, null when none shows.
const screens = z
  .array(
    z.object({
      agent: WorkflowAgentSchema,
      name: z.string(),
      screen: z.array(z.string()),
      draft: z.string().nullable(),
    }),
  )
  .parse(MENU_SCREENS)
  .map(({ screen, ...rest }) => ({ ...rest, screen: screen.join("\n") }));

describe("an agent's input box on a whole screen", () => {
  // Shows `cleared` at once when the box is cleared, and `later` 800 ms after that.
  const screenPane = (screen: string, cleared: string, later = cleared) => {
    let clearedAt = Number.POSITIVE_INFINITY;
    const show = () => {
      if (clearedAt === Number.POSITIVE_INFINITY) return screen;
      return Date.now() - clearedAt < 800 ? cleared : later;
    };
    const calls: (string | readonly string[])[] = [];
    const asked: (number | undefined)[] = [];
    const pane = {
      capture: async (lines?: number) => {
        asked.push(lines);
        return { ok: true as const, value: show() };
      },
      sendText: async (text: string) => {
        calls.push(text);
        return { ok: true as const, value: undefined };
      },
      sendKeys: async (keys: readonly string[]) => {
        calls.push(keys);
        if (keys.includes("C-u")) clearedAt = Date.now();
        return { ok: true as const, value: undefined };
      },
    } as unknown as ITerminal;
    return { pane, calls, asked };
  };
  const providerOf = (agent: z.infer<typeof WorkflowAgentSchema>) =>
    agentProvider({ agent, host: recordingHost([]), log: noopLogger });

  test.each(screens)(
    "$agent, $name: readScreen gives the visible screen alone, $draft in the box and whether it works",
    async ({ agent, name, screen, draft }) => {
      const { pane, asked } = screenPane(screen, screen);
      expect(await providerOf(agent).readScreen(pane)).toEqual({
        ok: true,
        value: { text: screen, draft, isWorking: name.startsWith("at work") },
      });
      expect(asked).toEqual([0]);
    },
  );

  test.each([
    ["claude", `✻ Compacting…\n\n${"─".repeat(80)}\n❯\n${"─".repeat(80)}`],
    ["codex", "• Working (3s • esc to interrupt)\n\n› \n\n  GPT-6.1 Sol high · /repo"],
    [
      "codex",
      "• Working (1m 03s • esc to interrupt) · 1 background terminal running\n\n› \n\n  GPT-6.1 Sol high · /repo",
    ],
    ["pi", `── ⠋ Working ${"─".repeat(20)}\n\n${"─".repeat(33)}\n/repo`],
  ] as const)("%s at work over an empty box reads as working", async (agent, screen) => {
    const { pane } = screenPane(screen, screen);
    expect(await providerOf(agent).readScreen(pane)).toEqual({
      ok: true,
      value: { text: screen, draft: "", isWorking: true },
    });
  });

  test.each([
    "• Codex shows (esc to interrupt) · then a timer",
    '• The line reads "Working (3s • esc to interrupt)" · while it works',
  ])("codex: a transcript that quotes the words is not at work: %s", async (line) => {
    const screen = `${line}\n\n› \n\n  GPT-6.1 Sol high · /repo`;
    const { pane } = screenPane(screen, screen);
    expect(await providerOf("codex").readScreen(pane)).toMatchObject({
      value: { isWorking: false },
    });
  });

  test.each(screens.filter(({ draft }) => draft === null))(
    "$agent, $name: with no input box, a message to type gets no key",
    async ({ agent, screen }) => {
      const { pane, calls } = screenPane(screen, screen);
      expect(await providerOf(agent).sendMessage(pane, "a comment", undefined)).toEqual({
        ok: true,
        value: "not-ready",
      });
      expect(calls).toEqual([]);
    },
  );

  // Claude 2.1.358 shows the empty box for 0.7 seconds more, then hands the keyboard to the question.
  test("a question that takes the keyboard once the draft is cleared gets neither text nor Enter", async () => {
    const find = (wanted: string) => screens.find(({ name }) => name === wanted)?.screen ?? "";
    const { pane, calls } = screenPane(
      find("a question above a draft"),
      `${"─".repeat(130)}\n❯\n${"─".repeat(130)}`,
      find("a question"),
    );

    expect(await providerOf("claude").sendMessage(pane, "a comment", undefined)).toEqual({
      ok: true,
      value: "not-ready",
    });
    expect(calls).toEqual([["C-k", "C-u"]]);
  });
});

// Records what each launch would run, and starts nothing.
const recordingHost = (argvs: (readonly string[])[]): ITerminalHost => ({
  checks: [],
  create: (spec) => {
    argvs.push(spec.argv);
    return Promise.resolve({ ok: false, error: "not started" });
  },
  find: () => {
    throw new Error("no pane in this test");
  },
  list: () => Promise.resolve([]),
});

describe("agentProvider binaries", () => {
  afterEach(() => mock.restore());

  test("SC5: YOK_CLAUDE_BIN, YOK_CODEX_BIN and YOK_PI_BIN choose the program each provider checks and launches", async () => {
    const env = {
      YOK_CLAUDE_BIN: "/bin/fake-claude",
      YOK_CODEX_BIN: "/bin/fake-codex",
      YOK_PI_BIN: "/bin/fake-pi",
    };
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, ...env });
    const cases = [
      { agent: "claude", binary: "/bin/fake-claude" },
      { agent: "codex", binary: "/bin/fake-codex" },
      { agent: "pi", binary: "/bin/fake-pi" },
    ] as const;
    for (const { agent, binary } of cases) {
      const checked: string[] = [];
      const exec: Exec = (command) => {
        checked.push(command);
        return Promise.resolve({ code: 0, stdout: "1.0.0", stderr: "" });
      };
      const launched: (readonly string[])[] = [];
      const provider = agentProvider({
        agent,
        host: recordingHost(launched),
        log: noopLogger,
      });

      await Promise.all(provider.checks.map((check) => check.run({ root: "/repo", exec })));
      await provider.launch({ cwd: "/repo" });

      expect(checked).toEqual([binary]);
      expect(launched.map((argv) => argv[0])).toEqual([binary]);
    }
  });
});

describe("the mcpServers size check", () => {
  const shapes = {
    "stdio servers with 20 variables each": (i: number) => ({
      command: "x",
      env: Array.from({ length: 20 }, (_, j) => `V_${i}_${j}`),
    }),
    "bare stdio servers": () => ({ command: "x" }),
    "HTTP servers with a token": () => ({ url: "https://a.b/m", tokenEnv: "T" }),
  };
  const list = (shape: (i: number) => object, count: number) =>
    McpServersSchema.parse(
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`s${i}`, shape(i)])),
    );

  test.each(Object.entries(shapes))(
    "the longest list of %s the check accepts is at most 8000 bytes in Claude's and Codex's form",
    (_label, shape) => {
      const fits = (count: number) =>
        resolveMcpServers({
          config: undefined,
          workflow: list(shape, count),
          systemPrompt: undefined,
        }).ok;
      const count = Array.from({ length: 1_000 }, (_, i) => i + 1).findLast(fits) ?? 0;
      const servers = list(shape, count);
      const claude = claudeArgs({ mcpServers: servers }).join(" ");
      const codex =
        codexArgs({ mcpServers: servers }).join(" ").length - codexArgs({}).join(" ").length;

      expect(count).toBeGreaterThan(0);
      expect(claude.length).toBeLessThanOrEqual(8_000);
      expect(codex).toBeLessThanOrEqual(8_000);
    },
  );
});

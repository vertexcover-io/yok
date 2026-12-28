import { describe, expect, test } from "bun:test";
import { McpServersSchema, missingMcpEnv, resolveMcpServers } from "./mcp-servers.ts";

const LINEAR = { url: "https://mcp.linear.app/mcp", tokenEnv: "LINEAR_TOKEN" } as const;
const TOOL = { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] } as const;

describe("McpServersSchema", () => {
  test.each([
    ["an HTTP server with a token variable", { linear: LINEAR }],
    ["an HTTP server with no token", { docs: { url: "http://127.0.0.1:8080/mcp" } }],
    ["a stdio server with args and env", { mytool: TOOL }],
    ["a stdio server with only a command", { "my_tool-2": { command: "my-server" } }],
    ["a plain http url on localhost", { docs: { url: "http://localhost:3000/mcp" } }],
    ["an upper-case HTTPS url", { docs: { url: "HTTPS://X.DEV/mcp" } }],
  ])("accepts %s", (_, servers) => {
    expect(McpServersSchema.parse(servers)).toEqual(servers);
  });

  test.each([
    ["both a url and a command", { both: { url: "https://x.dev/mcp", command: "npx" } }],
    ["neither a url nor a command", { none: { args: ["a"] } }],
    ["an unknown key", { linear: { ...LINEAR, headers: { A: "b" } } }],
    ["args on an HTTP server", { linear: { ...LINEAR, args: ["a"] } }],
    ["tokenEnv on a stdio server", { mytool: { ...TOOL, tokenEnv: "T" } }],
    ["a url that is not one", { linear: { url: "not a url" } }],
    ["a url with no scheme", { docs: { url: "localhost:3000/mcp" } }],
    ["a url with a mistyped scheme", { docs: { url: "htps://x.dev/mcp" } }],
    ["a websocket url", { docs: { url: "ws://x.dev/mcp" } }],
    ["a name with a dot", { "my.tool": TOOL }],
    ["a name with a space", { "my tool": TOOL }],
    ["an empty name", { "": TOOL }],
    ["a variable name with a $", { mytool: { command: "npx", env: ["$KEY"] } }],
    ["a token that looks like a value", { linear: { url: LINEAR.url, tokenEnv: "lin_api 123" } }],
    ["an empty command", { mytool: { command: "" } }],
  ])("refuses %s", (_, servers) => {
    expect(McpServersSchema.safeParse(servers).success).toBe(false);
  });
});

describe("resolveMcpServers", () => {
  test("with no servers in the config or the workflow, the run has none", () => {
    expect(
      resolveMcpServers({ config: undefined, workflow: undefined, systemPrompt: undefined }),
    ).toEqual({ ok: true, value: undefined });
    expect(resolveMcpServers({ config: {}, workflow: {}, systemPrompt: undefined })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test("the config's and the workflow's servers are joined by name, and on a clash the workflow's entry replaces the config's whole", () => {
    const config = { linear: LINEAR, mytool: TOOL };
    const workflow = { mytool: { command: "other-server" }, docs: { url: "https://d.dev/mcp" } };

    expect(resolveMcpServers({ config, workflow, systemPrompt: undefined })).toEqual({
      ok: true,
      value: { linear: LINEAR, mytool: { command: "other-server" }, docs: workflow.docs },
    });
  });

  test("two names that differ only in - and _ are refused, since Pi reads them as one and drops the second", () => {
    const refused = {
      ok: false,
      error:
        'mcpServers "my-tool" and "my_tool" clash: Pi reads - and _ in a name as the same. Rename one',
    } as const;
    const [dash, underscore] = [{ "my-tool": TOOL }, { my_tool: TOOL }];

    expect(
      resolveMcpServers({ config: dash, workflow: underscore, systemPrompt: undefined }),
    ).toEqual(refused);
    expect(
      resolveMcpServers({
        config: undefined,
        workflow: { ...dash, ...underscore },
        systemPrompt: undefined,
      }),
    ).toEqual(refused);
  });

  // An agent's form is longer than yok's JSON: the check counts 48 bytes more per server, and
  // each variable name again plus 6, against 8000 bytes shared with the systemPrompt.
  const resolveAlone = (workflow: Record<string, unknown>) =>
    resolveMcpServers({
      config: undefined,
      workflow: McpServersSchema.parse(workflow),
      systemPrompt: undefined,
    });

  test("a list counted at 8000 bytes resolves, and one byte more is refused naming its size and the limit", () => {
    const sized = (bytes: number) => {
      const shell = JSON.stringify({ big: { command: "" } }).length + 48;
      return { big: { command: "a".repeat(bytes - shell) } };
    };

    expect(resolveAlone(sized(8_000)).ok).toBe(true);
    expect(resolveAlone(sized(8_001))).toEqual({
      ok: false,
      error:
        "mcpServers are too long: 8001 bytes on the agent's command line, and the limit is 8000",
    });
  });

  test("13 servers with 20 variables each, 5.8 KB as JSON but 12 KB in Claude's form, are refused", () => {
    const servers = Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [
        `s${i}`,
        { command: "x", env: Array.from({ length: 20 }, (_, j) => `SOME_VARIABLE_${i}_${j}`) },
      ]),
    );

    expect(resolveAlone(servers)).toMatchObject({
      ok: false,
      error: expect.stringContaining("the limit is 8000"),
    });
  });

  test("the systemPrompt's bytes count towards the same 8000, so a list that fits alone is refused beside a long prompt", () => {
    const workflow = { mytool: TOOL };
    const counted = JSON.stringify(workflow).length + 48 + "MYTOOL_KEY".length + 6;
    const prompt = (bytes: number) => ({ mode: "append", text: "é".repeat(bytes / 2) }) as const;
    const fits = 8_000 - counted - (counted % 2);

    expect(resolveMcpServers({ config: undefined, workflow, systemPrompt: prompt(fits) }).ok).toBe(
      true,
    );
    expect(
      resolveMcpServers({ config: undefined, workflow, systemPrompt: prompt(fits + 2) }),
    ).toEqual({
      ok: false,
      error: `mcpServers are too long: ${counted} bytes on the agent's command line, and beside the systemPrompt's ${fits + 2} bytes the two may take 8000`,
    });
  });
});

describe("missingMcpEnv", () => {
  const servers = { linear: LINEAR, mytool: TOOL, docs: { url: "https://d.dev/mcp" } };

  test.each<[string, Record<string, string>, string[]]>([
    [
      "every named variable set to a value is nothing missing",
      { LINEAR_TOKEN: "lin_1", MYTOOL_KEY: "k" },
      [],
    ],
    [
      "an unset and an empty variable are each named with their server, the token one and the env one alike",
      { MYTOOL_KEY: "" },
      ["linear needs LINEAR_TOKEN, which is not set", "mytool needs MYTOOL_KEY, which is empty"],
    ],
  ])("%s", (_case, env, missing) => {
    expect(missingMcpEnv(servers, env)).toEqual(missing);
  });
});

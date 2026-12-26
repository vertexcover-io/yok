import * as z from "zod";
import { NonEmptyStringSchema, type Result } from "./contracts.ts";
import { MAX_SYSTEM_PROMPT_BYTES, type SystemPrompt } from "./system-prompt.ts";

// The name of an environment variable, never its value: the agent reads the value itself.
const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

// Pi refuses any other scheme by throwing, which unloads yok's whole extension.
const HttpServerSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/i }),
  tokenEnv: EnvNameSchema.optional(),
});

const StdioServerSchema = z.strictObject({
  command: NonEmptyStringSchema,
  args: z.array(z.string()).readonly().optional(),
  env: z.array(EnvNameSchema).readonly().optional(),
});

export const McpServerSchema = z.union([HttpServerSchema, StdioServerSchema]);
export type McpServer = z.infer<typeof McpServerSchema>;

// Pi allows only these characters in a server's name, so every agent gets the same names.
export const McpServersSchema = z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), McpServerSchema);
export type McpServers = z.infer<typeof McpServersSchema>;

type McpServerSources = Readonly<{
  config: McpServers | undefined;
  workflow: McpServers | undefined;
  // resolved first, since the list travels in the same tmux command as the prompt
  systemPrompt: SystemPrompt | undefined;
}>;

const namesOf = (server: McpServer): readonly string[] =>
  "url" in server ? [server.tokenEnv ?? []].flat() : (server.env ?? []);

// An upper bound of the longest agent's form of the list: Claude writes each variable name again
// as "${NAME}", Codex adds a -c flag and empty lists per server.
const agentFormBytes = (servers: McpServers): number =>
  Object.values(servers).reduce(
    (sum, server) => sum + 48 + namesOf(server).reduce((names, key) => names + key.length + 6, 0),
    Buffer.byteLength(JSON.stringify(servers)),
  );

// Two names Pi takes for one server. It would drop the second, so the run would lose its tools.
const findNameClash = (names: readonly string[]): readonly [string, string] | undefined => {
  const seen = new Map<string, string>();
  for (const name of names) {
    const piName = name.replaceAll("-", "_");
    const earlier = seen.get(piName);
    if (earlier !== undefined) return [earlier, name];
    seen.set(piName, name);
  }
  return undefined;
};

// The workflow's entry replaces a config entry of the same name whole. The list shares the system
// prompt's room in the one tmux command that starts the agent, counted in the agent's form.
export const resolveMcpServers = ({
  config,
  workflow,
  systemPrompt,
}: McpServerSources): Result<McpServers | undefined> => {
  const servers = { ...config, ...workflow };
  if (Object.keys(servers).length === 0) return { ok: true, value: undefined };
  const clash = findNameClash(Object.keys(servers));
  if (clash !== undefined) {
    return {
      ok: false,
      error: `mcpServers "${clash[0]}" and "${clash[1]}" clash: Pi reads - and _ in a name as the same. Rename one`,
    };
  }
  const bytes = agentFormBytes(servers);
  const promptBytes = systemPrompt === undefined ? 0 : Buffer.byteLength(systemPrompt.text);
  if (bytes + promptBytes <= MAX_SYSTEM_PROMPT_BYTES) return { ok: true, value: servers };
  const limit =
    promptBytes === 0
      ? `the limit is ${MAX_SYSTEM_PROMPT_BYTES}`
      : `beside the systemPrompt's ${promptBytes} bytes the two may take ${MAX_SYSTEM_PROMPT_BYTES}`;
  return {
    ok: false,
    error: `mcpServers are too long: ${bytes} bytes on the agent's command line, and ${limit}`,
  };
};

// One line per variable a server names that env leaves unset or empty.
export const missingMcpEnv = (
  servers: McpServers,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] =>
  Object.entries(servers).flatMap(([name, server]) =>
    namesOf(server).flatMap((key) => {
      const value = env[key];
      if (value === undefined) return [`${name} needs ${key}, which is not set`];
      return value === "" ? [`${name} needs ${key}, which is empty`] : [];
    }),
  );

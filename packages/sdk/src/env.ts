import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import type { AgentType } from "./agent.ts";
import type { EnvLayer } from "./config.ts";
import type { Result } from "./contracts.ts";
import { readIfExists, readText } from "./files.ts";
import { prependPath, processEnv } from "./process.ts";
import { type WorkflowRun, yokHome } from "./registry.ts";
import type { IStorage } from "./repositories.ts";
import { type CheckoutConfig, findConfigRoot, findRoot } from "./runs.ts";
import { ownerEnv } from "./users.ts";

// The checkout's own .env if it has one, else the main checkout's; the two are never merged.
// A repo inside a meta repo looks in the folder findConfigRoot picks.
const readEnvFile = async (cwd: string): Promise<string | null> => {
  const folder = await findConfigRoot(cwd);
  const own = await readIfExists(join(folder.ok ? folder.value : cwd, ".env"));
  if (own !== null) return own;
  const main = await findRoot(cwd);
  return main.ok ? readIfExists(join(main.value, ".env")) : null;
};

// Read on every call so a long-running process never sees stale values. A key the file sets
// wins; otherwise the process environment supplies it.
export const readProjectEnv = async (cwd: string, key: string): Promise<string | undefined> =>
  parseEnv((await readEnvFile(cwd)) ?? "")[key] ?? processEnv()[key];

const parseEnvFile = (content: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(parseEnv(content)).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

const readNamedEnvFile = async (path: string): Promise<Result<Record<string, string>>> => {
  const content = await readText(path);
  return content.ok ? { ok: true, value: parseEnvFile(content.value) } : content;
};

// Variables an agent CLI reads itself. From an app's env file they would swap the user's login
// for the app's key or send the agent's traffic to the app's gateway, so only env sets them.
const AGENT_OWN_PREFIXES: Readonly<Record<AgentType, readonly string[]>> = {
  claude: ["ANTHROPIC_", "CLAUDE_", "NODE_OPTIONS"],
  codex: ["OPENAI_", "CODEX_"],
  pi: [],
  opencode: [],
};

const withoutAgentOwn = (
  file: Readonly<Record<string, string>>,
  agent: AgentType,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(file).filter(
      ([key]) => !AGENT_OWN_PREFIXES[agent].some((prefix) => key.startsWith(prefix)),
    ),
  );

const readLayer = async (
  layer: EnvLayer,
  dir: string,
  agent: AgentType,
): Promise<Result<Record<string, string>>> => {
  if (layer.envFile === undefined) return { ok: true, value: { ...layer.env } };
  const file = await readNamedEnvFile(resolve(dir, layer.envFile));
  return file.ok
    ? { ok: true, value: { ...withoutAgentOwn(file.value, agent), ...layer.env } }
    : file;
};

// The one place a run's env is put together, from the project's .env, then the config's envFile
// and env, then the workflow's: a later layer wins. agent is the one the session launches; the
// config's envFile resolves against its folder, the workflow's against cwd.
export const loadEnv = async (
  checkout: CheckoutConfig,
  workflow: EnvLayer & Readonly<{ agent: AgentType }>,
  cwd: string,
): Promise<Result<Record<string, string>>> => {
  const { agent } = workflow;
  const [project, config, own] = await Promise.all([
    readEnvFile(cwd),
    readLayer(checkout.config, checkout.root, agent),
    readLayer(workflow, cwd, agent),
  ]);
  if (!config.ok) return config;
  if (!own.ok) return own;
  const projectEnv = withoutAgentOwn(parseEnvFile(project ?? ""), agent);
  return { ok: true, value: { ...projectEnv, ...config.value, ...own.value } };
};

// Whether a run works with its starter's GitHub login, not the server's own.
export const usesStarterLogin = ({ source, user }: Pick<WorkflowRun, "source" | "user">): boolean =>
  source === "slack" || (source === "web" && user !== undefined);

// A Slack run, or a web run with a yok user, gets its starter's GitHub env, read afresh so a token
// connected mid-run is used. A Slack run no yok user started gets none. Any other run, a web run on
// a local server included, keeps the server's own login.
export const loadRunGitHubEnv = async (
  storage: IStorage,
  env: Readonly<Record<string, string>>,
  runId: string,
  home: string,
): Promise<Readonly<Record<string, string>>> => {
  const run = await storage.runs.findRun(runId);
  if (run === undefined || !usesStarterLogin(run)) return env;
  const owner = run.user === undefined ? undefined : await storage.users.find(run.user);
  return ownerEnv(env, home, owner);
};

// What a run's agent session starts with: the run's env, under yok's own variables, with the
// shim folder first on PATH so the session's `yok` is the program that started the run. A yok
// token, and the shared password from before it, are blanked, not dropped, because the session's
// env is laid over the server's own.
export const sessionEnv = async (
  storage: IStorage,
  env: Readonly<Record<string, string>>,
  runId: string,
  home: string,
  shimDir: string,
): Promise<Record<string, string>> => ({
  ...(await loadRunGitHubEnv(storage, env, runId, home)),
  PATH: prependPath(shimDir, env.PATH ?? processEnv().PATH),
  YOK_RUN_ID: runId,
  YOK_HOME: home,
  YOK_SERVER_TOKEN: "",
  YOK_SERVER_USER: "",
  YOK_SERVER_PASSWORD: "",
});

export const homeEnvPath = (home: string = yokHome()): string => join(home, ".env");

// A missing file reads as empty; any other failure throws, so a public server that cannot read its
// domain fails instead of acting as one without a domain.
export const readHomeFile = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
};

export const readHomeEnv = (home: string): Record<string, string | undefined> =>
  parseEnv(readHomeFile(homeEnvPath(home)));

// The domain a reverse proxy in front of yok answers on, or undefined when none is set. A browser
// sends its Host lowercase and without a scheme, so the saved value is cleaned to match.
export const readServerDomain = (home: string): string | undefined => {
  const domain = (readHomeEnv(home).SERVER_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/\/+$/, "");
  return domain || undefined;
};

// Plain http only for this machine: any other domain is reached through a proxy doing https.
export const publicOrigin = (domain: string): string =>
  `${/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(domain) ? "http" : "https"}://${domain}`;

// Where a person outside this machine opens the run viewer, or undefined when the server has no
// public domain, or only a loopback one, and only this machine could open a link.
export const readViewerOrigin = (home: string = yokHome()): string | undefined => {
  const domain = readServerDomain(home);
  if (domain === undefined || publicOrigin(domain).startsWith("http:")) return undefined;
  return publicOrigin(domain);
};

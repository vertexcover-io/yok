import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command, Option } from "@commander-js/extra-typings";
import { agentBinary, uninstallPlugin, type WorkflowAgent, YOK_REPO } from "@yok/core";
import { execWithTimeout, type Result, spawnInteractive, yokHome } from "@yok/sdk";
import {
  backedUpSince,
  backupStamps,
  isCompiled,
  migrateHomeWithBackup,
  processEnv,
  restoreHome,
  VERSION,
} from "@yok/sdk/internal";
import * as z from "zod";
import { fail, runningServer, stopServer } from "./client.ts";
import {
  agentOption,
  agentsOnPath,
  installedBy,
  type PackageManager,
  updateAgents,
} from "./plugin.ts";

const PLATFORMS: Readonly<Record<string, string>> = { darwin: "darwin", linux: "linux" };
const ARCHES: Readonly<Record<string, string>> = { arm64: "arm64", x64: "x64" };

export const assetName = (platform: string, arch: string): string => {
  const os = PLATFORMS[platform];
  const cpu = ARCHES[arch];
  if (os === undefined || cpu === undefined) {
    throw new Error(`no yok build for ${platform}-${arch}`);
  }
  return `yok-${os}-${cpu}`;
};

const ReleasesSchema = z.array(
  z.object({
    tag_name: z.string(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    assets: z.array(z.object({ name: z.string(), url: z.string() })),
  }),
);
type Releases = z.infer<typeof ReleasesSchema>;

// GitHub lists releases newest first, so the first match is the newest.
export const pickRelease = (
  releasesJson: unknown,
  asset: string,
  preRelease: boolean,
): string | null =>
  ReleasesSchema.parse(releasesJson).find(
    (r) => !r.draft && (preRelease || !r.prerelease) && r.assets.some((a) => a.name === asset),
  )?.tag_name ?? null;

// checksums.txt is `shasum -a 256` output: "HASH  NAME" per line.
export const checksumFor = (checksums: string, asset: string): string | null =>
  checksums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === asset)?.[0] ?? null;

const DEV_UPDATE = "yok-dev runs from its own checkout: update it with bun run dev:update";
const START_SERVER = "Start the server: yok server start";
// For the newest release already in place: the release it replaced is unknown here.
const RELEASE_ROLLBACK_HINT =
  'To go back to the yok you had, install its release again: gh api repos/vertexcover-io/yok/contents/install.sh -H "Accept: application/vnd.github.raw" | YOK_VERSION=vOLD_VERSION sh';
const MIGRATE_FROM_SOURCE = "from source, migrate with: bun run db:migrate";

const serverRunning = (pid: number): string =>
  `the yok server is running (pid ${pid}); stop it first (yok server stop), then run yok update again`;

export type ManagedUpdate = Readonly<{ upgrade: readonly [string, ...string[]]; binary: string }>;

// binary is the path that holds the upgraded yok. Homebrew removes the old version's Cellar
// folder, so its opt link is the path that follows the upgrade; npm replaces the file in place.
export const managedUpdate = (
  manager: PackageManager,
  execPath: string,
  preRelease: boolean,
): Result<ManagedUpdate> => {
  if (manager === "npm") {
    const tag = preRelease ? "next" : "latest";
    const upgrade = ["npm", "install", "-g", `@vertexcover/yok@${tag}`] as const;
    return { ok: true, value: { upgrade, binary: execPath } };
  }
  if (preRelease) {
    return {
      ok: false,
      error: "Homebrew ships stable releases only: drop --pre-release, or install yok with npm",
    };
  }
  const prefix = execPath.slice(0, execPath.indexOf("/Cellar/yok/"));
  return {
    ok: true,
    value: { upgrade: ["brew", "upgrade", "yok"], binary: `${prefix}/opt/yok/bin/yok` },
  };
};

const MANAGED_UNINSTALL: Readonly<Record<PackageManager, string>> = {
  homebrew: "brew uninstall yok",
  npm: "npm rm -g @vertexcover/yok",
};

// Homebrew links bin/yok to its Cellar, so the real path is the one that names the manager.
const realExecPath = (): string => realpathSync(process.execPath);
const DEV_UNINSTALL = "yok-dev is this checkout: there is nothing to uninstall";

const ghAuthToken = (): string | null => {
  const result = Bun.spawnSync(["gh", "auth", "token"], { stdout: "pipe", stderr: "ignore" });
  return result.success ? result.stdout.toString() : null;
};

// The repo is private, so every API call needs a token from someone who can see it.
export const githubToken = (gh: () => string | null = ghAuthToken): string | null => {
  const token = processEnv().GH_TOKEN || processEnv().GITHUB_TOKEN || gh()?.trim();
  return token ? token : null;
};

const authorization = (token: string | null): Record<string, string> =>
  token === null ? {} : { Authorization: `Bearer ${token}` };

// An asset's API URL redirects to storage that rejects a second credential, so the token goes
// only to the API and the redirect is followed without it.
const download = async (url: string, token: string | null): Promise<Uint8Array> => {
  const headers = { ...authorization(token), Accept: "application/octet-stream" };
  const first = await fetch(url, { headers, redirect: "manual" });
  const location = first.headers.get("location");
  const response =
    first.status >= 300 && first.status < 400 && location ? await fetch(location) : first;
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const sha256 = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export type UpdateTarget = Readonly<{
  execPath: string;
  releasesUrl: string;
  token: string | null;
  version: string;
  // the yok home whose yok.db the new binary migrates
  home: string;
}>;

type ReleaseSource = Omit<UpdateTarget, "token">;

const RELEASES_URL = `https://api.github.com/repos/${YOK_REPO}/releases?per_page=30`;

const NO_ACCESS = `yok is private: run gh auth login with an account that can see ${YOK_REPO}, or set GH_TOKEN`;

const assetUrl = (releases: Releases, tag: string, name: string): string => {
  const url = releases.find((r) => r.tag_name === tag)?.assets.find((a) => a.name === name)?.url;
  if (url === undefined) throw new Error(`release ${tag} has no ${name}`);
  return url;
};

// Returns the problem, or null once the new binary has migrated the home and is in place. A
// failed migration leaves the old binary and db; a failed swap puts the db back from its backup.
const replaceBinary = async (
  target: UpdateTarget,
  releases: Releases,
  tag: string,
  asset: string,
): Promise<string | null> => {
  const [binary, checksums] = await Promise.all([
    download(assetUrl(releases, tag, asset), target.token),
    download(assetUrl(releases, tag, "checksums.txt"), target.token).then((bytes) =>
      new TextDecoder().decode(bytes),
    ),
  ]);
  if (checksumFor(checksums, asset) !== sha256(binary)) {
    return `checksum mismatch for ${asset}; the installed yok is unchanged`;
  }
  // Beside the installed binary, so the final rename never crosses filesystems.
  const side = join(dirname(target.execPath), ".update");
  const next = join(side, asset);
  await mkdir(side, { recursive: true });
  await writeFile(next, binary);
  await chmod(next, 0o755);
  const stamps = backupStamps(target.home);
  const migrated = await spawnInteractive(next, ["update", "--migrate-only"], {
    cwd: process.cwd(),
    env: { YOK_HOME: target.home },
  });
  if (migrated !== 0) {
    await rm(side, { recursive: true, force: true });
    return `${tag} did not migrate yok.db; the installed yok ${target.version} and yok.db are unchanged`;
  }
  // Renaming over the running file is safe on macOS and Linux: the process keeps its open copy.
  try {
    await rename(next, target.execPath);
  } catch (error) {
    restoreHome(backedUpSince(stamps));
    const message = error instanceof Error ? error.message : String(error);
    return `could not put ${tag} at ${target.execPath} (${message}); yok.db is back as it was`;
  } finally {
    await rm(side, { recursive: true, force: true });
  }
  return null;
};

// binaryReady: the newest release is in place at execPath, whatever the plugin install did.
export type UpdateOutcome = Readonly<{ code: number; binaryReady: boolean }>;

const failed = (message: string): UpdateOutcome => {
  console.error(message);
  return { code: 1, binaryReady: false };
};

// The migration a yok being installed runs on HOME, from yok update or install.sh: never while
// the server holds the old schema open, and both files or neither.
export const migrateOnly = async (home: string = yokHome()): Promise<number> => {
  const running = await runningServer(home);
  if (running !== null) return failed(serverRunning(running.pid)).code;
  try {
    migrateHomeWithBackup(home);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failed(`yok.db was not migrated and is unchanged: ${message}`).code;
  }
};

// Only the agents the user named go along: the new binary picks the rest, since it alone knows
// every agent its release supports.
const installPluginWith = (
  binary: string,
  named: readonly WorkflowAgent[] | undefined,
): Promise<number> =>
  spawnInteractive(
    binary,
    ["plugin", "install", ...(named ?? []).flatMap((agent) => ["--agent", agent])],
    { cwd: process.cwd() },
  );

// Returns the exit code. The plugin install runs in target.execPath after the swap: the new binary
// knows its own version, which this process does not.
export const runUpdate = async (
  target: UpdateTarget,
  named: readonly WorkflowAgent[] | undefined,
  preRelease: boolean,
): Promise<UpdateOutcome> => {
  const asset = assetName(process.platform, process.arch);
  const listed = await fetch(target.releasesUrl, {
    headers: { ...authorization(target.token), Accept: "application/vnd.github+json" },
  });
  if (!listed.ok) {
    const hint = listed.status === 404 || listed.status === 401 ? `\n${NO_ACCESS}` : "";
    return failed(`could not list releases: HTTP ${listed.status}${hint}`);
  }
  const releases = ReleasesSchema.parse(await listed.json());
  const tag = pickRelease(releases, asset, preRelease);
  if (tag === null) return failed(`no release has ${asset}`);
  // Not newer is not the same tag: a pre-release is ahead of the newest stable release.
  if (Bun.semver.order(tag.slice(1), target.version) <= 0) {
    console.log(`yok ${target.version} is up to date: the newest release is ${tag}`);
    const migrated = await migrateOnly(target.home);
    if (migrated !== 0) return failed(RELEASE_ROLLBACK_HINT);
  } else {
    const problem = await replaceBinary(target, releases, tag, asset);
    if (problem !== null) return failed(problem);
    console.log(`yok ${target.version} replaced by ${tag}`);
  }
  const code = await installPluginWith(target.execPath, named);
  return { code, binaryReady: true };
};

// How to go back to the yok VERSION names, through the manager that installed yok.
export const rollbackHint = (manager: PackageManager, version: string): string =>
  manager === "npm"
    ? `yok.db is unchanged. To go back to the yok you had: npm i -g @vertexcover/yok@${version}`
    : `yok.db is unchanged. Homebrew keeps no older yok; to go back to the yok you had: npm i -g @vertexcover/yok@${version}`;

const readVersion = (binary: string): string =>
  Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "ignore" })
    .stdout.toString()
    .trim();

// Runs Homebrew or npm, has the upgraded binary migrate HOME, then runs its plugin install. When
// the manager had upgraded yok before this ran, this process is the new version too, so the hint
// cannot name the old one.
const runManagedUpdate = async (
  manager: PackageManager,
  update: ManagedUpdate,
  named: readonly WorkflowAgent[] | undefined,
  home: string,
): Promise<UpdateOutcome> => {
  const [command, ...args] = update.upgrade;
  const upgraded = await spawnInteractive(command, args, { cwd: process.cwd() });
  if (upgraded !== 0) return failed(`${update.upgrade.join(" ")} exited with ${upgraded}`);
  const migrated = await spawnInteractive(update.binary, ["update", "--migrate-only"], {
    cwd: process.cwd(),
    env: { YOK_HOME: home },
  });
  if (migrated !== 0) {
    const changed = readVersion(update.binary) !== VERSION;
    return failed(rollbackHint(manager, changed ? VERSION : "OLD_VERSION"));
  }
  return { code: await installPluginWith(update.binary, named), binaryReady: true };
};

// Only the release download needs the token, so a Homebrew or npm update works without gh.
const update = async (
  named: readonly WorkflowAgent[] | undefined,
  preRelease: boolean,
  source: ReleaseSource,
): Promise<UpdateOutcome> => {
  const execPath = realpathSync(source.execPath);
  const manager = installedBy(execPath);
  if (manager === null) return runUpdate({ ...source, token: githubToken() }, named, preRelease);
  const managed = managedUpdate(manager, execPath, preRelease);
  if (!managed.ok) return failed(managed.error);
  return runManagedUpdate(manager, managed.value, named, source.home);
};

export type UpdateRequest = Readonly<{
  agent: readonly WorkflowAgent[] | undefined;
  preRelease: boolean;
  // The release this binary updates from; built from this process when absent.
  target?: ReleaseSource;
}>;

// The update command without the start line, which the action prints once the binary is ready.
// The server is checked before anything else, so it never holds a db the update migrates.
export const updateYok = async (
  { agent, preRelease, target }: UpdateRequest,
  compiled: boolean = isCompiled,
): Promise<UpdateOutcome> => {
  if (!compiled) return failed(DEV_UPDATE);
  const home = target?.home ?? yokHome();
  const running = await runningServer(home);
  if (running !== null) return failed(serverRunning(running.pid));
  // Checked before the download, so no binary moves when there is no plugin to move with it.
  const agents = updateAgents(agent);
  if (!agents.ok) return failed(agents.error);
  const from = target ?? {
    // YOK_RELEASES_URL stands in for GitHub in tests of the compiled binary.
    releasesUrl: processEnv().YOK_RELEASES_URL || RELEASES_URL,
    execPath: process.execPath,
    version: VERSION,
    home,
  };
  return update(agent, preRelease, from);
};

export const updateCommand = () =>
  new Command("update")
    .description(
      "Install the newest yok release (through Homebrew or npm if they installed it), migrate yok.db to it, and move the plugin to it; refuses while the server runs",
    )
    .option("--pre-release", "take the newest release of any kind, not only stable")
    .addOption(
      new Option("--migrate-only", "migrate yok.db to this yok and nothing else").hideHelp(),
    )
    .addOption(agentOption("claude, codex or pi; repeatable; default: every one found on PATH"))
    .action(async ({ agent, preRelease, migrateOnly: onlyMigrate }) => {
      if (onlyMigrate === true) {
        process.exitCode = isCompiled ? await migrateOnly() : failed(MIGRATE_FROM_SOURCE).code;
        return;
      }
      const { code, binaryReady } = await updateYok({
        agent,
        preRelease: preRelease === true,
      });
      process.exitCode = code;
      if (binaryReady && code === 0) console.log(START_SERVER);
    });

// Must match the line install.sh appends to the shell's rc file.
const PATH_LINE =
  'case ":$PATH:" in *":$HOME/.yok/bin:"*) ;; *) export PATH="$HOME/.yok/bin:$PATH" ;; esac';

const RC_FILES = [".zshrc", ".bashrc", ".profile"] as const;

export type InstallPaths = Readonly<{
  execPath: string | null;
  installDir: string;
  rcFiles: readonly string[];
}>;

const isInside = (path: string, dir: string): boolean => !relative(dir, path).startsWith("..");

// install.sh writes a blank line before the PATH line, so both go.
const withoutPathLine = (text: string): string =>
  text
    .replace(`\n${PATH_LINE}\n`, "")
    .split("\n")
    .filter((line) => line !== PATH_LINE)
    .join("\n");

const removePathLine = async (rc: string): Promise<boolean> => {
  const text = await readFile(rc, "utf8").catch(() => null);
  if (text === null || !text.includes(PATH_LINE)) return false;
  await writeFile(rc, withoutPathLine(text));
  return true;
};

// Returns what it removed, one line each. A null execPath keeps the binary. The yok-remote
// install.sh writes beside the binary goes with it.
export const removeInstall = async ({
  execPath,
  installDir,
  rcFiles,
}: InstallPaths): Promise<readonly string[]> => {
  const outside = execPath === null || isInside(execPath, installDir) ? [] : [execPath];
  const shortcut = outside
    .map((path) => join(dirname(path), "yok-remote"))
    .filter((path) => existsSync(path));
  const binary = [...outside, ...shortcut];
  for (const path of [...binary, installDir]) await rm(path, { recursive: true, force: true });
  const cleaned: string[] = [];
  for (const rc of rcFiles) if (await removePathLine(rc)) cleaned.push(rc);
  return [
    ...[...binary, installDir].map((path) => `removed ${path}`),
    ...cleaned.map((rc) => `removed the yok PATH line from ${rc}`),
  ];
};

// Without a terminal to answer, the plugin stays.
const askYes = async (question: string): Promise<boolean> => {
  if (process.stdin.isTTY !== true) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(question).finally(() => prompt.close());
  return /^y(es)?$/i.test(answer.trim());
};

// An agent that is not installed has no plugin to remove.
const removePlugins = async (): Promise<boolean> => {
  for (const agent of agentsOnPath()) {
    const binary = agentBinary(agent);
    const result = await uninstallPlugin(agent, binary, execWithTimeout(120_000), process.cwd());
    if (!result.ok) {
      fail(result.error);
      return false;
    }
    console.log(result.value);
  }
  return true;
};

const uninstall = async (plugin: boolean | undefined): Promise<void> => {
  const home = yokHome();
  const running = await runningServer(home);
  if (running !== null) {
    await stopServer(running.pid);
    console.log(`stopped the yok server (pid ${running.pid}); its tmux sessions keep running`);
  }
  const withPlugin =
    plugin ?? (await askYes("Also remove the yok plugin from claude, codex and pi? [y/N] "));
  // Stops before the binary goes, so a failed plugin removal can be run again.
  if (withPlugin && !(await removePlugins())) return;
  const rcFiles = RC_FILES.map((name) => join(homedir(), name));
  // Always install.sh's folder, never YOK_HOME: that can point anywhere, even at $HOME.
  const installDir = join(homedir(), ".yok");
  const manager = installedBy(realExecPath());
  const execPath = manager === null ? process.execPath : null;
  for (const line of await removeInstall({ execPath, installDir, rcFiles })) console.log(line);
  if (!withPlugin) console.log("kept the yok plugin");
  if (manager !== null) console.log(`yok came from ${manager}: run ${MANAGED_UNINSTALL[manager]}`);
};

export const uninstallCommand = () =>
  new Command("uninstall")
    .description("Remove yok from this machine; asks whether to remove the agent plugin too")
    .option("--plugin", "also remove the yok plugin from claude, codex and pi, without asking")
    .option("--no-plugin", "keep the yok plugin, without asking")
    .action(async ({ plugin }) => {
      if (!isCompiled) return fail(DEV_UNINSTALL);
      await uninstall(plugin).catch((error: unknown) =>
        fail(error instanceof Error ? error : String(error)),
      );
    });

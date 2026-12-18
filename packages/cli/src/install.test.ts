import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { WorkflowRun } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import {
  assetName,
  checksumFor,
  githubToken,
  managedUpdate,
  migrateOnly,
  pickRelease,
  removeInstall,
  rollbackHint,
  runUpdate,
  updateYok,
} from "./install.ts";
import {
  installAll,
  installedBy,
  installPlugins,
  updateAgents,
  writeRemoteShortcut,
} from "./plugin.ts";
import { savedRun, seedRuns } from "./test-runs.ts";

const dirs: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const release = (tag: string, assets: readonly string[], extra: Record<string, boolean> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  assets: assets.map((name) => ({ name, url: `https://api.example/assets/${name}` })),
  ...extra,
});

const ALL = ["yok-darwin-arm64", "yok-darwin-x64", "yok-linux-x64", "yok-linux-arm64"];

describe("release lookup", () => {
  test("SC134: picks the newest non-draft release carrying the asset, pre-releases only when asked", () => {
    const releases = [
      release("v0.0.4", ALL, { draft: true }),
      release("v0.0.3-rc.1", ALL, { prerelease: true }),
      release(
        "v0.0.2",
        ALL.filter((name) => name !== "yok-linux-arm64"),
      ),
      release("v0.0.1", ALL),
    ];
    expect(pickRelease(releases, "yok-darwin-arm64", false)).toBe("v0.0.2");
    expect(pickRelease(releases, "yok-linux-arm64", false)).toBe("v0.0.1");
    expect(pickRelease(releases, "yok-darwin-arm64", true)).toBe("v0.0.3-rc.1");
    expect(pickRelease(releases, "yok-sunos-sparc", true)).toBeNull();
  });

  test("SC135: finds yok-linux-x64's hash by whole name, not yok-linux-x64-baseline's", () => {
    const text = "aaa  yok-linux-x64-baseline\nbbb  yok-linux-x64\n";
    expect(checksumFor(text, "yok-linux-x64")).toBe("bbb");
    expect(checksumFor(text, "yok-darwin-arm64")).toBeNull();
  });

  test("SC136: names the four builds and throws for win32-x64", () => {
    const pairs = [
      ["darwin", "arm64"],
      ["darwin", "x64"],
      ["linux", "arm64"],
      ["linux", "x64"],
    ] as const;
    expect(pairs.map(([os, cpu]) => assetName(os, cpu))).toEqual([
      "yok-darwin-arm64",
      "yok-darwin-x64",
      "yok-linux-arm64",
      "yok-linux-x64",
    ]);
    expect(() => assetName("win32", "x64")).toThrow("no yok build for win32-x64");
  });
});

const ASSET = assetName(process.platform, process.arch);

type FakeExits = Readonly<{ code?: number; migrated?: number }>;

// A stand-in yok: logs "VERSION ARGS"; `update --migrate-only` writes YOK_HOME/migrated-by and
// exits with `migrated`, anything else exits with `code`.
const fakeYok = (version: string, log: string, { code = 0, migrated = 0 }: FakeExits = {}) =>
  [
    "#!/bin/sh",
    `echo "${version} $*" >> "${log}"`,
    `if [ "$*" = "update --migrate-only" ]; then echo ${version} > "$YOK_HOME/migrated-by"; exit ${migrated}; fi`,
    `exit ${code}`,
  ].join("\n");

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const servers: { stop: () => void }[] = [];
afterEach(() => {
  mock.restore();
  for (const server of servers.splice(0)) server.stop();
});

const useEnv = (env: Readonly<Record<string, string>>): void => {
  spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, ...env });
};

type Published = Readonly<{ tag: string; script: string; checksum?: string }>;

const TOKEN = "t0k";

// A private repo's API: the release list and each asset answer 404 without the token, and an
// asset redirects to storage that must not receive it, as GitHub's does.
const serveReleases = (published: Published) => {
  const stored: Record<string, string> = {
    [`/storage/${ASSET}`]: published.script,
    "/storage/checksums.txt": `${published.checksum ?? sha256(published.script)}  ${ASSET}\n`,
  };
  const tokensAtStorage: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { origin, pathname: path } = new URL(request.url);
      if (path.startsWith("/storage/")) {
        tokensAtStorage.push(request.headers.get("authorization"));
        const body = stored[path];
        return body === undefined ? new Response("", { status: 404 }) : new Response(body);
      }
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
        return new Response("", { status: 404 });
      }
      if (path === "/releases") {
        const assets = [ASSET, "checksums.txt"].map((name) => ({
          name,
          url: `${origin}/assets/${name}`,
        }));
        return Response.json([{ ...release(published.tag, []), assets }]);
      }
      const name = path.replace("/assets/", "");
      if (request.headers.get("accept") !== "application/octet-stream") {
        return Response.json({ name });
      }
      return Response.redirect(`${origin}/storage/${name}`, 302);
    },
  });
  servers.push(server);
  return { target: { releasesUrl: `${server.url}releases`, token: TOKEN }, tokensAtStorage };
};

const installed = (log: string) => {
  const execPath = join(temp("yok-update-"), "yok");
  writeFileSync(execPath, fakeYok("0.0.1", log));
  chmodSync(execPath, 0o755);
  return execPath;
};

const logLines = (log: string): readonly string[] =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

const seededRun: WorkflowRun = {
  id: "r-1",
  project: "repo",
  workflow: "feature",
  workflowPath: "/w.yaml",
  inputs: {},
  cwd: "/abs/repo",
  sessions: [],
  name: null,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-12-18T10:00:00.000Z",
};

const migratedHome = (): string => {
  const home = temp("yok-home-");
  sdkInternal.migrateHome(home);
  return home;
};

// A migrated temp home holding run r-1.
const seededHome = async (): Promise<string> => {
  const home = temp("yok-home-");
  await seedRuns(home, [seededRun]);
  return home;
};

describe("runUpdate", () => {
  test("SC19: (a) from an older release, v0.0.2 migrates the home before it is swapped in, leaving no .update folder", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const home = await seededHome();
    const script = fakeYok("0.0.2", log);
    const { target } = serveReleases({ tag: "v0.0.2", script });
    spyOn(console, "log").mockImplementation(() => undefined);

    const { code } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home },
      ["claude"],
      false,
    );

    expect(code).toBe(0);
    expect(existsSync(join(home, "migrated-by"))).toBe(true);
    expect(readFileSync(execPath, "utf8")).toBe(script);
    expect(existsSync(join(dirname(execPath), ".update"))).toBe(false);
  });

  test("SC19: (b) when v0.0.2 fails to migrate, the old binary and its run stay and no .update folder is left", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const home = await seededHome();
    const { target } = serveReleases({
      tag: "v0.0.2",
      script: fakeYok("0.0.2", log, { migrated: 1 }),
    });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home },
      ["claude"],
      false,
    );

    expect(code).toBe(1);
    expect(binaryReady).toBe(false);
    expect(errors.mock.calls.flat()).toContain(
      "v0.0.2 did not migrate yok.db; the installed yok 0.0.1 and yok.db are unchanged",
    );
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(existsSync(join(dirname(execPath), ".update"))).toBe(false);
    expect((await savedRun(home, "r-1"))?.workflow).toBe("feature");
  });

  test("SC20: when the swap fails after a good migration, yok.db is put back from its backup and no .update folder is left", async () => {
    const execPath = join(temp("yok-update-"), "yok");
    mkdirSync(execPath);
    writeFileSync(join(execPath, "held"), "");
    const home = await seededHome();
    // The seeded run sits in the -wal until a checkpoint, which the stand-in's plain cp would miss.
    const db = new Database(join(home, "yok.db"));
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const before = readFileSync(join(home, "yok.db"));
    // A backup from an earlier update, of a sessions.db this migration does not touch.
    writeFileSync(join(home, "sessions.db.backup"), "a stale backup");
    const sessionsBefore = readFileSync(join(home, "sessions.db"));
    // A good migration as the new yok runs it: back up yok.db, then change it.
    const script = [
      "#!/bin/sh",
      'cp "$YOK_HOME/yok.db" "$YOK_HOME/yok.db.backup"',
      'printf x >> "$YOK_HOME/yok.db"',
    ].join("\n");
    const { target } = serveReleases({ tag: "v0.0.2", script });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const { code } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home },
      ["claude"],
      false,
    );

    expect(code).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toMatch(
      new RegExp(`^could not put v0\\.0\\.2 at ${execPath} \\(.+\\); yok\\.db is back as it was$`),
    );
    expect(readFileSync(join(home, "yok.db"))).toEqual(before);
    expect(readFileSync(join(home, "sessions.db"))).toEqual(sessionsBefore);
    expect(existsSync(join(dirname(execPath), ".update"))).toBe(false);
  });

  test("SC146: swaps in v0.0.2 and returns the exit code of its plugin install, with the binary ready even when that install fails", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const script = fakeYok("0.0.2", log, { code: 3 });
    const { target, tokensAtStorage } = serveReleases({ tag: "v0.0.2", script });

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home: migratedHome() },
      ["claude"],
      false,
    );

    expect(readFileSync(execPath, "utf8")).toBe(script);
    expect(tokensAtStorage).toEqual([null, null]);
    expect(existsSync(join(dirname(execPath), ".update"))).toBe(false);
    expect(logLines(log)).toEqual([
      "0.0.2 update --migrate-only",
      "0.0.2 plugin install --agent claude",
    ]);
    expect(code).toBe(3);
    expect(binaryReady).toBe(true);
  });

  test("SC148: the swap writes no shortcut itself; the new binary's plugin install does that", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const { target } = serveReleases({ tag: "v0.0.2", script: fakeYok("0.0.2", log) });

    await runUpdate(
      { ...target, execPath, version: "0.0.1", home: migratedHome() },
      ["claude"],
      false,
    );

    expect(existsSync(join(dirname(execPath), "yok-remote"))).toBe(false);
    expect(logLines(log)).toEqual([
      "0.0.2 update --migrate-only",
      "0.0.2 plugin install --agent claude",
    ]);
  });

  test("SC147: keeps the 0.0.1 binary and runs no plugin install when the checksum is wrong", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const { target } = serveReleases({
      tag: "v0.0.2",
      script: fakeYok("0.0.2", log),
      checksum: "0".repeat(64),
    });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home: migratedHome() },
      ["claude"],
      false,
    );

    const printed = errors.mock.calls.flat();
    errors.mockRestore();
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(existsSync(join(dirname(execPath), ".update"))).toBe(false);
    expect(printed).toContain(`checksum mismatch for ${ASSET}; the installed yok is unchanged`);
    expect(code).toBe(1);
    expect(binaryReady).toBe(false);
    expect(logLines(log)).toEqual([]);
  });

  test("SC21: on the newest release keeps the binary, backs up and migrates a home one schema behind, and still runs its plugin install", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const home = temp("yok-home-");
    const n = sdkInternal.MIGRATIONS.length;
    sdkInternal.migrateDatabase(join(home, "yok.db"), sdkInternal.MIGRATIONS.slice(0, -1)).close();
    const { target } = serveReleases({ tag: "v0.0.1", script: before });
    spyOn(console, "log").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.1", home },
      ["claude"],
      false,
    );

    expect(code).toBe(0);
    expect(binaryReady).toBe(true);
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(sdkInternal.schemaOf(join(home, "yok.db"))).toBe(n);
    expect(sdkInternal.schemaOf(join(home, "yok.db.backup"))).toBe(n - 1);
    expect(logLines(log)).toEqual(["0.0.1 plugin install --agent claude"]);
  });

  test("on a pre-release newer than the newest stable release keeps the binary", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const { target } = serveReleases({ tag: "v0.0.1", script: fakeYok("0.0.1-old", log) });
    const lines = spyOn(console, "log").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.2-rc.1", home: migratedHome() },
      ["claude"],
      false,
    );

    const printed = lines.mock.calls.flat();
    lines.mockRestore();
    expect(code).toBe(0);
    expect(binaryReady).toBe(true);
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(printed).toContain("yok 0.0.2-rc.1 is up to date: the newest release is v0.0.1");
  });

  test("when the newest release is already in place and its migration fails, says how to go back to the yok you had", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const home = migratedHome();
    const sessions = new Database(join(home, "sessions.db"));
    sessions.run(`PRAGMA user_version = ${sdkInternal.SESSION_MIGRATIONS.length + 1}`);
    sessions.close();
    const { target } = serveReleases({ tag: "v0.0.2", script: fakeYok("0.0.2", log) });
    spyOn(console, "log").mockImplementation(() => undefined);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, execPath, version: "0.0.2", home },
      ["claude"],
      false,
    );

    expect(code).toBe(1);
    expect(binaryReady).toBe(false);
    expect(errors.mock.calls.flat().join("\n")).toContain(
      'To go back to the yok you had, install its release again: gh api repos/vertexcover-io/yok/contents/install.sh -H "Accept: application/vnd.github.raw" | YOK_VERSION=vOLD_VERSION sh',
    );
  });

  test("without a token, a private repo's 404 says how to get access and leaves the binary", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const { target } = serveReleases({ tag: "v0.0.2", script: fakeYok("0.0.2", log) });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const { code, binaryReady } = await runUpdate(
      { ...target, token: null, execPath, version: "0.0.1", home: migratedHome() },
      ["claude"],
      false,
    );

    const printed = errors.mock.calls.flat().join("\n");
    errors.mockRestore();
    expect(code).toBe(1);
    expect(binaryReady).toBe(false);
    expect(printed).toContain("could not list releases: HTTP 404");
    expect(printed).toContain("gh auth login");
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(logLines(log)).toEqual([]);
  });

  test("SC643: hands the named agents to the new binary's plugin install, and no --agent when none was named", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const { target } = serveReleases({ tag: "v0.0.2", script: fakeYok("0.0.2", log) });
    const lines = spyOn(console, "log").mockImplementation(() => undefined);

    const named = await runUpdate(
      { ...target, execPath, version: "0.0.1", home: migratedHome() },
      ["claude", "codex"],
      false,
    );
    const bare = await runUpdate(
      { ...target, execPath, version: "0.0.1", home: migratedHome() },
      undefined,
      false,
    );

    lines.mockRestore();
    expect(named.code).toBe(0);
    expect(bare.code).toBe(0);
    expect(logLines(log)).toEqual([
      "0.0.2 update --migrate-only",
      "0.0.2 plugin install --agent claude --agent codex",
      "0.0.2 update --migrate-only",
      "0.0.2 plugin install",
    ]);
  });
});

// A directory holding an executable stub for each of `names`.
const binDir = (names: readonly string[]): string => {
  const dir = temp("yok-path-");
  for (const name of names) {
    writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
};

describe("updateAgents", () => {
  test.each([
    ["only claude", () => ({ PATH: binDir(["claude"]) }), ["claude"]],
    ["only codex", () => ({ PATH: binDir(["codex"]) }), ["codex"]],
    ["both", () => ({ PATH: binDir(["claude", "codex"]) }), ["claude", "codex"]],
    [
      "nothing, with YOK_CLAUDE_BIN naming an executable",
      () => ({ PATH: binDir([]), YOK_CLAUDE_BIN: join(binDir(["my-claude"]), "my-claude") }),
      ["claude"],
    ],
  ] as const)(
    "SC640: without --agent, PATH holding %s targets those agents",
    (_label, env, expected) => {
      useEnv(env());
      expect(updateAgents(undefined)).toEqual({ ok: true, value: expected });
    },
  );

  test("SC641: with --agent, targets exactly the named agents whatever is on PATH", () => {
    useEnv({ PATH: binDir(["claude"]) });
    expect(updateAgents(["codex"])).toEqual({
      ok: true,
      value: ["codex"],
    });
  });

  test("SC642: with no agent on PATH and no --agent, refuses and names --agent", () => {
    useEnv({ PATH: binDir([]) });
    const result = updateAgents(undefined);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("--agent");
  });
});

describe("updateYok", () => {
  test("without --agent and with only claude on PATH, the new binary's plugin install gets no --agent and picks the agents itself", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const { target } = serveReleases({ tag: "v0.0.2", script: fakeYok("0.0.2", log) });
    const lines = spyOn(console, "log").mockImplementation(() => undefined);
    useEnv({ PATH: binDir(["claude"]), GH_TOKEN: TOKEN });

    const { code, binaryReady } = await updateYok(
      {
        agent: undefined,
        preRelease: false,
        target: {
          releasesUrl: target.releasesUrl,
          execPath,
          version: "0.0.1",
          home: migratedHome(),
        },
      },
      true,
    );

    lines.mockRestore();
    expect(code).toBe(0);
    expect(binaryReady).toBe(true);
    expect(logLines(log)).toEqual(["0.0.2 update --migrate-only", "0.0.2 plugin install"]);
  });

  test("a Homebrew install with neither gh on PATH nor a token runs brew upgrade, then the upgraded binary's plugin install", async () => {
    const log = join(temp("yok-log-"), "log");
    const prefix = temp("yok-brew-");
    const execPath = join(prefix, "Cellar/yok/0.0.1/bin/yok");
    const upgraded = join(prefix, "opt/yok/bin/yok");
    for (const [path, script] of [
      [execPath, fakeYok("0.0.1", log)],
      [upgraded, fakeYok("0.0.2", log)],
      [join(prefix, "bin/brew"), `#!/bin/sh\necho "brew $*" >> "${log}"\n`],
    ] as const) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, script);
      chmodSync(path, 0o755);
    }
    useEnv({ PATH: [join(prefix, "bin"), binDir(["claude"])].join(delimiter) });

    // Nothing listens on port 1, so a release download would fail instead of reaching brew.
    const { code, binaryReady } = await updateYok(
      {
        agent: undefined,
        preRelease: false,
        target: {
          releasesUrl: "http://127.0.0.1:1/releases",
          execPath,
          version: "0.0.1",
          home: migratedHome(),
        },
      },
      true,
    );

    expect(code).toBe(0);
    expect(binaryReady).toBe(true);
    expect(logLines(log)).toEqual([
      "brew upgrade yok",
      "0.0.2 update --migrate-only",
      "0.0.2 plugin install",
    ]);
  });

  test("without --agent and with an empty PATH, exits 1 naming --agent and downloads nothing", async () => {
    const log = join(temp("yok-log-"), "log");
    const execPath = installed(log);
    const before = readFileSync(execPath, "utf8");
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    useEnv({ PATH: binDir([]) });

    // Nothing listens on port 1, so any fetch would throw instead of returning.
    const { code, binaryReady } = await updateYok(
      {
        agent: undefined,
        preRelease: false,
        target: {
          releasesUrl: "http://127.0.0.1:1/releases",
          execPath,
          version: "0.0.1",
          home: migratedHome(),
        },
      },
      true,
    );

    const printed = errors.mock.calls.flat().join("\n");
    errors.mockRestore();
    expect(code).toBe(1);
    expect(binaryReady).toBe(false);
    expect(printed).toContain("--agent");
    expect(readFileSync(execPath, "utf8")).toBe(before);
    expect(logLines(log)).toEqual([]);
  });
});

describe("installAll", () => {
  test("with claude's plugin install failing, still tries codex, prints both failures and the --agent hint, and returns 1", async () => {
    const dir = temp("yok-agents-");
    const log = join(dir, "log");
    for (const name of ["claude", "codex"]) {
      writeFileSync(
        join(dir, name),
        `#!/bin/sh\necho "${name} $*" >> "${log}"\necho broken >&2\nexit 1\n`,
      );
      chmodSync(join(dir, name), 0o755);
    }
    const env = { YOK_CLAUDE_BIN: join(dir, "claude"), YOK_CODEX_BIN: join(dir, "codex") };
    useEnv(env);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const code = await installAll(["claude", "codex"]);

    const printed = errors.mock.calls.flat().join("\n");
    errors.mockRestore();
    expect(code).toBe(1);
    expect([...logLines(log)].sort()).toEqual([
      "claude plugin list --json",
      "codex plugin list --json --marketplace yok",
    ]);
    expect(printed).toContain(`${env.YOK_CLAUDE_BIN} plugin list --json failed: broken`);
    expect(printed).toContain(
      `${env.YOK_CODEX_BIN} plugin list --json --marketplace yok failed: broken`,
    );
    expect(printed).toContain("limit it with --agent NAME");
  });

  test("runs the agents at once and still prints their results in the order named", async () => {
    const dir = temp("yok-agents-");
    const log = join(dir, "log");
    const started = join(dir, "codex-started");
    writeFileSync(
      join(dir, "claude"),
      [
        "#!/bin/sh",
        "for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do",
        `  [ -f "${started}" ] && { echo "claude saw codex running" >> "${log}"; break; }`,
        "  sleep 0.1",
        "done",
        "echo claude-broken >&2",
        "exit 1",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "codex"),
      `#!/bin/sh\ntouch "${started}"\necho codex-broken >&2\nexit 1\n`,
    );
    for (const name of ["claude", "codex"]) chmodSync(join(dir, name), 0o755);
    const env = { YOK_CLAUDE_BIN: join(dir, "claude"), YOK_CODEX_BIN: join(dir, "codex") };
    useEnv(env);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const code = await installAll(["claude", "codex"]);

    const printed = errors.mock.calls.flat().join("\n");
    errors.mockRestore();
    expect(code).toBe(1);
    expect(logLines(log)).toEqual(["claude saw codex running"]);
    expect(printed.indexOf("claude-broken")).toBeLessThan(printed.indexOf("codex-broken"));
  });

  test("with claude printing a plugin list it cannot parse, still installs for codex and returns 1", async () => {
    const dir = temp("yok-agents-");
    const log = join(dir, "log");
    writeFileSync(join(dir, "claude"), `#!/bin/sh\necho "claude $*" >> "${log}"\necho not-json\n`);
    writeFileSync(
      join(dir, "codex"),
      [
        "#!/bin/sh",
        `echo "codex $*" >> "${log}"`,
        `[ "$*" = "plugin list --json --marketplace yok" ] && echo '{"installed":[]}'`,
        `[ "$*" = "plugin marketplace list --json" ] && echo '{"marketplaces":[]}'`,
        "exit 0",
      ].join("\n"),
    );
    for (const name of ["claude", "codex"]) chmodSync(join(dir, name), 0o755);
    const env = { YOK_CLAUDE_BIN: join(dir, "claude"), YOK_CODEX_BIN: join(dir, "codex") };
    useEnv(env);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    const logs = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const code = await installAll(["claude", "codex"]);

      expect(code).toBe(1);
      expect(logLines(log)).toContain("codex plugin add yok --marketplace yok");
    } finally {
      errors.mockRestore();
      logs.mockRestore();
    }
  });
});

// A codex stub whose plugin list and marketplace list answers parse, logging every call.
const codexStub = (log: string): string =>
  [
    "#!/bin/sh",
    `echo "codex $*" >> "${log}"`,
    `[ "$*" = "plugin list --json --marketplace yok" ] && echo '{"installed":[]}'`,
    `[ "$*" = "plugin marketplace list --json" ] && echo '{"marketplaces":[]}'`,
    "exit 0",
  ].join("\n");

describe("installPlugins", () => {
  test("without --agent and with only codex on PATH, installs for codex alone", async () => {
    const dir = binDir([]);
    const log = join(dir, "log");
    writeFileSync(join(dir, "codex"), codexStub(log));
    chmodSync(join(dir, "codex"), 0o755);
    useEnv({ PATH: dir });
    const logs = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const code = await installPlugins(undefined);

      expect(code).toBe(0);
      expect(logLines(log)).toContain("codex plugin add yok --marketplace yok");
      expect(logLines(log).every((line) => line.startsWith("codex "))).toBe(true);
    } finally {
      logs.mockRestore();
    }
  });

  test("without --agent, YOK_CODEX_BIN naming a binary outside PATH is installed for", async () => {
    const dir = binDir([]);
    const log = join(dir, "log");
    writeFileSync(join(dir, "my-codex"), codexStub(log));
    chmodSync(join(dir, "my-codex"), 0o755);
    const logs = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      useEnv({ PATH: binDir([]), YOK_CODEX_BIN: join(dir, "my-codex") });
      const code = await installPlugins(undefined);

      expect(code).toBe(0);
      expect(logLines(log)).toContain("codex plugin add yok --marketplace yok");
    } finally {
      logs.mockRestore();
    }
  });

  test("without --agent and with no agent found, exits 0 with a hint and runs nothing", async () => {
    const logs = spyOn(console, "log").mockImplementation(() => undefined);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      useEnv({ PATH: binDir([]) });
      const code = await installPlugins(undefined);

      expect(code).toBe(0);
      expect(errors).not.toHaveBeenCalled();
      expect(logs.mock.calls.flat().join("\n")).toContain("yok plugin install");
    } finally {
      logs.mockRestore();
      errors.mockRestore();
    }
  });
});

const MACHINE_FLAGS = {
  hasCompletedOnboarding: true,
  hasSeenAutoDefaultNotice: true,
  hasSeenAutoModeOutsideReadPrompt: true,
};

// A claude stub that logs every call and exits with the given code.
const claudeStub = (dir: string, log: string, code: number): string => {
  const path = join(dir, "claude");
  writeFileSync(path, `#!/bin/sh\necho "claude $*" >> "${log}"\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe("installPlugins and Claude's first-run dialogs", () => {
  test("SC713: installing for claude writes the three machine-wide flags even when the plugin install fails, and still returns 1", async () => {
    const dir = temp("yok-agents-");
    const home = temp("yok-claude-home-");
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      useEnv({ YOK_CLAUDE_BIN: claudeStub(dir, join(dir, "log"), 1), CLAUDE_CONFIG_DIR: home });
      const code = await installPlugins(["claude"]);

      expect(code).toBe(1);
      expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"))).toEqual(MACHINE_FLAGS);
    } finally {
      errors.mockRestore();
    }
  });

  test("SC714: a codex-only install leaves Claude's config alone and returns 0", async () => {
    const dir = binDir([]);
    const home = temp("yok-claude-home-");
    writeFileSync(join(dir, "codex"), codexStub(join(dir, "log")));
    chmodSync(join(dir, "codex"), 0o755);
    useEnv({ PATH: dir, CLAUDE_CONFIG_DIR: home });
    const logs = spyOn(console, "log").mockImplementation(() => undefined);

    try {
      const code = await installPlugins(undefined);

      expect(code).toBe(0);
      expect(existsSync(join(home, ".claude.json"))).toBe(false);
    } finally {
      logs.mockRestore();
    }
  });

  test("SC715: a Claude config reading [1] stays [1], the printed error names its path, and the plugin install still runs", async () => {
    const dir = temp("yok-agents-");
    const log = join(dir, "log");
    const home = temp("yok-claude-home-");
    const file = join(home, ".claude.json");
    writeFileSync(file, "[1]");
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    try {
      useEnv({ YOK_CLAUDE_BIN: claudeStub(dir, log, 1), CLAUDE_CONFIG_DIR: home });
      await installPlugins(["claude"]);

      expect(readFileSync(file, "utf8")).toBe("[1]");
      expect(errors.mock.calls.flat().join("\n")).toContain(file);
      expect(logLines(log)).toContain("claude plugin list --json");
    } finally {
      errors.mockRestore();
    }
  });
});

const INSTALL_SH = join(import.meta.dir, "..", "..", "..", "install.sh");

describe("removeInstall", () => {
  test("deletes the yok home with its binary and the PATH line install.sh added, keeping the rest of the rc file", async () => {
    const root = temp("yok-uninstall-");
    const home = join(root, ".yok");
    mkdirSync(join(home, "bin"), { recursive: true });
    const execPath = join(home, "bin", "yok");
    writeFileSync(execPath, "binary");
    writeFileSync(join(home, "yok.db"), "");
    const pathLine = /^\s*line='(.*)'$/m.exec(readFileSync(INSTALL_SH, "utf8"))?.[1];
    const rc = join(root, ".zshrc");
    writeFileSync(rc, `alias ll='ls -l'\n\n${pathLine}\nexport EDITOR=vim\n`);
    const missing = join(root, ".bashrc");

    const done = await removeInstall({ execPath, installDir: home, rcFiles: [rc, missing] });

    expect(pathLine).toContain(".yok/bin");
    expect(existsSync(home)).toBe(false);
    expect(readFileSync(rc, "utf8")).toBe("alias ll='ls -l'\nexport EDITOR=vim\n");
    expect(existsSync(missing)).toBe(false);
    expect(done).toEqual([`removed ${home}`, `removed the yok PATH line from ${rc}`]);
  });

  test.each([
    ["inside the yok home", (root: string) => join(root, ".yok", "bin"), false],
    ["in a folder outside the yok home", (root: string) => join(root, "bin"), true],
  ] as const)(
    "SC4017: with yok and yok-remote %s, both are gone along with the yok home",
    async (_layout, binDir, listed) => {
      const root = temp("yok-uninstall-");
      const home = join(root, ".yok");
      mkdirSync(home);
      mkdirSync(binDir(root), { recursive: true });
      const execPath = join(binDir(root), "yok");
      const shortcut = join(binDir(root), "yok-remote");
      writeFileSync(execPath, "binary");
      writeFileSync(shortcut, "shortcut");

      const done = await removeInstall({ execPath, installDir: home, rcFiles: [] });

      expect(existsSync(execPath)).toBe(false);
      expect(existsSync(shortcut)).toBe(false);
      expect(existsSync(home)).toBe(false);
      expect(done).toEqual([
        ...(listed ? [`removed ${execPath}`, `removed ${shortcut}`] : []),
        `removed ${home}`,
      ]);
    },
  );
});

describe("writeRemoteShortcut", () => {
  test("SC149: writes the installer's two-line yok-remote beside a curl-installed binary, mode 755, and nothing beside an npm or Homebrew one", async () => {
    const dir = temp("yok-shortcut-");
    const curl = join(dir, "yok");
    writeFileSync(curl, "");

    await writeRemoteShortcut(curl);

    expect(readFileSync(join(dir, "yok-remote"), "utf8")).toBe(
      '#!/bin/sh\nexec "$(dirname "$0")/yok" --remote "$@"\n',
    );
    expect(statSync(join(dir, "yok-remote")).mode & 0o777).toBe(0o755);

    const npm = join(temp("yok-npm-"), "node_modules", "@vertexcover", "yok-linux-x64", "bin");
    mkdirSync(npm, { recursive: true });
    await writeRemoteShortcut(join(npm, "yok"));
    expect(existsSync(join(npm, "yok-remote"))).toBe(false);
  });
});

describe("installedBy", () => {
  test("names Homebrew or npm when one of them put the binary in place, else nothing", () => {
    expect(installedBy("/opt/homebrew/Cellar/yok/1.2.3/bin/yok")).toBe("homebrew");
    expect(installedBy("/home/linuxbrew/.linuxbrew/Cellar/yok/1.2.3/bin/yok")).toBe("homebrew");
    expect(installedBy("/usr/local/lib/node_modules/@vertexcover/yok-darwin-arm64/bin/yok")).toBe(
      "npm",
    );
    expect(installedBy("/Users/me/.yok/bin/yok")).toBeNull();
  });
});

describe("managedUpdate", () => {
  const brewed = "/opt/homebrew/Cellar/yok/1.2.3/bin/yok";
  const npmBinary = "/usr/local/lib/node_modules/@vertexcover/yok-darwin-arm64/bin/yok";

  test.each([
    [
      "Homebrew upgrades its formula and runs the binary its opt link points at",
      "homebrew",
      brewed,
      false,
      {
        ok: true,
        value: { upgrade: ["brew", "upgrade", "yok"], binary: "/opt/homebrew/opt/yok/bin/yok" },
      },
    ],
    [
      "npm installs latest into the same path",
      "npm",
      npmBinary,
      false,
      {
        ok: true,
        value: {
          upgrade: ["npm", "install", "-g", "@vertexcover/yok@latest"],
          binary: npmBinary,
        },
      },
    ],
    [
      "npm installs next for a pre-release into the same path",
      "npm",
      npmBinary,
      true,
      {
        ok: true,
        value: { upgrade: ["npm", "install", "-g", "@vertexcover/yok@next"], binary: npmBinary },
      },
    ],
    [
      "Homebrew refuses a pre-release, since it ships stable releases only",
      "homebrew",
      brewed,
      true,
      { ok: false, error: expect.stringContaining("stable releases only") },
    ],
  ] as const)("%s", (_label, manager, binary, prerelease, expected) => {
    expect(managedUpdate(manager, binary, prerelease)).toEqual(expected);
  });
});

// A yok server answering for HOME: server.pid holds this test's pid and server.port the port of a
// server whose health check names it.
const fakeRunningServer = (home: string): void => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ pid: process.pid, version: "0.0.0", startedAt: 1 }),
  });
  servers.push(server);
  writeFileSync(join(home, "server.pid"), String(process.pid));
  writeFileSync(join(home, "server.port"), String(server.port));
};

describe("migrateOnly", () => {
  test("SC18: while the home's server runs, returns 1 naming its pid and leaves yok.db unchanged with no backup", async () => {
    const home = temp("yok-home-");
    sdkInternal.migrateHome(home);
    fakeRunningServer(home);
    const before = readFileSync(join(home, "yok.db"));
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const code = await migrateOnly(home);

    expect(code).toBe(1);
    expect(errors.mock.calls.flat()).toContain(
      `the yok server is running (pid ${process.pid}); stop it first (yok server stop), then run yok update again`,
    );
    expect(readFileSync(join(home, "yok.db"))).toEqual(before);
    expect(existsSync(join(home, "yok.db.backup"))).toBe(false);
  });
});

describe("rollbackHint", () => {
  test.each([
    [
      "npm and 0.9.0",
      "npm",
      "0.9.0",
      "yok.db is unchanged. To go back to the yok you had: npm i -g @vertexcover/yok@0.9.0",
    ],
    [
      "homebrew and 0.9.0",
      "homebrew",
      "0.9.0",
      "yok.db is unchanged. Homebrew keeps no older yok; to go back to the yok you had: npm i -g @vertexcover/yok@0.9.0",
    ],
    [
      "npm and OLD_VERSION",
      "npm",
      "OLD_VERSION",
      "yok.db is unchanged. To go back to the yok you had: npm i -g @vertexcover/yok@OLD_VERSION",
    ],
  ] as const)(
    "SC17: %s names the npm command that goes back to that yok",
    (_label, manager, version, expected) => {
      expect(rollbackHint(manager, version)).toBe(expected);
    },
  );
});

describe("githubToken", () => {
  test("takes GH_TOKEN, then GITHUB_TOKEN, then what gh prints, else none", () => {
    const gh = (printed: string | null) => () => printed;
    const cases = [
      [{ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, gh("c"), "a"],
      [{ GH_TOKEN: "", GITHUB_TOKEN: "b" }, gh("c"), "b"],
      [{ GH_TOKEN: "", GITHUB_TOKEN: "" }, gh("c\n"), "c"],
      [{ GH_TOKEN: "", GITHUB_TOKEN: "" }, gh(null), null],
    ] as const;
    for (const [env, printed, expected] of cases) {
      useEnv(env);
      expect(githubToken(printed)).toBe(expected);
    }
  });
});

const CLI = join(import.meta.dir, "index.ts");

// The CLI from source, with a fake claude first on PATH that logs every call.
const fromSource = (args: readonly string[]) => {
  const bin = temp("yok-fake-bin-");
  const log = join(bin, "claude.log");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$*" >> "${log}"\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const { YOK_CLAUDE_BIN: _claude, YOK_CODEX_BIN: _codex, ...env } = process.env;
  const result = spawnSync("bun", ["--no-env-file", CLI, ...args], {
    encoding: "utf8",
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, YOK_HOME: temp("yok-home-") },
  });
  return { code: result.status, output: result.stdout + result.stderr, calls: logLines(log) };
};

describe("the plugin, update and uninstall commands from source", () => {
  test("SC137: yok-dev refuses plugin install, update and uninstall, points at yok-dev claude and runs no claude", () => {
    const install = fromSource(["plugin", "install", "--agent", "claude"]);
    expect(install.code).toBe(1);
    expect(install.output).toContain("yok-dev claude");
    expect(install.calls).toEqual([]);

    const update = fromSource(["update", "--agent", "claude"]);
    expect(update.code).toBe(1);
    expect(update.output).toContain("bun run dev:update");
    expect(update.calls).toEqual([]);

    const uninstall = fromSource(["uninstall", "--plugin"]);
    expect(uninstall.code).toBe(1);
    expect(uninstall.output).toContain("nothing to uninstall");
    expect(uninstall.calls).toEqual([]);
  }, 30_000);

  test("SC150: --agent foo is refused by plugin install and by update, before any agent runs", () => {
    for (const command of [["plugin", "install"], ["update"]]) {
      const result = fromSource([...command, "--agent", "foo"]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("expected claude or codex or pi, got foo");
      expect(result.calls).toEqual([]);
    }
  }, 30_000);

  test("SC644: update and plugin install both accept a bare call", () => {
    const update = fromSource(["update"]);
    expect(update.code).toBe(1);
    expect(update.output).toContain("bun run dev:update");
    expect(update.calls).toEqual([]);

    const install = fromSource(["plugin", "install"]);
    expect(install.code).toBe(1);
    expect(install.output).toContain("yok-dev claude");
    expect(install.calls).toEqual([]);
  }, 30_000);
});

import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as sdk from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { updateYok } from "./install.ts";
import { installAll, installPlugins, updateAgents } from "./plugin.ts";

const dirs: string[] = [];
const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A stand-in yok: logs "VERSION ARGS" and exits with `code`.
const fakeYok = (version: string, log: string, code = 0): string =>
  `#!/bin/sh\necho "${version} $*" >> "${log}"\nexit ${code}\n`;

afterEach(() => {
  mock.restore();
});

const useEnv = (env: Readonly<Record<string, string>>): void => {
  spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, ...env });
};

const logLines = (log: string): readonly string[] =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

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
  // npm on PATH that logs its call and leaves a newer yok at execPath, as `npm install -g` does.
  const npmInstall = (npmCode = 0) => {
    const log = join(temp("yok-log-"), "log");
    const execPath = join(temp("yok-npm-"), "yok");
    writeFileSync(execPath, fakeYok("0.0.1", log));
    chmodSync(execPath, 0o755);
    const next = join(temp("yok-next-"), "yok");
    writeFileSync(next, fakeYok("0.0.2", log));
    const bin = binDir(["claude"]);
    const replace = npmCode === 0 ? `cat "${next}" > "${execPath}"\n` : "";
    const npm = `#!/bin/sh\necho "npm $*" >> "${log}"\n${replace}exit ${npmCode}\n`;
    writeFileSync(join(bin, "npm"), npm);
    chmodSync(join(bin, "npm"), 0o755);
    useEnv({ PATH: bin });
    spyOn(sdk, "spawnInteractive").mockImplementation(async (command, args) => {
      const path = [bin, process.env.PATH].join(delimiter);
      return spawnSync(command, [...args], { env: { ...process.env, PATH: path } }).status ?? 1;
    });
    return { log, execPath };
  };

  test.each([
    ["the latest release", false, "latest"],
    ["the next release with --pre-release", true, "next"],
  ] as const)(
    "installs %s from npm, then has the new binary install the plugin",
    async (_label, preRelease, tag) => {
      const { log, execPath } = npmInstall();

      const outcome = await updateYok({ agent: undefined, preRelease, execPath }, true);

      expect(outcome).toEqual({ code: 0, binaryReady: true });
      expect(logLines(log)).toEqual([
        `npm install -g @vertexcover/yok@${tag}`,
        "0.0.2 plugin install",
      ]);
    },
  );

  test("hands the agents named with --agent to the new binary's plugin install", async () => {
    const { log, execPath } = npmInstall();

    await updateYok({ agent: ["claude", "codex"], preRelease: false, execPath }, true);

    expect(logLines(log).at(-1)).toBe("0.0.2 plugin install --agent claude --agent codex");
  });

  test("with npm failing, returns 1, says so, and runs no plugin install", async () => {
    const { log, execPath } = npmInstall(7);
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const outcome = await updateYok({ agent: undefined, preRelease: false, execPath }, true);

    expect(outcome).toEqual({ code: 1, binaryReady: false });
    expect(errors.mock.calls.flat().join("\n")).toContain("exited with 7");
    expect(logLines(log)).toEqual(["npm install -g @vertexcover/yok@latest"]);
  });

  test("without --agent and with no agent on PATH, exits 1 naming --agent and never runs npm", async () => {
    const { log, execPath } = npmInstall();
    useEnv({ PATH: binDir([]) });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);

    const outcome = await updateYok({ agent: undefined, preRelease: false, execPath }, true);

    expect(outcome).toEqual({ code: 1, binaryReady: false });
    expect(errors.mock.calls.flat().join("\n")).toContain("--agent");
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
    expect(update.output).toContain("git pull");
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
    expect(update.output).toContain("git pull");
    expect(update.calls).toEqual([]);

    const install = fromSource(["plugin", "install"]);
    expect(install.code).toBe(1);
    expect(install.output).toContain("yok-dev claude");
    expect(install.calls).toEqual([]);
  }, 30_000);
});

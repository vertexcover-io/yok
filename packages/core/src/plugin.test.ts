import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Exec, ExecResult } from "@yok/sdk";
import {
  installPiPlugin,
  installPlugin,
  piPluginCheck,
  pluginCheck,
  uninstallPiPlugin,
  uninstallPlugin,
} from "./plugin.ts";
import type { WorkflowAgent } from "./workflow/types.ts";

type Replies = Readonly<Record<string, Partial<ExecResult>>>;

// Answers each command by its args, joined with spaces; anything unlisted exits 0 with no output.
const recordingExec = (replies: Replies): { readonly exec: Exec; readonly calls: string[] } => {
  const calls: string[] = [];
  const exec: Exec = (_command, args) => {
    const key = args.join(" ");
    calls.push(key);
    return Promise.resolve({ code: 0, stdout: "", stderr: "", ...replies[key] });
  };
  return { exec, calls };
};

// Codex lists only the yok marketplace: its full list also fetches remote marketplaces, which can hang.
const list = (agent: WorkflowAgent): string =>
  agent === "codex" ? "plugin list --json --marketplace yok" : "plugin list --json";
const MARKETS = "plugin marketplace list --json";

const claudeEntry = (version: string, extra: Record<string, unknown> = {}) => ({
  id: "yok@yok",
  version,
  scope: "user",
  enabled: true,
  ...extra,
});

const codexEntry = (version: string, extra: Record<string, unknown> = {}) => ({
  name: "yok",
  marketplaceName: "yok",
  version,
  enabled: true,
  ...extra,
});

const listOf = (agent: WorkflowAgent, versions: readonly string[], disabled = false): string =>
  JSON.stringify(
    agent === "claude"
      ? versions.map((version) => claudeEntry(version, { enabled: !disabled }))
      : { installed: versions.map((version) => codexEntry(version, { enabled: !disabled })) },
  );

const AGENTS = ["claude", "codex"] as const;

describe("pluginCheck", () => {
  test("SC124: fails when the agent has no yok plugin turned on, and names the install command", async () => {
    for (const agent of AGENTS) {
      for (const stdout of [listOf(agent, []), listOf(agent, ["0.0.2"], true)]) {
        const { exec } = recordingExec({ [list(agent)]: { stdout } });
        const outcome = await pluginCheck(agent, "bin", "0.0.2", true).run({ root: "/p", exec });
        expect(outcome.status).toBe("fail");
        expect(pluginCheck(agent, "bin", "0.0.2", true).fix).toEqual([
          `yok plugin install --agent ${agent}`,
        ]);
      }
    }
  });

  test("SC125: fails on 0.0.1 turned on under a 0.0.2 binary, naming both and both fixes", async () => {
    for (const agent of AGENTS) {
      const { exec } = recordingExec({ [list(agent)]: { stdout: listOf(agent, ["0.0.1"]) } });
      const outcome = await pluginCheck(agent, "bin", "0.0.2", true).run({ root: "/p", exec });
      expect(outcome.status).toBe("fail");
      expect(outcome.detail).toContain("0.0.1");
      expect(outcome.detail).toContain("0.0.2");
      expect(outcome.fix).toEqual([
        `yok plugin install --agent ${agent}`,
        `yok update --agent ${agent}`,
      ]);
    }
  });

  test("SC126: passes on a matching user install and ignores a 0.0.1 install scoped to another project", async () => {
    const stdout = JSON.stringify([
      claudeEntry("0.0.2"),
      claudeEntry("0.0.1", { scope: "project", projectPath: "/other" }),
    ]);
    const { exec } = recordingExec({ [list("claude")]: { stdout } });
    const outcome = await pluginCheck("claude", "bin", "0.0.2", true).run({ root: "/p", exec });
    expect(outcome.status).toBe("ok");
  });

  test("SC127: passes in dev without asking the agent", async () => {
    const { exec, calls } = recordingExec({});
    const outcome = await pluginCheck("claude", "bin", "0.0.2", false).run({ root: "/p", exec });
    expect(outcome.status).toBe("ok");
    expect(calls).toEqual([]);
  });
});

const claudeMarket = (repo: string) => JSON.stringify([{ name: "yok", source: "github", repo }]);

const REPO_URL = "https://github.com/vertexcover-io/yok.git";

// The shape `codex plugin marketplace list --json` prints in Codex 0.159.3.
const codexMarket = (marketplaceSource: Readonly<Record<string, string>> | undefined): string =>
  JSON.stringify({
    marketplaces: [{ name: "yok", root: "/home/u/.codex/marketplaces/yok", marketplaceSource }],
  });

describe("installPlugin", () => {
  test.each([
    [
      "SC129: Claude",
      "claude",
      claudeMarket("vertexcover-io/yok"),
      ["plugin marketplace add vertexcover-io/yok#v0.0.2", "plugin install yok@yok"],
    ],
    [
      "Codex",
      "codex",
      codexMarket({ sourceType: "git", source: REPO_URL }),
      [
        "plugin marketplace add vertexcover-io/yok --ref v0.0.2",
        "plugin add yok --marketplace yok",
      ],
    ],
  ] as const)(
    "%s at 0.0.1 gets this repo's yok marketplace replaced by one at v0.0.2",
    async (_label, agent, markets, installs) => {
      const { exec, calls } = recordingExec({
        [list(agent)]: { stdout: listOf(agent, ["0.0.1"]) },
        [MARKETS]: { stdout: markets },
      });

      const result = await installPlugin(agent, agent, "0.0.2", exec, "/p");

      expect(calls).toEqual([list(agent), MARKETS, "plugin marketplace remove yok", ...installs]);
      expect(result.ok && result.value).toContain(
        "running sessions keep the old skills until /reload-plugins or a restart",
      );
    },
  );

  test("SC130: Codex with no plugin and no marketplace adds one with --ref and installs through plugin add", async () => {
    const { exec, calls } = recordingExec({
      [list("codex")]: { stdout: listOf("codex", []) },
      [MARKETS]: { stdout: JSON.stringify({ marketplaces: [] }) },
    });

    const result = await installPlugin("codex", "codex", "0.0.2", exec, "/p");

    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      list("codex"),
      MARKETS,
      "plugin marketplace add vertexcover-io/yok --ref v0.0.2",
      "plugin add yok --marketplace yok",
    ]);
  });

  test("refuses a Codex yok marketplace that records no source and changes nothing", async () => {
    const { exec, calls } = recordingExec({
      [list("codex")]: { stdout: listOf("codex", []) },
      [MARKETS]: { stdout: codexMarket(undefined) },
    });

    const result = await installPlugin("codex", "codex", "0.0.2", exec, "/p");

    expect(result.ok).toBe(false);
    expect(calls).toEqual([list("codex"), MARKETS]);
  });

  test("SC131: does nothing past the list when Claude already has only 0.0.2 on", async () => {
    const { exec, calls } = recordingExec({
      [list("claude")]: { stdout: listOf("claude", ["0.0.2"]) },
    });

    const result = await installPlugin("claude", "claude", "0.0.2", exec, "/p");

    expect(calls).toEqual([list("claude")]);
    expect(result).toEqual({ ok: true, value: "yok 0.0.2 is already installed for claude" });
  });

  test("SC132: refuses a yok marketplace pointing at someone/else and changes nothing", async () => {
    const { exec, calls } = recordingExec({
      [list("claude")]: { stdout: listOf("claude", []) },
      [MARKETS]: { stdout: claudeMarket("someone/else") },
    });

    const result = await installPlugin("claude", "claude", "0.0.2", exec, "/p");

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("someone/else");
    expect(calls).toEqual([list("claude"), MARKETS]);
  });

  test("SC133: stops at a marketplace add that exits 1 with 'network down' and reports it", async () => {
    const { exec, calls } = recordingExec({
      [list("claude")]: { stdout: listOf("claude", []) },
      [MARKETS]: { stdout: "[]" },
      "plugin marketplace add vertexcover-io/yok#v0.0.2": {
        code: 1,
        stderr: "network down\nretry later",
      },
    });

    const result = await installPlugin("claude", "claude", "0.0.2", exec, "/p");

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("plugin marketplace add");
    expect(!result.ok && result.error).toContain("network down");
    expect(calls).not.toContain("plugin install yok@yok");
  });
});

describe("uninstallPlugin", () => {
  test.each([
    ["Claude", "claude", claudeMarket("vertexcover-io/yok"), "plugin uninstall yok@yok"],
    [
      "Codex",
      "codex",
      codexMarket({ sourceType: "git", source: REPO_URL }),
      "plugin remove yok@yok",
    ],
  ] as const)(
    "%s: removes yok@yok, then this repo's yok marketplace",
    async (_label, agent, markets, remove) => {
      const { exec, calls } = recordingExec({
        [list(agent)]: { stdout: listOf(agent, ["0.0.1"]) },
        [MARKETS]: { stdout: markets },
      });

      const result = await uninstallPlugin(agent, agent, exec, "/p");

      expect(calls).toEqual([MARKETS, list(agent), remove, "plugin marketplace remove yok"]);
      expect(result).toEqual({ ok: true, value: `removed the yok plugin from ${agent}` });
    },
  );

  test("with no plugin and no marketplace, changes nothing and says so", async () => {
    const { exec, calls } = recordingExec({
      [list("claude")]: { stdout: listOf("claude", []) },
      [MARKETS]: { stdout: "[]" },
    });

    const result = await uninstallPlugin("claude", "claude", exec, "/p");

    expect(calls).toEqual([MARKETS, list("claude")]);
    expect(result).toEqual({ ok: true, value: "claude has no yok plugin" });
  });

  test("removes only a marketplace whose source is exactly vertexcover-io/yok", async () => {
    const ours = [
      "vertexcover-io/yok",
      "vertexcover-io/yok#v0.0.2",
      "Vertexcover-IO/yok",
      REPO_URL,
      "https://github.com/vertexcover-io/yok",
      "git@github.com:vertexcover-io/yok.git",
    ];
    const others = [
      "vertexcover-io/yok-fork",
      "someone/vertexcover-io/yok",
      "https://github.com/vertexcover-io/yok-fork.git",
      "https://evil.example/vertexcover-io/yok.git",
    ];
    for (const [repo, removed] of [
      ...ours.map((r) => [r, true] as const),
      ...others.map((r) => [r, false] as const),
    ]) {
      const { exec, calls } = recordingExec({
        [list("claude")]: { stdout: listOf("claude", ["0.0.1"]) },
        [MARKETS]: { stdout: claudeMarket(repo) },
      });
      const result = await uninstallPlugin("claude", "claude", exec, "/p");
      expect([repo, result.ok, calls.includes("plugin marketplace remove yok")]).toEqual([
        repo,
        removed,
        removed,
      ]);
    }
  });
});

// pi has no plugin command: yok clones the tag into pi's cache and points pi at it at launch.
describe("the pi plugin", () => {
  const tempRoot = () => mkdtempSync(join(tmpdir(), "pi-plugin-"));
  const EXTENSION = join("pi", "yok-extension.ts");

  // Answers `git clone` by writing the files the tag would hold; withExtension false is a tag that
  // predates pi support.
  const cloningExec = (
    withExtension = true,
    code = 0,
  ): { readonly exec: Exec; readonly calls: string[] } => {
    const calls: string[] = [];
    const exec: Exec = (command, args) => {
      calls.push([command, ...args].join(" "));
      const target = args.at(-1) ?? "";
      // A git that makes no leading folders, so the install must create them itself.
      if (args[0] === "clone" && !existsSync(dirname(target))) {
        return Promise.resolve({
          code: 128,
          stdout: "",
          stderr: "fatal: could not create work tree dir",
        });
      }
      if (code === 0 && args[0] === "clone") {
        mkdirSync(join(target, "skills", "orchestrate"), { recursive: true });
        if (withExtension) {
          mkdirSync(join(target, "pi"), { recursive: true });
          writeFileSync(join(target, EXTENSION), "");
        }
      }
      return Promise.resolve({ code, stdout: "", stderr: code === 0 ? "" : "network down" });
    };
    return { exec, calls };
  };

  test("install clones the version's tag into the cache folder for that version", async () => {
    const dir = join(tempRoot(), "0.0.2");
    const { exec, calls } = cloningExec();

    const result = await installPiPlugin(dir, "0.0.2", exec);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toStartWith(
      "git clone --depth 1 --branch v0.0.2 https://github.com/vertexcover-io/yok.git",
    );
    expect(existsSync(join(dir, EXTENSION))).toBe(true);
    expect(result).toEqual({ ok: true, value: "installed yok 0.0.2 for pi" });
  });

  test("SC1: a first install into an empty pi folder creates the cache folders before it clones", async () => {
    const dir = join(tempRoot(), "plugins", "cache", "yok", "yok", "0.0.2");
    const { exec } = cloningExec();

    const result = await installPiPlugin(dir, "0.0.2", exec);

    expect(result).toEqual({ ok: true, value: "installed yok 0.0.2 for pi" });
    expect(existsSync(join(dir, EXTENSION))).toBe(true);
  });

  test("install does nothing when the version is already in the cache", async () => {
    const dir = join(tempRoot(), "0.0.2");
    mkdirSync(join(dir, "pi"), { recursive: true });
    writeFileSync(join(dir, EXTENSION), "");
    const { exec, calls } = cloningExec();

    const result = await installPiPlugin(dir, "0.0.2", exec);

    expect(calls).toEqual([]);
    expect(result).toEqual({ ok: true, value: "yok 0.0.2 is already installed for pi" });
  });

  test("a failed clone reports git's error and leaves no folder behind", async () => {
    const dir = join(tempRoot(), "0.0.2");
    const { exec } = cloningExec(true, 128);

    const result = await installPiPlugin(dir, "0.0.2", exec);

    expect(!result.ok && result.error).toContain("network down");
    expect(existsSync(dir)).toBe(false);
  });

  test("a tag with no pi extension is refused and removed", async () => {
    const dir = join(tempRoot(), "0.0.1");
    const { exec } = cloningExec(false);

    const result = await installPiPlugin(dir, "0.0.1", exec);

    expect(result).toEqual({ ok: false, error: "yok 0.0.1 has no pi support" });
    expect(existsSync(dir)).toBe(false);
  });

  test("uninstall removes every cached version, and says so when there is none", async () => {
    const root = tempRoot();
    mkdirSync(join(root, "0.0.1", "pi"), { recursive: true });

    expect(await uninstallPiPlugin(root)).toEqual({
      ok: true,
      value: "removed the yok plugin from pi",
    });
    expect(existsSync(root)).toBe(false);
    expect(await uninstallPiPlugin(root)).toEqual({ ok: true, value: "pi has no yok plugin" });
  });

  test("the check fails with the install command until the version is cached", async () => {
    const dir = join(tempRoot(), "0.0.2");
    const check = piPluginCheck(dir, "0.0.2", true);
    const context = { root: "/p", exec: cloningExec().exec };

    expect(check.fix).toEqual(["yok plugin install --agent pi"]);
    expect((await check.run(context)).status).toBe("fail");
    mkdirSync(join(dir, "pi"), { recursive: true });
    writeFileSync(join(dir, EXTENSION), "");
    expect((await check.run(context)).status).toBe("ok");
  });
});

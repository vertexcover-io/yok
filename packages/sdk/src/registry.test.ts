import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as sdkInternal from "@yok/sdk/internal";
import { devCheckout } from "./process.ts";
import { devPluginDir, yokHome } from "./registry.ts";

describe("yokHome", () => {
  afterEach(() => mock.restore());

  test.each([
    ["SC34: from source the home is ~/.yok-dev", {}, false, join(homedir(), ".yok-dev")],
    ["SC1: a compiled binary's home is ~/.yok", {}, true, join(homedir(), ".yok")],
    ["SC1: YOK_HOME wins from source", { YOK_HOME: "/tmp/y" }, false, "/tmp/y"],
    ["SC34: YOK_HOME wins in a compiled binary", { YOK_HOME: "/tmp/y" }, true, "/tmp/y"],
  ])("%s", (_label, env, compiled, expected) => {
    const { YOK_HOME: _dropped, ...rest } = process.env;
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...rest, ...env });
    expect(yokHome(compiled)).toBe(expected);
  });
});

describe("devPluginDir", () => {
  test("from source, the plugin is the checkout's own folder under HOME/plugin, outside the checkout, linking .claude-plugin and skills to it, and a second call repairs a wrong link", async () => {
    const home = await mkdtemp(join(tmpdir(), "plugin-"));
    const checkout = devCheckout() ?? "";
    const dir = devPluginDir(home) ?? "";
    const links = () => ["skills", ".claude-plugin"].map((part) => readlinkSync(join(dir, part)));
    const expected = [join(checkout, "skills"), join(checkout, ".claude-plugin")];

    expect(dirname(dir)).toBe(join(home, "plugin"));
    expect(dir.startsWith(checkout)).toBe(false);
    expect(links()).toEqual(expected);

    unlinkSync(join(dir, "skills"));
    symlinkSync("/moved", join(dir, "skills"));
    expect(devPluginDir(home)).toBe(dir);
    expect(links()).toEqual(expected);
  });

  test("removes another checkout's folder whose skills link points to nothing, and keeps a live one, one with no link yet and a stray file", async () => {
    const home = await mkdtemp(join(tmpdir(), "plugin-"));
    const folder = (name: string, skills?: string): string => {
      const dir = join(home, "plugin", name);
      mkdirSync(dir, { recursive: true });
      if (skills !== undefined) symlinkSync(skills, join(dir, "skills"));
      return dir;
    };
    const folders = [folder("dead", "/gone/skills"), folder("live", tmpdir()), folder("pending")];
    writeFileSync(join(home, "plugin", ".DS_Store"), "");

    devPluginDir(home);
    expect(folders.map((dir) => existsSync(dir))).toEqual([false, true, true]);
  });
});

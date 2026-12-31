import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { VERSION } from "@yok/sdk/internal";
import {
  checkRemoteFlag,
  checkServerUrl,
  connect,
  ensureServer,
  isCurrentServer,
  runBlocked,
  shouldOpenBrowser,
  updateWarning,
  versionWarning,
  yokClient,
} from "./client.ts";

afterEach(() => mock.restore());

const base = { noOpen: false, isTTY: true, platform: "darwin" as NodeJS.Platform };
const NO_DISPLAY = { CI: undefined, DISPLAY: undefined, WAYLAND_DISPLAY: undefined };

describe("shouldOpenBrowser", () => {
  test("SC5: opens only for a person at a terminal, outside CI, with a display on Linux", () => {
    const cases: readonly (readonly [
      string,
      Parameters<typeof shouldOpenBrowser>[0],
      Readonly<Record<string, string>>,
      boolean,
    ])[] = [
      ["plain terminal", base, {}, true],
      ["--no-open", { ...base, noOpen: true }, {}, false],
      ["no TTY", { ...base, isTTY: false }, {}, false],
      ["CI empty", base, { CI: "" }, true],
      ["CI false", base, { CI: "false" }, true],
      ["CI true", base, { CI: "true" }, false],
      ["linux without display", { ...base, platform: "linux" }, {}, false],
      ["linux with DISPLAY", { ...base, platform: "linux" }, { DISPLAY: ":0" }, true],
      [
        "linux with WAYLAND_DISPLAY",
        { ...base, platform: "linux" },
        { WAYLAND_DISPLAY: "wayland-0" },
        true,
      ],
    ];
    const env = spyOn(sdkInternal, "processEnv");
    for (const [label, input, vars, expected] of cases) {
      env.mockReturnValue({ ...process.env, ...NO_DISPLAY, ...vars });
      expect([label, shouldOpenBrowser(input)]).toEqual([label, expected]);
    }
  });
});

describe("isCurrentServer", () => {
  const server = { pid: 1, version: "1.2.3", startedAt: 100 };

  test.each([
    ["keeps a server started at or after replaceBefore", server, 100, true],
    ["replaces a server started before replaceBefore", server, 101, false],
    ["starts a server when none is running", null, 0, false],
  ])("%s", (_label, running, replaceBefore, expected) => {
    expect(isCurrentServer(running, replaceBefore)).toBe(expected);
  });
});

describe("the restart warnings", () => {
  const HINT = "If this is a local yok server, run `yok server restart`.";

  test("a server on this CLI's version gets no warning", () => {
    expect(versionWarning("1.2.3", "1.2.3")).toBeNull();
  });

  test("a server on another version is named with both versions and the restart command", () => {
    expect(versionWarning("1.2.3", "1.2.4")).toBe(
      `warning: this CLI is 1.2.4, the yok server is 1.2.3; restart the server to use 1.2.4.\n${HINT}`,
    );
  });

  test("a run is stopped on a server of another version, naming both versions and the restart command", () => {
    expect(runBlocked("1.2.3", "1.2.4")).toBe(
      `the yok server is on version 1.2.3 and this CLI is 1.2.4; restart the server before starting a run.\n${HINT}`,
    );
  });

  test("after an update the running server is named by pid, with the restart command", () => {
    expect(updateWarning(42)).toBe(
      `warning: restart the yok server (pid 42) so it runs the installed version.\n${HINT}`,
    );
  });
});

describe("checkServerUrl", () => {
  test.each(["https://yok.example.com", "http://127.0.0.1:7420", "http://localhost:7420"])(
    "SC402: accepts %s",
    (url) => {
      expect(checkServerUrl(url)).toEqual({ ok: true, value: url });
    },
  );

  test.each(["http://yok.example.com", "not a url"])("SC402: refuses %s", (url) => {
    expect(checkServerUrl(url).ok).toBe(false);
  });
});

describe("checkRemoteFlag", () => {
  test.each([
    ["ls", true],
    ["run", true],
    ["project add", true],
    ["trigger fire", true],
    ["doctor", true],
    ["login", true],
    ["login", false],
    ["logout", true],
    ["logout", false],
    ["server status", true],
    ["resume", true],
    ["retry", true],
    ["run", false],
    ["attach", false],
    ["server start", false],
  ])("SC4024, SC7110, SC5005: %s with remote=%p passes", (path, remote) => {
    expect(() => checkRemoteFlag(remote, path)).not.toThrow();
  });

  test.each([
    [
      "attach",
      true,
      "yok attach works only on this machine: run it as yok attach, without --remote",
    ],
    [
      "orchestrate done",
      true,
      "yok orchestrate done works only on this machine: run it as yok orchestrate done, without --remote",
    ],
    [
      "server start",
      true,
      "yok server start works only on the server's machine: run it there, without --remote",
    ],
    [
      "server stop",
      true,
      "yok server stop works only on the server's machine: run it there, without --remote",
    ],
    [
      "server restart",
      true,
      "yok server restart works only on the server's machine: run it there, without --remote",
    ],
    ["rm", true, "yok rm works only on this machine: run it as yok rm, without --remote"],
    ["init", true, "yok init works only on this machine: run it as yok init, without --remote"],
    [
      "import-files",
      true,
      "yok import-files works only on this machine: run it as yok import-files, without --remote",
    ],
  ])(
    "SC4025, SC601, SC18, SC701: %s with remote=%p is refused with its own line",
    (path, remote, message) => {
      expect(() => checkRemoteFlag(remote, path)).toThrow(message);
    },
  );
});

const homes: string[] = [];
afterAll(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

// A gated yok server: health is open, every other route answers 401 as requireCaller does.
const refusingServer = () =>
  Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new URL(request.url).pathname === "/api/health"
        ? Response.json({ pid: 1, version: VERSION, startedAt: 1 })
        : Response.json(
            { error: { code: "unauthenticated", message: "sign in" } },
            { status: 401 },
          ),
  });

test("a server started from inside a run's session does not take over that run's id", async () => {
  const home = mkdtempSync(join(tmpdir(), "yok-client-"));
  homes.push(home);
  const spawn = spyOn(sdk, "spawnDetached").mockImplementation(() => {
    throw new Error("not started");
  });

  await expect(ensureServer(home)).rejects.toThrow("not started");

  const env = spawn.mock.calls[0]?.[2].env ?? {};
  expect(Object.entries(env)).toContainEqual(["YOK_RUN_ID", undefined]);
});

describe("a 401 from a gated server", () => {
  test("SC28 (CLI): a plain local command is told to run yok login and use --remote", async () => {
    const server = refusingServer();
    const home = mkdtempSync(join(tmpdir(), "yok-401-home-"));
    homes.push(home);
    writeFileSync(join(home, "server.port"), String(server.port));
    writeFileSync(join(home, ".env"), "SERVER_DOMAIN=yok.example.com\n");

    const listed = await yokClient(home).projects();
    server.stop(true);

    expect(listed).toEqual({
      ok: false,
      error: {
        code: "unauthenticated",
        message:
          "this server needs you signed in: run yok login --server https://yok.example.com, then use --remote on your commands",
      },
    });
  });

  test("a --remote command is told to run yok login --server URL again", async () => {
    const server = refusingServer();
    const home = mkdtempSync(join(tmpdir(), "yok-401-home-"));
    homes.push(home);
    const url = `http://127.0.0.1:${server.port}`;
    spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      YOK_SERVER_URL: url,
      YOK_SERVER_TOKEN: "yok_revoked",
    });

    const { client } = await connect(home);
    const listed = await client.projects();
    server.stop(true);

    expect(listed.ok ? "" : listed.error.message).toBe(
      `the server did not accept this login: run yok login --server ${url}`,
    );
  });
});

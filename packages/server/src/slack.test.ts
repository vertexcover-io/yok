import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarize } from "@yok/core";
import { createGit, type IStorage, type LaunchOptions, noopLogger } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import { createYokClient } from "./client.ts";
import { type DispatchDeps, dispatchCommand, splitWords } from "./dispatch.ts";
import { fakeHost, fakeProvider, seedUser } from "./fake-host.ts";
import { sessionSecret, verifyValue } from "./identity.ts";
import { replyText, startError } from "./render.ts";
import { isSlackSigned, toBlocks } from "./slack.ts";

const NOW = new Date("2026-11-04T00:00:00Z");

// None of these commands reaches the server, so the client points nowhere; launched records
// every agent launch.
const launched: LaunchOptions[] = [];
const chatDeps = (home: string, storage: IStorage = memoryStorage()): DispatchDeps => ({
  client: createYokClient({ url: "http://127.0.0.1:1" }),
  log: noopLogger,
  storage,
  providerFor: (agent) =>
    fakeProvider(agent, async (options) => {
      launched.push(options);
      return { ok: false, error: "unused" };
    }),
  host: fakeHost("").host,
  home,
  publicOrigin: "http://localhost:1",
  checkCheckout: async () => ({ env: { ok: true, value: {} }, report: summarize([]) }),
  git: createGit(),
  gated: false,
  now: () => NOW,
});

const dispatch = async (text: string) =>
  replyText(
    await dispatchCommand(
      text,
      { channel: "C1", ts: "100.1" },
      chatDeps(join(tmpdir(), "yok-unused")),
      async () => undefined,
    ),
  );

describe("dispatchCommand", () => {
  test("SC26: run with no --project replies that WORKFLOW and --project NAME are required, with the usage, and launches nothing", async () => {
    const reply = await dispatch('run task --prompt "fix login"');
    expect(reply).toContain("a WORKFLOW and --project NAME are required");
    expect(reply).toContain('usage: `run WORKFLOW --project NAME --prompt "TEXT" [--name NAME]');
    expect(launched).toEqual([]);
  });

  test("a prompt typed without --prompt is refused, as yok run refuses it, and launches nothing", async () => {
    const reply = await dispatch("run task --project web fix login");
    expect(reply).toContain('unexpected words: fix login; put the prompt in --prompt "TEXT"');
    expect(reply).toContain("usage: `run WORKFLOW");
    expect(launched).toEqual([]);
  });

  test("run with no --prompt says it is required, and launches nothing", async () => {
    const reply = await dispatch("run task --project web");
    expect(reply).toContain('--prompt "TEXT" is required');
    expect(launched).toEqual([]);
  });

  test("an unclosed quote is refused before any command runs", async () => {
    expect(await dispatch('run task --project web --prompt "fix login')).toBe(
      'a quote is not closed: put a matching " at the end of the quoted text',
    );
    expect(launched).toEqual([]);
  });

  test("SC4: Slack's <link> and &amp; entities come back as the typed words", () => {
    expect(splitWords("project add web --git <https://github.com/acme/web.git> a &amp; b")).toEqual(
      {
        ok: true,
        value: ["project", "add", "web", "--git", "https://github.com/acme/web.git", "a", "&", "b"],
      },
    );
  });

  test.each([
    ["straight double quotes", '--prompt "fix  the login"', ["--prompt", "fix  the login"]],
    ["the curly quotes Slack types", "--prompt “fix the login”", ["--prompt", "fix the login"]],
    ["single quotes", "--prompt 'say \"hi\"'", ["--prompt", 'say "hi"']],
    ["an escaped quote inside double quotes", '--prompt "say \\"hi\\""', ["--prompt", 'say "hi"']],
    ["a flag and its quoted value joined by =", '--prompt="fix login"', ["--prompt=fix login"]],
    [
      "a newline inside quotes",
      '--prompt "line one\nline two"',
      ["--prompt", "line one\nline two"],
    ],
  ])("words in %s stay one word, quotes removed", (_label, text, words) => {
    expect(splitWords(text)).toEqual({ ok: true, value: words });
  });

  test("SC5: an unknown command replies with its words, then the help listing status and help", async () => {
    const reply = await dispatch("frobnicate now");
    expect(reply.split("\n")[0]).toBe("unknown command: frobnicate now");
    expect(reply).toContain("• `status`");
    expect(reply).toContain("• `help`");
  });

  test("SC6: an unknown flag replies with the parse error naming it and the command's usage", async () => {
    const reply = await dispatch("status --verbose");
    expect(reply).toContain("--verbose");
    expect(reply.split("\n").at(-1)).toBe("usage: `status`");
  });

  test("SC7: a mention with no words replies with the help", async () => {
    expect(await dispatch("")).toBe(await dispatch("help"));
    expect(await dispatch("")).toStartWith("*Type `@yok` and one of:*");
  });

  test("SC31, SC5011: help has one usage line for each of the seventeen commands, ls where runs was", async () => {
    const commands = (await dispatch("help"))
      .split("\n")
      .slice(1)
      .map((line) => line.replace(/^• `|`$/g, "").split(/ [A-Z[-]/)[0]);
    expect(commands).toEqual([
      "ls",
      "run status",
      "run",
      "status",
      "project list",
      "project add",
      "project remove",
      "doctor",
      "trigger list",
      "trigger add",
      "trigger fire",
      "trigger log",
      "trigger rm",
      "login",
      "whoami",
      "logout",
      "help",
    ]);
  });

  test("SC39: doctor with no --project says --project NAME is required, with the doctor usage", async () => {
    const reply = await dispatch("doctor");
    expect(reply).toContain("--project NAME is required");
    expect(reply).toContain("usage: `doctor --project NAME [--workflow WF]`");
  });

  test("testing-2: trigger log reads a fire stored starting 3 minutes before the chat's clock as failed: the server stopped", async () => {
    const fire = {
      triggerId: "t-aaaaaaaa",
      slot: "2026-11-03T23:56:00.000Z",
      forRun: "r-1",
      status: "starting" as const,
      at: new Date(NOW.getTime() - 3 * 60_000).toISOString(),
    };
    const base = chatDeps(join(tmpdir(), "yok-unused"));
    const client = {
      ...base.client,
      triggerLog: async () => ({ ok: true as const, value: { fires: [fire] } }),
    };
    const reply = await dispatchCommand(
      "trigger log standard --project web",
      { channel: "C1", ts: "100.1" },
      { ...base, client },
      async () => undefined,
    );
    expect(reply.table?.rows[0]?.[1]).toBe("failed");
    expect(reply.table?.rows[0]?.[4]).toBe("server stopped before the audit started");
  });
});

// A temp home with ritesh-gh stored, linked to Slack member SLACK when given, and a dispatch from
// Slack member MEMBER.
const linkSetup = async (slack?: string) => {
  const home = await mkdtemp(join(tmpdir(), "slack-link-"));
  const storage = memoryStorage();
  const userId = await seedUser(storage, {
    name: "ritesh-gh",
    email: "r@example.com",
    github: { id: 1, login: "ritesh-gh" },
    ...(slack === undefined ? {} : { slack }),
  });
  const deps = chatDeps(home, storage);
  const from = (member: string, text: string) =>
    dispatchCommand(
      text,
      { channel: "C1", ts: "100.1", user: member },
      deps,
      async () => undefined,
    );
  return { home, storage, userId, from };
};

describe("Slack link commands", () => {
  test("SC124 (SC10): login from unlinked member U7 replies privately with a /link/slack URL whose state verifies as a link for U7", async () => {
    const { home, from } = await linkSetup();

    const reply = await from("U7", "login");

    expect(reply.private).toBe(true);
    const url = reply.text.match(/http:\/\/localhost:1\/link\/slack\?state=\S+/)?.[0] ?? "";
    expect(url).not.toBe("");
    const state = new URL(url).searchParams.get("state") ?? "";
    expect(verifyValue(await sessionSecret(home), state, "link", NOW)?.sub).toBe("U7");
  });

  test("SC124 (SC11): login from U7, already linked to ritesh-gh, says so and carries no link", async () => {
    const { from } = await linkSetup("U7");

    const reply = await from("U7", "login");

    expect(reply.text).toBe("Already linked to yok user *ritesh-gh*.");
    expect(reply.private).toBeUndefined();
  });

  test("SC124 (SC12): whoami names the linked user and their GitHub state, and tells an unlinked member to @yok login", async () => {
    const { storage, from } = await linkSetup("U7");

    const unconnected = (await from("U7", "whoami")).text;
    expect(unconnected).toContain("You are *ritesh-gh*");
    expect(unconnected).toContain(
      "GitHub not connected; connect it at http://localhost:1/settings",
    );

    await storage.users.saveGitHubUser({
      id: 1,
      login: "ritesh-gh",
      name: "ritesh-gh",
      email: "r@example.com",
      token: "gho_a",
    });
    const connected = (await from("U7", "whoami")).text;
    expect(connected).toContain("GitHub connected as `ritesh-gh`");
    expect(connected).not.toContain("gho_a");

    expect((await from("U8", "whoami")).text).toBe(
      "This Slack account is not linked to a yok user. Type `@yok login` to link it.",
    );
  });

  test("SC124 (SC13): logout from U7 unlinks it from ritesh-gh and names that user", async () => {
    const { storage, userId, from } = await linkSetup("U7");

    const reply = await from("U7", "logout");

    expect(reply.text).toBe("Unlinked this Slack account from yok user *ritesh-gh*.");
    expect(await storage.users.find(userId)).toEqual({
      name: "ritesh-gh",
      email: "r@example.com",
      accounts: { github: { id: 1, login: "ritesh-gh" } },
    });
  });
});

describe("startError", () => {
  test("SC29 (regression): a doctor-blocked start reads as the message, then NAME: DETAIL, then   fix: STEP", () => {
    const report = summarize([
      { name: "git", status: "fail", optional: false, detail: "not found", fix: ["install git"] },
    ]);
    const error = { code: "bad-request", message: "BLOCKED", details: report } as const;
    expect(startError(error)).toBe("BLOCKED\ngit: not found\n  fix: install git");
  });
});

const sign = (secret: string, timestamp: string, body: string): string =>
  `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

describe("isSlackSigned", () => {
  const now = new Date("2026-10-29T12:00:00.000Z");
  const nowS = now.getTime() / 1000;
  const body = '{"type":"event_callback"}';

  test("SC1: a body signed with s3cret at the current second is accepted", () => {
    const ts = String(nowS);
    expect(isSlackSigned("s3cret", ts, body, sign("s3cret", ts, body), now)).toBe(true);
  });

  test("SC2: a body changed by one character after signing is rejected", () => {
    const ts = String(nowS);
    const changed = body.replace("event", "Event");
    expect(isSlackSigned("s3cret", ts, changed, sign("s3cret", ts, body), now)).toBe(false);
  });

  test("SC3: a valid signature 301 seconds old is rejected, and one 299 seconds old is accepted", () => {
    const at = (age: number) => String(nowS - age);
    expect(isSlackSigned("s3cret", at(301), body, sign("s3cret", at(301), body), now)).toBe(false);
    expect(isSlackSigned("s3cret", at(299), body, sign("s3cret", at(299), body), now)).toBe(true);
  });
});

describe("toBlocks", () => {
  const headerCell = (text: string) => ({
    type: "rich_text",
    elements: [
      { type: "rich_text_section", elements: [{ type: "text", text, style: { bold: true } }] },
    ],
  });

  test("text alone is one mrkdwn section, with & < > escaped so <!channel> never pings", () => {
    expect(toBlocks({ text: "*Removed* <!channel> & co" })).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "*Removed* &lt;!channel&gt; &amp; co" } },
    ]);
  });

  test("a table follows the text: bold headers, cells as typed, an empty cell as -, every column wrapping", () => {
    const blocks = toBlocks({
      text: "1 project",
      table: { headers: ["NAME", "PATH"], rows: [["<web>", ""]] },
    });
    expect(blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "1 project" } },
      {
        type: "table",
        column_settings: [{ is_wrapped: true }, { is_wrapped: true }],
        rows: [
          [headerCell("NAME"), headerCell("PATH")],
          [
            { type: "raw_text", text: "<web>" },
            { type: "raw_text", text: "-" },
          ],
        ],
      },
    ]);
  });

  test("a table with no rows adds no table block", () => {
    expect(toBlocks({ text: "0 checks", table: { headers: ["CHECK"], rows: [] } })).toHaveLength(1);
  });

  test("a table past 100 rows keeps the first 99 under its header and says how many it left out", () => {
    const rows = Array.from({ length: 120 }, (_, i) => [`r-${i}`]);
    const [, table, note] = toBlocks({ text: "120 runs", table: { headers: ["ID"], rows } });
    expect((table as { rows: unknown[] }).rows).toHaveLength(100);
    expect(note).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "_21 more rows did not fit in this message_" },
    });
  });

  test("a table past 10,000 characters keeps the rows that fit", () => {
    const rows = Array.from({ length: 30 }, () => ["x".repeat(500)]);
    const [, table, note] = toBlocks({ text: "big", table: { headers: ["X"], rows } });
    expect((table as { rows: unknown[] }).rows).toHaveLength(20);
    expect(note).toMatchObject({ text: { text: "_11 more rows did not fit in this message_" } });
  });

  test("text past one section's 3000 characters is split across sections at line ends", () => {
    const line = "y".repeat(1000);
    const blocks = toBlocks({ text: [line, line, line, line].join("\n") }) as {
      text: { text: string };
    }[];
    expect(blocks).toHaveLength(2);
    expect(blocks.every((block) => block.text.text.length <= 3000)).toBe(true);
  });
});

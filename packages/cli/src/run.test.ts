import { describe, expect, spyOn, test } from "bun:test";
import * as internal from "@yok/sdk/internal";
import { followUps, pickRelaunchable, printWarnings, relaunchList, runPick } from "./run.ts";

describe("followUps", () => {
  test("SC511: only --no-open, --no-attach and the terminal decide the browser and the attach", () => {
    const cases: readonly (readonly [
      string,
      Parameters<typeof followUps>[0],
      ReturnType<typeof followUps>,
    ])[] = [
      [
        "defaults at a terminal",
        { open: true, attach: true, hasTerminal: true },
        { noOpen: false, attach: true },
      ],
      [
        "--no-open",
        { open: false, attach: true, hasTerminal: true },
        { noOpen: true, attach: true },
      ],
      [
        "--no-attach",
        { open: true, attach: false, hasTerminal: true },
        { noOpen: false, attach: false },
      ],
      [
        "no terminal",
        { open: true, attach: true, hasTerminal: false },
        { noOpen: false, attach: false },
      ],
    ];
    for (const [label, input, expected] of cases) {
      expect([label, followUps(input)]).toEqual([label, expected]);
    }
  });
});

describe("runPick", () => {
  test.each<[string, Parameters<typeof runPick>, ReturnType<typeof runPick>]>([
    [
      "--run-id r-1 wins over a name",
      ["demo", { runId: "r-1" }, {}, true],
      { ok: true, value: { id: "r-1" } },
    ],
    [
      "a name with --project web",
      ["demo", { project: "web" }, {}, true],
      { ok: true, value: { project: "web", name: "demo" } },
    ],
    [
      "no name, with YOK_RUN_ID=r-2",
      [undefined, {}, { YOK_RUN_ID: "r-2" }, false],
      { ok: true, value: { id: "r-2" } },
    ],
    [
      "no name with --remote, ignoring this session's YOK_RUN_ID=r-2, picks none",
      [undefined, {}, { YOK_RUN_ID: "r-2" }, true],
      { ok: true, value: null },
    ],
    [
      "a bare name with --remote",
      ["demo", {}, {}, true],
      { ok: false, error: "--project NAME is required with --remote" },
    ],
    ["a bare name without --remote", ["demo", {}, {}, false], { ok: true, value: "demo" }],
    [
      "a name with --run-id r-1 without --remote, looked up together here",
      ["demo", { runId: "r-1" }, {}, false],
      { ok: true, value: "demo" },
    ],
    ["nothing at all picks none", [undefined, {}, {}, false], { ok: true, value: null }],
  ])("SC7111: %s", (_label, args, expected) => {
    expect(runPick(...args)).toEqual(expected);
  });
});

describe("printWarnings", () => {
  test("SC16: each warning and its fix go to stderr, and stdout stays empty", () => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const stdout = spyOn(console, "log").mockImplementation(() => {});
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      printWarnings([
        {
          name: "git-host",
          detail: "Bitbucket isn't connected for this project",
          fix: ["set BITBUCKET_EMAIL and BITBUCKET_API_TOKEN in ~/.yok/.env"],
        },
      ]);
      expect(stderr.mock.calls).toEqual([
        ["warning: git-host: Bitbucket isn't connected for this project"],
        ["  fix: set BITBUCKET_EMAIL and BITBUCKET_API_TOKEN in ~/.yok/.env"],
      ]);
      expect(stdout).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
      write.mockRestore();
    }
  });
});

const NOW = new Date("2026-12-07T12:00:00.000Z");

type Row = Parameters<typeof relaunchList>[1][number] & Readonly<{ cwd: string }>;

const listed = (id: string, more: Partial<Row> = {}): Row => ({
  id,
  name: id.replace("r-", "run-"),
  project: "web",
  workflow: "task",
  status: "failed" as const,
  startedAt: "2026-12-07T10:00:00.000Z",
  cwd: "/repo",
  ...more,
});

const LOCAL = { remote: false, project: undefined };

describe("pickRelaunchable", () => {
  test("SC7201: in a checkout, runs started in another checkout are left out and the server's newest-first order is kept", async () => {
    const runs = [listed("r-3"), listed("r-2", { cwd: "/not-a-repo/other" }), listed("r-1")];

    const picked = await pickRelaunchable(runs, "/repo");

    expect(picked.map((run) => run.id)).toEqual(["r-3", "r-1"]);
  });

  test("SC7202: 12 runs keep only the 10 newest, here or with no checkout to filter by", async () => {
    const runs = Array.from({ length: 12 }, (_, index) => listed(`r-${12 - index}`));

    for (const root of ["/repo", null]) {
      const picked = await pickRelaunchable(runs, root);
      expect(picked.map((run) => run.id)).toEqual(runs.slice(0, 10).map((run) => run.id));
    }
  });

  test("SC7210: runs that share a folder are checked against the checkout once per folder", async () => {
    const elsewhere = Array.from({ length: 30 }, (_, index) =>
      listed(`r-${40 - index}`, { cwd: "/not-a-repo/other" }),
    );
    const runs = [listed("r-50"), ...elsewhere, listed("r-1")];
    const check = spyOn(internal, "belongsTo");
    try {
      const picked = await pickRelaunchable(runs, "/repo");

      expect(picked.map((run) => run.id)).toEqual(["r-50", "r-1"]);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      check.mockRestore();
    }
  });
});

describe("relaunchList", () => {
  test("SC7203: resume lists completed, failed, cancelled and gone runs with each status beside its name, and ends with the local hint", () => {
    const runs = [
      listed("r-4", { name: "add-rate-limiting", status: "failed" }),
      listed("r-3", { name: "hello", status: "completed", startedAt: "2026-12-06T11:00:00.000Z" }),
      listed("r-2", {
        name: "stopped",
        status: "cancelled",
        startedAt: "2026-12-07T11:59:30.000Z",
      }),
      listed("r-1", { name: "crashed", status: "gone", startedAt: "2026-12-07T11:59:00.000Z" }),
    ];

    const lines = relaunchList("resume", runs, LOCAL, "yok", NOW).split("\n");

    expect(lines[0]).toBe("No run given. Recent runs you can resume:");
    expect(lines.slice(2, 6).map((line) => line.trim().split(/\s{2,}/))).toEqual([
      ["add-rate-limiting", "failed", "task", "2 hours ago", "r-4"],
      ["hello", "completed", "task", "1 day ago", "r-3"],
      ["stopped", "cancelled", "task", "just now", "r-2"],
      ["crashed", "gone", "task", "1 minute ago", "r-1"],
    ]);
    expect(lines.at(-1)).toBe("Resume one with: yok resume NAME  (or: yok resume --run-id ID)");
  });

  test("SC7204: retry rows carry no status column, and the hint names the CLI it was given", () => {
    const lines = relaunchList("retry", [listed("r-1")], LOCAL, "yok-dev", NOW).split("\n");

    expect(lines[0]).toBe("No run given. Recent runs you can retry:");
    expect(lines[2]?.trim().split(/\s{2,}/)).toEqual(["run-1", "task", "2 hours ago", "r-1"]);
    expect(lines.at(-1)).toBe(
      "Retry one with: yok-dev retry NAME  (or: yok-dev retry --run-id ID)",
    );
  });

  test.each<[string, Parameters<typeof relaunchList>, string]>([
    ["retry here", ["retry", [], LOCAL, "yok", NOW], "no failed runs to retry in this repo"],
    ["resume here", ["resume", [], LOCAL, "yok", NOW], "no runs to resume in this repo"],
    [
      "remote retry in web",
      ["retry", [], { remote: true, project: "web" }, "yok", NOW],
      "no failed runs to retry in project web",
    ],
    [
      "remote resume anywhere",
      ["resume", [], { remote: true, project: undefined }, "yok", NOW],
      "no runs to resume in any project",
    ],
  ])("SC7205: with no run to list, %s prints one line", (_label, args, expected) => {
    expect(relaunchList(...args)).toBe(expected);
  });

  test("SC7206: remote with --project web shows no project column and its hint names --remote --project web", () => {
    const lines = relaunchList(
      "resume",
      [listed("r-1")],
      { remote: true, project: "web" },
      "yok",
      NOW,
    ).split("\n");

    expect(lines[2]?.trim().split(/\s{2,}/)).toEqual([
      "run-1",
      "failed",
      "task",
      "2 hours ago",
      "r-1",
    ]);
    expect(lines.at(-1)).toBe(
      "Resume one with: yok resume --remote --project web NAME  (or: yok resume --remote --run-id ID)",
    );
  });

  test("SC7207: remote with no project adds each run's project column and its hint asks for --project PROJECT", () => {
    const runs = [listed("r-2", { project: "api" }), listed("r-1", { project: null })];

    const lines = relaunchList(
      "retry",
      runs,
      { remote: true, project: undefined },
      "yok",
      NOW,
    ).split("\n");

    expect(lines.slice(2, 4).map((line) => line.trim().split(/\s{2,}/))).toEqual([
      ["run-2", "api", "task", "2 hours ago", "r-2"],
      ["run-1", "-", "task", "2 hours ago", "r-1"],
    ]);
    expect(lines.at(-1)).toBe(
      "Retry one with: yok retry --remote --project PROJECT NAME  (or: yok retry --remote --run-id ID)",
    );
  });

  test("SC7211: a name two listed runs share gets a line saying the name finds only the newest", () => {
    const runs = [
      listed("r-3", { name: "fix-auth" }),
      listed("r-2", { name: "hello" }),
      listed("r-1", { name: "fix-auth" }),
    ];

    const lines = relaunchList("resume", runs, LOCAL, "yok", NOW).split("\n");

    expect(lines.slice(-2)).toEqual([
      "Resume one with: yok resume NAME  (or: yok resume --run-id ID)",
      "More than one run is named fix-auth: the name finds the newest, --run-id ID picks any.",
    ]);
  });

  test("SC7212: across every project, one name in two projects is no clash, since --project tells them apart", () => {
    const runs = [
      listed("r-2", { name: "fix-auth", project: "api" }),
      listed("r-1", { name: "fix-auth", project: "web" }),
    ];

    const lines = relaunchList("retry", runs, { remote: true, project: undefined }, "yok", NOW);

    expect(lines).not.toContain("More than one run");
  });
});

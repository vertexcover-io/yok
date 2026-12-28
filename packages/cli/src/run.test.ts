import { describe, expect, spyOn, test } from "bun:test";
import { Command } from "@commander-js/extra-typings";
import * as sdkInternal from "@yok/sdk/internal";
import {
  followUps,
  printWarnings,
  type RunChoice,
  renderRunChoices,
  runCommand,
  runPick,
  timeAgo,
} from "./run.ts";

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
  type PickCase = [
    name: string | undefined,
    flags: Parameters<typeof runPick>[1],
    env: Readonly<Record<string, string>>,
    remote: boolean,
  ];
  test.each<[string, PickCase, ReturnType<typeof runPick>]>([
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
      "no name with --remote, ignoring this session's YOK_RUN_ID=r-2: no run given",
      [undefined, {}, { YOK_RUN_ID: "r-2" }, true],
      { ok: true, value: null },
    ],
    [
      "no name with --remote --project web: no run given",
      [undefined, { project: "web" }, {}, true],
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
    ["nothing at all: no run given", [undefined, {}, {}, false], { ok: true, value: null }],
    [
      "nothing named, with YOK_RUN_ID set to an empty string: no run given",
      [undefined, {}, { YOK_RUN_ID: "" }, false],
      { ok: true, value: null },
    ],
  ])("SC1 (SC7111): %s", (_label, [name, flags, env, remote], expected) => {
    const spy = spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, ...env });
    expect(runPick(name, flags, remote)).toEqual(expected);
    spy.mockRestore();
  });
});

describe("yok run pr-fix", () => {
  test("SC9059: on a pull request another run has, it prints that run's id, then that a run already has it with the link, and no attach", async () => {
    const run = { id: "r-1", name: "add-sum", workflow: "task", terminal: "yok-add-sum" };
    const view = "http://localhost:1/runs/r-1";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new URL(request.url).pathname === "/api/runs"
          ? Response.json({ run, attach: [], view, warnings: [], existing: true })
          : Response.json({ pid: 1, version: sdkInternal.VERSION, startedAt: 1 }),
    });
    const env = spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      YOK_SERVER_URL: `http://127.0.0.1:${server.port}`,
      YOK_SERVER_TOKEN: "yok_x",
    });
    const stdout = spyOn(console, "log").mockImplementation(() => {});
    try {
      const program = new Command().option("--remote").addCommand(runCommand());
      const args = ["--project", "web", "--prompt", "fix it", "--input", "pr=1"];
      await program.parseAsync(["--remote", "run", "pr-fix", ...args], { from: "user" });
      expect(stdout.mock.calls.flat().join("\n")).toBe(
        `r-1\nA yok run already has this pull request and will take this next: ${view}`,
      );
    } finally {
      stdout.mockRestore();
      env.mockRestore();
      await server.stop(true);
    }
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

const NOW = new Date("2026-12-07T12:00:00Z");
const secondsBefore = (seconds: number): string =>
  new Date(NOW.getTime() - seconds * 1000).toISOString();

describe("timeAgo", () => {
  test.each([
    ["30 s before", "just now", 30],
    ["60 s before", "1 minute ago", 60],
    ["2 h before", "2 hours ago", 2 * 3_600],
    ["1 day before", "1 day ago", 86_400],
    ["45 days before", "45 days ago", 45 * 86_400],
  ] as const)("SC2: a run started %s reads %s", (_label, expected, seconds) => {
    expect(timeAgo(secondsBefore(seconds), NOW)).toBe(expected);
  });
});

const ADD_RATE_LIMITING: RunChoice = {
  id: "r-3f2a91c0",
  name: "add-rate-limiting",
  workflow: "task",
  status: "failed",
  startedAt: secondsBefore(2 * 3_600),
  cwd: "/repos/web",
  project: "web",
};
const HELLO: RunChoice = {
  id: "r-bb4bc8f8",
  name: "hello",
  workflow: "step-demo",
  status: "completed",
  startedAt: secondsBefore(86_400),
  cwd: "/repos/api",
  project: "api",
};
const LOCAL = { remote: false, project: undefined };

describe("renderRunChoices", () => {
  test("SC3: the local list opens with a header row, leads each row with the run id and ends with the --run-id hint", () => {
    const runs = [ADD_RATE_LIMITING, HELLO];
    const cases = [
      [
        "resume",
        [
          "No run given. Recent runs you can resume:",
          "",
          "  ID          NAME               STATUS     WORKFLOW   STARTED",
          "  r-3f2a91c0  add-rate-limiting  failed     task       2 hours ago",
          "  r-bb4bc8f8  hello              completed  step-demo  1 day ago",
          "",
          "Resume one with: yok-dev resume --run-id ID  (or: yok-dev resume NAME)",
        ],
      ],
      [
        "retry",
        [
          "No run given. Recent runs you can retry:",
          "",
          "  ID          NAME               STATUS     WORKFLOW   STARTED",
          "  r-3f2a91c0  add-rate-limiting  failed     task       2 hours ago",
          "  r-bb4bc8f8  hello              completed  step-demo  1 day ago",
          "",
          "Retry one with: yok-dev retry --run-id ID  (or: yok-dev retry NAME)",
        ],
      ],
    ] as const;
    for (const [action, lines] of cases) {
      expect([action, renderRunChoices(action, runs, LOCAL, NOW)]).toEqual([
        action,
        lines.join("\n"),
      ]);
    }
  });

  test.each([
    ["retry", LOCAL, "no failed runs to retry in this repo"],
    ["resume", LOCAL, "no runs to resume in this repo"],
    ["retry", { remote: true, project: "web" }, "no failed runs to retry in project web"],
    ["retry", { remote: true, project: undefined }, "no failed runs to retry"],
  ] as const)(
    "SC4: with no run to list, %s with scope %o prints only %p",
    (action, scope, expected) => {
      expect(renderRunChoices(action, [], scope, NOW)).toBe(expected);
    },
  );

  test.each([
    [
      "every project, with --remote",
      { remote: true, project: undefined },
      [
        "  ID          NAME               STATUS     PROJECT  WORKFLOW   STARTED",
        "  r-3f2a91c0  add-rate-limiting  failed     web      task       2 hours ago",
        "  r-bb4bc8f8  hello              completed  api      step-demo  1 day ago",
      ],
      "Resume one with: yok-dev resume --remote --run-id ID  (or: yok-dev resume --remote --project PROJECT NAME)",
    ],
    [
      "project web, with --remote",
      { remote: true, project: "web" },
      [
        "  ID          NAME               STATUS     WORKFLOW   STARTED",
        "  r-3f2a91c0  add-rate-limiting  failed     task       2 hours ago",
        "  r-bb4bc8f8  hello              completed  step-demo  1 day ago",
      ],
      "Resume one with: yok-dev resume --remote --run-id ID  (or: yok-dev resume --remote --project web NAME)",
    ],
    [
      "project web, without --remote",
      { remote: false, project: "web" },
      [
        "  ID          NAME               STATUS     WORKFLOW   STARTED",
        "  r-3f2a91c0  add-rate-limiting  failed     task       2 hours ago",
        "  r-bb4bc8f8  hello              completed  step-demo  1 day ago",
      ],
      "Resume one with: yok-dev resume --run-id ID  (or: yok-dev resume --project web NAME)",
    ],
  ] as const)(
    "SC5: for %s, the header names PROJECT only across every project and the hint names --run-id first with the scope's flags",
    (_label, scope, rows, hint) => {
      const text = renderRunChoices("resume", [ADD_RATE_LIMITING, HELLO], scope, NOW);
      expect(text.split("\n").slice(2)).toEqual([...rows, "", hint]);
    },
  );
});

import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdkInternal from "@yok/sdk/internal";
import { VERSION } from "@yok/sdk/internal";
import { createYokClient, type YokClient } from "@yok/server";
import {
  followUps,
  localTarget,
  printWarnings,
  type RunChoice,
  renderRunChoices,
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

type ListedProject = Readonly<{ name: string; path: string; addedBy?: unknown }>;

// A client whose server holds PROJECTS and answers the two project routes as yok's does: the list,
// and an add that is refused when the name is taken.
const projectsClient = (projects: ListedProject[]): YokClient =>
  createYokClient({
    url: "http://yok.internal",
    send: async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET") return Response.json({ projects });
      const project: ListedProject = await request.json();
      if (projects.some((held) => held.name === project.name)) {
        const message = `a project named ${project.name} already exists`;
        return Response.json({ error: { code: "conflict", message } }, { status: 409 });
      }
      projects.push(project);
      return Response.json({ project }, { status: 201 });
    },
  });

// A git checkout in a folder named NAME.
const checkoutNamed = (name: string): string => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-run-target-"))), name);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  return dir;
};

describe("localTarget", () => {
  const NO_FLAGS = { input: {} };

  test("SC306: in an unregistered checkout it adds the checkout under its folder's name, and a second start adds nothing", async () => {
    const cwd = checkoutNamed("Web_App");
    const projects: ListedProject[] = [];
    const client = projectsClient(projects);

    const first = await localTarget(client, { workflow: "task", opts: NO_FLAGS, cwd });
    const second = await localTarget(client, { workflow: "task", opts: NO_FLAGS, cwd });

    const target = { ok: true, value: { project: "web-app", workflow: "task" } } as const;
    expect([first, second]).toEqual([target, target]);
    expect(projects).toEqual([{ name: "web-app", path: cwd, addedBy: { channel: "cli" } }]);
  });

  test("SC307: a folder name another checkout already holds is refused with the way out, and nothing is added", async () => {
    const held = { name: "repo", path: "/srv/other/repo" };
    const projects: ListedProject[] = [held];

    const target = await localTarget(projectsClient(projects), {
      workflow: "task",
      opts: NO_FLAGS,
      cwd: checkoutNamed("repo"),
    });

    expect(target).toEqual({
      ok: false,
      error:
        "conflict: a project named repo already exists; add this checkout under another name with yok project add NAME, then pass --project NAME",
    });
    expect(projects).toEqual([held]);
  });

  test("a workflow file and --config FILE are resolved against the folder the command ran in, not the checkout's root", async () => {
    const root = checkoutNamed("app");
    const cwd = join(root, "configs");
    mkdirSync(cwd);

    const target = await localTarget(projectsClient([]), {
      workflow: "../ok.yaml",
      opts: { ...NO_FLAGS, config: "custom.json" },
      cwd,
    });

    expect(target).toEqual({
      ok: true,
      value: { project: "app", workflow: join(root, "ok.yaml"), config: join(cwd, "custom.json") },
    });
  });

  test("SC106: a checkout whose .yok/types is from yok 0.0.0-0 is left with the CLI's types", async () => {
    const cwd = checkoutNamed("app");
    const types = join(cwd, ".yok", "types");
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, "VERSION"), "0.0.0-0\n");

    await localTarget(projectsClient([]), { workflow: "task", opts: NO_FLAGS, cwd });

    expect(readFileSync(join(types, "VERSION"), "utf8").trim()).toBe(VERSION);
    expect(existsSync(join(types, "index.d.ts"))).toBe(true);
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

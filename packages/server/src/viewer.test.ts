import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@yok/core";
import type {
  ArtifactRow,
  Blocker,
  EmitInput,
  Event,
  IStorage,
  ITerminalHost,
  NodeRun,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { execWithTimeout, noopLogger, StateSchema } from "@yok/sdk";
import {
  appendRunEvent,
  memorySessionStore,
  memoryStorage,
  type SessionDetail,
  VERSION,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import type { Vars } from "./api.ts";
import { stopDeliveries } from "./delivery.ts";
import {
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  git,
  type HeadlessCall,
  type LiveEvent,
  liveReader,
  RULE,
  seedPullRequestRun,
  seedRun,
  seedState,
  seedUser,
  wakingSleeps,
} from "./fake-host.ts";
import type { Caller } from "./identity.ts";
import type { LoopSleep } from "./live-stream.ts";
import { readNowLine } from "./now-line.ts";
import { folderSlug } from "./protocol.ts";
import {
  editorCommand,
  listArtifacts,
  renderSessionText,
  resolveArtifactPath,
  viewerRoutes,
} from "./viewer.ts";

const tempDir = (prefix: string): string =>
  realpathSync(mkdtempSync(join(tmpdir(), `yok-${prefix}-`)));
// The yok home a test's question call writes its shim into.
const QUESTION_HOME = tempDir("question-home");

const put = (root: string, rel: string, content: string | Uint8Array): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
};

// Each folder is its own project, since a run's cwd is its project's folder.
const runRecord = (id: string, cwd: string, name: string | null): WorkflowRun => ({
  id,
  project: folderSlug(cwd),
  workflow: "w",
  workflowPath: "/w.yaml",
  inputs: {},
  cwd,
  sessions: [{ agent: "claude", sessionId: "s1" }],
  name,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

// Stores STATE as run ID's own, as an engine write would leave it; the run is stored afresh.
// FILES are listed as handed over.
const putState = async (
  storage: IStorage,
  id: string,
  state: unknown,
  files: readonly string[] = [],
): Promise<void> => {
  const run = await storage.runs.findRun(id);
  if (run === undefined) throw new Error(`no run ${id}`);
  await storage.runs.removeRun(id);
  await seedRun(storage, run, StateSchema.parse(state), files);
};

const stateWith = (nodeRuns: unknown): State => ({ nodeRuns, blockers: [] }) as unknown as State;

// STATE blocked on step run n1 waiting for each FILE's approval.
const awaitingApprovalOf = (state: State, ...files: readonly string[]): State => ({
  ...state,
  status: "blocked",
  blockers: files.map((file) => ({
    reason: "approval",
    node: "design",
    since: "2026-01-01T00:00:00.000Z",
    details: { nodeRunId: "n1", file },
  })),
});

const nodeRun = (artifacts: readonly string[], nodes?: Record<string, unknown>) => ({
  nodeRunId: "n",
  nodeType: "exec",
  status: "completed",
  startedAt: null,
  completedAt: null,
  artifacts: artifacts.map((path) => ({ name: path, path })),
  ...(nodes === undefined ? {} : { nodes }),
});

const BUNDLES = [
  "anchor.js",
  "comment-card.js",
  "diagrams.js",
  "highlight-worker.js",
  "host-markdown.js",
  "live.js",
  "pr-page.js",
  "question-form.js",
];

describe("the pages' bundles", () => {
  test("SC9702 (SC9105): the build writes anchor.js, comment-card.js, diagrams.js, highlight-worker.js, host-markdown.js, live.js, pr-page.js and question-form.js, pr-page.js loads the card from /assets/comment-card.js and the Markdown code from /assets/host-markdown.js, and the card loads the diagrams from /assets/diagrams.js, at paths git ignores", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..");
    const out = tempDir("bundle");
    const built = spawnSync("bun", ["scripts/build-bundles.ts", out], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect([built.status, built.stderr]).toEqual([0, ""]);
    expect(readdirSync(out).toSorted()).toEqual(BUNDLES);
    expect(statSync(join(out, "comment-card.js")).size).toBeLessThan(60 * 1024);
    expect(statSync(join(out, "highlight-worker.js")).size).toBeLessThan(512 * 1024);
    expect(statSync(join(out, "pr-page.js")).size).toBeLessThan(2.5 * 1024 * 1024);
    expect(readFileSync(join(out, "comment-card.js"), "utf8")).toContain("/assets/diagrams.js");
    const prPage = readFileSync(join(out, "pr-page.js"), "utf8");
    expect(prPage).toContain("/assets/comment-card.js");
    expect(prPage).toContain("/assets/host-markdown.js");
    expect(prPage).not.toContain("Write a reply on GitHub");
    expect(readdirSync(join(import.meta.dir, "generated")).toSorted()).toEqual(BUNDLES);
    for (const file of BUNDLES) {
      const ignored = spawnSync(
        "git",
        ["check-ignore", "-q", `packages/server/src/generated/${file}`],
        { cwd: repoRoot },
      );
      expect([file, ignored.status]).toEqual([file, 0]);
    }
  }, 60_000);
});

// A row of the artifacts table; TYPE null is one a comment made.
const rowOf = (
  path: string,
  type: string | null,
  extra: Partial<ArtifactRow> = {},
): ArtifactRow => ({
  id: `a-${path}`,
  runId: "r-1",
  nodeRunId: null,
  type,
  name: null,
  title: null,
  path,
  url: null,
  metadata: null,
  internal: false,
  status: type === null ? null : "final",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

describe("listArtifacts", () => {
  // The stored events of agent steps that started in this order, each [node run, node, stage].
  const startInOrder = (
    ...steps: readonly (readonly [nodeRunId: string, nodeId: string, stage?: string])[]
  ): readonly Event[] =>
    steps.map(([nodeRunId, nodeId, stage], index) => ({
      schemaVersion: 1,
      seq: index + 1,
      id: `start-${nodeRunId}`,
      runId: "r-1",
      ts: `2026-01-01T0${index + 1}:00:00.000Z`,
      type: "workflow.node.started",
      source: "orchestrate",
      nodeId,
      nodeRunId,
      payload: { nodeType: "agent", ...(stage === undefined ? {} : { stage }) },
    }));

  test("only files a step handed over, or a group names, are listed: not a loose one, a commented one, a deleted one or a link out of artifacts/", async () => {
    const runDir = tempDir("list");
    for (const file of ["design.md", "loose.md", "noted.md"]) put(runDir, `artifacts/${file}`, "#");
    writeFileSync(join(runDir, "secret.txt"), "outside");
    symlinkSync(join(runDir, "secret.txt"), join(runDir, "artifacts", "leak.txt"));
    const rows = [
      rowOf("artifacts/design.md", "design"),
      rowOf("artifacts/noted.md", null),
      rowOf("artifacts/gone.md", "plan"),
      rowOf("artifacts/leak.txt", "log"),
    ];
    const files = await listArtifacts({ runDir, state: null, rows, events: [] });
    expect(files.map((f) => [f.path, f.kind, f.stage])).toEqual([
      ["artifacts/design.md", "design", null],
    ]);
  });

  test("a group's files stand in number order with its name, stage and mark, and one handed over by itself keeps its own", async () => {
    const runDir = tempDir("list-groups");
    for (const n of [10, 2, 1]) put(runDir, `artifacts/phases/phase-${n}.md`, "#");
    put(runDir, "artifacts/phases/deep/x.md", "#");
    put(runDir, "artifacts/qa/report.html", "r");
    put(runDir, "artifacts/qa/a.mp4", "v");
    const events = startInOrder(["n-1", "plan", "planning"], ["n-2", "qa"]);
    const group = (path: string, title: string, nodeRunId: string) =>
      rowOf(path, "files", { title, nodeRunId, internal: true });
    const rows = [
      group("artifacts/qa/*", "Everything", "n-2"),
      rowOf("artifacts/qa/report.html", "proof-report", { nodeRunId: "n-2" }),
      group("artifacts/phases/*", "Phases", "n-1"),
    ];
    const files = await listArtifacts({ runDir, state: null, rows, events });
    expect(
      files.map((f) => [f.path, f.stage, f.group === null ? null : f.title, f.internal]),
    ).toEqual([
      ["artifacts/phases/phase-1.md", "planning", "Phases", true],
      ["artifacts/phases/phase-2.md", "planning", "Phases", true],
      ["artifacts/phases/phase-10.md", "planning", "Phases", true],
      ["artifacts/qa/report.html", "qa", null, false],
      ["artifacts/qa/a.mp4", "qa", "Everything", true],
    ]);
  });

  test("a file, or a group's, of a loop's earlier pass keeps its stage while the later pass has not started that stage, and the newest row of a path wins", async () => {
    const runDir = tempDir("list-loop");
    for (const file of ["fix-1.json", "review.md", "notes/a.md", "logs/a.txt"])
      put(runDir, `artifacts/${file}`, "x");
    // the loop's second pass has cleared the first one's steps from the state
    const review: NodeRun = {
      nodeRunId: "n-3",
      nodeType: "agent",
      status: "completed",
      startedAt: "2026-01-01T03:00:00.000Z",
      completedAt: null,
      artifacts: [],
    };
    const files = await listArtifacts({
      runDir,
      state: seedState(runDir, { review }),
      rows: [
        rowOf("artifacts/review.md", "review", { nodeRunId: "n-1", internal: true }),
        rowOf("artifacts/notes/*", "files", { title: "Notes", nodeRunId: "n-1" }),
        rowOf("artifacts/fix-1.json", "fix-result", { nodeRunId: "n-2" }),
        rowOf("artifacts/logs/*", "files", { title: "Logs", nodeRunId: "n-2" }),
        rowOf("artifacts/review.md", "review", { nodeRunId: "n-3" }),
      ],
      events: startInOrder(["n-1", "review"], ["n-2", "fix"], ["n-3", "review"]),
    });
    expect(files.map((f) => [f.path, f.stage, f.internal])).toEqual([
      ["artifacts/review.md", "review", false],
      ["artifacts/notes/a.md", "review", false],
      ["artifacts/fix-1.json", "fix", false],
      ["artifacts/logs/a.txt", "fix", false],
    ]);
  });

  test("a file written before its step registered it is listed as a draft", async () => {
    const runDir = tempDir("list-registered-late");
    put(runDir, "artifacts/review.md", "x");
    const writtenAt = new Date("2026-01-01T01:00:00.000Z");
    utimesSync(join(runDir, "artifacts/review.md"), writtenAt, writtenAt);
    const createdAt = "2026-01-01T02:00:00.000Z";
    const rows = [rowOf("artifacts/review.md", "review", { status: "draft", createdAt })];
    const files = await listArtifacts({ runDir, state: null, rows, events: [] });
    expect(files.map((f) => [f.path, f.status])).toEqual([["artifacts/review.md", "draft"]]);
  });

  test("SC314: a file that waits for approval is listed as main under the step that asks, before that step hands it over and when it is internal", async () => {
    const runDir = tempDir("list-awaited");
    for (const file of ["design", "notes", "plan"]) put(runDir, `artifacts/${file}.md`, "# x");
    const waiting = awaitingApprovalOf(
      seedState(runDir, {}),
      "artifacts/design.md",
      "artifacts/plan.md",
    );
    const rows = [
      rowOf("artifacts/plan.md", "plan", { nodeRunId: "n1", internal: true }),
      rowOf("artifacts/notes.md", "notes", { nodeRunId: "n1", internal: true }),
    ];
    const events = startInOrder(["n1", "design"]);
    const files = await listArtifacts({ runDir, state: waiting, rows, events });
    expect(
      files.map((f) => [f.path, f.awaitingApproval, f.internal, f.status, f.stage]).toSorted(),
    ).toEqual([
      ["artifacts/design.md", true, false, "draft", "design"],
      ["artifacts/notes.md", false, true, "final", "design"],
      ["artifacts/plan.md", true, false, "final", "design"],
    ]);
  });

  test("a file a step registered is listed as a draft with its title and stage once it is on disk, in its usual place, and so are the files of its groups, with the group's type and title", async () => {
    const runDir = tempDir("list-drafts");
    for (const file of ["design.md", "log.txt", "shots/a.png", "clips/a.mp4", "plan.md"])
      put(runDir, `artifacts/${file}`, "x");
    const events = startInOrder(["n-1", "design"], ["n-2", "planning"]);
    const draft = (path: string, type: string, extra: Partial<ArtifactRow> = {}) =>
      rowOf(path, type, { nodeRunId: "n-2", status: "draft", ...extra });
    const rows = [
      rowOf("artifacts/design.md", "design", { nodeRunId: "n-1" }),
      draft("artifacts/plan.md", "plan", { title: "The plan" }),
      draft("artifacts/plan.html", "plan-page"),
      draft("artifacts/log.txt", "log", { internal: true }),
      draft("artifacts/shots/*", "qa-shots", { title: "Shots" }),
      draft("artifacts/clips/*", "qa-clips"),
    ];
    const files = await listArtifacts({ runDir, state: null, rows, events });
    expect(
      files.map((f) => [f.path, f.kind, f.title, f.group, f.stage, f.internal, f.status]),
    ).toEqual([
      ["artifacts/design.md", "design", null, null, "design", false, "final"],
      ["artifacts/plan.md", "plan", "The plan", null, "planning", false, "draft"],
      ["artifacts/log.txt", "log", null, null, "planning", true, "draft"],
      [
        "artifacts/shots/a.png",
        "qa-shots",
        "Shots",
        "artifacts/shots/*",
        "planning",
        false,
        "draft",
      ],
      ["artifacts/clips/a.mp4", "qa-clips", null, "artifacts/clips/*", "planning", false, "draft"],
    ]);
  });

  test("a loop's second pass shows a file as a draft once it writes it, and until then as the first pass left it", async () => {
    const runDir = tempDir("list-loop-draft");
    const writtenAt = (path: string, hour: number) => {
      put(runDir, `artifacts/${path}`, "x");
      const at = new Date(`2026-01-01T0${hour}:30:00.000Z`);
      utimesSync(join(runDir, "artifacts", path), at, at);
    };
    writtenAt("review.md", 1);
    writtenAt("shots/a.png", 1);
    writtenAt("shots/b.png", 2);
    const events = startInOrder(["n-1", "review"], ["n-2", "review"]);
    const ofPass = (pass: number, status: "draft" | "final") =>
      [
        ["artifacts/review.md", "review"],
        ["artifacts/shots/*", "files"],
      ].map(([path = "", type = ""]) =>
        rowOf(path, type, {
          nodeRunId: `n-${pass}`,
          title: "Shots",
          status,
          createdAt: `2026-01-01T0${pass}:00:00.000Z`,
        }),
      );
    const rows = [...ofPass(1, "final"), ...ofPass(2, "draft")];
    const list = async () =>
      (await listArtifacts({ runDir, state: null, rows, events })).map((f) => [
        f.path,
        f.stage,
        f.group,
        f.status,
      ]);
    const shots = [
      ["artifacts/shots/a.png", "review", "artifacts/shots/*", "final"],
      ["artifacts/shots/b.png", "review", "artifacts/shots/*", "draft"],
    ];
    expect(await list()).toEqual([["artifacts/review.md", "review", null, "final"], ...shots]);

    writtenAt("review.md", 2);
    expect(await list()).toEqual([["artifacts/review.md", "review", null, "draft"], ...shots]);
  });
});

describe("resolveArtifactPath", () => {
  test("SC4: a path that leaves the artifacts folder is refused", () => {
    const runDir = "/runs/x/.yok/n";
    expect(resolveArtifactPath(runDir, "artifacts/../state.json")).toBeNull();
    expect(resolveArtifactPath(runDir, "../../etc/passwd")).toBeNull();
    expect(resolveArtifactPath(runDir, "/etc/passwd")).toBeNull();
    expect(resolveArtifactPath(runDir, "artifacts/a.md")).toBe(`${runDir}/artifacts/a.md`);
  });

  test("a symlink under artifacts/ that points outside the run is refused", () => {
    const runDir = tempDir("viewer-link");
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    writeFileSync(join(runDir, "secret.txt"), "outside");
    symlinkSync(join(runDir, "secret.txt"), join(runDir, "artifacts", "leak.txt"));
    writeFileSync(join(runDir, "artifacts", "ok.md"), "inside");
    expect(resolveArtifactPath(runDir, "artifacts/leak.txt")).toBeNull();
    expect(resolveArtifactPath(runDir, "artifacts/ok.md")).toBe(join(runDir, "artifacts", "ok.md"));
  });
});

// With a screen, the named run gets a live session showing it, so posted comments are really typed.
// delivery.ts remembers each run's last delivery by id, so a test that reads it passes its own id.
// headless: what the agent's headless call answers a finished run's questions with.
const SHORT_POLL_MS = 100;

// A null pollMs leaves the streams on the poll a server has of its own.
const setup = async (
  screen?: string,
  alive = true,
  namedId = "r-named",
  headless?: HeadlessCall,
  pollMs: number | null = SHORT_POLL_MS,
  makeLoopSleep?: () => LoopSleep,
) => {
  const cwd = tempDir("viewer-cwd");
  const storage = memoryStorage();
  const named = runRecord(namedId, cwd, "demo");
  await seedRun(storage, screen === undefined ? named : { ...named, terminal: "s1" });
  await seedRun(storage, runRecord("r-starting", cwd, null));
  await seedRun(storage, runRecord("r-empty", cwd, "bare"));
  const { host, calls, typed } = fakeHost(screen ?? "", alive);
  const now = () => new Date("2026-01-01T00:00:00.000Z");
  const opened: { file: string; line: number | null }[] = [];
  const sessions = memorySessionStore();
  const app = viewerRoutes({
    gitExec: execWithTimeout(60_000),
    log: noopLogger,
    providerFor: () => claudeOver(host, headless),
    host,
    home: QUESTION_HOME,
    gated: false,
    now,
    storage,
    sessions,
    stopping: new AbortController().signal,
    openInEditor: (target) => {
      opened.push(target);
      return { ok: true, value: null };
    },
    ...(pollMs === null ? {} : { pollMs }),
    ...(makeLoopSleep === undefined ? {} : { makeLoopSleep }),
  });
  const get = (path: string, headers: Record<string, string> = { host: "localhost:4000" }) =>
    app.request(path, { headers });
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { host: "localhost:4000", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    namedId,
    cwd,
    storage,
    sessions,
    app,
    get,
    live: (path: string) => liveReader(app, path),
    post,
    calls,
    typed,
    opened,
    runDir: join(cwd, ".yok", "demo"),
    // the named run's step handed these over, under artifacts/
    handOver: (...files: readonly string[]) =>
      putState(
        storage,
        namedId,
        stateJson(namedId, cwd, "running"),
        files.map((file) => `artifacts/${file}`),
      ),
  };
};

const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 50 && !(await check()); i++) await Bun.sleep(50);
};

const statusesOf = async (storage: IStorage, runId = "r-named"): Promise<readonly string[]> =>
  (await storage.comments.list(runId)).map((c) => c.status);

describe("viewer routes", () => {
  test("the menu shows the running version beside the yok name", async () => {
    const { get } = await setup();
    const page = await (await get("/runs")).text();
    expect(page).toContain(`<span class="version">v${VERSION}</span>`);
  });

  test("SC10: the file list flags design.md while its running node waits on it, and stops once the node completes", async () => {
    const { get, runDir, storage } = await setup();
    put(runDir, "artifacts/design.md", "# d");
    const design = (status: NodeRun["status"]): NodeRun => ({
      nodeRunId: "n1",
      nodeType: "agent",
      status,
      startedAt: null,
      completedAt: null,
      artifacts: [],
    });
    const flags = async () => {
      const body = (await (await get("/runs/r-named/files")).json()) as {
        files: { path: string; awaitingApproval: boolean }[];
      };
      return body.files.map((f) => [f.path, f.awaitingApproval]);
    };

    await putState(
      storage,
      "r-named",
      awaitingApprovalOf(seedState(runDir, { design: design("running") }), "artifacts/design.md"),
    );
    expect(await flags()).toEqual([["artifacts/design.md", true]]);

    await putState(storage, "r-named", seedState(runDir, { design: design("completed") }), [
      "artifacts/design.md",
    ]);
    expect(await flags()).toEqual([["artifacts/design.md", false]]);
  });

  test("SC7: an unnamed run is starting, a named one without artifacts is empty, an unknown one is 404", async () => {
    const { get } = await setup();
    expect(((await (await get("/runs/r-starting/files")).json()) as { state: string }).state).toBe(
      "starting",
    );
    const empty = (await (await get("/runs/r-empty/files")).json()) as {
      state: string;
      files: unknown[];
    };
    expect(empty).toMatchObject({ state: "ready", files: [] });
    expect((await get("/runs/r-missing/files")).status).toBe(404);
  });

  test("SC9: each file type comes back in the form the page shows", async () => {
    const { get, runDir, handOver } = await setup();
    await handOver("a.md", "b.json", "c.html", "d.png", "e.bin");
    put(runDir, "artifacts/a.md", "# Hi\n");
    put(runDir, "artifacts/b.json", '{"a":1}');
    put(runDir, "artifacts/c.html", "<p>x</p>");
    put(runDir, "artifacts/d.png", new Uint8Array([137, 80]));
    put(runDir, "artifacts/e.bin", new Uint8Array([0]));
    const read = async (name: string) =>
      (await (await get(`/runs/r-named/file?path=artifacts/${name}`)).json()) as Record<
        string,
        string
      >;

    expect((await read("a.md")).html).toContain("<h1");
    expect((await read("b.json")).text).toBe('{"a":1}');
    const c = await read("c.html");
    const d = await read("d.png");
    const e = await read("e.bin");
    expect(c.raw).toStartWith("/runs/r-named/raw/artifacts/c.html?v=");
    expect((await get(c.raw as string)).headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect((await get(d.raw as string)).headers.get("content-type")).toBe("image/png");
    expect([e.html, e.text, e.raw]).toEqual([undefined, undefined, undefined]);

    // the same address while the file stays as it is, another once it changed
    expect((await read("d.png")).raw).toBe(d.raw as string);
    utimesSync(join(runDir, "artifacts/d.png"), new Date(), new Date(Date.now() + 5000));
    expect((await read("d.png")).raw).not.toBe(d.raw as string);
  });

  test("SC1: mp4 and webm artifacts are typed video and the mp4 streams a 206 byte range as video/mp4", async () => {
    const { app, get, runDir, handOver } = await setup();
    await handOver("d.png", "e.bin", "v.mp4", "w.webm");
    put(runDir, "artifacts/v.mp4", new Uint8Array([0, 0, 0, 24, 102, 116]));
    put(runDir, "artifacts/w.webm", new Uint8Array([26, 69]));
    put(runDir, "artifacts/d.png", new Uint8Array([137, 80]));
    put(runDir, "artifacts/e.bin", new Uint8Array([0]));

    const list = (await (await get("/runs/r-named/files")).json()) as {
      files: { path: string; type: string }[];
    };
    const video = (await (await get("/runs/r-named/file?path=artifacts/v.mp4")).json()) as {
      raw: string;
    };

    expect(list.files.map((f) => [f.path, f.type])).toEqual([
      ["artifacts/d.png", "image"],
      ["artifacts/e.bin", "binary"],
      ["artifacts/v.mp4", "video"],
      ["artifacts/w.webm", "video"],
    ]);
    expect(video.raw).toStartWith("/runs/r-named/raw/artifacts/v.mp4?v=");
    // Byte ranges come from Bun.serve answering a file body, which app.request skips.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    const range = await fetch(`http://localhost:${server.port}${video.raw}`, {
      headers: { range: "bytes=0-1" },
    }).finally(() => server.stop(true));
    expect(range.status).toBe(206);
    expect(range.headers.get("content-type")).toBe("video/mp4");
    expect((await range.arrayBuffer()).byteLength).toBe(2);
  });

  test("an image in design.md loads from the run's artifacts, so the design frame and the existing screen show side by side", async () => {
    const { get, runDir, handOver } = await setup();
    await handOver("design.md");
    put(
      runDir,
      "artifacts/design.md",
      "| Design | Existing |\n|---|---|\n| ![](design/a.png) | ![](design/reuse/b.png) |\n",
    );
    put(runDir, "artifacts/design/a.png", new Uint8Array([137, 80]));
    put(runDir, "artifacts/design/reuse/b.png", new Uint8Array([137, 80]));

    const file = (await (await get("/runs/r-named/file?path=artifacts/design.md")).json()) as {
      html: string;
    };
    const srcs = [...file.html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(srcs).toEqual([
      "/runs/r-named/raw/artifacts/design/a.png",
      "/runs/r-named/raw/artifacts/design/reuse/b.png",
    ]);
    for (const src of srcs) {
      expect((await get(src)).headers.get("content-type")).toBe("image/png");
    }
  });

  test("SC709: the run page carries core's document styles in place of their slot, and a markdown diff still comes back placed in the repo", async () => {
    const { get, cwd, runDir, handOver } = await setup();
    await handOver("p.md");
    put(cwd, "src/a.ts", "const a = 1;\nconst b = 2;\n");
    put(runDir, "artifacts/p.md", "`src/a.ts`\n\n```diff\n+const b = 2;\n```\n");

    const page = await (await get("/runs/r-named")).text();
    expect(page).toContain(".diff-line.hljs-addition");
    expect(page).toContain("--syn-keyword");
    expect(page).not.toContain("{{DOC_STYLES}}");
    const file = (await (await get("/runs/r-named/file?path=artifacts/p.md")).json()) as {
      html: string;
    };
    expect(file.html).toContain('data-from="2"');
  });

  test("a range of a repo file comes back as colored lines, an artifact's diffs are placed in the repo, and a path outside the repo is 404", async () => {
    const { get, cwd, runDir, handOver } = await setup();
    await handOver("p.md");
    put(cwd, "src/a.ts", "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    put(runDir, "artifacts/p.md", "`src/a.ts`\n\n```diff\n+const b = 2;\n```\n");

    const source = await (await get("/runs/r-named/source?path=src/a.ts&from=2&to=9")).json();
    expect(source).toEqual({
      from: 2,
      to: 3,
      total: 3,
      lines: [
        '<span class="hljs-keyword">const</span> b = <span class="hljs-number">2</span>;',
        '<span class="hljs-keyword">const</span> c = <span class="hljs-number">3</span>;',
      ],
    });
    const page = (await (await get("/runs/r-named/file?path=artifacts/p.md")).json()) as {
      html: string;
    };
    expect(page.html).toContain('<span class="hunk" data-from="2" data-to="2">');
    for (const path of ["../outside.ts", "/etc/hosts", "src/missing.ts"]) {
      expect(
        (await get(`/runs/r-named/source?path=${encodeURIComponent(path)}&from=1&to=2`)).status,
      ).toBe(404);
    }
  });

  test("the source route refuses a secret file and a link to one, and still returns an ordinary file's lines", async () => {
    const { get, cwd } = await setup();
    put(cwd, "src/a.ts", "const a = 1;\n");
    put(cwd, ".env", "TOKEN=hunter2\n");
    symlinkSync(join(cwd, ".env"), join(cwd, "src/env.ts"));
    const source = (path: string) =>
      get(`/runs/r-named/source?path=${encodeURIComponent(path)}&from=1&to=2`);

    for (const path of [".env", "src/env.ts"]) {
      const reply = await source(path);
      expect(reply.status).toBe(404);
      expect(await reply.text()).not.toContain("hunter2");
    }
    expect(((await (await source("src/a.ts")).json()) as { lines: string[] }).lines).toHaveLength(
      1,
    );
  });

  test("opening a repo file or an artifact hands the editor its full path and line, and a path outside the run is refused", async () => {
    const { post, cwd, runDir, opened } = await setup();
    put(cwd, "src/a.ts", "x");
    put(runDir, "artifacts/plan.md", "# p");

    const statuses = [
      (await post("/runs/r-named/open", { path: "src/a.ts", line: 4 })).status,
      (await post("/runs/r-named/open", { path: "artifacts/plan.md" })).status,
      (await post("/runs/r-named/open", { path: "../outside.ts" })).status,
      (await post("/runs/r-named/open", { path: "src/missing.ts" })).status,
      (await post("/runs/r-named/open", { path: 5 })).status,
    ];
    expect(statuses).toEqual([200, 200, 404, 404, 400]);
    expect(opened).toEqual([
      { file: join(cwd, "src/a.ts"), line: 4 },
      { file: join(runDir, "artifacts/plan.md"), line: null },
    ]);
  });

  test("a path outside artifacts, or a missing file, is 404", async () => {
    const { get, runDir } = await setup();
    put(runDir, "state.json", "{}");
    expect((await get("/runs/r-named/file?path=state.json")).status).toBe(404);
    expect((await get("/runs/r-named/file?path=artifacts/../state.json")).status).toBe(404);
    expect((await get("/runs/r-named/file?path=artifacts/none.md")).status).toBe(404);
    expect((await get("/runs/r-named/raw/artifacts/none.html")).status).toBe(404);
  });
});

afterEach(stopDeliveries);

const anchor = { quote: "one file", before: "a", after: "b", lines: [14, 16], heading: "Approach" };
const draft = {
  place: { artifact: "artifacts/design.md" },
  audience: "agent",
  kind: "comment",
  text: "Why one file?",
  anchor,
};
const SESSIONS = [{ agent: "claude", sessionId: "s1" }];

const eventsOf = async (storage: IStorage, runId: string, type: string) =>
  (await storage.runs.readEvents(runId)).filter((event) => event.type === type);

describe("comment routes", () => {
  test("SC316 (SC25): a posted batch is saved, logged with its places and the run's workflow sessions, never a chat, typed into the session with no comments.json written, and bad bodies are refused", async () => {
    const { post, runDir, calls, storage } = await setup(EMPTY_BOX);
    await storage.runs.linkSession("r-named", { agent: "claude", sessionId: "q1", mode: "chat" });
    const res = await post("/runs/r-named/comments", {
      comments: [
        draft,
        {
          place: { artifact: "artifacts/a.md" },
          audience: "agent",
          kind: "global",
          text: "Ship it",
        },
      ],
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { comments: { id: string }[] };
    expect(body.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
    const added = await eventsOf(storage, "r-named", "artifact.comment.added");
    expect(added).toHaveLength(1);
    expect(added[0]?.payload).toEqual({
      comments: [
        {
          id: "c1",
          kind: "comment",
          text: "Why one file?",
          anchor,
          platform: "yok",
          audience: "agent",
          file: "artifacts/design.md",
          sessions: SESSIONS,
        },
        {
          id: "c2",
          kind: "global",
          text: "Ship it",
          platform: "yok",
          audience: "agent",
          file: "artifacts/a.md",
          sessions: SESSIONS,
        },
      ],
    });
    await until(async () => (await statusesOf(storage)).every((s) => s === "delivered"));
    expect(await statusesOf(storage)).toEqual(["delivered", "delivered"]);
    await until(
      async () => (await eventsOf(storage, "r-named", "artifact.comment.delivered")).length > 0,
    );
    expect(
      (await eventsOf(storage, "r-named", "artifact.comment.delivered")).map((e) => e.payload),
    ).toEqual([{ ids: ["c1", "c2"], sessions: SESSIONS }]);
    expect(calls.filter((c) => c.startsWith("text:"))).toHaveLength(1);
    expect(calls[0]).toContain("2 new comments");
    expect(existsSync(join(runDir, "comments.json"))).toBe(false);
    const bad = [
      await post("/runs/r-named/comments", { comments: [{ ...draft, kind: "shout" }] }),
      await post("/runs/r-missing/comments", { comments: [draft] }),
      await post("/runs/r-starting/comments", { comments: [draft] }),
      await post("/runs/r-named/comments", {
        comments: [{ ...draft, place: { artifact: "../state.json" } }],
      }),
    ];
    expect(bad.map((r) => r.status)).toEqual([400, 404, 409, 400]);
  });

  test("SC317: an approve on a file no running node waits on is refused with 409 and nothing is stored, and one on the waiting design.md is accepted", async () => {
    const { post, runDir, storage } = await setup();
    put(runDir, "artifacts/design.md", "# d");
    put(runDir, "artifacts/notes.md", "# n");
    const design: NodeRun = {
      nodeRunId: "n1",
      nodeType: "agent",
      status: "running",
      startedAt: null,
      completedAt: null,
      artifacts: [],
    };
    await putState(
      storage,
      "r-named",
      awaitingApprovalOf(seedState(runDir, { design }), "artifacts/design.md"),
    );
    const approve = (file: string) =>
      post("/runs/r-named/comments", {
        comments: [
          { place: { artifact: file }, audience: "agent", kind: "approve", text: "Approved" },
        ],
      });

    const refused = await approve("artifacts/notes.md");
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("artifacts/notes.md");
    expect(await statusesOf(storage)).toEqual([]);

    expect((await approve("artifacts/design.md")).status).toBe(201);
  });

  const seedWaitingDesign = async () => {
    const ctx = await setup();
    put(ctx.runDir, "artifacts/design.md", "# d");
    const design: NodeRun = {
      nodeRunId: "n1",
      nodeType: "agent",
      status: "running",
      startedAt: null,
      completedAt: null,
      artifacts: [],
    };
    await putState(
      ctx.storage,
      "r-named",
      awaitingApprovalOf(seedState(ctx.runDir, { design }), "artifacts/design.md"),
    );
    return ctx;
  };
  const approveDraft = {
    place: { artifact: "artifacts/design.md" },
    audience: "agent",
    kind: "approve",
    text: "Approved",
  };

  test("SC318 (SC10): two approvals of the waiting design.md posted at once - one is accepted with 201, the other refused with 409, and only one approval is stored and logged", async () => {
    const { post, storage } = await seedWaitingDesign();

    const replies = await Promise.all([
      post("/runs/r-named/comments", { comments: [approveDraft] }),
      post("/runs/r-named/comments", { comments: [approveDraft] }),
    ]);

    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await statusesOf(storage)).toHaveLength(1);
    const added = await eventsOf(storage, "r-named", "artifact.comment.added");
    expect(added).toHaveLength(1);
    expect(added[0]?.payload).toMatchObject({ comments: [{ kind: "approve" }] });
  });

  test("SC317 (SC10): one batch holding two approvals of the same design.md is refused with 409 and nothing is stored", async () => {
    const { post, storage } = await seedWaitingDesign();

    const res = await post("/runs/r-named/comments", { comments: [approveDraft, approveDraft] });

    expect(res.status).toBe(409);
    expect(await statusesOf(storage)).toEqual([]);
    expect(await storage.runs.readEvents("r-named")).toEqual([]);
  });

  test("SC319 (SC31): a comment typed to the agent gets its reply, and a user follow-up sends the thread again and is logged", async () => {
    const { post, get, calls, storage } = await setup(EMPTY_BOX);
    await post("/runs/r-named/comments", { comments: [draft] });
    await until(async () => (await statusesOf(storage))[0] === "delivered");
    await storage.comments.reply("r-named", "c1", { status: "answered", text: "Because." });

    const res = await post("/runs/r-named/comments/c1/reply", { text: "Can we bundle it later?" });

    expect(res.status).toBe(200);
    const typedFollowUp = () =>
      calls.some((c) => c.includes("c1 · reply on its thread: Can we bundle it later?"));
    await until(async () => typedFollowUp() && (await statusesOf(storage))[0] === "delivered");
    expect(typedFollowUp()).toBe(true);
    expect(await statusesOf(storage)).toEqual(["delivered"]);
    const listed = (await (await get("/runs/r-named/comments")).json()) as {
      comments: { status: string; thread: { by: string; text: string }[] }[];
    };
    expect(listed.comments[0]?.thread.at(-1)).toMatchObject({
      by: "user",
      text: "Can we bundle it later?",
    });
    expect(
      (await eventsOf(storage, "r-named", "artifact.comment.replied"))[0]?.payload,
    ).toMatchObject({
      id: "c1",
      by: "user",
      status: "sent",
      text: "Can we bundle it later?",
    });
    expect((await post("/runs/r-named/comments/c1/reply", { text: "" })).status).toBe(400);
    expect((await post("/runs/r-named/comments/c9/reply", { text: "x" })).status).toBe(404);
  });

  test("SC8: the comments reply names the caller and each stored author: a GitHub login, else a name, and nothing for a user gone", async () => {
    const { app, storage } = await setup();
    await storage.users.importUser("u1", {
      name: "Ann",
      email: "",
      github: { id: 1, login: "ann" },
    });
    await storage.users.importUser("u2", { name: "Bo", email: "" });
    const { id: artifactId } = await storage.artifacts.ensureForPath("r-named", "artifacts/d.md");
    const team = { artifactId, audience: "team", kind: "global", text: "Looks right" } as const;
    await storage.comments.add("r-named", [team], { userId: "u1", runState: "running" });
    await storage.comments.addUserReply("r-named", "c1", "Agreed", {
      userId: "u2",
      runState: "running",
    });
    await storage.comments.addUserReply("r-named", "c1", "Me too", {
      userId: "u3",
      runState: "running",
    });
    const asCaller = (caller: Caller | undefined) =>
      new Hono<{ Variables: Vars }>()
        .use(async (c, next) => {
          c.set("caller", caller);
          await next();
        })
        .route("/", app);
    const named = async (caller: Caller | undefined) => {
      const res = await asCaller(caller).request("/runs/r-named/comments", {
        headers: { host: "localhost:4000" },
      });
      const { you, people } = (await res.json()) as { you: unknown; people: unknown };
      return { you, people };
    };
    const u1: Caller = {
      userId: "u1",
      via: "cookie",
      user: { name: "Ann", email: "", accounts: { github: { id: 1, login: "ann" } } },
    };

    const people = { u1: "Ann", u2: "Bo" };
    expect(await named(u1)).toEqual({ you: "u1", people });
    expect(await named(undefined)).toEqual({ you: null, people });
  });
});

describe("answering a question on Overview: the route", () => {
  const questions = [
    { question: "Which database?", options: ["Postgres", "SQLite"] },
    { question: "Anything else?", options: ["No"] },
  ];
  const ANSWERS = ["SQLite", "Keep the old route"];
  const session = { agent: "claude", sessionId: "s1" };

  // A run that waits on call tu1, with a hook of this pid waiting beside it.
  const waitingRun = async ({
    pid = process.pid,
    interaction = true,
  }: Readonly<{ pid?: number; interaction?: boolean }> = {}) => {
    const { app, storage, runDir, cwd } = await setup();
    const policies = { values: { interaction, learning: true, questionTimeout: 0 }, sources: {} };
    await putState(storage, "r-named", { ...seedState(runDir, {}), policies });
    const record = async (type: string, payload: EmitInput["payload"]) => {
      const run = { id: "r-named", cwd, name: "demo" };
      const stored = await appendRunEvent(storage, run, { type, source: "test", payload });
      if (!stored.ok) throw new Error(stored.error);
    };
    const ask = async (toolUseId: string) => {
      await record("agent.question.asked", { ...session, toolUseId, questions });
      await record("agent.question.waiting", { ...session, toolUseId, pid });
    };
    if (!interaction) {
      await record("orchestrate.question.allowed", { nodeRunId: "n1", reason: "askUser: 03" });
    }
    await ask("tu1");
    const send = async (answers: readonly string[], userId?: string) => {
      const caller: Caller | undefined =
        userId === undefined
          ? undefined
          : { userId, via: "cookie", user: { name: "Ann", email: "", accounts: {} } };
      const res = await new Hono<{ Variables: Vars }>()
        .use(async (c, next) => {
          c.set("caller", caller);
          await next();
        })
        .route("/", app)
        .request("/runs/r-named/questions/tu1/answers", {
          method: "POST",
          headers: { host: "localhost:4000", "content-type": "application/json" },
          body: JSON.stringify({ answers }),
        });
      return { status: res.status, text: await res.text() };
    };
    const submitted = async () =>
      (await storage.runs.readEvents("r-named"))
        .filter((event) => event.type === "agent.question.submitted")
        .map((event) => event.payload);
    const blockers = async () => (await storage.runs.readState("r-named"))?.blockers ?? [];
    return { record, ask, send, submitted, blockers };
  };

  const endedPid = async (): Promise<number> => {
    const ended = Bun.spawn(["true"]);
    await ended.exited;
    return ended.pid;
  };
  const stored = (by: object) => ({
    toolUseId: "tu1",
    answers: [
      { question: "Which database?", answer: "SQLite" },
      { question: "Anything else?", answer: "Keep the old route" },
    ],
    ...by,
  });

  test.each([
    ["a signed-in person's answers", true, "u1", { userId: "u1" }],
    ["answers on a server with no sign-in", true, undefined, {}],
    ["answers to a question opened on a run with questions off", false, "u1", { userId: "u1" }],
  ])(
    "SC13: %s are taken and stored beside their questions",
    async (_label, interaction, userId, by) => {
      const run = await waitingRun({ interaction });

      expect((await run.send(ANSWERS, userId)).status).toBe(201);

      expect(await run.submitted()).toEqual([stored(by)]);
    },
  );

  test.each([
    ["too few answers", ["SQLite"]],
    ["a blank answer", ["SQLite", "  "]],
  ])("SC13: a reply with %s gets 400, and nothing is stored", async (_label, answers) => {
    const run = await waitingRun();

    expect((await run.send(answers)).status).toBe(400);

    expect(await run.submitted()).toEqual([]);
  });

  test("SC13: an answer to a closed call is refused with a sentence, and the newer question stays unanswered", async () => {
    const run = await waitingRun();
    const answers = [{ question: "Which database?", answer: "Postgres" }];
    await run.record("agent.question.answered", { ...session, toolUseId: "tu1", answers });
    await run.ask("tu2");
    const before = await run.blockers();

    const late = await run.send(ANSWERS);

    expect(late).toEqual({ status: 409, text: expect.stringMatching(/\.$/) });
    expect(await run.submitted()).toEqual([]);
    expect(await run.blockers()).toEqual(before);
    expect(before).toMatchObject([{ reason: "question", details: { toolUseId: "tu2" } }]);
  });

  test("SC13: an answer whose hook died is refused with a sentence, and nothing is stored", async () => {
    const run = await waitingRun({ pid: await endedPid() });

    expect(await run.send(ANSWERS)).toEqual({ status: 409, text: expect.stringMatching(/\.$/) });

    expect(await run.submitted()).toEqual([]);
  });

  test("SC13: a second answer is refused with a sentence, and the first stays the only one", async () => {
    const run = await waitingRun();
    expect((await run.send(ANSWERS, "u1")).status).toBe(201);

    const second = await run.send(["Postgres", "No"], "u2");

    expect(second).toEqual({ status: 409, text: expect.stringMatching(/\.$/) });
    expect(await run.submitted()).toEqual([stored({ userId: "u1" })]);
  });

  test("SC13: of two people who answer at once, one gets 201, the other 409, and one answer is stored", async () => {
    const run = await waitingRun();

    const replies = await Promise.all([run.send(ANSWERS, "u1"), run.send(ANSWERS, "u2")]);

    expect(replies.map((reply) => reply.status).toSorted()).toEqual([201, 409]);
    const winner = replies[0]?.status === 201 ? "u1" : "u2";
    expect(await run.submitted()).toEqual([stored({ userId: winner })]);
  });
});

describe("run stream", () => {
  // A look is a pass of the stream, which lists the run's sessions once.
  test.each([
    [SHORT_POLL_MS, SHORT_POLL_MS],
    [null, 1000],
  ] as const)(
    "a stream given a poll of %p ms looks at the run again every %p ms",
    async (pollMs, every) => {
      const { live, sessions } = await setup(undefined, true, "r-named", undefined, pollMs);
      const looks: number[] = [];
      const listForRun = sessions.listForRun.bind(sessions);
      const listed = spyOn(sessions, "listForRun").mockImplementation((id) => {
        looks.push(performance.now());
        return listForRun(id);
      });
      const sse = await live("/runs/r-named/stream");
      try {
        await until(async () => looks.length >= 2);
        const [first = 0, second = 0] = looks;
        // a timer may fire a millisecond early; a pass's own reads add at most a few hundred
        expect(second - first).toBeGreaterThanOrEqual(every - 5);
        expect(second - first).toBeLessThan(every + 500);
      } finally {
        listed.mockRestore();
        await sse.close();
      }
    },
  );

  test("SC321 (SC30): the stream sends the run's state at once and again when something changes", async () => {
    const { live, storage, cwd } = await setup();
    await seedRun(storage, runRecord("r-late", cwd, null));
    const sse = await live("/runs/r-late/stream");
    try {
      await sse.waitFor(
        (e) => e.event === "files" && (e.data as { state: string }).state === "starting",
      );
      await sse.waitFor(
        (e) => e.event === "comments" && (e.data as { comments: unknown[] }).comments.length === 0,
      );

      const lateDir = join(cwd, ".yok", "late");
      const late = { ...stateJson("r-late", cwd, "running"), runName: "late", runDir: lateDir };
      expect((await storage.runs.initRun("r-late", "late", late)).ok).toBe(true);
      await sse.waitFor(
        (e) =>
          e.event === "files" &&
          (e.data as { state: string; files: unknown[] }).state === "ready" &&
          (e.data as { files: unknown[] }).files.length === 0,
      );

      put(lateDir, "artifacts/design.md", "# d\n");
      await putState(storage, "r-late", late, ["artifacts/design.md"]);
      await sse.waitFor(
        (e) =>
          e.event === "files" &&
          (e.data as { files: { path: string }[] }).files.some(
            (f) => f.path === "artifacts/design.md",
          ),
      );

      sse.seen.length = 0;
      put(lateDir, "artifacts/design.md", "# d\nmore\n");
      await sse.waitFor(
        (e) => e.event === "file" && (e.data as { path: string }).path === "artifacts/design.md",
      );

      await storage.comments.add(
        "r-late",
        [{ artifactId: null, audience: "agent", kind: "global", text: "hi" }],
        { runState: "running" },
      );
      await storage.comments.reply("r-late", "c1", { status: "answered", text: "Because." });
      await sse.waitFor(
        (e) => e.event === "comments" && JSON.stringify(e.data).includes("Because."),
      );
    } finally {
      await sse.close();
    }
  }, 20000);

  test("while the page is open, a teammate who never commented answers and another merges: the stream sends the answers and both names, and the comments reply has the names too", async () => {
    const { storage, cwd, get, live, handOver } = await setup();
    await handOver();
    const ann = await seedUser(storage, { name: "Ann", github: { id: 1, login: "ann" } });
    const bo = await seedUser(storage, { name: "Bo", github: { id: 2, login: "bo" } });
    const record = async (type: string, payload: EmitInput["payload"]) => {
      const run = { id: "r-named", cwd, name: "demo" };
      const stored = await appendRunEvent(storage, run, { type, source: "test", payload });
      if (!stored.ok) throw new Error(stored.error);
    };
    const sse = await live("/runs/r-named/stream");
    try {
      const first = await sse.waitFor((e) => e.event === "comments");
      expect(first.data).toMatchObject({ people: {} });

      const answers = [{ question: "Ship it?", answer: "Yes" }];
      const session = { agent: "claude", sessionId: "s1", toolUseId: "tu1" };
      await record("agent.question.answered", { ...session, answers, userId: ann });
      await record("forge.pull-request.merge-accepted", {
        repo: "app",
        url: "https://github.com/shop/app/pull/1",
        method: "squash",
        head: "a".repeat(40),
        userId: bo,
      });

      await sse.waitFor((e) => e.event === "answered" && Bun.deepEquals(e.data, { answers }));
      const people = { [ann]: "Ann", [bo]: "Bo" };
      const named = (e: LiveEvent) =>
        Bun.deepEquals((e.data as { people?: unknown }).people, people);
      await sse.waitFor((e) => e.event === "comments" && named(e));
      expect(await (await get("/runs/r-named/comments")).json()).toMatchObject({ people });
    } finally {
      await sse.close();
    }
  });

  test("SC9703: every thread entry is served with its markdown rendered, a person's raw HTML as text, and the stream renders each once per change", async () => {
    const { live, storage, get } = await setup();
    await storage.comments.add(
      "r-named",
      [{ artifactId: null, audience: "agent", kind: "global", text: "hi **there**" }],
      { runState: "running" },
    );
    await storage.comments.reply("r-named", "c1", { status: "answered", text: "**Because.**" });
    const render = spyOn(core, "renderMarkdown");
    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor(
        (e) =>
          e.event === "comments" && JSON.stringify(e.data).includes("<strong>Because.</strong>"),
      );
      await Bun.sleep(5 * SHORT_POLL_MS);
      expect(render).toHaveBeenCalledTimes(2);
    } finally {
      render.mockRestore();
      await sse.close();
    }

    await storage.comments.addUserReply("r-named", "c1", "<script>x</script>", {
      runState: "running",
    });
    const body = (await (await get("/runs/r-named/comments")).json()) as {
      comments: { thread: { html?: string }[] }[];
    };
    const html = body.comments[0]?.thread.map((entry) => entry.html) ?? [];
    expect(html[0]).toContain("<strong>there</strong>");
    expect(html[1]).toContain("<strong>Because.</strong>");
    expect(html[2]).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html[2]).not.toContain("<script>");
  }, 10000);
});

describe("session message html", () => {
  const message = (id: string, value: string): SessionDetail["entries"][number] => ({
    id,
    lineUuid: id,
    subIndex: 0,
    agentId: "main",
    lineNumber: 1,
    timestamp: null,
    msgType: "message",
    subType: null,
    role: "agent",
    responseId: null,
    parentUuid: null,
    model: null,
    content: { type: "text", value },
    details: null,
    sourceSchemaVersion: 1,
  });

  test("what a subagent handed back is rendered like a message, and any other tool call is not", () => {
    const call = (id: string, name: string) => ({
      ...message(id, ""),
      msgType: "toolCall" as const,
      content: null,
      details: { callId: id, name, input: { message: "**Built**" } },
    });
    const html = renderSessionText([call("h", "SubagentHandback"), call("t", "SendMessage")]);
    expect(Object.keys(html)).toEqual(["h"]);
    expect(html.h).toContain("<strong>Built</strong>");
  });

  test("SC4: a message is rendered once while its text stays the same, and again only when its text changes", () => {
    const render = spyOn(core, "renderMarkdown");
    try {
      const cache = new Map();
      const first = renderSessionText([message("a", "**one**"), message("b", "two")], cache);
      expect(render).toHaveBeenCalledTimes(2);
      expect(renderSessionText([message("a", "**one**"), message("b", "two")], cache)).toEqual(
        first,
      );
      expect(render).toHaveBeenCalledTimes(2);

      const changed = renderSessionText([message("a", "**one**"), message("b", "*two*")], cache);
      expect(render).toHaveBeenCalledTimes(3);
      expect(render).toHaveBeenLastCalledWith("*two*");
      expect(changed.a).toBe(first.a);
      expect(changed.b).toContain("<em>two</em>");
    } finally {
      render.mockRestore();
    }
  });

  test.each([
    ["SC5: past its count limit", { count: 2, chars: Number.POSITIVE_INFINITY }],
    ["past its character budget", { count: 100, chars: 2 * core.renderMarkdown("A").length }],
  ])(
    "%s the cache drops the least recently used messages, and one log over the limit still renders whole",
    (_label, limit) => {
      const cache = new Map();
      renderSessionText([message("a", "A"), message("b", "B")], cache, limit);
      renderSessionText([message("a", "A")], cache, limit);
      renderSessionText([message("c", "C")], cache, limit);
      expect([...cache.keys()].sort()).toEqual(["a", "c"]);

      const whole = renderSessionText(
        [message("x", "X"), message("y", "Y"), message("z", "Z")],
        new Map(),
        limit,
      );
      expect(Object.keys(whole)).toEqual(["x", "y", "z"]);
    },
  );

  test("SC6: the html route renders only the message saved since its last request", async () => {
    const { get, sessions } = await setup();
    const rows = (entries: readonly SessionDetail["entries"][number][]) => ({
      log: {},
      entries,
      raw: [],
      toolCalls: [],
      toolResults: [],
      responses: [],
      subagents: [],
    });
    const first = [message("sc6-a", "first"), message("sc6-b", "second")];
    await sessions.linkLog({ id: "sc6", runId: "r-named", agent: "claude" });
    await sessions.save("sc6", rows(first), "c1");
    const html = async () =>
      ((await (await get("/runs/r-named/sessions/sc6/log")).json()) as { html: object }).html;
    const render = spyOn(core, "renderMarkdown");
    try {
      expect(Object.keys(await html())).toEqual(["sc6-a", "sc6-b"]);
      const rendered = render.mock.calls.length;
      await html();
      expect(render).toHaveBeenCalledTimes(rendered);

      await sessions.save("sc6", rows([...first, message("sc6-c", "third")]), "c2");
      expect(Object.keys(await html())).toEqual(["sc6-a", "sc6-b", "sc6-c"]);
      expect(render).toHaveBeenCalledTimes(rendered + 1);
    } finally {
      render.mockRestore();
    }
  });
});

describe("agent status on the stream", () => {
  const agentOf = async (
    screen: string | undefined,
    alive: boolean,
    run: "named" | "starting",
    after?: (s: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  ): Promise<unknown> => {
    const ctx = await setup(screen, alive, `r-named-${crypto.randomUUID()}`);
    const runId = run === "named" ? ctx.namedId : "r-starting";
    const sse = await ctx.live(`/runs/${runId}/stream`);
    try {
      await after?.(ctx);
      const want =
        after === undefined
          ? () => true
          : (e: LiveEvent) => JSON.stringify(e.data).includes("waiting");
      return (await sse.waitFor((e) => e.event === "agent" && want(e))).data;
    } finally {
      await sse.close();
    }
  };

  test.each([
    ["an unnamed run is starting", undefined, true, "starting", "starting"],
    ["a run with no terminal is stopped", undefined, true, "named", "stopped"],
    ["a run whose session is dead is stopped", EMPTY_BOX, false, "named", "stopped"],
    ["a live session is running", EMPTY_BOX, true, "named", "running"],
  ] as const)("%s", async (_label, screen, alive, run, state) => {
    expect(await agentOf(screen, alive, run)).toEqual({ state, reason: null });
  });

  test("a live session whose last delivery waits shows the reason", async () => {
    const openMenu = `${RULE}\n Which colour?\n ❯ 1. Red\n   2. Blue`;
    const data = await agentOf(openMenu, true, "named", async ({ post, namedId }) => {
      await post(`/runs/${namedId}/comments`, {
        comments: [
          { place: { artifact: "artifacts/a.md" }, audience: "agent", kind: "global", text: "hi" },
        ],
      });
    });
    expect(data).toEqual({
      state: "waiting",
      reason: "agent has a menu open",
    });
  });
});

type Anchor = typeof import("./anchor.ts");
type QuoteAnchor = import("./anchor.ts").QuoteAnchor;

// The tests load the code the browser gets.
const loadAnchor = async (): Promise<Anchor> => {
  const { get } = await setup();
  const source = await (await get("/assets/anchor.js")).text();
  return (await import(`data:text/javascript;base64,${btoa(source)}`)) as Anchor;
};

describe("anchor script", () => {
  const text = "retry 3 times here ... retry 3 times there";
  const quote = "retry 3 times";
  const second = text.lastIndexOf(quote);

  test("SC28: a quote is found again by the words around it", async () => {
    const { findQuote } = await loadAnchor();
    expect(findQuote(text, { quote, before: "... ", after: " there" })).toEqual([
      second,
      second + quote.length,
    ]);
    expect(findQuote("something else", { quote, before: "", after: "" })).toBeNull();
    // Only the words before tell these apart: the second follows "... ".
    const twins = "a retry 3 times x ... retry 3 times x";
    expect(findQuote(twins, { quote, before: "... ", after: " x" })?.[0]).toBe(
      twins.lastIndexOf(quote),
    );
  });

  test.each<[string, string, QuoteAnchor, readonly [number, number] | null]>([
    [
      "a unique quote with under half of its 16 context characters left gives no match, so its comment is an orphan and does not jump to the same words elsewhere",
      "We now retry 3 times in the worker.",
      { quote, before: "it will ", after: " at most" },
      null,
    ],
    [
      "a unique quote with exactly half of its 16 context characters left still matches",
      "it will retry 3 times.",
      { quote, before: "it will ", after: " at most" },
      [8, 8 + quote.length],
    ],
    [
      "a duplicated quote matches where the most context is left",
      "we may retry 3 times at first, but it will retry 3 times at most",
      { quote, before: "it will ", after: " at most" },
      [43, 43 + quote.length],
    ],
    [
      "an anchor with no context matches the first place its quote is",
      text,
      { quote, before: "", after: "" },
      [0, quote.length],
    ],
  ])("SC28: %s", async (_name, fullText, anchor, range) => {
    const { findQuote } = await loadAnchor();
    expect(findQuote(fullText, anchor)).toEqual(range);
  });

  test("SC29: the words around a quote stop at 32 characters and at the ends of the text", async () => {
    const { quoteContext } = await loadAnchor();
    const long = "x".repeat(200);
    const { before, after } = quoteContext(long, 5, "xx");
    expect(before).toHaveLength(5);
    expect(after).toHaveLength(32);
    const counted = Array.from({ length: 200 }, (_, i) => String.fromCharCode(48 + (i % 40))).join(
      "",
    );
    expect(quoteContext(counted, 100, "xx").before).toBe(counted.slice(68, 100));
  });
});

describe("comment card script", () => {
  test("SC9704: /assets/comment-card.js serves the built card bundle as JavaScript", async () => {
    const { get } = await setup();
    const res = await get("/assets/comment-card.js");
    expect([res.status, res.headers.get("content-type")]).toEqual([
      200,
      "text/javascript; charset=utf-8",
    ]);
    expect(await res.text()).toBe(
      readFileSync(join(import.meta.dir, "generated", "comment-card.js"), "utf8"),
    );
  });
});

describe("shared page script", () => {
  test("SC8007: /assets/shared.js serves the pages' status words and duration format as JavaScript that imports no @yok/sdk package", async () => {
    const { get } = await setup();
    const res = await get("/assets/shared.js");
    expect(res.headers.get("content-type")).toContain("text/javascript");
    const text = await res.text();
    expect(text).not.toContain("@yok/sdk");
    const shared = (await import(
      `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
    )) as typeof import("./page-shared.ts");
    expect([shared.RUN_STATUS_WORDS.blocked, shared.RUN_STATUS_WORDS.gone]).toEqual([
      "needs you",
      "agent gone",
    ]);
    expect([42_000, 65_000, 125_000, 3_780_000].map(shared.formatDuration)).toEqual([
      "42s",
      "1m 05s",
      "2m 05s",
      "1h 3m",
    ]);
  });

  describe("sending a signed-out page to /login", () => {
    const realFetch = globalThis.fetch;
    const realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    afterEach(() => {
      globalThis.fetch = realFetch;
      if (realLocation === undefined) Reflect.deleteProperty(globalThis, "location");
      else Object.defineProperty(globalThis, "location", realLocation);
    });

    // The page's fetch answers STATUS; the page is at /runs/r-1?tab=files#steps and records where it goes.
    const pageAnswering = (status: number) => {
      const asked: string[] = [];
      const assigned: string[] = [];
      globalThis.fetch = (async (input: string) => {
        asked.push(input);
        return new Response("", { status });
      }) as unknown as typeof fetch;
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          pathname: "/runs/r-1",
          search: "?tab=files",
          hash: "#steps",
          assign: (url: string) => assigned.push(url),
        },
      });
      return { asked, assigned };
    };

    test("a 401 reply to a dashboard fetch sends the page to /login with itself, its #place included, as next; other replies leave it", async () => {
      const shared = await import("./page-shared.ts");

      const signedOut = pageAnswering(401);
      expect((await shared.fetchSignedIn("/runs/r-1/files")).status).toBe(401);
      expect(signedOut.assigned).toEqual(["/login?next=%2Fruns%2Fr-1%3Ftab%3Dfiles%23steps"]);

      for (const status of [200, 404, 500]) {
        const other = pageAnswering(status);
        await shared.fetchSignedIn("/runs/r-1/files");
        expect([status, other.assigned]).toEqual([status, []]);
      }
    });

    test("a page's first reads are asked again while the server is down or restarting, and a refusal is taken as the answer", async () => {
      const shared = await import("./page-shared.ts");
      const answers = [null, 502, 200, 404];
      globalThis.fetch = (async () => {
        const status = answers.shift();
        if (status == null) throw new TypeError("fetch failed");
        return new Response("{}", { status });
      }) as unknown as typeof fetch;

      expect((await shared.fetchWhenUp("/api/me", 1)).status).toBe(200);
      expect(answers).toEqual([404]);
      expect((await shared.fetchWhenUp("/api/me", 1)).status).toBe(404);
    });

    test("deleting a run that finished since the page loaded goes on to DELETE after stop answers 409 not-live, but stops at 404", async () => {
      const shared = await import("./page-shared.ts");
      const answering = (stop: Response) => {
        const asked: string[] = [];
        globalThis.fetch = (async (input: string, init?: RequestInit) => {
          asked.push(`${init?.method ?? "GET"} ${input}`);
          return input.endsWith("/stop") ? stop : new Response("{}", { status: 200 });
        }) as unknown as typeof fetch;
        return asked;
      };
      const notLive = {
        error: {
          code: "conflict",
          message: "run demo is completed; only a run still going can be stopped",
        },
      };

      const finished = answering(Response.json(notLive, { status: 409 }));
      expect((await shared.deleteRunRequest("r-1", "running")).status).toBe(200);
      expect(finished).toEqual(["POST /api/runs/r-1/stop", "DELETE /api/runs/r-1"]);

      const missing = answering(
        Response.json({ error: { code: "not-found", message: "no" } }, { status: 404 }),
      );
      expect((await shared.deleteRunRequest("r-1", "running")).status).toBe(404);
      expect(missing).toEqual(["POST /api/runs/r-1/stop"]);
    });

    test("deleting starting run r-1 stops it first, and goes on to DELETE when stop answers 200 or 409 nothing to stop; running r-1 stops at that 409", async () => {
      const shared = await import("./page-shared.ts");
      const answering = (stop: Response) => {
        const asked: string[] = [];
        globalThis.fetch = (async (input: string, init?: RequestInit) => {
          asked.push(`${init?.method ?? "GET"} ${input}`);
          return input.endsWith("/stop") ? stop : new Response("{}", { status: 200 });
        }) as unknown as typeof fetch;
        return asked;
      };
      const nothingToStop = {
        error: {
          code: "conflict",
          message:
            "run r-1 has not started its agent session yet; nothing to stop, delete it with yok rm r-1",
        },
      };

      for (const stop of [
        Response.json({ stopped: "r-1", interrupted: [] }),
        Response.json(nothingToStop, { status: 409 }),
      ]) {
        const asked = answering(stop);
        expect((await shared.deleteRunRequest("r-1", "starting")).status).toBe(200);
        expect(asked).toEqual(["POST /api/runs/r-1/stop", "DELETE /api/runs/r-1"]);
      }

      const asked = answering(Response.json(nothingToStop, { status: 409 }));
      expect((await shared.deleteRunRequest("r-1", "running")).status).toBe(409);
      expect(asked).toEqual(["POST /api/runs/r-1/stop"]);
    });

    test("stopping starting run demo asks about closing only its agent window and points to Delete; running and blocked demo keep the cancel and Resume wording", async () => {
      const shared = await import("./page-shared.ts");

      expect(shared.stopQuestion("demo", "starting")).toBe(
        "Stop run demo? Only its agent window closes: the run is not cancelled and cannot be resumed. Delete removes it.",
      );
      for (const status of ["running", "blocked"]) {
        expect(shared.stopQuestion("demo", status)).toBe(
          "Stop run demo? Its agent session ends and the run is marked cancelled. Resume brings it back.",
        );
      }
    });

    test("a stream that fails asks /api/me and goes to /login only when it answers 401", async () => {
      const shared = await import("./page-shared.ts");

      const signedOut = pageAnswering(401);
      await shared.checkSignedIn();
      expect(signedOut.asked).toEqual(["/api/me"]);
      expect(signedOut.assigned).toHaveLength(1);

      const signedIn = pageAnswering(200);
      await shared.checkSignedIn();
      expect(signedIn.assigned).toEqual([]);
    });
  });
});

describe("editorCommand", () => {
  test.each([
    ["zed", 12, ["zed", "/r/a.ts:12"]],
    ["code --wait", 12, ["code", "-g", "/r/a.ts:12"]],
    ["/usr/local/bin/cursor", null, ["/usr/local/bin/cursor", "/r/a.ts"]],
    ["subl", 3, ["subl", "/r/a.ts:3"]],
    ["idea", 3, ["idea", "--line", "3", "/r/a.ts"]],
    ["mystery -x", 3, ["mystery", "-x", "/r/a.ts"]],
    ["nvim", 3, null],
  ] as const)(
    "%p at line %p opens the file in the editor's own syntax, and a terminal editor gets no command",
    (editor, line, command) => {
      expect(editorCommand({ editor, file: "/r/a.ts", line })).toEqual(command);
    },
  );
});

const WORKFLOW_YAML = [
  "name: w",
  "nodes:",
  "  - { id: a, type: exec, input: {}, runtime: sh, script: 'true' }",
  "  - { id: b, type: exec, input: {}, runtime: sh, script: 'true' }",
  "",
].join("\n");

const stateJson = (
  runId: string,
  cwd: string,
  status: State["status"],
  extra: Readonly<Record<string, unknown>> = {},
): State =>
  StateSchema.parse({
    schemaVersion: 1,
    lastEventSeq: 1,
    runId,
    runName: "demo",
    runDir: join(cwd, ".yok", "demo"),
    version: "0.0.0",
    workflow: { name: "w", path: "workflow.yaml" },
    input: {},
    scope: null,
    startedAt: "2026-01-03T00:00:00.000Z",
    completedAt: null,
    status,
    blockers: [],
    workspace: {
      type: "mono",
      path: cwd,
      repositories: { demo: { path: cwd, git: { branch: "m", baseBranch: "m", startSha: "a" } } },
    },
    nodeRuns: {},
    activeSessions: [],
    tiers: null,
    ...extra,
  });

const listRoutes = (storage: IStorage, host: ITerminalHost = fakeHost("").host) => {
  return viewerRoutes({
    gitExec: execWithTimeout(60_000),
    log: noopLogger,
    providerFor: () => claudeOver(host),
    host,
    home: QUESTION_HOME,
    gated: false,
    now: () => new Date(),
    storage,
    sessions: memorySessionStore(),
    stopping: new AbortController().signal,
    openInEditor: () => ({ ok: true, value: null }),
    pollMs: SHORT_POLL_MS,
  });
};

type ListedRun = { id: string; folder: string; status: string };

// The whole list, as the first event of /stream sends it.
const firstRuns = async (app: ReturnType<typeof listRoutes>): Promise<ListedRun[]> => {
  const sse = await liveReader(app, "/stream");
  try {
    const first = await sse.waitFor((e) => e.event === "runs", 500);
    return (first.data as { runs: ListedRun[] }).runs;
  } finally {
    await sse.close();
  }
};

describe("runs list", () => {
  test("SC105: /stream lists every run newest first, each with its own folder, and a run with a folder carries its state's status", async () => {
    const acme = join(tempDir("list-a"), "acme");
    const beta = join(tempDir("list-b"), "beta");
    const storage = memoryStorage();
    const at = (day: number) => `2026-01-0${day}T00:00:00.000Z`;
    await seedRun(storage, { ...runRecord("r-old", acme, "gone"), createdAt: at(1) });
    await seedRun(storage, { ...runRecord("r-new", beta, null), createdAt: at(3) });
    const mid = { ...runRecord("r-mid", acme, "demo"), createdAt: at(2) };
    await seedRun(storage, mid, stateJson("r-mid", acme, "completed"));
    put(acme, ".yok/demo/workflow.yaml", WORKFLOW_YAML);

    expect(await firstRuns(listRoutes(storage))).toMatchObject([
      { id: "r-new", folder: "beta", status: "starting" },
      { id: "r-mid", folder: "acme", status: "completed", steps: { total: 2 } },
      { id: "r-old", folder: "acme", status: "missing" },
    ]);
  });

  test("/stream keeps a finished run's files and every run's workflow once read, and re-reads a live run's state", async () => {
    const done = join(tempDir("list-done"), "acme");
    const live = join(tempDir("list-live"), "beta");
    const storage = memoryStorage();
    for (const [cwd, id, status, createdAt] of [
      [done, "r-done", "completed", "2026-01-01T00:00:00.000Z"],
      [live, "r-live", "running", "2026-01-02T00:00:00.000Z"],
    ] as const) {
      await seedRun(
        storage,
        { ...runRecord(id, cwd, "demo"), createdAt },
        stateJson(id, cwd, status),
      );
      put(cwd, ".yok/demo/workflow.yaml", WORKFLOW_YAML);
    }
    const app = listRoutes(storage);
    expect(await firstRuns(app)).toMatchObject([
      { id: "r-live", status: "gone", steps: { total: 2 } },
      { id: "r-done", status: "completed", steps: { total: 2 } },
    ]);

    await putState(storage, "r-done", stateJson("r-done", done, "running"));
    await putState(storage, "r-live", stateJson("r-live", live, "failed"));
    rmSync(join(live, ".yok/demo/workflow.yaml"));

    expect(await firstRuns(app)).toMatchObject([
      { id: "r-live", status: "failed", steps: { total: 2 } },
      { id: "r-done", status: "completed", steps: { total: 2 } },
    ]);
  });
});

const QUESTION_BLOCKER = {
  reason: "question",
  node: "planning",
  since: "2026-01-03T00:05:00.000Z",
  details: { questions: [{ question: "Which store?", options: ["sqlite", "postgres"] }] },
};

// Live pane for t-alive, dead pane for every other terminal; records each terminal asked about.
const twoPaneHost = () => {
  const asked: string[] = [];
  const live = fakeHost("", true).host.find("t-alive");
  const dead = fakeHost("", false).host.find("t-dead");
  const host: ITerminalHost = {
    ...fakeHost("").host,
    find: (name) => {
      asked.push(name);
      return name === "t-alive" ? live : dead;
    },
  };
  return { host, asked };
};

describe("runs list liveness", () => {
  test("SC115: /stream reports a blocked run with a live terminal as blocked with its blocker and a running run with a dead terminal as gone, asking the host about those two terminals only", async () => {
    const storage = memoryStorage();
    const runs = [
      { id: "r-blocked", terminal: "t-alive", status: "blocked", blocker: QUESTION_BLOCKER },
      { id: "r-gone", terminal: "t-dead", status: "running" },
      { id: "r-done", terminal: "t-done", status: "completed" },
    ] as const;
    for (const [i, run] of runs.entries()) {
      const cwd = tempDir(`list-${run.id}`);
      const createdAt = `2026-01-0${3 - i}T00:00:00.000Z`;
      const state = stateJson(
        run.id,
        cwd,
        run.status,
        "blocker" in run ? { blockers: [run.blocker] } : {},
      );
      const record = { ...runRecord(run.id, cwd, "demo"), terminal: run.terminal, createdAt };
      await seedRun(storage, record, state);
    }
    const { host, asked } = twoPaneHost();

    expect(await firstRuns(listRoutes(storage, host))).toMatchObject([
      { id: "r-blocked", status: "blocked", blocker: QUESTION_BLOCKER },
      { id: "r-gone", status: "gone", blocker: null },
      { id: "r-done", status: "completed" },
    ]);
    expect([...asked].sort()).toEqual(["t-alive", "t-dead"]);
  });
});

describe("runs list stream", () => {
  test("SC107: /stream sends the runs at once, with an unnamed run starting, and again once the run is named and has its state", async () => {
    const cwd = tempDir("list-cwd");
    const storage = memoryStorage();
    await seedRun(storage, { ...runRecord("r-live", cwd, null), terminal: "s1" });
    const sse = await liveReader(listRoutes(storage), "/stream");
    const statusIs = (status: string) => (e: LiveEvent) =>
      e.event === "runs" && (e.data as { runs: ListedRun[] }).runs[0]?.status === status;
    try {
      await sse.waitFor(statusIs("starting"), 500);

      const named = await storage.runs.initRun(
        "r-live",
        "demo",
        stateJson("r-live", cwd, "running"),
      );
      expect(named.ok).toBe(true);
      put(cwd, ".yok/demo/workflow.yaml", WORKFLOW_YAML);
      await sse.waitFor(statusIs("running"));
    } finally {
      await sse.close();
    }
  }, 10000);

  test("SC4: the first runs event of /stream carries r-a's project demo and r-b's project other, each matched by its folder", async () => {
    const storage = memoryStorage();
    await seedRun(storage, { ...runRecord("r-a", tempDir("list-a"), null), project: "demo" });
    await seedRun(storage, {
      ...runRecord("r-b", tempDir("list-b"), null),
      project: "other",
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    expect(await firstRuns(listRoutes(storage))).toMatchObject([
      { id: "r-b", project: "other" },
      { id: "r-a", project: "demo" },
    ]);
  }, 10000);
});

describe("a live connection", () => {
  const POLL_MS = 50;
  const PATHS = ["/stream", "/runs/r-named/stream"];

  test.each(PATHS)("%s answers a request for no WebSocket with 426", async (path) => {
    const { get } = await setup();
    const res = await get(path);
    expect([res.status, res.headers.get("upgrade")]).toEqual([426, "websocket"]);
    expect(await res.text()).toContain("WebSocket");
  });

  test.each(PATHS)("%s reads nothing more once its page has closed", async (path) => {
    const { live, storage } = await setup(undefined, true, "r-named", undefined, POLL_MS);
    // every look at a run, or at the list, asks for the users
    const looks = spyOn(storage.users, "list");
    const page = await live(path);
    await until(async () => looks.mock.calls.length >= 3);
    expect(looks.mock.calls.length).toBeGreaterThanOrEqual(3);

    await page.close();
    await Bun.sleep(4 * POLL_MS);
    const left = looks.mock.calls.length;
    await Bun.sleep(6 * POLL_MS);
    expect(looks.mock.calls.length).toBe(left);
  });

  test.each(PATHS)("%s waits out its poll when nothing tells it of a change", async (path) => {
    const { live, storage } = await setup(undefined, true, "r-named", undefined, 400);
    const looks = spyOn(storage.users, "list");
    const page = await live(path);
    try {
      await until(async () => looks.mock.calls.length === 1);
      await seedRun(storage, runRecord("r-late", tempDir("late"), "late"));
      await Bun.sleep(200);
      expect(looks.mock.calls.length).toBe(1);
      await until(async () => looks.mock.calls.length === 2);
    } finally {
      await page.close();
    }
  });

  describe("told of a change", () => {
    // longer than the test may take, so only a wake brings another look
    const NEVER_MS = 60_000;
    const openWoken = async (path: string, onLook: (looks: number, wake: () => void) => void) => {
      const { makeLoopSleep, wake } = wakingSleeps();
      const { live, storage } = await setup(
        undefined,
        true,
        "r-named",
        undefined,
        NEVER_MS,
        makeLoopSleep,
      );
      const list = storage.users.list.bind(storage.users);
      const looks = spyOn(storage.users, "list").mockImplementation(() => {
        onLook(looks.mock.calls.length, wake);
        return list();
      });
      return { page: await live(path), storage, wake, countLooks: () => looks.mock.calls.length };
    };

    test.each(PATHS)("%s looks again at once, not after its poll", async (path) => {
      const { page, storage, wake, countLooks } = await openWoken(path, () => {});
      const isWoken = ({ data }: LiveEvent) => JSON.stringify(data).includes('"woken"');
      try {
        await until(async () => countLooks() === 1);
        await seedRun(storage, runRecord("r-woken", tempDir("woken"), "woken"));
        const comment = {
          artifactId: null,
          audience: "team",
          kind: "global",
          text: "woken",
        } as const;
        await storage.comments.add("r-named", [comment], { runState: "running" });
        wake();
        await page.waitFor(isWoken);
        expect(countLooks()).toBe(2);
      } finally {
        await page.close();
      }
    });

    test.each(PATHS)("%s looks once more when it is told during a look", async (path) => {
      const { page, countLooks } = await openWoken(path, (looks, wake) => {
        if (looks === 1) wake();
      });
      try {
        await until(async () => countLooks() >= 2);
        await Bun.sleep(100);
        expect(countLooks()).toBe(2);
      } finally {
        await page.close();
      }
    });

    test("a loop that did not sleep through a change another loop woke for looks at its next sleep", async () => {
      const { makeLoopSleep, wake } = wakingSleeps();
      const [sleepFirst, sleepSecond] = [makeLoopSleep(), makeLoopSleep()];
      const woken = sleepFirst(NEVER_MS);
      wake();
      await woken;
      await sleepSecond(NEVER_MS);
      const again = Promise.race([sleepFirst(NEVER_MS), Bun.sleep(50).then(() => "asleep")]);
      expect(await again).toBe("asleep");
    });

    test("a run's page gets its changes at once, not after the poll", async () => {
      const { page, storage, wake } = await openWoken("/runs/r-named/stream", () => {});
      const isChanges = ({ event }: LiveEvent) => event === "changes";
      try {
        await page.waitFor(isChanges);
        const run = runRecord("r-named", tempDir("woken"), "demo");
        await storage.runs.removeRun(run.id);
        // a worktree that is gone is listed too, and needs no git
        await seedPullRequestRun(storage, run, { woken: join(run.cwd, "gone") }, []);
        wake();
        await page.waitFor((e) => isChanges(e) && JSON.stringify(e.data).includes('"woken"'));
      } finally {
        await page.close();
      }
    });

    test("a run's page whose run was missing at one look shows it at once when it is back", async () => {
      const { page, storage, wake, countLooks } = await openWoken("/runs/r-named/stream", () => {});
      const finds = spyOn(storage.runs, "findRun");
      try {
        await until(async () => countLooks() === 1);
        const run = runRecord("r-named", tempDir("woken"), "woken");
        await storage.runs.removeRun(run.id);
        finds.mockClear();
        wake();
        // the page's two loops each look for the run
        await until(async () => finds.mock.calls.length >= 2);
        await seedRun(storage, run);
        wake();
        await page.waitFor(({ data }) => JSON.stringify(data).includes('"woken"'));
      } finally {
        await page.close();
      }
    });
  });

  test.each(PATHS)(
    "%s closes when the server cannot read, so its page connects again",
    async (path) => {
      const { live, storage } = await setup();
      spyOn(storage.users, "list").mockRejectedValue(new Error("disk I/O error"));
      const page = await live(path);

      expect((await page.closed).code).toBe(1011);
      await page.close();
    },
  );

  test("a run that does not exist is refused with 404 before the upgrade", async () => {
    const { get } = await setup();
    const res = await get("/runs/r-none/stream", { upgrade: "websocket" });
    expect(res.status).toBe(404);
  });
});

const THREE_STEPS_YAML = [
  "name: w",
  "nodes:",
  "  - { id: design, type: exec, input: {}, runtime: sh, script: 'true' }",
  "  - { id: build, type: exec, input: {}, runtime: sh, script: 'true' }",
  "  - { id: ship, type: exec, input: {}, runtime: sh, script: 'true' }",
  "",
].join("\n");

const stateWithRuns = (cwd: string, nodeRuns: Record<string, unknown>): State =>
  stateJson("r-named", cwd, "running", { nodeRuns });

type StepsBody = { steps: { id: string; status: string }[] };
const stepsOf = (e: LiveEvent): StepsBody["steps"] | null =>
  e.event === "steps" ? (e.data as StepsBody).steps : null;

describe("steps on the run stream", () => {
  test("SC123: a named run streams its folder's steps, a named run with no workflow.yaml streams none, and an unnamed run streams no steps", async () => {
    const { live, cwd, runDir, storage } = await setup();
    put(runDir, "workflow.yaml", THREE_STEPS_YAML);
    await putState(storage, "r-named", stateWithRuns(cwd, { design: nodeRun([]) }));

    const named = await live("/runs/r-named/stream");
    try {
      const first = stepsOf(await named.waitFor((e) => stepsOf(e) !== null)) ?? [];
      expect(first.map((step) => [step.id, step.status])).toEqual([
        ["design", "completed"],
        ["build", "pending"],
        ["ship", "pending"],
      ]);
    } finally {
      await named.close();
    }

    const bare = await live("/runs/r-empty/stream");
    try {
      await bare.waitFor((e) => stepsOf(e)?.length === 0);
    } finally {
      await bare.close();
    }

    const starting = await live("/runs/r-starting/stream");
    try {
      await starting.waitFor((e) => e.event === "comments");
      expect(starting.seen.filter((e) => e.event === "steps")).toEqual([]);
    } finally {
      await starting.close();
    }
  }, 10000);
});

describe("steps of a run started before written order", () => {
  test("SC9: a run whose workflow.yaml still names dependsOn streams its steps from its state alone", async () => {
    const { live, cwd, runDir, storage } = await setup();
    put(
      runDir,
      "workflow.yaml",
      THREE_STEPS_YAML.replace("script: 'true' }", "script: 'true', dependsOn: [x] }"),
    );
    await putState(storage, "r-named", stateWithRuns(cwd, { design: nodeRun([]) }));

    const sse = await live("/runs/r-named/stream");
    try {
      const steps = stepsOf(await sse.waitFor((e) => stepsOf(e) !== null)) ?? [];
      expect(steps.map((step) => [step.id, step.status])).toEqual([["design", "completed"]]);
    } finally {
      await sse.close();
    }
  }, 10000);
});

describe("steps on the run stream, live", () => {
  test("SC124: the stream sends the steps at once with design running, and again once state has design completed", async () => {
    const { live, cwd, runDir, storage } = await setup();
    put(runDir, "workflow.yaml", THREE_STEPS_YAML);
    const designIs = (status: string) => (e: LiveEvent) => stepsOf(e)?.[0]?.status === status;
    await putState(
      storage,
      "r-named",
      stateWithRuns(cwd, { design: { ...nodeRun([]), status: "running" } }),
    );

    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor(designIs("running"), 1000);

      await putState(storage, "r-named", stateWithRuns(cwd, { design: nodeRun([]) }));
      await sse.waitFor(designIs("completed"));
    } finally {
      await sse.close();
    }
  }, 10000);
});

describe("a loop's rounds on the run stream", () => {
  test("SC11: the stream's steps carry the loop's finished round, and send it as the next one begins", async () => {
    const { live, cwd, storage } = await setup();
    await putState(storage, "r-named", stateWithRuns(cwd, {}));
    const run = { id: "r-named", cwd, name: "demo" };
    const emit = async (outcome: string, nodeId: string, payload: Record<string, unknown>) => {
      const event = { type: `workflow.node.${outcome}`, source: "test", nodeId, payload };
      const nodeRunId = `nr-${nodeId}`;
      const appended = await appendRunEvent(storage, run, { ...event, nodeRunId } as EmitInput);
      if (!appended.ok) throw new Error(appended.error);
    };
    const fix = { nodeType: "exec", parents: ["loop"] };
    await emit("started", "loop", { nodeType: "loop" });
    await emit("started", "fix", fix);
    await emit("completed", "fix", { ...fix, attempts: 1, summary: "Fixed it." });
    const roundsIn = (e: LiveEvent) =>
      stepsOf(e)?.map((step) => (step as unknown as { rounds: unknown[] }).rounds);

    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor((e) => roundsIn(e)?.[0]?.length === 0);

      await emit("iterated", "loop", { nodeType: "loop", iteration: 2, output: {} });
      const next = await sse.waitFor((e) => roundsIn(e)?.[0]?.length === 1);
      expect(roundsIn(next)?.[0]).toMatchObject([
        { number: 1, steps: [{ id: "fix", status: "completed", summary: "Fixed it." }] },
      ]);
    } finally {
      await sse.close();
    }
  }, 10000);
});

test("each look reads the users once, and of the log only what is new", async () => {
  const { live, cwd, storage } = await setup();
  const loop = { ...nodeRun([]), nodeType: "loop", status: "running", iteration: 1 };
  const inRound = (status: string) =>
    stateWithRuns(cwd, { loop: { ...loop, nodes: { fix: { ...nodeRun([]), status } } } });
  await putState(storage, "r-named", inRound("running"));
  type WithChildren = StepsBody["steps"][number] & { children: StepsBody["steps"] };
  const fixIn = (e: LiveEvent) => (stepsOf(e)?.[0] as WithChildren | undefined)?.children[0];
  const readEvents = spyOn(storage.runs, "readEvents");
  const listUsers = spyOn(storage.users, "list");
  const listComments = spyOn(storage.comments, "list");

  const sse = await live("/runs/r-named/stream");
  try {
    await sse.waitFor((e) => e.event === "comments");
    await putState(storage, "r-named", { ...inRound("completed"), lastEventSeq: 0 });
    await sse.waitFor((e) => fixIn(e)?.status === "completed");
    const pinged = await appendRunEvent(
      storage,
      { id: "r-named", cwd, name: "demo" },
      { type: "custom.demo.ping", source: "test", payload: null },
    );
    if (!pinged.ok) throw new Error(pinged.error);
    const { seq } = pinged.value.event;
    await until(async () => readEvents.mock.calls.at(-1)?.[1] === seq);
    // the comments are listed once a look
    expect(listUsers.mock.calls.length).toBeLessThanOrEqual(listComments.mock.calls.length + 1);
  } finally {
    await sse.close();
    for (const spy of [readEvents, listUsers, listComments]) spy.mockRestore();
  }
}, 10000);

describe("activity on the run stream", () => {
  const NICE_HTML = expect.stringMatching(
    /Nice &amp; <strong>bold<\/strong> &lt;b&gt;x&lt;\/b&gt;/,
  );
  type ActivityBody = {
    items: { kind: string; path?: string; lines?: { details: unknown[] }[] }[];
  };
  const itemsOf = (e: LiveEvent) =>
    e.event === "activity" ? (e.data as ActivityBody).items : undefined;

  test("a step shows as it starts, and a comment written after the run's end arrives with no reload", async () => {
    const { live, cwd, storage } = await setup();
    await putState(storage, "r-named", stateWithRuns(cwd, {}));
    const run = { id: "r-named", cwd, name: "demo" };
    const emit = async (event: EmitInput) => {
      const appended = await appendRunEvent(storage, run, event);
      if (!appended.ok) throw new Error(appended.error);
    };
    const node = { source: "test", nodeId: "design", nodeRunId: "nr-design" };

    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor((e) => itemsOf(e)?.length === 0);
      await emit({ ...node, type: "workflow.node.started", payload: { nodeType: "agent" } });
      const begun = await sse.waitFor((e) => itemsOf(e)?.length === 1);
      expect(itemsOf(begun)).toMatchObject([{ kind: "step", path: "design", state: "running" }]);

      const done = { nodeType: "agent", attempts: 1 };
      await emit({ ...node, type: "workflow.node.completed", payload: done });
      await emit({ type: "workflow.completed", source: "test", payload: {} });
      await sse.waitFor((e) => itemsOf(e)?.at(-1)?.kind === "run");

      const text = "Nice & **bold** <b>x</b>";
      const said = { id: "c1", kind: "global", text, platform: "yok", audience: "team" };
      await emit({ type: "artifact.comment.added", source: "test", payload: { comments: [said] } });
      const after = await sse.waitFor((e) => itemsOf(e)?.at(-1)?.kind === "rest");
      expect(itemsOf(after)?.at(-1)?.lines?.[0]?.details).toEqual([
        { label: null, text: "Nice & **bold** <b>x</b>", html: NICE_HTML },
      ]);
    } finally {
      await sse.close();
    }
  }, 10000);
});

describe("the Now line on the run stream", () => {
  type Now = { html: string; command: { description: string; startedAt: string } | null } | null;
  const nowOf = (e: LiveEvent) => (e.event === "now" ? (e.data as { now: Now }).now : undefined);
  const at = "2026-01-01T10:00:00.000Z";

  const says = (line: number, value: string) => ({
    ...{ id: `e${line}`, lineUuid: `u${line}`, subIndex: 0, agentId: "main", lineNumber: line },
    ...{ timestamp: at, msgType: "message" as const, role: "agent" as const },
    ...{ content: { type: "text", value }, sourceSchemaVersion: 1 },
  });
  const calls = (line: number, description: string) => ({
    entry: { ...says(line, ""), msgType: "toolCall" as const, content: null },
    call: {
      ...{ toolId: `t${line}`, entryId: `e${line}`, toolName: "Bash" },
      toolInput: { command: "bun test", description },
      metadata: { type: "shell", command: "bun test" },
    },
  });

  const open = async (alive = true) => {
    const opened = await setup(EMPTY_BOX, alive, "r-named", undefined, 20);
    const { storage, sessions, cwd } = opened;
    await putState(storage, "r-named", stateJson("r-named", cwd, "running"));
    await storage.runs.linkSession("r-named", { agent: "claude", sessionId: "s1" });
    await sessions.linkLog({ id: "s1", runId: "r-named", agent: "claude" });
    for (const nodeId of ["implement", "qa"]) {
      const node = { source: "test", nodeId, nodeRunId: `nr-${nodeId}` };
      const payload = { nodeType: "agent" };
      const event = { ...node, type: "workflow.node.started", payload } as const;
      const run = { id: "r-named", cwd, name: "demo" };
      const stored = await appendRunEvent(storage, run, event);
      if (!stored.ok) throw new Error(stored.error);
    }
    const save = (rows: Partial<Parameters<typeof sessions.save>[1]>) => {
      const none = { entries: [], raw: [], toolCalls: [], toolResults: [], responses: [] };
      return sessions.save("s1", { ...none, subagents: [], log: {}, ...rows }, "c");
    };
    return { ...opened, save };
  };

  test("it shows the agent's latest message and the command it runs, skips the agent's own step marks, and goes when the run ends", async () => {
    const { live, save, storage, cwd } = await open();
    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor((e) => nowOf(e) === null);
      const { entry, call } = calls(2, "Run all tests");
      await save({ entries: [says(1, "Running the **tests**"), entry], toolCalls: [call] });
      const running = await sse.waitFor((e) => nowOf(e)?.command != null);
      expect(nowOf(running)).toEqual({
        html: expect.stringContaining("Running the <strong>tests</strong>"),
        command: { description: "Run all tests", startedAt: at },
      });

      await save({ entries: [says(3, "✓ implement completed\n\n▶ qa (stage qa)")] });
      const marked = await sse.waitFor((e) => nowOf(e)?.command === null);
      expect(nowOf(marked)?.html).toContain("Running the");
      await save({ entries: [says(4, "▶ qa (stage qa)\n\nStarting the app")] });
      const next = await sse.waitFor((e) => nowOf(e)?.html.includes("Starting") === true);
      expect(nowOf(next)?.html).not.toContain("stage qa");

      const before = sse.seen.length;
      await putState(storage, "r-named", stateJson("r-named", cwd, "completed"));
      await sse.waitFor((e) => nowOf(e) === null && sse.seen.indexOf(e) >= before);
    } finally {
      await sse.close();
    }
  }, 10000);

  test("every mark the orchestrate skill tells the agent to write is left out, and its own words with a tick or a cross stay", async () => {
    const { save, storage, sessions } = await open();
    const marks = [
      ...[
        "▶ implement",
        "▶ implement (stage implement)",
        "▶️ qa (subagent)",
        "`▶ design` Reading it",
        "▶ QA (stage qa)",
      ],
      ...["✓ implement completed", "**✓ qa completed** Next is the pull request."],
      ...["✓ QA completed", "✗ 2nd_pass failed: exit 1", "⏸ Merge: waiting for its pull request"],
      ...["✗ create-pr failed: no remote", "✗ `tests` failed: exit 1"],
      ...["⏸ merge: waiting for its pull request", "↻ fresh: new", "⇄ implement: opus"],
    ];
    const words = [
      ...["✗ 3 tests failed in runs.test.ts", "✓ Typecheck done, starting lint"],
      ...[
        "✓ All parts completed",
        "✓ Typecheck completed",
        "▶ Starting the app",
        `✗ ${"x".repeat(50_000)}`,
      ],
    ];
    await save({ entries: [says(1, [...marks, ...words].join("\n"))] });
    const run = await storage.runs.findRun("r-named");
    const state = await storage.runs.readState("r-named");
    if (run === undefined) throw new Error("no run");

    const now = await readNowLine(sessions, run, {
      ...{ state, agentAlive: true },
      stepIds: new Set(["implement", "qa", "design", "create-pr", "tests", "QA", "2nd_pass"]),
    });
    expect(now?.text.split("\n")).toEqual(words);
  });

  test("a pi run shows pi's own latest message, and no command, as pi's log describes none", async () => {
    const outside = process.env.PI_CODING_AGENT_SESSION_DIR;
    const dir = tempDir("pi-sessions");
    process.env.PI_CODING_AGENT_SESSION_DIR = dir;
    const content = [{ type: "text", text: "Reading the code" }];
    const line = { type: "message", message: { role: "assistant", content } };
    writeFileSync(join(dir, "2026-01-01T10-00-00-000Z_pi-1.jsonl"), `${JSON.stringify(line)}\n`);
    const { live, storage } = await open();
    await storage.runs.linkSession("r-named", { agent: "pi", sessionId: "pi-1" });
    const sse = await live("/runs/r-named/stream");
    try {
      const shown = await sse.waitFor((e) => nowOf(e) != null);
      expect(nowOf(shown)).toEqual({
        html: expect.stringContaining("Reading the code"),
        command: null,
      });
    } finally {
      await sse.close();
      if (outside === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = outside;
    }
  }, 10000);

  test("a run whose session is closed has none, though its log still holds messages", async () => {
    const { live, save } = await open(false);
    await save({ entries: [says(1, "Waiting for the merge")] });
    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor((e) => e.event === "comments");
      expect(sse.seen.filter((e) => e.event === "now").map(nowOf)).toEqual([null]);
    } finally {
      await sse.close();
    }
  }, 10000);
});

describe("an event log that cannot be replayed", () => {
  test("the stream still sends the steps, without earlier rounds, and the summary and comments after them", async () => {
    const { live, cwd, storage } = await setup();
    const loop = { ...nodeRun([]), nodeType: "loop", status: "running", iteration: 2 };
    const nodes = { fix: nodeRun([]) };
    await putState(storage, "r-named", stateWithRuns(cwd, { loop: { ...loop, nodes } }));
    const orphan: Event = {
      schemaVersion: 1,
      seq: 1,
      id: "evt-1",
      ts: "2026-01-01T00:00:00.000Z",
      type: "workflow.node.iterated",
      source: "test",
      runId: "r-named",
      nodeId: "never-started",
      nodeRunId: "nr-1",
      payload: { nodeType: "loop", iteration: 2, output: {} },
    };
    const readEvents = spyOn(storage.runs, "readEvents").mockResolvedValue([orphan]);

    const sse = await live("/runs/r-named/stream");
    try {
      const steps = stepsOf(await sse.waitFor((e) => stepsOf(e) !== null)) ?? [];
      expect(steps).toMatchObject([{ id: "loop", rounds: [], children: [{ id: "fix" }] }]);
      await sse.waitFor((e) => e.event === "comments");
      expect(sse.seen.some((e) => e.event === "summary")).toBe(true);
    } finally {
      await sse.close();
      readEvents.mockRestore();
    }
  }, 10000);
});

describe("summary on the run stream", () => {
  test("the run stream sends the run's summary at once, and again when the run blocks with its steps unchanged", async () => {
    const { live, cwd, runDir, storage } = await setup(EMPTY_BOX, true);
    put(runDir, "workflow.yaml", THREE_STEPS_YAML);
    const nodeRuns = { design: { ...nodeRun([]), status: "running" } };
    await putState(storage, "r-named", stateWithRuns(cwd, nodeRuns));
    const statusIs = (status: string) => (e: LiveEvent) =>
      e.event === "summary" && (e.data as ListedRun).status === status;

    const sse = await live("/runs/r-named/stream");
    try {
      await sse.waitFor(statusIs("running"), 1000);

      const blocked = { ...stateWithRuns(cwd, nodeRuns), status: "blocked" };
      await putState(storage, "r-named", { ...blocked, blockers: [QUESTION_BLOCKER] });
      const summary = await sse.waitFor(statusIs("blocked"));
      expect(summary.data).toMatchObject({ id: "r-named", blocker: QUESTION_BLOCKER });
      expect(sse.seen.filter((e) => e.event === "steps")).toHaveLength(1);
    } finally {
      await sse.close();
    }
  }, 10000);

  test("SC126: the run stream's summary names the yok user who started the run, not just their id", async () => {
    const cwd = tempDir("viewer-cwd");
    const storage = memoryStorage();
    const userId = await seedUser(storage, {
      name: "Ritesh",
      github: { id: 1, login: "ritesh-gh" },
    });
    await seedRun(storage, { ...runRecord("r-owned", cwd, "demo"), source: "slack", user: userId });
    const { host } = fakeHost("");
    const app = viewerRoutes({
      gitExec: execWithTimeout(60_000),
      log: noopLogger,
      providerFor: () => claudeOver(host),
      host,
      home: QUESTION_HOME,
      gated: false,
      now: () => new Date(),
      storage,
      sessions: memorySessionStore(),
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }),
    });

    const sse = await liveReader(app, "/runs/r-owned/stream");
    try {
      const summary = await sse.waitFor((e) => e.event === "summary", 1000);
      expect(summary.data).toMatchObject({ startedBy: { user: userId, name: "Ritesh" } });
    } finally {
      await sse.close();
    }
  }, 10000);
});

describe("agent and team comments", () => {
  const PR_URL = "https://github.com/o/r/pull/7";
  const COMMIT = "a".repeat(40);
  const code = {
    repo: "app",
    path: "src/a.ts",
    side: "new",
    startLine: 3,
    endLine: 5,
    commit: COMMIT,
    snippet: "let i = 0;\nwhile (i < 3) i++;\nreturn i;",
  };
  const question = {
    place: { repo: "app" },
    audience: "agent",
    kind: "comment",
    text: "Why a loop?",
    anchor: code,
  };
  const teamNote = {
    place: { artifact: "artifacts/design.md" },
    audience: "team",
    kind: "global",
    text: "Looks right",
  };

  // A run with design.md on disk and a pull-request row for app, its pane alive on an empty box.
  const seedPrRun = async (
    id: string,
    name: string,
    run: Readonly<{
      interaction: boolean;
      status: State["status"];
      agent?: "claude" | "codex";
      headless?: HeadlessCall;
    }>,
  ) => {
    const ctx = await setup(EMPTY_BOX, true, "r-named", run.headless);
    const runDir = join(ctx.cwd, ".yok", name);
    put(runDir, "artifacts/design.md", "# d\n\nStart small.\n");
    put(runDir, "artifacts/phases/phase-1.md", "# phase 1\n");
    const policies = {
      values: { interaction: run.interaction, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    } as const;
    const pr: NodeRun = {
      nodeRunId: "pr",
      nodeType: "agent",
      status: "completed",
      startedAt: null,
      completedAt: null,
      artifacts: [{ type: "pull-request", name: "app", url: PR_URL }],
    };
    const seeded = seedState(runDir, { pr });
    const git = { branch: "feat-x", baseBranch: "main", startSha: "a" };
    const state: State = {
      ...seeded,
      workspace: { ...seeded.workspace, repositories: { app: { path: ctx.cwd, git } } },
      runId: id,
      runName: name,
      status: run.status,
      ...(run.status === "blocked"
        ? {
            blockers: [
              {
                reason: "stuck",
                since: "2026-01-01T00:00:00.000Z",
                details: { message: null },
              },
            ],
          }
        : {}),
      policies,
    };
    await seedRun(
      ctx.storage,
      {
        ...runRecord(id, ctx.cwd, name),
        sessions: [{ agent: run.agent ?? "claude", sessionId: "s1" }],
        terminal: "s1",
        policies,
      },
      state,
    );
    await ctx.storage.runs.appendEvent(id, {
      event: {
        schemaVersion: 1,
        seq: 1,
        id: "e-seed",
        ts: "2026-01-01T00:00:00.000Z",
        type: "custom.demo.ping",
        source: "test",
        runId: id,
        payload: null,
      },
      state: { ...state, lastEventSeq: 1 },
      expectedSeq: 0,
    });
    return { ...ctx, runDir };
  };

  const seedComment = async (
    storage: IStorage,
    runId: string,
    audience: "agent" | "team",
    text: string,
  ) => {
    const { id } = await storage.artifacts.ensureForPath(runId, "artifacts/design.md");
    await storage.comments.add(runId, [{ artifactId: id, audience, kind: "global", text }], {
      runState: "running",
    });
  };

  const commentEvents = async (storage: IStorage, runId: string) =>
    (await storage.runs.readEvents(runId)).filter((e) => e.type.startsWith("artifact.comment."));

  const askRefusalOf = async (get: (path: string) => Promise<Response> | Response, id: string) =>
    ((await (await get(`/runs/${id}/comments`)).json()) as { askRefusal: unknown }).askRefusal;
  const wholeRun = {
    place: { run: true },
    audience: "agent",
    kind: "global",
    text: "Why two repos?",
  };

  test("SC9603: a whole-run question on a going run is stored with no artifact, logs an event with no file, and is listed with no refusal", async () => {
    const { post, get, storage } = await seedPrRun("r-whole", "whole", {
      interaction: true,
      status: "running",
    });

    const res = await post("/runs/r-whole/comments", { comments: [wholeRun] });

    expect(res.status).toBe(201);
    const [stored] = await storage.comments.list("r-whole");
    expect(stored).toEqual(
      expect.objectContaining({
        artifactId: null,
        file: "",
        audience: "agent",
        kind: "global",
        status: "sent",
      }),
    );
    const added = (await commentEvents(storage, "r-whole")).filter(
      (e) => e.type === "artifact.comment.added",
    );
    expect(added).toHaveLength(1);
    expect(added[0]?.payload).toEqual({
      comments: [expect.not.objectContaining({ file: expect.anything() })],
    });
    const body = (await (await get("/runs/r-whole/comments")).json()) as {
      comments: readonly unknown[];
      askRefusal: unknown;
    };
    expect([body.comments.length, body.askRefusal]).toEqual([1, null]);
  });

  test("SC9408: a going run with interaction off takes a question, a comment and a reply for its agent, which are typed into it, and says nothing is refused", async () => {
    const { post, get, storage, calls } = await seedPrRun("r-off", "off", {
      interaction: false,
      status: "running",
    });
    await seedComment(storage, "r-off", "agent", "agent thread");
    const comments = (body: unknown) => post("/runs/r-off/comments", { comments: [body] });

    const taken = [
      await comments(wholeRun),
      await comments(draft),
      await post("/runs/r-off/comments/c1/reply", { text: "and this?" }),
    ];

    expect(taken.map((r) => r.status)).toEqual([201, 201, 200]);
    expect(await askRefusalOf(get, "r-off")).toBeNull();
    await until(async () =>
      (await statusesOf(storage, "r-off")).every((status) => status === "delivered"),
    );
    const typed = calls.filter((call) => call.startsWith("text:")).join("\n");
    for (const words of [wholeRun.text, draft.text, "and this?"]) expect(typed).toContain(words);
  });

  test("a team comment and its reply on a going run with interaction off are stored for people and never typed", async () => {
    const { post, storage, calls } = await seedPrRun("r-off-team", "off-team", {
      interaction: false,
      status: "running",
    });

    const added = await post("/runs/r-off-team/comments", { comments: [teamNote] });
    const replied = await post("/runs/r-off-team/comments/c1/reply", { text: "agreed" });

    expect([added.status, replied.status]).toEqual([201, 200]);
    const [logged] = await commentEvents(storage, "r-off-team");
    expect(logged?.payload).toEqual({
      comments: [
        {
          id: "c1",
          kind: "global",
          text: "Looks right",
          platform: "yok",
          audience: "team",
          file: "artifacts/design.md",
        },
      ],
    });
    const [stored] = await storage.comments.list("r-off-team");
    expect([stored?.audience, stored?.thread.map((t) => t.text)]).toEqual([
      "team",
      ["Looks right", "agreed"],
    ]);
    await Bun.sleep(200);
    expect(calls).toEqual([]);
  });

  describe("SC9719: the resolve route stores, logs and refuses as it should", () => {
    const u1: Caller = {
      userId: "u1",
      via: "cookie",
      user: { name: "Ann", email: "", accounts: {} },
    };

    // a going run with interaction off, holding agent comment c1 delivered and team comment c2
    const seedResolvable = async () => {
      const seeded = await seedPrRun("r-res", "res", { interaction: false, status: "running" });
      await seedComment(seeded.storage, "r-res", "agent", "Why a loop?");
      await seedComment(seeded.storage, "r-res", "team", "Looks right");
      const [c1] = await seeded.storage.comments.list("r-res");
      await seeded.storage.comments.markDelivered("r-res", c1 === undefined ? [] : [c1]);
      const app = new Hono<{ Variables: Vars }>()
        .use(async (c, next) => {
          c.set("caller", u1);
          await next();
        })
        .route("/", seeded.app);
      const resolve = async (cid: string, body: unknown) => {
        const res = await app.request(`/runs/r-res/comments/${cid}/resolve`, {
          method: "POST",
          headers: { host: "localhost:4000", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: res.status === 200 ? await res.json() : null };
      };
      const resolvedEvents = async () =>
        (await commentEvents(seeded.storage, "r-res"))
          .filter((e) => e.type === "artifact.comment.resolved")
          .map((e) => e.payload);
      return { ...seeded, resolve, resolvedEvents };
    };

    test("O40 and O41: resolving agent c1 with interaction off answers 200, logs the caller, and types nothing to the agent", async () => {
      const { resolve, resolvedEvents, storage, calls, typed } = await seedResolvable();

      const res = await resolve("c1", { resolved: true });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        comment: expect.objectContaining({
          id: "c1",
          status: "delivered",
          resolvedAt: expect.any(String),
        }),
      });
      expect(await resolvedEvents()).toEqual([{ id: "c1", resolved: true, userId: "u1" }]);
      await Bun.sleep(200);
      expect([calls, typed]).toEqual([[], []]);
      expect((await storage.comments.list("r-res"))[0]?.status).toBe("delivered");
    });

    test("O42: team c2 resolves, c1 reopens, a second resolve logs again, and bad bodies and unknown c9 are refused", async () => {
      const { resolve, resolvedEvents } = await seedResolvable();

      expect((await resolve("c2", { resolved: true })).status).toBe(200);
      const twice = [
        await resolve("c1", { resolved: true }),
        await resolve("c1", { resolved: true }),
      ];
      expect(twice.map((r) => r.status)).toEqual([200, 200]);
      const reopened = await resolve("c1", { resolved: false });
      expect(reopened.status).toBe(200);
      expect(reopened.body).toEqual({
        comment: expect.not.objectContaining({ resolvedAt: expect.anything() }),
      });
      expect(await resolvedEvents()).toEqual([
        { id: "c2", resolved: true, userId: "u1" },
        { id: "c1", resolved: true, userId: "u1" },
        { id: "c1", resolved: true, userId: "u1" },
        { id: "c1", resolved: false, userId: "u1" },
      ]);

      const refused = [
        await resolve("c1", {}),
        await resolve("c1", { resolved: "yes" }),
        await resolve("c1", { resolved: true, x: 1 }),
        await resolve("c9", { resolved: true }),
      ];
      expect(refused.map((r) => r.status)).toEqual([400, 400, 400, 404]);
    });
  });

  test("SC9409: after an unattended run ends, a PR question is taken and answered by a headless call, and the run's own agent is never typed into", async () => {
    const answers = [{ id: "c1", status: "answered", text: "It retries." }];
    const { post, storage, typed } = await seedPrRun("r-done", "done", {
      interaction: false,
      status: "completed",
      headless: async () => ({ ok: true, sessionId: "s-q", output: JSON.stringify({ answers }) }),
    });

    const res = await post("/runs/r-done/comments", { comments: [question] });

    expect(res.status).toBe(201);
    await until(async () => (await statusesOf(storage, "r-done"))[0] === "answered");
    const [asked] = await storage.comments.list("r-done");
    expect([asked?.status, asked?.thread[0]?.runState, asked?.thread.at(-1)?.text]).toEqual([
      "answered",
      "finished",
      "It retries.",
    ]);
    expect(typed).toEqual([]);
  });

  test("SC9509: after the run, a run with no folder refuses agent comments and replies with the reason; going runs, finished Claude and Codex runs and team comments are not refused", async () => {
    const GONE = "asking after the run is off: this run's folder is gone";

    const gone = await seedPrRun("r-gone", "gone", { interaction: true, status: "completed" });
    await seedComment(gone.storage, "r-gone", "agent", "asked while it ran");
    rmSync(gone.runDir, { recursive: true, force: true });
    const refused = [
      await gone.post("/runs/r-gone/comments", { comments: [question] }),
      await gone.post("/runs/r-gone/comments/c1/reply", { text: "and?" }),
    ];
    expect(refused.map((r) => r.status)).toEqual([409, 409]);
    expect(await Promise.all(refused.map((r) => r.text()))).toEqual([GONE, GONE]);
    const [kept] = await gone.storage.comments.list("r-gone");
    expect([(await gone.storage.comments.list("r-gone")).length, kept?.thread.length]).toEqual([
      1, 1,
    ]);
    expect((await gone.post("/runs/r-gone/comments", { comments: [teamNote] })).status).toBe(201);
    expect(await askRefusalOf(gone.get, "r-gone")).toBe(GONE);

    const codex = await seedPrRun("r-cx", "cx", {
      interaction: true,
      status: "completed",
      agent: "codex",
    });
    const taken = await codex.post("/runs/r-cx/comments", { comments: [question] });
    expect([taken.status, await askRefusalOf(codex.get, "r-cx")]).toEqual([201, null]);
  });

  test.each([
    ["running", false],
    ["blocked", false],
    ["completed", true],
    ["failed", true],
    ["cancelled", true],
  ] as const)(
    "SC9509: a %s run counts as ended: %p, which decides the folder-gone refusal and the question's run state",
    async (status, ended) => {
      const goneId = `r-gone-${status}`;
      const gone = await seedPrRun(goneId, goneId, { interaction: true, status });
      rmSync(gone.runDir, { recursive: true, force: true });
      const asked = await gone.post(`/runs/${goneId}/comments`, { comments: [question] });
      const refusal = "asking after the run is off: this run's folder is gone";
      expect([asked.status, await askRefusalOf(gone.get, goneId)]).toEqual(
        ended ? [409, refusal] : [201, null],
      );

      const claudeId = `r-cl-${status}`;
      const claude = await seedPrRun(claudeId, claudeId, { interaction: true, status });
      const taken = await claude.post(`/runs/${claudeId}/comments`, { comments: [question] });
      expect([taken.status, await askRefusalOf(claude.get, claudeId)]).toEqual([201, null]);
      const [stored] = await claude.storage.comments.list(claudeId);
      expect(stored?.thread[0]?.runState).toBe(ended ? "finished" : "running");
    },
  );

  test("SC9410: on a going run with interaction on, a PR question reaches the run's agent with its code and no question rules", async () => {
    const { post, storage, calls } = await seedPrRun("r-pr", "pr", {
      interaction: true,
      status: "running",
    });

    const res = await post("/runs/r-pr/comments", { comments: [question] });

    expect(res.status).toBe(201);
    const [stored] = await storage.comments.list("r-pr");
    expect(stored).toMatchObject({ artifactId: null, anchor: code });
    await until(async () => (await statusesOf(storage, "r-pr"))[0] === "delivered");
    expect(await statusesOf(storage, "r-pr")).toEqual(["delivered"]);
    const typed = calls.find((c) => c.startsWith("text:")) ?? "";
    expect(typed).toContain(`app:src/a.ts:3-5 (new side) at ${COMMIT}`);
    expect(typed).toContain("    while (i < 3) i++;");
    expect(typed).not.toContain("This is a question");
    const [delivered] = await eventsOf(storage, "r-pr", "artifact.comment.delivered");
    expect(delivered?.payload).toEqual({ ids: ["c1"], sessions: SESSIONS });
    const [added] = await eventsOf(storage, "r-pr", "artifact.comment.added");
    expect(added?.payload).toMatchObject({ comments: [{ sessions: SESSIONS, anchor: code }] });
  });

  test("a question on a repository is saved with the branch the run works on there, and never goes outdated", async () => {
    const { post, get, storage, calls } = await seedPrRun("r-repo", "repo", {
      interaction: true,
      status: "running",
    });

    const res = await post("/runs/r-repo/comments", {
      comments: [{ place: { repo: "app" }, audience: "agent", kind: "global", text: "Why Zod?" }],
    });

    expect(res.status).toBe(201);
    const { comments } = (await (await get("/runs/r-repo/comments")).json()) as {
      comments: readonly unknown[];
    };
    const anchor = { repo: "app", branch: "feat-x" };
    expect(comments).toEqual([
      expect.objectContaining({ artifactId: null, anchor, outdated: false }),
    ]);
    await until(async () => (await statusesOf(storage, "r-repo"))[0] === "delivered");
    const typed = calls.find((c) => c.startsWith("text:")) ?? "";
    expect(typed).toContain("app");
    expect(typed).toContain("feat-x");
  });

  test("SC9411: a place the run does not have is refused, and a file with no row gets one that its next comment reuses", async () => {
    const { post, storage } = await seedPrRun("r-pr", "pr", {
      interaction: true,
      status: "running",
    });
    const comments = (body: unknown) => post("/runs/r-pr/comments", { comments: [body] });
    const onPlace = (place: unknown) => ({
      place,
      audience: "agent",
      kind: "global",
      text: "x",
    });

    const refused = [
      await comments(onPlace({ artifact: "../state.json" })),
      await comments(onPlace({ repo: "nope" })),
    ];
    expect(refused.map((r) => r.status)).toEqual([400, 400]);
    expect(await Promise.all(refused.map((r) => r.text()))).toEqual([
      "invalid comments",
      "invalid comments",
    ]);
    expect(await storage.comments.list("r-pr")).toEqual([]);

    const phase = onPlace({ artifact: "artifacts/phases/phase-1.md" });
    expect([(await comments(phase)).status, (await comments(phase)).status]).toEqual([201, 201]);
    const rows = (await storage.artifacts.list("r-pr")).filter(
      (r) => r.path === "artifacts/phases/phase-1.md",
    );
    expect(rows).toEqual([
      expect.objectContaining({ nodeRunId: null, type: null, name: null, url: null }),
    ]);
    const rowId = rows[0]?.id ?? "no row";
    expect((await storage.comments.list("r-pr")).map((c) => c.artifactId)).toEqual([rowId, rowId]);
  });
});

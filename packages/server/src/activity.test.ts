import { describe, expect, test } from "bun:test";
import type { Event, JsonValue } from "@yok/sdk";
import { type ActivityItem, listActivity, listJustAnswered } from "./activity.ts";

type Payload = Readonly<Record<string, JsonValue>>;
type Written = Readonly<{ type: string; payload: Payload; nodeId?: string; at?: string }>;

const START = Date.parse("2026-01-01T10:00:00.000Z");
const minute = (n: number): string => new Date(START + n * 60_000).toISOString();

// One event a minute, unless an event names its own time.
const log = (...written: readonly Written[]): readonly Event[] =>
  written.map(({ type, payload, nodeId, at }, i) => ({
    schemaVersion: 1,
    seq: i + 1,
    id: `e${i + 1}`,
    ts: at ?? minute(i),
    type,
    source: "test",
    runId: "r-1",
    payload,
    ...(nodeId === undefined ? {} : { nodeId, nodeRunId: `n-${nodeId}` }),
  }));

const node = (outcome: string, nodeId: string, payload: Payload = {}): Written => ({
  type: `workflow.node.${outcome}`,
  nodeId,
  payload: { nodeType: "agent", ...payload },
});
const started = (nodeId: string, payload: Payload = {}) => node("started", nodeId, payload);
const completed = (nodeId: string, payload: Payload = {}) =>
  node("completed", nodeId, { attempts: 1, ...payload });
const event = (type: string, payload: Payload = {}): Written => ({ type, payload });

const agent = { agent: "claude", sessionId: "s1" };
const RUN = event("workflow.started", { workflow: "quick", inputs: {} });
const ENDED = event("workflow.completed");

const steps = (items: readonly ActivityItem[]) =>
  items.flatMap((item) => (item.kind === "step" ? [item] : []));
const linesOf = (items: readonly ActivityItem[], path: string) =>
  steps(items).find((step) => step.path === path)?.lines ?? [];

describe("steps", () => {
  test("a finished step holds its start, what happened in it and its end, with its summary, files and time", () => {
    const items = listActivity(
      log(
        RUN,
        started("implement", {
          agentState: {
            agent: "claude",
            tier: "deep",
            model: "claude-opus-5-5",
            sessionId: "s1",
            tokens: null,
          },
        }),
        event("workspace.created", {
          layout: "mono",
          branch: "feat-x",
          workspaceDir: "/w",
          repositories: {
            app: {
              name: "app",
              worktreeDir: "/w/app",
              checkoutDir: "/app",
              baseBranch: "main",
              startSha: "a".repeat(40),
            },
          },
        }),
        completed("implement", {
          summary: "Built it.\nTests: 12 passed",
          artifacts: [{ type: "report", path: "artifacts/implementation.md" }],
        }),
        ENDED,
      ),
    );

    expect(items.map(({ kind }) => kind)).toEqual(["run", "step", "run"]);
    const [step] = steps(items);
    expect(step).toMatchObject({
      path: "implement",
      round: null,
      state: "done",
      startedAt: minute(1),
      endedAt: minute(3),
      summary: "Built it.\nTests: 12 passed",
    });
    expect(step?.lines).toHaveLength(3);
    expect(step?.lines[0]).toMatchObject({ at: minute(1), note: "Opus 5.5" });
    expect(step?.lines[1]?.text).toContain("feat-x");
    expect(step?.lines[2]).toMatchObject({
      at: minute(3),
      tookMs: 120_000,
      files: ["artifacts/implementation.md"],
      details: [{ label: null, text: "Built it.\nTests: 12 passed" }],
    });
  });

  test("a finished step names its files and links but no group, and so does one an older yok stored", () => {
    const link = { type: "pull-request", name: "app", url: "https://github.com/o/app/pull/1" };
    const plan = { type: "plan", path: "artifacts/plan.md" };
    const now = [plan, { type: "phases", path: "artifacts/phases/*", title: "Phases" }, link];
    const older = [
      { ...plan, name: "plan" },
      { type: "files", name: "Phases", files: "artifacts/phases/*", internal: true },
      link,
    ];
    for (const artifacts of [now, older]) {
      const items = listActivity(
        log(RUN, started("plan"), completed("plan", { artifacts }), ENDED),
      );
      expect(linesOf(items, "plan").at(-1)).toMatchObject({
        files: ["artifacts/plan.md"],
        links: [{ name: "app", url: link.url }],
      });
    }
  });

  test("a step still going is running with no end, and what happens after a step gets the next one ready", () => {
    const switched = event("workflow.model.applied", {
      requestSeq: 3,
      node: "implement",
      model: "claude-opus-5-5",
      effort: "high",
      applied: true,
    });
    const items = listActivity(
      log(RUN, started("design"), completed("design"), switched, started("implement")),
    );

    expect(steps(items).map(({ path, state, endedAt }) => [path, state, endedAt])).toEqual([
      ["design", "done", minute(2)],
      ["implement", "running", null],
    ]);
    expect(linesOf(items, "implement").map(({ at }) => at)).toEqual([minute(3), minute(4)]);
    expect(linesOf(items, "implement")[0]?.text).toContain("Opus 5.5");
  });

  test("each round of a loop has its own steps, numbered by the loop's round, and the loop has none", () => {
    const inLoop = { parents: ["review-loop"] };
    const skip = { reason: "when-false", proof: { expression: "x", value: false } };
    const items = listActivity(
      log(
        RUN,
        started("review-loop", { nodeType: "loop" }),
        node("skipped", "fix", { ...inLoop, attempts: 0, skip }),
        started("code-review", inLoop),
        completed("code-review", { ...inLoop, output: { verdict: "CHANGES_REQUESTED" } }),
        node("iterated", "review-loop", { nodeType: "loop", iteration: 2, output: {} }),
        started("fix", inLoop),
        completed("fix", inLoop),
        started("code-review", inLoop),
        completed("code-review", { ...inLoop, output: { verdict: "APPROVED" } }),
        completed("review-loop", { nodeType: "loop" }),
      ),
    );

    expect(steps(items).map(({ path, round, state }) => [path, round, state])).toEqual([
      ["review-loop.code-review", 1, "changes"],
      ["review-loop.fix", 2, "done"],
      ["review-loop.code-review", 2, "done"],
    ]);
  });

  test.each([
    [
      "failed",
      { attempts: 1, error: { kind: "exit", message: "No disk space" } },
      "failed",
      "No disk space",
    ],
    ["cancelled", { attempts: 1 }, "stopped", null],
    [
      "skipped",
      { attempts: 0, skip: { reason: "user-skipped", proof: { path: "qa" } } },
      "skipped",
      "skipped by you",
    ],
  ] as const)(
    "a step that %s says so, and why, even when it never started",
    (outcome, payload, state, summary) => {
      const items = listActivity(log(RUN, node(outcome, "qa", payload)));
      expect(steps(items)).toMatchObject([{ path: "qa", state, summary }]);
    },
  );

  test("a step a person skipped in a loop is told, and a loop out of rounds has a line about the run", () => {
    const inLoop = { parents: ["review-loop"] };
    const skip = { reason: "user-skipped", proof: { path: "review-loop.fix" } };
    const error = { kind: "exhausted", message: "3 rounds" };
    const items = listActivity(
      log(
        RUN,
        started("review-loop", { nodeType: "loop" }),
        node("skipped", "fix", { ...inLoop, attempts: 0, skip }),
        node("failed", "review-loop", { nodeType: "loop", attempts: 3, error }),
      ),
    );
    expect(steps(items).map(({ path, state }) => [path, state])).toEqual([
      ["review-loop.fix", "skipped"],
    ]);
    expect(items.map(({ kind }) => kind)).toEqual(["run", "step", "run"]);
  });

  test("qa that found bugs is a failed step, though its stage ended well", () => {
    const items = listActivity(
      log(RUN, started("qa"), completed("qa", { output: { status: "FAIL" } })),
    );
    expect(steps(items)[0]?.state).toBe("failed");
  });

  test("a step whose session died goes on in the same box when it starts again", () => {
    const items = listActivity(
      log(
        RUN,
        started("fix"),
        node("interrupted", "fix", { attempts: 1 }),
        started("fix"),
        completed("fix"),
      ),
    );
    expect(steps(items)).toMatchObject([
      { path: "fix", state: "done", startedAt: minute(1), endedAt: minute(4) },
    ]);
    expect(steps(items)[0]?.lines).toHaveLength(4);
  });

  test("two steps running side by side each end on their own", () => {
    const side = { parents: ["both"] };
    const items = listActivity(
      log(
        RUN,
        started("both", { nodeType: "parallel" }),
        started("a", side),
        started("b", side),
        completed("a", { ...side, summary: "A done" }),
      ),
    );
    expect(steps(items).map(({ path, state, summary }) => [path, state, summary])).toEqual([
      ["both.a", "done", "A done"],
      ["both.b", "running", null],
    ]);
  });
});

test("what a step says of its progress stands in its own box, also while another step runs beside it, and two such lines never become one", () => {
  const side = { parents: ["both"] };
  const says = (nodeId: string, text: string) => node("progressed", nodeId, { text, ...side });
  const { nodeType: _type, ...told } = says("a", "Phase 1 done").payload;
  const progress = (text: string): Written => ({ ...says("a", text), payload: { ...told, text } });
  const items = listActivity(
    log(
      RUN,
      started("both", { nodeType: "parallel" }),
      started("a", side),
      started("b", side),
      progress("Phase 1 done"),
      progress("Phase 1 done"),
    ),
  );
  expect(linesOf(items, "both.a").slice(1)).toMatchObject([
    { icon: "progress", text: "Phase 1 done", count: 1 },
    { icon: "progress", text: "Phase 1 done", count: 1 },
  ]);
  expect(linesOf(items, "both.b")).toHaveLength(1);
});

describe("lines", () => {
  const during = (...inside: readonly Written[]) =>
    linesOf(listActivity(log(RUN, started("design"), ...inside)), "design").slice(1);

  test("work sent back and a passed check go to the step they name, while one started after it is open", () => {
    const input = { nodeRunId: "n-baseline", output: "", artifacts: [] };
    const output = { kind: "error", message: "no report" };
    const check = { verifier: "v", attempt: 1, durationMs: 1, status: "passed", findings: [] };
    const items = listActivity(
      log(
        RUN,
        started("baseline"),
        started("design"),
        event("orchestrate.done", { input, output, status: "rejected" }),
        { ...event("orchestrate.verifier", check), nodeId: "baseline" },
      ),
    );
    expect(steps(items).map(({ path, told }) => [path, told.sentBack])).toEqual([
      ["baseline", true],
      ["design", false],
    ]);
    expect(linesOf(items, "baseline")).toHaveLength(3);
  });

  test("a question and its answer are told with the question's title, and how long the agent waited", () => {
    const question = "Which database should the cards go in?";
    const written = [
      event("agent.question.asked", {
        ...agent,
        toolUseId: "t1",
        questions: [{ question, header: "Database", options: ["A", "B"] }],
      }),
      event("agent.question.answered", {
        ...agent,
        toolUseId: "t1",
        answers: [{ question, answer: "A" }],
      }),
    ];
    const [asked, answered] = during(...written);
    expect(asked).toMatchObject({ icon: "ask", details: [{ label: "Database", text: question }] });
    expect(answered).toMatchObject({
      icon: "person",
      tookMs: 60_000,
      details: [{ label: "Database", text: "A" }],
    });

    const [step] = steps(listActivity(log(RUN, started("design"), ...written)));
    expect(step?.told).toMatchObject({ questions: 1, waitedMs: 60_000 });
  });

  test.each([
    ["sent by u1 on the page names u1", { userId: "u1" }, { userId: "u1" }],
    ["given in the terminal names nobody", {}, null],
  ])("SC8: an answer %s", (_label, sentBy, by) => {
    const answers = [{ question: "Ship it?", answer: "Yes" }];
    const [answered] = during(event("agent.question.answered", { ...agent, answers, ...sentBy }));
    expect(answered).toMatchObject({ icon: "person", by, details: [{ label: null, text: "Yes" }] });
  });

  test("SC9728: a menu closed for a comment is told with the reason and the menu's text", () => {
    const reason = "The comment drops the cache.";
    const menu = " Redis or Postgres?\n ❯ 1. Redis\n   2. Postgres";
    const [closed] = during(event("agent.menu.cancelled", { ids: ["c1"], menu, reason }));
    expect(closed).toMatchObject({
      text: "Closed the agent's menu so it could read a comment",
      details: [{ text: reason }, { text: menu }],
    });
  });

  test("an answer yok gave itself says Auto-answered after 30 min, and names no person", () => {
    const answers = [{ question: "Ship it?", answer: "No one answered in 30 minutes." }];
    const [answered] = during(
      event("agent.question.answered", { ...agent, answers, autoAfterMinutes: 30 }),
    );
    expect(answered).toMatchObject({ icon: "note", text: "Auto-answered after 30 min", by: null });
  });

  test("the same thing over and over is one line with a count, and something between starts the count again", () => {
    const waiting = event("hooks.stop.called", {
      ...agent,
      touchedRun: null,
      decision: "allow",
      reason: "background-task",
      blockStreak: 0,
    });
    const early = event("hooks.stop.called", {
      ...agent,
      touchedRun: true,
      decision: "continue",
      reason: "node-not-done",
      blockStreak: 1,
    });
    expect(
      during(waiting, waiting, waiting, early, waiting).map(({ at, count }) => [at, count]),
    ).toEqual([
      [minute(2), 3],
      [minute(5), 1],
      [minute(6), 1],
    ]);
  });

  test("a usage limit says when yok carries on, and marks the step", () => {
    const written = [
      event("agent.limit.reached", { ...agent, error: "rate_limit", message: "resets 4:10am" }),
      event("agent.limit.waiting", {
        sessionId: "s1",
        limitEventId: "e3",
        resumeAt: minute(90),
        from: "message",
      }),
    ];
    expect(during(...written)).toMatchObject([
      { icon: "warn", until: minute(90), details: [{ text: "resets 4:10am" }] },
    ]);
    expect(steps(listActivity(log(RUN, started("design"), ...written)))[0]?.told.hitLimit).toBe(
      true,
    );
  });

  test("an error, and a limit hit twice in a row, say when yok carries on after the last one", () => {
    const again = (name: string, id: string, resumeAt: string): readonly Written[] => {
      const field = name === "limit" ? { limitEventId: id, from: "message" } : { errorEventId: id };
      return [
        event(`agent.${name}.reached`, { ...agent, error: "e" }),
        event(`agent.${name}.waiting`, {
          sessionId: "s1",
          ...field,
          ...(name === "error" ? { error: "e" } : {}),
          resumeAt,
        }),
      ];
    };
    expect(
      during(
        ...again("limit", "e3", minute(30)),
        ...again("limit", "e5", minute(60)),
        ...again("error", "e7", minute(90)),
      ).map(({ count, until }) => [count, until]),
    ).toEqual([
      [2, minute(60)],
      [1, minute(90)],
    ]);
  });

  test("work yok sent back names what was wrong with it, and work it took says nothing", () => {
    const input = { nodeRunId: "n-design", output: "", artifacts: [] };
    const message = JSON.stringify({
      kind: "validation",
      issues: [
        {
          kind: "verifier",
          verifier: "report-shape",
          findings: [{ message: "no scenario is a primary journey" }],
        },
      ],
    });
    const report = { nodeRunId: "n-design", nodeId: "design", status: "completed", attempts: 1 };
    const lines = during(
      event("orchestrate.done", { input, output: { kind: "error", message }, status: "rejected" }),
      event("orchestrate.done", { input, output: report, status: "completed" }),
    );
    expect(lines).toMatchObject([
      { icon: "warn", details: [{ text: "no scenario is a primary journey" }] },
    ]);
  });

  test("a chat that refuses yok's messages is told once in a run", () => {
    const failed = event("subscriber.called", {
      subscriber: "notifier",
      eventId: "e1",
      eventSeq: 1,
      eventType: "workflow.started",
      blocking: false,
      status: "failed",
      durationMs: 1,
      error: { kind: "exception", message: "slack chat.postMessage failed: invalid_auth" },
    });
    const items = listActivity(
      log(RUN, failed, started("design"), failed, completed("design"), failed),
    );
    expect(
      items
        .flatMap((item) => (item.kind === "run" ? [] : item.lines))
        .filter(({ icon }) => icon === "warn"),
    ).toHaveLength(1);
  });

  test("a comment says who wrote it and where, an agent's reply follows it, and an approval is no comment", () => {
    const written = [
      event("artifact.comment.added", {
        comments: [
          {
            id: "c1",
            kind: "comment",
            text: "Why?",
            file: "artifacts/design.md",
            platform: "yok",
            audience: "agent",
            userId: "u1",
          },
        ],
      }),
      event("artifact.comment.replied", {
        id: "c1",
        by: "agent",
        status: "answered",
        text: "Because.",
        file: "artifacts/design.md",
        platform: "yok",
      }),
      event("artifact.comment.added", {
        comments: [
          {
            id: "c2",
            kind: "approve",
            text: "Approved",
            file: "artifacts/design.md",
            platform: "yok",
          },
        ],
      }),
    ];
    const lines = during(...written);
    expect(lines).toMatchObject([
      { icon: "person", by: { userId: "u1" }, details: [{ text: "Why?" }] },
      { icon: "note", by: null, details: [{ text: "Because." }] },
      { icon: "person", by: { userId: null }, details: [] },
    ]);
    expect(lines[0]?.text).toContain("design.md");
    expect(steps(listActivity(log(RUN, started("design"), ...written)))[0]?.told.comments).toBe(1);
  });

  test.each([
    ["a repository", "global", { repo: "app", branch: "feat-x" }, "app:feat-x"],
    [
      "a file of its code",
      "global",
      { repo: "app", path: "src/a.ts", commit: "a".repeat(40) },
      "a.ts",
    ],
    ["the run", "global", undefined, "the run"],
  ] as const)("a comment on %s names it", (_label, kind, anchor, name) => {
    const at = anchor === undefined ? {} : { anchor };
    const comment = { id: "c1", kind, text: "Why?", platform: "yok", audience: "agent", ...at };
    const reply = {
      id: "c1",
      by: "agent",
      status: "answered",
      text: "So.",
      platform: "yok",
      ...at,
    };
    const lines = during(
      event("artifact.comment.added", { comments: [comment] }),
      event("artifact.comment.replied", reply),
    );
    expect(lines.map(({ text }) => text.includes(name))).toEqual([true, true]);
  });

  test("pressing Start says who started how many changes", () => {
    const requests = ["request c1 0", "request c3 2"];
    expect(during(event("artifact.comment.started", { requests, userId: "u1" }))).toMatchObject([
      { icon: "person", by: { userId: "u1" }, text: "started 2 changes" },
    ]);
  });

  test("comments and an approval sent together are told one by one", () => {
    const at = { platform: "yok", file: "artifacts/design.md" };
    const lines = during(
      event("artifact.comment.added", {
        comments: [
          { id: "c1", kind: "comment", text: "One", ...at },
          { id: "c2", kind: "comment", text: "Two", ...at },
          { id: "c3", kind: "approve", text: "Approved", ...at },
        ],
      }),
    );
    expect(lines.map(({ details }) => details.map(({ text }) => text))).toEqual([
      ["One"],
      ["Two"],
      [],
    ]);
  });

  test("comments one person left on GitHub are one line, and those from before the run are left out", () => {
    const github = (id: string, createdAt: string) =>
      event("artifact.comment.added", {
        comments: [
          {
            id,
            kind: "comment",
            platform: "github",
            audience: "team",
            author: "octo",
            createdAt,
            file: "https://github.com/o/r/pull/7",
          },
        ],
      });
    const lines = during(github("1", minute(-60)), github("2", minute(1)), github("3", minute(2)));
    expect(lines).toMatchObject([{ at: minute(1), count: 2 }]);
    expect(lines[0]?.text).toContain("octo");
  });

  test("yok's own calls, and an event it cannot read, leave no line", () => {
    expect(
      during(
        event("orchestrate.next", { input: {}, output: {} }),
        event("agent.question.asked", { wrong: true }),
        event("custom.demo.ping", {}),
        event("constructor", {}),
      ),
    ).toEqual([]);
  });
});

describe("what was just answered", () => {
  const answers = [{ question: "Ship it?", answer: "Yes" }];
  const ASKED = event("agent.question.asked", {
    ...agent,
    toolUseId: "t1",
    questions: [{ question: "Ship it?", options: ["Yes", "No"] }],
  });
  const ANSWERED = event("agent.question.answered", { ...agent, toolUseId: "t1", answers });
  const failed = { attempts: 1, error: { kind: "exit", message: "no" } };
  const newer = { ...agent, toolUseId: "t2", questions: [{ question: "Now?", options: ["Yes"] }] };

  test.each([
    ["an answer last shows", [ASKED, ANSWERED], answers],
    [
      "an answer yok gave itself does not show, as nobody answered",
      [ASKED, event("agent.question.answered", { ...agent, answers, autoAfterMinutes: 30 })],
      [],
    ],
    [
      "an answer shows after the step tells its progress",
      [ASKED, ANSWERED, node("progressed", "implement", { text: "Halfway" })],
      answers,
    ],
    [
      "an answer goes once a step completes",
      [ASKED, ANSWERED, completed("implement"), started("qa")],
      [],
    ],
    [
      "an answer goes once a step fails",
      [ASKED, ANSWERED, node("failed", "implement", failed)],
      [],
    ],
    [
      "an answer goes once the agent asks again",
      [ASKED, ANSWERED, event("agent.question.asked", newer)],
      [],
    ],
    ["an open question has no answer", [ASKED], []],
    ["an answer given once the run is over never shows", [ENDED, ASKED, ANSWERED], []],
    [
      "an answer shows in a run that was picked up again",
      [ENDED, event("workflow.resumed"), ASKED, ANSWERED],
      answers,
    ],
  ])("SC14: %s", (_label, after, shown) => {
    expect(listJustAnswered(log(RUN, started("implement"), ...after))).toEqual(shown);
  });
});

test("what people write once a run is over stands apart, after its end", () => {
  const items = listActivity(
    log(
      RUN,
      started("design"),
      completed("design"),
      ENDED,
      event("artifact.comment.added", {
        comments: [{ id: "c1", kind: "global", text: "Nice", platform: "yok", audience: "team" }],
      }),
    ),
  );
  expect(items.map(({ kind }) => kind)).toEqual(["run", "step", "run", "rest"]);
  expect(items.at(-1)).toMatchObject({
    isOver: true,
    lines: [{ details: [{ text: "Nice" }] }],
    told: { comments: 1 },
  });
});

test("a comment on a stopped run stands after its end, and the step goes on in its own box once the run is picked up again", () => {
  const asked = (text: string) =>
    event("artifact.comment.added", {
      comments: [{ id: text, kind: "global", text, platform: "yok", audience: "agent" }],
    });
  const items = listActivity(
    log(
      RUN,
      started("implement"),
      node("interrupted", "implement"),
      event("workflow.cancelled"),
      asked("Why?"),
      event("workflow.resumed"),
      started("implement"),
      asked("And now?"),
    ),
  );
  expect(
    items.map((item) => (item.kind === "run" ? "run" : [item.kind, item.told.comments])),
  ).toEqual(["run", ["step", 1], "run", ["rest", 1], "run"]);
});

test("a comment on a finished run that was picked up again is not one from after its end", () => {
  const comments = [{ id: "c", kind: "global", text: "Hi", platform: "yok", audience: "agent" }];
  const items = listActivity(
    log(RUN, ENDED, event("workflow.resumed"), event("artifact.comment.added", { comments })),
  );
  expect(items.at(-1)).toMatchObject({ kind: "rest", isOver: false });
});

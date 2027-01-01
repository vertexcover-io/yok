import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { EmitInput, Event, emitRunEvent, JsonValue, NodeRun, RunRef, State } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import {
  callSlack,
  createSlackNotifier,
  describeEvent,
  findMissingNotifierKeys,
  formatSlackText,
  type INotifier,
  type Notice,
  notify,
  type OpenNotifier,
  openNotifier,
  redactTokens,
} from "./notifier.ts";

const state: State = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-demo",
  runName: "demo",
  runDir: "/work/.yok/demo",
  version: "2.0.0",
  workflow: { name: "task", path: "workflow.yaml" },
  input: { prompt: "fix it" },
  scope: null,
  startedAt: "2026-10-02T10:00:00Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: { type: "mono", path: "/work", repositories: {} },
  tiers: null,
  nodeRuns: {},
  activeSessions: [],
  eventHandlers: {},
  subscribers: {},
};

const nodeRun = (nodeRunId: string, extra: Partial<NodeRun> = {}): NodeRun => ({
  nodeRunId,
  nodeType: "agent",
  status: "completed",
  startedAt: "2026-10-02T10:00:00Z",
  completedAt: "2026-10-02T10:30:00Z",
  artifacts: [],
  notify: true,
  ...extra,
});

const PR = {
  type: "pull-request",
  name: "lydia",
  url: "https://github.com/refrens/lydia/pull/5442",
} as const;

// A run that took 2h 17m: design wrote a file, a loop ran qa twice, pr opened a PR.
const finished: State = {
  ...state,
  status: "completed",
  completedAt: "2026-10-02T12:17:00Z",
  nodeRuns: {
    "create-workspace": nodeRun("cw-1", { notify: false, summary: "Made the worktree." }),
    design: nodeRun("design-1", {
      summary: "Chose two buttons.",
      artifacts: [
        { type: "design", path: "artifacts/design.md" },
        { type: "shots", path: "artifacts/shots/*", title: "Screenshots" },
      ],
    }),
    "qa-loop": nodeRun("loop-1", {
      nodeType: "loop",
      iteration: 2,
      notify: undefined,
      nodes: { qa: nodeRun("qa-2", { summary: "QA passed on round 2." }) },
    }),
    pr: nodeRun("pr-1", {
      completedAt: "2026-10-02T12:10:00Z",
      summary: "Opened a PR in lydia.\nlydia: 2 files changed",
      artifacts: [PR],
    }),
    retro: nodeRun("retro-1", { completedAt: "2026-10-02T12:16:00Z", notify: false }),
  },
};

const failedBuild: State = {
  ...state,
  status: "failed",
  completedAt: "2026-10-02T10:12:00Z",
  nodeRuns: {
    build: nodeRun("build-1", {
      nodeType: "exec",
      status: "failed",
      completedAt: "2026-10-02T10:01:00Z",
      output: { kind: "exit", message: "tsc exit 2\nsrc/a.ts(1,1): error" },
    }),
    retro: nodeRun("retro-1", {
      status: "failed",
      completedAt: "2026-10-02T10:11:00Z",
      output: { kind: "exception", message: "retro broke" },
    }),
  },
};

// design is the node the agent works on now.
const openDesign: State = {
  ...state,
  nodeRuns: { design: nodeRun("design-1", { status: "running", completedAt: null }) },
};

const withTimeout = (questionTimeout: number): State => ({
  ...openDesign,
  policies: { values: { interaction: true, learning: true, questionTimeout }, sources: {} },
});

const openQa: State = {
  ...state,
  nodeRuns: {
    "qa-loop": nodeRun("loop-1", {
      nodeType: "loop",
      status: "running",
      iteration: 3,
      nodes: { qa: nodeRun("qa-3", { status: "running", completedAt: null }) },
    }),
  },
};

const event = (type: string, payload: JsonValue = {}, nodeId?: string): Event => ({
  schemaVersion: 1,
  seq: 1,
  id: "evt-1",
  ts: "2026-10-02T10:00:00Z",
  type,
  source: "test",
  runId: "r-demo",
  payload,
  ...(nodeId === undefined ? {} : { nodeId, nodeRunId: `${nodeId}-1` }),
});

const notice = (title: string, extra: Partial<Notice> = {}): Notice => ({
  title,
  body: "",
  mention: false,
  files: [],
  ...extra,
});

describe("describeEvent", () => {
  test.each([
    [
      "the run's start shows the prompt, not the run name",
      event("workflow.started"),
      state,
      notice("Yok run started", { mention: true, body: "fix it" }),
    ],
    [
      "a node that posts starts with one line",
      event("workflow.node.started", { nodeType: "agent", notify: true }, "design"),
      state,
      notice("▶ design · started"),
    ],
    [
      "a node inside a loop names the loop and its round",
      event(
        "workflow.node.started",
        { nodeType: "agent", notify: true, parents: ["qa-loop"] },
        "qa",
      ),
      openQa,
      notice("▶ qa-loop › qa · round 3 · started"),
    ],
    [
      "a node ends with its summary, its links and its files",
      event("workflow.node.completed", { nodeType: "agent", attempts: 1 }, "design"),
      finished,
      notice("✓ design · done", { body: "Chose two buttons.", files: ["artifacts/design.md"] }),
    ],
    [
      "a link artifact shows as name and url",
      event("workflow.node.completed", { nodeType: "agent", attempts: 1 }, "pr"),
      finished,
      notice("✓ pr · done", {
        body: "Opened a PR in lydia.\nlydia: 2 files changed\nlydia · https://github.com/refrens/lydia/pull/5442",
      }),
    ],
    [
      "a question names the open node and where to answer",
      event("agent.question.asked", {
        agent: "claude",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        questions: [{ question: "Ship it?", options: ["Yes", "No"] }],
      }),
      openDesign,
      notice("❓ Waiting for you at design", {
        mention: true,
        body: "*Ship it?*\n• Yes\n• No\n\n_Answer in the session._",
      }),
    ],
    [
      "a question Claude asked at 10:00 in a run with a 30 minute timeout says when yok will reply",
      event("agent.question.asked", {
        agent: "claude",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        questions: [{ question: "Ship it?", options: ["Yes", "No"] }],
      }),
      withTimeout(30),
      notice("❓ Waiting for you at design", {
        mention: true,
        body: "*Ship it?*\n• Yes\n• No\n\n_Answer in the session. If nobody does, yok replies in 30 min, at 10:30 UTC._",
      }),
    ],
    [
      "a question pi asked promises no reply, since the timeout does not cover pi",
      event("agent.question.asked", {
        agent: "pi",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        questions: [{ question: "Ship it?", options: ["Yes"] }],
      }),
      withTimeout(30),
      notice("❓ Waiting for you at design", {
        mention: true,
        body: "*Ship it?*\n• Yes\n\n_Answer in the session._",
      }),
    ],
    [
      "an answer yok gave itself says so, names the questions, and pings nobody",
      event("agent.question.answered", {
        agent: "claude",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        answers: [
          { question: "Ship it?", answer: "No one answered in 30 minutes." },
          { question: "Which table?", answer: "No one answered in 30 minutes." },
        ],
        autoAfterMinutes: 30,
      }),
      withTimeout(30),
      notice("Auto-answered after 30 min at design", { body: "• Ship it?\n• Which table?" }),
    ],
    [
      "SC1, SC716: a design waiting for approval tags the user and says where to approve, and uploads design.md",
      event("artifact.approval.requested", { path: "artifacts/design.md" }, "design"),
      openDesign,
      notice("Design ready for approval", {
        mention: true,
        body: "_Approve in the viewer, or type approve in the session._",
        files: ["artifacts/design.md"],
      }),
    ],
    [
      "SC2, SC716: a plan waiting for approval reads Plan, and uploads plan.md",
      event("artifact.approval.requested", { path: "artifacts/plan.md" }, "design"),
      openDesign,
      notice("Plan ready for approval", {
        mention: true,
        body: "_Approve in the viewer, or type approve in the session._",
        files: ["artifacts/plan.md"],
      }),
    ],
    [
      "SC2, SC716: a plan.html waiting for approval also reads Plan, whatever the extension, and uploads plan.html",
      event("artifact.approval.requested", { path: "artifacts/plan.html" }, "design"),
      openDesign,
      notice("Plan ready for approval", {
        mention: true,
        body: "_Approve in the viewer, or type approve in the session._",
        files: ["artifacts/plan.html"],
      }),
    ],
    [
      "SC3, SC716: any other file waiting for approval is named by its file name, and uploads factors.md",
      event("artifact.approval.requested", { path: "artifacts/factors.md" }, "design"),
      openDesign,
      notice("factors.md ready for approval", {
        mention: true,
        body: "_Approve in the viewer, or type approve in the session._",
        files: ["artifacts/factors.md"],
      }),
    ],
    [
      "SC3, SC716: a file named after an Object property, constructor.md, is still named by its file name, and uploads constructor.md",
      event("artifact.approval.requested", { path: "artifacts/constructor.md" }, "design"),
      openDesign,
      notice("constructor.md ready for approval", {
        mention: true,
        body: "_Approve in the viewer, or type approve in the session._",
        files: ["artifacts/constructor.md"],
      }),
    ],
    [
      "SC814: the run's end shows the duration, the whole last summary, every link and ends with the resume line",
      event("workflow.completed"),
      finished,
      notice("✅ Run complete · 2h 17m", {
        mention: true,
        body: "Opened a PR in lydia.\nlydia: 2 files changed\nlydia · https://github.com/refrens/lydia/pull/5442\nRun demo completed. Resume it with: yok resume demo",
      }),
    ],
    [
      "SC814: a failed run names the first failed node, the first line of its error, then the retry line",
      event("workflow.failed"),
      failedBuild,
      notice("❌ Run failed at build · 12m", {
        mention: true,
        body: "tsc exit 2\nRun demo failed. Retry it from the failed step with: yok retry demo",
      }),
    ],
    [
      "a stuck agent names the open node and what to do",
      event("agent.stuck", { agent: "claude", sessionId: "s-1" }),
      openDesign,
      notice("⚠️ Agent stuck at design", {
        mention: true,
        body: "The agent stopped twice with the node still open. Open the session and tell it to go on.",
      }),
    ],
    [
      "an input box yok could not reach pings, naming the step in the title and the line to type in the body",
      event("agent.input.unreachable", {
        agent: "claude",
        sessionId: "s-1",
        step: "compact-before-fix",
        line: "/yok:orchestrate --resume feat-x",
      }),
      openDesign,
      notice("⚠ Agent blocked at compact-before-fix — Could not reach Claude's input box", {
        mention: true,
        body: "Claude's input box did not show, so yok typed nothing. Open the session, close whatever covers Claude's input box, and type /yok:orchestrate --resume feat-x.",
      }),
    ],
    [
      "an API stop names the node, the error and what to do",
      event("agent.stopped", {
        agent: "claude",
        sessionId: "s-1",
        error: "billing_error",
        message: "Credit balance too low",
      }),
      openDesign,
      notice("⛔ Agent stopped at design · billing_error", {
        mention: true,
        body: "Credit balance too low\nFix the cause, then resume the session.",
      }),
    ],
    [
      "a rate limit pings, with the node and when it resumes",
      event("agent.limit.waiting", {
        sessionId: "s-1",
        limitEventId: "e-1",
        resumeAt: "2026-10-02T15:00:00.000Z",
        from: "message",
      }),
      openQa,
      notice("⏸ Rate limit at qa-loop › qa · round 3 · resumes at 15:00 UTC", {
        mention: true,
        body: "The run goes on by itself. Nothing to do.",
      }),
    ],
    [
      "the end of a rate limit says which node resumes",
      event("agent.limit.resumed"),
      openDesign,
      notice("▶ Rate limit over · resuming design"),
    ],
    [
      "a blocked run names the stage and what it needs",
      event("workflow.blocked", { nodeId: "plan", stage: "planning", missing: ["design"] }),
      state,
      notice("Run blocked · planning needs design", { mention: true }),
    ],
    [
      "a failed subscriber names itself and the event",
      event("subscriber.called", {
        subscriber: "asana",
        eventType: "workflow.started",
        status: "failed",
        error: { kind: "threw", message: "401" },
      }),
      state,
      notice("Subscriber asana failed on workflow.started", { body: "401" }),
    ],
  ])("%s", (_label, stored, at, expected) => {
    expect(describeEvent(stored, at)).toEqual(expected);
  });

  test.each(["parallel", "group"] as const)(
    "a question names the open node inside a running %s, not the container",
    (nodeType) => {
      const inside: State = {
        ...state,
        nodeRuns: {
          prep: nodeRun("prep-1", {
            nodeType,
            status: "running",
            completedAt: null,
            nodes: { design: nodeRun("design-1", { status: "running", completedAt: null }) },
          }),
        },
      };
      const asked = event("agent.question.asked", {
        agent: "claude",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        questions: [{ question: "Ship it?", options: ["Yes"] }],
      });
      expect(describeEvent(asked, inside)?.title).toBe("❓ Waiting for you at design");
    },
  );

  test.each([
    [
      "a quiet node's start",
      event("workflow.node.started", { nodeType: "agent", notify: false }, "baseline"),
      state,
    ],
    [
      "a loop's start, which only holds other nodes",
      event("workflow.node.started", { nodeType: "loop" }, "qa-loop"),
      state,
    ],
    [
      "a quiet node's end",
      event("workflow.node.completed", { nodeType: "agent", attempts: 1 }, "create-workspace"),
      finished,
    ],
    [
      "a loop's end",
      event("workflow.node.completed", { nodeType: "loop", attempts: 1 }, "qa-loop"),
      finished,
    ],
    [
      "a skipped node",
      event("workflow.node.skipped", { nodeType: "agent", attempts: 0, skip: {} }, "qa"),
      state,
    ],
    [
      "a person's answer",
      event("agent.question.answered", {
        agent: "claude",
        sessionId: "s-1",
        answers: [{ question: "Ship it?", answer: "Yes" }],
      }),
      state,
    ],
    ["a loop's next round", event("workflow.node.iterated", { iteration: 2 }, "qa-loop"), state],
    [
      "a subscriber call that went fine",
      event("subscriber.called", {
        subscriber: "asana",
        eventType: "workflow.started",
        status: "ok",
      }),
      state,
    ],
    [
      "a failed call of the notifier itself",
      event("subscriber.called", {
        subscriber: "notifier",
        eventType: "workflow.started",
        status: "failed",
        error: { kind: "threw", message: "no token" },
      }),
      state,
    ],
    [
      "SC4: an approval granted by the interaction policy",
      event("policy.applied", {
        policy: "interaction",
        effect: "auto-approved",
        nodeId: "design",
        path: "artifacts/design.md",
      }),
      openDesign,
    ],
    [
      "SC318: an approval the person granted, since only the request posts",
      event("artifact.approval.granted", { path: "artifacts/design.md" }, "design"),
      openDesign,
    ],
    [
      "SC14: an API error that may pass",
      event("agent.error.reached", { agent: "claude", sessionId: "s-1", error: "server_error" }),
      state,
    ],
    [
      "SC14: an API-error wait",
      event("agent.error.waiting", {
        sessionId: "s-1",
        errorEventId: "e-1",
        error: "server_error",
        resumeAt: "2026-09-26T14:00:00Z",
      }),
      state,
    ],
    [
      "SC14: an API-error retry",
      event("agent.error.resumed", { sessionId: "s-1", errorEventId: "e-1" }),
      state,
    ],
  ])("%s posts nothing", (_label, stored, at) => {
    expect(describeEvent(stored, at)).toBeUndefined();
  });
});

const titled = (extra: Partial<Notice> = {}): Notice => ({
  title: "Title",
  body: "",
  mention: false,
  files: [],
  ...extra,
});

describe("formatSlackText", () => {
  test.each([
    ["a mention with member U1", titled({ mention: true }), "U1", "<@U1> *Title*"],
    ["a mention without a member", titled({ mention: true }), undefined, "*Title*"],
    ["no mention with member U1", titled(), "U1", "*Title*"],
    ["a body", titled({ body: "fix it" }), undefined, "*Title*\nfix it"],
  ])(
    "SC205: %s puts the member's mention only where the notice asks for it",
    (_label, given, memberId, expected) => {
      expect(formatSlackText(given, memberId)).toBe(expected);
    },
  );

  test("a title and body holding <!channel>, a disguised link and & are escaped, and the member's mention is kept", () => {
    const notice = titled({
      title: "Waiting <!channel>",
      body: "Ping <!channel> & see <https://x|y>",
      mention: true,
    });

    expect(formatSlackText(notice, "U1")).toBe(
      "<@U1> *Waiting &lt;!channel&gt;*\nPing &lt;!channel&gt; &amp; see &lt;https://x|y&gt;",
    );
  });
});

type Sent = Readonly<{ url: string; body: RequestInit["body"] }>;

// Answers each Slack method with the reply given for it, and records every request.
const fakeSlack = (
  replies: Readonly<Record<string, object | string>>,
  statuses: Readonly<Record<string, number>> = {},
) => {
  const sent: Sent[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    sent.push({ url, body: init.body });
    const method = url.split("/").pop() ?? "";
    return Response.json(replies[method] ?? { ok: true }, { status: statuses[method] ?? 200 });
  };
  const notifier = createSlackNotifier({
    token: "xoxb-test",
    channel: "C1",
    memberId: undefined,
    fetch,
  });
  return { sent, notifier };
};

const formOf = (request: Sent | undefined): Readonly<Record<string, string>> =>
  Object.fromEntries(new URLSearchParams(String(request?.body ?? "")));

describe("createSlackNotifier", () => {
  test.each([
    ["with no thread sends no thread_ts and resolves to the reply's ts", undefined, {}, "171.1"],
    [
      "into thread 171.1 sends thread_ts=171.1 and resolves to 171.1",
      "171.1",
      { thread_ts: "171.1" },
      "171.1",
    ],
  ])("SC206: a post %s", async (_label, thread, extra, expected) => {
    const slack = fakeSlack({
      "chat.postMessage": { ok: true, ts: thread === undefined ? "171.1" : "172.2" },
    });

    const threadId = await slack.notifier.post(titled(), thread);

    expect(threadId).toBe(expected);
    expect(slack.sent[0]?.url).toBe("https://slack.com/api/chat.postMessage");
    expect(formOf(slack.sent[0])).toEqual({ channel: "C1", text: "*Title*", ...extra });
  });

  test("SC206: a reply of ok false rejects with Slack's error", async () => {
    const slack = fakeSlack({ "chat.postMessage": { ok: false, error: "channel_not_found" } });

    await expect(slack.notifier.post(titled(), undefined)).rejects.toThrow(
      "slack chat.postMessage failed: channel_not_found",
    );
  });

  test("SC206, SC11: an upload asks for a URL, posts the bytes to it, then completes into thread 171.1, and reports uploaded", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "notifier-")), "design.md");
    await writeFile(file, "# Design");
    const slack = fakeSlack({
      "files.getUploadURLExternal": {
        ok: true,
        upload_url: "https://files.test/up",
        file_id: "F1",
      },
    });

    const outcome = await slack.notifier.upload(file, "171.1");

    expect(outcome).toBe("uploaded");
    expect(slack.sent.map((request) => request.url)).toEqual([
      "https://slack.com/api/files.getUploadURLExternal",
      "https://files.test/up",
      "https://slack.com/api/files.completeUploadExternal",
    ]);
    expect(formOf(slack.sent[0])).toEqual({ filename: "design.md", length: "8" });
    expect(await new Response(slack.sent[1]?.body).text()).toBe("# Design");
    expect(formOf(slack.sent[2])).toEqual({
      files: JSON.stringify([{ id: "F1", title: "design.md" }]),
      channel_id: "C1",
      thread_ts: "171.1",
    });
  });

  test("an upload hands Slack the file as a lazy blob, so a large file is never buffered in memory", async () => {
    const file = join(await mkdtemp(join(tmpdir(), "notifier-")), "big.mp4");
    await writeFile(file, "video");
    const slack = fakeSlack({
      "files.getUploadURLExternal": {
        ok: true,
        upload_url: "https://files.test/up",
        file_id: "F1",
      },
    });

    await slack.notifier.upload(file, "171.1");

    expect(formOf(slack.sent[0])).toEqual({ filename: "big.mp4", length: "5" });
    expect(slack.sent[1]?.body).toBeInstanceOf(Blob);
  });

  const bigFile = async () => {
    const file = join(await mkdtemp(join(tmpdir(), "notifier-")), "big.html");
    await writeFile(file, "x");
    return file;
  };

  const API_URL = "https://slack.com/api/files.getUploadURLExternal";
  const UPLOAD_OK = {
    ok: true,
    upload_url: "https://files.test/up",
    file_id: "F1",
  };

  test.each<[string, Record<string, object | string>, Record<string, number>, string[]]>([
    [
      "SC8: Slack's workspace size restriction",
      { "files.getUploadURLExternal": { ok: false, error: "file_upload_size_restricted" } },
      {},
      [API_URL],
    ],
    [
      "SC9: an upload URL answering 413",
      { "files.getUploadURLExternal": UPLOAD_OK },
      { up: 413 },
      [API_URL, "https://files.test/up"],
    ],
    [
      "an upload URL answering 400 invalid length, Slack's refusal over its 1 GB limit,",
      { "files.getUploadURLExternal": UPLOAD_OK, up: "invalid length" },
      { up: 400 },
      [API_URL, "https://files.test/up"],
    ],
  ])("%s turns an upload into too-large", async (_, responses, statuses, urls) => {
    const slack = fakeSlack(responses, statuses);

    const outcome = await slack.notifier.upload(await bigFile(), "171.1");

    expect(outcome).toBe("too-large");
    expect(slack.sent.map((request) => request.url)).toEqual(urls);
  });

  test("an upload the deadline cuts off is cancelled and turns into too-slow", async () => {
    const deadline = new AbortController();
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      if (url.endsWith("getUploadURLExternal"))
        return Response.json({ ok: true, upload_url: "https://files.test/up", file_id: "F1" });
      return new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      );
    };
    const notifier = createSlackNotifier({ token: "x", channel: "C1", memberId: undefined, fetch });

    const outcome = notifier.upload(await bigFile(), "171.1", deadline.signal);
    setTimeout(() => deadline.abort(new DOMException("deadline", "TimeoutError")), 5);

    expect(await outcome).toBe("too-slow");
  });

  test.each<[string, Record<string, object | string>, Record<string, number>, string]>([
    [
      "an upload URL answering 400 for another reason",
      { "files.getUploadURLExternal": UPLOAD_OK, up: "bad request" },
      { up: 400 },
      "slack file upload failed: 400",
    ],
    [
      "SC10: any other Slack refusal",
      { "files.getUploadURLExternal": { ok: false, error: "not_in_channel" } },
      {},
      "slack files.getUploadURLExternal failed: not_in_channel",
    ],
  ])("%s still fails the upload", async (_, responses, statuses, message) => {
    const slack = fakeSlack(responses, statuses);

    await expect(slack.notifier.upload(await bigFile(), "171.1")).rejects.toThrow(message);
  });
});

describe("the notifier's Slack variables", () => {
  const SLACK_KEYS = ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"];
  test.each([
    [
      "SC207: only SLACK_CHANNEL_ID fails to open the notifier, naming SLACK_BOT_TOKEN",
      { SLACK_CHANNEL_ID: "C1" },
      ["SLACK_BOT_TOKEN"],
    ],
    [
      "SLACK_BOT_TOKEN and SLACK_CHANNEL_ID open the notifier with nothing missing",
      { SLACK_BOT_TOKEN: "xoxb-test", SLACK_CHANNEL_ID: "C1" },
      [],
    ],
  ])("an env holding %s", (_label, env, missing) => {
    const opened = openNotifier("slack", env);

    expect(opened.ok ? [] : SLACK_KEYS.filter((key) => opened.error.includes(key))).toEqual(
      missing,
    );
    expect(findMissingNotifierKeys(env)).toEqual(missing);
  });
});

// An opener whose notifier records what it was asked to do and starts thread 171.1.
const fakeOpener = (refused: readonly string[] = [], slow: readonly string[] = []) => {
  const opened: string[] = [];
  const envs: Readonly<Record<string, string | undefined>>[] = [];
  const posts: (string | undefined)[] = [];
  const notices: Notice[] = [];
  const uploads: (readonly [string, string])[] = [];
  const deadlines: (AbortSignal | undefined)[] = [];
  const notifier: INotifier = {
    post: async (posted, threadId) => {
      posts.push(threadId);
      notices.push(posted);
      return threadId ?? "171.1";
    },
    upload: async (file, threadId, deadline) => {
      uploads.push([file, threadId]);
      deadlines.push(deadline);
      if (slow.includes(basename(file))) return "too-slow";
      return refused.includes(basename(file)) ? "too-large" : "uploaded";
    },
  };
  const open: OpenNotifier = (type, env = {}) => {
    opened.push(type);
    envs.push(env);
    return { ok: true, value: notifier };
  };
  return { calls: { opened, envs, posts, notices, uploads, deadlines }, open };
};

const inThread171: State = { ...state, notification: { provider: "slack", threadId: "171.1" } };

const run: RunRef = { id: "r-demo", cwd: "/work", name: "demo" };

// Collects the events notify stores instead of writing a run folder.
const fakeRecorder = () => {
  const recorded: EmitInput[] = [];
  const record: typeof emitRunEvent = async (_run, input) => {
    recorded.push(input);
    return { ok: true, value: event(input.type, input.payload) };
  };
  return { recorded, record };
};

describe("notify", () => {
  test("SC210: the first post opens thread 171.1 and records it; the next post replies in it and records nothing", async () => {
    const { calls, open } = fakeOpener();
    const { recorded, record } = fakeRecorder();

    const first = await notify(
      "slack",
      { event: event("workflow.started"), state, run },
      open,
      record,
      undefined,
    );
    const second = await notify(
      "slack",
      {
        event: event("workflow.node.started", { nodeType: "agent", notify: true }, "design"),
        state: inThread171,
        run,
      },
      open,
      record,
      undefined,
    );

    expect(first).toEqual({ threadId: "171.1" });
    expect(second).toEqual({ threadId: "171.1" });
    expect(calls.posts).toEqual([undefined, "171.1"]);
    expect(calls.opened).toEqual(["slack", "slack"]);
    expect(recorded).toEqual([
      {
        type: "notification.thread.started",
        source: "notifier",
        payload: { provider: "slack", threadId: "171.1" },
      },
    ]);
  });

  test("SC917: a run whose thread names channel C1 and requester U7 opens the notifier with them over the env's channel and member", async () => {
    const { calls, open } = fakeOpener();
    const inRequesterThread: State = {
      ...state,
      notification: { provider: "slack", threadId: "100.1", channel: "C1", user: "U7" },
    };
    const started = event("workflow.node.started", { nodeType: "agent", notify: true }, "design");

    await notify(
      "slack",
      { event: started, state: inRequesterThread, run },
      open,
      fakeRecorder().record,
      undefined,
    );

    expect(calls.posts).toEqual(["100.1"]);
    expect(calls.envs[0]).toMatchObject({ SLACK_CHANNEL_ID: "C1", SLACK_MEMBER_ID: "U7" });
  });

  test("SC918 (regression): a run whose thread names no channel or requester opens the notifier with the env's own", async () => {
    const env = spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      SLACK_CHANNEL_ID: "C-env",
      SLACK_MEMBER_ID: "U-env",
    });
    const { calls, open } = fakeOpener();
    const started = event("workflow.node.started", { nodeType: "agent", notify: true }, "design");

    await notify(
      "slack",
      { event: started, state: inThread171, run },
      open,
      fakeRecorder().record,
      undefined,
    );
    env.mockRestore();

    expect(calls.envs[0]).toMatchObject({ SLACK_CHANNEL_ID: "C-env", SLACK_MEMBER_ID: "U-env" });
  });

  // A run folder holding artifacts/design.md, artifacts/plan.html, a 2 MB artifacts/page.html, a 150 MB
  // artifacts/big.html, and artifacts/env.md linking to the checkout's .env; design ended listing PATHS.
  const runFolder = async (...paths: readonly string[]) => {
    const checkout = await realpath(await mkdtemp(join(tmpdir(), "notifier-run-")));
    const runDir = join(checkout, ".yok", "demo");
    await mkdir(join(runDir, "artifacts"), { recursive: true });
    await writeFile(join(runDir, "artifacts", "design.md"), "# design\n");
    await writeFile(join(runDir, "artifacts", "plan.html"), "<h1>plan</h1>\n");
    // Sparse files: the notifier checks the size stat reports, and these take no disk.
    await writeFile(join(runDir, "artifacts", "page.html"), "");
    await truncate(join(runDir, "artifacts", "page.html"), 2_000_000);
    await writeFile(join(runDir, "artifacts", "big.html"), "");
    await truncate(join(runDir, "artifacts", "big.html"), 150_000_000);
    await writeFile(join(checkout, ".env"), "SLACK_BOT_TOKEN=xoxb-secret\n");
    await symlink(join(checkout, ".env"), join(runDir, "artifacts", "env.md"));
    const artifacts = paths.map((path) => ({
      type: basename(path).split(".")[0] ?? "x",
      name: path,
      path,
    }));
    const nodeRuns = { design: nodeRun("design-1", { summary: "Chose two buttons.", artifacts }) };
    return { state: { ...inThread171, runDir, nodeRuns }, run: { ...run, cwd: checkout } };
  };

  const designDone = event("workflow.node.completed", { nodeType: "agent", attempts: 1 }, "design");

  test("an artifact that is now a symlink to the checkout's .env is not uploaded", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/env.md", "artifacts/design.md");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, undefined);

    expect(calls.uploads).toEqual([[join(inRun.state.runDir, "artifacts", "design.md"), "171.1"]]);
  });

  test("SC12: a refused file gets one warning in the thread and the next file still uploads", async () => {
    const { calls, open } = fakeOpener(["big.html"]);
    const inRun = await runFolder("artifacts/big.html", "artifacts/page.html");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, undefined);

    expect(calls.notices.map((posted) => posted.body)).toEqual(["Chose two buttons.", ""]);
    expect(calls.notices[1]?.title).toBe(
      "⚠️ big.html is too large for Slack; open it in the run viewer.",
    );
    expect(calls.posts).toEqual(["171.1", "171.1"]);
    expect(calls.uploads).toEqual([
      [join(inRun.state.runDir, "artifacts", "big.html"), "171.1"],
      [join(inRun.state.runDir, "artifacts", "page.html"), "171.1"],
    ]);
  });

  test("a file the upload deadline cut off gets a warning, and every upload shares one deadline", async () => {
    const { calls, open } = fakeOpener([], ["big.html"]);
    const inRun = await runFolder("artifacts/big.html", "artifacts/page.html");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, undefined);

    expect(calls.notices[1]?.title).toBe(
      "⚠️ big.html took too long to send to Slack; open it in the run viewer.",
    );
    expect(calls.deadlines[0]).toBeInstanceOf(AbortSignal);
    expect(calls.deadlines[1]).toBe(calls.deadlines[0]);
  });

  test("a server run links only files that really sit in the run's artifacts folder", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/env.md", "artifacts/design.md", "artifacts/gone.md");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, origin);

    expect(calls.notices.map((posted) => posted.body)).toEqual([
      "Chose two buttons.\ndesign.md \u00b7 https://yok.example.com/runs/r-demo#artifacts/design.md",
    ]);
  });

  test("a warning the chat refuses does not stop the next file from uploading", async () => {
    const { calls, open } = fakeOpener(["big.html"]);
    const failing: OpenNotifier = (type, env) => {
      const opened = open(type, env);
      if (!opened.ok) return opened;
      const { post } = opened.value;
      return {
        ok: true,
        value: {
          ...opened.value,
          post: async (notice, threadId) => {
            if (notice.title.startsWith("⚠️")) throw new Error("slack rate limited");
            return post(notice, threadId);
          },
        },
      };
    };
    const inRun = await runFolder("artifacts/big.html", "artifacts/page.html");

    await notify(
      "slack",
      { event: designDone, ...inRun },
      failing,
      fakeRecorder().record,
      undefined,
    );

    expect(calls.uploads.map(([file]) => basename(file))).toEqual(["big.html", "page.html"]);
  });

  const approvalAsked = event("artifact.approval.requested", { path: "artifacts/plan.html" });
  const origin = "https://yok.example.com";

  test("SC3: a done message on a server run links each file and uploads nothing", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/design.md", "artifacts/page.html");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, origin);

    expect(calls.notices.map((posted) => posted.body)).toEqual([
      "Chose two buttons.\ndesign.md \u00b7 https://yok.example.com/runs/r-demo#artifacts/design.md\npage.html \u00b7 https://yok.example.com/runs/r-demo#artifacts/page.html",
    ]);
    expect(calls.uploads).toEqual([]);
  });

  test("SC4: an approval message on a server run links the file and uploads nothing", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/plan.html");

    await notify("slack", { event: approvalAsked, ...inRun }, open, fakeRecorder().record, origin);

    expect(calls.notices.map((posted) => posted.title)).toEqual(["Plan ready for approval"]);
    expect(calls.notices.map((posted) => posted.body)).toEqual([
      "_Approve in the viewer, or type approve in the session._\nplan.html \u00b7 https://yok.example.com/runs/r-demo#artifacts/plan.html",
    ]);
    expect(calls.uploads).toEqual([]);
  });

  test("a link encodes each part of a file's path, so a # in a name reaches the viewer as %23 and a space as %20", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/notes/round #2.md", "artifacts/release notes.md");
    await mkdir(join(inRun.state.runDir, "artifacts", "notes"));
    await writeFile(join(inRun.state.runDir, "artifacts", "notes", "round #2.md"), "# round\n");
    await writeFile(join(inRun.state.runDir, "artifacts", "release notes.md"), "# notes\n");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, origin);

    expect(calls.notices.map((posted) => posted.body)).toEqual([
      "Chose two buttons.\nround #2.md \u00b7 https://yok.example.com/runs/r-demo#artifacts/notes/round%20%232.md\nrelease notes.md \u00b7 https://yok.example.com/runs/r-demo#artifacts/release%20notes.md",
    ]);
  });

  test("SC5 (regression): a done message with no public domain has no link line and uploads the file", async () => {
    const { calls, open } = fakeOpener();
    const inRun = await runFolder("artifacts/design.md");

    await notify("slack", { event: designDone, ...inRun }, open, fakeRecorder().record, undefined);

    expect(calls.notices.map((posted) => posted.body)).toEqual(["Chose two buttons."]);
    expect(calls.uploads).toEqual([[join(inRun.state.runDir, "artifacts", "design.md"), "171.1"]]);
  });

  test("SC217: an orchestrate.next with a steps reply returns nothing and never opens the notifier", async () => {
    const { calls, open } = fakeOpener();
    const next = event("orchestrate.next", {
      input: {},
      output: { kind: "steps", steps: [{ kind: "stage", nodeId: "plan" }] },
    });

    const result = await notify(
      "slack",
      { event: next, state, run },
      open,
      fakeRecorder().record,
      undefined,
    );

    expect(result).toBeUndefined();
    expect(calls.opened).toEqual([]);
  });
});

describe("callSlack", () => {
  test("SC35: a GitHub token in the text reaches Slack as [redacted], and in no recorded call", async () => {
    const token = `gho_${"a1B2".repeat(9)}`;
    const calls: string[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push(`${String(url)} ${String(init?.body)}`);
      return Response.json({ ok: true });
    };
    const config = { token: "xoxb-t", channel: "C1", memberId: undefined, fetch };

    await callSlack(config, "chat.postMessage", { channel: "C1", text: `push failed: ${token}` });

    expect(new URLSearchParams(calls[0]?.split(" ")[1]).get("text")).toBe(
      "push failed: [redacted]",
    );
    expect(calls.join("\n")).not.toContain(token);
  });
});

describe("redactTokens", () => {
  test.each([
    ["an Atlassian API token", `ATATT3xFfGF0${"aB3_-=".repeat(7)}`],
    ["a GitHub ghp_ token", `ghp_${"a1B2".repeat(9)}`],
  ])("SC13: %s becomes [redacted] and the rest of the line is kept", (_label, token) => {
    expect(redactTokens(`push failed: ${token} (retry)`)).toBe("push failed: [redacted] (retry)");
  });
});

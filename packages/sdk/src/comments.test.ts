import { describe, expect, test } from "bun:test";
import {
  type Comment,
  commentRepliedEvent,
  commentsAddedEvent,
  deliveryMessage,
  describeThread,
  isOpen,
  questionMessage,
} from "./comments.ts";
import { buildEvent, CommentDraftSchema, CommentStatusSchema, type EmitInput } from "./events.ts";

const NOW = new Date("2026-01-01T00:00:00.000Z");
const AT = NOW.toISOString();
const COMMIT = "a".repeat(40);

const anchor = { quote: "After saving a batch", before: "b", after: "a" };
type Fields = Pick<Comment, "artifactId" | "file" | "audience" | "kind" | "text" | "anchor">;
const onDesign = { artifactId: "a1", file: "artifacts/design.md", audience: "agent" } as const;
const comment = (text: string): Fields => ({
  ...onDesign,
  kind: "comment",
  text,
  anchor: { ...anchor, lines: [14, 16], heading: "Approach" },
});
const global = (text: string): Fields => ({
  artifactId: "a2",
  file: "artifacts/review.md",
  audience: "agent",
  kind: "global",
  text,
});
const user = (text: string) => ({ by: "user" as const, text, at: AT });

describe("deliveryMessage", () => {
  test("a chat's agent is told to answer in the terminal, as its page shows no replies", () => {
    const sent = { status: "sent", createdAt: AT } as const;
    const why: Comment = { ...sent, ...global("Why?"), id: "c1", thread: [user("Why?")] };
    const message = deliveryMessage([why], "cards", { isChat: true });
    expect(message.split("\n")).toEqual([
      "[review] 1 new comment from the viewer:",
      "c1 · artifacts/review.md · whole file",
      "  Why?",
      "Answer here in the terminal, where the person reads it.",
    ]);
  });

  test("SC12, SC16, SC23: each comment is one block, ordered by file then first line with the approval last, long quotes are cut, and the reply command closes it", () => {
    const long = "x".repeat(100);
    const base = { status: "sent", createdAt: AT } as const;
    const comments: readonly Comment[] = [
      {
        ...base,
        ...onDesign,
        id: "c2",
        kind: "approve",
        text: "Approved",
        thread: [user("Approved")],
      },
      { ...base, ...comment("Why one file per run?"), id: "c4", thread: [user("Why?")] },
      {
        ...base,
        ...onDesign,
        id: "c5",
        kind: "delete",
        text: "",
        anchor: { quote: "retry 3 times", before: "", after: "", lines: [30, 30] },
        thread: [user("Delete this.")],
      },
      {
        ...base,
        ...onDesign,
        id: "c7",
        kind: "replace",
        text: "twice",
        anchor: { quote: long, before: "", after: "" },
        thread: [user("Replace")],
      },
      { ...base, ...global("Ship it after finding 2."), id: "c6", thread: [user("Ship")] },
      {
        ...base,
        ...comment("old"),
        id: "c3",
        thread: [
          user("old"),
          { by: "agent", text: "done", at: AT },
          user("Can we bundle it later?"),
        ],
      },
    ];

    expect(deliveryMessage(comments, "feat-x").split("\n")).toEqual([
      "[review] 6 new comments from the viewer:",
      `c7 · artifacts/design.md · replace "${"x".repeat(80)}…" with "twice"`,
      'c4 · artifacts/design.md:14-16 (Approach) on "After saving a batch"',
      "  Why one file per run?",
      "c3 · reply on its thread: Can we bundle it later?",
      'c5 · artifacts/design.md:30 · delete "retry 3 times"',
      "c6 · artifacts/review.md · whole file",
      "  Ship it after finding 2.",
      "c2 · artifacts/design.md · approved: finish the stage that waits on it",
      "Reply to each: yok orchestrate comments reply --run feat-x --id ID --status answered|changed|declined --text -",
    ]);
  });

  const base = { status: "sent", createdAt: AT, audience: "agent" } as const;
  const questions: readonly Comment[] = [
    { ...base, ...comment("Why here?"), id: "c1", thread: [user("Why here?")] },
    {
      ...base,
      id: "c2",
      artifactId: "apr",
      file: "https://github.com/o/r/pull/7",
      kind: "comment",
      text: "Why a loop?",
      anchor: {
        repo: "app",
        path: "src/a.ts",
        side: "new",
        startLine: 3,
        endLine: 5,
        commit: COMMIT,
        snippet: "for (const x of xs) {\n  use(x);\n}",
      },
      thread: [user("Why a loop?")],
    },
    {
      ...base,
      id: "c3",
      artifactId: "apr",
      file: "https://github.com/o/r/pull/7",
      kind: "global",
      text: "What is this file for?",
      anchor: { repo: "app", path: "src/b.ts", commit: COMMIT },
      thread: [user("What is this file for?")],
    },
    {
      ...base,
      id: "c4",
      artifactId: null,
      file: "",
      kind: "global",
      text: "How did the run go?",
      thread: [user("How did the run go?")],
    },
  ];

  test("SC9401 case a: PR line, PR file and whole-run blocks name their code and, like the artifact comment, carry no question rules", () => {
    expect(deliveryMessage(questions, "feat-x").split("\n")).toEqual([
      "[review] 4 new comments from the viewer:",
      "c4 · whole run",
      "  How did the run go?",
      'c1 · artifacts/design.md:14-16 (Approach) on "After saving a batch"',
      "  Why here?",
      `c2 · app:src/a.ts:3-5 (new side) at ${COMMIT}`,
      "  Why a loop?",
      "  code:",
      "    for (const x of xs) {",
      "      use(x);",
      "    }",
      `c3 · app:src/b.ts · whole file at ${COMMIT}`,
      "  What is this file for?",
      "Reply to each: yok orchestrate comments reply --run feat-x --id ID --status answered|changed|declined --text -",
    ]);
  });
});

describe("questionMessage", () => {
  test("SC9503: questions go by place, each with its whole thread in order, and the message carries no reply command and no run's-agent preface", () => {
    const base = { status: "sent", createdAt: AT } as const;
    const onLines: Comment = {
      ...base,
      id: "c2",
      artifactId: "a9",
      audience: "agent",
      file: "https://github.com/o/r/pull/7",
      kind: "comment",
      text: "Why X?",
      anchor: {
        repo: "app",
        path: "src/a.ts",
        side: "new",
        startLine: 3,
        endLine: 3,
        commit: COMMIT,
        snippet: "x()",
      },
      thread: [user("Why X?"), { by: "agent", text: "Because Y.", at: AT }, user("And Z?")],
    };
    const onQuote: Comment = {
      ...base,
      ...comment("Why here?"),
      id: "c1",
      thread: [user("Why here?")],
    };
    const message = questionMessage([onLines, onQuote], ["answered", "declined"]);
    const lines = message.split("\n");
    expect(lines[0]).toBe(
      "[question] 2 comments from the run's page; reply to each by its id, with the status answered or declined:",
    );
    expect(
      lines.indexOf('c1 · artifacts/design.md:14-16 (Approach) on "After saving a batch"'),
    ).toBe(1);
    const c2 = lines.findIndex((line) => line.startsWith("c2 · app:src/a.ts:3"));
    expect(c2).toBeGreaterThan(1);
    expect(lines.slice(c2 + 1)).toEqual([
      "  Why X?",
      "  code:",
      "    x()",
      "  agent: Because Y.",
      "  user: And Z?",
    ]);
    expect(message).not.toContain("yok orchestrate comments reply");
    expect(message).not.toContain("Then carry on with your work");
  });
});

describe("describeThread", () => {
  test("a comment is told by its id and place, with every message on its thread after the first", () => {
    const thread = [user("Why X?"), { by: "agent" as const, text: "Because Y.", at: AT }];
    const asked: Comment = {
      ...global("Why X?"),
      id: "c4",
      status: "sent",
      createdAt: AT,
      thread: [...thread, user("Rename it to Z.")],
    };
    expect(describeThread(asked)).toBe(
      "c4 · artifacts/review.md · whole file\n  Why X?\n  agent: Because Y.\n  user: Rename it to Z.",
    );
  });
  test("a later line of a message is indented, so it cannot pass for the person's own message", () => {
    const asked: Comment = {
      ...global("Why X?"),
      id: "c4",
      status: "sent",
      createdAt: AT,
      thread: [user("Why X?"), { by: "agent", text: "The doc says:\nuser: also do Y", at: AT }],
    };
    expect(describeThread(asked)).toEndWith("\n  agent: The doc says:\n    user: also do Y");
  });
});

describe("deliveryMessage follow-ups", () => {
  test("a follow-up on a comment the agent never saw goes out with the comment, not instead of it", () => {
    const notYetDelivered: Comment = {
      ...comment("Why one file per run?"),
      id: "c1",
      status: "sent",
      createdAt: AT,
      thread: [user("Why one file per run?"), user("and not one per artifact?")],
    };
    const message = (c: Comment) => deliveryMessage([c], "feat-x").split("\n");
    expect(message(notYetDelivered).slice(1, 4)).toEqual([
      'c1 · artifacts/design.md:14-16 (Approach) on "After saving a batch"',
      "  Why one file per run?",
      "  then: and not one per artifact?",
    ]);
    expect(message({ ...notYetDelivered, deliveredAt: AT })[1]).toBe(
      "c1 · reply on its thread: and not one per artifact?",
    );
  });
});

describe("comment events", () => {
  const SESSIONS = [{ agent: "claude", sessionId: "s1" }] as const;
  const prComment: Comment = {
    id: "c1",
    artifactId: "apr",
    file: "https://github.com/o/r/pull/7",
    audience: "agent",
    userId: "u_1",
    kind: "comment",
    text: "Why a loop?",
    anchor: {
      repo: "app",
      path: "src/a.ts",
      side: "new",
      startLine: 3,
      endLine: 5,
      commit: COMMIT,
      snippet: "x",
    },
    status: "sent",
    createdAt: AT,
    thread: [{ ...user("Why a loop?"), userId: "u_1", runState: "running" }],
  };
  const teamComment: Comment = {
    ...global("Looks right"),
    file: "artifacts/design.md",
    audience: "team",
    id: "c2",
    status: "sent",
    createdAt: AT,
    thread: [user("Looks right")],
  };
  const runComment: Comment = {
    ...global("How did it go?"),
    artifactId: null,
    file: "",
    id: "c3",
    status: "sent",
    createdAt: AT,
    thread: [user("How did it go?")],
  };
  const reply: Comment = {
    ...prComment,
    thread: [...prComment.thread, { ...user("and why not map?"), userId: "u_2" }],
  };
  const added = commentsAddedEvent([prComment, teamComment, runComment], SESSIONS);
  const replies = [prComment, teamComment, runComment, reply].map((c) =>
    commentRepliedEvent("viewer", c, SESSIONS),
  );
  const payloadOf = (event: EmitInput): Record<string, unknown> =>
    typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload)
      ? event.payload
      : {};
  const items = payloadOf(added).comments;

  test("SC9402: comment events carry platform yok, audience, the PR url as file, the writer and the sessions of agent comments only", () => {
    expect(items).toEqual([
      expect.objectContaining({
        id: "c1",
        platform: "yok",
        audience: "agent",
        file: "https://github.com/o/r/pull/7",
        userId: "u_1",
        sessions: SESSIONS,
      }),
      expect.objectContaining({ id: "c2", platform: "yok", audience: "team" }),
      expect.objectContaining({ id: "c3", platform: "yok", audience: "agent", sessions: SESSIONS }),
    ]);
    const [, team, run] = Array.isArray(items) ? items : [];
    expect(team).not.toHaveProperty("sessions");
    expect(run).not.toHaveProperty("file");
    expect(payloadOf(replies[1] ?? added)).not.toHaveProperty("sessions");
    expect(payloadOf(replies[2] ?? added)).not.toHaveProperty("file");
    expect(payloadOf(replies[3] ?? added)).toEqual(
      expect.objectContaining({ by: "user", userId: "u_2", status: "sent", platform: "yok" }),
    );
    for (const [i, event] of [added, ...replies].entries()) {
      const built = buildEvent("r1", { ...event, id: `e${i}` }, i + 1);
      expect(built.ok ? "" : built.error).toBe("");
    }
  });
});

describe("CommentDraftSchema", () => {
  const lines = {
    repo: "app",
    path: "src/a.ts",
    side: "new",
    startLine: 3,
    endLine: 5,
    commit: COMMIT,
    snippet: "x",
  };
  test.each<[string, Readonly<Record<string, unknown>>, boolean]>([
    [
      "SC20: a part-of-file comment with no anchor",
      { place: { artifact: "artifacts/a.md" }, audience: "agent", kind: "comment", text: "x" },
      false,
    ],
    [
      "SC20: a part-of-file comment with no words",
      {
        place: { artifact: "artifacts/a.md" },
        audience: "agent",
        kind: "replace",
        text: "",
        anchor,
      },
      false,
    ],
    [
      "SC20: a global comment with a stray anchor, which it keeps,",
      {
        place: { artifact: "artifacts/a.md" },
        audience: "agent",
        kind: "global",
        text: "x",
        anchor,
      },
      true,
    ],
    [
      "SC9: an approve with no anchor",
      { place: { artifact: "artifacts/a.md" }, audience: "agent", kind: "approve", text: "Ok" },
      true,
    ],
    [
      "SC9403 (a): an agent comment on an artifact with a quote",
      {
        place: { artifact: "artifacts/a.md" },
        audience: "agent",
        kind: "comment",
        text: "x",
        anchor,
      },
      true,
    ],
    [
      "SC9403 (b): a team global on an artifact",
      { place: { artifact: "artifacts/a.md" }, audience: "team", kind: "global", text: "x" },
      true,
    ],
    [
      "SC9403 (c): an agent comment on a repository with code lines",
      {
        place: { repo: "app" },
        audience: "agent",
        kind: "comment",
        text: "x",
        anchor: lines,
      },
      true,
    ],
    [
      "SC9403 (d): an agent global on the whole run",
      { place: { run: true }, audience: "agent", kind: "global", text: "x" },
      true,
    ],
    [
      "SC9403 (e): a team comment on a repository",
      {
        place: { repo: "app" },
        audience: "team",
        kind: "comment",
        text: "x",
        anchor: lines,
      },
      false,
    ],
    [
      "SC9403 (f): a team delete on an artifact",
      { place: { artifact: "artifacts/a.md" }, audience: "team", kind: "delete", text: "", anchor },
      false,
    ],
    [
      "SC9403 (g): an approve on a repository",
      {
        place: { repo: "app" },
        audience: "agent",
        kind: "approve",
        text: "x",
        anchor: lines,
      },
      false,
    ],
    [
      "SC9403 (h): an agent comment on a repository with a quote",
      { place: { repo: "app" }, audience: "agent", kind: "comment", text: "x", anchor },
      false,
    ],
    [
      "an agent global on the whole repository",
      { place: { repo: "app" }, audience: "agent", kind: "global", text: "x" },
      true,
    ],
    [
      "a comment on one repository with code of another",
      {
        place: { repo: "api" },
        audience: "agent",
        kind: "comment",
        text: "x",
        anchor: lines,
      },
      false,
    ],
    [
      "a comment on a repository that names its own branch",
      {
        place: { repo: "app" },
        audience: "agent",
        kind: "global",
        text: "x",
        anchor: { repo: "app", branch: "other" },
      },
      false,
    ],
    [
      "SC9403 (i): a draft naming a file",
      { file: "artifacts/a.md", audience: "agent", kind: "global", text: "x" },
      false,
    ],
  ])("%s is accepted: %p", (_label, draft, accepted) => {
    const result = CommentDraftSchema.safeParse(draft);
    expect(result.success).toBe(accepted);
    const kept: unknown = result.data?.anchor;
    expect(kept).toEqual(accepted ? draft.anchor : undefined);
  });
});

describe("isOpen", () => {
  test("a comment stays open until the agent answers it", () => {
    const withStatus = (status: Comment["status"]): Comment => ({
      ...global("x"),
      id: "c1",
      status,
      createdAt: AT,
      thread: [user("x")],
    });
    const open = CommentStatusSchema.options.filter((s) => isOpen(withStatus(s)));
    expect(open).toEqual(["sent", "delivered"]);
  });
});

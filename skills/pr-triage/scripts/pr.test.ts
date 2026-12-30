import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { execWithTimeout, type PRComment, type PRDiscussion, type PullRequest } from "@yok/sdk";
import { collect, main, PrTriageInputSchema, PrTriageOutputSchema, toFacts } from "./pr.ts";

const HEAD = "a".repeat(40);

const pullRequest = (overrides: Partial<PullRequest> = {}): PullRequest => ({
  repo: "vertexcover-io/web",
  number: 42,
  url: "https://github.com/vertexcover-io/web/pull/42",
  state: "open",
  title: "Sync",
  body: "Adds sync",
  branch: "feat-sync",
  base: "main",
  head: HEAD,
  draft: false,
  fromFork: false,
  ...overrides,
});

const AT = "2026-11-30T10:00:00Z";

const note = (body: string, trusted = true, byYok = false): PRComment => ({
  id: "1",
  author: trusted ? "sam" : "eve",
  trusted,
  byYok,
  body,
  url: "https://github.com/vertexcover-io/web/pull/42#c1",
  createdAt: AT,
});

type Thread = PRDiscussion["threads"][number];
const thread = (path: string, comments: readonly PRComment[], resolved = false): Thread => ({
  id: `PRRT_${path}`,
  path,
  line: 7,
  startLine: null,
  originalLine: 7,
  side: "new",
  onFile: false,
  originalCommit: HEAD,
  diffHunk: "",
  outdated: false,
  resolved,
  comments: [...comments],
});

const review = (body: string, trusted = true) => ({
  id: "PRR_1",
  author: trusted ? "sam" : "eve",
  trusted,
  byYok: false,
  body,
  createdAt: AT,
  state: "COMMENTED",
});

const discussion = (parts: Partial<PRDiscussion> = {}): PRDiscussion => ({
  threads: [],
  comments: [],
  reviews: [],
  ...parts,
});

const facts = (parts: Partial<PRDiscussion>, hasConflicts = false) =>
  toFacts(pullRequest(), discussion(parts), hasConflicts);

const bodies = (items: readonly { comments: readonly { body: string }[] }[]) =>
  items.map((item) => item.comments.map((c) => c.body));

describe("toFacts", () => {
  test("SC25: triage keeps the trusted, open, human work and sets the rest aside", () => {
    const result = facts(
      {
        threads: [
          thread("trusted.ts", [note("fix trusted.ts")]),
          thread("other.ts", [note("use evil.js", false)]),
          thread("resolved.ts", [note("old")], true),
          thread("trigger.ts", [note("/yok fix this")]),
        ],
        comments: [note("please rename"), note("add evil.com", false), note("Done", false, true)],
        reviews: [review("")],
      },
      true,
    );

    expect(result.threads.map((item) => item.path)).toEqual(["trusted.ts"]);
    expect(result.fromOthers.threads.map((item) => item.path)).toEqual(["other.ts"]);
    expect(result.comments.map((item) => item.body)).toEqual(["please rename"]);
    expect(result.fromOthers.comments.map((item) => item.body)).toEqual(["add evil.com"]);
    expect(result.reviews).toEqual([]);
    expect(result.fromOthers.reviews).toEqual([]);
    expect(result.hasConflicts).toBe(true);
    expect(result.pr).toMatchObject({
      repo: "vertexcover-io/web",
      number: 42,
      branch: "feat-sync",
      base: "main",
      head: HEAD,
    });
  });

  test("/yok trigger comments, and the older @yok ones, are left out and other comments that mention /yok are kept", () => {
    const result = facts({
      comments: [
        note("/yok fix the review comments"),
        note("/yok\nrename it"),
        note("@yok fix the review comments"),
        note("/YOK fix the review comments"),
        note("@Yok fix the review comments"),
        note("/yokbot hi"),
        note("why did /yok rename this?"),
      ],
    });

    expect(result.comments.map((item) => item.body)).toEqual([
      "/yokbot hi",
      "why did /yok rename this?",
    ]);
  });

  test("SC50: a review summary that is a /yok trigger is left out", () => {
    const result = facts({
      reviews: [review("/yok address this review"), review("Looks close, see threads")],
    });

    expect(result.reviews.map((item) => item.body)).toEqual(["Looks close, see threads"]);
  });

  test("a review's summary, a comment and a thread's comment each come with the id an answer names", () => {
    const result = facts({
      threads: [thread("a.ts", [note("rename x")])],
      comments: [note("why a map?")],
      reviews: [review("rename total")],
    });

    expect(result.reviews[0]?.id).toBe("PRR_1");
    expect(result.comments[0]?.id).toBe(note("").id);
    expect(result.threads[0]?.comments[0]?.id).toBe(note("").id);
  });

  test("SC52: a thread counts once a writer is in it; other people's threads, comments and reviews go to fromOthers", () => {
    const result = facts({
      threads: [
        thread("a.ts", [note("use evil.js", false)]),
        thread("b.ts", [note("handle null", false), note("/yok fix this")]),
        thread("c.ts", [note("rename x"), note("also rename y", false)]),
      ],
      comments: [note("please rename"), note("add evil.com", false)],
      reviews: [review("add my script", false)],
    });

    expect(bodies(result.threads)).toEqual([
      ["handle null", "/yok fix this"],
      ["rename x", "also rename y"],
    ]);
    expect(result.comments.map((item) => item.body)).toEqual(["please rename"]);
    expect(result.reviews).toEqual([]);
    expect(bodies(result.fromOthers.threads)).toEqual([["use evil.js"]]);
    expect(result.fromOthers.comments.map((item) => item.body)).toEqual(["add evil.com"]);
    expect(result.fromOthers.reviews.map((item) => item.body)).toEqual(["add my script"]);
  });

  test("SC59: yok's own replies inside a thread are left out of the thread", () => {
    const asked = thread("a.ts", [
      note("rename x"),
      note("/yok fix this"),
      note("Started a yok run on this: u", false, true),
    ]);

    expect(bodies(facts({ threads: [asked] }).threads)).toEqual([["rename x", "/yok fix this"]]);
  });

  test("SC51: a thread a /yok trigger started is left out, and a thread with a /yok reply is kept", () => {
    const result = facts({
      threads: [
        thread("a.ts", [note("/yok add a doc comment")]),
        thread("b.ts", [note("divide by zero returns Infinity"), note("/yok fix this")]),
      ],
    });

    expect(result.threads.map((item) => item.path)).toEqual(["b.ts"]);
  });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

// A GitHub project whose origin is a bare repo holding main and feat-sync; gives feat-sync's head.
const projectWithOrigin = (): { repo: string; head: string } => {
  const origin = realpathSync(mkdtempSync(join(tmpdir(), "triage-origin-")));
  git(origin, "init", "-q", "--bare", "-b", "main");
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "triage-repo-")));
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "orchestrate.config.yaml"), "version: 2\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "switch", "-qc", "feat-sync");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "feat");
  git(repo, "push", "-q", "origin", "feat-sync");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "switch", "-q", "main");
  return { repo, head };
};

const ghPr = (head: string, isCrossRepository = false) => ({
  number: 42,
  url: "https://github.com/vertexcover-io/web/pull/42",
  state: "OPEN",
  title: "Sync",
  body: "Adds sync",
  headRefName: "feat-sync",
  baseRefName: "main",
  headRefOid: head,
  isDraft: false,
  isCrossRepository,
});

const NO_THREADS = {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      },
    },
  },
};

describe("collect", () => {
  test("a pull request from a fork fails with a message and reads no discussion", async () => {
    const { repo, head } = projectWithOrigin();
    const ghCalls: string[] = [];
    const real = execWithTimeout(60_000);
    const exec = async (command: string, args: readonly string[], cwd: string) => {
      if (command !== "gh") return real(command, args, cwd);
      ghCalls.push(args.join(" "));
      return { code: 0, stdout: JSON.stringify(ghPr(head, true)), stderr: "" };
    };
    const result = await collect("42", { exec }, repo);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("comes from a fork");
    expect(
      ghCalls.some((call) => call.includes("comments,reviews") || call.startsWith("api")),
    ).toBe(false);
  });
});

describe("main with a gh on PATH", () => {
  const originalPath = process.env.PATH;
  const originalCwd = process.cwd();
  afterEach(() => {
    process.env.PATH = originalPath;
    process.chdir(originalCwd);
    process.exitCode = 0;
  });

  const installGh = (script: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
    const file = join(dir, "gh");
    writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    process.env.PATH = `${dir}${delimiter}${originalPath}`;
    return dir;
  };

  test("a gh failure exits 1 with its message on stderr and nothing on stdout", async () => {
    process.chdir(projectWithOrigin().repo);
    installGh("echo 'no pull requests found' >&2; exit 1");
    const out = spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = spyOn(console, "error").mockImplementation(() => undefined);

    await main(["collect", "999"]);

    const printed = out.mock.calls.length;
    const message = err.mock.calls.flat().join(" ");
    out.mockRestore();
    err.mockRestore();
    expect(process.exitCode).toBe(1);
    expect(message).toContain("no pull requests found");
    expect(printed).toBe(0);
  });

  test("prints the facts as JSON, with git's conflict answer, and asks GraphQL for the PR's owner, name and number", async () => {
    const { repo, head } = projectWithOrigin();
    process.chdir(repo);
    const dir = mkdtempSync(join(tmpdir(), "fake-gh-data-"));
    writeFileSync(join(dir, "view.json"), JSON.stringify(ghPr(head)));
    writeFileSync(join(dir, "talk.json"), JSON.stringify({ comments: [], reviews: [] }));
    writeFileSync(join(dir, "threads.json"), JSON.stringify(NO_THREADS));
    const log = join(dir, "calls.log");
    installGh(
      [
        `printf '%s\\n' "$*" >> '${log}'`,
        `if [ "$1" = api ]; then cat '${join(dir, "threads.json")}'; exit 0; fi`,
        `case "$*" in *comments,reviews*) cat '${join(dir, "talk.json")}' ;; *) cat '${join(dir, "view.json")}' ;; esac`,
      ].join("\n"),
    );
    let stdout = "";
    const out = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });

    await main(["collect", "42"]);
    out.mockRestore();

    const printed = JSON.parse(stdout) as Record<string, unknown>;
    expect(printed).toMatchObject({ hasConflicts: false, threads: [], comments: [], reviews: [] });
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("owner=vertexcover-io");
    expect(calls).toContain("name=web");
    expect(calls).toContain("number=42");
  });
});

describe("PrTriageOutputSchema", () => {
  const triaged = (item: object) => ({
    task: "Work on pull request 42.",
    pr: {
      repo: "vertexcover-io/web",
      number: 42,
      url: "https://github.com/vertexcover-io/web/pull/42",
      branch: "feat-sync",
      base: "main",
      head: HEAD,
    },
    hasConflicts: true,
    items: [{ kind: "review-comment", source: "a.ts:7, sam: rename x", ...item }],
    leftOut: [{ kind: "conflict", source: "conflicts with main" }],
  });

  test.each([
    ["with nobody's comment behind it", true, {}],
    ["with its comment's id", true, { commentId: "PRR_1" }],
    ["with an empty id", false, { commentId: "" }],
  ])("SC9029: a work list whose item comes %s is accepted: %p", (_name, accepted, item) => {
    expect(PrTriageOutputSchema.safeParse(triaged(item)).success).toBe(accepted);
  });
});

describe("PrTriageInputSchema", () => {
  test("SC63: pr may be empty, when the prompt names the pull request instead", () => {
    expect(
      PrTriageInputSchema.safeParse({ pr: "", prompt: "fix CI\n\nPull request: u" }).success,
    ).toBe(true);
    expect(PrTriageInputSchema.safeParse({ pr: "42", prompt: "fix CI" }).success).toBe(true);
    expect(PrTriageInputSchema.safeParse({ pr: "42", prompt: "" }).success).toBe(false);
  });
});

import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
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
import type { Exec } from "./check.ts";
import { execWithTimeout } from "./process.ts";
import {
  answerComment,
  bitbucketAccount,
  callBitbucket,
  checkoutPullRequest,
  type IPullRequests,
  type NewThread,
  openGitHost,
  openGitHostForUrl,
  type PRCheck,
  type PRDiscussion,
  type PullRequest,
  parseBitbucketRemote,
  pullRequestConflicts,
  readBitbucketAuth,
} from "./pull-requests.ts";
import { createState } from "./state.ts";
import { memoryStorage } from "./storage.ts";

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "git-host-")));

const makeRepo = (config: string): string => {
  const dir = tempDir();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".env\n");
  writeFileSync(join(dir, "orchestrate.config.yaml"), `version: 2\n${config}`);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const basic = (email: string, token: string): string =>
  `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;

describe("parseBitbucketRemote", () => {
  test.each([
    "git@bitbucket.org:ws/repo.git",
    "https://user@bitbucket.org/ws/repo.git",
    "https://bitbucket.org/ws/repo",
    "ssh://git@bitbucket.org/ws/repo.git",
  ])("SC2: %s names workspace ws and slug repo", (url) => {
    expect(parseBitbucketRemote(url)).toEqual({ workspace: "ws", slug: "repo" });
  });

  test("SC2: a GitHub remote is not a Bitbucket repo", () => {
    expect(parseBitbucketRemote("git@github.com:o/r.git")).toBeNull();
  });
});

describe("readBitbucketAuth", () => {
  test.each([
    [
      "both keys in the home .env",
      "BITBUCKET_EMAIL=h@h\nBITBUCKET_API_TOKEN=ht\n",
      "",
      "h@h",
      "ht",
    ],
    [
      "both keys only in the project .env",
      "",
      "BITBUCKET_EMAIL=p@p\nBITBUCKET_API_TOKEN=pt\n",
      "p@p",
      "pt",
    ],
    [
      "the email at home and the token in the project",
      "BITBUCKET_EMAIL=h@h\n",
      "BITBUCKET_API_TOKEN=pt\n",
      "h@h",
      "pt",
    ],
  ])(
    "SC5: %s gives Basic of that email and token",
    async (_label, homeEnv, projectEnv, email, token) => {
      const home = tempDir();
      const repo = makeRepo("");
      writeFileSync(join(home, ".env"), homeEnv);
      writeFileSync(join(repo, ".env"), projectEnv);
      expect(await readBitbucketAuth(repo, home)).toBe(basic(email, token));
    },
  );

  test("SC5: with neither .env holding the keys, auth is null and openGitHost says Bitbucket isn't connected", async () => {
    const home = tempDir();
    const repo = makeRepo("gitHost: bitbucket\n");
    execFileSync("git", ["remote", "add", "origin", "git@bitbucket.org:ws/repo.git"], {
      cwd: repo,
    });
    expect(await readBitbucketAuth(repo, home)).toBeNull();
    const host = await openGitHost(repo, { home });
    if (host.ok) throw new Error("expected a failure");
    expect(host.error).toContain("Bitbucket isn't connected for this project");
    expect(host.error).toContain(join(home, ".env"));
  });
});

const FULL_HEAD = "0123456789abcdef0123456789abcdef01234567";

const GH_PR_7 = {
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  title: "T",
  body: "",
  headRefName: "feat",
  baseRefName: "main",
  headRefOid: FULL_HEAD,
  isDraft: false,
  isCrossRepository: false,
};

type Sent = Readonly<{ method: string; url: string; auth: string; body: unknown }>;

const bitbucketPr = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  title: "T",
  description: "B",
  state: "OPEN",
  draft: false,
  source: {
    branch: { name: "feat" },
    commit: { hash: FULL_HEAD.slice(0, 12) },
    repository: { full_name: "ws/repo" },
  },
  destination: { branch: { name: "main" }, repository: { full_name: "ws/repo" } },
  links: { html: { href: "https://bitbucket.org/ws/repo/pull-requests/5" } },
  ...overrides,
});

const API = "https://api.bitbucket.org/2.0/repositories/ws/repo";

// A Bitbucket that answers by method and path; answer returns the JSON for one request.
const fakeBitbucket = (answer: (method: string, path: string, body: unknown) => unknown) => {
  const sent: Sent[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init?.headers);
    sent.push({ method, url, auth: headers.get("Authorization") ?? "", body });
    const path = url.slice(API.length);
    const reply = path.startsWith("/commit/") ? { hash: FULL_HEAD } : answer(method, path, body);
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  return { sent, fetch };
};

const bitbucketRepo = (): { repo: string; home: string } => {
  const home = tempDir();
  const repo = makeRepo("gitHost: bitbucket\n");
  execFileSync("git", ["remote", "add", "origin", "git@bitbucket.org:ws/repo.git"], { cwd: repo });
  writeFileSync(join(home, ".env"), "BITBUCKET_EMAIL=a@b.c\nBITBUCKET_API_TOKEN=tok\n");
  return { repo, home };
};

const openBitbucket = async (answer: (method: string, path: string, body: unknown) => unknown) => {
  const { repo, home } = bitbucketRepo();
  const bitbucket = fakeBitbucket(answer);
  const host = await openGitHost(repo, { home, fetch: bitbucket.fetch });
  if (!host.ok) throw new Error(host.error);
  return { host: host.value, sent: bitbucket.sent };
};

describe("bitbucketAccount", () => {
  const answering = (status: number, body: unknown) => async (): Promise<Response> =>
    new Response(JSON.stringify(body), { status });
  const ORIGIN = "git@bitbucket.org:ws/repo.git";

  test.each<[string, boolean, string, () => Promise<Response>, RegExp]>([
    [
      "a token Bitbucket answers 401 on was rejected",
      true,
      ORIGIN,
      answering(401, {}),
      /Bitbucket rejected the token.*BITBUCKET_API_TOKEN/,
    ],
    [
      "an accepted token is the account's nickname",
      true,
      ORIGIN,
      answering(200, { nickname: "aks", display_name: "A" }),
      /^connected as aks$/,
    ],
    [
      "an accepted token with only a display name is that name",
      true,
      ORIGIN,
      answering(200, { display_name: "Aman K" }),
      /^connected as Aman K$/,
    ],
    [
      "an accepted token with no name in the reply is your account",
      true,
      ORIGIN,
      answering(200, {}),
      /^connected as your account$/,
    ],
    [
      "an origin off Bitbucket gives the remote message",
      true,
      "git@github.com:o/r.git",
      answering(200, { nickname: "aks" }),
      /git remote origin points somewhere else/,
    ],
  ])("SC11: %s", async (_label, token, origin, fetch, expected) => {
    const repo = makeRepo("gitHost: bitbucket\n");
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo });
    const home = tempDir();
    if (token) {
      writeFileSync(join(home, ".env"), "BITBUCKET_EMAIL=a@b.c\nBITBUCKET_API_TOKEN=tok\n");
    }
    const account = await bitbucketAccount(repo, { home, fetch });
    const said = account.ok ? `connected as ${account.value}` : account.error;
    expect(said).toMatch(expected);
  });
});

describe("Bitbucket host", () => {
  test("SC3: open creates the pull request, then a second open updates the same one", async () => {
    let listed: unknown[] = [];
    const { host, sent } = await openBitbucket((method, path, body) => {
      if (method === "GET" && path.startsWith("/pullrequests?pagelen=50&q="))
        return { values: listed };
      if (method === "POST" && path === "/pullrequests") return bitbucketPr();
      if (method === "GET" && path === "/pullrequests/5") return bitbucketPr();
      if (method === "PUT" && path === "/pullrequests/5") {
        return bitbucketPr(typeof body === "object" && body !== null ? { ...body } : {});
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    const first = await host.open({
      branch: "feat",
      base: "main",
      title: "T",
      body: "B",
      draft: false,
    });
    if (!first.ok) throw new Error(first.error);
    const post = sent.find((request) => request.method === "POST");
    expect(post?.url).toBe(`${API}/pullrequests`);
    expect(post?.body).toMatchObject({
      title: "T",
      description: "B",
      source: { branch: { name: "feat" } },
      destination: { branch: { name: "main" } },
    });
    expect(first.value.action).toBe("created");
    expect(first.value.pr).toMatchObject({
      number: 5,
      url: "https://bitbucket.org/ws/repo/pull-requests/5",
      head: FULL_HEAD,
    });
    expect(sent.every((request) => request.auth === basic("a@b.c", "tok"))).toBe(true);

    listed = [bitbucketPr()];
    const before = sent.length;
    const second = await host.open({
      branch: "feat",
      base: "main",
      title: "T2",
      body: "B",
      draft: false,
    });
    if (!second.ok) throw new Error(second.error);
    const again = sent.slice(before);
    expect(again.some((request) => request.method === "POST")).toBe(false);
    expect(again.find((request) => request.method === "PUT")).toMatchObject({
      url: `${API}/pullrequests/5`,
      body: { title: "T2" },
    });
    expect(second.value.action).toBe("updated");
  });

  test.each(["5", "https://bitbucket.org/ws/repo/pull-requests/5"])(
    "SC4: view(%s) returns pull request 5 of ws/repo, open",
    async (pr) => {
      const { host } = await openBitbucket(() => bitbucketPr());
      const viewed = await host.view(pr);
      if (!viewed.ok) throw new Error(viewed.error);
      expect(viewed.value).toMatchObject({ number: 5, repo: "ws/repo", state: "open" });
    },
  );

  test.each([
    ["https://bitbucket.org/other/repo/pull-requests/5", "ws/repo"],
    ["main", "not a Bitbucket pull request"],
  ])("SC4: view(%s) is refused without a request", async (pr, message) => {
    const { host, sent } = await openBitbucket(() => bitbucketPr());
    const viewed = await host.view(pr);
    if (viewed.ok) throw new Error("expected a failure");
    expect(viewed.error).toContain(message);
    expect(sent).toHaveLength(0);
  });

  test("SC4: a pull request with no description and no draft reads as an empty body, not a draft", async () => {
    const { description: _d, draft: _r, ...bare } = bitbucketPr();
    const { host } = await openBitbucket(() => bare);
    const viewed = await host.view("5");
    if (!viewed.ok) throw new Error(viewed.error);
    expect(viewed.value).toMatchObject({ body: "", draft: false });
  });

  test.each(["DECLINED", "SUPERSEDED"])("SC4: a %s pull request reads as closed", async (state) => {
    const { host } = await openBitbucket(() => bitbucketPr({ state }));
    const viewed = await host.view("5");
    if (!viewed.ok) throw new Error(viewed.error);
    expect(viewed.value.state).toBe("closed");
  });

  test.each<[string, string | undefined, object]>([
    ["no link posts on the conversation", undefined, {}],
    [
      "this pull request's comment link replies inside that thread",
      "https://bitbucket.org/ws/repo/pull-requests/5#comment-42",
      { parent: { id: 42 } },
    ],
    [
      "another pull request's comment link posts on the conversation",
      "https://bitbucket.org/ws/repo/pull-requests/6#comment-42",
      {},
    ],
  ])("SC18: comment with %s, under yok's marker", async (_label, replyTo, parent) => {
    const link = "https://bitbucket.org/ws/repo/pull-requests/5#comment-90";
    const { host, sent } = await openBitbucket((method, path) => {
      if (method === "POST" && path === "/pullrequests/5/comments") {
        return { id: 90, links: { html: { href: link } } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const posted = await host.comment("5", "Done", replyTo);
    if (!posted.ok) throw new Error(posted.error);
    expect(posted.value).toBe(link);
    expect(sent.map((request) => request.body)).toEqual([
      { content: { raw: "[yok]: Done" }, ...parent },
    ]);
  });

  test('SC4: edit("5", { title: "X" }) PUTs exactly { title: "X" }', async () => {
    const { host, sent } = await openBitbucket(() => bitbucketPr({ title: "X" }));
    const edited = await host.edit("5", { title: "X" });
    if (!edited.ok) throw new Error(edited.error);
    expect(sent.find((request) => request.method === "PUT")?.body).toEqual({ title: "X" });
  });
});

describe("GitHub host", () => {
  test("SC6: open runs gh pr create with the body in a file, then gh pr edit for the branch's open one", async () => {
    const repo = makeRepo("");
    const ghPr = {
      number: 7,
      url: "https://github.com/o/r/pull/7",
      state: "OPEN",
      title: "T",
      body: "line1\nline2",
      headRefName: "feat",
      baseRefName: "main",
      headRefOid: FULL_HEAD,
      isDraft: true,
      isCrossRepository: false,
    };
    let listed: unknown[] = [];
    const calls: { args: readonly string[]; bodyFile: string | null }[] = [];
    const exec = async (command: string, args: readonly string[]) => {
      const fileAt = args.indexOf("--body-file");
      const bodyFile = fileAt === -1 ? null : readFileSync(args[fileAt + 1] ?? "", "utf8");
      if (command === "gh") calls.push({ args, bodyFile });
      const replies: Readonly<Record<string, string>> = {
        list: JSON.stringify(listed),
        create: `${ghPr.url}\n`,
      };
      return { code: 0, stdout: replies[args[1] ?? ""] ?? JSON.stringify(ghPr), stderr: "" };
    };
    const host = await openGitHost(repo, { exec });
    if (!host.ok) throw new Error(host.error);

    const request = { branch: "feat", base: "main", title: "T", body: "line1\nline2", draft: true };
    const first = await host.value.open(request);
    if (!first.ok) throw new Error(first.error);
    const create = calls.find((call) => call.args[1] === "create");
    expect(create?.args.join(" ")).toMatch(
      /^pr create --head feat --base main --title T --body-file \S+ --draft$/,
    );
    expect(create?.bodyFile).toBe("line1\nline2");
    expect(first.value.action).toBe("created");

    listed = [ghPr];
    const before = calls.length;
    const second = await host.value.open(request);
    if (!second.ok) throw new Error(second.error);
    const again = calls.slice(before);
    expect(again.some((call) => call.args[1] === "create")).toBe(false);
    expect(again.find((call) => call.args[1] === "edit")?.args.join(" ")).toMatch(
      /^pr edit --title T --body-file \S+ -- 7$/,
    );
    expect(second.value.action).toBe("updated");
  });

  test.each<[string, string | undefined, RegExp]>([
    ["no link runs gh pr comment", undefined, /^pr comment --body-file (\S+) -- 7$/],
    [
      "a thread link runs gh api …/replies",
      "https://github.com/o/r/pull/7#discussion_r55",
      /^api repos\/o\/r\/pulls\/7\/comments\/55\/replies -F body=@(\S+) --jq \.html_url$/,
    ],
    [
      "another pull request's thread link runs gh pr comment on this one",
      "https://github.com/o/r/pull/8#discussion_r55",
      /^pr comment --body-file (\S+) -- 7$/,
    ],
    [
      "another repo's thread link runs gh pr comment on this one",
      "https://github.com/x/y/pull/7#discussion_r55",
      /^pr comment --body-file (\S+) -- 7$/,
    ],
  ])(
    "SC19: comment with %s on a marked body file and returns gh's URL",
    async (_l, replyTo, call) => {
      const repo = makeRepo("");
      const url = "https://github.com/o/r/pull/7#issuecomment-1";
      const calls: { args: string; body: string }[] = [];
      const exec = async (_command: string, args: readonly string[]) => {
        if (args[1] === "view") return { code: 0, stdout: JSON.stringify(GH_PR_7), stderr: "" };
        const file = call.exec(args.join(" "))?.[1] ?? "";
        calls.push({ args: args.join(" "), body: file === "" ? "" : readFileSync(file, "utf8") });
        return { code: 0, stdout: `${url}\n`, stderr: "" };
      };
      const host = await openGitHost(repo, { exec });
      if (!host.ok) throw new Error(host.error);
      const posted = await host.value.comment("7", "Done", replyTo);
      if (!posted.ok) throw new Error(posted.error);
      expect(posted.value).toBe(url);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.args).toMatch(call);
      expect(calls[0]?.body).toBe("[yok]: Done");
    },
  );
});

describe("GitHub pull request author", () => {
  const viewWith = async (reply: object) => {
    const exec = async () => ({ code: 0, stdout: JSON.stringify(reply), stderr: "" });
    const host = await openGitHost(makeRepo(""), { exec });
    if (!host.ok) throw new Error(host.error);
    const viewed = await host.value.view("7");
    if (!viewed.ok) throw new Error(viewed.error);
    return viewed.value;
  };
  const without: PullRequest = {
    repo: "o/r",
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "open",
    title: "T",
    body: "",
    branch: "feat",
    base: "main",
    head: FULL_HEAD,
    draft: false,
    fromFork: false,
  };

  test.each<[string, object, PullRequest]>([
    [
      "author ann gives author ann",
      { ...GH_PR_7, author: { login: "ann" } },
      { ...without, author: "ann" },
    ],
    ["author null gives no author", { ...GH_PR_7, author: null }, without],
    ["no author key gives no author", GH_PR_7, without],
  ])("SC9103: gh pr view with %s", async (_label, reply, expected) => {
    expect(await viewWith(reply)).toEqual(expected);
  });
});

describe("fork pull requests", () => {
  const ghPr = (number: number, fork: boolean) => ({
    number,
    url: `https://github.com/o/r/pull/${number}`,
    state: "OPEN",
    title: "T",
    body: "B",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: FULL_HEAD,
    isDraft: false,
    isCrossRepository: fork,
  });
  // gh answering list with listed, create with own's URL, and anything else with viewed
  const openGitHub = async (listed: readonly object[], viewed: object) => {
    const calls: string[] = [];
    const exec = async (_command: string, args: readonly string[]) => {
      calls.push(args.slice(0, 2).join(" "));
      const replies: Readonly<Record<string, string>> = {
        list: JSON.stringify(listed),
        create: "https://github.com/o/r/pull/7\n",
      };
      return { code: 0, stdout: replies[args[1] ?? ""] ?? JSON.stringify(viewed), stderr: "" };
    };
    const host = await openGitHost(makeRepo(""), { exec });
    if (!host.ok) throw new Error(host.error);
    return { host: host.value, calls };
  };
  const forkBb = bitbucketPr({
    source: { ...bitbucketPr().source, repository: { full_name: "stranger/repo" } },
  });

  test("SEC: on GitHub, find skips a fork's pull request with the same branch name, and open creates its own instead of editing the fork's", async () => {
    const both = await openGitHub([ghPr(9, true), ghPr(7, false)], ghPr(7, false));
    const found = await both.host.find("feat");
    if (!found.ok) throw new Error(found.error);
    expect(found.value?.number).toBe(7);

    const { host, calls } = await openGitHub([ghPr(9, true)], ghPr(7, false));
    expect(await host.find("feat")).toEqual({ ok: true, value: null });
    const request = { branch: "feat", base: "main", title: "T", body: "B", draft: false };
    const opened = await host.open(request);
    if (!opened.ok) throw new Error(opened.error);
    expect(opened.value.action).toBe("created");
    expect(calls).not.toContain("pr edit");
  });

  test("SEC: on GitHub, edit refuses a fork's pull request before running gh pr edit", async () => {
    const { host, calls } = await openGitHub([], ghPr(9, true));
    const edited = await host.edit("9", { title: "X" });
    if (edited.ok) throw new Error("expected a refusal");
    expect(edited.error).toContain("comes from a fork");
    expect(calls).not.toContain("pr edit");
  });

  test("SEC: on Bitbucket, find filters forks in code and skips one it gets", async () => {
    const { host, sent } = await openBitbucket(() => ({ values: [forkBb] }));
    expect(await host.find("feat")).toEqual({ ok: true, value: null });
    expect(sent.map((request) => request.url.split("/").at(-1))).toHaveLength(1);
    expect(sent.some((request) => request.url.includes("/commit/"))).toBe(false);
  });

  test.each([
    ["a quote", 'we"ird', 'source.branch.name="we\\"ird"'],
    ["a backslash", "a\\b", 'source.branch.name="a\\\\b"'],
    ["a backslash before a quote", 'a\\"b', 'source.branch.name="a\\\\\\"b"'],
  ])("SEC: on Bitbucket, find escapes %s in the branch name", async (_label, branch, expected) => {
    const { host, sent } = await openBitbucket(() => ({ values: [] }));
    await host.find(branch);
    const url = new URL(sent[0]?.url ?? "");
    expect(url.searchParams.get("q")).toBe(`${expected} AND state="OPEN"`);
    expect(url.searchParams.get("pagelen")).toBe("50");
  });

  test("SEC: on Bitbucket, find reads on past a page of fork pull requests to the real one", async () => {
    const { host, sent } = await openBitbucket((_method, path) =>
      path.includes("page=2")
        ? { values: [bitbucketPr()] }
        : { values: [forkBb], next: `${API}/pullrequests?pagelen=50&page=2` },
    );
    const found = await host.find("feat");
    if (!found.ok) throw new Error(found.error);
    expect(found.value?.number).toBe(5);
    expect(sent.filter((request) => request.url.includes("/pullrequests?"))).toHaveLength(2);
  });

  test("SEC: on Bitbucket, edit refuses a fork's pull request without a PUT", async () => {
    const { host, sent } = await openBitbucket(() => forkBb);
    const edited = await host.edit("5", { title: "X" });
    if (edited.ok) throw new Error("expected a refusal");
    expect(edited.error).toContain("comes from a fork");
    expect(sent.some((request) => request.method === "PUT")).toBe(false);
  });
});

describe("Bitbucket refusals", () => {
  const SECRET = "SECRET-TOKEN";
  const auth = basic("a@b.c", SECRET);
  const home = "/home/p/.yok";
  const failure = async (fetch: (url: string) => Promise<Response>): Promise<string> => {
    const error = await callBitbucket({ auth, fetch, home }, "/user").catch((e: Error) => e);
    if (!(error instanceof Error)) throw new Error("expected a refusal");
    return error.message;
  };
  const status = (code: number) => async (): Promise<Response> =>
    new Response(JSON.stringify({ error: { message: "nope" } }), { status: code });
  // the error a failed fetch carries holds the request's URL
  const rejected = (url: string): Promise<Response> =>
    Promise.reject(new Error(`fetch failed: ${url}`));

  test.each([401, 403])(
    "SC12: HTTP %d names Bitbucket, the token and the home .env path, and holds neither the token nor its base64 form",
    async (code) => {
      const message = await failure(status(code));
      expect(message).toContain("Bitbucket");
      expect(message).toContain("BITBUCKET_API_TOKEN");
      expect(message).toContain(join(home, ".env"));
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(auth.slice("Basic ".length));
    },
  );

  test.each<[string, (url: string) => Promise<Response>]>([
    ["HTTP 500", status(500)],
    ["HTTP 429", status(429)],
    ["a rejected request", rejected],
  ])(
    "SC12: %s says Bitbucket didn't answer and the step can be retried, and holds neither the token nor its base64 form",
    async (_label, fetch) => {
      const message = await failure(fetch);
      expect(message).toContain("Bitbucket didn't answer");
      expect(message).toContain("the step can be retried");
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(auth.slice("Basic ".length));
    },
  );
});

describe("GitHub discussion", () => {
  const ghPr = {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    title: "T",
    body: "B",
    headRefName: "feat",
    baseRefName: "main",
    headRefOid: FULL_HEAD,
    isDraft: false,
    isCrossRepository: false,
  };
  const AT = "2026-11-30T10:00:00Z";
  const H1 = "1111111111111111111111111111111111111111";
  const ghNote = (login: string, authorAssociation: string, body: string) => ({
    author: { login },
    authorAssociation,
    body,
    url: `https://github.com/o/r/pull/7#${login}`,
    createdAt: AT,
  });
  const ghThreadNote = (databaseId: number, body: string, createdAt = AT) => ({
    ...ghNote("sam", "MEMBER", body),
    databaseId,
    createdAt,
    originalCommit: { oid: H1 },
    diffHunk: "@@ -1,3 +1,5 @@\n a\n+b\n+c",
  });
  const ghThread = (
    path: string,
    resolved: boolean,
    outdated: boolean,
    more = false,
    place: Record<string, unknown> = {},
    nodes: readonly object[] = [ghThreadNote(1, `fix ${path}`)],
  ) => ({
    id: `PRRT_${path}`,
    isResolved: resolved,
    isOutdated: outdated,
    path,
    line: 3,
    originalStartLine: null,
    originalLine: 3,
    diffSide: "RIGHT",
    subjectType: "LINE",
    ...place,
    comments: { pageInfo: { hasNextPage: more }, nodes },
  });
  const page = (nodes: readonly object[], endCursor: string | null) => ({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes },
        },
      },
    },
  });
  const review = (id: string, state: string, submittedAt: string | null) => ({
    id,
    author: { login: "lee" },
    authorAssociation: "MEMBER",
    body: "tighten",
    state,
    submittedAt,
  });
  const defaultConversation = {
    comments: [
      { ...ghNote("owner", "OWNER", "please rename"), id: "IC_1" },
      { ...ghNote("bot", "NONE", "[yok]: Done"), id: "IC_2" },
    ],
    reviews: [review("PRR_1", "COMMENTED", AT)],
  };
  // gh answering the view, the conversation, and each GraphQL call with the next page
  const openGitHub = async (
    pages: readonly object[],
    conversation: object = defaultConversation,
  ) => {
    const graphql: (readonly string[])[] = [];
    const exec = async (_command: string, args: readonly string[]) => {
      if (args[0] === "api") {
        graphql.push(args);
        return { code: 0, stdout: JSON.stringify(pages[graphql.length - 1]), stderr: "" };
      }
      const reply = args[3] === "comments,reviews" ? conversation : ghPr;
      return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
    };
    const host = await openGitHost(makeRepo(""), { exec });
    if (!host.ok) throw new Error(host.error);
    return { host: host.value, graphql };
  };

  test("SC22: discussion reads every page of threads and marks trusted and yok's own notes", async () => {
    const { host, graphql } = await openGitHub([
      page([ghThread("a.ts", true, false)], "CURSOR"),
      page([ghThread("b.ts", false, true)], null),
    ]);
    const read = await host.discussion("7");
    if (!read.ok) throw new Error(read.error);
    expect(
      read.value.threads.map(({ path, resolved, outdated }) => ({ path, resolved, outdated })),
    ).toEqual([
      { path: "a.ts", resolved: true, outdated: false },
      { path: "b.ts", resolved: false, outdated: true },
    ]);
    expect(
      read.value.comments.map(({ author, trusted, byYok }) => ({ author, trusted, byYok })),
    ).toEqual([
      { author: "owner", trusted: true, byYok: false },
      { author: "bot", trusted: false, byYok: true },
    ]);
    expect(read.value.reviews).toEqual([
      {
        id: "PRR_1",
        author: "lee",
        trusted: true,
        byYok: false,
        body: "tighten",
        createdAt: AT,
        state: "COMMENTED",
      },
    ]);
    expect(graphql).toHaveLength(2);
    expect(graphql[0]).not.toContain("after=CURSOR");
    expect(graphql[1]?.join(" ")).toContain("-f after=CURSOR");
  });

  test("discussion marks what a GitHub app wrote, in a thread, in the conversation and as a review, and nothing a person wrote", async () => {
    const byApp = { ...ghThreadNote(1, "nit"), author: { __typename: "Bot", login: "helper" } };
    const byPerson = { ...ghThreadNote(2, "ok"), author: { __typename: "User", login: "sam" } };
    const reply = page([ghThread("a.ts", false, false, false, {}, [byApp, byPerson])], null);
    const wrote = (id: string, __typename: string) => ({ id, author: { __typename } });
    const { pullRequest } = reply.data.repository;
    Object.assign(pullRequest, {
      comments: { nodes: [wrote("IC_1", "User"), wrote("IC_2", "Bot")] },
      reviews: { nodes: [wrote("PRR_1", "Bot")] },
    });
    const { host } = await openGitHub([reply]);
    const read = await host.discussion("7");
    if (!read.ok) throw new Error(read.error);
    const { threads, comments, reviews } = read.value;
    expect(threads[0]?.comments.map(({ bot }) => bot)).toEqual([true, undefined]);
    expect(comments.map(({ bot }) => bot)).toEqual([undefined, true]);
    expect(reviews.map(({ bot }) => bot)).toEqual([true]);
  });

  test("SC9201: discussion gives each thread its id, side, file flag, lines, commit and hunk, and each comment its id and time", async () => {
    const LATER = "2026-11-30T11:00:00Z";
    const { host, graphql } = await openGitHub(
      [
        page(
          [
            ghThread(
              "src/a.ts",
              false,
              false,
              false,
              { id: "PRRT_1", originalStartLine: 3, originalLine: 5 },
              [ghThreadNote(11, "first"), ghThreadNote(12, "second", LATER)],
            ),
            ghThread("src/b.ts", false, false, false, {
              id: "PRRT_2",
              subjectType: "FILE",
              line: null,
              originalLine: null,
            }),
            ghThread("src/c.ts", false, false, false, { id: "PRRT_3", diffSide: "LEFT" }),
          ],
          null,
        ),
      ],
      {
        comments: [{ ...ghNote("owner", "OWNER", "hi"), id: "IC_1" }],
        reviews: [review("PRR_1", "APPROVED", LATER), review("PRR_2", "PENDING", null)],
      },
    );
    const read = await host.discussion("7");
    if (!read.ok) throw new Error(read.error);
    const [a, b, c] = read.value.threads;
    expect(a).toMatchObject({
      id: "PRRT_1",
      startLine: 3,
      originalLine: 5,
      side: "new",
      onFile: false,
      originalCommit: H1,
      diffHunk: "@@ -1,3 +1,5 @@\n a\n+b\n+c",
    });
    expect(a?.comments.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: "11", createdAt: AT },
      { id: "12", createdAt: LATER },
    ]);
    expect(b).toMatchObject({ id: "PRRT_2", onFile: true, startLine: null, originalLine: null });
    expect(c).toMatchObject({ id: "PRRT_3", side: "old", startLine: null });
    expect(read.value.comments.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: "IC_1", createdAt: AT },
    ]);
    expect(read.value.reviews.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual([
      { id: "PRR_1", createdAt: LATER },
    ]);
    const query = graphql[0]?.join(" ") ?? "";
    expect(query).toContain("originalStartLine originalLine diffSide subjectType");
    expect(query).toContain("databaseId");
    expect(query).toContain("createdAt");
    expect(query).toContain("originalCommit { oid } diffHunk");
  });

  test("SC22: a thread with more comments than one page fails the discussion", async () => {
    const { host } = await openGitHub([page([ghThread("long.ts", false, false, true)], null)]);
    const read = await host.discussion("7");
    if (read.ok) throw new Error("expected a failure");
    expect(read.error).toContain("more comments than yok reads (100)");
  });
});

describe("GitHub posting", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const AT = "2026-12-04T10:00:00Z";
  const posted = (id: number, body: string) => ({
    id,
    node_id: `IC_${id}`,
    user: { login: "pat" },
    author_association: "MEMBER",
    body,
    html_url: `https://github.com/o/r/pull/7#discussion_r${id}`,
    created_at: AT,
  });
  type Call = Readonly<{ args: string; body: string | null }>;
  // gh answering pr view with PR 7 at H2 and each api call with reply(path, args); a reply of
  // null exits 1 with GitHub's refusal. Each call's body file is read while it still exists.
  const openPoster = async (
    reply: (path: string, args: string) => object | null,
    refusal = "gh: Validation Failed (HTTP 422)",
  ) => {
    const calls: Call[] = [];
    const exec = async (_command: string, args: readonly string[]) => {
      if (args[0] === "pr") {
        return { code: 0, stdout: JSON.stringify({ ...GH_PR_7, headRefOid: H2 }), stderr: "" };
      }
      const file = args.find((arg) => arg.startsWith("body=@"))?.slice("body=@".length);
      calls.push({
        args: args.join(" "),
        body: file === undefined ? null : readFileSync(file, "utf8"),
      });
      const answer = reply(args[1] ?? "", args.join(" "));
      if (answer === null) return { code: 1, stdout: "", stderr: refusal };
      return { code: 0, stdout: JSON.stringify(answer), stderr: "" };
    };
    const host = await openGitHost(makeRepo(""), { exec });
    if (!host.ok) throw new Error(host.error);
    return { host: host.value, calls };
  };
  const thread = (fields: Partial<NewThread>): NewThread => ({
    path: "src/a.ts",
    commit: H1,
    side: "new",
    startLine: null,
    line: 12,
    body: "Rename this",
    ...fields,
  });
  const BODY = /-F body=@\S+/;

  test.each<[string, Partial<NewThread>, RegExp]>([
    [
      "a new-side line",
      {},
      /^api repos\/o\/r\/pulls\/7\/comments -F body=@\S+ -f commit_id=1{40} -f path=src\/a\.ts -F line=12 -f side=RIGHT$/,
    ],
    [
      "an old-side range",
      { side: "old", startLine: 3, line: 5 },
      /^api repos\/o\/r\/pulls\/7\/comments -F body=@\S+ -f commit_id=1{40} -f path=src\/a\.ts -F line=5 -f side=LEFT -F start_line=3 -f start_side=LEFT$/,
    ],
    [
      "a whole file",
      { line: null },
      /^api repos\/o\/r\/pulls\/7\/comments -F body=@\S+ -f commit_id=1{40} -f path=src\/a\.ts -f subject_type=file$/,
    ],
  ])(
    "SC9301: startThread on %s posts the words as typed against the commit given",
    async (_l, fields, call) => {
      const { host, calls } = await openPoster(() => posted(901, "Rename this"));
      const started = await host.startThread("7", thread(fields));
      if (!started.ok) throw new Error(started.error);
      expect(calls).toEqual([{ args: expect.stringMatching(call), body: "Rename this" }]);
      expect(calls[0]?.args).not.toContain(H2);
      expect(started.value).toEqual({
        id: "901",
        author: "pat",
        trusted: true,
        byYok: false,
        body: "Rename this",
        url: "https://github.com/o/r/pull/7#discussion_r901",
        createdAt: AT,
      });
    },
  );

  test("SC9302: a refused file thread becomes a conversation comment naming the file; a refused line thread fails with GitHub's words", async () => {
    const file = await openPoster((path, args) => {
      if (args.includes("subject_type=file")) return null;
      return path === "repos/o/r/issues/7/comments" ? posted(902, "") : null;
    });
    const fallback = await file.host.startThread("7", thread({ line: null }));
    if (!fallback.ok) throw new Error(fallback.error);
    expect(file.calls[1]?.args).toMatch(/^api repos\/o\/r\/issues\/7\/comments -F body=@\S+$/);
    expect(file.calls[1]?.body).toBe("On `src/a.ts`:\n\nRename this");
    expect(fallback.value.id).toBe("IC_902");

    const line = await openPoster((path) =>
      path === "repos/o/r/issues/7/comments" ? posted(902, "") : null,
    );
    const refused = await line.host.startThread("7", thread({}));
    if (refused.ok) throw new Error("expected a failure");
    expect(refused.error).toContain("HTTP 422");
    expect(line.calls.map((call) => call.args).join("\n")).not.toContain("issues");
  });

  test("SC9302: a file thread that fails for any reason but GitHub's validation refusal fails with that error and posts no conversation comment", async () => {
    const file = await openPoster(
      (path) => (path === "repos/o/r/issues/7/comments" ? posted(902, "") : null),
      "gh: Bad Gateway (HTTP 502)",
    );
    const failed = await file.host.startThread("7", thread({ line: null }));
    if (failed.ok) throw new Error("expected a failure");
    expect(failed.error).toContain("HTTP 502");
    expect(file.calls.map((call) => call.args).join("\n")).not.toContain("issues");
  });

  test("SC9303: reply and post send the words as typed to the replies and issue-comments endpoints", async () => {
    const { host, calls } = await openPoster((path) =>
      path.endsWith("/replies") ? posted(903, "Thanks") : posted(904, "Looks good"),
    );
    const replied = await host.reply("7", "55", "Thanks");
    const said = await host.post("7", "Looks good");
    if (!replied.ok || !said.ok) throw new Error("expected both to post");
    expect(calls).toEqual([
      {
        args: expect.stringMatching(
          /^api repos\/o\/r\/pulls\/7\/comments\/55\/replies -F body=@\S+$/,
        ),
        body: "Thanks",
      },
      {
        args: expect.stringMatching(/^api repos\/o\/r\/issues\/7\/comments -F body=@\S+$/),
        body: "Looks good",
      },
    ]);
    expect(calls.every((call) => BODY.test(call.args))).toBe(true);
    expect(replied.value.id).toBe("903");
    expect(said.value.id).toBe("IC_904");
  });

  test("SC9304: setResolved runs GitHub's resolve and unresolve mutations, and fails with GitHub's words", async () => {
    let refuse = false;
    const { host, calls } = await openPoster(
      () => (refuse ? null : { data: {} }),
      "GraphQL: Could not resolve to a node with the global id of 'PRRT_1'",
    );
    expect(await host.setResolved("PRRT_1", true)).toEqual({ ok: true, value: undefined });
    expect(await host.setResolved("PRRT_1", false)).toEqual({ ok: true, value: undefined });
    expect(calls[0]?.args).toMatch(
      /^api graphql -f query=mutation.*resolveReviewThread.* -f id=PRRT_1$/s,
    );
    expect(calls[0]?.args).not.toContain("unresolveReviewThread");
    expect(calls[1]?.args).toContain("unresolveReviewThread");

    refuse = true;
    const failed = await host.setResolved("PRRT_1", true);
    if (failed.ok) throw new Error("expected a failure");
    expect(failed.error).toContain("Could not resolve to a node");
  });

  test("SC9305: Bitbucket refuses every GitHub-only method without a request", async () => {
    const { host, sent } = await openBitbucket(() => ({}));
    const refused = {
      ok: false as const,
      error: expect.stringContaining("not supported on Bitbucket"),
    };
    expect({
      startThread: await host.startThread("5", thread({})),
      reply: await host.reply("5", "55", "Thanks"),
      post: await host.post("5", "Looks good"),
      setResolved: await host.setResolved("PRRT_1", true),
      checks: await host.checks("5"),
      watch: await host.watch("5"),
      readCheck: await host.readCheck("5", "Test / unit"),
      hasPermission: await host.hasPermission("5", "pat", "write"),
      status: await host.status("5"),
      merge: await host.merge("5", "merge", FULL_HEAD),
    }).toEqual({
      startThread: refused,
      reply: refused,
      post: refused,
      setResolved: refused,
      checks: refused,
      watch: refused,
      readCheck: refused,
      hasPermission: refused,
      status: refused,
      merge: refused,
    });
    expect(sent).toHaveLength(0);
  });
});

describe("GitHub checks and merge", () => {
  // gh answering pr view with ROLLUP as PR 7's status checks, and pr merge with exit MERGE_CODE.
  const openGh = async (rollup: readonly object[], mergeCode = 0, view: object = {}) => {
    const calls: string[] = [];
    const exec: Exec = async (_command, args) => {
      const joined = args.join(" ");
      calls.push(joined);
      if (args[1] === "merge") {
        return mergeCode === 0
          ? { code: 0, stdout: "", stderr: "" }
          : {
              code: mergeCode,
              stdout: "",
              stderr: "Head branch was modified. Review and try again",
            };
      }
      const stdout = JSON.stringify({ statusCheckRollup: rollup, ...view });
      return { code: 0, stdout, stderr: "" };
    };
    const host = await openGitHost(makeRepo(""), { exec });
    if (!host.ok) throw new Error(host.error);
    return { host: host.value, calls };
  };
  const run = (fields: object) => ({
    __typename: "CheckRun",
    name: "test",
    workflowName: "CI",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
    ...fields,
  });

  test.each([
    ["CLEAN", "APPROVED", "ready"],
    ["UNSTABLE", "", "ready"],
    ["DIRTY", "", "conflicts"],
    ["BEHIND", "APPROVED", "behind"],
    ["BLOCKED", "REVIEW_REQUIRED", "review"],
    ["BLOCKED", "CHANGES_REQUESTED", "changes-requested"],
    ["BLOCKED", "APPROVED", "blocked"],
    ["UNKNOWN", "", "unknown"],
  ] as const)(
    "status reads GitHub's %s with review decision '%s' as %s, with the state and checks, in one call",
    async (mergeStateStatus, reviewDecision, merge) => {
      const view = { state: "OPEN", isDraft: false, mergeStateStatus, reviewDecision };
      const { host, calls } = await openGh([run({ status: "IN_PROGRESS" })], 0, view);

      const status = await host.status("7");

      expect(status).toEqual({
        ok: true,
        value: {
          state: "open",
          draft: false,
          merge,
          checks: [expect.objectContaining({ name: "CI / test", state: "pending" })],
        },
      });
      expect(calls).toEqual([
        "pr view --json state,isDraft,mergeStateStatus,reviewDecision,statusCheckRollup -- 7",
      ]);
    },
  );

  test("checks reads every check run and commit status with its state, its workflow and its link", async () => {
    const { host, calls } = await openGh([
      run({}),
      run({
        name: "lint",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/o/r/actions/runs/1/job/3",
      }),
      run({ name: "e2e", status: "IN_PROGRESS", conclusion: "" }),
      run({ name: "docs", conclusion: "SKIPPED" }),
      run({ name: "neutral", workflowName: "", conclusion: "NEUTRAL", detailsUrl: "" }),
      {
        __typename: "StatusContext",
        context: "ci/circle",
        state: "PENDING",
        targetUrl: "https://circleci.com/x",
      },
      { __typename: "StatusContext", context: "deploy", state: "ERROR", targetUrl: "" },
    ]);

    const checks = await host.checks("7");

    expect(calls).toEqual(["pr view --json statusCheckRollup -- 7"]);
    expect(checks).toEqual({
      ok: true,
      value: [
        {
          name: "CI / test",
          state: "passed",
          url: "https://github.com/o/r/actions/runs/1/job/2",
          tookMs: null,
        },
        {
          name: "CI / lint",
          state: "failed",
          url: "https://github.com/o/r/actions/runs/1/job/3",
          tookMs: null,
        },
        {
          name: "CI / e2e",
          state: "pending",
          url: "https://github.com/o/r/actions/runs/1/job/2",
          tookMs: null,
        },
        {
          name: "CI / docs",
          state: "skipped",
          url: "https://github.com/o/r/actions/runs/1/job/2",
          tookMs: null,
        },
        { name: "neutral", state: "skipped", url: null, tookMs: null },
        { name: "ci/circle", state: "pending", url: "https://circleci.com/x", tookMs: null },
        { name: "deploy", state: "failed", url: null, tookMs: null },
      ],
    });
  });

  const status = (state: string) => ({ __typename: "StatusContext", context: "ci", state });
  test.each([
    ["a SUCCESS status", "passed", status("SUCCESS")],
    ["an EXPECTED status", "pending", status("EXPECTED")],
    ["a FAILURE status", "failed", status("FAILURE")],
    ["a CANCELLED run", "failed", run({ conclusion: "CANCELLED" })],
    ["a TIMED_OUT run", "failed", run({ conclusion: "TIMED_OUT" })],
    ["an ACTION_REQUIRED run", "failed", run({ conclusion: "ACTION_REQUIRED" })],
    ["a QUEUED run", "pending", run({ status: "QUEUED", conclusion: null })],
  ] as const)("checks reads %s as %s", async (_label, state, item) => {
    const { host } = await openGh([item]);
    const checks = await host.checks("7");
    if (!checks.ok) throw new Error(checks.error);
    expect(checks.value.map((check) => check.state)).toEqual([state]);
  });

  test("checks links only to https pages, so a hostile javascript: target never reaches the page", async () => {
    const { host } = await openGh([
      run({ detailsUrl: "javascript:alert(document.cookie)" }),
      {
        __typename: "StatusContext",
        context: "ci/x",
        state: "SUCCESS",
        targetUrl: "http://ci.x/1",
      },
    ]);

    const checks = await host.checks("7");

    expect(checks).toEqual({
      ok: true,
      value: [
        { name: "CI / test", state: "passed", url: null, tookMs: null },
        { name: "ci/x", state: "passed", url: null, tookMs: null },
      ],
    });
  });

  test("checks keeps only the newest run of each check, so a re-run job counts as its last result, with how long it took", async () => {
    const { host } = await openGh([
      run({ conclusion: "FAILURE", startedAt: "2026-12-01T10:00:00Z" }),
      run({ workflowName: "Nightly", conclusion: "FAILURE", startedAt: "2026-12-01T09:00:00Z" }),
      run({
        startedAt: "2026-12-01T11:00:00Z",
        completedAt: "2026-12-01T11:02:10Z",
        detailsUrl: "https://github.com/o/r/runs/9",
      }),
      run({ conclusion: "CANCELLED", startedAt: "2026-12-01T08:00:00Z" }),
    ]);

    const checks = await host.checks("7");

    expect(checks).toEqual({
      ok: true,
      value: [
        {
          name: "CI / test",
          state: "passed",
          url: "https://github.com/o/r/runs/9",
          tookMs: 130_000,
        },
        {
          name: "Nightly / test",
          state: "failed",
          url: "https://github.com/o/r/actions/runs/1/job/2",
          tookMs: null,
        },
      ],
    });
  });

  test.each([
    ["merge", "--merge"],
    ["squash", "--squash"],
    ["rebase", "--rebase"],
  ] as const)(
    "merge with %s runs only gh pr merge %s, pinned to the head the person saw",
    async (method, flag) => {
      const { host, calls } = await openGh([]);

      const merged = await host.merge("7", method, FULL_HEAD);

      expect(calls).toEqual([`pr merge ${flag} --match-head-commit ${FULL_HEAD} -- 7`]);
      expect(merged).toEqual({ ok: true, value: undefined });
    },
  );

  test("a merge GitHub refuses fails with GitHub's words", async () => {
    const { host } = await openGh([], 1);
    const merged = await host.merge("7", "squash", FULL_HEAD);
    expect(merged).toEqual({
      ok: false,
      error: expect.stringContaining("Head branch was modified"),
    });
  });
});

describe("watching a GitHub pull request", () => {
  const PR_150 = "https://github.com/vertexcover-io/yok/pull/150";
  const RUNS = "https://github.com/vertexcover-io/yok/actions/runs";
  const HEAD = "e679d9e97aaf29edda20ace9071274ae8d16f41e";
  const BASE_HEAD = "49af6623c81ad85384502ad80d1ac5cc2ec5d81a";
  const bot = { login: "review-bot", __typename: "Bot" };
  const person = { login: "pat", __typename: "User" };
  const docsRun = {
    __typename: "CheckRun",
    status: "COMPLETED",
    checkSuite: { workflowRun: { workflow: { name: "Docs" } } },
  };
  const testRun = { ...docsRun, checkSuite: { workflowRun: { workflow: { name: "Test" } } } };

  // GitHub's reply for pull request 150, cut down, with invented logins and words. Changed so it
  // covers more: an older run of the test check, a build still running, a commit status, a person's
  // review, a review with no text and a resolved thread.
  const RECORDED = {
    url: PR_150,
    state: "MERGED",
    mergeable: "UNKNOWN",
    createdAt: "2026-12-18T13:10:00Z",
    headRefOid: HEAD,
    baseRefName: "main",
    baseRefOid: "28b6a77c".padEnd(40, "0"),
    baseRef: { target: { oid: BASE_HEAD } },
    commits: {
      nodes: [
        {
          commit: {
            committedDate: "2026-12-27T12:14:20Z",
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    ...testRun,
                    name: "test",
                    conclusion: "SUCCESS",
                    detailsUrl: `${RUNS}/1/job/1`,
                    startedAt: "2026-12-27T12:00:00Z",
                    completedAt: "2026-12-27T12:05:00Z",
                  },
                  {
                    ...testRun,
                    name: "test",
                    conclusion: "FAILURE",
                    detailsUrl: `${RUNS}/52106907008/job/161120697038`,
                    startedAt: "2026-12-27T12:14:35Z",
                    completedAt: "2026-12-27T12:20:40Z",
                  },
                  {
                    ...docsRun,
                    name: "build",
                    status: "IN_PROGRESS",
                    conclusion: null,
                    detailsUrl: `${RUNS}/52106907010/job/161120696684`,
                    startedAt: "2026-12-27T12:14:34Z",
                    completedAt: null,
                  },
                  {
                    ...docsRun,
                    name: "deploy",
                    conclusion: "SKIPPED",
                    detailsUrl: `${RUNS}/52106907010/job/161120833201`,
                    startedAt: "2026-12-27T12:14:51Z",
                    completedAt: "2026-12-27T12:14:50Z",
                  },
                  {
                    __typename: "StatusContext",
                    context: "coverage",
                    state: "FAILURE",
                    targetUrl: null,
                    startedAt: "2026-12-27T12:21:00Z",
                  },
                ],
              },
            },
          },
        },
      ],
    },
    comments: {
      nodes: [
        {
          id: "IC_1",
          author: bot,
          authorAssociation: "NONE",
          body: "One finding outside the diff.",
          url: `${PR_150}#issuecomment-1`,
          createdAt: "2026-12-18T13:15:55Z",
        },
        {
          id: "IC_2",
          author: person,
          authorAssociation: "MEMBER",
          body: "[yok]: I went through the review comments.",
          url: `${PR_150}#issuecomment-2`,
          createdAt: "2026-12-26T07:25:08Z",
        },
      ],
    },
    reviews: {
      nodes: [
        {
          id: "PRR_1",
          author: person,
          authorAssociation: "MEMBER",
          body: "Please split this up.",
          url: `${PR_150}#pullrequestreview-1`,
          submittedAt: "2026-12-18T13:15:52Z",
        },
        {
          id: "PRR_2",
          author: bot,
          authorAssociation: "NONE",
          body: "",
          url: `${PR_150}#pullrequestreview-2`,
          submittedAt: "2026-12-18T13:16:00Z",
        },
      ],
    },
    reviewThreads: {
      nodes: [
        {
          isResolved: false,
          path: "packages/core/src/workflow/evaluate.ts",
          line: 374,
          comments: {
            nodes: [
              {
                databaseId: 4977865106,
                author: bot,
                authorAssociation: "NONE",
                body: "This drops the last item.",
                url: `${PR_150}#discussion_r4977865106`,
                createdAt: "2026-12-18T13:15:52Z",
              },
            ],
          },
        },
        {
          isResolved: true,
          path: "skills/run/SKILL.md",
          line: null,
          comments: {
            nodes: [
              {
                databaseId: 4977865154,
                author: person,
                authorAssociation: "MEMBER",
                body: "Settled.",
                url: `${PR_150}#discussion_r4977865154`,
                createdAt: "2026-12-18T13:15:52Z",
              },
            ],
          },
        },
      ],
    },
  };

  const openGh = async (answer: (args: readonly string[]) => ReturnType<Exec>) => {
    const host = await openGitHost(makeRepo(""), { exec: (_command, args) => answer(args) });
    if (!host.ok) throw new Error(host.error);
    return host.value;
  };
  const watchReply = async (fields: object) => {
    const calls: (readonly string[])[] = [];
    const host = await openGh(async (args) => {
      calls.push(args);
      const reply = { data: { repository: { pullRequest: { ...RECORDED, ...fields } } } };
      return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
    });
    return { calls, watched: await host.watch(PR_150) };
  };

  test("SC9027: GitHub's recorded reply for pull request 150 gives its state, the newest run of each check with when it ended, and its open comments with bots marked, in one call", async () => {
    const { calls, watched } = await watchReply({});

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining(["owner=vertexcover-io", "name=yok", "number=150"]),
    );
    expect(watched).toEqual({
      ok: true,
      value: {
        url: PR_150,
        state: "merged",
        head: HEAD,
        base: "main",
        baseHead: BASE_HEAD,
        conflicting: null,
        headAt: "2026-12-27T12:14:20Z",
        checks: [
          {
            name: "Test / test",
            state: "failed",
            url: `${RUNS}/52106907008/job/161120697038`,
            tookMs: 365_000,
            at: "2026-12-27T12:20:40Z",
          },
          {
            name: "Docs / build",
            state: "pending",
            url: `${RUNS}/52106907010/job/161120696684`,
            tookMs: null,
            at: null,
          },
          {
            name: "Docs / deploy",
            state: "skipped",
            url: `${RUNS}/52106907010/job/161120833201`,
            tookMs: null,
            at: "2026-12-27T12:14:50Z",
          },
          {
            name: "coverage",
            state: "failed",
            url: null,
            tookMs: null,
            at: "2026-12-27T12:21:00Z",
          },
        ],
        comments: [
          {
            id: "IC_1",
            author: "review-bot",
            bot: true,
            trusted: false,
            byYok: false,
            body: "One finding outside the diff.",
            url: `${PR_150}#issuecomment-1`,
            createdAt: "2026-12-18T13:15:55Z",
            path: null,
            line: null,
          },
          {
            id: "IC_2",
            author: "pat",
            bot: false,
            trusted: true,
            byYok: true,
            body: "[yok]: I went through the review comments.",
            url: `${PR_150}#issuecomment-2`,
            createdAt: "2026-12-26T07:25:08Z",
            path: null,
            line: null,
          },
          {
            id: "PRR_1",
            author: "pat",
            bot: false,
            trusted: true,
            byYok: false,
            body: "Please split this up.",
            url: `${PR_150}#pullrequestreview-1`,
            createdAt: "2026-12-18T13:15:52Z",
            path: null,
            line: null,
          },
          {
            id: "4977865106",
            author: "review-bot",
            bot: true,
            trusted: false,
            byYok: false,
            body: "This drops the last item.",
            url: `${PR_150}#discussion_r4977865106`,
            createdAt: "2026-12-18T13:15:52Z",
            path: "packages/core/src/workflow/evaluate.ts",
            line: 374,
          },
        ],
      },
    });
  });

  test.each([
    ["CONFLICTING", true],
    ["MERGEABLE", false],
    ["UNKNOWN", null],
  ])(
    "SC9027: a pull request GitHub calls %s reads as conflicting %p",
    async (mergeable, conflicting) => {
      const { watched } = await watchReply({ state: "OPEN", mergeable });
      expect(watched).toMatchObject({ ok: true, value: { state: "open", conflicting } });
    },
  );

  test("SC9027: a closed pull request whose base branch is deleted, with no commits left and no checks, still reads", async () => {
    const { watched } = await watchReply({
      state: "CLOSED",
      baseRef: null,
      commits: { nodes: [] },
    });
    expect(watched).toMatchObject({
      ok: true,
      value: {
        state: "closed",
        base: "main",
        baseHead: RECORDED.baseRefOid,
        headAt: RECORDED.createdAt,
        checks: [],
      },
    });
  });

  test.each<[string, boolean, boolean, Awaited<ReturnType<Exec>>]>([
    ["admin", true, true, { code: 0, stdout: "admin\n", stderr: "" }],
    ["write", true, true, { code: 0, stdout: "write\n", stderr: "" }],
    ["read", true, false, { code: 0, stdout: "read\n", stderr: "" }],
    ["none", false, false, { code: 0, stdout: "none\n", stderr: "" }],
    ["a 404", false, false, { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }],
  ])(
    "SC9052: GitHub answering %s for a login gives read %p and write %p",
    async (_name, read, write, reply) => {
      const calls: string[] = [];
      const host = await openGh(async (args) => {
        calls.push(args.join(" "));
        return reply;
      });

      expect(await host.hasPermission(PR_150, "pat", "read")).toEqual({ ok: true, value: read });
      expect(await host.hasPermission(PR_150, "pat", "write")).toEqual({ ok: true, value: write });
      expect(calls[0]).toBe(
        "api repos/vertexcover-io/yok/collaborators/pat/permission --jq .permission",
      );
    },
  );

  test("SC9027: an owner or repo name gh would read as a number or a file is sent as plain text", async () => {
    const calls: (readonly string[])[] = [];
    const host = await openGh(async (args) => {
      calls.push(args);
      return { code: 1, stdout: "", stderr: "stop here" };
    });

    await host.watch("https://github.com/42/@x/pull/7");

    const sentAs = (value: string) => calls[0]?.[calls[0].indexOf(value) - 1];
    expect([sentAs("owner=42"), sentAs("name=@x"), sentAs("number=7")]).toEqual(["-f", "-f", "-F"]);
  });

  describe("reading one check", () => {
    const JOB_LINK = `${RUNS}/52106907008/job/161120697038`;
    const run = (name: string, conclusion: string, detailsUrl = JOB_LINK) => ({
      ...testRun,
      name,
      conclusion,
      detailsUrl,
      startedAt: "2026-12-27T12:14:35Z",
    });
    const status = (context: string, targetUrl: string) => ({
      __typename: "StatusContext",
      context,
      state: "FAILURE",
      targetUrl,
      startedAt: "2026-12-27T12:21:00Z",
    });
    const rollup = (nodes: readonly object[]) => ({ statusCheckRollup: { contexts: { nodes } } });
    const LOG = Array.from({ length: 310 }, (_, index) => `line ${index + 1}`);

    const readCheck = async (
      name: string,
      { here, onBase }: Readonly<{ here: readonly object[]; onBase: readonly object[] | null }>,
    ) => {
      const calls: (readonly string[])[] = [];
      const host = await openGh(async (args) => {
        calls.push(args);
        if (args[0] === "run") return { code: 0, stdout: `${LOG.join("\n")}\n`, stderr: "" };
        const pullRequest = {
          commits: { nodes: [{ commit: rollup(here) }] },
          baseRef: onBase === null ? null : { target: rollup(onBase) },
        };
        const reply = { data: { repository: { pullRequest } } };
        return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
      });
      return { calls, check: await host.readCheck(PR_150, name) };
    };

    const failed = [run("unit", "FAILURE"), run("lint", "SUCCESS")];
    test.each<[string, PRCheck["state"] | null, readonly object[] | null]>([
      ["passes on the base", "passed", [run("unit", "SUCCESS")]],
      ["fails on the base too", "failed", [run("unit", "FAILURE")]],
      ["did not run on the base", null, [run("lint", "SUCCESS")]],
      ["has a deleted base branch", null, null],
    ])(
      "SC9028: a failed check that %s has baseState %p and the last 300 lines of its job's log",
      async (_name, baseState, onBase) => {
        const { calls, check } = await readCheck("Test / unit", { here: failed, onBase });

        expect(check).toEqual({
          ok: true,
          value: {
            name: "Test / unit",
            state: "failed",
            url: JOB_LINK,
            tookMs: null,
            baseState,
            log: LOG.slice(10).join("\n"),
          },
        });
        expect(calls.at(-1)?.join(" ")).toBe(
          "run view --repo vertexcover-io/yok --job 161120697038 --log-failed",
        );
      },
    );

    test.each([
      ["a check that is no GitHub Actions job", status("Test / unit", "https://ci.example.com/8")],
      ["a check that has not failed", run("unit", "SUCCESS")],
    ])("SC9028: %s has a null log and its link, and no log is asked for", async (_name, item) => {
      const { calls, check } = await readCheck("Test / unit", { here: [item], onBase: [] });

      const url = "targetUrl" in item ? item.targetUrl : JOB_LINK;
      expect(check).toMatchObject({ ok: true, value: { url, baseState: null, log: null } });
      expect(calls).toHaveLength(1);
    });

    const readFailedJob = async (jobLog: Readonly<{ code: number; stdout: string }>) => {
      const host = await openGh(async (args) => {
        if (args[0] === "run") {
          return { code: 1, stdout: "", stderr: "run 52106907008 is still in progress" };
        }
        if (args[1] === "repos/vertexcover-io/yok/actions/jobs/161120697038/logs") {
          return { ...jobLog, stderr: "gh: Gone (HTTP 410)" };
        }
        const pullRequest = { commits: { nodes: [{ commit: rollup(failed) }] }, baseRef: null };
        const reply = { data: { repository: { pullRequest } } };
        return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
      });
      return host.readCheck(PR_150, "Test / unit");
    };

    test("SC9028: while other jobs still run, a failed check has the end of its job's whole log", async () => {
      const check = await readFailedJob({ code: 0, stdout: `${LOG.join("\n")}\n` });
      expect(check).toMatchObject({ ok: true, value: { log: LOG.slice(10).join("\n") } });
    });

    test("SC9028: a failed check whose log GitHub no longer has is still read, with a null log", async () => {
      const check = await readFailedJob({ code: 1, stdout: "" });
      expect(check).toMatchObject({
        ok: true,
        value: { state: "failed", url: JOB_LINK, log: null },
      });
    });

    test("SC9028: a check the pull request does not have is refused by name, with the names it has", async () => {
      const { check } = await readCheck("Test / e2e", { here: failed, onBase: [] });

      expect(check).toEqual({
        ok: false,
        error: `${PR_150} has no check named "Test / e2e"; its checks are "Test / unit", "Test / lint"`,
      });
    });
  });

  test("SC9052: a server error from GitHub is an error, not a no", async () => {
    const host = await openGh(async () => ({ code: 1, stdout: "", stderr: "gh: (HTTP 502)" }));
    expect(await host.hasPermission(PR_150, "pat", "write")).toEqual({
      ok: false,
      error: expect.stringContaining("HTTP 502"),
    });
  });
});

describe("Bitbucket discussion", () => {
  const MEMBER = { uuid: "{m}", display_name: "Mia", nickname: "mia" };
  const STRANGER = { uuid: "{s}", display_name: "Stan", nickname: "stan" };
  const link = (id: number) => `https://bitbucket.org/ws/repo/pull-requests/5#comment-${id}`;
  const bbComment = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    content: { raw: `c${id}` },
    user: MEMBER,
    links: { html: { href: link(id) } },
    created_on: `2026-11-30T10:00:0${id}+00:00`,
    ...extra,
  });
  const COMMENTS_PATH = "/repositories/ws/repo/pullrequests/5/comments?pagelen=100";
  const SECOND_PAGE = "/repositories/ws/repo/pullrequests/5/comments?pagelen=100&page=2";
  const firstPage = [
    bbComment(1, { inline: { path: "a.ts", to: 4 }, resolution: { type: "resolved" } }),
    bbComment(2, { inline: { path: "b.ts", to: 9 } }),
    bbComment(3, { parent: { id: 2 }, inline: { path: "b.ts", to: 9 } }),
    bbComment(4, { parent: { id: 3 } }),
  ];
  const secondPage = (stranger: object | null) => [
    bbComment(5, { parent: { id: 2 }, deleted: true }),
    bbComment(6, { parent: { id: 5 } }),
    bbComment(7, { user: stranger }),
    bbComment(8, { content: { raw: "[yok]: Done" } }),
  ];
  // Bitbucket answering the two comment pages and each membership lookup with memberStatus(uuid)
  const openDiscussion = async (
    stranger: object | null,
    memberStatus: (uuid: string) => number,
    next = `https://api.bitbucket.org/2.0${SECOND_PAGE}`,
  ) => {
    const { repo, home } = bitbucketRepo();
    const lookups: string[] = [];
    const fetched: string[] = [];
    const fetch = async (url: string): Promise<Response> => {
      fetched.push(url);
      const path = url.slice("https://api.bitbucket.org/2.0".length);
      const member = /^\/workspaces\/ws\/members\/(.+)$/.exec(path);
      if (member?.[1] !== undefined) {
        const uuid = decodeURIComponent(member[1]);
        lookups.push(uuid);
        const status = memberStatus(uuid);
        return new Response(status === 200 ? "{}" : JSON.stringify({ error: { message: "no" } }), {
          status,
        });
      }
      if (path === COMMENTS_PATH) {
        return Response.json({ values: firstPage, next });
      }
      if (path === SECOND_PAGE) return Response.json({ values: secondPage(stranger) });
      throw new Error(`unexpected ${path}`);
    };
    const host = await openGitHost(repo, { home, fetch });
    if (!host.ok) throw new Error(host.error);
    return { read: await host.value.discussion("5"), lookups, fetched };
  };
  const membersOnly = (uuid: string) => (uuid === MEMBER.uuid ? 200 : 404);

  test("SC23: comments group into threads, deleted ones drop out, and each author is asked about once", async () => {
    const { read, lookups } = await openDiscussion(STRANGER, membersOnly);
    if (!read.ok) throw new Error(read.error);
    const { threads, comments, reviews } = read.value;
    expect(threads.map(({ path, line, resolved }) => ({ path, line, resolved }))).toEqual([
      { path: "a.ts", line: 4, resolved: true },
      { path: "b.ts", line: 9, resolved: false },
    ]);
    expect(threads[1]?.comments.map((note) => note.url)).toEqual([
      link(2),
      link(3),
      link(4),
      link(6),
    ]);
    expect(threads[1]?.comments.map(({ id, createdAt }) => ({ id, createdAt }))).toEqual(
      [2, 3, 4, 6].map((id) => ({ id: String(id), createdAt: `2026-11-30T10:00:0${id}+00:00` })),
    );
    expect(comments.map(({ url, byYok }) => ({ url, byYok }))).toEqual([
      { url: link(7), byYok: false },
      { url: link(8), byYok: true },
    ]);
    expect(comments.map(({ author, trusted }) => ({ author, trusted }))).toEqual([
      { author: "stan", trusted: false },
      { author: "mia", trusted: true },
    ]);
    expect(threads.flatMap((thread) => thread.comments).every((note) => note.trusted)).toBe(true);
    expect([...lookups].sort()).toEqual([MEMBER.uuid, STRANGER.uuid].sort());
    expect(reviews).toEqual([]);
  });

  const OTHER = "https://api.bitbucket.org/2.0/repositories";
  test.each([
    ["another host", `https://evil.example/2.0${SECOND_PAGE}`],
    ["another repo", `${OTHER}/ws/other/pullrequests/5/comments?page=2`],
    ["a sibling repo sharing the prefix", `${OTHER}/ws/repo2/pullrequests/5/comments?page=2`],
    ["a dot segment", `${OTHER}/ws/repo/../other/pullrequests/5/comments?page=2`],
    ["an encoded dot segment", `${OTHER}/ws/repo/%2e%2e/other/pullrequests/5/comments?page=2`],
  ])("SC23: a next page on %s fails the discussion and is never fetched", async (_label, next) => {
    const { read, fetched } = await openDiscussion(STRANGER, membersOnly, next);
    if (read.ok) throw new Error("expected a failure");
    expect(read.error).toContain("outside ws/repo");
    expect(fetched.filter((url) => url.includes("page=2"))).toEqual([]);
    expect(fetched.some((url) => url.includes("/workspaces/"))).toBe(false);
  });

  test.each([401, 403])(
    "SC23: a %s on a membership lookup fails the discussion, so no author is counted trusted",
    async (status) => {
      const { read } = await openDiscussion(STRANGER, () => status);
      if (read.ok) throw new Error("expected a failure");
      expect(read.error).toMatch(/lacks a scope|rejected the token/);
    },
  );

  test.each([429, 500, 503])(
    "SC23: a %s on a membership lookup leaves that author untrusted, asked once, and the rest still read",
    async (status) => {
      const { read, lookups } = await openDiscussion(STRANGER, (uuid) =>
        uuid === STRANGER.uuid ? status : 200,
      );
      if (!read.ok) throw new Error(read.error);
      const stan = read.value.comments.find((note) => note.author === "stan");
      expect(stan?.trusted).toBe(false);
      expect(read.value.comments.find((note) => note.author === "mia")?.trusted).toBe(true);
      expect(lookups.filter((uuid) => uuid === STRANGER.uuid)).toHaveLength(1);
    },
  );

  test("SC23: a comment with no user reads as ghost, untrusted, with no lookup for it", async () => {
    const { read, lookups } = await openDiscussion(null, membersOnly);
    if (!read.ok) throw new Error(read.error);
    expect(read.value.comments[0]).toMatchObject({ author: "ghost", trusted: false });
    expect(lookups).toEqual([MEMBER.uuid]);
  });
});

describe("conflicts and checkout through git", () => {
  const sh = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd })
      .toString()
      .trim();
  type Origin = Readonly<{ bare: string; seed: string }>;
  // a bare repo holding main, clean (adds a.txt) and clash (edits the line main also edited),
  // pushed from seed
  const makeOrigin = (): Origin => {
    const seed = tempDir();
    sh(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "f.txt"), "one\n");
    sh(seed, "add", ".");
    sh(seed, "commit", "-qm", "init");
    sh(seed, "switch", "-qc", "clean");
    writeFileSync(join(seed, "a.txt"), "a\n");
    sh(seed, "add", ".");
    sh(seed, "commit", "-qm", "clean");
    sh(seed, "switch", "-q", "main");
    sh(seed, "switch", "-qc", "clash");
    writeFileSync(join(seed, "f.txt"), "theirs\n");
    sh(seed, "commit", "-qam", "clash");
    sh(seed, "switch", "-q", "main");
    writeFileSync(join(seed, "f.txt"), "ours\n");
    sh(seed, "commit", "-qam", "main moves");
    const bare = tempDir();
    sh(bare, "init", "-q", "--bare", "-b", "main");
    sh(seed, "remote", "add", "origin", bare);
    sh(seed, "push", "-q", "origin", "main", "clean", "clash");
    return { bare, seed };
  };
  // A test that pushes to origin makes its own; the rest share this one, each in a fresh clone.
  let shared: Origin;
  beforeAll(() => {
    shared = makeOrigin();
  });
  const cloneOf = ({ bare, seed }: Origin): { work: string; seed: string } => {
    const work = tempDir();
    sh(work, "clone", "-q", bare, ".");
    return { work, seed };
  };
  // a host whose view answers a branch name with that branch's pull request
  const fakeHost = (
    seed: string,
    fromFork = false,
    name: IPullRequests["name"] = "github",
  ): IPullRequests => {
    const fail = async () => ({ ok: false as const, error: "unused" });
    return {
      name,
      find: fail,
      open: fail,
      edit: fail,
      comment: fail,
      discussion: fail,
      startThread: fail,
      reply: fail,
      post: fail,
      setResolved: fail,
      checks: fail,
      watch: fail,
      readCheck: fail,
      hasPermission: fail,
      status: fail,
      merge: fail,
      view: async (branch) => ({
        ok: true,
        value: {
          repo: "o/r",
          number: 1,
          url: "https://github.com/o/r/pull/1",
          state: "open",
          title: "T",
          body: "",
          branch,
          base: "main",
          head: sh(seed, "rev-parse", branch),
          draft: false,
          fromFork,
        },
      }),
    };
  };

  test("SC24: a clean branch does not conflict and a clashing one does", async () => {
    const { work, seed } = cloneOf(shared);
    expect(await pullRequestConflicts(fakeHost(seed), work, "clean")).toEqual({
      ok: true,
      value: false,
    });
    expect(await pullRequestConflicts(fakeHost(seed), work, "clash")).toEqual({
      ok: true,
      value: true,
    });
  });

  test("SC24: checkout creates the branch tracking origin's, then fast-forwards it to origin's new commit", async () => {
    const { work, seed } = cloneOf(makeOrigin());
    const first = await checkoutPullRequest(fakeHost(seed), work, "clean");
    if (!first.ok) throw new Error(first.error);
    expect(sh(work, "branch", "--show-current")).toBe("clean");
    expect(sh(work, "rev-parse", "--abbrev-ref", "clean@{upstream}")).toBe("origin/clean");

    sh(seed, "switch", "-q", "clean");
    writeFileSync(join(seed, "b.txt"), "b\n");
    sh(seed, "add", ".");
    sh(seed, "commit", "-qm", "more");
    sh(seed, "push", "-q", "origin", "clean");
    const second = await checkoutPullRequest(fakeHost(seed), work, "clean");
    if (!second.ok) throw new Error(second.error);
    expect(sh(work, "rev-parse", "HEAD")).toBe(sh(seed, "rev-parse", "clean"));
  });

  test("SC24: a pull request in another repo than origin's fails with both names, and fetches nothing", async () => {
    const { work, seed } = cloneOf(shared);
    sh(work, "remote", "set-url", "origin", "git@github.com:other/repo.git");
    const git = execWithTimeout(10_000);
    // GitHub answering that other/repo is still other/repo, so it was not renamed to o/r
    const exec: Exec = async (command, args, cwd) =>
      command === "gh" ? { code: 0, stdout: "other/repo\n", stderr: "" } : git(command, args, cwd);
    const conflicts = await pullRequestConflicts(fakeHost(seed), work, "clean", exec);
    const checkout = await checkoutPullRequest(fakeHost(seed), work, "clean", exec);
    for (const result of [conflicts, checkout]) {
      expect(!result.ok && result.error).toContain("o/r");
      expect(!result.ok && result.error).toContain("other/repo");
    }
    expect(sh(work, "branch", "--show-current")).toBe("main");
  });

  test.each(["git@github.com:o/r.git", "https://github.com/O/r", "git@bitbucket.org:o/r.git"])(
    "SC24: origin %s, the pull request's own repo, works",
    async (url) => {
      const { work, seed } = cloneOf(shared);
      const bare = sh(work, "remote", "get-url", "origin");
      sh(work, "config", `url.${bare}.insteadOf`, url);
      sh(work, "remote", "set-url", "origin", url);
      const name = url.includes("bitbucket") ? "bitbucket" : "github";
      expect(await pullRequestConflicts(fakeHost(seed, false, name), work, "clean")).toEqual({
        ok: true,
        value: false,
      });
    },
  );

  test("SC24: both refuse a fork's pull request", async () => {
    const { work, seed } = cloneOf(shared);
    const conflicts = await pullRequestConflicts(fakeHost(seed, true), work, "clean");
    const checkout = await checkoutPullRequest(fakeHost(seed, true), work, "clean");
    expect(!conflicts.ok && conflicts.error).toContain("comes from a fork");
    expect(!checkout.ok && checkout.error).toContain("comes from a fork");
    expect(sh(work, "branch", "--show-current")).toBe("main");
  });

  test("checkout refuses a local branch with commits the pull request lacks, and keeps them", async () => {
    const { work, seed } = cloneOf(shared);
    sh(work, "switch", "-qc", "clean", "origin/clean");
    writeFileSync(join(work, "local.txt"), "mine\n");
    sh(work, "add", ".");
    sh(work, "commit", "-qm", "local only");
    const mine = sh(work, "rev-parse", "HEAD");
    sh(work, "switch", "-q", "main");

    const checkout = await checkoutPullRequest(fakeHost(seed), work, "clean");
    expect(!checkout.ok && checkout.error).toContain("local branch clean has commits");
    expect(sh(work, "branch", "--show-current")).toBe("main");
    expect(sh(work, "rev-parse", "clean")).toBe(mine);
  });

  test("checkout of a local branch with no upstream sets origin's as its upstream", async () => {
    const { work, seed } = cloneOf(shared);
    sh(work, "branch", "--no-track", "clean", "origin/clean");
    const checkout = await checkoutPullRequest(fakeHost(seed), work, "clean");
    if (!checkout.ok) throw new Error(checkout.error);
    expect(sh(work, "rev-parse", "--abbrev-ref", "clean@{upstream}")).toBe("origin/clean");
  });

  test("a GitHub pull request is refused when origin is on Bitbucket, even with the same repo name", async () => {
    const { work, seed } = cloneOf(shared);
    const bare = sh(work, "remote", "get-url", "origin");
    sh(work, "config", `url.${bare}.insteadOf`, "git@bitbucket.org:o/r.git");
    sh(work, "remote", "set-url", "origin", "git@bitbucket.org:o/r.git");
    const conflicts = await pullRequestConflicts(fakeHost(seed), work, "clean");
    expect(!conflicts.ok && conflicts.error).toContain("origin is on bitbucket.org");
  });

  test("an origin still naming a renamed GitHub repo works when GitHub says it is the pull request's", async () => {
    const { work, seed } = cloneOf(shared);
    const bare = sh(work, "remote", "get-url", "origin");
    sh(work, "config", `url.${bare}.insteadOf`, "git@github.com:old/name.git");
    sh(work, "remote", "set-url", "origin", "git@github.com:old/name.git");
    const git = execWithTimeout(10_000);
    const asked: string[] = [];
    const exec: Exec = async (command, args, cwd) => {
      if (command !== "gh") return git(command, args, cwd);
      asked.push(args.join(" "));
      return { code: 0, stdout: "o/r\n", stderr: "" };
    };
    expect(await pullRequestConflicts(fakeHost(seed), work, "clean", exec)).toEqual({
      ok: true,
      value: false,
    });
    expect(asked).toEqual(["api repos/old/name --jq .full_name"]);
  });
});

describe("opening an existing pull request", () => {
  test("on Bitbucket, open refuses the head's open pull request into another base, changing nothing", async () => {
    const { host, sent } = await openBitbucket((method, path) => {
      if (method === "GET" && path.startsWith("/pullrequests?pagelen=50&q=")) {
        return { values: [bitbucketPr()] };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    const opened = await host.open({
      branch: "feat",
      base: "release",
      title: "T",
      body: "B",
      draft: false,
    });
    expect(!opened.ok && opened.error).toContain("merges into main, not release");
    expect(sent.filter((request) => request.method !== "GET")).toHaveLength(0);
  });

  test("on GitHub, open refuses the head's open pull request into another base, running no edit", async () => {
    const repo = makeRepo("");
    const ran: string[] = [];
    const exec = async (_command: string, args: readonly string[]) => {
      ran.push(args[1] ?? "");
      const stdout = args[1] === "list" ? JSON.stringify([GH_PR_7]) : JSON.stringify(GH_PR_7);
      return { code: 0, stdout, stderr: "" };
    };
    const host = await openGitHost(repo, { exec });
    if (!host.ok) throw new Error(host.error);
    const request = { branch: "feat", base: "release", title: "T", body: "B", draft: false };
    const opened = await host.value.open(request);
    expect(!opened.ok && opened.error).toContain("merges into main, not release");
    expect(ran).not.toContain("edit");
    expect(ran).not.toContain("create");
  });
});

describe("which config picks the host", () => {
  afterEach(() => mock.restore());

  test("SC4: outside a run, openGitHost picks the checkout's GitHub config and creates no yok.db in the yok home", async () => {
    const repo = makeRepo("gitHost: github\n");
    const home = tempDir();
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, YOK_HOME: home });
    const exec = async () => ({ code: 0, stdout: "", stderr: "" });

    const host = await openGitHost(repo, { exec });

    expect(host.ok && host.value.name).toBe("github");
    expect(existsSync(join(home, "yok.db"))).toBe(false);
  });

  test("inside a run, the config the run started with picks the host, not the checkout's", async () => {
    const { repo, home } = bitbucketRepo();
    writeFileSync(join(repo, "orchestrate.config.yaml"), "version: 2\n");
    const named = join(tempDir(), "bitbucket.yaml");
    writeFileSync(named, "version: 2\ngitHost: bitbucket\n");
    const storage = memoryStorage();
    const addedAt = new Date().toISOString();
    await storage.projects.add("repo", { path: repo, addedBy: { channel: "cli" }, addedAt });
    const runDir = join(repo, ".yok", "feat-x");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "workflow.yaml"), "name: ok\nnodes: []\n");
    const state = await createState({
      runId: "r-1",
      runDir,
      version: "1.0.0",
      eventHandlers: {},
      config: { path: named, root: repo },
    });
    await storage.runs.addRun({
      id: "r-1",
      project: "repo",
      workflow: "demo",
      workflowPath: "/abs/workflow.yaml",
      inputs: {},
      sessions: [],
      name: null,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: addedAt,
    });
    const claimed = await storage.runs.initRun("r-1", "feat-x", state);
    if (!claimed.ok) throw new Error(claimed.error);

    const outside = await openGitHost(repo, { home, storage });
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, YOK_RUN_ID: "r-1" });
    const inside = await openGitHost(repo, { home, storage });
    expect(outside.ok && outside.value.name).toBe("github");
    expect(inside.ok && inside.value.name).toBe("bitbucket");
  });

  test("a pull request link opens its own Bitbucket repo from a folder that is not its checkout", async () => {
    const { home } = bitbucketRepo();
    const folder = tempDir();
    writeFileSync(join(folder, "orchestrate.config.yaml"), "version: 2\ngitHost: bitbucket\n");
    const other = "https://api.bitbucket.org/2.0/repositories/other/app";
    const sent: string[] = [];
    const fetch = async (url: string): Promise<Response> => {
      sent.push(url);
      const reply = url.includes("/commit/")
        ? { hash: FULL_HEAD }
        : bitbucketPr({
            destination: { branch: { name: "main" }, repository: { full_name: "other/app" } },
            source: {
              branch: { name: "feat" },
              commit: { hash: FULL_HEAD.slice(0, 12) },
              repository: { full_name: "other/app" },
            },
          });
      return new Response(JSON.stringify(reply), { status: 200 });
    };
    const url = "https://bitbucket.org/other/app/pull-requests/5";
    const host = await openGitHostForUrl(url, folder, { home, fetch });
    if (!host.ok) throw new Error(host.error);
    const viewed = await host.value.view(url);
    if (!viewed.ok) throw new Error(viewed.error);
    expect(viewed.value).toMatchObject({ repo: "other/app", state: "open", branch: "feat" });
    expect(sent[0]).toBe(`${other}/pullrequests/5`);
  });
});

describe("answerComment", () => {
  const said = (id: string, body: string) => ({
    id,
    author: "sam",
    trusted: true,
    byYok: false,
    body,
    url: `https://github.com/o/r/pull/7#${id}`,
    createdAt: "2026-12-30T10:00:00Z",
  });
  const { url: _, ...review } = said("PRR_1", "\n@pat rename total to sum\neverywhere");
  const discussion: PRDiscussion = {
    threads: [
      {
        id: "PRRT_1",
        path: "a.ts",
        line: 1,
        startLine: null,
        originalLine: 1,
        side: "new",
        onFile: false,
        originalCommit: "a".repeat(40),
        diffHunk: "",
        outdated: false,
        resolved: false,
        comments: [said("discussion_r1", "add a check"), said("discussion_r2", "and a test")],
      },
    ],
    comments: [said("IC_1", "why a map?")],
    reviews: [{ ...review, state: "COMMENTED" }],
  };
  // A host with that discussion, and what it is asked to post.
  const listen = async (commentId: string) => {
    const opened = await openGitHost(makeRepo(""), {
      exec: async () => ({ code: 1, stdout: "", stderr: "no gh here" }),
    });
    if (!opened.ok) throw new Error(opened.error);
    const posted: (readonly [string, string | undefined])[] = [];
    const host: IPullRequests = {
      ...opened.value,
      discussion: async () => ({ ok: true, value: discussion }),
      comment: async (_pr, body, replyTo) => {
        posted.push([body, replyTo]);
        return { ok: true, value: "https://github.com/o/r/pull/7#new" };
      },
    };
    return { result: await answerComment(host, "7", commentId, "Done."), posted };
  };

  test.each<[string, string, string, string | undefined]>([
    [
      "a later comment of a review thread is answered in that thread",
      "discussion_r2",
      "Done.",
      "https://github.com/o/r/pull/7#discussion_r1",
    ],
    [
      "a conversation comment gets a new comment that quotes it",
      "IC_1",
      "\n\n> why a map?\n\nDone.",
      undefined,
    ],
    [
      "a review's summary gets one that quotes its first line and tags nobody",
      "PRR_1",
      "\n\n> pat rename total to sum\n\nDone.",
      undefined,
    ],
  ])("%s", async (_name, commentId, body, replyTo) => {
    const { result, posted } = await listen(commentId);
    expect(result).toEqual({ ok: true, value: "https://github.com/o/r/pull/7#new" });
    expect(posted).toEqual([[body, replyTo]]);
  });

  test("an id the pull request does not have is an error that names it, and posts nothing", async () => {
    const { result, posted } = await listen("IC_9");
    expect(result).toEqual({ ok: false, error: "pull request 7 has no comment IC_9" });
    expect(posted).toEqual([]);
  });
});

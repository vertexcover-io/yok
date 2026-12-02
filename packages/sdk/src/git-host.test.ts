import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callBitbucket,
  checkoutPullRequest,
  type IGitHost,
  openGitHost,
  parseBitbucketRemote,
  pullRequestConflicts,
  readBitbucketAuth,
} from "./git-host.ts";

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
      { content: { raw: "[//]: # (yok:pr-reply)\nDone" }, ...parent },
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
  ])(
    "SC19: comment with %s on a marked body file and returns gh's URL",
    async (_l, replyTo, call) => {
      const repo = makeRepo("");
      const url = "https://github.com/o/r/pull/7#issuecomment-1";
      const calls: { args: string; body: string }[] = [];
      const exec = async (_command: string, args: readonly string[]) => {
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
      expect(calls[0]?.body).toBe("<!-- yok:pr-reply -->\nDone");
    },
  );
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
    "SC12: HTTP %d names Bitbucket, the token and the home .env path",
    async (code) => {
      const message = await failure(status(code));
      expect(message).toContain("Bitbucket");
      expect(message).toContain("BITBUCKET_API_TOKEN");
      expect(message).toContain(join(home, ".env"));
    },
  );

  test.each<[string, (url: string) => Promise<Response>]>([
    ["HTTP 500", status(500)],
    ["HTTP 429", status(429)],
    ["a rejected request", rejected],
  ])("SC12: %s says Bitbucket didn't answer and the step can be retried", async (_label, fetch) => {
    const message = await failure(fetch);
    expect(message).toContain("Bitbucket didn't answer");
    expect(message).toContain("the step can be retried");
  });

  test.each<[string, (url: string) => Promise<Response>]>([
    ["HTTP 401", status(401)],
    ["HTTP 403", status(403)],
    ["HTTP 500", status(500)],
    ["HTTP 429", status(429)],
    ["a rejected request", rejected],
  ])("SC12: the message for %s holds neither the token nor its base64 form", async (_l, fetch) => {
    const message = await failure(fetch);
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(auth.slice("Basic ".length));
  });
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
  const ghNote = (login: string, authorAssociation: string, body: string) => ({
    author: { login },
    authorAssociation,
    body,
    url: `https://github.com/o/r/pull/7#${login}`,
  });
  const ghThread = (path: string, resolved: boolean, outdated: boolean, more = false) => ({
    isResolved: resolved,
    isOutdated: outdated,
    path,
    line: 3,
    comments: { pageInfo: { hasNextPage: more }, nodes: [ghNote("sam", "MEMBER", `fix ${path}`)] },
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
  const conversation = {
    comments: [
      ghNote("owner", "OWNER", "please rename"),
      ghNote("bot", "NONE", "<!-- yok:pr-reply -->\nDone"),
    ],
    reviews: [
      {
        author: { login: "lee" },
        authorAssociation: "MEMBER",
        body: "tighten",
        state: "COMMENTED",
      },
    ],
  };
  // gh answering the view, the conversation, and each GraphQL call with the next page
  const openGitHub = async (pages: readonly object[]) => {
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
      { author: "lee", trusted: true, byYok: false, body: "tighten", state: "COMMENTED" },
    ]);
    expect(graphql).toHaveLength(2);
    expect(graphql[0]).not.toContain("after=CURSOR");
    expect(graphql[1]?.join(" ")).toContain("-F after=CURSOR");
  });

  test("SC22: a thread with more comments than one page fails the discussion", async () => {
    const { host } = await openGitHub([page([ghThread("long.ts", false, false, true)], null)]);
    const read = await host.discussion("7");
    if (read.ok) throw new Error("expected a failure");
    expect(read.error).toContain("more comments than yok reads (100)");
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
    bbComment(8, { content: { raw: "[//]: # (yok:pr-reply)\nDone" } }),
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
  // a clone whose origin is a bare repo holding main, clean (adds a.txt) and clash (edits the line main also edited)
  const cloneWithBranches = (): { work: string; seed: string } => {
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
    const work = tempDir();
    sh(work, "clone", "-q", bare, ".");
    return { work, seed };
  };
  // a host whose view answers a branch name with that branch's pull request
  const fakeHost = (seed: string, fromFork = false): IGitHost => {
    const fail = async () => ({ ok: false as const, error: "unused" });
    return {
      name: "github",
      find: fail,
      open: fail,
      edit: fail,
      comment: fail,
      discussion: fail,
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
    const { work, seed } = cloneWithBranches();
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
    const { work, seed } = cloneWithBranches();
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
    const { work, seed } = cloneWithBranches();
    sh(work, "remote", "set-url", "origin", "git@github.com:other/repo.git");
    const conflicts = await pullRequestConflicts(fakeHost(seed), work, "clean");
    const checkout = await checkoutPullRequest(fakeHost(seed), work, "clean");
    for (const result of [conflicts, checkout]) {
      expect(!result.ok && result.error).toContain("o/r");
      expect(!result.ok && result.error).toContain("other/repo");
    }
    expect(sh(work, "branch", "--show-current")).toBe("main");
  });

  test.each(["git@github.com:o/r.git", "https://github.com/O/r", "git@bitbucket.org:o/r.git"])(
    "SC24: origin %s, the pull request's own repo, works",
    async (url) => {
      const { work, seed } = cloneWithBranches();
      const bare = sh(work, "remote", "get-url", "origin");
      sh(work, "config", `url.${bare}.insteadOf`, url);
      sh(work, "remote", "set-url", "origin", url);
      expect(await pullRequestConflicts(fakeHost(seed), work, "clean")).toEqual({
        ok: true,
        value: false,
      });
    },
  );

  test("SC24: both refuse a fork's pull request", async () => {
    const { work, seed } = cloneWithBranches();
    const conflicts = await pullRequestConflicts(fakeHost(seed, true), work, "clean");
    const checkout = await checkoutPullRequest(fakeHost(seed, true), work, "clean");
    expect(!conflicts.ok && conflicts.error).toContain("comes from a fork");
    expect(!checkout.ok && checkout.error).toContain("comes from a fork");
    expect(sh(work, "branch", "--show-current")).toBe("main");
  });
});

import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Exec, noopLogger } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import { seedUser } from "./fake-host.ts";
import {
  checkGitHubConnected,
  dropGitHubToken,
  hashToken,
  identityRoutes,
  MAX_PENDING_DEVICE_REQUESTS,
  requireCaller,
  safeNext,
  sessionSecret,
  signValue,
  verifyValue,
} from "./identity.ts";
import { integrationRoutes } from "./integrations.ts";

const SECRET = "s3cret";
const NOW = new Date("2026-11-04T00:00:00Z");
const base = { sub: "", purpose: "login" as const, exp: NOW.getTime() + 60_000 };

test("a start waits a few seconds at most for a GitHub that never answers, and keeps the person connected", async () => {
  const storage = memoryStorage();
  const github = { id: 1, login: "ada", token: "gho_ada" };
  const userId = await seedUser(storage, { name: "Ada", github });
  const user = await storage.users.find(userId);
  if (user === undefined) throw new Error("the user was not stored");
  const deps = {
    storage,
    publicOrigin: "https://yok.test",
    githubFetch: (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  };

  expect(await checkGitHubConnected(deps, [userId, user])).toBeNull();
  expect((await storage.users.find(userId))?.accounts.github?.token).toBe("gho_ada");
}, 5000);

describe("signed values", () => {
  test("SC1: a signed value reads back only for its own purpose, unaltered, unexpired and under its own secret", () => {
    const token = signValue(SECRET, base);
    const [payload = "", mac = ""] = token.split(".");
    const edited = Buffer.from(JSON.stringify({ ...base, sub: "u_x" })).toString("base64url");

    expect(verifyValue(SECRET, token, "login", NOW)).toEqual(base);
    expect(verifyValue(SECRET, token, "session", NOW)).toBeNull();
    expect(verifyValue(SECRET, `${edited}.${mac}`, "login", NOW)).toBeNull();
    expect(verifyValue(SECRET, `${payload}.${mac.slice(0, -1)}A`, "login", NOW)).toBeNull();
    expect(verifyValue("other", token, "login", NOW)).toBeNull();
    expect(verifyValue(SECRET, token, "login", new Date(base.exp + 1))).toBeNull();
  });

  test("a MAC of the right length ending in a non-ASCII character reads back as null", () => {
    const [payload = "", mac = ""] = signValue(SECRET, base).split(".");

    expect(verifyValue(SECRET, `${payload}.${mac.slice(0, -1)}é`, "login", NOW)).toBeNull();
  });

  test("sessionSecret called at once on a fresh home gives every caller the secret it saves", async () => {
    const home = mkdtempSync(join(tmpdir(), "identity-"));

    const secrets = await Promise.all([1, 2, 3].map(() => sessionSecret(home)));

    expect(new Set(secrets).size).toBe(1);
    expect(readFileSync(join(home, ".env"), "utf8")).toBe(`YOK_SESSION_SECRET=${secrets[0]}\n`);
  });

  test.each([
    ["SC2: a path on this server", "/settings", "/settings"],
    ["SC2: a protocol-relative URL", "//evil.com", "/"],
    ["SC2: another site's URL", "https://evil.com", "/"],
    ["SC2: no next", undefined, "/"],
    ["a backslash a browser reads as //evil.com", "/\\evil.com", "/"],
    ["a tab a browser drops before /evil.com", "/\t/evil.com", "/"],
    ["a newline a browser drops before /evil.com", "/\n/evil.com", "/"],
    ["the device link", "/device?code=ABCD-1234", "/device?code=ABCD-1234"],
    ["the Slack link", "/link/slack?state=a.b_c-d", "/link/slack?state=a.b_c-d"],
    ["a file of a run", "/runs/r-1#artifacts/plan.md", "/runs/r-1#artifacts/plan.md"],
  ])("safeNext given %s, %p, sends the browser to %p", (_label, next, expected) => {
    expect(safeNext(next)).toBe(expected);
  });
});

type Call = Readonly<{ url: string; method: string; body: string }>;

const OAUTH_APP = "GITHUB_CLIENT_ID=cid\nGITHUB_CLIENT_SECRET=csecret\n";

const noLogin: Exec = async () => ({ code: 1, stdout: "", stderr: "not logged in" });

const setup = (env = OAUTH_APP, gated = false, exec = noLogin) => {
  const home = mkdtempSync(join(tmpdir(), "identity-"));
  writeFileSync(join(home, ".env"), env);
  const calls: Call[] = [];
  const github = {
    token: "gho_a",
    name: "Ritesh" as string | null,
    down: false,
    // a reply that replaces GitHub's usual one for that endpoint
    replies: {} as Partial<Record<"token" | "user" | "emails" | "orgs", () => Response>>,
    // the org slugs /user/orgs lists, one array per page
    orgPages: [] as string[][],
  };
  const githubFetch = async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: String(init.body ?? "") });
    if (github.down) throw new TypeError("fetch failed");
    if (url.endsWith("/login/oauth/access_token"))
      return github.replies.token?.() ?? Response.json({ access_token: github.token });
    if (url.includes("/user/orgs")) {
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      const hasNext = page < github.orgPages.length;
      return (
        github.replies.orgs?.() ??
        Response.json(
          (github.orgPages[page - 1] ?? []).map((login) => ({ login })),
          hasNext
            ? {
                headers: {
                  link: `<https://api.github.com/user/orgs?per_page=100&page=${page + 1}>; rel="next"`,
                },
              }
            : {},
        )
      );
    }
    if (url.endsWith("/user/emails"))
      return (
        github.replies.emails?.() ??
        Response.json([{ email: "r@example.com", primary: true, verified: true }])
      );
    if (url.endsWith("/user"))
      return (
        github.replies.user?.() ??
        Response.json({ id: 8675309, login: "ritesh-gh", name: github.name })
      );
    return new Response(null, { status: 204 });
  };
  let clock = NOW;
  const storage = memoryStorage();
  const now = () => clock;
  const deps = {
    home,
    storage,
    publicOrigin: "http://localhost:4000",
    now,
    log: noopLogger,
    githubFetch,
    gated,
  };
  const app = new Hono()
    .use("*", requireCaller(deps))
    .route("/", identityRoutes(deps))
    .route("/", integrationRoutes({ ...deps, exec }));
  return { app, home, storage, calls, github, setClock: (at: Date) => (clock = at) };
};

type Setup = ReturnType<typeof setup>;

// Each service on the Integrations page with the words of its mark.
const readServices = async ({ app }: Setup, headers: Record<string, string> = {}) => {
  const page = await (await app.request("/integrations", { headers })).text();
  const rows = page.matchAll(/<h2>(\w+)<\/h2>[\s\S]*?<\/svg>([^<]*)<\/span>/g);
  return Object.fromEntries([...rows].map(([, service, state]) => [service, state]));
};

const cookieOf = (res: Response, name = "yok_session"): string =>
  res.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.split(";")[0] ?? "";

// A token for a user whose access is not ended; the test fails here if none is made.
const madeToken = async (s: Setup, userId: string, name: string, token: string) => {
  const made = await s.storage.users.createToken(userId, name, hashToken(token));
  if (made === undefined) throw new Error(`no token made for ${userId}`);
  return made;
};

const startSignIn = async ({ app }: Setup, next = "/settings") => {
  const start = await app.request(`/auth/github?next=${encodeURIComponent(next)}`);
  const authorize = new URL(start.headers.get("location") ?? "");
  return {
    authorize,
    state: authorize.searchParams.get("state") ?? "",
    nonce: cookieOf(start, "yok_login_nonce"),
  };
};

const signIn = async (s: Setup, next = "/settings") => {
  const { authorize, state, nonce } = await startSignIn(s, next);
  const done = await s.app.request(
    `/auth/github/callback?code=c1&state=${encodeURIComponent(state)}`,
    { headers: { cookie: nonce } },
  );
  return { authorize, done };
};

describe("GitHub sign-in", () => {
  test("SC120 (SC4): signing in creates a connected yok user and a session, and revokes nothing", async () => {
    const s = setup();
    const { authorize, done } = await signIn(s);

    expect(authorize.searchParams.get("scope")).toBe("repo workflow read:user user:email read:org");
    expect(authorize.searchParams.get("redirect_uri")).toBe(
      "http://localhost:4000/auth/github/callback",
    );
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe("/settings");
    const cookie = done.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("yok_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    const users = (await s.storage.users.list()).map(([, user]) => user);
    expect(users).toHaveLength(1);
    expect(users[0]?.accounts.github).toEqual({
      id: 8675309,
      login: "ritesh-gh",
      token: "gho_a",
    });
    expect(s.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("SC120 (SC5): signing in again reuses the user, follows GitHub's name and stores the newer token", async () => {
    const s = setup();
    await signIn(s);
    const [[firstId] = [""]] = await s.storage.users.list();
    s.github.token = "gho_b";
    s.github.name = "Ritesh K";
    await signIn(s);

    const users = await s.storage.users.list();
    expect(users.map(([id]) => id)).toEqual([firstId]);
    expect(users[0]?.[1].name).toBe("Ritesh K");
    expect(users[0]?.[1].accounts.github?.token).toBe("gho_b");
    expect(s.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  test("SC121 (SC6): a callback with a forged or expired state signs nobody in and never calls GitHub", async () => {
    const s = setup();
    const forged = signValue("other-secret", { ...base, exp: NOW.getTime() + 60_000 });
    const expired = (await signIn(s)).authorize.searchParams.get("state") ?? "";
    s.calls.length = 0;
    s.setClock(new Date(NOW.getTime() + 11 * 60_000));
    const before = await s.storage.users.list();

    for (const state of [forged, expired]) {
      const res = await s.app.request(
        `/auth/github/callback?code=c1&state=${encodeURIComponent(state)}`,
      );
      expect(res.status).toBe(400);
      expect(cookieOf(res)).toBe("");
    }
    expect(s.calls).toEqual([]);
    expect(await s.storage.users.list()).toEqual(before);
  });

  test("a callback from a browser that did not start the sign-in signs nobody in, and the starting browser's nonce cookie is cleared after one use", async () => {
    const s = setup();
    const { state, nonce } = await startSignIn(s);
    s.calls.length = 0;
    const url = `/auth/github/callback?code=c1&state=${encodeURIComponent(state)}`;

    for (const headers of [{}, { cookie: "yok_login_nonce=someone-else" }]) {
      const res = await s.app.request(url, { headers });
      expect(res.status).toBe(400);
      expect(res.headers.get("set-cookie") ?? "").not.toContain("yok_session=");
    }
    expect(s.calls).toEqual([]);
    expect(nonce).toStartWith("yok_login_nonce=");

    const done = await s.app.request(url, { headers: { cookie: nonce } });
    expect(done.status).toBe(302);
    const cookies = done.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith("yok_session="))).toBe(true);
    expect(cookies.some((c) => c.startsWith("yok_login_nonce=;"))).toBe(true);
  });

  const busy = () => new Response("<html>busy</html>", { status: 502 });
  test.each([
    ["a code exchange that is not JSON", "token", busy, []],
    ["a /user reply that is not JSON", "user", busy, ["gho_a"]],
    [
      "a code exchange with no access_token",
      "token",
      () => Response.json({ error: "bad_verification_code" }),
      [],
    ],
    [
      "a /user reply without the account after a good exchange",
      "user",
      () => Response.json({ message: "Bad credentials" }, { status: 401 }),
      ["gho_a"],
    ],
  ] as const)(
    "SC121: %s answers 502, signs nobody in, stores nothing and revokes only a token GitHub issued",
    async (_label, endpoint, reply, revoked) => {
      const s = setup();
      s.github.replies[endpoint] = reply;

      const { done } = await signIn(s);

      expect(done.status).toBe(502);
      expect(cookieOf(done)).toBe("");
      expect(await s.storage.users.list()).toEqual([]);
      const revokes = s.calls.filter((call) => call.method === "DELETE");
      expect(revokes.map((call) => ({ url: call.url, body: JSON.parse(call.body) }))).toEqual(
        revoked.map((token) => ({
          url: "https://api.github.com/applications/cid/token",
          body: { access_token: token },
        })),
      );
    },
  );

  test("an account with no verified primary email and no name signs in with an empty email and its login as the name", async () => {
    const s = setup();
    s.github.name = null;
    s.github.replies.emails = () =>
      Response.json([{ email: "r@example.com", primary: true, verified: false }]);

    const { done } = await signIn(s);

    expect(done.status).toBe(302);
    const user = (await s.storage.users.list())[0]?.[1];
    expect(user?.email).toBe("");
    expect(user?.name).toBe("ritesh-gh");
  });

  test("SC7: /settings needs a session, then names the signed-in GitHub login", async () => {
    const s = setup();
    const anonymous = await s.app.request("/settings");
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get("location")).toBe("/login?next=%2Fsettings");

    const { done } = await signIn(s);
    const page = await s.app.request("/settings", { headers: { cookie: cookieOf(done) } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("ritesh-gh");
  });

  test("SC8: sign-in without the OAuth app's id and secret says what is missing", async () => {
    const s = setup("");
    const res = await s.app.request("/auth/github");
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("GITHUB_CLIENT_ID");
    expect(text).toContain("GITHUB_CLIENT_SECRET");
  });
});

const setSignInEnv = (home: string, keys: string): void =>
  writeFileSync(join(home, ".env"), OAUTH_APP + keys);

describe("who may sign in on a shared server", () => {
  test("SC10: a login in SUPER_ADMIN_LOGINS, written in another case, signs in without asking GitHub for orgs", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=other, Ritesh-GH\n`, true);

    const { done } = await signIn(s);

    expect(done.status).toBe(302);
    expect(cookieOf(done)).toStartWith("yok_session=");
    expect(await s.storage.users.list()).toHaveLength(1);
    expect(s.calls.some((call) => call.url.includes("/user/orgs"))).toBe(false);
  });

  test("SC11: a member of an org in GITHUB_ORGS, written in another case and listed on the second page of /user/orgs, signs in", async () => {
    const s = setup(`${OAUTH_APP}GITHUB_ORGS=Acme,beta\n`, true);
    s.github.orgPages = [["elsewhere"], ["ACME"]];

    const { done } = await signIn(s);

    expect(done.status).toBe(302);
    expect(cookieOf(done)).toStartWith("yok_session=");
    expect(await s.storage.users.list()).toHaveLength(1);
    expect(s.calls.filter((call) => call.url.includes("/user/orgs"))).toHaveLength(2);
  });

  test("SC12: an account that is no super-admin and in no registered org gets a 403 page, its fresh GitHub token is revoked and no user is created", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=someone\nGITHUB_ORGS=acme\n`, true);
    s.github.orgPages = [["elsewhere"]];

    const { done } = await signIn(s);

    expect(done.status).toBe(403);
    expect(await done.text()).toContain("registered");
    expect(cookieOf(done)).toBe("");
    expect(await s.storage.users.list()).toEqual([]);
    const revoke = s.calls.find((call) => call.method === "DELETE");
    expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: "gho_a" });
  });

  test("SC13: a refused sign-in by a known GitHub id sets access_revoked_at, deletes its CLI tokens and ends its old session", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=ritesh-gh\n`, true);
    const cookie = cookieOf((await signIn(s)).done);
    const [[userId = ""] = []] = await s.storage.users.list();
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));
    setSignInEnv(s.home, "SUPER_ADMIN_LOGINS=someone-else\n");

    const { done } = await signIn(s);

    expect(done.status).toBe(403);
    const user = await s.storage.users.find(userId);
    expect(user?.accessRevokedAt).toBe(NOW.toISOString());
    expect(await s.storage.users.listTokens(userId)).toEqual([]);
    expect(await s.storage.users.list()).toHaveLength(1);
    const old = await s.app.request("/settings", { headers: { cookie, accept: "text/html" } });
    expect(old.headers.get("location")).toBe("/login?next=%2Fsettings");
  });

  test("a sign-in while both key lists are empty answers 503, revokes only the new GitHub token and leaves a known user and their CLI tokens alone", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=ritesh-gh\n`, true);
    await signIn(s);
    const [[userId = ""] = []] = await s.storage.users.list();
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));
    setSignInEnv(s.home, "");

    const { done } = await signIn(s);

    expect(done.status).toBe(503);
    expect(await done.text()).toContain("No one can sign in yet");
    expect((await s.storage.users.find(userId))?.accessRevokedAt).toBeUndefined();
    expect(await s.storage.users.listTokens(userId)).toHaveLength(1);
    const revoke = s.calls.find((call) => call.method === "DELETE");
    expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: "gho_a" });
  });

  test("SC14: a revoked user who is later allowed signs in again with access_revoked_at cleared", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=ritesh-gh\n`, true);
    await signIn(s);
    const [[userId = ""] = []] = await s.storage.users.list();
    setSignInEnv(s.home, "SUPER_ADMIN_LOGINS=someone-else\n");
    await signIn(s);
    expect((await s.storage.users.find(userId))?.accessRevokedAt).toBeDefined();
    setSignInEnv(s.home, "SUPER_ADMIN_LOGINS=ritesh-gh\n");

    const { done } = await signIn(s);

    expect(done.status).toBe(302);
    expect((await s.storage.users.find(userId))?.accessRevokedAt).toBeUndefined();
    const page = await s.app.request("/settings", { headers: { cookie: cookieOf(done) } });
    expect(page.status).toBe(200);
  });

  test("SC15: a gated server with neither SUPER_ADMIN_LOGINS nor GITHUB_ORGS answers /login naming both keys and offers no GitHub button", async () => {
    const s = setup(OAUTH_APP, true);

    const res = await s.app.request("/login");

    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("SUPER_ADMIN_LOGINS");
    expect(text).toContain("GITHUB_ORGS");
    expect(text).not.toContain("/auth/github?next");
  });

  test("a /user/orgs reply GitHub fails answers 502, revokes the token and leaves the known user's access alone", async () => {
    const s = setup(`${OAUTH_APP}GITHUB_ORGS=acme\n`, true);
    s.github.orgPages = [["acme"]];
    await signIn(s);
    const [[userId = ""] = []] = await s.storage.users.list();
    s.github.replies.orgs = () => new Response("busy", { status: 502 });

    const { done } = await signIn(s);

    expect(done.status).toBe(502);
    expect((await s.storage.users.find(userId))?.accessRevokedAt).toBeUndefined();
    expect(s.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  });
});

const linkState = async (home: string, member = "U7", exp = NOW.getTime() + 60_000) =>
  signValue(await sessionSecret(home), { sub: member, purpose: "link", exp });

describe("Slack link page", () => {
  test("SC122 (SC14): a signed-in browser opening a link state for U7 is asked to confirm, and confirming links U7 to its user", async () => {
    const s = setup();
    const { done } = await signIn(s);
    const state = await linkState(s.home);
    const headers = { cookie: cookieOf(done) };

    const asked = await s.app.request(`/link/slack?state=${encodeURIComponent(state)}`, {
      headers,
    });

    expect(asked.status).toBe(200);
    const text = await asked.text();
    expect(text).toContain("U7");
    expect(text).toContain("Ritesh");
    expect((await s.storage.users.list())[0]?.[1]?.slack).toBeUndefined();

    const confirmed = await s.app.request("/link/slack", {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state }),
    });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.text()).toContain("Slack linked to Ritesh");
    expect((await s.storage.users.list())[0]?.[1]?.slack).toBe("U7");
  });

  test("SC122 (SC15): a browser with no session is sent to /login with next= holding the same link, and nothing is linked", async () => {
    const s = setup();
    await signIn(s);
    const before = await s.storage.users.list();
    const path = `/link/slack?state=${encodeURIComponent(await linkState(s.home))}`;

    const res = await s.app.request(path);

    expect(res.status).toBe(302);
    const login = new URL(res.headers.get("location") ?? "", "http://localhost:4000");
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(path);
    expect(await s.storage.users.list()).toEqual(before);
  });

  test("SC122 (SC16): a link state with an edited member id, or one past its expiry, gets a 400 asking for @yok login and links nothing", async () => {
    const s = setup();
    const { done } = await signIn(s);
    const [payload = "", mac = ""] = (await linkState(s.home)).split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const edited = Buffer.from(JSON.stringify({ ...claims, sub: "U8" })).toString("base64url");
    const expired = await linkState(s.home, "U7", NOW.getTime() - 1);
    const before = await s.storage.users.list();

    for (const state of [`${edited}.${mac}`, expired]) {
      const res = await s.app.request(`/link/slack?state=${encodeURIComponent(state)}`, {
        headers: { cookie: cookieOf(done) },
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("Type @yok login in Slack for a new one");
    }
    expect(await s.storage.users.list()).toEqual(before);
  });

  test("SC122: POST /link/slack with no session links nothing and sends the browser to /login", async () => {
    const s = setup();
    await signIn(s);
    const before = await s.storage.users.list();

    const res = await s.app.request("/link/slack", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state: await linkState(s.home) }),
    });

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") ?? "", "http://x").pathname).toBe("/login");
    expect(await s.storage.users.list()).toEqual(before);
  });

  test("SC122: POST /link/slack with a forged, expired, missing or non-string state answers 400 and links nothing", async () => {
    const s = setup();
    const { done } = await signIn(s);
    const cookie = cookieOf(done);
    const before = await s.storage.users.list();
    const forged = signValue("other-secret", {
      sub: "U7",
      purpose: "link",
      exp: NOW.getTime() + 60_000,
    });
    const expired = await linkState(s.home, "U7", NOW.getTime() - 1);
    const file = new FormData();
    file.append("state", new Blob([await linkState(s.home)]), "state.txt");
    const bodies: BodyInit[] = [
      new URLSearchParams({ state: forged }),
      new URLSearchParams({ state: expired }),
      new URLSearchParams({}),
      file,
    ];

    for (const body of bodies) {
      const res = await s.app.request("/link/slack", { method: "POST", headers: { cookie }, body });
      expect(res.status).toBe(400);
    }
    expect(await s.storage.users.list()).toEqual(before);
  });

  test("SC122: integrations shows linked member U7 with Disconnect, and unlinking leaves it Not connected", async () => {
    const s = setup();
    const { done } = await signIn(s);
    const headers = { cookie: cookieOf(done) };
    await s.app.request("/link/slack", {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ state: await linkState(s.home) }),
    });
    expect(await readServices(s, headers)).toMatchObject({ Slack: "Connected" });

    const unlink = await s.app.request("/integrations/slack/unlink", { method: "POST", headers });

    expect(unlink.headers.get("location")).toBe("/integrations");
    expect((await s.storage.users.list())[0]?.[1]?.slack).toBeUndefined();
    expect(await readServices(s, headers)).toMatchObject({ Slack: "Not connected" });
  });

  test("a CLI token cannot unlink Slack or disconnect GitHub: those routes take a cookie only", async () => {
    const s = setup();
    const { done } = await signIn(s);
    const userId = (await s.storage.users.list())[0]?.[0] ?? "";
    await s.storage.users.addUserAccount(userId, { provider: "slack", providerId: "U7" });
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));
    const bearer = { authorization: "Bearer yok_abc" };

    for (const path of ["/integrations/slack/unlink", "/integrations/github/disconnect"]) {
      const res = await s.app.request(path, { method: "POST", headers: bearer });
      expect([path, res.status]).toEqual([path, 401]);
    }
    expect((await s.storage.users.find(userId))?.slack).toBe("U7");
    expect((await s.storage.users.find(userId))?.accounts.github?.token).toBe("gho_a");
    const unlink = await s.app.request("/integrations/slack/unlink", {
      method: "POST",
      headers: { cookie: cookieOf(done) },
    });
    expect(unlink.status).toBe(302);
    expect((await s.storage.users.find(userId))?.slack).toBeUndefined();
  });
});

describe("a CLI token's last use", () => {
  const withToken = async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=ritesh-gh\n`, true);
    await signIn(s);
    const userId = (await s.storage.users.list())[0]?.[0] ?? "";
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));
    const ask = () => s.app.request("/settings", { headers: { authorization: "Bearer yok_abc" } });
    return { s, ask, userId };
  };

  test.each([
    ["a minute after the first writes the stamp once", 60_000, 1, NOW],
    [
      "ten minutes after the first writes it again",
      10 * 60_000,
      2,
      new Date(NOW.getTime() + 10 * 60_000),
    ],
  ])("a second request %s", async (_label, gap, writes, stamped) => {
    const { s, ask, userId } = await withToken();
    const touch = spyOn(s.storage.users, "touchToken");

    expect((await ask()).status).toBe(200);
    s.setClock(new Date(NOW.getTime() + gap));
    expect((await ask()).status).toBe(200);

    // The repository skips a fresh stamp too, so only the call count shows the server skipped
    // the write, and its SQLite write lock, itself.
    expect(touch).toHaveBeenCalledTimes(writes);
    const [token] = await s.storage.users.listTokens(userId);
    expect(token?.lastUsedAt).toBe(stamped.toISOString());
  });

  test("a stamp that cannot be written does not fail the request", async () => {
    const { s, ask } = await withToken();
    spyOn(s.storage.users, "touchToken").mockImplementation(async () => {
      throw new Error("database is locked");
    });

    expect((await ask()).status).toBe(200);
  });
});

describe("the identity pages look like the dashboard", () => {
  // Every colour token the dashboard sets, as `--name: value` pairs that hold light and dark.
  const dashboardTokens = (): string[] =>
    readFileSync(join(import.meta.dir, "../../core/src/tokens.css"), "utf8").match(
      /--[a-z0-9-]+: .*#[0-9a-f]{6}.*;/g,
    ) ?? [];

  test("sign-in and settings carry the dashboard's colour tokens and its brand back to the dashboard", async () => {
    const s = setup();
    const login = await (await s.app.request("/login")).text();
    const headers = { cookie: cookieOf((await signIn(s)).done) };
    const settings = await (await s.app.request("/settings", { headers })).text();

    expect(dashboardTokens().length).toBeGreaterThan(15);
    for (const page of [login, settings]) {
      for (const token of dashboardTokens()) expect(page).toContain(token);
      expect(page).toContain('<div class="side-brand"><a href="/"');
    }
  });

  test("the action a page is for is the accent button, and the rest stay quiet", async () => {
    const s = setup();
    const login = await (await s.app.request("/login")).text();
    const headers = { cookie: cookieOf((await signIn(s)).done) };
    const settings = await (await s.app.request("/settings", { headers })).text();

    expect(login).toContain('class="button primary" href="/auth/github?next=%2F"');
    expect(settings).not.toMatch(/class="[^"]*primary/);
    expect(settings).toContain('<button class="button">Sign out</button>');
  });
});

describe("GitHub access in integrations", () => {
  test("SC19: integrations says Connected as ritesh-gh with Disconnect, and once the connector is gone says Not connected with a Connect GitHub link", async () => {
    const s = setup();
    const headers = { cookie: cookieOf((await signIn(s)).done) };

    const connected = await (await s.app.request("/integrations", { headers })).text();
    expect(connected).toContain("Connected as ritesh-gh");
    expect(connected).toContain('action="/integrations/github/disconnect"');

    for (const entry of await s.storage.users.list()) await dropGitHubToken(s.storage, entry);
    const disconnected = await (await s.app.request("/integrations", { headers })).text();
    expect(disconnected).toContain("Not connected");
    expect(disconnected).toContain('href="/auth/github?next=%2Fintegrations"');
  });

  test("SC123 (SC20): Disconnect sends gho_a to GitHub's revoke endpoint, drops the GitHub token, keeps the GitHub account and slack, and returns to /integrations", async () => {
    const s = setup();
    const headers = { cookie: cookieOf((await signIn(s)).done) };
    for (const [id] of await s.storage.users.list()) {
      await s.storage.users.addUserAccount(id, { provider: "slack", providerId: "U7" });
    }

    const res = await s.app.request("/integrations/github/disconnect", { method: "POST", headers });

    const revoke = s.calls.find((call) => call.url.endsWith("/applications/cid/token"));
    expect(revoke?.method).toBe("DELETE");
    expect(JSON.parse(revoke?.body ?? "{}")).toEqual({ access_token: "gho_a" });
    const user = (await s.storage.users.list())[0]?.[1];
    expect(user?.accounts.github).toEqual({ id: 8675309, login: "ritesh-gh" });
    expect(user?.slack).toBe("U7");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/integrations");
  });

  test("SC123 (SC21): Disconnect still drops the GitHub token and returns to /integrations when the revoke call throws a network error", async () => {
    const s = setup();
    const headers = { cookie: cookieOf((await signIn(s)).done) };
    s.github.down = true;

    const res = await s.app.request("/integrations/github/disconnect", { method: "POST", headers });

    expect((await s.storage.users.list())[0]?.[1]?.accounts.github?.token).toBeUndefined();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/integrations");
  });

  test("SC123 (SC22): Disconnect with no session cookie goes to /login?next=%2Fintegrations, leaves the stored users as they were and never calls GitHub", async () => {
    const s = setup();
    await signIn(s);
    const before = await s.storage.users.list();
    const callsBefore = s.calls.length;

    const res = await s.app.request("/integrations/github/disconnect", { method: "POST" });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2Fintegrations");
    expect(await s.storage.users.list()).toEqual(before);
    expect(s.calls.length).toBe(callsBefore);
  });
});

const FORM = { "content-type": "application/x-www-form-urlencoded" };

const postJson = (s: Setup, path: string, body: unknown) =>
  s.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const startDevice = async (s: Setup, hostname = "ritesh-mbp") => {
  const res = await postJson(s, "/api/auth/device", { hostname });
  return (await res.json()) as { deviceCode: string; userCode: string; verificationUrl: string };
};

const pollDevice = (s: Setup, deviceCode: string) =>
  postJson(s, "/api/auth/device/token", { deviceCode });

const approveDevice = (s: Setup, headers: Record<string, string>, userCode: string) =>
  s.app.request("/device", {
    method: "POST",
    headers: { ...headers, ...FORM },
    body: new URLSearchParams({ code: userCode }),
  });

const signedInHeaders = async (s: Setup) => ({ cookie: cookieOf((await signIn(s)).done) });

describe("CLI device login", () => {
  test("starting a request returns a device code, a user code like ABCD-EFGH and the /device URL", async () => {
    const s = setup();

    const started = await startDevice(s);

    expect(started.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(started.deviceCode.length).toBeGreaterThan(30);
    expect(started.verificationUrl).toBe("http://localhost:4000/device");
  });

  test("SC17: approving the request gives the polling CLI a yok_ token once, keeps only its hash, and a second poll gets nothing", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const { deviceCode, userCode } = await startDevice(s);

    const approved = await approveDevice(s, headers, userCode);
    const first = await pollDevice(s, deviceCode);
    const { token } = (await first.json()) as { token: string };
    const second = await pollDevice(s, deviceCode);

    expect(approved.status).toBe(200);
    expect(first.status).toBe(200);
    expect(token).toMatch(/^yok_[A-Za-z0-9_-]{43}$/);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect((await s.storage.users.listTokens(userId)).map((t) => t.name)).toEqual([
      "CLI on ritesh-mbp",
    ]);
    expect((await s.storage.users.findToken(hashToken(token)))?.userId).toBe(userId);
    expect(await s.storage.users.findToken(token)).toBeUndefined();
    expect(second.status).toBe(404);
    expect(JSON.stringify(await second.json())).not.toContain(token);
  });

  test("two polls at once on an approved request give one token to one of them and a 404 to the other", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const { deviceCode, userCode } = await startDevice(s);
    await approveDevice(s, headers, userCode);

    const polls = await Promise.all([pollDevice(s, deviceCode), pollDevice(s, deviceCode)]);

    expect(polls.map((res) => res.status).sort()).toEqual([200, 404]);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect(await s.storage.users.listTokens(userId)).toHaveLength(1);
  });

  test("SC18: polling before anyone approves answers pending and mints no token", async () => {
    const s = setup();
    await signIn(s);
    const { deviceCode } = await startDevice(s);

    const res = await pollDevice(s, deviceCode);

    expect(await res.json()).toEqual({ status: "pending" });
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect(await s.storage.users.listTokens(userId)).toEqual([]);
  });

  test("SC19: a request older than 10 minutes is expired for the poll and for the approval, and a code never issued is the same", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const { deviceCode, userCode } = await startDevice(s);
    s.setClock(new Date(NOW.getTime() + 10 * 60_000 + 1));

    const poll = await pollDevice(s, deviceCode);
    const approve = await approveDevice(s, headers, userCode);
    const unknown = await pollDevice(s, "never-issued");

    expect(poll.status).toBe(404);
    expect(approve.status).toBe(400);
    expect(unknown.status).toBe(404);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect(await s.storage.users.listTokens(userId)).toEqual([]);
  });

  test("the request past the pending cap answers 429 and issues no code, and room comes back when old ones expire", async () => {
    const s = setup();
    for (let i = 0; i < MAX_PENDING_DEVICE_REQUESTS; i++) await startDevice(s);

    const refused = await postJson(s, "/api/auth/device", { hostname: "one-too-many" });

    expect(refused.status).toBe(429);
    expect(JSON.stringify(await refused.json())).not.toContain("deviceCode");
    s.setClock(new Date(NOW.getTime() + 10 * 60_000 + 1));
    expect((await postJson(s, "/api/auth/device", { hostname: "later" })).status).toBe(200);
  });

  test("a request already approved cannot be approved again by another person, and still hands its token to the first approver", async () => {
    const s = setup();
    const first = await signedInHeaders(s);
    const { deviceCode, userCode } = await startDevice(s);
    expect((await approveDevice(s, first, userCode)).status).toBe(200);
    const [[firstId = ""] = []] = await s.storage.users.list();
    const other = await s.storage.users.saveGitHubUser({
      id: 42,
      login: "mallory",
      name: "Mallory",
      email: "m@example.com",
      token: "gho_m",
    });
    const second = await signValue(await sessionSecret(s.home), {
      sub: other[0],
      purpose: "session",
      exp: NOW.getTime() + 60_000,
    });

    const again = await approveDevice(s, { cookie: `yok_session=${second}` }, userCode);
    const poll = await pollDevice(s, deviceCode);

    expect(again.status).toBe(400);
    expect(poll.status).toBe(200);
    expect(await s.storage.users.listTokens(other[0])).toEqual([]);
    expect(await s.storage.users.listTokens(firstId)).toHaveLength(1);
  });

  test("the same person pressing Back and Approve again before the CLI polls sees the approved page again, and the CLI gets one token", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const { deviceCode, userCode } = await startDevice(s);
    await approveDevice(s, headers, userCode);

    const again = await approveDevice(s, headers, userCode);
    const poll = await pollDevice(s, deviceCode);

    expect(again.status).toBe(200);
    expect(await again.text()).toContain("yok CLI approved");
    expect(((await poll.json()) as { status: string }).status).toBe("approved");
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect(await s.storage.users.listTokens(userId)).toHaveLength(1);
  });

  test("SC20: /device with no session cookie goes to sign-in and comes back to /device", async () => {
    const s = setup();

    const res = await s.app.request("/device");

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2Fdevice");
  });

  test("/device asks for the code, then names the machine and the person with an Approve button", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const { userCode } = await startDevice(s, "build-box");

    const ask = await (await s.app.request("/device", { headers })).text();
    const confirm = await (
      await s.app.request(`/device?code=${userCode.toLowerCase().replace("-", "")}`, { headers })
    ).text();
    const wrong = await s.app.request("/device?code=ZZZZ-ZZZZ", { headers });

    expect(ask).toContain('name="code"');
    expect(confirm).toContain("Give the yok CLI on <code>build-box</code> access as Ritesh?");
    expect(confirm).toContain("only if you just ran <code>yok login</code> yourself");
    expect(confirm).toContain('action="/device"');
    expect(confirm).toContain(`value="${userCode}"`);
    expect(wrong.status).toBe(400);
  });

  test("SC21: approving with a Bearer token instead of a cookie is refused and the request stays pending", async () => {
    const s = setup();
    await signIn(s);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));
    const { deviceCode, userCode } = await startDevice(s);

    const res = await approveDevice(s, { authorization: "Bearer yok_abc" }, userCode);

    expect(res.status).toBe(401);
    expect(await (await pollDevice(s, deviceCode)).json()).toEqual({ status: "pending" });
  });

  test("a person whose access was revoked cannot approve, and a request approved before the revoke mints no token", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    const early = await startDevice(s);
    await approveDevice(s, headers, early.userCode);
    const late = await startDevice(s);
    await s.storage.users.setAccessRevokedAt(userId, NOW.toISOString());

    const approve = await approveDevice(s, headers, late.userCode);
    const poll = await pollDevice(s, early.deviceCode);

    expect(approve.status).toBe(302);
    expect(poll.status).toBe(404);
    expect(await (await pollDevice(s, late.deviceCode)).json()).toEqual({ status: "pending" });
    expect(await s.storage.users.listTokens(userId)).toEqual([]);
  });
});

describe("tokens in settings", () => {
  const createToken = (s: Setup, headers: Record<string, string>, name: string) =>
    s.app.request("/settings/tokens", {
      method: "POST",
      headers: { ...headers, ...FORM },
      body: new URLSearchParams({ name }),
    });

  test("settings lists each token with its last use and a Revoke button", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    const used = await madeToken(s, userId, "laptop", "yok_a");
    await s.storage.users.touchToken(used.id, NOW);
    const idle = await madeToken(s, userId, "ci", "yok_b");

    const page = await (await s.app.request("/settings", { headers })).text();

    expect(page).toContain("<span>laptop</span>");
    expect(page).toContain(">2026-11-04 00:00 UTC</time>");
    expect(page).toContain("<span>ci</span>");
    expect(page).toContain("never used");
    expect(page).toContain(`action="/settings/tokens/${idle.id}/revoke"`);
  });

  test("SC22: creating a CI token shows it once, and the database finds it only by its hash", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);

    const res = await createToken(s, headers, "github actions");
    const shown = (await res.text()).match(/yok_[A-Za-z0-9_-]{43}/)?.[0] ?? "";

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    expect((await s.storage.users.listTokens(userId)).map((t) => t.name)).toEqual([
      "github actions",
    ]);
    expect((await s.storage.users.findToken(hashToken(shown)))?.name).toBe("github actions");
    expect(await s.storage.users.findToken(shown)).toBeUndefined();
    const settings = await (await s.app.request("/settings", { headers })).text();
    expect(settings).not.toContain(shown);
  });

  test("a blank name makes no token, and a Bearer token cannot make one", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    await s.storage.users.createToken(userId, "laptop", hashToken("yok_abc"));

    const blank = await createToken(s, headers, "   ");
    const viaToken = await createToken(s, { authorization: "Bearer yok_abc" }, "more");

    expect(blank.status).toBe(400);
    expect(viaToken.status).toBe(401);
    expect(await s.storage.users.listTokens(userId)).toHaveLength(1);
  });

  test("Revoke deletes that token so it stops working, and another person's token id deletes nothing", async () => {
    const s = setup();
    const headers = await signedInHeaders(s);
    const [userId] = (await s.storage.users.list())[0] ?? [""];
    const mine = await madeToken(s, userId, "laptop", "yok_mine");
    const other = await s.storage.users.saveGitHubUser({
      id: 2,
      login: "bo",
      name: "Bo",
      email: "",
      token: "gho_b",
    });
    const theirs = await madeToken(s, other[0], "bo-laptop", "yok_theirs");

    const foreign = await s.app.request(`/settings/tokens/${theirs.id}/revoke`, {
      method: "POST",
      headers,
    });
    const own = await s.app.request(`/settings/tokens/${mine.id}/revoke`, {
      method: "POST",
      headers,
    });

    expect(foreign.status).toBe(302);
    expect(own.headers.get("location")).toBe("/settings");
    expect(await s.storage.users.findToken(hashToken("yok_mine"))).toBeUndefined();
    expect(await s.storage.users.findToken(hashToken("yok_theirs"))).toBeDefined();
  });
});

describe("the Integrations page", () => {
  const NONE = { GitHub: "Not connected", Bitbucket: "Not connected", Slack: "Not connected" };

  const addProject = async (s: Setup, name: string, files: Readonly<Record<string, string>>) => {
    const path = mkdtempSync(join(tmpdir(), "integrations-"));
    execFileSync("git", ["init", "-q"], { cwd: path });
    for (const [file, text] of Object.entries(files)) writeFileSync(join(path, file), text);
    await s.storage.projects.add(name, {
      path,
      addedBy: { channel: "cli" },
      addedAt: NOW.toISOString(),
    });
  };

  test("SC9: a person on a shared server sees GitHub and Slack connected under their names, and nothing once both are gone", async () => {
    const s = setup(`${OAUTH_APP}SUPER_ADMIN_LOGINS=ritesh-gh\n`, true);
    const headers = { cookie: cookieOf((await signIn(s)).done) };
    const [[userId] = [""]] = await s.storage.users.list();
    await s.storage.users.addUserAccount(userId, { provider: "slack", providerId: "U7" });

    expect(await readServices(s, headers)).toEqual({
      GitHub: "Connected as ritesh-gh",
      Bitbucket: "Not connected",
      Slack: "Connected",
    });

    await s.storage.users.removeUserAccount(userId, "slack");
    for (const entry of await s.storage.users.list()) await dropGitHubToken(s.storage, entry);
    expect(await readServices(s, headers)).toEqual(NONE);
  });

  test("SC9: a local server shows nothing connected, then Bitbucket once both its keys are in the home's .env, with no four letters of either in the page", async () => {
    expect(await readServices(setup(""))).toEqual(NONE);

    const keys = ["zq7x@vk9j.qz", "ATBBw8Zk3Xq5Jv"] as const;
    const s = setup(`BITBUCKET_EMAIL=${keys[0]}\nBITBUCKET_API_TOKEN=${keys[1]}\n`);

    expect(await readServices(s)).toEqual({ ...NONE, Bitbucket: "Connected" });
    const page = await (await s.app.request("/integrations")).text();
    for (const key of keys) {
      for (let at = 0; at + 4 <= key.length; at++) {
        expect(page).not.toContain(key.slice(at, at + 4));
      }
    }
  });

  test("SC9: with no sign-in, GitHub is the machine's gh login and Slack and Bitbucket come from any project, one whose config is broken left out", async () => {
    const ran: string[] = [];
    const s = setup("", false, async (command, args) => {
      ran.push([command, ...args].join(" "));
      return { code: 0, stdout: "gho_machine", stderr: "" };
    });
    await addProject(s, "broken", {
      "orchestrate.config.yaml": "version: nope\nnotifier: { type: slack }\n",
      ".env": "SLACK_BOT_TOKEN=xoxb-1\n",
    });
    // a run posts to Slack only with the notifier on and the token set; the empty one hides a token
    // the machine running the tests may have
    await addProject(s, "no-token", {
      "orchestrate.config.yaml": "version: 2\nnotifier: { type: slack }\n",
      ".env": "SLACK_BOT_TOKEN=\n",
    });
    await addProject(s, "no-notifier", {
      "orchestrate.config.yaml": "version: 2\n",
      ".env": "SLACK_BOT_TOKEN=xoxb-3\n",
    });
    expect(await readServices(s)).toEqual({ ...NONE, GitHub: "Connected" });

    await addProject(s, "shop", {
      "orchestrate.config.yaml": "version: 2\nnotifier: { type: slack }\n",
      ".env": "SLACK_BOT_TOKEN=xoxb-2\nBITBUCKET_EMAIL=a@b.c\nBITBUCKET_API_TOKEN=bbt\n",
    });
    expect(await readServices(s)).toEqual({
      GitHub: "Connected",
      Bitbucket: "Connected",
      Slack: "Connected",
    });

    const page = await (await s.app.request("/integrations")).text();
    // the keys live in the person's own files, so a connected row says how to set new ones
    for (const how of ["gh auth login", "BITBUCKET_API_TOKEN", "SLACK_BOT_TOKEN"]) {
      expect(page).toContain(`<code>${how}</code>`);
    }
    expect(page).not.toContain("gho_machine");
    expect(page).not.toContain("xoxb-");
    expect(page).not.toMatch(/<form|href="\/auth\/github/);
    expect(new Set(ran)).toEqual(new Set(["gh auth token"]));
  });

  test("SC10: connecting, disconnecting and unlinking end on /integrations, and Settings keeps the login, the tokens and Sign out alone", async () => {
    const s = setup();
    const { done } = await signIn(s, "/integrations");
    const headers = { cookie: cookieOf(done) };
    const [[userId] = [""]] = await s.storage.users.list();
    await s.storage.users.addUserAccount(userId, { provider: "slack", providerId: "U7" });
    await madeToken(s, userId, "laptop", "yok_a");

    // O23, while both are connected
    const settings = await (await s.app.request("/settings", { headers })).text();
    for (const text of ["ritesh-gh", "laptop", "Sign out"]) expect(settings).toContain(text);
    expect(settings).not.toMatch(/Disconnect|Unlink/);

    // O22
    const post = (path: string) => s.app.request(path, { method: "POST", headers });
    const ends = [
      done,
      await post("/integrations/github/disconnect"),
      await post("/integrations/slack/unlink"),
    ];
    expect(ends.map((res) => res.headers.get("location"))).toEqual([
      "/integrations",
      "/integrations",
      "/integrations",
    ]);
  });
});

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "./config.ts";
import { loadEnv, readProjectEnv, readServerDomain, readViewerOrigin, sessionEnv } from "./env.ts";
import type { RunDraft } from "./registry.ts";
import type { IStorage } from "./repositories.ts";
import { memoryStorage } from "./storage.ts";

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "sdk-env-")));

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const makeRepo = (dir = tempDir()): string => {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".worktrees/\n.yok/\n");
  git(dir, "add", ".");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const addWorktree = (main: string, branch = "dev"): string => {
  const dir = join(main, ".worktrees", branch);
  git(main, "worktree", "add", "-q", "-b", branch, dir);
  return realpathSync(dir);
};

const writeConfig = (dir: string, config: object): void => {
  writeFileSync(join(dir, "orchestrate.config.json"), JSON.stringify({ version: 2, ...config }));
};

const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const errorOf = (result: { ok: true } | { ok: false; error: string }): string =>
  result.ok ? "" : result.error;

describe("readProjectEnv", () => {
  const withKey = async (check: () => Promise<void>) => {
    delete process.env.PROJECT_ENV_PICK;
    await check();
  };

  test("a worktree with its own .env reads only that file, never main's", async () => {
    const main = makeRepo();
    writeFileSync(join(main, ".env"), "PROJECT_ENV_PICK=main\nPROJECT_ENV_ONLY_MAIN=1\n");
    const worktree = addWorktree(main);
    writeFileSync(join(worktree, ".env"), "PROJECT_ENV_PICK=worktree\n");

    await withKey(async () => {
      expect(await readProjectEnv(join(worktree), "PROJECT_ENV_PICK")).toBe("worktree");
      expect(await readProjectEnv(worktree, "PROJECT_ENV_ONLY_MAIN")).toBeUndefined();
    });
  });

  test("a worktree with no .env reads main's", async () => {
    const main = makeRepo();
    writeFileSync(join(main, ".env"), "PROJECT_ENV_PICK=main\n");
    const worktree = addWorktree(main);
    mkdirSync(join(worktree, "src"));

    await withKey(async () => {
      expect(await readProjectEnv(join(worktree, "src"), "PROJECT_ENV_PICK")).toBe("main");
    });
  });

  test("a sub-repo of a multi-layout meta folder reads the meta folder's .env, not its own", async () => {
    const meta = tempDir();
    writeConfig(meta, { workspace: { layout: "multi" }, packages: { api: { path: "api" } } });
    writeFileSync(join(meta, ".env"), "PROJECT_ENV_PICK=meta\n");
    const api = makeRepo(join(meta, "api"));
    writeFileSync(join(api, ".env"), "DATABASE_URL=x\n");

    await withKey(async () => {
      expect(await readProjectEnv(api, "PROJECT_ENV_PICK")).toBe("meta");
    });
  });
});

describe("readProjectEnv outside a git repo", () => {
  const withEnv = async (content: string | null, run: (root: string) => Promise<void>) => {
    const root = mkdtempSync(join(tmpdir(), "project-env-"));
    if (content !== null) writeFileSync(join(root, ".env"), content);
    try {
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("a key the file sets wins over the process environment", async () => {
    process.env.PROJECT_ENV_TEST_KEY = "from-process";
    await withEnv("PROJECT_ENV_TEST_KEY=from-file\n", async (root) => {
      expect(await readProjectEnv(root, "PROJECT_ENV_TEST_KEY")).toBe("from-file");
    });
    delete process.env.PROJECT_ENV_TEST_KEY;
  });

  test("a key the file lacks, or a missing file, falls back to the process environment", async () => {
    process.env.PROJECT_ENV_TEST_KEY = "from-process";
    await withEnv("OTHER=1\n", async (root) => {
      expect(await readProjectEnv(root, "PROJECT_ENV_TEST_KEY")).toBe("from-process");
    });
    await withEnv(null, async (root) => {
      expect(await readProjectEnv(root, "PROJECT_ENV_TEST_KEY")).toBe("from-process");
      expect(await readProjectEnv(root, "PROJECT_ENV_TEST_ABSENT")).toBeUndefined();
    });
    delete process.env.PROJECT_ENV_TEST_KEY;
  });
});

describe("loadEnv", () => {
  const checkout = (root: string, config: object) => ({
    config: ConfigSchema.parse({ version: 2, ...config }),
    path: null,
    root,
  });

  test("layers the project's .env, the config's envFile and env, then the workflow's envFile and env", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".env"), "A=dotenv\nB=dotenv\nC=dotenv\nD=dotenv\nE=dotenv\n");
    const configDir = tempDir();
    writeFileSync(join(configDir, "config.env"), "B=configFile\nC=configFile\n");
    mkdirSync(join(repo, "env"));
    writeFileSync(join(repo, "env", "workflow.env"), "D=workflowFile\nE=workflowFile\n");
    const config = checkout(configDir, { envFile: "config.env", env: { C: "config" } });

    const env = await loadEnv(
      config,
      {
        agent: "claude",
        envFile: "env/workflow.env",
        env: { E: "workflow" },
      },
      repo,
    );

    expect(unwrap(env)).toEqual({
      A: "dotenv",
      B: "configFile",
      C: "config",
      D: "workflowFile",
      E: "workflow",
    });
  });

  test("a project with no .env and no envFile gives only the declared env", async () => {
    const repo = makeRepo();
    expect(
      unwrap(await loadEnv(checkout(repo, {}), { agent: "claude", env: { X: "1" } }, repo)),
    ).toEqual({
      X: "1",
    });
  });

  test("a claude run keeps the variables Claude reads itself out of every env file, but not out of env", async () => {
    const repo = makeRepo();
    const own =
      "ANTHROPIC_API_KEY=app\nANTHROPIC_BASE_URL=http://gateway\nCLAUDE_CODE_USE_BEDROCK=1\nNODE_OPTIONS=--require x\n";
    writeFileSync(join(repo, ".env"), `${own}OPENAI_API_KEY=app\nAPP=1\n`);
    writeFileSync(join(repo, "flow.env"), own);
    const config = checkout(repo, { envFile: "flow.env" });

    const env = await loadEnv(
      config,
      {
        agent: "claude",
        envFile: "flow.env",
        env: { ANTHROPIC_BASE_URL: "http://chosen" },
      },
      repo,
    );

    expect(unwrap(env)).toEqual({
      APP: "1",
      OPENAI_API_KEY: "app",
      ANTHROPIC_BASE_URL: "http://chosen",
    });
  });

  test("a codex run keeps OpenAI and Codex variables out of the project's .env, and Anthropic ones in", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".env"), "OPENAI_BASE_URL=x\nCODEX_HOME=x\nANTHROPIC_API_KEY=app\n");

    const env = await loadEnv(checkout(repo, {}), { agent: "codex", env: {} }, repo);

    expect(unwrap(env)).toEqual({ ANTHROPIC_API_KEY: "app" });
  });

  test("an absolute envFile is read from where it points", async () => {
    const repo = makeRepo();
    const file = join(tempDir(), "abs.env");
    writeFileSync(file, "FROM_ABSOLUTE=1\n");
    const env = await loadEnv(
      checkout(repo, {}),
      { agent: "claude", env: {}, envFile: file },
      repo,
    );
    expect(unwrap(env)).toEqual({ FROM_ABSOLUTE: "1" });
  });

  test.each<[string, object, object, string, (repo: string) => void]>([
    ["a folder", {}, { envFile: "env" }, "env", (repo) => mkdirSync(join(repo, "env"))],
    [
      "a missing file in the config's layer",
      { envFile: "missing.env" },
      {},
      "missing.env",
      () => {},
    ],
    [
      "a missing file in the workflow's layer",
      {},
      { envFile: "missing.env" },
      "missing.env",
      () => {},
    ],
  ])(
    "an envFile that is %s fails as a Result naming it",
    async (_label, config, workflow, file, prepare) => {
      const repo = makeRepo();
      prepare(repo);
      const env = await loadEnv(
        checkout(repo, config),
        {
          agent: "claude",
          env: {},
          ...workflow,
        },
        repo,
      );
      expect(errorOf(env)).toContain(join(repo, file));
    },
  );
});

describe("sessionEnv", () => {
  const session = {
    YOK_RUN_ID: "run-1",
    YOK_HOME: "/h",
    YOK_SERVER_TOKEN: "",
    YOK_SERVER_USER: "",
    YOK_SERVER_PASSWORD: "",
  };

  test.each([
    [
      "SC62: a run's env cannot override YOK_RUN_ID, and the shim folder goes first on its PATH",
      { PATH: "/run/bin", YOK_RUN_ID: "stale", FOO: "1" },
      { FOO: "1", PATH: "/h/shims/abc:/run/bin", ...session },
    ],
    [
      "SC62: a run with no PATH puts the shim folder before the caller's PATH",
      {},
      { PATH: `/h/shims/abc:${process.env.PATH}`, ...session },
    ],
    [
      "SC34: a yok token in the run's env reaches the session as an empty string",
      { YOK_SERVER_TOKEN: "yok_secret", FOO: "1" },
      { FOO: "1", PATH: `/h/shims/abc:${process.env.PATH}`, ...session },
    ],
    [
      "the old shared server password in the run's env reaches the session as empty strings",
      { YOK_SERVER_USER: "team", YOK_SERVER_PASSWORD: "shared-secret", FOO: "1" },
      { FOO: "1", PATH: `/h/shims/abc:${process.env.PATH}`, ...session },
    ],
  ])("%s", async (_label, runEnv, expected) => {
    expect(await sessionEnv(memoryStorage(), runEnv, "run-1", "/h", "/h/shims/abc")).toEqual(
      expected,
    );
  });
});

describe("sessionEnv for an owned run", () => {
  const signIn = { id: 1, login: "ritesh-gh", name: "R", email: "", token: "gho_u1" };

  type Started = Pick<RunDraft, "source" | "user">;

  const homeWith = async (storage: IStorage, runs: Record<string, Started>): Promise<string> => {
    const home = tempDir();
    const addedAt = new Date().toISOString();
    await storage.projects.add("repo", { path: "/abs/repo", addedBy: { channel: "cli" }, addedAt });
    for (const [id, started] of Object.entries(runs)) {
      await storage.runs.addRun({
        id,
        project: "repo",
        workflow: "demo",
        workflowPath: "/abs/workflow.yaml",
        inputs: {},
        sessions: [],
        name: null,
        terminal: null,
        config: null,
        tiers: null,
        ...started,
        createdAt: new Date().toISOString(),
      });
    }
    return home;
  };

  test("SC127 (SC26), SC218: Slack run A by a connected user gets their token, Slack run B by no yok user gets none, API run C and pre-source run D keep their env", async () => {
    const storage = memoryStorage();
    const [userId] = await storage.users.saveGitHubUser(signIn);
    const home = await homeWith(storage, {
      A: { source: "slack", user: userId },
      B: { source: "slack" },
      C: { source: "api" },
      D: {},
    });
    const runEnv = { GH_TOKEN: "server", FOO: "1" };

    const [a, b, c, d] = await Promise.all(
      ["A", "B", "C", "D"].map((id) => sessionEnv(storage, runEnv, id, home, "/shims")),
    );

    expect(a?.GH_TOKEN).toBe("gho_u1");
    expect(b?.GH_TOKEN).toBe("");
    expect(b?.GH_CONFIG_DIR).toBe(join(home, "gh-owned"));
    expect(c).toEqual({
      ...runEnv,
      PATH: `/shims:${process.env.PATH}`,
      YOK_RUN_ID: "C",
      YOK_HOME: home,
      YOK_SERVER_TOKEN: "",
      YOK_SERVER_USER: "",
      YOK_SERVER_PASSWORD: "",
    });
    expect(d?.GH_TOKEN).toBe("server");
  });

  test.each(["web", "chat"] as const)(
    "SC2: a %s run by a connected user gets their token, one by a disconnected user gets none, and a local one and a cli run keep the server's env",
    async (source) => {
      const storage = memoryStorage();
      const [connected] = await storage.users.saveGitHubUser(signIn);
      const [disconnected] = await storage.users.saveGitHubUser({
        ...signIn,
        id: 2,
        login: "asha",
      });
      const github = { provider: "github", providerId: "2", username: "asha" };
      await storage.users.addUserAccount(disconnected, github);
      const home = await homeWith(storage, {
        connected: { source, user: connected },
        disconnected: { source, user: disconnected },
        local: { source },
        cli: { source: "cli", user: connected },
      });
      const runEnv = { GH_TOKEN: "server", FOO: "1" };

      const [mine, none, local, cli] = await Promise.all(
        ["connected", "disconnected", "local", "cli"].map((id) =>
          sessionEnv(storage, runEnv, id, home, "/shims"),
        ),
      );

      expect(mine?.GH_TOKEN).toBe("gho_u1");
      expect(none?.GH_TOKEN).toBe("");
      expect(none?.GH_CONFIG_DIR).toBe(join(home, "gh-owned"));
      for (const kept of [local, cli]) {
        expect(kept).toMatchObject(runEnv);
        expect(kept).not.toHaveProperty("GH_CONFIG_DIR");
      }
    },
  );

  test("SC127 (SC27): a GitHub token connected after the run started reaches the run's next session", async () => {
    const storage = memoryStorage();
    const [userId] = await storage.users.saveGitHubUser(signIn);
    const home = await homeWith(storage, { A: { source: "slack", user: userId } });
    const github = { provider: "github", providerId: "1", username: "ritesh-gh" };
    await storage.users.addUserAccount(userId, github);
    const before = await sessionEnv(storage, {}, "A", home, "/shims");

    await storage.users.addUserAccount(userId, { ...github, token: "gho_new" });
    const after = await sessionEnv(storage, {}, "A", home, "/shims");

    expect(before.GH_TOKEN).toBe("");
    expect(after.GH_TOKEN).toBe("gho_new");
  });
});

describe("home .env domain", () => {
  const homeWith = (env?: string): string => {
    const home = tempDir();
    if (env !== undefined) writeFileSync(join(home, ".env"), env);
    return home;
  };

  test("SC1: SERVER_DOMAIN is read from the home .env, cleaned, or absent", () => {
    process.env.SERVER_DOMAIN = "decoy.example.com";
    try {
      expect(readServerDomain(homeWith("SERVER_DOMAIN=HTTPS://Yok.Example.com:8443/\n"))).toBe(
        "yok.example.com:8443",
      );
      expect(readServerDomain(homeWith("SERVER_DOMAIN=yok.example.com//\n"))).toBe(
        "yok.example.com",
      );
      expect(readServerDomain(homeWith("SERVER_DOMAIN=\n"))).toBeUndefined();
      expect(readServerDomain(homeWith("OTHER=1\n"))).toBeUndefined();
      expect(readServerDomain(homeWith())).toBeUndefined();
    } finally {
      delete process.env.SERVER_DOMAIN;
    }
  });

  test("SC2: the viewer origin is https on a domain and absent without one", () => {
    expect(readViewerOrigin(homeWith("SERVER_DOMAIN=yok.example.com\n"))).toBe(
      "https://yok.example.com",
    );
    expect(readViewerOrigin(homeWith())).toBeUndefined();
  });

  test("a home .env that cannot be read throws instead of reading as no domain", () => {
    const home = tempDir();
    mkdirSync(join(home, ".env"));

    expect(() => readViewerOrigin(home)).toThrow();
  });

  test("a loopback SERVER_DOMAIN gives no viewer origin, since nobody else could open it", () => {
    for (const domain of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) {
      expect(readViewerOrigin(homeWith(`SERVER_DOMAIN=${domain}\n`))).toBeUndefined();
    }
  });
});

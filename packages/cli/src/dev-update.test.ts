import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DevStep,
  devRollbackSteps,
  devUpdateSteps,
  runDevSteps,
  runDevUpdate,
} from "../../../scripts/dev-update.ts";

const roots: string[] = [];
afterEach(() => {
  mock.restore();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tempRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), "yok-dev-update-"));
  roots.push(root);
  return root;
};

const AFTER_FETCH: readonly DevStep[] = [
  { cwd: "/h/source", argv: ["bun", "install", "--frozen-lockfile"] },
  { cwd: "/h/source/packages/cli", argv: ["bun", "link"] },
  { cwd: "/h/source", argv: ["bun", "run", "db:migrate"] },
  { cwd: "/h/source", argv: ["bun", "run", "cli", "server", "restart"] },
];

describe("bun run dev:update", () => {
  test("SC24: clones origin the first time and pulls after, then installs, links, migrates with the pinned code and restarts the server", () => {
    const cases: readonly { name: string; cloned: boolean; first: DevStep }[] = [
      {
        name: "not cloned: git clone git@x:y.git /h/source in /h",
        cloned: false,
        first: { cwd: "/h", argv: ["git", "clone", "git@x:y.git", "/h/source"] },
      },
      {
        name: "cloned: git pull --ff-only in /h/source",
        cloned: true,
        first: { cwd: "/h/source", argv: ["git", "pull", "--ff-only"] },
      },
    ];
    for (const { name, cloned, first } of cases) {
      expect(devUpdateSteps("/h/source", "git@x:y.git", cloned), name).toEqual([
        first,
        ...AFTER_FETCH,
      ]);
    }
  });

  test("on a machine with no dev home yet, it makes the home owner-only and runs the first step in it", () => {
    const home = join(tempRoot(), ".yok-dev");
    const steps: readonly DevStep[] = [{ cwd: home, argv: ["touch", "cloned"] }];

    expect(runDevSteps(home, steps)).toBe(0);

    expect(existsSync(join(home, "cloned"))).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  test("a failed step says the dev server is stopped and how to start it", () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const home = tempRoot();

    expect(runDevSteps(home, [{ cwd: home, argv: ["false"] }])).toBe(1);

    expect(errors.mock.calls.join("\n")).toContain(
      `dev:update stopped: false in ${home} exited with 1. The dev server is stopped; start it: yok-dev server start`,
    );
  });

  test("a step that fails after the pull puts the pinned checkout back at the commit it had", () => {
    spyOn(console, "error").mockImplementation(() => {});
    const home = tempRoot();
    const source = join(home, "source");
    const git = (...args: string[]): string =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: source,
      })
        .stdout.toString()
        .trim();
    Bun.spawnSync(["git", "init", "-q", source]);
    git("commit", "-q", "--allow-empty", "-m", "one");
    const before = git("rev-parse", "HEAD");
    const steps: readonly DevStep[] = [
      {
        cwd: source,
        argv: [
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "pulled",
        ],
      },
      { cwd: source, argv: ["false"] },
    ];

    expect(runDevUpdate(home, steps, devRollbackSteps(source, before))).toBe(1);

    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(devRollbackSteps(source, before)).toEqual([
      { cwd: source, argv: ["git", "reset", "--keep", before] },
      { cwd: source, argv: ["bun", "install", "--frozen-lockfile"] },
    ]);
  });

  test("a pull that fails puts the pinned checkout back and keeps the developer's uncommitted edits and new files", () => {
    spyOn(console, "error").mockImplementation(() => {});
    const home = tempRoot();
    const source = join(home, "source");
    const git = (...args: string[]): string =>
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
        { cwd: source },
      )
        .stdout.toString()
        .trim();
    Bun.spawnSync(["git", "init", "-q", source]);
    writeFileSync(join(source, "tracked.txt"), "committed\n");
    git("add", "tracked.txt");
    git("commit", "-q", "-m", "one");
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(source, "tracked.txt"), "edited by hand\n");
    writeFileSync(join(source, "notes.txt"), "new file\n");
    const failedPull: readonly DevStep[] = [
      { cwd: source, argv: ["git", "pull", "--ff-only", join(home, "missing-origin")] },
    ];

    expect(runDevUpdate(home, failedPull, devRollbackSteps(source, before).slice(0, 1))).toBe(1);

    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(source, "tracked.txt"), "utf8")).toBe("edited by hand\n");
    expect(readFileSync(join(source, "notes.txt"), "utf8")).toBe("new file\n");
  });
});

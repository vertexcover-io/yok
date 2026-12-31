import { afterAll } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { killTmuxServer } from "./tmux-socket.ts";

// Bun 1.4.2 and older hang `bun test --parallel` (oven-sh/bun#44581) and drop process.env changes
// from the processes a test starts, so a run on one never ends. Fail before the first test instead.
const bunRange: string = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
).engines.bun;
if (!Bun.semver.satisfies(Bun.version, bunRange)) {
  throw new Error(
    `Bun ${Bun.version} cannot run this suite: it needs Bun ${bunRange} (run: bun upgrade)`,
  );
}

// `bun run` puts the repo's tool binaries (ast-grep, which the bash guard parses with) on PATH and
// a bare `bun test` does not, so the suite finds them however it is started.
process.env.PATH = `${join(import.meta.dir, "..", "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`;

// Run inside Claude Code, the suite would link this session's own inbox to the runs its tests make, and
// could send test comments there.
delete process.env.CLAUDE_CODE_MESSAGING_SOCKET;

// Tests leave their temp folders behind, and once the system temp folder holds hundreds of
// thousands of them every bun the e2e tests start there loads several times slower. Each run
// gets a fresh folder, inherited by the processes it spawns. Under --parallel each file loads this
// preload in a worker that never exits, so the folder goes when the file's tests end.
const testTmp = realpathSync(mkdtempSync(join(tmpdir(), "yok-test-")));
process.env.TMPDIR = testTmp;
afterAll(() => rmSync(testTmp, { recursive: true, force: true }));

// A run function given no storage opens the yok home's database, so tests get a home of their own
// and never write the person's yok.db; a test that needs a home sets its own.
process.env.YOK_HOME = join(testTmp, "yok-home");

// Launching Claude adds its folder to Claude's trusted list, so tests get a config of their own
// and never write the person's ~/.claude.json.
process.env.CLAUDE_CONFIG_DIR = join(testTmp, "claude-config");

// Tests run outside the yok CLI, so they set what its entry sets when run from source. Always set,
// never kept: inside a yok session YOK_SELF names the installed binary, whose skills and workflows
// are not this checkout's.
process.env.YOK_SELF = JSON.stringify([
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "..", "packages", "cli", "src", "index.ts"),
]);

// Started inside a yok session, a test would see its pane and run: `orchestrate init` renames
// whatever pane $TMUX_PANE names, and `skill run` loads whatever run $YOK_RUN_ID names. A test
// that needs either passes its own. A Bitbucket token in the shell would stand in for the .env
// files the git-host tests write.
for (const name of ["TMUX", "TMUX_PANE", "YOK_RUN_ID", "BITBUCKET_EMAIL", "BITBUCKET_API_TOKEN"]) {
  delete process.env[name];
}

// The stop that ends a run's finishing turn kills the run's registered terminal on yok's tmux
// server, so tests get a server of their own and never reach the person's real sessions; a test
// that drives tmux passes its own.
// A socket the person set is theirs to clean up.
if (process.env.YOK_TMUX_SOCKET === undefined) {
  const socket = `yok-test-${process.pid}`;
  process.env.YOK_TMUX_SOCKET = socket;
  afterAll(() => killTmuxServer(socket));
}

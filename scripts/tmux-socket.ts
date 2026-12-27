import { spawnSync } from "node:child_process"
import { rmSync } from "node:fs"
import { join } from "node:path"

// tmux leaves the socket file of a server it killed, so a suite that gives each test its own
// socket would fill tmux's socket folder. TMUX_TMPDIR is not pointed at a test folder instead:
// macOS caps a socket path at 104 bytes and a temp folder path overruns that.
export const killTmuxServer = (socket: string): void => {
  spawnSync("tmux", ["-L", socket, "kill-server"])
  const folder = join(process.env.TMUX_TMPDIR ?? "/tmp", `tmux-${process.getuid?.() ?? 0}`)
  rmSync(join(folder, socket), { force: true })
}

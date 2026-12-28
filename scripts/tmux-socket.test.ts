import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { basename } from "node:path"
import { test } from "node:test"
import { killTmuxServer } from "./tmux-socket.ts"

test("killing a tmux server also removes its socket file", () => {
  const socket = `yok-test-socket-${randomUUID()}`
  spawnSync("tmux", ["-L", socket, "new-session", "-d", "sleep 60"], { stdio: "ignore" })
  const path = spawnSync("tmux", ["-L", socket, "display-message", "-p", "#{socket_path}"], { encoding: "utf8" }).stdout.trim()
  assert.equal(existsSync(path), true)
  assert.equal(basename(path), socket)

  killTmuxServer(socket)

  assert.equal(existsSync(path), false)
  assert.notEqual(spawnSync("tmux", ["-L", socket, "has-session"]).status, 0)
})

import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const INSTALL = fileURLToPath(new URL("../install.sh", import.meta.url))
const PATH_LINE = 'case ":$PATH:" in *":$HOME/.yok/bin:"*) ;; *) export PATH="$HOME/.yok/bin:$PATH" ;; esac'
const ASSET = `yok-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`

const temp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix))

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

// A stand-in release binary: prints its version, and logs "VERSION ARGS" for anything else;
// `update --migrate-only` exits with MIGRATED, or, as a release from before the option, fails the
// way Commander does for an option it does not know.
const fakeYok = (version: string, log: string, migrated: Migrated = 0): string =>
  [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi`,
    `echo "${version} $*" >> "${log}"`,
    migrated === "unknown option"
      ? `if [ "$*" = "update --migrate-only" ]; then echo "error: unknown option '--migrate-only'" >&2; exit 1; fi`
      : `if [ "$*" = "update --migrate-only" ]; then exit ${migrated}; fi`,
    "",
  ].join("\n")

type Migrated = number | "unknown option"
type Release = Readonly<{ checksum?: string; migrated?: Migrated }>

const releaseFiles = (version: string, log: string, { checksum, migrated }: Release = {}): Record<string, string> => {
  const script = fakeYok(version, log, migrated)
  return { [ASSET]: script, "checksums.txt": `${checksum ?? sha256(script)}  ${ASSET}\n` }
}

const servers: { close: () => void }[] = []
after(() => servers.forEach((server) => server.close()))

// Serves FILES by path; returns the server's base URL.
const serve = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const server = createServer((request, response) => {
    const body = files[request.url ?? ""]
    response.writeHead(body === undefined ? 404 : 200)
    response.end(body ?? "")
  })
  servers.push(server)
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the release server has no port")
  return `http://127.0.0.1:${address.port}`
}

const under = (prefix: string, files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([name, body]) => [`${prefix}/${name}`, body]))

const fakeAgents = (agents: readonly string[]): string => {
  const bin = temp("yok-agents-")
  agents.forEach((agent) => {
    writeFileSync(join(bin, agent), "#!/bin/sh\nexit 0\n")
    chmodSync(join(bin, agent), 0o755)
  })
  return bin
}

// A stand-in gh in BIN that logs its arguments and, for `release download`, writes FILES into
// the -D folder; with FILES null it fails the way gh does for a repo the account cannot see.
const fakeGh = (bin: string, files: Readonly<Record<string, string>> | null): string => {
  const store = temp("yok-gh-release-")
  Object.entries(files ?? {}).forEach(([name, body]) => writeFileSync(join(store, name), body))
  const fetch = files === null ? 'echo "HTTP 404: Not Found" >&2; exit 1' : `cp "${store}"/* "$dir"/`
  const script = [
    "#!/bin/sh",
    `echo "$*" >> "${join(bin, "gh.log")}"`,
    'dir=""; prev=""; for arg in "$@"; do [ "$prev" = "-D" ] && dir="$arg"; prev="$arg"; done',
    fetch,
  ].join("\n")
  writeFileSync(join(bin, "gh"), `${script}\n`)
  chmodSync(join(bin, "gh"), 0o755)
  return bin
}

type Installed ={ readonly code: number | null; readonly stdout: string; readonly stderr: string }

// Async, because the release server answers from this same process.
const install = (home: string, url: string, agentBin: string, env: Record<string, string> = {}): Promise<Installed> =>
  new Promise((done) => {
    const child = spawn("sh", [INSTALL], {
      env: { HOME: home, SHELL: "/bin/zsh", PATH: `${agentBin}:/usr/bin:/bin`, YOK_RELEASE_URL: url, ...env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("close", (code) => done({ code, stdout, stderr }))
  })

const logLines = (log: string): readonly string[] =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []

const pathLines = (home: string): number =>
  readFileSync(join(home, ".zshrc"), "utf8")
    .split("\n")
    .filter((line) => line === PATH_LINE).length

describe("install.sh", () => {
  test("SC138: installs the verified binary, adds the PATH line once over two runs, and leaves yok to pick the plugin's agents", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.9", log)))
    const agents = fakeAgents(["claude"])

    const first = await install(home, url, agents)
    const second = await install(home, url, agents)

    assert.equal(first.code, 0, first.stderr)
    assert.equal(second.code, 0, second.stderr)
    const binary = join(home, ".yok/bin/yok")
    assert.ok((statSync(binary).mode & 0o111) !== 0)
    assert.equal(pathLines(home), 1)
    assert.deepEqual(logLines(log), [
      "0.0.9 update --migrate-only",
      "0.0.9 plugin install",
      "0.0.9 update --migrate-only",
      "0.0.9 plugin install",
    ])
    assert.match(second.stdout.trim().split("\n").at(-1) ?? "", /^yok 0\.0\.9 is ready/)
  })

  test("SC23: (a) the downloaded yok migrates before it is moved into place", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const files = releaseFiles("0.0.9", log)
    const url = await serve(under("", files))

    const result = await install(home, url, fakeAgents(["claude"]))

    assert.equal(result.code, 0, result.stderr)
    assert.equal(logLines(log)[0], "0.0.9 update --migrate-only")
    assert.equal(readFileSync(join(home, ".yok/bin/yok"), "utf8"), files[ASSET])
  })

  test("SC23: (b) when the downloaded yok cannot migrate, stops and installs nothing", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.9", log, { migrated: 1 })))

    const result = await install(home, url, fakeAgents(["claude"]))

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /yok\.db was not migrated; nothing installed/)
    assert.equal(existsSync(join(home, ".yok/bin/yok")), false)
    assert.deepEqual(logLines(log), ["0.0.9 update --migrate-only"])
  })

  test("a release from before update --migrate-only is installed, since it migrates yok.db itself", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.20", log, { migrated: "unknown option" })))

    const result = await install(home, url, fakeAgents(["claude"]))

    assert.equal(result.code, 0, result.stderr)
    assert.equal(spawnSync(join(home, ".yok/bin/yok"), ["--version"], { encoding: "utf8" }).stdout.trim(), "0.0.20")
    assert.deepEqual(logLines(log), ["0.0.20 update --migrate-only", "0.0.20 plugin install"])
  })

  test("when the binary cannot be moved into place after a good migration, yok.db is put back and the stale sessions.db.backup is not", async () => {
    const home = temp("yok-install-home-")
    const yokHome = join(home, ".yok")
    mkdirSync(join(yokHome, "bin"), { recursive: true })
    writeFileSync(join(yokHome, "yok.db"), "yok.db at the old schema")
    writeFileSync(join(yokHome, "yok.db-wal"), "the old schema's log")
    writeFileSync(join(yokHome, "sessions.db"), "sessions.db as it is")
    writeFileSync(join(yokHome, "sessions.db.backup"), "a stale backup")
    // A good migration as the new yok runs it: back up yok.db, then change it.
    const script = [
      "#!/bin/sh",
      'if [ "$*" = "update --migrate-only" ]; then',
      '  cp "$HOME/.yok/yok.db" "$HOME/.yok/yok.db.backup"',
      '  echo "yok.db at the new schema" > "$HOME/.yok/yok.db"',
      "fi",
      "",
    ].join("\n")
    const url = await serve({ [`/${ASSET}`]: script, "/checksums.txt": `${sha256(script)}  ${ASSET}\n` })
    chmodSync(join(yokHome, "bin"), 0o555)

    const result = await install(home, url, fakeAgents(["claude"]))
    chmodSync(join(yokHome, "bin"), 0o755)

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /could not install .*yok; yok\.db is back as it was/)
    assert.equal(readFileSync(join(yokHome, "yok.db"), "utf8"), "yok.db at the old schema")
    assert.equal(existsSync(join(yokHome, "yok.db-wal")), false)
    assert.equal(readFileSync(join(yokHome, "sessions.db"), "utf8"), "sessions.db as it is")
  })

  test("SC4015: puts an executable yok-remote beside yok that runs `yok --remote` with the same arguments", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.9", log)))

    const result = await install(home, url, fakeAgents(["claude"]))

    assert.equal(result.code, 0, result.stderr)
    const shortcut = join(home, ".yok/bin/yok-remote")
    assert.ok((statSync(shortcut).mode & 0o111) !== 0)
    const ran = spawnSync(shortcut, ["run", "task", "--project", "web"], { encoding: "utf8" })
    assert.equal(ran.status, 0, ran.stderr)
    assert.equal(logLines(log).at(-1), "0.0.9 --remote run task --project web")
  })

  test("SC139: stops on a checksum mismatch and installs nothing", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.9", log, { checksum: "0".repeat(64) })))

    const result = await install(home, url, fakeAgents(["claude"]))

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /checksum mismatch/)
    assert.equal(existsSync(join(home, ".yok/bin/yok")), false)
    assert.deepEqual(readdirSync(home), [])
  })

  test("SC140: YOK_AGENTS=codex installs only codex's plugin, and with no YOK_AGENTS yok picks, even with no agent on PATH", async () => {
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve(under("", releaseFiles("0.0.9", log)))

    const limited = await install(temp("yok-install-home-"), url, fakeAgents(["claude", "codex"]), {
      YOK_AGENTS: "codex",
    })
    assert.equal(limited.code, 0, limited.stderr)
    assert.deepEqual(logLines(log), ["0.0.9 update --migrate-only", "0.0.9 plugin install --agent codex"])

    const none = await install(temp("yok-install-home-"), url, fakeAgents([]))
    assert.equal(none.code, 0, none.stderr)
    assert.equal(logLines(log).at(-1), "0.0.9 plugin install")
  })

  test("SC144: running it again with a newer release moves both the binary and the plugin", async () => {
    const home = temp("yok-install-home-")
    const log = join(temp("yok-install-log-"), "log")
    const url = await serve({
      ...under("/v0.0.1", releaseFiles("0.0.1", log)),
      ...under("/v0.0.2", releaseFiles("0.0.2", log)),
    })
    const agents = fakeAgents(["claude"])

    const older = await install(home, `${url}/v0.0.1`, agents)
    const newer = await install(home, `${url}/v0.0.2`, agents)

    assert.equal(older.code, 0, older.stderr)
    assert.equal(newer.code, 0, newer.stderr)
    const binary = join(home, ".yok/bin/yok")
    assert.equal(spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout.trim(), "0.0.2")
    assert.equal(logLines(log).filter((line) => line.endsWith("plugin install")).at(-1), "0.0.2 plugin install")
    assert.equal(pathLines(home), 1)
  })

  test("with no release URL, downloads through gh, so only an account that can see the private repo installs", async () => {
    const log = join(temp("yok-install-log-"), "log")
    const agents = fakeGh(fakeAgents(["claude"]), releaseFiles("0.0.9", log))
    const ghLog = join(agents, "gh.log")

    const pinned = await install(temp("yok-install-home-"), "", agents, { YOK_VERSION: "v0.0.9" })
    const latest = await install(temp("yok-install-home-"), "", agents)

    assert.equal(pinned.code, 0, pinned.stderr)
    assert.equal(latest.code, 0, latest.stderr)
    const calls = logLines(ghLog)
    const download = `-R vertexcover-io/yok -p ${ASSET} -p checksums.txt -D `
    assert.ok(calls[0]?.startsWith(`release download v0.0.9 ${download}`), calls[0])
    assert.ok(calls[1]?.startsWith(`release download ${download}`), calls[1])
  })

  test("when gh cannot see the repo, stops, says how to get access, and installs nothing", async () => {
    const home = temp("yok-install-home-")
    const agents = fakeGh(fakeAgents(["claude"]), null)

    const result = await install(home, "", agents)

    assert.notEqual(result.code, 0)
    assert.match(result.stderr, /gh auth login/)
    assert.match(result.stderr, /vertexcover-io\/yok/)
    assert.deepEqual(readdirSync(home), [])
  })
})

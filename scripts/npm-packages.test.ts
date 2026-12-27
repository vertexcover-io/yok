import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { PLATFORMS, writeNpmPackages } from "./npm-packages.ts"

const made: string[] = []
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8"))

// Stand-in release binaries: each prints its platform and arguments, then exits with $YOK_EXIT.
const fakeDist = (): string => {
  const dist = temp("yok-dist-")
  for (const platform of PLATFORMS) {
    writeFileSync(join(dist, `yok-${platform}`), `#!/bin/sh\necho "${platform} $*"\nexit "\${YOK_EXIT:-0}"\n`)
  }
  return dist
}

describe("writeNpmPackages", () => {
  test("writes one package per platform, holding its binary, and a launcher package that depends on all of them", () => {
    const out = temp("yok-npm-")
    writeNpmPackages(fakeDist(), "1.2.3-rc.1", out)

    for (const platform of PLATFORMS) {
      const [os, cpu] = platform.split("-")
      const manifest = readJson(join(out, `yok-${platform}`, "package.json"))
      assert.equal(manifest.name, `@vertexcover/yok-${platform}`)
      assert.equal(manifest.version, "1.2.3-rc.1")
      assert.deepEqual(manifest.os, [os])
      assert.deepEqual(manifest.cpu, [cpu])
      assert.equal(statSync(join(out, `yok-${platform}`, "bin", "yok")).mode & 0o111, 0o111)
    }

    const main = readJson(join(out, "yok", "package.json"))
    assert.equal(main.name, "@vertexcover/yok")
    assert.deepEqual(main.bin, { yok: "bin/yok.js", "yok-remote": "bin/yok-remote.js" })
    assert.deepEqual(
      main.optionalDependencies,
      Object.fromEntries(PLATFORMS.map((p) => [`@vertexcover/yok-${p}`, "1.2.3-rc.1"])),
    )
  })

  // npm trusted publishing rejects a package whose repository does not match the publishing repo.
  for (const [field, expected, reason] of [
    ["repository", { type: "git", url: "git+https://github.com/vertexcover-io/yok.git" }, "names the GitHub repo, so trusted publishing accepts it"],
    ["license", "MIT", "declares the MIT license"],
  ] as const) {
    test(`${reason} in every package`, () => {
      const out = temp("yok-npm-")
      writeNpmPackages(fakeDist(), "1.2.3", out)

      for (const name of [...PLATFORMS.map((p) => `yok-${p}`), "yok"]) {
        assert.deepEqual(readJson(join(out, name, "package.json"))[field], expected, name)
      }
    })
  }

  test("ships the repo's README with yok, its relative links and pictures pointing at the release on GitHub", () => {
    const out = temp("yok-npm-")
    writeNpmPackages(fakeDist(), "1.2.3", out)

    const readme = readFileSync(join(out, "yok", "README.md"), "utf8")
    assert.match(readme, /^<h1 align="center">yok<\/h1>/)
    assert.doesNotMatch(readme, /\]\(\.\/|(?:href|src)="\.\//)
    assert.ok(
      readme.includes(
        "](https://raw.githubusercontent.com/vertexcover-io/yok/v1.2.3/docs/site/public/screenshots/dashboard.png)",
      ),
    )
    assert.ok(readme.includes("](https://github.com/vertexcover-io/yok/blob/v1.2.3/CONTRIBUTING.md)"))
    assert.ok(readme.includes('href="https://github.com/vertexcover-io/yok/blob/v1.2.3/LICENSE"'))
  })

  test("fails when a platform binary is missing, before writing anything", () => {
    const dist = temp("yok-dist-")
    const out = join(temp("yok-npm-"), "packages")
    assert.throws(() => writeNpmPackages(dist, "1.2.3", out), /yok-darwin-arm64/)
    assert.throws(() => statSync(out))
  })
})

describe("the launcher", () => {
  // Lays the packages out the way npm installs them, then runs the launcher with node.
  const installed = (exit: string, bin = "yok.js") => {
    const out = temp("yok-npm-")
    writeNpmPackages(fakeDist(), "1.2.3", out)
    const scope = join(temp("yok-prefix-"), "node_modules", "@vertexcover")
    mkdirSync(scope, { recursive: true })
    const platform = `${process.platform}-${process.arch}`
    cpSync(join(out, "yok"), join(scope, "yok"), { recursive: true })
    cpSync(join(out, `yok-${platform}`), join(scope, `yok-${platform}`), { recursive: true })
    chmodSync(join(scope, `yok-${platform}`, "bin", "yok"), 0o755)
    return spawnSync("node", [join(scope, "yok", "bin", bin), "run", "--flag"], {
      encoding: "utf8",
      env: { ...process.env, YOK_EXIT: exit },
    })
  }

  for (const [id, bin, prefix] of [
    ["", "yok.js", ""],
    ["SC4016: ", "yok-remote.js", "--remote "],
  ] as const) {
    test(`${id}${bin} runs this platform's binary with ${prefix ? "--remote in front of" : "the same"} arguments, and passes its exit code through`, () => {
      assert.equal(installed("0", bin).stdout, `${process.platform}-${process.arch} ${prefix}run --flag\n`)
      assert.equal(installed("0", bin).status, 0)
      assert.equal(installed("3", bin).status, 3)
    })
  }

  test("names the missing package when npm skipped this platform's binary", () => {
    const out = temp("yok-npm-")
    writeNpmPackages(fakeDist(), "1.2.3", out)
    const result = spawnSync("node", [join(out, "yok", "bin", "yok.js")], { encoding: "utf8" })
    assert.equal(result.status, 1)
    assert.match(result.stderr, new RegExp(`@vertexcover/yok-${process.platform}-${process.arch}`))
  })
})

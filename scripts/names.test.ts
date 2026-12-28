import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))

const readJson = (file: string): Record<string, unknown> => JSON.parse(readFileSync(join(ROOT, file), "utf8"))

const pluginNames = (marketplace: Record<string, unknown>): readonly unknown[] =>
  Array.isArray(marketplace.plugins) ? marketplace.plugins.map((plugin) => plugin?.name) : []

describe("plugin and marketplace names", () => {
  test("SC8: both plugin manifests and both marketplaces name the plugin yok, and the marketplaces are named yok", () => {
    for (const manifest of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      assert.equal(readJson(manifest).name, "yok", manifest)
    }
    for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
      const marketplace = readJson(file)
      assert.equal(marketplace.name, "yok", file)
      assert.deepEqual(pluginNames(marketplace), ["yok"], file)
    }
    const checkScript = readFileSync(join(ROOT, "scripts/check-release-tag.sh"), "utf8")
    assert.match(checkScript, /select\(\.name == "yok"\) \| \.source\.ref/)
  })
})

describe("plugin hooks", () => {
  test("SC9: the plugin ships no hooks file and neither manifest names one", () => {
    assert.equal(existsSync(join(ROOT, "hooks/hooks.json")), false)
    for (const manifest of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      assert.equal("hooks" in readJson(manifest), false, manifest)
    }
  })
})

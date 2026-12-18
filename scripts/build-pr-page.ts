import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** Builds packages/server/src/generated/pr-page.js (or the path given): the run page's PR tab and @pierre/diffs in one browser file, which viewer.ts embeds. */

const SERVER_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "server", "src")
const OUT = process.argv[2] ?? join(SERVER_SRC, "generated", "pr-page.js")

// Imported by @pierre/diffs but never run by the PR tab, which uses shiki's JavaScript engine and
// registers its two themes; bundled, they would add megabytes to the one file.
const NEVER_USED =
  /^(shiki\/wasm|shiki\/engine\/oniguruma|@pierre\/theming\/themes|@pierre\/highlights\/themes\/loader)$|\/backends\/highlights\.js$/
const NEVER_USED_MODULE = `const unused = () => { throw new Error("left out of the yok bundle"); };
export default undefined;
export const themes = { getTheme: () => undefined };
export const HighlightsHighlighter = unused;
export const createOnigurumaEngine = unused;
`

const built = await Bun.build({
  entrypoints: [join(SERVER_SRC, "pr-page.ts")],
  target: "browser",
  format: "esm",
  minify: true,
  plugins: [
    {
      name: "pr-page-trim",
      setup(build) {
        build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
          path: join(SERVER_SRC, "pr-page-languages.ts"),
        }))
        build.onResolve({ filter: NEVER_USED }, () => ({ path: "never-used", namespace: "pr-page-trim" }))
        build.onLoad({ filter: /.*/, namespace: "pr-page-trim" }, () => ({
          contents: NEVER_USED_MODULE,
          loader: "js",
        }))
      },
    },
  ],
})
if (!built.success) {
  for (const log of built.logs) console.error(log)
  process.exit(1)
}
const [bundle, ...extra] = built.outputs
if (bundle === undefined || extra.length > 0) {
  throw new Error(`expected one bundle file, got ${built.outputs.length}`)
}
mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, await bundle.text())

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { BunPlugin } from "bun"

/** Builds the pages' browser files into packages/server/src/generated/ (or the folder given), which viewer.ts embeds: live.js, which keeps every page live with partysocket, and for the run page pr-page.js, the PR tab with @pierre/diffs, highlight-worker.js, which colours that tab's code in a worker, comment-card.js, the comment card every tab draws, diagrams.js, which draws mermaid diagrams, question-form.js, the form that answers the agent's question, host-markdown.js, which draws the Markdown files of that tab, and anchor.js, which finds a comment's words. The server runs anchor.ts too, so viewer.ts cannot embed that file as text: a compiled yok would then have no module of it. */

const SERVER_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "server", "src")
const OUT_DIR = process.argv[2] ?? join(SERVER_SRC, "generated")

// Imported by @pierre/diffs but never run by the PR tab, which uses shiki's JavaScript engine and
// registers its two themes; bundled, they would add megabytes to the one file.
const NEVER_USED =
  /^(shiki\/wasm|shiki\/engine\/oniguruma|@pierre\/theming\/themes|@pierre\/highlights\/themes\/loader)$|\/backends\/highlights\.js$|^\.\/highlights-\w+\.js$/
const NEVER_USED_MODULE = `const unused = () => { throw new Error("left out of the yok bundle"); };
export default undefined;
export const themes = { getTheme: () => undefined };
export const bundledLanguages = {};
export const HighlightsHighlighter = unused;
export const createOnigurumaEngine = unused;
`

const PR_PAGE_TRIM: BunPlugin = {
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
}

// The page sends the worker the grammars it needs, so the worker carries none.
const GRAMMARS_FROM_PAGE: BunPlugin = {
  name: "grammars-from-page",
  setup(build) {
    build.onResolve({ filter: /^shiki\/langs$/ }, () => ({
      path: "never-used",
      namespace: "pr-page-trim",
    }))
  },
}

// The page loads the card and the diagrams from /assets/; a bundle that uses them imports them from
// there instead of carrying a second copy.
const SHARED_FROM_ASSETS: BunPlugin = {
  name: "shared-from-assets",
  setup(build) {
    build.onResolve({ filter: /^\.\/(comment-card|diagrams)\.ts$/ }, ({ path }) => ({
      path: path.replace("./", "/assets/").replace(/ts$/, "js"),
      external: true,
    }))
    // loaded once a Markdown file is previewed
    build.onResolve({ filter: /^@yok\/core\/host-markdown$/ }, () => ({
      path: "/assets/host-markdown.js",
      external: true,
    }))
  },
}

const bundle = async (entry: string, plugins: BunPlugin[]): Promise<string> => {
  const built = await Bun.build({
    entrypoints: [join(SERVER_SRC, entry)],
    target: "browser",
    format: "esm",
    minify: true,
    plugins,
  })
  if (!built.success) {
    for (const log of built.logs) console.error(log)
    process.exit(1)
  }
  const [file, ...extra] = built.outputs
  if (file === undefined || extra.length > 0) {
    throw new Error(`expected one bundle file for ${entry}, got ${built.outputs.length}`)
  }
  return file.text()
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(join(OUT_DIR, "pr-page.js"), await bundle("pr-page.ts", [PR_PAGE_TRIM, SHARED_FROM_ASSETS]))
writeFileSync(join(OUT_DIR, "highlight-worker.js"), await bundle("highlight-worker.ts", [GRAMMARS_FROM_PAGE, PR_PAGE_TRIM]))
writeFileSync(join(OUT_DIR, "comment-card.js"), await bundle("comment-card.ts", [SHARED_FROM_ASSETS]))
writeFileSync(join(OUT_DIR, "diagrams.js"), await bundle("diagrams.ts", []))
writeFileSync(join(OUT_DIR, "question-form.js"), await bundle("question-form.ts", []))
writeFileSync(join(OUT_DIR, "anchor.js"), await bundle("anchor.ts", []))
writeFileSync(join(OUT_DIR, "host-markdown.js"), await bundle("../../core/src/host-markdown.ts", []))
writeFileSync(join(OUT_DIR, "live.js"), await bundle("live.ts", []))

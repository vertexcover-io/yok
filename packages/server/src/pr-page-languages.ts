// The grammars the PR tab highlights, keyed by the names @pierre/diffs gives a file's language.
// scripts/build-pr-page.ts puts this table in place of shiki's, which inlines every grammar it
// knows; pr-page.ts draws a file in any other language as plain text.
const yaml = () => import("@shikijs/langs/yaml");
const shellscript = () => import("@shikijs/langs/shellscript");

export const bundledLanguages = {
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  json: () => import("@shikijs/langs/json"),
  markdown: () => import("@shikijs/langs/markdown"),
  yaml,
  yml: yaml,
  zsh: shellscript,
  python: () => import("@shikijs/langs/python"),
  css: () => import("@shikijs/langs/css"),
  html: () => import("@shikijs/langs/html"),
  sql: () => import("@shikijs/langs/sql"),
  toml: () => import("@shikijs/langs/toml"),
  go: () => import("@shikijs/langs/go"),
  rust: () => import("@shikijs/langs/rust"),
};

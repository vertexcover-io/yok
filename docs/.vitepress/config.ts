import { defineConfig } from "vitepress";

const REPO = "https://github.com/vertexcover-io/yok";

export default defineConfig({
  title: "yok",
  description: "Engineering discipline for AI-assisted development",
  // GitHub Pages serves a project site under the repository's name.
  base: "/yok/",
  // Only docs/site is published; the ADRs, learnings and contributor guide beside it are not.
  srcDir: "site",
  cleanUrls: true,
  lastUpdated: true,
  appearance: "force-dark",
  sitemap: { hostname: "https://vertexcover-io.github.io/yok/" },
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/yok/logo.svg" }],
    ["meta", { name: "theme-color", content: "#131313" }],
  ],
  themeConfig: {
    logo: "/logo.svg",
    nav: [{ text: "Docs", link: "/getting-started" }],
    sidebar: [
      { text: "Start here", items: [{ text: "Getting started", link: "/getting-started" }] },
    ],
    outline: [2, 3],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: REPO }],
    editLink: { pattern: `${REPO}/edit/main/docs/site/:path`, text: "Edit this page on GitHub" },
    footer: { message: "Made by Vertexcover Labs" },
  },
});

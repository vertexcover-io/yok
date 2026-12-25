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
  sitemap: { hostname: "https://blog.vertexcover.io/yok/" },
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/yok/logo.svg" }],
    ["meta", { name: "theme-color", content: "#131313" }],
  ],
  themeConfig: {
    logo: "/logo.svg",
    nav: [{ text: "Docs", link: "/install" }],
    sidebar: [
      {
        text: "Get started",
        items: [
          { text: "Install", link: "/install" },
          { text: "Set up a project", link: "/set-up-a-project" },
          { text: "Is yok safe?", link: "/safety" },
          { text: "Run your first task", link: "/first-task" },
        ],
      },
      {
        text: "Work with runs",
        items: [
          { text: "Review a run", link: "/review-a-run" },
          { text: "Fix or change a task", link: "/fix-a-task" },
          { text: "Troubleshooting", link: "/troubleshooting" },
        ],
      },
      {
        text: "Customize",
        items: [
          { text: "Add learnings", link: "/add-learnings" },
          { text: "Add an extension", link: "/extend" },
          { text: "Create a workflow", link: "/create-a-workflow" },
          { text: "System prompt and MCP", link: "/agent-settings" },
        ],
      },
      {
        text: "How it works",
        items: [
          { text: "The big picture", link: "/how-yok-works" },
          { text: "Life of a run", link: "/life-of-a-run" },
          { text: "Architecture", link: "/architecture" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Config file", link: "/config-file" },
          { text: "Workflow file", link: "/workflow-file" },
          { text: "Commands", link: "/commands" },
          { text: "Skills", link: "/skills" },
        ],
      },
    ],
    outline: [2, 3],
    search: { provider: "local" },
    socialLinks: [{ icon: "github", link: REPO }],
    editLink: { pattern: `${REPO}/edit/main/docs/site/:path`, text: "Edit this page on GitHub" },
    footer: { message: "Made by Vertexcover Labs" },
  },
});

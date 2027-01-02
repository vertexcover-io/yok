import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const REPO = "https://github.com/vertexcover-io/yok";

export default withMermaid(
  defineConfig({
    title: "yok",
    description: "Engineering discipline for AI-assisted development",
    // Only docs/site is published; the ADRs, learnings and contributor guide beside it are not.
    srcDir: "site",
    cleanUrls: true,
    lastUpdated: true,
    appearance: "force-dark",
    sitemap: { hostname: "https://yok.vertexcover.io" },
    head: [
      ["link", { rel: "icon", type: "image/svg+xml", href: "/logo.svg" }],
      ["meta", { name: "theme-color", content: "#131313" }],
    ],
    themeConfig: {
      logo: "/logo.svg",
      nav: [{ text: "Docs", link: "/why-yok" }],
      sidebar: [
        {
          text: "Get started",
          items: [
            { text: "Why yok", link: "/why-yok" },
            { text: "How yok works", link: "/how-yok-works" },
            { text: "Install", link: "/install" },
            { text: "Set up a project", link: "/set-up-a-project" },
            { text: "Run your first task", link: "/first-task" },
          ],
        },
        {
          text: "Work with runs",
          items: [
            { text: "Chats", link: "/chats" },
            { text: "Start a run", link: "/start-a-run" },
            { text: "Follow your runs", link: "/follow-your-runs" },
            { text: "Comment and approve", link: "/comment-and-approve" },
            { text: "Verification", link: "/verification" },
            { text: "Ask for changes", link: "/ask-for-changes" },
            { text: "Get a run going again", link: "/get-a-run-going-again" },
            { text: "Unattended runs", link: "/unattended-runs" },
            { text: "Schedules", link: "/schedules" },
          ],
        },
        {
          text: "Run yok as a team",
          items: [
            { text: "yok for teams", link: "/teams" },
            { text: "Set up a server", link: "/shared-server" },
            { text: "Runs from Slack", link: "/runs-from-slack" },
          ],
        },
        {
          text: "Build workflows",
          items: [
            { text: "Create a workflow", link: "/create-a-workflow" },
            { text: "Any repeatable work", link: "/any-repeatable-work" },
            { text: "Workflow recipes", link: "/workflow-recipes" },
            { text: "Add your own stage", link: "/add-a-stage" },
            { text: "Extend a stage", link: "/extend" },
          ],
        },
        {
          text: "Customize",
          items: [
            { text: "Ways to customize", link: "/customize" },
            { text: "Project rules and learnings", link: "/project-rules" },
            { text: "System prompt and MCP", link: "/agent-settings" },
            { text: "Connect your own tools", link: "/subscribers" },
          ],
        },
        {
          text: "Integrations",
          items: [
            { text: "Coding agents", link: "/coding-agents" },
            { text: "Git providers", link: "/git-providers" },
            { text: "Issue trackers", link: "/issue-trackers" },
            { text: "Team chat", link: "/team-chat" },
            { text: "Design tools", link: "/design-tools" },
          ],
        },
        {
          text: "Inside a run",
          items: [
            { text: "Life of a run", link: "/life-of-a-run" },
            { text: "What counts as done", link: "/what-counts-as-done" },
            { text: "The run's record", link: "/run-record" },
            { text: "Models and memory", link: "/models-and-memory" },
            { text: "What a run can touch", link: "/what-a-run-can-touch" },
          ],
        },
        {
          text: "Reference",
          items: [
            { text: "Config file", link: "/config-file" },
            { text: "Workflow file", link: "/workflow-file" },
            { text: "Commands", link: "/commands" },
            { text: "Skills", link: "/skills" },
            { text: "Troubleshooting", link: "/troubleshooting" },
          ],
        },
        {
          text: "Contribute",
          items: [
            { text: "Set up a dev build", link: "/contribute/dev-setup" },
            { text: "Principles", link: "/contribute/principles" },
            { text: "Code map", link: "/contribute/code-map" },
            { text: "One task, through the code", link: "/contribute/one-task" },
            { text: "Internals", link: "/contribute/internals" },
            { text: "Change yok", link: "/contribute/change-yok" },
          ],
        },
      ],
      outline: [2, 3],
      search: { provider: "local" },
      socialLinks: [{ icon: "github", link: REPO }],
      editLink: { pattern: `${REPO}/edit/main/docs/site/:path`, text: "Edit this page on GitHub" },
      footer: { message: "Made by Vertexcover Labs" },
    },
  }),
);

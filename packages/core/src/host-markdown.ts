import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";

// Draws a git host's Markdown and a repository's own. The HTML keeps the tags their authors wrote, so only
// drawMarkdown (comment-card.ts), which cleans it, may put it on a page. The Code tab loads this file in
// the browser, as /assets/host-markdown.js, so it uses nothing of node's.

export const highlight = (code: string, lang: string): string =>
  hljs.getLanguage(lang)
    ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
    : "";

const { escapeHtml } = new MarkdownIt().utils;

// The run page draws the diagram from this source.
export const markDiagram = (source: string, attributes = ""): string =>
  `<pre class="mermaid"${attributes}>${escapeHtml(source)}</pre>\n`;

// A fence's first word names its language.
export const nameFence = (info: string): string | undefined => info.trim().split(/\s+/)[0];

// A list item starting with [ ] or [x] shows a checkbox, which the page lets a person click only
// while its file waits for approval.
const TASK_MARK = /^\[([ xX])\] /;
export const addTaskItems = (markdown: MarkdownIt): void => {
  markdown.core.ruler.push("task-items", (state) => {
    state.tokens.forEach((token, index) => {
      const inline = state.tokens[index + 2];
      const first = inline?.children?.[0];
      if (token.type !== "list_item_open" || inline?.type !== "inline" || first?.type !== "text") {
        return;
      }
      const mark = TASK_MARK.exec(first.content);
      if (mark === null) return;
      first.content = first.content.slice(mark[0].length);
      token.attrJoin("class", "task");
      const box = new state.Token("html_inline", "", 0);
      box.content = `<input type="checkbox" class="task-box" disabled${mark[1] === " " ? "" : " checked"}>`;
      inline.children = [box, ...(inline.children ?? [])];
    });
    return true;
  });
};

// A browser reads all that follows one of these tags as its content, so a comment that only names one
// would lose its other words. GitHub shows them as text too.
const SWALLOWING_TAG =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)\b)/gi;

const hostMarkdown: MarkdownIt = new MarkdownIt({ html: true, linkify: true, highlight });
hostMarkdown.linkify.set({ fuzzyLink: false });
addTaskItems(hostMarkdown);
const keepHtml: MarkdownIt["renderer"]["rules"][string] = (tokens, index) =>
  (tokens[index]?.content ?? "").replace(SWALLOWING_TAG, "&lt;");
hostMarkdown.renderer.rules.html_inline = keepHtml;
hostMarkdown.renderer.rules.html_block = keepHtml;
const defaultHostFence = hostMarkdown.renderer.rules.fence;
hostMarkdown.renderer.rules.fence = (tokens, index, options, env, self) => {
  const token = tokens[index];
  if (token === undefined || defaultHostFence === undefined) return "";
  if (nameFence(token.info) === "mermaid") return markDiagram(token.content);
  return defaultHostFence(tokens, index, options, env, self);
};

export const renderHostMarkdown = (source: string): string => hostMarkdown.render(source);

// The settings some files open with, which Markdown would read as a rule and a heading.
const FRONT_MATTER = /^---\r?\n(?=[\w-]+:)([\s\S]*?\n)---[ \t]*(?:\r?\n|$)/;

// A repository's own Markdown file. Its pictures keep the addresses they have in the file.
export const renderRepoMarkdown = (source: string): string => {
  const [top = "", settings = ""] = FRONT_MATTER.exec(source) ?? [];
  const code = settings && `<pre><code>${highlight(settings, "yaml")}</code></pre>\n`;
  return code + hostMarkdown.render(source.slice(top.length));
};

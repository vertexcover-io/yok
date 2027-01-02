import { describe, expect, test } from "bun:test";
import { renderHostMarkdown, renderRepoMarkdown } from "./host-markdown.ts";

describe("renderHostMarkdown", () => {
  test("a git host's comment keeps the HTML its author wrote for the page to clean, but a tag that would swallow the words after it is text, as on GitHub", () => {
    const html = renderHostMarkdown(
      "<details open><summary>More</summary>\n\nRead `a`\n\n</details>\n\nUse a <script> or </TextArea> tag, **then** a <b>word</b>",
    );
    expect(html).toContain("<details open><summary>More</summary>");
    expect(html).toContain("<code>a</code>");
    expect(html).toContain(
      "Use a &lt;script> or &lt;/TextArea> tag, <strong>then</strong> a <b>word</b>",
    );
  });

  test("a list item that starts with [ ] or [x] shows a checkbox, as on GitHub", () => {
    const html = renderHostMarkdown("- [x] Done\n- [ ] Open\n- [link] No box\n");
    expect(html).toContain(
      '<li class="task"><input type="checkbox" class="task-box" disabled checked>Done</li>',
    );
    expect(html).toContain('<input type="checkbox" class="task-box" disabled>Open</li>');
    expect(html).toContain("<li>[link] No box</li>");
  });

  test("a mermaid block in a git host's comment is marked as a diagram, as in any other comment", () => {
    const fence = "```mermaid\ngraph TD; A-->B\n```\n";
    expect(renderHostMarkdown(fence)).toBe('<pre class="mermaid">graph TD; A--&gt;B\n</pre>\n');
  });
});

describe("renderRepoMarkdown", () => {
  test("the settings at the top of a file show as code, and a rule later in it, or first with no settings under it, stays a rule", () => {
    const html = renderRepoMarkdown("---\nname: cards\n---\n\n# Cards\n\n---\n\nEnd\n");
    expect(html).toMatch(/^<pre><code.*name.*cards[\s\S]*<\/code><\/pre>\n<h1>Cards<\/h1>\n<hr>/);
    expect(renderRepoMarkdown("---\r\na: 1\r\n---\r\n# A\r\n")).toContain("<h1>A</h1>");
    expect(renderRepoMarkdown("---\n\nText\n\n---\n")).toBe("<hr>\n<p>Text</p>\n<hr>\n");
    expect(renderHostMarkdown("---\nname: cards\n---\n")).toContain("<h2>");
  });
});

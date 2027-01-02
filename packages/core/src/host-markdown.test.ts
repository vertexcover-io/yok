import { describe, expect, test } from "bun:test";
import { renderHostMarkdown, renderRepoMarkdown } from "./host-markdown.ts";

describe("renderHostMarkdown", () => {
  test("a git host's comment keeps the tags GitHub shows, each rebuilt with only its safe attributes, hides HTML comments and leaves every other tag as text", () => {
    const html = renderHostMarkdown(
      [
        "<!-- yok:pr-reply -->",
        "",
        '<picture><source srcset="https://x.example/dark.svg"><img alt="Medium" src="https://x.example/medium.svg" align="absmiddle" onerror="alert(1)"></picture> **Bold**',
        "",
        '<a href="https://app.example/t" onclick="x()"><img src="https://x.example/badge.svg" alt="Guided Review" width="300"></a>',
        "",
        "<details open><summary>Commands</summary>",
        "",
        "Re-review: `@bot review`",
        "",
        "</details>",
        "",
        '<sub>Reviewed by <a href="javascript:alert(1)">X</a></sub>',
        "",
        '<script>alert(1)</script> <iframe src="https://evil.example"></iframe> <img src=x onerror=alert(1)>',
      ].join("\n"),
    );
    expect(html).toContain(
      '<picture><img alt="Medium" src="https://x.example/medium.svg"></picture> <strong>Bold</strong>',
    );
    expect(html).toContain(
      '<a href="https://app.example/t"><img src="https://x.example/badge.svg" alt="Guided Review"></a>',
    );
    expect(html).toContain("<details open><summary>Commands</summary>");
    expect(html).toContain("<code>@bot review</code>");
    expect(html).toContain("<sub>Reviewed by <a>X</a></sub>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;iframe src=&quot;https://evil.example&quot;&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toMatch(/<[a-z][^>]*\son\w+=/i);
    expect(html).not.toMatch(/srcset|yok:pr-reply|<script|<iframe/);
  });

  test("a mermaid block in a git host's comment is marked as a diagram, as in any other comment, and a host's own <pre class> is not", () => {
    const fence = "```mermaid\ngraph TD; A-->B\n```\n";
    expect(renderHostMarkdown(fence)).toBe('<pre class="mermaid">graph TD; A--&gt;B\n</pre>\n');
    expect(renderHostMarkdown('<pre class="mermaid">graph TD</pre>')).toBe("<pre>graph TD</pre>");
    expect(renderHostMarkdown("```ts\nconst a = 1;\n```\n")).toContain(
      '<code class="language-ts">',
    );
  });

  test("a page of half a megabyte with tags and comments that never close is drawn at once, and the comment hides what follows it, as on GitHub", () => {
    const startedAt = performance.now();
    expect(renderHostMarkdown(`<div>\n${"<a ".repeat(170_000)}`)).toStartWith("<div>\n&lt;a ");
    expect(renderHostMarkdown(`<div>\n${"<!--".repeat(130_000)}`)).toBe("<div>\n");
    expect(performance.now() - startedAt).toBeLessThan(2000);
  });
});

describe("renderRepoMarkdown", () => {
  test("a picture written as HTML keeps an address inside the repository, and one on another scheme or host stays text, as in a comment", () => {
    const source = '<img src="./shot.png" width="300">';
    expect(renderRepoMarkdown(source)).toContain('<img src="./shot.png">');
    expect(renderRepoMarkdown('<p><img src="/docs/a.png"></p>')).toContain(
      '<img src="/docs/a.png">',
    );
    expect(renderHostMarkdown(source)).toContain("&lt;img");
    for (const src of [
      "javascript:alert(1)",
      " java\tscript:x",
      "data:image/png,x",
      "http://a.example/b.png",
      "//a.example/b.png",
    ]) {
      expect(renderRepoMarkdown(`<img src="${src}">`)).toContain("&lt;img");
    }
  });

  test("the settings at the top of a file show as code, and a rule later in it, or first with no settings under it, stays a rule", () => {
    const html = renderRepoMarkdown("---\nname: cards\n---\n\n# Cards\n\n---\n\nEnd\n");
    expect(html).toMatch(/^<pre><code.*name.*cards[\s\S]*<\/code><\/pre>\n<h1>Cards<\/h1>\n<hr>/);
    expect(renderRepoMarkdown("---\r\na: 1\r\n---\r\n# A\r\n")).toContain("<h1>A</h1>");
    expect(renderRepoMarkdown("---\n\nText\n\n---\n")).toBe("<hr>\n<p>Text</p>\n<hr>\n");
    expect(renderHostMarkdown("---\nname: cards\n---\n")).toContain("<h2>");
  });
});

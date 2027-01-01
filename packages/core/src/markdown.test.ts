import { describe, expect, test } from "bun:test";
import { renderHostMarkdown, renderMarkdown, renderRepoMarkdown } from "./markdown.ts";

describe("SC701 (regression): renderMarkdown", () => {
  test("SC1: each block carries the source lines it came from, and raw HTML is escaped", () => {
    const html = renderMarkdown(
      "# Title\n\nfirst\nsecond\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<script>x</script>\n",
    );
    expect(html).toContain('<h1 data-lines="1-1">');
    expect(html).toContain('<p data-lines="3-4">');
    expect(html).toContain('<table data-lines="6-8">');
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  test("SC2: a mermaid fence becomes a diagram block and other fences stay code", () => {
    const html = renderMarkdown("```mermaid\ngraph TD; A-->B\n```\n\n```ts\nconst a = 1;\n```\n");
    expect(html).toContain('class="mermaid"');
    expect(html).toContain("graph TD; A--&gt;B");
    expect(html).toContain('<code class="language-ts">');
    expect(html.match(/class="mermaid"/g)).toHaveLength(1);
  });

  test("a <br> in a table cell breaks the line, while <br> in code and any other HTML stay text", () => {
    const html = renderMarkdown("| Scenario |\n|---|\n| one<br>two<BR/>three `<br>` <b>x</b> |\n");
    expect(html).toContain(
      "<td>one<br>\ntwo<br>\nthree <code>&lt;br&gt;</code> &lt;b&gt;x&lt;/b&gt;</td>",
    );
  });

  test("a bare file name such as plan.md stays text, and only a URL with its scheme becomes a link", () => {
    const html = renderMarkdown("see plan.md, spec.md and CLAUDE.md, or www.example.com\n");
    expect(html).not.toContain("<a");
    expect(renderMarkdown("see https://example.com/a\n")).toContain(
      '<a href="https://example.com/a">https://example.com/a</a>',
    );
  });

  test("a ts fence comes back with its keywords marked for color, and an unknown language stays plain", () => {
    const html = renderMarkdown("```ts\nconst a = 1;\n```\n\n```nosuchlang\n<i>\n```\n");
    expect(html).toContain('<span class="hljs-keyword">const</span>');
    expect(html).toContain('<code class="language-nosuchlang">&lt;i&gt;\n</code>');
  });

  test("a diff fence colors the code on each line, keeps a comment spanning lines whole, and marks every @@ line as a hunk", () => {
    const html = renderMarkdown(
      [
        "```diff",
        "@@",
        ' import { z } from "zod";',
        "-const old = <b>;",
        "+/* first",
        "+   second */",
        "+export const next = 2;",
        "@@ -1,2 +1,3 @@",
        "```",
        "",
      ].join("\n"),
    );
    const lines = html.split("\n");
    expect(lines[0]).toContain('<span class="diff-line hljs-meta">@@</span>');
    expect(lines[1]).toContain('<span class="diff-line"> <span class="hljs-keyword">import</span>');
    expect(lines[2]).toContain(
      '<span class="diff-line hljs-deletion">-<span class="hljs-keyword">const</span>',
    );
    expect(lines[2]).toContain("&lt;b&gt;");
    expect(lines[3]).toBe(
      '<span class="diff-line hljs-addition">+<span class="hljs-comment">/* first</span></span>',
    );
    expect(lines[4]).toBe(
      '<span class="diff-line hljs-addition">+<span class="hljs-comment">   second */</span></span>',
    );
    expect(lines[5]).toContain(
      '<span class="diff-line hljs-addition">+<span class="hljs-keyword">export</span>',
    );
    expect(lines[6]).toContain('<span class="diff-line hljs-meta">@@ -1,2 +1,3 @@</span>');
  });

  test("a diff of zod schema code that a full guess would read as PHP is colored as TypeScript", () => {
    const html = renderMarkdown(
      [
        "```diff",
        "+export const AskedQuestionSchema = z.strictObject({",
        "+  question: NonEmptyStringSchema,",
        "+  options: z.array(z.string()),",
        "+});",
        "```",
        "",
      ].join("\n"),
    );
    expect(html).toContain(
      '+<span class="hljs-keyword">export</span> <span class="hljs-keyword">const</span>',
    );
    expect(html).not.toContain("hljs-variable");
  });

  test("a diff fence takes its language from the file named on the line before it, where a guess reads YAML", () => {
    const html = renderMarkdown(
      [
        "`packages/sdk/src/hooks.ts` — after `HookCall`",
        "",
        "```diff",
        "+const questionCall = {",
        "+  agent: AgentTypeSchema,",
        "+};",
        "```",
        "",
      ].join("\n"),
    );
    expect(html).toContain('<pre data-lines="3-7" data-file="packages/sdk/src/hooks.ts">');
    expect(html).toContain('+<span class="hljs-keyword">const</span> questionCall = {');
  });

  test("a diff's file is the path that starts the line before it, range and all, or else the first path in its step's title", () => {
    const html = renderMarkdown(
      [
        "1. **Post the moments, in `src/notifier.ts` and `src/other.ts`**",
        "",
        "   `src/hooks.ts:13-18`, `:43-62`",
        "",
        "   ```diff",
        "   +const a = 1;",
        "   ```",
        "",
        "   Questions follow v1's format (`skills/notify.ts:166`): the question in bold.",
        "",
        "   ```diff",
        "   +const b = 2;",
        "   ```",
        "",
      ].join("\n"),
    );
    expect([...html.matchAll(/data-file="([^"]+)"/g)].map(([, file]) => file)).toEqual([
      "src/hooks.ts",
      "src/notifier.ts",
    ]);
  });

  test("each diff hunk is placed in the file it changes: by its new lines once applied, by its old lines before, and not at all when it matches twice", () => {
    const file = [
      "import x;",
      "",
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "",
      "export {};",
    ];
    const repo = {
      read: (path: string) => (path === "src/a.ts" ? file.join("\n") : null),
      exists: (path: string) => path === "src/a.ts",
    };
    const step = (path: string, diff: readonly string[]) =>
      renderMarkdown([`\`${path}\``, "", "```diff", ...diff, "```", ""].join("\n"), repo);
    const hunks = (html: string) =>
      [...html.matchAll(/<span class="hunk"(?: data-from="(\d+)" data-to="(\d+)")?>/g)].map(
        ([, from, to]) => (from ? [Number(from), Number(to)] : null),
      );

    const applied = step("src/a.ts", [
      "@@",
      " const a = 1;",
      "-const b = 9;",
      "+const b = 2;",
      "@@",
      "+export {};",
    ]);
    expect(hunks(applied)).toEqual([
      [3, 4],
      [7, 7],
    ]);
    expect(applied).toContain('data-file="src/a.ts" data-total="7"');

    const pending = step("src/a.ts", [" const b = 2;", "-const c = 3;", "+const c = 4;"]);
    expect(hunks(pending)).toEqual([[4, 5]]);

    expect(hunks(step("src/a.ts", ["+"]))).toEqual([null]);
    const missing = step("src/gone.ts", ["+const z = 1;"]);
    expect(hunks(missing)).toEqual([null]);
    expect(missing).not.toContain("data-total");
  });

  test("inline code naming a repo file links to it, with the line after a colon, and other code stays plain", () => {
    const repo = { read: () => null, exists: (path: string) => path === "src/a.ts" };
    const html = renderMarkdown(
      "`src/a.ts`, `src/a.ts:12`, `src/a.ts:13-18`, `src/gone.ts` and `const a`\n",
      repo,
    );
    expect(html).toContain('<code data-path="src/a.ts">src/a.ts</code>');
    expect(html).toContain('<code data-path="src/a.ts" data-line="12">src/a.ts:12</code>');
    expect(html).toContain('<code data-path="src/a.ts" data-line="13">src/a.ts:13-18</code>');
    expect(html).toContain("<code>src/gone.ts</code>");
    expect(html).toContain("<code>const a</code>");
  });

  test("a list item that starts with [x] or [ ] becomes a checkbox in that state, and other items stay text", () => {
    const html = renderMarkdown(
      "- [x] **F1 Coupon**: changes the total\n- [ ] F2 Quantity\n- [X] F3 Upper\n- plain [x] item\n",
    );
    expect(html).toContain(
      '<li data-lines="1-1" class="task"><input type="checkbox" class="task-box" disabled checked><strong>F1 Coupon</strong>: changes the total</li>',
    );
    expect(html).toContain(
      '<li data-lines="2-2" class="task"><input type="checkbox" class="task-box" disabled>F2 Quantity</li>',
    );
    expect(html).toContain('class="task-box" disabled checked>F3 Upper</li>');
    expect(html).toContain('<li data-lines="4-4">plain [x] item</li>');
    expect(html).not.toContain("[ ]");
  });

  test("a checkbox item with more paragraphs below keeps them, with the box in its first one", () => {
    const html = renderMarkdown("- [x] **R1 Title**\n\n  Given a cart, Then 25.\n\n- [ ] R2\n");
    expect(html).toContain(
      '<li data-lines="1-4" class="task">\n<p data-lines="1-1"><input type="checkbox" class="task-box" disabled checked><strong>R1 Title</strong></p>\n<p data-lines="3-3">Given a cart, Then 25.</p>',
    );
  });
  test("a relative image loads from the image base, so two images in a table row sit side by side, and an absolute one is left as written", () => {
    const html = renderMarkdown(
      "| Design | Existing |\n|---|---|\n| ![frame](design/a.png) | ![now](design/reuse/b.png) |\n\n![web](https://example.com/c.png) ![root](/d.png)\n",
      undefined,
      "/runs/r1/raw/artifacts/",
    );
    expect(html).toContain('<td><img src="/runs/r1/raw/artifacts/design/a.png" alt="frame"></td>');
    expect(html).toContain(
      '<td><img src="/runs/r1/raw/artifacts/design/reuse/b.png" alt="now"></td>',
    );
    expect(html).toContain('<img src="https://example.com/c.png" alt="web">');
    expect(html).toContain('<img src="/d.png" alt="root">');
  });
});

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

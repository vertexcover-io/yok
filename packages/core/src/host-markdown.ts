import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";

// Draws a git host's Markdown and a repository's own. The Code tab loads this file in the browser, as
// /assets/host-markdown.js, so it uses nothing of node's.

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

// A git host's text keeps the raw HTML GitHub shows: these tags, each rebuilt with only the listed
// attributes, a link or picture only with an https address. Any other tag stays text, and an HTML
// comment is dropped, as GitHub hides it. A <source> goes too: its srcset would load a picture.
const HOST_TAGS: Readonly<Record<string, readonly string[]>> = Object.fromEntries([
  ["a", ["href"]],
  ["img", ["src", "alt"]],
  ["details", ["open"]],
  ...[
    "picture",
    "summary",
    "sub",
    "sup",
    "b",
    "i",
    "em",
    "strong",
    "kbd",
    "br",
    "p",
    "div",
    "span",
    "ul",
    "ol",
    "li",
    "code",
    "pre",
    "blockquote",
    "hr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "del",
    "s",
    "ins",
  ].map((tag) => [tag, []]),
]);
// An unclosed comment hides the rest, as in a browser. Each part stops where no later start has to read
// the same text again: a page of half a megabyte of unclosed tags would hold the server for 40 seconds.
const HOST_TAG = /<!--[\s\S]*?(?:-->|$)|<\/?([A-Za-z][A-Za-z0-9-]*)\b([^<>]*)>/g;
const ATTRIBUTE = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const isHttpsUrl = (value: string | undefined): boolean => /^https:\/\//i.test(value ?? "");

const ANY_REPOSITORY = "https://repository.invalid";
const isInRepository = (value: string | undefined): boolean =>
  value !== undefined && URL.parse(value, ANY_REPOSITORY)?.origin === ANY_REPOSITORY;

// repoFile: the text is a repository's own file, whose pictures may be files beside it
type HostText = Readonly<{ repoFile?: true }>;

const hostAttributes = (
  tag: string,
  rest: string,
  { repoFile }: HostText,
): readonly (readonly [string, string | undefined])[] =>
  [...rest.matchAll(ATTRIBUTE)].flatMap(([, name = "", double, single, bare]) => {
    const key = name.toLowerCase();
    const value = double ?? single ?? bare;
    if (!(HOST_TAGS[tag] ?? []).includes(key)) return [];
    const isOwnPicture = key === "src" && repoFile === true && isInRepository(value);
    if ((key === "href" || key === "src") && !isHttpsUrl(value) && !isOwnPicture) return [];
    return [[key, value] as const];
  });

const cleanHostTag = ([raw, name, rest = ""]: RegExpExecArray, text: HostText): string => {
  if (name === undefined) return "";
  const tag = name.toLowerCase();
  if (tag === "source") return "";
  if (HOST_TAGS[tag] === undefined) return escapeHtml(raw);
  if (raw.startsWith("</")) return `</${tag}>`;
  const attributes = hostAttributes(tag, rest, text);
  if (tag === "img" && !attributes.some(([key]) => key === "src")) {
    return escapeHtml(raw);
  }
  const written = attributes.map(([key, value]) =>
    value === undefined ? ` ${key}` : ` ${key}="${escapeHtml(value)}"`,
  );
  return `<${tag}${written.join("")}>`;
};

// Every tag is rebuilt or escaped, and the text between tags escaped, so nothing raw passes.
const cleanHostHtml = (html: string, text: HostText): string => {
  const matches = [...html.matchAll(HOST_TAG)];
  const ends = [0, ...matches.map((match) => (match.index ?? 0) + match[0].length)];
  return [
    ...matches.flatMap((match, at) => [
      escapeHtml(html.slice(ends[at], match.index)),
      cleanHostTag(match, text),
    ]),
    escapeHtml(html.slice(ends.at(-1))),
  ].join("");
};

const hostMarkdown: MarkdownIt = new MarkdownIt({ html: true, linkify: true, highlight });
hostMarkdown.linkify.set({ fuzzyLink: false });
hostMarkdown.renderer.rules.html_inline = (tokens, index, _, text) =>
  cleanHostHtml(tokens[index]?.content ?? "", text);
hostMarkdown.renderer.rules.html_block = (tokens, index, _, text) =>
  cleanHostHtml(tokens[index]?.content ?? "", text);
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
  const text: HostText = { repoFile: true };
  return code + hostMarkdown.render(source.slice(top.length), text);
};

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { basename, join } from "node:path";
import { renderMarkdown } from "@yok/core";
import { renderHostMarkdown, renderRepoMarkdown } from "@yok/core/host-markdown";
import { type Browser, chromium, type Page, type Route } from "playwright";
import {
  arrangePanel,
  authorOf,
  type CardThread,
  describeHead,
  fromHostComment,
  fromHostThread,
  fromYokComment,
  type PanelItem,
  type PanelSection,
  type ShownComment,
  type YokPlace,
} from "./comment-card.ts";
import type { ThreadsBody } from "./pull-request-routes.ts";
import { becomes, expectPage } from "./test-browser.ts";

const NOW = new Date("2026-11-30T12:00:00Z");
const hoursBefore = (hours: number): string =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const BASE = "/runs/RUN/pull-requests/alpha";
const readers = { you: "u1", people: { u2: "pat" } };

const place = (fields: Partial<YokPlace> = {}): YokPlace => ({
  runId: "RUN",
  place: "src/a.ts:20",
  goLabel: "Go to line",
  snippet: null,
  chip: null,
  readers,
  refusal: "the run is stopped",
  waiting: null,
  ...fields,
});

const c1: ShownComment = {
  id: "c1",
  artifactId: null,
  outdated: false,
  now: null,
  saved: null,
  file: "",
  audience: "agent",
  userId: "u1",
  kind: "comment",
  text: "Why?",
  status: "answered",
  createdAt: hoursBefore(2),
  thread: [
    { by: "user", userId: "u1", text: "Why?", at: hoursBefore(2), html: "<p>Why?</p>" },
    {
      by: "agent",
      text: "**Because.**",
      at: hoursBefore(1),
      html: "<p><strong>Because.</strong></p>",
    },
  ],
};

const c2: ShownComment = {
  ...c1,
  id: "c2",
  audience: "team",
  userId: "u2",
  status: "sent",
  thread: [
    { by: "user", userId: "u2", text: "Ship it?", at: hoursBefore(1), html: "<p>Ship it?</p>" },
  ],
};

const hostComment = (id: string): ThreadsBody["comments"][number] => ({
  id,
  author: "sam",
  trusted: true,
  byYok: false,
  body: `comment ${id}`,
  url: `https://github.com/o/alpha/pull/7#${id}`,
  createdAt: hoursBefore(3),
  html: `<p>comment ${id}</p>`,
});

const resolvedThread: ThreadsBody["threads"][number] = {
  id: "PRRT_1",
  path: "src/a.ts",
  line: 20,
  startLine: null,
  originalLine: 20,
  side: "new",
  onFile: false,
  originalCommit: "1".repeat(40),
  diffHunk: "",
  outdated: false,
  resolved: true,
  comments: [hostComment("55"), hostComment("56")],
};

const { url: _, ...reviewFields } = hostComment("PRR_1");
const review = { ...reviewFields, state: "CHANGES_REQUESTED" };

describe("turning comments into card threads", () => {
  test("SC9701: a yok comment and GitHub's threads, comments and reviews become one card shape", () => {
    const asked = fromYokComment(c1, place());
    const team = fromYokComment(c2, place());
    const ghThread = fromHostThread(resolvedThread, BASE, "src/a.ts:20", null);
    const ghReview = fromHostComment(review, BASE);

    // O1: one author rule, each message with its html
    expect(asked.messages.map((m) => [m.author, m.agent, m.html])).toEqual([
      ["You", false, "<p>Why?</p>"],
      ["Agent", true, "<p><strong>Because.</strong></p>"],
    ]);
    expect(authorOf({ by: "user", userId: undefined }, readers)).toBe("You");
    expect(authorOf({ by: "user", userId: "u2" }, readers)).toBe("pat");
    expect(authorOf({ by: "user", userId: "u9" }, readers)).toBe("A teammate");
    expect(team.messages.map((m) => m.author)).toEqual(["pat"]);

    // O2: yok replies post { text } to the yok route; a team reply carries no refusal
    expect(asked.reply).toEqual({
      url: "/runs/RUN/comments/c1/reply",
      field: "text",
      placeholder: "Ask a follow-up",
      refusal: "the run is stopped",
    });
    expect(team.reply).toEqual({
      url: "/runs/RUN/comments/c2/reply",
      field: "text",
      placeholder: "Write a reply",
      refusal: null,
    });

    // O3: status from the delivery state
    const statusFor = (c: ShownComment, waiting: string | null): CardThread["status"] =>
      fromYokComment(c, place({ waiting })).status;
    expect(statusFor({ ...c1, status: "sent" }, "agent busy").label).toBe("Waiting: agent busy");
    expect(statusFor(c1, null).label).toBe("Answered");
    expect(describeHead(ghThread).label).toBe("Resolved");

    // O4: GitHub's routes take { body }; only a review thread resolves
    expect(ghThread.reply).toMatchObject({ url: `${BASE}/comments/55/replies`, field: "body" });
    expect(ghThread.resolveUrl).toBe(`${BASE}/threads/PRRT_1/resolve`);
    expect(ghThread.resolved).toBe(true);
    expect(ghReview.chip).toBe("Changes requested");
    expect(ghReview.reply).toMatchObject({ url: `${BASE}/comments`, field: "body" });
    expect(ghReview.resolveUrl).toBeNull();
  });

  test.each([
    [
      "a file comment the agent has",
      { status: "delivered" },
      { place: "", isOnWords: true },
      "Sent",
    ],
    ["an answered file comment", { status: "answered" }, { place: "", isOnWords: true }, "Sent"],
    ["a file comment on its way", { status: "sent" }, {}, ""],
    ["a declined file comment", { status: "declined" }, {}, "Declined"],
    ["a change a person started", { status: "requested" }, {}, "Change requested"],
    [
      "a change nobody started",
      {
        status: "requested",
        saved: { request: "request c1 0", words: "Rename it", isAnswered: false },
      },
      {},
      "Not started",
    ],
    ["a question on the whole run the agent has", { status: "delivered" }, { place: "" }, ""],
    ["an answered question on the whole run", { status: "answered" }, { place: "" }, ""],
    ["an answered question on a line of code", { status: "answered" }, {}, ""],
    [
      "a resolved question",
      { status: "delivered", resolvedAt: hoursBefore(0.5) },
      {},
      "Resolved · Waiting for a reply",
    ],
  ] as const)("%s reads %j %j as %j at the end of its first line", (_label, given, at, words) => {
    const isOnWords = "isOnWords" in at;
    const thread = fromYokComment(
      { ...c1, ...given },
      place("isOnWords" in at ? { place: "" } : at),
    );
    expect(describeHead({ ...thread, isOnWords }).label).toBe(words);
  });

  test.each([
    ["sent", {}, {}, true],
    ["with the agent", { status: "delivered" }, {}, true],
    ["held back", { status: "sent" }, { waiting: "run has no name yet" }, false],
    [
      "never answered by an agent that takes nothing now",
      { status: "delivered" },
      { refusal: "this run has no session to ask" },
      false,
    ],
    ["answered", { status: "answered" }, {}, null],
    ["an approval", { status: "delivered", kind: "approve" }, {}, null],
    ["for the team", { status: "sent", audience: "team" }, {}, null],
  ] as const)(
    "a comment %s keeps a place for its reply only while one can come, and the dots move only then",
    (_label, given, at, isMoving) => {
      const comment = { ...c1, status: "sent" as const, ...given };
      const { awaited } = fromYokComment(comment, place({ refusal: null, ...at }));
      expect(awaited?.isMoving ?? null).toBe(isMoving);
    },
  );

  const REASON = "The comment is about a button, not the cache.";
  test.each([
    {
      name: "a delivered comment with a reason",
      status: "delivered",
      waiting: REASON,
      label: `Waiting: ${REASON}`,
      awaited: { label: `Waiting: ${REASON}`, isMoving: false },
    },
    {
      name: "a delivered comment with none",
      status: "delivered",
      waiting: null,
      label: "Waiting for a reply",
      awaited: { label: "Waiting for a reply", isMoving: true },
    },
    {
      name: "an answered comment with a reason left over",
      status: "answered",
      waiting: REASON,
      label: "Answered",
      awaited: null,
    },
  ] as const)("SC9733: $name reads $label", (c) => {
    const thread = fromYokComment(
      { ...c1, status: c.status },
      place({ refusal: null, waiting: c.waiting }),
    );
    expect(thread.status.label).toBe(c.label);
    expect(thread.awaited).toEqual(
      c.awaited === null ? null : { ...c.awaited, since: hoursBefore(1) },
    );
  });

  test("a question waits since its last words were written, and one no agent will answer does not wait", () => {
    const asked = { by: "user", text: "And now?", at: hoursBefore(0.25), html: "" } as const;
    const comment: ShownComment = {
      ...c1,
      status: "delivered",
      thread: [...c1.thread, asked],
    };
    const since = (refusal: string | null) =>
      fromYokComment(comment, place({ refusal })).awaited?.since;
    expect(since(null)).toBe(asked.at);
    expect(since("this run has no session to ask")).toBeNull();
  });

  test("a team comment says nothing there, and a resolved one or a resolved GitHub thread says Resolved", () => {
    const resolvedAt = hoursBefore(0.5);
    expect(describeHead(fromYokComment(c2, place())).label).toBe("");
    expect(describeHead(fromYokComment({ ...c2, resolvedAt }, place())).label).toBe("Resolved");
    const github = fromHostThread(resolvedThread, BASE, "src/a.ts:20", null);
    expect(describeHead(github).label).toBe("Resolved");
  });
});

describe("arranging the panel", () => {
  const item = (
    id: string,
    { isHere = true, ...thread }: Partial<CardThread> & Readonly<{ isHere?: boolean }> = {},
  ): PanelItem => ({
    thread: { ...fromYokComment(c1, place()), id, ...thread },
    isHere,
    on: "Code",
  });
  const items = [
    item("open"),
    item("done", { resolved: true }),
    item("gone", { outdated: true }),
    item("gone and done", { outdated: true, resolved: true }),
    item("other", { isHere: false }),
    item("other done", { isHere: false, resolved: true }),
  ];
  const arrange = (
    state: Partial<Parameters<typeof arrangePanel>[1]> = {},
    some: readonly PanelItem[] = items,
  ) =>
    arrangePanel(some, {
      isAll: false,
      folds: new Map(),
      focused: null,
      toggled: () => {},
      ...state,
    });
  const read = (sections: readonly PanelSection[]) =>
    sections.map(({ label, fold, threads }) => [
      label,
      fold === null ? "list" : fold.open ? "open" : "folded",
      threads.map(({ id }) => id),
    ]);

  test("the panel lists the comments on what is on screen, with Outdated and Resolved folded", () => {
    const sections = arrange();
    expect(read(sections)).toEqual([
      [null, "list", ["open"]],
      ["Outdated", "folded", ["gone"]],
      ["Resolved", "folded", ["done", "gone and done"]],
    ]);
  });

  test("every list stands in the order its threads were begun, wherever each is on, and a reply moves none", () => {
    const [first] = item("any").thread.messages;
    if (first === undefined) throw new Error("the thread has no message");
    const begun = (id: string, hours: number, fields: Parameters<typeof item>[1] = {}) =>
      item(id, { ...fields, messages: [{ ...first, at: hoursBefore(hours) }] });
    const replied = begun("oldest", 9);
    const github = fromHostThread(
      { ...resolvedThread, id: "github", resolved: false },
      BASE,
      "",
      null,
    );
    const mixed = [
      item("unsent", { messages: [{ ...first, at: null }] }),
      begun("newest", 1),
      { ...item("github"), thread: github },
      {
        ...replied,
        thread: { ...replied.thread, messages: [...replied.thread.messages, first] },
      },
      begun("done late", 2, { resolved: true }),
      begun("done early", 8, { resolved: true }),
      begun("gone late", 2, { outdated: true }),
      begun("gone early", 8, { outdated: true }),
      begun("away late", 2, { isHere: false }),
      begun("away early", 8, { isHere: false, resolved: true }),
    ];
    expect(read(arrange({ isAll: true }, mixed)).map(([, , ids]) => ids)).toEqual([
      ["oldest", "github", "newest", "unsent"],
      ["gone early", "gone late"],
      ["done early", "done late"],
      ["away early", "away late"],
    ]);
  });

  test("the comments made elsewhere stand under the others, by the tab they are on", () => {
    expect(read(arrange({ isAll: true }))).toEqual([
      [null, "list", ["open"]],
      ["Outdated", "folded", ["gone"]],
      ["Resolved", "folded", ["done", "gone and done"]],
      ["Code", "list", ["other", "other done"]],
    ]);
  });

  test("a fold stays as a person left it, and opens for the comment in focus", () => {
    const isOpen = (sections: readonly PanelSection[]) =>
      sections.find((section) => section.label === "Resolved")?.fold?.open;
    expect(isOpen(arrange())).toBe(false);
    expect(isOpen(arrange({ folds: new Map([["Resolved", true]]) }))).toBe(true);
    expect(isOpen(arrange({ focused: "done" }))).toBe(true);
  });
});

describe("a card drawn in a browser", () => {
  let chrome: Browser;
  beforeAll(async () => {
    chrome = await chromium.launch();
  }, 30_000);
  afterAll(() => chrome.close());

  type Drawn = Readonly<{
    atRest: string[];
    messages: number;
    replyBox: boolean;
    status: string;
    buttons: string[];
  }>;

  // drawCard needs a DOM, so the built card bundle draws the thread in a page of its own; POST
  // answers every post the card makes.
  const openCardPage = async (post: (route: Route) => Promise<void>): Promise<Page> => {
    const page = await chrome.newPage();
    await page.route("http://card.test/**", (route) => {
      if (route.request().method() === "POST") return post(route);
      const file = basename(route.request().url());
      return file.endsWith(".js")
        ? route.fulfill({
            contentType: "text/javascript",
            path: join(import.meta.dir, "generated", file),
          })
        : route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" });
    });
    await page.goto("http://card.test/");
    return page;
  };

  const drawOnPage = async (thread: CardThread): Promise<Drawn> => {
    const page = await openCardPage((route) => route.abort());
    const drawn = await page.evaluate(
      async ([shown, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        const card: HTMLElement = cards.drawCard(shown, {
          changed: () => {},
          go: () => {},
          copyLink: async () => true,
        });
        const listButtons = () =>
          [...card.querySelectorAll(".card-foot button")].map((b) => b.textContent ?? "");
        const atRest = listButtons();
        [...card.querySelectorAll<HTMLElement>(".card-foot button")]
          .find((button) => button.textContent === "Reply")
          ?.click();
        return {
          atRest,
          messages: card.querySelectorAll(".msg").length,
          replyBox: card.querySelector(".reply-box") !== null,
          status: card.querySelector(".card-head .status")?.textContent ?? "",
          buttons: listButtons(),
        };
      },
      [thread, "/comment-card.js"] as const,
    );
    await page.close();
    return drawn;
  };

  // What drawMarkdown puts on the page for HTML, and how long it takes. A picture at own/ is yok's to serve.
  const drawHtml = async (html: string): Promise<Readonly<{ shown: string; tookMs: number }>> => {
    const page = await openCardPage((route) => route.abort());
    const drawn = await page.evaluate(
      async ([text, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        const box = document.createElement("div");
        const startedAt = performance.now();
        box.append(
          cards.drawMarkdown(text, (at) => (at.startsWith("own/") ? `/served/${at}` : null)),
        );
        document.body.append(box);
        return { shown: box.innerHTML, tookMs: performance.now() - startedAt };
      },
      [html, "/comment-card.js"] as const,
    );
    await page.close();
    return drawn;
  };

  test.each([
    [
      "the tags GitHub shows stay, without what is not theirs",
      '<details open onclick="x()"><summary id="tabPr">More</summary><kbd>K</kbd> <sub>s</sub></details>',
      '<details open=""><summary>More</summary><kbd>K</kbd> <sub>s</sub></details>',
    ],
    ["a tag GitHub drops leaves its words", "<form>a <button>b</button></form>", "a b"],
    ["an HTML comment is hidden", "<div>a<!-- yok:pr-reply --></div>", "<div>a</div>"],
    [
      "a script and a frame show as text, and what follows them stays",
      "<div>The <script>alert(1)</script> and <iframe src='https://evil.example'> tags</div>",
      "<div>The &lt;script&gt;alert(1)&lt;/script&gt; and &lt;iframe src='https://evil.example'&gt; tags</div>",
    ],
    [
      "a link that is not https becomes its words",
      "<div><a href='javascript:alert(1)'>X</a> <a href='http://a.example'>Y</a></div>",
      "<div>X Y</div>",
    ],
    [
      "a picture becomes a link to it, whatever its words hold",
      '<div><img alt="a < b" src="https://x.example/b.png" onerror="alert(1)"></div>',
      '<div><a href="https://x.example/b.png" target="_blank" rel="noreferrer">a &lt; b</a></div>',
    ],
    [
      "a picture at no https address becomes its words, and its other sizes go",
      '<picture><source srcset="https://x.example/dark.svg"><img alt="Dark" src="data:image/png,x"></picture>',
      "<p><picture>Dark</picture></p>",
    ],
    [
      "a class or a style of yok's own page goes",
      '<div class="btn primary" style="position:fixed;inset:0" data-key="x">Merge</div>',
      "<div>Merge</div>",
    ],
  ])("the HTML in a git host's comment is cleaned: %s", async (_what, source, wanted) => {
    expect((await drawHtml(renderHostMarkdown(source))).shown.trim()).toBe(wanted);
  });

  test("what yok's own renderers write is drawn whole: colours, a table's alignment, a list's first number, a checkbox, a line break and a diff", async () => {
    const code = await drawHtml(renderHostMarkdown("```ts\nclass A {}\n```\n"));
    expect(code.shown).toContain(
      '<code class="language-ts"><span class="hljs-keyword">class</span>',
    );
    expect(code.shown).toContain('<span class="hljs-title class_">A</span>');
    const table = await drawHtml(renderHostMarkdown("| a |\n|--:|\n| 1 |\n\n3. c\n"));
    expect(table.shown).toMatch(/<td style="text-align: ?right;?">1<\/td>/);
    expect(table.shown).toContain('<ol start="3">');
    const task = await drawHtml(renderMarkdown("- [x] a<br>b\n\n```diff\n+ c\n```\n"));
    expect(task.shown).toMatch(/<li class="task"><input [^>]*class="task-box"[^>]*>a<br>\nb/);
    expect(task.shown).toContain('<span class="diff-line hljs-addition">');
  });

  test("a checkbox in a comment is one nobody can press, and any other field goes", async () => {
    const fields =
      '<input type="password" name="p" value="x"><input><input type="checkbox" checked>';
    const { shown } = await drawHtml(fields);
    expect(shown).toBe('<input type="checkbox" checked="" disabled="">');
  });

  test("a picture in a repository's own file shows from the address yok serves it at", async () => {
    const source = '<p><img src="own/a.png" width="300"></p>';
    expect((await drawHtml(renderRepoMarkdown(source))).shown).toBe(
      '<p><img src="/served/own/a.png"></p>',
    );
  });

  test.each([
    ["tags that never close", "<a "],
    ["comments that never close", "<!--"],
    ["a tag name that never ends", "a-"],
    ["attributes", "a=b "],
  ])(
    "half a megabyte of %s is rendered and drawn at once",
    async (_what, part) => {
      const startedAt = performance.now();
      const html = renderHostMarkdown(`<div>\n<a${part.repeat(500_000 / part.length)}`);
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect((await drawHtml(html)).tookMs).toBeLessThan(2000);
    },
    30_000,
  );

  test("SC9716: a yok thread with a resolved time becomes a resolved card with Unresolve, and one without offers Resolve, with Reply giving way to the reply box", async () => {
    const resolved = fromYokComment({ ...c1, resolvedAt: hoursBefore(0.5) }, place());
    const open = fromYokComment(c2, place());

    expect([resolved.resolved, resolved.resolveUrl]).toEqual([
      true,
      "/runs/RUN/comments/c1/resolve",
    ]);
    expect([open.resolved, open.resolveUrl]).toEqual([false, "/runs/RUN/comments/c2/resolve"]);
    expect(await drawOnPage(resolved)).toEqual({
      atRest: [],
      messages: 1,
      replyBox: false,
      status: "Resolved · Answered",
      buttons: [],
    });
    const bare = { ...resolved, messages: resolved.messages.slice(0, 1) };
    expect((await drawOnPage(bare)).atRest).toEqual(["Unresolve"]);
    const drawn = await drawOnPage(open);
    expect([drawn.atRest, drawn.buttons]).toEqual([["Reply", "Resolve"], ["Resolve"]]);
  });

  test("a second click on Send while a reply posts sends nothing more, a redraw meanwhile keeps the box shut, and a refused post's words show on the redrawn card", async () => {
    let posts = 0;
    const page = await openCardPage(async (route) => {
      posts += 1;
      await Bun.sleep(300);
      await route.fulfill({ status: 502, body: "GitHub said no" });
    });
    const seen = await page.evaluate(
      async ([shown, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        const draw = (): void =>
          document.body.replaceChildren(
            cards.drawCard(shown, { changed: draw, go: () => {}, copyLink: async () => true }),
          );
        const box = () => ({
          input: document.querySelector<HTMLInputElement>(".reply-box input"),
          send: document.querySelector<HTMLButtonElement>(".reply-box button"),
        });
        draw();
        document.querySelector<HTMLElement>(".card-foot button")?.click();
        const first = box();
        if (first.input) first.input.value = "Once";
        first.input?.dispatchEvent(new Event("input"));
        first.send?.click();
        first.send?.click();
        draw();
        const during = [box().input?.disabled, box().send?.disabled];
        await new Promise((done) => setTimeout(done, 800));
        return {
          during,
          after: [box().input?.disabled, box().send?.disabled],
          value: box().input?.value,
          error: document.querySelector(".reply-box .send-error")?.textContent,
        };
      },
      [fromYokComment(c2, place()), "/comment-card.js"] as const,
    );
    await page.close();
    expect({ posts, ...seen }).toEqual({
      posts: 1,
      during: [true, true],
      after: [false, false],
      value: "Once",
      error: "GitHub said no",
    });
  });

  const answer = c1.thread.slice(1);
  const agentThread = (id: string, replies: number, fields: Partial<ShownComment> = {}) =>
    fromYokComment(
      {
        ...c1,
        id,
        thread: [...c1.thread.slice(0, 1), ...Array.from({ length: replies }, () => answer).flat()],
        ...fields,
      },
      place({ refusal: null }),
    );
  const githubThread = (id: string): CardThread =>
    fromHostThread({ ...resolvedThread, id, resolved: false }, BASE, "src/a.ts:20", null);
  type Panel = Readonly<{
    agent?: readonly CardThread[];
    team?: readonly CardThread[];
    // comments made on what is not on screen
    elsewhere?: readonly CardThread[];
  }>;

  // Draws the whole panel, as the run's stream does each time something changed.
  const drawPanel = (
    page: Page,
    { agent = [], team = [], elsewhere = [] }: Panel,
    tab: "agent" | "team",
  ) =>
    page.evaluate(
      async ([lists, shownTab, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        const list = (threads: readonly CardThread[]) => [{ label: null, threads, fold: null }];
        cards.drawPanel(document.body, {
          tab: shownTab,
          hasTabs: true,
          sections: { agent: list(lists.agent), team: list(lists.team) },
          known: [...lists.agent, ...lists.team, ...lists.elsewhere],
          draw: () => null,
          after: { agent: [], team: [] },
          focused: null,
          pick: () => {},
          actions: {
            changed: () => {},
            go: ({ id }) => {
              document.title += `[${id}]`;
            },
            copyLink: async ({ id }) => {
              document.title += `(${id})`;
              return id !== "refused";
            },
          },
        });
      },
      [{ agent, team, elsewhere }, tab, "/comment-card.js"] as const,
    );
  const openCard = (page: Page, id: string) =>
    page.evaluate(
      async ([cid, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        cards.openCard(cid);
      },
      [id, "/comment-card.js"] as const,
    );
  const cardOn = (page: Page, id: string) => {
    const card = page.locator(`.card[data-cid="${id}"]`);
    const arrow = card.locator(".card-fold");
    return {
      card,
      line: card.locator(".fold-line"),
      arrow,
      replies: card.locator(".replies .msg:not(.awaited)"),
      buttons: card.locator(".card-foot button"),
      reply: card.getByRole("button", { name: "Reply", exact: true }),
      box: card.getByRole("textbox"),
      isOpen: async () => (await arrow.getAttribute("aria-expanded")) === "true",
    };
  };
  const onPage = async (run: (page: Page) => Promise<void>, posts: string[] = []) => {
    const page = await openCardPage(async (route) => {
      posts.push(route.request().postData() ?? "");
      await route.fulfill({ status: 200, body: "{}" });
    });
    try {
      await run(page);
    } finally {
      await page.close();
    }
  };

  test.each([
    ["agent", agentThread("t", 4), "4", "Agent"],
    ["team", githubThread("t"), "1", "sam"],
  ] as const)(
    "on the %s tab a thread shows its first message and how many replies it has, its line opens it and goes, and its arrow opens and closes it by mouse and by keyboard",
    (tab, thread, count, last) =>
      onPage(async (page) => {
        await drawPanel(page, { [tab]: [thread] }, tab);
        const { card, line, arrow, replies, buttons, isOpen } = cardOn(page, "t");
        await expectPage(card.locator(".msg")).toHaveCount(1);
        await becomes(async () => [await isOpen(), await buttons.count()], [false, 0]);
        await expectPage(line).toContainText(count);
        await expectPage(line.locator(".who")).toHaveText(last);

        await line.click();
        await becomes(async () => [await isOpen(), await replies.count()], [true, Number(count)]);
        await expectPage(buttons).not.toHaveCount(0);
        await expectPage(line).toBeHidden();
        await arrow.click();
        await becomes(async () => [await isOpen(), await replies.count()], [false, 0]);
        await expectPage(line).toBeVisible();

        // the line goes as it opens the thread, so the keyboard moves on to the arrow
        await line.focus();
        await page.keyboard.press("Enter");
        await expectPage(arrow).toBeFocused();
        expect(await isOpen()).toBe(true);
        await page.keyboard.press("Space");
        expect(await isOpen()).toBe(false);
        await page.keyboard.press("Enter");
        expect(await isOpen()).toBe(true);
      }),
  );

  test("a press on a thread's header, its words, its answer or the space around them neither opens nor closes it, nor goes to its place", () =>
    onPage(async (page) => {
      await drawPanel(page, { agent: [agentThread("t", 2)] }, "agent");
      const { card, arrow, isOpen } = cardOn(page, "t");
      const pressAll = async (selectors: readonly string[]): Promise<void> => {
        for (const selector of selectors) await card.locator(selector).first().click();
        await card.dispatchEvent("click");
      };
      const outside = [".card-names", ".byline", ".md"];
      await pressAll(outside);
      expect(await isOpen()).toBe(false);
      await arrow.click();
      await pressAll([...outside, ".replies", ".replies .md", ".replies .byline"]);
      expect(await isOpen()).toBe(true);
      expect(await page.title()).toBe("");
    }));

  test("Copy link stands on every card but an unsent one, shows a check for a moment, through a redraw too, and none when the link was not copied, and neither opens the thread nor goes to its place", () =>
    onPage(async (page) => {
      const draft: CardThread = {
        ...agentThread("draft", 0),
        status: { key: "draft", label: "Not sent" },
      };
      const ids = ["t", "bare", "refused"];
      const agent = [agentThread("t", 1), agentThread("bare", 0), agentThread("refused", 1), draft];
      const copyOn = (id: string) =>
        cardOn(page, id).card.getByRole("button", { name: "Copy link" });
      const readDone = () =>
        Promise.all(
          ids.map((id) => copyOn(id).evaluate((button) => button.classList.contains("done"))),
        );
      await drawPanel(page, { agent }, "agent");
      await expectPage(copyOn("draft")).toHaveCount(0);
      for (const id of ids) await copyOn(id).click();
      await becomes(readDone, [true, true, false]);
      await drawPanel(page, { agent }, "agent");
      expect(await readDone()).toEqual([true, true, false]);
      expect(await cardOn(page, "t").isOpen()).toBe(false);
      expect(await page.title()).toBe("(t)(bare)(refused)");
      await becomes(readDone, [false, false, false]);
    }));

  test("a waiting thread is open and stays open once its answer comes, also while the other tab was on screen", () =>
    onPage(async (page) => {
      const waiting = agentThread("t", 0, { status: "delivered" });
      const more = agentThread("more", 2, { status: "sent" });
      await drawPanel(page, { agent: [waiting, more] }, "agent");
      const first = cardOn(page, "t");
      await expectPage(first.line).toHaveCount(0);
      await expectPage(first.card.locator(".awaited")).toHaveCount(1);
      await expectPage(first.buttons).not.toHaveCount(0);
      const second = cardOn(page, "more");
      await becomes(async () => [await second.isOpen(), await second.replies.count()], [true, 2]);
      // nothing of it can fold yet, so this press must not hide the answer
      await first.card.locator(".card-head").click();
      await expectPage(first.arrow).toHaveCount(0);

      const unseen = agentThread("unseen", 0, { status: "sent" });
      await drawPanel(page, { agent: [waiting, more, unseen] }, "team");
      await drawPanel(
        page,
        { agent: [agentThread("t", 1), agentThread("more", 3), agentThread("unseen", 1)] },
        "agent",
      );
      await becomes(async () => [await first.isOpen(), await first.replies.count()], [true, 1]);
      await becomes(async () => [await second.isOpen(), await second.replies.count()], [true, 3]);
      expect(await cardOn(page, "unseen").isOpen()).toBe(true);
    }));

  test("each tab counts every comment nobody resolved, those made elsewhere too", () =>
    onPage(async (page) => {
      const elsewhere = [githubThread("away"), { ...agentThread("done", 1), resolved: true }];
      await drawPanel(page, { agent: [agentThread("t", 1)], elsewhere }, "agent");
      await expectPage(page.locator("[data-tab] .count")).toHaveText(["1", "1"]);
    }));

  test("a thread a person closed while it waited stays closed when the answer comes, and opens for the next wait", () =>
    onPage(async (page) => {
      const waiting = agentThread("t", 1, { status: "sent" });
      const { arrow, isOpen } = cardOn(page, "t");
      await drawPanel(page, { agent: [waiting] }, "agent");
      await arrow.click();
      await drawPanel(page, { agent: [waiting] }, "agent");
      expect(await isOpen()).toBe(false);
      await drawPanel(page, { agent: [agentThread("t", 2)] }, "agent");
      expect(await isOpen()).toBe(false);
      await drawPanel(page, { agent: [agentThread("t", 3, { status: "sent" })] }, "agent");
      expect(await isOpen()).toBe(true);
    }));

  test("a redraw keeps an open thread, the typed words and the keyboard's place, and typed words hold the thread open", () =>
    onPage(async (page) => {
      const { card, line, arrow, reply, box, isOpen } = cardOn(page, "t");
      const redraw = (replies: number) =>
        drawPanel(page, { agent: [agentThread("t", replies), agentThread("other", 1)] }, "agent");
      const holdsFocus = (selector: string) =>
        card.locator(selector).evaluate((node) => node === document.activeElement);
      await redraw(1);
      await line.focus();
      await page.keyboard.press("Enter");
      await redraw(2);
      expect([await isOpen(), await holdsFocus(".card-fold")]).toEqual([true, true]);
      expect(await cardOn(page, "other").isOpen()).toBe(false);

      await reply.focus();
      await redraw(3);
      expect(await reply.evaluate((node) => node === document.activeElement)).toBe(true);
      await page.keyboard.press("Enter");
      const boxHasFocus = () =>
        page.waitForFunction(() => document.activeElement?.matches(".reply-box input"));
      await boxHasFocus();
      await page.keyboard.type("half");
      await redraw(4);
      await boxHasFocus();
      await page.keyboard.type(" typed");
      await expectPage(box).toHaveValue("half typed");

      await arrow.click();
      await becomes(async () => [await isOpen(), await box.inputValue()], [true, "half typed"]);
    }));

  test("an open thread drawn while the panel is hidden does not take its question for one that scrolled away", () =>
    onPage(async (page) => {
      await openCard(page, "t");
      const hide = (isHidden: boolean) =>
        page.evaluate((hidden) => {
          document.body.hidden = hidden;
        }, isHidden);
      await hide(true);
      await drawPanel(page, { agent: [agentThread("t", 1)] }, "agent");
      await hide(false);
      const { card, isOpen } = cardOn(page, "t");
      expect(await isOpen()).toBe(true);
      await expectPage(card).not.toHaveClass(/stuck/);
    }));

  test("closing a thread puts its empty reply box away", () =>
    onPage(async (page) => {
      const { line, arrow, reply, box, isOpen } = cardOn(page, "t");
      await drawPanel(page, { agent: [agentThread("t", 1)] }, "agent");
      await line.click();
      await reply.click();
      await arrow.click();
      await becomes(async () => [await isOpen(), await box.count()], [false, 0]);
      await line.click();
      await becomes(async () => [await isOpen(), await box.count()], [true, 0]);
    }));

  test("the first reply to a comment leaves its thread open for the person who sent it", async () => {
    const posts: string[] = [];
    await onPage(async (page) => {
      const { reply, box, replies, isOpen } = cardOn(page, "c2");
      const team = fromYokComment(c2, place());
      await drawPanel(page, { team: [team] }, "team");
      await reply.click();
      await box.fill("Yes");
      await box.press("Enter");
      await page.waitForFunction(
        () => document.querySelector<HTMLInputElement>(".reply-box input")?.value === "",
      );
      const replied = { ...team, messages: [...team.messages, ...team.messages] };
      await drawPanel(page, { team: [replied] }, "team");
      await becomes(async () => [await isOpen(), await replies.count()], [true, 1]);
    }, posts);
    expect(posts).toEqual(['{"text":"Yes"}']);
  });

  test("a comment reached by its mark opens, and a press on a card with nothing to fold goes to its place, but not one on a link in it or one that ends a selection of its words", () =>
    onPage(async (page) => {
      const html = '<p>See <a href="https://card.test/">that</a></p>';
      const linked = {
        by: "user",
        userId: "u1",
        text: "See that",
        at: hoursBefore(2),
        html,
      } as const;
      const threads = [agentThread("t", 1), agentThread("bare", 0, { thread: [linked] })];
      await openCard(page, "t");
      await drawPanel(page, { agent: threads }, "agent");
      expect(await cardOn(page, "t").isOpen()).toBe(true);
      const { card, line, arrow, buttons } = cardOn(page, "bare");
      await becomes(async () => [await line.count(), await card.locator(".msg").count()], [0, 1]);
      await expectPage(arrow).toHaveCount(0);
      await expectPage(buttons).not.toHaveCount(0);
      const link = card.getByRole("link");
      await link.evaluate((node) => node.addEventListener("click", (e) => e.preventDefault()));
      await link.click();
      await card.locator(".md").evaluate((words) => getSelection()?.selectAllChildren(words));
      await card.dispatchEvent("click");
      expect(await page.title()).toBe("");
      await card.locator(".card-head").click();
      await cardOn(page, "t").card.locator(".card-head").click();
      expect(await page.title()).toBe("[bare]");
    }));

  test("a resolved thread is closed until its line opens it, with every reply and no way to write one, and Resolve closes an open thread, which words not sent then hold open no more", () =>
    onPage(async (page) => {
      const { line, arrow, reply, box, replies, buttons, isOpen } = cardOn(page, "t");
      await drawPanel(page, { agent: [agentThread("t", 2)] }, "agent");
      await line.click();
      await reply.click();
      await box.fill("Not sent");
      await buttons.filter({ hasText: "Resolve" }).click();
      await expectPage(buttons.filter({ hasText: "Resolving…" })).toHaveCount(0);
      const resolved = agentThread("t", 2, { resolvedAt: hoursBefore(0.5) });
      await drawPanel(page, { agent: [resolved] }, "agent");
      expect(await isOpen()).toBe(false);

      await line.click();
      await expectPage(replies).toHaveCount(2);
      await expectPage(buttons).toHaveText(["Unresolve"]);
      await expectPage(box).toHaveCount(0);
      await arrow.click();
      expect(await isOpen()).toBe(false);
    }));

  test("a GitHub thread and a resolved one open large with every reply, share the words typed on the card, and close once the comment is gone", () =>
    onPage(async (page) => {
      const [first] = githubThread("t").messages;
      if (first === undefined) throw new Error("the thread has no message");
      const github = { ...githubThread("t"), messages: [first, first, first] };
      const done = { ...agentThread("done", 2), resolved: true };
      const threads = [github, done];
      const whole = page.locator("dialog");
      await drawPanel(page, { team: threads }, "team");

      await cardOn(page, "done").card.locator(".card-open").click();
      await expectPage(whole.locator(".msg")).toHaveCount(3);
      await expectPage(whole.getByRole("textbox")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await whole.waitFor({ state: "detached" });

      const { card, line, reply, box } = cardOn(page, "t");
      await line.click();
      await reply.click();
      await box.fill("From the card");
      await card.locator(".card-open").click();
      await expectPage(whole.locator(".msg")).toHaveCount(3);
      const large = whole.getByRole("textbox");
      await expectPage(large).toHaveValue("From the card");
      await large.fill("From the dialog");
      await expectPage(box).toHaveValue("From the dialog");
      await drawPanel(page, { team: [done] }, "team");
      await whole.waitFor({ state: "detached" });
    }));
});

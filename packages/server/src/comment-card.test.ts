import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Browser, chromium, type Page, type Route } from "playwright";
import {
  arrangePanel,
  authorOf,
  type CardThread,
  countOpen,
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
      { place: "", quote: "one file" },
      "Sent",
    ],
    ["an answered file comment", { status: "answered" }, { place: "", quote: "one file" }, "Sent"],
    ["a file comment on its way", { status: "sent" }, {}, ""],
    ["a declined file comment", { status: "declined" }, {}, "Declined"],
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
    const quote = "quote" in at ? at.quote : null;
    const thread = fromYokComment({ ...c1, ...given }, place("quote" in at ? { place: "" } : at));
    expect(describeHead({ ...thread, quote }).label).toBe(words);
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
    group: string | null,
    fields: Partial<CardThread> & Readonly<{ isHere?: boolean }> = {},
  ): PanelItem => {
    const { isHere = false, ...thread } = fields;
    return { thread: { ...fromYokComment(c1, place()), id, ...thread }, group, isHere };
  };
  const items = [
    item("open", "Plan", { isHere: true }),
    item("done", "Plan", { isHere: true, resolved: true }),
    item("gone", "Plan", { outdated: true }),
    item("gone and done", "Plan", { outdated: true, resolved: true }),
    item("run", null),
    item("spec", "Design"),
    item("line", "Pull request #7"),
  ];
  const arrange = (
    some: readonly PanelItem[],
    state: Partial<Parameters<typeof arrangePanel>[1]>,
  ) =>
    arrangePanel(some, {
      place: "file",
      folds: new Map(),
      focused: null,
      toggled: () => {},
      ...state,
    });
  const read = (sections: readonly PanelSection[]) =>
    sections.map(({ label, isShort, fold, threads }) => [
      label,
      isShort ? "rows" : "cards",
      fold === null ? "list" : fold.open ? "open" : "folded",
      threads.map(({ id }) => id),
    ]);

  test("with a file open its comments come first, then the run's, and the rest folds under Elsewhere, Outdated and Resolved; the tab counts all but the resolved", () => {
    const sections = arrange(items, {});
    expect(read(sections)).toEqual([
      [null, "cards", "list", ["open"]],
      [null, "cards", "list", ["run"]],
      ["Elsewhere", "rows", "folded", ["spec", "line"]],
      ["Outdated", "cards", "folded", ["gone"]],
      ["Resolved", "cards", "folded", ["done", "gone and done"]],
    ]);
    expect(countOpen(sections)).toBe(5);
  });

  test("on a tab with nothing to comment on, every open comment stands as a row under its place", () => {
    const elsewhere = items.map((one) => ({ ...one, isHere: false }));
    expect(read(arrange(elsewhere, { place: null })).slice(0, 4)).toEqual([
      [null, "cards", "list", ["run"]],
      ["Plan", "rows", "list", ["open"]],
      ["Design", "rows", "list", ["spec"]],
      ["Pull request #7", "rows", "list", ["line"]],
    ]);
  });

  test("Elsewhere stands open while nothing is on the open file, unless a person closed it, and a fold opens for the comment in focus", () => {
    const isOpen = (sections: readonly PanelSection[], label: string) =>
      sections.find((section) => section.label === label)?.fold?.open;
    const other = [item("spec", "Design"), item("done", "Design", { resolved: true })];
    expect(isOpen(arrange(other, {}), "Elsewhere")).toBe(true);
    expect(isOpen(arrange(other, { folds: new Map([["Elsewhere", false]]) }), "Elsewhere")).toBe(
      false,
    );
    expect(isOpen(arrange(other, {}), "Resolved")).toBe(false);
    expect(isOpen(arrange(other, { focused: "done" }), "Resolved")).toBe(true);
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
    const bundle = await Bun.file(join(import.meta.dir, "generated", "comment-card.js")).text();
    await page.route("http://card.test/**", (route) => {
      if (route.request().method() === "POST") return post(route);
      return route.request().url().endsWith(".js")
        ? route.fulfill({ contentType: "text/javascript", body: bundle })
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

  test("SC9716: a yok thread with a resolved time becomes a resolved card with Unresolve, and one without offers Resolve, with Reply giving way to the reply box", async () => {
    const resolved = fromYokComment({ ...c1, resolvedAt: hoursBefore(0.5) }, place());
    const open = fromYokComment(c2, place());

    expect([resolved.resolved, resolved.resolveUrl]).toEqual([
      true,
      "/runs/RUN/comments/c1/resolve",
    ]);
    expect([open.resolved, open.resolveUrl]).toEqual([false, "/runs/RUN/comments/c2/resolve"]);
    expect(await drawOnPage(resolved)).toEqual({
      atRest: ["Unresolve", "Go to line"],
      messages: 1,
      replyBox: false,
      status: "Resolved · Answered",
      buttons: ["Unresolve", "Go to line"],
    });
    const drawn = await drawOnPage(open);
    expect([drawn.atRest, drawn.buttons]).toEqual([
      ["Reply", "Resolve", "Go to line"],
      ["Resolve", "Go to line"],
    ]);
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
          document.body.replaceChildren(cards.drawCard(shown, { changed: draw, go: () => {} }));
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
  type Panel = Readonly<{ agent?: readonly CardThread[]; team?: readonly CardThread[] }>;

  // Draws the whole panel, as the run's stream does each time something changed.
  const drawPanel = (page: Page, { agent = [], team = [] }: Panel, tab: "agent" | "team") =>
    page.evaluate(
      async ([lists, shownTab, src]) => {
        const cards: typeof import("./comment-card.ts") = await import(src);
        const list = (threads: readonly CardThread[]) => [
          { label: null, isShort: false, threads, fold: null },
        ];
        cards.drawPanel(document.body, {
          tab: shownTab,
          hasTabs: true,
          sections: { agent: list(lists.agent), team: list(lists.team) },
          draw: () => null,
          after: { agent: [], team: [] },
          focused: null,
          pick: () => {},
          openRow: () => {},
          actions: {
            changed: () => {},
            go: ({ id }) => {
              document.title += `[${id}]`;
            },
          },
        });
      },
      [{ agent, team }, tab, "/comment-card.js"] as const,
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
    const line = card.locator(".fold-line");
    return {
      card,
      line,
      replies: card.locator(".replies .msg:not(.awaited)"),
      buttons: card.locator(".card-foot button"),
      reply: card.getByRole("button", { name: "Reply", exact: true }),
      box: card.getByRole("textbox"),
      isOpen: async () => (await line.getAttribute("aria-expanded")) === "true",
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
    "on the %s tab a thread shows its first message and how many replies it has, and its line opens and closes it by mouse and by keyboard",
    (tab, thread, count, last) =>
      onPage(async (page) => {
        await drawPanel(page, { [tab]: [thread] }, tab);
        const { card, line, replies, buttons, isOpen } = cardOn(page, "t");
        expect(await card.locator(".msg").count()).toBe(1);
        expect([await isOpen(), await buttons.count()]).toEqual([false, 0]);
        expect(await line.textContent()).toContain(count);
        expect(await line.locator(".who").textContent()).toBe(last);

        await line.click();
        expect([await isOpen(), await replies.count()]).toEqual([true, Number(count)]);
        expect(await buttons.count()).toBeGreaterThan(0);
        expect(await line.locator(".who").count()).toBe(0);
        await line.click();
        expect([await isOpen(), await replies.count()]).toEqual([false, 0]);

        await line.focus();
        await page.keyboard.press("Enter");
        expect(await isOpen()).toBe(true);
        await page.keyboard.press("Space");
        expect(await isOpen()).toBe(false);
      }),
  );

  test("a press on a thread's first line or its words opens and closes it, and a press on a link, a control or selected words does not", () =>
    onPage(async (page) => {
      const linked = {
        ...agentThread("t", 1),
        messages: agentThread("t", 1).messages.map((m) => ({
          ...m,
          html: '<p>Some words <a href="https://example.com/">a link</a></p>',
        })),
      };
      await page.route("https://example.com/**", (route) => route.abort());
      await drawPanel(page, { agent: [linked] }, "agent");
      const { card, line, reply, box, isOpen } = cardOn(page, "t");
      await card.locator(".card-head").click();
      expect(await isOpen()).toBe(true);
      await card
        .locator(".md")
        .first()
        .click({ position: { x: 5, y: 5 } });
      expect(await isOpen()).toBe(false);

      await card.locator("a").first().click();
      expect(await isOpen()).toBe(false);
      await card
        .locator(".md p")
        .first()
        .dblclick({ position: { x: 10, y: 5 } });
      const before = await isOpen();
      expect(await page.evaluate(() => getSelection()?.toString().trim())).not.toBe("");
      await card.locator(".md p").first().dispatchEvent("click");
      expect(await isOpen()).toBe(before);
      // the line is a button of its own, whatever is selected
      await line.press("Enter");
      expect(await isOpen()).toBe(!before);
      await page.evaluate(() => getSelection()?.removeAllRanges());

      if (!(await isOpen())) await card.locator(".card-head").click();
      await reply.click();
      await box.click();
      expect(await isOpen()).toBe(true);
    }));

  test("a waiting thread is open and stays open once its answer comes, also while the other tab was on screen", () =>
    onPage(async (page) => {
      const waiting = agentThread("t", 0, { status: "delivered" });
      const more = agentThread("more", 2, { status: "sent" });
      await drawPanel(page, { agent: [waiting, more] }, "agent");
      const first = cardOn(page, "t");
      expect(await first.line.count()).toBe(0);
      expect(await first.card.locator(".awaited").count()).toBe(1);
      expect(await first.buttons.count()).toBeGreaterThan(0);
      const second = cardOn(page, "more");
      expect([await second.isOpen(), await second.replies.count()]).toEqual([true, 2]);
      // nothing of it can fold yet, so this press must not hide the answer
      await first.card.locator(".card-head").click();

      const unseen = agentThread("unseen", 0, { status: "sent" });
      await drawPanel(page, { agent: [waiting, more, unseen] }, "team");
      await drawPanel(
        page,
        { agent: [agentThread("t", 1), agentThread("more", 3), agentThread("unseen", 1)] },
        "agent",
      );
      expect([await first.isOpen(), await first.replies.count()]).toEqual([true, 1]);
      expect([await second.isOpen(), await second.replies.count()]).toEqual([true, 3]);
      expect(await cardOn(page, "unseen").isOpen()).toBe(true);
    }));

  test("a thread a person closed while it waited stays closed when the answer comes, and opens for the next wait", () =>
    onPage(async (page) => {
      const waiting = agentThread("t", 1, { status: "sent" });
      const { line, isOpen } = cardOn(page, "t");
      await drawPanel(page, { agent: [waiting] }, "agent");
      await line.click();
      await drawPanel(page, { agent: [waiting] }, "agent");
      expect(await isOpen()).toBe(false);
      await drawPanel(page, { agent: [agentThread("t", 2)] }, "agent");
      expect(await isOpen()).toBe(false);
      await drawPanel(page, { agent: [agentThread("t", 3, { status: "sent" })] }, "agent");
      expect(await isOpen()).toBe(true);
    }));

  test("a redraw keeps an open thread, the typed words and the keyboard's place, and typed words hold the thread open", () =>
    onPage(async (page) => {
      const { card, line, reply, box, isOpen } = cardOn(page, "t");
      const redraw = (replies: number) =>
        drawPanel(page, { agent: [agentThread("t", replies), agentThread("other", 1)] }, "agent");
      const holdsFocus = (selector: string) =>
        card.locator(selector).evaluate((node) => node === document.activeElement);
      await redraw(1);
      await line.focus();
      await page.keyboard.press("Enter");
      await redraw(2);
      expect([await isOpen(), await holdsFocus(".fold-line")]).toEqual([true, true]);
      expect(await cardOn(page, "other").isOpen()).toBe(false);

      await page.keyboard.press("Tab");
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
      expect(await box.inputValue()).toBe("half typed");

      await line.click();
      expect([await isOpen(), await box.inputValue()]).toEqual([true, "half typed"]);
    }));

  test("closing a thread puts its empty reply box away", () =>
    onPage(async (page) => {
      const { line, reply, box, isOpen } = cardOn(page, "t");
      await drawPanel(page, { agent: [agentThread("t", 1)] }, "agent");
      await line.click();
      await reply.click();
      await line.click();
      expect([await isOpen(), await box.count()]).toEqual([false, 0]);
      await line.click();
      expect([await isOpen(), await box.count()]).toEqual([true, 0]);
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
      expect([await isOpen(), await replies.count()]).toEqual([true, 1]);
    }, posts);
    expect(posts).toEqual(['{"text":"Yes"}']);
  });

  test("a comment reached by its mark opens, and a press on a card with nothing to fold goes to its place", () =>
    onPage(async (page) => {
      const resolved = agentThread("done", 2, { resolvedAt: hoursBefore(0.5) });
      const threads = [agentThread("t", 1), agentThread("bare", 0), resolved];
      await openCard(page, "t");
      await drawPanel(page, { agent: threads }, "agent");
      expect(await cardOn(page, "t").isOpen()).toBe(true);
      for (const id of ["bare", "done"]) {
        const { card, line, buttons } = cardOn(page, id);
        expect([await line.count(), await card.locator(".msg").count()]).toEqual([0, 1]);
        expect(await buttons.count()).toBeGreaterThan(0);
        await card.locator(".card-head").click();
      }
      await cardOn(page, "t").card.locator(".card-head").click();
      expect(await page.title()).toBe("[bare][done]");
    }));
});

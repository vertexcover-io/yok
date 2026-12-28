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
        card.querySelector<HTMLElement>(".card-head")?.click();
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

  test("SC9716: a yok thread with a resolved time becomes a resolved card with Unresolve, and one without offers Resolve, each once the card is opened", async () => {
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
        cards.openCard(shown.id);
        const box = () => ({
          input: document.querySelector<HTMLInputElement>(".reply-box input"),
          send: document.querySelector<HTMLButtonElement>(".reply-box button"),
        });
        draw();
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
});

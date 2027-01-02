import type { Locator } from "playwright";
import { becomes, bringIntoView, page, selectText, until, wordsPlus } from "./test-browser.ts";

// The web pages as a person sees them: how to find what is on each, and what a person does there.
// An action that leads to another page waits until that page is open.

const OPEN_MS = 10_000;

const waitOpen = (name: string, own: Locator): Promise<void> =>
  own
    .first()
    .waitFor({ timeout: OPEN_MS })
    .catch(() => {
      throw new Error(`${name} did not open within ${OPEN_MS / 1000}s: ${page.url()}`);
    });

const texts = (selector: string): Promise<string[]> => page.locator(selector).allTextContents();

type StartChoices = Readonly<{ project: string; workflow: string; asks: boolean }>;

export const homePage = {
  open: async (origin: string): Promise<void> => {
    await page.goto(origin);
    await waitOpen("Home", page.locator("#start"));
    // the first list from the stream replaces the loading words
    await until("!document.querySelector('#needs').textContent.includes('Loading')", OPEN_MS);
  },
  needs: () => texts("#needs .run-name"),
  waiting: (run: string) => page.locator("#needs .waiting", { hasText: run }),
  working: () => texts("#working .run-name"),
  live: (run: string) => page.locator("#working .live", { hasText: run }),
  badge: () => page.locator("#needsBadge"),
  openRun: async (run: string): Promise<void> => {
    await page.locator("#working a.run-name", { hasText: run }).click();
    await runPage.isOpen();
  },
  // the workflows a first run can pick from, shown while there are no runs
  workflowCards: () => page.locator("#workflowCards .workflow"),
  pressStart: async (task: string, { project, workflow, asks }: StartChoices): Promise<void> => {
    await page.locator("#task").fill(task);
    await page.locator("#project").selectOption(project);
    await page.locator("#workflow").selectOption(workflow);
    await page.locator("#interaction").setChecked(asks);
    await page.locator("#startBtn").click();
  },
  startButton: () => page.locator("#startBtn"),
  pickProject: (name: string) => page.locator("#project").selectOption(name),
  // what the start box is set to, once the picked project's workflows are in
  choices: async (): Promise<StartChoices> => {
    await page.locator("#startBtn:enabled").waitFor();
    return {
      project: await page.locator("#project").inputValue(),
      workflow: await page.locator("#workflow").inputValue(),
      asks: await page.locator("#interaction").isChecked(),
    };
  },
  offeredWorkflows: () =>
    page
      .locator("#workflow option")
      .evaluateAll((options) => options.map((o) => o.getAttribute("value") ?? "")),
  // why a start was refused
  startError: () => page.locator("#startError"),
  // what a started run's person must know before it pushes
  startNote: () => page.locator("#startNote"),
  workflowProblems: () => page.locator("#warnings"),
  // Answers the new run's id.
  startRun: async (task: string, choices: StartChoices): Promise<string> => {
    await homePage.pressStart(task, choices);
    await page.waitForURL("**/runs/*", { timeout: OPEN_MS });
    await runPage.isOpen();
    return new URL(page.url()).pathname.split("/").at(-1) ?? "";
  },
  // Presses the button that says what the run needs.
  openWaiting: async (run: string): Promise<void> => {
    await homePage.waiting(run).locator("a.button").click();
    await runPage.isOpen();
  },
};

// How bright a picture is, from 0 for black to 255 for white: in its middle, and at its darkest and
// lightest points.
export const readTones = (
  picture: Buffer,
): Promise<{ middle: number; darkest: number; lightest: number }> =>
  page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const drawn = canvas.getContext("2d");
    if (drawn === null) throw new Error("the browser gave no canvas to read the picture on");
    drawn.drawImage(image, 0, 0);
    const [middle = 0] = drawn.getImageData(image.width / 2, image.height / 2, 1, 1).data;
    const reds = drawn
      .getImageData(0, 0, image.width, image.height)
      .data.filter((_, at) => at % 4 === 0);
    return {
      middle,
      darkest: reds.reduce((a, b) => Math.min(a, b), 255),
      lightest: reds.reduce((a, b) => Math.max(a, b), 0),
    };
  }, picture.toString("base64"));

// Light and dark, the same on every page. An action takes the tab it happens in.
export const colours = {
  // the menu's button, by the mode a press of it gives
  button: (gives: "Light" | "Dark") => page.getByRole("button", { name: `${gives} mode` }),
  // the mode the page is drawn in, from the colour behind it
  shown: (tab = page): Promise<string> =>
    tab.evaluate(() => {
      const [red = 0] = getComputedStyle(document.body).backgroundColor.match(/\d+/g) ?? [];
      return Number(red) > 127 ? "light" : "dark";
    }),
  // the colour a person sees low in the frame, under the words of a short file
  seenInFrame: async (): Promise<string> => {
    const { middle } = await readTones(await page.locator("#htmlFrame").screenshot());
    return middle > 127 ? "light" : "dark";
  },
  // the same for the file open in a frame on Artifacts
  inFrame: (): Promise<string> =>
    page.locator("#htmlFrame").evaluate((frame) => {
      const body = frame instanceof HTMLIFrameElement ? frame.contentDocument?.body : undefined;
      if (!body) return "no page";
      const [red = 0] = getComputedStyle(body).backgroundColor.match(/\d+/g) ?? [];
      return Number(red) > 127 ? "light" : "dark";
    }),
};

// Says that TAB is not live, until its connection is back.
export const reconnecting = (tab = page): Locator => tab.locator("#conn, #live");

// Runs and Automations keep the picked project in their address.
const projectMenu = {
  project: () => page.locator("#project").inputValue(),
  pickProject: (name: string) => page.locator("#project").selectOption(name),
  projectInAddress: () => new URL(page.url()).searchParams.get("project"),
  // the part of the address after ?
  query: () => new URL(page.url()).search,
};

export const runsPage = {
  ...projectMenu,
  open: async (origin: string, query = ""): Promise<void> => {
    await page.goto(`${origin}/runs${query}`);
    await runsPage.isOpen();
  },
  isOpen: () => waitOpen("Runs", page.locator("#list .item, #list .empty")),
  reload: async (): Promise<void> => {
    await page.reload();
    await runsPage.isOpen();
  },
  person: () => page.locator("#who").inputValue(),
  pickPerson: (name: string) => page.locator("#who").selectOption({ label: name }),
  names: () => texts("#list .item a.open"),
  row: (run: string) => page.locator("#list .item", { hasText: run }),
  empty: () => page.locator("#list .empty"),
  pager: () => page.locator("#pager"),
  turn: (to: "Previous" | "Next") => runsPage.pager().getByRole("button", { name: to }).click(),
  sortBy: (heading: "Started" | "Duration") => page.locator("#list .sort", { hasText: heading }),
  search: (words: string) => page.locator("#search").fill(words),
  searched: () => page.locator("#search").inputValue(),
  // the runs of one status alone: "all", "active", "needs", "failed", "done", "cancelled"
  filter: (status: string) => page.locator(`#tabs [data-status="${status}"]`).click(),
  filtered: () => page.locator('#tabs [aria-pressed="true"]').getAttribute("data-status"),
  openRun: async (run: string): Promise<void> => {
    await runsPage.row(run).locator("a.open").click();
    await runPage.isOpen();
  },
  scrollRowsTo: (top: number) =>
    page.locator("#list").evaluate((list, y) => list.scrollTo(0, y), top),
  scrollWindowTo: (top: number) => page.evaluate((y) => scrollTo(0, y), top),
  // the parts around the rows that are wholly inside the window and on top of whatever is there
  inView: () =>
    page.evaluate(() =>
      ["#search", "#project", "#tabs", ".head", "#next"].filter((selector) => {
        const part = document.querySelector(selector);
        if (part === null) return false;
        const { top, bottom, left, height } = part.getBoundingClientRect();
        if (height === 0 || top < 0 || bottom > window.innerHeight) return false;
        return part.contains(document.elementFromPoint(left + 20, top + height / 2));
      }),
    ),
  scrollRowsToEnd: async (): Promise<void> => {
    await page.locator("#list").hover();
    await page.mouse.wheel(0, 10_000);
    await until(
      "document.querySelector('#list li:last-child').getBoundingClientRect().bottom <= document.querySelector('#pager').getBoundingClientRect().top",
    );
  },
  scrollTop: () => page.locator("#list").evaluate((list) => list.scrollTop),
  windowScrolls: () =>
    page.evaluate(() => {
      const { scrollHeight, clientHeight, scrollTop } = document.documentElement;
      return { by: scrollHeight - clientHeight, at: scrollTop };
    }),
  status: (run: string) => runsPage.row(run).locator(".state .mark"),
  press: (run: string, act: "retry" | "resume" | "stop" | "delete") =>
    runsPage.row(run).locator(`[data-act="${act}"]`).click(),
};

export const automationsPage = {
  ...projectMenu,
  open: async (origin: string, query = ""): Promise<void> => {
    await page.goto(`${origin}/automations${query}`);
    await automationsPage.isOpen();
  },
  isOpen: () => waitOpen("Automations", page.locator("#list .item")),
  reload: async (): Promise<void> => {
    await page.reload();
    await automationsPage.isOpen();
  },
  names: () => texts("#list .item .name"),
  row: (schedule: string) => page.locator("#list .item", { hasText: schedule }),
  lastRun: (schedule: string) => automationsPage.row(schedule).locator(".last"),
  runNow: (schedule: string) => automationsPage.row(schedule).locator(".run-now").click(),
};

export const settingsPage = {
  open: async (origin: string): Promise<void> => {
    await page.goto(`${origin}/settings`);
    await waitOpen("Settings", page.locator(".token"));
  },
  token: (name: string) => page.locator(".token", { hasText: name }),
};

const RUN_TABS = {
  Overview: ["#tabOverview", "#overviewPane"],
  Activity: ["#tabActivity", "#activityPane"],
  Terminal: ["#tabTerminal", "#terminalPane"],
  Artifacts: ["#tabArtifacts", "#artifactsPane"],
  Sessions: ["#tabSessions", "#sessionsPane"],
  Code: ["#tabPr", "#prPane"],
} as const;
export type RunTab = keyof typeof RUN_TABS;
const RUN_TAB_NAMES: readonly RunTab[] = [
  "Overview",
  "Activity",
  "Terminal",
  "Artifacts",
  "Sessions",
  "Code",
];

export const runPage = {
  open: async (origin: string, id: string, hash = ""): Promise<void> => {
    await page.goto(`${origin}/runs/${id}${hash}`);
    await runPage.isOpen();
  },
  // the page's head fills once the stream has sent the run's summary
  isOpen: () => waitOpen("the run's page", page.locator("#runStatus .mark")),
  // one line of the Overview: "Started by", "Cost"
  fact: (name: string) =>
    page
      .locator("#runFacts > div")
      .filter({ has: page.getByText(name, { exact: true }) })
      .locator("dd"),
  policies: () => page.locator("#runFacts").getAttribute("title"),
  // when it started, how long it took and its pull requests, under its name
  line: () => page.locator("#runLine"),
  // the short line about the run that stands over the tabs once its head has scrolled away
  mini: () => page.locator("#mini"),
  // how far the page itself scrolls, where the open tab starts and where the ask box ends
  layout: () =>
    page.evaluate(() => {
      const { scrollHeight, clientHeight } = document.documentElement;
      const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      return {
        scrolls: scrollHeight - clientHeight,
        head: rect(".app")?.top ?? 0,
        ask: rect("#askBox")?.bottom ?? 0,
      };
    }),
  // the box of a step on Activity, by its path; a loop gives one for each round
  activityStep: (path: string) =>
    page.locator("#activityList .act-step", { has: page.locator(`[title="${path}"]`) }),
  // the names of the boxes, and of the steps still to come, from the top
  activityNames: () =>
    page
      .locator("#activityList :is(.act-name, .act-next)")
      .evaluateAll((all) =>
        all.map(
          (node) =>
            node.getAttribute("title") ??
            node.closest("[title]")?.getAttribute("title") ??
            node.textContent,
        ),
      ),
  // what the agent says and runs at this moment, over the whole tab
  nowLine: () => page.locator("#activityNow"),
  toLatest: () => page.getByRole("button", { name: "Jump to latest" }),
  // what the run needs, with the button that goes there
  now: () => page.locator("#nowBox"),
  // what was just answered, on the Overview
  justAnswered: () => page.locator("#answeredRows .answered-row > :last-child"),
  // the Overview's box on the step at hand, its line on how the agent moves, and the step before it
  atWork: () => page.locator("#atNow"),
  active: () => page.locator("#atNow .active"),
  quiet: () => page.locator("#atNow .quiet"),
  justFinished: () => page.locator("#atLast"),
  // what a finished run came to, or why it stopped
  result: () => page.locator("#resultBox"),
  // one repository on the Overview: how much changed, and its pull request
  repo: (name: string) => page.locator(`#repoRows [data-repo="${name}"]`),
  openRepo: async (name: string): Promise<void> => {
    await runPage.repo(name).getByRole("button").click();
    await waitOpen("the Code tab", page.locator("#prPane"));
  },
  status: () => page.locator("#runStatus"),
  openTab: async (tab: RunTab): Promise<void> => {
    const [button, pane] = RUN_TABS[tab];
    await page.locator(button).click();
    await waitOpen(`the ${tab} tab`, page.locator(pane));
  },
  // Presses a tab where it stands: on a phone the tabs stay at the top of a page scrolled far down,
  // and a press through openTab would scroll the page first.
  tapTab: async (tab: RunTab): Promise<void> => {
    const [button, pane] = RUN_TABS[tab];
    await page.locator(button).dispatchEvent("click");
    await waitOpen(`the ${tab} tab`, page.locator(pane));
  },
  // the tab that is open
  tab: async (): Promise<RunTab | undefined> => {
    const open = await page.locator('.tabs [aria-current="page"]').getAttribute("id");
    return RUN_TAB_NAMES.find((name) => RUN_TABS[name][0] === `#${open}`);
  },
  // where the reader stands: the open tab, and what is open in it
  place: async (): Promise<string> => {
    const tab = await runPage.tab();
    if (tab === "Artifacts") return `Artifacts ${await filePage.path()}`;
    if (tab === "Sessions") return `Sessions ${await sessionsTab.shown()}`;
    if (tab === "Code") return `Code ${await codeTab.shown()}`;
    return tab ?? "";
  },
  // the browser's own buttons
  back: () => page.goBack({ waitUntil: "commit" }),
  forward: () => page.goForward({ waitUntil: "commit" }),
  reload: async (): Promise<void> => {
    await page.reload();
    await runPage.isOpen();
  },
  address: () => new URL(page.url()).hash,
  // Waits until the page has written down how far PANE is scrolled, a moment after the scroll ends.
  savesScroll: (pane: "#docPane" | ".pr-body") =>
    becomes(
      () =>
        page.evaluate((name) => {
          const top = document.querySelector(name)?.scrollTop;
          return history.state?.scroll?.tops[name] === top;
        }, pane),
      true,
    ),
  // Deletes the run, which the page asks about first, and waits for Runs.
  remove: async (): Promise<void> => {
    await page.locator("#deleteBtn").click();
    await runsPage.isOpen();
  },
  // a file a step wrote, on its line
  chip: (name: string) => page.locator("#activityList .file-chip", { hasText: name }),
  // the button that goes to what the run needs
  needs: () => page.locator("#nowBtn"),
  scrollWindowTo: (top: number) => page.evaluate((y) => scrollTo(0, y), top),
  windowTop: () => page.evaluate(() => scrollY),
  // xterm.js draws on a canvas, so its words are read from its own buffer
  terminalReads: (words: string) =>
    until(
      `(() => {
        const screen = window.yokTerminal?.buffer.active;
        const rows = Array.from({ length: screen?.length ?? 0 }, (_, i) => screen.getLine(i)?.translateToString(true));
        return rows.some((row) => row?.includes(${JSON.stringify(words)}));
      })()`,
      OPEN_MS,
    ),
  sessionReads: (words: string) => page.locator("#sesPanel", { hasText: words }).waitFor(),
};

// The form on a run's Overview that answers the agent's question. What it reads and picks is of the
// question that is open.
export const questionForm = {
  self: () => page.locator("#askPart form"),
  tabs: () => questionForm.self().getByRole("tab"),
  tab: (name: string) => questionForm.self().getByRole("tab", { name }),
  choice: (label: string) =>
    page
      .locator("#askPart fieldset:not([hidden]) .ask-option", { hasText: label })
      .locator("input"),
  picked: () => questionForm.self().locator("input:checked"),
  ownWords: () => page.locator("#askPart fieldset:not([hidden]) textarea"),
  // goes to the next open question, and sends once there is none
  main: () => questionForm.self().locator("button[type=submit]"),
  waited: () => questionForm.self().locator(".ask-waited"),
};

// The Sessions tab: each session's log, and its subagents' logs.
export const sessionsTab = {
  log: (name: string) => page.locator("#sessionsPane .ses-agent", { hasText: name }),
  open: async (name: string): Promise<void> => {
    await sessionsTab.log(name).click();
    await page.locator('.ses-agent[aria-current="true"]', { hasText: name }).waitFor();
  },
  // the name of the log that is open
  shown: async (): Promise<string> => {
    const names = await texts('.ses-agent[aria-current="true"] .ses-name > span:nth-child(2)');
    return names[0] ?? "";
  },
  search: (words: string) => page.locator("#sesQ").fill(words),
  scrollTo: (top: number) =>
    page.locator("#sessionsPane").evaluate((pane, y) => pane.scrollTo(0, y), top),
  scrollTop: () => page.locator("#sessionsPane").evaluate((pane) => pane.scrollTop),
};

// The panel beside every tab of a run.
export const agentPanel = {
  self: () => page.locator("#agentPanel"),
  close: () => page.locator("#panelClose"),
  // what stands in its place while it is closed: a strip, or on a phone a row over the menu
  strip: () => page.locator("#panelOpen"),
  // what the strip's dot says to a screen reader; empty with nothing new
  news: () => page.locator("#panelNews"),
  hasDot: () => page.locator("#panelOpen .news-dot").isVisible(),
  card: (words: string) => page.locator("#threadsPanel .card", { hasText: words }),
  // what a comment is on, under its writer's name; a press goes there
  place: (words: string) => agentPanel.card(words).locator(".card-context"),
  // shows the run's other comments under those on what the tab shows, and hides them again
  seeAll: () => page.locator("#seeAll"),
  groups: () => page.locator("#threadsPanel .panel-group").allTextContents(),
  // all that the box says the next question is on
  askPlace: () => page.locator("#askAnchor"),
  // the arrow that opens and closes a comment's replies
  thread: (words: string) => agentPanel.card(words).locator(".card-fold"),
  // the line of a closed one that says how many it has, and opens it
  replies: (words: string) => agentPanel.card(words).locator(".fold-line"),
  header: (words: string) => agentPanel.card(words).locator(".card-head"),
  copyLink: (words: string) => agentPanel.card(words).getByRole("button", { name: "Copy link" }),
  // the question, which the header of an open one shows once it has scrolled away
  askedInHeader: (words: string) => agentPanel.card(words).locator(".card-asked"),
  tab: (name: "agent" | "team") => page.locator(`#threadsPanel [data-tab=${name}]`),
  // a closed part of the list, such as Outdated; a press opens it
  fold: (name: "Outdated" | "Resolved") =>
    page.locator(`#threadsPanel details[data-fold=${name}] summary`),
  // the code a card shows, for a comment whose line is not in the code
  snippet: (words: string) => agentPanel.card(words).locator(".snippet"),
  // how long a question has waited, on its card
  waited: (words: string) => agentPanel.card(words).getByRole("timer"),
  // Waits until a message stands inside the list as it is scrolled.
  isInView: (words: string) =>
    page.waitForFunction((wanted) => {
      const list = document.querySelector("#threadsPanel")?.getBoundingClientRect();
      const message = [...document.querySelectorAll("#threadsPanel .msg")].find((node) =>
        node.textContent?.includes(wanted),
      );
      const at = message?.getBoundingClientRect();
      return at && list && at.height > 0 && at.top >= list.top - 1 && at.bottom <= list.bottom + 1;
    }, words),
  box: () => page.locator("#askText"),
  // what happens to a message now, over the box
  use: () => page.locator("#askUse"),
  send: () => page.locator("#askSend"),
  // why the agent takes no question, beside the button
  note: () => page.locator("#askNote"),
  ask: async (words: string): Promise<void> => {
    await agentPanel.box().fill(words);
    await agentPanel.send().click();
    await agentPanel.card(words).waitFor();
  },
  // Writes TEXT under the comment that holds WORDS, from its open card.
  reply: async (words: string, text: string): Promise<void> => {
    const card = agentPanel.card(words);
    await card.getByRole("button", { name: "Reply", exact: true }).click();
    await card.getByRole("textbox").fill(text);
    await card.locator(".reply-box button").first().click();
    await card.locator(".msg", { hasText: text }).waitFor();
  },
  list: () => page.locator("#threadsPanel"),
  scrollTo: (top: number) =>
    page.locator("#threadsPanel").evaluate((panel, y) => panel.scrollTo(0, y), top),
  scrollTop: () => page.locator("#threadsPanel").evaluate((panel) => panel.scrollTop),
};

// The changes asked for on a run that waits for its merge, which nobody has started.
export const savedChanges = {
  self: () => page.locator("#savedChanges"),
  title: () => page.locator("#savedTitle"),
  words: () => page.locator("#savedList .saved-words"),
  // how many rows show whole
  rowsInView: () =>
    page.locator("#savedList").evaluate((list) => {
      const { top, bottom } = list.getBoundingClientRect();
      return [...list.children].filter((row) => {
        const at = row.getBoundingClientRect();
        return at.top >= top - 1 && at.bottom <= bottom + 1;
      }).length;
    }),
  note: () => page.locator("#savedNote"),
  error: () => page.locator("#savedError"),
  remove: (words: string) => page.getByRole("button", { name: `Remove: ${words}` }).click(),
  start: () => page.locator("#startBtn"),
};

export const chatsPage = {
  open: async (origin: string, id?: string): Promise<void> => {
    await page.goto(`${origin}/chats${id === undefined ? "" : `/${id}`}`);
    await page.locator("#chatsPage").waitFor();
  },
  row: (name: string) => page.locator(".chat-row", { hasText: name }),
  names: () => page.locator(".chat-row .run-name"),
  current: () => page.locator('.chat-row[aria-current="true"] .run-name'),
  list: () => page.locator("#chatList"),
  search: () => page.getByRole("searchbox", { name: "Search chats" }),
  newChat: () => page.getByRole("button", { name: "New chat", exact: true }),
  // the box that starts a chat
  idea: () => page.getByLabel("What do you want to figure out?"),
  project: () => page.locator("#project"),
  agent: () => page.locator("#agent"),
  start: () => page.getByRole("button", { name: "Start chat" }),
  startError: () => page.locator("#startError"),
  // the open chat
  name: () => page.locator("#chatName"),
  head: () => page.locator("#chatHead"),
  stop: () => page.getByRole("button", { name: "Stop chat" }),
  pill: () => page.locator("#agentPill"),
  terminalLine: () => page.locator("#termState"),
  terminal: () => page.locator("#termHost"),
  artifacts: () => page.getByRole("region", { name: "Artifacts" }),
  file: (title: string) => page.locator("#fileList .file-btn", { hasText: title }),
  allFiles: () => page.getByRole("button", { name: "All files" }),
  commentOnFile: () => page.getByRole("button", { name: "Comment on file" }),
  sendToTerminal: () => page.getByRole("button", { name: "Send to terminal" }),
  tab: (name: string) => page.locator("#paneTabs .tab", { hasText: name }),
  back: () => page.locator("#backBtn"),
  runBox: () => page.getByRole("dialog", { name: "Start run" }),
  limit: () => page.getByRole("alertdialog", { name: "This chat cannot open yet" }),
  badge: () => page.locator("#chatsBadge"),
};

// What any page says in its corner.
export const notices = {
  all: () => page.locator(".notice"),
  notice: (words: string) => page.locator(".notice", { hasText: words }),
  link: (words: string) => notices.notice(words).getByRole("link"),
  close: (words: string) => notices.notice(words).getByRole("button", { name: "Close" }).click(),
  isGone: (words: string) => notices.notice(words).waitFor({ state: "detached" }),
};

// One comment with all its replies, open large over the page.
export const conversation = {
  self: () => page.locator("dialog.whole"),
  opener: (words: string) => agentPanel.card(words).locator(".card-open"),
  open: async (words: string): Promise<void> => {
    await conversation.opener(words).click();
    await conversation.self().waitFor();
  },
  isGone: () => conversation.self().waitFor({ state: "detached" }),
  close: () => conversation.self().locator(".whole-close"),
  message: (words: string) => conversation.self().locator(".msg", { hasText: words }),
  box: () => conversation.self().getByRole("textbox"),
  send: () => conversation.self().locator(".reply-box button").first(),
  error: () => conversation.self().locator(".reply-box .send-error"),
  resolve: () => conversation.self().locator(".card-foot button").first(),
  goTo: () => conversation.self().locator(".card-foot .go"),
  scrollTo: (top: number) =>
    conversation
      .self()
      .locator(".whole-body")
      .evaluate((body, y) => body.scrollTo(0, y), top),
  scrollTop: () =>
    conversation
      .self()
      .locator(".whole-body")
      .evaluate((body) => body.scrollTop),
};

// The open file on the Artifacts tab, and the boxes to comment on it.
export const filePage = {
  isOpen: (path: string) =>
    waitOpen(path, page.locator("#docPath", { hasText: `artifacts/${path}` })),
  open: async (path: string): Promise<void> => {
    await page.locator("#fileList .file-btn", { hasText: path }).click();
    await filePage.isOpen(path);
  },
  // a file's line in the list
  row: (name: string) => page.locator("#fileList .file-btn", { hasText: name }),
  unfold: (fold: string) => page.locator("#fileList .list-fold", { hasText: fold }).click(),
  // where the open file stands, and the stage that made it
  status: () => page.locator("#docBadge"),
  stage: () => page.locator("#docStage"),
  emptyState: () => page.locator("#docHost .empty-state"),
  // the path of the open file, under artifacts/
  path: async (): Promise<string> =>
    ((await page.locator("#docPath").textContent()) ?? "").replace(/^artifacts\//, ""),
  // Waits until the file's own words are drawn, which come a moment after its path.
  reads: (words: string) => page.locator("#docRoot", { hasText: words }).first().waitFor(),
  // Waits until an HTML file has loaded in its frame, and the page has put its own style there.
  frameReady: () =>
    page.waitForFunction(() => {
      const frame = document.querySelector("#htmlFrame");
      if (!(frame instanceof HTMLIFrameElement)) return false;
      const styles = [...(frame.contentDocument?.querySelectorAll("head style") ?? [])];
      return styles.some(({ textContent }) => textContent?.includes("mark.hl"));
    }),
  // a link in the file's own words
  link: (words: string) => page.locator("#docRoot a", { hasText: words }),
  scrollTo: (top: number) =>
    page.locator("#docPane").evaluate((pane, y) => pane.scrollTo(0, y), top),
  scrollTop: () => page.locator("#docPane").evaluate((pane) => pane.scrollTop),
  // how far under the top of the pane a heading stands
  headingBelowTop: (words: string) =>
    page
      .locator("#docRoot :is(h1, h2, h3)", { hasText: words })
      .evaluate(
        (heading) =>
          heading.getBoundingClientRect().top -
          (document.querySelector("#docPane")?.getBoundingClientRect().top ?? 0),
      ),
  // Selects words; the + beside them shows by itself.
  select: async (words: string, { inFrame = false } = {}): Promise<void> => {
    await selectText(inFrame, words);
    await wordsPlus().waitFor();
  },
  clearSelection: () =>
    page.evaluate(() => {
      getSelection()?.removeAllRanges();
    }),
  commentOnFile: () => page.locator("#globalBtn"),
  approve: () => page.locator("#approveBtn"),
  composer: () => page.locator("#composer"),
  // the choice between the agent and the team, absent where only the agent can be asked
  audiences: () => page.locator("#composerAudience").getByRole("radio"),
  // why the agent takes no comment, and the button that sends one
  agentOff: () => page.locator("#composerAgentOff"),
  sendComment: () => page.locator("#sendNowBtn"),
  quote: () => page.locator("#composerQuote"),
  composerTitle: () => page.locator("#composerTitle").textContent(),
  words: () => page.locator("#composerText"),
  closeComposer: async (): Promise<void> => {
    await page.locator("#composerCancel").click();
    await filePage.composer().waitFor({ state: "hidden" });
  },
  // the +, beside the selected words or the block under the pointer
  plus: () => page.locator("#plusBtn"),
  // how far the + stands under the top of the selected words, both as they are on screen
  plusBelowWords: () =>
    page.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>("#htmlFrame");
      const words = (frame?.contentDocument ?? document).getSelection()?.getRangeAt(0);
      const plus = document.querySelector("#plusBtn")?.getBoundingClientRect();
      if (words === undefined || plus === undefined) throw new Error("no words are selected");
      const top = words.getBoundingClientRect().top + (frame?.getBoundingClientRect().top ?? 0);
      return Math.round(plus.top - top);
    }),
  // Comments on the selected words, from the + beside them.
  comment: async (words: string): Promise<void> => {
    await wordsPlus().click();
    await filePage.words().fill(words);
    await page.locator("#sendNowBtn").click();
    await agentPanel.card(words).waitFor();
  },
};

// every button on screen, for what a selection may add to them
export const shownButtons = () => page.locator("button:visible");

export const codeTab = {
  self: () => page.locator("#prPane"),
  // the words over the cards
  strip: () => page.locator("#prPane .pr-strip-head"),
  cards: () => texts(".pr-card-name"),
  card: (repo: string) => page.locator(`.pr-card[data-key="${repo}"]`),
  show: async (repo: string): Promise<void> => {
    await codeTab.card(repo).click();
    await page.locator(`.pr-card[data-key="${repo}"][aria-selected="true"]`).waitFor();
  },
  openCode: () => page.locator('.pr-tab[data-tab="code"]').click(),
  openDescription: () => page.locator('.pr-tab[data-tab="description"]').click(),
  openCommits: async (): Promise<void> => {
    await page.locator('.pr-tab[data-tab="commits"]').click();
    await codeTab.commits().waitFor();
  },
  // each part's button, with the count on it
  parts: () => page.locator(".pr-tabs .pr-tab"),
  commits: () => page.locator(".pr-commits"),
  commitTitles: () => page.locator(".pr-commits .commit-title"),
  commit: (title: string) =>
    page
      .locator(".pr-commits .commit")
      .filter({ has: page.locator(".commit-title").getByText(title, { exact: true }) }),
  noCommits: () => page.locator(".pr-commits .empty"),
  // what stands in place of the code when the branch changes no file
  noCode: () =>
    page.locator(".pr-diffs").evaluate((box) => getComputedStyle(box, "::before").content),
  // the line on the changed files that no commit holds
  uncommitted: () => page.locator(".pr-commits .uncommitted"),
  commitRange: () => page.locator(".pr-commits .pager span"),
  turnCommits: (to: "Previous" | "Next") =>
    codeTab.commits().getByRole("button", { name: to }).click(),
  // where the list's header and its pager stand, in the pane that scrolls and in the window
  commitsFrame: () =>
    page.evaluate(() => {
      const edges = (selector: string) => {
        const { top = 0, bottom = 0 } =
          document.querySelector(selector)?.getBoundingClientRect() ?? {};
        return { top: Math.round(top), bottom: Math.round(bottom) };
      };
      return {
        head: edges(".commits-head"),
        pager: edges(".pr-commits .pager"),
        pane: edges(".pr-body"),
        tabs: edges("#runBar"),
      };
    }),
  // the repository on screen, the part of its pull request that is open and the file marked in the list
  shown: async (): Promise<string> => {
    const repo = await page.locator('.pr-card[aria-selected="true"]').getAttribute("data-key");
    const part = await codeTab.self().getAttribute("data-tab");
    const file = await page
      .locator('.pr-files .file-btn[aria-current="true"]')
      .evaluateAll((marked) => marked.map((button) => button.getAttribute("title")));
    return [repo, part, ...file].join(" ");
  },
  refresh: () => page.locator(".pr-tools").getByRole("button", { name: "Refresh" }).click(),
  foldFiles: () => page.locator("#prPane .fold-all").click(),
  fileInList: (path: string) => page.locator(`.file-tree .file-btn[title="${path}"]`),
  pressFile: (path: string) => codeTab.fileInList(path).click(),
  // Waits until the code has come to rest: the page puts a file under the top again for half a second.
  rests: async (): Promise<void> => {
    const place = () =>
      page.evaluate(() => [document.querySelector(".pr-body")?.scrollTop, window.scrollY].join());
    let [last, since] = ["", 0];
    const restsSince = async (): Promise<boolean> => {
      const now = await place();
      if (now !== last) [last, since] = [now, Date.now()];
      return Date.now() - since > 600;
    };
    await becomes(restsSince, true);
  },
  openFile: async (path: string): Promise<void> => {
    await codeTab.pressFile(path);
    await codeTab.rests();
  },
  openPath: () => page.locator('.pr-files .file-btn[aria-current="true"]').getAttribute("title"),
  // the file in the list, once it counts so many added lines
  added: (path: string, lines: number) =>
    page
      .locator(`.pr-files .file-btn[title="${path}"] .add`)
      .getByText(`+${lines}`, { exact: true }),
  code: (path: string) =>
    page.locator(".diffbox").filter({ has: page.locator(`.file-fold code:text-is("${path}")`) }),
  // how far under the top of the code the first line of an open file stands
  firstLineBelowTop: (path: string) =>
    codeTab
      .code(path)
      .locator("[data-line]")
      .first()
      .evaluate((line) => {
        const pane = document.querySelector(".pr-body")?.getBoundingClientRect().top ?? 0;
        return line.getBoundingClientRect().top - pane;
      }),
  line: (path: string, words: string) =>
    codeTab.code(path).locator("[data-line]", { hasText: words }).first(),
  // the file with no changes that stands in place of the changes, and its header
  opened: () => page.locator(".pr-file .diffbox"),
  openedHeader: () => page.locator(".pr-file .file-about"),
  // a line of a file by its number in the code as it is now, and its number there with the one it had
  // before the run as data-old. FILE is codeTab.code(PATH) or codeTab.opened().
  row: (file: Locator, line: number) =>
    file.locator(`[data-content] [data-line="${line}"]:not([data-line-type="change-deletion"])`),
  number: (file: Locator, line: number) =>
    file.locator(`[data-column-number="${line}"]:not([data-line-type="change-deletion"])`),
  rowBelowTop: (file: Locator, line: number) =>
    codeTab.row(file, line).evaluate((row) => {
      const pane = document.querySelector(".pr-body")?.getBoundingClientRect().top ?? 0;
      return row.getBoundingClientRect().top - pane;
    }),
  // the arrows of a changed file that open more lines above or below what shows
  arrow: (path: string, way: "above" | "below") =>
    codeTab.code(path).getByRole("button", { name: `Show more lines ${way}` }),
  // what the bars between a file's changes say, from the top down
  bars: (path: string) =>
    codeTab.code(path).locator("[data-gutter] [data-unmodified-lines]:visible").allTextContents(),
  // where the arrows of a bar stand in it; AT counts the bars from the top down
  arrowBoxes: (path: string, at: number) =>
    codeTab
      .code(path)
      .locator("[data-gutter] [data-separator]")
      .nth(at)
      .evaluate((bar) => {
        const { top, height } = bar.getBoundingClientRect();
        return [...bar.querySelectorAll<HTMLElement>("[data-expand-button]")]
          .map((arrow) => arrow.getBoundingClientRect())
          .filter((arrow) => arrow.width > 0)
          .map((arrow) => ({
            left: arrow.left,
            right: arrow.right,
            top: arrow.top - top,
            isFull: arrow.height === height,
          }));
      }),
  // Changes and Whole file, on a changed file
  tabs: (file: Locator) => file.getByRole("tab"),
  fileTab: (path: string, name: "Changes" | "Whole file" | "Reading…") =>
    codeTab.code(path).getByRole("tab", { name }),
  // the room on each side of the + beside a line, to the line's number and to its code
  roomAroundPlus: async (file: Locator, line: number) => {
    // the code is drawn again once its colours are there, which takes away the + under a still mouse
    await codeTab.row(file, line).locator("span[style]").first().waitFor();
    await codeTab.row(file, line).hover();
    const [plus, number, code] = await Promise.all([
      file.locator("[data-utility-button]").boundingBox(),
      codeTab.number(file, line).locator("[data-line-number-content]").boundingBox(),
      codeTab.row(file, line).evaluate((row) => {
        const words = new Range();
        words.selectNodeContents(row);
        return words.getBoundingClientRect().left;
      }),
    ]);
    if (plus === null || number === null) throw new Error("no + beside the line");
    return { number: plus.x - number.x - number.width, code: code - plus.x - plus.width };
  },
  // Presses the + beside a line, which shows while the mouse is over it.
  pressPlus: async (file: Locator, line: number): Promise<void> => {
    await codeTab.rests();
    await bringIntoView(codeTab.row(file, line));
    await codeTab.row(file, line).hover();
    await file.locator("[data-utility-button]").click();
    await filePage.composer().waitFor();
  },
  // Asks the agent about a line.
  askAbout: async (file: Locator, line: number, words: string): Promise<void> => {
    await codeTab.pressPlus(file, line);
    await filePage.words().fill(words);
    await filePage.sendComment().click();
    await agentPanel.card(words).waitFor();
  },
  // the marks of the comments on a line of a changed file
  marksAt: (path: string, line: number) =>
    codeTab.code(path).locator(`[slot="annotation-additions-${line}"] .code-mark`),
  // the list of files: its two filters, a folder, and the dot of a file that is not pushed
  filter: (name: "Changed" | "All files") =>
    page.locator(".file-filter").getByRole("tab", { name }),
  folder: (path: string) => page.locator(`.pr-files .folder[data-key="${path}"]`),
  listed: () =>
    page
      .locator(".file-tree .file-btn")
      .evaluateAll((files) => files.map((file) => file.getAttribute("title"))),
  pushDot: (path: string) => page.locator(`.pr-files .file-btn[title="${path}"] .push-dot`),
  // every mark of a file that is not pushed, in the list and on the files' headers
  pushMarks: () => page.locator(".push-dot, .push-tag"),
  // the line over the code on how it differs from the pull request
  pushLine: () => page.locator(".push-line"),
  searchBox: () => page.getByRole("searchbox", { name: "Search files and code" }),
  clearSearch: () => page.locator(".find-box").getByRole("button", { name: "Clear" }),
  searchSwitch: (name: "Match case" | "Regular expression") =>
    page.locator(".find-box").getByRole("button", { name }),
  // what the search found: names of files, the button for the rest of them, and lines of code
  foundNames: () => page.locator(".found-name"),
  moreNames: () => page.locator(".found-more"),
  // how far from the left edge of the list's paths the first letter in view of each one stands
  nameStarts: () =>
    page.locator(".found-path").evaluateAll((paths) =>
      paths.map((path) => {
        const edge = path.getBoundingClientRect().left;
        const texts = document.createTreeWalker(path, NodeFilter.SHOW_TEXT);
        const starts: number[] = [];
        while (texts.nextNode() !== null) {
          const { currentNode: text } = texts;
          for (let at = 0; at < (text.textContent ?? "").length; at++) {
            const letter = new Range();
            letter.setStart(text, at);
            letter.setEnd(text, at + 1);
            starts.push(letter.getBoundingClientRect().left - edge);
          }
        }
        return Math.min(...starts.filter((start) => start > -1));
      }),
    ),
  foundLines: () => page.locator(".found-line"),
  // the found lines whose place starts with PLACE, as in "src/a.ts:12"
  foundLine: (place: string) => page.locator(`.found-line[title^="${place}"]`),
  // the searched words that are marked in the code itself
  markedWords: () => page.evaluate(() => [...(CSS.highlights.get("found-code") ?? [])].map(String)),
  // the colours a line's words are written in
  inks: (file: Locator, line: number) =>
    codeTab
      .row(file, line)
      .locator("span")
      .evaluateAll((words) => [...new Set(words.map((word) => getComputedStyle(word).color))]),
  // what stands in place of files or lines while there are none
  nothingFound: () => page.locator(".file-tree .empty"),
  scrollTo: (top: number) =>
    page.locator(".pr-body").evaluate((code, y) => code.scrollTo(0, y), top),
  scrollTop: () => page.locator(".pr-body").evaluate((code) => code.scrollTop),
  wheel: async (by: number): Promise<void> => {
    await page.locator(".pr-body").hover();
    await page.mouse.wheel(0, by);
  },
  // everything a person can do to a pull request alone, none of which stands over a worktree's changes
  reviewControls: () => page.locator("#prCommentBtn, .pr-merge-main, .pr-checks"),
  // the mark of a comment under its line
  mark: (author: string) => page.locator(".diffbox .code-mark", { hasText: author }),
  mergeButton: () => page.locator(".pr-merge-main"),
  // what stands where the merge button does, and the box that asks before a merge or a run
  mergePlace: () => page.locator(".pr-merge > :not(.pr-pop)"),
  confirmBox: () => page.locator(".pr-confirm"),
  confirmButton: () => page.locator(".pr-confirm .primary"),
  resolveConflicts: () => codeTab.mergePlace().getByRole("button", { name: "Resolve conflicts" }),
  refusal: () => page.locator('.pr-detail > [role="alert"]'),
  // On the whole pull request, for the team.
  comment: async (words: string): Promise<void> => {
    await page.locator('.pr-tab[data-tab="description"]').click();
    await page.locator("#prCommentBtn").click();
    await filePage.composer().getByRole("radio", { name: "Team" }).click();
    await filePage.words().fill(words);
    await page.locator("#sendNowBtn").click();
    await agentPanel.card(words).waitFor();
  },
  merge: async (): Promise<void> => {
    await codeTab.mergeButton().click();
    await page.locator(".pr-confirm .primary").click();
    await page.locator(".pr-merge .pr-outcome").waitFor();
  },
};

// Waits until the reader stands at PLACE, as runPage.place words it, and fails with where they stand.
export const standsAt = (place: string): Promise<void> => becomes(() => runPage.place(), place);

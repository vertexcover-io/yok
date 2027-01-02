/// <reference lib="dom" />
import type { DoctorReport } from "@yok/core";
import type { Blocker, PRCheck, PRStatus } from "@yok/sdk";
import type { SessionSummary } from "@yok/sdk/internal";
import type { ChatSummary } from "./chats.ts";
import type { RunPullRequest, RunStatus, RunSummary, Step } from "./overview.ts";
import type { CodePlace } from "./pr-threads.ts";
import type { PullDrift, RepoChanges } from "./worktree-changes.ts";

export const RUN_STATUS_WORDS: Readonly<Record<RunStatus, string>> = {
  starting: "starting",
  running: "running",
  blocked: "needs you",
  completed: "done",
  failed: "failed",
  cancelled: "cancelled",
  missing: "no run folder",
  unreadable: "state unreadable",
  gone: "agent gone",
};

export const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

// A gated server answers a signed-out dashboard request with 401; the person signs in and comes
// back to this page.
export const fetchSignedIn = async (input: string, init?: RequestInit): Promise<Response> => {
  const res = await fetch(input, init);
  if (res.status === 401) {
    const here = location.pathname + location.search + location.hash;
    location.assign(`/login?next=${encodeURIComponent(here)}`);
  }
  return res;
};

// For what a page reads once as it opens: a server that is down or restarting is asked again until it
// answers, so the page never goes on with less than it needs.
export const fetchWhenUp = async (path: string, waitMs = 1000): Promise<Response> => {
  const res = await fetchSignedIn(path).catch(() => null);
  if (res !== null && res.status < 500) return res;
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return fetchWhenUp(path, Math.min(waitMs * 2, 15_000));
};

// A websocket cannot read why it failed, so a failure asks /api/me, which fetchSignedIn turns into a
// trip to /login when the answer is 401.
export const checkSignedIn = (): Promise<Response | undefined> =>
  fetchSignedIn("/api/me").catch(() => undefined);

// What the Code tab shows of a repository. Only a pull request has a description.
export type CodePart = "description" | "code" | "commits";
const PART_WORDS: Readonly<Record<string, CodePart>> = { files: "code", commits: "commits" };

// Where a reader stands on a run's page, which its address names so that a reload, a shared link and
// Back all open the same place. `log` is a session's id, with a subagent's id after a slash.
export type RunPlace = Readonly<
  | { view: "overview" }
  | { view: "activity" }
  | { view: "terminal" }
  | { view: "artifacts"; file: string | null; section: string }
  | { view: "sessions"; log: string | null }
  | { view: "pr"; repo: string | null; tab: CodePart; path: string | null }
  // a comment, wherever it is
  | { view: "comment"; id: string }
>;

// steps is what addresses from before the Activity tab say
const TAB_WORDS = { activity: "activity", steps: "activity", terminal: "terminal" } as const;

// A % that encodes nothing, as a hand-written address may hold, is read as it stands.
const decodePart = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};
const decodePath = (parts: readonly string[]): string | null =>
  parts.join("") === "" ? null : parts.map(decodePart).join("/");
const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

// A # inside a file's name travels as %23, so the address is split on its first raw # before either
// part is decoded. Any path that is not a tab's word is a file, as the links yok sends have it.
export const parseRunAddress = (hash: string): RunPlace => {
  const [path = "", section = ""] = hash.replace(/^#/, "").split(/#(.*)/s);
  const [word = "", ...rest] = path.split("/");
  if (path === "") return { view: "overview" };
  if (word === "activity" || word === "steps" || word === "terminal")
    return { view: TAB_WORDS[word] };
  if (word === "sessions") return { view: "sessions", log: decodePath(rest) };
  if (word === "comments") {
    const id = decodePath(rest);
    return id === null ? { view: "overview" } : { view: "comment", id };
  }
  if (word === "code") {
    const [repo = "", part = "", ...file] = rest;
    return {
      view: "pr",
      repo: repo === "" ? null : decodePart(repo),
      tab: PART_WORDS[part] ?? "description",
      path: decodePath(file),
    };
  }
  const file = path === "artifacts" ? null : decodePath(path.split("/"));
  return { view: "artifacts", file, section: decodePart(section) };
};

export const formatRunAddress = (place: RunPlace): string => {
  if (place.view === "overview") return "";
  if (place.view === "activity") return "#activity";
  if (place.view === "terminal") return "#terminal";
  if (place.view === "comment") return `#comments/${encodePath(place.id)}`;
  if (place.view === "sessions") {
    return place.log === null ? "#sessions" : `#sessions/${encodePath(place.log)}`;
  }
  if (place.view === "pr") {
    if (place.repo === null) return "#code";
    const repo = `#code/${encodeURIComponent(place.repo)}`;
    if (place.tab === "description") return repo;
    if (place.tab === "commits") return `${repo}/commits`;
    return place.path === null ? `${repo}/files` : `${repo}/files/${encodePath(place.path)}`;
  }
  if (place.file === null) return "#artifacts";
  const section = place.section === "" ? "" : `#${encodeURIComponent(place.section)}`;
  return `#${encodePath(place.file)}${section}`;
};

// The file of the run, and the section of it, that HREF in the file FROM goes to; undefined for a link
// to another site or page, which is the browser's own.
export const resolveFileLink = (
  href: string,
  from: string,
): Readonly<{ file: string; section: string }> | undefined => {
  if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(href)) return undefined;
  const { pathname, hash } = new URL(href, `http://run/${encodePath(from)}`);
  const file = pathname.slice(1).split("/").map(decodePart).join("/");
  return { file, section: decodePart(hash.slice(1)) };
};

// How far the window and each of PANES is scrolled, by the pane's selector.
export type Tops = Readonly<Record<string, number>>;

export const readTops = (panes: readonly string[]): Tops =>
  Object.fromEntries([
    ["window", scrollY],
    ...panes.map((pane) => [pane, document.querySelector(pane)?.scrollTop ?? 0]),
  ]);

export const showTops = (tops: Tops): void => {
  for (const [pane, top] of Object.entries(tops)) {
    (pane === "window" ? window : document.querySelector(pane))?.scrollTo(0, top);
  }
};

// Writes what READ answers into the history entry a moment after each scroll, as its `scroll`. The
// entry a person leaves by Back, Forward, a link or a reload then still knows where they were, and
// the page puts them back there itself once what it shows has loaded, which the browser cannot wait for.
export const keepScroll = (read: () => unknown): void => {
  history.scrollRestoration = "manual";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = (): void => history.replaceState({ ...history.state, scroll: read() }, "");
  const onScroll = (): void => {
    clearTimeout(timer);
    timer = setTimeout(save, 150);
  };
  addEventListener("scroll", onScroll, { capture: true, passive: true });
  // a link pressed right after a scroll leaves before the moment is over
  addEventListener("pagehide", save);
  // the entry Back arrives at keeps its own place, not that of the one being left
  addEventListener("popstate", () => clearTimeout(timer));
};

// The dashboard statuses a stop applies to: the agent is starting, working, waiting on a person,
// or gone while the run was still going.
export const STOPPABLE_STATUSES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "blocked",
  "gone",
]);

// The agent may be up in these, so the server refuses to delete the run until it is stopped.
const isAgentUp = (status: string): boolean =>
  status === "starting" || status === "running" || status === "blocked";

export const stopQuestion = (name: string, status: string): string =>
  status === "starting"
    ? `Stop run ${name}? Only its agent window closes: the run is not cancelled and cannot be resumed. Delete removes it.`
    : `Stop run ${name}? Its agent session ends and the run is marked cancelled. Resume brings it back.`;

export const deleteQuestion = (name: string, status: string): string =>
  isAgentUp(status)
    ? `Stop and delete run ${name}? Its agent session ends, then its record and .yok folder are removed. This cannot be undone.`
    : `Delete run ${name}? Its record and .yok folder are removed. This cannot be undone.`;

export const stopRunRequest = (id: string): Promise<Response> =>
  fetchSignedIn(`/api/runs/${encodeURIComponent(id)}/stop`, { method: "POST" });

export type PullRequestEnd = "merged" | "closed";

export const pullRequestEndQuestion = (name: string, end: PullRequestEnd): string =>
  end === "merged"
    ? `Mark the pull request of ${name} as merged? The run finishes. Nothing changes on GitHub.`
    : `Mark the pull request of ${name} as closed? The run is marked cancelled. Nothing changes on GitHub.`;

export const setPullRequestEnd = (id: string, state: PullRequestEnd): Promise<Response> =>
  fetchSignedIn(`/api/runs/${encodeURIComponent(id)}/pull-request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state }),
  });

// Stop refuses a run that finished since the page loaded, and a starting run whose agent session
// has not opened yet; there is nothing to stop in either, so the delete goes ahead. A running run
// with no session recorded may still have an agent working, so that refusal stands for it.
const nothingToStopFor = (status: string): readonly string[] =>
  status === "starting"
    ? ["only a run still going", "has not started its agent session yet; nothing to stop"]
    : ["only a run still going"];

const isNothingToStop = async (res: Response, status: string): Promise<boolean> => {
  if (res.status !== 409) return false;
  const message = await readErrorMessage(res.clone());
  return nothingToStopFor(status).some((refusal) => message.includes(refusal));
};

export const deleteRunRequest = async (id: string, status: string): Promise<Response> => {
  if (isAgentUp(status)) {
    const stopped = await stopRunRequest(id);
    if (!stopped.ok && !(await isNothingToStop(stopped, status))) return stopped;
  }
  return fetchSignedIn(`/api/runs/${encodeURIComponent(id)}`, { method: "DELETE" });
};

// Brings a stopped run back in a new agent session. answered: a person has dealt with what the
// failed step asked, so a retry may run it again.
export const relaunchRunRequest = (
  id: string,
  action: "retry" | "resume",
  answered = false,
): Promise<Response> =>
  fetchSignedIn(`/api/runs/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ run: { id }, ...(answered ? { answered } : {}) }),
  });

const messageIn = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null || !("error" in body)) return undefined;
  const { error } = body;
  if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
};

// The API's own message for a refused request, or why there is none.
export const readErrorMessage = async (res: Response | null): Promise<string> => {
  if (res === null) return "The server is not reachable.";
  const body: unknown = await res.json().catch(() => null);
  return messageIn(body) ?? `The server answered ${res.status}`;
};

// The message, then each failed doctor check and its fixes, as yok run prints a blocked start.
export const describeRefusal = ({
  message,
  details,
}: Readonly<{ message: string; details?: Pick<DoctorReport, "results"> }>): string => {
  const failed = (details?.results ?? []).filter((row) => row.status === "fail");
  const rows = failed.flatMap((row) => [
    `${row.name}: ${row.detail}`,
    ...row.fix.map((step) => `  fix: ${step}`),
  ]);
  return [message, ...rows].join("\n");
};

// The whole refusal of a start, a retry or a resume, or why there is none.
export const readRefusal = async (res: Response | null): Promise<string> => {
  const body: Readonly<{ error?: Parameters<typeof describeRefusal>[0] }> | null | undefined =
    await res
      ?.clone()
      .json()
      .catch(() => null);
  return body?.error ? describeRefusal(body.error) : readErrorMessage(res);
};

export type RunState =
  | "needs"
  | "paused"
  | "running"
  | "starting"
  | "failed"
  | "done"
  | "cancelled";

const PAUSES: ReadonlySet<string> = new Set(["usage-limit", "api-error"]);

// A run stopped by a limit or an API error goes on by itself, so it is paused, not waiting on a person.
export const classifyRun = ({
  status,
  blocker,
}: Pick<RunSummary, "status" | "blocker">): RunState => {
  if (status === "blocked") return PAUSES.has(blocker?.reason ?? "") ? "paused" : "needs";
  if (status === "running" || status === "starting" || status === "cancelled") return status;
  return status === "completed" ? "done" : "failed";
};

// With no sign-in there is no me, and every run is mine.
export const isMine = ({ startedBy }: Pick<RunSummary, "startedBy">, me: string | null): boolean =>
  me === null || startedBy?.user === me;

// Who the Person menu and the search know a run by: a yok user id, since two people can share a
// name. A run from a schedule has no person, so the schedule stands in for one. Empty for a run
// with neither.
export const personKey = ({
  startedBy,
  source,
}: Pick<RunSummary, "startedBy" | "source">): string => {
  if (startedBy !== null) return startedBy.user ?? "unlinked";
  return source === "trigger" ? "schedule" : "";
};

export const describeProject = ({
  project,
  repositories,
}: Pick<RunSummary, "project" | "repositories">): string =>
  repositories.length > 1 ? `${project} (${repositories.join(", ")})` : project;

// The Person menu: a first name each, with the login where two people share one, the schedule last.
export const listPeople = (
  runs: readonly Pick<RunSummary, "startedBy" | "source">[],
): readonly Readonly<{ key: string; label: string }>[] => {
  const people = [...new Map(runs.map((run) => [personKey(run), run])).entries()].flatMap(
    ([key, run]) => (key === "" ? [] : [{ key, short: firstName(personLabel(run)), run }]),
  );
  return people
    .map(({ key, short, run }) => ({
      key,
      label: people.some((other) => other.key !== key && other.short === short)
        ? personLabel(run)
        : short,
    }))
    .toSorted(
      (a, b) =>
        Number(a.key === "schedule") - Number(b.key === "schedule") ||
        a.label.localeCompare(b.label),
    );
};

// The command that brings a run's agent back in a terminal. A finished run's session is usually
// closed, so it is resumed, not attached to.
export const relaunchCommand = ({ id, status }: Pick<RunSummary, "id" | "status">): string => {
  if (status === "failed") return `yok retry --run-id ${id}`;
  if (status === "completed" || status === "cancelled") return `yok resume --run-id ${id}`;
  return `yok attach --run-id ${id}`;
};

// yok's own workflows first, in the order a person is likely to want them, and the rest by name.
export const FIRST_WORKFLOWS: readonly string[] = ["task", "quick", "pr-fix", "regression"];

export const orderWorkflows = <T extends Readonly<{ workflow: string }>>(
  workflows: readonly T[],
): T[] => {
  const placeOf = ({ workflow }: T): number =>
    FIRST_WORKFLOWS.includes(workflow) ? FIRST_WORKFLOWS.indexOf(workflow) : FIRST_WORKFLOWS.length;
  return workflows.toSorted(
    (a, b) => placeOf(a) - placeOf(b) || a.workflow.localeCompare(b.workflow),
  );
};

// Home's lists stand by what a person can do about each run, and by the longest wait within that;
// the Runs page alone is newest first.
const NEED_ORDER: readonly (Blocker["reason"] | undefined)[] = [
  "approval",
  "question",
  "stuck",
  "agent-error",
  "trigger",
];
const WORK_ORDER: readonly RunState[] = ["running", "paused", "starting"];

export const orderWaiting = <T extends Pick<RunSummary, "blocker">>(runs: readonly T[]): T[] =>
  runs.toSorted(
    (a, b) =>
      NEED_ORDER.indexOf(a.blocker?.reason) - NEED_ORDER.indexOf(b.blocker?.reason) ||
      (a.blocker?.since ?? "").localeCompare(b.blocker?.since ?? ""),
  );

export const orderWorking = <T extends Pick<RunSummary, "status" | "blocker" | "startedAt">>(
  runs: readonly T[],
): T[] =>
  runs.toSorted(
    (a, b) =>
      WORK_ORDER.indexOf(classifyRun(a)) - WORK_ORDER.indexOf(classifyRun(b)) ||
      a.startedAt.localeCompare(b.startedAt),
  );

export const personLabel = ({
  startedBy,
  source,
}: Pick<RunSummary, "startedBy" | "source">): string => {
  if (startedBy === null) return source === "trigger" ? "Schedule" : "";
  return startedBy.login === null ? startedBy.name : `${startedBy.name} (${startedBy.login})`;
};

const matchesQuery = (run: RunSummary, query: string): boolean => {
  const wanted = query.trim().toLowerCase();
  const { startedBy } = run;
  return [
    run.name,
    run.id,
    run.workflow,
    run.project,
    run.folder,
    run.prompt,
    personLabel(run),
    startedBy?.email,
    startedBy?.githubId?.toString(),
  ].some((field) => field?.toLowerCase().includes(wanted));
};

export type RunTab = "all" | "active" | "needs" | "failed" | "done" | "cancelled";
export type RunFilter = Readonly<{ tab: RunTab; query: string; person: string; project: string }>;

const STATE_TABS: Readonly<Record<RunState, RunTab>> = {
  needs: "needs",
  paused: "active",
  running: "active",
  starting: "active",
  failed: "failed",
  done: "done",
  cancelled: "cancelled",
};

// An empty person or project is everyone's, or every project's.
export const filterRuns = (runs: readonly RunSummary[], filter: RunFilter): readonly RunSummary[] =>
  runs.filter(
    (run) =>
      (filter.tab === "all" || STATE_TABS[classifyRun(run)] === filter.tab) &&
      (filter.project === "" || run.project === filter.project) &&
      (filter.person === "" || personKey(run) === filter.person) &&
      matchesQuery(run, filter.query),
  );

export const isWaitingOnMe = (
  run: Pick<RunSummary, "status" | "blocker" | "startedBy">,
  me: string | null,
): boolean => classifyRun(run) === "needs" && isMine(run, me);

const SOURCE_WORDS: Readonly<Record<NonNullable<RunSummary["source"]>, string>> = {
  cli: "CLI",
  web: "the web",
  "pr-comment": "PR comment",
  slack: "Slack",
  trigger: "a schedule",
};

// How a list names a person; the whole name is in the menu and the Person filter.
export const firstName = (name: string): string => name.split(/\s+/)[0] ?? name;

// A list's name for who started a run, or "" when nobody is known. ME is null on a server with no
// sign-in, where a run started by hand has no user and is the reader's own.
export const nameStarter = (
  { startedBy, source }: Pick<RunSummary, "startedBy" | "source">,
  me: string | null,
): string => {
  if (startedBy !== null) return firstName(startedBy.name);
  return me === null && (source === "cli" || source === "web") ? "You" : "";
};

// Reads after "from", or on its own.
export const describeSource = (source: RunSummary["source"]): string | null =>
  source === null ? null : SOURCE_WORDS[source];

const joinUnits = (big: number, bigUnit: string, small: number, smallUnit: string): string =>
  small === 0 ? `${big} ${bigUnit}` : `${big} ${bigUnit} ${small} ${smallUnit}`;

export const formatElapsed = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return joinUnits(hours, "h", minutes % 60, "min");
  return joinUnits(Math.floor(hours / 24), "d", hours % 24, "h");
};

// A run that stopped without finishing, such as one whose agent is gone, has no end to measure to.
const measureElapsed = (run: RunSummary, now: number): number | null => {
  if (run.completedAt === null && classifyRun(run) === "failed") return null;
  const end = run.completedAt === null ? now : Date.parse(run.completedAt);
  return end - Date.parse(run.startedAt);
};

export const describeElapsed = (run: RunSummary, now: number): string | null => {
  const elapsed = measureElapsed(run, now);
  return elapsed === null ? null : formatElapsed(elapsed);
};

export type RunSort = Readonly<{ by: "started" | "duration"; isAscending: boolean }>;

// A run whose duration is not known stands last either way; equal ones stand newest first.
export const sortRuns = (
  runs: readonly RunSummary[],
  { by, isAscending }: RunSort,
  now: number,
): readonly RunSummary[] => {
  const readValue = (run: RunSummary): number | null =>
    by === "started" ? Date.parse(run.startedAt) : measureElapsed(run, now);
  return runs
    .map((run) => ({ run, value: readValue(run) }))
    .toSorted((a, b) => {
      const byStart = b.run.startedAt.localeCompare(a.run.startedAt);
      if (a.value === null || b.value === null) {
        return Number(a.value === null) - Number(b.value === null) || byStart;
      }
      return (isAscending ? a.value - b.value : b.value - a.value) || byStart;
    })
    .map(({ run }) => run);
};

// 24-hour whatever the browser's locale, as every page writes a time.
export const formatClock = (at: Date): string =>
  [at.getHours(), at.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":");

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

const countDays = (from: Date, to: Date): number => {
  const [start, end] = [from, to].map((at) =>
    Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()),
  );
  return ((end ?? 0) - (start ?? 0)) / 86_400_000;
};

// The clock time today, with its weekday for the last six days and the days to come, and the date
// alone before that.
export const formatStart = (at: Date, now: Date): string => {
  const days = countDays(at, now);
  if (days === 0) return formatClock(at);
  if (days < 7) return `${WEEKDAYS[at.getDay()]} ${formatClock(at)}`;
  const date = `${at.getDate()} ${MONTHS[at.getMonth()]}`;
  return at.getFullYear() === now.getFullYear() ? date : `${date} ${at.getFullYear()}`;
};

const dateWithClock = (at: Date, day: string): string => `${day}, ${formatClock(at)}`;

// "14 Dec, 23:32", with the year when it is not this one.
export const formatMoment = (at: Date, now: Date): string => {
  const day = `${at.getDate()} ${MONTHS[at.getMonth()]}`;
  const isThisYear = at.getFullYear() === now.getFullYear();
  return dateWithClock(at, isThisYear ? day : `${day} ${at.getFullYear()}`);
};

// "Monday 14 December 2026, 23:32"
export const formatFullMoment = (at: Date): string => {
  const weekday = at.toLocaleDateString("en-GB", { weekday: "long" });
  const month = at.toLocaleDateString("en-GB", { month: "long" });
  return dateWithClock(at, `${weekday} ${at.getDate()} ${month} ${at.getFullYear()}`);
};

// When a message was written: "Today, 10:01", "Yesterday, 10:01" or "15 Dec, 23:32".
export const formatMessageTime = (at: Date, now: Date): string => {
  const days = countDays(at, now);
  if (days === 0) return dateWithClock(at, "Today");
  if (days === 1) return dateWithClock(at, "Yesterday");
  return formatMoment(at, now);
};

// The day and clock time in a schedule's own zone: "today" or "Mon 21 Dec", and "10:00".
export const formatZoned = (
  at: Date,
  now: Date,
  timeZone?: string,
): Readonly<{ day: string; time: string }> => {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const read = (moment: Date): Readonly<{ day: string; year: string; time: string }> => {
    const parts = Object.fromEntries(
      format.formatToParts(moment).map(({ type, value }) => [type, value]),
    );
    return {
      day: `${parts.weekday} ${parts.day} ${parts.month}`,
      year: `${parts.year}`,
      time: `${parts.hour}:${parts.minute}`,
    };
  };
  const { day, year, time } = read(at);
  const today = read(now);
  if (year !== today.year) return { day: `${day} ${year}`, time };
  return { day: day === today.day ? "today" : day, time };
};

// How long until a schedule's next run, in its largest unit.
export const formatUntil = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "due now";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours} h`;
  const days = Math.round(hours / 24);
  return days === 1 ? "in 1 day" : `in ${days} days`;
};

const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

// "0 10 * * 1" is "Mondays, 10:00"; null when the cron is not one time on a plain set of days.
export const describeCron = (cron: string): string | null => {
  const [, minute = "", hour = "", days = ""] =
    /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(cron) ?? [];
  if (minute === "") return null;
  const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (days === "*") return `Every day, ${time}`;
  if (days === "1-5") {
    const isNight = Number(hour) < 6 || Number(hour) >= 20;
    return `${isNight ? "Weeknights" : "Weekdays"}, ${time}`;
  }
  return `${DAYS[Number(days) % 7]}, ${time}`;
};

const capitalize = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

// "review-loop.code-review" reads "Code review".
export const humanizeStep = (path: string): string => {
  const words = path
    .slice(path.lastIndexOf(".") + 1)
    .replaceAll("-", " ")
    .replace(/\b(?:qa|pr|ci|api|ui)\b/g, (word) => word.toUpperCase());
  return capitalize(words);
};

// The step a person knows a run by: the loop while it is in one, else the step itself.
export const nameStep = (path: string, loop: string | null): string =>
  humanizeStep(loop !== null && `${path}.`.startsWith(`${loop}.`) ? loop : path);

// The steps still to come, in order. A loop that has not started is one of them, and one under way
// gives those left in its round.
export const listNextSteps = (steps: readonly Step[]): readonly Step[] =>
  steps.flatMap((step) => {
    if (step.type === "context") return [];
    if (step.status === "pending") return [step];
    return step.status === "running" ? listNextSteps(step.children) : [];
  });

// A step, and the round of the innermost loop around it; null outside a loop.
export type PlacedStep = Readonly<{ step: Step; round: number | null }>;

export const nameInRound = ({ step, round }: PlacedStep): string =>
  round === null ? humanizeStep(step.id) : `${humanizeStep(step.id)}, round ${round}`;

// Every step going on now. A loop between two of its steps stands for itself.
export const findRunningSteps = (
  steps: readonly Step[],
  round: number | null = null,
): readonly PlacedStep[] =>
  steps
    .filter(({ status }) => status === "running")
    .flatMap((step) => {
      const at = step.iteration ?? round;
      const inside = findRunningSteps(step.children, at);
      return inside.length > 0 ? inside : [{ step, round: at }];
    });

const placeLeaves = (steps: readonly Step[], round: number | null = null): readonly PlacedStep[] =>
  steps.flatMap((step) => {
    const past = step.rounds.flatMap(({ number, steps: ended }) => placeLeaves(ended, number));
    const inside = [...past, ...placeLeaves(step.children, step.iteration ?? round)];
    return inside.length > 0 ? inside : [{ step, round }];
  });

const NO_WORK: ReadonlySet<string> = new Set(["context", "loop"]);

// The step that ended last, in whichever round. A context step, such as a compact, is no work, and a
// loop is told by the steps inside it.
export const findLastFinished = (steps: readonly Step[]): PlacedStep | null =>
  placeLeaves(steps)
    .filter(({ step }) => !NO_WORK.has(step.type))
    .filter(({ step }) => step.status === "completed" || step.status === "failed")
    .toSorted((a, b) => (a.step.completedAt ?? "").localeCompare(b.step.completedAt ?? ""))
    .at(-1) ?? null;

const QUIET_MS = 10 * 60_000;

// How long ago the agent last wrote a line. Within the first minute it moves on in tens of seconds.
export const describeQuiet = (ms: number): Readonly<{ text: string; isQuiet: boolean }> => {
  if (ms >= QUIET_MS) return { text: `Nothing for ${formatElapsed(ms)}`, isQuiet: true };
  if (ms >= 60_000) return { text: `Active ${formatElapsed(ms)} ago`, isQuiet: false };
  const seconds = Math.floor(ms / 10_000) * 10;
  return { text: seconds <= 0 ? "Active just now" : `Active ${seconds} sec ago`, isQuiet: false };
};

const findStep = (steps: readonly Step[], path: string): Step | null =>
  steps.reduce<Step | null>(
    (found, step) => found ?? (step.path === path ? step : findStep(step.children, path)),
    null,
  );

// The engine's own words for a loop out of rounds, as stored on every run that ended so.
const OUT_OF_ROUNDS = /^\S+ ran (\d+) times and until never held$/;

const describeReason = (step: Step): string | null => {
  const rounds = step.reason?.match(OUT_OF_ROUNDS)?.[1];
  if (rounds === undefined) return step.reason;
  const limit = `${humanizeStep(step.id)} used up its ${rounds} ${rounds === "1" ? "round" : "rounds"}.`;
  const said = step.children.findLast(({ summary }) => summary !== null)?.summary ?? null;
  return said === null ? limit : `${limit} ${said}`;
};

// The stopped step's own words, else those of the loop or group around it.
const describeStopReason = (steps: readonly Step[], path: string): string | null => {
  const parts = path.split(".");
  return parts
    .map((_, i) => findStep(steps, parts.slice(0, parts.length - i).join(".")))
    .reduce<string | null>(
      (found, step) => found ?? (step === null ? null : describeReason(step)),
      null,
    );
};

// Why a run stopped, with the step inside a loop it stopped at: the run's own line names the loop.
export const describeStop = (
  { current, loop, round, result }: Pick<RunSummary, "current" | "loop" | "round" | "result">,
  steps: readonly Step[],
): Readonly<{ at: string | null; reason: string }> | null => {
  const reason = (current === null ? null : describeStopReason(steps, current)) ?? result;
  if (reason === null) return null;
  const isInside = current !== null && humanizeStep(current) !== nameStep(current, loop);
  return { at: isInside ? `${humanizeStep(current)}, round ${round}` : null, reason };
};

export type StepEnd = Readonly<{ at: string; text: string; failed: boolean }>;

// A loop is told by the steps inside it.
const listEnds = (steps: readonly Step[]): readonly StepEnd[] =>
  steps.flatMap((step) => {
    const inside = [...step.rounds.flatMap((round) => round.steps), ...step.children];
    if (inside.length > 0) return listEnds(inside);
    if (step.completedAt === null || step.type === "context") return [];
    if (step.status !== "completed" && step.status !== "skipped") return [];
    const end = `${humanizeStep(step.id)} step ${step.status === "completed" ? "done" : "skipped"}.`;
    const text = step.summary === null ? end : `${end} ${step.summary}`;
    return [{ at: step.completedAt, text, failed: false }];
  });

const describeFailure = (
  { current, loop, round }: Readonly<{ current: string }> & Pick<RunSummary, "loop" | "round">,
  stopped: Step | undefined,
): string => {
  const rounds = stopped?.maxRounds ? `${round} of ${stopped.maxRounds} rounds` : `round ${round}`;
  const after = round === null ? "" : ` after ${rounds}`;
  return `${nameStep(current, loop)} ended with status FAIL${after}. The run failed.`;
};

// What yok would say of a run as it went: each step as it ended, and, for a run that stopped, where.
export const listStepEnds = (
  steps: readonly Step[],
  run: Pick<RunSummary, "status" | "current" | "loop" | "round" | "completedAt"> | null,
): readonly StepEnd[] => {
  const isStopped = run?.status === "failed" || run?.status === "cancelled";
  const { current = null, completedAt = null, loop = null, round = null } = run ?? {};
  if (!isStopped || completedAt === null || current === null) {
    return listEnds(steps).toSorted((a, b) => a.at.localeCompare(b.at));
  }
  const place = steps.findIndex(({ path }) => `${current}.`.startsWith(`${path}.`));
  const ends = listEnds(place === -1 ? steps : steps.slice(0, place + 1));
  const failed = run?.status === "failed";
  const text = failed
    ? describeFailure({ current, loop, round }, steps[place])
    : `The run was cancelled at ${nameStep(current, loop)}.`;
  return [...ends.toSorted((a, b) => a.at.localeCompare(b.at)), { at: completedAt, text, failed }];
};

export const describeBlocker = (blocker: Blocker): string => {
  switch (blocker.reason) {
    case "approval":
      return `${blocker.details.file.split("/").at(-1)} is ready for you to approve`;
    case "question":
      return blocker.details.questions[0]?.question ?? "The agent asked a question";
    case "stuck":
      return "The agent stopped making progress";
    case "agent-error":
      return "The agent hit an error and stopped";
    case "trigger":
      return "Waiting for you to merge its pull request";
    case "run-request":
      return `The agent asks to start a ${blocker.details.workflow} run`;
    case "usage-limit":
    case "api-error":
      return `Paused, resumes ${formatClock(new Date(blocker.details.resumeAt))}`;
  }
};

// What went wrong in the agent's own words, for a page to show as text beside describeBlocker's.
export const readBlockerError = (blocker: Blocker | null): string | null => {
  switch (blocker?.reason) {
    case "agent-error":
      return blocker.details.message ?? blocker.details.error;
    case "stuck":
      return blocker.details.message;
    case "api-error":
      return blocker.details.error;
    default:
      return null;
  }
};

export const waitsForMerge = ({ blocker }: Pick<RunSummary, "blocker">): boolean =>
  blocker?.reason === "trigger";

export const describeStatus = (run: Pick<RunSummary, "status" | "blocker">): string => {
  if (waitsForMerge(run)) return "Waiting for merge";
  return classifyRun(run) === "paused" && run.blocker !== null
    ? describeBlocker(run.blocker)
    : capitalize(RUN_STATUS_WORDS[run.status]);
};

// What happens to a message for the agent now, said beside the box it is written in.
export const describeMessageUse = ({
  status,
  blocker,
}: Pick<RunSummary, "status" | "blocker">): string => {
  if (status === "gone") {
    return "The agent isn't running. It sees your message once the run is resumed.";
  }
  if (status === "starting") return "The agent is starting. It will see your message soon.";
  if (status === "running") return "The agent is working. It will see your message right away.";
  if (status === "missing" || status === "unreadable") return "";
  if (status !== "blocked") {
    return "This run is finished. You can ask questions, but not request changes.";
  }
  switch (blocker?.reason) {
    case "trigger":
      return "Ask a question or request a change. Changes wait until you press Start.";
    case "approval":
      return "The agent needs your approval. Approve, or say what to change.";
    case "question":
      return "The agent asked you a question. It sees your message after you answer.";
    case "usage-limit":
    case "api-error":
      return "The agent is paused and goes on by itself. It sees your message then.";
    default:
      return "The agent stopped. Your message goes to its session.";
  }
};

// The step a run is on, with the round of its loop.
export const describePosition = ({
  current,
  loop,
  round,
}: Pick<RunSummary, "current" | "loop" | "round">): string => {
  if (current === null) return "Between steps";
  const step = nameStep(current, loop);
  return round === null ? step : `${step}, round ${round}`;
};

// Claude Code records a session's whole cost, its subagents included; Codex records none.
export const sumCosts = (sessions: readonly Pick<SessionSummary, "cost">[]): number | null => {
  const costs = sessions.flatMap(({ cost }) => (cost == null ? [] : [cost.totalUsd]));
  return costs.length === 0 ? null : costs.reduce((sum, cost) => sum + cost, 0);
};

export const describeChecks = (
  checks: readonly PRCheck[],
): Readonly<{ state: RunState | "none"; text: string }> => {
  if (checks.length === 0) return { state: "none", text: "No CI checks" };
  const count = (state: PRCheck["state"]): number =>
    checks.filter((check) => check.state === state).length;
  const [failed, running, skipped] = [count("failed"), count("pending"), count("skipped")];
  const passed = `${count("passed")} of ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed`;
  const others = [
    [failed, "failed"],
    [running, "running"],
    [skipped, "skipped"],
  ] as const;
  const text = [passed, ...others.flatMap(([n, word]) => (n === 0 ? [] : [`${n} ${word}`]))];
  if (failed > 0) return { state: "failed", text: text.join(", ") };
  return { state: running > 0 ? "running" : "done", text: text.join(", ") };
};

const MERGE_WORDS = {
  ready: ["done", "Ready to merge"],
  conflicts: ["failed", "Has conflicts"],
  review: ["needs", "Needs a review"],
  "changes-requested": ["needs", "Changes requested"],
  behind: ["needs", "Behind its base branch"],
  blocked: ["needs", "Can't be merged yet"],
  unknown: ["none", "Open"],
} as const satisfies Record<PRStatus["merge"], readonly [RunState | "none", string]>;

export type Said = Readonly<{ state: RunState | "none"; text: string }>;

// What to know about a pull request: that it is in, else what holds it back.
export const describePullRequest = ({ state, draft, merge, checks }: PRStatus): Said => {
  if (state === "merged") return { state: "done", text: "Merged" };
  if (state === "closed") return { state: "cancelled", text: "Closed" };
  if (draft) return { state: "none", text: "Draft" };
  const count = (wanted: PRCheck["state"]): number =>
    checks.filter((check) => check.state === wanted).length;
  const [failed, pending] = [count("failed"), count("pending")];
  const stops = [
    ...(merge === "conflicts" ? [MERGE_WORDS.conflicts[1]] : []),
    ...(failed > 0 ? [`${failed} ${failed === 1 ? "check" : "checks"} failed`] : []),
  ];
  if (stops.length > 0) return { state: "failed", text: stops.join(", ") };
  if (pending > 0) {
    return { state: "running", text: `${pending} of ${checks.length} checks still running` };
  }
  const [mark, text] = MERGE_WORDS[merge];
  return { state: mark, text };
};

// Whether GitHub still works out if an open pull request can be merged. It never does for a draft.
export const isUndecided = ({ state, draft, merge }: PRStatus): boolean =>
  state === "open" && !draft && merge === "unknown";

// What the box that confirms a merge says. ready: it can go out. unsure: GitHub gave no answer in
// time, so the person may try.
export type MergeAnswer = Readonly<
  { kind: "ready" } | { kind: "held" | "checking" | "unsure"; text: string }
>;

export const describeConflict = (base: string): string => `Conflicts with ${base}`;

// status is null when it could not be read. isLate: it was asked for long enough.
export const answerMerge = (
  status: PRStatus | null,
  { base, isLate }: Readonly<{ base: string; isLate: boolean }>,
): MergeAnswer => {
  const merge = status?.merge ?? "unknown";
  if (merge === "ready") return { kind: "ready" };
  if (merge === "conflicts") return { kind: "held", text: describeConflict(base) };
  if (merge !== "unknown") return { kind: "held", text: MERGE_WORDS[merge][1] };
  if (!isLate) return { kind: "checking", text: "Checking…" };
  return { kind: "unsure", text: "Could not tell whether it can be merged" };
};

const PULLS_EVERY_MS = 60_000;
const UNDECIDED_AGAIN_MS = 5_000;

// How long until the pull requests are read again, after UNDECIDED reads in a row that found GitHub
// still working one out. It can stay so for good, so each wait is longer.
export const nextPullRead = (undecided: number): number =>
  undecided === 0
    ? PULLS_EVERY_MS
    : Math.min(UNDECIDED_AGAIN_MS * 2 ** (undecided - 1), PULLS_EVERY_MS);

export const describeNeed = (blocker: Blocker): string =>
  blocker.reason === "approval"
    ? `approve ${blocker.details.file.split("/").at(-1)}`
    : NEED_WORDS[blocker.reason];

// The run's one status on its own page. pulls: where each of its pull requests stands, or null
// until every one is known.
export const describeHeadline = (
  run: Pick<RunSummary, "status" | "blocker" | "current" | "loop" | "round" | "isMarkedMerged">,
  pulls: readonly PRStatus[] | null,
): Said => {
  const state = classifyRun(run);
  const { blocker, current, loop, status } = run;
  if (waitsForMerge(run)) return { state, text: describeStatus(run) };
  if (state === "needs" && blocker !== null) {
    return { state, text: `Blocked: ${describeNeed(blocker)}` };
  }
  if (state === "running" && current !== null) {
    return { state, text: `Running: ${describePosition(run)}` };
  }
  if ((status === "failed" || status === "cancelled") && current !== null) {
    return { state, text: `${describeStatus(run)} at ${nameStep(current, loop)}` };
  }
  if (status === "completed" && run.isMarkedMerged) return { state, text: "Merged" };
  if (status !== "completed" || pulls === null) return { state, text: describeStatus(run) };
  if (pulls.some((pull) => pull.state === "open"))
    return { state: "needs", text: "Pending review" };
  const isMerged = pulls.some((pull) => pull.state === "merged");
  return { state, text: isMerged ? "Merged" : describeStatus(run) };
};

export const BLOCKER_WORDS: Readonly<Record<Blocker["reason"], string>> = {
  approval: "Approve",
  question: "Question",
  stuck: "Stuck",
  "agent-error": "Agent error",
  "usage-limit": "Usage limit",
  "api-error": "API error",
  trigger: "Merge",
  "run-request": "Start run",
};

// What a blocked run waits for, after "Blocked: ".
const NEED_WORDS: Readonly<Record<Exclude<Blocker["reason"], "approval">, string>> = {
  question: "question",
  stuck: "agent stuck",
  "agent-error": "agent error",
  "usage-limit": "usage limit",
  "api-error": "API error",
  trigger: "merge",
  "run-request": "a run to start",
};

// A list has room for a few words; a longer reason stands on the run's page.
const SHORT_REASON = 40;

const LIST_REASONS: Readonly<Record<Blocker["reason"], string>> = {
  approval: "Approval",
  question: "Question",
  stuck: "Stuck",
  "agent-error": "Error",
  "usage-limit": "Usage limit",
  "api-error": "API error",
  trigger: "Merge",
  "run-request": "Start run",
};

// A run's state in the list, with the reason one that stands still does.
export const labelRun = (run: Pick<RunSummary, "status" | "blocker">): string => {
  const state = classifyRun(run);
  if ((state !== "needs" && state !== "paused") || waitsForMerge(run)) return describeStatus(run);
  const word = state === "needs" ? "Blocked" : "Paused";
  return run.blocker === null ? word : `${word}: ${LIST_REASONS[run.blocker.reason]}`;
};

const describeWait = (blocker: Blocker, now: number): string => {
  if (blocker.reason === "usage-limit" || blocker.reason === "api-error") {
    return `resumes ${formatClock(new Date(blocker.details.resumeAt))}`;
  }
  return formatElapsed(now - Date.parse(blocker.since));
};

const describeDetail = ({ status, blocker, round, result }: RunSummary, now: number): string => {
  if (blocker !== null) return describeWait(blocker, now);
  if (round !== null) return `round ${round}`;
  const isStopped = status === "failed" || status === "cancelled";
  return isStopped && result !== null && result.length <= SHORT_REASON ? result : "";
};

// The line under a run's state in the list: its stage, then how long it waits, when it goes on, its
// round or why it stopped. Empty when there is nothing to say.
export const describeActivity = (run: RunSummary, now: number): string => {
  const state = classifyRun(run);
  if (state === "starting") return "Setting up the session";
  if (state === "done") return "";
  const at = run.blocker?.node ?? run.current;
  if (state === "running" && at === null) return "Between steps";
  const stage = at === null ? "" : nameStep(at, run.loop);
  return [stage, describeDetail(run, now)].filter((part) => part !== "").join(" · ");
};

const AGO_UNITS = [
  ["year", 365 * 24 * 60],
  ["month", 30 * 24 * 60],
  ["day", 24 * 60],
  ["hour", 60],
  ["minute", 1],
] as const;

// "12m": formatDuration with no seconds after the first minute
export const formatAge = (ms: number): string => formatDuration(ms).replace(/m \d\ds$/, "m");

// "2 hours ago"
export const formatAgo = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  const unit = AGO_UNITS.find(([, size]) => minutes >= size);
  if (unit === undefined) return "just now";
  const [word, size] = unit;
  const count = Math.floor(minutes / size);
  return `${count} ${word}${count === 1 ? "" : "s"} ago`;
};

const ROWS_A_PAGE = 20;
// Which of TOTAL rows page ASKED shows. A page past the end, after rows went away, is the last one.
export const cutPage = (
  total: number,
  asked: number,
): Readonly<{ page: number; last: number; start: number; end: number; words: string }> => {
  const last = Math.max(1, Math.ceil(total / ROWS_A_PAGE));
  const page = Math.min(asked, last);
  const start = (page - 1) * ROWS_A_PAGE;
  const end = Math.min(start + ROWS_A_PAGE, total);
  return { page, last, start, end, words: `${start + 1} to ${end} of ${total}` };
};

// The line under a list cut into pages: which of its rows show, and the buttons to the page before
// and the one after. TURN gets how many pages to go.
export const createPager = (label: string, turn: (by: -1 | 1) => void): HTMLElement => {
  const createButton = (name: string, by: -1 | 1): HTMLButtonElement => {
    const button = document.createElement("button");
    Object.assign(button, { type: "button", className: "button", id: name.toLowerCase() });
    button.textContent = name;
    button.dataset.key = name;
    button.addEventListener("click", () => turn(by));
    return button;
  };
  const range = Object.assign(document.createElement("span"), { id: "range" });
  const pager = document.createElement("nav");
  Object.assign(pager, { id: "pager", className: "pager", hidden: true });
  pager.setAttribute("aria-label", label);
  pager.append(range, createButton("Previous", -1), createButton("Next", 1));
  return pager;
};

export const updatePager = (
  pager: HTMLElement,
  { page, last, words }: ReturnType<typeof cutPage>,
): void => {
  const [range, previous, next] = pager.children;
  pager.hidden = last === 1;
  if (range !== undefined) range.textContent = words;
  previous?.toggleAttribute("disabled", page === 1);
  next?.toggleAttribute("disabled", page === last);
};

type SteppedRun = Pick<RunSummary, "status" | "blocker" | "steps" | "current">;
export type StepCell = "done" | "now" | "todo";

// The step a run is at, counted from 1. With no known place, a step that failed or was cancelled is
// already among the finished ones, unless it was cancelled inside a loop or group, which stays running.
const findPosition = ({ status, steps, current }: SteppedRun): number => {
  if (steps.stoppedAt !== null) return steps.stoppedAt;
  if (status === "completed") return steps.total ?? steps.done;
  const isCounted =
    status === "failed" || (status === "cancelled" && current !== null && !current.includes("."));
  const position = Math.max(1, isCounted ? steps.done : steps.done + 1);
  return steps.total === null ? position : Math.min(position, steps.total);
};

const pickCell = (state: RunState, at: number, position: number): StepCell => {
  if (state === "done" || at < position) return "done";
  return at === position && state !== "cancelled" ? "now" : "todo";
};

export const stepCells = (run: SteppedRun): readonly StepCell[] => {
  const position = findPosition(run);
  const state = classifyRun(run);
  // a run that is starting on a workflow nobody could read has no step to draw
  const known = run.status === "starting" ? 0 : position;
  return Array.from({ length: run.steps.total ?? known }, (_, index) =>
    pickCell(state, index + 1, position),
  );
};

// The steps behind a run: one that ran after the run had stopped, such as the retro, is none of them.
export const countDone = (
  steps: readonly Pick<Step, "status">[],
  stoppedAt: number | null,
): number =>
  stoppedAt === null
    ? steps.filter(({ status }) => !["pending", "running", "failed"].includes(status)).length
    : stoppedAt - 1;

export const describeSteps = (run: SteppedRun): string => {
  const { done, total } = run.steps;
  const count = total ?? done;
  if (classifyRun(run) === "done" || (done === 0 && run.current === null)) {
    return count === 0 ? "" : `${count} ${count === 1 ? "step" : "steps"}`;
  }
  if (total === null) return `Step ${findPosition(run)}`;
  return `Step ${findPosition(run)} of ${total}`;
};

// 24×24 line icons.
type ChangedFile = Readonly<{ path: string; additions: number; deletions: number }>;

const countChanged = (files: readonly ChangedFile[]): number =>
  files.reduce((sum, { additions, deletions }) => sum + additions + deletions, 0);

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);

export type FileTree<T> = Readonly<{
  // the folder's path from the top, "" for the top itself
  path: string;
  // what to call it inside its parent: "orders/", or "packages/server/" for a chain of folders that
  // each hold one folder and nothing else
  name: string;
  folders: readonly FileTree<T>[];
  files: readonly T[];
}>;

// The biggest change first: folders by their changed lines, and files the same within one.
export const buildFileTree = <T extends ChangedFile>(
  files: readonly T[],
  path = "",
  name = "",
): FileTree<T> => {
  const here = files.filter((file) => folderOf(file.path) === path);
  const inside = files.filter((file) => folderOf(file.path) !== path);
  const groups = [
    ...Map.groupBy(inside, (file) => file.path.slice(0, file.path.indexOf("/", path.length) + 1)),
  ];
  const [only] = groups;
  if (path !== "" && here.length === 0 && groups.length === 1 && only !== undefined) {
    return buildFileTree(files, only[0], name + only[0].slice(path.length));
  }
  return {
    path,
    name,
    folders: groups
      .toSorted(([a, one], [b, two]) => countChanged(two) - countChanged(one) || a.localeCompare(b))
      .map(([folder, held]) => buildFileTree(held, folder, folder.slice(path.length))),
    files: here.toSorted(
      (a, b) => countChanged([b]) - countChanged([a]) || a.path.localeCompare(b.path),
    ),
  };
};

// Every file in the order the tree shows them.
export const listTreeFiles = <T>({ folders, files }: FileTree<T>): readonly T[] => [
  ...folders.flatMap(listTreeFiles),
  ...files,
];

// What a person looks for in a repository's code. isExact: capitals count; isRegex: a pattern.
export type CodeQuery = Readonly<{ text: string; isExact: boolean; isRegex: boolean }>;

// The paths that hold TEXT, whatever its capitals: the changed files first, then those whose own
// name holds it, not only their folder's.
export const findPaths = (
  paths: readonly string[],
  text: string,
  changed: ReadonlySet<string>,
): readonly string[] => {
  const wanted = text.toLowerCase();
  const rank = (path: string): number =>
    (changed.has(path) ? 0 : 2) +
    (path
      .slice(path.lastIndexOf("/") + 1)
      .toLowerCase()
      .includes(wanted)
      ? 0
      : 1);
  return paths
    .filter((path) => path.toLowerCase().includes(wanted))
    .toSorted((a, b) => rank(a) - rank(b) || a.localeCompare(b));
};

// The pattern that marks the found words on the page, or null for one that only git's own regular
// expressions know: its lines show unmarked.
const readPattern = ({ text, isExact, isRegex }: CodeQuery): RegExp | null => {
  try {
    return new RegExp(isRegex ? text : RegExp.escape(text), isExact ? "g" : "gi");
  } catch {
    return null;
  }
};

type FoundPiece = Readonly<{ text: string; isFound: boolean }>;

// TEXT in pieces, each what was looked for or what stands between.
export const markWords = (text: string, query: CodeQuery): readonly FoundPiece[] => {
  const pattern = readPattern(query);
  const finds =
    pattern === null ? [] : [...text.matchAll(pattern)].filter(([found]) => found !== "");
  const ends = [0, ...finds.map((find) => find.index + find[0].length)];
  return [
    ...finds.flatMap((find, at) => [
      { text: text.slice(ends[at], find.index), isFound: false },
      { text: find[0], isFound: true },
    ]),
    { text: text.slice(ends.at(-1)), isFound: false },
  ].filter((piece) => piece.text !== "");
};

const LEAD = 12;

// A found line for the narrow list: without its indent, and one whose first find is far along starts
// a little before it.
export const splitFound = (line: string, query: CodeQuery): readonly FoundPiece[] => {
  const pattern = readPattern(query);
  const bare = line.trim();
  const first = pattern === null ? -1 : bare.search(pattern);
  return markWords(first > LEAD * 2 ? `…${bare.slice(first - LEAD)}` : bare, query);
};

// The commits that are on GitHub, from the newest pushed one down. COMMITS come newest first.
export const listPushed = (
  commits: readonly Readonly<{ sha: string }>[],
  pushed: string | null,
): ReadonlySet<string> => {
  const newest = commits.findIndex(({ sha }) => sha === pushed);
  return new Set(newest === -1 ? [] : commits.slice(newest).map(({ sha }) => sha));
};

// Which lines of each side a block of changes holds, and where the patch keeps them among all the
// lines it has of that side.
export type PatchHunk = Readonly<
  Record<`${"addition" | "deletion"}${"Start" | "Count" | "LineIndex"}`, number>
>;
type PatchLines = Readonly<{
  // the patch alone, and not yet the two whole files
  isPartial: boolean;
  hunks: readonly PatchHunk[];
  additionLines: readonly string[];
  deletionLines: readonly string[];
}>;

const readSide = (hunk: PatchHunk, side: CodePlace["side"]) =>
  side === "old"
    ? { start: hunk.deletionStart, count: hunk.deletionCount, at: hunk.deletionLineIndex }
    : { start: hunk.additionStart, count: hunk.additionCount, at: hunk.additionLineIndex };

const readLine = (diff: PatchLines, side: CodePlace["side"], line: number): string | undefined => {
  const lines = side === "old" ? diff.deletionLines : diff.additionLines;
  if (!diff.isPartial) return lines[line - 1];
  const held = diff.hunks
    .map((hunk) => readSide(hunk, side))
    .find(({ start, count }) => line >= start && line < start + count);
  return held && lines[held.at + line - held.start];
};

// The picked lines as they read on screen, null for one that a folded part of the changes holds. SHOWN
// is a file's text, or its changes. The server refuses the lines when the code has changed since.
export const readPicked = (
  { side, startLine, line }: CodePlace,
  shown: string | PatchLines | undefined,
): readonly (string | null)[] => {
  if (line === null) return [];
  const first = startLine ?? line;
  const lines = typeof shown === "string" ? shown.split("\n") : null;
  return Array.from({ length: line - first + 1 }, (_, index) => {
    const at = first + index;
    const text = typeof shown === "object" ? readLine(shown, side, at) : lines?.[at - 1];
    return text?.replace(/\r?\n?$/, "") ?? null;
  });
};

// GitHub takes a comment on the lines of a change, in a file that is there as it is here. hunks: the
// file's changes, null for a file without any. moves: null when nothing is known of the pull request.
export const isOnGitHub = (
  { path, side, startLine, line }: CodePlace,
  {
    hunks,
    moves,
  }: Readonly<{ hunks: readonly PatchHunk[] | null; moves: PullDrift["moves"] | null }>,
): boolean => {
  if (hunks === null || moves === null) return false;
  if (moves.some(([from, { path: to }]) => from === path || to === path)) return false;
  if (line === null) return true;
  return hunks
    .map((hunk) => readSide(hunk, side))
    .some(({ start, count }) => (startLine ?? line) >= start && line < start + count);
};

const ICONS = {
  arrow: '<path d="M6 9l6 6 6-6"/>',
  ask: '<path d="M4 12l16-8-6 16-3-7z"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  comment: '<path d="M4 5h16v11H9l-5 4z"/>',
  copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="1.5"/><path d="M15.5 8.5V4a.5.5 0 0 0-.5-.5H4a.5.5 0 0 0-.5.5v11a.5.5 0 0 0 .5.5h4.5"/>',
  delete: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
  folder: '<path d="M3 6.5h6l2 2.5h10V19H3z"/>',
  large: '<path d="M14 5h5v5M19 5l-6 6M10 19H5v-5M5 19l6-6"/>',
  link: '<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.7-5.7l-1.3 1.3M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.7 5.7l1.3-1.3"/>',
  pull: '<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M6 8.2v7.6M18 15.8V10a3 3 0 0 0-3-3h-3"/>',
  resume: '<path d="M8 5.5l10 6.5-10 6.5z"/>',
  retry: '<path d="M4.5 12a7.5 7.5 0 1 0 2.6-5.7M4.5 4v4.5H9"/>',
  round: '<path d="M17 4l3 3-3 3M20 7H8a4 4 0 0 0-4 4M7 20l-3-3 3-3M4 17h12a4 4 0 0 0 4-4"/>',
  shut: '<path d="M5 6l6 6-6 6M12 6l6 6-6 6"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11"/>',
  terminal: '<path d="M4 6l6 6-6 6M12 18h8"/>',
} as const;
type IconName = keyof typeof ICONS;

export const iconSvg = (name: IconName): string =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

export const lineIcon = (name: IconName): DocumentFragment => {
  const template = document.createElement("template");
  template.innerHTML = iconSvg(name);
  return template.content;
};

// How long a copy button says what came of a press. viewer.html and plan-page.html, which import
// nothing, repeat it.
export const COPIED_MS = 1500;

// Copies TEXT, which LABEL names for a screen reader, and says beside itself whether it did. A page
// served over plain http from another machine has no clipboard to write to.
export const createCopyButton = (text: string, label: string): HTMLButtonElement => {
  const button = document.createElement("button");
  const clear = (): void => {
    button.dataset.tip = "Copy";
    delete button.dataset.state;
  };
  Object.assign(button, { type: "button", className: "copy", innerHTML: iconSvg("copy") });
  button.setAttribute("aria-label", `Copy ${label}`);
  clear();
  button.addEventListener("click", async () => {
    const written =
      navigator.clipboard?.writeText(text) ?? Promise.reject(new Error("no clipboard"));
    const isCopied = await written.then(
      () => true,
      () => false,
    );
    button.dataset.tip = isCopied ? "Copied" : "Could not copy";
    button.dataset.state = isCopied ? "copied" : "failed";
    setTimeout(clear, COPIED_MS);
  });
  return button;
};

// A pull request's link; the number alone where its repository is plain.
export const pullLink = (
  { repo, number, url }: RunPullRequest,
  isRepoShown = true,
): HTMLAnchorElement => {
  const part = (className: string, text: string): HTMLElement => {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    return span;
  };
  const link = document.createElement("a");
  link.className = "pull";
  Object.assign(link, {
    href: url,
    target: "_blank",
    rel: "noopener",
    title: `${repo} #${number}`,
  });
  link.setAttribute("aria-label", `Pull request ${repo} #${number}`);
  link.append(
    lineIcon("pull"),
    ...(isRepoShown ? [part("repo", repo.split("/").at(-1) ?? repo)] : []),
    part("number", `#${number}`),
  );
  return link;
};

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: readonly (Node | string)[]
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
};

// 16×16 line marks, coloured by the state in theme.css. none is for what has not happened yet.
const MARKS: Readonly<Record<RunState | "none" | "skipped", string>> = {
  needs: '<path d="M8 1.6 14.4 8 8 14.4 1.6 8z" class="solid"/>',
  paused: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
  running: '<circle cx="8" cy="8" r="5.6"/><circle cx="8" cy="8" r="2.1" class="solid"/>',
  starting: '<circle cx="8" cy="8" r="5.6" stroke-dasharray="2.6 2.6"/>',
  done: '<path d="M3 8.6l3.2 3.2L13 4.8"/>',
  cancelled: '<circle cx="8" cy="8" r="5.6"/><path d="M4.2 11.8l7.6-7.6"/>',
  none: '<circle cx="8" cy="8" r="5.6"/>',
  // a step only; a run is never skipped
  skipped: '<path d="M3.5 8h9"/>',
  failed: '<path d="M4 4l8 8M12 4l-8 8"/>',
};

export const statusMark = (state: keyof typeof MARKS, text: string): HTMLElement => {
  const mark = document.createElement("span");
  mark.className = "mark";
  mark.dataset.state = state;
  mark.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${MARKS[state]}</svg>`;
  mark.append(text);
  return mark;
};

export const cellBar = (cells: readonly StepCell[], label: string): HTMLElement => {
  const bar = document.createElement("div");
  bar.className = "stepbar";
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", label);
  bar.append(
    ...cells.map((cell) => {
      const span = document.createElement("span");
      span.className = cell;
      return span;
    }),
  );
  return bar;
};

export const stepBar = (run: RunSummary): HTMLElement => {
  const cells = stepCells(run);
  const done = cells.filter((cell) => cell === "done").length;
  const bar = cellBar(cells, `${done} of ${run.steps.total ?? "an unknown number of"} steps done`);
  bar.dataset.state = classifyRun(run);
  return bar;
};

// Whether a pull request's link belongs to a repository of the run's workspace. The link names it as
// its host does, OWNER/NAME; the workspace's key is a cleaned name, so it stands in only for a run
// that did not store the host's.
export const isLinkFor = (
  link: Pick<RunPullRequest, "repo">,
  { repo, remote }: Pick<RepoChanges, "repo" | "remote">,
): boolean => {
  const linked = link.repo.toLowerCase();
  if (remote !== null) return linked === remote.toLowerCase();
  return linked.split("/").at(-1) === repo.toLowerCase();
};

// A redraw that would change nothing leaves the page alone, so focus and a text selection stay.
export const replaceIfChanged = (host: HTMLElement, children: readonly Node[]): void => {
  const drawn = host.cloneNode(false) as HTMLElement;
  drawn.append(...children);
  if (!host.isEqualNode(drawn)) host.replaceChildren(...drawn.childNodes);
};

export type Notice = Readonly<{
  title: string;
  body?: string;
  // an address, followed as any link is
  button?: Readonly<{ text: string; link: string }>;
  // milliseconds, or until its button or its × is pressed
  duration?: number | "until-handled";
  // a notice takes the place of the one that has the same key
  key?: string;
}>;

const NOTICE_MS = 5000;
const NOTICES_AT_MOST = 3;
let focusBeforeNotice: HTMLElement | null = null;

// A modal dialog takes every press outside it, so the notices stand in the one that is open.
const liftNotices = (stack: HTMLElement): void => {
  const home = document.querySelector("dialog:modal") ?? document.body;
  if (stack.parentElement !== home) home.append(stack);
};

// A screen reader says only what is added to a live region that is already there, so mountFrame
// puts it on the page before the first notice.
const noticeStack = (): HTMLElement => {
  const known = document.querySelector<HTMLElement>("#notices");
  if (known !== null) return known;
  const stack = document.createElement("div");
  stack.id = "notices";
  stack.setAttribute("aria-live", "polite");
  // a press leaves the keyboard's focus, and its caret, where they are
  stack.addEventListener("mousedown", (event) => event.preventDefault());
  stack.addEventListener("focusin", ({ relatedTarget }) => {
    if (relatedTarget instanceof HTMLElement && !stack.contains(relatedTarget)) {
      focusBeforeNotice = relatedTarget;
    }
  });
  for (const name of ["toggle", "close"]) {
    document.addEventListener(name, () => liftNotices(stack), true);
  }
  liftNotices(stack);
  return stack;
};

const removeNotice = (notice: Element): void => {
  const hadFocus = notice.contains(document.activeElement);
  notice.remove();
  if (hadFocus) focusBeforeNotice?.focus({ preventScroll: true });
};

const removeLater = (notice: Element, ms: number): void => {
  setTimeout(() => {
    if (notice.matches(":hover, :focus-within")) removeLater(notice, 1000);
    else removeNotice(notice);
  }, ms);
};

export const closeNotice = (key: string): void => {
  for (const notice of document.querySelectorAll<HTMLElement>(".notice")) {
    if (notice.dataset.key === key) removeNotice(notice);
  }
};

const drawNotice = ({ title, body, button, key }: Notice): HTMLElement => {
  const notice = document.createElement("div");
  notice.className = "notice";
  if (key !== undefined) notice.dataset.key = key;
  const line = (className: string, text: string): HTMLElement =>
    Object.assign(document.createElement("p"), { className, textContent: text });
  const close = document.createElement("button");
  Object.assign(close, { type: "button", className: "notice-close", title: "Close" });
  close.setAttribute("aria-label", "Close");
  close.append(lineIcon("close"));
  close.onclick = () => removeNotice(notice);
  notice.append(line("notice-title", title));
  if (body !== undefined) notice.append(line("notice-body", body));
  if (button !== undefined) {
    const link = document.createElement("a");
    Object.assign(link, { className: "button", href: button.link, textContent: button.text });
    link.onclick = () => removeNotice(notice);
    notice.append(link);
  }
  notice.append(close);
  return notice;
};

// Says something in the corner of the page, over whatever is open there.
export const notify = (notice: Notice): void => {
  const { key, duration = NOTICE_MS } = notice;
  const stack = noticeStack();
  if (key !== undefined) closeNotice(key);
  const drawn = drawNotice(notice);
  stack.append(drawn);
  for (const old of [...stack.children].slice(0, -NOTICES_AT_MOST)) removeNotice(old);
  if (duration !== "until-handled") removeLater(drawn, duration);
};

// What the pages remember in this browser. Each choice has a key of its own, so two tabs do not
// write over each other's and one bad value spoils one choice.
export const SAVED = {
  start: "yok:start",
  project: "yok:project",
  person: "yok:person",
  files: "yok-viewer:files",
  sessionTools: "yok-viewer:session-tools",
  panel: "yok-viewer:panel",
  commentsWidth: "yok-viewer:comments-width",
  diffStyle: "yok-viewer:diff-style",
  filesWidth: "yok-viewer:files-width",
  prTab: "yok-viewer:pr-tab",
  mergeMethod: "yok-viewer:merge-method",
  chatArtifacts: "yok:chat-artifacts",
} as const;
type SavedKey = (typeof SAVED)[keyof typeof SAVED] | `yok-viewer:pull-request:${string}`;

// A browser can block storage, and then nothing is saved.
export const readSaved = (key: SavedKey): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

export const save = (key: SavedKey, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
};

// The choices of the last run started on Home, with the last workflow of each project.
export type SavedStart = Readonly<{
  project: string;
  workflows: Readonly<Record<string, string>>;
  interaction: boolean;
}>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSavedStart = (value: unknown): value is SavedStart =>
  isRecord(value) &&
  typeof value.project === "string" &&
  typeof value.interaction === "boolean" &&
  isRecord(value.workflows) &&
  Object.values(value.workflows).every((workflow) => typeof workflow === "string");

export const parseStart = (text: string | null): SavedStart | null => {
  try {
    const start: unknown = JSON.parse(text ?? "null");
    return isSavedStart(start) ? start : null;
  } catch {
    return null;
  }
};

// Whether the page opens on the saved choices: only when its address holds none of FILTERS. One that
// does marks its history entry, or clearing its filters and reloading would bring the saved ones in.
export const opensOnSaved = (filters: readonly string[]): boolean => {
  if (history.state?.hasOwnFilters === true) return false;
  const given = new URLSearchParams(location.search);
  if (!filters.some((name) => given.has(name))) return true;
  history.replaceState({ ...history.state, hasOwnFilters: true }, "");
  return false;
};

const writeProject = (project: string): void => {
  const url = new URL(location.href);
  if (project === "") url.searchParams.delete("project");
  else url.searchParams.set("project", project);
  history.replaceState(history.state, "", url);
};

// Fills a Project menu, on the saved project when isOnSaved and else on the address's own. It keeps
// the choice in the page's address, so it survives a reload and can be shared. onChange also gets the
// first choice; an empty string is every project, which a name that is not a project counts as.
export const mountProjectMenu = async (
  select: HTMLSelectElement,
  isOnSaved: boolean,
  onChange: (project: string) => void,
): Promise<void> => {
  const asked = isOnSaved
    ? readSaved(SAVED.project)
    : new URLSearchParams(location.search).get("project");
  const res = await fetchWhenUp("/api/projects");
  const { projects }: Readonly<{ projects: readonly Readonly<{ name: string }>[] }> = res.ok
    ? await res.json()
    : { projects: [] };
  const names = projects.map(({ name }) => name).toSorted((a, b) => a.localeCompare(b));
  select.replaceChildren(
    new Option("All projects", ""),
    ...names.map((name) => new Option(name, name)),
  );
  select.value = asked !== null && names.includes(asked) ? asked : "";
  if (isOnSaved) writeProject(select.value);
  select.addEventListener("change", () => {
    save(SAVED.project, select.value || null);
    writeProject(select.value);
    onChange(select.value);
  });
  onChange(select.value);
};

const BADGE_POLL_MS = 15_000;
let badgeTimer: ReturnType<typeof setInterval> | undefined;

const drawBadge = (runs: readonly RunSummary[], me: string | null): void => {
  const badge = document.querySelector<HTMLElement>("#needsBadge");
  if (badge === null) return;
  const count = runs.filter((run) => isWaitingOnMe(run, me)).length;
  badge.hidden = count === 0;
  badge.textContent = String(count);
  badge.setAttribute("aria-label", count === 1 ? "1 run needs you" : `${count} runs need you`);
};

// For a page that streams the runs: it draws the badge from them, and the polling stops.
export const showBadge = (runs: readonly RunSummary[], me: string | null): void => {
  clearInterval(badgeTimer);
  drawBadge(runs, me);
};

const pollBadge = async (me: string | null): Promise<void> => {
  const res = await fetchSignedIn("/api/runs?status=blocked&all=true").catch(() => null);
  if (!res?.ok) return;
  const { runs }: Readonly<{ runs: readonly RunSummary[] }> = await res.json();
  drawBadge(runs, me);
};

const CHATS_THAT_WAIT: ReadonlySet<ChatSummary["status"]> = new Set(["asked", "wants-run"]);

let chatsBadgeTimer: ReturnType<typeof setInterval> | undefined;

const drawChatsBadge = (chats: readonly Pick<ChatSummary, "status">[]): void => {
  const badge = document.querySelector<HTMLElement>("#chatsBadge");
  if (badge === null) return;
  const count = chats.filter(({ status }) => CHATS_THAT_WAIT.has(status)).length;
  badge.hidden = count === 0;
  badge.textContent = String(count);
  badge.setAttribute("aria-label", count === 1 ? "1 chat needs you" : `${count} chats need you`);
};

// For the page that streams the chats: it draws the badge from them, and the polling stops.
export const showChatsBadge = (chats: readonly ChatSummary[]): void => {
  clearInterval(chatsBadgeTimer);
  drawChatsBadge(chats);
};

const pollChatsBadge = async (): Promise<void> => {
  const res = await fetchSignedIn("/api/chats").catch(() => null);
  if (!res?.ok) return;
  const { chats }: Readonly<{ chats: readonly ChatSummary[] }> = await res.json();
  drawChatsBadge(chats);
};

type Me = Readonly<{ id: string; name: string; login: string | null }>;

const showPerson = ({ name, login }: Me): void => {
  const fill = (id: string, text: string): void => {
    const node = document.getElementById(id);
    if (node !== null) node.textContent = text;
  };
  const words = name.split(/\s+/).filter((word) => word !== "");
  const initials = [words.at(0), words.length > 1 ? words.at(-1) : undefined];
  fill("personInitials", initials.map((word) => (word ?? "").charAt(0).toUpperCase()).join(""));
  fill("personName", name);
  fill("personLogin", login ?? "");
  for (const link of document.querySelectorAll<HTMLElement>("#person, #settingsLink")) {
    link.hidden = false;
  }
};

// Starts the menu: the signed-in person, and the badges of Home and Chats. Answers my user id, or null with no
// sign-in.
export const mountFrame = async (): Promise<string | null> => {
  noticeStack();
  const res = await fetchWhenUp("/api/me");
  const { user }: Readonly<{ user: Me | null }> = res.ok ? await res.json() : { user: null };
  if (user !== null) showPerson(user);
  const me = user?.id ?? null;
  void pollBadge(me);
  badgeTimer = setInterval(() => void pollBadge(me), BADGE_POLL_MS);
  void pollChatsBadge();
  chatsBadgeTimer = setInterval(() => void pollChatsBadge(), BADGE_POLL_MS);
  return me;
};

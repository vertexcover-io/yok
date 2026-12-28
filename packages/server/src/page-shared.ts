import type { Blocker } from "@yok/sdk";
import type { RunStatus } from "./overview.ts";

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

export const describeRunStatus = (
  run: Readonly<{ status: RunStatus; blocker: Blocker | null }>,
): string =>
  run.blocker?.reason === "trigger"
    ? "Waiting for merge"
    : (RUN_STATUS_WORDS[run.status] ?? run.status);

export const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

declare const location: { pathname: string; search: string; assign(url: string): void };

// A gated server answers a signed-out dashboard request with 401; the person signs in and comes
// back to this page.
export const fetchSignedIn = async (input: string, init?: RequestInit): Promise<Response> => {
  const res = await fetch(input, init);
  if (res.status === 401) {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
  }
  return res;
};

// An EventSource or a websocket cannot read why it failed, so a failure asks /api/me, which
// fetchSignedIn turns into a trip to /login when the answer is 401.
export const checkSignedIn = (): Promise<unknown> =>
  fetchSignedIn("/api/me").catch(() => undefined);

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

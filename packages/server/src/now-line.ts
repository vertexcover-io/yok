import { readPiMessages } from "@yok/agent-sessions";
import type { State, WorkflowRun } from "@yok/sdk";
import {
  type ISessionStore,
  isRunLive,
  type SessionLatest,
  workflowSessions,
} from "@yok/sdk/internal";

// What the run's agent says and does at this moment. It is read from the session's log for a page
// that is open, and never stored with the run.
export type NowLine = Readonly<{ text: string; command: SessionLatest["command"] }>;

// The lines the orchestrate skill tells the agent to mark each step with: "▶ NODE_ID",
// "✓ NODE_ID completed", "✗ NODE_ID failed: WHY", and "⏸", "↻" or "⇄ NODE_ID: WHAT". Its own words
// may start with "▶", "✓" or "✗" too, so after those the name has to be a step's.
const NODE_ID = "[*`]*([\\w-]+)[*`]*";
const STEP_MARKS = [
  `▶\uFE0F? ${NODE_ID}`,
  `✓\uFE0F? ${NODE_ID} completed\\b`,
  `✗\uFE0F? ${NODE_ID} failed:`,
].map((mark) => new RegExp(`^\\s*[*\`]*${mark}`));
const WAIT_MARK = new RegExp(`^\\s*[*\`]*[⏸↻⇄]\uFE0F? ${NODE_ID}:`);

const isStepMark = (line: string, stepIds: ReadonlySet<string>): boolean =>
  WAIT_MARK.test(line) || STEP_MARKS.some((mark) => stepIds.has(mark.exec(line)?.[1] ?? ""));

const dropStepMarks = (message: string, stepIds: ReadonlySet<string>): string =>
  message
    .split("\n")
    .filter((line) => !isStepMark(line, stepIds))
    .join("\n")
    .trim();

// Null when the agent is not live, its run is over, or it has said nothing yet. stepIds holds the
// steps the run has started, of every round.
export const readNowLine = async (
  sessions: ISessionStore,
  run: WorkflowRun,
  {
    state,
    agentAlive,
    stepIds,
  }: Readonly<{ state: State | null; agentAlive: boolean | null; stepIds: ReadonlySet<string> }>,
): Promise<NowLine | null> => {
  const session = workflowSessions(run.sessions).at(-1);
  if (!agentAlive || session === undefined) return null;
  if (state === null || !isRunLive(state.status)) return null;
  const { messages, command }: SessionLatest =
    session.agent === "pi"
      ? { messages: await readPiMessages(session.sessionId), command: null }
      : await sessions.readLatest(session.sessionId);
  const text = messages
    .map((message) => dropStepMarks(message, stepIds))
    .find((message) => message !== "");
  return text === undefined ? null : { text, command };
};

import { setTimeout as sleep } from "node:timers/promises";
import type {
  AnsweredQuestion,
  AskedQuestion,
  HookDeps,
  PermissionRequestHandler,
  RunRef,
  State,
} from "@yok/sdk";
import { findQuestion } from "@yok/sdk/internal";
import { findSessionState, recordRunEvent } from "./common.ts";

const POLL_MS = 1000;

// The agent gives this hook no call id, so the call is the one whose questions the run waits on.
const findAskedCall = (state: State, questions: readonly AskedQuestion[]): string | undefined =>
  state.blockers
    .flatMap((b) => (b.reason === "question" && b.details.submitted === undefined ? [b] : []))
    .find(
      ({ details }) =>
        details.questions.length === questions.length &&
        details.questions.every((asked, i) => asked.question === questions[i]?.question),
    )?.details.toolUseId;

type Wait = Readonly<{ run: RunRef; toolUseId: string; since: number; agentPid: number }>;

// Looks for new events once a second, each time in a read of its own, until the run holds the
// person's answers or no longer waits on the question. An agent that is killed leaves this process
// to another parent, and with it nobody to answer to.
const waitForAnswers = async (
  { run, toolUseId, since, agentPid }: Wait,
  deps: HookDeps,
): Promise<readonly AnsweredQuestion[] | undefined> => {
  let seen = since;
  while (process.ppid === agentPid) {
    const last = (await deps.storage.runs.readEvents(run.id, seen)).at(-1);
    if (last !== undefined) {
      seen = last.seq;
      const state = await deps.storage.runs.readState(run.id);
      const question = state === null ? undefined : findQuestion(state, toolUseId);
      if (question === undefined) return undefined;
      if (question.details.submitted !== undefined) return question.details.submitted.answers;
    }
    await sleep(POLL_MS);
  }
  return undefined;
};

// Hands the agent the answers a person sends to yok, while the agent's own menu takes one too.
export const answerWait: PermissionRequestHandler = {
  name: "answer-wait",
  run: async ({ agent, sessionId, questions }, deps) => {
    // read before the slow database calls: an agent killed during them already has another pid here
    const agentPid = process.ppid;
    const found = await findSessionState({ agent, sessionId }, deps);
    if (found === undefined) return undefined;
    const toolUseId = findAskedCall(found.state, questions);
    if (toolUseId === undefined) return undefined;
    const waiting = await recordRunEvent(
      found.run,
      {
        type: "agent.question.waiting",
        payload: { agent, sessionId, toolUseId, pid: process.pid },
      },
      deps,
      (state) => state !== null && findQuestion(state, toolUseId) !== undefined,
    );
    if (waiting === undefined) return undefined;
    return waitForAnswers({ run: found.run, toolUseId, since: waiting.seq, agentPid }, deps);
  },
};

// The handlers an agent can register, by the name `orchestrate hook permission-request --handler`
// takes.
export const permissionRequestHandlers: Readonly<Record<string, PermissionRequestHandler>> =
  Object.fromEntries([answerWait].map((handler) => [handler.name, handler]));

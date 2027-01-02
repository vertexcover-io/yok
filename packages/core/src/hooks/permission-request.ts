import { setTimeout as sleep } from "node:timers/promises";
import {
  type AnsweredQuestion,
  type AskedQuestion,
  type HookDeps,
  type PermissionRequestHandler,
  type RunRef,
  readPolicies,
  type State,
} from "@yok/sdk";
import { findQuestion, readQuestionDeadline, writeAutoReply } from "@yok/sdk/internal";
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

const isOpen = (state: State | null, toolUseId: string): boolean =>
  state !== null && findQuestion(state, toolUseId) !== undefined;

const isUnanswered = (state: State | null, toolUseId: string): boolean => {
  const question = state === null ? undefined : findQuestion(state, toolUseId);
  return question !== undefined && question.details.submitted === undefined;
};

type Wait = Readonly<{
  run: RunRef;
  state: State;
  toolUseId: string;
  since: number;
  agentPid: number;
}>;

// Looks for new events every POLL_MS, each time in a read of its own, until the run holds answers
// or no longer waits on the question. Past the deadline it stores the automatic reply, unless a
// person was first, and the next look finds whichever answer the run holds. It records the answers
// as delivered just before it returns them. An agent that is killed leaves this process to another
// parent, and with it nobody to answer to.
const waitForAnswers = async (
  { run, state: asked, toolUseId, since, agentPid }: Wait,
  deps: HookDeps,
): Promise<readonly AnsweredQuestion[] | undefined> => {
  const question = findQuestion(asked, toolUseId);
  if (question === undefined) return undefined;
  const policies = readPolicies(asked.policies);
  const deadline = readQuestionDeadline(policies, question.since);
  let seen = since;
  while (process.ppid === agentPid) {
    const last = (await deps.storage.runs.readEvents(run.id, seen)).at(-1);
    if (last !== undefined) {
      seen = last.seq;
      const state = await deps.storage.runs.readState(run.id);
      const latest = state === null ? undefined : findQuestion(state, toolUseId);
      if (latest === undefined) return undefined;
      if (latest.details.submitted !== undefined) {
        // the page reads this receipt; if it is not stored, the agent still gets the answers
        const delivered = { type: "agent.question.delivered", payload: { toolUseId } };
        await recordRunEvent(run, delivered, deps, (state) => isOpen(state, toolUseId));
        return latest.details.submitted.answers;
      }
    }
    if (deadline !== null && Date.now() >= deadline.getTime()) {
      const autoAfterMinutes = policies.questionTimeout;
      const answer = writeAutoReply(autoAfterMinutes);
      const answers = question.details.questions.map((q) => ({ question: q.question, answer }));
      const reply = {
        type: "agent.question.submitted",
        payload: { toolUseId, answers, autoAfterMinutes },
      };
      await recordRunEvent(run, reply, deps, (state) => isUnanswered(state, toolUseId));
    }
    await sleep(deps.pollMs ?? POLL_MS);
  }
  return undefined;
};

// Hands the agent the answers a person sends to yok, or yok's own once the question timed out, while
// the agent's own menu takes one too.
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
      (state) => isOpen(state, toolUseId),
    );
    if (waiting === undefined) return undefined;
    const { run, state } = found;
    return waitForAnswers({ run, state, toolUseId, since: waiting.seq, agentPid }, deps);
  },
};

// The handlers an agent can register, by the name `orchestrate hook permission-request --handler`
// takes.
export const permissionRequestHandlers: Readonly<Record<string, PermissionRequestHandler>> =
  Object.fromEntries([answerWait].map((handler) => [handler.name, handler]));

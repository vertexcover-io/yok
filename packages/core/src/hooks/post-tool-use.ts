import type { AnsweredQuestion, HookDeps, PostToolUseHandler, PostToolUseInput } from "@yok/sdk";
import { findQuestion } from "@yok/sdk/internal";
import { findSessionState, recordSessionEvent } from "./common.ts";

type Sender = Readonly<{ userId?: string; autoAfterMinutes?: number }>;

// Who sent these answers through yok: a person, or yok itself when nobody answered in time. Empty
// when they came from the agent's own menu.
const findSender = async (
  { agent, sessionId, toolUseId }: PostToolUseInput,
  answers: readonly AnsweredQuestion[],
  deps: HookDeps,
): Promise<Sender> => {
  const found = await findSessionState({ agent, sessionId }, deps);
  if (found === undefined || toolUseId === undefined) return {};
  const submitted = findQuestion(found.state, toolUseId)?.details.submitted;
  const isTaken = submitted?.answers.every((sent) =>
    answers.some(({ question, answer }) => question === sent.question && answer === sent.answer),
  );
  if (submitted === undefined || isTaken !== true) return {};
  const { userId, autoAfterMinutes } = submitted;
  return {
    ...(userId === undefined ? {} : { userId }),
    ...(autoAfterMinutes === undefined ? {} : { autoAfterMinutes }),
  };
};

// Records the answers the agent got to its questions, and who sent them.
export const answerNotice: PostToolUseHandler = {
  name: "answer-notice",
  run: async (input, deps) => {
    if (input.result.kind !== "answers") return;
    const { agent, sessionId, toolUseId } = input;
    const payload = {
      agent,
      sessionId,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      answers: input.result.answers.map(({ notes, ...answer }) =>
        notes === undefined ? answer : { ...answer, notes },
      ),
      ...(await findSender(input, input.result.answers, deps)),
    };
    await recordSessionEvent(input, { type: "agent.question.answered", payload }, deps);
  },
};

// The handlers an agent can register, by the name `orchestrate hook post-tool-use --handler` takes.
export const postToolUseHandlers: Readonly<Record<string, PostToolUseHandler>> = Object.fromEntries(
  [answerNotice].map((handler) => [handler.name, handler]),
);

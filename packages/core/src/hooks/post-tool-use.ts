import type { AnsweredQuestion, HookDeps, PostToolUseHandler, PostToolUseInput } from "@yok/sdk";
import { findQuestion } from "@yok/sdk/internal";
import { findSessionState, recordSessionEvent } from "./common.ts";

// Who sent these answers to yok, or undefined when they came from the agent's own menu.
const findSender = async (
  { agent, sessionId, toolUseId }: PostToolUseInput,
  answers: readonly AnsweredQuestion[],
  deps: HookDeps,
): Promise<string | undefined> => {
  const found = await findSessionState({ agent, sessionId }, deps);
  if (found === undefined || toolUseId === undefined) return undefined;
  const submitted = findQuestion(found.state, toolUseId)?.details.submitted;
  const isTaken = submitted?.answers.every((sent) =>
    answers.some(({ question, answer }) => question === sent.question && answer === sent.answer),
  );
  return isTaken === true ? submitted?.userId : undefined;
};

// Records the person's answers to the agent's questions.
export const answerNotice: PostToolUseHandler = {
  name: "answer-notice",
  run: async (input, deps) => {
    if (input.result.kind !== "answers") return;
    const { agent, sessionId, toolUseId } = input;
    const userId = await findSender(input, input.result.answers, deps);
    const payload = {
      agent,
      sessionId,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      answers: input.result.answers.map(({ notes, ...answer }) =>
        notes === undefined ? answer : { ...answer, notes },
      ),
      ...(userId === undefined ? {} : { userId }),
    };
    await recordSessionEvent(input, { type: "agent.question.answered", payload }, deps);
  },
};

// The handlers an agent can register, by the name `orchestrate hook post-tool-use --handler` takes.
export const postToolUseHandlers: Readonly<Record<string, PostToolUseHandler>> = Object.fromEntries(
  [answerNotice].map((handler) => [handler.name, handler]),
);

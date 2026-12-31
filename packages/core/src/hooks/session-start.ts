import type { SessionStartHandler } from "@yok/sdk";
import { appendRunEvent, processEnv } from "@yok/sdk/internal";
import { completeContextOnSessionStart } from "../context-step.ts";

// Links by YOK_RUN_ID even before `init` names the run: an agent's first SessionStart comes
// before it runs `init`.
export const linkSession: SessionStartHandler = {
  name: "link-session",
  run: async (input, deps) => {
    const runId = processEnv().YOK_RUN_ID;
    if (!runId) return;
    const run = await deps.storage.runs.findRun(runId);
    if (run === undefined) return;
    const { agent, sessionId, source, inbox } = input;
    await deps.storage.runs.linkSession(run.id, {
      agent,
      sessionId,
      ...(inbox === undefined ? {} : { inbox }),
    });
    // pi's /reload: the same session goes on, with a new inbox
    if (run.name === null || source === "reload") return;
    const ref = { id: run.id, cwd: run.cwd, name: run.name };
    await appendRunEvent(deps.storage, ref, {
      type: "hooks.session-start.called",
      source: "hooks",
      payload: { agent, sessionId, source },
    });
    await completeContextOnSessionStart(deps.storage, ref, sessionId, source);
  },
};

export const sessionStartHandlers: Readonly<Record<string, SessionStartHandler>> =
  Object.fromEntries([linkSession].map((handler) => [handler.name, handler]));

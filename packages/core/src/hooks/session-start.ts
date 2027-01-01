import type { SessionStartHandler } from "@yok/sdk";
import { appendRunEvent, findRunningLeaf, isRunLive, processEnv } from "@yok/sdk/internal";
import { completeContextOnSessionStart } from "../context-step.ts";
import { orchestrateLine } from "../runs.ts";
import { findSessionState } from "./common.ts";

// Links by YOK_RUN_ID even before `init` names the run: an agent's first SessionStart comes
// before it runs `init`.
export const linkSession: SessionStartHandler = {
  name: "link-session",
  run: async (input, deps) => {
    const runId = processEnv().YOK_RUN_ID;
    if (!runId) return undefined;
    const run = await deps.storage.runs.findRun(runId);
    if (run === undefined) return undefined;
    const { agent, sessionId, source, inbox } = input;
    await deps.storage.runs.linkSession(run.id, {
      agent,
      sessionId,
      ...(inbox === undefined ? {} : { inbox }),
    });
    // pi's /reload: the same session goes on, with a new inbox
    if (run.name === null || source === "reload") return undefined;
    const ref = { id: run.id, cwd: run.cwd, name: run.name };
    await appendRunEvent(deps.storage, ref, {
      type: "hooks.session-start.called",
      source: "hooks",
      payload: { agent, sessionId, source },
    });
    await completeContextOnSessionStart(deps.storage, ref, sessionId, source);
    return undefined;
  },
};

// A compaction drops the orchestrate skill's rule on progress, so the agent is told it again. Keep
// the two in step.
export const remindProgress: SessionStartHandler = {
  name: "remind-progress",
  run: async (input, deps) => {
    if (input.source !== "compact") return undefined;
    const found = await findSessionState(input, deps);
    if (found === undefined || !isRunLive(found.state.status)) return undefined;
    const open = findRunningLeaf(found.state.nodeRuns)?.run;
    // progress refuses any other kind of step
    const nodeRunId = open?.nodeType === "agent" ? open.nodeRunId : "NODE_RUN_ID";
    const command = orchestrateLine({
      verb: "progress",
      run: found.run,
      nodeRunId: `${nodeRunId} "TEXT"`,
    });
    return (
      "People follow this yok run on its page. Report progress at the moments the Progress section " +
      "of your step's skill names (read the skill again if you no longer have them), before any " +
      "command likely to take over 2 minutes, saying what starts, and when it ends, with its " +
      "result, when a file worth reading is written, and when the work changes course. Never one " +
      "line per command. Use " +
      `\`${command}\`, with \`--file artifacts/FILE\` or \`--link "NAME=URL"\` for what the line ` +
      "is about. TEXT is one line of at most 200 characters, in plain words, with no double quote, " +
      "dollar sign or backtick inside. If the command fails, carry on with the work."
    );
  },
};

export const sessionStartHandlers: Readonly<Record<string, SessionStartHandler>> =
  Object.fromEntries([linkSession, remindProgress].map((handler) => [handler.name, handler]));

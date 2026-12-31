// Claude Code session transcripts: one JSON record per line. Unreadable lines are skipped.
// The format is internal to Claude Code and may change between releases. log-learning-event.mjs reads
// `type`, `uuid`, `isMeta`, `isCompactSummary`, `message.content` (text, tool_use and tool_result
// blocks) and `toolUseResult` (the answers to a question), as written by Claude Code 2.1.x. If a field goes missing, evidence ids come out empty; nothing
// breaks.
export const parseRecords = (raw) =>
  raw.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });

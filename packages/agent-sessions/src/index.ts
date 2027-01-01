import { readClaude } from "./claude.ts";
import { closeCodexReader, readCodex } from "./codex.ts";
import { type SessionRef, SessionRefSchema, type SessionRows } from "./schema.ts";

export { readPiMessages } from "./pi.ts";
export {
  type AgentResponseRow,
  type EntryRow,
  EntryRowSchema,
  type LogFacts,
  LogFactsSchema,
  type RawRow,
  type SessionRef,
  SessionRefSchema,
  type SessionRows,
  SessionRowsSchema,
  type SubagentRow,
  type ToolCallRow,
  type ToolResultRow,
} from "./schema.ts";

export type ReadOptions = Readonly<{
  claudeDir?: string;
  codexHome?: string;
  // the command that starts Codex's history service; tests point it at a stand-in
  codexCommand?: readonly string[];
}>;

// cursor: undefined until the session's log has been found. changed: the read moved the cursor, so
// rows and cursor are saved together.
export type SessionRead = Readonly<{
  rows: SessionRows;
  cursor: string | undefined;
  changed: boolean;
}>;

// The cursor is opaque to the caller: save it with the rows in one transaction, and hand it
// back next time. One the library cannot read, as after a format change, starts the log again
// from its first line; saving skips the rows already stored.
export const readSession = async (
  session: SessionRef,
  cursor?: string,
  options: ReadOptions = {},
): Promise<SessionRead> => {
  const checked = SessionRefSchema.parse(session);
  const read =
    checked.agent === "codex"
      ? await readCodex(checked, cursor, options)
      : await readClaude(checked, cursor, options);
  return { ...read, changed: read.cursor !== cursor };
};

// Stops the Codex history service a read started; the next Codex read starts it again.
export const closeSessionReaders = (): Promise<void> => closeCodexReader();

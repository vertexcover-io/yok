import { readClaude } from "./claude.ts";
import { closeCodexReader, readCodex } from "./codex.ts";
import { type SessionRef, SessionRefSchema, type SessionRows } from "./schema.ts";

export {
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
  type TokenUsageRow,
  type ToolCallRow,
  type ToolResultRow,
} from "./schema.ts";

export type ReadOptions = Readonly<{
  claudeDir?: string;
  codexHome?: string;
  // the command that starts Codex's history service; tests point it at a stand-in
  codexCommand?: readonly string[];
}>;

// The cursor is opaque to the caller: save it with the rows in one transaction, and hand it
// back next time.
export const readSession = async (
  session: SessionRef,
  cursor?: string,
  options: ReadOptions = {},
): Promise<Readonly<{ rows: SessionRows; cursor: string }>> => {
  const checked = SessionRefSchema.parse(session);
  return checked.agent === "codex"
    ? readCodex(checked, cursor, options)
    : readClaude(checked, cursor, options);
};

// Stops the Codex history service a read started; the next Codex read starts it again.
export const closeSessionReaders = (): Promise<void> => closeCodexReader();

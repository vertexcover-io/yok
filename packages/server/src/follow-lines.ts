// Where lines of code stand after a change. On its own, since the server and the page both use it: the
// page cannot load the modules that read git.

export type Lines = Readonly<{ path: string; startLine: number; endLine: number }>;
type Hunk = Readonly<{ start: number; removed: number; added: number }>;
// each changed file by its old name; path is null once the file is deleted
export type Changes = ReadonlyMap<
  string,
  Readonly<{ path: string | null; hunks: readonly Hunk[] }>
>;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm;

// Reads what `git diff -U0 -M` printed. git ends a name that holds a space with a tab.
export const readChanges = (diff: string): Changes => {
  const named = (part: string, mark: RegExp): string | null =>
    mark.exec(part)?.[1]?.replace(/\t$/, "") ?? null;
  return new Map(
    diff
      .split(/^diff --git /m)
      .slice(1)
      .flatMap((part) => {
        const from = named(part, /^rename from (.+)$/m) ?? named(part, /^--- a\/(.+)$/m);
        if (from === null) return [];
        const path = named(part, /^rename to (.+)$/m) ?? named(part, /^\+\+\+ b\/(.+)$/m);
        const hunks = [...part.matchAll(HUNK)].map(([, start, removed = "1", added = "1"]) => ({
          start: Number(start),
          removed: Number(removed),
          added: Number(added),
        }));
        return [[from, { path, hunks }] as const];
      }),
  );
};

const followLine = (line: number, hunks: readonly Hunk[]): number | null => {
  if (hunks.some((h) => line >= h.start && line < h.start + h.removed)) return null;
  // git names the line before an insert, so an insert after this very line does not move it
  return hunks.filter((h) => h.start < line).reduce((at, h) => at + h.added - h.removed, line);
};

// GitHub's rule for its own threads: lines are outdated once the first or the last one changed, or
// the file is gone; an edit between them leaves the comment where it is.
export const followLines = (
  { path, startLine, endLine }: Lines,
  changes: Changes,
): Lines | null => {
  const file = changes.get(path) ?? { path, hunks: [] };
  const start = followLine(startLine, file.hunks);
  const end = followLine(endLine, file.hunks);
  if (file.path === null || start === null || end === null) return null;
  return { path: file.path, startLine: start, endLine: end };
};

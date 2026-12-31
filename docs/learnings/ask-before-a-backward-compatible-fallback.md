---
signal: Use when a change replaces an old way of doing something and you consider keeping the old way working beside it
paths: ["packages/**/src/**"]
tags: [backward-compatibility, simplicity]
strength: default
---
# Ask before keeping an old way working beside the new one

When a change replaces how something works, never add a fallback for the old way by default. If one seems needed, ask the user first.

**Occurrences:**
- 2026-12-31 · PR #193: `/stream` kept an SSE answer for one release beside the new WebSocket one; the user then said backward compatibility was not wanted, and it was removed before the merge

**Stale when:** `docs/site/contribute/principles.md` no longer has the principle "No backward compatibility, yet".

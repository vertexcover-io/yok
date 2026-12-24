---
status: active
date: 2026-12-24
source: .yok/audits-weekly/artifacts/design.md (run audits-weekly, decisions D1-D3)
tags: [harness-server, sdk, event-store, triggers, subscribers]
---

# A weekly audit saves its proposed fixes write-once in `audit_fixes`, one row per metric, and records decisions on them as events

## Context and Problem Statement

Failed metric rows sit in `audit_metrics` with nothing turning them into fixes. `docs/guide/09-audits.md` says fixes come only from a weekly audit, and a person later approves or rejects them. The audit needs a place to keep each proposal with its proof, and the next audit must know which rows a fix already covers.

## Considered Options

- Write-once `audit_fixes` rows, one per metric per fix, linked to the metric rows they explain in `audit_fix_rows`, with each decision as a later `audit_result_events` row
- The existing `audit_results` table, updating a row's state as people decide
- The fixes as one JSON list on the weekly audit's `audit_runs` row

## Decision Outcome

Write-once `audit_fixes` rows, because:
- A fix's problem, proof and diff stay what the audit proposed, and who decided what stays in the event history.
- One metric per row lets fixes be counted and filtered by metric without unpacking JSON.
- `audit_fix_rows` lets the next weekly audit skip every row an open or approved fix covers with a join.

`audit_results` was never written, so it is dropped and `audit_result_events.result_id` becomes `fix_id`. The weekly cron is its own `audit-weekly` trigger kind, since `audit-cron` already means "audit each run that ended near the slot". The merge step is `always`, and an `always` node may not read other nodes (ADR 0008), so the blocking audit recorder writes each fix step's checked output to `fixes/STEP.json` and merge reads that folder.

## Consequences

Approve and reject must append `audit_result_events` rows and never update `audit_fixes`. Merge reads `fixes/`, not node outputs.

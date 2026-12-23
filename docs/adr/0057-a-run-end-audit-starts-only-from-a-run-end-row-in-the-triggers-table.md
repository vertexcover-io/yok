---
status: active
date: 2026-12-18
source: PR 136 review (vertexcover-io/yok), .yok/audits-slice-1-fixes/artifacts/design.md
tags: [harness-server, sdk, triggers]
---

# A run-end audit starts only from a `run-end` row in the triggers table, which `yok trigger add AUDIT` writes

## Context and Problem Statement

An audit file can say `trigger: { on: run-end }`, and the server must start that audit once for each run of the audit's workflows that passes or fails, across restarts, without a cron schedule.

## Considered Options

- A `run-end` kind of row in the existing `triggers` table, added with `yok trigger add`, fired from the 15-second tick, with one fire per (trigger, run) kept unique in `trigger_fires`
- Scanning every project's and yok's `audits/*.yaml` on each tick and auditing runs that ended in the last six hours
- A separate table of run-end subscriptions beside `triggers`

## Decision Outcome

A `run-end` row in the triggers table, because it makes starting an audit something a person turns on, which `list`, `log` and `rm` already show and remove; the unique (trigger, run) fire stops a second audit after a restart without a time window; and the tick no longer reads every audit file and every run each 15 seconds. A row audits only runs that end after it was added. `yok trigger fire` refuses a run-end row and points to `yok audit NAME --run RUN`.

## Consequences

An audit file's `trigger:` block alone starts nothing. `triggers` rows now have a `kind`; cron columns are null on run-end rows, and the migration that added the kind rebuilt the table with its fires copied aside.

## Amendment (2026-12-24): a per-run audit may run on a cron

An audit file may say `trigger: { cron, timezone? }` instead. `yok trigger add` then stores an `audit-cron` row, a third kind with the audit, its workflows and a schedule (migration 0007 rebuilt the table, fires kept, as 0006 did). At each slot, and on `yok trigger fire`, the tick audits every non-audit run of those workflows that passed or failed on the slot's day or the day before in the trigger's timezone, has no audit of that name yet, and has a `pull-request` artifact whose PR carries a comment that is neither yok's nor by the PR's author. Each run is claimed once in `trigger_fires`, exactly as for a run-end row; a run whose PR cannot be read is left unclaimed and tried the next night. yok's `review` audit uses it, since an outside review lands after the run ends.

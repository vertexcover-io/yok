import { describe, expect, test } from "bun:test";
import type { FailedRow, Fire, StoredFix, Trigger } from "@yok/sdk/internal";
import {
  describeFire,
  describeSchedule,
  describeTrigger,
  fireLine,
  fireTable,
  renderFix,
  renderFixes,
  scheduleLine,
  triggerTable,
} from "./render.ts";

const AT = "2026-10-23T09:00:05.000Z";
const after = (minutes: number): Date => new Date(Date.parse(AT) + minutes * 60_000);
const NOW = after(1);

const CRON: Trigger = {
  id: "t-aaaaaaaa",
  kind: "cron",
  name: "digest",
  project: "web",
  workflow: "/abs/web/digest.yaml",
  config: null,
  cron: "0 9 * * *",
  timezone: "UTC",
  nextFireAt: "2026-10-24T09:00:00.000Z",
  createdAt: AT,
};

const RUN_END: Trigger = {
  id: "t-bbbbbbbb",
  kind: "run-end",
  name: "standard",
  project: "web",
  audit: "standard",
  workflows: ["task", "quick"],
  createdAt: AT,
};

const AUDIT_CRON: Trigger = {
  id: "t-cccccccc",
  kind: "audit-cron",
  name: "review",
  project: "web",
  audit: "review",
  workflows: ["task"],
  cron: "30 23 * * *",
  timezone: "Asia/Kolkata",
  nextFireAt: "2026-10-24T18:00:00.000Z",
  createdAt: AT,
};

const AUDIT_WEEKLY: Trigger = {
  ...AUDIT_CRON,
  kind: "audit-weekly",
  name: "weekly",
  audit: "weekly",
  cron: "0 2 * * 6",
  timezone: "UTC",
  nextFireAt: "2026-10-24T02:00:00.000Z",
};

const CRON_FIRE: Fire = {
  triggerId: CRON.id,
  slot: "2026-10-23T09:00:00.000Z",
  status: "started",
  runId: "r-1",
  runName: "digest-20261023-090000",
  at: AT,
};

const RUN_END_FIRE: Fire = {
  triggerId: RUN_END.id,
  slot: "2026-10-23T08:59:00.000Z",
  forRun: "r-1",
  status: "started",
  runId: "r-2",
  runName: "standard-r-1-20261023-090005",
  at: AT,
};

describe("trigger lines", () => {
  test("SC9733: a run-end trigger reads when a run of its workflows passes or fails, with no next fire", () => {
    const when = "when a run of task, quick passes or fails";
    expect(describeSchedule(RUN_END)).toBe(`standard in web: ${when}`);
    expect(scheduleLine(RUN_END)).toBe(`*standard* in *web*: ${when}`);
    expect(describeTrigger({ ...RUN_END, lastFire: null }, NOW)).toBe(
      `standard  web  ${when}  never fired`,
    );
    expect(triggerTable([{ ...RUN_END, lastFire: null }], NOW).rows).toEqual([
      ["standard", "web", when, "-", "never"],
    ]);
  });

  test("SC9838: an audit-cron trigger reads its cron and zone, the runs it audits and its next fire", () => {
    const when =
      "30 23 * * * (Asia/Kolkata): each run of task that ended that day or the day before";
    const listed = { ...AUDIT_CRON, lastFire: null };
    expect(describeSchedule(AUDIT_CRON)).toBe(
      `review in web: ${when}, next fire 2026-10-24T18:00:00.000Z`,
    );
    expect(scheduleLine(AUDIT_CRON)).toBe(
      "*review* in *web*: `30 23 * * *` (Asia/Kolkata), each run of task that ended that day or the day before, next fire 10-24 18:00 UTC",
    );
    expect(describeTrigger(listed, NOW)).toBe(
      `review  web  ${when}  next 2026-10-24T18:00:00.000Z  never fired`,
    );
    expect(triggerTable([listed], NOW).rows).toEqual([
      ["review", "web", when, "10-24 18:00", "never"],
    ]);
  });

  test("SC9918: an audit-weekly trigger reads its cron and zone, the failed rows it fixes and its next fire", () => {
    const when = "0 2 * * 6 (UTC): the failed rows of task runs in the 7 days before each slot";
    expect(describeSchedule(AUDIT_WEEKLY)).toBe(
      `weekly in web: ${when}, next fire 2026-10-24T02:00:00.000Z`,
    );
    expect(scheduleLine(AUDIT_WEEKLY)).toBe(
      "*weekly* in *web*: `0 2 * * 6` (UTC), the failed rows of task runs in the 7 days before each slot, next fire 10-24 02:00 UTC",
    );
    expect(describeTrigger({ ...AUDIT_WEEKLY, lastFire: null }, NOW)).toBe(
      `weekly  web  ${when}  next 2026-10-24T02:00:00.000Z  never fired`,
    );
  });

  test("SC9733: a run-end fire names the run it audited in place of a slot", () => {
    expect(describeFire(RUN_END_FIRE, NOW)).toBe(
      `${AT}  started  for run r-1  run r-2 (standard-r-1-20261023-090005)`,
    );
    expect(fireLine(RUN_END_FIRE)).toContain("for run `r-1`");
    expect(fireTable([RUN_END_FIRE], NOW).rows[0]?.[2]).toBe("for run r-1");
  });

  test("SC9733: a cron trigger and its fire read as before", () => {
    expect(describeSchedule(CRON)).toBe(
      "digest in web: 0 9 * * * (UTC), next fire 2026-10-24T09:00:00.000Z",
    );
    expect(scheduleLine(CRON)).toBe(
      "*digest* in *web*: `0 9 * * *` (UTC), next fire 10-24 09:00 UTC",
    );
    expect(triggerTable([{ ...CRON, lastFire: null }], NOW)).toEqual({
      headers: ["NAME", "PROJECT", "FIRES", "NEXT FIRE (UTC)", "LAST FIRE (UTC)"],
      rows: [["digest", "web", "0 9 * * * (UTC)", "10-24 09:00", "never"]],
    });
    expect(describeFire(CRON_FIRE, NOW)).toBe(
      `${AT}  started  slot 2026-10-23T09:00:00.000Z  run r-1 (digest-20261023-090000)`,
    );
    expect(fireLine(CRON_FIRE)).not.toContain("for run");
    expect(fireTable([CRON_FIRE], NOW).rows[0]?.[2]).toBe("10-23 09:00");
  });
});

describe("a run-end fire left starting", () => {
  const STARTING: Fire = {
    triggerId: RUN_END.id,
    slot: "2026-10-23T08:59:00.000Z",
    forRun: "r-1",
    status: "starting",
    at: AT,
  };
  const STALE = "server stopped before the audit started";
  const listed = (fire: Fire) => ({ ...RUN_END, lastFire: fire });

  test.each<[string, Fire, number, string, string | null]>([
    ["SC9812: starting 1 minute on reads starting, with no reason", STARTING, 1, "starting", null],
    [
      "SC9812: starting 3 minutes on reads failed: the server stopped",
      STARTING,
      3,
      "failed",
      STALE,
    ],
    ["SC9812: started 3 minutes on reads started, as before", RUN_END_FIRE, 3, "started", null],
    ["SC9812: starting exactly 2 minutes on still reads starting", STARTING, 2, "starting", null],
  ])("%s", (_label, fire, minutes, status, reason) => {
    const now = after(minutes);
    const line = describeFire(fire, now);
    expect(line.split("  ")[1]).toBe(status);
    expect(line.endsWith(`  ${STALE}`)).toBe(reason !== null);
    const [row] = fireTable([fire], now).rows;
    expect(row?.[1]).toBe(status);
    expect(row?.[4]).toBe(reason ?? "-");
    expect(describeTrigger(listed(fire), now)).toContain(`last ${status} ${AT}`);
    expect(triggerTable([listed(fire)], now).rows[0]?.[4]).toBe(`${status} 10-23 09:00`);
  });
});

describe("SC9914: the fix renders", () => {
  const FIX: StoredFix = {
    id: "fx-1",
    auditRunId: "a-1",
    project: "web",
    metric: "review-misses",
    repo: "yok",
    kind: "skill",
    state: "need approval",
    details: {
      problem: "reviewer misses",
      proof: {
        rows: [{ id: "m-1", why: "missed twice" }],
        runs: ["r-7"],
        sessions: ["s-9"],
        comments: [],
      },
      solution: { file: "skills/code-review/SKILL.md", diff: "+look at tests" },
    },
    rows: ["m-1"],
    decision: "open",
    createdAt: AT,
  };
  const ROW: FailedRow = {
    id: "m-1",
    metric: "review-misses",
    workflow: "task",
    stage: "code-review",
    repo: "",
    run: "r-7",
    value: 4,
    details: null,
  };
  const NO_DIFF: StoredFix = { ...FIX, details: { ...FIX.details, solution: null } };

  test("the list has a line per fix with id, state, metric, kind, row count and problem, and an empty one says no fixes", () => {
    const lines = renderFixes([FIX, NO_DIFF]).split("\n");
    expect(lines).toHaveLength(3);
    for (const word of [
      "fx-1",
      "need approval",
      "review-misses",
      "skill",
      "1",
      "reviewer misses",
    ]) {
      expect(lines[1]).toContain(word);
    }
    expect(renderFixes([])).toBe("no fixes");
  });

  test("one fix reads problem, proof with why, runs and sessions, metric rows, then the diff with its file; none says no change proposed", () => {
    const text = renderFix({ fix: FIX, rows: [ROW] });
    expect(text).toContain("Problem: reviewer misses");
    expect(text).toContain("m-1: missed twice");
    expect(text).toContain("runs: r-7");
    expect(text).toContain("sessions: s-9");
    expect(text).not.toContain("comments:");
    expect(text).toContain("m-1  review-misses  task/code-review  run r-7  value 4");
    expect(text).toEndWith("Diff of skills/code-review/SKILL.md:\n+look at tests");
    expect(renderFix({ fix: NO_DIFF, rows: [ROW] })).toEndWith("No change proposed.");
  });

  test("control characters in an agent's text are left out of the list and of one fix, and its newlines and tabs stay", () => {
    const details: StoredFix["details"] = {
      problem: "\x1b[2Jslow\r\x9b1A\x07 review",
      proof: { ...FIX.details.proof, rows: [{ id: "m-1", why: "\x1b]0;x\x07missed" }] },
      solution: { file: "a\x08.md", diff: "-old\n+\tnew\x1b[1A\x7f" },
    };
    const fix: StoredFix = { ...FIX, details };
    const text = renderFix({ fix, rows: [ROW] });
    expect(text).toContain("Problem: [2Jslow1A review");
    expect(text).toContain("m-1: ]0;xmissed");
    expect(text).toEndWith("Diff of a.md:\n-old\n+\tnew[1A");
    expect(renderFixes([fix]).split("\n")[1]).toEndWith("  [2Jslow1A review");
  });
});

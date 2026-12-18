import { describe, expect, test } from "bun:test";
import type { Fire, Trigger } from "@yok/sdk/internal";
import {
  describeFire,
  describeSchedule,
  describeTrigger,
  fireLine,
  fireTable,
  scheduleLine,
  triggerTable,
} from "./render.ts";

const AT = "2026-10-23T09:00:05.000Z";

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
    expect(describeTrigger({ ...RUN_END, lastFire: null })).toBe(
      `standard  web  ${when}  never fired`,
    );
    expect(triggerTable([{ ...RUN_END, lastFire: null }]).rows).toEqual([
      ["standard", "web", when, "-", "never"],
    ]);
  });

  test("SC9733: a run-end fire names the run it audited in place of a slot", () => {
    expect(describeFire(RUN_END_FIRE)).toBe(
      `${AT}  started  for run r-1  run r-2 (standard-r-1-20261023-090005)`,
    );
    expect(fireLine(RUN_END_FIRE)).toContain("for run `r-1`");
    expect(fireTable([RUN_END_FIRE]).rows[0]?.[2]).toBe("for run r-1");
  });

  test("SC9733: a cron trigger and its fire read as before", () => {
    expect(describeSchedule(CRON)).toBe(
      "digest in web: 0 9 * * * (UTC), next fire 2026-10-24T09:00:00.000Z",
    );
    expect(scheduleLine(CRON)).toBe(
      "*digest* in *web*: `0 9 * * *` (UTC), next fire 10-24 09:00 UTC",
    );
    expect(triggerTable([{ ...CRON, lastFire: null }])).toEqual({
      headers: ["NAME", "PROJECT", "FIRES", "NEXT FIRE (UTC)", "LAST FIRE (UTC)"],
      rows: [["digest", "web", "0 9 * * * (UTC)", "10-24 09:00", "never"]],
    });
    expect(describeFire(CRON_FIRE)).toBe(
      `${AT}  started  slot 2026-10-23T09:00:00.000Z  run r-1 (digest-20261023-090000)`,
    );
    expect(fireLine(CRON_FIRE)).not.toContain("for run");
    expect(fireTable([CRON_FIRE]).rows[0]?.[2]).toBe("10-23 09:00");
  });
});

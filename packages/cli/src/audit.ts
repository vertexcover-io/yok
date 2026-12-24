import { resolve } from "node:path";
import { Command } from "@commander-js/extra-typings";
import { isWorkflowFile } from "@yok/core";
import { FIX_STATES, findRoot } from "@yok/sdk";
import { renderFix, renderFixes } from "@yok/server";
import type { YokClient } from "@yok/server/client";
import * as z from "zod";
import { apiErrorText, fail, isRemote, resolveClient } from "./client.ts";
import { projectAt } from "./run.ts";

// The project a run name is looked up in: the one given, else this checkout's. With --remote and
// none given, the server takes a name only one project has.
const pickProject = async (
  client: YokClient,
  given: string | undefined,
  remote: boolean,
): Promise<string | undefined> => {
  if (given !== undefined || remote) return given;
  const root = await findRoot(process.cwd());
  if (!root.ok) return undefined;
  const known = await projectAt(client, root.value);
  return known.ok ? (known.value ?? undefined) : undefined;
};

export const auditCommand = () => {
  const audit = new Command("audit")
    .argument(
      "<audit>",
      "yok's audit by its name, such as standard, or the project's own by its path, such as audits/mine.yaml",
    )
    .option(
      "--run <run>",
      "a per-run audit: the run to measure, which passed or failed: its id or name",
    )
    .option("--from <date>", "a weekly audit: the period's first day, YYYY-MM-DD")
    .option("--to <date>", "a weekly audit: the period's last day, YYYY-MM-DD, included")
    .option(
      "--project <name>",
      "the project the run, or the weekly audit, is in (default: this checkout's)",
    )
    .description(
      "Start an audit: a per-run audit on one run with --run, a weekly one over --from to --to; its rows or fixes are stored when the audit run ends",
    )
    .action(async (name, opts, command) => {
      const weekly = opts.from !== undefined || opts.to !== undefined;
      const half = weekly && (opts.from === undefined || opts.to === undefined);
      if (weekly === (opts.run !== undefined) || half) {
        return fail(
          "give --run RUN for a per-run audit, or --from DATE and --to DATE for a weekly one",
        );
      }
      const remote = isRemote(command);
      const client = await resolveClient(remote);
      // a project's audit file is read from where it was typed, as yok trigger add reads it; a
      // remote server reads it from the project's root there
      const audit = isWorkflowFile(name) && !remote ? resolve(process.cwd(), name) : name;
      const project = await pickProject(client, opts.project, remote);
      const result = await client.startAudit({
        audit,
        ...(opts.run === undefined ? {} : { run: opts.run }),
        ...(opts.from === undefined ? {} : { from: opts.from }),
        ...(opts.to === undefined ? {} : { to: opts.to }),
        ...(project === undefined ? {} : { project }),
      });
      if (!result.ok) return fail(apiErrorText(result.error));
      const started = result.value;
      const of = opts.run ?? `${opts.from} to ${opts.to}`;
      console.log(`started audit ${name} of ${of} as run ${started.name} (${started.runId})`);
      console.log(started.view);
    });
  audit
    .command("fixes")
    .description("List the fixes weekly audits proposed: id, state, metric, kind, rows and problem")
    .option("--state <state>", "only fixes in this state: auto, need approval or not clear")
    .option("--metric <metric>", "only fixes for this metric, such as review-misses")
    .action(async (opts, command) => {
      const remote = isRemote(command);
      const client = await resolveClient(remote);
      // --project belongs to the parent audit command, so commander hands it there
      const project = await pickProject(client, command.optsWithGlobals().project, remote);
      const state = z.enum(FIX_STATES).optional().safeParse(opts.state);
      if (!state.success) return fail(`--state is one of ${FIX_STATES.join(", ")}`);
      const result = await client.listFixes({
        ...(project === undefined ? {} : { project }),
        ...(state.data === undefined ? {} : { state: state.data }),
        ...(opts.metric === undefined ? {} : { metric: opts.metric }),
      });
      if (!result.ok) return fail(apiErrorText(result.error));
      console.log(renderFixes(result.value.fixes));
    });
  audit
    .command("fix")
    .argument("<id>", "the fix's id, from yok audit fixes")
    .description("Show one fix: its problem, proof, rows and diff")
    .action(async (id, _opts, command) => {
      const client = await resolveClient(isRemote(command));
      const result = await client.fix(id);
      if (!result.ok) return fail(apiErrorText(result.error));
      console.log(renderFix(result.value));
    });
  return audit;
};

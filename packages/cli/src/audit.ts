import { resolve } from "node:path";
import { Command } from "@commander-js/extra-typings";
import { isWorkflowFile } from "@yok/core";
import { findRoot } from "@yok/sdk";
import type { YokClient } from "@yok/server/client";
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
  const audit = new Command("audit").description("Measure runs with the project's audits");

  audit
    .command("run")
    .argument(
      "<audit>",
      "yok's audit by its name, such as standard, or the project's own by its path, such as audits/mine.yaml",
    )
    .requiredOption("--run <run>", "the run to measure, which passed or failed: its id or name")
    .option("--project <name>", "the project the named run is in (default: this checkout's)")
    .description("Start the audit on the run; its rows are stored when the audit run ends")
    .action(async (name, opts, command) => {
      const remote = isRemote(command);
      const client = await resolveClient(remote);
      // a project's audit file is read from where it was typed, as yok trigger add reads it; a
      // remote server reads it from the project's root there
      const audit = isWorkflowFile(name) && !remote ? resolve(process.cwd(), name) : name;
      const project = await pickProject(client, opts.project, remote);
      const result = await client.startAudit({
        audit,
        run: opts.run,
        ...(project === undefined ? {} : { project }),
      });
      if (!result.ok) return fail(apiErrorText(result.error));
      const started = result.value;
      console.log(`started audit ${name} of ${opts.run} as run ${started.name} (${started.runId})`);
      console.log(started.view);
    });

  return audit;
};

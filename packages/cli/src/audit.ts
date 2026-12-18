import { Command } from "@commander-js/extra-typings";
import { apiErrorText, fail, resolveClient } from "./client.ts";

export const auditCommand = () => {
  const audit = new Command("audit").description("Measure runs with the project's audits");

  audit
    .command("run")
    .argument(
      "<audit>",
      "yok's audit by its name, such as standard, or the project's own by its path, such as audits/mine.yaml",
    )
    .requiredOption("--run <run>", "the run to measure, which passed or failed: its id or name")
    .description("Start the audit on the run; its rows are stored when the audit run ends")
    .action(async (name, opts) => {
      const client = await resolveClient(false);
      const result = await client.startAudit({ audit: name, run: opts.run });
      if (!result.ok) return fail(apiErrorText(result.error));
      const started = result.value;
      console.log(`started audit ${name} of ${opts.run} as run ${started.name} (${started.runId})`);
      console.log(started.view);
    });

  return audit;
};

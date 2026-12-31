import { FixRequestSchema, NonEmptyStringSchema, PullRequestItemSchema } from "@yok/sdk";
import * as z from "zod";

export const PrUpdateTriageInputSchema = z.strictObject({
  items: z.array(PullRequestItemSchema),
  round: z.int().positive(),
  // the create-workspace stage's output
  workspace: z.json(),
});

export const PrUpdateTriageOutputSchema = z.strictObject({
  // repos to merge the base into, by name, and the branch each merges
  conflicts: z.array(z.strictObject({ repo: NonEmptyStringSchema, base: NonEmptyStringSchema })),
  fixes: z.array(FixRequestSchema),
  // what to post on the pull request, or on the run's page for a request made there
  answers: z.array(
    z.strictObject({
      itemId: NonEmptyStringSchema,
      // null for a request on the run's page
      pr: z.url().nullable(),
      // the words to post, or null for what the fix step did with that item
      text: z.string().nullable(),
    }),
  ),
});

export const schemas = {
  "pr-update-triage.input.v1": PrUpdateTriageInputSchema,
  "pr-update-triage.output.v1": PrUpdateTriageOutputSchema,
};

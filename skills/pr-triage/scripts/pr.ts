#!/usr/bin/env bun
import {
  type PRDiscussion,
  type GitHostDeps,
  NonEmptyStringSchema,
  type PRComment,
  openGitHost,
  type PullRequest,
  pullRequestConflicts,
  type Result,
} from "@yok/sdk";
import * as z from "zod";

export const PrTriageInputSchema = z.strictObject({
  // a pull request number in the project's repo, or its URL; empty when the prompt names it
  pr: z.string(),
  prompt: NonEmptyStringSchema,
});

const ItemSchema = z.strictObject({
  kind: z.enum(["conflict", "review-comment", "review", "comment", "request"]),
  // where the item is and what was asked, quoted, with its author
  source: NonEmptyStringSchema,
  // the comment or review that asks, for its answer; absent when nobody's comment does
  commentId: NonEmptyStringSchema.optional(),
});

const PullRequestSchema = z.strictObject({
  // OWNER/NAME
  repo: NonEmptyStringSchema,
  number: z.number().int().positive(),
  url: z.url(),
  branch: NonEmptyStringSchema,
  base: NonEmptyStringSchema,
  // the head commit when triage read the pull request; review covers the commits after it
  head: z.string().regex(/^[0-9a-f]{40}$/),
});

export const PrTriageOutputSchema = z.strictObject({
  task: NonEmptyStringSchema,
  pr: PullRequestSchema,
  hasConflicts: z.boolean(),
  items: z.array(ItemSchema),
  leftOut: z.array(ItemSchema),
});

export const schemas = {
  "pr-triage.input.v1": PrTriageInputSchema,
  "pr-triage.output.v1": PrTriageOutputSchema,
};

// A comment that starts a run, matched in any case as the GitHub Action template matches it.
// @yok is the trigger the Action took before /yok, still on pull requests opened back then.
const TRIGGER = /^[/@]yok(\s|$)/i;

const isWork = (item: Readonly<{ byYok: boolean; body: string }>): boolean =>
  !item.byYok && !TRIGGER.test(item.body);

const note = ({ id, author, body, url }: PRComment) => ({ id, author, body, url });

// What triage reads: open threads only, yok's own replies and /yok triggers left out, reviews
// that say something. A trigger is another run's request, so a thread one started and a review
// summary that is one are left out too. Only someone who can start a run sets its work: a thread
// counts once one of them has commented in it, and everything else goes to fromOthers.
export const toFacts = (pr: PullRequest, discussion: PRDiscussion, hasConflicts: boolean) => {
  const open = discussion.threads
    .filter((thread) => !thread.resolved)
    .filter((thread) => thread.comments[0] === undefined || isWork(thread.comments[0]))
    .map((thread) => ({
      path: thread.path,
      line: thread.line,
      outdated: thread.outdated,
      writer: thread.comments.some((item) => item.trusted),
      comments: thread.comments.filter((item) => !item.byYok).map(note),
    }));
  const comments = discussion.comments.filter(isWork);
  const reviews = discussion.reviews.filter((item) => item.body.trim() !== "" && isWork(item));
  const review = ({ id, author, state, body }: (typeof reviews)[number]) => ({
    id,
    author,
    state,
    body,
  });
  const thread = ({ writer: _, ...rest }: (typeof open)[number]) => rest;
  return {
    pr: {
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      branch: pr.branch,
      base: pr.base,
      head: pr.head,
      title: pr.title,
      body: pr.body,
      fromFork: pr.fromFork,
    },
    hasConflicts,
    threads: open.filter((item) => item.writer).map(thread),
    comments: comments.filter((item) => item.trusted).map(note),
    reviews: reviews.filter((item) => item.trusted).map(review),
    fromOthers: {
      threads: open.filter((item) => !item.writer).map(thread),
      comments: comments.filter((item) => !item.trusted).map(note),
      reviews: reviews.filter((item) => !item.trusted).map(review),
    },
  };
};

const unwrap = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

// The run pushes to origin's branch of the head's name, which for a fork is someone else's.
export const collect = async (
  pr: string,
  deps: GitHostDeps = {},
  cwd: string = process.cwd(),
): Promise<Result<ReturnType<typeof toFacts>>> => {
  try {
    const host = unwrap(await openGitHost(cwd, deps));
    const viewed = unwrap(await host.view(pr));
    if (viewed.fromFork) {
      throw new Error(
        `pull request ${pr} comes from a fork; yok works only on same-repo pull requests`,
      );
    }
    const discussion = unwrap(await host.discussion(pr));
    const conflicts = unwrap(await pullRequestConflicts(host, cwd, pr, deps.exec));
    return { ok: true, value: toFacts(viewed, discussion, conflicts) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};

const USAGE = "usage: pr.ts collect PR   (a pull request number in this repo, or its URL)";

export const main = async (argv: readonly string[]): Promise<void> => {
  const [command, pr, ...extra] = argv;
  if (command !== "collect" || pr === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const facts = await collect(pr);
  if (!facts.ok) {
    console.error(facts.error);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(facts.value, null, 2)}\n`);
};

if (import.meta.main) await main(process.argv.slice(2));

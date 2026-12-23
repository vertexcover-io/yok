#!/usr/bin/env bun
import { type GitHostDeps, openGitHost, type Result } from "@yok/sdk";
import { collectComments, type ReviewComment } from "./reviewers/index.ts";

export type Collected = Readonly<{ pr: string; comments: readonly ReviewComment[] }>;

// The pull request's outside review findings from each named reviewer.
export const collect = async (
  pr: string,
  reviewers: readonly string[],
  deps: GitHostDeps = {},
  cwd: string = process.cwd(),
): Promise<Result<Collected>> => {
  const host = await openGitHost(cwd, deps);
  if (!host.ok) return host;
  const discussion = await host.value.discussion(pr);
  if (!discussion.ok) return discussion;
  const comments = collectComments(discussion.value, reviewers);
  return comments.ok ? { ok: true, value: { pr, comments: comments.value } } : comments;
};

const USAGE = "usage: comments.ts collect PR --reviewers NAME[,NAME]   (a PR number or URL)";

export const main = async (argv: readonly string[]): Promise<void> => {
  const [command, pr, flag, names, ...extra] = argv;
  if (
    command !== "collect" ||
    pr === undefined ||
    flag !== "--reviewers" ||
    names === undefined ||
    extra.length > 0
  ) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const collected = await collect(
    pr,
    names.split(",").filter((name) => name !== ""),
  );
  if (!collected.ok) {
    console.error(collected.error);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(collected.value, null, 2)}\n`);
};

if (import.meta.main) await main(process.argv.slice(2));

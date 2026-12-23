import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect } from "./comments.ts";

const COMMIT = "afa2a5b11519273ab1e89377c338dd5ce41da763";
const AT = "2026-11-30T10:00:00Z";

const BODY = `<picture><img alt="Medium" src="https://xhawk.ai/review/v3/severity/medium.svg" align="absmiddle"></picture> <picture><img alt="Correctness" src="https://xhawk.ai/review/v3/category/correctness.svg" align="absmiddle"></picture>\n\n**Force machine-readable git diff paths**\n\nBody.\n\n<sub>Reviewed by [XHawk](https://app.xhawk.ai) for commit [\`afa2a5b\`](https://github.com/o/r/commit/${COMMIT})</sub>`;

const ghPr = {
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  title: "T",
  body: "B",
  headRefName: "feat",
  baseRefName: "main",
  headRefOid: "0123456789abcdef0123456789abcdef01234567",
  isDraft: false,
  isCrossRepository: false,
};

const threadPage = {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "PRRT_1",
              isResolved: false,
              isOutdated: false,
              path: "metrics/coverage.ts",
              line: 60,
              originalStartLine: null,
              originalLine: 58,
              diffSide: "RIGHT",
              subjectType: "LINE",
              comments: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    databaseId: 11,
                    author: { login: "xh" },
                    authorAssociation: "NONE",
                    body: BODY,
                    url: "https://github.com/o/r/pull/7#discussion_r11",
                    createdAt: AT,
                    originalCommit: { oid: COMMIT },
                    diffHunk: "@@",
                  },
                ],
              },
            },
          ],
        },
      },
    },
  },
};

const repo = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-misses-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "orchestrate.config.yaml"), "version: 2\n");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  git("remote", "add", "origin", "git@github.com:o/r.git");
  return dir;
};

test("SC9823: collect reads a PR through the pull-requests module and returns its kept comments", async () => {
  const exec = async (_command: string, args: readonly string[]) => {
    if (args[0] === "api") return { code: 0, stdout: JSON.stringify(threadPage), stderr: "" };
    const reply = args[3] === "comments,reviews" ? { comments: [], reviews: [] } : ghPr;
    return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
  };

  const collected = await collect("7", ["xhawk"], { exec }, repo());

  if (!collected.ok) throw new Error(collected.error);
  expect(collected.value.pr).toBe("7");
  expect(collected.value.comments).toMatchObject([
    {
      id: "xhawk-11",
      title: "Force machine-readable git diff paths",
      severity: "Medium",
      path: "metrics/coverage.ts",
      line: 58,
    },
  ]);
});

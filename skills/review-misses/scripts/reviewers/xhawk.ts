import type { PRComment, PRDiscussion } from "@yok/sdk";
import type { ReviewComment } from "./index.ts";

const SOURCE = "xhawk";
const SEVERITY_BADGE = /<img alt="([A-Za-z]+)" src="https:\/\/xhawk\.ai\/review\/v\d+\/severity\//;
const CATEGORY_BADGE = /<img alt="([^"]+)" src="https:\/\/xhawk\.ai\/review\/v\d+\/category\//;
const FOOTER = /<sub>Reviewed by \[XHawk\][^\n]*?\/commit\/([0-9a-f]{40})\)<\/sub>/;
const OFF_DIFF_MARK = "<!-- xhawk-ai:off-diff-findings -->";
const TITLE = /^\*\*(.+)\*\*\s*$/m;
const DETAILS = /<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g;
const SUMMARY_TITLE = /<strong>([\s\S]*?)<\/strong>/;
const SUMMARY_PLACE = /<code>([^<:]+):(\d+)<\/code>/;

const SEVERITIES = ["Critical", "High", "Medium", "Low"] as const;

const severityOf = (text: string): ReviewComment["severity"] | null => {
  const found = SEVERITY_BADGE.exec(text)?.[1];
  return SEVERITIES.find((severity) => severity === found) ?? null;
};

// The body a person reads: no badges, no footer.
const cleanBody = (body: string): string =>
  body
    .replace(/<picture>[\s\S]*?<\/picture>/g, "")
    .replace(FOOTER, "")
    .trim();

type Thread = PRDiscussion["threads"][number];

const fromThread = (thread: Thread): readonly (ReviewComment & { at: string })[] => {
  const [first] = thread.comments;
  if (first === undefined) return [];
  const severity = severityOf(first.body);
  if (severity === null) return [];
  return [
    {
      id: `${SOURCE}-${first.id}`,
      source: SOURCE,
      title: TITLE.exec(first.body)?.[1]?.trim() ?? "",
      body: cleanBody(first.body),
      severity,
      category: CATEGORY_BADGE.exec(first.body)?.[1] ?? "",
      path: thread.path === "" ? null : thread.path,
      line: thread.originalLine ?? thread.line,
      reviewedCommit: FOOTER.exec(first.body)?.[1] ?? (thread.originalCommit || null),
      at: first.createdAt,
    },
  ];
};

const fromOffDiff = (comment: PRComment, reviewedCommit: string | null): readonly ReviewComment[] =>
  [...comment.body.matchAll(DETAILS)].flatMap(([, summary = "", details = ""], index) => {
    const severity = severityOf(summary);
    if (severity === null) return [];
    const place = SUMMARY_PLACE.exec(summary);
    return [
      {
        id: `${SOURCE}-${comment.id}-${index + 1}`,
        source: SOURCE,
        title: SUMMARY_TITLE.exec(summary)?.[1]?.trim() ?? "",
        body: details.replace(/^\s*<br>/, "").trim(),
        severity,
        category: CATEGORY_BADGE.exec(summary)?.[1] ?? "",
        path: place?.[1] ?? null,
        line: place?.[2] === undefined ? null : Number(place[2]),
        reviewedCommit,
      },
    ];
  });

// Every finding the reviewer left: line comments first, then those outside the diff.
export const readXhawk = (discussion: PRDiscussion): readonly ReviewComment[] => {
  const inline = discussion.threads.flatMap(fromThread);
  const newest = inline.toSorted((a, b) => b.at.localeCompare(a.at))[0]?.reviewedCommit ?? null;
  const outside = discussion.comments
    .filter((comment) => comment.body.includes(OFF_DIFF_MARK))
    .flatMap((comment) => fromOffDiff(comment, newest));
  return [...inline.map(({ at: _at, ...comment }) => comment), ...outside];
};

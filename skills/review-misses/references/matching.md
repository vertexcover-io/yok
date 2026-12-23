# Matching an outside comment to our review

Our review is the code-review stage's `review.md` (every pass is in it) and the fixer's records in
`fixes/review-ROUND.json` beside it. Match each outside comment to at most one of our findings.

## It is the same finding when all three hold

1. **Same file.** Our finding's `file:line` names the comment's file. A comment with no file
   matches only a finding that names no file and the same problem.
2. **Nearby lines.** Our line is within 15 lines of the comment's, or both name the same function.
   Line numbers drift between the commit we reviewed and the one the outside reviewer read: when
   they differ, read the function at each commit before deciding.
3. **Same problem.** Both describe the same failure: the same trigger leading to the same wrong
   result. Two problems on the same line are two findings.

## Then pick the comment's ourReview

- `missed`: no finding of ours matches.
- `left-open`: a finding matches, and it ended `still open` or `left`, or under **Left unfixed**.
- `fix-failed`: a finding matches and it ended `closed`, yet the outside reviewer found the
  problem in a commit after that fix: the fix did not hold.

When two of our findings could match, take the one whose problem is closest, and say which in
your notes. Never match on file alone.

# Chapters

How to split the change into the chapters every level is organised by.

## What a chapter is

A chapter is a group of changed files a reviewer can hold in mind at once because they serve one purpose: one decision, one contract, one behaviour. It is named for that purpose ("One way to send"), never for a folder or a file type. A test file goes with the code it tests. Every changed file sits in exactly one chapter.

## Order

Order chapters the way the change is best understood, each building on the ones before:

1. **Decision**: the ADR, schema or type that the rest follows from.
2. **Contract**: the interfaces and shared functions other code now calls.
3. **Behaviour**: the code that does the new thing, one chapter per behaviour.
4. **Surface**: what a person touches, such as screens, commands, messages and docs for users.
5. **Mechanical**: what needs no reading.

A change rarely has all five. Skip what it lacks.

## How many

Four to eight. Fewer than four and a chapter is too big to review in one sitting; more than eight and the chapter list is too long to scan.

A change of one or two files is one chapter, or two when it holds two purposes. Its page stays small to match: one idea, a before and after, and at the tour a step-through only when there is a flow to follow.

Make the last chapter the one for what needs no reading: renames, regenerated files, lockfiles, a changed import path. A reviewer skips it knowingly, which beats meeting those files scattered through the others.

## Reading effort

Give each chapter one of `skim`, `quick read`, `normal read`, `read with care`. Set it by risk, not by size:

- **read with care**: a mistake here loses data, breaks a contract other code relies on, or touches security, money or concurrency. Also a chapter a review left an open finding in.
- **normal read**: new behaviour with tests.
- **quick read**: a small, plain change, or tests and docs that follow a chapter already read.
- **skim**: mechanical.

A 12-line change to a lock is `read with care`; a 900-line generated client is `skim`.

## What a file counts as

`snapshot` gives every file a kind from its name: product, test, docs or generated. The counts by kind on the page and the size bar rest on it.

- **A test helper is test**: a file tests run on, such as a fake, a mock, a stub or a fixture, though it holds no test itself.
- **A file a command writes is generated**: a lockfile, a build output, a recorded timing or type file.
- **A skill's `SKILL.md` and its references are product**: they are the instructions an agent runs, so a change to them changes behaviour. Its README is docs and its evals are test.
- **Where the name misleads, say the kind in `chapters.json`**, in the chapter's `kinds`. `check chapters` prints the counts by kind with it applied, and `check` judges the page's counts by it.

## A file with two unrelated changes

It still sits in one chapter, the one its larger or riskier change belongs to. Another chapter may show the file's other hunk and say which chapter owns the file; only the owner counts its lines.

## On a restart

Chapters are frozen from the first `publish`: the same chapters, with the same numbers, each keeping the files it has. `check chapters` holds this. Three things change:

- **A file `snapshot` lists under `unassigned`** joins the chapter whose purpose it serves, or the last, mechanical chapter when it serves none.
- **A file the new head no longer changes** leaves its chapter. A chapter left with no file stays, with an empty `files` list, and says on the page that its change was taken back.
- **A title, a `does` or an effort the new commits made wrong** is rewritten, in `chapters.json` and in the chapter's row. The chapter keeps its number and its purpose; when its purpose itself moved, say so in its row.

Then run `check chapters` again.

## chapters.json

Write `explanation/chapters.json`:

```json
{
  "chapters": [
    {
      "id": 1,
      "title": "Learn the inbox",
      "does": "Adds the per-session inbox every later chapter sends through.",
      "effort": "normal read",
      "files": ["packages/sdk/src/inbox.ts", "packages/sdk/src/inbox.test.ts", "packages/sdk/src/socket-double.ts"],
      "kinds": { "packages/sdk/src/socket-double.ts": "test" }
    }
  ]
}
```

- `id` counts up from 1 in reading order.
- `title` is a few words; `does` is one sentence a reviewer can repeat.
- `files` are paths from the repo's root, as the snapshot lists them. A renamed file goes by its new path.
- `kinds` is optional: by path, the kind of a file of this chapter whose name misleads, one of `product`, `test`, `docs` and `generated`.

`check chapters` names every file in no chapter, in two, or not in the diff, and prints each chapter's files and added and removed lines and the totals by kind, which are the numbers the page's counts must carry. A file's own added and removed lines, for its `delta`, are in `snapshot.json`.

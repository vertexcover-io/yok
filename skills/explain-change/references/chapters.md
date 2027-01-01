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

Four to eight. Fewer than four and a chapter is too big to review in one sitting; more than eight and the skim no longer fits a screen. A change of a few files may honestly need two or three.

Make the last chapter the one for what needs no reading: renames, regenerated files, lockfiles, a changed import path. A reviewer skips it knowingly, which beats meeting those files scattered through the others.

## Reading effort

Give each chapter one of `skim`, `quick read`, `normal read`, `read with care`. Set it by risk, not by size:

- **read with care**: a mistake here loses data, breaks a contract other code relies on, or touches security, money or concurrency. Also a chapter a review left an open finding in.
- **normal read**: new behaviour with tests.
- **quick read**: a small, plain change, or tests and docs that follow a chapter already read.
- **skim**: mechanical.

A 12-line change to a lock is `read with care`; a 900-line generated client is `skim`.

## A file with two unrelated changes

It still sits in one chapter, the one its larger or riskier change belongs to. Another chapter may show the file's other hunk and say which chapter owns the file; only the owner counts its lines.

## New files on a restart

Chapters are frozen once a level is published: none is added, removed or renumbered, and no file moves. When `snapshot` lists a file under `unassigned`, add it to the chapter whose purpose it serves, or to the last, mechanical chapter when it serves none. Take a file the new head no longer changes out of its chapter; a chapter left with no file stays, with an empty `files` list, and says on the page that its change was taken back. Then run `check chapters` again.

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
      "files": ["packages/sdk/src/inbox.ts", "packages/sdk/src/inbox.test.ts"]
    }
  ]
}
```

- `id` counts up from 1 in reading order.
- `title` is a few words; `does` is one sentence a reviewer can repeat.
- `files` are paths from the repo's root, as the snapshot lists them. A renamed file goes by its new path.

`check chapters` names every file in no chapter, in two, or not in the diff, and prints each chapter's files and added and removed lines, which are the numbers the page's counts must carry.

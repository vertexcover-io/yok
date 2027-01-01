# The page kit

The markup the stylesheet, the page script and the checks understand. Layout is yours: this file fixes only the names. `publish` adds the stylesheet and the script to the page, so write no `style`, `script` or `link` element, load no font or image from the network, and close every element you open, since the checks read the page as written.

## Contents

- [Skeleton](#skeleton)
- [Levels](#levels)
- [Chapters and counts](#chapters-and-counts)
- [Hunks and notes](#hunks-and-notes)
- [Cited lines](#cited-lines)
- [Classes](#classes)
- [Folds and links](#folds-and-links)
- [Step-through](#step-through)
- [Check yourself](#check-yourself)
- [Figures](#figures)
- [Tokens](#tokens)

## Skeleton

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>What a user of the product gets</title>
</head>
<body>
<main>
<h1>What a user of the product gets</h1>
<nav class="levels" aria-label="Level of detail">
<button data-show="skim">Skim</button>
<button data-show="tour">Tour</button>
<button data-show="deep-dive">Deep-dive</button>
</nav>
<section id="at-a-glance" data-level="skim">…</section>
<section id="how-it-works" data-level="tour">…</section>
<section id="chapters">
<h2>Chapters</h2>
<section class="chapter" id="chapter-1">…</section>
</section>
<section id="check-yourself" data-level="deep-dive">…</section>
</main>
</body>
</html>
```

Write all three buttons from the first skim on: the script hides a button whose level the page does not hold yet. Section ids are yours to choose, in lowercase words joined by `-`, each used once.

## Levels

- **Mark a section with the level it belongs to**: `data-level="skim"`, `data-level="tour"` or `data-level="deep-dive"`, on any element. The switch shows a section from its level up, so a tour section is hidden at the skim and shown at the tour and the deep-dive.
- **Leave unmarked what every level shows**: the title, the switch, and the chapter list.
- **Give each level at least one section outside the chapters**, such as `at-a-glance` for the skim. `check` asks for it, except for a tour or deep-dive written for some chapters only.
- **Order the page for the deepest reader.** Sections of all levels sit in one reading order; a lower level shows fewer of them.

## Chapters and counts

One element per chapter of `chapters.json`, whatever the level:

```html
<section class="chapter" id="chapter-2" data-effort="read with care">
<header>
<span class="number">2</span>
<h3>One way to send</h3>
<span class="chip">read with care</span>
<span class="counts" data-files="6" data-added="98" data-removed="25"></span>
</header>
<p>What the chapter does, in one line.</p>
<div data-level="tour">…</div>
</section>
```

- **The element itself is the chapter's skim.** Its tour goes in one child marked `data-level="tour"`. Its deep-dive is the file `chapters/2.html`, which `publish` puts at the end of the chapter as `<div class="deep-dive" data-level="deep-dive" data-block="2">`; never write that wrapper yourself.
- **`data-effort`** takes the chapter's effort from `chapters.json`; `read with care` gets the accent edge.
- **Counts live in attributes**, and the stylesheet prints them, so a count is written once. Leave the element empty. Inside a chapter the three numbers are that chapter's totals. Outside one they are the whole change's, or with `data-kind="product"` (or `test`, `docs`, `generated`) that kind's, or with `data-chapter="3"` that chapter's. `check chapters` prints every total; `check` compares each one with the diff.
- **A bar of where the code is**: `<div class="bar">` holding one child per kind, each sized with `style="flex-grow: LINES"`.

## Hunks and notes

Code reaches the page only as the `hunk` command prints it:

```
explain hunk packages/sdk/src/agent.ts            prints the file's changed line ranges
explain hunk packages/sdk/src/agent.ts 139-151    prints the figure for those lines
```

Paste the figure unchanged: `check` compares every line of it with the diff. Line numbers are the file's at the snapshot's head; a removed line shows where it stood and carries its old number.

Pin a note to a line by adding one list inside the figure, after the `div class="code"`:

```html
<ol class="notes">
<li data-line="144">Ask: what reaches the agent when both inboxes are set?</li>
<li data-line="-118">The check that used to live here moved to line 144.</li>
</ol>
</figure>
```

`data-line` is a line number the hunk shows; `-N` pins the removed line N. Each note says what to ask of that line.

A `pre` is for made-up data, such as a terminal screen or a JSON message, and sits inside an element marked `data-example`. Code from the repo is never typed into one.

## Cited lines

Every `path:line` in the page's text is checked against the snapshot: write `packages/sdk/src/agent.ts:144`, or the shorter `agent.ts:144` when only one changed file ends in that name or the text sits inside an element with `data-path="packages/sdk/src/agent.ts"`. A file the change does not touch is cited by its full path. Take the number from `hunk` output, or for a file the change does not touch from the file at the snapshot's head (`git show HEAD_SHA:PATH`), never from the working tree.

Made-up data that looks like a citation, such as a host and port `files.example.com:8080`, goes inside an element marked `data-example`, which the check skips and the stylesheet outlines.

## Classes

| Class | Use |
|---|---|
| `row` | Items side by side that wrap: chips, a title and its state |
| `grid` | Equal columns that stack on a phone: before and after, three concept panels |
| `panel` | A bordered block; add `accent` for the one that matters most |
| `chip` | A short label; add `ok`, `warn`, `bad` or `info` for real state, `reported` for a state nobody re-checked |
| `chapter` | A chapter, as above |
| `hunk`, `notes` | Printed by `hunk`; notes as above |
| `finding` | An open item: a heading row with chips, then a `dl` of where, what goes wrong, smallest fix, who confirmed it |
| `correction` | A line that corrects something a lower level said |
| `check` | A check line in a deep-dive: a place and what to look for there |
| `files` | The list of a chapter's files |
| `why`, `label`, `muted`, `notice`, `big` | The why sentence; a small label; secondary text; a line that needs the eye, such as "changed since you last looked"; the deciding number of a figure |
| `scroll` | Wrap a wide table so it scrolls in place; give each `td` a `data-label` for the phone layout |

## Folds and links

- **A fold** is a `details` element with a `summary`. `data-open-at="deep-dive"` opens it once the reader reaches that level and closes it below; with no attribute it stays as the reader left it, and `open` starts it open.
- **A link inside the page** is `<a href="#chapter-2">`. Following one shows the level that holds the target, opens the folds around it and scrolls there, so any element with an `id` can be linked from a comment or a chat message. `check` names a link whose id the page does not hold.

## Step-through

```html
<div class="stepper">
<div class="branches">
<button data-branch="menu">A menu is open</button>
<button data-branch="idle">The agent is idle</button>
</div>
<figure>
<div class="flow">
<div class="box" data-box="page"><b>Run page</b>comment box</div>
<div class="box" data-box="inbox"><b>Inbox</b>one per session</div>
</div>
<figcaption>…</figcaption>
</figure>
<ol class="steps" data-branch="menu">
<li data-lit="page">The reviewer sends "use the v2 endpoint". <a href="#chapter-1">Chapter 1</a></li>
<li data-lit="page inbox">The server writes it to the session's inbox.</li>
</ol>
<ol class="steps" data-branch="idle">…</ol>
</div>
```

The script adds Back and Next, shows one list at a time, marks the current step and lights each element whose `data-box` the step's `data-lit` names. With one flow, leave out `branches` and `data-branch`. A `data-box` can sit on an HTML `box` or on an SVG `g class="box"`. Without the script the lists read as plain numbered steps.

## Check yourself

```html
<div class="question">
<p>A comment arrives while a menu is open. What does the agent see?</p>
<details class="answer"><summary>Nothing until the menu closes</summary><p>That was the old behaviour. <a href="#chapter-2">Chapter 2</a></p></details>
<details class="answer" data-right><summary>The comment, at once</summary><p>The inbox is read before the menu. <a href="#chapter-2">Chapter 2</a></p></details>
</div>
```

A choice opens to say whether it is right and why; `data-right` marks the right one.

## Figures

- **One figure per idea**, in a `figure` with a `figcaption` that says what to see in it.
- **Names and numbers go in the figure**, with the deciding number large (`big`).
- **One accent per figure**: `lit` on the boxes that changed, `new` (dashed) on a box that did not exist before.
- **Warning and danger colours only for real state**: a failing check, an open finding. Never for emphasis.
- **Motion only when a still drawing cannot show it**; the step-through is the one moving part the kit has.
- **Inline SVG or HTML, never ASCII art.** In HTML, `flow` lays `box` elements in a row with arrows between. In SVG, use `g class="box"` around a `rect` and its `text`, `text class="sub"` for the second line, and `class="arrow"` on lines and paths.

## Tokens

Colours and fonts come from custom properties, light and dark both: `--bg`, `--panel`, `--panel-2`, `--line`, `--border`, `--fg`, `--muted`, `--faint`, `--accent`, `--info`, `--ok`, `--warn`, `--del`, each of the last five with a `-soft` background, and `--heading`, `--ui`, `--mono`. Use them in an SVG's `fill` and `stroke` (`fill="var(--accent-soft)"`) and write no colour value of your own. A `style` attribute is for sizes and positions only.

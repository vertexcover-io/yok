# The page kit

The markup the stylesheet, the page script and the checks understand, for what every level holds. What only the tour and the deep-dive use is in `page-kit-deeper`. Layout is yours: this file fixes only the names. `publish` adds the stylesheet and the script to the page, and the checks read the page as written, so close every element you open.

The page opens inside the run viewer with the viewer's own rights, so it runs no code, loads no file and sends no request. Text taken from a pull request, a comment or a commit message goes in as text, with `&`, `<` and `>` escaped. The `links` check passes a page that keeps to this, and names everything else:

- **Elements**: the HTML and SVG that show something. It fails on `script`, `style`, `link`, `base`, `form`, `iframe`, `frame`, `object`, `embed`, and SVG's `set` and `animate` elements.
- **A link** (`href`): on an `a` element, `#ID`, a full `http` or `https` address, or `mailto:`. On every other element, such as an SVG `use`, `#ID` alone. A path or a file's name fails.
- **A source** (`src`, `poster`): a `data:` address that holds the image. Anything else fails. A screenshot is named with `data-picture`, as "Screens" below shows, and carries no `src` of its own.
- **`url(...)`**: `url(#ID)` alone, as an arrow's `marker-end` needs. A `style` attribute holds sizes and positions, with no `url(...)`, `@import` or backslash.
- **Attributes**: it fails on an event attribute, such as `onclick`, and on `http-equiv`, `action`, `formaction`, `ping`, `srcset` and `background`.
- **Entities**: an attribute a browser reads is written plainly, with no entity but `&amp;`. `alt`, `title`, `aria-` and `data-` attributes hold words and may hold any.

## Contents

- [Skeleton](#skeleton)
- [Levels](#levels)
- [The order of the page](#the-order-of-the-page)
- [Chapters and counts](#chapters-and-counts)
- [Ready, size and where to look](#ready-size-and-where-to-look)
- [Cited lines](#cited-lines)
- [Classes](#classes)
- [Folds and links](#folds-and-links)
- [Screens: pictures and mocks](#screens-pictures-and-mocks)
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
<section id="problem" data-level="skim"><h2>The problem</h2>…</section>
<section id="change" data-level="skim"><h2>The change</h2>…</section>
<section id="how-it-works" data-level="tour"><h2>How it works</h2>…</section>
<section id="ready" data-level="skim"><h2>Is it ready?</h2>…</section>
<section id="where-to-look" data-level="skim"><h2>Where to look</h2>…</section>
<section id="chapters">
<h2>Chapters</h2>
<section class="chapter" id="chapter-1">…</section>
</section>
<section id="check-yourself" data-level="deep-dive"><h2>Check yourself</h2>…</section>
</main>
</body>
</html>
```

- **Write all three buttons from the first skim on.** The script hides a button whose level the page does not hold yet.
- **The seven sections are children of `main` and carry these ids**, each with its title alone in an `h2` as its first child. The script numbers the sections the level shown holds, lists them in the contents and folds each by its heading.
- **Every other id is yours to choose**, in lowercase words joined by `-`, each used once.

## Levels

- **Mark a section with the level it belongs to**: `data-level="skim"`, `data-level="tour"` or `data-level="deep-dive"`, on any element. The switch shows a section from its level up, so a skim section shows at every level, and a tour section is hidden at the skim and shown at the tour and the deep-dive.
- **Leave unmarked what every level shows**: the title, the switch, and the chapter list.
- **A deeper level adds to a section; it opens no second section on the same subject.** Inside a section that every level shows, wrap what a deeper level adds in one `div data-level`: the tour's findings go inside "Is it ready?" in a `div data-level="tour"`, under the skim's table.

## The order of the page

The page reads top to bottom as one line of thought, and that order is the same at every level. A deeper level makes the same sections longer.

| Section | The skim holds | The tour adds | The deep-dive adds |
|---|---|---|---|
| The problem | what was wrong, with one case | what a reader must know first (background) | |
| The change | what was done, the ideas in a line each, before and after, what changes for people | each idea explained with its example | |
| How it works | | the pieces, one example step by step, the decisions | |
| Is it ready? | the answer, the `ready` table, and each open item in one line | each open item in full: where, what goes wrong, the smallest fix, who confirmed it | each item re-checked |
| Where to look | the true size, "look here first" | | |
| Chapters | each chapter's line, what to review, its files | what changed and why, per chapter | the check lines, hunks, notes and tests |
| Check yourself | | | the questions |

- **Anything else goes inside one of the seven**, under an `h3`, with an `h4` for a part of that. The skim guide names the parts that appear only when they apply and the section each goes in. The stylesheet sets headings and blocks apart, so write a heading as a heading, never as a bold line.
- **Refer to a section by its title**, never by a number: the script's numbers count only the sections the level shown holds, so the skim reads 1 to 5.
- **Say once what the next section is for** where the step is not obvious, in the last sentence of the one before it.

`check` names a section of `main` that is none of the seven, one out of this order, and an `h2` numbered by hand.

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
<dl>
<dt>Review</dt><dd>What a careful reader should make sure of, in one or two lines.</dd>
<dt>Connects to</dt><dd>What it receives from or hands to its neighbours, in one line.</dd>
<dt>Tests</dt><dd>What covers it and what does not, in one line.</dd>
</dl>
<ul class="files">
<li><code>packages/sdk/src/agent.ts</code> <span class="delta">+41 −6</span> what changed in it, in a few words <span class="chip warn">contract</span></li>
</ul>
<details><summary>5 more files</summary><ul class="files">…</ul></details>
<div data-level="tour">…</div>
</section>
```

- **The element itself is the chapter's skim.** Its tour goes in one child marked `data-level="tour"`. Its deep-dive is the file `chapters/2.html`, which `publish` puts at the end of the chapter.
- **`data-effort`** is the chapter's effort as `chapters.json` gives it; `read with care` gets the accent edge.
- **Counts live in attributes**, and the stylesheet prints them, so a count is written once. Leave the element empty. Inside a chapter the three numbers are that chapter's totals. Outside one they are the whole change's, or with `data-kind="product"` (or `test`, `docs`, `generated`) that kind's, or with `data-chapter="3"` that chapter's. `check chapters` prints every total.
- **The file list names every file of the chapter once**, in the chapter's element, at every level: the ones that matter in the open `files` list and the rest in the fold under it. Each item opens with the file's full path in a `code`, then its `delta` as `snapshot.json` gives it. A deeper level adds to this list and writes no second one.
- **A bar of where the code is**: `<div class="bar">` holding one child per kind, each sized with `style="flex-grow: LINES"`.

`check` compares each effort, count and delta with `chapters.json` and the snapshot, and names a file its chapter never names.

**What the script makes of the chapters.** Write them stacked, in reading order; the script builds the rest from what the page holds:

- **A strip of one tile per chapter**, with its number, title, effort, size beside the largest chapter, counts, and how many "look here first" and open items link to it. The reader chooses a tile and that chapter alone shows under the strip, with its tour and deep-dive at those levels. The first chapter marked `read with care` is chosen at the start. A link to a chapter, or to anything inside one, chooses it, and "Show all chapters" stacks them again.
- **"Reading order" and "Most risk first".** The second orders the chapters by the best place of a `look` item that links to the chapter, then by effort, then by how many open items link to it. A chapter keeps its number in either order.
- **"Look here" and "Open here" in each chapter's row**, in either order: the `look` items and the `open` items that link to the chapter, copied from those lists. So link each such item to its chapter, and write it once, in its own list.
- **A "Reviewed" tick** per chapter, which the reader's browser keeps.

**A map of the pieces**, when the change has pieces to draw, goes into the Chapters section above the chapters:

```html
<figure class="chapter-map">
<svg viewBox="0 0 460 120" role="img" aria-label="The pieces the chapters change">
<g class="box" data-chapter="1"><rect x="10" y="36" width="150" height="48" rx="6"/><text x="85" y="64" text-anchor="middle">Preview code</text></g>
<g class="box" data-chapter="2"><rect x="300" y="36" width="150" height="48" rx="6"/><text x="375" y="64" text-anchor="middle">File sender</text></g>
<path class="arrow" d="M160 60H298"/>
</svg>
<figcaption>The pieces of the feature, each marked with the chapter that changes it.</figcaption>
</figure>
```

- **`data-chapter`** on a piece is the number of the chapter that changes it. The script shows the map beside the chosen chapter with that chapter's piece lit, and a reader who presses a piece gets its chapter. A chapter with no piece, such as docs, lights nothing, and the script says so.
- **It may be the tour's pieces drawing again**, with ids of its own. Leave every piece unlit: the script lights the chosen one.
- **A change with no pieces to draw has no map**, and the strip stands alone.

`check` names a piece whose `data-chapter` is no chapter. Print, and a page without the script, show every chapter stacked in reading order, with the map above them.

## Ready, size and where to look

```html
<p class="why">Not yet: the last commit has had no review.</p>
<table class="ready">
<tr><th>Checks</th><td><span class="chip ok">pass</span></td><td>Build and test pass on the last commit.</td></tr>
<tr><th>Review</th><td><span class="chip warn">1 commit not reviewed</span></td><td>The saved review stops one commit short. <a href="#chapter-3">Chapter 3</a></td></tr>
<tr><th>QA</th><td><span class="chip reported">did not run</span></td><td>Nothing was tried in the running app, as reported.</td></tr>
</table>

<div class="bar labelled">
<span style="flex-grow: 122" data-label="read: 122"></span>
<span style="flex-grow: 4522" data-label="moved: 4,522"></span>
<span style="flex-grow: 580" data-label="tests: 580"></span>
</div>

<ol class="look">
<li><span class="chip warn">unreviewed</span> The comment list is fetched again when a newer one arrived meanwhile. <code>packages/server/src/viewer.html:2210</code> <a href="#chapter-3">Chapter 3</a></li>
</ol>
```

- **`why`** is the answer: the one sentence that opens "Is it ready?".
- **`ready`** is the table under it: what a merge depends on, its state as a chip, and what that means here.
- **Open items at the skim** go under the table as `<ul class="open">`, one `li` per item: `<li id="open-1"><span class="chip warn">medium</span> A crafted Markdown file can freeze the server for seconds. <a href="#chapter-3">Chapter 3</a></li>`. An item nobody rated carries `<span class="chip">not rated</span>`.
- **`bar labelled`** prints each part's `data-label` under it. Each part is a count of added lines: its number stands in its label and is its `flex-grow`. `check` makes sure that each part is drawn at the number its label gives and that the parts add up to the lines the change adds. Which lines belong in which part is yours to get right.
- **`look`** is the "look here first" list: a tag as a chip, one line, the place, and the chapter.

## Cited lines

Every `path:line` in the page's text is checked against the snapshot: write `packages/sdk/src/agent.ts:144`, or the shorter `agent.ts:144` when only one changed file ends in that name or the text sits inside an element with `data-path="packages/sdk/src/agent.ts"`. A file the change does not touch is cited by its full path.

- **Take the number from `explain hunk PATH`**, which prints the file's changed line ranges, and `explain hunk PATH RANGE`, which prints those lines with their numbers at the snapshot's head. For a file the change does not touch, read it at the head with `git show HEAD_SHA:PATH`.
- **A line the change removed has no number at the head.** In a sentence, name the thing and the file it was removed from, and cite the head line that now stands where it was.
- **Made-up data that looks like a citation**, such as a host and port `files.example.com:8080`, goes inside an element marked `data-example`, which the check skips and the stylesheet outlines.

`check` passes any line the file has, so a citation a few lines off still passes. `explain cites LEVEL` prints what that level shows: every `path:line` with the sentence it stands in and the line of code it points at, for you to read the one against the other.

## Classes

| Class | Use |
|---|---|
| `row` | Items side by side that wrap: chips, a title and its state |
| `grid` | Equal columns that stack on a phone: before and after, three concept panels |
| `panel` | A bordered block; add `accent` for the one that matters most |
| `chip` | A short label; add `ok`, `warn`, `bad` or `info` for real state, `reported` for a state nobody re-checked |
| `chapter`, `files`, `delta`, `counts`, `bar`, `chapter-map` | A chapter and its parts, and the map of the pieces, as above |
| `why`, `ready`, `open`, `look`, `bar labelled` | The parts of "Is it ready?" and "Where to look", as above |
| `label`, `muted`, `notice`, `big` | A small label; secondary text; a line that needs the eye, such as "changed since you last looked"; the deciding number of a figure |
| `shot`, `mock`, `lit`, `new` | A real picture of a screen; a drawn one; the element that changed; one that was not there before |
| `scroll` | Wrap a wide table so it scrolls in place; give each `td` a `data-label` for the phone layout |

## Folds and links

- **The contents list** is built by the script from the `h2` of each of the seven sections, with the chapters under "Chapters". It lists only what the level shown holds.
- **A section folds** from the control the script puts at the start of its heading, and "Fold all" beside the level switch folds or unfolds every one of them. Each starts open. Following a link opens whatever hides its target, and chooses the chapter that holds it.
- **A fold of your own** is a `details` element with a `summary` that says what is inside and how much. `data-open-at="deep-dive"` opens it once the reader reaches that level and closes it below; with no attribute it stays as the reader left it, and `open` starts it open.
- **A link inside the page** is `<a href="#chapter-2">`, and any element with an `id` can be linked. `check` names a link whose id the page does not hold.
- **A link to something a deeper level adds sits in a `span` marked with that level**: `<span data-level="tour"><a href="#idea-inbox">how</a></span>`. `publish` writes each lower level's own file by cutting the deeper content out, and the link is then cut with its target. `check` names a link that one of those files would keep without its target.

Without the script the page shows everything in order, with no contents list, no section numbers and nothing folded.

## Screens: pictures and mocks

A screen of the product is shown as a real picture where the run has one, and drawn where it has none.

```
explain picture .yok/RUN/artifacts/verification/screenshots/03-chat-list.png --as chat-list --alt 'The chat list with one chat open' --caption 'The new chat list, with the open chat marked. QA scenario 3, step 2.'
```

```html
<figure class="shot">
<img data-picture="chat-list.jpg" alt="The chat list with one chat open">
<figcaption>The new chat list, with the open chat marked. QA scenario 3, step 2.</figcaption>
</figure>

<div class="mock">
<div class="mock-bar">Code · docs/shot.png</div>
<div class="mock-body">…rows, buttons and panels as plain elements…</div>
</div>
```

- **`explain picture`** stores the screenshot under `explanation/pictures/`, 1000 pixels wide at most (`--max-width N` for another width), and prints the `shot` figure. Paste the figure unchanged: the page names the picture, and `publish` puts it into `explanation.html`. A picture takes at most 200 KB and a page's pictures 2000 KB; `check` names a picture the folder lacks and a page over that.
- **The caption says what the picture shows and where it came from**: the source's scenario and step. Open the picture and look at it before you write the caption and the `alt`.
- **A `mock`** is a simplified drawing of a screen: its frame, the few elements the change touches, and made-up content. Draw only what the reader must recognise; `lit` marks the element that changed and `new` one that was not there before. Build it from plain elements and the kit's classes. Its caption or label says it is drawn.
- **A before and after** is two of them in a `grid`, a picture or a mock on each side.
- **A video** is named on the page by its scenario and its file, since a page holds none.

## Figures

- **One figure per idea**, in a `figure` with a `figcaption` that says what to see in it.
- **Names and numbers go in the figure**, with the deciding number large (`big`).
- **One accent per figure**: `lit` on the boxes that changed, `new` (dashed) on a box that did not exist before.
- **Warning and danger colours only for real state**: a failing check, an open finding.
- **Inline SVG or HTML, never ASCII art.** In HTML, `flow` lays `box` elements in a row with plain arrows between. In SVG, use `g class="box"` around a `rect` and its `text`, `text class="sub"` for the second line, and `class="arrow"` on lines and paths.
- **A `pre` holds data**: a message, a command's output, a screen of text, taken from the change where the change has it. Data you made up goes inside an element marked `data-example`.

## Tokens

Colours and fonts come from custom properties, light and dark both: `--bg`, `--panel`, `--panel-2`, `--line`, `--border`, `--fg`, `--muted`, `--faint`, `--accent`, `--info`, `--ok`, `--warn`, `--del`, each of the last five with a `-soft` background, and `--heading`, `--ui`, `--mono`. Use them in an SVG's `fill` and `stroke` (`fill="var(--accent-soft)"`) in place of a colour value of your own.

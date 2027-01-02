# The page kit, for the tour and the deep-dive

The markup only the tour and the deep-dive use. It adds to `page-kit`, which holds the skeleton, the order of the page, the chapters and the rules every level keeps.

## Contents

- [Ideas, comparisons, checklists and pieces](#ideas-comparisons-checklists-and-pieces)
- [Drawings with labelled arrows](#drawings-with-labelled-arrows)
- [Step-through](#step-through)
- [Hunks and notes](#hunks-and-notes)
- [Open items in full](#open-items-in-full)
- [Check yourself](#check-yourself)

## Ideas, comparisons, checklists and pieces

```html
<article class="idea" id="idea-inbox">
<h3><span class="number">1</span> The comment goes to the inbox, and nothing is typed</h3>
<div class="compare">
<div><span class="label">Before</span><p>yok types the comment into the terminal. An open menu swallows it.</p></div>
<div class="lit"><span class="label">Now</span><p>yok writes one line to the agent's inbox. The menu does not matter.</p></div>
</div>
<p>Two or three sentences on what to notice in the figure above.</p>
<h4>What must hold</h4>
<ul class="checklist">
<li class="yes">A comment sent while a menu is open is delivered. <code>delivery.test.ts:41</code></li>
<li class="no">A draft in the input box survives when yok has to type.</li>
<li>No Enter is pressed when no input box shows.</li>
</ul>
</article>

<dl class="pieces">
<dt>Inbox</dt><dd>Holds a message for the agent whatever its terminal shows. <a href="#chapter-2">Chapter 2</a></dd>
<dt>Fast model</dt><dd>Says whether a comment makes an open menu pointless. <a href="#chapter-4">Chapter 4</a></dd>
</dl>
```

- **`idea`** is one idea of the change: a numbered `h3` that states it as a sentence, then its figure, then the words.
- **`compare`** holds before and now as two cards side by side; `lit` marks the one that is new. Use it for words and small figures; a before and after of a screen is two `mock` elements in a `grid`.
- **`checklist`** is a list of things that must hold. `yes` marks an item the change's tests or the code show to hold, `no` one that does not hold, and an item with neither is still to be checked.
- **`pieces`** is a `dl` of the pieces that take part: each name in a `dt` and what it does in its `dd`, under the drawing of them.

## Drawings with labelled arrows

A drawing whose arrows carry labels is an SVG, since the HTML `flow` draws plain arrows:

```html
<svg viewBox="0 0 460 120" role="img" aria-label="The run page sends comment c1 to the inbox">
<defs><marker id="tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z" fill="var(--muted)"/></marker></defs>
<g class="box" data-box="page"><rect x="10" y="40" width="130" height="44" rx="6"/><text x="75" y="60" text-anchor="middle">Run page</text><text class="sub" x="75" y="75" text-anchor="middle">comment box</text></g>
<g class="box lit" data-box="inbox"><rect x="320" y="40" width="130" height="44" rx="6"/><text x="385" y="60" text-anchor="middle">Inbox</text><text class="sub" x="385" y="75" text-anchor="middle">one per session</text></g>
<path class="arrow" d="M140 62H318" marker-end="url(#tip)"/>
<text class="sub" x="229" y="54" text-anchor="middle">comment c1, one line</text>
</svg>
```

- **Size**: a `viewBox` about 460 wide beside a step-through's views, and 900 for a full-width figure.
- **A piece** is `g class="box" data-box="NAME"` holding a `rect`, its `text` (12px) and a `text class="sub"` (10px) under it.
- **An arrow** is `path class="arrow"` with `marker-end` pointing at one `marker` defined in the drawing's own `defs`, and a `text class="sub"` beside its middle that says what travels along it.
- **A second copy of a drawing gets its own ids**, the marker's included, since an id appears once on a page.

## Step-through

```html
<div class="stepper" data-example>
<div class="branches">
<button data-branch="menu">A menu is open</button>
<button data-branch="idle">The agent is idle</button>
</div>
<div class="stage">
<figure>…the drawing, its pieces marked data-box…<figcaption>…</figcaption></figure>
<div class="views">
<div class="view" data-view="typed"><span class="label">On the reviewer's screen</span>…a mock of the comment box…</div>
<div class="view" data-view="sent"><span class="label">On the wire</span><pre>…the message…</pre></div>
</div>
</div>
<ol class="steps" data-branch="menu">
<li data-lit="page" data-view="typed">The reviewer sends "use the v2 endpoint".</li>
<li data-lit="page inbox" data-view="sent">The server writes it to the session's inbox. <a href="#chapter-1">Chapter 1</a></li>
</ol>
<ol class="steps" data-branch="idle">…</ol>
</div>
```

- **The script shows one story at a time, and of it one step at a time**, large, with its number. The reader moves with Back and Next, the arrow keys, or the numbered dots.
- **`data-lit`** names the `data-box` values the step lights. A `data-box` sits on an HTML `box` or on an SVG `g class="box"`.
- **`data-view`** names the `view` the step shows in place of the others. A `view` holds what is true at that step: a picture of the screen (a `shot`, about 460 wide) or a small `mock` of it, or the message or row in a `pre`, with a `label` saying where the reader is looking. Steps may share a view, and a step that names none keeps the view of the step before it.
- **With one story**, leave out `branches` and `data-branch`.
- **`stage`** lays the drawing and the views side by side, and one above the other on a narrow screen.
- **Keep the steps near one length and the views near one height.** Every step sits in one box as tall as the longest, and every view in one as tall as the tallest, so the page holds still while the reader steps.

`check` names a step whose `data-view` is no `view` of its stepper, and a name in `data-lit` that is no `data-box` there.

## Hunks and notes

Code reaches the page only as the `hunk` command prints it, inside the tour or the deep-dive:

```
explain hunk packages/sdk/src/agent.ts            prints the file's changed line ranges
explain hunk packages/sdk/src/agent.ts 139-151    prints the figure for those lines
explain hunk packages/sdk/src/agent.ts 139-151 --note='144=Ask: what reaches the agent when both inboxes are set?' --note='-118=The check that used to live here moved to line 144.'
```

- **Paste the figure unchanged.** `check` compares every line of it with the diff. Line numbers are the file's at the snapshot's head; a removed line shows where it stood and carries its old number.
- **A note is `LINE=TEXT`**, written with `--note=` so that a leading `-` is read as part of it. LINE is a line number the hunk shows, and `-N` pins the removed line N; the command refuses a line the hunk does not show. The command prints the figure with the notes in place, as `<ol class="notes"><li data-line="144">…</li></ol>`.
- **TEXT goes into the page as markup**, so it may hold a `code` element, and a literal `&` or `<` is written escaped. Each note says what to ask of that line.
- **A `pre` never holds code from the repo.** A test's input or expected output that is a literal in a changed test file is code: show it with `hunk`. A `pre` holds what the code produces when it runs: a message, a command's output, a screen of text.

`check` names a hunk that differs from the diff, a note on a line its hunk does not show, and a hunk the skim shows. It warns, and fails nothing, when a `pre` holds lines the change adds to or removes from a product file: move them to a hunk when they are code.

## Open items in full

```html
<div data-level="tour">
<article class="finding" id="finding-1">
<div class="row"><h3>A comment can be lost when permission prompts are skipped</h3><span class="chip bad reported">high</span></div>
<dl>
<dt>Where</dt><dd><code>packages/core/src/agents/claude.ts:212</code> <a href="#chapter-3">Chapter 3</a></dd>
<dt>What goes wrong</dt><dd>The page says "Delivered" and the agent never reads the comment.</dd>
<dt>Smallest fix</dt><dd>Read the inbox before the prompt check.</dd>
<dt>Confirmed by</dt><dd>The reviewer, who ran it against a stand-in socket.</dd>
</dl>
</article>
</div>
```

- **`finding`** is one open item in full. It goes after the skim's `open` list in "Is it ready?", and the item's line links to it from inside a `span data-level="tour"`.
- **`correction`** is a line that corrects something a lower level said: `<p class="correction">…</p>`, beside the sentence it corrects.
- **`check`** is a check line in a deep-dive: `<div class="check"><code>agent.ts:144</code><span>what to look for there</span></div>`.

## Check yourself

```html
<div class="question">
<p>A comment arrives while a menu is open. What does the agent see?</p>
<details class="answer"><summary>Nothing until the menu closes</summary><p>That was the old behaviour. <a href="#chapter-2">Chapter 2</a></p></details>
<details class="answer" data-right><summary>The comment, at once</summary><p>The inbox is read before the menu. <a href="#chapter-2">Chapter 2</a></p></details>
</div>
```

A choice opens to say whether it is right and why; `data-right` marks the right one.

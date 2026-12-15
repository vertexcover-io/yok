# Choosing a fix

How to settle each open choice from evidence. Both `duo-audit` and `duo-fix` follow it.

## Rules that always hold

1. Any value read from the screen, a size, an inset or a trait can change while the app runs. Code that stores one recomputes it on change.
2. Ask about the view's own space (bounds, size class, safe area), never about the device (model, idiom, orientation, screen).
3. Branch on size class or available space. A check for the Duo itself, such as `isDuo`, is never the fix.
4. `#available(iOS 27.1, *)` is not a Duo check. Ordinary iPhones run that code from iOS 27.2.
5. Point sizes and inset numbers for the Duo are unverified (3p). Read them at run time.

## What "every caller" means

Where a fix reference says to update every caller, or every caller in the repo, it means every caller this run covers: the whole app in a ready run, the named screens in a screens run. A screen outside the run is never edited; it keeps the old version.

## Pick in this order

The first rule that settles the choice wins.

1. **Right both ways.** When a platform fact is unverified, pick the fix that is correct whether or not it holds.
2. **Read the lifecycle.** Inside a layout or draw pass (`layoutSubviews`, `viewDidLayoutSubviews`, `viewIsAppearing`, `draw(_:)`, `updateConstraints`, SwiftUI `body`), read the view's own traits, bounds and window on the spot. In `init`, `viewDidLoad`, a background queue or a static context, pass the value in or move the work into a layout pass.
3. **Stored or used once.** A value used once needs only the swap. A stored value also needs the recompute-on-change hook in the same edit.
4. **Who calls it.** Only code this run covers: change the helper and update every caller. Screens outside the run as well: two versions, as `duo-audit.screens` says under "Shared code", with no question. Code outside the repo: `[outside callers]`.
5. **What consumes it.** It drives layout: size class or own bounds. It drives image, video or sensor rotation: the device or capture side. It picks an asset or feeds analytics: not a layout use, dismiss it.
6. **Match the codebase.** When two spellings are both valid, use the one the project already uses.
7. **Follow the frame.** The Figma frame for that pose settles a visual choice. No frame: `[needs design]`.
8. **Documented beats observed.** (SDK) over (Apple) over (3p) over (app). Implement the documented behaviour and check it in the simulator.
9. **Smallest complete fix.** The fewest call sites touched, never a partial fix.

## How sure

- `sure: high`: a rule above picked the choice from evidence you found.
- `sure: low`: you looked for the evidence and it is absent, or the only basis is an unverified platform claim. The issue then asks a question, and its `check` says what to look at in the simulator.

A rule that turns on the deployment target, when no build setting gives one: choose the fix for the older iOS, and say so in `why`.

## When to ask a person

Settle everything else from the repo: the branch body, names, comments, tests, callers in the repo, `Info.plist`, build settings, deployment target, frames and git history. Ask only on these grounds:

| Ground | Meaning |
|---|---|
| `[outside callers]` | Code outside this repo calls the thing. |
| `[rule not in code]` | A product or business rule with no trace in the repo. |
| `[ship risk]` | A release call: removing a key, raising the minimum iOS, adopting multiple windows. |
| `[needs design]` | A design choice with no frame. |
| `[needs device]` | Only real hardware can show it. |

## Source tags

(SDK) a fact from Apple's headers · (Apple) Apple's documentation · (3p) third-party notes · (app) seen only in a shipped app's code · (inferred) reasoned, not read anywhere. (3p), (app) and (inferred) are unverified. A ⚠ marks an API name that is often written wrong: use the spelling shown.

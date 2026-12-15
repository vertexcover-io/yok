# Fixing: fixed-size, animations

## Contents

- Fixed sizes and sizes read once
- The closed display is short
- Layout code that now runs many times
- Custom open and zoom animations

## Fixed sizes and sizes read once

**Cause:** A fold resizes the app mid-session, but the code read the size once and kept it, or compares against known iPhone sizes that this device never matches.

**Fix**
1. Keep a first size read in `viewIsAppearing`; the size is valid there, but it does not run again on a fold.
2. Redo all size-dependent work in `layoutSubviews` / `viewDidLayoutSubviews`.
3. Use `viewWillTransition(to:with:)` only for work on the change itself. It is not called for every width change: a split view changing mode, or a full-screen modal closing, changes the width with no call (app). So also compare the size in `viewDidLayoutSubviews`.
4. Delete device-size checks and tables.
5. Decide from the size class (compact or regular width) or from the available space.
6. Target compact width on the outer display (closed) and regular width on the inner display (open).
7. UIKit: adopt Auto Layout so views resize on their own (Apple).

**Agent decides**
- `viewIsAppearing` hit → read whether the value is stored and whether `layoutSubviews` / `viewDidLayoutSubviews` recomputes it → bug when stored or when nothing lays out again; otherwise Skip.
- Size read outside a layout pass (`init`, `viewDidLoad`, a static or background context) → read where the value is used → move the read into `layoutSubviews` / `viewDidLayoutSubviews` of the view that uses it and read that view's own `bounds`; a helper with no view: add a size parameter and update every caller in the same edit.
- Stored size-derived value (property, cache, constraint constant, `itemSize`, rendered image) → read who owns it → a `UIView` subclass: recompute in `layoutSubviews`; a view controller: recompute in `viewDidLayoutSubviews`, behind a compare with the last laid-out size; SwiftUI: derive it in `body` from `GeometryReader` or `onGeometryChange` and store nothing. A value used once inside a layout pass needs only the swap.
- `viewWillTransition(to:with:)` hit → read what the body does → animates alongside the change or dismisses transient UI: keep; computes sizes or layout: move that part to `viewDidLayoutSubviews` behind the size compare, because some width changes arrive with no call (app).
- Fixed width or breakpoint with no layout for other sizes → read the branch bodies, any iPad layout in the project, the outer and inner Figma frames → compact shows what the screen shows on iPhone today; regular uses the frame when one exists, else the iPad layout, else the compact layout expanded to the space with text held to a readable width (`sure: low` for the last; simulator check: open the device and look for stretched rows, over-long lines and clipped content).
- Width threshold → read what each side of the branch does → swaps whole layouts: use the size class; sizes one element (column count, item width): use the available space.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Size read once, then kept | Size read at launch or in `viewIsAppearing`, then stored. Hides well. sim: resize an iPhone Mirroring window. | Redo size-based layout in `layoutSubviews` / `viewDidLayoutSubviews`. `viewWillTransition(to:with:)` for work on the change itself. | `viewIsAppearing` is right for the first read but does not run again on a fold. |
| Check against a known device size | `bounds.height == 844`; tables of known iPhone sizes. | Delete the check or table. A branch that swaps whole layouts: size class. A branch that sizes one element: available space (rule under Agent decides). | No known iPhone size matches this device. |
| Fixed widths and breakpoints | Fixed point values, device-width tables, thresholds in the style of width above 390. | Remove them. Target compact width (outer display) and regular width (inner display). | Same rule for design files: see "Design review (Figma)" in `duo-audit.design-audit`. |
| Grid keeps old cell sizes after a fold | `sizeForItemAt`, `itemSize =`, `UICollectionViewFlowLayout` with sizes worked out from the width. | In `viewDidLayoutSubviews` compare `collectionView.bounds.size` with the last value; if it differs call `collectionView.collectionViewLayout.invalidateLayout()` (app). | Values that grow on each run, and screens kept off screen: "Layout code that now runs many times". |

## The closed display is short

**Cause:** The outer display is 466 by 678 points, about as tall as an iPhone SE and much shorter than any current iPhone; screens stacked for a tall phone run out of height.

**Fix**
1. Pin the buttons at the bottom at natural height; the rest scrolls in what is left (app).
2. Choose the layout from the view's own shape, not the model. Signal uses the width-to-height ratio of `view.bounds` and treats the outer display like an old 9:16 phone (app).
3. Fit a fixed-shape card inside the safe area instead of filling the height (app).
4. Never pass a negative leftover height to the bottom controls (app).

**Agent decides**
- A screen taller than the closed display → read what it is → Fix 1 for a stack of content and buttons (onboarding, sign-in, paywall); Fix 3 for a fixed-shape card (camera preview, story card); Fix 2 only when the two shapes need different layouts, keyed on `view.bounds`, never on the model.

## Layout code that now runs many times

**Cause:** Code that ran once per screen now runs on every fold, turn and resize; some was never safe to run twice, and some does not run at all for an off-screen view.

**Fix**
1. Make layout repeat-safe: keep the base value and set `constant = base + extra` each run. NetNewsWire had `titleLeading.constant += ...` (app).
2. Do size work in the layout pass, only when the size really changed: compare `bounds.size` with the last size (app).
3. Grid: in `viewDidLayoutSubviews` compare `collectionView.bounds.size` with the last value; if it differs call `collectionView.collectionViewLayout.invalidateLayout()` (app).
4. Reused screen: a view outside the window gets no size or trait updates and comes back after a fold with the old size. Call `layoutIfNeeded()` on its container right after adding it back (app).

**Agent decides**
- A `+=` or `-=` on a layout value → read which method holds it → Fix 1 when the method can run more than once (layout pass, transition, trait change); leave a one-shot path such as an init.
- Rebuilding a SwiftUI view with `.id(width)` → read what state it holds (`@State`, page index, scroll position) → allowed when none; otherwise make the layout follow its size.
- Fix 2 and 3 on code that has no Duo symptom yet → read whether a size-dependent value is set outside the layout pass → apply on that evidence alone: the two apps that shipped it do not name the Duo, they shipped with the Duo work, and the fix is right on every device.

**Watch out**
- Firefox rebuilt a SwiftUI pager on width change with `.id(containerWidth)` (app). It throws away the pager's state. Do not copy it where there is state to lose.

## Custom open and zoom animations

**Cause:** The animation asks the new screen where the picture will end up before that screen has its final size; on an ordinary iPhone the old size happened to match.

**Fix**
1. Give the new view its final size first: `toView.frame = transitionContext.finalFrame(for: toViewController)`.
2. Then `toView.layoutIfNeeded()`.
3. Only then read target frames and start the animation (app).
4. Add the view UIKit hands over for the transition, not one kept from earlier (app).

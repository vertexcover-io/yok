# Fixing: fold-regions

## Contents

- The fold and the cameras (reserved regions)
- Keeping things off the fold: what shipped
- System boxes lag right after a fold or turn

## The fold and the cameras (reserved regions)

**Cause:** Hardware takes parts of the view (the fold is a division, a camera is an occlusion); system parts work around both, but hand-placed parts must ask where the regions are.

**Fix**
1. Audit centered layouts: two columns, or else a displacement (moving a thing off the fold).
2. Prefer system containers and presentations; most of the work is free.
3. Replace a custom split or overlay with `ArrangementView`.
4. Only then query regions by hand. SwiftUI: `reservedRegions(kind:options:layoutDirectionBehavior:)` on a `GeometryProxy`, from `GeometryReader` or `onGeometryChange`. UIKit: `reservedRegions(kind:)` or `reservedRegions(kind:options:)` on a `UIView`, iOS 27.1 (SDK). They return `UIView.ReservedRegion` values (Apple).
5. The default query returns active regions only; pass `.includeInactive` for the rest (SDK). For the flat fold, read the inactive region's frame and leave room for it: "An inactive region still has a frame, so you can leave room for it" (Apple). Do not guess its size.
6. Keep controls out of each region's `frame`. The `frame` already includes the `margins` (SDK).
7. Move, resize or reorganize. Never remove.

**Agent decides**
- Content that could cross the fold → read the container → a system split view, sheet, alert or menu: do nothing; a scrolling list: do nothing unless a row holds a control at mid-width (see "System containers" in `duo-fix.containers`); a custom fixed layout: query `reservedRegions(kind:)` in the layout pass and apply the rules below.
- Centered layout → read what it holds → exactly two views that each fill a side (media and controls, list and detail): `ArrangementView`; more than two groups, or a grid: an even number of columns with the gap on the division; one unit: displacement, moving the smaller group and leaving the larger one where it is.
- Centered element, which region → read what it is and does (purpose decides, and it changes with pose) → transient UI (a custom alert): trailing side when book-folded; tappable control in the laptop-like pose: bottom half; content read at a distance in that pose: top half; control tied to one view (a focused search field): stays over that view, adapts width and position; otherwise the shortest move, lined up with its source.
- Group of elements → read whether they refer to each other (a menu anchored to its photo, a label and its control, a shared container) → linked: move as a unit; standalone: move alone.
- Region query options → read what the result drives → structure that must not change as the device bends (column count, gutter, which side a group lives on): pass `.includeInactive` and use each returned `frame` as it is, whatever its width; a move wanted only while folded (one control off the curve): the default query, which returns active regions only (SDK).
- Code that expects a fixed number of regions (one camera, exactly three) → iterate the returned list and test each `frame` against the strip the control needs.
- SwiftUI `layoutDirectionBehavior` → read what consumes the frames → a custom `Layout` or other direction-aware placement: `.mirrors` (default); physical coordinates: `.fixed`.
- Existing region code → read whether a system container, a system presentation or an arrangement could carry the screen → yes: use that first (order of the Fix steps); no: keep the query.
- UIKit region read site → `viewDidLoad`, `init` or a stored property: move to `updateConstraints()`; already in `layoutSubviews` / `viewDidLayoutSubviews`: move to `updateConstraints()` when the view uses constraints; frame-based layout: keep a fresh read there and store no region (`sure: low`, tracking there is (app) only; simulator check: fold partly without rotating or resizing and confirm the layout moves).
- ObjC region kind constant → do not type a spelling from memory → reuse one the project already compiles, else copy it from the `UIViewReservedRegionKind` declaration in the UIKit headers of the SDK the project builds with.
- Hand-built button, menu, sheet, alert or popover that can sit mid-screen → the popup rule in "Sheets and popups" in `duo-fix.sheets-popups`.
- Region API → read the deployment target → below iOS 27.1: add an availability check.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Custom control with no fold avoidance | Hand-built buttons, menus, sheets, alerts and popovers that can sit mid-screen. | Content a system part can hold: use the system part. Otherwise build fold avoidance with the region APIs (rule in "Sheets and popups" in `duo-fix.sheets-popups`). | System parts nudge buttons off the curve for free. |
| Content or a control sits in the fold | Centered content. Layouts that span the full width as one piece. Confirm partly folded. | System container first, then `ArrangementView`, then query regions and move the control. | Scrolling content may pass under the curve. |
| Division and occlusion regions treated the same | Region queries: check the `kind` asked for and what is done with it. | `.division` for the fold: put content on one side. `.occlusion` for cameras: move clear of the frame. | Occlusion: "occluded by an element". Division: where "an element should divide into two" (SDK). ObjC type: `UIViewReservedRegionKind` (SDK). The ObjC constants are given as `divisionRegionKind` / `occlusionRegionKind`; those two spellings were not checked (3p). |
| Outer front camera covers content | Hand-placed content in the outer display's corner that ignores the safe area. | Keep foreground in the safe area. Custom UI: query `.occlusion` and stay clear of each `frame`. | Always active. It grows into the Dynamic Island for Live Activities. |
| Inner front camera appears under the UI | Occlusion regions read once and stored. Screens that start a camera stream. device: the simulator has no camera. | Treat it as a change. Animate through it. UIKit: read in `updateConstraints()`. | Active only while that camera streams. Hidden the rest of the time. |
| Occlusion query returns more than cameras | Code that expects one camera, or exactly three regions. | Handle a list. Test each region against the strip the control needs. | The Dynamic Island and window controls are reported too. |
| Layout reshuffles every time the device bends | `reservedRegions(` without `.includeInactive`, driving column count or similar. | Structure (column count, gutter, sides): pass `.includeInactive` and make stable choices, like an even column count. A move wanted only while folded: act on `isActive` regions only. | The default returns active regions only (SDK). A flat fold is inactive but "still has a frame, so you can leave room for it" (Apple). An older Tech Talk said zero width. Leave room for the frame so the layout does not jump when the device folds. |
| Hand-positioned control ignores reserved regions | Manual frames, custom `Layout`, hand-set constants, and no `reservedRegions(` call. | Query (Fix step 4). Use `frame`, `isActive` (`active` in ObjC), `kind`, `margins`, and `id` (SwiftUI) or `identifier` (UIKit) (SDK). Keep the control out of `frame`. | SwiftUI takes a third parameter. The id is stable. `ReservedRegion` is `Identifiable`, so it can drive a `ForEach`. iOS 27.1. |
| Region frames wrong in right-to-left layouts | SwiftUI: each `reservedRegions(` call; check `layoutDirectionBehavior`. UIKit: `directionalLayoutMargins`, `leadingAnchor` or `NSDirectionalEdgeInsets` fed from a region frame. Test a right-to-left language. | SwiftUI: keep the default `.mirrors` for a custom `Layout`; pass `.fixed` for physical frames. UIKit: turn a fold frame into left and right values; use `layoutMargins`, not `directionalLayoutMargins`. | The hardware does not move. UIKit has no such parameter, so the app must use physical sides itself. NetNewsWire's find bar sat on the wrong side of the fold until it did (app). |
| Padding by `margins` a second time | Code that adds `margins` to `frame` before placing controls. | Controls: stay out of `frame`, no extra padding. Media: inset `frame` by `margins` to get the bare hardware area. | ⚠ `frame` is the region's rect "including the margins" (SDK). The Tech Talks do not mention `margins`. |
| Region frame assumed to lie inside the view | Query in one view, position in another. Code that assumes `frame` sits inside `bounds`. | Query in the view that does the positioning. Frames start at `(0, 0)`, the top-leading corner of that view. | Only regions that overlap the queried view come back, so a small view can get an empty list. A frame can have a negative origin or run past the bounds. |
| Custom SwiftUI `Layout` places subviews at the wrong offset | A custom `Layout` that uses `reservedRegions(` and adds `bounds.origin` early. | Compute from zero. Add `bounds.origin` only when placing each subview. | Bounds in `placeSubviews(in:proposal:subviews:cache:)` do not always start at `(0, 0)`. SwiftUI only. |
| UIKit reads regions once and keeps them | `reservedRegions(` in `viewDidLoad`, `init`, or stored in a property. A hand-built observer. | Read in `updateConstraints()`. Set constants from the frames, then call `super.updateConstraints()`. The one place Apple documents: "UIKit tracks the regions you read in `updateConstraints()` and runs it again when the regions change" (Apple). | No observer needed. The three apps that ship fold code read in `layoutSubviews` or `viewDidLayoutSubviews` instead (app). Nextcloud's comment says a read there is tracked too, even when the size stays the same (app). Apple's pages do not say that. ObjC: `reservedRegionsOfKind:` / `reservedRegionsOfKind:options:` (SDK). |
| Control moves for a region that does not touch it | Region code with no `frame.intersects(` check against the control's own strip. | Keep only frames that cross the strip. Set the `constant` to the largest `maxY`. With none over the strip, set it to 0. | Test the strip the control needs, not the whole view. |
| Centered element stays on the fold | Audit centered layouts. | Move it into the region that fits its purpose once folded (rule under Agent decides). | Displacement can cover one button or a whole container. |
| Displacement splits things that belong together | For each moved element: does it work alone, or as part of a unit? | Move a lone element alone. Move a unit together. | Example: a context menu pulled away from its photo. |
| Displaced element moves too far | sim: fold and watch how far things travel. | Keep moves short. Line up both the element and its source around the fold. | Distance weakens the link between them. |
| Scrolling content relocated between regions | Displacement or region code on articles, feeds, documents or lists. | Remove code that moves whole scrolling content across the fold. Keep code that only puts one row's controls on one side. | Scrolling content is exempt from fold avoidance. Rows with controls: see "System containers" in `duo-fix.containers`. |
| Transient UI on the wrong side when book-folded | Where custom alerts go while the device is folded like a book. | Send transient things to the trailing side. | That is near where they show once the device closes. |
| Tabletop pose puts controls on the wrong half | sim: prop the device like a laptop. | Top: content read at a distance. Bottom: tappable controls. | The bottom is the stable surface. |
| Contextual control moved away from its view | Controls tied to one view, like a focused search field. | Keep it over the view it searches. Adapt its width and position as the device folds. | Same as staying over the keyboard on iPhone. |
| Split or grid loses a column or cuts a cell at the fold | Custom splits and grids on the inner display, partly folded. | Split: rebalance to an even 50/50. Grid: keep outer margins and widen the gap at the hinge. | Every cell stays whole, inside one region. |
| Content or a function removed while folded | Views hidden or dropped by fold state or pose. | Move, resize or reorganize instead. Never remove. | Everything stays reachable in every pose. |
| Region code written before cheaper options were tried | `reservedRegions(` on screens that could use a system container or an arrangement. | Follow the order of the Fix steps above. | The hinge angle is the wrong tool for layout. |

**Unsure**
- A region read in `layoutSubviews` / `viewDidLayoutSubviews` is tracked and runs again when the regions change (app); Apple documents that for `updateConstraints()` only (Apple). Code so it is right either way: a view that uses constraints reads in `updateConstraints()`; a frame-based view keeps a fresh read in its layout pass and stores no region. Simulator check: with the screen up, fold partly without rotating or resizing; the layout must move. If it does not, add a read in `updateConstraints()` that calls `setNeedsLayout()`.

## Keeping things off the fold: what shipped

**Cause:** Hand-placed views do not know where the fold is, and the fold is physical: it does not swap sides with the reading direction.

**Fix**
1. Read the fold inside a layout method: `reservedRegions(kind: .division)` in `layoutSubviews` or `viewDidLayoutSubviews` (app). Apple documents a different place: "UIKit tracks the regions you read in `updateConstraints()` and runs it again when the regions change" (Apple). With constraints, prefer that.
2. Check the region before using it: does it cross the view, is it wider than tall or taller than wide, is there room on both sides? Nextcloud needs a fold that runs the full width with space above and below (app).
3. Then split the screen. Nextcloud puts the media or the editor above `frame.minY` and the controls below `frame.maxY` (app).
4. Put a two-column divider on the fold's centre line while it is active (app).
5. UIKit: turn a fold frame into left and right values, not leading and trailing. Use `layoutMargins`, not `directionalLayoutMargins`. NetNewsWire's find bar was on the wrong side in right-to-left until it changed (app).
6. Delta moves its pause menu to one half with `ArrangementView` and `.arrangementViewStyle(.split)` (app).
7. Unit-test the layout with made-up fold frames: Nextcloud's `updateLayout(divisionFrames:)` (app).

**Agent decides**
- Where to read the fold → read how the view is laid out → `updateConstraints()` with constraints (Apple); `layoutSubviews` or `viewDidLayoutSubviews` with frames (app).
- A custom fold-aware control → read whether a system control does the same job → use the system control when one exists; Fix 2 to 5 otherwise.
- Which split → read how the screen is built → SwiftUI screen of two regions: `ArrangementView` with `.arrangementViewStyle(.split)` (Fix 6); a screen that already lays out by hand: Fix 2 and 3; an existing two-column container: Fix 4.

**Unsure**
- Whether a read in `layoutSubviews` is tracked: Nextcloud's comment says a read in a layout method is tracked, so the method runs again when the fold changes even if the size does not (app); Apple's pages do not say a read in `layoutSubviews` is tracked. Code so it is right either way: in a frame-based view also read the regions in `updateConstraints()`, the tracked place (Apple), and call `setNeedsLayout()` there (inferred). Simulator check: at one window size move the hinge from flat to half folded; does the layout move off the fold with no resize?

**Watch out**
- `frame` already includes the margins (SDK). Do not add them again.
- The cheapest fix is a system control. NetNewsWire later deleted its fold-aware find bar and used the system find bar (app).

## System boxes lag right after a fold or turn

**Cause:** Right after the change the system's reports still describe the old pose: Telegram measured `reservedRegions(kind: .occlusion)` (camera and status boxes) as "transitional for up to 0.6s after every rotation and fold", seeing the old shape, a stray box or none; safe area insets lag the same way, and during an unfold the scene can still report the outer screen (app).

**Fix**
1. Read reserved regions and insets inside the layout pass (`layoutSubviews`, `viewDidLayoutSubviews`) so they are read again when they settle. For regions that feed constraints, Apple documents `updateConstraints()` as the tracked place (Apple).
2. Do not switch a whole layout on one early reading.
3. Last resort: Telegram keeps its own table of settled values per pose, uses it until the system's report settles, then reads the system again after a short delay (app).

**Agent decides**
- A layout switch keyed on a region or inset → read where the value is read → Fix 1 when it is cached or read once in a transition callback: read it inside the layout pass, active regions only (the default query; filter `isActive` when `.includeInactive` is passed) (SDK), so the next pass corrects an early reading; Fix 3 only when the simulator still shows a visible double jump after Fix 1 and 2.

**Unsure**
- Whether the system's reports lag after a fold or turn: Telegram measured the camera and status boxes and the safe area insets as transitional (app); the fold itself was not reported as lagging; in the saved code Telegram reads it live (app). Code so it is right either way: read all of them in the layout pass, store none, and switch no whole layout on one reading. Simulator check: fold and turn; watch the app's own bars and side column for a double jump.

**Watch out**
- 0.6 seconds was measured on the simulator, once, by one app (app). Do not put it in code.
- A table of sizes per pose is a device check. It breaks on the next device. See "`isDuo` creep" in `duo-fix.idiom-size-class`.

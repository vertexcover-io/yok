# Fixing: containers

## Contents

- System containers
- Two-view layouts (`ArrangementView`)
- Split views: what breaks after you adopt one

## System containers

**Cause:** System containers already know every pose and a hand-built one does not; but scrolling containers do not split their rows at the fold.

**Fix**
1. Use `NavigationSplitView` / `UISplitViewController`: columns collapse to one stack when closed, and show tiled or as overlays when open. Adopting a split view brings its own bugs (a hidden detail screen that keeps working, row highlights that go stale, saved layout choices the system overwrites): see "Split views: what breaks after you adopt one".
2. Use `TabView` / `UITabBarController`: they adapt in every pose.
3. Use `NavigationStack`, `List`, `ScrollView`: they resize with the app. But scrolling containers "don't split their content around a division by default" (Apple), so a row can run across the fold; for a row with a control near its middle, read the division region and lay that row out so its controls sit on one side.
4. Optional, third-party design advice that Apple's Duo design guide does not suggest (3p): on the inner display, show the tab bar as a sidebar. The advice is to set the tab bar's preferred placement to `.sidebar` (3p); no such API was found: `UITab.preferredPlacement` in UIKit is a different thing (SDK). The iOS 18 ways to get a tab bar that can turn into a sidebar are `.tabViewStyle(.sidebarAdaptable)` (SwiftUI) and `UITabBarController.mode` (UIKit) (Apple). Apple does not say they give a sidebar on the Duo; check in the simulator.

**Agent decides**
- Hand-built container → read what it does beyond the system one (grep its class for `draw(_:)`, gesture recognizers, custom transitions, pane resizing) → nothing beyond holding children and setting frames: replace it with the system container of the same shape (list and detail swapped by selection: split view; peer sections behind a row of buttons: tab view; push and pop: navigation stack; rows: `List` / `ScrollView`), in the framework the file already uses; exactly two fixed views: `ArrangementView`; behavior the system container cannot express: keep it, lay it out from its own bounds in a layout pass, and add region code for the fold.
- Content that could cross the fold → read the container → a system split view, sheet, alert or menu: do nothing; a scrolling list: do nothing unless a row holds a control at mid-width (a center constraint, spacers on both sides, a middle column), then lay that row out around the division region; a custom fixed layout: the rules in "The fold and the cameras (reserved regions)" in `duo-fix.fold-regions`.
- List row with a control near its middle → read the row layout and what the control acts on → put the control on the side of the division that holds the content it belongs to, with the shortest move; no clear owner: keep it on the side its center is on today (`sure: low`; simulator check: fold partly and confirm the control is whole and tappable on one side).
- Tab bar as a sidebar on the inner display → read whether the app already sets `.tabViewStyle(.sidebarAdaptable)` or `UITabBarController.mode` → set: leave it; not set: do not add one as part of this port; it is a question for "Design review (Figma)" in `duo-audit.design-audit`.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Custom container where a system container would adapt | Hand-built split, tab, navigation, list or scroll containers. | Use `NavigationSplitView` / `UISplitViewController`, `TabView` / `UITabBarController`, `NavigationStack`, `List`, `ScrollView`. | Custom two-view split or overlay: see "Two-view layouts (`ArrangementView`)". |
| List or scroll row runs across the fold | Rows in `List`, `ScrollView`, tables and collection views with controls near the middle. | Read the division region. Lay that row out yourself so its controls sit on one side. | Leave plain scrolling rows alone. The one case where a list screen needs region code. |

**Unsure**
- Whether `.tabViewStyle(.sidebarAdaptable)` or `UITabBarController.mode` gives a sidebar on the Duo's inner display: Apple does not say (Apple), and the advised `.sidebar` placement matches no API (3p) (SDK). Code so it is right either way: leave an existing setting, add none, and lay out each tab's content from its own safe area and size, so it fits beside a sidebar or above a tab bar. Simulator check: open the device on a tabbed screen in portrait and landscape; note whether the tabs show as a bar or a sidebar, and that no content is covered.

## Two-view layouts (`ArrangementView`)

**Cause:** An arrangement (a container for exactly two views) lays out by a rule that reads the size classes, the width-over-height ratio and whether a division is active, then decides if each view shows and what frame it gets; a hand-built pair has no such rule.

**Fix**
1. SwiftUI: put `ArrangementView(primary:secondary:)` inside a `NavigationStack`.
2. UIKit: use `UIArrangementViewController` as the root of a `UINavigationController`. Set `.primary` and `.secondary` with `setViewController(_:for:animated:)`.
3. Set a style. SwiftUI: `.arrangementViewStyle(some ArrangementViewStyle)`. UIKit: `updateArrangement(_:animated:)` with `UISplitArrangement` or `UIOverlayArrangement`.
4. Follow what the screen uses today: `HStack` / `VStack` maps to split, `ZStack` maps to overlay.
5. UIKit lookups: `viewController(for:)` and `placement(for:)`. `setViewController(nil, for:)` empties a placement.
6. SwiftUI custom style: `ArrangementViewStyle.makeBody(configuration:)` and `ArrangementView(_:)`.
7. Confirmed names: classes `UIArrangementViewController`, `UISplitArrangement`, `UIOverlayArrangement` (SDK); methods `setViewController(_:for:animated:)`, `updateArrangement(_:animated:)`, `viewController(for:)`, `placement(for:)`, `state(for:)` (Apple).

**Agent decides**
- Split, overlay or neither → read the stack used today and how the two views relate → `HStack` / `VStack`, or two peers that are both needed and never covered (a player and its transcript): split; `ZStack`, or one view over the other where partial cover is fine (controls over media): overlay; the pair also needs a column that expands and collapses, or navigation between the two: `NavigationSplitView` / `UISplitViewController`, not an arrangement.
- Which view is primary → read the two views → split: the one that works alone (it shows alone on a closed Duo in landscape); overlay: the one that should end up near the thumb, normally the top layer of the `ZStack` (the primary is drawn on top when flat or closed).
- Pane sizes → read the sizes the hand-built pair uses (frames, ratios, minimum widths, `layoutPriority`) → none: keep equal halves; a share of the container: `splitArrangementLayoutRatio(_:)` or `.fractional`; points: `splitArrangementLayoutSize(...)` or `.absolute`; the view's own ideal size: `splitArrangementFixedLayoutSize(horizontal:vertical:)`. Write these full names; the shortened spellings (3p) are not the documented ones.
- Split axis → read the stack used today → always `HStack`: `.axes(.horizontal)`; always `VStack`: `.axes(.vertical)`; switches with shape: leave the default. An axis left out shows only the primary along it.
- Columns that must expand and collapse (hand-built column toggles) → use `NavigationSplitView` / `UISplitViewController`, not an arrangement; a fixed pair stays an arrangement.
- No style set, or `.automatic` → set split or overlay explicitly by the first rule; that is right whatever the default picks.
- `animated:` on `updateArrangement(` / `setViewController(` → read the call site → first-time setup (`viewDidLoad`, before the view appears): leave; a later change the user sees (an action or a state handler): `animated: true`; a later change that must not animate (inside `performWithoutAnimation`, state restoration): write `animated: false`. An explicit argument is right whatever the default is.
- Overlay limited to one axis → `.overlay.axes(_:)` is a (3p) spelling → write it and build; build fails: drop the limit and keep the default axes.
- Arrangement inside a split view column → read whether the other columns are needed while the pair shows → not needed (a full-screen task such as a player): show the pair's screen outside the split view, in a `NavigationStack` or a tab; needed: drop the arrangement and make its secondary view a column of that split view.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Custom two-view split or overlay does not adapt | `HStack`, `VStack` or `ZStack` holding two main views. | Do Fix steps 1 to 3. | iOS 27.1. The default style is `.automatic` per one account, split per another (3p). Set the style yourself, so the result does not depend on the default. |
| Split arrangement lays out on the wrong axis | A split arrangement with no `axes` setting, where only one axis suits. | SwiftUI: `.axes(.horizontal)` on the split style. UIKit: set up `UISplitArrangement` the same way, pass it to `updateArrangement(_:animated:)`. | Default: side by side when wider than tall, primary leading; stacked when taller, primary on top. Also written `.split.axes(.vertical)` and `.overlay.axes(_:)` (3p). Apple's reference agrees on the sides: primary on top in portrait, primary leading in landscape (Apple). This is the reverse of a folded overlay, where the primary goes to the bottom or trailing side. |
| Arrangement shows only the primary view | `axes(` on a style. Test closed, in landscape. | Make the primary the view that works alone (rule under Agent decides). Keep nothing vital only in the secondary. | Two cases: a split arrangement on a closed Duo held in landscape; any arrangement along an axis left out with `axes(_:)`. An overlay on a closed Duo shows both. |
| UIKit arrangement change does not animate | `updateArrangement(` or `setViewController(` with no `animated:` argument. | Pass `animated: true`. | ⚠ The default is said to be `animated: Bool = false` (3p). Apple's page lists the `animated:` parameter; the default value was not checked. Apple's samples leave it out for the first setup, which is fine (Apple). `setViewController(nil, for:)` empties a placement. |
| Split panes are equal halves when they should not be | A split arrangement with no sizing. | SwiftUI: `splitArrangementLayoutRatio(_:)` for a share of the container. `splitArrangementLayoutSize(minWidth:idealWidth:maxWidth:minHeight:idealHeight:maxHeight:)` for points. `splitArrangementFixedLayoutSize(horizontal:vertical:)` to keep the view's ideal size. | SwiftUI only: the view with the higher `layoutPriority` gets what it asks for; the other takes the rest. UIKit: next row. |
| UIKit split pane sizes set but never applied | `setViewProperties(_:for:)` with no `updateArrangement(` after it. | Start from `UISplitArrangement.split.defaultViewProperties`. Set a `UISplitArrangement.DimensionRange` on `width` / `height`. Call `setViewProperties(_:for:)`, then `updateArrangement(_:animated:)`. | `minimum`, `preferred` and `maximum` take `.absolute(250)` or `.fractional(0.3)`. The sequence ends with the `updateArrangement` call. |
| Lone pane recenters across the fold | Custom splits that recenter the view left behind when the other is dismissed. | Use a split arrangement. The primary stays in the region the fold defines. | The main payoff of a split arrangement on this device (3p). |
| Overlay arrangement has the wrong view as primary | Each overlay arrangement: which view is primary? | Make the primary the view that should end up near the thumb. | Folded: primary goes trailing or bottom, secondary leading or top. Flat or closed: primary is drawn on top. |
| Overlay view lands on the wrong side in landscape | sim: fold in landscape and check the sides. | SwiftUI: `overlayArrangementEdge(_:)`. UIKit: `edge` on the overlay's view properties, then `setViewProperties(_:for:)`. | It sets the horizontal edge in landscape only. |
| Overlaid view keeps its stacked look | Views in an overlay arrangement that never read the stacking state. | SwiftUI: `@Environment(\.overlayArrangementZIndex)`. UIKit: `state(for:)`, then `ViewState.zIndex`. Adapt the view. | Example: a collapsed list expands once it has its own region. |
| Wrong arrangement style chosen | Is the screen built from `HStack` / `VStack`, or from `ZStack`? | Foreground over background, where partial cover is fine: overlay. Main and detail, never covered: split. | Overlay example: controls over scrolling content. Split example: a player and its transcript. |
| Navigation container placed inside an arrangement | `NavigationSplitView`, `TabView`, a split view controller or a tab bar controller inside one. | Take it out. Put the arrangement inside a `NavigationStack` or a tab. Do not put it inside a `NavigationSplitView` or split view controller: Apple's API reference says to avoid that (Apple). | Apple's symptom: part of the view can become unreachable (Apple). Arrangements have no navigation of their own. Apple's pages disagree on one point: the HIG says to place "navigation split views and tab views around it". Follow the reference; see `duo-fix.platform-facts`. |
| Arrangement nested inside a container that lays out views itself | An arrangement inside a `List`, `ScrollView`, a grid, a collection view, or a split view. | Move it out. | Apple's symptom: such a container "might cause part of your view to become inaccessible" (Apple). |
| Arrangement used where columns must expand and collapse | Arrangements with hand-built column toggles. | Use `NavigationSplitView` / `UISplitViewController`. | Fine when the two views are a fixed pair. |

**Unsure**
- Whether an arrangement may sit inside a split view: the HIG says to place "navigation split views and tab views around it"; the API reference says to avoid it (Apple). Code so it is right either way: put the arrangement in a `NavigationStack` or a tab, which both pages allow, and never in a split view column. Simulator check: every part of both views is reachable in each pose.
- Whether the default split axis follows the container's shape (wider or taller) or the device orientation: Apple's overview and its API reference differ (Apple), and so do two accounts (3p). Code so it is right either way: where only one axis suits the pair, set `axes` explicitly; where both suit, lay each pane out from its own size, never from orientation. Simulator check: open in portrait and landscape and in Split View; note which way the panes sit.

## Split views: what breaks after you adopt one

**Cause:** A split view is sometimes one column and sometimes two and switches while the app runs; the detail screen can stay loaded when hidden, and the system changes the layout by itself during a fold.

**Fix**
1. Use the standard shape. Signal threw out its own 749-line split screen for one `UITabBarController` holding three `UISplitViewController`s (app).
2. Unload a hidden detail screen: when the user is back at the list in one column, swap the detail for a placeholder, `setViewController(placeholder, for: .secondary)`. Signal's chat screen kept marking messages read behind the list (app).
3. Do that when the back move finishes, not when it starts. A cancelled back-swipe left Signal with an empty screen (app).
4. Show a lasting row highlight only when two columns show: `splitViewController?.isCollapsed == false` (app). Clear it on collapse (app).
5. Save only the user's own layout choices; the system also changes the display mode during a fold, a resize and a background snapshot. NetNewsWire skips the save while a size change is in flight, while `isCollapsed` is true, and while the scene is not `.foregroundActive` (app).
6. Do not animate a list update while the column width is changing. NetNewsWire skips the animation for half a second after a width change (app).
7. Drop iPad-only gates on split view set-up. NetNewsWire showed its sidebar on first run only on iPad (app).

**Agent decides**
- A detail screen that stays loaded when hidden → read what it starts (mark-as-read, timers, observers, playback) → Fix 2 and 3 when any of it has a visible effect; leave it when inert.
- A saved display mode → read every write site → add the three Fix 5 guards to each write that can run during a system-driven change.
- A list update during a width change → read how updates are applied (diffable data source, `performBatchUpdates`) → apply without animation while a size transition is in flight, a flag set in `viewWillTransition(to:with:)` and cleared in its completion; add NetNewsWire's half second only when the simulator still shows a stale row.
- A hand-built split container → read which of its defects map to Fix 2 to 6 → keep it and patch when all of them do; Ask about replacing it (Fix 1) only when one cannot be fixed inside it.
- Fix 4 to 6 on an app with no Duo symptom yet → read whether the split view can collapse while the app runs → apply on that evidence alone: the commits that shipped it do not name the Duo; they are in the same run of fixes. Most of Signal's split view follow-ups never name it either; the link is by timing.
- An idiom gate on split view set-up → read what the branch sets up → Fix 7 when it is about room; keep when it is a product rule named for hardware.
- Split views inside a `UITabBarController` → read the deployment target → wrap each in a plain view controller when it includes iOS 15 to 18; none otherwise.

**Watch out**
- On iOS 15 to 18 Signal had to wrap each split view in a plain view controller; without it the tab bar controller passed down the wrong size classes (app).

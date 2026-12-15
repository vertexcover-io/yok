# Design audit

How to audit the Figma frames, then the rules for the Duo design review, two-pane layouts, and paywalls and onboarding.

## Contents

- Steps
- Design review (Figma)
- Two-pane layouts
- Paywall and onboarding

## Steps

1. **List the frames.** Every image in the run's `artifacts/design/` folder, or every frame on the pages a Figma link names. Add one `frames` entry for each.
2. **Match each frame to a screen and a pose.** The pose is one of: closed upright, closed sideways, open flat upright, open flat sideways, half folded, Split View, picture-in-picture pinned. A frame for a screen outside this run gets `screen: null`, and is read no further.
3. **Read each frame against the Cases tables below.** Write what is wrong in its `findings`, naming the element.
4. **Compare the frames of one screen side by side.** Each control and each level of navigation exists in every pose.
5. **Compare each frame with the code.** Where the code cannot produce the frame, add an issue under the code category that owns it: two panes are `containers`, a fixed width is `fixed-size`, a hand-built bar is `bars`. Its `choice` states the layout the frame shows.
6. **List the poses with no frame.** Raise the matching Ask a person line once per screen, as a question on that screen's issue.

A frame that is itself wrong, such as a button on the fold, is a design finding: say it in `findings`, and ask the question on the issue it blocks. A person changes the design, not `duo-fix`.

## Design review (Figma)

**Breaks:** Buttons land in the fold or under the side controls; a feature or a level of navigation is missing in one pose; open, the app is only a stretched phone layout.

**Cause:** The design was drawn per pose or per fixed frame, but closed the controls move to the side, partly folded the inner display curves through the middle, and people open and close the device in the middle of a task.

**Detect**
- frame: on each inner-display frame, draw the fold through the middle and list every tappable thing it touches.
- frame: on each outer-display frame, check what sits under the side region.
- frame: put the closed, open and folded frames of one screen side by side; compare the controls and the levels.
- frame: check the file has frames for partly folded in portrait and landscape, Split View left and right, PiP pinned, and sheets on each display.
- frame: fixed-width elements and specs that quote a screen width.
- sim: how things move as the device bends (simulator or real device only; no frame shows it).

**Fix**
1. Report any screen not designed to two size classes: compact width for the outer display, regular width for the inner display.
2. Report fixed widths, breakpoints and any number tied to one screen.
3. Report a function or a hierarchy level (level of navigation) that differs between poses; both must be the same in every pose.
4. Ask for layout margins and horizontal safe area insets in place of fixed offsets.
5. Report a custom component where a system component exists; system components keep buttons out of the fold.
6. Report tappable things in the curve or under the side controls, and ask the designer to move them.
7. List each missing pose frame from Detect and ask the designer for it (a tabletop frame is optional).

**Skip**
- Scrollable content that crosses the fold: it need not avoid it.
- Wide items (a text button, a segmented control) drawn in the navigation bar: they stay there.
- Horizontal bars on the inner display in portrait: that pose keeps them.
- A file with no tabletop frame: that layout is optional.
- Games: most of this does not apply.

**Agent decides**
- Any visual choice in this section → read the file for a frame of that screen in that pose → frame exists: the frame decides, and the audit reports only where it breaks a row in Cases; no frame: list the pose as missing (Fix step 7) and raise the matching Ask a person line.
- Which approach an outer frame uses → read the frame → content lined up with the horizontal safe area insets: offset (the default); centered on the full display: center; a full-width layer plus an inset scrollable area: mix → report center on any screen that is not immersive, visual and non-scrolling; report mix with a control in the full-width layer.
- Screen with no outer frame → read the screen's content in code → it scrolls or holds controls: offset, the default, with no question; immersive, visual and non-scrolling: raise the offset, center or mix question.
- Inner frame that is the outer layout, only wider → read whether the content has a second level → none: not a defect (let the layout expand first (Apple, HIG)); rows that push a detail: report under Checklist 5 and suggest a split view; one stacked column of independent sections: suggest a reflow to two columns. No inner frame at all: raise the inner-display question.
- Tab bar as a sidebar → a frame draws it: the frame decides; no such frame: not a defect, suggest nothing.
- State across open and close → all of it survives by default (navigation path, scroll position, selection, typed text, playback position, presented sheets) → report a flow whose outer and inner frames show a different place or lost input.
- Control ranking for overflow → read the side region on the outer frame → frame shows the items: the ones drawn outside the overflow menu rank highest; no frame: raise the ranking question.
- Sheet with one toolbar button on the outer display → read that sheet's outer frame → button in the sheet's own bar: vertical bar off; button in the side region: default; no frame: default side bar, and raise the question.
- Toolbar mapping → trace each iPhone toolbar item to the outer frame → top maps to the top of the side region, bottom to its bottom, text buttons and segmented controls stay in the navigation bar; report anything else.
- Grid on an inner frame → count the columns → odd: report.
- Tabletop → a tabletop frame exists: check it against the "Tabletop layout drops controls" row; none: not a finding, and no question.
- Finding that rests only on a (3p) claim (tab bar as a sidebar, PiP behavior, the Split View ratio, the side of the controls) → report it as a question with its simulator check, never as a defect.

**Ask a person**
- Outer display, per screen with no outer frame: offset, center or mix? Choices: offset (default) | center (immersive, visual, non-scrolling screens only) | mix (every control in the scrollable inset area). [needs design]
- How is the inner display used? Choices: expand the existing layout | split view | reflow to columns | tab bar as sidebar (3p advice; suits information-dense apps only). [needs design]
- Which controls matter most, since app controls collapse into overflow on their own? Choices: designer ranks the controls per screen. [needs design]
- Sheet with one toolbar button on the outer display: turn its vertical bar off? Choices: off (button in the sheet's own bar, status bar turns horizontal) | default side bar. [needs design]
- Pose frames missing from the file (partly folded portrait and landscape, Split View left and right, PiP pinned, sheets on each display): Choices: designer adds the frame | audit reports the pose as not designed. [needs design]

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Checklist 1: something tappable lands in the fold or under the side controls | Draw the fold through inner frames. Check under the side region on outer frames. | Move it to the sides. In portrait, folded, use the bottom half. Use system components. | Scrollable content is exempt. |
| Checklist 2: a function or level exists in one pose only | Closed, open and folded frames side by side. List controls and levels in each. | Never tie a function to a pose. Keep the hierarchy the same on both displays. | One more level of the same hierarchy on the big display is fine. |
| Checklist 3: fixed widths or breakpoints | Fixed-width elements. Layouts that exist only at set frame sizes. Specs that quote a screen width. | Design to compact and regular width. Use layout margins and horizontal safe area insets. Make it freely resizable. | Tabletop is the one optional pose layout. |
| Checklist 4: toolbar items do not map to the side region | Trace each iPhone toolbar item to the outer frame. Mark text buttons and segmented controls. | Map top to top and bottom to bottom. Leave wide ones in the navigation bar. | Do not force wide items into the side region. |
| Checklist 5: inner display only stretches the phone layout | Compare outer and inner frames: the same layout, just wider? | First let the existing layout expand: "Don't reinvent your app when it resizes" (Apple, HIG). Then, where the content has a second level: rows that push a detail get a split view; a stack of independent sections reflows to columns (rule under Agent decides). A tab bar shown as a sidebar is third-party advice (3p). | The hierarchy stays the same. One more level on the inner display is right only "if it makes sense for your content" (Apple, HIG). |
| Checklist 6: content neither offsets, centers on purpose, nor mixes safely | Outer frames: which of the three approaches does the screen use? | Offset by default. Center only an immersive, visual, non-scrolling screen. Mix only with every control in the scrollable area (rule under Agent decides). | |
| Checklist 7: fails in Split View on a side, or with PiP pinned | Frames for the left half, the right half and PiP pinned? Where are the controls? | Design both halves. Design for a shorter height. | |
| Checklist 8: custom component redoes fold avoidance | List custom stand-ins for system sheets, alerts, menus and toolbar buttons. | Use system components. A custom one must avoid the fold itself. | |
| Checklist 9: controls swept into the side bar, away from their pane | On multi-pane frames, draw a line from each side-bar control to its pane. | Keep controls near the content they act on. | Mail: list controls go above the list. |
| Checklist 10: state changes between displays | The flow from outer to inner frame: what happens to the user's place and input? | Say that state survives open and close. Change layout only. | Default: all of it (rule under Agent decides). |
| Side controls mapping from an iPhone app | Outer frames with bars drawn across the top or bottom. | Top toolbar buttons go to the top of the side region. Bottom ones go to its bottom. The tab bar stays bottom-aligned. | Closed, controls sit on the right side. |
| Side region drawn without everything that shares it | Does the side region show the status bar and Dynamic Island? Check a Live Activity frame. | Draw it with tab bar, toolbars, back, status bar and Dynamic Island. Plan for overflow. | The Dynamic Island grows vertically. App controls collapse into overflow on their own. |
| Inner display in portrait drawn with side bars | Inner-display portrait frames. | Draw horizontal bars there. | Inner landscape does use side bars. |
| Split View frames put controls on the wrong edge | Left-half and right-half frames: which edge holds the controls? | Draw controls on the outer edge of each half. | A 50/50 split (3p). Apple does not state the ratio. The app can be on either side; the left app has its controls on the left (Apple, HIG). |
| Asymmetry 1: content not offset from the side controls | Outer frames: does content line up with the horizontal safe area insets? | Offset the content. This is the default. Align to horizontal safe area insets. | |
| Asymmetry 2: centered on the full display, with a control under the side region | Full-display centered frames: check each tappable thing against the side region. | Center only immersive, visual, non-scrolling screens. Nothing, tappable or not, may conflict with the Dynamic Island or the status bar (Apple, HIG). | Both stay on screen. Check a frame with a Live Activity, when the island is taller. A narrower rule also exists: "nothing tappable under the controls" (3p). |
| Asymmetry 3: mixed layout with a control outside the inset area | Mixed frames: is anything tappable in the full-width layer? | Keep every control in the scrollable inset area. Full-width layer: background or header only. | This rule is what makes mixing safe. |
| Folded frames ignore how content moves | Partly folded frames, portrait and landscape: where do tappable things sit? | Use the curve as a divider. In portrait, folded, put tappable things in the bottom half. | Scrollable content is exempt. |
| Hand-placed fold layout, or a grid with an odd column count | Count grid columns on inner frames. Look for custom side-by-side layouts. | Prefer containers that adapt on their own. Use an even number of columns. | |
| Controls vanish or jump when the device bends | Flat and folded frames: how far does each control move? Is any missing? | Move as little as you can. Small shifts beat a new layout. | |
| Tabletop layout drops controls | Tabletop frame against the other poses: same controls? | Media on top, tappable controls on the base. Keep the same controls. | Optional layout. It suits hands-free use. |
| Inner display: split view shows one more level | Closed and open frames: same hierarchy, with one more level shown? | Use a standard split view. Mail: list or message when closed, both when open. | Standard split views rebalance at the fold. |
| Inner display: stacked layout does not reflow | Inner frames with one stacked column. | Turn the stack into two columns when there is room. | |
| Inner display: tab bar not shown as a sidebar | Inner frames of tabbed apps: was a sidebar considered? | Not a defect. A frame that draws a sidebar decides; with no such frame, suggest nothing (rule under Agent decides). Third-party advice (3p); Apple's Duo design guide does not suggest it. | Best for information-dense apps, not all. The advice names `.sidebar` in code (3p). No such API was found: `UITab.preferredPlacement` is a different thing (SDK). iOS 18 APIs: see "System containers" in `duo-fix.containers`. |
| Sheet case 1: outer display, default | Outer sheet frames: controls should be in the side region. | Draw the sheet's controls on the side. | |
| Sheet case 2: outer display, vertical bar off | Outer sheets with one toolbar button. Check the edge near the front camera. | Turn the bar off: `toolbarVerticalBehavior` / `preferredVerticalBarBehavior`. Draw the button where it was, in the sheet's own bar. Draw the sheet stopping short of the camera. | `.disabled` also turns the status bar horizontal (SDK). With several controls, keep the default. |
| Sheet case 3: inner display | Inner sheet frames, portrait and landscape. | Draw horizontal bars for a centered or leading sheet. Draw a vertical bar for a trailing sheet (Apple). | Horizontal bars always, per one account (3p). Apple's overview says a trailing sheet gets a vertical one. Trailing is the right side only in left-to-right languages. |
| Sheet case 4: partly folded | Sheet frames while partly folded. | Draw the sheet to one side of the fold. | A custom sheet does not get this for free. |
| Picture-in-Picture pinned: no vertical flexibility | Frames with PiP pinned, flat and partly folded. | Make every screen flexible in height. Design the half-screen case. | Partly folded, the video fills half the screen. From a Tech Talk; Apple's written pages do not mention PiP (3p). |

**Unsure**
- Which physical side holds the controls when closed: the right side (3p); the HIG says only that they "stay on the same side in right-to-left languages" (Apple). Code so it is right either way: check frames against the horizontal safe area inset on whichever side it falls, allow nothing tappable under either side strip, and report controls that are mirrored in a right-to-left frame. Simulator check: closed, in a left-to-right and a right-to-left language, both ways up; note the side.
- Split View gives each app half the display, 50/50 (3p); Apple does not state the ratio (Apple). Code so it is right either way: ask for half frames that are freely resizable at compact width, and report a half frame whose layout holds at one exact width only. Simulator check: put the app on each side and read the width it gets.

## Two-pane layouts

**Breaks:** Phone UI is stretched across the inner screen; controls land on the fold; scroll position and typed text vanish when the phone opens or closes.

**Cause:** The inner screen is two phone-sized halves with a fold between, the window resizes many times a session, and system bars sit on one side so insets are uneven.

**Detect**
- read: single full-width columns; odd column counts; hand-built bars; which side tools sit on; compare sliders; wide dialogs.
- sim: test matrix in Device Hub: closed, book, open flat, tabletop, Split View left and right.

**Fix**
1. Read size class, safe area and reserved regions at run time. Read `GeometryProxy.size` or scene bounds.
2. Let the existing layout expand first: "Don't reinvent your app when it resizes; allow the existing layout to expand" (Apple). Add a second pane only where content has a natural second level (Mail: list and message).
3. Choose a pattern by content (Agent decides): companion pane, dual view, list-detail, extended canvas, tabletop controls.
4. SwiftUI screen of two regions: let `ArrangementView` with `.split` pick the axis. Screen with its own frame or constraint layout: read the shape of the division region (Agent decides).
5. Keep buttons, text and inputs off the fold.
6. Read each inset edge on its own.
7. Keep scroll position, draft text and current step in the model.
8. When closed, collapse the second pane to a push; to a sheet when it is a companion pane (Agent decides).

**Skip**
- Display numbers used only in mockups, asset budgets or sanity tests.
- Photos and video crossing the fold.
- An extended canvas (maps, panoramas, video) spanning both panes.
- A dragged card crossing the fold while the finger is down.
- Apps that use system bars.
- `reservedRegions(kind: .division)` without `.includeInactive` in code that needs the fold only while it is active (3p).

**Agent decides**
- Display-number literal → read where it flows → defect when it feeds a frame, constraint, column width or breakpoint; skip in mockups, asset budgets, tests, or when the number is unrelated to display metrics.
- Single stretched column → read the navigation: does this screen push a detail level? → list-detail (`NavigationSplitView`) when a natural second level exists in code; let the layout expand (Apple default) when none, and do not flag a clean expanded layout: "treat each half as one phone pane, do not stretch" is the kit's rule (3p), not Apple's; fonts or buttons scaled by width are a defect in both cases.
- Which pattern → read the content type and Figma → a frame decides; no frame: list that pushes detail: list-detail; map, panorama, video: extended canvas; before/after or variants: dual view; media with controls in tabletop: tabletop controls (inferred mapping); no frame and no clear match: let the layout expand and add no pane (Apple).
- Odd column count → read Figma grid → use the frame's count when present; else the next even count (kit counts 4, 6, 6, 8 are defaults) (3p).
- Bars → read whether they are system bars or hand-built, then what a hand-built bar holds → skip system bars; hand-built pinned top or bottom in every state is a defect: follow the frame for the one-vertical-bar state when one exists; no frame: move to system bars when it holds a title plus back, close or ordinary buttons; holds content a system bar cannot: keep it inside the safe area, each edge read on its own, and Ask.
- Tools side → read which edge holds editor tools → left moves right, top moves bottom (inferred).
- `@State` holding scroll, draft or step → read whether the owning view is replaced when the layout swaps → move to the model when it is; skip when the same view instance survives the resize (inferred).
- Second pane when closed → read how the compact flow reaches that content today → push when the phone flow pushes it (`NavigationSplitView` collapses to a stack by itself); sheet when the pane is a companion (inspector, filters, tools) the phone flow already presents modally; otherwise push.
- Missing `.includeInactive` → read what the code does with the region → add it when the layout must leave room for the fold while flat; skip when it reacts only to an active fold.
- Reserved-region call → grep `reservedRegions(` → UIKit: `reservedRegions(kind:)` and `reservedRegions(kind:options:)` on `UIView`, iOS 27.1, each region with `frame` (margins included), `margins` and `isActive`; no options returns active regions only (SDK); SwiftUI: keep the spelling the project already compiles, `proxy.reservedRegions(kind: .division)` (3p).
- Pose logic → read its inputs and how the screen is laid out → replace hinge-angle, hinge-status or orientation logic with `ArrangementView` with `.split` when the screen is SwiftUI and is two regions split at the fold; with the active division region's shape when the screen keeps its own frame or constraint layout.
- Tabletop arrangement → read what the raised half shows → `ArrangementView(.split)` when the content ends at the fold with controls on the flat half; `.overlay` when the content is an extended canvas that keeps spanning and the controls float over the flat half (inferred).
- Tent pose → read viewing flows that play by themselves (video, timed slideshow, call, timer) for a step that stops until a tap, and grep for an auto-continue path the app already has (autoplay setting, AirPlay or external-display mode) → reuse that path while hinge `status` is `.partiallyOpen`; no such path: no edit, name the flow in the report; never write tent detection.
- Custom dialog sized to the window width → read what it holds → present it as a system alert or sheet when it holds only text, fields and buttons, the system keeps those off the fold; otherwise cap it to one side of the division region read with `.includeInactive`.
- One inset used for two edges → read the expression → defect when one edge's inset is applied to the opposite edge or doubled.

**Ask a person**
- Hand-built bars with no frame for the one-vertical-bar state: which way? Choices: redraw custom chrome as one vertical bar | move to system bars. `[needs design]`

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Display numbers hardcoded as layout constants | Literals like `466`, `678`, `951`, `669`, `475.5`, `84`, `95` in layout code. | Read size class, safe area and reserved regions. Use `GeometryProxy.size` or scene bounds. | Fine in mockups and tests. Confirm numbers in the Xcode 27.1 simulator. |
| Phone UI stretched across the inner display | One full-width column at regular × regular. Fonts or buttons scaled by width. | List-detail when the screen pushes a detail level; otherwise let the layout expand (Agent decides). Remove width-scaled fonts and buttons. Keep each pane near its outer-display size. | One more level on the inner display only "if it makes sense for your content" (Apple). Width-scaled fonts or buttons are still a defect. Kit: text max 600 pt; pane gap 16 pt outer, 24 pt inner (3p). An extended canvas may span. |
| A column or control straddles the centre | Odd column count on wide layouts. | Use an even count. Kit counts: 4, 6, 6, 8. Book-folded: 4 + 4, none on the fold (3p). | Only "even" is from Apple; counts are kit values. Gutters: 16 outer, 24 inner (3p). |
| Buttons, text or inputs sit on the fold | Controls across the centre in book or tabletop pose. | Move them off. Media may cross. Read `ReservedRegion.frame` for the real area. | Exception: a drag in progress. The 27 pt band is for mockups only. |
| Safe area mirrored from one side to the other | One side's inset applied to both sides. | Read each edge alone. Kit values: 84 trailing, 0 elsewhere; inner portrait 84 top, 95 bottom (3p). Do not code against them. | No Apple web page gives these numbers. Simulator runs measured bottom 34, not 0 (app). |
| Custom chrome assumes top and bottom bars | Hand-built bars pinned top or bottom in every state. | Title plus ordinary buttons: move to system bars. Content a system bar cannot hold: keep it custom inside the safe area (Agent decides). With a frame for that state, expect one vertical bar (kit draws it 84 pt wide; not an Apple web-page value) (3p). Order: back, prominent action, toolbar groups, tab bar. | Horizontal bars return only on inner portrait: 48 pt bar, 95 pt tab bar. Apps with system bars are fine. |
| Fold width assumed, or fold not found when flat | Hardcoded `27` gap. `reservedRegions(kind: .division)` without `.includeInactive`. | Read `ReservedRegion.frame`. Pass `.includeInactive` to see the region when flat. | A flat fold is inactive but "still has a frame, so you can leave room for it" (Apple). Kit and an older Tech Talk say width 0 pt when flat (3p); trust the frame you read. Folded width is not published. |
| Code looks for a "laptop" or "tent" status | Pose logic built from hinge angle, hinge status or orientation. | Read the active division region: wider than tall is tabletop, taller than wide is book. Or use `ArrangementView` with `.split`. | No "laptop" or "tent" status exists. Tent has no clear signal. |
| Second pane has nowhere to go when closed | A two-pane screen on the outer display. | Show the phone app. Collapse the second pane to a push; to a sheet when it is a companion pane the phone flow already presents modally (Agent decides). | State must survive the collapse. |
| Two panes filled without a pattern | Second pane holds filler or a copy. | Choose by content (Agent decides): companion pane, dual view, list-detail (`NavigationSplitView`), extended canvas, tabletop controls (`ArrangementView(.split)`). | Pick by content, not pose. Kit widths: list 300–320 + detail 546–566; sidebar 280; ≈462 + ≈404 (3p). |
| Tabletop with controls on the raised half | Division region active and wider than tall. Controls on the top half or near the bend. | Content up, controls down. Nothing interactive near the fold. `ArrangementView(.split)` when the content ends at the fold; `.overlay` when a canvas keeps spanning (Agent decides). | Top half is media with no buttons. |
| Tent pose still depends on touch | App waits for taps while partly open and flipped. | Treat it as hands-free viewing. Do not rely on touch: reuse the app's own auto-continue path while `status` is `.partiallyOpen` (Agent decides). No tent detection. | No reliable way to detect tent. |
| Tools on the left or top of the canvas | Which side holds tools in editor screens. | Put tools right, or bottom, of the canvas. | The rule says "right". The system bar keeps its physical side in right-to-left languages; only the `.leading` / `.trailing` value swaps. In Split View the left app has its bar on the left (Apple). |
| Single-screen before/after slider kept | Compare sliders or variant pickers. | Version A in one pane, version B in the other. | The outer display has one pane only. |
| State lost when the device opens or closes | `@State` holding scroll, draft text or step, in views that swap layout. | Keep them in the model. | The scene is resized, not torn down. |
| Dialog spans both halves | Custom dialogs sized to the full window width. | Text, fields and buttons only: present it as a system alert or sheet. Otherwise keep each dialog within one half (Agent decides). | System sheets avoid the fold by themselves. |

**Unsure**
- Inset values: bottom is 0 in kit and design tables (3p), yet React Native and Flutter simulator runs both measured 34 (app); top on inner portrait is 84 pt in the token table (3p), yet one run measured 82px top after opting out of vertical bars (app). Code so it is right either way: pin to the safe area, or read each `safeAreaInsets` edge in the layout pass; no inset literal. Simulator check: log `safeAreaInsets` in every pose of the test matrix, with vertical bars on and off.
- Fold width: flat, the kit says 0 pt (3p) while Apple says an inactive region still has a frame (Apple); folded width is "not published". Code so it is right either way: read `ReservedRegion.frame` with `.includeInactive` and lay out around whatever comes back, zero width and no region included. Simulator check: log the division region's frame and `isActive` flat, book-folded and in tabletop.
- Tent: no status or other signal identifies it (inferred). Code so it is right either way: key hands-free behaviour on `.partiallyOpen`, which covers tent and tabletop; write no tent detection. Simulator check: set the tent pose in Device Hub and run each viewing flow without touching the screen.
- Where a sheet lands when open flat: one half per one account (3p); a React Native run saw it float in the middle (app). Code so it is right either way: present with the system sheet API, let the system place it and size its content from its own bounds; set `preferredPlacement` (`.leading`, `.center`, `.trailing`; iOS 27.0; ignored when `sourceView` is non-nil) (SDK) only when a frame asks for a side. Simulator check: present each sheet open flat and half folded; note where it lands.
- Point sizes and pane widths: all point sizes are (3p); pane widths are ≈462 + ≈404 in the kit (3p) and about 475 and 391 by a React Native heuristic (app). Code so it is right either way: no display or pane literal; let `NavigationSplitView`, `ArrangementView` or the division region's frame set the widths. Simulator check: log scene bounds and each pane's width per pose in the Xcode 27.1 simulator before citing a number.

## Paywall and onboarding

**Breaks:** Paywall sits in one half, or splits the price from the button; folding the phone restarts onboarding or counts as "declined".

**Cause:** Sheets avoid the fold by themselves, opening and closing only resizes the scene, and people keep Duo closed a lot.

**Detect**
- read: paywalls shown as a sheet; exit-offer logic tied to a view leaving or resizing; steps that need the inner screen; the order of permission prompts.
- sim: test matrix row "Paywall price + button in one pane", all six columns.

**Fix**
1. To span both panes, when a frame spans them: full-screen cover with two columns; value pitch left, plans and button right. No frame: keep the system sheet.
2. Keep price, button and legal copy in one pane.
3. Outer display: one column. `SubscriptionStoreView` handles trial badges and renewal wording there.
4. Keep the App Review 3.1.2 rules.
5. Never treat a fold as a dismissal.
6. Never require opening the device; opening expands the current step.
7. Show the "aha" before asking for permissions or money.

**Skip**
- A one-half sheet paywall the product accepts: spanning is optional.

**Agent decides**
- Sheet paywall on the inner display or in tabletop → read Figma for a paywall frame in that pose → full-screen cover with two columns when the frame spans (tabletop frame: preview up, plans on the flat half); leave the sheet when the frame shows one half; no frame: keep the system sheet presentation, let the system place it, and build no custom two-pane paywall.
- Exit-offer or decline trigger → read what fires it → defect when it fires on the view leaving or a size change; skip when it fires only on an explicit close or decline action (inferred).
- Two-column paywall → read what gates the two columns → defect when they show on the outer display; fix: one column, `SubscriptionStoreView`.
- Custom paywall versus App Review 3.1.2 → read order, size and weight of billed amount, trial wording, renewal period, Restore, close button on both displays → defect for each rule the layout breaks; fix inside the existing layout (billed amount the most prominent price text, a missing Restore added, the close button visible at once); report what needs new copy.
- Onboarding step storage → read where the step index lives → move to the model when it is view `@State`; skip when already in the model.
- Step gated on the inner display or hinge status → read the gate → replace the hard gate with an invitation and carry on the outer display after a few seconds.
- Prompt order → read the onboarding steps for the one the code marks as the "aha" (name, comment, analytics event) → move permission, payment and notification prompts after it when one is marked; none marked: Ask.

**Ask a person**
- Onboarding order: which step is the "aha", and may permission, payment and notification prompts move after it? Choices: reorder | keep order. `[rule not in code]`

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Sheet paywall fills only one half | Paywall shown as a sheet. | Frame spans both panes: full-screen cover with two columns. Left: value pitch, ideally the user's own result. Right: plans and button. No frame: keep the system sheet and let the system place it (Agent decides). | A React Native run saw a sheet float in the middle when flat (app). |
| Price and button split across the fold | Price in one half, button in the other, or button on the crease. | Keep price, button and legal copy together in one pane. | Check all six test matrix columns. |
| Two-column paywall on the outer display | Paywall in the closed pose. | Fall back to one column. Use `SubscriptionStoreView`. | It handles trial badges and renewal wording. |
| Custom paywall drops App Review 3.1.2 needs | Review the custom layout on both displays. | Billed amount most prominent. Trial wording secondary. Renewal period explicit. Restore reachable. Close button visible at once. | None. |
| Fold treated as a paywall dismissal | Exit-offer or decline logic tied to view leaving or size change. | Do not count a close or open as "user declined". | The scene was only resized. |
| Tabletop paywall loses the tabletop shape | Trigger the paywall in tabletop pose. | With a tabletop frame: preview up top, plans on the flat half. No frame: keep the system sheet (Agent decides). | None. |
| Onboarding requires opening the device | Steps gated on the inner display or hinge status. | Invite it: "open to step inside". Carry on the outer display after a few seconds. | People hold Duo closed a lot. |
| Opening the device restarts onboarding | Step index kept in view `@State`. | Keep the step in the model. Opening expands that step into two panes. | Same rule as "state survives the fold". |
| Permissions or payment asked before the "aha" | Order of onboarding steps. | Reach the "aha" first. Priming screens right before the system prompt, with a "not now". | Not Duo-specific. |
| Notification prompt before the paywall | Where the notification prompt is asked. | Ask after the paywall. Tie it to a promise, like a trial-end reminder. | Not Duo-specific. |

**Unsure**
- Where a sheet lands when open flat: one half per one account (3p); one run saw it float in the middle (app). Code so it is right either way: keep price, button and legal copy together inside the sheet and let the system place it; never position the paywall by half. Simulator check: present the sheet paywall open flat and half folded before reporting "one half".

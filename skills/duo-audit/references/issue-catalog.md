# Issue catalog

What each screen category means, what to look for by eye, and what to dismiss. `audit.ts scan` holds the search strings.

Each section holds **Breaks** (what the user sees), **Detect** (`read:` by eye in the code, `sim:` shows only in the simulator, `device:` only on a real iPhone Duo), **Skip** (looks like the problem and is fine: the reason to dismiss a hit) and **Ask a person** (the question and its choices). How to fix it, and which fix to choose, is in the category's fix reference. An id such as O4 names a row of that reference's Cases table.

## Contents

- `screen-main` (fix reference `duo-fix.screen-main`)
- `orientation` (fix reference `duo-fix.orientation`)
- `idiom-size-class` (fix reference `duo-fix.idiom-size-class`)
- `fixed-size` (fix reference `duo-fix.fixed-size`)
- `animations` (fix reference `duo-fix.fixed-size`)
- `safe-area` (fix reference `duo-fix.safe-area`)
- `bars` (fix reference `duo-fix.bars`)
- `containers` (fix reference `duo-fix.containers`)
- `fold-regions` (fix reference `duo-fix.fold-regions`)
- `sheets-popups` (fix reference `duo-fix.sheets-popups`)
- `media` (fix reference `duo-fix.media`)
- `assets` (fix reference `duo-fix.media`)
- `keyboard` (fix reference `duo-fix.keyboard`)
- `web-views` (fix reference `duo-fix.web-views`)
- `keeping-place` (fix reference `duo-fix.keeping-place`)
- `windows-split-view` (fix reference `duo-fix.windows-split-view`)
- `camera` (fix reference `duo-fix.camera-hardware`)
- `hardware` (fix reference `duo-fix.camera-hardware`)
- `hinge` (fix reference `duo-fix.camera-hardware`)
- `tests` (fix reference `duo-fix.working-rules`)

## `screen-main`

### `UIScreen.main`

Level: major

**Breaks:** Lines, images and layers keep the old display's scale after the window moves to another display, "stale rendering" (Apple); they may look blurry or the wrong thickness, and content sized from the whole display is cut off or leaves gaps in a smaller window (inferred).

**Detect**
- read: class kind (view, view controller, neither); method kind (instance, static, class, free function); the lifecycle method the line sits in; value used at once or kept.
- sim: move the window to a display with a different scale, or resize it. Kept values stay stale.

**Skip**
- Code inside `#if 0` / `#endif` or `#if false`: it never runs.
- A scale read with no registration inside `layoutSubviews`, `drawRect:`, `updateConstraints` or `viewIsAppearing:`: UIKit runs these again on a change.
- Guards around the screen read (`respondsToSelector:`, nil checks, `#available`, `@available`): fix the read, keep the guard.
- Two constructor paths (`initWithFrame:` and `awakeFromNib`) that each register a handler: do not merge them.
- An existing `CGFloat` scale parameter: use it, do not retype it.
- The main branch of a ternary that computes a different value, such as `window.screen.nativeScale`.
- The window-based half of `self.window.screen ?: UIScreen.mainScreen`: only the fallback is the problem.
- `CGRectZero` or `.zero` as the first frame in `loadView` or `init`: that is the right fix.
- `.current` inside a deprecated forwarding wrapper, and `UIScreen.main.bounds` inside a deprecated size wrapper: bridges, put there on purpose.
- Public methods that only call one helper that reads the screen: fix the helper.
- `interfaceOrientation`, `statusBarOrientation` and other old APIs on nearby lines: real problems with their own sections, not part of this change.

**Ask a person**
- Symbol in a public header of a library or SDK that code outside this repo calls: add the deprecate-and-forward pair to the public surface? Outside callers keep the bug until they move. Choices: yes, add the `traitCollection:` method and deprecate the old one | no, leave it and report it. [outside callers]

### Sizes, frame rates and animations tied to the wrong screen

Level: major

**Breaks:** Thumbnails are the wrong size; menus and popups are placed about 200 points short; animation runs at the wrong speed; a "bright screen" for a QR code or selfie flash does not get brighter.

**Detect**
- read: a thumbnail or image size worked out from a screen size; a display link or frame rate read from `UIScreen.main`.
- sim: open; popup placement, thumbnails, animation speed.

## `orientation`

### Orientation used to pick a layout

Level: major

**Breaks:** The portrait or landscape layout shows in a space it does not fit, e.g. a tall, narrow window gets the wide layout (inferred); after an unguarded move to the new scene callback, heavy size-tied work reruns many times in one resize drag.

**Detect**
- read: the use is layout when it sits in a view or view controller, sits in `layoutSubviews` or `updateProperties`, or drives frames, constraints, visibility or stack direction. `.portrait`, `.landscapeLeft` and the other case names count only as `UIInterfaceOrientation` or device-orientation values. `UIApplication.shared.windows` counts only next to an orientation read. `stackView.axis` (any stack's axis) counts only when set from an orientation test. `window.transform` and `@available(iOS 26` next to an orientation fix are wrong fixes (O4, O10). `CGAffineTransform` fed by orientation is an O4 clue. Read the deployment target (O10).
- sim: a narrow window that still reports landscape; stutter while dragging to resize; a refresh lost after a Dark Mode change (inferred).

**Skip**
- Orientation read for camera capture, motion sensors, analytics or video recording. These want the real device pose.
- `isInteractivelyResizing` guarding costly work.
- Constraints and `layoutSubviews` that run on every frame of a resize.

### Screens that force upright

Level: major (was rated blocker; rests on app code alone, verify in simulator before acting)

**Breaks:** On the inner display a screen locked upright turns sideways anyway; hand-spun icons and hand-turned camera previews are turned twice; layout breaks (app).

**Detect**
- read: screens laid out for one shape only (call, camera, video player, onboarding, PIN pad). The assumption is spread wide: Signal changed 18 files.
- sim: each locked screen on the inner display. Does it turn? Confirm per screen before applying Fix 4 or 5.

**Skip**
- The lock itself. It still works on ordinary iPhones and the outer display.

## `idiom-size-class`

### Idiom checks (asking which device this is)

Level: major

**Breaks:** The iPad layout shows in a narrow window, or the iPhone layout in a wide one (inferred); after a fix, the layout can be right at launch and wrong after a resize.

**Detect**
- read: what the check is for: room, height, a real device need, or a product rule. Each helper's definition. `static var` near `userInterfaceIdiom`. `.tv`, `.carPlay`, `.mac`, `.vision` only when they decide layout. Numbers chosen by idiom, e.g. `? 32 : 16`. `UITraitCollection.current`, `UIDevice.current`, `UIScreen.main` read in a layout choice. A size class read in `init`, `initWithFrame:` or `awakeFromNib`. A stored trait value with no update path.
- sim: a layout that is right at launch and stale after a resize; a view stuck on its fallback layout (inferred).

**Skip**
- Device-specific asset or resource names that do not depend on size, e.g. an app icon. A picture that fills the screen is not one of these (I25).
- Analytics and telemetry values.
- `.vision`, `.tv`, `.carPlay` platform branches.
- App Store or entitlement gating.
- Test fixtures that build one idiom on purpose.
- An idiom check that drives `supportedInterfaceOrientations` or any orientation mask. Do not turn it into a size class. Keep its comments.
- A real idiom check in SwiftUI. Keep `UIDevice.current.userInterfaceIdiom`; SwiftUI has no idiom value to read.
- A read that reports the device on purpose. It keeps `UIDevice.current`.
- An `else` branch that catches `UIUserInterfaceIdiomUnspecified`. It needs no extra handling.
- Trait reads inside `layoutSubviews`, `drawRect:`, `updateConstraints`, `viewWillLayoutSubviews`, `viewDidLayoutSubviews`, `updateViewConstraints`, `updateConfiguration`, and `updateProperties` (iOS 26). From iOS 17, Mac Catalyst 17, tvOS 17 and visionOS 1, UIKit reruns these itself when a trait they read from their own `traitCollection` changes (automatic trait tracking) (Apple). Below those versions it does not; use `traitCollectionDidChange:` there (I17).
- A SwiftUI view inside a `UIHostingController`. It already gets the host's traits.

**Ask a person**
- I13: a branch gates a feature by device, and nothing in code, tests, comments or history says whether space or the device is the reason. Room rule or product rule? Choices: keep the idiom check, read locally (I7) | convert to a size class (I1). [rule not in code]
- I7, I9: the function that needs a `traitCollection: UITraitCollection` parameter is called from outside this repo (public library or SDK surface). Change the signature? Choices: add the parameter and update the callers you own | hold off; a real idiom read keeps `UIDevice.current`. [outside callers]

### Regular width is not an iPad

Level: major

**Breaks:** An iPad-only layout shows on a phone; or the app is right on Duo but wrong on iPad, in Split View or under iPhone Mirroring.

**Detect**
- read: branches that fire on regular; branches that assume compact; any branch that means "if iPhone Duo"; any idiom check.
- sim: open the device and look at each regular-width screen.

**Skip**
- A `horizontalSizeClass == .regular` check whose layout also suits the phone-size inner display. The idiom fix writes this check on purpose.

**Ask a person**
- Idiom branch that gates a feature, with no reason in names, comments, tests or history: is it a room limit or a product rule? Choices: room limit (move to size class) | product rule (keep). [rule not in code]

### `isDuo` creep

Level: major

**Breaks:** The code grows "this is a Duo" checks; each is wrong in Split View, wrong on the next foldable, and hides a real layout bug.

**Detect**
- read: mixed proxies: "phone idiom and regular width", "regular width and upright window".

**Skip**
- Device model sent to analytics or crash reports.

**Ask a person**
- A device check gating a feature with no layout effect, where no name, comment, test or history says why: is it a product rule tied to the device? Choices: keep the device check | replace with a size check. [rule not in code]

### "Big screen" is more than regular width

Level: major

**Breaks:** A big-screen layout shows on a large iPhone held sideways, or the open Duo gets iPad-style centred sheets that look cramped.

**Detect**
- read: a regular-width test with no height test beside it; a sheet style chosen by width class; orientation plus idiom together, like `isLandscape && isIphone`.
- sim: open Duo; a large iPhone sideways.

**Skip**
- A plain "one column or two" choice. Regular width alone is right for that.

## `fixed-size`

### Fixed sizes and sizes read once

Level: major

**Breaks:** After a fold or unfold the screen keeps its old size (cramped or stretched); a layout meant for one phone model never shows, or the wrong one shows.

**Detect**
- read: size read at launch or in `viewIsAppearing` and then stored; nothing lays out again later; tables of known iPhone sizes; fixed point widths; width thresholds (style: width compared with 390; no exact code pattern); cell sizes worked out from the width.
- sim: resize an iPhone Mirroring window (macOS 27) to both extremes; fold and unfold in the iPhone Duo simulator.

**Skip**
- A size read in `viewIsAppearing` that is not stored, on a screen that also lays out in `layoutSubviews` / `viewDidLayoutSubviews`.

### The closed display is short

Level: major

**Breaks:** Closed, buttons fall off the bottom of the screen; a camera preview or story card is taller than the screen.

**Detect**
- read: fixed stacks (onboarding, sign-in, paywall, camera, story viewer); a `ScrollView` whose buttons sit inside the scrolling part.
- sim: closed, upright. Then closed, sideways.

### Layout code that now runs many times

Level: major

**Breaks:** A margin grows each time the phone folds; a grid keeps its old cell size; a screen flashes its old layout once, then jumps.

**Detect**
- read: `addSubview` inside `viewDidLayoutSubviews` or `layoutSubviews`; a `lazy var` holding a view controller (a screen kept and shown again); resize work done only in `viewWillTransition(to:with:)`.
- sim: fold and unfold several times on one screen; show a kept screen again after a fold.

## `animations`

### Custom open and zoom animations

Level: major

**Breaks:** A photo or video zooms open from, or to, the wrong place.

**Detect**
- read: is the new view given its frame and laid out before any frame is measured?
- sim: open and close a photo or video in each pose.

## `safe-area`

### Safe area

Level: major

**Breaks:** Text and controls sit under a bar, or a wide strip of the screen is left empty; the layout can be right at first and wrong after a resize (inferred).

**Detect**
- read: bar numbers after `.constant =`, in `UIEdgeInsetsMake(` or in `UIEdgeInsets(top:`: `20` (status bar), `44` (navigation bar), `64` (status bar plus navigation bar), `88` (status bar plus large navigation bar), `34` (home indicator), `49` (tab bar), `83` (tab bar plus home indicator). Is the number a bar gap, or a font size, a duration, a touch size?
- read: `topAnchor`, `bottomAnchor`, `leadingAnchor`, `trailingAnchor` on the superview: which views hold text, controls or a list; is a full-edge layer on purpose. `safeAreaInsets` stored in a `lazy var`, `static let`, property or ivar. `safeAreaInsets` read in `init`, `viewDidLoad`, `awakeFromNib`, `viewWillAppear`. A side inset read only in landscape code. `UIDevice` model checks and device model strings. Functions that return `UIEdgeInsets` from a width, size class, screen or device. A scroll view's frame pinned to the safe area (S6 has no grep target).
- sim: content cut by a round corner; a jump during an animated change; the gap on the wrong side in a right-to-left language (inferred).

**Skip**
- `bounds.width - safeAreaInsets.left - safeAreaInsets.right`. Already correct.
- Backgrounds, media players and maps that reach the edges on purpose.
- A number that is a font size, an animation duration, or a touch target size.
- A keyboard observer that scrolls to a field or ends an edit.
- A scroll view whose frame is pinned to the superview.
- `verticalBarEdge` read inside a layout method. It needs no registration.
- SwiftUI `EdgeInsets`. It already follows reading direction.
- SwiftUI reads of `proxy.size`.
- A `ZStack` layer that is a background, artwork, gradient or scrim.
- A bare `ignoresSafeArea()` on a background fill, artwork backdrop, gradient or scrim.
- `safeAreaPadding(edge, length)` for a true design margin.

**Ask a person**
- S29, S47: the helper or accessor that needs a new parameter is called from outside this repo (public library or SDK surface). Change the signature? Choices: add the parameter and update the callers you own | hold off. [outside callers]

### Safe area: extra Duo rules

Level: major

**Breaks:** Content sits off-center or hides behind the side controls; a custom bar hits the status bar, the Dynamic Island or the camera; artwork stops short and leaves a blank strip.

**Detect**
- read: left and right insets taken as equal; UIKit foreground laid out from `view.bounds` with no `safeAreaInsets` or layout guide; SwiftUI foreground with `.ignoresSafeArea()`; backgrounds pinned to the safe area; hand-picked offsets outside the safe area; hard-coded corner radii at the screen edge, or one radius for all four corners of a full-screen view; bar-shaped UI that is not a container's bar.
- sim: Split View on both sides.

**Skip**
- A background that runs past the safe area, under bars and sidebars.

### Centred on the view, not on the safe area

Level: major

**Breaks:** A title, spinner, alert or button sits about 42 points off-centre, leaning toward the side bar.

**Detect**
- read: for each hit, which box is it centred in? A centre tied to the superview is the suspect.
- sim: closed and upright shows it best.

**Skip**
- Backgrounds and full-screen media.

### Screen corners are not all the same

Level: polish

**Breaks:** A sheet, card or preview has corners that do not match the screen; gaps show on the hinge side.

**Detect**
- read: those on full-screen views, sheets and previews; a corner size picked by a notch or model check.
- sim: closed, hinge-side corners.

## `bars`

### Bars: toolbar, navigation bar, tab bar

Level: major

**Breaks:** Bars stay at the top and bottom when they should move to the side, or they move and content ends up under them; items sit in the wrong order, stay on the wrong axis, or vanish into a menu too soon.

**Detect**
- read: the SDK the app builds with; `UIToolbar` / `UINavigationBar` / `UITabBar` made by hand; items with a title but no image, or an image but no title; items placed by hand, not by placement; hand-added spacers; a custom "more" menu; the ellipsis symbol on a menu that is not overflow; hard-coded bar heights or bar sides; `override var preferredVerticalBarBehavior` whose value depends on view state.
- sim: every pose in Device Hub; Split View on both sides; keyboard up; PiP (pinned video window) on; Reduce Transparency on and off.

**Skip**
- The inner display in portrait: it keeps horizontal bars.
- Wide items (a text button, a segmented control): they stay in the navigation bar.
- The system Edit button: it already handles the symbol and text swap.
- Keyboard accessory bars: they stay on the keyboard.
- Items in non-detail split columns, and expanded inspectors: no vertical bar there is system behavior.
- A screen that turns vertical bars off because horizontal bars serve it better: a fullscreen video player with toolbar controls, or a non-scrolling layout like a calculator (SDK). Nothing may sit under the Dynamic Island or the status bar.
- A control-light sheet with one close button that turns vertical bars off.
- `additionalOverflowItems` and `pinnedTrailingGroup` in old code: iOS 16.0 APIs, not new (SDK).

**Ask a person**
- Custom toolbar view with text or wide content and no side-bar frame: how does it look in a narrow vertical bar? Choices: design a vertical form and set `.verticalPreferred` | keep the default (not presented vertically). [needs design]

### Side bar: buttons that stay out, vanish or leave an empty bar

Level: major

**Breaks:** One button stays in a row across the top while the rest move to the side; a button vanishes instead of going into the "..." menu; an empty bar stays across the top; buttons disappear when the list scrolls.

**Detect**
- read: a SwiftUI `ToolbarItemGroup` or `ToolbarItem` that holds an `HStack`.
- sim: closed, upright and sideways. Count the buttons in each pose.

**Skip**
- The inner display held upright. It keeps horizontal bars (app).
- Buttons made from a system image and a title. The system places these itself.

**Ask a person**
- Fix 8 removes a control in the side-bar layout (app) and no frame shows a stand-in: what replaces it? Choices: nothing in that pose | a bar button | another gesture. [needs design]

### Side bar: turning it off for one screen

Level: polish

**Breaks:** A screen works badly with its buttons down the side, or the side bar is switched off and on as the screen changes and the layout jumps.

**Detect**
- read: does the override return one fixed value, or does it depend on something?

**Skip**
- A full-screen video player with toolbar controls, or a screen that does not scroll, like a calculator. Apple names these as good uses of `.disabled` (SDK).

### Your own top bar runs into the clock and battery

Level: major

**Breaks:** Open and upright, the app's own top bar sits under the clock and battery, or too low, wasting a row; closed, the app's own close button is in the content while every other control is at the side.

**Detect**
- read: views pinned to those anchors that hold buttons; a hand-drawn close or back button in a header view.
- sim: open and upright. Then closed.

### Code that assumes the status bar is at the top

Level: major

**Breaks:** Closed, a shrunk header is too thin or too tall; status icons have the wrong colour over the content.

**Detect**
- read: `verticalSizeClass == .compact` or `isLandscape` near header maths.
- sim: closed, upright and sideways.

## `containers`

### System containers

Level: major

**Breaks:** The screen does not react to open, close or fold while system apps do; or a list row runs across the fold and its button lands in the curve.

**Detect**
- read: hand-built split, tab, navigation, list or scroll containers; rows in lists, tables, scroll views and collection views with controls near the middle.
- sim: open, close and fold with each screen up.

**Skip**
- Plain scrolling rows. A row that crosses the fold is fine.

### Two-view layouts (`ArrangementView`)

Level: major

**Breaks:** A hand-built pair of views ignores the fold; or an arrangement is in place but a pane goes missing, has the wrong size, or lands on the wrong side.

**Detect**
- read: `updateArrangement(` or `setViewController(` with no `animated:` argument (a first-time setup call without it is normal; Apple's own samples do it); `setViewProperties(` with no `updateArrangement(` after it; `axes(` on an arrangement style; which view is primary; what sits inside the arrangement; what the arrangement sits inside.
- sim: fold in landscape; hold the closed device in landscape.

**Skip**
- A split where equal halves are right.
- An overlay where the default side is right.
- A change that should not animate.
- A split arrangement that shows only the primary on a closed Duo held in landscape: by design.
- An overlay arrangement on a closed Duo: it still shows both views, the primary on top.

### Split views: what breaks after you adopt one

Level: major

**Breaks:** After moving to a split view, messages get marked read while the user is on the list, a row stays lit after the phone closes, the sidebar setting flips by itself, or a list shows a stale row on top of a fresh one.

**Detect**
- read: row highlight code near `userInterfaceIdiom`; work the detail screen starts in `viewDidLoad` or with timers and observers; a display mode saved to `UserDefaults`.
- sim: open a detail, fold, go back, unfold.

**Ask a person**
- The app has its own hand-built split container, and one of its defects cannot be fixed inside it: replace it with `UISplitViewController`? Choices: replace now | keep and patch for this release. [ship risk]

## `fold-regions`

### The fold and the cameras (reserved regions)

Level: major

**Breaks:** With the device partly folded, things in the middle are hard to read and harder to tap; a photo across the curve stops looking like one image; cameras cover content; layouts jump when the device bends.

**Detect**
- read: centered content and controls; full-width layouts in one piece; manual frames; custom SwiftUI `Layout` types; hand-set Auto Layout constants; views hidden by fold state; regions read in `viewDidLoad` or `init`, or stored in a property; hand-built buttons, menus, sheets, alerts and popovers that can sit mid-screen.
- sim: fold partly in portrait and landscape; prop the device like a laptop.
- device: start the inner camera and watch the UI move aside; the simulator has no camera.

**Skip**
- Scrolling content (articles, feeds, documents, lists): it may pass under the curve; do not move it between regions.
- Screens built from system containers: they already handle regions. Exception: a list, table, collection or scroll row with a control in its middle (see "System containers" in `duo-fix.containers`).
- A control that no region overlaps.
- A view that gets an empty region list: only regions that overlap the queried view come back.

**Ask a person**
- Centered screen with no folded-pose frame, where displacement does not work and the content has no second group: redesign as two columns? Choices: two columns | keep one column and displace. [needs design]
- Inner front camera occlusion: does the UI move aside when the inner camera starts streaming? Choices: passes on a real device | fails. [needs device]

### Keeping things off the fold: what shipped

Level: major

**Breaks:** Half folded, a control or bar sits across the bend; in a right-to-left language it hugs the wrong side of the fold.

**Detect**
- read: which method each `reservedRegions(` call sits in; directional values near one.
- sim: half fold like a book and like a laptop. Repeat in Arabic or Hebrew.

**Skip**
- A query with no options. It already returns active regions only (SDK); `.filter(\.isActive)` on top is harmless and not needed.

### System boxes lag right after a fold or turn

Level: polish

**Breaks:** The app's own bars and buttons jump twice after folding or turning; a side column vanishes for a moment.

**Detect**
- read: a big layout switch keyed on one reading of either.
- sim: fold and turn; watch for a double jump. Only the simulator shows it.

## `sheets-popups`

### Sheets and popups

Level: major

**Breaks:** A hand-built alert, menu or popover opens across the fold; a sheet's toolbar is on the side in one place and across the top in another.

**Detect**
- read: hand-built alerts, menus and popovers; every sheet with a toolbar; every sheet with a `sourceView`.
- sim: show each one on the outer display, on the inner display, placed on each side, and partly folded.

**Skip**
- A sheet toolbar that changes axis between displays: system behavior.

## `media`

### Media that fills the screen

Level: polish

**Breaks:** Hero images and video crop harder than before; the subject can be lost.

**Detect**
- read: hero images and video set to fill.
- sim: compare the same media on the outer and the inner display.

## `assets`

### Assets and sizing

Level: polish

**Breaks:** Inner-screen art looks soft or is the wrong size; small controls are hard to hit; reviews flag "errors" against numbers Apple never set.

**Detect**
- read: pixel size of inner-display assets (2670 × 1878 or 1878 × 2670 means exported from the panel size); screenshot sizes (inner 2007 × 2853, outer 1398 × 2034); custom control sizes; specs that cite kit values as rules.
- sim: confirm the point sizes in the Xcode 27.1 simulator.

**Skip**
- Outer display assets: they are an exact 3×.

**Ask a person**
- Inner-display raster asset at the panel size with no vector source or Figma frame in reach: who supplies the 2853 × 2007 export? Choices: designer re-exports | keep and accept softness. `[needs design]`

### Pictures picked by device family

Level: major

**Breaks:** Open, the app shows the small "iPhone" picture stretched over the big display; it looks soft.

**Detect**
- read: an idiom check next to a file or asset name; download code that fetches one variant per device.
- sim: open, each full-size picture; also screenshots and thumbnails of the same picture.

**Skip**
- Assets that do not depend on size, such as an app icon.

## `keyboard`

### Keyboard

Level: major

**Breaks:** Content sits under the keyboard or a gap shows above it; custom keyboards (emoji, stickers) are the wrong height; after a fold or turn the app thinks the keyboard is up when it is not.

**Detect**
- read: keyboard-height tables per device; a "keyboard is up" flag or height stored in a notification handler; custom input views; anything pinned above the keyboard.
- sim: start typing, then fold. Fold, then type at once. Trap: a keyboard can be hidden but still take space; toggle the software keyboard to clear it.

## `web-views`

### Web views

Level: major

**Breaks:** A web page runs under the side bar; a strip of the wrong colour shows beside it; script-placed popups land in the wrong spot; half folded, a web editor is cut by the fold and not ready to type in.

**Detect**
- read: a web view framed edge to edge with `contentInsetAdjustmentBehavior = .never` (app); bundled HTML, CSS and JavaScript that place things by window width.
- sim: closed (strip beside the page); half folded (editor). Retest on each iOS update.

## `keeping-place`

### Keeping your place across a fold

Level: major

**Breaks:** After opening, closing or turning, the article jumps to another spot, a list row stays lit for a screen that is gone, typed text is lost, or the screen looks empty until dragged.

**Detect**
- read: a `contentOffset` (web view: `window.scrollY`) saved and restored by hand; state held in a view that is swapped by size class; a SwiftUI `if` on size class building two different views, which drops the first view's state (inferred; common SwiftUI trap).
- sim: scroll halfway, fold, unfold. Type a draft, fold, unfold. Open a sheet, fold.

## `windows-split-view`

### Split View and multitasking

Level: major

**Breaks:** In Split View the app is clipped or shows the wrong layout; on one side content hides behind the side controls; under a pinned video the app is cut off.

**Detect**
- read: code that assumes the bar is always on the right; layouts that cannot get shorter.
- sim: in Device Hub drag the app to each side with the home indicator; pin PiP; repeat in every pose.

**Ask a person**
- `UIRequiresFullScreen` is in the Info.plist: raise nothing here. The ready run reports the key; resizes arrive with or without it.

### Multiple windows (scenes)

Level: major

**Breaks:** "New Window" does nothing when the device is closed; content meant for the other display never shows, or goes away; a toggle for it does nothing. Some cases below have no known symptom.

**Detect**
- read: scene requests with no error handling; "new window" buttons that are always on; controls that exist only in the accessory; objects passed as `userInfo` with no other strong reference; the Info.plist scene manifest; idiom checks around scene code.
- sim: open and close the device while asking for a new window.
- device: the camera accessory; the simulator has no camera.

**Skip**
- Apps with no multi-window support: the new-window rows do not apply.
- Accessories of different kinds: they never compete.
- Accessory content that goes away when capture stops, the app leaves the foreground, or the device closes: system behavior.

**Ask a person**
- App without multi-window support: adopt multiple windows for Duo? Choices: no (default; the fix adds none) | yes. [ship risk]
- Camera app with no capture accessory: would outer-display content help the person being filmed? Choices: add an accessory | leave it out. [rule not in code]
- If an accessory is added: what does that person see? Choices: a script | a countdown | the framing | something for a child. [needs design]
- If an accessory is added: which one small touch task does the outer display take? Choices: none | one named task, such as tap to focus. [needs design]
- Camera capture accessory: does it present correctly? Choices: passes on a real device | fails. [needs device]

### "Is this an iPad?" used to mean "can it have many windows?"

Level: major

**Breaks:** Window features are missing on the Duo, or two windows share state and one overwrites the other.

**Detect**
- read: an idiom check near window, scene or "open in new window" code; window or scene identifiers created once per app instead of once per scene.

### Gestures

Level: polish

**Breaks:** An edge swipe does nothing, or two swipes fight; a view dragged sideways changes its layout mid-drag; taps beside the side bar do nothing in a full-screen viewer.

**Detect**
- read: views moved with `transform` or a changing constraint during a pan; tap zones sized from the safe area in story, photo and video viewers.
- sim: every edge swipe open, closed and in Split View on both sides.

## `camera`

### Camera

Level: major

**Breaks:** Wrong camera shows after open, close or flip; preview is sideways, unmirrored or badly framed; front video is capped below what one camera can do.

**Detect**
- read: mirroring conditioned on `position`; what the direction handler calls; the sensor-orientation compensation setting (no known API name; Apple's camera article does not name it).
- device: capture itself. The simulator has no camera; it shows only the UI around capture.

**Skip**
- Front capture that is fine with what both front cameras share: keep the virtual front camera; "an app that captures from the front camera today works unchanged" (Apple). Shared limits 1080p, 60 fps, no depth (3p); Apple's pages give no numbers.
- Sensor-orientation compensation, until the rotation coordinator is adopted.
- Preview space left empty on purpose to hold controls.
- No camera capture accessory: it is optional.
- `.first` on `forwardFacingDeviceDescriptors` after a check that the current camera no longer faces forward (Apple's own sample).

**Ask a person**
- Open, close and flip mid-session: does the right camera show, mirrored and upright, on a real Duo? Choices: verified on device | not verified. `[needs device]`
- Individual front cameras: what limits does `AVCaptureDevice.formats` report for inner and outer on a real Duo (4K, fps, depth)? Choices: read on device | assume the (3p) limits. `[needs device]`
- Rear preview on the inner display, no frame: which layout? Choices: offset preview with controls beside it | fill the screen. `[needs design]`
- Camera capture accessory, no outer-display frame: show the subject a preview on the outer display? Choices: add accessory | leave outer display blank. `[needs design]`

## `hardware`

### Face ID, depth and missing sensors

Level: major

**Breaks:** Screens say "Face ID" on a phone that has none; room-scan and depth features fail or go missing.

**Detect**
- read: face icons; scene depth use; front-camera depth use.
- device: whether Face ID, LiDAR and front depth are really absent; no Apple page says (inferred).

**Skip**
- Flows that already branch on `LAContext.biometryType`.
- Features that already have a no-LiDAR path.

**Ask a person**
- RoomPlan or scene-depth feature with no no-LiDAR path anywhere in the project: what should it do without LiDAR? Choices: hide the feature | show an "unavailable on this device" state | alternative flow. `[rule not in code]`
- Depth from the individual front cameras, and absence of LiDAR and Face ID: confirmed on a real Duo? Choices: verified on device | not verified. `[needs device]`

## `hinge`

### The hinge

Level: polish

**Breaks:** A fold effect does not track the fold, uses the wrong scale, or sticks at an old value; layout built on the hinge angle thrashes during the fold and breaks on other devices.

**Detect**
- read: a `switch` over a hinge `status`; the angle compared with fixed numbers; a `UIHinge` `angle` used as degrees; a force-unwrapped `hinge`; a handler with no `else`; a handler that captures `self` strongly; frames, constraints, stack axes or column counts set inside a hinge handler; effects driven by size or orientation changes instead of the hinge.
- sim: fold slowly, then open flat; the effect follows, then resets.

**Skip**
- A `nil` hinge on a device with no hinge: normal, not an error.
- A UIKit handler that runs once at the start: it is called with the initial hinge state (SDK).

**Ask a person**
- Existing hinge-driven feature that is neither a constant-response effect nor layout (for example a one-time trigger at an angle): keep or drop? Choices: keep (guard `nil`, reset, prefer `status`) | drop. [rule not in code]
- Hinge effect feel on hardware (tracks the fold, right scale, resets): Choices: passes on a real device | fails. [needs device]

### Hinge callbacks

Level: major

**Breaks:** Hinge effects jump, stick part-way or never finish; apps crash or stall on phones with no hinge.

**Detect**
- read: angles compared to fixed numbers; handlers that change layout; an `if` with no `else`; no Reduce Motion check: `UIAccessibility.isReduceMotionEnabled` (UIKit), `@Environment(\.accessibilityReduceMotion)` (SwiftUI) (Apple).
- sim: drag the hinge slider slowly in Device Hub; run once on a non-foldable simulator.
- device: feel of smoothing, parallax and reveal timing on a real hinge (inferred).

**Skip**
- Handlers that drive only an effect or an interaction.
- SwiftUI code with no `.unknown` case: none exists there.
- No "close to save": a suggested effect, not a must.

**Ask a person**
- Smoothing, parallax amplitude and reveal timing: acceptable on a real Duo hinge? Choices: verified on device | not verified. `[needs device]`

### Closing the phone should pause, not just save

Level: polish

**Breaks:** The user shuts the phone and the game, player or recorder keeps running on the outer display.

**Detect**
- read: does closing mean something in this app? A game, a video, a recording, a timer.

**Skip**
- Apps where closing means nothing special. Saving state is enough there.

**Ask a person**
- Each running activity (game, video, recording, timer), when no code, test or comment says: what should closing do to it? Choices: pause after a short delay | keep running on the outer display. [rule not in code]
- The simple screen for the outer display, when no frame shows one: what is it? Choices: a plain paused card | the normal UI, paused. [needs design]

## `tests`

### UI tests that break on the Duo simulator

Level: polish

**Breaks:** UI tests that pass on an iPhone fail on the iPhone Duo simulator; Firefox reported about half of its full suite failing at first (app).

**Detect**
- read: tests that count or index the buttons of a bar, such as `app.navigationBars.buttons.element(boundBy: 0)`.
- sim: run the UI suite on the iPhone Duo simulator.

### Fixes that break ordinary iPhones

Level: major

**Breaks:** A Duo fix causes a new bug on a normal iPhone, possibly only after that iPhone updates.

**Detect**
- read: for each block, is this right on a phone with no side bar and no fold?
- sim: an ordinary iPhone on iOS 27.2 or newer, and an iPad. Not iOS 27.0.

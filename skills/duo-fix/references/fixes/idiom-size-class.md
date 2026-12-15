# Fixing: idiom-size-class

## Contents

- Idiom checks (asking which device this is)
- Regular width is not an iPad
- `isDuo` creep
- "Big screen" is more than regular width

## Idiom checks (asking which device this is)

**Cause:** The idiom says what the device is, not how much room a view has; `UIDevice.current` reports the hardware, not the window the code draws in.

**Fix**
1. Classify the check: room, tight height, a real idiom need, or a product rule.
2. Room: `traitCollection.horizontalSizeClass == .regular` or `== .compact`.
3. Tight height: `traitCollection.verticalSizeClass == .compact`.
4. Real idiom need: keep the check. Read `traitCollection.userInterfaceIdiom` in place of `UIDevice.current.userInterfaceIdiom`.
5. For a layout choice read `self.traitCollection`. Never `UITraitCollection.current`, `UIDevice.current` or `UIScreen.main`. For a real idiom check, `UIDevice.current` is the last resort, when no trait collection can be reached.
6. If the result is stored, add `registerForTraitChanges`, or move the read to where the value is used. Apple's overview prefers the second (automatic trait tracking): read the size class inside a method UIKit reruns, and UIKit calls the method again when the trait changes (Apple).
7. SwiftUI: read `@Environment(\.horizontalSizeClass)` or `@Environment(\.verticalSizeClass)`.
8. Keep the same number of branches.

**Agent decides**
- What the check is for (I1 to I7, I12) → read the branch body and what it calls → picks columns, a sidebar, a grid count, widths or spacing, or shows, hides or moves UI to fit width: room (I1, I4) | hides a bar or shrinks a header to save height: tight height (I2) | gates pointer or hover behaviour, or another need that truly turns on idiom: real idiom need (I7) | gates a feature, not a layout: product rule (I13).
- Room or product rule (I13, intent unclear) → read the branch body and what it enables, then the feature's name, comments, tests that pin the behaviour, `git log -S` on the check, the Figma frames → both arms show the same feature laid out differently: room, convert (I1) | one arm enables something the system reports (multiple windows: `UIApplication.shared.supportsMultipleScenes`; a camera: `UIImagePickerController.isSourceTypeAvailable(_:)`; haptics: `CHHapticEngine.capabilitiesForHardware().supportsHaptics`): replace the idiom test with that query | hardware with no such query (Pencil, pointer, hover): real idiom need, keep (I7) | one arm adds or removes a feature, and a comment, a test, a commit message or a frame names the device as the reason: product rule, keep the check and read it locally (I7) | one arm adds or removes a feature and no trace says why: Ask a person.
- I1 width only or both axes → read what the wide arm builds → one column or two, a sidebar, or panes that scroll, so it fits regular width with compact height and suits the phone-size inner display: `horizontalSizeClass == .regular` | a grid, three columns, an iPad-style tab strip, or stacked content with fixed or minimum heights that does not scroll: `horizontalSizeClass == .regular && verticalSizeClass == .regular` (app) | not evident from the arm: `horizontalSizeClass == .regular`, the row's base form.
- I4 axis → read what the number sizes → side padding, column width: `horizontalSizeClass` | header height, top or bottom spacing: `verticalSizeClass` (inferred) | a font size, a uniform inset or any number with no single axis: `horizontalSizeClass` (inferred).
- I5 presentation style → read both arms → same content, `.formSheet` or `.popover` in one arm and full screen in the other: room; test `traitCollection.horizontalSizeClass == .regular` on the presenting view controller at the present call, or return the style from `adaptivePresentationStyle(for:traitCollection:)` when the class already implements it | arms present different screens or flows: product rule (I13). Whether a centred sheet suits the open pose is settled in the section "Big screen" is more than regular width.
- I7, I9 no trait collection in reach → look for a view the class holds, then find every caller → holds a view: use that view's `traitCollection` | no view, every caller in this repo and each can pass one: add a `traitCollection: UITraitCollection` parameter, update all callers, each passing its own view's or view controller's `traitCollection` | the read reports the device on purpose, or no caller has a trait collection either: keep `UIDevice.current` (last resort) | callers outside this repo: Ask a person.
- I10 helper → read the definition and every call site → call site is a layout choice: size class at that call site | real idiom use: keep every idiom case the helper covered | both kinds of call site: convert the layout ones and keep the helper for the rest | no call site left: delete the helper.
- I12 Mac checks → read the branch body and what its numbers size → a column count, a sidebar, a content width or a side margin chosen because the Mac window is roomy: room, replace with a size class read at run time (drop the `#if` only when both arms compile on both platforms) | Mac-only API, Mac-only behaviour, or a control, row or font size tuned for the Mac look: platform rule, keep (inferred) | not evident: keep; the Mac arm never runs on iPhone or iPad.
- `.tv`, `.carPlay`, `.mac`, `.vision` in a branch → read the body and which cases share its arm → shares an arm with `.pad` or `.phone`, and the arm only picks sizes, columns or a sidebar: room, convert the whole test like I1 | `.tv`, `.carPlay` or `.vision` in an arm of its own: platform branch, keep | `.mac` in an arm of its own: sort it by the I12 rule.
- I14 register or move the read → read where the value lands → used inside a method UIKit reruns (Skip list) and the target is iOS 17 or later: read at the point of use, no registration | stored in an ivar or cached choice that other code reads, or costly to set again: `registerForTraitChanges`; cheap to set again (a constant, `isHidden`, an axis): move it, as I16 says | target below iOS 17: `traitCollectionDidChange:` (I17).
- I16 early read → read what the early value sets, and the deployment target → iOS 17 or later and the work is cheap to repeat (a constant, `isHidden`, an axis): move the read and that work into a method UIKit reruns (`layoutSubviews`, `viewWillLayoutSubviews`, `updateConstraints`), no registration | lower target, or the work builds subviews: keep one `update…` method, register it (I14, I17), and also call it once from `viewIsAppearing` or the first `layoutSubviews`, where the traits are real.
- I21 model keeps a size class → find every read of the stored value → every read starts in a call from a `View`: pass the size class as an argument and delete the property | the model reads it with no view in the call: keep the property and set it from the owning `View` with `.onChange(of:)` and once when the view appears.
- I22 which wrapper methods → read the wrapper's protocol → `UIViewRepresentable`: `makeUIView` and `updateUIView` | `UIViewControllerRepresentable`: `makeUIViewController` and `updateUIViewController`. Apply the size class in the `update…` method, which SwiftUI reruns; a value applied only in the `make…` method goes stale.

**Cases**

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| I1 | Idiom picks the wide or narrow layout | Branch picks one or two columns, a sidebar or a grid column count. Or shows, hides or moves UI to save width. | Wide: `traitCollection.horizontalSizeClass == .regular`. Narrow: `== .compact`. | Not one to one: a narrow iPad window is `.compact`; a big iPhone in landscape is `.regular`. Right only when the layout behind it suits the phone-size inner display; see "Regular width is not an iPad". For a layout that needs room both ways, test `horizontalSizeClass == .regular && verticalSizeClass == .regular` (app); see the section "Big screen" is more than regular width. |
| I2 | Idiom hides or shrinks UI for tight height | Branch hides a bar or shrinks a header on phone because height is tight. | `traitCollection.verticalSizeClass == .compact`, as in `headerView.isHidden = traitCollection.verticalSizeClass == .compact`. | A show, hide or move done to save width is I1. |
| I3 | Height choice put on the width axis | `horizontalSizeClass` gates a hidden bar or a shrunk header. | Use `verticalSizeClass` for a height choice. | The most common mix-up (Apple). |
| I4 | Idiom sets sizes, spacing, insets or font metrics | Numbers chosen by idiom, e.g. `? 32 : 16`. | Swap the idiom test for the size class on the right axis. | A constraint constant set once is now stale after a resize (I14). |
| I5 | Idiom picks how a screen is presented | `.formSheet` or `.popover` against full screen, chosen by idiom. | Read both arms (Agent decides). Same content in both: `traitCollection.horizontalSizeClass == .regular` picks the sheet or popover arm. Different screens or flows: product rule, I13. | No reference code for this. |
| I6 | Layout already reads the local idiom | `traitCollection.userInterfaceIdiom` gates a layout choice. | Still replace it with a size class. | The right place to read does not make it the right question. |
| I7 | Real idiom need read from the device | The choice truly turns on idiom. Includes pointer or hover gates. | Keep the check and branches. Read `traitCollection.userInterfaceIdiom`. | Device-reporting reads keep `UIDevice.current`. No trait collection in reach without a signature change: every caller in this repo, pass one in (I9); otherwise keep `UIDevice.current`. Ask only if callers live outside this repo [outside callers]. |
| I8 | Fix reads a global source | `UITraitCollection.current`, `UIDevice.current` or `UIScreen.main` in a layout choice. | Read `self.traitCollection`. | `UITraitCollection.current` is banned in the orientation section too, when an instance exists (O2). |
| I9 | Non-view class needs the traits | Idiom check inside a class that is not a view or view controller. | Holds a view: use that view's `traitCollection`. No view at all: add a `traitCollection: UITraitCollection` parameter and update every caller. Ask only if callers live outside this repo [outside callers]. | Do not add a parameter the code does not need. |
| I10 | App helper tests more than `.pad` | `IS_PAD`, `isiPad`, `isPad`, `isPhone`, `deviceIsPad`. Read the definition; one that tests `.pad` alone is I11. | Layout use: size class. Real idiom use: keep every case, such as `UIUserInterfaceIdiomPad` and `UIUserInterfaceIdiomMac`. Fix the helper itself. | Mac Catalyst reports `.pad` unless built as Optimized for Mac. Narrowing can change behavior silently. |
| I11 | Global or `static` idiom helper | A stored `static let isPad = UIDevice.current.userInterfaceIdiom == .pad`, or a function that returns only that comparison. | Delete it once no real idiom use is left (the I10 rule under Agent decides). Read the size class in each view that used it. | The one case fixed at the call sites, not at the helper. In a screens run with other screens still on it, add the new version beside it instead (`duo-audit.screens`, "Shared code"). |
| I12 | Mac Catalyst or iOS-app-on-Mac check drives layout | `#if targetEnvironment(macCatalyst)` or `ProcessInfo.processInfo.isiOSAppOnMac` in layout code. | Sort it like any idiom check: room, height, real idiom need, or product rule (Agent decides). | It has no fix of its own. A `#if` cannot read a size class. |
| I13 | Product rule, or intent unclear | A feature exists on one device, and not because of space. | Read the branch body, names, comments, tests and history (Agent decides). Same feature laid out two ways: room, I1. Something the system reports, such as `UIApplication.shared.supportsMultipleScenes`: test that. Product rule with a trace: do not convert; keep and read locally (I7). Ask only if no trace exists [rule not in code]. | Do not guess which size class the designer meant. |
| I14 | Stored choice goes stale | A trait feeds a constraint constant, an ivar, a set-up subview, or a cached choice. | Stored value: add `registerForTraitChanges([UITraitHorizontalSizeClass.self])` with a handler that recalculates. Objective-C: `[self registerForTraitChanges:@[UITraitHorizontalSizeClass.class] withHandler:...]`, or `withAction:@selector(...)`. Value used only inside a method UIKit reruns: read it there, no registration (Agent decides). | Not needed inside methods UIKit reruns itself (iOS 17 and later; see Skip). Call an existing `update…` method by name. |
| I15 | Registered for the wrong trait | The trait in `registerForTraitChanges` differs from the one read. | Match it: `UITraitHorizontalSizeClass`, `UITraitVerticalSizeClass`, or `UITraitUserInterfaceIdiom` for a cached idiom value. | |
| I16 | Size class read too early | Size class read in `init`, `initWithFrame:`, `awakeFromNib` or `viewDidLoad`. | iOS 17 or later and cheap work: move the read into a method UIKit reruns. Lower target or work that builds subviews: one `update…` method, registered (I14) and run once when the view appears (Agent decides). | A view not yet in a window reports `UIUserInterfaceSizeClassUnspecified`. |
| I17 | `registerForTraitChanges` on an old target | Lowest supported version below iOS 17, Mac Catalyst 17, tvOS 17 or visionOS 1. | Put the same recalculation in `traitCollectionDidChange:`. | UIKit still calls it on later releases. |
| I18 | Helper that cannot register stores a trait value | A plain `NSObject` helper keeps a trait value in a property or `lazy var`. | Do not store. Read the trait from the view when the value is used. | Moving the read is the fix. A note in the code is not. |
| I19 | SwiftUI view branches on idiom | `UIDevice.current.userInterfaceIdiom` in a SwiftUI view. | Read `@Environment(\.horizontalSizeClass)` or `@Environment(\.verticalSizeClass)`. Test `== .regular`. | Nothing to register. SwiftUI reruns the body itself. |
| I20 | SwiftUI test written as `!= .compact` | `!= .compact` on a size class. | Write `== .regular`. | The value is optional. `!= .compact` is also true when it is `nil`. |
| I21 | Size class read in `App` or `Scene`, or stored on a model | `@Environment` size class in `App` or `Scene`. A model keeps one. | Read it in a `View` or `ViewModifier`. Pass it to a model on each call. | Storing is allowed only when truly needed. It must then be kept fresh. |
| I22 | Size class at the SwiftUI and UIKit edge | `UIViewRepresentable` or `UIViewControllerRepresentable` with an idiom check. | Read `context.environment.horizontalSizeClass` in `makeUIView` and `updateUIView`. In a `UIViewControllerRepresentable`: `makeUIViewController` and `updateUIViewController` (inferred). | A view in a `UIHostingController` needs no extra passing. |
| I23 | Real idiom need in SwiftUI | A true idiom check in a SwiftUI view. | Leave `UIDevice.current.userInterfaceIdiom` in place. | SwiftUI has no idiom environment value. Do not invent one. |
| I24 | Idiom drives an orientation mask | Idiom check feeds `supportedInterfaceOrientations`. | Leave it. Do not convert it. | Keep any comment on it. |
| I25 | Idiom used for non-layout work | Analytics, platform branches, App Store or entitlement gating, test fixtures. Assets whose size does not matter, such as an icon. | Leave it as it is. | A full-screen picture picked by idiom is a layout choice: the open Duo says "phone" and gets the small picture, stretched (app). See "Pictures picked by device family" in `duo-fix.media`. |
| I26 | Branches changed during the fix | Branch count differs before and after. | Keep the count. An `if`/`else` stays an `if`/`else`. | |
| I27 | Check after changing a file | Any file changed for this section. | Check: only layout choices were converted (I13). Orientation masks left alone (I24). Reads come from a local `traitCollection` (I8). No parameter added that the code did not need, and callers updated where one was (I9). Every stored value has an update path (I14) on the trait it reads (I15). SwiftUI reads `@Environment` (I19). Each helper's definition was read, every idiom case it covered is kept, and the helper itself was fixed (I10). Non-layout uses untouched (I25). Branch count unchanged (I26). Height choices use `verticalSizeClass` (I3). | "Fix at the helper" has one exception: I11. |

**Unsure**
- Whether a `registerForTraitChanges` handler fires when a view first enters a window (inferred). Code so it is right either way: call the same `update…` method once from `viewIsAppearing` or the first `layoutSubviews` as well as from the handler (I16). Simulator check: launch straight into a regular-width window; the wide arm shows before any resize.

## Regular width is not an iPad

**Cause:** The inner display is regular width, and the code reads regular as "iPad" and iPhone as always compact; iPhone Duo is not a new idiom, and an iPhone app can now have any combination of size classes (Apple).

**Fix**
1. Stop treating regular width as "iPad"; make the regular-width layout right for the inner display.
2. Read size classes with `@Environment(\.horizontalSizeClass)` and `@Environment(\.verticalSizeClass)` (SwiftUI), or `traitCollection.horizontalSizeClass` / `.verticalSizeClass` (UIKit).
3. Never branch on the device. Branch on size class or on the space available now.
4. iPad-style centered sheets: check real room, not only the width class. Measure the room as that section says. See the "Big screen" section.
5. Target: "On the inner display, your app should look like a natural extension of its iPad layout" (Apple). Reuse the iPad layout; fix the parts that assumed iPad hardware or iPad size.

**Agent decides**
- Idiom or device check → read the branch body and what it calls → about room (layout, columns, sidebar, sheet style): replace it, with the size class when the branch swaps whole layouts and the available space when it sizes one element; about a product rule or a hardware capability (a feature named for hardware): keep, record why.
- Regular-width branch → read what it shows and what it assumes (fixed iPad sizes, iPad-only hardware) → suits a phone-size regular screen: Skip; assumes iPad size or hardware: keep the layout, fix only those parts.
- iPad layout now shown on the inner display → read the inner-display Figma frames and the iPad layout → frame exists: follow it; no frame: keep the iPad layout as a natural extension (Apple) and fix what overflows; no iPad layout at all: expand the compact layout (`sure: low`; simulator check: open the device and look for stretched rows, over-long lines and clipped content). A new two-pane layout is a "Design review (Figma)" in `duo-audit.design-audit` question, not a fix.
- Centered sheet at regular width → read how it is presented → a system sheet (`.formSheet`, `.pageSheet`, SwiftUI `.sheet`): leave, the system picks the form; a hand-built centered card gated on the width class alone: gate it on real room instead, the container's shorter side at least the card's own fixed height plus its margins when the code sets one, else the threshold found as the section "Big screen" is more than regular width says (`sure: low` for the number; simulator check: open in portrait, in landscape and in Split View, and confirm the card is whole or the compact form shows).

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| "Regular width means iPad" | `horizontalSizeClass == .regular`. Check branches that fire on regular and branches that assume compact. | Make the regular-width layout right for a phone. Compact is the outer display; regular is the inner display. | The trap most likely to show a wrong screen (3p). Apple's target for the inner display is a natural extension of the iPad layout, not a new design (Apple). |
| Branch that means "if iPhone Duo" | Any branch on this one device, or on idiom. | Remove it. Branch on size class or on the space available now. | A size-based branch is also right on iPad, in Split View and under iPhone Mirroring. |

## `isDuo` creep

**Cause:** It is the fastest patch: five of the six apps ended up with a way to say "this is a Duo"; only NetNewsWire added none.

**Fix**
1. Replace each check with a size-class or available-space check.
2. Add a lint rule that flags the helper's name. Firefox shipped `isDuo` and the rule together: it flags every use of the name `isDuo`, and each allowed use needs its own `// swiftlint:disable:next no_is_duo` comment (app).
3. A device check truly needed (analytics, a known-size keyboard guess): keep it in one named place.

**Agent decides**
- Each device check → read the branch body and what it calls → about room (layout, columns, sidebar, sheet style): Fix 1, a size class or the view's own bounds; a known-size guess needed before layout (a keyboard height estimate): Fix 3, one named helper keyed on the window's screen; analytics or crash reports: keep.
- A mixed proxy (`duoExpanded`; "phone idiom and regular width"; "regular width and upright window") → read what the phone-idiom part protects → both size classes alone when the iPad should get the same layout; idiom plus both size classes when the iPad has its own path.
- The lint rule (Fix 2) → read whether the project runs SwiftLint (`.swiftlint.yml`) and whether a helper remains after Fix 1 → add a custom rule on the helper's name when both hold; skip otherwise.
- An iPad-only gate → read which test it uses → keep a device test and do not rewrite it to "regular width". Telegram's rule: test `deviceMetrics.isTablet`, not "regular width" (app).

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Model id | `iPhone19,4`, behind a name such as `isDuo`, `iPhoneDuo` or `hasMultipleDisplays` | Fix 1; a true device need goes in one place (Fix 3), fenced by the lint rule (Fix 2) | Wrong on the next foldable, and in Split View |
| Screen pixel size | `2034` outer, `2853` inner, or a pixel width above a threshold | Fix 1; a true device need goes in one place (Fix 3) | Size used as identity |
| Mixed proxy | Phone idiom with regular width, or regular width with an upright window; names such as `duoExpanded` | Fix 1 | Agent decides says which half to keep |

**Watch out**
- `isDuo` and `duoExpanded` are not Apple APIs (SDK). Shipped apps wrote every case above (app).

## "Big screen" is more than regular width

**Cause:** Regular width alone is also true on a big iPhone in landscape (wide but short); the open Duo is regular both ways but its short side is only 669 points.

**Fix**
1. Layout that needs room both ways (grids, three columns, an iPad-style tab strip): `traitCollection.horizontalSizeClass == .regular && traitCollection.verticalSizeClass == .regular` (app).
2. iPad-style centred sheets: check real room. Telegram shows them only when the shorter side is at least 700 points: the open Duo (669) keeps the phone style, the smallest iPad (744) keeps the sheet (app).
3. Old test mixing orientation and idiom: add the size class. Nextcloud changed `isLandscape && isIphone` to also need compact width (app).
4. Re-run the choice when either size class changes.

**Agent decides**
- Each `horizontalSizeClass == .regular` hit → read what the branch builds → Skip for one column or two; Fix 1 when it needs room both ways.
- Sheet style on the open Duo → read the open-pose frame, then run the sheet at a 669 point short side and compare the window's shorter side with the height the sheet's content needs (`preferredContentSize.height`, or its fitting height) → centred sheet when the frame shows it or the content fits without clipping; phone style otherwise; one named threshold in one helper, never Telegram's 700.

**Watch out**
- 700 is Telegram's own number (app). Do not copy it: set the threshold where this app's sheet stops looking right.

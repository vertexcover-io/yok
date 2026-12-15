# Fixing: safe-area

## Contents

- Safe area
- Safe area: extra Duo rules
- Centred on the view, not on the safe area
- Screen corners are not all the same

## Safe area

**Cause:** The code uses fixed numbers or one side's inset for both sides, but the inset differs on each edge and can change at any time with no size change; on some devices a vertical bar (system bar on a side edge) holds one side, and the system adds or removes that side inset when the bar setup changes (SDK).

**Fix**
1. Pin content to `safeAreaLayoutGuide`. Pin backgrounds and media to the superview.
2. Hand layout: read `safeAreaInsets` in `layoutSubviews`, `viewWillLayoutSubviews` or `viewDidLayoutSubviews`.
3. Read the inset from the view being laid out. Not the window, not an ancestor.
4. Read each edge's own value. Never reuse one edge for another.
5. Never store an inset. Never work one out from a width, a size class or a device.
6. Use `safeAreaLayoutGuide.leadingAnchor` and `.trailingAnchor` when the code means a direction.
7. Let scroll views set their own inset. Use `view.keyboardLayoutGuide` for the keyboard.
8. Keep each fix small. Change only what clears the issue. Do not rewrite a UIKit screen in SwiftUI or add a library to do it.
9. Every UIKit row applies to Swift and Objective-C alike; the API names are the same. The SwiftUI table applies only to files that are already SwiftUI.

**Agent decides**
- S3, S11 bar gap or other number → read what the constraint or frame line positions, and whether the screen has the matching bar (top: `20`, `44`, `64`, `88`; bottom: `34`, `49`, `83`) → offsets content from a top or bottom edge on a screen with that bar: bar gap, fix | offsets content from that edge and nothing of the app's sits in the gap: bar gap (status bar or home indicator), fix | the gap holds the app's own bar or header of that height: keep the number as that bar's height, and pin the bar itself to `safeAreaLayoutGuide` | sets a control's height or width, a font size or a duration: skip.
- S3, S11, S31 which layout method → read which one the class already overrides → that one | none: `layoutSubviews` in a view, `viewDidLayoutSubviews` for hand frames in a view controller, `viewWillLayoutSubviews` for a value that feeds constraints.
- S4 or S6, list pinned to superview edges → read the view's type and its class chain → `UIScrollView`, `UITableView`, `UICollectionView` or a subclass: keep the frame on the superview (S6), check S26 | plain stacked content: pin to the safe area (S4).
- S4 or S10, safe area or margins → read what sibling content on the screen pins to, and the design frame → siblings use `layoutMarginsGuide` or `readableContentGuide`, or a frame shows the system margin: `layoutMarginsGuide`, side constant dropped (S10) | otherwise: `safeAreaLayoutGuide`, side constant kept (S4).
- S5, S7, S54, S57 full-edge layer on purpose → read what the view draws → colour fill, image, artwork, gradient, scrim, media player, map: leave on the superview | holds text or controls: content, fix.
- S9 `viewRespectsSystemMinimumLayoutMargins = false` → read the margins set on the same controller's view (`layoutMargins`, `directionalLayoutMargins`), the line's comment, its commit message (`git blame`), the design frame → a frame for the screen exists: edge-to-edge content keeps the line, standard margins remove it | no frame, and a side margin under 16 points is set beside it or a comment or commit states the tighter margin: keep; the line is what lets that margin take effect | no frame and nothing sets a margin under the system minimum: remove the line so system minimums apply (inferred).
- S16 model check → read what the branch sets → an inset, margin or offset that clears a notch, island, housing or bar: delete the branch and read each edge's inset | an asset, a feature or analytics chosen by model: not this section; sort it as I25 or I13.
- S19 or S21, the bar's side → read what the code does with the side → only insets or offsets content: no side needed, read each edge's inset (S19) | arranges UI against the bar (a control on the far side, an own rail beside it): `traitCollection.verticalBarEdge` (S21); deployment target below 27.1: inside `if #available(iOS 27.1, *)`, with the no-bar layout in the `else` (inferred).
- S24 `additionalSafeAreaInsets` on `left` or `right` → read what the extra space clears and how that chrome is placed → chrome on a fixed physical side (`leftAnchor`, `rightAnchor`, frame x math, a rail that does not flip): keep | chrome on `leadingAnchor` or `trailingAnchor`, or it mirrors in right-to-left: set `left` or `right` from `view.effectiveUserInterfaceLayoutDirection` in `viewWillLayoutSubviews`, assigning only when the value differs (inferred) | no chrome found for the number: keep, then check S33 and S34.
- S29, S47 no local view in reach → find every caller → every caller in this repo: add a `safeAreaInsets: UIEdgeInsets` parameter, update all callers, each passing its own view's insets from inside its layout method | callers outside this repo: Ask a person.
- S30, S38 constraints or hand frames → read how the class lays out its other subviews → constraints: `safeAreaLayoutGuide` | hand frames: read `safeAreaInsets` in the layout method. Do not move a hand-framed class to constraints.
- S43 window insets on a moving view → read whether a pan, a screen-edge pan or an interactive transition sets the view's `frame`, `center`, `transform` or a constraint → no: read the view's own insets | yes, and the view fills the window at rest: the window's left and right insets may stay (app) | yes, and the view sits in a split view column, a sheet or a child container: read the left and right insets of the nearest ancestor that stays still during the gesture (inferred).
- S48 corner-adapting guide → apply only to a view seen cut by a corner in the simulator, then read the deployment target → 26.0 or later: swap that view's guide or insets for the corner-adapting form | lower: the swap inside `if #available(iOS 26.0, *)`, the existing `safeAreaLayoutGuide` constraint in the `else`.
- S53 which modifier → read what the content is, and the deployment target → a bar and iOS 26 or later: `safeAreaBar(edge:)` | a bar and a lower target: `safeAreaInset(edge:)`, plus an `if #available(iOS 26, *)` arm with `safeAreaBar(edge:)` only where the project already wraps modifiers that way | other content: `safeAreaInset(edge:)` | fixed design margin: `safeAreaPadding(edge, length)`.
- S55 or S56, fixed side padding in SwiftUI → read whether the number matches a bar or device inset on that screen, whether it sits under a condition (landscape, device, width test), and whether the same number or token is the app's margin elsewhere or in the Figma frame → matches a bar or is conditional: stand-in, delete (S55) | app-wide margin: design margin, keep, pass its length (S56) | neither: keep unchanged.
- S59 ignores the safe area, then reads insets → read what the view draws and what the inset number places → a background (fill, image, gradient, scrim) with content on top: put `ignoresSafeArea()` on the background layer alone, delete the inset read, leave the content in the safe area | content that must reach one edge (a list under a bar, a picture at the top): name only that edge in `edges:` (S57, S58) and replace the inset read for the other edges with a modifier (S60) | the number places a bar or a control: the S53 modifier for that content.
- S61 stored value in a SwiftUI view → read what is stored → an inset: drop the copy | a size: leave; a stored size is not a known defect.

**Cases**

### Old layout guides and magic bar heights

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S1 | Old `topLayoutGuide` and `bottomLayoutGuide` | Either name. | `topLayoutGuide.bottomAnchor` to `view.safeAreaLayoutGuide.topAnchor`. `bottomLayoutGuide.topAnchor` to `view.safeAreaLayoutGuide.bottomAnchor`. `.length` to `view.safeAreaInsets.top` or `.bottom`. | Every swap goes through `view`. A view controller has no safe area guide. |
| S2 | `topLayoutGuide.topAnchor` sent to the safe area | `topLayoutGuide.topAnchor`. | Map it to `view.topAnchor`. | The trap. Mapping to the guide pushes content down by the whole top inset. |
| S63 | `bottomLayoutGuide.bottomAnchor` sent to the safe area | `bottomLayoutGuide.bottomAnchor`. | Use `view.bottomAnchor` (inferred, mirror of S2). | Sending it to the safe area would lift content by the whole bottom inset (inferred). |
| S3 | Fixed bar heights | `20`, `44`, `64`, `88`, `34`, `49`, `83` after `.constant =`, in `UIEdgeInsetsMake(`, or in `UIEdgeInsets(top:`. | Check for a matching bar (Agent decides). Then remove the number. Constrain to `safeAreaLayoutGuide`. Hand layout: read `safeAreaInsets` in `layoutSubviews`. | Skip font sizes, durations and touch target sizes. `44` is also the usual touch size (inferred). |
| S11 | Fixed offsets in hand frame math | Numbers in `layoutSubviews`, `viewWillLayoutSubviews`, or `frame =` lines. | Use `safeAreaInsets` from the view being laid out. Read it in the layout method. | A value read anywhere else goes stale. |

### Which edges to pin to

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S4 | Content pinned to superview edges | Text, controls or a list tied to the superview's `topAnchor`, `bottomAnchor`, `leadingAnchor`, `trailingAnchor`, `centerXAnchor` or `centerYAnchor`. | Pin to `safeAreaLayoutGuide` anchors. Centre on `safeAreaLayoutGuide.centerXAnchor`, not on the superview's. | Backgrounds, media and a scroll view's frame stay on the superview. A table or collection view is a scroll view: S6 and S26. With an inset on one side only, a view centred on the superview sits off-centre by half the inset (app). See "Centred on the view, not on the safe area". |
| S5 | Background and its content share edges | A full-edge layer and its content use the same constraints. | Keep the layer on the superview. Pin the content to `safeAreaLayoutGuide`. | Do not inset the background. |
| S7 | Edge-to-edge layout changed by mistake | Backgrounds, media players, maps pinned to superview edges. | Do not change them. | The goal is correct layout, not a redesign. |

### Left and right are not equal

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S12 | One side's inset used for both sides | `safeAreaInsets.left` applied to leading and trailing, in a ternary or a paired sum. | Read each edge's own value. A scroll view's frame takes S6 instead: it needs no inset. | With a vertical bar, one side usually holds the whole inset and the other zero; it is much larger than older side insets. Equal-sides code wastes width or draws over it. Wrong by default. |
| S13 | Top inset reused for the bottom | `safeAreaInsets.top` used for top and bottom. | Read `safeAreaInsets.bottom` for the bottom. | Top and bottom vary on their own. |
| S14 | Max or average applied to both sides | `max(safeAreaInsets.left, safeAreaInsets.right)`. | Read each edge's own value. | No single number is right for both edges. |
| S15 | Inset tested against a number | `safeAreaInsets.top >`, `safeAreaInsets.left > 0`, `safeAreaInsets.bottom > 0`. | Delete the test and its branch. Apply the inset directly. | A zero inset is already correct to apply. |
| S16 | Device model check places hardware | `UIDevice` model check or model string that gates layout. | Remove the guess. Read each edge's inset. | Holds for a sensor housing, a notch, a Dynamic Island and a vertical bar. |
| S17 | Hardware constant taken off an inset | A named constant subtracted from a `safeAreaInsets` value. | Delete the constant and the math around it. | The inset already counts the hardware. |
| S20 | Both insets taken off one width | `bounds.width - safeAreaInsets.left - safeAreaInsets.right`. | Leave it alone. | Looks like a left/right bug. It is correct. |
| S23 | `.left` or `.right` used to mean leading or trailing | `safeAreaInsets.left` or `.right` feeding a leading or trailing value. | Constrain to `safeAreaLayoutGuide.leadingAnchor` or `.trailingAnchor`. | `.left` is the physical left. It never means leading. |
| S24 | `additionalSafeAreaInsets` set on `left` or `right` | `additionalSafeAreaInsets` with a `left` or `right` value. | Read what the space clears (Agent decides). Physical side meant: keep. Leading or trailing meant: a fixed `left` or `right` is wrong in right-to-left; set `left` or `right` from `view.effectiveUserInterfaceLayoutDirection` in `viewWillLayoutSubviews` (inferred). | `left` lands on the trailing side in right-to-left. No known API for this. |
| S25 | Split view column offset read from one side | `.left` or `.right` in a view inside a split view column. | Constrain to `safeAreaLayoutGuide`. | The offset lands in `.left` in one direction and `.right` in the other. |

### Insets that change or are stored

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S29 | Inset worked out, not read | A helper that returns insets from a width, size class, screen or device. Shape: `insets(forWidth:)`. | Replace it with a read from the view that lays out. | An inset can come and go with no size change. |
| S30 | Inset stored | `safeAreaInsets` put in a property, ivar, `lazy var`, `static let`, or file-level static. | Delete the property and every read of it. Hand-framed class: read at layout time. Constraint-based class: `safeAreaLayoutGuide` (Agent decides). | A leftover property is always zero and still looks used. |
| S31 | Inset read in one-time setup | `safeAreaInsets` in `init`, `viewDidLoad`, `awakeFromNib`, `viewWillAppear`. | Read in `layoutSubviews`, `viewWillLayoutSubviews` or `viewDidLayoutSubviews` (Agent decides which). | The first three run before a window exists, so they read zero. |
| S32 | Constraint constant set once from an inset | `.constant =` with `safeAreaInsets`, run once. | Constrain to `safeAreaLayoutGuide`. | The guide updates before any change notice arrives. |
| S33 | `additionalSafeAreaInsets` fed a stored value | `additionalSafeAreaInsets =` with a stored or earlier-read inset. | Do not feed it a stored inset. Give it only your own chrome's size. | |
| S34 | `additionalSafeAreaInsets` built as safe area plus toolbar | `additionalSafeAreaInsets` and `safeAreaInsets` in one expression. | Assign only the extra your own chrome needs. | It adds to the system insets. The safe area would count twice. |
| S35 | Change hook refreshes a stored copy | `safeAreaInsetsDidChange()` or `viewSafeAreaInsetsDidChange()` assigns a property. | Use the hook only to call `setNeedsLayout()`. | Call `super` in the view controller version. It is required. |
| S36 | Other view's frame read in the hook | `.frame` read inside the change hook. | Do not read it there. Call `setNeedsLayout()`. | Views on the guide keep old frames until the next layout pass. |
| S37 | `setNeedsLayout()` when the read is in `updateConstraints` | `safeAreaInsets` read inside `updateConstraints`. | Call `setNeedsUpdateConstraints()`. | `setNeedsLayout()` does not rerun that method. |
| S38 | Inset change during an animation | `frame =` set by hand inside the change hook. | Constraint-based class: constraints to the guide. Hand-framed class: compute frames in layout (Agent decides). | Guide constraints animate. Hand frames do not. |
| S39 | Layout built from the first of several updates | Code acts on the inset inside the hook, or reacts once. | Read at layout time. | One change can send several inset sets. The first can be incomplete. |
| S43 | Inset read from the wrong object | `view.window?.safeAreaInsets`, `UIApplication.shared`, an ancestor, or another view controller. | Read `safeAreaInsets` from the view whose content you place. | An ancestor's value is a different value, not an old copy. One exception: a view sliding sideways in a swipe; its own side insets change as it moves. Firefox reads the window's left and right insets for it (app). See "Gestures" in `duo-fix.windows-split-view`. |
| S44 | Popover or sheet uses the window's or presenter's insets | A presented screen reads insets from outside its own view. | Read the presented view's own `safeAreaInsets`. | A sheet has its own inset for a vertical bar. Values differ either way. |
| S45 | Split view columns assumed alike | One inset shared across columns, or the window's used. | Each column reads its own view. | One column can hold a bar's inset while the other holds none. |
| S46 | Container's share looked up in `additionalSafeAreaInsets` | A read of `additionalSafeAreaInsets`. | Read the view's own `safeAreaInsets`. | The container's share is already folded into each view's insets. |
| S47 | One global inset for several scenes | `UIApplication.shared`, a singleton or a static that holds insets. | Read from a local view. If none, add a parameter and update every caller. Ask only if callers live outside this repo [outside callers]. | Two scenes report different geometry at the same moment. |

### The side bar edge (vertical bar)

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S18 | Side inset treated as landscape-only | Side inset read only inside a landscape test, a `bounds.width > bounds.height` test, or a size class test. | Drop the condition. Apply each edge's inset always. | The side inset can be there in portrait, in landscape, in a window and in a split view column. Also a leading or trailing constant that is zero in one orientation. |
| S19 | Which edge has the inset is guessed | The side is picked from device, model, orientation, size or size class. | Read each edge's own inset. | The edge that holds the inset changes with the orientation and with the display in use. Two different physical poses report the same orientation and geometry. |
| S21 | Code must know which edge holds the bar | Code branches on the bar's side. | Read `traitCollection.verticalBarEdge` (iOS 27.1) (SDK). | Gives `.leading` or `.trailing`, not physical sides. `.unspecified` means the system never places a bar here (SDK). For how much room there is, read the inset. |
| S22 | `verticalBarEdge` read outside layout, no registration | `verticalBarEdge` outside a layout method. | Add `registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge)` (iOS 27.1) (SDK) and call `setNeedsLayout()`. | Inside a layout method it needs nothing more. The edge can stay the same when these traits change (SDK). |
| S64 | `verticalBarEdge` used as "a bar is showing now" | Code treats `.leading` or `.trailing` as proof that a bar is on screen. | Do not use it for that. Read the inset to learn if space is taken. | It is the system's preferred edge whether or not a bar is visible (SDK). |

### Scroll views and keyboard

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S6 | Scroll view frame not on the superview | A scroll view's frame pinned to the safe area. | Pin its frame to the superview. Let it set its own inset. | The reverse of the rule for plain content (S4). No grep string finds it; read each scroll view's constraints. |
| S26 | Scroll view told never to adjust | `contentInsetAdjustmentBehavior` set to `.never`. | Remove that line. | `.automatic` is the default. Do not add it. |
| S27 | Scroll insets copied from the safe area | `contentInset` or `scrollIndicatorInsets` set from `safeAreaInsets`. | Let the scroll view adjust itself. | No step of its own. |
| S28 | Safe area added to `adjustedContentInset` | `adjustedContentInset` plus a `safeAreaInsets` value. | Do not add it. | That value already holds the safe area. |
| S40 | Keyboard handled by hand | `UIKeyboardWillShowNotification` or `keyboardWillChangeFrame` observer using `UIKeyboardFrameEndUserInfoKey` on a constraint, inset or frame. | Constrain to `view.keyboardLayoutGuide`. Remove the observer and the stored frame. | The frame is in screen coordinates. |
| S41 | Keyboard frame not converted, or converted once and stored | `UIKeyboardFrameEndUserInfoKey` used raw, or kept in a property. | Constrain to `view.keyboardLayoutGuide`. | Adding a conversion is not the fix. It goes stale on resize. |
| S42 | Keyboard observer for non-layout work | The handler scrolls to a field or ends an edit. | Keep the observer for that. | Move only layout to the guide. |

### Layout margins and corners

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S8 | Left and right margins assumed equal | `layoutMargins.left` on leading and trailing. `max(layoutMargins.left, layoutMargins.right)`. | Read each edge's own margin. | |
| S9 | System minimum margins switched off | `viewRespectsSystemMinimumLayoutMargins = NO` or `= false`. | Read the margins set beside it, the comment, the commit message and the design frame (Agent decides). A frame for the screen decides: edge-to-edge content keeps the line, standard margins remove it. No frame: keep when a margin under the minimum is set beside it or a comment states it; otherwise remove the line. | It lets margins go below the system minimum. Do not change it blindly. The file rarely says why. |
| S10 | Content needs the standard margin | By eye only. | Use `layoutMarginsGuide`. | |
| S48 | Round corner cuts content | Content near a corner. No keyword finds it. | Constraints: `view.layoutGuide(for: .safeArea(cornerAdaptation: .horizontal))`. Hand layout: `view.directionalEdgeInsets(for: .safeArea(cornerAdaptation: .horizontal))`. Both iOS 26.0 (SDK). | `safeAreaInsets` and `safeAreaLayoutGuide` ignore corners. Use these only where a corner can clip. The hand-layout call returns `leading` and `trailing`, not `left` and `right`. Apart from corners both equal the plain safe area. |

### SwiftUI

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| S49 | UIKit left/right advice applied to SwiftUI | `EdgeInsets`, `.leading`, `.trailing` in SwiftUI. | Change nothing for this. | `EdgeInsets` follows reading direction. `UIEdgeInsets` does not. |
| S50 | Insets taken off a `GeometryProxy` size | Insets subtracted from `proxy.size`. | Use the size as it is. | That size is already inset, unlike `view.bounds`. |
| S51 | Bar edge guessed in SwiftUI | Edge picked from a size class, a width test, or a device check. | Read `@Environment(\.toolbarVerticalEdge)` (iOS 27.1) (Apple). | Gives `leading` or `trailing`. `nil` where no bar is ever placed. No registration. |
| S52 | Proxy inset added as padding in the same view | A `GeometryProxy` inset fed to padding inside that view. | Remove the padding. Let the framework place content. | The inset is already applied. It would count twice. |
| S53 | Wrong modifier for the content | `.safeAreaInset(`, `.safeAreaBar(`, `.safeAreaPadding(`. | Bar: `safeAreaBar(edge:)` (iOS 26) (Apple). Older target or other content: `safeAreaInset(edge:)`. Fixed margin: `safeAreaPadding`. | The older fallback loses the bar look and the extended scroll edge effect. |
| S54 | Bar stacked in a `ZStack` or `overlay` | A layer with controls and its own bottom or side padding. | Move it out. Use `safeAreaBar(edge:)`. | Backgrounds, artwork, gradients and scrims stay stacked. More padding does not fix it. |
| S55 | Fixed padding stands in for an inset | `.padding(.horizontal,`, `.padding(.leading,` or `.padding(.trailing,` with a number that clears a bar or device inset. | Check for a matching bar or a condition (Agent decides). Stand-in: delete it, add nothing. Design margin: S56. | Turning it into `safeAreaPadding` fixes nothing. |
| S56 | `safeAreaPadding` misused or given no length | `.safeAreaPadding(` with no length. | Use `safeAreaPadding(edge, length)` only for a true design margin. | No length means the system default replaces the designed number. It never tracks the inset. |
| S57 | Bare `ignoresSafeArea()` on content | `ignoresSafeArea()` with no arguments. | Name only the needed edges in `edges:`. | Correct on a background fill, backdrop, gradient or scrim. |
| S58 | `ignoresSafeArea` "scoped" with `.all` or a region | `.all`, every edge listed, or `.container` alone. | Add `edges:` naming only the needed edges. | The first parameter picks regions, not edges. |
| S59 | View ignores the safe area, then reads insets | `ignoresSafeArea` and `safeAreaInsets` in one view. | Background with content on top: put `ignoresSafeArea()` on the background alone and delete the inset read. Content that must reach one edge: name that edge (S57, S58) and replace the inset read with a modifier (S60) (Agent decides). | The insets are not set to zero. They no longer describe the content. |
| S60 | `GeometryReader` reads insets for layout | `GeometryReader` with an inset read. | Use `safeAreaInset(edge:)`, `safeAreaBar(edge:)` or `safeAreaPadding`. | Reading `proxy.size` is fine. Do not find another way to read the number. |
| S61 | SwiftUI view keeps a copy of an inset | An inset saved in `@State` or a property of a `View`. | Drop the copy. Nothing needs caching. | A `View` reruns whenever its inputs change, on each frame of a live resize. A stored size is not a known defect. |

**Unsure**
- `bottomLayoutGuide.bottomAnchor` sits on the view's bottom edge, the mirror of `topLayoutGuide.topAnchor` (inferred). Code so it is right either way: map it to `view.bottomAnchor` and keep the constraint's constant, relation and priority, so the anchor is the only change (S63). Simulator check: on a screen with a tab bar or a home indicator, the pinned view's frame is the same before and after.
- Whether `safeAreaInsets` is already final in `viewWillAppear` (inferred); only `init`, `viewDidLoad` and `awakeFromNib` are known to read zero. Code so it is right either way: move the read to a layout method (S31). Simulator check: push the screen with a top and a side inset present; content is clear of both on the first frame.
- Whether `.unspecified` (S21) also covers "a bar is allowed but the edge is not resolved" (Apple); the SDK header names only "no bar is possible" (SDK). Code so it is right either way: treat `.unspecified` as no bar when arranging, still apply each edge's inset, and never keep the answer (S22). Simulator check: launch and resize with a vertical bar present; the layout follows the bar's edge once the trait resolves.
- `toolbarVerticalEdge` (iOS 27.1) and `safeAreaBar(edge:)` (iOS 26) are not checked against the SDK (Apple); the SDK header confirms iOS 27.1 for `verticalBarEdge` and `systemTraitsAffectingVerticalBarEdge`, and iOS 26.0 for `layoutGuide(for:)` and `directionalEdgeInsets(for:)`. Code so it is right either way: build after adopting either; if a symbol does not resolve, use `safeAreaInset(edge:)` for the bar (S53), and for the edge delete the guess and let the safe area place the content (S51). Simulator check: the bar sits on the system bar's edge and has the system bar look.
- Whether a view's own side insets change while it slides sideways in a swipe (app). Code so it is right either way: during the move read the insets of an object that stays still, the window or a still ancestor (S43). Simulator check: drag the swipe halfway with a side inset present; the content does not jump.

## Safe area: extra Duo rules

**Cause:** On Duo the safe area is often uneven: vertical controls sit on one side only, and the side depends on the pose and on the Split View side.

**Fix**
1. Use container bars for anything bar-shaped.
2. Keep foreground inside the safe area. SwiftUI does this by default. UIKit: `view.safeAreaInsets` or the safe area layout guide.
3. Let backgrounds run past it: `.ignoresSafeArea()` (SwiftUI), `view.bounds` (UIKit). A hero or background image beside a vertical bar: extend it under the bar with `backgroundExtensionEffect()` (SwiftUI) or `UIBackgroundExtensionView` (UIKit), iOS 26 (Apple).
4. Handle each edge on its own. Test Split View on both sides.
5. Custom UI outside the safe area: use a reserved region: `ReservedRegion` (SwiftUI) or `UIView.ReservedRegion` (UIKit, Swift name) (Apple), iOS 27.1. ObjC header name: `UIViewReservedRegion` (SDK).
6. Match screen corners with `ConcentricRectangle` (SwiftUI) or `UICornerConfiguration` (UIKit).

**Agent decides**
- View laid out from `view.bounds` or with `.ignoresSafeArea()` → read what it draws → color, image or decoration: background, leave; text or controls: foreground, move inside the safe area.
- Bare padding or offset number at a screen edge → read whether the screen has a bar, status bar or inset that the number matches → matches: replace with the safe area inset or layout guide; plain spacing inside the safe area: leave.
- Opposite insets taken as equal (`safeAreaInsets.left * 2`) → read what the math sizes or centers → replace it with the safe area layout guide or `bounds.inset(by: safeAreaInsets)`, so each edge uses its own inset; content meant to look centered: center it in that inset rect, not in `bounds`.
- Bar-shaped custom view → read whether it only holds actions or navigation that a container bar can hold → yes: move the items into the container's bar; needs custom drawing outside the safe area: keep, place it with reserved regions.
- Reserved-region or corner API → read the deployment target → below the API's version (iOS 27.1 regions, iOS 26 corners and background extension): add an availability check and keep the old path as fallback.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Symmetric inset math | Math shaped like `bounds.width - safeAreaInsets.left * 2`. Any code that takes opposite insets as equal. | Inset by the whole set. Treat each edge on its own. Test Split View on both sides. | Subtle and easy to miss (3p). |
| Bar-shaped UI not built from a container bar | Anything bar-shaped that is not a container's navigation bar, toolbar or tab bar. | Use container bars. They sit outside the safe area and dodge the status bar, Dynamic Island and camera. | Horizontal bars add top and bottom insets. Vertical bars add leading and trailing insets. |
| Foreground content outside the safe area | UIKit views laid out from `view.bounds` with no `safeAreaInsets` or layout guide. SwiftUI foreground with `.ignoresSafeArea()`. | SwiftUI: keep the default. UIKit: `view.safeAreaInsets` or the safe area layout guide. | |
| Background stops at the safe area | Background views pinned to the safe area. | SwiftUI: `.ignoresSafeArea()`. UIKit: size it from `view.bounds`. | Foreground still stays inside. |
| Hero or background image stops at the vertical bar | Hero images and banners on a screen that gets a side bar. | SwiftUI: `.backgroundExtensionEffect()` on the image. UIKit: put the image in a `UIBackgroundExtensionView` as its `contentView` (Apple). | iOS 26, not new. The system mirrors and blurs the image under the bar, so the picture stays whole. One background view per screen (Apple). |
| Custom UI outside the safe area, placed by guessed insets | Hand-picked offsets for UI drawn outside the safe area. | Use `ReservedRegion` (SwiftUI) or `UIView.ReservedRegion` (UIKit). Get them from `reservedRegions(kind:options:)`. | Needs the iOS 27.1 SDK. Search Swift for `UIView.ReservedRegion` (Apple) and ObjC for `UIViewReservedRegion` (SDK). |
| Corner radius does not match the screen | Hard-coded corner radii on views at the screen edge. One radius for all four corners of a full-screen view. | SwiftUI: `ConcentricRectangle`. UIKit: `UICornerConfiguration`, so each corner follows the screen. | iOS 26 APIs, updated for this device's shapes. The closed display's corners are not equal: small on the hinge side, large on the outer side (app). See "Screen corners are not all the same". |

## Centred on the view, not on the safe area

**Cause:** Closed, one side has an 84 point inset and the other none, so the middle of the view is not the middle of the usable space; width can be right and position still wrong.

**Fix**
1. Constraints: `safeAreaLayoutGuide.centerXAnchor` (app).
2. Hand layout: `x = safeAreaInsets.left + (usableWidth - w) / 2`. Telegram's name for the bug: "band-sized but screen-centred" (app).
3. SwiftUI: put the title in the system toolbar; the system centres it (app).

**Agent decides**
- Each centre hit → read which box it is centred in and what the view is → safe-area centre (Fix 1 to 3) for a title, spinner, alert or button; leave backgrounds and full-screen media; with equal side insets both centres agree, so the change is right on every device.
- A wide button at the bottom edge → read the closed-pose frame and how the project's other screens place theirs → follow the frame; no frame: match the project's other screens; neither: keep it inside the safe area (Apple). One rule on every screen. Telegram lets it span the full width, under the empty part of the strip (app); do not copy that without a frame.

## Screen corners are not all the same

**Cause:** Closed, corners are small on the hinge side and large on the outer side (Telegram measured about 8 and 59 points); open they are even, about 55 points (app).

**Fix**
1. No single radius for all four corners of a full-screen view.
2. Let each corner follow the screen: `cornerConfiguration = .uniformEdges(topRadius:bottomRadius:)` with `.containerConcentric(minimum: 20)` (app).
3. Remove model checks that pick a radius (app).
4. Telegram carries four radii per screen and uses them for sheets and transitions (app).

**Agent decides**
- Which corner fix → read the deployment target and grep for per-screen radii the project already carries → Fix 2 and 3 behind the availability the SDK declares for `cornerConfiguration`, the old radius kept as the fallback below it; Fix 4 only when the project already has its own table of screen radii, extended in that one place; never a second table.

**Watch out**
- The corner numbers are from Telegram's simulator notes; Apple publishes none (app). Do not put them in code.

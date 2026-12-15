# Platform facts

What the Duo APIs do, and what nobody has confirmed. Tags are explained in `duo-audit.choosing`.

## Contents

- Settled
- API names and shapes
- Not settled

## Settled

| Question | Answer |
|---|---|
| Hinge status or angle? | `status` when you only need closed / partly open / fully open. Angle is radians; update rate and precision are not promised. (SDK) |
| Default reserved-region query | Active regions only. `.includeInactive` adds the rest. (SDK) |
| Region `frame` and `margins` | `frame` already includes `margins`. (SDK) |
| Flat fold size | It keeps a frame: "An inactive region still has a frame, so you can leave room for it." (Apple) |
| `verticalBarEdge` meaning | The preferred edge even when no side bar is showing; `.unspecified` only where one is never used. Not a "bar is vertical now" test. (SDK) |
| Side bar off: what moves | `.disabled`: bar content returns to top and bottom bars and the status bar returns to horizontal. (SDK) |
| Side bar off: when | Only for UIs better served by horizontal bars (full-screen video player, calculator). A stable choice: do not toggle from view state. Firefox toggles it; do not copy. (SDK) |
| Side bar off: tab bar too? | Most likely: Apple's sample puts `.toolbarVerticalBehavior(.disabled)` on a `TabView`. Not spelled out for `UITabBarController`. (Apple) |
| Which bar shrinks first | UIKit `UINavigationItem.verticalBarCompressionBehavior`: `.automatic` (prefers tab bar), `.prefersBarItems`, `.prefersTabBar`. (SDK) |
| SwiftUI bar settings | `.toolbarVerticalBehavior(_:)`: `.automatic`, `.disabled`. `.toolbarVerticalCompressionBehavior(_:)`: `.automatic`, `.prefersTabBar`, `.prefersToolbarItems`. `.axisBehavior(_:)`: `.automatic`, `.horizontalOnly`, `.verticalPreferred`. `.visibilityPriority(_:)`: `.automatic`, `.low`, `.high`. iOS 27.1, except `.visibilityPriority(_:)` 27.0. (Apple) |
| `.horizontalOnly` trap | With no horizontal bar present, the item is not shown at all. (SDK) |
| Versions | `visibilityPriority` 27.0; `axisBehavior` 27.1. (SDK) |
| Sheet bars | Inner display: horizontal for a centered or leading sheet, vertical for trailing. Outer display: vertical by default. (Apple) |
| Sheet placement API | SwiftUI `.presentationPlacement(_:)`; UIKit `UISheetPresentationController.preferredPlacement`: `.automatic`, `.center`, `.leading`, `.trailing`. iOS 27.0. Ignored when `sourceView` is set. (SDK) (Apple) |
| `UIRequiresFullScreen` on iOS 27 | No longer stops resizing. The scene resizes in one step when the change ends, not live. Before iOS 27 it did nothing on iPhone. (Apple, TN3192) |
| No launch screen | Upload rejected, `ITMS-90870`, for the iOS 27 SDK+. (Apple, TN3208) |
| No scene lifecycle | "Your app won't launch" when built with the latest SDK. (Apple, TN3187) |
| `List` / `ScrollView` and the fold | They "don't split their content around a division by default". A row can cross the fold. (Apple) |
| SDK tiers | iOS 26 SDK or older: centered with empty space when open. 27: most of the inner display, avoids the status bar edge. 27.1: full display, vertical bars. (Apple) |
| Six poses | Closed, tent, open wide, partially folded, open tall, laptop. (Apple) |
| Front camera types | `.builtInOuterUltraWideCamera`, `.builtInInnerUltraWideCamera`. iOS 27.1. (Apple) |
| Mirroring a preview by hand | On the preview connection: `automaticallyAdjustsVideoMirroring = false`, then set `isVideoMirrored`. (Apple) |
| New-window symbols | `UIWindowSceneActivationAction`, `UIWindowSceneActivationInteraction`, `UIWindowSceneActivationConfiguration`. `UIWindowSceneActivation` alone is not a symbol. (SDK) |
| Not Apple API | `ignoresSupportedInterfaceOrientations`, `duoExpanded`, `isDuo`: app helpers. (SDK) |

## API names and shapes

- UIKit region API: `reservedRegions(kind:)` and `reservedRegions(kind:options:)` on `UIView`, iOS 27.1; a region has `identifier`, `kind`, `frame`, `margins`, `isActive` (SDK)
- UIKit bar edge: `UITraitCollection.verticalBarEdge`, a `UIVerticalBarEdge` with `.unspecified`, `.leading`, `.trailing`, iOS 27.1; there is no `toolbarVerticalEdge` trait (SDK)
- The edge can stay the same when the traits in `systemTraitsAffectingVerticalBarEdge` change, so the handler does not fire only when the edge moves (SDK)
- `UIHinge.Status` cases: `.unknown`, `.closed`, `.partiallyOpen`, `.fullyOpen` (SDK)
- UIKit `Update.hinge` is `nil` when the interaction leaves a hierarchy that provides hinge updates; also on a device with no hinge (3p) (SDK)
- UIKit axis behavior: `.automatic`, `.horizontalOnly`, `.verticalPreferred` on `UIBarButtonItem.axisBehavior`, iOS 27.1 (SDK)
- `UIArrangementViewController`, `UISplitArrangement`, `UIOverlayArrangement`, `UISceneAccessory` and `UISceneAccessoryRegistration` are real class names in the SDK (SDK)
- "The direction coordinator" is `AVCaptureDeviceDirectionCoordinator`; it is in the SDK (SDK)
- UIKit arrangement methods are real: `setViewController(_:for:animated:)`, `updateArrangement(_:animated:)`, `viewController(for:)`, `placement(for:)`, `state(for:)` (Apple)
- `DeviceHinge.Status` is a struct, not an enum, with `.closed`, `.partiallyOpen` and `.fullyOpen`, so a `switch` needs `default` (Apple)
- UIKit has no `CameraCaptureAccessory` type; it uses `UISceneAccessory.cameraCapture(sceneConfiguration:userInfo:)` passed to `registerSceneAccessory(_:)` (Apple)
- The camera direction types live in AVKit; the change handler gets an `AVCaptureDeviceDirectionMap` (Apple)
- Background image under the vertical bar: `backgroundExtensionEffect()` in SwiftUI, `UIBackgroundExtensionView` in UIKit, iOS 26 (Apple)

## Not settled

Each says how to code so it is right either way, and what to check.

1. **Inner display and an app's orientation lock.** Signal's and Telegram's code and one note say the lock is ignored (app) (3p); Apple's documentation does not, and TN3192 says declared orientations are still compared. Code: make every locked screen lay out for any shape; keep the lock; do not counter-rotate by hand when both size classes are regular. Check: open the phone on a locked screen and turn it.
2. **Hinge `status` lagging the angle mid-fold** (3p). Code: use `status` for closed / partly open / fully open (SDK); use the angle only for a continuous effect. Check: fold slowly and watch for a late state change.
3. **Tab bar as a sidebar on the inner display.** No confirmed API for a `.sidebar` placement; `UITab.preferredPlacement` is unrelated (SDK). Code: do not add a sidebar in this port; leave an existing `.tabViewStyle(.sidebarAdaptable)` or `UITabBarController.mode` as it is. Check: none.
4. **Face ID, depth, LiDAR** (3p). Code: branch on `LAContext.biometryType`; guard each depth or AR feature with its own support check. Check: `[needs device]`.
5. **Point sizes and inset numbers** (466 × 678, 669 × 951; 84, 48, 95, 36, 20 pt) (3p) (app). Code: never compare against them; read bounds, size classes and insets at run time. Check: none.
6. **No (3p) claim was checked on a real device.** Code: treat each as `sure: low` unless a higher tag confirms it. Check: the simulator item named beside it.
7. **PiP shortens the app; the keyboard squeezes the side bar; new windows only on the inner display** (3p). Code: lay out from the view's bounds and `keyboardLayoutGuide`; handle a failed scene request. Check: pin a video; type while closed.
8. **Camera limits** (1080p60 inner, 4K120 outer, no depth on the virtual camera) (3p). Code: never hard-code a format; choose from `AVCaptureDevice.formats` at run time. Check: `[needs device]`.
9. **Arrangement inside a `NavigationSplitView`.** Apple's API reference says avoid; the HIG says put navigation containers around it. Code: keep navigation containers outside the arrangement. Check: none.
10. **`toolbarVerticalEdge` as "bars are vertical".** It is the preferred edge only (SDK). Code: use it to learn which side to keep clear; take sizes from the safe-area inset. Check: none.
11. **Is the fold active while closed?** Apple's pages disagree. Code: filter regions on `isActive` and lay out from what the query returns. Check: none; on the outer display a query returns nothing either way.
12. **Default of `animated:` on arrangement calls** (3p). Code: always pass `animated:` explicitly. Check: none.

- No (3p) claim was compiled or run on a real device (3p). Code so it is right either way: act on a (3p) claim only through a fix that is also correct when the claim is false; where no such fix exists, implement the (SDK) or (Apple) behavior. Simulator check: every pose in Device Hub, for each screen the fix touched.
- Whether the default split axis follows the container's shape (wider or taller) or the device orientation: Apple's overview and its API reference differ (Apple), and so do two accounts (3p). Code so it is right either way: where only one axis suits the pair, set `axes` explicitly; where both suit, lay each pane out from its own size, never from orientation. Simulator check: open in portrait and landscape and in Split View; note which way the panes sit.
- Tab items stay bottom-aligned in the side region (3p). Code so it is right either way: place nothing relative to an assumed tab or item position; take the clear area from the safe area inset. Simulator check: a tabbed screen with toolbar items on the outer display; note where the tabs sit.
- Whether `UIWindowSceneActivationAction` switches to its `alternate` as the Duo closes and opens: Apple does not say (Apple); the control is said to hide itself (3p). The same doubt holds for SwiftUI's `supportsMultipleWindows`. Code so it is right either way: always give an `alternate`, or an in-window route, that shows the same content in the current window. Simulator check: show the control closed and open; note which action appears and that each one works.
- Whether `.tabViewStyle(.sidebarAdaptable)` or `UITabBarController.mode` gives a sidebar on the Duo's inner display: Apple does not say (Apple), and the advised `.sidebar` placement matches no API (3p) (SDK). Code so it is right either way: leave an existing setting, add none, and lay out each tab's content from its own safe area and size, so it fits beside a sidebar or above a tab bar. Simulator check: open the device on a tabbed screen in portrait and landscape; note whether the tabs show as a bar or a sidebar, and that no content is covered.
- The range of the hinge angle, and whether flat reads as 180° (3p); the header gives no range (SDK). Code so it is right either way: take closed, partly open and fully open from `status`; for a continuous effect clamp the mapped value to 0...1 and set the two end values from `status`, so a range other than 0 to 180° still reaches both ends. Simulator check: fold slowly from closed to flat and log `angle` beside `status`; the effect reaches both ends and resets.

- Poses: Apple's picture names six: closed, folded like a tent, open in a wide layout, partially folded, open in a tall layout, folded like a laptop (Apple); no status reports "tent" or "laptop". Code so it is right either way: lay out from size class, safe area and reserved regions, never from a pose name. Simulator check: run each changed screen in all six.
- Does the inner display rotate: it "rotates regardless" per one account (3p); one run saw a portrait-only app stay landscape in all four orientations (app). Apple's pages state neither; TN3192 says the system still compares the app's declared orientations with the device's (Apple). Code so it is right either way: lay out every screen for any shape and keep the declared lock; never wait for a rotation. Simulator check: a portrait-only screen on the inner display in all four orientations.
- System bar side: accounts differ (3p): "trailing", "right", "depends on pose and Split View half", "depends on pose and reading direction", "changes with locale". Apple's HIG: controls "stay on the same side in right-to-left languages"; in Split View each app has them on its outer edge; only the `.leading` / `.trailing` value swaps with language (Apple). Code so it is right either way: assume no side; read each safe-area edge on its own, and use `verticalBarEdge` only to learn the preferred side, since it does not say a bar is showing (SDK). Simulator check: closed in English and in Arabic, then Split View left and right; note the bar's side and the insets.
- "Same aspect ratio": both displays are said to share a ratio, yet the listed ratios are ≈1.42 : 1 and ≈1.45 : 1 (3p). Code so it is right either way: fit media and cards to the view's own bounds; never carry one display's ratio to the other. Simulator check: compare bounds width to height closed and open flat.
- Folding the simulator: drag "the hinge slider" per one account, use "posture buttons" per another (3p); both are Device Hub controls. Code so it is right either way: nothing in code depends on it; test notes name the pose, not the control. Simulator check: open Device Hub and use whichever control it shows.

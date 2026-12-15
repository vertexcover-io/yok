# Fixing: windows-split-view

## Contents

- Split View and multitasking
- Multiple windows (scenes)
- "Is this an iPad?" used to mean "can it have many windows?"
- Gestures

## Split View and multitasking

**Cause:** Every app takes part in Split View, the side bar can be on either edge depending on which half the app is in, a pinned video makes the app shorter, and `UIRequiresFullScreen` does not stop the resize on open, on close or in Split View.

**Fix**
1. Support resizing first; Split View follows from it.
2. Decide layout from size classes and scene geometry.
3. Handle each safe area edge on its own.
4. Test on both sides of a Split View, in every pose.

**Agent decides**
- `UIRequiresFullScreen` present → read the Info.plist and the SDK the project builds with → fix resizing regardless (built with the iOS 27 SDK the key no longer stops it); leave the key in place and report it; removal is an Ask.
- Layout that cannot get shorter → read fixed heights and non-scrolling stacks on the screen → content taller than the shortest pose: put it in a scroll view; fixed-height elements: turn them into minimum heights with flexible spacing; the same work as resizing for Split View.
- Code that assumes the bar is on the right → read what uses the right inset or a hard-coded side → replace it with the safe area inset of each edge; custom edge UI takes its side from `verticalBarEdge` (rule in "Bars: toolbar, navigation bar, tab bar" in `duo-fix.bars`).

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| `UIRequiresFullScreen` expected to stop resizing | `UIRequiresFullScreen` in the Info.plist. | Do not rely on it. Make the app handle resizing. | Built with the iOS 27 SDK, the key no longer stops resizing. The system resizes the scene in one step when the change ends, not while it happens (Apple, TN3192). Also described as "still honored" (3p), which fits: the key still has an effect, and the app still resizes. Effect on the PiP resize: not stated (see Unsure). |
| App breaks when placed in Split View | sim: drag the app to each side with the home indicator. | Support resizing first. Use size classes and scene geometry. | Every app takes part. An app that resizes on iPad is most of the way there. |
| Side bar appears on the other edge in Split View | sim: both sides. Also code that assumes the bar is on the right. | Handle each safe area edge alone. Test both sides in every pose. | Controls sit on the outer edge. An app on the left gets them on the left. |
| App does not fit under pinned Picture-in-Picture | sim: pin PiP and watch the app resize. | Support resizing, the same as Split View. Make the layout flexible in height. | Pinned PiP also squeezes the side bar. All of this row is from a Tech Talk; Apple's written pages do not mention PiP; confirm in the simulator (3p). |
| Hinge and scenes checklist not done | Walk the five steps. | Resize first. Test both sides, every pose. Handle failed scene requests. Use the system window activation control. Guard `nil` hinge; reset. Camera accessory: Ask a person in "Multiple windows (scenes)". | Steps 3 to 5 apply only if the app has that feature. Real names: `UIWindowSceneActivationAction`, `UIWindowSceneActivationInteraction` (SDK). Test the accessory on a device. |

**Unsure**
- A pinned Picture-in-Picture window makes the app shorter and squeezes the side bar (3p). Code so it is right either way: make every screen flexible in height through the same resize path as Split View, and add no PiP-specific detection. Simulator check: pin PiP in each pose; look for clipped content and controls pushed off screen.
- Whether `UIRequiresFullScreen` changes the resize under pinned PiP: Apple does not say (Apple). Code so it is right either way: lay out from the current size in `layoutSubviews` / `viewDidLayoutSubviews`, so a resize that arrives in one step and one that arrives continuously both work; do not rely on the key. Simulator check: with the key in the Info.plist, pin PiP and watch whether and when the app resizes.

## Multiple windows (scenes)

**Cause:** Duo is the first iPhone that can show more than one scene, and new windows can only be made on the inner display (both from Apple's Tech Talk "Leverage multiple displays and scenes on iPhone Duo", not in Apple's written pages (3p)); a scene accessory (extra content on the other display; not Duo-only, the same API puts content on an external display) shows only when the system allows it, and the system can turn it on or off at any time.

**Fix**
1. Handle the error when a scene request fails.
2. UIKit "new window" controls: prefer `UIWindowSceneActivationAction` (SDK); in Swift it is written `UIWindowScene.ActivationAction`. It is also written `UIWindowSceneActivation` (3p); no symbol has exactly that name (SDK). Give it an `alternate` action: the alternate is shown "on iPhone and apps that don't support multiple windows" (Apple). SwiftUI: no equivalent is named.
3. Watch accessory availability. SwiftUI: `onAvailabilityChange(perform:)`. UIKit: `isAvailable` on the `UISceneAccessoryRegistration` (SDK).
4. Camera apps, SwiftUI: put a `CameraCaptureAccessory` in `sceneAccessory(content:)` on the camera view.
5. Camera apps, UIKit: build `UISceneAccessory.cameraCapture(sceneConfiguration:userInfo:)` and pass it to `registerSceneAccessory(_:)`.
6. Turn content off with `isEnabled`. Do not unregister.

**Agent decides**
- "One scene on iPhone" assumption → read idiom checks around scene code → the check gates scene count or scene creation: remove it (if it works on iPad it works here).
- "New window" control → read the framework and how the request is made → UIKit menu or button: `UIWindowSceneActivationAction` with an `alternate` that shows the same content in the current window; UIKit direct scene request: pass an error handler that shows the content in the current window; SwiftUI `openWindow`: it reports no error, so keep an in-window route to the same content, and hide or disable the control while `@Environment(\.supportsMultipleWindows)` is `false`. Never gate it on open or closed state by hand.
- Toggle that calls `unregisterSceneAccessory(` → read whether the content is dropped for good → a toggle: switch to `isEnabled`; dropped for good: unregister is right.
- Where the accessory is registered → read where the camera UI lives → move the registration to that same view (UIKit: that view controller's `viewDidLoad()`).
- Control that exists only in accessory content → read whether the inner-display capture screen has the same action → missing: add it there; leave at most one small touch task on the outer display.
- Object passed as `userInfo` → read who else holds it → no other strong reference: add one.
- Accessory or scene API → read the deployment target → below the symbol's version (last row): add an availability check.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Multi-window support assumed to be iPad only | Code that assumes one scene on iPhone, such as idiom checks around scenes. | Remove iPhone-only assumptions. If it works on iPad, it works here. | Duo is the first iPhone with several instances of an app's UI. |
| New window requested on the outer display | Scene requests with no error handling. "New window" buttons that are always on. This changes as the device opens and closes. | Handle request errors. UIKit: prefer `UIWindowSceneActivationAction` (SDK) with an `alternate`. SwiftUI: no equivalent is named, so keep an in-window route to the same content (rule under Agent decides). | It is also written `UIWindowSceneActivation`, and said to hide itself when new windows are not possible (3p). No symbol has exactly that name (SDK). Apple's page does not say the action hides itself; it says the `alternate` action is shown where new windows are not supported (Apple). Whether it switches as the Duo opens and closes is not stated. Check in the simulator. |
| Scene accessory assumed to be available | `sceneAccessory(` or `registerSceneAccessory(` with no availability check. | SwiftUI: `onAvailabilityChange(perform:)`. UIKit: `isAvailable` on the `UISceneAccessoryRegistration`. Show the state, like a disabled toggle. | `isAvailable` is observable in `updateProperties()` and `layoutSubviews()`. Accessories are on by default. |
| Camera app shows nothing to the person in front of the lens | Camera apps with no `CameraCaptureAccessory` or `UISceneAccessory.cameraCapture(`. | SwiftUI: `.sceneAccessory { CameraCaptureAccessory(isEnabled:content:) }` on the camera view. UIKit: see the UIKit row below. | The app passes no display, session or camera. iOS 27.1. Add it only if it helps (Ask a person). |
| Camera capture accessory never appears | Check these: the device is open and the capture screen is on the inner display, the app is in the foreground, a capture session (a running camera feed) is active (Apple). Apple's overview adds: capture is from the rear camera, with the device fully open (Apple). | Meet them all. Be the top-most registration of its kind. "Full screen" is also given as a condition (3p); Apple's pages do not use that word. | It goes away when capture stops, the app leaves the foreground, or the device closes. |
| Essential control lives only on the outer-display accessory | Controls that exist only in the accessory's content. | Keep every essential control on the inner display. Use outer touch for one small task, like tap to focus. | The capture screen must work with nothing on the outer display. |
| Accessory registered on the wrong view | Where `sceneAccessory(` or `registerSceneAccessory(` is called. | Register on the same view as the camera UI. UIKit: in that view controller's `viewDidLoad()`. | It then comes and goes with the camera view. No lifecycle code needed. |
| UIKit code uses a `CameraCaptureAccessory` type | UIKit code with `CameraCaptureAccessory`. | Make a `UISceneConfiguration()`, set `delegateClass`, call `UISceneAccessory.cameraCapture(sceneConfiguration:userInfo:)`, then `registerSceneAccessory(_:)`. | ⚠ No such UIKit type. Hold the registration strongly. `UISceneAccessory.cameraCapture(sceneConfiguration:)` also exists. |
| Accessory model lost because `userInfo` does not store it | Objects passed as `userInfo` with no other strong reference. | Keep your own strong reference. Read it back from `connectionOptions.sceneAccessoryUserInfo` (an `Any?`). | `userInfo` only names the object to the scene. |
| Scene-manifest entry added for the accessory scene | An Info.plist scene manifest entry for the accessory role. | Remove it. Set the delegate through `UISceneConfiguration` and `delegateClass`. | The system sets the role `.windowCameraCaptureAccessory`. An entry has no effect. |
| Accessory and capture UI kept in sync by messages | Notifications or custom messages between the accessory and the capture screen. | Share state. Give the accessory the model the capture screen already reads. | No known symptom. |
| Accessory unregistered to turn it off | `unregisterSceneAccessory(` called from a toggle. | Use `isEnabled`: the binding in SwiftUI, the registration in UIKit. Hide the toggle while not available. | No known symptom. `isEnabled` is the app's choice; `isAvailable` is the system's. Unregister only when the content is dropped for good. |
| Accessory becomes unavailable for outside reasons | More than one view registering the same kind. UI that assumes the content stays up. | Watch availability and update the UI each time. Going back restores the earlier one. | Only the top-most registration of a kind shows. Different kinds never compete. |
| Accessory tested only in the simulator | device: the simulator has no camera. | Build it from plain views so previews can check layout. Test presentation on a device. | |
| Scene accessory API used below its minimum iOS version | Deployment target against each symbol. | iOS 27.0: `sceneAccessory(content:)`, `SceneAccessoryContent`, `onAvailabilityChange(perform:)`, `UISceneAccessory`, `UISceneAccessoryRegistration`, `registerSceneAccessory(_:)`, `unregisterSceneAccessory(_:)`, `sceneAccessoryUserInfo`. | iOS 27.1: `CameraCaptureAccessory`, `UISceneAccessory.cameraCapture(sceneConfiguration:)` and `(sceneConfiguration:userInfo:)`, `windowCameraCaptureAccessory`. Hinge types too. |

**Unsure**
- New windows can be made only on the inner display, so a request made while closed fails (3p). Code so it is right either way: on a failed scene request show the same content in the current window, and never decide from open or closed state by hand. Simulator check: ask for a new window while closed, while open, and while the device is opening.
- Whether `UIWindowSceneActivationAction` switches to its `alternate` as the Duo closes and opens: Apple does not say (Apple); the control is said to hide itself (3p). The same doubt holds for SwiftUI's `supportsMultipleWindows`. Code so it is right either way: always give an `alternate`, or an in-window route, that shows the same content in the current window. Simulator check: show the control closed and open; note which action appears and that each one works.

## "Is this an iPad?" used to mean "can it have many windows?"

**Cause:** The Duo is the first iPhone with more than one window, so code that asked "iPad?" to decide this now answers wrong.

**Fix**
1. Ask the real question: `UIApplication.shared.supportsMultipleScenes` (app).
2. Give every scene its own identifier. Firefox's Split View windows shared one ID; typing in one put both into editing (app).

**Agent decides**
- Each `userInterfaceIdiom == .pad` hit → read what the branch does → Fix 1 when it gates a window or scene feature; a size-class test when it is about room; keep when it is a product rule named for hardware.
- Each window or scene identifier → read where it is created and what it keys → Fix 2 when made once per app (app delegate, static, singleton) and keying per-window state; leave when already per scene.

**Unsure**
- Whether the Duo is the first iPhone with more than one window: Apple's written pages do not state this cause in so many words; it comes from Apple's Tech Talk on scenes and from what Firefox and Delta had to change (app). Code so it is right either way: ask `UIApplication.shared.supportsMultipleScenes` (SDK), which answers for whatever device the app runs on, and key per-window state by scene. Simulator check: on the iPhone Duo simulator put two windows of the app side by side in Split View; each keeps its own state.

## Gestures

**Cause:** With two columns showing, the edge of a pane is no longer the edge of the screen; closed, one side has a wide inset, and a view sliding sideways moves into and out of it, so its own safe area changes as it moves.

**Fix**
1. Retest every edge swipe open, closed and in Split View on both sides.
2. Narrow any "never recognise together" rule to the one gesture it was written for. NetNewsWire's rule also blocked the split view's reveal swipe (app).
3. A view that slides during a swipe uses the window's left and right insets, not its own. Firefox overrides `safeAreaInsets` on the sliding view and returns `window.safeAreaInsets.left` and `.right` (app); same for the web view's covered edges (app) and the address bar (app).
4. Let a full-screen viewer take taps and swipes in the strip beside the side bar; keep the visible controls inside the safe area (Telegram, "Stories: the viewer takes touches in iPhone Duo's side strip (#258)", commit title only).
5. Clear pressed and highlighted rows after a fold; the touch that lit them may never end (Telegram, "Contacts on iPhone Duo: folding no longer leaves rows stuck highlighted", commit title only).

**Agent decides**
- A blanket "never recognise together" rule → read the delegate method, its comment and history for the gesture it was written for → block only that pair.
- Fix 4 → read what the viewer's tap zones are sized from → the view's bounds: skip; the safe area: size the touch view from the bounds and keep the visible controls in the safe area.
- Fix 5 → read where rows clear their pressed state → also clear it in `touchesCancelled` and when the size changes, when it is cleared only in `touchesEnded`; skip when cancelled touches already clear it.

**Unsure**
- Whether touches beside the side bar miss a full-screen viewer, and whether a fold leaves rows lit: Fix 4 and 5 rest on commit titles; the code was not read (app). Code so it is right either way: touch view on the bounds with controls in the safe area, and pressed state cleared on cancel and on a size change; both are right on any phone. Simulator check: closed, tap and swipe in the strip in each viewer; hold a row, fold, let go.

**Watch out**
- Fix 3 breaks the usual rule "read the inset from the view you lay out". It is right only for a view that is moving. Put it back to normal when the move ends (inferred).

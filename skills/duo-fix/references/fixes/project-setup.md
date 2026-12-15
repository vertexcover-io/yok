# Fixing: project-setup

## Contents

- Xcode and SDK version
- New APIs used without a guard
- Project setup checks

## Xcode and SDK version

**Cause:** only an app built with the iOS 27.1 SDK or newer (Xcode 27.1+) gets the full Duo layout (Apple).

**Fix**
1. Select Xcode 27.1 or newer. Bump every pin, CI included.
2. Rebuild with no code change. Open in the iPhone Duo simulator and record what breaks. NetNewsWire shipped its first Duo release this way (app).
3. Then run the code categories.

**Watch out**
- 27.1 is when bars move to the side. Check every screen before shipping the rebuild.
- No scene lifecycle + latest SDK = "your app won't launch" (Apple, TN3187). Do "Scene lifecycle" in `duo-fix.scene-lifecycle` first.

## New APIs used without a guard

**Cause:** the new names exist only in new SDKs and iOS versions, and they are not all the same age.

| Name | First iOS | Source |
|---|---|---|
| `reservedRegions(kind:)`, `verticalBarEdge`, `preferredVerticalBarBehavior`, `setNeedsUpdateOfVerticalBarConfiguration()`, `axisBehavior`, `UIHingeInteraction`, `UIArrangementViewController`, `verticalBarCompressionBehavior` | 27.1 | (SDK) |
| `visibilityPriority`, `navigationBarMinimization`, `UISheetPresentationController.preferredPlacement` | 27.0 | (SDK) |
| `menuRepresentation`, `additionalOverflowItems`, `pinnedTrailingGroup` | 16.0, not new | (SDK) |
| `toolbarVerticalEdge`, `toolbarVerticalBehavior(_:)`, `toolbarVerticalCompressionBehavior(_:)`, `.axisBehavior(_:)`, `ArrangementView`, `ReservedRegion`, `onHingeChange`, `CameraCaptureAccessory`, `AVCaptureDeviceDirectionCoordinator`, `builtInOuterUltraWideCamera`, `builtInInnerUltraWideCamera` | 27.1 | (Apple) |
| `presentationPlacement(_:)`, `topBarPinnedTrailing`, `ToolbarOverflowMenu`, `.visibilityPriority(_:)`, `sceneAccessory(content:)`, `registerSceneAccessory(_:)` | 27.0 | (Apple) |
| `backgroundExtensionEffect()`, `UIBackgroundExtensionView`, `dynamicAspectRatio`, `prefersInterfaceOrientationLocked`, `windowScene(_:didUpdateEffectiveGeometry:)`, `isInteractivelyResizing`, `layoutGuide(for:)` | 26.0, not new | (SDK) / (Apple) |

**Fix**
1. Run-time guard with the right version: `if #available(iOS 27.1, *)`, or `27.0` for the 27.0 names.
2. If any machine builds with an older Xcode, add one compile-time guard:
   - ban Xcode 27.0, then `#if compiler(>=6.4)` (app);
   - or `#if compiler(>=6.4.2)`, true only from Xcode 27.2 (app);
   - or an own build flag per Xcode: `#if XCODE_2710 || XCODE_2720` (app).
3. Best: move every machine to Xcode 27.1+ and drop the compile-time guard (app).
4. Beside the version check, add a real condition (size class, a present side bar, an active region) when the code is only right on a folding or side-bar layout.

**Agent decides**
- Compile-time guard needed? → read CI files and `.xcode-version` → none older than 27.1: no guard; any older: pick option by lowest Xcode in use.

**Watch out**
- Xcode 27.0 and 27.1 ship the same Swift 6.4 compiler (app). `#if compiler(>=6.4)` is true on 27.0, which has no 27.1 SDK.
- iOS 27.1 shipped for the Duo only; other iPhones went 27.0 → 27.2 (app). A test on iOS 27.0 skips the block and proves nothing. Test on an ordinary iPhone with iOS 27.2+.

## Project setup checks

**Cause:** Three settings in `Info.plist` and the build settings, not in code, decide this; iOS 27 fully ignores none of them, but built with the iOS 27 SDK `UIRequiresFullScreen` no longer stops resizing, it only makes each resize arrive in one step when the change ends (Apple, TN3192).

**Fix**
1. Report each failed check: the key, the file it was read from, that check's own consequence (Cases). Add, change and delete no key at this step (Apple).
2. Edit a key only as an approved issue, per the Cases row.
3. Never add `UIRequiresFullScreenIgnoredStartingWithVersion` unasked. Never delete `UIRequiresFullScreen` before resizing works on every screen; the key comes out last.

**Agent decides**
- Which launch key to declare → read where the target keeps its other plist keys, and whether a launch storyboard file is in the target → `UILaunchStoryboardName` when a launch storyboard exists; `INFOPLIST_KEY_UILaunchScreen_Generation` when the plist is generated from build settings (`GENERATE_INFOPLIST_FILE = YES`); `UILaunchScreen` in the physical `Info.plist` otherwise (inferred; TN3208 holds Apple's guidance).
- `UIRequiresFullScreenIgnoredStartingWithVersion` already set → read its value → 27 or lower: report that `UIRequiresFullScreen` has no effect at all on iOS 27 and the app is fully resizable; any value: the check passes, change nothing.
- `UIRequiresFullScreenIgnoredStartingWithVersion` absent → read the request → never add it, and raise its question only when the request names the key (Fix 3); then write the value the request gives.
- When to raise the key-removal question → resize every screen in the simulator, and read `TARGETED_DEVICE_FAMILY` → raise it only when every screen resizes cleanly; otherwise fix the layouts first; when the family includes `2`, say with the question that on older iOS deleting the key also turns iPad resizing on.
- Short iPad list → read `TARGETED_DEVICE_FAMILY` in the build settings (in a generated plist the list is `INFOPLIST_KEY_UISupportedInterfaceOrientations_iPad`) → no `2`, an iPhone-only target: not an issue, the check passes, report nothing (inferred); includes `2`: report the missing directions and raise the question.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| No launch screen declared (blocker) | None of the five launch keys in any source. | Report; cite `ITMS-90870` and TN3208. Approved fix: declare one key (Agent decides which). | Hits an app built with the iOS 27 SDK or later (Apple, TN3208). One key is enough. |
| `UIRequiresFullScreen` set (major) | `UIRequiresFullScreen` present, `UIRequiresFullScreenIgnoredStartingWithVersion` absent. | Report: the key no longer protects; the app still resizes, in one step per change (Apple, TN3192). Leave the key; fix the layouts. | Before iOS 27 the key did nothing for an iPhone app (Apple, TN3192). Deleting: Ask a person. |
| iPad orientation list short (polish) | `UISupportedInterfaceOrientations~ipad` lists fewer than four directions; if absent, read plain `UISupportedInterfaceOrientations`. | `TARGETED_DEVICE_FAMILY` has no `2`: passes, report nothing (Agent decides). Otherwise report which directions are missing. Adding them: Ask a person. | This check covers iPad only, but TN3192 lists "supports all interface orientations" as a condition for resizable scenes on iPhone too (Apple): report a short iPhone list, do not change it. |

**Unsure**
- Whether a scene with no `UIRequiresFullScreen` also resizes while the change is going on, not only in one step when it ends (inferred; the one-step case is Apple, TN3192). Code so it is right either way: lay out from the view's bounds on every layout pass and keep no size. Simulator check: drag-resize each screen with the key set, then in a scratch build without it.
- Whether an upload with no launch key is rejected with `ITMS-90870`, and whether `UIRequiresFullScreen` gives one resize step per change: documented, not tried here (Apple, TN3208, TN3192). Code so it is right either way: report a missing launch key as a blocker, and expect a resize on every screen even with the key. Simulator check: resize with the key set and watch for one step per change; the rejection shows only at App Store upload.

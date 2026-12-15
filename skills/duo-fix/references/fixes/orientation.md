# Fixing: orientation

## Contents

- Orientation used to pick a layout
- Screens that force upright

## Orientation used to pick a layout

**Cause:** The code asks which way the device is turned, which does not give a view's room; a scene can report landscape and still be taller than wide.

**Fix**
1. Classify the check: tight space, shape of the space, or stack direction.
2. Tight space: size class. `traitCollection.horizontalSizeClass == .compact` or `traitCollection.verticalSizeClass == .compact`.
3. Shape of the space: `view.bounds.height > view.bounds.width`. `view` in a view controller, `superview` in a view.
4. Read `self.traitCollection`. Never `UITraitCollection.current` when an instance exists.
5. Old scene callback: move to `windowScene(_:didUpdateEffectiveGeometry:)` (iOS 26.0) (SDK). Read `windowScene.effectiveGeometry`. Do the work only when a stored copy differs.

**Agent decides**
- What the check is for (O1) → read the branch body → hides, removes or shrinks UI to save room: size class (O2) | picks between two arrangements by shape alone: bounds (O3) | sets a stack axis: O5 | feeds capture, sensors, analytics or recording: skip (O7).
- O2 axis → read which dimension the hidden UI takes → a bar or header takes height: `verticalSizeClass == .compact` | a side panel or column takes width: `horizontalSizeClass == .compact` (inferred) | dimension not evident: `verticalSizeClass == .compact` when the UI hides in the landscape arm, `horizontalSizeClass == .compact` when it hides in the portrait arm (inferred). Never take the axis from the word "landscape": a landscape iPhone is usually tight in height, not in width.
- O3 or O4 → read both arms → nothing depends on which landscape or on device pose: bounds (O3) | anything does: O4.
- O3 which bounds → read where the check runs → a view controller's layout method: `view.bounds` | a view's `layoutSubviews`: the `superview` bounds | `viewWillTransition(to:with:)`: the `size` parameter, because `view.bounds` still holds the old size there (Apple) | `init`, `viewDidLoad`, `awakeFromNib`, or a class that holds no view: move the check into `viewDidLayoutSubviews` or `layoutSubviews`. Never a window, a scene or a screen.
- O5 form → read why the stack turns → vertical to save width: size-class form | choice is pure shape: bounds form.
- Converted check (O2, O3, O5) must run again → read where it runs → inside a method UIKit reruns (`layoutSubviews`, `viewWillLayoutSubviews`, `viewDidLayoutSubviews`, `updateConstraints`): nothing more | size-class form that runs once or stores its result: add the I14 hook in the same edit | bounds form that runs once: move it into `viewDidLayoutSubviews` or `layoutSubviews`, because a bounds change sends no trait change (inferred); when the branch rebuilds views, act only when the result differs from the last one.
- O4 left-versus-right, rotation transform, animation direction → trace the value to its last use → reaches a capture, image or sensor API (`AVCaptureConnection`, `CGImagePropertyOrientation`, `CMMotionManager`), or must match the physical device pose: `UIDevice.current.orientation` | reaches a view's `transform`, frame, constraint or animation: `windowScene.effectiveGeometry.interfaceOrientation` (inferred). Keep the existing read when it already is that value. When one replaces the other, swap the left and right arms too: `UIInterfaceOrientation.landscapeLeft` equals `UIDeviceOrientation.landscapeRight` (SDK). Last use sits in code outside the repo (a binary SDK): keep the existing read, `sure: low`; simulator check: both landscapes on the inner display, the UI turns the right way in each. Never bounds. Never `window.transform`.
- O8 orientation lock → read what the locked screen lays out → leave unchanged `supportedInterfaceOrientations`, `UISupportedInterfaceOrientations` in the Info.plist and every forced-orientation call (`shouldAutorotate`, `preferredInterfaceOrientationForPresentation`, `requestGeometryUpdate(`, `setNeedsUpdateOfSupportedInterfaceOrientations`, `attemptRotationToDeviceOrientation`, `setValue(` with `forKey: "orientation"`); do not adopt `prefersInterfaceOrientationLocked` in this section; convert the locked screen's layout checks (O1 to O5) so it fits any shape whether or not the lock holds. A screen whose function breaks when it turns (driving game, camera during capture): settled in "Screens that force upright". The audit lists the newer lock once as optional.
- O10 old callback and the lowest iOS → read the deployment target (`IPHONEOS_DEPLOYMENT_TARGET`, `Package.swift` platforms; several targets: the lowest) → 26.0 or higher: replace (O9) and delete the old method | below 26 and the body has no costly size work (O13's list): keep the old method alone | below 26 and the body has costly size work: keep both methods, and gate the costly part of the new one with `!geometry.isInteractivelyResizing` (inferred). Never only the new one. With both, the O12 stored-value compare stops the work running twice on iOS 26 (inferred).
- `windowScene.coordinateSpace` → read where it sits → inside the method being moved: change in the same edit (O15) | anywhere else: do not touch in this edit; the audit lists it as its own issue (deprecated; new form `windowScene.effectiveGeometry.coordinateSpace`, iOS 26).
- O11 → read which traits the old body reads and which object's property the work sets → a view or view controller owns the property: `registerForTraitChanges` on it, naming only the traits read (I15) | the work sets window-wide state: register on the window | deployment target below iOS 17: `traitCollectionDidChange:` on the same object (I17).
- O12, O13 costly or plain → read the body → rebuilds assets, rasterizes tiles or fetches from the network: costly, gate with `!geometry.isInteractivelyResizing` | constraints, `layoutSubviews`, normal layout: never gate.
- Orientation use the Detect strings miss → grep the type names `UIInterfaceOrientation`, `UIDeviceOrientation`, `UIInterfaceOrientationMask` and every project helper that wraps a Detect string (an `isLandscape` or `isPortrait` extension), then read each hit → drives layout: sort it as O1 | feeds a lock or an orientation mask: O8 | anything else: skip (O7).

**Cases**

| ID | Case | Spot | Do | Watch out |
|---|---|---|---|---|
| O1 | Layout branches on orientation at all | Any Detect string in a view, a view controller or a layout method. | Sort by what the branch does: tight space (O2), shape of space (O3), stack direction (O5). | Non-layout uses stay as they are (O7). |
| O2 | UI hidden in landscape to save space | Branch hides or removes a toolbar, header or panel in landscape. | Tight width: `traitCollection.horizontalSizeClass == .compact`. Tight height: `traitCollection.verticalSizeClass == .compact`. | Never `UITraitCollection.current` when an instance exists. |
| O3 | Plain portrait-vs-landscape test picks a layout | A two-way test. Nothing depends on which landscape it is. | `if view.bounds.height > view.bounds.width`. `view` in a view controller, `superview` in a view. | Only when the meaning is clearly the same. |
| O4 | Left-vs-right landscape, rotation, or animation direction | `.landscapeLeft` handled unlike the other landscape. Orientation feeds a transform or an animation. | Never swap in bounds; they cannot tell left from right. Feeds captured media or must match the device pose: `UIDevice.current.orientation`. Places or turns UI: `windowScene.effectiveGeometry.interfaceOrientation` (Agent decides). Keep the existing read when it is already that value. | `UIDevice.current.orientation` and `windowScene.effectiveGeometry.interfaceOrientation` are different values. Never invent a check such as `window.transform`. |
| O5 | Stack direction picked by orientation | Orientation sets `stackView.axis`. | Compact-or-regular choice: `traitCollection.horizontalSizeClass == .compact ? .vertical : .horizontal`. Pure shape: `view.bounds.height > view.bounds.width ? .vertical : .horizontal`. | |
| O6 | Old orientation API renamed to the scene's one | `effectiveGeometry.interfaceOrientation` or `windowScene.interfaceOrientation` in a layout choice. | Treat it as a target. Replace with a size class (O2) or bounds (O3). | Current API, still wrong for layout. The rename keeps the bug. |
| O7 | Orientation read for non-layout work | Feeds camera capture, motion sensors, analytics or video recording. | Leave it. | |
| O8 | App locks its orientation | `supportedInterfaceOrientations` or a forced orientation API. | Leave the lock unchanged; not fixed here. Do not adopt the newer lock `prefersInterfaceOrientationLocked` (iOS 26+) in this section. Convert the screen's layout checks (O1 to O5) so it fits any shape. List the newer lock once in the audit as optional. | To adopt: override it; call `setNeedsUpdateOfPrefersInterfaceOrientationLocked()` when the choice changes. The lock is a request: "The system does not guarantee that the `prefersInterfaceOrientationLocked` preference will be honored" (Apple, TN3192). Read `windowScene.effectiveGeometry.isInterfaceOrientationLocked` to see if it was. Apple's examples: a driving game, a camera during capture. |
| O9 | Old scene callback still used | `didUpdate previousCoordinateSpace` in a scene delegate. | Replace with `windowScene(_:didUpdateEffectiveGeometry:)` (iOS 26.0) (SDK). Carry over geometry and screen-change work. Guard the body (O12). | The rename alone is not done. Also covers non-layout work outside views. |
| O10 | Callback moved while iOS below 26 is supported | Deployment target below 26. | Keep the old method; it is the only one that runs below iOS 26. Add the new callback beside it only when the body has costly size work (O13), and send both through the O12 compare (Agent decides). | Never swap the old method for a new one wrapped in `@available`. The app then stops reacting to size changes below iOS 26. |
| O11 | Trait work lost in the move | The old body reads `traitCollection`. | Move that work to `registerForTraitChanges` on the view that owns the value. | The new callback never fires for Dark Mode, Dynamic Type or contrast changes. |
| O12 | New callback works on every call | No compare against a stored value in `didUpdateEffectiveGeometry`. | Store the last value the work depends on. Size work: `windowScene.effectiveGeometry.coordinateSpace.bounds.size`. Work only on change. Costly size work also needs `!geometry.isInteractivelyResizing`. | Also fires for orientation and lock changes with no size change. Skipping during a drag loses nothing; it fires again when the drag ends. |
| O13 | Plain layout held back during a resize | `isInteractivelyResizing` wraps constraints, `layoutSubviews` or normal layout. | Remove the gate there. Keep it on costly work only. | Costly means rebuilding assets, rasterizing tiles, or network fetches. |
| O14 | Callback reads its parameter | `previousEffectiveGeometry` used as the current value. | Read `windowScene.effectiveGeometry`. | The parameter is the old geometry. |
| O15 | `windowScene.coordinateSpace` in the rewritten body | That read inside the method being moved. | Change it to `windowScene.effectiveGeometry.coordinateSpace` in the same edit. | The same read elsewhere is deprecated too. Leave it for a separate change. |

**Unsure**
- Whether an upright-only lock holds on the inner display (app) (3p). Code so it is right either way: keep the lock and convert the screen's layout checks so it fits any shape (O8). Simulator check: each locked screen on the inner display; note whether it turns, and that nothing clips or overlaps in either shape.
- Whether iOS 26 calls both the old scene callback and `windowScene(_:didUpdateEffectiveGeometry:)` when a delegate has both (inferred). Code so it is right either way: send both bodies through the O12 stored-value compare. Simulator check: log both methods during one resize on iOS 26; the work runs once per size change.

## Screens that force upright

**Cause:** Signal and Telegram saw the inner display turn the whole screen despite an upright-only lock, as on iPad, and refuse a rotation asked for in code (app), while the app's rotation code still assumes the lock holds (app) (3p); Apple's pages do not state it.

**Fix**
1. Lay the screen out for any shape. The real fix.
2. Ask "is my upright lock ignored here?" in one place. Signal's own helper `ignoresSupportedInterfaceOrientations`: true on iPad, and true when the screen the window is on is regular in both directions, `window.windowScene?.screen.traitCollection` (app).
3. Ask the screen's traits, not the view's: a view can be compact in Split View while the display still turns freely (inferred).
4. When true: skip forced-upright code and hand spinning; set a hand-turned camera preview back to `.identity` (app).
5. When true: the camera preview follows `windowScene.interfaceOrientation` (app).
6. Ask again after `viewWillTransition(to:with:)` ends; the answer changes on open and close.
7. Never wait for a rotation asked for in code. Lay out for the current shape.
8. A screen that truly needs a lock: override `prefersInterfaceOrientationLocked`; call `setNeedsUpdateOfPrefersInterfaceOrientationLocked()` when the answer changes; iOS 26 (Apple, TN3192). The system may refuse: read `windowScene.effectiveGeometry.isInterfaceOrientationLocked` in `windowScene(_:didUpdateEffectiveGeometry:)`.

**Agent decides**
- Any-shape layout or a real lock → read what the screen does → Fix 8 when turning breaks its function (driving game, camera during capture); Fix 1 otherwise.
- Whether to wait for the simulator → read which fix the hit needs → Fix 1 at once, it is right whether or not the lock holds, and keep the lock; Fix 4 and 5 only behind the one helper, so a display where the lock holds keeps the old path.
- The helper's test → read whether the simulator check has confirmed the turn for this app → Signal's trait test (Fix 2) when confirmed; not yet confirmed: test the outcome, the lock is ignored when `windowScene.interfaceOrientation` is outside the mask the screen declares, asked again per Fix 6 (inferred), `sure: low`: check each locked screen on the inner display in all four orientations.
- Where the check goes → read every grep hit and its callers → gate each forced-upright and hand-spin site on the one helper; no second test.

**Unsure**
- Whether the inner display turns a screen locked upright: two apps saw it turn (app) (3p); Apple says the system still decides a scene's orientations "by comparing the orientations your app declares" with those the device supports (Apple, TN3192), and a game may lock to portrait or landscape (Apple, HIG). Code so it is right either way: lay the screen out for any shape and keep the lock; put hand spinning and hand-turned previews behind the one helper. Simulator check: each locked screen on the inner display in all four orientations; does the interface turn, and is anything turned twice?

**Watch out**
- `ignoresSupportedInterfaceOrientations` is Signal's own name, not an Apple API (SDK).
- "The inner display ignores the lock" is what two apps saw, not what Apple says (app) (3p). Verify in simulator for each locked screen before removing forced-upright or hand-spin code; Fix 1 needs no wait.

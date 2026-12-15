# Fixing: camera, hardware, hinge

## Contents

- Camera
- Face ID, depth and missing sensors
- The hinge
- Hinge callbacks
- Closing the phone should pause, not just save

## Camera

**Cause:** Duo has two front cameras and two screens that can face opposite ways, so "front" no longer means "facing the user".

**Fix**
1. Build against the iOS 27.1 SDK.
2. Choose a camera plan (Agent decides): virtual front camera (automatic, capped) or individual cameras (full power, app switches them).
3. Individual cameras: one `AVCaptureDeviceDirectionCoordinator(view:deviceTypes:changeHandler:)` per view. List every built-in camera the app uses, rear too; front: `.builtInOuterUltraWideCamera`, `.builtInInnerUltraWideCamera` (Apple).
4. Handler: read the `AVCaptureDeviceDirectionMap`. Current camera still faces forward: keep it. Otherwise pick a forward-facing descriptor, reconfigure the `AVCaptureSession`, redo mirroring, update the UI (Apple).
5. Send an `AVCaptureDeviceDescriptor` to the camera actor; build the `AVCaptureDevice` there.
6. Set `videoGravity`. Front capture: pick a ratio with `setDynamicAspectRatio(_:completionHandler:)`; `dynamicAspectRatio` is read-only (Apple).
7. Adopt `AVCaptureDevice.RotationCoordinator`; make a new one per camera, once the preview layer is in a window.
8. Then turn off sensor-orientation compensation where the project already names the setting; never invent an API name (no known API name; Apple's camera article does not mention it) (3p).
9. Test open, close and flip on a real device.

**Agent decides**
- Front camera plan → read capture config (preset, format choice, frame rate, depth use) → plain selfie or video call that needs none of 4K, over 60 fps, depth: keep the virtual front camera; needs any of them: individual cameras plus direction coordinator, the fold handled as a camera switch; no capture config found: keep the virtual front camera.
- Direction coordinator beside the virtual front camera → read whether the app also captures from a rear camera, or sets mirroring or "selfie" from `position` → add the coordinator when it does, a rear camera can face the user; skip when capture is the virtual front camera only, the system moves that one (Apple).
- Resolution or frame rate → grep capture code for a preset or a literal size or rate → choose from `AVCaptureDevice.formats` at run time (`canSetSessionPreset(_:)` for a preset) and fall back to the best offered; never a hard-coded limit.
- `position`, `.front`, `.back` use → read what the value decides → defect when it decides "selfie", mirroring or which camera faces the user; skip when it only names capture hardware (inferred).
- `.first` or `[0]` on `forwardFacingDeviceDescriptors` → read whether the stream needs one `deviceType` → filter by `deviceType` when it does; leave `.first` when any forward camera suits.
- Empty space beside the rear preview on the inner display → read `videoGravity`, whether controls are laid out in that space, then the Figma frame → skip when controls fill it or the preview already fills the screen; follow the frame when one exists; no frame: reuse the screen's own iPad or landscape arrangement when the project has one; none: keep `videoGravity` as is and Ask.
- Missing camera capture accessory → read Figma for an outer-display frame during capture → add the accessory when a frame exists; no frame: add nothing, note it as optional polish and Ask.
- Accessory registration code → read the SDK interface of `UISceneAccessory` and `UISceneAccessoryRegistration` (SDK) and Apple's article "Registering a camera capture accessory on iPhone Duo" (Apple) → use only symbols found there, since only `CameraCaptureAccessory` and `UISceneAccessory.cameraCapture` are named here (see "Multiple windows (scenes)" in `duo-fix.windows-split-view`); a symbol not found: no edit, say so in the report.
- Sensor-orientation compensation → read whether the rotation coordinator is adopted, then grep the project for a setting it already names → leave alone when the coordinator is not adopted; turn it off where the project names it; no name in the project: no edit, never invent an API, list it under the device check.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Front lookup returns the capped virtual camera | `AVCaptureDevice.DiscoverySession` with `.front`, plus a need for 4K, over 60 fps, or depth. | Use `.builtInOuterUltraWideCamera` and `.builtInInnerUltraWideCamera`, iOS 27.1 (Apple). Switch cameras yourself. | `.builtInWideAngleCamera` or `.builtInUltraWideCamera` with `.front` returns the virtual front camera: `isVirtualDevice` is `true`, `activePrimaryConstituent` is the camera streaming (Apple). Inner stays 1080p at 60 fps; only outer does 4K at 120 fps (3p). Read real limits from `AVCaptureDevice.formats` on a device. |
| A "front" camera points away from the user | `position`, `.front` or `.back` used to decide "selfie". | Ask `AVCaptureDeviceDirectionCoordinator` (AVKit) which cameras face the user now. | Three cases: outer camera while on the inner screen; closing mid-stream; open and flipped, so a rear camera is the selfie camera. |
| Wrong camera after open, close or flip | Individual cameras in use, no `AVCaptureDeviceDirectionCoordinator`. | Build `AVCaptureDeviceDirectionCoordinator(view:deviceTypes:changeHandler:)`. Handler: reconfigure `AVCaptureSession`, redo mirroring, update UI. | Handler fires soon after creation with the starting directions; until then `deviceDirections` is an empty map, so do not read it first (Apple). Direction and rotation are separate coordinators. |
| Coordinator built with the wrong camera list | The `deviceTypes` passed to `AVCaptureDeviceDirectionCoordinator(view:deviceTypes:changeHandler:)`. | List every built-in camera the app captures from, rear too. Front: `.builtInOuterUltraWideCamera`, `.builtInInnerUltraWideCamera`. Keep a strong reference while its view is on screen (Apple). | Never reports the virtual front camera, "because the system moves it for you". External, Continuity Camera and Desk View cameras in the list have no effect (Apple). |
| Handler switches camera on every call, or fails when none faces forward | What the direction handler does with `forwardFacingDeviceDescriptors`. | Current camera in the forward list: do nothing. Not in it: pick a new one from the list. Empty list: do nothing. On the camera actor: `AVCaptureDevice(uniqueID:)`, return early on `nil`. Swap one video input; no multi-camera session. Cover the preview until the new camera sends frames (Apple). | On a one-display iPhone the handler fires once and never again; the same code is right there (Apple). |
| One direction coordinator shared by both displays | One coordinator, two views, both screens in use. | One coordinator per view. | The same rear camera reads forward for the outer view and backward for the inner view. Correct. |
| Handler calls AVFoundation, or passes a device across actors | `AVCaptureSession` or `AVCaptureDevice` calls inside the direction handler. | Read the `AVCaptureDeviceDirectionMap`. Send an `AVCaptureDeviceDescriptor` to the camera actor. Build the `AVCaptureDevice` there. | Coordinator is main-actor only. Descriptor carries `uniqueID`, `localizedName`, `deviceType`, `mediaTypes`, `position`. |
| Direction types looked for in AVFoundation | File uses the three direction types but imports only AVFoundation. | Import AVKit. | Coordinator, map and descriptor all live in AVKit. |
| Handler assumes one camera faces forward | `forwardFacingDeviceDescriptors` then `.first` or `[0]`, with no check of which camera it is. | When the app needs one kind of camera, take the first forward-facing descriptor whose `deviceType` matches the stream. | The map gives arrays: several cameras may face forward, or none. Apple's sample takes `.first` after checking the current camera no longer faces forward (Apple); `.first` alone is not a bug. |
| Selfie not mirrored when a rear camera faces the user | Mirroring tied to `position` or `.front`. `isVideoMirrored` set with no direction check. | On the preview's `AVCaptureConnection`: check `isVideoMirroringSupported`, set `automaticallyAdjustsVideoMirroring = false`, then set `isVideoMirrored`. Mirror a rear camera that faces forward; do not mirror a front camera that faces backward. Redo on every new direction map and after each new input (Apple). | A `.front` camera that faces away is not a selfie camera. Setting `isVideoMirrored` while automatic mirroring is on raises an exception. A new input makes a new connection, which loses the setting (Apple). |
| Rear preview leaves empty space on the inner display | `videoGravity` on `AVCaptureVideoPreviewLayer`. View the preview on the inner screen. | Follow the inner-display frame: offset the preview with controls grouped beside it, or fill the screen; set `videoGravity` to match. No frame: reuse the screen's own iPad or landscape arrangement; none: keep `videoGravity` as is and Ask (Agent decides). | Skip if the space holds controls on purpose. |
| Front ultra-wide preview does not fill the inner display | No `setDynamicAspectRatio(` in front capture code. | Check `activeFormat.supportedDynamicAspectRatios` is not empty. Call `setDynamicAspectRatio(_:completionHandler:)` on the `AVCaptureDevice` with a landscape ratio. Read the result from `dynamicAspectRatio` (Apple). | `dynamicAspectRatio` is read-only, and `nil` when the format lists no ratios. iOS 26 API (Apple). Both front sensors are square (3p). |
| Preview or media rotated wrong after moving displays | No `AVCaptureDevice.RotationCoordinator` (`AVCaptureDeviceRotationCoordinator` in Objective-C). | Adopt it. It updates when the app moves between displays. | Most camera apps need both coordinators. |
| Sensor-orientation compensation left on | Rotation coordinator adopted, compensation setting untouched (no known API name). | After adopting the coordinator, turn the compensation off where the project already names the setting. No name in the project: no edit; list it under the device check (Agent decides). | On for all Duo front cameras; the cost is only "redundant work" (3p). Apple's camera article does not mention it. |
| Rotation coordinator kept after a camera switch | Coordinator made once and never remade when the camera changes. | New one per camera, in the same step as the session change. Invalidate old observations first. | An old camera's angle can land after the new one's. |
| Rotation coordinator made before the preview layer is in a window | Coordinator made with a `nil` layer, or before the view is on screen. | Create it again from `didMoveToWindow()` on the view that hosts the preview layer. | A `nil`-layer coordinator never reports a preview angle, even later. |
| Preview stays sideways until the next rotation | The two `videoRotationAngleForHorizonLevel…` values are observed but never read first. | Read both, then observe. Preview angle on the preview connection. Capture angle on each output's video connection. | Key-value observing reports only later changes. The two angles can differ. |
| New capture output records at the default angle | An output is added and no capture angle is set after. | Reapply `videoRotationAngleForHorizonLevelCapture` each time an output is added. | A new output starts at the default angle. |
| Subject sees a blank outer display | No `CameraCaptureAccessory` and no `UISceneAccessory.cameraCapture`. | With an outer-display frame for capture, add a camera capture accessory (Agent decides). SwiftUI: `CameraCaptureAccessory`. UIKit: `UISceneAccessory.cameraCapture`. | Optional. One direction coordinator per view. |
| Camera fold behaviour tested only in the simulator | The test plan has no real Duo. | Test open, close and flip mid-session on a device. | The simulator has no camera. |

**Unsure**
- Sensor-orientation compensation: said to be on for all Duo front cameras, with no API name anywhere (3p); Apple's camera article is silent. Code so it is right either way: adopt the rotation coordinator and apply its two angles, which is correct with compensation on or off (left on, the cost is only "redundant work"); change the setting only where the project already names it. Simulator check: none, the simulator has no camera; on a device, preview and recorded media stay upright through open, close and flip.
- Front camera limits: inner 1080p at 60 fps, outer 4K at 120 fps, square front sensors, shared limits 1080p / 60 fps / no depth: all (3p); Apple's pages give no numbers. Code so it is right either way: never hard-code a resolution or frame rate; choose from `AVCaptureDevice.formats` at run time and fall back to the best format offered. Simulator check: none, the simulator has no camera; on a device, log `formats` for the virtual, inner and outer cameras.

## Face ID, depth and missing sensors

**Cause:** Spec sheets say Duo unlocks with Touch ID in the side button, has no Face ID and lists no LiDAR, and the virtual front camera gives no depth (3p); Apple's developer pages state none of this.

**Fix**
1. Branch on `LAContext.biometryType` wherever text says "Face ID" or shows a face icon.
2. Guard RoomPlan and scene depth features with their own support checks; on `false` take the fallback.
3. Front-camera depth: guard on depth support; use the individual cameras, not the virtual one.

**Agent decides**
- `Face ID` text or face glyph → grep `Face ID` and `faceid` in source, string tables and symbol names, then read whether the string or icon is chosen from `biometryType` → skip when it is; when the wording or glyph is fixed, choose both from `LAContext.biometryType` (`.faceID`, `.touchID`, `.none`, plus `@unknown default`), read after `canEvaluatePolicy(_:error:)` (Apple); leave `NSFaceIDUsageDescription` in place.
- `LAContext` use → read whether `biometryType` is read anywhere on the path to user-visible copy → defect when copy or icon assumes Face ID.
- `RoomPlan`, scene depth or other LiDAR feature → read for its own support check (`RoomCaptureSession.isSupported`, `ARWorldTrackingConfiguration.supportsFrameSemantics(.sceneDepth)`, `supportsSceneReconstruction(.mesh)`) and a fallback path → skip when both exist; add the check and route `false` to the feature's existing fallback when only the check is missing; reuse another feature's no-LiDAR pattern when this one has no fallback; none anywhere in the project: Ask.
- Front-camera depth → read which camera the depth comes from and what guards it → guard on `AVCapturePhotoOutput.isDepthDataDeliverySupported` or a non-empty `activeFormat.supportedDepthDataFormats`; when the virtual front camera fails the guard, try the individual cameras with the same guard (see Camera); none passes: the feature's existing no-depth path.
- Device model as a gate → grep model ids and device helpers near biometric, RoomPlan or depth code → replace each with the capability check above; never gate a sensor feature on device model.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Face ID wording or face glyph on a Touch ID device | `Face ID` text, face icons, `LAContext` used without `biometryType`. | Branch on `LAContext.biometryType`. | Touch ID present, in the side button; only Face ID missing (3p). Apple's developer pages do not say. The branch is right either way. |
| RoomPlan or scene-depth feature has no fallback | `RoomPlan`, scene depth use. | Guard with the feature's own support check; on `false` take the fallback the code already has (Agent decides). Never gate on device model. | LiDAR is only "not listed in the specs" (3p). The virtual front camera also has no depth (3p). |

**Unsure**
- No Face ID (Touch ID in the side button), no LiDAR, no depth on the virtual front camera: all (3p), none from Apple. Code so it is right either way: choose wording and glyph from `biometryType`, guard each depth feature with its own support check, never gate on device model. Simulator check: on the iPhone Duo simulator log `biometryType` and each support check, then walk the sign-in and scan screens; real sensors stay with the device ask above.

## The hinge

**Cause:** The hinge has its own API whose SwiftUI and UIKit forms differ in shape, types and units; the angle is a live sensor, not a layout input, and most devices have no hinge at all.

**Fix**
1. SwiftUI: the `onHingeChange` modifier. It takes `isEnabled: Bool = true` and a closure with parameters `(DeviceHingeContext, DeviceHingeContext)` (previous, current) that returns `Void`. The context's `hinge` is a `DeviceHinge?` with `angle: Angle` and `status: DeviceHinge.Status`. SwiftUI calls it once with the starting state. When `isEnabled` turns `false`, it calls it once more with a `nil` hinge, so reset the effect there (Apple).
2. UIKit: make a `UIHingeInteraction(updateHandler:)` and add it to a view, iOS 27.1 (SDK). The handler has parameters `(UIHingeInteraction, UIHingeInteraction.Update)` and returns `Void`. `Update.hinge` is a `UIHinge?` with `angle: CGFloat` and `status: UIHinge.Status`.
3. Status values: `.closed`, `.partiallyOpen`, `.fullyOpen`. UIKit adds `.unknown`. `.fullyOpen` means open as far as the device allows (SDK).
4. Check for `nil`. Check the status. Then map the angle to the value.
5. Add an `else` that resets what the angle was driving.
6. Use the hinge for effects. Use arrangements and reserved regions for layout.

**Agent decides**
- Existing hinge handler → read what it drives → frames, constraints, stack axes or column counts: remove, use arrangements and reserved regions; an effect that follows the angle all the time (like a pitch bend): keep, add the `nil` guard and the reset; only needs closed, partly open or open: read `status`, drop the angle thresholds (SDK); a one-shot trigger (fires once at an angle or a status): keep it only when another control on the screen does the same thing, fired from a `status` change behind a `nil` guard; no other control does it: Ask a person.
- Angle unit in shared code → read which framework feeds it → UIKit `CGFloat`: radians; SwiftUI `Angle`: read the unit wanted from the `Angle`.
- `switch` over a status → read the type → `DeviceHinge.Status` (a struct): add `default`; `UIHinge.Status`: handle `.unknown`.
- Handler that captures `self` → read the capture list → strong: make it weak.
- New hinge effects → add none in a fix.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Hinge effect wired to the wrong signal | `onHingeChange` and `UIHingeInteraction`. Effects driven by size or orientation changes instead. | Do Fix steps 1 to 3. Both APIs give a coarse status and a live angle. | All hinge types are iOS 27.1. Signatures and status values are in Fix steps 1 to 3. |
| UIKit hinge handler written like the SwiftUI one | The parameters of each `UIHingeInteraction` handler. | Parameters `(UIHingeInteraction, UIHingeInteraction.Update)`, return `Void`. Use the `isEnabled` flag to switch updates. | It runs once with the initial hinge state, then on each update (SDK). It also fires when the view moves between hierarchies. |
| Hinge angle read in the wrong unit | `UIHinge` `angle` used as degrees. Shared code fed by both frameworks. | UIKit: treat `angle` as radians. SwiftUI: read the unit you want from the `Angle`. | ⚠ UIKit's angle is a `CGFloat` in radians (SDK). |
| Hinge status switch is not exhaustive | A `switch` over a hinge `status`. | SwiftUI: add `default`. UIKit: handle `.unknown`. | ⚠ `DeviceHinge.Status` is a struct. `UIHinge.Status` is an `Int`-backed enum: `.unknown`, `.closed`, `.partiallyOpen`, `.fullyOpen` (SDK). |
| Hinge status worked out from angle thresholds | The angle compared with fixed numbers to pick closed, partial or open. | Read `status`. Prefer it when status is all you need. | Prefer `status` over the angle when that is all you need (SDK). The system uses angle and orientation. The range is not documented; flat may not be 180°. |
| Code assumes an update rate or precision | Code that depends on how often updates come, or how fine they are. | Assume neither. | No known symptom. Both are system policy and can change with system state (SDK). |
| Hinge code runs on a device with no hinge | A force-unwrapped `hinge`. No `nil` path. | Check for `nil` first. Skip the hinge work when it is `nil`. | UIKit's `Update.hinge` is also `nil` when the interaction leaves a hierarchy that provides hinge updates (SDK). |
| Hinge effect sticks at a stale value | Handlers that act only when partly open, with no `else`. | Add an `else` that resets what the angle drove. | Reset when the device leaves the range you care about. |
| UIKit hinge handler keeps its owner alive | A `UIHingeInteraction` handler that captures `self` strongly. | Avoid the retain cycle, for example with a weak capture. | The handler is stored and escapes (SDK). |
| Layout driven by the hinge angle | Frames, constraints, stack axes or column counts set inside a hinge handler. | Remove it. Use arrangements and reserved regions for layout. | It thrashes mid-fold and breaks on devices with no hinge. |
| Hinge effect that does not suit a constant input | Each hinge use: does it respond to the angle all the time? | Keep effects that respond all the time, like a pitch bend. Layout is removed outright. A one-shot trigger stays only when another control does the same thing; with none, a shipped feature goes to Ask a person first. | A kept effect still guards for `nil` and resets state. |

**Unsure**
- The range of the hinge angle, and whether flat reads as 180° (3p); the header gives no range (SDK). Code so it is right either way: take closed, partly open and fully open from `status`; for a continuous effect clamp the mapped value to 0...1 and set the two end values from `status`, so a range other than 0 to 180° still reaches both ends. Simulator check: fold slowly from closed to flat and log `angle` beside `status`; the effect reaches both ends and resets.

## Hinge callbacks

**Cause:** The hinge API is new in iOS 27.1, has different shapes in SwiftUI and UIKit, and Apple documents neither the angle range nor the update rate.

**Fix**
1. SwiftUI: `onHingeChange(isEnabled:_:)`; the closure gets old and new `DeviceHingeContext`.
2. UIKit: `UIHingeInteraction(updateHandler:)`; store your own previous value.
3. Guard a `nil` hinge; show the end state.
4. Use `status` for closed, partial or open; no angle cut-offs.
5. Treat `.fullyOpen` as the top of the range; animate towards the latest value.
6. Use the hinge for effects only, never for layout.
7. Reset when leaving `.partiallyOpen`. Honour Reduce Motion. Pass `isEnabled: false` when off screen.

**Agent decides**
- Hinge handler body → read what it mutates → layout defect when it changes frames, columns or which views exist; skip when it drives only an effect or interaction.
- Angle compared to a number → read what the result decides → use `status` when it decides closed, partial or open; when it scales an effect, normalise against `.fullyOpen`: clamp progress to 0…1, force 1 on `.fullyOpen` and 0 on `.closed`.
- Angle units → read which API produced the value → `UIHinge.angle` is radians (`CGFloat`), SwiftUI gives `Angle` (`.radians`, `.degrees`); defect when a UIKit angle is compared to 90 or 180.
- `switch` on status → read the type → `UIHinge.Status` (four cases): add `case .unknown:` and keep the last value; `DeviceHinge.Status` (struct, three values): add `default`, no `.unknown`.
- `nil` hinge → read the handler for a `nil` branch → add one that resets the effect and shows the end state; same code for both meanings: SwiftUI, no hinge on the device; UIKit, the interaction left a hierarchy that provides hinge updates (SDK).
- `180`, `.pi`, `Double.pi` → read the context → defect only when it is the hard top of a hinge angle; skip other geometry (inferred).
- No `.closed` handling → read what the screen holds and which pause and save functions the app already has → game, player or recorder: wire `.closed` to the existing pause path ("pause on close"; see "Closing the phone should pause, not just save"); unsaved edits and an existing save function: call it on `.closed` ("close to save"), optional polish; otherwise skip (inferred).
- Missing `isEnabled:` → read whether the effect's view can be off screen while the handler stays attached → pass `isEnabled: false` then; skip when the view is always visible while mounted (inferred).
- Status versus angle → read what the value drives → `status` for closed, partly open or fully open: "prefer `status` over the angle" (SDK); `angle` only for a continuous effect, normalised, with no fixed thresholds; the claim that status lags mid-fold is (3p) and does not license angle cut-offs.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| SwiftUI hinge callback has the wrong shape | `onHingeChange`; a `switch` on status with no `default`. | Closure takes two `DeviceHingeContext` values, old then new. `hinge` is `DeviceHinge?`. `angle` is `Angle`. Add `default`. | `DeviceHinge.Status` is a struct, not an enum (Apple). Apple's reference lists the API as iOS 27.1. |
| UIKit hinge angle read as degrees | `UIHinge` or `update.hinge?.angle` compared to 90 or 180. | Treat `UIHinge.angle` as radians. It is a `CGFloat`. | SwiftUI gives an `Angle`. Use `.radians` or `.degrees`. |
| UIKit status `.unknown` not handled | A `switch` on `UIHinge.Status` with no `.unknown`. | Add `case .unknown:` and keep the last value. | UIKit has four cases. SwiftUI has three. |
| UIKit handler treated as an (old, new) pair | `UIHingeInteraction(updateHandler:` code that works out a change with no stored value. | Handler takes `UIHingeInteraction` and `UIHingeInteraction.Update`. Store your own previous value. | Also fires when the interaction moves between view trees; `hinge` is `nil` then. |
| `nil` hinge not handled | `.hinge!`; handlers with no `nil` branch. | Guard `nil`. Show the end state. | Most devices have no hinge. Test on a non-foldable simulator. |
| Status re-derived from angle cut-offs | Angle compared to fixed numbers to decide closed or open. | Use `status`. | The system sets status from angle and orientation. Status is said to lag mid-fold (3p). |
| Each callback treated as an animation frame | Handler sets the final visual value with no smoothing. | Animate or interpolate towards the latest value. | Update rate is system policy. It can change. |
| Flat assumed to be exactly 180° | `180`, `.pi` or `Double.pi` used as a hard top value. | Treat `.fullyOpen` as the top. Normalise against it: clamp to 0…1, force 1 on `.fullyOpen`. `HingeProgress` sample: `docs/iphone-duo-cards/D-duo-camera-panes-frameworks.md`. | The angle range is not documented. `HingeProgress` is a sample, not an Apple type. |
| Layout driven by the hinge | Hinge handlers that change frames, columns or which views exist. | Lay out from size class, safe area and reserved regions. | Fine when the handler drives only an effect. |
| Reveal overlay blocks input or never leaves | An overlay driven by hinge progress. Check taps and `.fullyOpen`. | Keep it under a second. Never block input. Remove it on `.fullyOpen`. | Four good effects: handle, close to save, parallax, continuous controls. |
| Closing the device does not save | No handling of `.closed`. | On `.closed`, call the app's existing save path. Show a short note on the outer display. | Optional effect. Closing is not a dismissal. Game, player or recorder: closing should also pause. Delta shows a cover screen and pauses after one second (app). See "Closing the phone should pause, not just save". |
| Parallax strong enough to cause motion sickness | CoreMotion tilt mixed with hinge progress. | Clamp the amplitude. Three or four layers are enough. | Also honour Reduce Motion. |
| Effect stuck at a stale angle | An `if` on `.partiallyOpen` with no `else`. | Reset in the `else` branch. | None. |
| Effect ignores Reduce Motion | Hinge animation with no read of `UIAccessibility.isReduceMotionEnabled` (UIKit) or `@Environment(\.accessibilityReduceMotion)` (SwiftUI) (Apple). | Swap the reveal for a crossfade. | None. |
| Updates keep running for an off-screen effect | `onHingeChange(` without `isEnabled:`; an early return in the closure. | Pass `isEnabled: false`. UIKit: set `isEnabled` on `UIHingeInteraction`. | Do not just ignore updates inside the closure. When `isEnabled` turns `false`, SwiftUI calls the action once more with a `nil` hinge; reset the effect in the `nil` branch. SwiftUI also calls the action once at the start with the current state (Apple). |

**Unsure**
- Angle range and update rate: no documented angle range, no "closed below N°" cut-off, no fixed update rate; status comes from "the current angle and device orientation" and updates arrive "at a pace the system sets" (Apple); "don't depend on a particular update frequency or precision" (SDK). Code so it is right either way: no angle threshold, both ends pinned by `status`, every effect animated towards the latest value, no per-callback frame assumption. Simulator check: drag the hinge slider slowly, then fast, in Device Hub; the effect reaches both end states and never sticks part-way.
- Whether `status` lags mid-fold: use `status`, never angle cut-offs, per one account; `UIHinge.status` lags, so trust the angle, per another (3p). Code so it is right either way: take the three states from `status` and animate each state change, so a late change still looks right; never rebuild state from the angle. Simulator check: fold slowly and note when `status` flips against the slider.

## Closing the phone should pause, not just save

**Cause:** Closing the phone does not close the app; it moves to the outer display and carries on.

**Fix**
1. Add a `UIHingeInteraction(updateHandler:)` to the main view; read `update.hinge?.status`. iOS 27.1 (SDK).
2. On `.closed`: show a simple screen on the outer display, then pause after a short delay. On open: undo both. Delta shows a "cover" skin, sends the Nintendo DS "lid closed" input, and pauses after one second (app).
3. Give the user a setting to turn it off. Delta added "Show Lid When Closed" (report only).
4. Handle `.unknown` and a `nil` hinge. `hinge` is `nil` when the interaction leaves a view tree that gives hinge updates (SDK).

**Agent decides**
- Whether this applies → read the app for a game loop, player, recorder or timer, and for an existing pause path → propose Fix 1 to 4 reusing that path; Skip when the app has none of these.
- What closing does to each activity → read what the app does to it on `sceneWillResignActive`, `sceneDidEnterBackground` and an audio interruption → pause on close when it pauses there (game loop, on-screen timer); keep it running when the app keeps it alive in the background on purpose (audio, a call, a recording with a `UIBackgroundModes` entry); no handler either way: Ask.
- The outer-display screen on close → read for a frame, then for a paused state the app already draws (pause menu, paused overlay) → the frame when one exists; the existing paused state when there is one; neither: Ask.
- The delay in Fix 2 → grep for a pause grace or debounce constant the app already has → reuse it; none: one named constant, cancelled when the phone opens again; Delta's one second is its own choice (app).
- The setting in Fix 3 → read whether the app has a settings screen with behaviour toggles → add the toggle there, on by default; no settings screen: no toggle, say so in the report.
- Hinge handler or scene lifecycle → read what the close must do → hinge handler only for an activity that should pause on close; saving state stays on the scene lifecycle the app already has. Delta is the only app of the six that ships hinge code. Firefox looked at it and chose not to use it (app). Nextcloud's hinge change was closed without merging (app).

**Watch out**
- The handler is called once with the starting state, then on each change (SDK). Do not treat the first call as "the user just closed it".
- The handler is kept by the interaction. Capture `self` weakly (SDK).

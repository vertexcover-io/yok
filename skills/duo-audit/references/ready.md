# Ready mode

Make the whole app build, launch and upload with the iOS 27.1 SDK. No screen's layout is audited here.

## Contents

- Steps
- `project-setup` (fix reference `duo-fix.project-setup`)
- `scene-lifecycle` (fix reference `duo-fix.scene-lifecycle`)
- App Store listing

## Steps

1. **Scope.** `mode` is `ready` and `units` is empty: the only screen name is `app`.
2. **Scan**, as `SKILL.md` says. It searches the whole app for the two categories below.
3. **Take what the ready check found.** Each line of `missing` is an issue. So is each compile error the build gave, one issue per cause, under `project-setup`.
4. **Work through both categories below**, and answer each hit. Read `Info.plist`, the project file and every `.xcconfig` together.
5. **Write `sdkChanges`:** one line per thing that changes for this app once it is built with the iOS 27.1 SDK, the App Store listing included. Always say that bars move to the side on the Duo, so screens not ported yet may look wrong there, and the app should not ship before its main screens are ported.

An app that is ready already gives no issues. Write the report, tell the person, and finish with no approval.

Each section holds **Breaks** (what the user sees), **Detect** (`read:` by eye in the code, `sim:` shows only in the simulator, `device:` only on a real iPhone Duo), **Skip** (looks like the problem and is fine: the reason to dismiss a hit) and **Ask a person** (the question and its choices). How to fix it, and which fix to choose, is in the category's fix reference.

## `project-setup`

### Xcode and SDK version

Level: blocker

**Breaks:** the app does not fill the Duo's screens, bars stay in phone positions, no Duo API exists.

**Detect**
- read: every CI workflow file for the Xcode version or image.
- No `Info.plist` key is needed for the Duo; none of six apps added one (app).

**Skip**
- The deployment target. It need not move; new APIs are guarded instead.

**Ask a person**
- Dropping an older Xcode from CI or from teammates' machines: when? Choices: now | keep both with compile-time guards. `[ship risk]`

### New APIs used without a guard

Level: blocker

**Breaks:** build fails on an older Xcode, or crash on an older iOS, or a Duo fix silently changes ordinary iPhones.

**Detect**
- read: what each `#available(iOS 27.1` block does on a phone with no fold.
- read: whether CI or a teammate builds with an older Xcode, Xcode 27.0 by name.

**Skip**
- Old APIs that still work, and the iOS 16 names in the table.

### Project setup checks

Level: blocker (no launch screen), polish (iPad list); `UIRequiresFullScreen` is reported, never an issue

**Breaks:** No launch screen: the App Store upload is rejected with `ITMS-90870`. `UIRequiresFullScreen` set: screens never built to resize now resize on iOS 27. Short iPad orientation list: the app may not resize on iPad.

**Detect**
- read: the target's `Info.plist`, the project file and every `.xcconfig`. The build merges them; a key missing from one proves nothing; on a clash the project file wins. Once per app, before any code search.
- read (pass rules): launch passes with any one of `UILaunchScreen`, `UILaunchScreens`, `UILaunchStoryboardName`, `UILaunchStoryboards` or `INFOPLIST_KEY_UILaunchScreen_Generation`. `UIRequiresFullScreen` alone goes in `sdkChanges`. iPad list passes with all four directions, with no list at all, or when `TARGETED_DEVICE_FAMILY` has no `2`.
- read: `UIRequiresFullScreen` present means the layouts were probably never tested at other sizes.
- read: a `supportedInterfaceOrientations` override in code can also lock a screen; these checks do not look for it. See "Screens that force upright" in `duo-fix.orientation`.
- sim: resize the app on every screen. One view controller can break while the rest is correct.

**Skip**
- Portrait-only iPhone list: do not change it; report that TN3192 asks for all orientations for full resizing (Apple).
- Target with no orientation list at all: passes.
- Existing launch storyboard: one launch key is enough; do not swap it for another kind.
- `UIRequiresFullScreen` together with `UIRequiresFullScreenIgnoredStartingWithVersion`: passes; the team has already chosen.

**Ask a person**
- `UIRequiresFullScreen`: keep the key, with no issue and no question; say in `sdkChanges` that it no longer stops resizing. Deleting it waits until every screen is ported.
- `UIRequiresFullScreenIgnoredStartingWithVersion`: add it, and with what value? The value picks which iOS versions keep the old full-screen behaviour; 27 or lower makes the app fully resizable on iOS 27, so it is not a safe default. Choices: do not add (default) | add with the team's value. [ship risk]
- Short iPad orientation list: add the missing directions? Choices: add all missing | add named ones | leave. [ship risk]

## `scene-lifecycle`

### Scene lifecycle

Level: blocker

**Breaks:** An app built with the iOS 27 SDK crashes at launch; with more than one window, AppDelegate "became active" and "went to background" code misses events.

**Detect**
- read: each line of `didFinishLaunchingWithOptions` (app setup or window setup); each lifecycle body (uses its `UIApplication` parameter, or branches on app state); URL, user activity, shortcut and notification handlers in AppDelegate.
- sim: an iOS 27 SDK build with no scene lifecycle crashes at launch.

**Skip**
- Already migrated: the manifest or `configurationForConnecting` names a `UIWindowSceneDelegate` class that exists, and AppDelegate has no lifecycle handlers left. With any piece missing, such as an empty `UISceneConfigurations`, the migration is half-finished: an issue.
- A file with no AppDelegate lifecycle methods: report "skipped: REASON".
- A storyboard app with no window code: the system makes the window.
- `UIApplicationSupportsMultipleScenes` = `false`: the migration writes that value.
- An unrelated `UIScreen.mainScreen` in the same file: a real problem, fixed under "`UIScreen.main`" in `duo-fix.screen-main`, not here.

**Ask a person**
- Multiple windows or external displays: does the app need them? The migration does not add them. Choices: no, keep `UIApplicationSupportsMultipleScenes` = `false` (default; what the migration writes) | yes, as separate work. [ship risk]

### App Store listing

Level: polish now, blocker from April 2027. Report it in `sdkChanges`; no code fixes it.

| Item | Fact |
|---|---|
| Launch screen | Built with the iOS 27 SDK+ and no launch screen key: upload rejected, `ITMS-90870` (Apple, TN3208). |
| Screenshots | Outer 1398 × 2034 or 2034 × 1398 px; inner 2007 × 2853 or 2853 × 2007 px (Apple). Several orientations and poses. |
| Required | From April 2027 for any app on the iOS 27.1 SDK or later (Apple). |
| App previews | Short videos across orientations are asked for too (Apple). |
| Badge | Uploading Duo screenshots gives the listing a badge (Apple). |
| Featuring | Nomination; in Helpful Details say the app supports all device poses (Apple). |

**Ask a person**
- Nothing at approval. Say in `sdkChanges` that someone has to make the Duo screenshots, and by when.

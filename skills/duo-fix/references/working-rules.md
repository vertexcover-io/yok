# Working rules

Rules for applying any Duo fix, then the fixes for the `tests` category.

## Contents

- Editing
- Choosing where a value comes from
- Finishing an issue
- Shared code: two versions
- UI tests
- Tests to add

## Editing

1. Edit only what the issue needs: lines holding the API the issue names, and what that edit breaks. Keep the code style, with no nearby cleanups and no edits to dead code.
2. Keep the control flow. Keep every branch whose condition is sound and change only the old value inside it; collapsing an `if`/`else` into straight-line code would run both bodies.
3. Remove a condition only when the fix reference names that condition as the bug. Then delete it, keep the body that matches the right behaviour, and name the removed branch in the commit.
4. Keep unrelated guards as they are: `respondsToSelector:`, nil checks, `#available`, `@available`, the twin constructor paths `initWithFrame:` and `awakeFromNib`.
5. Before editing a line, check it holds the API for this issue and not a look-alike.
6. Cover both Swift and Objective-C.
7. For code under `#if` or macros, read which branches the project's targets compile (`GCC_PREPROCESSOR_DEFINITIONS`, `SWIFT_ACTIVE_COMPILATION_CONDITIONS`, `TARGET_OS_` conditions) and fix each of them.
8. Read `Info.plist`, the project file and every `.xcconfig` together: a key missing from one proves nothing, and on a clash the project file wins. Add, change or delete a key only when an approved issue says so.

## Choosing where a value comes from

1. Use the value nearest the code that needs it: a view's own trait collection beats the window's.
2. Replace a live value with another live value. A literal, `UIApplication.shared`, `UIDevice.current` or `UIScreen.main` is never the replacement: add a parameter and update the callers.
3. Put a new value used several times in one scope in a named local variable.
4. Apply a safe one-to-one swap with no comment.
5. When no swap fits, check every row of the Cases table again, then add a parameter for the value and update every caller this run covers.

## Finishing an issue

1. Apply every part of a multi-part fix together: an API swap and its update-on-change hook are one change. When you cannot finish every part, undo it and record the issue as `blocked`.
2. The issue covers `root.file` and every file in `also`. Each one is changed, or the outcome's reason says why not.
3. A deprecated wrapper stays only for callers outside the repo, with a TODO that says why and what replaces it.
4. The old behaviour holds on an ordinary iPhone: with equal side insets and no reserved regions, the new code gives the old layout, except where the approved `choice` says the layout changes there too.

## Shared code: two versions

An issue with `keepsOld` fixes a helper that screens outside this run still use.

1. Add the new helper right beside the old one, named and shaped as `choice` says. It takes what it needs, such as a trait collection or a size, as a parameter.
2. Move this run's screens to it, and no other caller.
3. Leave the old helper's body exactly as it is, and put this comment above it, in the file's own comment style:

   ```swift
   // DUO-OLD: use isWide(in:) instead. Kept for screens not ported to iPhone Duo yet.
   func isPad() -> Bool {
   ```

4. A shared view, cell or base class gets an option whose default is the old behaviour, with the `DUO-OLD` comment on that default.
5. When this run moves the last caller of a `DUO-OLD` helper, delete the old helper and its comment; such an issue has `keepsOld` null. Search the whole repo for callers first, tests and Objective-C included.

## UI tests

### UI tests that break on the Duo simulator

**Cause:** Closed, the back button is in the side bar, not the navigation bar, so tests that look inside the navigation bar cannot find it; tests also cannot open or close the phone.

**Fix**
1. Find buttons by accessibility identifier, not by which bar holds them. Firefox taps `app.buttons["BackButton"]` on the Duo (app).
2. Add a Duo run to CI: destination `platform=iOS Simulator,name=iPhone Duo,OS=27.1` (app).
3. Unit-test the open layout with no simulator: set `traitOverrides.userInterfaceIdiom = .phone`, `traitOverrides.horizontalSizeClass = .regular` and `traitOverrides.verticalSizeClass = .regular` on the view controller, call `updateTraitsIfNeeded()`, then check the layout (app). iOS 17 and later.
4. Test pure placement functions once per pose (see "Tests to add").

**Agent decides**
- The CI Duo run → read the CI config for its Xcode version and simulator list → add the Fix 2 destination when that Xcode has the iPhone Duo simulator; otherwise report it and change nothing.
- A query that indexes a bar's buttons → read whether the target button has an accessibility identifier → query `app.buttons` by that identifier when it has one; add an identifier in app code when it is the app's own button; the system back button: `app.buttons["BackButton"]` (Fix 1).

**Watch out**
- XCUITest cannot fold the phone. CI covers the closed pose only (app).
- The iOS 27.1 Duo simulator lacks some system apps. Firefox's share sheet test found no Reminders app (app).
- In SwiftUI, XCUITest takes a navigation bar's identifier from its title. Keep `.navigationTitle` set even when a custom title is drawn (app).
- Firefox's tests find the Duo by `SIMULATOR_MODEL_IDENTIFIER == "iPhone19,4"`. Fine in test code. Keep it out of app code.

### Fixes that break ordinary iPhones

**Cause:** New layout guides and insets behave differently where there is no side bar, and `#available(iOS 27.1, *)` is not a Duo check: iOS 27.1 shipped for the Duo only and other iPhones went from 27.0 to 27.2, so the new code is skipped on an iPhone with 27.0 and runs on every iPhone from 27.2 (app).

**Fix**
1. Put a real condition beside the version check. Firefox added "phone, and the status area is at the side or the phone is open" (app).
2. Write each fix so it gives the old result when the side insets are equal and there are no reserved regions. Telegram made this a rule: other devices must stay the same (app).
3. After every Duo fix, replay the screen on an ordinary iPhone with iOS 27.2 or newer, and on an iPad. Do not use iOS 27.0 for this.

**Agent decides**
- Each iOS 27.1 availability block → read its body → leave it when it gives the old result with equal side insets and no reserved regions; Fix 1 otherwise, the condition being both size classes regular, unequal left and right safe-area insets, or a reserved region present (inferred); never `verticalBarEdge` alone, `duoExpanded` or a model check.

**Watch out**
- Firefox's new top-bar guide pushed the address bar into the status bar this way; it had been tested on iOS 27.0 (app).
- Firefox's condition uses `verticalBarEdge != .unspecified` and its own `duoExpanded`. Do not copy it: see the warnings on both in "Side bar: buttons that stay out, vanish or leave an empty bar" in `duo-fix.bars` and "`isDuo` creep" in `duo-fix.idiom-size-class`. A size-class or safe-area condition is safer (inferred).

## Tests to add

Layout code is testable without a simulator when it is a plain function of size, insets and fold frames. Prefer that shape when a fix rewrites a layout.

| Idea | App | How |
|---|---|---|
| Layout as a pure function of size and fold boxes | Nextcloud | `updateLayout(divisionFrames:)`; the test feeds fake fold frames. Copy this one: no simulator needed. |
| Placement functions tested once per pose | Telegram | Functions take size and insets, return frames. |
| Open layout with fake traits | Firefox | `traitOverrides.userInterfaceIdiom = .phone`, `.horizontalSizeClass = .regular`, `.verticalSizeClass = .regular`; `updateTraitsIfNeeded()`. iOS 17+. |
| UI tests on a Duo simulator in CI | Firefox | Destination `iPhone Duo, OS=27.1`. |
| Find buttons by identifier, not by bar | Firefox | Closed, Back is in the side bar; `app.navigationBars.buttons` fails. Use `app.buttons["BackButton"]`. |
| Debug overlay | Firefox | Draws safe area, fold box and camera box. Built before any fix. |
| Lint rule | Firefox | Flags every `isDuo`; each allowed use needs `// swiftlint:disable:next no_is_duo`. |

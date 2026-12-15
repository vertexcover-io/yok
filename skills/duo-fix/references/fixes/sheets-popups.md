# Fixing: sheets-popups

## Sheets and popups

**Cause:** System presentations move around the fold on their own and custom ones do not; a sheet's bar depends on the display and on where the sheet is placed.

**Fix**
1. Use system action sheets, alerts, menus, popovers, sheets and context menus.
2. If one must stay custom, query reserved regions and move it by hand.
3. Make each sheet's content work with its toolbar on either axis.
4. Sheet placement. UIKit: `UISheetPresentationController.preferredPlacement` = `.automatic` (default), `.leading`, `.center` or `.trailing`, iOS 27.0 (SDK). SwiftUI: `.presentationPlacement(_:)` with `.automatic` (default), `.center`, `.leading` or `.trailing`, iOS 27.0; only sheets use it (Apple).

**Agent decides**
- Hand-built popup → read what it shows → only a title, a message, buttons or a list of actions: replace with the system alert, action sheet, menu, popover or context menu; content the system one cannot hold: keep it, query reserved regions and move it.
- Sheet placement → read the sheet's inner-display Figma frame → frame shows leading, center or trailing: set that value; no frame: leave `.automatic` and add nothing; an existing explicit value with no frame: leave it.
- Sheet with a toolbar → read whether its content assumes a bar at the top or bottom (fixed bar heights, top-only insets) → assumes one: lay the content out from the safe area on all four edges, so it is right with the bar on either axis; already driven by the safe area: Skip.
- Control-light sheet → read its toolbar item count and any sheet frame → existing opt-out with exactly one close button: keep; no opt-out: add `.disabled` only when a frame shows the sheet that way; several controls: keep the default vertical bar.
- `preferredPlacement` on a sheet that also sets `sourceView` → placement is ignored (SDK) → read the sheet's inner-display Figma frame → frame shows the sheet at that placement: remove `sourceView`; frame shows it tied to its source view, or no frame: delete the `preferredPlacement` line, which changes nothing the user sees today.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Custom popup or menu rests on the fold | Hand-built presentations in place of system ones. | Use the system presentation. If it stays custom, query reserved regions and move it. | Check system containers and presentations before writing region code. |
| Sheet toolbar changes axis by display and placement | Every sheet with a toolbar. Every sheet that sets `UISheetPresentationController.preferredPlacement` (SDK) or `.presentationPlacement(_:)` (Apple). | Make the content work on either axis. Test outer, inner, and placed on each side. | Outer display: vertical by default. Inner display: horizontal for a centered or leading sheet, vertical for a trailing sheet (Apple). Also described as "right" and "left" (3p); Apple says trailing and leading, which swap in a right-to-left language. |
| Sheet placement has no effect | `preferredPlacement` set on a sheet that also has a `sourceView`. | Expect it to be ignored when `sourceView` is non-nil (SDK). Values: `.automatic` (default), `.leading`, `.center`, `.trailing`. | The header and Apple's overview both say leading and trailing (SDK, Apple). Also described as left and right (3p). Check a right-to-left language. iOS 27.0. |

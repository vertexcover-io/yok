# Checking a screen on the Duo simulator

For `qa`, and for a fix that has to be seen. Take the simulator from the project's `environments` entry.

## Contents

- The device
- Pose grid
- Tools and traps

## The device

| | Outer display (closed) | Inner display (open) |
|---|---|---|
| Size | 5.4 inch | 7.6 inch, folds down the centre |
| Points (3p) | 466 × 678 | 669 × 951 upright, 951 × 669 sideways |
| Width class | compact | regular |
| Height class (3p) | regular upright, compact sideways | regular |
| Front camera | corner, always present | under the screen, shown only while in use |

- An iPhone app can now get any mix of size classes: Duo, Split View, iPhone Mirroring (Apple). Treat the rows above as the common case.
- Six poses (Apple): closed, tent, open wide, partially folded, open tall, laptop.
- Biometrics: third-party sheets say Touch ID, no Face ID; Apple's developer pages do not say. Branch on `LAContext.biometryType`.

## Pose grid

Walk every changed screen through it. Where a row says what to check, also check that nothing is cut off, covered, or lost between poses.

| Pose or state | Checks |
|---|---|
| Closed, upright | Narrow layout; side bar on the outer display. |
| Closed, sideways | Short and wide; more toolbar items overflow. |
| Open flat, upright | Wide layout; bars stay top and bottom. |
| Open flat, sideways | Wide layout; bars on the side. |
| Half folded, book | Nothing tappable on the fold. |
| Half folded, on a table | Content on top, controls on the bottom. |
| Tent | App still fills the screen. |
| Split View, left / right | Half width; side bar on the app's outer edge. |
| Second window open | Each window keeps its own state. |
| Video pinned on top (PiP) | App resizes in height (3p). |

**Moves to add to the grid**
- Fold mid-task: while typing, scrolled halfway, with a sheet open, keyboard up, video playing.
- Live Activity arrives: the Dynamic Island grows on the outer display (Apple); insets reportedly do not change (app).
- Right-to-left language: the side bar and the fold stay on the same physical side (Apple).
- Ordinary iPhone on iOS 27.2+ and iPad: replay every fixed screen. iOS 27.0 skips `#available(iOS 27.1, *)` blocks.
- Each extension target: share sheet, widgets.

## Tools and traps

| Tool | Use | Limit |
|---|---|---|
| iPhone Duo simulator (Xcode 27.1+, Device Hub) | Real layout in every pose | No camera |
| `agent-device fold closed \| half-open \| open` | Fold from a script; timed folds with `--keyframes`; Split View with `gesture swipe split-view-left \| split-view-right` | Every ref and coordinate is stale after a fold: re-snapshot. `agent-device fold --help` has the exact form |
| iOS resizable simulator | Odd sizes, fast | No real bars or fold |
| iPhone Mirroring (macOS 27) | Drag to extreme sizes; finds cached-size bugs | No real bars or fold |
| Real Duo | Camera, depth, hinge feel | `[needs device]` |

**Simulator traps**
- A screenshot can capture the outer display while open: name the display.
- The inner display can stay black for seconds after unfolding.
- Open and half folded both light the inner display: read the hinge status to tell them apart.
- XCUITest cannot fold the phone, so CI covers the closed pose only (app).
- A keyboard can end up hidden but still taking space: toggle the software keyboard.

# Fixing: keyboard

## Keyboard

**Cause:** Keyboard height differs per display and direction, so per-device tables guess wrong; keyboard notifications also arrive for an off-screen keyboard, e.g. during a turn (app).

**Fix**
1. Pin to `keyboardLayoutGuide`; delete the keyboard maths (app).
2. Frame read from a notification: convert it in the right coordinate space (see the `UIScreen.main` section).
3. Stored "keyboard is up" flag: set it only when the keyboard's end frame overlaps the view. Convert the frame, intersect with `view.bounds`, require height above zero. Same test in the show, hide and frame-change handlers (app).
4. Guess truly needed before the keyboard shows: key it by the window's screen, not device model. Signal's guesses: 304 outer; 350 upright and 264 sideways inner (app).

**Agent decides**
- Height table or constant → read what consumes it → Fix 1 when it only positions content above the keyboard; Fix 4 when the value is needed before the keyboard shows: one named helper keyed on the window's screen, replaced by the real end frame as soon as one arrives.
- Guess values for Fix 4 → read the project's existing table → keep its values for the devices it lists; for the Duo measure in the simulator, do not copy Signal's 304, 350 and 264 (app).
- Stored flag or height → find every reader in the project → delete it when Fix 1 leaves no reader; Fix 3 otherwise.

**Watch out**
- Firefox's first keyboard fix caused a freeze, the keyboard showing and hiding about eight times a second; it needed a third fix (app). Retest typing right after a fold.

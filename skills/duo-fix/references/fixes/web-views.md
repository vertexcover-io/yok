# Fixing: web-views

## Web views

**Cause:** The page inside a web view knows nothing of the side bar or the fold unless the app tells it.

**Fix**
1. Tell the web view which edges are covered: in `layoutSubviews` set `obscuredContentInsets` to the view's `safeAreaInsets`; set `scrollView.contentInsetAdjustmentBehavior = .always`; call `setNeedsLayout()` from `safeAreaInsetsDidChange()` (app).
2. Make the strip match the page: leave `underPageBackgroundColor` unset (`nil`) so WebKit reports the page's own colour; keep `isOpaque = true`; do not set `scrollView.backgroundColor`. Watch with key-value observing, `webView.observe(\.underPageBackgroundColor, options: [.initial, .new])`, and copy the colour to a plain view placed in the strip (app).
3. Place script-driven popups against the visible content column, not the window (app).
4. Editor: pin the web view's bottom to the top of the fold; once that layout is on, focus the editor from script, then call `becomeFirstResponder()` (app).
5. Page CSS: `env(safe-area-inset-*)` on all four edges.

**Agent decides**
- A web screen returning `.disabled` from `preferredVerticalBarBehavior` → read what the screen is, its comments, history and frame → keep for a full-screen video player, a non-scrolling screen, or a recorded design reason; otherwise return `.automatic` and apply Fix 2 (SDK).
- Fix 1 → read where the insets are set → set `obscuredContentInsets` in every layout pass, never under a condition, so it never has to go back to automatic.
- Fix 2 → run the screen closed after Fix 1, on the oldest and the newest supported iOS → apply when the strip shows the wrong colour on either; skip when WebKit's own filler already matches the page.
- Fix 3 and 5 → read whether the project bundles the page's script or CSS → apply when it does; skip for remote pages.
- A new half-fold editor or viewer layout (Fix 4) → read whether it only adds a branch taken while an active fold crosses the view, or replaces the screen's layout in every pose → ship it switched on when it is the added branch, built on documented APIs behind an availability check; behind the project's existing feature flag, off for a release, only when it replaces the layout wholesale; no flag system in the project: ship it on and keep the old layout as the fallback branch.

**Watch out**
- Do not copy Firefox's web sign-in screen without a design reason: it returns `.disabled` from `preferredVerticalBarBehavior` so it need not colour the strip (app). Apple keeps `.disabled` for screens better with horizontal bars, such as a full-screen video player or a calculator; a sign-in page is not clearly one (SDK).
- Once set, `obscuredContentInsets` must stay set: Firefox notes WebKit has no way back to automatic (app).
- CSS `100vw` can still count the strip's width, so some pages scroll sideways (app).
- iOS 27.3: WebKit began drawing its own filler in the strip; Firefox keeps its own view on top with `bringSubviewToFront` (app).
- A web view sliding sideways in a swipe changes its own side insets. See "Gestures" in `duo-fix.windows-split-view`.
- Nextcloud's fold layouts flipped more than once: media viewer on (app), off for a release (app); editor shipped off (app), then on (app). Treat this kind of layout as new.

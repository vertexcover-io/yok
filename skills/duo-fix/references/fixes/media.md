# Fixing: media, assets

## Contents

- Media that fills the screen
- Assets and sizing
- Pictures picked by device family

## Media that fills the screen

**Cause:** Fill modes crop more on a wider display.

**Fix**
1. Choose fill or fit for each view from its role (rule under Agent decides).
2. Where the view must stay filled edge to edge, keep fill and set a focal point (the part that must stay in view).

**Agent decides**
- Fill-mode media → read what the view shows and its role (asset or model name, the screen, whether text or controls sit over it) → decorative background: keep fill; media the user came to see whole (photo, video, document, product shot) in a view that may letterbox: fit, which equals fill when the two shapes match; a hero, banner or cell that must stay filled edge to edge: keep fill and set a focal point. Record the choice per view.
- Focal point → read crop or focal metadata on the model, or open the bundled asset → metadata present: use it; bundled asset: set the point on its subject; remote or user media with no metadata: keep center (`sure: low`; simulator check: the same media on the outer and the inner display, subject still in view).

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Full-bleed media crops the subject | `.scaleAspectFill` and `.aspectRatio(contentMode: .fill)` on hero images and video. | Decoration: keep fill. Media seen whole: fit. A hero that must stay filled: keep fill and set a focal point (rules under Agent decides). | Media may run closer to the fold than controls: see the `margins` row in "The fold and the cameras (reserved regions)" in `duo-fix.fold-regions`. |

## Assets and sizing

**Cause:** The inner screen is not an exact 3× of its panel (system draws 2853 × 2007 and scales down), and the token tables mix Apple values with community kit choices.

**Fix**
1. Export inner-display assets at 3× of the point size: 2853 × 2007.
2. Export outer-display assets at 1398 × 2034.
3. Size touch targets at 44 × 44 pt; never below 28 × 28 pt.
4. Treat kit values as defaults that may change.

**Agent decides**
- Asset at 2670 × 1878 or 1878 × 2670 → read its name, catalog entry and where it is shown → defect when it is full-screen art for the inner display; re-export at 2853 × 2007 when a vector source or Figma frame exists; no source: Ask.
- Per-pane art → read whether the image fills one pane of a two-pane layout → export at the drawn size, 3× of the pane's point size (half a display: ≈1335 × 1878 panel pixels, 475.5 × 669 pt, drawn as 1426.5 × 2007), never at the panel pixels; a vector asset when a vector original exists.
- Custom control size → read its frame or constraint constants → defect below 28 × 28 pt; polish between 28 and 44 pt (raise to 44 × 44 when the layout has room); skip at 44 × 44 or above.
- Spec or review comment citing a number as a rule → read which number → kit choice (27 pt band, 16/24 pt gaps, 600 pt text, column counts, pane widths): default, a deviation is not an issue; touch-target minimum: rule.

**Cases**

| Case | Spot | Do | Watch out |
|---|---|---|---|
| Inner-display assets exported from the panel pixel size | Inner assets at 2670 × 1878. | Export at 2853 × 2007, which is 3× of 951 × 669 pt. Screenshots: inner 2007 × 2853 or 2853 × 2007, outer 1398 × 2034 or 2034 × 1398 (Apple). | Point sizes come from a community kit (3p). The screenshot pixel sizes are the only Duo numbers on Apple's web pages. |
| Touch targets below the stated sizes | Measure custom controls. | 44 × 44 pt by default, 28 × 28 pt at least. Bar button 36 pt; prominent 48 pt. | Not Duo-specific. |
| Kit design values treated as Apple rules | Specs that require the 27 pt band, 16/24 pt gaps, 600 pt text, column counts or pane widths. | Treat those as defaults. Kit marks as Apple's: safe areas, 84 pt bar, 48 pt bar, 95 pt tab bar, 36/48 pt buttons, 20 pt margin; said to come from Apple's design templates, but no Apple web page gives them (3p). | Folded division width is not published. Kit says flat width is 0 pt (3p); Apple's `ReservedRegion` page says an inactive region "still has a frame" (Apple). Trust Apple. |

**Unsure**
- Point sizes (951 × 669 pt and the rest) come from Apple's design resource by way of a community kit (3p); the screenshot pixel sizes are the only Duo numbers from Apple, and they equal 3× of those point sizes (inferred). Code so it is right either way: ship vector or 3× assets sized to the view's point size and let the image view scale; no pixel size in code. Simulator check: log the window's `bounds.size` and the screen's `scale` closed and open flat; flag an asset only when bounds × scale differs from its pixel size.

## Pictures picked by device family

**Cause:** The code asks "iPad or iPhone?" to pick the file; the Duo answers iPhone but its inner display is iPad-sized.

**Fix**
1. Keep both variants on the device. Firefox downloads the iPhone and iPad wallpapers on every device (app).
2. Pick at layout time from the view's own space: `traitCollection.horizontalSizeClass == .regular` picks the large one; fall back to the other if one is missing (app).
3. Pick again when the size changes: compare `bounds.size` with the last size in the layout pass.
4. Delta added new skin kinds for the inner display, the outer display and the closed cover, with a fallback chain (app).

**Agent decides**
- Each idiom-picked asset → read where it is drawn → Fix 1 to 3 when it fills a view whose size changes with the pose; Skip when size-independent.
- Downloaded variants → read the download code and every reader of the cached file → fetch both and move each reader to the Fix 2 pick.

**Watch out**
- Firefox's change made the wallpaper jump on every visit to the tab; it needed a follow-up (app).

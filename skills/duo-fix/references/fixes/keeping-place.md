# Fixing: keeping-place

## Keeping your place across a fold

**Cause:** The width changed, so text re-wraps, every row is a new height and a saved scroll offset points elsewhere; state kept inside a view dies when the view is rebuilt for the new width.

**Fix**
1. Anchor on content, not a number: remember which element is at the top and how far into it the reader is (app).
2. Stop recording the position while the size is changing; the view scrolls by itself then and would overwrite the good value (app).
3. Restore after the change ends, in the transition's completion.
4. Do not trust `viewWillTransition(to:with:)` alone: it is not called when a split view changes mode or a full-screen modal closes. Also compare the width in `viewDidLayoutSubviews`; NetNewsWire compares `view.safeAreaLayoutGuide.layoutFrame.width` with the last value (app).
5. Keep selection and drafts in the model, not in a view.
6. Width change with a focused text field: wait for rows to re-measure, then scroll the field into view.
7. Two columns become one: remove what only made sense with two. Telegram clears the "this chat is open" row highlight, which nothing else would clear (app). See "Split views: what breaks after you adopt one" in `duo-fix.containers`.

**Agent decides**
- What to anchor on → read what the scroll view shows → top element plus offset inside it for a web view or article; the top item's model id for a native list.
- Where state lives → read each view rebuilt on width change and what it owns (selection, draft, scroll position) → move it to the model when the view owns it.
- Where to restore → read which callback sees this width change → the transition's completion when `viewWillTransition(to:with:)` fires; the `viewDidLayoutSubviews` width compare (Fix 4) for a split view mode change or a closing full-screen modal; one shared restore function for both.

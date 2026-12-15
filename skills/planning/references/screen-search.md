# Find existing screens for a design

You are given one design for a screen (a frame image, or a description when there is no image) and the app's
source. Find the screens the app **already has** that could show it, so the build reuses or extends one instead of
building a new screen. Read only; change nothing.

**Do not search by the design's words.** The existing screen usually serves another feature and says other things:
a design titled "Invite your team" may match a screen that says "Share with friends". Titles, labels, button text and
class or file names are weak hints at best, and the text may be missing. Match on **layout, components and what the
user does there**.

## 1. Read the design

Write down, before searching:

- **Presentation:** a full page or screen with a top bar, a bottom sheet, a dialog or popup, an overlay on another
  screen, a tab, or a panel inside another screen.
- **Regions, top to bottom,** and the component in each: top-bar items, a dashed upload box, a single image card,
  a grid (how many columns), a list of option rows, chat bubbles, a message composer, a pill button with a
  gradient, a toolbar of round icon buttons, a pager ("1 of 3"), and so on.
- **The job:** what the user does here, in words that name no feature: "pick one photo, see it, continue",
  "choose a source for a photo", "chat with an assistant that returns images", "view one result full size and
  share it".
- **States it implies:** empty or filled, loading, selected, error.

## 2. List every screen

Make the complete list of the app's screens before you judge any. A screen is whatever the platform builds one
from: a screen or page class with its layout file (a storyboard scene, xib, layout XML or template), a route or page
component, a composable or view function, a dialog or sheet class. Find them by the platform's base types and
registration (the classes screens inherit from, the router or navigation graph, the layout folders), not by name.
For each, note its layout source, the kinds of views it holds, and how it is presented. Include screens whose views
are built in code. A screen missing from this list will never be considered, so do not filter it yet.

## 3. Find candidates by structure

Read the whole list and shortlist 5 to 8 screens whose presentation, view mix, folder and job could fit the design.
Then confirm with searches that follow the design's components and job, never its text, for example:

- picking or capturing a photo: the platform's image picker or camera API, a crop library;
- a dashed box: a dash pattern on a border or shape; a gradient button: the platform's gradient type or the app's
  own gradient helper;
- a grid: a collection or grid view with a column count; option rows: a short list, or stacked buttons in a layout;
- **sheets and popups are often drawn by the screen itself:** a screen presented over the current one whose layout
  holds a dimmed backdrop and a card with the sheet's title, close button and content. Do not rule a screen out
  because the app never calls the platform's own sheet or dialog API;
- chat: message cells, a text composer, polling or streaming; viewers: a paging or zoomable image view, the
  platform's share sheet, saving to the photo library or downloads;
- a state value that swaps a button's title (empty or added), or a mode or type that configures one screen for
  several features (a switch over a tool or mode that sets the title and content).

When the design is reached from another screen, for example a row in a sheet or a button, find that action in the
code and see which screen it opens: a screen the app already opens for the same action is a strong candidate.

**Open every screen on the shortlist, at least 5,** before you score any of them: read its layout (the views, their
order and constraints) and its code (what it does, how it is configured per feature). Do not stop at the first good
match. Then compare the shortlist side by side, region by region against the design, and score them relative to
each other: the best fit is the one that needs the fewest changes to show this design and do its job.

## 4. Answer

End with only this JSON, in a json code block:

```json
{
  "frame": "<what the design is, in one sentence that names no feature>",
  "candidates": [
    {
      "screen": "ExampleScreen",
      "layout": "where its layout lives (file, and scene or id), or 'built in code'",
      "file": "path/to/its/code",
      "score": 0.0,
      "matches": ["regions and behaviour that match"],
      "differs": ["what the design changes: text, sizes, extra or missing elements"],
      "configure": "how the screen is already set up per feature (a mode, property or state) or how it would need to be",
      "verdict": "reuse | extend | reference"
    }
  ],
  "new_screen_needed": false
}
```

- Rank by `score` (0 to 1): 0.9 and up means the same screen with different text; 0.7 means the same layout and job
  with a few element changes; 0.5 means a related screen worth copying from (`reference`).
- `reuse`: configure the screen as it is. `extend`: add a mode or state to it. `reference`: copy its patterns into a
  new screen.
- At most 5 candidates.
- **Decide `new_screen_needed` by job, not by score.** Set it to `false` only when a candidate does the same job with
  the same main regions, so the design is that screen reconfigured (`reuse`) or given a new mode or state
  (`extend`). If the best candidate only shares parts or patterns (`reference`), a new screen is needed: `true`.
- This search finds the best match; it does not decide whether adapting it is the cheaper build. The caller weighs
  that.

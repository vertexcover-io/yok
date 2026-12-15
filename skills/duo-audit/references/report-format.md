# duo-issues.json

The audit's one source of truth. `audit.ts report` checks it and renders `duo-audit.md` from it, so edit this file and never the report.

## Contents

- Top-level fields
- An issue
- Example

## Top-level fields

| Field | Holds |
|---|---|
| `mode` | `ready` or `screens` |
| `appDir` | the absolute root of the repo holding the app; every path below is relative to it |
| `sdk` | `{ "xcode", "sdk" }`, the versions the `ready` command printed |
| `units` | `[{ "name", "files" }]`: the screens being ported; empty in ready mode |
| `sdkChanges` | ready mode: one line per thing the iOS 27.1 SDK changes for this app |
| `issues` | see below |
| `clean` | `{ UNIT: [CATEGORY] }`: categories you read that need no issue of their own, because they are fine, the screen has none of it (no camera on a settings screen), or an issue in another category fixes them too |
| `notChecked` | `[{ "unit", "category", "reason" }]`: categories that could not be judged, and why |
| `dismissed` | `[{ "hits": ["H4", "H9"], "reason" }]`: hits that are fine; group the ones with one reason |
| `frames` | `[{ "frame", "screen", "pose", "findings" }]`: every design frame by file name. `screen` is null when no screen of this run matches it. |

In screens mode every unit answers every category in `issue-catalog`. In ready mode the name `app` answers `project-setup` and `scene-lifecycle`. An issue counts as the answer for its `category` in its `screen` and in every screen it `affects`.

## An issue

| Field | Holds |
|---|---|
| `id` | short and unique, such as `settings-idiom-1` |
| `screen` | a unit's name, or `app` |
| `category` | a category id from `issue-catalog` or `ready`. When one cause fits two, take the one whose fix reference settles `choice`. |
| `level` | `blocker` (will not launch, build or upload), `major` (broken or unusable in a pose), `polish`. Start from the level the catalog gives; use `polish` when nobody would see the defect. |
| `summary` | what the user sees go wrong, in one plain sentence |
| `root` | `{ "file", "symbol" }`: where the cause is; `symbol` may be null |
| `code` | the exact text to change, copied from `root.file`. `duo-fix` searches for it. Null when the defect is something missing. |
| `also` | other files the same fix touches |
| `affects` | the other units of this run the same fix covers; empty when none |
| `keepsOld` | null, or `{ "file", "symbol", "usedBy" }`: the old helper left in place beside its new version, and the screens outside this run still on it |
| `hits` | the scan hits this issue answers |
| `choice` | the fix picked, complete enough to apply without this conversation |
| `why` | the evidence that picked it, in one line |
| `sure` | `high` or `low`; `low` needs a question |
| `question`, `choices` | null, or a question for the person with at least two choices, the recommended one first |
| `answer` | null until the person answers |
| `check` | `{ "where", "pose", "expect" }`: how to see the fix works. `where` is `simulator` or `device`; `pose` is a row of the pose grid in `duo-fix.simulator`. |
| `approved` | `true`; `false` once the person rejects it |

## Example

```json
{
  "mode": "screens",
  "appDir": "/work/app",
  "sdk": { "xcode": "27.2", "sdk": "27.2" },
  "units": [{ "name": "Settings", "files": ["Settings/SettingsViewController.swift"] }],
  "issues": [
    {
      "id": "settings-idiom-1",
      "screen": "Settings",
      "category": "idiom-size-class",
      "level": "major",
      "summary": "Open, Settings keeps the one-column phone layout and leaves half the screen empty.",
      "root": { "file": "Settings/SettingsViewController.swift", "symbol": "viewDidLoad" },
      "code": "detail.isHidden = !isPad()",
      "also": ["Utils/Device.swift"],
      "affects": [],
      "keepsOld": { "file": "Utils/Device.swift", "symbol": "isPad", "usedBy": ["Profile"] },
      "hits": ["H1", "H2"],
      "choice": "Add isWide(in traits: UITraitCollection) beside isPad(), true when horizontalSizeClass is regular. Settings reads it in viewWillLayoutSubviews, which UIKit reruns on a size class change (iOS 17+). isPad() stays as it is, with a DUO-OLD comment.",
      "why": "Settings only picks one column or two; Profile still calls isPad() and is not in this run.",
      "sure": "high",
      "question": null,
      "choices": null,
      "answer": null,
      "check": { "where": "simulator", "pose": "open flat, sideways", "expect": "Settings shows the list beside the detail" },
      "approved": true
    }
  ],
  "clean": { "Settings": ["orientation", "media"] },
  "notChecked": [{ "unit": "Settings", "category": "hardware", "reason": "whether the Duo has Face ID needs a real device" }],
  "dismissed": [{ "hits": ["H3"], "reason": "the idiom goes to analytics and drives no layout" }],
  "frames": []
}
```

# Screens mode

Port the screens the ticket is about and leave every other screen exactly as it is.

## Contents

- Steps
- Shared code: two versions

## Steps

1. **Find the screens.** They are the ones `task` names, and the ones drawn in the Figma frames of `ART/design/` (its `INDEX.md` lists them). Match each to the code by its title, its navigation title, its type name and the text on it. When a name matches no screen or several, ask which one is meant. When the ticket and the frames name no screen at all, ask for them; with no one to ask, finish the stage with `--error -` saying the ticket names no screen.
2. **Scope.** `mode` is `screens`. Make one unit per screen, with every file that draws or lays out that screen: views, view controllers, cells, sheets, and its UI tests. An app extension that draws its own UI, such as a share sheet, is a screen. Leave out shared files: the step on shared code covers them.
3. **Scan**, as `SKILL.md` says. It searches the units' files for every category.
4. **Read every file of each unit whole.** Much of what breaks has no search string: an inset used for both sides, a size kept in a property, a hand-built bar. Follow each call into shared code and read that too.
5. **Answer each hit.** It is part of an issue, or it is dismissed with the reason it is fine. One issue covers every hit with the same root cause. A match alone is not a defect: look at what the code does with the value.
6. **Go through every category in `issue-catalog`.** Each ends, for each unit, as an issue, under `clean`, or under `notChecked` with the reason.
7. **Audit the design** when there are frames in `ART/design/` or a Figma link in `task`: read `design-audit` and follow it. With neither, an issue that turns on a visual choice asks the person.

No step here runs the simulator. A `sim:` line in the catalog tells you what to write in the issue's `check`. When only the simulator could show whether there is a defect at all, the issue is `sure: low`, and its question is whether to fix it now.

## Shared code: two versions

The defect often sits in a helper that screens outside this run also use, such as `isPad()`. Those screens keep the old helper until their own run.

1. **Find who calls it**, across the whole repo, and sort the callers into this run's screens and the others.
2. **Only this run's screens call it:** fix the helper itself.
3. **Others call it too:** the `choice` is a new helper beside the old one, with the name it gets, and this run's screens moved to it. The old helper keeps its body unchanged and gets a `DUO-OLD` comment. `root` is the call in this run's screen. `keepsOld` names the old helper and the screens still on it.
4. **An earlier run already made the new helper** (the old one carries a `DUO-OLD` comment that names it): move this run's screens to it. Screens outside the run still call the old one: `keepsOld` names them. Nobody is left on it: `keepsOld` is null, and `choice` ends with deleting the old helper.
5. **A shared view, cell or base class** gets an option instead of a copy: a parameter or overridable property whose default is the old behaviour, switched on by this run's screens. `keepsOld` names the view.
6. **No second version is possible**, because the code acts on the whole app at once, such as a `UIAppearance` setting: ask, with the screens it would change named in the question. Choices: leave it for now | change it for every screen.

`affects` holds the other units of this run that the same fix covers, and never a screen outside the run.

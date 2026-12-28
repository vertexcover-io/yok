# Screen decisions and QA access — settled before approval

Once the plan is approved, nobody is asked anything. The coder builds each screen to the answers
the plan records, and qa works with the access the plan tried. A disagreement between two frames
that nobody decided comes back as a bug in every qa round, and an account nobody tried stops qa
until someone answers. So planning finds every question about how a screen behaves, and every
account, key and device qa needs, and settles each one while the user is still at the plan.

## Contents

- [The design rules](#the-design-rules)
- [Screen Decisions](#screen-decisions)
- [Frames that differ](#frames-that-differ)
- [QA Access](#qa-access)

## The design rules

`docs/design-rules.md`, in the checkout the plan's code is read in, holds the rules that hold for
every screen of the project.

```markdown
# Design rules

### R1: A picture of unknown shape is shown whole
Never cropped. The space around it takes the container's colour.
```

| Part | Rule |
|---|---|
| heading | one `###` per rule: `R`, a number, a colon, the rule in one line |
| id | never reused: a new rule takes the highest number in the file plus one |
| body | any value the rule needs. A rule about one screen goes in that screen's `## Screen Decisions` entry |

**Find the rule that answers each of the file's four questions:**

1. What gives way when height runs out.
2. How a picture of unknown shape is shown.
3. What happens at sizes the frame was not drawn for.
4. What the screen does with the keyboard up.

**A question no rule answers is an open item** for the question round; with no file, all four
are. Recommend an answer for each: what the app's existing screens already do, cited with
`file:line`, and where they settle nothing, what the task's frames show. Name with each option the frames it goes against, so one
answer settles both the rule and those frames. A question a rule
answers is never asked.

**Write each answer of the user's as a rule**, once the round is answered. Add it to the file in
the format above, creating the file with its `# Design rules` heading when the project has none.
Then hold the frames of every screen against the rules as they now stand, as *Frames that differ* says: an answer other than
the one you recommended can rule out what a frame draws. Give each such row the user's answer as its source, since
the question named the frames each option goes against. Then make sure `AGENTS.md` at the checkout's root holds one line pointing to the file and naming
the stages that read it, creating `AGENTS.md` with that line when the project has none:

```markdown
- Design rules that hold for every screen: docs/design-rules.md. Read by the planning, implement, fix and qa stages.
```

Leave both files in the checkout's working tree, as the `adr` skill leaves its ADRs: the run's
commit carries them, so no later run asks the same question. In a workspace of several repos,
they go in the repo that holds the app's screens. Only an answer a person gave becomes a rule.

## Screen Decisions

`## Screen Decisions` in plan.md, right after `## Design Clashes` and before `## Icon Reuse`. One
`###` entry per screen the task builds or changes and a frame draws, in the order of
`## Design Frames`. A plan with no built frame has no section.

````markdown
## Screen Decisions

### Offer
Regions: close button, title, plan list, continue button

| ID | Question | Answer | Source |
|---|---|---|---|
| S1 | absorbs height | the plan list | R2 |
| S2 | picture: plan badge | whole, never cropped | R1 |
| S3 | keyboard up | n/a: the screen has no text input | frame design/screens/012.png |
| S4 | frames differ: Offer, yearly plan and Offer, purchase sheet place the title differently | Offer, yearly plan wins | user, 2026-12-28 |
````

### Entry rules

| Part | Rule |
|---|---|
| heading | the screen's name. Every `## Design Frames` row that draws the screen opens its `Screen` cell with this name: the name alone, or the name, a comma and the state |
| `Regions:` | each part of the screen once, top to bottom, as the frame draws it. Every row, step and later stage calls a part by this name |
| `ID` | `S` and a number, unique in the plan, counting on from one entry to the next |
| `Question` | opens with `absorbs height`, `picture: NAME`, `keyboard up` or `frames differ: WHAT` |
| `Answer` | what the screen does, in the names `Regions:` gives. A question that does not apply is answered `n/a: REASON` |
| `Source` | what settled the answer: a rule's id, `frame PATH`, `user, DATE` with the date as `YYYY-MM-DD`, or `assumed: REASON` |

Every cell is filled.

### The rows

| Row | On | Answers |
|---|---|---|
| `absorbs height` | every screen | the one region that grows on a taller screen and gives way on a shorter one |
| `keyboard up` | every screen | what moves, what stays in view and what is covered while the keyboard shows |
| `picture: NAME` | each picture whose shape is known only at run time: a user's photo, a generated image, one loaded from a server | how it is fitted into its region |
| `frames differ: WHAT` | each disagreement the next section finds | which side wins |

**Answer each row but `frames differ`, which a person decides, from the first source that settles it:**

1. **A rule.** Apply it to this screen in the answer, and cite its id.
2. **The frames, where every frame of the screen agrees.** Cite the frame that shows it,
   `frame PATH`.
3. **Neither.** It is an open item for the question round, with the answer you recommend and
   what the frames show. The user's answer gives it the source `user, DATE`.

The `Layout` cells of the screen's `## Design Frames` rows name the same region as its
`absorbs height` row.

### What `done` checks

`done` matches each entry to the built rows of `## Design Frames` by the text of their `Screen`
cell up to the first comma. It names, in one pass: a screen with a built frame and no entry, an
entry with no `Regions:` line, no `absorbs height` row or no `keyboard up` row, an empty cell, a
repeated id, a `Question` or `Source` outside the forms above, a rule id `docs/design-rules.md`
does not have, a `frames differ` row that neither the user nor an assumption settles, and an `assumed` source in a run whose
`interaction` policy is on.

## Frames that differ

**Hold every frame of a screen against the rules and against the screen's other frames**, one
region of `Regions:` at a time: where it sits, its size, its order among the others, and what it
shows. Each of these is a disagreement:

- two frames draw the same region differently, and the state each frame draws does not explain it;
- a frame draws what a rule rules out.

A difference the state explains, such as an open sheet, a selected item or an error on show, is
the design. So is one that only the frame's width explains.

**Write one `frames differ: WHAT` row per disagreement.** WHAT names the frames by their screen
names, the region, and how they differ, so a person who has not opened the frames can decide.

**A person decides each one.** It is an open item for the question round, shown with what each
side draws and the side you recommend: the rule over a frame, and between two frames the one that
agrees with the rules and with the screen's other frames. The answer names the side that wins.
The steps build that side.

## QA Access

`## QA Access` in plan.md, after `## Acceptance` and before `## Assumptions`. Every plan has it.

**List what the scenarios need**, once they are written. Go down every scenario row and every
`## Design Frames` route, and write beside each need the ids of the rows that need it:

| Kind | A need of this kind |
|---|---|
| `account` | a user a row signs in as or acts as: each kind of user is its own account |
| `key` | an API key, a token or a secret the app, a test or qa calls a service with |
| `device` | a simulator, an emulator, a phone or a browser a row runs on |

A need no row has is left off, so nothing is tried for nothing.

**Find each one where the project documents it:** the `environments` entry of the config that qa
verifies against, which is the one the run's `environment` input names
(`yok orchestrate get input.environment --run RUN`), and with no such input or the value `default` the one
`environments.default` names, with its `auth` and `seed` steps and its `devices`; `AGENTS.md`; the project's
extensions for the planning and qa stages (`yok orchestrate skill extension STAGE`); and the
environment files those name.

**Try each by using it**, on the environment qa will drive, started the way its `environments`
entry says when it is not running. Reading that a value is set is not a trial. When the trials end, run the entry's `stackDown` for what you started,
and leave running what was running before.

| Kind | The trial |
|---|---|
| `account` | sign in with it, and see that it lands as the kind of user the rows need. For another company's screen, open it on the saved profile qa uses, as below |
| `key` | make one call with it that changes nothing and costs the least, and read the reply's status |
| `device` | boot it, or reach it, and see that it answers |

**A screen of another company needs a saved sign-in**, since nobody signs in during qa. qa opens it with
`AGENT_BROWSER_PROFILE="$HOME/.yok/sign-ins/NAME"`, NAME being the service. Open its address on that profile and see a screen only a
signed-in user gets. With none saved, the row fails, and the repair to ask for is that the user signs in once: open the same address
on the same profile with `AGENT_BROWSER_HEADED=1`, wait for the signed-in screen, then close the session, which leaves it saved.

**Keep every secret's value out of everything you write.** Hand a password, a token or a key to
the command by the name of the variable or file that holds it. A cell, a question, a reply and a
command you print name it; none holds its value. An error often repeats the value it was given: put
the variable's name in its place before you write the error anywhere. When the user must supply a
secret, ask them to put it in the environment file the project reads, naming the file and the
variable, and never in their answer. If they paste one all the same, write down only its name.

**Write one row per need:**

```markdown
## QA Access

| Name | Kind | Tried | Result |
|---|---|---|---|
| Free test user | account | signed in on the staging app, 2026-12-28 14:05 | works |
```

| Cell | Rule |
|---|---|
| `Name` | the words the scenarios' `Given` cells use for it, so a reader finds the rows that need it |
| `Kind` | `account`, `key` or `device` |
| `Tried` | what you did with it, where, and the date and time |
| `Result` | `works`, or `fails: ERROR`, with the error in one line and every secret in it replaced by its variable's name |

A need the project documents nowhere has nothing to use: its `Tried` cell says where you looked,
and its `Result` is `fails:` with what is missing. A trial that could not be made, such as a
stack that would not start, fails with that error.

When the scenarios need no account, key or device, the section holds one line in place of the
table: `None needed: REASON`.

**A row that fails is an open item** for the question round, shown with its error, the ids of
the scenarios that need it, and the answer you recommend: the user repairs or supplies it now, and
the plan goes on without it if that does not work. When they repair it, try it again and write the
new result. If it fails again, do not ask again: their answer already says to go on. When they answer that the plan goes on
without it, the row keeps `fails: ERROR`, and the `## Decisions` entry that records the answer
names the row by its `Name` and lists the scenarios qa will leave not verified.

### What `done` checks

`done` names, in one pass: a plan with no `## QA Access` section, a section with neither a row
nor a `None needed: REASON` line, both of them at once, a row with no `Name`, a `Kind` outside the three, nothing in
`Tried`, a `Result` that is neither `works` nor `fails: ERROR`, and, in a run whose `interaction`
policy is on, a row that fails and that no `## Decisions` entry names.

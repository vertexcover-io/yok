# Page objects and flows

**Read this when** you write, change or run an e2e test, or when qa needs to drive the app. The e2e folder is
a small framework for driving the product, not a pile of scripts: tests, qa and later features all use the
same code to reach a screen, so a way through the app is written once.

## Four layers

| Layer | Holds | Knows about |
|---|---|---|
| **Pages** | one object per screen, sheet or dialog: how to find its elements, and what a user can do on it | locators, waits |
| **Flows** | what a user does across screens, as named functions made of page actions | pages |
| **Sections** | one short test per screen or sheet, that saves its design frames | flows, pages, launch options |
| **Tests** | one long flow each, and what must be true along it | flows, pages, assertions |

```
e2e/
├── pages/        ChooseMockupPage, ChatPage, MyDesignsSheet
├── flows/        addLogo, generateMockup, saveToMyDesign
├── support/      launch, capture, test data
├── sections/     ChooseMockupSection, ChatSection
└── tests/        MockupFlows
```

Follow the folder the project already has. Where it has e2e tests and no pages, add the layers for the
screens you touch, and move the locators of the tests you change into them.

## Pages

- **Locators live here and nowhere else**, by accessibility identifier, role or label. A test or flow holding
  a raw locator is a defect.
- **An action is named for what the user does**, `pick(product)`, never `tapCell(3)`, and returns the page the
  user lands on, so a flow reads as a chain.
- **Every page proves it is open** before it hands itself over: it waits for one element only that screen has,
  with a deadline of seconds and a message naming the screen.
- **State is read through the page**: `selectedProduct`, `isGenerateEnabled`. The page returns it; the test
  asserts it.

## Flows

- **A flow takes its choices as arguments** and has a default for each, so a test names only what it cares about.
- **A flow starts and ends on a named page.** Flows then join end to end:
  `launch → addLogo → generateMockup → editResult → saveToMyDesign`.
- **A way in that is quicker than the user's**, such as a launch option, belongs in `support/launch`. One test
  walks in by the front door; the rest of a run may use the short way.

## Sections

A section exists to save design frames, and nothing else. It can be run alone in a minute, so a wrong or missing
picture never costs a whole flow.

- **Open the screen the quickest way**: the launch option that opens it, or a state it can start in. Never walk in from
  the home screen where a shorter way exists; add the option to `support/launch` when the app has none.
- **One screen, sheet or dialog per section**, through each state a frame draws, with a `capture` at each. A state that
  needs its own launch is its own test in the section.
- **Assert nothing but that the screen is there.** What the app does is proven by the unit, integration and flow tests.
- **It skips itself** when none of its frames is wanted, and in the normal e2e run, where `YOK_SHOTS_FRAMES` is not set.
- **It does not depend on another section**, nor on what an earlier one left behind.

## Tests

**One launch, one long flow.** Go on from where the last step ended instead of ending the test and starting
another that repeats it. Together the tests cover every flow a user can take: each way in, each branch, each
way back. Two that share their first steps are one test, or the second branch is taken after going back.

```swift
func test_SC40_makeEditAndSaveAMockup() {
  let choose = Launch.app().openMockupTool().addLogo(.square)
  let chat = choose.pick("Sweatshirt").describe("on a white T-shirt").generate()
  XCTAssertTrue(chat.waitForResult())
  chat.edit("Update background").save()
  let saved = chat.openMyDesign()
  XCTAssertEqual(saved.mockupCount, 1)
}
```

**Assert what the flow achieved**, a few times along it: it reached the result, the saved item is there. What
a tap selects or a field allows is logic, proven by a unit or component test.

**Keep going after a check that does not block the flow**, with the runner's soft assertion, so one run reports
everything that is wrong and not only the first.

## capture

`support/capture` saves the screen as it is, for qa to put beside the design. `capture(NAME)` does nothing
unless `YOK_SHOTS_OUT` is set. When it is, it waits until the screen is still, then writes
`$YOK_SHOTS_OUT/NAME.png`, and the screen's width in points to `$YOK_SHOTS_OUT/width.txt`. NAME is the design
frame's file name without its extension. Call it in a section, where it stands in the state a frame draws: the
same thing selected, typed or open. `YOK_SHOTS_FRAMES` lists the frames wanted, comma separated: a test that
saves none of them skips itself, and a long flow, which saves none, does too, unless `YOK_SHOTS_FLOWS` is set. Then qa
wants the flows in the same run: each runs, and first writes any text to `$YOK_SHOTS_OUT/flows.txt`, which tells qa they
did. Keep both rules in one helper every flow calls.

The config's environment names the commands that use it, in place of `{DEVICE}` the device's name:

```yaml
e2eBuild: scripts/test.sh e2e-build "{DEVICE}"   # optional: builds once, so the devices then run together
e2eShots: scripts/test.sh e2e-run "{DEVICE}"     # runs the e2e tests on one device
```

## When something is missing

**Extend the framework; do not work around it.** Whoever needs to reach a screen, make a state or read a value
the pages lack, qa included, adds the page, the action or the flow here and then uses it, and commits it with
the tests. The next run has it. A system picker, sheet or alert gets a page like any other screen. Never save a
list of taps, or tap by position, in place of a page. Only another company's sign-in is left to a person.

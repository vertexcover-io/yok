# assert

Checks that the built screens follow the run's `constraints.yaml`, by measuring the running app. No model judges anything: the same screen gives the same answer.

## When it runs

In the `task` workflow's `assert-loop`, after `implement` and before `code-review`, for at most two rounds: round 1 asserts; when a rule fails, round 2 runs `fix` and asserts again. What still fails goes on to `qa` as its `layout` input. It returns `SKIPPED` when the task has no design or the project has no layout tests.

## What it does

1. Runs the environment's `layoutTestsBuild` command once, when it has one, then its `layoutTests` command for each screen on each of its `devices`. With a build command the devices run at the same time, and a test that saves nothing runs once more, alone, before it counts; without one each test builds for itself, so they take turns.
2. Reads the positions each test saved, one file per state.
3. Compares them with the rules, and checks by itself that every element stays between the screen's left and right edges and that every `steady` element keeps its size from state to state.
4. From round 2 on, runs only the screens that failed the round before, each on every device, so a fix made for one device is never judged on that device alone. A fix that breaks a screen that had passed is `qa`'s to catch: its first round measures every screen again once the app's commit changed.
5. Fails a state no test reached and an element no test found, so a missing check never passes.

It does not see looks: colours, icons, outlines and a cropped picture are `qa`'s, which takes these screenshots for its design check and runs the tests again when a later commit changed the app.

## Setting a project up

Add a `layoutTests` step to the environment in `orchestrate.config.yaml`. `{DEVICE}` and `{SCREEN}` are filled in. `layoutTestsBuild` is optional and saves the most time: it builds the app and its tests once, and `layoutTests` then only runs them, without building:

```yaml
environments:
  default: ios
  entries:
    ios:
      platform: ios
      app: com.example.app
      devices: ["iPhone 17 Pro", "iPhone SE (3rd generation)"]
      layoutTestsBuild: scripts/layout-build.sh "{DEVICE}"
      layoutTests: scripts/layout-test.sh "{DEVICE}" "{SCREEN}"
```

The command runs that screen's layout test, which goes to each state and writes `$YOK_LAYOUT_OUT/STATE.png`, the screenshot, and `$YOK_LAYOUT_OUT/STATE.json`, in points:

```json
{
  "screen": { "x": 0, "y": 0, "width": 375, "height": 667 },
  "elements": { "logo_slot": { "x": 108, "y": 79, "width": 54, "height": 75 }, "plus": null }
}
```

The test holds no expected numbers. Before it saves a state it asserts something only that state shows: after a missed tap it would otherwise save the previous state under this one's name, and the script cannot tell. In a plain e2e run the variable is not set: the test still goes to each state, and saves nothing. XCUITest passes a variable to the test only with the prefix `TEST_RUNNER_`, so an iOS command sets `TEST_RUNNER_YOK_LAYOUT_OUT="$YOK_LAYOUT_OUT"`.

## Inputs and outputs

- Reads: `constraints` (the constraints stage's output), `environment` and `round`.
- Produces: `artifacts/layout/round-N/report.json`, with every measured position and the commit it measured, and the output `{ status, report, findings }`. Each finding is a fix request naming the rule and what was measured on each device and state.

## Files

- `SKILL.md`: the stage contract.
- `scripts/assert.ts`: the script. `scripts/assert.test.ts`: its unit tests.

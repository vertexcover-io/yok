# test-setup

Sets up unit and end-to-end test frameworks in a project that has none, or whose tests do not run. It reads what the project is, recommends a framework for each kind of test from the written guide for its stack, and shows the choice, its cost and every file it would change. Once the user approves, it installs and wires the frameworks, writes one sample test of each kind, and proves each command: it passes, runs one file alone, fails when the code breaks, and leaves nothing running. It sets up the framework; writing the suite comes later.

## When it runs

Setup offers it when a package has no working tests, and commits what it writes. Use it on its own with `/yok:test-setup`; it then leaves the files for you to commit. With nobody to answer, it writes its plan to `.yok/RUN/test-setup-proposal.md` and changes nothing else.

## What it recommends

| Stack | Unit | E2e |
|---|---|---|
| iOS app | Swift Testing, or XCTest | XCUITest |
| Web and Node | Vitest; Jest for React Native; `bun test` on plain Bun | Playwright for pages, the unit runner for an API or a command line |
| Python | pytest | `pytest-playwright` for pages, pytest with `httpx` for an API |

For another stack it uses what the language's own documentation recommends, and marks the choice unguided. To change a recommendation, edit its table in `references/`.

## Files

- `SKILL.md`: the steps.
- `references/ios.md`, `references/web-node.md`, `references/python.md`: what to pick, how to set it up, and the traps, per stack.
- `scripts/ios-test-targets.rb`: adds or repairs an Xcode project's test targets. Tested by `scripts/test_ios_test_targets.rb`; both need the `xcodeproj` gem. No CI command runs that test; run it by hand with `ruby skills/test-setup/scripts/test_ios_test_targets.rb` after `gem install xcodeproj`.
- `assets/xcode_test.py`: the test runner an iOS project gets a copy of: it fails a run of zero tests and stops at a deadline. Tested by `assets/test_xcode_test.py`.
- `evals/evals.json`: the cases it is checked against.

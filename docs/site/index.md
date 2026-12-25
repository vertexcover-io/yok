---
layout: home
hero:
  text: Give yok a task. Get a pull request.
  tagline: yok walks Claude Code or Codex through design, tests and review, and checks the work at every step.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: View on GitHub
      link: https://github.com/vertexcover-io/yok
---

```sh
yok run task --prompt "Add rate limiting to the API"
```

## What happens next

1. **Design.** The agent reads your code, asks about the choices that matter, and writes a one-page design you approve.
2. **Plan.** The design becomes phases, each with its test scenarios. You approve that too.
3. **Build.** Each phase is built test-first and committed.
4. **Review.** Five reviewers read the change, and what they find gets fixed.
5. **Proof.** yok runs the feature and films it working.
6. **Pull request.** You get tidy commits, a clear outline and the proof.

## Pick a workflow

| Run | When |
|---|---|
| `yok run task` | the change needs decisions, or must be proven in the running app |
| `yok run quick` | a rename, a copy change or a small bug with an obvious fix |
| `yok run regression` | the code already works and you want tests that keep it that way |

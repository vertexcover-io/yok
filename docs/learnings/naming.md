# Name by what it does, not `xOf`

A function name says what the function does. A field name says what the field holds. A reader should not have to open the body to learn either one.

- Use a verb for a function: `parseJsonOrText(stdout)`, `collectScripts(config, …)`, `couldNotStart(run)`.
  - Not `outputOf`, `scriptsOf` or `isUnresolvable`. An `xOf` name says only what comes back, and it hides whether the function parses, filters or runs something.
- Name a field for its value: `package: "core"`, with `"root"` for the top-level script.
  - Not a vague `target` or `name`.
- Name a public function, method or type so it reads clearly where it is used, without opening its definition. A bare verb or noun (`find`, `Item`) is fine only when the object or module it is reached through names what it acts on.
- Name a domain thing with the word its users and its source systems use, not a generic word (`Data`, `Entry`) or another tool's term for it.
- Some older code uses `xOf` (`runDirOf`, `rootOf`). Don't copy that pattern into new code.

Source: review of `packages/core/src/stages/baseline.ts`, PR #142.

**Occurrences:**
- 2026-12-03 · PR #119: `IGitHost`'s methods (`find`, `open`, `view`, `edit`) didn't say they act on a pull request, so `host.find(branch)` was unclear where it was called; its types `Note` and `Discussion` used GitLab's words for what GitHub and Bitbucket call comments and review threads
- 2026-12-27 · wait-for-merge plan: `mayGiveWork` did not say it reads the login's permission on the repo; the user asked for a name that does

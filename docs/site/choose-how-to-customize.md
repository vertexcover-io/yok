# Which one do I need?

There are five ways to change what yok does. Use the first one that solves your problem: they go from smallest to biggest.

| You want to… | Use | For example |
|---|---|---|
| tell yok about your project | the [config file](./config-file.md) | the test command, the base branch, a cheaper model |
| correct a habit of the agent | [a learning](./add-learnings.md) | "use pnpm, never npm" |
| change how one step works | [an extension](./extend.md) | extra security rules for code review |
| change which steps run | [your own workflow](./create-a-workflow.md) | skip the design, add a lint step |
| do something no step does | [your own step](./create-a-workflow.md#add-your-own-step) | write a release note |

Two more, for special cases:

- **Run your code when something happens,** such as posting to your own dashboard: [a subscriber](./extend.md#run-your-own-code-when-something-happens).
- **Give the agent standing instructions or extra tools:** [system prompt and MCP](./agent-settings.md).

How your whole project is written, such as naming and folder layout, belongs in `AGENTS.md`. Every agent reads it, with or without yok.

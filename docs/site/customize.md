# Ways to customize yok

You can change almost everything yok does, without changing yok. Find what you want to change:

## How the agent works in your project

| You want to… | Use | For example |
|---|---|---|
| state how your code is written | [`AGENTS.md`](./project-rules.md#agents-md) | "API handlers go in `src/api`" |
| stop a mistake it keeps making | [a learning](./project-rules.md#learnings) | "use pnpm, never npm" |
| give it standing instructions or a tone | [the system prompt](./agent-settings.md#change-the-system-prompt) | "answer in French" |
| give it more tools | [MCP servers](./agent-settings.md#give-the-agent-mcp-servers) | let it search your wiki |

## What a run does

| You want to… | Use | For example |
|---|---|---|
| choose the steps and their order | [a workflow](./create-a-workflow.md) | skip the design, add a lint step |
| add a step yok does not have | [your own stage](./add-a-stage.md) | write a release note |
| change a step yok has | [a stage extension](./extend.md) | extra security rules for code review |
| check a step's result by itself | [a verifier](./artifacts-and-verifiers.md#verifiers), in your own stage | the summary is under 200 words |
| run your code when something happens | [a subscriber](./subscribers.md) | post finished runs to your dashboard |

## Settings

| You want to… | Use | For example |
|---|---|---|
| tell yok how to build and test | [`packages`](./config-file.md#packages) | your test command |
| use another model | [tiers](./config-file.md#models-and-tiers) | a cheaper model for simple steps |
| stop it asking questions | [policies](./config-file.md#policies) | runs that go on overnight |

**Not sure?** Start small. Try `AGENTS.md` or a learning first, then an extension, then a workflow of your own.

Everything here is a file in your repository, so your team gets it with `git pull`.

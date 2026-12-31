# Commands

`yok COMMAND --help` prints every option. Where a command takes `[NAME]`, that is the run's name in this repository, and `--run-id ID` works instead.

## Runs

| Command | What it does |
|---|---|
| `yok run WORKFLOW` | start a run |
| `yok ls` | list runs, newest first, from every project |
| `yok view [NAME]` | open a run's page, or the list of runs |
| `yok attach [NAME]` | enter the agent's terminal. Leave with ``Ctrl-\``. |
| `yok resume [NAME]` | bring back a run whose session is gone |
| `yok retry [NAME]` | run a failed step again. `--answered` when it needed a person. |
| `yok stop RUN` | end a run that is still going, or one that waits for its merge. Its pull request stays open. |
| `yok rm RUN` | delete a finished run, with its design, plan and proof. It cannot be undone. Your code and the pull request stay. |
| `yok pack [NAME]` | zip a run's `.yok` folder, to share it |

### Options of `yok run`

| Option | What it does |
|---|---|
| `--prompt TEXT` | the task |
| `--input KEY=VALUE` | any other input. Repeat it for more. |
| `--name NAME` | the run's name |
| `--skip PATH` | leave one step out of this run, by its id, or the block ids down to it (`--skip prep.baseline`). Repeat it for more. yok refuses a step a later step needs. To end a run at its pull request, not at the merge: `--skip publish.merge-loop` with `task`, `--skip merge-loop` with `quick`. |
| `--no-attach` | stay in your own terminal |
| `--no-open` | do not open the browser |
| `--interaction false`, `--learning false`, `--question-timeout MINUTES` | [policies](./config-file.md#policies) for this run |
| `--config FILE` | use another config file |
| `--project NAME` | run in another project the server knows |

### Options of `yok ls`

| Option | What it does |
|---|---|
| `--status blocked,failed` | only these [statuses](./life-of-a-run.md#statuses) |
| `--project NAME` | only this project |
| `--by WHO` | only this person's runs: a GitHub login or email |
| `--limit N`, `--all` | how many to show, 100 at most, or every one. Default: the newest 20. |
| `--json` | print it as JSON |

### Options of the others

| Command | Options |
|---|---|
| `yok view`, `yok attach` | `--print` shows the address or command, and opens nothing |
| `yok resume`, `yok retry` | `--no-attach`, `--no-open`, `--project NAME` |
| `yok retry` | `--answered` when the step failed waiting for a person |

## Setting up

| Command | What it does |
|---|---|
| `yok init` | set up this project. `--agent codex` uses Codex. `--project NAME` when your folder's name cannot be a project name. `--no-attach`, `--no-open`. |
| `yok doctor` | check your machine and project. `--workflow NAME` adds that workflow's checks. `--json` prints it as JSON. |
| `yok verify WORKFLOW` | check a workflow file |
| `yok types` | give your editor the types for your own TypeScript steps |
| `yok orchestrate workflows` | list every workflow you can run |

## yok itself

| Command | What it does |
|---|---|
| `yok update` | get the newest version. `--pre-release` takes test versions. `--agent NAME` updates the skills of one agent only. |
| `yok plugin install` | put yok's skills into your agents. `--agent NAME` for one only. |
| `yok server status`, `restart`, `stop`, `start` | manage the local server. Stopping it does not end your runs. `start --port N` picks the port. |
| `yok uninstall` | remove yok's data from this machine. `--plugin` removes the skills too, `--no-plugin` keeps them; with neither, it asks. |

## Schedules, projects and shared servers

| Command | What it does |
|---|---|
| `yok trigger add WORKFLOW` | run a workflow on its `trigger` schedule |
| `yok trigger list`, `fire NAME`, `log NAME`, `rm NAME` | manage schedules. `--project NAME` for another project's. |
| `yok project add [NAME]` | add this repository. `--git URL` clones one, `--path DIR` uses another folder. |
| `yok project list` | the repositories the server knows. `--json`. |
| `yok project rm NAME` | forget one. `--force` also deletes its runs, and its folder if yok cloned it. |
| `yok login --server URL` | sign in to a shared server |
| `yok logout` | sign out |
| `yok --remote COMMAND` | run a command on that server |

## Open an agent by hand

`yok claude`, `yok codex` and `yok pi` open a normal session with yok's skills loaded.

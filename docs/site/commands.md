# Commands

`yok COMMAND --help` prints every option. Where a command takes `[NAME]`, that is the run's name in this repository, and `--run-id ID` works instead.

## Runs

| Command | What it does |
|---|---|
| `yok run WORKFLOW` | start a run |
| `yok ls` | list runs, newest first, from every project |
| `yok view [NAME]` | open a run's page, or the list of runs |
| `yok attach [NAME]` | enter the agent's terminal. Leave with `Ctrl-b`, then `d`. |
| `yok resume [NAME]` | bring back a run whose session is gone |
| `yok retry [NAME]` | run a failed step again. `--answered` when it needed a person. |
| `yok stop RUN` | end a run that is still going |
| `yok rm RUN` | delete a finished run and its `.yok` folder |
| `yok pack [NAME]` | zip a run's `.yok` folder, to share it |

### Options of `yok run`

| Option | What it does |
|---|---|
| `--prompt TEXT` | the task |
| `--input KEY=VALUE` | any other input. Repeat it for more. |
| `--name NAME` | the run's name |
| `--no-attach` | stay in your own terminal |
| `--no-open` | do not open the browser |
| `--interaction false`, `--learning false` | [policies](./config-file.md#policies) for this run |
| `--config FILE` | use another config file |
| `--project NAME` | run in another project the server knows |

### Options of `yok ls`

`--status blocked,failed`, `--project NAME`, `--limit N`, `--all`, `--json`.

## Setting up

| Command | What it does |
|---|---|
| `yok init` | set up this project. `--agent codex` uses Codex. |
| `yok doctor` | check your machine and project. `--workflow NAME` adds that workflow's checks. |
| `yok verify WORKFLOW` | check a workflow file |
| `yok types` | give your editor the types for your own TypeScript steps |
| `yok orchestrate workflows` | list every workflow you can run |

## yok itself

| Command | What it does |
|---|---|
| `yok update` | get the newest version |
| `yok plugin install` | put yok's skills back into your agents |
| `yok server status`, `restart`, `stop`, `start` | manage the local server. Stopping it does not end your runs. |
| `yok uninstall` | remove yok's data and skills from this machine |

## Schedules, projects and shared servers

| Command | What it does |
|---|---|
| `yok trigger add WORKFLOW` | run a workflow on its `trigger` schedule |
| `yok trigger list`, `fire NAME`, `log NAME`, `rm NAME` | manage schedules |
| `yok project add`, `list`, `rm NAME` | the repositories the server knows |
| `yok login --server URL` | sign in to a shared server |
| `yok logout` | sign out |
| `yok --remote COMMAND` | run a command on that server |

## Open an agent by hand

`yok claude`, `yok codex` and `yok pi` open a normal session with yok's skills loaded.

# Stack Up

**Read this when:** Step 1 takes stock of access (*Taking stock of access*, on every round), brings up the stack
from the config's `environments` block, and again at teardown.

**Contents:**

- Taking stock of access
- Pick the entry
- The surface
- The steps
- Fill the placeholders
- Seeding

## Taking stock of access

1. **List what the round needs**, from the scope, the plan's scenario rows, the environment entry and the stack
   skill:
   - the tools: `bun` for the `report-media` script on every round; on a feature with a screen, the entry's
     driver (`agent-browser` on a browser walk, `agent-device` on a device walk) and `ffmpeg`; and
     `agent-browser` and `ffmpeg` for a plan with an e2e test that drives a CLI, to draw its terminal video;
   - every key and secret the stack and its services read;
   - every account a scenario signs in as;
   - a signed-in session on each third party's screen a scenario reads;
   - every device the entry names.
2. **Match each need to what you already hold.** Look in the environment entry, the project's env files, the
   shell's environment, the stack skill and `CLAUDE.md` for keys and accounts. Check that each key is set
   without printing its value. Check each saved sign-in still holds, as item 1 of the
   sign-in steps in `driving-the-browser.md` says.
3. **Ask the user once for everything still missing**, in one message: name each missing item and the
   scenarios that wait on it. A key or a password is never pasted into the chat; ask the user to put it where
   the stack reads it, naming the variable and the file, and to reply once it is there. For a third party's
   sign-in, ask whether they will sign in when Step 2 shows them the browser. Ask through your own question tool
   when you have one; running as a subagent, send the question to the agent that started you, and wait for its
   answer. With the run's `interaction` policy off, ask only for what a person alone can supply, and only
   once: first run `yok orchestrate allow-question --run RUN --reason TEXT`, the reason naming each missing
   item, then ask in one question call. Running as a subagent, send the question to the agent that started you;
   it opens the question. What you can settle without a person, settle in SKILL.md's Step 1, item 4.

## Pick the entry

`environments.entries` maps an entry name to its steps. The `environment` variable names the entry; `default`
means the one `environments.default` names. When the variable names an entry the block lacks, stop: return
`BLOCKED` with a `reason` opening `no-infra:` that names the requested entry and lists the ones that exist.

## The surface

Three fields beside the steps say what the entry drives. `platform` is `web`, `ios` or `android`; absent means
`web`. `app` is the app id the device opens (the iOS bundle id or the Android package), required on `ios` and
`android`. `devices` is an optional list of device names as `agent-device devices` prints them; the first is
the main walk and each later one replays every flow, and with no list the walk runs on whichever device is
booted. **An entry whose platform is `ios` or `android` is a device walk; a `web` entry is a browser walk.**
One entry is one platform; a project that ships both declares two entries.

## The steps

An entry maps a step name to one command. The names below are the usual ones; an entry may leave any out or add
its own, whose name says what it does. On a device walk the same names cover the app: `stackUp` builds, installs
and runs it on the device beside any services it needs, `stackStatus` says whether it is installed and running,
and `stackDown` uninstalls it.

| Step | What it does |
|---|---|
| `stackStatus` | reads whether the stack is up, with no side effects |
| `stackUp` | creates or updates the stack |
| `stackWait` | blocks until the stack is live or failed |
| `stackUrls` | prints where each service is reached |
| `servicePort` | prints one service's port |
| `seed` | creates the accounts and records the scenarios start from |
| `auth` | gives the browser or client a signed-in session |
| `stackDown` | releases the stack; on a device, uninstalls the app |

Run them in this order: `stackStatus`, then `stackUp` only for what is not already up, then `stackWait` (with no
`stackWait`, poll `stackStatus`), then `stackUrls`, `seed` and `auth`. The base URL comes from `stackUrls` or
`servicePort` output, never from an assumed port. A step that blocks for minutes runs in the background while you
read code, and you check its output before the first walk. At teardown, `stackDown` releases only what this
round brought up.

On a device walk, three more rules:

1. **One session per device.** Before the first step, export `AGENT_DEVICE_SESSION` as `RUN-DEVICE`, where
   DEVICE is the device name in kebab-case (`RUN` alone when the entry lists no devices), so an app a step opens
   lands in the session every later command on that device names.
2. **`stackUp`, `stackStatus` and `stackDown` run once per listed device**, with `{DEVICE}` filled with that
   device's name; a command with no `{DEVICE}` runs once. The other steps run once.
3. **Open the app on each device once the steps are done**, with
   `agent-device open APP --platform PLATFORM --device "DEVICE" --relaunch` (no `--device` when the entry lists no
   devices), filled from the entry's fields and with that device's session exported. It returns the first screen
   and binds the device. Read each bound device's name and OS version from `agent-device devices --json`; its
   recordings and the return name them.

A step that exits non-zero is retried once when its output says the failure was transient. A stack that still
will not come up is SKILL.md's `no-infra:` block, its `reason` quoting the command as it ran.

## Fill the placeholders

A command is a template. Fill every placeholder before running it; a brace or bracket must never reach the shell.

| Form | Meaning | Example template | Runs as |
|---|---|---|---|
| `{NAME}` | exactly one value | `up {BRANCH}` | `up feat-auth` |
| `{NAME...}` | one or more values, space separated | `up {SERVICE...}` | `up api web` |
| `[...]` inside braces | an optional part of each value | `{REPO[@REF]...}` | `api web@main` |
| `[...]` outside braces | a segment included only when the run needs what it carries; the brackets go | `up [--seed-demo]` | `up` or `up --seed-demo` |

Where the values come from:

- `BRANCH` is the input's `workspace.branch`; without a workspace, the current checkout's branch.
- `DEVICE` is one name from the entry's `devices` list, and the command runs once per name.
- Every other name is the project's. Its extension to this reference, below when it has one, says what each name
  and optional segment means and when to use it; it wins over the defaults here.
- With no extension rule for a name, choose from what this run changed: the repos in `workspace.repos`, the
  services or packages the diff touches. Leave an optional part or segment out unless the task or the diff needs
  it.

Record each command exactly as it ran, placeholders filled, in the return's environment findings.

## Seeding

Every scenario's fixtures exist, and its session is authenticated, before it is driven. Beyond
what the environment's `seed` step covers, write fixtures through the product's own API, and go to the
datastore only for what the API cannot express. Name each fixture uniquely and touch only what you created. A
seeded record stands in for what the real source would have produced.

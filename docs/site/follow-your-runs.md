# Follow your runs

A run keeps going whether you watch it or not. There are four ways to keep up with it.

| Way | Best for | Command |
|---|---|---|
| [In the browser](#in-the-browser) | seeing every run, and what needs you | `yok view` |
| [Inside the agent](#inside-the-agent) | watching it work, and talking to it | `yok attach RUN_NAME` |
| [From the command line](#from-the-command-line) | a quick check | `yok ls` |
| [In your team chat](#in-your-team-chat) | hearing from yok, without looking | none; set it up once |

## In the browser

```sh
yok view              # Runs: every run, from every project
yok view RUN_NAME     # one run
```

![yok's Home page: a box to start a run, the runs that need you, and the runs that are working](./public/screenshots/dashboard.png)

**Home**, **Runs**, **Automations** and a run's own page update by themselves, so you can leave one open. The menu shows which version of yok is running, folds to its icons with **Collapse**, and turns every page light or dark with **Light mode** or **Dark mode** (on a phone, the icon at the top right). Until you press it, yok follows your computer's setting; your choice is kept in this browser, and pressing back to the computer's own setting makes yok follow it again. The menu has five pages:

| Page | What it is for |
|---|---|
| **Home** | start a run, and see which runs need you and which are working |
| **Runs** | every run, newest first, 20 to a page. Press **Started** or **Duration** to sort by it, and again to turn the order round |
| **Automations** | your [schedules](./schedules.md), with their next run and last result |
| **Integrations** | whether GitHub, Bitbucket and Slack are connected |
| **Settings** | your account and access tokens; only on a [shared server](./shared-server.md) |

**Needs you** on Home lists only your own runs, and each has a button that opens what it waits for. A run that waits out a usage limit is not there. It is under **Working now**, with the time it goes on.

**Runs** opens on the person and the project you picked last in this browser, and **Automations** on the same project. Pick **Everyone** or **All projects** to see all of them again.

On **Runs**:

- **To find a run,** press `/` and type part of its name, prompt or project. Or pick a status, a person or a project.
- **To send someone what you see,** copy the page's address, which holds the filters and the sort. With at least one of those in it, it opens the same for them, whatever they picked themselves. Without any, it opens on their own person and project.
- **To see what holds one up,** read its status: **Blocked** waits for you, and **Paused** goes on by itself. The line under it says the stage. Press **Blocked: Approval** to open the file.
- **To bring one back,** press **Retry** on a failed run, or **Resume** on a cancelled one.
- **To move to your terminal,** open the run and press its id on **Overview**, then paste. You get the right command for its state: attach, resume or retry.

### One run

Press a run's name to open its page. The top shows its status, how long it took, and a link to each pull request. When it started is on **Overview**. A run that needs you also says what it waits for, with a button that goes there unless that is its merge. On a small screen, the top shrinks to one line over the tabs as you scroll.

The status is one of these:

| Status | What it means |
|---|---|
| **Running** | the agent works, on the step named beside it |
| **Blocked** | it waits for you: to approve a file, to answer a question, or to look at an agent that is stuck or hit an error |
| **Waiting for merge** | its work is done, and its pull request waits for you: [merge it, or comment on it](./life-of-a-run.md#while-it-waits-for-the-merge) |
| **Paused** | it waits out a usage limit, and goes on by itself |
| **Failed**, **Cancelled** | it stopped, at the step named beside it |
| **Pending review** | it is finished, and a pull request of it is still open |
| **Merged** | it is finished, and its pull requests are in |
| **Done** | it is finished, with no pull request to follow |

Beside each open pull request stands what holds it back: a check that failed or still runs, a conflict, a missing review. When nothing does, it says **Ready to merge**. yok asks GitHub for this once a minute, and again as you come back to the page; for Bitbucket, you get the link alone.

Below that are its tabs:

| Tab | What it shows |
|---|---|
| **Overview** | the step the run is on, how long ago the agent last did something, the step that ended last, and what the run changed in each repository, which leaves out what a pull request held before the run. Press a repository to see its code. Once the run is over, it shows what came of it, or why it stopped. Below are its prompt, its branch and [worktree](./what-a-run-can-touch.md), who started it and what it cost. Press the button beside the branch or the worktree to copy it. A worktree that was deleted is crossed out. |
| **Activity** | the run's story, live. Each step is a box with its time and summary, and a loop has one for each round. Press a box to see what happened in it: what the agent said of its progress, questions and answers, comments, model changes, usage limits, and work yok sent back. The steps still to come stand at the end. [See below](#read-the-activity). |
| **Terminal** | the agent's own screen, while its session is open |
| **Artifacts** | the documents it wrote, to [comment on and approve](./comment-and-approve.md). One shows as a **Draft** while its step still writes it. The main ones are on top; **Internal files** holds the rest, by step. **1 open** marks a file with a comment that waits for an answer. |
| **Sessions** | everything the agent said and did, each agent in a colour of its own, and what each session cost. A subagent's report stands where it came back. Tick **Tool calls and system lines** to see those too, or search for a word in all of it. **Shorten all** leaves the first lines of each message. |
| **Code** | the code. [See below](#watch-the-code). |

### Read the activity

- **Now** stands on top while the agent's session is open: the last thing the agent said and, for Claude, the command it runs, when the agent described it. It is read from the agent's log as it happens and is not kept, so it goes when the run ends or waits for its merge.
- **A closed box** of a step at work shows the last progress the agent reported, and how long ago.
- **The colours:** green is a start or an end, red is something that failed, was cut off or is stuck, and everything else has the colour of the text. A review that asked for changes ended, so it is green.
- **Amber** means the run needs you: "Waiting for your answer" or "Waiting for your approval", and for how long. It goes once you act. A comment on a document that waits for approval counts too: the amber comes back when the agent has dealt with it and still needs your approval.
- **Show more** opens the rest of a long comment or reply.

### Answer the agent's question

When Claude asks something, **Overview** shows a form with every question and its choices. Pick one, or several where the question takes them, or press **Something else** and write your own answer. Several questions stand in tabs: **Next question** goes to the next one without an answer, and you can go back and change any of them. Nothing is sent until you press **Send answer**, or **Send answers** for several. The question stays open in the terminal too, and the first answer counts, wherever it was given. **Just answered** then shows what the agent was told, until the step ends or it asks again.

In a run with a [question time limit](./unattended-runs.md#don-t-let-a-question-hold-up-the-night), the form says when yok will reply if nobody answers. **Activity** then shows that reply.

The form shows only while Claude waits for an answer from the page. Codex and Pi do not, and neither does Claude once a question has been open for a week: answer those in the **Terminal** tab.

### Comments beside every tab

The comments panel stands beside every tab: your comments and the agent's answers, and a box to [ask it something](./comment-and-approve.md#ask-a-question). Press **»** at its top for more room. A strip stays at the right edge, with the number of open comments and a dot when a new answer comes. Press it to open the panel again. Drag the panel's edge to change its width, and double-click the edge to reset it. On a phone, press the **Comments** button at the bottom.

### Watch the code

**Code** always shows the run's own copy of your code, while the agent works and after there is a pull request, one repository at a time. yok looks for new changes every 30 seconds while the run's page is open; press **Refresh** to see them at once. You can only read the code here. To ask for something else, [tell the agent](./ask-for-changes.md#while-it-is-building).

Each changed file has two tabs. **Changes** has arrows that open 20 more lines around a change, and **Whole file** has every line, with the changes still marked. The list beside the code holds every file: **Changed** keeps to those the run changed, and **All files** shows the rest too. A file with no changes opens as it is.

The box over the list searches all of them. File names that hold your words show as you type, and lines of code a moment later. **Aa** counts capitals, and **.\*** reads your words as a regular expression.

Press **+** beside any line to ask the agent about it. Once there is a pull request, you can also write to your team there, on the lines of a change that GitHub has.

A new file that git ignores never shows here. yok lists a file that may hold secrets, such as `.env`, and shows its change, but does not open, preview or search it.

Pictures, videos, sound and PDFs show as they look. A picture or video that changed stands beside what it was before. A Markdown, JSON or SVG file has two buttons on its header: **Preview** shows the finished page, a tree you can open and close, or the picture, and **Raw** shows its lines, with the two tabs and the **+** to comment. Markdown and JSON open on **Raw**; so does an SVG with comments on its lines. A file kept in Git LFS says so, as yok does not open it. Any other file that is not text has a **Download** link.

**Commits**, beside the code, lists the commits of the run's branch, the newest first, 20 to a page. An arrow marks a commit with more to its message: press it to read the rest. The button beside a commit's id copies the whole id. Until there is a pull request, a line on top says how many changed files are not committed yet.

Once a repository has a pull request on GitHub, its description, checks and comments stand around the code, with a button to merge it. The code shows at once, and the rest joins it when GitHub answers. When GitHub cannot be read, the reason stands over the code. The code stays the run's own: a file that differs from the pull request is marked **not pushed**, and a line on top counts them. Merging takes what is on GitHub, and says so when something here would be left behind. Each pushed commit with more to its message also has a link to GitHub. A run that opened several shows a card for each: press one to see its code, and merge each one separately. Drag the edge of the file list to make it wider. For Bitbucket, you get a link to the pull request. When the run's copy was removed, the tab shows its last pushed commits.

### Merge a pull request

Press the merge button on the **Code** tab. yok asks GitHub at that moment whether the pull request can go in. When it cannot, the box says why: a missing review, requested changes, a branch behind its base, or a rule of the repository. GitHub needs a few seconds after the base branch changed; until then the box says **Checking…**. If GitHub gives no answer in 20 seconds, you can try anyway.

A pull request with conflicts has no merge button. In its place, **Resolve conflicts** starts a [pr-fix](./ask-for-changes.md#many-comments-or-a-conflict) run that merges the base branch, resolves the conflicts, runs the checks and pushes as you. It leaves out pr-fix's design, planning, review and qa. While that run works, a link to it stands there, and the merge button comes back once the conflicts are gone. You cannot start it while the run whose page you are on still works, since both would change one branch.

## Inside the agent

Each run has a real session of your coding agent. Step into it with:

```sh
yok attach login-email-case
```

You see what you would see if you had started the agent yourself. Claude Code:

![A run inside Claude Code: the agent writes a test, and the bottom line shows the step and progress](./public/screenshots/terminal-claude.png)

Codex:

![The same run inside Codex](./public/screenshots/terminal-codex.png)

With Claude Code, the bottom line is yok's: the step it is on, how many are done, and how full the agent's memory is.

- **To talk to it,** type, as in any session.
- **To leave,** press ``Ctrl-\`` (Control and backslash). The run keeps going. Do not type `/exit`: that closes the agent.

The run's page has the same screen in its **Terminal** tab. The session closes when the run finishes; [`yok resume`](./get-a-run-going-again.md#its-terminal-is-gone) opens it again. It also closes while the run waits for its pull request to be merged, and yok opens it again when there is work to do.

## From the command line

```sh
yok ls
```

![The yok ls command, listing four runs with their status and steps](./public/screenshots/terminal-ls.png)

Narrow it down:

```sh
yok ls --status blocked           # waiting for something
yok ls --status running,blocked   # everything not finished
yok ls --project api              # one project
yok ls --all                      # not only the newest 20
yok ls --json                     # for a script
```

[What each status means](./life-of-a-run.md#statuses).

## In your team chat

Connect Slack once, and yok writes to you. Each run gets its own thread:

![A thread for one run: it started, asked a question, wanted an approval, and finished with a pull request](./public/screenshots/team-chat.png)

It mentions you when it needs you, and when a run finishes or fails. You answer in yok, not in Slack.

[How to set it up](./team-chat.md).

## When a run needs you

A run that says `Waiting for merge` has done its work: [review its pull request](./life-of-a-run.md#while-it-waits-for-the-merge), and merge it or comment on it. `yok ls` says `Waiting for merge` too, and `yok ls --status blocked` lists it.

If a run is `blocked` or `failed`, or says `running` but nothing happens, see [Get a run going again](./get-a-run-going-again.md).

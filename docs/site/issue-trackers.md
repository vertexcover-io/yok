# Issue trackers

Connect Linear or Asana, and you can give yok a ticket in place of a long prompt.

## Connect one

Put its key in `.env` at the root of your project:

| Tracker | Key |
|---|---|
| Linear | `LINEAR_API_KEY` |
| Asana | `ASANA_API_KEY` |

Create the key in your tracker's own settings, and never commit `.env`.

## Use it

```sh
yok run task --prompt "https://linear.app/acme/issue/ENG-123"
yok run task --prompt "work on ENG-123"
```

yok reads the ticket's text, comments and useful files, and makes that the task. If the ticket is not clear, add your own words to the prompt.

**It worked when** the first step names the ticket's title. If it stops on a missing key, the key is not in `.env`.

> [!NOTE]
> yok only reads tickets. It does not change their status or comment on them.

## Use another one, such as Jira

You can teach yok a new tracker with one file and a small script.

**1.** Write a page that tells the agent how to read one ticket, such as `yok/trackers/jira.md`. Copy the shape of [the demo one](https://github.com/vertexcover-io/yok/blob/main/demo-workflows/references/demo-tickets.md), which comes with [its script](https://github.com/vertexcover-io/yok/blob/main/demo-workflows/scripts/demo-tickets.ts).

**2.** Add it in `orchestrate.config.yaml`. The description tells yok which tickets it is for:

```yaml
extensions:
  ticket-fetcher:
    references:
      jira:
        add: yok/trackers/jira.md
        description: Jira tickets, from acme.atlassian.net links or keys like SHOP-123
```

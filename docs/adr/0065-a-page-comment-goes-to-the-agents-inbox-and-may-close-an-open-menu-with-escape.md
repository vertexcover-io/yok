---
status: active
date: 2026-12-31
source: yok run socket-comments (task, and the design review of 2026-12-31)
tags: [harness-server-to-session, event-store, viewer]
---

# A page comment goes to the agent's inbox, and may close an open menu with Escape

## Context and Problem Statement

A comment typed into an agent's terminal waits outside for as long as a menu is open or the input box holds text, even when it says the menu's choice no longer matters. ADR 0005 rejected Escape from the server, because it can cancel a choice a person is making.

## Considered Options

- The session's inbox socket, and one Escape in tmux when a small model says the comment makes the menu pointless
- The inbox socket, and a waiting `PermissionRequest` hook that denies the question or permission prompt
- The inbox socket alone: a comment waits until a person answers the menu

## Decision Outcome

The inbox socket with one Escape, because one path serves every menu of every agent, while a hook covers only Claude's questions and permission prompts and adds an idle process beside each. Claude's own socket is reported by its SessionStart hook; yok's pi extension opens one for pi; Codex, whose app-server is experimental, has the comment typed. Typing also serves a session whose socket fails, and a Claude session that bypasses permission prompts. It clears the input box first, so a draft there is lost, and it needs to see the input box.

yok does not parse menus. A provider only says what its input box holds, or that none shows. Unless the box is empty, one path for every agent gives the model the whole visible screen, and the model says whether a menu is open, copies its lines, and answers cancel or wait. Three parsers, one per agent, missed menus over a draft and in a short terminal, and each new agent version could break them.

The model is not trusted with a key press. Code presses Escape once, only when the lines the model copied were on the screen it read, are not the draft, and are still on a fresh screen unchanged. Anything unclear is wait. For a comment on the inbox, the menu must also have been open when the comment was sent, or yok could close a question the agent asked because of it. The server records `agent.menu.cancelled` with the menu's text and the reason once it sees the menu gone, which also closes the run's question.

## Consequences

A comment sent over a draft costs a call to the small model, also when no menu is open. Claude's own hint in an empty box counts as a draft there. Apart from the usage-limit menu's own answer, this Escape is the only key the server sends to a menu, and a person's answer still goes only through ADR 0061's hook. A person who answers in the instant before the Escape has the agent's next work interrupted, and the socket's message format, which Claude Code does not document, can change with an update.

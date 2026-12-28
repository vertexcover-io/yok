---
status: active
date: 2026-12-25
source: owner's decision while making yok public
tags: [harness-cli, release-pipeline]
---

# npm is the only way to install and update yok

## Context and Problem Statement

yok could be installed with `install.sh`, Homebrew or npm, and `yok update` and `yok uninstall` had a path for each. 0003 set npm aside so that a user needed no node, but the npm packages now carry the same compiled binary, and Claude Code and Codex users usually have npm already.

## Considered Options

- npm only
- Keep `install.sh` and Homebrew beside npm

## Decision Outcome

Chosen: npm only, because one path is one thing to document, test and repair. The Homebrew formula never reached the tap, and `install.sh` needed a GitHub login. `yok update` runs `npm install -g @vertexcover/yok`, and `yok uninstall` removes yok's data and names the npm command that removes the binary.

This replaces only 0003's choice of installer. yok is still one compiled binary with a plugin at the same version, and still assumes no bun, node or source file at run time.

## Consequences

Node is needed to install yok, not to run it.
A copy installed with `install.sh` no longer updates itself; it is reinstalled with npm.
Releases still carry the binaries and `checksums.txt`: the release checks compare the npm binary with them.

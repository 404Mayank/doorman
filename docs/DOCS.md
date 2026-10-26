# Docs — Navigation Hub

> Source of truth for where things are and for current state. Not auto-loaded: the auto-loaded entry file is [AGENTS.md](../AGENTS.md), and detail lives in the topic docs.

## Before you start

| Situation | Read first | Why |
|:---|:---|:---|
| Designing or building anything | [gotchas.md](./gotchas.md) | Verified sudo and mod-API behavior the design relies on (`DISPLAY` and askpass, no `Input` on mobile, no npm imports) |
| Changing a design choice | [decisions.md](./decisions.md) | Agreed decisions, open proposals and rejected options |
| Using cc-askpass ideas | [conventions.md](./conventions.md) | Reference only, not a base |

## Current state

Design stage. Nothing is built, and the folder isn't a git repo yet.

Awaiting the user: proposals P1–P4 and open item D8 in [decisions.md](./decisions.md#open). [spec.md](./spec.md) still describes the 2026-10-25 flow where they differ.

Checks still to run against the real thing:
- Whether sudo's credential cache carries over between separate Bash calls. With no tty, the cache is probably keyed to the parent process, so each call would be separate **(unverified)**. This test needs the user to type their password once.
- Whether `PATH` set through `$.env.set` reaches Bash commands (P3).
- Whether the gate's `ask`, or a doorman pane, appears and can be answered in Remote Control.
- Whether a real background subagent that hits the gate is denied rather than left as a stuck dialog.
- Whether a hot reload mid-request, or a helper killed mid-wait, leaves no stuck pane.

Planned build order:
1. Scaffold `.claude-plugin/plugin.json` and `hooks/hooks.json` (`{ "modules": ["./register.tsx"] }`), plus a LICENSE.
2. The classifier and the `tool.check` hook, tests first. Test table: `sudo`, `/usr/bin/sudo`, `sudo -n`, pipes, subshells, `echo "sudo"`, `su`/`pkexec`/`run0`/`doas`, subagent callers.
3. The helper, listener and pane.
4. The status protocol, timeout and deny-with-note, tests first.
5. `claude plugin validate`, `tsc -p`, `claude plugin test`.

Later: `allowSubagents`; a FIDO key (`pam_u2f`) so no password is typed; phone approval through a root helper service.

Install route for others: a marketplace in this repo (`.claude-plugin/marketplace.json`). For development, use `claude --plugin-dir <repo>`.

## The docs

| Doc | What it is | Authoritative for |
|:---|:---|:---|
| [AGENTS.md](../AGENTS.md) | Auto-loaded entry file | Entry point, guardrails |
| [DOCS.md](./DOCS.md) | This hub | Discoverability, current state, build order |
| [spec.md](./spec.md) | Behavior spec | Gate, pane flow, reply protocol, options, security model |
| [decisions.md](./decisions.md) | Decision record | Agreed and open decisions, proposals, rejected options |
| [gotchas.md](./gotchas.md) | Verified facts | sudo/askpass behavior, machine facts, mod-API limits |
| [conventions.md](./conventions.md) | Working rules | Use of cc-askpass, verifying against the Claude Code docs |
| [context/research.md](./context/research.md) | Context material (2026-10-25) | Goal, prior art, cc-askpass code map, dev-machine survey |
| [context/design-2026-10-25.md](./context/design-2026-10-25.md) | Context material: the original `SPEC.md`, kept as written | Nothing; superseded by the docs above |

## Read order

1. AGENTS.md (already loaded)
2. This file
3. gotchas.md, then decisions.md, then spec.md

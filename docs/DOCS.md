# Docs — Navigation Hub

> Source of truth for where things are and for current state. Not auto-loaded: the auto-loaded entry file is [AGENTS.md](../AGENTS.md), and detail lives in the topic docs.

## Before you start

| Situation | Read first | Why |
|:---|:---|:---|
| Designing or building anything | [gotchas.md](./gotchas.md) | Verified sudo and mod-API behavior the design relies on (`DISPLAY` and askpass, no `Input` on mobile, no npm imports) |
| Changing a design choice | [decisions.md](./decisions.md) | Agreed and replaced decisions, rejected options |
| Using cc-askpass ideas | [conventions.md](./conventions.md) | Reference only, not a base |

## Current state

Build steps 1–3 are done: scaffold, classifier (a strict recognizer since 2026-10-28, D19), gate and the Bash-call recorder. End-to-end check in a live auto-mode session (2026-10-28): `echo sudo` and a git commit message containing sudo ran normally; `su --version` and `run0 --version` were denied with the redirect to sudo; `sudo --version` went to the auto-mode classifier, which allowed it. D21 stays off (`IS_ARMED` in `hooks/register.ts`) until the listener and shim exist. Next: build step 4 (listener, shim, helper).

The design in [spec.md](./spec.md) is agreed (decisions D15–D22).

Checks still to run against the real thing:
- Whether matching a top shell's cmdline to the recorded Bash call is reliable (D18). Distinct shell pids per call are verified.
- How `approver: 'host'` surfaces (desktop app, SDK) behave; the gate denies sudo there for now.
- Whether a sudo that skips the shim and is denied at the helper is recorded by `faillock`.
- How often the auto-mode classifier blocks mixed or non-strict commands that contain sudo (D21's cost).
- Whether a doorman pane or `$.ui.ask` appears and can be answered in Remote Control.
- Whether a real background subagent's Bash call carries `agentId` and no `approver`, so the gate denies it.
- Whether a hot reload mid-request, or a helper killed mid-wait, leaves no stuck pane.

Planned build order:
1. Scaffold `.claude-plugin/plugin.json` and `hooks/hooks.json` (`{ "modules": ["./register.tsx"] }`), plus a LICENSE.
2. The classifier, tests first (`tests/classify.test.ts`).
3. The gate and the call recorder, with subagent and no-approver cases.
4. The listener, the shim and the helper, with their request and reply protocol.
5. The prompt pane: approval per run, password, deny with a note, timeout, remembering, the faillock check.
6. `claude plugin validate`, `tsc -p`, `claude plugin test`.

Later: `allowSubagents`; a FIDO key (`pam_u2f`) so no password is typed; phone approval through a root helper service.

For development, run `claude --plugin-dir /home/zyrus/Desktop/Projects/doorman` in a second terminal. The "term use" peer session can drive one, and it never types a password. The install route for others (a marketplace in this repo) is set up when the mod is shared.

## Find by task

| You need to… | Read | Code |
|:---|:---|:---|
| Change what counts as sudo, or as sudo-only | spec.md § Classifier, decisions.md D19, D21 | `hooks/classify.ts`, `tests/classify.test.ts` |
| Change what the gate denies or allows | spec.md § Gate | `hooks/gate.ts`, `tests/gate.test.ts` |
| Add or wire a hook | spec.md § Pieces | `hooks/register.ts` |
| Run the checks | gotchas.md § Mod API | from the repo root: `claude plugin validate .`, `claude plugin test .`; `tsc` through a scratch tsconfig until the mod has loaded once |

## Key code

| Module | Location | Purpose |
|:---|:---|:---|
| `classify` | `hooks/classify.ts` | Strict recognizer: privilege commands found, `isSudoOnly` |
| `decideBefore`, `decideAfter` | `hooks/gate.ts` | The gate's pure decisions |
| `register` | `hooks/register.ts` | Wires `tool.check` and the `tool.call` recorder; `IS_ARMED` switches D21 |

## The docs

| Doc | What it is | Authoritative for |
|:---|:---|:---|
| [AGENTS.md](../AGENTS.md) | Auto-loaded entry file | Entry point, guardrails |
| [DOCS.md](./DOCS.md) | This hub | Discoverability, current state, build order |
| [spec.md](./spec.md) | Behavior spec | Gate, pane flow, reply protocol, options, security model |
| [decisions.md](./decisions.md) | Decision record | Agreed and replaced decisions, rejected options |
| [gotchas.md](./gotchas.md) | Verified facts | sudo/askpass behavior, machine facts, mod-API limits |
| [conventions.md](./conventions.md) | Working rules | Use of cc-askpass, verifying against the Claude Code docs |
| [context/research.md](./context/research.md) | Context material (2026-10-25) | Goal, prior art, cc-askpass code map, dev-machine survey |
| [context/design-2026-10-25.md](./context/design-2026-10-25.md) | Context material: the original `SPEC.md`, kept as written | Nothing; superseded by the docs above |

## Read order

1. AGENTS.md (already loaded)
2. This file
3. gotchas.md, then decisions.md, then spec.md

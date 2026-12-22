# Docs — Navigation Hub

> Source of truth for where things are and for current state. Not auto-loaded: the auto-loaded entry file is [AGENTS.md](../AGENTS.md), and detail lives in the topic docs.

## Before you start

| Situation | Read first | Why |
|:---|:---|:---|
| Designing or building anything | [gotchas.md](./gotchas.md) | Verified sudo and mod-API behavior the design relies on (`DISPLAY` and askpass, no `Input` on mobile, no npm imports) |
| Changing a design choice | [decisions.md](./decisions.md) | Agreed and replaced decisions, rejected options |
| Using cc-askpass ideas | [conventions.md](./conventions.md) | Reference only, not a base |

## Current state

v1 is built (2026-12-22, version 0.1.0): approval, the password pane, remembering, the lockout rules, the keyring option (D16), sudo for subagents (D5), background calls (D34) and packaging. An Opus security review's findings are fixed (D31 to D34).

What the user asked of v1 (2026-12-22): "make sure its use is generilzable across at the very least across linux platforms running CC so other people can use it when released", with at most 3 distros tested. The GitHub repo is private for now. The desktop app and VS Code are left out for now: "say so in readme that this has only been tested in CLI claude code, maybe in the future" (2026-12-22).

**How it was checked:**

| What | How | Last run |
|:---|:---|:---|
| Real Claude Code, sudo and PAM on Ubuntu, Fedora and Arch: right and wrong passwords, timeouts, last try, lock, background calls, `!` commands, long commands, symlinked plugin | `sh tests/e2e/run.sh` (123 checks) | 2026-12-22, 2.1.355 |
| In a terminal with a real model, no password typed: approve, deny, deny reason, Esc, both timeouts, interrupt at the password pane, background, subagents with the option off and on, a subagent asking while the main session is idle, parallel calls, narrow terminal | by hand in tmux | 2026-12-22, 2.1.355 |
| With the user's password: typed, remembered, wrong then right, a thief on the reply FIFO, the canary reaching no file, Remote Control on Android | by hand | 2026-10-30, 2.1.312 |
| With the user's password on v1: typed, remembered, two wrong ones stopped, then accepted; the keyring option (saved, and read by a new session) with gnome-keyring; approving from the phone | by hand | 2026-12-22, 2.1.355 |
| Installing from a local folder and from the private GitHub repo | by hand | 2026-12-22 |

**Still open:**
- Seen once on 2026-12-22 and not maintained:
  - Alpine: every password is refused, since busybox `find` has no `-lname` for the holder check (from the code; Claude Code wasn't run there).
  - Debian 13: worked, but a user's `PATH` lacks `/usr/sbin`, so `faillock` wasn't found. `lockNow` adds it since, not rerun there.
  - openSUSE Tumbleweed: sudo asks for root's password by default, which the pane doesn't say, and `faillock.conf` is in `/usr/etc/security`, which doorman doesn't read. Claude Code wasn't run there.
- How often the auto-mode classifier blocks mixed or non-strict commands that contain sudo (D21's cost).
- A hot reload in the middle of a request. Request numbers restart then, so an old dialog could miss its "ended" line **(unverified)**.
- "N more sudo request(s) wait": tests only. Live, the second request came after the dialog was drawn, and a dialog is never redrawn.
- A way to close a leftover approval dialog: [anthropics/claude-code#106162](https://github.com/anthropics/claude-code/issues/106162) was closed as stale on 2026-12-10, so it needs a new issue.
- Whether to tell Claude, through the system prompt, never to read doorman's FIFOs. That reverses D12, and it wouldn't stop a program that means to (spec § Security model).

**Before going public:** upload `assets/logo/social-preview.png`, and decide whether old commits, which still hold details of the dev machine, get rewritten or the repo starts fresh. claude.ai's plugin directory refuses plugins with files in `bin/`.

**CI** (`.github/workflows/`): `ci.yml` runs everything but the containers on each push and pull request, and releases a new `version` from `main`. `e2e.yml` runs the container tests when the code changes, and weekly against the newest Claude Code.

**Later:** a FIDO key (`pam_u2f`) so no password is typed; phone approval through a root helper service.

For development, run `claude --plugin-dir <repo>` in a second terminal.

## Find by task

| You need to… | Read | Code |
|:---|:---|:---|
| Change what counts as sudo, or as sudo-only | spec.md § Classifier, decisions.md D19, D21 | `hooks/classify.ts`, `tests/classify.test.ts` |
| Change what the gate denies or allows | spec.md § Gate | `hooks/gate.ts`, `tests/gate.test.ts` |
| Change how a sudo request is approved | spec.md § Approval, § Verification | `hooks/broker.ts`, `tests/broker.test.ts`; wiring in `hooks/register.ts`, `tests/register.test.tsx` |
| Change what the shim does with sudo's options | spec.md § Shim | `hooks/shim-plan.ts`, `hooks/sudo-options.ts`, `tests/shim.test.ts` |
| Change the request protocol or the scripts | spec.md § Request protocol | `bin/`, `tests/shell/run.sh` |
| Change the lockout check | spec.md § Password, gotchas.md § pam_faillock | `hooks/faillock.ts`, `tests/faillock.test.ts` |
| Change the approval dialog, the password pane or the band | spec.md § Prompts | `hooks/pane.tsx` (`approveQuestion`, `askOptions`), `askApproval` in `hooks/register.ts`, `types/index.d.ts` |
| Add or wire a hook | spec.md § Pieces | `hooks/register.ts` |
| Run the checks | gotchas.md § Mod API | from the repo root: `claude plugin validate .`, `claude plugin test .`, `sh tests/shell/run.sh` (no real sudo runs); `sh tests/e2e/run.sh` (real Claude Code, sudo and PAM in containers, needs Docker); `npx -y -p typescript tsc -p .`, which needs `.claude-plugin/types/`, laid once the mod has loaded (before that, a scratch tsconfig) |

## Key code

| Module | Location | Purpose |
|:---|:---|:---|
| `classify` | `hooks/classify.ts` | Strict recognizer: privilege commands found, `isSudoOnly` |
| `decideBefore`, `decideAfter` | `hooks/gate.ts` | The gate's pure decisions |
| `register` | `hooks/register.ts` | Wires everything: options, env, the listener, request verification, the lockout check, the gate, the recorder, the approval dialog (`askApproval`), the password channel check (`otherHolder`, `stopAsker`), the one-word guard, the pane actions |
| `planShim` | `hooks/shim-plan.ts` | What the shim does with sudo's arguments |
| `parseSudoArgs` | `hooks/sudo-options.ts` | sudo's option parser, shared by the classifier and the shim plan |
| `topShell`, `isRealSudo` | `hooks/procs.ts` | `/proc` readers over an injected `read` |
| `evalText`, `matchRuns` | `hooks/runs.ts` | Bash call matching from the top shell's cmdline |
| broker (`onApprove`, `onAnswer`, `onPassword`, `onTick`, `onRunEnd`, `onGone`, `onForget`, `onUnaskable`, `heldPassword`) | `hooks/broker.ts` | The approval state machine, and the remembered password |
| `parseFaillockConf`, `parseFaillock`, `lockState` | `hooks/faillock.ts` | pam_faillock's lock state from its config and `faillock --user` output |
| `registerUi`, `approveQuestion` | `hooks/pane.tsx` | The password pane and the band; the approval question's text |
| shim, helper, listener, reply, holder scan | `bin/sudo`, `bin/doorman-askpass`, `bin/doorman-listen`, `bin/doorman-reply`, `bin/doorman-holders`, `bin/doorman-lib.sh` | POSIX sh relays |

## The docs

| Doc | What it is | Authoritative for |
|:---|:---|:---|
| [AGENTS.md](../AGENTS.md) | Auto-loaded entry file | Entry point, guardrails |
| [DOCS.md](./DOCS.md) | This hub | Discoverability, current state, open checks |
| [spec.md](./spec.md) | Behavior spec | Security model, classifier, gate, request protocol, verification, shim, approval, password, prompts, options |
| [decisions.md](./decisions.md) | Decision record | Agreed and replaced decisions, rejected options |
| [gotchas.md](./gotchas.md) | Verified facts | sudo/askpass behavior, machine facts, mod-API limits |
| [contributing.md](./contributing.md) | For contributors | Loading a development copy, running the checks |
| [conventions.md](./conventions.md) | Working rules | Use of cc-askpass, verifying against the Claude Code docs |
| [context/research.md](./context/research.md) | Context material (2026-10-25) | Goal, prior art, cc-askpass code map |
| [context/design-2026-10-25.md](./context/design-2026-10-25.md) | Context material: the original `SPEC.md`, kept as written but for the dev machine's details | Nothing; superseded by the docs above |

## Read order

1. AGENTS.md (already loaded)
2. This file
3. gotchas.md, then decisions.md, then spec.md

# Docs — Navigation Hub

> Source of truth for where things are and for current state. Not auto-loaded: the auto-loaded entry file is [AGENTS.md](../AGENTS.md), and detail lives in the topic docs.

## Before you start

| Situation | Read first | Why |
|:---|:---|:---|
| Designing or building anything | [gotchas.md](./gotchas.md) | Verified sudo and mod-API behavior the design relies on (`DISPLAY` and askpass, no `Input` on mobile, no npm imports) |
| Changing a design choice | [decisions.md](./decisions.md) | Agreed and replaced decisions, rejected options |
| Using cc-askpass ideas | [conventions.md](./conventions.md) | Reference only, not a base |

## Current state

Built: scaffold, classifier (a strict recognizer, D19), gate, Bash-call recorder, and the approval path through M2:
- **M1:** listener, shim, askpass helper, broker and prompt pane.
- **M2:**
  - the masked password field;
  - remembering (D15);
  - one retry (D29);
  - the helper killing its sudo on failure (D29);
  - the lockout check (`hooks/faillock.ts`);
  - `userConfig`.

  Approve now runs the real sudo, and D21 arms itself (D28). M2's unit and plumbing tests pass, but its live check, which needs you to type the password, hasn't run yet. See build order step 3.

M1 live checks passed (2026-10-28, a `--plugin-dir` session driven by "term use", when Approve still answered with a note and ran no sudo):
- `sudo -V` passes;
- `sudo -S` is refused;
- `sudo true` shows the pane with "Claude ran: sudo true";
- Deny with a note reaches Claude;
- Approve answers with the M1 note;
- one deny covers `sudo true; sudo id`;
- "Approving covers" lists both sudos;
- the 90 s timeout fires;
- below 110 columns the band opens the pane.

Gate check in a live auto-mode session (2026-10-28): `echo sudo` and a git commit message containing sudo ran normally; `su --version` and `run0 --version` were denied with the redirect to sudo; `sudo --version` went to the auto-mode classifier, which allowed it.

The design in [spec.md](./spec.md) is agreed (decisions in [decisions.md](./decisions.md)).

Checks still to run against the real thing:
- Matching a top shell to its Bash call works live for single calls (2026-10-28). Not yet seen: matching while several different Bash calls run in parallel. Identical commands in parallel are unmatched by design (D18).
- How `approver: 'host'` surfaces (desktop app, SDK) behave; the gate denies sudo there for now.
- How often the auto-mode classifier blocks mixed or non-strict commands that contain sudo (D21's cost).
- Whether a doorman pane or `$.ui.ask` appears and can be answered in Remote Control.
- Whether a real background subagent's Bash call carries `agentId` and no `approver`, so the gate denies it.
- **Open: the same-user password race (D30's residual).** A thief that opens `/proc/<helper>/fd/4` in the milliseconds after the holder check can still read the password. Plan: have the mod tell Claude, through its system prompt (`prompt.compose`), never to read doorman's FIFOs or `/proc` fds. That reverses D12 (no system-prompt note), so decide it with D12.
- Whether a hot reload mid-request, or a helper killed mid-wait, leaves no stuck pane. A `touch` of a hooks file didn't visibly reload the module (2026-10-28), so test it with a real content change.

Build order:
1. Done: scaffold; classifier; gate and call recorder.
2. Done: M1, listener, shim, askpass helper, broker and prompt pane, with no real sudo run.
3. Built, live check pending: M2, password entry and holding (D26), remembering (D15), the retry limit and the helper's kill (D29), the lockout check, `userConfig`, and arming D21 (D28). Its live check runs in a `--plugin-dir` session, where you type the password:
   After the approval redesign (D26, 2026-10-30), rerun these in the new flow, where approval is Claude Code's question dialog and the password pane opens only when sudo asks:
   1. `sudo true`: the dialog asks, with Deny first. Check whether the cursor lands in the password field of the pane that follows, and whether that pane is docked or inline (spec § Prompts, Focus). Type the password: it runs, the field shows only braille cells, and Left plus Backspace mid-word deletes one letter (note where the cursor lands);
   2. `sudo -k; sudo true` inside the remember window: the dialog says the password is remembered, and Approve alone runs it. "Approve, type password again" brings the pane back;
   3. one deliberately wrong password: the retry prompt appears;
   4. a NOPASSWD command (`sudo systemctl start tailscaled`): Approve in the dialog runs it, with no pane;
   5. text typed under Other: it reaches Claude as the deny note;
   6. Deny on the password pane: no faillock row (D29);
   7. the dialog on Remote Control: approve from the phone. A sudo that then needs a password waits for the computer;
   8. note any permission prompt, at session start or when a password is sent, for reading `/etc/security/faillock.conf` or `ptrace_scope`, or for running `id`, `faillock`, `rm -f <fifo>` or `bin/doorman-holders`. A refused read falls back to defaults without saying so;
   9. in a terminal under 110 columns, press 1 at the band: the pane opens, with the cursor in the field? Also send a one-word message while the pane waits: it's held back once;
   10. a timeout, then Claude retrying the same command: do the dialogs stack, and does the request number tell them apart?
   11. a thief: approve `sudo true`. When the password pane opens, have Claude's Bash start `cat "$DOORMAN_DIR"/r.<helper pid>.*` (pid from `pgrep -f doorman-askpass`), then type the canary. Expect a deny naming the `cat`'s pid, only deny text in the `cat`'s output, and no faillock row. Even if the defense fails, only the canary leaks.

   Done live in the new flow (2026-10-30, Claude Code 2.1.312):
   - the approval dialog on Android Remote Control: Approve ran `sudo true`, and text under Other denied with "denied by user: <text>";
   - the answer-by time matched the phone's local clock;
   - the terminal's password pane took the cursor and showed braille cells;
   - the decluttered pane, the wrong-password retry, "press 1" and the one-word guard worked;
   - an unanswered approval timed out to Claude as "approval timed out", but its dialog stayed up, and a late answer only logged that the request had ended. The "has ended" line was added after this;
   - an unanswered password pane closed on timeout, and sudo was killed (exit 137).

   - the thief, a `cat` in another terminal, was caught. The warning named its pid, the password wasn't sent, and the `cat` got only deny text. No faillock row. But the `cat` also took the deny, so the Bash call hung until the helper's watchdog. The mod now kills the real sudo and the helper in that case. A thief can't run from the Claude whose Bash call waits: its turn is blocked, so a request to run `cat` only queues.


   Done live before the redesign (2026-10-30, Claude Code 2.1.312), with approval still in the pane:
   - no permission prompt at session start;
   - the pane opens focused, and hides the field behind the ctrl+x Tab line when it loses focus;
   - a typed password ran sudo, and the NOPASSWD `systemctl start tailscaled` ran;
   - each later sudo still got its one-press prompt, and a remembered password needed no typing;
   - Deny, with a note or without, reached Claude;
   - the timeout fired;
   - the field shows braille cells only;
   - a password prompt shows Asked by and a denied one left no faillock row;
   - a wrong password brought the retry prompt with "2 wrong password(s) left", and the right one then ran sudo.

   The failed try was in the sudo log, but the success after it cleared faillock's rows (`pam_faillock.so authsucc`). The wrong password was the canary `doorman-canary-7Q`, and afterwards no file under `~/.claude/`, `/tmp/claude-1000/` or `$XDG_RUNTIME_DIR/doorman/` held it, except this work's own transcripts, which quote it.

   Make step 3's wrong password a throwaway canary such as `doorman-canary-7Q`. Afterwards, grep `~/.claude/` and `$XDG_RUNTIME_DIR/doorman/` for it: the reply carries the password through `$.process.run` stdin, and no file Claude can read may hold it. `faillock --user $USER` should show only step 3's strike.
4. Then: cross-session remembering in the keyring (D16).

Later:
- **`allowSubagents`, as the user proposed 2026-10-30:** a subagent's sudo, background ones included, is asked in the main session's approval dialog instead of being denied (D5).
  - The dialog names the subagent (its type, and the Agent call's task description) and the subagent's own reason, given through a doorman tool or its request.
  - It labels the reason as the subagent's words, not checked by doorman, because it's model-written and could carry prompt injection.
  - Not designed yet.
- a FIDO key (`pam_u2f`) so no password is typed; phone approval through a root helper service.

For development, run `claude --plugin-dir /home/zyrus/Desktop/Projects/doorman` in a second terminal. The "term use" peer session can drive one, and it never types a password. The install route for others (a marketplace in this repo) is set up when the mod is shared.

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
| Run the checks | gotchas.md § Mod API | from the repo root: `claude plugin validate .`, `claude plugin test .`, `sh tests/shell/run.sh` (no real sudo runs); `tsc` through a scratch tsconfig until the mod has loaded once |

## Key code

| Module | Location | Purpose |
|:---|:---|:---|
| `classify` | `hooks/classify.ts` | Strict recognizer: privilege commands found, `isSudoOnly` |
| `decideBefore`, `decideAfter` | `hooks/gate.ts` | The gate's pure decisions |
| `register` | `hooks/register.ts` | Wires everything: options, env, the listener, request verification, the lockout check, the gate, the recorder, the pane actions |
| `planShim` | `hooks/shim-plan.ts` | What the shim does with sudo's arguments |
| `parseSudoArgs` | `hooks/sudo-options.ts` | sudo's option parser, shared by the classifier and the shim plan |
| `topShell`, `isRealSudo` | `hooks/procs.ts` | `/proc` readers over an injected `read` |
| `evalText`, `matchRun` | `hooks/runs.ts` | Bash call matching from the top shell's cmdline |
| broker (`onApprove`, `onAnswer`, `onPassword`, `onTick`, `onRunEnd`) | `hooks/broker.ts` | The approval state machine |
| `parseFaillockConf`, `parseFaillock`, `lockState` | `hooks/faillock.ts` | pam_faillock's lock state from its config and `faillock --user` output |
| `registerUi`, `approveQuestion` | `hooks/pane.tsx` | The password pane and the band; the approval question's text |
| shim, helper, listener, reply, holder scan | `bin/sudo`, `bin/doorman-askpass`, `bin/doorman-listen`, `bin/doorman-reply`, `bin/doorman-holders`, `bin/doorman-lib.sh` | POSIX sh relays |

## The docs

| Doc | What it is | Authoritative for |
|:---|:---|:---|
| [AGENTS.md](../AGENTS.md) | Auto-loaded entry file | Entry point, guardrails |
| [DOCS.md](./DOCS.md) | This hub | Discoverability, current state, build order, open checks |
| [spec.md](./spec.md) | Behavior spec | Security model, classifier, gate, request protocol, verification, shim, approval, password, pane, options |
| [decisions.md](./decisions.md) | Decision record | Agreed and replaced decisions, rejected options |
| [gotchas.md](./gotchas.md) | Verified facts | sudo/askpass behavior, machine facts, mod-API limits |
| [conventions.md](./conventions.md) | Working rules | Use of cc-askpass, verifying against the Claude Code docs |
| [context/research.md](./context/research.md) | Context material (2026-10-25) | Goal, prior art, cc-askpass code map, dev-machine survey |
| [context/design-2026-10-25.md](./context/design-2026-10-25.md) | Context material: the original `SPEC.md`, kept as written | Nothing; superseded by the docs above |

## Read order

1. AGENTS.md (already loaded)
2. This file
3. gotchas.md, then decisions.md, then spec.md

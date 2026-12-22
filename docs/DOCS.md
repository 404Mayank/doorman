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
- **M1:** listener, shim, askpass helper, broker.
- **M2, done 2026-10-30:**
  - approval in Claude Code's question dialog;
  - a masked password pane, opened only when sudo asks (D26);
  - remembering (D15);
  - one retry, and the helper killing its sudo on failure (D29);
  - the password channel's holder check (D30);
  - the lockout check (`hooks/faillock.ts`);
  - `userConfig`.

  Approve runs the real sudo, and D21 arms itself (D28).

M2 live checks passed (2026-10-30, Claude Code 2.1.312, a `--plugin-dir` session, the user typing the password):
- **Approval dialog:**
  - it took the keyboard;
  - Approve ran sudo, and text under Other denied with "denied by user: <text>";
  - on Android Remote Control it showed and was answered, its answer-by time matching the phone's clock.
- **Password pane:**
  - it took the cursor, and the field showed braille cells only;
  - a typed password ran sudo;
  - a remembered one needed only Approve;
  - a wrong password brought the retry, with "2 wrong password(s) left";
  - "press 1" opened it in a narrow terminal;
  - the one-word guard held a message back.
- **Timeouts and cancels:**
  - an unanswered approval timed out to Claude, and a late answer only logged that the request had ended;
  - an unanswered password pane closed, and sudo was killed (exit 137);
  - a cancelled password prompt left no faillock row.
- **NOPASSWD:** `systemctl start tailscaled` ran with no password.
- **Permissions:** no permission prompt at session start.
- **Thief:** a `cat` on the reply FIFO in another terminal was caught. The warning named its pid, the password wasn't sent, and the `cat` got only deny text.
  - It also took the deny, which hung the Bash call until the helper's watchdog. The mod now kills the real sudo and the helper then, and the call ended at once on the rerun.
  - The helper's watchdog subshell outlives that kill until its timer. It holds no stdio, so it's harmless.
- **The canary** `doorman-canary-7Q`, typed as a wrong password, reached no file under `~/.claude/`, `/tmp/claude-1000/` or `$XDG_RUNTIME_DIR/doorman/`, apart from transcripts that quote it from these docs.
- **faillock:** no unexpected rows. A success clears earlier failures (`pam_faillock.so authsucc`).

- **Review fixes (user, 2026-10-30):** the run-held password, the late-answer notice and one-line commands in the question work live.

- **Leftover dialog:** after a timeout, an approval dialog left up showed "This request has ended, so any answer does nothing: press Esc to close it." above the question.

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
- The last-try rules (D31) and forgetting a second wrong password: covered by tests only (2026-12-22).
- A live session on Claude Code 2.1.355. The tests, the type check and `evalText` on a real Bash call's cmdline pass there (2026-12-22).
- Matching a top shell to its Bash call works live for single calls (2026-10-28). Parallel Bash calls with sudo each got their own prompt, asked one at a time (2026-10-30). Not yet checked: whether each prompt showed the right "Claude ran". Identical commands in parallel are unmatched by design (D18).
- How `approver: 'host'` surfaces (desktop app, SDK) behave; the gate denies sudo there for now.
- How often the auto-mode classifier blocks mixed or non-strict commands that contain sudo (D21's cost).
- Remote Control (2026-10-30): `$.ui.ask` shows and can be answered there, and a doorman pane doesn't show.
- Whether a real background subagent's Bash call carries `agentId` and no `approver`, so the gate denies it.
- **Open: the same-user password race (D30's residual).** A thief that opens `/proc/<helper>/fd/4` in the milliseconds after the holder check can still read the password. Plan: have the mod tell Claude, through its system prompt (`prompt.compose`), never to read doorman's FIFOs or `/proc` fds. That reverses D12 (no system-prompt note), so decide it with D12.
- Whether a hot reload mid-request, or a helper killed mid-wait, leaves no stuck pane. A `touch` of a hooks file didn't visibly reload the module (2026-10-28), so test it with a real content change.

Build order:
1. Done: scaffold; classifier; gate and call recorder.
2. Done: M1, listener, shim, askpass helper, broker and prompt pane, with no real sudo run.
3. Done: M2, live-checked 2026-10-30 (§ Current state).
4. In progress: v1 ([plan-v1.md](./plan-v1.md)): the keyring (D16), sudo for subagents, any Linux, packaging.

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
| broker (`onApprove`, `onAnswer`, `onPassword`, `onTick`, `onRunEnd`, `onGone`, `onForget`, `isHeld`) | `hooks/broker.ts` | The approval state machine, and the remembered password |
| `parseFaillockConf`, `parseFaillock`, `lockState` | `hooks/faillock.ts` | pam_faillock's lock state from its config and `faillock --user` output |
| `registerUi`, `approveQuestion` | `hooks/pane.tsx` | The password pane and the band; the approval question's text |
| shim, helper, listener, reply, holder scan | `bin/sudo`, `bin/doorman-askpass`, `bin/doorman-listen`, `bin/doorman-reply`, `bin/doorman-holders`, `bin/doorman-lib.sh` | POSIX sh relays |

## The docs

| Doc | What it is | Authoritative for |
|:---|:---|:---|
| [AGENTS.md](../AGENTS.md) | Auto-loaded entry file | Entry point, guardrails |
| [DOCS.md](./DOCS.md) | This hub | Discoverability, current state, build order, open checks |
| [spec.md](./spec.md) | Behavior spec | Security model, classifier, gate, request protocol, verification, shim, approval, password, prompts, options |
| [decisions.md](./decisions.md) | Decision record | Agreed and replaced decisions, rejected options |
| [gotchas.md](./gotchas.md) | Verified facts | sudo/askpass behavior, machine facts, mod-API limits |
| [conventions.md](./conventions.md) | Working rules | Use of cc-askpass, verifying against the Claude Code docs |
| [context/research.md](./context/research.md) | Context material (2026-10-25) | Goal, prior art, cc-askpass code map, dev-machine survey |
| [context/design-2026-10-25.md](./context/design-2026-10-25.md) | Context material: the original `SPEC.md`, kept as written | Nothing; superseded by the docs above |

## Read order

1. AGENTS.md (already loaded)
2. This file
3. gotchas.md, then decisions.md, then spec.md

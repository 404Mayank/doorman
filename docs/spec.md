# Spec

> Source of truth for doorman's behavior and security model. Why: [decisions.md](./decisions.md). Verified platform behavior: [gotchas.md](./gotchas.md).

Anything marked **(unverified)** is inferred and still to be tested ([DOCS.md § Current state](./DOCS.md#current-state)).

## Security model

Claude's Bash commands and every hook run as the user. Anything a hook can read, Claude can read. So a stored or encrypted password the hook can decrypt is reachable (for example `secret-tool lookup …`). A click in a desktop dialog can also be faked: a tool such as `wtype` could likely press a zenity "Allow" button **(unverified)**.

The Claude Code sandbox can't hide the password either. Commands that start with `sudo` always stay inside the sandbox, and sudo can't elevate from inside it.

So nothing that stores a password is a security boundary. By default doorman holds the password in memory only (D15). With `rememberAcrossSessions` on (D16) it is also saved in the keyring, where `secret-tool lookup` gives it to Claude while the keyring is unlocked; the option's description says so. doorman is a consent and convenience system, not a lock.

Residual risks:
- **Anything running as the user can capture the password,** a command the user approves included. An approved command that sets a crafted `PATH` for its sudo makes the genuine `doorman-askpass` load other code, such as a fake `dirname` that points it at another `doorman-lib.sh` (reproduced 2026-12-22). No script running as the same user can prevent that. The holder check (D30) catches a simple reader.
- Any program running as the user can open the pane and receive what is typed, or fake a prompt. The verified asker line helps, but a program timed to imitate sudo can still spoof it.
- A sudo that skips the shim (an absolute `/usr/bin/sudo`, or a script that resets `PATH`) gets no doorman prompt. Without `SUDO_ASKPASS` (D25) and with no tty, it fails with "a terminal is required" before PAM. If the user's own environment sets `SUDO_ASKPASS`, sudo uses that helper instead.
- With `allowSubagents` on, a subagent's reason and task are text a model wrote, possibly under prompt injection. The dialog labels the reason as unchecked, keeps each on one bounded line and shows no control characters (§ Approval dialog). A long line still wraps, so its tail can start a screen line.
- Bash calls with the identical command, running at once, can't be told apart: Claude Code puts nothing per call on the process (checked 2026-12-22, 2.1.355). The dialog names the loops the request may come from. A call whose shell already had a request matched to it is told apart by that shell's pid. With `allowSubagents` off, it is asked if one of them is the main session.
- sudo's own credential cache gains nothing from a doorman sudo: `sudo -k <command>` neither uses nor updates it ([gotchas](./gotchas.md#sudos-credential-cache-verified-2026-12-22)). Only a login made outside doorman, in the same Bash run, could be reused, and only by a sudo that skips the shim.
- A sudo that skips the shim for a `NOPASSWD` command gets no prompt at all.
- In the first moment of a session, before `session.start` has set `PATH`, a `!` sudo goes to the real one. Claude's own commands can't: the engine awaits the hook before the first prompt. Seen 2026-12-22 on a slow CI machine; since then the variables are set first (§ Session start).
- A user alias or shell function named `sudo` in Claude Code's shell snapshot would run instead of the shim. D28 arms D21 only after a verified shim request for a sudo listed in a sudo-only run, which shows that a bare `sudo` reaches the shim.
- D21's root-shell exclusion is best effort: an editor or pager that sudo runs can still spawn a shell, and the doorman prompt is then the only review.
- Approval runs through a `tool.call` of `AskUserQuestion` that passes every other installed plugin's hooks. A plugin that answers questions by itself would answer doorman's too. Deny comes first, which helps only against one that picks the first option, or the engine's idle auto-resolve.
- `su`, `doas` and polkit tools can't use the pane. `pkexec`, `run0` and polkit-backed commands such as `systemctl restart` open the desktop's own polkit dialog, outside Claude Code.

## Pieces

| Piece | Code | Role |
|:---|:---|:---|
| Gate | `tool.check` hook in `hooks/register.ts`; `decideBefore` and `decideAfter` in `hooks/gate.ts`; `classify` in `hooks/classify.ts` | Denies what doorman can't serve; lets sudo-only commands skip the classifier; never asks |
| Call recorder | `tool.call` hook in `hooks/register.ts`; `evalText`, `matchRuns` in `hooks/runs.ts` | Records each running Bash and Monitor call, background ones until their shell has gone, so a request can be matched to it; then the broker drops its approval and prompts. Adds the notes in § Notes to Claude |
| Shim | `bin/sudo`; `planShim` in `hooks/shim-plan.ts`; `parseSudoArgs` in `hooks/sudo-options.ts`, shared with the classifier | First on Claude's `PATH`: gets approval before the real sudo runs |
| askpass helper | `bin/doorman-askpass`; `bin/doorman-lib.sh`, shared with the shim | Gets the password from the mod for an approved, verified sudo |
| Listener | `bin/doorman-listen`; `handleRequest` in `hooks/register.ts`, over the `/proc` readers in `hooks/procs.ts` | Owns the request FIFO and prints each request, which the mod verifies |
| Reply writer, holder scan | `bin/doorman-reply`, `bin/doorman-holders`; `send`, `channelFault`, `stopAsker` in `hooks/register.ts` | Write a reply into a requester's FIFO; list who holds a FIFO before a password goes out (D30) |
| Lockout check | `hooks/faillock.ts` | pam_faillock's lock state from `faillock.conf` and `faillock --user` |
| Keyring | `hooks/keyring.ts`, run by `hooks/register.ts` | `secret-tool` arguments, and what a lookup's result means (§ Password) |
| Broker | `hooks/broker.ts` | Pure state: per-run decisions, plans, queue, timeouts, the remembered password |
| Prompts | `hooks/pane.tsx` (`approveQuestion`, `registerUi`), `askApproval` in `hooks/register.ts` | The approval question in Claude Code's dialog; the pane, for a password or an unmatched approval, and its band |

## Session start

`session.start` in `hooks/register.ts`:
1. Resolves the plugin's path with `readlink -f`, since the scripts resolve their own and a request must come from that path. Learns Claude Code's pid (the `$PPID` of a `$.process.run` child) and sets the dir to `<runtime>/doorman/<claude pid>/`. `<runtime>` is `$XDG_RUNTIME_DIR` if it's writable, and otherwise a new private `/tmp/doorman-XXXXXXXX` (a container, some ssh logins, WSL), which stays after the session. After a reload it goes on in the dir it had, which `DOORMAN_DIR` still names, if that ends in this Claude Code's pid: requests wait there, and commands already running have it in their environment. With neither, doorman stays off and sudo behaves as it would without it.
2. Keeps `isInteractive`, whether a person is at the prompt, for the gate (§ Gate) and the broker (§ Approval).
3. Sets, with `$.env.set`, right after the one process step 1 takes, so that little can run before doorman stands in front of sudo:
   - `DOORMAN_DIR`;
   - `DOORMAN_WAIT`, the requester's watchdog in seconds: twice the prompt timeout plus a margin, so the prompt's own timeout answers first, even for a request asked late;
   - `PATH`, last, since without `DOORMAN_DIR` the shim passes sudo through: prepends `<root>/bin`, unless it's already there. This reaches every Bash call (verified 2026-10-28).

   `SUDO_ASKPASS` is not set globally. Only the shim sets it, for the sudo it execs. A sudo that skips the shim then fails as it would anyway ("a terminal is required"), before PAM, instead of costing a faillock strike.
4. Reads, once:
   - the user (`id -un`), for `faillock --user`;
   - the local zone (`date +%z`), for the approval question's answer-by time;
   - `/etc/security/faillock.conf`;
   - `/proc/sys/kernel/yama/ptrace_scope`, where 0 or a missing file turns remembering off (D15), which it says in one line unless `rememberMinutes` is 0 or the keyring holds the password.

   With `rememberAcrossSessions` on, it then probes the keyring by looking up an entry nobody stores (`probeArgv`), so a locked keyring shouldn't raise its unlock dialog at start **(unverified on a locked keyring)**. If `secret-tool` or the service is missing, it says so once and goes on as if the option were off.
5. Clears a prompt left in `$.state` by the module before a reload, closes the pane, and numbers on from the last request shown (`lastId`, § Approval dialog).
6. Spawns `bin/doorman-listen` for the module's life (a reload of the module kills it; `/clear` and `/reload-plugins` don't, gotchas § Live spike), which first refuses the requests an earlier one left (§ Request protocol), and handles each request line it prints.
7. Ticks once a second while requests wait, a remembered password can expire, approved plans exist, or a sudo that was sent a password is still running, or a background call that asked for sudo is. Each tick handles timeouts and the countdown, forgets an expired password, and reports processes that have gone (`onGone`, `endBackground`).

## Request protocol

| Piece | Where |
|:---|:---|
| Directory, mode 0700 | `<runtime>/doorman/<claude pid>/` (§ Session start): `req` (FIFO), `listener.pid`, reply FIFOs `r.<pid>.<random>` |
| Request | One line on `req`: `approve <pid> r.<id>` (shim) or `password <pid> r.<id>` (askpass helper). Under PIPE_BUF, so writes are atomic; writers open `req` read-write, so they never block. Nothing else is in a request |
| Requester | `bin/doorman-lib.sh`: creates its reply FIFO and holds it open on fd 4, writes the line, waits for the reply. Its watchdog (`DOORMAN_WAIT`) answers "no answer came in time" itself, and keeps none of the caller's stdio, so the Bash call can end |
| Reply | Written by `bin/doorman-reply` from the stdin of a `$.process.run` with a short timeout (`send` in `hooks/register.ts`). It opens only an existing FIFO, read-write, so it never blocks and never creates a file. Replies: `exec <indices to drop>`, `pass`, `deny\n<note>`, `ok\n<password>` |
| Password reply (D30) | Before an `ok`, the mod removes the FIFO's path, so nothing new can open it by name. `bin/doorman-holders` then lists every process holding it, and anything but the helper and its children (the watchdog) means a deny instead, with a warning. So does a scan that doesn't list the helper itself, or a path that couldn't be removed. In each case the mod also kills the real sudo and then the helper (`stopAsker`), once `/proc` still shows each. Another reader can take the deny too, which left the helper waiting on its watchdog with the Bash call held open (seen live 2026-10-30). The password is written through `/proc/<helper>/fd/4`, once that still resolves to `<fifo> (deleted)`. `channelFault` and `send` in `hooks/register.ts` do this |
| Helper failure | `bin/doorman-askpass` kills its real sudo after printing the note, so the failure costs no faillock strike (§ Password) |
| Reload | A new listener refuses every request still waiting in its directory, an askpass helper's too, since only the module that has gone knew them (D40). It puts its own `req` in place, opened, then lists the reply FIFOs, and only then writes its pid, so a requester that waited for that pid is never on the list. A request that found the old listener alive but was sent only once the new `req` was there is refused as well, though it could have been asked |
| Listener down | The requester waits up to 10 s for a listener whose pid is alive: the session may be starting, or doorman reloading. Then, or at once when Claude Code itself has gone, it denies: "doorman has stopped". It never falls through to the real sudo, which would let a NOPASSWD command run unapproved |

## Verification (D17)

The mod trusts nothing a request says about itself: Claude's Bash runs as the user and can write to `req` too. It reads the kernel's view through `$.fs` on `/proc` (`hooks/procs.ts`).

- **Approve `<pid>`:**
  - `/proc/<pid>/cmdline` contains `<root>/bin/sudo`; the arguments after it are the request's argv, and only these are used;
  - the pid holds the reply FIFO (an fd under `/proc/<pid>/fd` resolves to it);
  - `topShell` finds the ancestor whose parent is Claude Code, and `matchRuns` (`hooks/runs.ts`) finds the running recorded Bash calls with that shell's `eval '…'` text. With exactly one, the request belongs to that run. Otherwise it gets its own prompt, which covers no other sudo: in the pane if nothing matched, in the dialog if several identical calls did.
- **Password `<pid>`:**
  - `/proc/<pid>/cmdline` contains `<root>/bin/doorman-askpass`, and the pid holds its FIFO;
  - its parent is the real sudo (`Name: sudo`, effective uid 0);
  - that pid has an approved exec plan (exec keeps the shim's pid), and its cmdline after the program is exactly `-A -k` plus the kept arguments.

  Anything else is denied.
- **Residual:** the checks show that the genuine helper asks for a real, approved sudo, not what code that helper has loaded: its environment, `PATH` included, comes from the command (§ Security model). Another process running as the user, Claude's Bash included, can also race for the password. It would have to open `/proc/<helper>/fd/4` after the holder check and before the helper reads, a window of milliseconds (D30). The password also crosses `doorman-reply`'s stdin, which `/proc/<pid>/fd/0` can reopen for as long. A thief already waiting on the FIFO is caught: in a replay it was found 3 of 3 times, against 5 of 5 thefts before D30 (2026-10-30).

## Classifier

`classify(command)` in `hooks/classify.ts` is a pure function. It reads a command line with certainty, or reports it as not strict (D19).

The grammar it accepts:
- **Words** made of `A–Z a–z 0–9 _ . / : = @ % + , -` (not starting with `=`, even after an empty quote: zsh expands `''=bash` to `/usr/bin/bash`), single-quoted text without a newline, and double-quoted text without `$`, a backtick, `\`, `!` or a newline;
- **List operators** `&&`, `||`, `;`, `|` and newlines, each with a command on both sides (a trailing `;` after a command is fine; an empty command at `;` is not, because bash refuses it);
- **Harmless redirects:** fd dups (`2>&1`), a `/dev/null` target (`>`, `>>`, `2>`, `&>`), quoted heredocs (`<<'EOF'`, `<<"EOF"`, `<<-`) and static herestrings (`<<<`), each followed by a blank, an operator or the end (zsh refuses `2>&1>/dev/null`);
- **`VAR=value` prefixes**, recorded as assignments.

Anything else is not strict: `$`, backticks, globs, braces, parentheses, `#`, a lone `&`, `|&`, other redirects, unquoted heredocs, reserved words and zsh precommand modifiers (`if`, `for`, `case`, `function`, `time`, `always`, `nocorrect`, `noglob`, `-`…), and unterminated quotes or heredocs.

For a strict line it returns:
- `found`: each simple command whose command word's basename is `sudo`, `sudoedit`, `su`, `pkexec`, `run0` or `doas`, with its words after quote removal. Wrappers such as `env sudo` or `nohup sudo` aren't unwrapped, because the shim catches those at run time;
- `isSudoOnly`: the D21 test.

A line that isn't strict returns no findings and is never sudo-only.

## Gate (`tool.check`, Bash and Monitor)

The rows apply in this order.

| Classifier finds | Caller | Result |
|:---|:---|:---|
| any of its command words, in a strict line | subagent or teammate (`agentId` set), `allowSubagents` off | deny: `SUBAGENT_DENY` in `hooks/gate.ts` |
| the same | subagent or teammate, `allowSubagents` on, session not interactive (`session.start`'s `isInteractive`) | deny: `NO_PERSON_DENY` |
| the same | main loop with `approver` not `person` (absent, or `host`: the desktop app and the SDK, § Out of scope) | deny: `NO_PERSON_DENY` |
| `su`, `pkexec`, `run0` or `doas` | a person to ask | deny: `SU_FAMILY_DENY`, which points to sudo |
| `isSudoOnly` (`sudo pacman -S foo`, `sudo a && sudo b`; not `sudo -i` or `sudo bash …`), from the Bash tool | a person to ask | `next(e)`, then turn a plain mode `ask` into `allow` (D21). The doorman prompt is then the only review, and it happens before anything runs. |
| anything else: mixed (`make && sudo make install`, `sudo a \| grep x`), not strict, or nothing | a person to ask | `next(e)` unchanged: the classifier, or the dialog in default mode, reviews the command as usual |

"A person to ask" is the main loop with `approver` `person`, or with `allowSubagents` on, a subagent in an interactive session. A subagent's `approver` isn't used: the types say a background one has none. On 2.1.355 an interactive session gives a background subagent `approver: person` (seen live 2026-12-22).

What the engine does with a background subagent's `ask` (seen live 2026-12-22, 2.1.355): in default mode its permission dialog opens in the main session, marked "from the <type> agent"; in auto mode the classifier decides. The D21 upgrade skips either, as in the main loop. Before doorman is armed (D28), a first sudo-only command gets the engine's dialog and then doorman's.

A plain mode `ask` is one with none of `rule`, `hook`, `setting` or `plugin` set on the verdict. That can't be told apart from the Bash tool's own safety ask, which also sets none of them; D21 then overrides it as well. The strict grammar has no `$`, so the Bash tool's "a variable can't be checked" ask can't arise there. The D21 upgrade also needs doorman armed (D28), `dangerouslyAutoApprove` off, no `ceiling: 'ask'`, and a command that doorman's question is sure to show whole (`isShownWhole` in `hooks/pane.tsx`: it builds the question with its other lines at their longest, so from about 600 characters a command gets Claude Code's review too). A verdict a user's rule, a PreToolUse hook, a setting or another plugin decided is kept as it is. doorman never turns a `deny` into anything else.

## Call recorder (`tool.call`, Bash and Monitor)

- Leaves the command unchanged (a rewrite would reach the permission dialog and rules, D18).
- Records `{ command, description, agentId, found: classify(command).found }` under the call's `tool_use_id`, then awaits `next(e)`.
- When the call ends, drops the record and calls the broker's `onRunEnd` (`endCall`).
- **In the background** (`run_in_background`, Ctrl+B, or a timeout that moves it **(the last from the types only)**), the call answers with a `backgroundTaskId` while its shell runs on. The record stays, and with it the run's decision and a subagent's `agentId`, until the shell has gone:
  - one that asked for sudo has its top shell's pid on record, and the tick checks it (`endBackground`);
  - one that never asked holds nothing. It is dropped when the same command is about to run again and no child of Claude Code runs it (`endBackgroundOf`), so it can't make the new call ambiguous.
- **Monitor** always counts as in the background, once it answers with a `taskId`: its watch command runs in the same shell wrapper as a Bash call's (verified 2026-12-22, 2.1.355). No other tool of 2.1.355 takes a shell command, PowerShell aside (from the types).
- **`!` commands** raise no `tool.call`, so they have no record and their requests are unmatched (§ Approval).
- The records are a module variable, so a hot reload forgets them. Requests during the calls running then are unmatched, and get their own prompt.

## Notes to Claude

Every refusal is one line, since the scripts read one: what happened, whose decision it was, that sudo didn't run, and the next step. A note never invites a workaround (a full path, `-S`, `su`, a password in the chat, resetting the lock), and must also read well to a person who ran the sudo with `!`. The texts are in `hooks/broker.ts`, `hooks/gate.ts`, `hooks/shim-plan.ts`, `hooks/register.ts` and `bin/`.

- **In the system prompt** (D38), as the section `doorman:sudo` from the `prompt.compose` hook (`CAN_USE_SUDO` in `hooks/register.ts`): that Claude can use plain sudo, only when the task really needs root, and that the user approves each command. Left out where a sudo would be refused or nobody would check it: before doorman has started, with nobody at the prompt, with `dangerouslyAutoApprove` on, and for a teammate while `allowSubagents` is off. Subagents never get it, since their prompt is their own (gotchas § Mod API).
- **For the rest of a refused run** a sudo gets its own wording ("the user denied another sudo in this command, so this one was not run either"), as nobody was asked about it.
- **Beside a call's result** (D36), as `context` from the `tool.call` hook (`notesAfter` in `hooks/register.ts`), for a call that ended in the foreground. Claude reads it and the user doesn't see it. Context other hooks added is kept.
  - After the first sudo that really ran, once per session and loop: that nothing is cached and each new sudo asks. A sudo ran if it ended without wanting a password, or accepted the one it got (`ran` in `hooks/broker.ts`).
  - With `dangerouslyAutoApprove` on, instead: that nobody was asked, to run only what the task needs, and to ask the user before anything hard to undo.
  - After a refusal: the first refused sudo's note, unless the output shows it. So `2>/dev/null` can't hide it.
  - When the output has sudo's own "a terminal is required" line: that this sudo skipped doorman, and to run plain sudo.

## Shim (`bin/sudo`)

The shim only relays; `planShim` in `hooks/shim-plan.ts` decides.
1. Finds the real sudo: the first `sudo` on `PATH` with no `doorman-askpass` beside it, links resolved. That skips this shim and another doorman version's: two shims that took each other for the real sudo would exec back and forth for good.
2. With no `DOORMAN_DIR`, it execs the real sudo unchanged.
3. Sends an approve request and waits.
4. On the reply:
   - `pass`, for invocations that never authenticate (`-V`, `-k`, `-K`, `-h`, `--version`, `--help`, `--reset-timestamp`, `--remove-timestamp` on their own): execs the real sudo unchanged;
   - `exec <indices>`: drops those argument words (`-n` and `--non-interactive`) and execs the real sudo with `-A -k` first and `SUDO_ASKPASS=<root>/bin/doorman-askpass`. Exec keeps the pid, so the helper's parent is the approved pid;
   - `deny`: prints the note to stderr and exits 1. The real sudo never runs, so PAM records no failure.

`planShim` refuses:
- `-S`/`--stdin` and `-A`/`--askpass`, including prefixes and clusters: they'd take the password from somewhere other than doorman, and `sudo -S … <<< guess` is a password guess that counts toward pam_faillock;
- an unknown or ambiguous long option;
- `-n` inside a cluster (`-nu root`), with a note to write it separately.

## Approval (D17, D18, D21)

The broker (`hooks/broker.ts`) decides; `register.ts` feeds it verified facts and performs its replies.

- **The first request of a run is asked in the approval dialog** (§ Approval dialog), showing this sudo's argv, the command it matched, and every sudo the classifier listed in it.
- **Approving covers the run.** A later request in the same run is approved without a prompt only when its argv equals a sudo the classifier listed. The classifier lists sudos only for strict lines, whose words are all static. Anything else gets its own prompt (strict): a sudo the classifier didn't list (such as one inside a script), or one from a different run.
- **A deny or timeout covers the run** (`refuseRun` in `hooks/broker.ts`), at the approval question or the password prompt alike. The run's queued requests are refused with it, and so is every later one, a sudo approved earlier that only now asks for its password included. A denied run can't become approved. A question that gave no answer counts too, with its own note: Esc and a dialog that couldn't be shown look alike, so the note doesn't say the user denied it.
- **A sudo too long to show** is denied without asking (`onUnaskable`), with its length and the advice to write long content to a file first. That covers only this request: nobody refused anything, and the run's other sudos are asked as usual.
- **Unmatched requests** are asked in the pane instead (D35, § Approval in the pane): a `!` command's, and any other whose call isn't on record, such as one running through a hot reload.
- **One that matches several identical calls** is Claude's, so it stays in the dialog, which names who ran them (`candidates`). Its approval covers only that sudo.
- **With no person at the prompt** (`broker.isInteractive`), every request that would authenticate is denied with `NO_PERSON_DENY`. The gate already denies the strict lines.
- **A request whose process has gone** is dropped at the next tick or as its Bash call ends (`onGone`), and its dialog closes.
- **A subagent's run** is denied unless `allowSubagents` is on (D5). The broker checks this itself, since the gate sees strict lines only. The gate reads the same field (`broker.allowSubagents`). With it on, a subagent's run is asked like any other, one approval per run included.
- **With `dangerouslyAutoApprove` on** (D37), a request that would be asked, in the dialog or the pane, is approved instead. What is refused without a question still is: a known subagent's sudo with `allowSubagents` off, a session with no person, `-S`. One that matches no call could be a subagent's, and is approved. Passwords, the lockout rules and a cancel at the password prompt work as ever.
- **Timeouts:** the `timeoutSeconds` option (§ Options, D27), counted from a request's arrival. A request asked only after others, such as from parallel Bash calls, gets a full timeout from when it's asked, but at most twice the timeout from its arrival (`promote` in `hooks/broker.ts`, user, 2026-10-30). The requester's watchdog allows for that. A queued request doesn't time out before its turn, unless that whole time has passed: with several queued at once and nobody answering, the first two use it up, and the rest are denied unasked. Claude's Bash timeout still bounds a waiting call: when it ends the call, its requests are dismissed (run end).
- **Run end:** when the Bash call ends (for one in the background, its shell), its prompts are dismissed and its approval, plans and run-held password dropped.
- **Approve:** the shim gets `exec` and runs the real sudo with `-A -k`. If sudo asks for a password, § Password says where it comes from.

## Password

The broker sends a password only when the request passes § Verification. Where it comes from:
- typed in the password pane when sudo asks;
- held for the current run, once it was typed for an earlier sudo in it (the run's verdict keeps it, also when a sudo it didn't list is approved);
- held in memory for `rememberMinutes` (D15);
- or, with `rememberAcrossSessions` on, read from the keyring (§ Saved password).

Approval holds no password. If sudo then asks and none is held, the password pane opens (D26). A NOPASSWD command never asks.

**Wrong password:** sudo calls the helper again from the same pid. doorman drops the held password, including the remembered one, and asks again, with "wrong password". It never answers automatically after that. A third call from that pid is stopped without asking (D29).

**Last try** (D31): when one more wrong password would lock the account (`isLastTry` in `hooks/faillock.ts`):
- a retry is stopped instead of asked;
- a new password request always opens the pane, with "Last try: a wrong password locks sudo." A remembered or run-held password is neither offered nor sent;
- the count is read again when the user approves in the pane. If it became the last try since the pane opened, nothing is sent: the pane stays with the warning and takes the password again. A retry, or an account locked by then, is stopped.

**Not yet accepted:** while pam_faillock has a failure on record (`hasFailure`), a held password that no sudo has accepted is asked for instead of sent (`maySend` in `hooks/broker.ts`): it may be what failed. A sudo accepts a password when it ends without asking again, with no failure on record then (`onGone`).

With `deny = 1` in `faillock.conf` every try is the last, so remembering has no effect.

**Stopping a sudo that waits for a password** (D29): whenever the askpass helper fails, it prints the note and then kills its parent with `kill -KILL`, but only while that parent is still the real sudo (`comm` is `sudo`, effective uid 0). That's `fail` in `bin/doorman-askpass`. A failing helper alone would cost a faillock strike. This covers every failure: the retry limit, a cancel, a timeout, a run that ends, a locked account, an unverified request, and the helper's own watchdog.

**Lockout check:** before asking for a password, doorman checks `faillock --user $USER`. If the account is locked, it says so instead of collecting a password that would be rejected. `hooks/faillock.ts` reads `/etc/security/faillock.conf`, falling back to pam_faillock's defaults, but not the `pam_faillock.so` arguments in `/etc/pam.d` (gotchas § pam_faillock).

**Residuals:**
- The user can still lock the account by mistyping under the last-try warning.
- A password sent to one sudo counts only once PAM rejects it. Parallel sudos given wrong passwords before that can together pass the last try unwarned.
- Where `faillock` can't be read or `pam_faillock` isn't enabled (Ubuntu and Fedora by default), there is no last-try or not-yet-accepted check, only the limit of two tries per sudo.
- Only a single password prompt is supported. A second one from the same sudo, such as a one-time code, is taken for a rejected password.
- A password containing a braille character (U+2801 to U+28FF) confuses the mask (`unmask` in `hooks/pane.tsx`), so sudo gets a wrong password and asks again.
- A render that lands after newer keystrokes could redraw fewer cells, and the next change would then drop the characters in between **(unverified: depends on how the engine reconciles `value`)**.
- The same-user race in § Verification's residual. Claude isn't told to keep away from doorman's FIFOs (D41).

**Other plugins:** the password crosses `$.process.run`'s stdin and stdout (the saved password's lookup) and the pane's `ui.input`, which are events another installed plugin can hook (gotchas § Mod API).

### Saved password (D16)

On with `rememberAcrossSessions`, once the start probe finds the keyring (§ Session start).

- **Entry:** attributes `application doorman user <user>`. The password goes in on `secret-tool store`'s stdin with no newline, never in argv, `$.state` or a message. `lookup` prints the exact bytes; a missing entry is exit 1 with empty stderr, no Secret Service is exit 1 with a message, and `store` overwrites (checked on gnome-keyring, 2026-12-22).
- **Held for the session:** while the option is on, `rememberMinutes` and the `ptrace_scope` rule don't apply, because the keyring already exposes the password.
- **Load:** a verified shim request that would authenticate looks the entry up when nothing is held, before it is queued, so the question can say "Password: remembered.". Requests arriving together share one lookup. It runs once a session, and again only after doorman has forgotten a password. A shim that has gone by the time the lookup ends is dropped unasked.
- **Save only what sudo accepted.** A password counts as accepted when the sudo it was sent to has gone without asking again (`onGone`), and it is still the remembered one. The end of the Bash call doesn't count, since sudo can outlive it. These are never saved:
  - one the same sudo asked again after, whatever became of the retry (asked, timed out, cancelled, the run ended, twice wrong, last try, locked, unverified);
  - one since forgotten, rejected by another sudo, or replaced by a newer one;
  - one that wasn't delivered (another FIFO holder, or `doorman-reply` failed);
  - one whose sudo goes while `faillock` has a failure on record. With `passwd_tries=1`, or a sudo killed before PAM answered, a wrong password ends sudo without a second ask. It is saved after a later sudo takes it.
- **The first save,** into no entry, says so and gives the `secret-tool clear` command. An entry read from the keyring is never written back, so one removed by another session stays removed.
- **Forget:** a rejected password, Forget password, and "Approve, type password again" drop every held copy (`forget` in `hooks/broker.ts`) and remove the entry, but only while it holds that password, since another session may have saved a newer one. A failed removal is reported with the command to run.
- **Failures** never block an approval: each `secret-tool` call has a timeout (half the prompt timeout, at most 30 s, since a locked keyring can show its own unlock dialog), and calls run one at a time (`queueKeyring`).
- **Turning the option off** leaves the entry in the keyring.

**Residuals:**
- Where `faillock` can't be read or `pam_faillock` isn't enabled (Ubuntu and Fedora by default), a wrong password taken by a sudo that never asks again is saved. The next session sends it once.
- A locked keyring can raise its dialog again at a save, even after it was dismissed at the lookup **(unverified)**.

## Prompts (`hooks/pane.tsx`)

One request at a time: the head of the broker's queue. An approve request is asked in Claude Code's own question dialog, or in the pane when it matches no call of Claude's (`isInPane` in `hooks/pane.tsx`), never in both. A password request sudo makes gets the pane (D26).

### Approval dialog

- **Asked with `$.agent.call`** by `askApproval` in `hooks/register.ts`, with the text from `approveQuestion`: unlike `$.ui.ask`, its question can be closed. `$.ui.ask` asks instead where `AskUserQuestion` is missing from the main loop's tools (`--disallowedTools`, a deny rule), since `$.agent.call` can't there. It takes the keyboard the way Claude Code's questions do, and it reaches Remote Control. Neither the question nor the answer reaches Claude (verified 2026-10-30, gotchas § Mod API).
- **Shows,** in short lines, since it's read on a phone too (user, 2026-10-30):
  - `$ sudo …`;
  - for a subagent's or teammate's command (`subagentsOf` in `hooks/register.ts`, from `$.agent.list()`):
    - "From a subagent (<type>), task: <the Agent call's description>", or "From a subagent that is no longer listed";
    - with several identical commands running, a line saying so and "Maybe from …" for up to three, without reasons, instead of these;
    - "Its reason, in its own words, not checked by doorman: <the Bash call's `description`>", or "It gave no reason.";
  - "Claude ran: …" ("The subagent ran: …" for a subagent), left out when it only repeats the `$` line. It is the only line ever cut, ending in "… N more characters";
  - "Covers: …" when the command has more than one sudo;
  - a lock line when pam_faillock has locked the account;
  - "Password: remembered." or "Password, if sudo asks: type it at the computer.";
  - "Other: a deny reason for Claude, never your password.";
  - "N more sudo request(s) wait after this one." when others are queued. One dialog at a time, so parallel Bash calls are asked one by one (user, 2026-10-30);
  - "Run as root? (#N, answer by HH:MM:SS)". The dialog is never redrawn, so it gives a clock time rather than a countdown that wouldn't move. The zone is read once in `session.start` with `date +%z`.
- **At most `MAX_QUESTION` characters** (`hooks/pane.tsx`), below the engine's limit (gotchas § Mod API). The `$` and Covers lines are what the user approves, so they are never cut: a question they push over the limit isn't asked (§ Approval).
- **Text a model wrote** (the command, `sudo`'s arguments, a subagent's type, task and reason) can't add a line or pass for doorman's: line breaks show as ⏎ and other control and format characters as � (`oneLine` in `hooks/pane.tsx`). The type, task and reason also have their spaces collapsed and their length capped (`snippet`). `askedPromptId` reads the request number from the last line only.
- **The number** tells this question from a dialog an earlier request left up. A reload doesn't restart the numbers (D39): `syncUi` writes the highest one shown to `lastId` in `$.state` before the question is asked, and `session.start` goes on from there. `/clear`, `/resume` and `/branch` reset `$.state`, but not the module's own count. So a number could come back only if one of them and then a reload happened after the last request, with its dialog still up.
- **Options:** Deny first, as the safe pick if the dialog were ever answered without a person, then Approve. While a password is remembered there's a third, "Approve, type password again" (`RETYPE`), which approves and forgets it (`onForget` in `hooks/broker.ts`), so sudo's prompt takes a fresh one. On a request that has ended it does neither.
- **Other's text** is the deny note sent to Claude. The question warns never to type a password there. A dismissal denies.
- **Asked again when Claude's turn ends** (an agent's proposal, accepted by the user 2026-12-25), while Remote Control is on: the Android app drops a question open at that moment, and keeps one asked later (gotchas § Mod API). `REASK_MS` after the main loop's turn ends, doorman withdraws the dialog then up and asks again (`askUntilAnswered` in `hooks/register.ts`), with the same text and deadline. One whose request has ended isn't asked again.
  - In the terminal and a browser the dialog closes and opens once, back on Deny, and loses what was typed under Other.
- **Closed when its request ends,** on every screen: after a timeout, the end of its Bash call, or once its process has gone. `syncUi` withdraws each dialog that isn't the head's.
  - The next question comes no sooner than `SETTLE_MS` after that, so a key meant for the closed one can't approve it (agent, 2026-12-25).
  - One asked with `$.ui.ask` stays up. A `ui.render` hook on `AskUserQuestion` finds it by its request number (`askedPromptId`) and draws "This request has ended, so any answer does nothing: press Esc to close it." above it. A late answer only logs that the request had already ended, without repeating the answer, which could be a mistyped password.
- **A reload closes the dialog,** on Remote Control too (gotchas § Live spike, § Mod API). Its request is lost with the module, and the new listener refuses the waiting sudo as it starts (§ Request protocol). Two cases still wait for the requester's own watchdog (`DOORMAN_WAIT`: twice the timeout, plus 15 s) or the end of the Bash call: no new listener starts, or the reload comes in the moment between removing a helper's FIFO and sending its password (D30), when the listener can't find it by name.

### Approval in the pane

For an unmatched request (D35). Claude Code draws no dialog while a `!` command runs, but does draw a pane.

- **Shows** (`unmatchedLines` in `hooks/pane.tsx`): "Run as root?" with the seconds left and how many wait behind it; `$ sudo …` as sudo got it, whole; "Not from a command Claude ran through its tools: expected if you just ran it with !, by itself or in a script. Otherwise deny it, since it may come from a subagent." (without the last part when `allowSubagents` is on); a lock line; whether a password is remembered.
- **Too long** is judged by the dialog's limit (`MAX_QUESTION`), and refused with the same note.
- **When it may not fit** the seated pane, which then scrolls to its buttons and leaves the start of the command out of view, it says to press ↑ and read from the start (`mayOverflow`, which errs towards saying so).
- **Deny, then Approve,** plus Forget password while one is remembered. The focus starts on Deny, so a stray Enter only denies. Approve does nothing in the first half second after the pane has opened (`SETTLE_MS` in `hooks/register.ts`), for keys meant for whatever had the keyboard before. Each button's key carries the request's number, so the focus can't stay on Approve from one request to the next.
- **Left and Right** move between the buttons, here and in the password pane, and stop at the ends (user, 2026-12-22, on this pane: "tab isnt the way to go about navigating naturally"). In the password field they move the cursor. Tab, Up and Down are Claude Code's own.
- **After Approve the pane stays open** ("Waiting for sudo…"), so in a narrow terminal the password follows with no second Enter (user, 2026-12-22: "why repeat i just pressed enter"). It closes when the sudo ends, or after 3 seconds without a password request (`LINGER_MS` in `hooks/register.ts`), so a passwordless command that runs long doesn't keep the keyboard.
- **Covers** only that sudo.
- **Esc** gives the keys back to the prompt; a second Esc ends a `!` command, and its request with it.
- **From a phone** it can't be answered, since a pane doesn't show there: it times out.

### Password pane

- **Opens only when sudo asks for a password** and none is held: a password request in the queue. A NOPASSWD command, or one inside the remember window, never shows it. It asks for focus right after the dialog was answered, when the prompt usually has the keys over an empty composer.
- **Shows,** kept short (user, 2026-10-30):
  - "sudo needs your password", or "Wrong password: one more try" on a retry, with the seconds left and how many requests wait behind it;
  - `$ sudo …` (the approved argv), and "Claude ran: …" in dim when it says more than that line. Both are cut short: the approval showed the sudo whole, and a pane seated inline wraps a long line and pushes its title out of view;
  - "Asked by: the real sudo, pid N" in dim (D9);
  - the wrong passwords left once some are used, or the last-try warning (§ Password).
- **Takes:**
  - a masked field labelled "Password", whose Enter hint reads "approve" (`submitLabel`);
  - Approve and Deny buttons, plus Forget password while a remembered one may be sent (a prompt queued before it was typed).

  No deny-reason field: the command was already approved, and no plain-text field sits beside the password.
- **Password field:**
  - `InputProps` has no mask, so each position is drawn as its own braille cell (`maskOf`, U+2801 onward). `unmask` maps the cells an edit leaves back to the characters they stand for, so Backspace, Delete and typing work anywhere in the field, as in a plain one. Cells out of order clear the field.
  - The real text lives only in a module `Map` in `hooks/pane.tsx`, never in `$.state`. `forgetTyped` drops it when the prompt is answered or the head prompt changes. `typed` in `$.state` is a redraw counter only.
  - Enter in the field approves. An empty Enter or Approve uses the remembered password if it may be sent, and otherwise does nothing, since it could only cancel sudo. A retry prompt always shows the field.
  - The field is drawn only while the pane has the keyboard (`isFocused`). Until then the pane says to press ctrl+x then Tab before typing, so a password never goes into Claude's composer.
- **Opening** (both uses of the pane): as a dialog (`paneOptions`): it asks for focus, holds toasts while it shows, and asks for 10 rows when seated inline above the prompt, or for an approval as many as it can get. The surface docks it beside the transcript in fullscreen from 110 columns. An unasked pane is seated only from 144 columns, or 110 once the user has opened it before. Below that, the band shows instead.
- **Band** above the prompt, while the pane isn't seated: "doorman: sudo needs your password (87s) · press Enter" ("your approval" for an approval), with a button for the mouse, which `1` in an empty prompt presses too.
  - Enter on an empty prompt opens the pane, with the keyboard: a `ui.key` hook in `hooks/pane.tsx`. NOT `1` as the way in: the user disliked it (2026-12-22). Enter does nothing but open the pane: it never answers, and for an approval the next Enter lands on Deny. No other key opens it, since a password's first character would be lost.
  - With text in the prompt, Enter sends that text as ever, and the band says "Ctrl+S to stash text, then Enter". Ctrl+S is Claude Code's own stash, and pressed again afterwards it brings the text back. doorman never touches it.
  - The band itself can't hold the field: it has no `isFocused`, and nothing can focus it but a click or ctrl+x Tab.
- **Focus:** `focus: true` on open is only a request: the surface grants it only while the prompt has the keys over an empty composer (verified live 2026-10-28). One pane opened unfocused mid-turn with an empty composer (2026-10-30), while an earlier one mid-turn got the cursor. That one was inline, after `holdToasts` and `rows` were added, and the earlier one was docked. The cause is **unexplained**: if the pane keeps opening unfocused, first try `paneOptions` without `holdToasts` and `rows`. The password field has `autoFocus`, and each new prompt also calls `$.ui.focus` on it (`focusKey`), because a pane already holding the keyboard keeps its ring where it was. Focus should start in the password field, never on a button (user, 2026-10-30).
- **One-word guard:** while a password is wanted, a one-word prompt typed at the terminal (`origin.kind` `composer`) is held back once with a `prompt.submit` `drop`, in case it's the password. The same text for the same prompt within 30 s goes through. The held text stays in module memory (`heldBack` in `hooks/register.ts`), and goes with the prompt. Whether a dropped prompt reaches the prompt history file is **(unverified)**.
- **Remote Control:** a pane doesn't show there (seen 2026-10-30), so a password can only be typed at the computer. A request that waits for one there times out without a faillock strike (D29). In the mobile element table (`e.surface === 'mobile'`) the pane offers Approve only while a password is held, and otherwise says "Password needed at the computer".
- **State:** drawn from `$.state` (`types/index.d.ts`): the prompt view, the time, whether the pane is placed, and the redraw counter. Beside them, the last request number shown (§ Approval dialog). Never the password.

## Options (`userConfig`)

Declared in `.claude-plugin/plugin.json` and read in `register` (`hooks/register.ts`).

| Option | Default | Meaning |
|:---|:---|:---|
| `timeoutSeconds` | 90 | Prompt timeout. `DOORMAN_WAIT` follows it: twice that, plus 15 s |
| `rememberMinutes` | 5 | Keep the password in memory across Bash runs; 0 = only for the current run. Off whatever the value when `/proc/sys/kernel/yama/ptrace_scope` is 0 or missing (D15) |
| `rememberAcrossSessions` | off | Save the password in the Secret Service keyring with `secret-tool` (§ Saved password). The description carries the warning |
| `dangerouslyAutoApprove` | off | "YOLO": approve every sudo without asking (D37, § Approval). The title, the description and a line at each session start carry the warning |
| `allowSubagents` | off | Ask a subagent's or teammate's sudo in the main session's dialog instead of denying it (§ Gate, § Approval dialog) |

A change in the config menu reloads the module with the new options, so waiting requests are refused and the remembered password is dropped.

## Out of scope

- The desktop app and the VS Code extension, for now (user, 2026-12-22). The gate denies sudo where `approver` is `host`. Neither has been tried.
- ssh/git askpass and an ssh relay (D8), macOS, Windows, sudoers changes (D7).

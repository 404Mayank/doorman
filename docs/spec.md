# Spec

> Source of truth for doorman's behavior and security model. Why: [decisions.md](./decisions.md). Verified platform behavior: [gotchas.md](./gotchas.md).

Anything marked **(unverified)** is inferred and still to be tested ([DOCS.md § Current state](./DOCS.md#current-state)).

## Security model

Claude's Bash commands and every hook run as the user. Anything a hook can read, Claude can read. So a stored or encrypted password the hook can decrypt is reachable (for example `secret-tool lookup …`). An approval click can also be faked: `wtype` and `makoctl` are installed and could likely click a zenity "Allow" button **(unverified)**.

The Claude Code sandbox can't hide the password either. Commands that start with `sudo` always stay inside the sandbox, and sudo can't elevate from inside it. The sandbox isn't configured on the dev machine.

So nothing that stores a password is a security boundary. By default doorman holds the password in memory only (D15). Opt-in remembering across sessions (D16) stores it where Claude can read it, and the user is warned. doorman is a consent and convenience system, not a lock.

Residual risks:
- Any program running as the user can open the pane and receive what is typed, or fake a prompt. The verified asker line helps, but a program timed to imitate sudo can still spoof it.
- A sudo that skips the shim (an absolute `/usr/bin/sudo`, or a script that resets `PATH`) still reaches the pane through `SUDO_ASKPASS` as long as `DISPLAY` is set. But a deny there happens at sudo's PAM step, so it can count as a failed login ([gotchas](./gotchas.md#pam_faillock-locks-sudo-after-failed-attempts-verified-2026-10-27)).
- Once an approved sudo has authenticated, sudo's own credential cache lets another sudo in the same Bash run (only that run, [gotchas](./gotchas.md#sudos-credential-cache-stays-inside-one-bash-call-verified-2026-10-27)) skip the password. The shim passes `-k`, so only a sudo that skips the shim can use the cache.
- A sudo that skips the shim for a `NOPASSWD` command gets no prompt at all.
- `su`, `doas` and polkit tools can't use the pane. On the dev machine, `pkexec`, `run0` and polkit-backed commands such as `systemctl restart` open hyprpolkitagent's dialog outside the CLI.

## Pieces

| Piece | Role |
|:---|:---|
| Gate: `tool.check` hook on Bash | Denies what doorman can't serve; lets sudo-only commands skip the classifier; never asks |
| Call recorder: `tool.call` hook on Bash | Records each running Bash call and the sudos found in it, and clears its approval when the run ends |
| `sudo` shim, first on Claude's `PATH` | Gets approval before the real sudo runs, then execs it with `-A -k` |
| askpass helper (`SUDO_ASKPASS`) | Gets the password from the mod for an approved, verified sudo |
| Listener | Owns the FIFO directory and passes requests between the shim, the helper and the mod |
| Prompt pane | Shows the request; takes the password, or Approve, or Deny with a note |

## Session start

1. Start the listener. It creates `$XDG_RUNTIME_DIR/doorman/<session>-<claude pid>/`, mode 0700.
2. Using `$.env.set`, prepend the shim's folder to `PATH`, and set `SUDO_ASKPASS` to the helper and `DOORMAN_DIR` to the FIFO folder. Whether `PATH` reaches Bash past Claude Code's shell snapshot is **(unverified)**. If it doesn't, the fallback is a classic `SessionStart` hook writing to `CLAUDE_ENV_FILE`, which the spike tests.
3. No system-prompt note (D12).

## Classifier

`classify(command)` is a pure function. It returns every privilege command it finds (`sudo`, or the `su` family), each with its argument words and whether they're static. Its own tokenizer works by command position (D19):
- it handles quotes, escapes, comments and heredoc bodies;
- it looks only at the first word of each command: after `;`, `&&`, `||`, `|`, `&`, `(`, `$(`, a backtick or a newline, skipping `VAR=x` prefixes and keywords such as `if`, `then`, `do` and `!`;
- it unwraps `env`, `command`, `exec`, `nohup`, `time`, `nice`, `timeout`, `stdbuf`, `setsid`, `xargs` and `find -exec`;
- it parses the text given to `sh -c`, `bash -c` and `eval` again, recursively;
- it matches by basename, so `/usr/bin/sudo`, `\sudo` and `sudoedit` count as sudo.

A word containing `$`, `$(…)`, a backtick or a glob is dynamic. An unparsable command classifies as "unclear", never as a deny.

## Gate (`tool.check`, Bash)

| Classifier finds | Caller | Result |
|:---|:---|:---|
| `su`, `pkexec`, `run0` or `doas` in command position | anyone | deny: "cannot take a password here; use sudo" |
| sudo | subagent or teammate (`agentId` set), or nobody to ask (`approver` absent) | deny: "only the main session can use sudo" |
| only sudo: every simple command is a sudo the classifier listed with all-static words (`sudo pacman -S foo`, `sudo a && sudo b`) | main loop with a person to ask | `next(e)`, then turn a plain mode `ask` into `allow` (D21). The doorman prompt is then the only review, and it happens before anything runs. |
| anything else: mixed (`make && sudo make install`, `sudo a \| grep x`), dynamic, unclear, or nothing | main loop with a person to ask | `next(e)` unchanged: the classifier, or the dialog in default mode, reviews the command as usual |

A plain mode `ask` is one with none of `rule`, `hook`, `setting` or `plugin` set on the verdict. A verdict a user's rule, a PreToolUse hook, a setting or another plugin decided is kept as it is. doorman never turns a `deny` into anything else.

## Call recorder (`tool.call`, Bash)

- Leaves the command unchanged (a rewrite would reach the permission dialog and rules, D18).
- Records `{ id, command, sudos: classify(command), agentId }`, then awaits `next(e)`.
- When the run ends, drops the record, the run's approval, and any password held only for that run.

## Shim (`sudo`)

1. Finds the real sudo: the next `sudo` on `PATH` after the shim's own folder.
2. Finds its Bash run: walks `/proc` parents up to the shell whose parent is Claude Code (the run's top shell). With no `DOORMAN_DIR`, or no such ancestor (not started from Claude's Bash), it execs the real sudo unchanged.
3. Passes through, with no approval, invocations that never authenticate: `-k`, `-K`, `-V` and `-h` on their own.
4. Sends the mod an approval request: its pid, the top shell's pid, and its argv. The mod matches the top shell's cmdline to a recorded Bash call.
5. Waits for the reply:
   - `ok`: exec the real sudo with `-A -k` added and `-n` removed. Same pid, so the helper's parent is the approved pid.
   - `deny <note>` or `timeout`: print `doorman: denied by user: <note>` or `doorman: approval timed out` to stderr and exit 1. The real sudo never runs, so PAM records no failure.

## Approval (D17, D18, D21)

The first sudo request in a Bash run opens the prompt with:
- the full Bash command;
- every sudo the classifier found in it;
- this sudo's argv.

Approving covers the whole run. A later request in the same run is approved without a prompt only when its argv matches a sudo the classifier listed with all-static words. Anything else gets its own prompt (strict): a dynamic sudo, one the classifier didn't list (such as a sudo inside a script), or one from a different run.

A deny or timeout covers the whole run too: every later sudo request in that run is denied without a prompt, with the same reason (D21).

A request whose run can't be matched, or has ended, is shown as unmatched and needs its own approval.

## Password

When the helper asks, the mod answers only if all of these hold:
- the helper's parent is the real sudo, with effective uid 0;
- that sudo's pid is an approved shim pid;
- its call is still running.

Where the password comes from:
- typed in the prompt;
- held for the current run, once an earlier sudo in it got the password;
- held in memory for `rememberMinutes` (D15);
- or, opted in, from cross-session storage (D16).

Wrong password: sudo calls the helper again. doorman drops any held password, shows the prompt again with "wrong password" and the tries left, and gives no automatic answer. Before asking for a password, doorman checks `faillock --user $USER`. If the account is locked, it says so instead of collecting a password that would be rejected.

## Prompt pane

- **Shows:**
  - the verified asker (sudo with effective uid 0);
  - "Claude ran" (the Bash command);
  - the sudos covered;
  - the time left;
  - "by subagent X" if a request ever arrives from one.
- **Takes:**
  - the password in a masked field, where Enter approves;
  - or an Approve button while a password is held;
  - a "Reason (optional)" field and a Deny button.
- **Timeout:** `timeoutSeconds`. Use `$.clock.after` guarded by an answered flag, and don't cancel the timer ([gotchas](./gotchas.md#mod-api-claude-code-21308-docs)).
- **Queue:** one request at a time, the rest queued.
- **Narrow terminal:** a band with "Open password prompt" when the pane can't seat, plus a slash command to reopen it.
- **Remote / mobile:** no `Input` there. Approve or deny by button, or through `$.ui.ask` with "Other" as the note, but only while a password is held. Otherwise deny with "password needed at the computer". Whether a mod pane or `$.ui.ask` reaches Remote Control is **(unverified)**.

## Options (`userConfig`)

| Option | Default | Meaning |
|:---|:---|:---|
| `timeoutSeconds` | 120 | Prompt timeout |
| `rememberMinutes` | 5 | Keep the password in memory across Bash runs; 0 = only for the current run |
| `rememberAcrossSessions` | off | Store the password across sessions in the Secret Service keyring (`secret-tool`); turning it on shows the warning, and it reports unavailable without a keyring (D16) |

All of them apply live. Later: `allowSubagents` (default off).

## Out of scope

ssh/git askpass and an ssh relay (D8), macOS, Windows, sudoers changes (D7).

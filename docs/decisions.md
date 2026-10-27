# Decisions

> Source of truth for what was decided and why, and which options were rejected. Behavior is specified in [spec.md](./spec.md). Research behind these choices is in [context/research.md](./context/research.md).

## Agreed

| # | Decision | Why |
|---|---|---|
| D1 | Build as a **mod** (a plugin with a hooks module), not a classic shell-hook plugin | A mod can draw a pane with a text input inside the CLI and desktop app. A classic hook can only call an external dialog (zenity), which the user disliked. |
| D2 | **Write doorman from scratch.** cc-askpass is a reference only (rules in [conventions.md](./conventions.md)). | User, 2026-10-27: cc-askpass was looked up only for comparison and didn't meet their needs. Replaces the earlier "trimmed fork" plan. |
| D3 | ~~Approval = the native permission dialog via a `tool.check` `ask`~~ **Replaced by D17.** | It cost two steps (approve, then type), and a deny at the password step can count as a failed login under pam_faillock ([gotchas](./gotchas.md#pam_faillock-locks-sudo-after-failed-attempts-verified-2026-10-27)). |
| D4 | The password is typed **locally in the pane only**, never in an `AskUserQuestion` or Remote Control dialog | A dialog answer becomes part of the transcript the model reads, and its free-text field isn't masked. The mobile surface has no `Input` anyway ([gotchas](./gotchas.md#mod-api-claude-code-21308-docs)). |
| D5 | **Subagents are denied sudo by default.** An `allowSubagents` option may come later. | A background subagent has no one at the keyboard, and a surprise pane would steal keystrokes. |
| D6 | `su`, `pkexec`, `run0` and `doas` are **denied with a redirect to `sudo`** | They can't take a password in the pane. |
| D7 | By default, store nothing on disk (D16 is the opt-in exception). **No sudoers changes are required.** sudo's default credential timeout is acceptable. A custom timeout is fine only if it can change live from settings without being intrusive. | User, 2026-10-27: doorman must be plug and play. Replaces the earlier plan for a `timestamp_timeout=0` sudoers drop-in. |
| D9 | Show the verified asker ("Asked by") and the Bash command it came from ("Claude ran") in the pane | Cheap, and it's the user's check against a program faking a prompt. |
| D10 | **Linux only** for now | User: doesn't use macOS or Windows. |
| D11 | **Plug and play:** installs as a plugin with no root or system setup | User: meant for others to install. |
| D12 | **No system-prompt note and no required flags** (such as telling Claude to use `-A`): doorman intercepts on its own | User, 2026-10-27. |
| D13 | A command that only mentions sudo (in a string, argument or commit message) **must not trigger** doorman. Detection must handle edge cases, not plain word matching. | User, 2026-10-27. Replaces the earlier "deliberately broad matching". |
| D14 | Remote use: allow a sudo when it falls inside the credential window, and provide a way not to be asked again. Mechanism: D15–D18. | User, 2026-10-27. |
| D8 | **No ssh/git askpass in v1** (`SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE=force`). doorman handles sudo only. The remote ssh relay is out of scope too. | User agreed, 2026-10-27. Costs of including it: those prompts get no approval step; host-key "yes/no" and username prompts would need an unmasked mode; it overrides an askpass the user may already have set up. |
| D15 | **The password is remembered in memory only, by default:** the mod holds it for `rememberMinutes` (default 5, 0 = type it every time), and a settings change applies live. Every command is still approved, but inside the window approval is one press. Remote: approve by button or `$.ui.ask` while the password is held; otherwise deny with "password needed at the computer". Remembering is off when `ptrace_scope` is 0. | User agreed, 2026-10-27. Claude's Bash can't read the mod's memory under `ptrace_scope` ≥ 1, which is inferred: the docs don't say how the hooks worker runs. |
| D16 | **Remembering across sessions is opt-in, with a warning shown** that Claude can read anything stored on disk. Off by default. Stored in the **Secret Service keyring through `secret-tool`** (NOT `$.store`). Where `secret-tool` or a Secret Service is missing, the option reports it's unavailable, with no plaintext fallback. | User agreed to opt-in, 2026-10-27, and left the store to whatever is more streamlined and safer for plug and play. The keyring is encrypted at rest and stays out of plaintext files and backups. `$.store` is a plain file under `~/.claude`. Claude can read both while the keyring is unlocked. |
| D17 | **One doorman prompt, before the real sudo runs.** The `sudo` shim asks doorman first. A deny or timeout exits without running sudo. The gate never asks, it only denies what doorman can't serve. NOT Claude Code's dialog first and then the pane. | User chose this over the two-step option, 2026-10-27. Deciding before sudo runs keeps denies out of pam_faillock's failure count. |
| D18 | **One approval per Bash run.** The first prompt lists every sudo the classifier found. A later sudo in the same run passes only when its argv matches a sudo the classifier listed (strict lines only, D19). A dynamic or unlisted sudo (such as one inside a script) gets its own prompt (strict, NOT loose). The run is identified by process ancestry: the shim walks `/proc` up to the shell whose parent is Claude Code, and matches that shell's cmdline against the Bash calls recorded in `tool.call`. An ambiguous match counts as unmatched. NOT a `DOORMAN_CALL=<id>` command rewrite: `tool.call`'s `next(e)` runs the permission prompt beneath, so the rewrite would show in the dialog, reach the classifier and break `Bash(...)` rule matching. Each Bash call, including parallel and background calls, has its own top shell whose parent is `claude`, and matching the top shell's `eval` text works live (both verified 2026-10-28). | User agreed, 2026-10-27: a long command with several sudos shouldn't stop the user repeatedly. Strict, because a dynamic argument's value isn't known when the prompt is shown. |
| D19 | **A strict recognizer, NOT a full shell tokenizer** (`hooks/classify.ts`, [spec.md § Classifier](./spec.md#classifier)). It accepts only a small grammar and reads those commands with certainty. Anything else is "not strict": the gate denies nothing and allows nothing for it, and the engine decides as usual. A real sudo inside it still reaches the shim at run time. | User chose this, 2026-10-28, after a review of the first tokenizer. That review found false denies on Claude's usual `git commit -m "$(cat <<'EOF' …)"` form, and many inputs (redirect-only commands, `((…))`, `${…}`, heredoc delimiters, zsh `} always`, `extendedglob` qualifiers) that it called sudo-only while real zsh or bash ran a payload. zsh and bash syntax is too large to parse safely. Costs: complex commands get no early su or subagent deny and no sudo listing in the first prompt; each of their sudos prompts on its own. |
| D20 | **A `sudo` shim first on Claude's `PATH`** gets approval, then execs the real sudo with `-A -k` (`-n` removed) | Meets D12 with no system-prompt note: `-A` removes the dependence on `DISPLAY`, and `-k` stops sudo's cache from skipping doorman. `PATH` from `$.env.set` reaches Bash, verified 2026-10-28 ([gotchas](./gotchas.md#live-spike-verified-2026-10-28-claude-code-21311-terminal)). |
| D21 | **Sudo-only commands skip the auto-mode classifier.** The gate turns a plain mode `ask` (none of `rule`, `hook`, `setting`, `plugin`) into `allow` only when all of these hold: the command is strict; every simple command is the bare word `sudo` with no `VAR=` prefix; its only redirects are fd dups, `/dev/null`, quoted heredocs or static herestrings; sudo has no `-s`/`-i`/`-e`/`-E` or `--shell`/`--login`/`--edit`/`--preserve-env`, matched by any unambiguous prefix as sudo's `getopt_long` does (an unknown or ambiguous long option also rules it out, and so do `-h`/`--host` and a `VAR=value` word before the command, which sudo reads as an environment setting while it keeps parsing options); no word after `sudo` is a shell, interpreter, `su`, `sudo` or `env` (`ROOT_SHELL` in `hooks/classify.ts`); doorman is armed (D28: `CAN_EXEC && hasSeenShim` in `hooks/register.ts`); and the tool's `ceiling` isn't `ask`. Any other command goes to the classifier, or the dialog in default mode. Verdicts from a rule, hook, setting or plugin are kept, and a `deny` is never overridden. A deny or timeout covers the whole Bash run. NOT feeding the classifier a justification (no documented channel, and text in the command would be prompt injection against a safety reviewer). NOT `allow` for every sudo command (unreviewed non-sudo parts; `; rm` still runs after a deny; overrides the user's rules). | User agreed, 2026-10-27. The root-shell exclusion was chosen 2026-10-28: arbitrary root code gets both reviews. For a sudo-only command the doorman prompt reviews everything before anything runs. |
| D22 | **MIT license** (`LICENSE`) | User chose it, 2026-10-28. It matches cc-askpass, so a borrowed snippet's notice fits. |
| D23 | **The mod verifies requests through `/proc`, never through what a request says.** A request is only `<type> <pid> <fifo>`. The argv comes from `/proc/<pid>/cmdline`, the requester must hold its FIFO, and a password goes only to a helper whose parent is the real sudo (effective uid 0) running exactly the approved argv. NOT request payload files. | Advisor review of the build plan, 2026-10-28: Claude's Bash can write to the request FIFO, so a trusted payload would let it read the password or get one command approved and run another. |
| D24 | **An unreachable listener means deny.** The shim never falls through to the real sudo while `DOORMAN_DIR` is set. | Falling through would let a NOPASSWD command run unapproved. |
| D25 | **`SUDO_ASKPASS` is set only by the shim**, for the sudo it execs, not for all of Claude's Bash. | A sudo that skips the shim then fails before PAM ("a terminal is required") instead of costing a faillock strike through a denied askpass. |
| D26 | **The password is collected in the approval prompt**, before the shim execs. An empty field means none is held; a later helper request opens a password-only prompt that warns cancelling costs a strike. | Advisor review: D17 keeps denies away from PAM only if the deny happens before sudo runs. |
| D27 | **The prompt timeout is 90 s**, counted from a request's arrival. | Under the Bash tool's 120 s default, so the prompt's own timeout answers before the Bash call or the requester's watchdog gives up. |
| D28 | **D21 arms itself at run time.** It's off until a verified shim request arrives from a matched run in this session, which proves a bare `sudo` reaches the shim (no alias or function in the way), and stays off in M1. | Advisor review, 2026-10-28. |

## Options considered

| Option | Stored password? | Agent can bypass? | Effort per command |
|---|---|---|---|
| **A. Type the password each time** (in-CLI pane or zenity askpass) | No | Only within sudo's credential cache after you typed it | Approve, then type |
| B. Stored password (`sudoplz`, keyring askpass) | Yes | Yes (the agent can read what a hook can read) | One click |
| C. Root helper service with phone approval (ntfy/Telegram) | No | No (the decision is on the phone) | Tap on phone. Most work. |
| D. FIDO key with `pam_u2f` | No | No (needs a physical touch) | Approve, then touch. Needs a security key; none found on this laptop. Not verified to work through sudo without a terminal. |

**Chosen: A.** Revisit D if a security key is bought, or C if phone approval is wanted.

### Why not just zenity

sudo runs the `SUDO_ASKPASS` program and takes what it prints to stdout as the password. `zenity --password --timeout=60` shows a masked field with OK and Cancel, prints the text on OK, and exits non-zero on Cancel or timeout. A mod does the same job inside Claude Code: a small helper that sudo calls, a FIFO to the mod, and a pane with a masked input.

### Routes weighed (2026-10-25)

| Route | What it is | Gets you | Misses |
|---|---|---|---|
| Gate + zenity (NOT chosen) | ~30-line gate hook (`ask` on sudo/su/doas/pkexec/run0) + ~15-line `SUDO_ASKPASS` script running `zenity --password --timeout=60` | Native approval dialog, deny-with-note, a free timeout, other tools gated | Password typed in a separate zenity window, outside the CLI and easier to fake (what the user disliked about sudoplz) |
| Gate + stock cc-askpass (NOT chosen) | Install cc-askpass unmodified and write only the gate mod | Native approval, deny-with-note, other tools gated, in-CLI pane, no fork | No timeout and no deny-note in the password pane |
| Trimmed fork of cc-askpass (superseded by D2) | Gate + a slimmed cc-askpass with timeout and deny-note added | All of the above | Maintaining a fork |

### Mod vs classic plugin

A mod wins on:
- a pane with a text input inside the CLI and desktop app;
- starting the listener and setting `SUDO_ASKPASS` for Claude's commands without rewriting each one;
- timers (`$.clock`) for the timeout;
- testing with `claude plugin test`.

A classic plugin (shell hooks) wins on working in `claude -p`, the SDK, and surfaces that can't show the pane (the mobile app can't show an input field).

# Decisions

> Source of truth for what was decided and why, and which options were rejected. Behavior is specified in [spec.md](./spec.md). Research behind these choices is in [context/research.md](./context/research.md).

## Agreed

| # | Decision | Why |
|---|---|---|
| D1 | Build as a **mod** (a plugin with a hooks module), not a classic shell-hook plugin | A mod can draw a pane with a text input inside the CLI and desktop app. A classic hook can only call an external dialog (zenity), which the user disliked. |
| D2 | **Write doorman from scratch.** cc-askpass is a reference only (rules in [conventions.md](./conventions.md)). | User, 2026-10-27: cc-askpass was looked up only for comparison and didn't meet their needs. Replaces the earlier "trimmed fork" plan. |
| D3 | Approval = the **native permission dialog**, from a `tool.check` hook returning `ask` | Auto mode can't skip a hook-made ask, and deny-with-note is built in. Should work in Remote Control **(unverified)**. Costs two steps: approve, then type the password. **Under review:** see P1. |
| D4 | The password is typed **locally in the pane only**, never in an `AskUserQuestion` or Remote Control dialog | A dialog answer becomes part of the transcript the model reads, and its free-text field isn't masked. The mobile surface has no `Input` anyway ([gotchas](./gotchas.md#mod-api-claude-code-21308-docs)). |
| D5 | **Subagents are denied sudo by default.** An `allowSubagents` option may come later. | A background subagent has no one at the keyboard, and a surprise pane would steal keystrokes. |
| D6 | `su`, `pkexec`, `run0` and `doas` are **denied with a redirect to `sudo`** | They can't take a password in the pane. |
| D7 | Store nothing on disk. **No sudoers changes are required.** sudo's default credential timeout is acceptable. A custom timeout is fine only if it can change live from settings without being intrusive. | User, 2026-10-27: doorman must be plug and play. Replaces the earlier plan for a `timestamp_timeout=0` sudoers drop-in. |
| D9 | Show the verified asker ("Asked by") and the Bash command it came from ("Claude ran") in the pane | Cheap, and it's the user's check against a program faking a prompt. |
| D10 | **Linux only** for now | User: doesn't use macOS or Windows. |
| D11 | **Plug and play:** installs as a plugin with no root or system setup | User: meant for others to install. |
| D12 | **No system-prompt note and no required flags** (such as telling Claude to use `-A`): doorman intercepts on its own | User, 2026-10-27. |
| D13 | A command that only mentions sudo (in a string, argument or commit message) **must not trigger** doorman. Detection must handle edge cases, not plain word matching. | User, 2026-10-27. Replaces the earlier "deliberately broad matching". |
| D14 | Remote use: allow a sudo when it falls inside the credential window, and provide a way not to be asked again. The mechanism is still open (P3, P4). | User, 2026-10-27. |

## Open

- **D8: local ssh/git askpass.** Setting `SSH_ASKPASS` with `SSH_ASKPASS_REQUIRE=force` sends ssh key passphrases, ssh passwords and git HTTPS logins to the pane. Without it, those prompts fail because Claude's Bash has no tty. Costs:
  - those prompts get no approval step;
  - host-key "yes/no" and username prompts aren't secrets, so the pane would need an unmasked mode;
  - it overrides an askpass the user may already have set up.

  Proposed: leave it out of v1, maybe an opt-in setting later. Awaiting the user. The remote ssh relay is out of scope either way.

## Proposed, awaiting the user (2026-10-27)

- **P1: approve at the real sudo, not at the command text.** Approval happens when sudo calls the askpass helper. The mod reads the exact command from `/proc/<sudo pid>/cmdline` (effective uid 0, so it can't be faked) and shows one prompt: the command, the Bash command it came from, the password, Deny with a note, and a timeout. This replaces D3's two steps. The gate stops asking for sudo and only filters (P2). Open question: keep the native dialog in front of it as well?
- **P2: classify by command position.** A pure `classify(command)` sits on our own tokenizer:
  - it handles quotes, escapes, comments and heredocs;
  - it looks only at the first word of each command, skipping `VAR=x` prefixes and keywords;
  - it unwraps `env`, `command`, `exec`, `nohup`, `time`, `nice`, `timeout`, `stdbuf`, `setsid`, `xargs` and `find -exec`;
  - it parses `sh -c`, `bash -c` and `eval` text again, recursively;
  - it matches by basename (`/usr/bin/sudo`, `\sudo`, `sudoedit`).

  sudo passes in the main loop and is denied for subagents or when `approver` is absent. The `su` family is denied. An unclear case passes, because the real sudo still reaches the prompt. A mere argument does nothing.
- **P3: sudo shim on `PATH`.** A `sudo` shim runs the real sudo with `-A -k`. `-A` removes the dependence on `DISPLAY`. `-k` means sudo ignores its own cache, so every sudo reaches doorman. This meets D12 with no system-prompt note. It depends on `PATH` from `$.env.set` reaching Bash **(unverified)**. Fallback: rewrite the command in `tool.call`.
- **P4: doorman's own password window.** The mod keeps the password in memory only, for `rememberMinutes` (default 5, 0 = type it every time), changeable live. You still approve every command, but inside the window it's one press. Remote: approve by button or `$.ui.ask` while the password is held. Otherwise deny with "password needed at the computer". Remembering is off when `ptrace_scope` is 0. Remembering across sessions isn't offered, because anything on disk can be read by Claude. Alternative: an opt-in keyring store with a warning.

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

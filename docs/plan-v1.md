# Plan: v1

> Working doc for finishing v1 (branch `v1`, started 2026-12-22). When v1 is done, its lasting facts move to [spec.md](./spec.md), [decisions.md](./decisions.md) and [gotchas.md](./gotchas.md), and this file goes.

## What the user asked for (2026-12-22)

- Complete the plugin, the keyring option (D16, "Build it, opt-in") and sudo for subagents ("Build it for v1") included.
- "make sure its use is generilzable across at the very least across linux platforms running CC so other people can use it when released", without the user's exact setup.
- A private GitHub repo for now. CI and similar come when it goes public. README and packaging take inspiration from cachebeat. An intuitive icon that grabs attention.
- Live tests in tmux, driven by Haiku. A fresh Opus review after a substantial amount of code.

## Rules for every agent

- Never type, store or guess a password for a real account. Password flows run in containers, with a throwaway user and password.
- Never run a real sudo on the host.
- Read AGENTS.md, and the spec sections named in your brief, before changing code.

## 1. Keyring (D16)

Option `rememberAcrossSessions` (boolean, default false). Its description carries the warning: Claude can read the saved password while the keyring is unlocked.

- **Store:** `secret-tool`, attributes `application doorman user <user>`. The password goes in on stdin with no newline, never in argv.
- **Facts** (checked with secret-tool on gnome-keyring, 2026-12-22): lookup prints the exact bytes; a missing entry is exit 1 with empty stderr; no Secret Service is exit 1 with a message on stderr; store overwrites.
- **On start,** with the option on: a missing `secret-tool` or service is reported once (`warn`), and doorman goes on as if the option were off. No plaintext fallback.
- **Load:** when a verified approve request arrives and nothing is held, so the question can say "Password: remembered.". Bounded, since a locked keyring can show its own unlock dialog. Once per session unless the entry changes.
- **While the option is on,** a password is held for the whole session: `rememberMinutes` and the `ptrace_scope` rule don't apply, because the keyring already exposes it.
- **Save only a password sudo accepted:** the sudo it went to ended without asking again. The first save says so, and how to remove it.
- **Forget:** a rejected password, Forget password, and "Approve, type password again" also remove the saved entry, but only if it still holds that password (another session may have saved a newer one).
- The last-try rule (D31) holds: a saved password isn't sent on the last try.

## 2. Subagents (replaces D5's deny when on)

Option `allowSubagents` (boolean, default false).

- **Off:** as today, denied with `SUBAGENT_DENY`.
- **On:** a subagent's or teammate's sudo, background ones included, is asked in the main session's approval dialog, in any session with a person at the prompt (`session.start`'s `isInteractive`). The types say `approver` is absent for a background subagent, so the gate doesn't use it there (2.1.355 gave `person`). Without a person: denied.
- **The question adds** one line naming the agent (its type and task description, from `$.agent.list()`), and one with the Bash call's own `description`, labelled as the agent's words, not checked by doorman. Both are model-written: one line each, bounded in length, no newline, so they can't pass for doorman's lines.
- No doorman tool for the reason: the Bash tool's `description` already carries one.
- D21, one approval per run, deny covers the run, timeouts: unchanged.

## 3. Any Linux

Works, or says clearly why not, on mainstream distros: Debian, Ubuntu (sudo-rs on current releases), Fedora, openSUSE, Arch, Alpine.

- Scripts under dash, bash and busybox sh, with GNU and busybox `find`, `awk`, `od`, `readlink`.
- Bash and zsh as Claude's shell (`evalText`).
- Without `pam_faillock`, without `XDG_RUNTIME_DIR`, without a keyring, with sudo-rs.
- No path, user name or tool of the dev machine in code.
- An end-to-end harness in containers: real Claude Code, a scripted stand-in for the model API, real sudo and PAM, a throwaway user. It covers the password flows no agent may run on the host: right, wrong, twice wrong, last try, locked.

## 4. Packaging

Marketplace file, manifest metadata, icon, README for users, contributor notes. Install tested from a local folder, then from the private repo.

## Order

1 and 3's harness in parallel (`hooks/` against `tests/e2e/` and `bin/`), then 2, then 4. Then an Opus review at high effort, fixes, live runs by Haiku, docs condensed, private repo.

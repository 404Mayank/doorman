# Research notes

> Context material: the 2026-10-25 research behind doorman. It isn't kept current: decisions live in [decisions.md](../decisions.md), behavior in [spec.md](../spec.md), verified facts in [gotchas.md](../gotchas.md).

Sources: the original sudo conversation, session `941056a7-906b-4810-b8d2-f4a68b7096da` (2026-10-16), and the design session `89b3b39a-6711-4ee6-967f-c1bfbdc1a7a4` (2026-10-25).

## The goal

Claude can use sudo with the same kind of approval as Claude Code's manual-approval mode:
- every sudo command is held for approval before it runs;
- approve, or deny with a note that Claude reads;
- a timeout;
- the password is held somewhere the agent can't read;
- it lives inside Claude Code (CLI and desktop app, ideally Remote Control), not in a separate system dialog like `sudoplz`'s zenity popup.

## Dev machine (2026-10-25)

- Linux, niri session. Claude Code 2.1.296 at first check, 2.1.308 by the end. Permission mode `auto`.
- Present: `su`, `pkexec`, `run0`. Absent: `doas`, `sudo-rs`.
- `hyprpolkitagent` running. `wtype` and `makoctl` installed.
- No fingerprint reader or security key found. No `sandbox` key in `~/.claude/settings.json`.
- `/etc/sudoers` isn't readable without root, so the sudo timestamp settings are unknown.

Later facts are in [gotchas.md](../gotchas.md#machine-facts-verified-2026-10-27).

## Prior art

- There's no official Claude Code feature. Every tool pairs a `PreToolUse`-style hook with sudo's `SUDO_ASKPASS` (`sudo -A` runs a helper instead of prompting on a tty).
- [GoneTone/cc-askpass](https://github.com/GoneTone/cc-askpass) (MIT, v0.2.0, commit `aead482`) is itself a mod:
  - a pane inside Claude Code shows `$ <command>`, `Asked by:`, `Claude ran:` and a masked password field;
  - it stores nothing;
  - it supports Linux, macOS and Windows, plus an ssh relay, and needs Claude Code ≥ 2.1.286;
  - it sets `SUDO_ASKPASS`, `CC_ASKPASS_DIR`, `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE=force`, and `DISPLAY=:0` if unset;
  - it appends a system-prompt note telling Claude that sudo can ask, so Claude doesn't add `-n`.

  Install: `/plugin marketplace add GoneTone/cc-askpass`, `/plugin install cc-askpass@cc-askpass`, `/reload-plugins`.
- [crypdick/sudoplz](https://github.com/crypdick/sudoplz) ([write-up](https://www.ricardodecal.com/projects/sudoplz-approving-sudo-commands-in-claude-code-and-cursor/)) shows the command in a zenity dialog and decrypts a stored password with your SSH key after Allow. That's a stored password plus a fakeable click.
- [dgutson/claude-sudo-askpass](https://github.com/dgutson/claude-sudo-askpass) uses a desktop password dialog. Its native-GUI feature request was closed "not planned".
- [dominikamann/sudo-inbox](https://github.com/dominikamann/sudo-inbox) is for headless servers: agents queue scripts that you approve from another session.
- [broisnischal/claude-sudo](https://github.com/broisnischal/claude-sudo) keeps the password in the OS keyring, with a policy and an audit log.
- [Making sudo work with AI agents](https://www.dgt.is/blog/2026-03-10-ai-sudo-with-agents/) uses a global sudo timestamp plus a hook that polls `sudo -n true` while you run `sudo -v` elsewhere. Weakness: the cache is shared.
- See also the [nutchanon.org privilege escalation hook](https://nutchanon.org/blog/claude-code-sudo-hook/) and [anthropics/claude-code#1135](https://github.com/anthropics/claude-code/issues/1135).

### What cc-askpass lacks

- no timeout on the pane (only a 10-minute watchdog in the helper);
- no deny-with-note: Esc/Cancel sends an empty answer and sudo just fails;
- no per-command approval before the password prompt;
- no handling of `su`, `doas`, `pkexec` or `run0`: they don't use askpass (`su` and `doas` read the tty; `pkexec` and `run0` use polkit);
- it fails with the Bash sandbox on, does nothing under `claude -p` or the SDK, and the mobile app can't show the input.

## cc-askpass code map (@ aead482)

The 2026-10-25 size estimate for a stripped-down helper and listener was 150–250 lines, with about 100 for the pane (upstream's pane is `register.tsx` 873–976). Upstream as a whole is about 1,400 lines (`register.tsx` + `core.ts`).

| File | Lines | Role |
|---|---|---|
| bin/askpass | 129 | helper: `--serve` mode and sudo/ssh/git ask mode; 10-minute watchdog; reply via FIFO |
| hooks/core.ts | 414 | pure logic: request parsing, `ps` parsing, `applyMaskedInput`, `AnsweredPids`, Bash-command matching, line clipping |
| hooks/register.tsx | 977 | module state, listener (`runServe`, 708), verification (`verify`, 186), env (`setEnv`, 555), pane render (873–976), `session.start` (775), `prompt.compose` (795), `tool.call` recorders (803, 813), `ui.close` (843), band (850) |
| hooks/testkit.ts, `*.test.ts` | ~2,400 | fake serve process, recorder, mock clock and env; pane, lifecycle and core tests |

## Mod APIs noted on 2026-10-25

- `on('tool.check', { tool: 'Bash' }, …)`: input `{ tool, input: { command }, agentId? }`, result `{ decision: 'allow'|'ask'|'deny', reason? }`.
- `$.ui.ask(question, options)`: the engine's `AskUserQuestion` dialog.
- `$.ui.open`, `ui.render` on `Pane`, `Input`, `Button`; `$.process.spawn` and `run`; `$.env.set` and `get`; `$.clock.after`, `every` and `sleep`; `$.command.register`.
- Checks: `claude plugin validate <dir>`, `tsc -p <dir>`, `claude plugin test <dir>`.

# Gotchas

> Source of truth for verified behavior of sudo, the Claude Code Bash tool and the mod API that the design depends on. The design itself is in [spec.md](./spec.md).

## sudo and askpass (sudo 1.9.17p2, verified 2026-10-27)

Probe: a helper that logs `/proc/$PPID/status`, prints to stderr and exits 1, run as `SUDO_ASKPASS=<helper> sudo [-A] -k true` from Claude's Bash tool.

| Fact | Consequence |
|:---|:---|
| The Bash tool has no tty (`tty` prints `not a tty`). | Plain sudo can't prompt. |
| With no tty, sudo uses `SUDO_ASKPASS` **without `-A`**, but only while `DISPLAY` is set. With `DISPLAY` unset it fails with `a terminal is required to read the password`. | Either `-A` is passed or `DISPLAY` is set. `DISPLAY` isn't set on headless machines, over ssh or on Wayland-only setups. |
| The helper's stderr shows in Claude's Bash result. | A deny or timeout reason can reach Claude through the helper's stderr. |
| When the helper exits 1 with no output, sudo prints `no password was provided` and stops after one helper call. It doesn't retry. | A deny doesn't bring the prompt back. |
| The helper's parent is `sudo` with `Uid: <user> 0 0 0` (effective uid 0). | A process running as the user can't fake this, so it proves the request comes from the real sudo. |

## Machine facts (verified 2026-10-27)

`kernel.yama.ptrace_scope` = 1: a process can't read the memory of a process that isn't its own child. `DISPLAY=:0` and `WAYLAND_DISPLAY=wayland-1` are set in Claude's Bash. `SSH_ASKPASS` and `GIT_ASKPASS` are unset. `/usr/bin/zenity` is installed.

## Mod API (Claude Code 2.1.308 docs)

- A hooks module may import only the plugin's own files, through `import` declarations. A module that uses `import()` doesn't load. It has no Node or DOM, and `claude-code` is types only at run time. So there are no npm packages: a shell tokenizer must be written or vendored as plugin files.
- The `mobile` element table has no `Input`, only `Box`, `Text`, `Button`, `Svg`, `Link`, `Code` and `Markdown`. Nobody can type a password on the phone.
- `InputProps` has no mask prop. A masked field has to show bullets and rebuild the real text from `onInput`.
- `tool.check` input carries `approver`. When it's absent, nobody can be asked (a background subagent, `-p`). `agentId` is set inside a subagent or teammate loop.
- `tool.call` can rewrite a Bash call's `command` with `next({ ...e, command })`. `tool`, `tool_use_id` and `agentId` are pinned.
- `$.env.set` changes the environment of every Bash child started afterwards. Whether a `PATH` set this way survives Claude Code's shell snapshot is **(unverified)**.
- `$.ui.ask` uses the engine's AskUserQuestion dialog. It rejects when dismissed and under `-p`.
- `$.process.run` and `spawn` take an argv with no shell. There is no socket API.
- The module's own variables reset on every hot reload. `$.state` lasts for the session and `$.store` across sessions. `$.store` is on disk, so Claude can read it.
- The first file written under `~/.claude/dev-mods/<session>/` makes the engine ask, once, whether to turn on session-written mods. To develop from this repo instead, use `claude --plugin-dir <repo>`.
- Upstream notes that cancelling a `$.clock` timer slows the test kit's mock clock (Claude Code 2.1.296). Guard the timer with a flag instead of cancelling it. **(unverified here)**

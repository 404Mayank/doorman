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

## sudo's credential cache (verified 2026-12-22)

- **`sudo -A -k <command>` leaves the cache alone,** neither using nor updating it: a `sudo -n true` right after it, in the same shell, was refused, and one after `sudo -A -k -v` too. A cache an earlier plain `sudo -A true` had filled still worked afterwards. The same on sudo 1.9.17p2 (Fedora) and sudo-rs 0.2.14 (Ubuntu), in containers. The shim always passes `-k`, so a doorman sudo leaves nothing to reuse.
- **Without `-k`** the cache works within one shell, but not from one Bash call to another (`sudo -A -v && sudo -n true` succeeded; `sudo -n true` from a separate Bash call 9 s later failed, 2026-10-27).

## NOPASSWD rules skip askpass (verified 2026-10-27)

`sudo -n -l` lists the user's `NOPASSWD` entries without a password. sudo runs those commands without calling the askpass helper. Only the shim's approval step (D17) sees them.

## sudo option parsing (verified 2026-10-28, sudo 1.9.17p2)

- sudo accepts any unambiguous prefix of a long option: `sudo --vers` prints the version, so `sudo --sh` is `sudo --shell`. Anything that reads sudo's options has to resolve prefixes too (`parseSudoArgs` in `hooks/sudo-options.ts`).
- From sudo's source, parse_args.c (read, not run): a `VAR=value` word before the command is taken as an environment setting, and option parsing continues after it, so `sudo A=1 -s` is a root shell. `-h` on its own takes the next word as a host when that word isn't an option, and sudoers accepts the local hostname, so `sudo -h <hostname> -s` is a root shell too. `-a` and `-c` are in the option table but compiled out on Linux.

## pam_faillock locks sudo after failed attempts (verified 2026-10-27)

`/etc/pam.d/system-auth` uses `pam_faillock`, and `/etc/security/faillock.conf` is all defaults: lock after 3 failures within 15 min, for 10 min. These are pam_faillock's documented defaults, not read from a file. `faillock --user $USER` lists the failures without root.

- **A helper that exits 1 costs a strike.** Verified 2026-10-30: `SUDO_ASKPASS=<exit 1> sudo -A -k true` printed "no password was provided", and `faillock` gained a `V` row. Three of them would lock the user out of sudo everywhere for 10 min.
- **Killing sudo while askpass waits costs none.** Verified 2026-10-30: `kill -KILL <sudo pid>` sent as the user succeeded, since sudo's real uid is the user's. sudo exited 137 and `faillock` gained no row. So doorman's askpass helper kills its sudo whenever it fails (D29). Verified 2026-10-30 with the helper itself: real `sudo -A -k true` with `SUDO_ASKPASS=bin/doorman-askpass` and `DOORMAN_DIR` unset printed the helper's note and exited 137, and `faillock` gained no row.
- **The table's rows.** With `TZ=UTC0`, `faillock --user` prints its times in UTC. A row looks like `2026-10-30 02:32:56 SVC   sudo   …   V`, and only `V` rows count. `hooks/faillock.ts` parses this.
- A successful sudo clears the failures: `system-auth` runs `pam_faillock.so authsucc`. After a wrong try and then the right one, `faillock` showed no rows, while the sudo log kept the failure (seen 2026-10-30).
- While the account is locked, the correct password is rejected with "Sorry, try again", and those attempts aren't recorded.
- After a wrong password, sudo calls askpass again, up to 3 tries (`passwd_tries`). A deny (helper exit 1) stops it.
- From pam_faillock's source (`check_tally`, read 2026-10-30, not run): it counts valid failures within `fail_interval` of the *latest* failure, not of now, and locks while `now <= latest + unlock_time`. Once that passes, the next attempt voids every old row (`FAILLOCK_FLAG_UNLOCKED`), even though `faillock --user` still lists them as `V` until then. Arguments on the `pam_faillock.so` line in `/etc/pam.d` would override `faillock.conf`. doorman reads only the file.

- **Interrupting Claude cost a strike** (verified 2026-12-22 on Fedora and Arch): Esc or closing the terminal while the password prompt waits signals the Bash call's processes. The helper died of it, and the sudo left behind counted a failed try. So the helper traps HUP, INT and TERM, and kills its sudo as on any other failure. sudo-rs counted none even without the trap.

## Ubuntu, Fedora and Arch (verified 2026-12-22, `tests/e2e/run.sh`)

Ubuntu 26.10 (sudo-rs 0.2.14), Fedora 45 and Arch (sudo 1.9.17p2), Claude Code 2.1.355.

- **sudo-rs behaves like sudo here.** It takes `-A`, `SUDO_ASKPASS` and `-k` with a command. While askpass waits its comm is `sudo` and its uids are `<user> 0 0 0`, though `/usr/bin/sudo` links to `/usr/lib/cargo/bin/sudo`. A failing helper stops it after one call, a wrong password brings up to 3 calls, and it dies of a `kill -KILL` sent as the user. Only its messages and the prompt it gives the helper differ.
- **pam_faillock is on by default only on Arch.** Ubuntu and Fedora ship the binary, and `faillock --user` exits 0 with no rows, so doorman shows no tries left.
- **A container user has no `XDG_RUNTIME_DIR`.**
- `/bin/sh` is dash on Ubuntu and bash on Fedora and Arch.

## Claude Code without an account (verified 2026-12-22, Claude Code 2.1.355)

How `tests/e2e/` runs it, with no network:

- `ANTHROPIC_BASE_URL` at a local server and a dummy `ANTHROPIC_API_KEY` are enough, and `--plugin-dir` mods load. `~/.claude.json` needs `hasCompletedOnboarding`, the key under `customApiKeyResponses.approved` (its last 20 characters), and `hasTrustDialogAccepted` for the project.
- Auto mode stops at each Bash call, because its safety check needs Anthropic's server. An allow rule for `Bash` with `disableAutoMode: "disable"` avoids it and the offer to turn it on.
- Every message needs its own `id`: Claude Code merges replies that share one.
- Session titles come from separate requests, which carry no `tools`.
- The question dialog can ignore a key sent the moment it appears.
- At 100 columns the pane isn't seated by itself: the band shows, and the pane that Enter (or `1`) opens has the keyboard.

## A reply FIFO is open to the same user (verified 2026-10-30)

- **The race:** a `cat` on a requester's reply FIFO, run as the user, won the race for the reply 5 of 5 times, and the requester got nothing. `read` takes one byte at a time while `cat` drains the pipe.
- **After the path is removed,** `readlink /proc/<pid>/fd/4` gives `<path> (deleted)`, and writing through that link still reaches the reader. While `read` waits, bash also holds the FIFO on fd 0.
- **The holder scan:** `find /proc/[0-9]*/fd -lname …` lists holders of a deleted FIFO in about 25 ms across 350 processes. `-lname` is GNU findutils.

Consequence: a deny or timeout must end before sudo reaches PAM, which is why the shim gets approval first (D17).

## Live spike (verified 2026-10-28, Claude Code 2.1.311, terminal)

Run with `claude --plugin-dir <repo>` in a second terminal session.

- **`PATH` reaches Bash.** A `PATH` prepended with `$.env.set` in `session.start` comes first in every Bash call, in a fresh session, after `/clear` and after `/reload-plugins`. The shell snapshot doesn't contain it, so Claude Code applies its own `PATH` after sourcing the snapshot. The result doesn't depend on timing.
- **Process tree.** Every Bash call, including parallel calls and `run_in_background`, runs in its own top shell, and that shell's parent is the `claude` process. A `$.process.run` child's parent is the same `claude` process, so the mod learns Claude Code's pid from that child's `$PPID`.
- **`tool.check` in a terminal.** The input is `{ approver: 'person' }`, with no `agentId`, `ceiling` or `isReadOnly`. In auto mode, `next(e)` resolves to `{ decision: 'ask', reason }` with no `rule`, `hook`, `setting` or `plugin`, before the auto-mode classifier decides. So D21's plain-mode-ask test matches. Manual mode gives the same verdict and then shows the dialog.
- **Reloads.** `/reload-plugins` and `/clear` don't rerun `session.start` while the module is unchanged (verified 2026-10-28; an env counter stayed at 1). A changed hooks file in the `--plugin-dir` folder and a changed option each reload the module, which reruns it (verified 2026-12-24, 2.1.358). So a listener spawned in `session.start` lives as long as the module. Env set by an earlier run stays, and `$.env.get` reads it (verified 2026-12-24, 2.1.358). The old listener ended about 1.1 s after `settings.json` changed, and the new one was up within 0.1 s of that (in the containers of `tests/e2e/`).
- **A reload closes the mod's open `$.ui.ask` dialog** (verified 2026-12-24, 2.1.358, in the containers of `tests/e2e/`, both after a file of the hooks changed and after an option changed in `settings.json`). The old copy's code did nothing more: its waiting sudo got no reply. Since D40 the new listener refuses it. The dialog goes from Remote Control too (§ Mod API).
- **`/proc` from the mod.** `$.fs.read` reads `/proc/<pid>/status` and `cmdline`. `$.fs.list('/proc/<pid>/fd')` lists fds, and `$.fs.stat(<fd>, { resolve: true }).realPath` gives the target: a FIFO a child holds shows as its path. `$.fs.stat` on a FIFO answers `kind: "other"`. `$XDG_RUNTIME_DIR` is listable. None of these asked for permission (verified 2026-10-28).

## zsh in Claude's Bash (verified 2026-10-28)

- Claude's zsh snapshot (`~/.claude/shell-snapshots/snapshot-zsh-*.sh`) sets `extendedglob` and `nullglob`. But the Bash tool's wrapper runs `setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL` before it evals the command, so Claude's commands run with them off. The classifier rejects those characters anyway.
- **The Bash call's top shell** has argv `[/usr/bin/zsh, -c, "<preamble> && eval '<command>' < /dev/null && pwd -P >| /tmp/claude-…-cwd"]`. Each `'` in the command is written as `'"'"'`. The ` < /dev/null` is there when the command doesn't redirect its own stdin, and absent otherwise (both seen 2026-10-28). `evalText` in `hooks/runs.ts` reads both forms.
- **The shim's `/proc/<pid>/status` says `Name: sudo`**, because a script's comm is its file name. Only the effective uid 0 tells the real sudo apart (`isRealSudo`).
- A command made only of redirects still acts: `> f <<'EOF'` runs `$NULLCMD` (`cat`) and writes the heredoc to `f`, and `< f` runs `$READNULLCMD`.
- `{ a } always { b }` runs `b` after `a`, and a lone `}` closes a group anywhere on the line.
- `=cmd` expansion fires after a leading empty quote: `sudo ''=bash` passes `/usr/bin/bash` to sudo. bash keeps it literal.
- These are why the classifier rejects those characters and constructs instead of parsing them (D19).

## Reading another process's memory (verified 2026-10-27)

With `kernel.yama.ptrace_scope` at 1, a process can't read the memory of a process that isn't its own child. Remembering the password relies on it (D15).

## Mod API (Claude Code 2.1.308 docs)

- A hooks module may import only the plugin's own files, through `import` declarations. A module that uses `import()` doesn't load. It has no Node or DOM, and `claude-code` is types only at run time. So there are no npm packages: a shell tokenizer must be written or vendored as plugin files.
- **A `!` command** (verified 2026-12-22, 2.1.355): it runs in the same shell wrapper as a Bash call, but raises no `tool.call` or `prompt.submit`. Its `session.append` (`<bash-input>`) comes once it has ended. While it runs, a `$.ui.ask` dialog isn't drawn, and a pane is, with the keyboard. The first Esc there returns the keys to the prompt, and the second ends the command.
- A module imports its own files without the extension (`import { classify } from './classify'`). `claude plugin validate`, `tsc` and `claude plugin test` accept this (verified 2026-10-28, Claude Code 2.1.311).
- Before the engine has laid `.claude-plugin/types/` (the mod hasn't loaded yet), type-check with a scratch tsconfig outside the repo that extends the repo's and includes `claude-code.d.ts` from the skill's types folder.
- The `mobile` element table has no `Input`, only `Box`, `Text`, `Button`, `Svg`, `Link`, `Code` and `Markdown`. Nobody can type a password on the phone. Since 2.1.355 the types list `Input` and `Select` there too, sent only to an app that says it draws them; a phone on Remote Control still draws no pane (user reports on anthropics/claude-code#103763 and #99217, to 2.1.353).
- In the test kit, `$.ui.resolve(e)` on `surface: 'mobile'` still returns `Input` and `Select` (verified 2026-10-30, Claude Code 2.1.312), so test `e.surface === 'mobile'` rather than whether `Input` exists. Whether the real mobile surface does the same is **(unverified)**.
- **A long `Text` line in a pane** wraps, docked and inline (verified 2026-12-22, 2.1.355; on 2.1.312 it was clipped). Inline, the pane gets as many rows as the layout spares whatever `rows` asks for: 14 at 100×50 in the default renderer, and enough for 25 in the classic one (`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1`, also a fallback after a failed start). A taller tree is scrolled to keep the focused element in view, so its top is hidden with nothing to say so; ↑ and ↓ scroll it.
- `autoFocus` places the focus ring only when the pane takes the keyboard. When the next prompt replaces the tree in a pane that's already focused, the ring stays where it was, such as on Deny (seen live 2026-10-30).
- **`$.ui.ask` from a mod reaches Remote Control** (verified 2026-10-30, Android): its dialog showed on the phone and was answered there, including free text under "Other". Neither the question nor the answer went into Claude's context or the session transcript. A doorman pane doesn't show on Remote Control. `$.ui.ask` can't be closed by the mod. The test's own `$` has no `ui.ask`; a register test answers the mod's call with a `tool.call` hook on `AskUserQuestion` returning `{ result: { questions, answers: { [question]: label } } }` (untested).
- **The Android app drops a question that is open when Claude's turn ends** (verified 2026-12-25, 2.1.357). Claude Code sends no cancel for it: the terminal and claude.ai in a browser keep it, and an answer from the browser still arrives. Opening the chat again doesn't bring it back. So the question of a background sudo that asks just before the turn ends can't be answered on the phone. One asked after the turn has ended stays, and can be. doorman asks again for that reason (spec § Approval dialog): the phone keeps a question asked about a second after the turn's end. A permission prompt of Claude Code's own, from a background subagent, stays on the phone too: only questions go. A reload of the mod does send a cancel, and the question goes from the phone and the browser within about a second.
- **A mod can close a question it asked with `$.agent.call`** (verified 2026-12-25, 2.1.357): `$.agent.call({ tool: 'AskUserQuestion', input }, { signal })` shows the same dialog, and aborting the signal closes it and sends Remote Control a `control_cancel_request`. The call then resolves to `{ deny }`, as it does for Esc, so read `signal.aborted`. 2.1.355's types have it too.
  - It needs the tool in the main loop's list, which `$.tool.list()` shows: with `--disallowedTools AskUserQuestion` it answers `{ deny }` unasked, while `$.ui.ask` still asks. In `dontAsk` mode neither asks.
  - Question and answer stay out of the transcript, as with `$.ui.ask`.
  - In auto and plan mode it asks with no permission prompt first, and a user's `PreToolUse` and `PermissionRequest` hooks see the call, as they do `$.ui.ask` (verified 2026-12-25, 2.1.358).
- **`$.env.get('CLAUDE_CODE_BRIDGE_SESSION_ID')` is set while Remote Control is on,** and unset once it is turned off (verified 2026-12-25, 2.1.357; Claude Code documents the variable for Bash and hook processes).
- **A mod can't close its own `$.ui.ask` dialog** (2026-10-30, test kit).
  - The idea: a `tool.call` hook can abandon what's beneath it by settling first (`next.signal`), so the mod could hook its own `AskUserQuestion` call.
  - Why it fails: none of the mod's own `tool.call` hooks is called for its own `$.ui.ask`, not only the calling hook.
  - Whether a live session differs is **(unverified)**.
  - So a leftover dialog stays until the person answers it or presses Esc. Claude's turn goes on regardless.
  - On Android Remote Control, a leftover dialog stays up after the timeout until Claude's turn ends. It doesn't say that its request has ended, since only the terminal draws doorman's line, and Approve there does nothing (verified 2026-12-25, 2.1.357). On 2.1.312 the back button didn't close it (user, 2026-10-30). The request for a cancel option on `$.ui.ask`, [anthropics/claude-code#106162](https://github.com/anthropics/claude-code/issues/106162), was closed as stale on 2026-12-10, and 2.1.357 has none. So doorman asks with `$.agent.call` where it can.
- `$.ui.log` already prefixes the plugin's name, so a text starting `doorman: ` shows it twice (seen live 2026-10-30).
- **Only a `Pane` and the band hold a focus ring** (`UiFocusComponent`). A `ui.render` tree for `AskUserQuestion` must keep the engine's dialog node, with nothing below it. So the native question dialog can't host a masked field, and its "Other" box is plain text (from the types, 2026-10-30).
- **Where a pane is seated is the surface's choice:** docked beside the transcript in fullscreen from 110 columns, otherwise inline above the prompt. `rows` sizes the inline block, `holdToasts` and `closeOnEscape` make it act as a dialog, and a mod can't force inline.
- The test kit raises no `ui.focus` for `$.ui.focus` while no mounted pane holds the keyboard, so a focus move can only be checked live.
- An `Input`'s `label` is drawn with `: ` after it, so a label ending in `:` shows twice (seen live 2026-10-30, Claude Code 2.1.312).
- `InputProps` has no mask prop. A masked field has to draw its own mask and rebuild the real text from `onInput`.
- `tool.check` input carries `approver`. When it's absent, nobody can be asked (a background subagent, `-p`). `agentId` is set inside a subagent or teammate loop.
- `tool.call` can rewrite a Bash call's `command` with `next({ ...e, command })`. `tool`, `tool_use_id` and `agentId` are pinned.
- `$.env.set` changes the environment of every Bash child started afterwards, and returns `{}` on success.
- **Enter can open a pane at any width** (verified 2026-12-22, 2.1.355, 100 columns): `$.ui.open` from a `ui.key` hook on the prompt, before `next`, counts as the person's act, so the pane is placed and focused. After a `$.ui.ask` answer it doesn't, nor with `placement: 'full'`.
  - Keys sent 20 ms or more after that Enter all reached the pane's field, in order. Sooner, they were lost (sent at once) or landed in Claude's prompt (10 ms).
  - Two Enters read at once raise no `ui.key`, so nothing opens; the next one does.
  - The test kit has no way to raise `ui.key`.
- **Pane focus.** `$.ui.open({ focus: true })` is a request: the surface focuses the pane only while the prompt has the keys over an empty composer. In a live session the doorman pane opened unfocused when stray text sat in the composer, and keys went to Claude's composer until ctrl+x Tab. It opened focused when the composer was empty (both 2026-10-28). The band is focused the same way.
- **Left and Right in a focused pane** do nothing there, and Left opens the agents view (user, 2026-12-22, 2.1.355). A `ui.key` hook on the pane gets them first and can move the focus with `$.ui.focus`. Up and Down move it by themselves.
- **A pane that opens by itself doesn't say where its focus starts** (verified 2026-12-22, 2.1.355, 200 columns): no `ui.focus` arrives for the `autoFocus` element, and `$.ui.focus` on it is denied with "the focus moved meanwhile". One opened by the person's key does say. So start from the `autoFocus` element, and follow `ui.focus` from there.
- **Other plugins can see the password.** `$.process.run` raises a `process.run` event carrying `init.stdin`, and pane typing raises `ui.input` with its `value`. A hook in another installed plugin can read both (from the types).
- **Waiting in the test kit** (2026-12-22). A UI act doesn't wait for work the plugin started elsewhere, such as from its listener loop. The mock clock's `settle()` does. What a test leaves running, a pending `$.tool.call` included, ends while the next test runs, and its calls reach that test's stand-ins: a stray reply there, or "no implementation for …". So `tests/register.test.tsx` has its own `test`, which ends its stand-ins and settles before the next one. To see such faults, run several copies at once on two cores: `taskset -c 0,1 claude plugin test <copy>`.
- **Test kit.** A test's own `$` has no `fs` or `process`. Hooks a test registers do answer the plugin's calls: `on('fs.read' | 'fs.list' | 'fs.stat' | 'process.run' | 'env.get' | 'env.set', …)` answering `{ value }`, and `process.spawn` as an async generator. `mock.env(on, …)` didn't answer `$.env.get` in a `session.start` test (unverified why); direct `env.get` and `env.set` hooks work.
- **A section added in `prompt.compose` reaches the main session's system prompt** (verified 2026-12-22, 2.1.355), at its end, from the first request on: `session.start` had finished by then. A general-purpose subagent's system prompt didn't have it.
- **`context` on a `tool.call` answer reaches the model** (verified 2026-12-22, 2.1.355): the next request carries it in a reminder beside the result, as "tool.call hook additional context: …".
- **sudo's message without a terminal** is `sudo: a terminal is required to read the password; …`, and on sudo-rs `sudo: A terminal is required to authenticate` (seen 2026-12-22).
- `$.ui.ask` uses the engine's AskUserQuestion dialog. It rejects when dismissed and under `-p`.
- **It also rejects a question over 2,000 UTF-16 units** (verified 2026-12-22, 2.1.355: 2,000 was asked, 2,002 wasn't). Only the error's text tells that ("InputValidationError: …") from Esc ("The user doesn't want to proceed with this tool use…").
- **A Bash call in the background answers while its shell runs on** (verified 2026-12-22, 2.1.355). `next(e)` in `tool.call` resolves with `result.backgroundTaskId`, for `run_in_background` and for Ctrl+B midway (then also `backgroundedByUser`). The shell stays a child of `claude`, with the same `eval '…'` form.
- `$.plugin.root` keeps a symlink in the plugin's path (verified 2026-12-22 with a linked `--plugin-dir`).
- `$.process.run` and `spawn` take an argv with no shell. There is no socket API.
- The module's own variables reset on every hot reload. `$.state` survives one, and lasts until the session ends or `/clear`, `/resume` or `/branch` (from the docs, 2026-12-24). `$.store` lasts across sessions. `$.store` is on disk, so Claude can read it.
- The first file written under `~/.claude/dev-mods/<session>/` makes the engine ask, once, whether to turn on session-written mods. To develop from this repo instead, use `claude --plugin-dir <repo>`.
- Upstream notes that cancelling a `$.clock` timer slows the test kit's mock clock (Claude Code 2.1.296). Guard the timer with a flag instead of cancelling it. **(unverified here)**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/logo-wordmark-on-dark.svg">
    <img src="assets/logo/logo-wordmark.svg" alt="doorman" height="72">
  </picture>
</p>

**Claude asks for sudo. You decide, command by command.**

![doorman's question in Claude Code. Claude wants to run sudo apt install and sudo systemctl enable for nginx, and the choices are Deny, Approve, or typing a reason](assets/approve.png)

[![Tested on Claude Code 2.1.355](https://img.shields.io/badge/Claude_Code-tested_on_2.1.355-d97757)](https://code.claude.com/docs/en/plugins/mods/overview)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

doorman is a Claude Code mod for Linux. When Claude runs `sudo`, Claude Code asks you first. If sudo then wants your password, you type it into a pane inside Claude Code. The password isn't put in the conversation.

It needs no root access to install and no changes to sudoers. It is a consent and convenience tool, [not a security boundary](#security).

## Install

Inside Claude Code:

```
/plugin install doorman --marketplace 404Mayank/doorman
```

Then restart Claude Code.

## Requirements

- **Linux**, with `sudo` or `sudo-rs` and GNU findutils. Tested on Ubuntu 26.10 (sudo-rs), Fedora 45 and Arch. It doesn't work on Alpine, whose BusyBox `find` can't run the check doorman makes before it sends a password.
- **A sudo that asks for one password.** One-time codes and other second prompts aren't supported: doorman takes a second question from the same `sudo` to mean the password was wrong.
- **Claude Code's command-line app, in a terminal.** That is the only place doorman has been tested. The desktop app and the VS Code extension aren't supported for now, and may be later. In `claude -p`, `sudo` is refused with a message, since nobody can answer. Tested on versions 2.1.355, 2.1.357 and 2.1.358. Mods need 2.1.287 or later, and versions before 2.1.355 are untested with this release. Check yours with `claude --version`.
- **`secret-tool`** and a running keyring, only if you turn on saving the password.

## What it looks like

Claude runs `sudo pacman -S ripgrep && sudo systemctl restart sshd`. Claude Code's question dialog asks:

```
$ sudo pacman -S ripgrep
Claude ran: sudo pacman -S ripgrep && sudo systemctl restart sshd
Covers: sudo pacman -S ripgrep · sudo systemctl restart sshd
Password, if sudo asks: type it at the computer.
Other: a deny reason for Claude, never your password.
Run as root? (#1, answer by 14:32:07)

Deny    Approve
```

- **Approve** runs it. The one approval covers the `sudo` commands listed. Any other `sudo` from the same run, such as one inside a script, asks again. A command that runs in the background keeps its approval, or its refusal, until it ends.
- **Deny**, or Esc, refuses every `sudo` in that run. So does Deny at the password, or not answering in time.
- **Other** denies too, and sends Claude what you type as the reason.

If sudo wants a password, a pane opens:

```
sudo needs your password · 87s
$ sudo pacman -S ripgrep
Claude ran: sudo pacman -S ripgrep && sudo systemctl restart sshd
Asked by: the real sudo, pid 48213
Password: ⠁⠂⠃⠄
Approve  Deny
```

The blocks show doorman's wording. Claude Code decides how the dialog and the pane are drawn.

- Type the password only when the field is showing. If the pane says to press ctrl+x then Tab first, your keys are still going to Claude.
- In a narrow terminal, a line above the prompt says `press Enter` to open the pane. If you have text in the prompt, Enter would send it, so press Ctrl+S to stash the text first. Ctrl+S brings it back afterwards.
- While sudo waits for a password, a one-word message to Claude is held back once, in case it is the password. Send the same word again within 30 seconds to send it.

## How it behaves

- **When Claude uses it.** doorman tells Claude it can use `sudo`, but only when the task really needs root. With [YOLO](#yolo) on, it doesn't say so.
- **Remembering.** A typed password is kept in memory for 5 minutes, so the next command needs only Approve. To drop it, choose **Approve, type password again** in the dialog: doorman forgets it, deletes it from the keyring if it was saved there, and the pane asks for a new one. **Forget password** does the same without approving anything. That button is in doorman's own pane, so you see it when doorman asks about a `!` command while a password is remembered, or if you typed one for another `sudo` while this one waited for its own.
- **Permission prompts.** A command made only of `sudo` calls skips Claude Code's own permission prompt and the auto mode check: doorman's question is its only review. One too long for the question to show whole gets both. Your own permission rules and hooks still apply. The first `sudo` of a session may still get both. A command that mixes `sudo` with anything else gets Claude Code's usual review, and then doorman's.
- **Passwordless commands.** A `NOPASSWD` command still needs your approval. It never asks for a password.
- **Your own `!` commands.** Claude Code can't show its question while a `!` command runs, so doorman asks about a `sudo` in one, or in a script it starts, in its own pane. The focus starts on Deny: to approve, press → and then Enter. The same pane then asks for the password if `sudo` wants one. If a request like that appears and you didn't just run something, deny it.
- **Several at once.** Requests are asked one at a time.
- **From your phone.** With [Remote Control](https://code.claude.com/docs/en/remote-control), you can answer the approval question on your phone (tested on Android). A password can only be typed at the computer, and a `!` command's `sudo` can only be approved there. The Android app drops a question that is still open when Claude finishes its reply, as can happen with a `sudo` in the background. So while Remote Control is on, doorman takes such a question down and asks it again a second later, on every screen. After a request times out, its question can stay on screen, and answering it does nothing. In the terminal, press Esc to close it.
- **Subagents** can't use `sudo` unless you turn on **Let subagents ask for sudo**.

## What it refuses

- `su`, `doas`, `pkexec` and `run0` in a plain command. Claude is told to use `sudo`.
- `sudo -S` and `sudo -A`, which would take the password from somewhere else.
- A request you don't answer in time (90 seconds by default).
- A `sudo` command too long to show you whole (about 1,500 characters). Claude is told to put long content in a file first. A long Bash command around a short `sudo` is cut in the question, which says by how much.
- A third password try on one `sudo`. After two wrong ones, doorman stops it.
- Any `sudo`, if doorman's listener has stopped during the session. It waits up to 10 seconds for the listener first.

If doorman can't start at all, it says so, and `sudo` behaves as it would without the mod.

## If your account gets locked

Some distros, Arch among them, lock sudo after repeated wrong passwords (`pam_faillock`). By default it takes 3 wrong tries, and the lock lasts 10 minutes. Where `faillock` reports your failures, doorman warns you before the last try and won't send a remembered password on it. While any failure is on record, it also asks again instead of sending a password that no `sudo` has accepted yet. Don't count on that if several `sudo` commands are given wrong passwords at the same moment.

If you are locked, wait for the unlock time, or clear your failures from a terminal:

```sh
faillock --user "$USER" --reset
```

## Settings

In Claude Code, open `/plugin`, choose doorman under **Installed**, then **Configure options**. A change reloads doorman, which refuses waiting requests and drops the remembered password.

<details>
<summary><b>All settings</b></summary>

| Setting | What it does | Default |
| --- | --- | --- |
| Prompt timeout (seconds) (`timeoutSeconds`) | How long a request waits before it is denied. A request queued behind another can wait up to twice as long. Claude's Bash tool gives up after 120 seconds by default, so keep this below that | 90 |
| Remember the password (minutes) (`rememberMinutes`) | How long a typed password is kept in memory. 0 asks for it on each new run. Remembering is off if `kernel.yama.ptrace_scope` is 0 or missing, and doorman says so when a session starts | 5 |
| Save the password in the keyring (`rememberAcrossSessions`) | Saves a password sudo accepted in your desktop keyring, so later sessions only need Approve. **Claude can read it while the keyring is unlocked.** It is then held for the whole session, whatever the two rules above say | off |
| Let subagents ask for sudo (`allowSubagents`) | Asks you about a subagent's or teammate's `sudo` instead of refusing it. The question shows its task and its stated reason, which doorman doesn't check | off |
| YOLO: approve every sudo without asking (`dangerouslyAutoApprove`) | **Dangerous.** See [below](#yolo) | off |

Subagents were also tried in a real session. The keyring setting was tried by hand with GNOME Keyring, on one machine.

</details>

### YOLO

With `dangerouslyAutoApprove` on, doorman stops asking "Run as root?". Every `sudo` runs, including one hidden in a script Claude starts. **One bad command can wipe the machine**, so use it only on one you can afford to lose, such as a throwaway VM.

- You still type the password when `sudo` wants one. If it is remembered, saved in the keyring, or not needed (`NOPASSWD`), nothing stops the command.
- Claude Code's own permission mode still applies, also to commands made only of `sudo`: it asks you, or auto mode checks them. In bypass mode nothing does.
- Subagents still need their own setting, but a `sudo` that doorman can't trace to a command is approved too.
- doorman reminds you at the start of each session, and tells Claude that nobody checked the command.

## Security

doorman makes sure you see a `sudo` before it runs, and keeps your password out of the conversation. It can't protect you from software that is trying to get around it. Claude's commands run as your user, with the same rights as anything else you run.

**What it does:**

- Unless you turn on [YOLO](#yolo), asks before each run of `sudo` that reaches it, showing the arguments it read from the running process.
- Gives the password only to a real `sudo` that you approved, with the arguments you approved.
- By default, keeps the password in memory only.

**What it doesn't do:**

- **It can be skipped.** `/usr/bin/sudo` by full path, a script that resets `PATH`, or an alias or function named `sudo` gets no doorman question. Nor does a `!` command you type in the first moment, while Claude Code is still starting. Without a terminal such a `sudo` normally fails. It still runs if the command is `NOPASSWD`, or if you have set `SUDO_ASKPASS` yourself.
- **The password can be stolen.** Anything that runs as you can capture it, a command you approve included. For example, a command that changes `PATH` can make doorman's own helper load other code, and a program can draw a fake prompt or open the pane to receive what you type. No tool that runs as your user can prevent this. doorman catches the simple case, another program reading its password channel. So approve only commands you understand, not only their `sudo` part.
- **Other plugins can see it.** A Claude Code plugin you have installed can read what you type in the pane and what doorman passes to other programs. A plugin that answers questions by itself would answer doorman's too.
- **The keyring setting gives it up.** While the keyring is unlocked, any command, Claude's included, can read the saved password with `secret-tool`.
- **Approval means root.** What you approve runs as root, including anything it starts. An editor or pager run with `sudo` can open a root shell.

If that is not enough for your machine, don't let Claude use `sudo`.

## Update and uninstall

Update, then restart Claude Code:

```sh
claude plugin marketplace update doorman
claude plugin update doorman@doorman
```

Uninstall:

```sh
claude plugin uninstall doorman@doorman
claude plugin marketplace remove doorman
```

If you turned on saving the password, delete it too. Uninstalling doesn't, and neither does turning the setting off:

```sh
secret-tool clear application doorman user "$(id -un)"
```

doorman can leave its request folders behind: `$XDG_RUNTIME_DIR/doorman/`, which your system clears when you log out, or `/tmp/doorman-*` where there is no runtime folder. You can delete them when no Claude Code session is running.

## Privacy

- doorman has no telemetry and makes no network calls. It sends nothing to its author.
- Claude's system prompt gets a short note that it can use `sudo`, but only when the task really needs root (not with YOLO on).
- Claude sees the output of the commands you approve, and why one was refused, with any reason you typed. After the first `sudo` it also gets a short note, which you don't see, that nothing is cached and you are asked each time (or, with YOLO on, that you weren't asked). It isn't given your password.
- The approval question, with the command in it, goes wherever Claude Code shows its questions, including your phone if Remote Control is on.
- The password is held in memory, and written to your keyring only if you turn that on.
- To do its job, doorman reads process information under `/proc`, your `PATH`, `/etc/security/faillock.conf` and your `faillock` record.

## Contributing

See [the contributing guide](docs/contributing.md).

## License

[MIT](LICENSE)

## Disclaimer

doorman is a personal project, shared in good faith, with no warranty. It helps you run commands as root: read each one before you approve it. You use it at your own risk, and its author isn't responsible for damage, data loss, a locked account or a disclosed password.

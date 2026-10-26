# Spec

> Source of truth for doorman's behavior and security model. Why: [decisions.md](./decisions.md). Verified platform behavior: [gotchas.md](./gotchas.md).

This is the 2026-10-25 design, updated for decisions agreed since. Proposals P1–P4 in [decisions.md](./decisions.md#proposed-awaiting-the-user-2026-10-27) would change the gate and the flow below. Revise this file when they're settled.

## Security model

Claude's Bash commands and every hook run as the user. Anything a hook can read, Claude can read. So a stored or encrypted password the hook can decrypt is reachable (for example `secret-tool lookup …`). An approval click can also be faked: `wtype` and `makoctl` are installed and could likely click a zenity "Allow" button **(unverified)**.

The Claude Code sandbox can't hide the password either. Commands that start with `sudo` always stay inside the sandbox, and sudo can't elevate from inside it. The sandbox isn't configured on the dev machine.

So nothing that stores a password is a security boundary, and doorman stores nothing on disk. doorman is a consent and convenience system, not a lock.

Residual risks:
- Any program running as the user can open the pane and receive what is typed, or fake a prompt. The verified "Asked by" line helps, but a program timed to imitate sudo can still spoof it.
- The gate is pattern matching and can be bypassed by indirection. The pane is the real checkpoint.
- sudo's credential cache can let a later sudo run without the pane (see the cache check in [DOCS.md](./DOCS.md#current-state)).
- `su`, `doas` and polkit tools can't use the pane. On the dev machine, `pkexec`, `run0` and polkit-backed commands such as `systemctl restart` open hyprpolkitagent's dialog outside the CLI.

## Gate (`tool.check` hook, tool `Bash`)

Pure function `classifyCommand(command) → 'sudo' | 'other-privilege' | null`, then:

| Command runs (as a command, also `/usr/bin/sudo`) | Caller | Result |
|---|---|---|
| `sudo` | main loop (`agentId` absent) | `{ decision: 'ask', reason }`: the reason shows the command and says the password pane follows |
| `su`, `pkexec`, `run0`, `doas` | main loop | `{ decision: 'deny', reason }`: "cannot take a password here; use sudo" |
| any of the above | subagent or teammate (`agentId` set), or nobody to ask (`approver` absent) | `{ decision: 'deny', reason }`: "only the main session can use sudo" |

- A command that only mentions sudo must not match (D13). Detection design: P2.
- A script that calls sudo inside it isn't caught by the gate. The pane is the backstop, because every real sudo password request reaches it.
- Per the API docs, a hook-made `ask` goes to a person, no classifier's allow settles it, and a saved whole-tool rule doesn't keep it.

## Password pane

Flow:
1. The listener creates a FIFO directory, `$XDG_RUNTIME_DIR/doorman/<session>-<claude pid>`, mode 0700.
2. The mod sets `SUDO_ASKPASS` and its own FIFO-directory variable for Claude's commands. sudo calls the helper without `-A` only while `DISPLAY` is set ([gotchas](./gotchas.md#sudo-and-askpass-sudo-1917p2-verified-2026-10-27)). How doorman ensures that without a system-prompt note (D12) is P3.
3. sudo runs the helper. The helper writes `pid<TAB>prompt` to the request FIFO and waits on a reply FIFO.
4. The mod verifies the asker: the parent is sudo with effective uid 0. It finds the Bash command Claude ran, draws the pane, and writes the answer to the reply FIFO.

Features:
- a request queue;
- retry detection;
- a masked input that shows bullets and rebuilds the real text, because `Input` has no mask prop;
- a focus warning;
- a narrow-terminal band with an "Open password prompt" button;
- a slash command to reopen the pane.

Out of scope: an ssh relay to remote hosts, macOS, Windows. Local ssh/git prompts are open (D8).

## Reply protocol, timeout, deny

1. **Status protocol.** The reply is two lines: a status (`ok` | `deny` | `timeout`), then a payload (the password, or a note). On `deny` or `timeout` the helper prints a message to stderr and exits 1. Claude reads it in the Bash result, for example `doorman: denied by user: <note>` or `doorman: approval timed out`. Verified: stderr passes through, and sudo doesn't retry.
2. **Timeout.** Default 120 s, option `timeoutSeconds`. Use `$.clock.after` guarded by an answered flag. Don't cancel the timer ([gotchas](./gotchas.md#mod-api-claude-code-21308-docs)).
3. **Deny-with-note.** A "Reason (optional)" input and a Deny button next to Cancel. The note travels through the status protocol.
4. **Agent in the pane.** `tool.call` carries `agentId`. Record it with each Bash command, so the pane can say "by subagent X" if a request ever arrives from one.

## Options (`userConfig`)

`timeoutSeconds` (default 120). Later: `allowSubagents` (default false). P4 would add `rememberMinutes`.

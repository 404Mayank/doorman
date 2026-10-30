# Handoff: doorman M2 (password entry)

> **Update 2026-10-30, next step: the approval redesign (user agreed, after a spike).**
> - **The approve step moves to `$.ui.ask`**, Claude Code's own question dialog. It takes the keyboard by itself and works on Remote Control (gotchas § Mod API).
>   - Options: Deny first, as a safe default if the dialog ever auto-resolves (`afkTimeoutMs` exists; unverified), then Approve. Text typed under "Other" becomes the deny reason, and a dismissal is a deny.
>   - The question text carries the argv, "Claude ran", "Approving covers", the lock state and "password remembered", and ends with a question mark. Build it with a pure `approveQuestion(view)` in `hooks/pane.tsx`.
>   - A late answer to a request that has already ended does nothing; log that.
> - **The pane opens only for kind `password` prompts**, when sudo actually asks. `syncUi` in `hooks/register.ts` asks approve prompts and opens the pane only for password prompts.
>   - Strip the approve-only lines from the pane: "Leave it empty…", and the approve lock block.
>   - The band shows only for password prompts.
>   - This reverses D26 (password collected in the approval prompt). The helper's kill (D29) makes cancelling a password prompt free.
> - **Drop the `doorman: ` prefix** from `$.ui.log` texts (`io.log`, `io.warn`, and the `session.start` logs). Deny notes keep it.
> - **Tests:** `tests/register.test.tsx` drives approvals through the pane today. Add a `tool.call` `AskUserQuestion` stub that answers from a queue, then approve through it and type passwords in the password pane.
> - **Docs:** amend D26 and spec § Approval, § Password and § Prompt pane. Rerun the live check, including on Remote Control.
> - **Live check still to do:**
>   - the cursor after a mid-word Backspace;
>   - the thief test (DOCS.md build order, step 3, item 8);
>   - whether focus lands in the password field.


> Temporary handoff for the next agent: what's in progress and how to continue. Not project documentation; delete when the work lands.

## Goal, and why the work paused

Build M2 of the sudo approval path:
- the password is typed in the doorman prompt and handed only to the verified real sudo;
- it's remembered in memory for a while;
- a wrong password gets a retry;
- a locked account is reported instead of prompted.

The design is settled: `docs/spec.md` § Password, § Prompt pane and § Options, and decisions D15, D26 and D28 in `docs/decisions.md`. The work paused after M1 passed its live checks. The user asked for a docs sync and this handoff, and their 5-hour usage was at 93%.

## State

- **Done and verified:**
  - **Live (2026-10-28):** the scaffold, the strict classifier, the gate, the call recorder, and M1 of the approval path (listener, shim, helper, broker, prompt pane and band). The live results are in `docs/DOCS.md` § Current state.
  - **Checks:**
    - `claude plugin test .`: 233 tests;
    - `sh tests/shell/run.sh`: 36 cases;
    - `claude plugin validate .`;
    - `tsc` through the scratch tsconfig (gotchas § Mod API);
    - the docs checker reports 0 problems.
- **Built but not live-tested:** the broker's password path (`onPassword`, the password prompt, retry detection). It has unit tests in `tests/broker.test.ts` and `tests/register.test.tsx`, but no real sudo has run through it, because `CAN_EXEC` is false.
- **Not built:**
  - the masked password field;
  - remembering across Bash runs;
  - the retry limit;
  - the faillock check;
  - `userConfig`;
  - the mobile rule;
  - cross-session keyring storage (D16, a later step).

## Plan

Tests first for each step. Commit after each one, with no session lines in commit messages (the user's rule).

1. **The password field in the prompt**, at `hooks/pane.tsx:54` (`<Input key="reason">` in `registerUi`). Add `<Input key="password">` above it.
   - It's masked: the drawn value is bullets, and the real text is rebuilt from each `onInput` value by diffing it against the mask. Assume typing happens at the end, and reset on anything else. `InputProps` has no mask prop.
   - Keep the real text only in a module `Map` in `pane.tsx`, like `notes`. Never put it in `$.state`.
   - Enter in the password field approves. The pane has to say that typing into that field is the password and nothing else.
   - Change `Actions.approve` to `(promptId, password?)`.
2. **Hand it to the broker**, at `hooks/register.ts:125` (`answer`). Pass the password through to `onAnswer` at `hooks/broker.ts:100`, which already takes `{ approve: true; password? }`. For an approve prompt it's held per approved shim pid in `approveShim` (`hooks/broker.ts:73`). For a password prompt, the branch at `hooks/broker.ts:110` already handles it.
3. **Remembering (D15).** Add `remembered: { password, until } | undefined` to `Broker`.
   - **Set:** on an approval with a password, or an `ok` sent.
   - **Use:** in `approveShim` and `onPassword` (`hooks/broker.ts:143`) when no run-scoped password is held.
   - **Clear:** in `onTick` once `until` has passed, and on a wrong-password retry.
   - **Off:** `rememberMinutes` = 0, or `/proc/sys/kernel/yama/ptrace_scope` = 0 (read once in `session.start`).
   - **The pane:** when a password is held, show Approve with no field.
4. **Retry limit.** `onPassword` already treats a second request from the same sudo pid as a wrong password (`answered`). Allow at most one retry, then deny without asking. Every wrong try is a pam_faillock strike, and sudo would ask up to 3 times, which locks the account for 10 minutes (gotchas § pam_faillock).
5. **The faillock check.** Write a new pure `hooks/faillock.ts` that parses `faillock --user <user>` output plus `/etc/security/faillock.conf`, or pam_faillock's documented defaults (deny=3, fail_interval=900, unlock_time=600) when the file is all comments. It answers "locked until T" or "n strikes left".
   - Run it through `io.run` before showing any prompt that asks for a password.
   - If the account is locked, deny with the unlock time. Otherwise show the strikes left in the pane.
6. **`userConfig`.** Add `timeoutSeconds` (90) and `rememberMinutes` (5) to `.claude-plugin/plugin.json`, and read them from `register`'s `options`.
   - Check with `claude plugin validate .` that number fields are accepted.
   - They replace `TIMEOUT_MS` at `hooks/register.ts:16`. `DOORMAN_WAIT` follows them.
   - A change in the config menu reloads the module with the new options (reference.md § userConfig), so pending requests are lost. Accept that.
7. **Mobile.** In the pane, when the surface has no `Input`, show Approve only while a password is held. Otherwise the request is denied with "password needed at the computer".
8. **Switch it on.** Set `CAN_EXEC = true` at `hooks/register.ts:15`. This also arms D21 through `isArmed: CAN_EXEC && hasSeenShim` in the `tool.check` hook (D28). Then delete the M1 wording:
   - `NOT_YET` in `hooks/broker.ts`;
   - the "This build doesn't run sudo yet" line in `hooks/pane.tsx`.
9. **The live check needs the user.** "term use" must never type a password. In a `claude --plugin-dir /home/zyrus/Desktop/Projects/doorman` session, the user checks:
   - `sudo true` → type the password → it runs;
   - `sudo -k; sudo true` inside the remember window → one press;
   - one deliberately wrong password → the retry prompt;
   - a NOPASSWD command (`sudo systemctl start tailscaled` is one) with the field left empty → it runs with no password prompt.

   Afterwards, run `faillock --user $USER` to confirm no unexpected strikes.

## Findings and risks already known

- **Validator rules:**
  - `$` must be spelled `$.noun.method(...)` at each call site; it can't be passed into a helper. That's why `register.ts` builds the `io` object of closures in `session.start`.
  - Each atom used with `update` must be a const in the same file, which is why `register.ts` and `pane.tsx` each define the same atoms.
- **The test kit:**
  - Stubs for `process.spawn` must end with `return { value: { code, signal } }`.
  - Async request handling settles only after a UI act, so `tests/register.test.tsx` uses `settle`.
  - `mock.env` didn't answer `$.env.get`; stub `env.get` and `env.set` directly.
- **Focus:** pane focus isn't guaranteed (gotchas § Mod API, "Pane focus"). Text typed before focus goes into Claude's composer and gets sent as a message. With a password field, the risk is a password typed into the composer. The pane must say loudly to press ctrl+x Tab first. Consider not opening the password field until the pane is focused (`e.props.isFocused`).
- **Other plugins can read the password.** It travels through `process.run` stdin (to `doorman-reply`) and `ui.input` events, and other installed plugins can hook both. This is documented as a residual risk. A route that avoids it would need an engine feature.
- **A failed approach:** the first, full shell tokenizer leaked repeatedly and was replaced by the strict recognizer (D19). Don't widen the grammar without a real-shell check: run each new case in zsh (with the snapshot's options) and bash, with stand-in `sudo` and `su` scripts first on `PATH`. The conformance harness that did this lived in the session scratchpad and isn't in the repo.
- **A reload while a request is pending** hasn't been tested with a real content change. `session.start` clears the stale prompt, but a requester caught mid-wait gets only its watchdog.

## Open questions for the user

1. **D9 says the pane shows the verified asker ("Asked by").** The pane shows `$ sudo …`, read from `/proc`, and "Claude ran: …", but no explicit "Asked by" line. My recommendation is to add a dim line in M2, "Asked by: doorman shim, pid N (checked in /proc)". It's cheap and matches D9.
2. **Retry limit.** I recommend one retry after a wrong password: at most 2 strikes from one approval, so a slip can't lock the account.

## Files the work touches

`hooks/pane.tsx`, `hooks/register.ts`, `hooks/broker.ts`, a new `hooks/faillock.ts`, `.claude-plugin/plugin.json`, `types/index.d.ts` (if the view gains `isPasswordHeld` or `strikesLeft`), and the tests (`tests/broker.test.ts`, `tests/register.test.tsx`, a new `tests/faillock.test.ts`). There's no other open work in the repo.

## Docs to update once M2 lands

- **`docs/spec.md`:**
  - § Password: drop "(M2, not built yet)";
  - § Approval: replace the M1 bullet;
  - § Prompt pane: the password field, the held-password Approve, the mobile rule;
  - § Options: they're in `plugin.json`.
- **`docs/DOCS.md`:** § Current state, the build order, and Key code (`hooks/faillock.ts`).
- **`docs/decisions.md`:** the retry limit and the D9 answer, once the user decides.
- **`docs/gotchas.md`:** whatever the live password check shows.

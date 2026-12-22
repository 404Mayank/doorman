// The doorman prompts. Approval is a question in Claude Code's own dialog (`approveQuestion`,
// asked by hooks/register.ts), or in the pane for a sudo that no command of Claude's ran. A
// password sudo asks for is typed in the pane. A band above the prompt opens the pane where
// it can't be seated by itself. See docs/spec.md § Prompts. Draws from $.state, never the password.

import { atom, read, update } from 'claude-code'
import type { On } from 'claude-code'

import type { PromptView } from '../types'

export const PANE = 'doorman'
const promptState = atom({ plugin: 'doorman', key: 'prompt' } as const, null)
const nowState = atom({ plugin: 'doorman', key: 'now' } as const, 0)
const placedState = atom({ plugin: 'doorman', key: 'isPlaced' } as const, false)
const typedState = atom({ plugin: 'doorman', key: 'typed' } as const, 0)

export type Actions = {
  approve: (promptId: number, password?: string) => Promise<void>
  deny: (promptId: number) => Promise<void>
  forget: () => Promise<void>
}

/** Asked in the pane, not the dialog: a password, or a sudo that no command Claude ran through its tools accounts for. Claude Code draws no dialog while a `!` command runs. */
export const isInPane = (prompt: PromptView) => prompt.kind === 'password' || prompt.command === undefined

// Opened as a dialog: toasts wait while it shows, and seated inline above the prompt it
// takes about its content's height, up to `rows`. An approval shows its command whole, so it
// takes what it can get. Docked (fullscreen from 110 columns) the surface ignores rows.
export const paneOptions = (prompt: PromptView) => ({ id: PANE, title: 'doorman: sudo', focus: true, holdToasts: true, rows: prompt.kind === 'approve' ? 40 : 10 }) as const
/** The element the pane's focus starts on. An approval's keys carry its number: an Enter meant for one can't answer the next. */
export const focusKey = (prompt: PromptView) => (prompt.kind === 'approve' ? `deny-${prompt.id}` : 'password')

const quote = (word: string) => (/^[A-Za-z0-9_.\/:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)
// Model-written text on one line, so it can't pass for doorman's own lines: line breaks
// show as ⏎, and other control and format characters (ANSI, bidi overrides) as �.
const oneLine = (text: string) =>
  text
    .replace(/\s*[\n\v\f\r\x85\u2028\u2029]\s*/g, ' ⏎ ')
    .replaceAll('\t', ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '�')
// Also collapses spaces, which could pad text onto a wrapped line of its own, and bounds the length.
const snippet = (text: string, max: number) => {
  const chars = Array.from(oneLine(text).replace(/\s+/g, ' ').trim())
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('')
}
export const shellText = (words: readonly string[]) => oneLine(words.map(quote).join(' '))

const secondsLeft = (prompt: PromptView, now: number) => Math.max(0, Math.ceil((prompt.expiresAt - now) / 1000))
const minutesLeft = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 60_000))

// Deny first: the safe pick if the dialog is ever answered without a person.
export const DENY = 'Deny'
export const APPROVE = 'Approve'
/** While a password is remembered: forget it, then approve, so sudo's prompt takes a fresh one. */
export const RETYPE = 'Approve, type password again'
export const askOptions = (prompt: PromptView) => ({ options: prompt.isPasswordHeld ? [DENY, APPROVE, RETYPE] : [DENY, APPROVE], header: 'doorman sudo' })

// A clock time as HH:MM:SS, `offsetMs` from UTC (the dialog is drawn once, so it states when, not how long).
const clockTime = (time: number, offsetMs: number) => new Date(time + offsetMs).toISOString().slice(11, 19)

// The request number in an approval question, which names its prompt.
const ASKED = /\nRun as root\? \(#(\d+), answer by \d\d:\d\d:\d\d\)$/
export const askedPromptId = (question: string) => {
  const match = ASKED.exec(question)
  return match === null ? undefined : Number(match[1])
}

/** The subagent or teammate whose command is asked about; `type` and `task` are absent once the engine no longer lists it. */
export type Subagent = { isTeammate: boolean; type?: string; task?: string; reason?: string }

const nounOf = (agent: Subagent) => (agent.isTeammate ? 'teammate' : 'subagent')
const nameOf = (agent: Subagent) =>
  agent.type === undefined ? `a ${nounOf(agent)} that is no longer listed` : `a ${nounOf(agent)} (${snippet(agent.type, 40)}), task: ${snippet(agent.task ?? '', 80)}`

// The engine refuses a question over 2,000 UTF-16 units (docs/gotchas.md § Mod API).
export const MAX_QUESTION = 1900
// Enough for `… N more characters`.
const CLIP_NOTE = 40
const MAX_CALLERS = 3

const lockLine = (prompt: PromptView, now: number) =>
  prompt.lockedUntil === undefined
    ? undefined
    : `Locked by pam_faillock ${prompt.lockedUntil === 'reset' ? 'until `faillock --reset`' : `for ${minutesLeft(prompt.lockedUntil, now)} more min`}: only a command with no password runs.`

// Every line of the approval question, the Bash command (on one line) shown as `ran`.
const questionText = (prompt: PromptView, ran: string, now: number, offsetMs: number, callers: readonly (Subagent | undefined)[]) => {
  const agent = callers.length === 1 ? callers[0] : undefined
  const sudo = shellText(['sudo', ...prompt.argv])
  return [
    `$ ${sudo}`,
    callers.length > 1 ? `${callers.length} identical commands are running, and this is from one of them. Approving covers only this one.` : undefined,
    ...(callers.length > 1 ? callers.slice(0, MAX_CALLERS).map(one => `Maybe from ${one === undefined ? 'the main session' : nameOf(one)}`) : []),
    callers.length > MAX_CALLERS ? `… or from ${callers.length - MAX_CALLERS} more` : undefined,
    agent === undefined ? undefined : `From ${nameOf(agent)}`,
    agent === undefined ? undefined : agent.reason ? `Its reason, in its own words, not checked by doorman: ${snippet(agent.reason, 160)}` : 'It gave no reason.',
    ran === sudo ? undefined : `${agent === undefined ? 'Claude' : `The ${nounOf(agent)}`} ran: ${ran}`,
    prompt.sudos.length > 1 ? `Covers: ${prompt.sudos.map(words => shellText(['sudo', ...words])).join(' · ')}` : undefined,
    lockLine(prompt, now),
    prompt.isPasswordHeld ? 'Password: remembered.' : 'Password, if sudo asks: type it at the computer.',
    'Other: a deny reason for Claude, never your password.',
    prompt.waiting > 0 ? `${prompt.waiting} more sudo request(s) wait after this one.` : undefined,
    // The number tells this dialog from one left up by an earlier request; the mod can't close those.
    `Run as root? (#${prompt.id}, answer by ${clockTime(prompt.expiresAt, offsetMs)})`,
  ]
    .filter(line => line !== undefined)
    .join('\n')
}

/**
 * The approval question for Claude Code's dialog: short lines, since it's read on a phone too.
 * `callers`: who ran each Bash call it may come from, undefined for the main loop.
 * Only the Bash command is ever cut to fit MAX_QUESTION. Longer still, it can't be asked: what
 * the user approves (the `$` and Covers lines) is never shown in part.
 */
export const approveQuestion = (prompt: PromptView, now: number, offsetMs: number, callers: readonly (Subagent | undefined)[] = []) => {
  const command = oneLine(prompt.command ?? '')
  const question = questionText(prompt, command, now, offsetMs, callers)
  if (question.length <= MAX_QUESTION || command === shellText(['sudo', ...prompt.argv])) return question
  // Never half of a surrogate pair.
  const shown = command.slice(0, Math.max(0, command.length - (question.length - MAX_QUESTION) - CLIP_NOTE)).replace(/[\ud800-\udbff]$/, '')
  return questionText(prompt, `${shown}… ${command.length - shown.length} more characters`, now, offsetMs, callers)
}

// The most the other lines can take: who else will be running the command, or waiting, isn't known before it runs.
const LONGEST = { id: 1e6, kind: 'approve', expiresAt: 0, isRetry: false, waiting: 1e3, isPasswordHeld: false, allowsSubagents: false, lockedUntil: 'reset' } as const
const wide = (length: number) => '😀'.repeat(length)
const LONGEST_CALLERS: Subagent[] = Array(1000).fill({ isTeammate: true, type: wide(40), task: wide(80) })

/** Before the command runs: whether the question about each of its sudos is sure to show it whole. */
export const isShownWhole = (command: string, sudos: string[][]) =>
  sudos.every(argv => questionText({ ...LONGEST, argv, command, sudos }, oneLine(command), 0, 0, LONGEST_CALLERS).length <= MAX_QUESTION)

/** What the pane asks about a sudo that no command of Claude's accounts for, whole; the `$` line first. */
export const unmatchedLines = (prompt: PromptView, now: number) =>
  [
    `$ ${shellText(['sudo', ...prompt.argv])}`,
    `Not from a command Claude ran through its tools: expected if you just ran it with !, by itself or in a script. Otherwise deny it${prompt.allowsSubagents ? '' : ', since it may come from a subagent'}.`,
    lockLine(prompt, now),
    prompt.isPasswordHeld ? 'Password: remembered.' : 'Password, if sudo asks: this pane asks for it next.',
  ].filter(line => line !== undefined)

// Whether these lines, wrapped, may take more rows than there are. Any two rows of wrapped text
// hold over a row's width, and a character beyond Latin may take two cells.
const mayOverflow = (lines: readonly string[], columns: number, rows: number) =>
  lines.reduce((sum, line) => sum + Math.ceil((2 * line.replace(/[^\0-\xff]/g, 'xx').length) / columns), 0) > rows

// InputProps has no mask, so the field is drawn masked and the real text rebuilt from
// each change. Each position gets its own braille cell (U+2801 onward), so the cells an
// edit leaves say which characters it kept, wherever the cursor was: a delete or an
// insert anywhere works as in a plain field. Cells out of order are undefined: start over.
const MASK_BASE = 0x2801
const MASK_SIZE = 255
export const maskOf = (length: number) => Array.from({ length: Math.min(length, MASK_SIZE) }, (_, index) => String.fromCodePoint(MASK_BASE + index)).join('')
export const unmask = (real: string, value: string): string | undefined => {
  const chars = Array.from(real)
  let text = ''
  let last = -1
  for (const char of value) {
    const index = (char.codePointAt(0) ?? 0) - MASK_BASE
    if (index < 0 || index >= MASK_SIZE) text += char
    else if (index > last && index < chars.length) {
      text += chars[index]
      last = index
    } else return undefined
  }
  return Array.from(text).length > MASK_SIZE ? undefined : text
}

// The password being typed, per prompt. Only here: never in $.state.
const typed = new Map<number, string>()
const cleared = new Set<number>()

/** Drops what was typed for every prompt but `keepId`. */
export const forgetTyped = (keepId?: number) => {
  for (const id of typed.keys()) if (id !== keepId) typed.delete(id)
  for (const id of cleared) if (id !== keepId) cleared.delete(id)
}

// The prompt the band is up for. Enter reads it before anything else, since every Enter comes past.
let banded: PromptView | undefined

// The prompt the pane last drew, its buttons from left to right, and the element its focus is on.
let drawn: { id: number; buttons: string[]; focused?: string } | undefined
// A prompt's focus starts on `focusKey`: a pane that opens by itself doesn't say so (docs/gotchas.md § Mod API).
const drew = (prompt: PromptView, buttons: string[]) => {
  drawn = { id: prompt.id, buttons, focused: drawn?.id === prompt.id ? drawn.focused : focusKey(prompt) }
}

export const registerUi = (on: On, actions: Actions) => {
  const approve = (prompt: PromptView) => {
    const password = typed.get(prompt.id) || undefined
    // A password is needed, typed or remembered: an empty Enter would only cancel sudo.
    if (password === undefined && (!prompt.isPasswordHeld || prompt.isRetry)) return Promise.resolve()
    forgetTyped()
    return actions.approve(prompt.id, password)
  }
  const deny = (promptId: number) => {
    forgetTyped()
    return actions.deny(promptId)
  }

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Button } = elements
    // The mobile app draws no field, though resolve may still hand out Input there (gotchas § Mod API).
    const Input = e.surface !== 'mobile' && 'Input' in elements ? elements.Input : undefined
    const prompt = await read($, promptState)
    // Seen between an approval given here and the password its sudo asks for.
    if (prompt === null) return <Text dimColor>Waiting for sudo…</Text>
    if (!isInPane(prompt)) return <Text dimColor>doorman isn't asking anything.</Text>
    const now = await read($, nowState)
    const queued = prompt.waiting > 0 ? ` · ${prompt.waiting} more queued` : ''
    if (prompt.kind === 'approve') {
      const lines = unmatchedLines(prompt, now)
      drew(prompt, [focusKey(prompt), `approve-${prompt.id}`, ...(prompt.isPasswordHeld ? ['forget'] : [])])
      return (
        <Box flexDirection="column">
          <Text bold>
            Run as root? · {secondsLeft(prompt, now)}s{queued}
          </Text>
          {lines.map(line => (
            <Text>{line}</Text>
          ))}
          {/* The pane scrolls to its buttons, so a command it can't fit starts out of view. Three rows: the title, this and the buttons. */}
          {mayOverflow(lines, e.props.bodyColumns, e.props.scroll.bodyRows - 3) && <Text bold>Long command: press ↑ to read it from the start before you approve.</Text>}
          <Box>
            <Button key={focusKey(prompt)} autoFocus label="Deny" onPress={() => void actions.deny(prompt.id)} />
            <Text> </Text>
            <Button key={`approve-${prompt.id}`} variant="primary" label="Approve" onPress={() => void actions.approve(prompt.id)} />
            {prompt.isPasswordHeld && <Text> </Text>}
            {prompt.isPasswordHeld && <Button key="forget" label="Forget password" onPress={() => void actions.forget()} />}
          </Box>
          {!e.props.isFocused && <Text bold>Press ctrl+x then Tab (or click here) to answer; until then your keys go to Claude.</Text>}
        </Box>
      )
    }
    // Read so a keystroke redraws the bullets.
    await read($, typedState)

    // A retry needs a new password, even while an older one is remembered.
    const takesPassword = Input !== undefined && (!prompt.isPasswordHeld || prompt.isRetry)
    const canApprove = Input !== undefined || prompt.isPasswordHeld
    drew(prompt, [...(canApprove ? ['approve'] : []), 'deny', ...(prompt.isPasswordHeld ? ['forget'] : [])])
    const onPassword = (value: string) => {
      const next = unmask(typed.get(prompt.id) ?? '', value)
      if (next === undefined) cleared.add(prompt.id)
      else cleared.delete(prompt.id)
      typed.set(prompt.id, next ?? '')
      void update($, typedState, count => count + 1)
    }

    return (
      <Box flexDirection="column">
        <Text bold>
          {prompt.isRetry ? 'Wrong password: one more try' : 'sudo needs your password'} · {secondsLeft(prompt, now)}s{queued}
        </Text>
        {/* Cut short: the dialog showed the sudo whole, and inline a long line wraps and pushes the title off the top. */}
        <Text>$ {snippet(shellText(['sudo', ...prompt.argv]), 300)}</Text>
        {prompt.command !== undefined && prompt.command !== shellText(['sudo', ...prompt.argv]) && <Text dimColor>Claude ran: {snippet(prompt.command, 160)}</Text>}
        {prompt.sudoPid !== undefined && <Text dimColor>Asked by: the real sudo, pid {prompt.sudoPid}</Text>}
        {prompt.triesLeft !== undefined && <Text bold>{prompt.triesLeft === 1 ? 'Last try: a wrong password locks sudo.' : `${prompt.triesLeft} wrong password(s) left before pam_faillock locks sudo.`}</Text>}
        {prompt.isPasswordHeld && <Text>Your password is remembered: Approve runs it.</Text>}
        {takesPassword && !e.props.isFocused && <Text bold>Press ctrl+x then Tab (or click here) before typing: your keys go to Claude until then.</Text>}
        {takesPassword && e.props.isFocused && (
          <Input
            key="password"
            autoFocus
            label="Password"
            submitLabel="approve"
            value={maskOf(Array.from(typed.get(prompt.id) ?? '').length)}
            onInput={onPassword}
            onSubmit={(value: string) => {
              onPassword(value)
              void approve(prompt)
            }}
          />
        )}
        {takesPassword && e.props.isFocused && cleared.has(prompt.id) && <Text dimColor>That edit was lost, so the field was cleared: type it again.</Text>}
        {!canApprove && <Text>Password needed at the computer: approve it there, or deny here.</Text>}
        <Box>
          {canApprove && <Button key="approve" variant="primary" label="Approve" onPress={() => void approve(prompt)} />}
          {canApprove && <Text> </Text>}
          <Button key="deny" label="Deny" onPress={() => void deny(prompt.id)} />
          {prompt.isPasswordHeld && <Text> </Text>}
          {prompt.isPasswordHeld && <Button key="forget" label="Forget password" onPress={() => void actions.forget()} />}
        </Box>
        {!e.props.isFocused && !takesPassword && <Text bold>Press ctrl+x then Tab (or click here) to use this prompt; until then your keys go to Claude.</Text>}
      </Box>
    )
  })

  // The mod can't close its dialog, so one whose request has ended (a timeout, its Bash
  // call gone) says so above the question until the person dismisses it.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const [first] = e.props.questions as { question?: string }[]
    const id = askedPromptId(first?.question ?? '')
    if (id === undefined) return next(e)
    const prompt = await read($, promptState)
    if (prompt?.kind === 'approve' && prompt.id === id) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Text bold>This request has ended, so any answer does nothing: press Esc to close it.</Text>
        {await next(e)}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const prompt = await read($, promptState)
    banded = prompt === null || !isInPane(prompt) || (await read($, placedState)) ? undefined : prompt
    if (prompt === null || banded === undefined) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const now = await read($, nowState)
    // Enter would send it. The countdown redraws this each second.
    const hasDraft = (await $.prompt.read()).text !== ''

    return (
      <Box>
        <Text>
          doorman: sudo needs your {prompt.kind === 'approve' ? 'approval' : 'password'} ({secondsLeft(prompt, now)}s) · {hasDraft ? 'Ctrl+S to stash text, then Enter' : 'press Enter'}{' '}
        </Text>
        <Button
          key="open-doorman"
          variant="primary"
          label={prompt.kind === 'approve' ? 'Answer' : 'Type password'}
          // A bare 1 in an empty prompt presses a band Button: no click or ctrl+x Tab needed.
          hotkey="1"
          onPress={async () => {
            // The person's own press, so the pane is seated at any width.
            const opened = await $.ui.open(paneOptions(prompt))
            await update($, placedState, () => opened.isPlaced)
          }}
        />
      </Box>
    )
  })

  // Left and Right move between the pane's buttons. Claude Code gives a pane only Tab, Up and Down,
  // and hands these to its own screens: Left opens the agents view.
  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const moved = await next(e)
    if (drawn !== undefined && !('deny' in moved)) drawn.focused = e.element
    return moved
  })
  on('ui.key', { component: 'Pane', requestId: PANE, key: ['left', 'right'] }, async ($, e, next) => {
    // In the field they move the cursor.
    if (drawn === undefined || drawn.focused === 'password') return next(e)
    const { buttons, focused = '' } = drawn
    const at = buttons.indexOf(focused)
    const to = at < 0 ? buttons[0] : buttons[at + (e.key === 'left' ? -1 : 1)]
    if (to !== undefined) await $.ui.focus({ requestId: PANE, key: to })
    return {}
  })

  // While the band is up, Enter on an empty prompt opens the pane, and does no more than that: the
  // answer is given in the pane. Opened before `next`, it counts as the person's own act, so the
  // pane is seated at any width, with the keyboard (docs/gotchas.md § Mod API).
  on('ui.key', { component: 'Prompt', key: 'return' }, async ($, e, next) => {
    if (banded === undefined) return next(e)
    const options = paneOptions(banded)
    if ((await $.prompt.read()).text !== '') return next(e)
    const opened = await $.ui.open(options)
    await update($, placedState, () => opened.isPlaced)
    return {}
  })
}

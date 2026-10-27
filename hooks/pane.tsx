// The doorman prompt: a pane with the request, and a band above the prompt while the
// pane can't be seated. See docs/spec.md § Prompt pane. Draws from $.state, never the password.

import { atom, read, update } from 'claude-code'
import type { On } from 'claude-code'

import type { PromptView } from '../types'

export const PANE = 'doorman'
const promptState = atom({ plugin: 'doorman', key: 'prompt' } as const, null)
const nowState = atom({ plugin: 'doorman', key: 'now' } as const, 0)
const placedState = atom({ plugin: 'doorman', key: 'isPlaced' } as const, false)

export type Actions = {
  approve: (promptId: number) => Promise<void>
  deny: (promptId: number, note: string) => Promise<void>
}

export const PANE_OPTIONS = { id: PANE, title: 'doorman: sudo', focus: true } as const

const quote = (word: string) => (/^[A-Za-z0-9_.\/:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)
export const shellText = (words: readonly string[]) => words.map(quote).join(' ')

const secondsLeft = (prompt: PromptView, now: number) => Math.max(0, Math.ceil((prompt.expiresAt - now) / 1000))

export const registerUi = (on: On, actions: Actions, options: { canExec: boolean }) => {
  // What the person typed as a deny reason, per prompt. Not secret.
  const notes = new Map<number, string>()

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const elements = $.ui.resolve(e)
    const { Box, Text, Button } = elements
    // The mobile surface has no Input.
    const Input = 'Input' in elements ? elements.Input : undefined
    const prompt = await read($, promptState)
    if (prompt === null) return <Text dimColor>No sudo request is waiting.</Text>
    const now = await read($, nowState)

    return (
      <Box flexDirection="column">
        <Text bold>
          sudo is waiting for you · {secondsLeft(prompt, now)}s
          {prompt.waiting > 0 ? ` · ${prompt.waiting} more queued` : ''}
        </Text>
        <Text>$ {shellText(['sudo', ...prompt.argv])}</Text>
        {prompt.command === undefined ? (
          <Text dimColor>Couldn't match this to a Bash command Claude ran: approve only if you expected it.</Text>
        ) : (
          <Text dimColor>Claude ran: {prompt.command}</Text>
        )}
        {prompt.sudos.length > 1 && <Text dimColor>Approving covers: {prompt.sudos.map(words => shellText(['sudo', ...words])).join(' · ')}</Text>}
        {!options.canExec && <Text dimColor>This build doesn't run sudo yet: Approve answers Claude with a note instead.</Text>}
        {Input !== undefined && (
          <Input
            key="reason"
            label="Deny reason (optional, Enter denies): "
            onInput={(value: string) => void notes.set(prompt.id, value)}
            onSubmit={(value: string) => void actions.deny(prompt.id, value)}
          />
        )}
        <Box>
          <Button key="approve" variant="primary" label="Approve" onPress={() => void actions.approve(prompt.id)} />
          <Text> </Text>
          <Button key="deny" label="Deny" onPress={() => void actions.deny(prompt.id, notes.get(prompt.id) ?? '')} />
        </Box>
        {!e.props.isFocused && <Text bold>Press ctrl+x then Tab (or click here) to use this prompt; until then your keys go to Claude.</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const prompt = await read($, promptState)
    if (prompt === null || (await read($, placedState))) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const now = await read($, nowState)

    return (
      <Box>
        <Text>doorman: sudo is waiting for you ({secondsLeft(prompt, now)}s) </Text>
        <Button
          key="open-doorman"
          variant="primary"
          label="Open prompt"
          onPress={async () => {
            // The person's own press: the pane is seated at any width.
            const opened = await $.ui.open(PANE_OPTIONS)
            await update($, placedState, () => opened.isPlaced)
          }}
        />
      </Box>
    )
  })
}

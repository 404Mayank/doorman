import { describe, expect, test } from 'claude-code/testing'

import { classify } from '../hooks/classify'
import { NO_PERSON_DENY, SU_FAMILY_DENY, SUBAGENT_DENY, decideAfter, decideBefore } from '../hooks/gate'
import type { Situation } from '../hooks/gate'

const situation = (command: string, extra: Partial<Situation> = {}): Situation => ({
  classification: classify(command),
  approver: 'person',
  allowsSubagents: false,
  isInteractive: true,
  isArmed: true,
  isShownWhole: true,
  ...extra,
})

describe('decideBefore', () => {
  test('the su family is denied, with the redirect to sudo', () => {
    for (const command of ['su -', 'pkexec true', 'run0 --version', 'cd /tmp && doas x']) {
      expect(decideBefore(situation(command))).toEqual({ decision: 'deny', reason: SU_FAMILY_DENY })
    }
  })
  test('sudo from a subagent is denied', () => {
    expect(decideBefore(situation('sudo true', { agentId: 'a1' }))).toEqual({ decision: 'deny', reason: SUBAGENT_DENY })
  })
  test('with allowSubagents, a subagent needs a person at the prompt, whatever its approver', () => {
    const agent = { agentId: 'a1', allowsSubagents: true }
    expect(decideBefore(situation('sudo true', { ...agent, approver: undefined }))).toBeUndefined()
    expect(decideBefore(situation('sudo true', { ...agent, isInteractive: false }))?.reason).toBe(NO_PERSON_DENY)
    expect(decideBefore(situation('su -', agent))?.reason).toBe(SU_FAMILY_DENY)
  })
  test('allowSubagents changes nothing for the main loop', () => {
    expect(decideBefore(situation('sudo true', { allowsSubagents: true, approver: undefined }))?.reason).toBe(NO_PERSON_DENY)
  })
  test('sudo with nobody to ask, or a host approver, is denied', () => {
    expect(decideBefore(situation('sudo true', { approver: undefined }))?.reason).toBe(NO_PERSON_DENY)
    expect(decideBefore(situation('sudo true', { approver: 'host' }))?.reason).toBe(NO_PERSON_DENY)
  })
  test('where sudo itself is refused, su is not redirected to it', () => {
    expect(decideBefore(situation('su -', { agentId: 'a1' }))?.reason).toBe(SUBAGENT_DENY)
    expect(decideBefore(situation('su -', { approver: undefined }))?.reason).toBe(NO_PERSON_DENY)
  })
  test('sudo in the main loop with a person passes to the engine', () => {
    expect(decideBefore(situation('make && sudo make install'))).toBeUndefined()
  })
  test('a command outside the strict grammar never denies, even from a subagent', () => {
    const commit = "git commit -m \"$(cat <<'EOF'\nDon't let Claude call `su` or `sudo`\nEOF\n)\""
    for (const command of [commit, 'bash -c "doas x"', 'case $c in sudo|su) x;; esac']) {
      expect(decideBefore(situation(command))).toBeUndefined()
      expect(decideBefore(situation(command, { agentId: 'a1', approver: undefined }))).toBeUndefined()
    }
  })
  test('commands without privilege commands pass, wherever they run', () => {
    expect(decideBefore(situation('echo sudo', { agentId: 'a1', approver: undefined }))).toBeUndefined()
    expect(decideBefore(situation('$CMD -i', { agentId: 'a1' }))).toBeUndefined()
  })
})

describe('decideAfter', () => {
  const ask = { decision: 'ask' } as const
  test('a plain mode ask on a sudo-only command becomes allow', () => {
    expect(decideAfter(situation('sudo pacman -S foo'), ask).decision).toBe('allow')
  })
  test('nothing changes while doorman is not armed', () => {
    expect(decideAfter(situation('sudo pacman -S foo', { isArmed: false }), ask)).toEqual(ask)
  })
  test("nothing changes for a command doorman's question can't show whole", () => {
    expect(decideAfter(situation('sudo pacman -S foo', { isShownWhole: false }), ask)).toEqual(ask)
  })
  test('nothing changes under an organization ceiling of ask', () => {
    expect(decideAfter(situation('sudo pacman -S foo', { ceiling: 'ask' }), ask)).toEqual(ask)
  })
  test('a mixed command keeps the ask', () => {
    expect(decideAfter(situation('make && sudo make install'), ask)).toEqual(ask)
  })
  test('an ask from a rule, hook, setting or plugin is kept', () => {
    for (const verdict of [
      { decision: 'ask', rule: 'Bash(sudo:*)' },
      { decision: 'ask', hook: 'PreToolUse' },
      { decision: 'ask', setting: 'permissions.blockReadsOutsideWorkingDirectories' },
      { decision: 'ask', plugin: 'other' },
    ] as const) {
      expect(decideAfter(situation('sudo pacman -S foo'), verdict)).toEqual(verdict)
    }
  })
  test('allow and deny are never changed', () => {
    const deny = { decision: 'deny', reason: 'no' } as const
    const allow = { decision: 'allow' } as const
    expect(decideAfter(situation('sudo pacman -S foo'), deny)).toEqual(deny)
    expect(decideAfter(situation('sudo pacman -S foo'), allow)).toEqual(allow)
  })
})

describe('the tool.check hook', () => {
  test('denies su and lets other commands reach the engine', async ($, on) => {
    // This hook stands for the engine beneath the plugin.
    on('tool.check', () => ({ decision: 'ask' }))

    expect(await $.tool.check({ tool: 'Bash', input: { command: 'su -' } })).toMatchObject({
      decision: 'deny',
      reason: NO_PERSON_DENY,
    })
    expect(await $.tool.check({ tool: 'Bash', input: { command: 'echo sudo' } })).toMatchObject({ decision: 'ask' })
  })
  test('a query carries no approver, so sudo is denied there', async ($, on) => {
    on('tool.check', () => ({ decision: 'ask' }))

    expect(await $.tool.check({ tool: 'Bash', input: { command: 'sudo true' } })).toMatchObject({
      decision: 'deny',
      reason: NO_PERSON_DENY,
    })
  })
})

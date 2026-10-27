import { describe, expect, test } from 'claude-code/testing'

import { createBroker, head, onAnswer, onApprove, onPassword, onRunEnd, onTick } from '../hooks/broker'
import type { Run } from '../hooks/broker'
import { classify } from '../hooks/classify'
import { SUBAGENT_DENY } from '../hooks/gate'

const run = (command: string, agentId?: string): Run => ({ id: `run:${command}`, command, agentId, found: classify(command).found })
const T = 90_000

const approve = (broker = createBroker(), extra: Partial<Parameters<typeof onApprove>[1]> = {}) => {
  const replies = onApprove(broker, { pid: 10, fifo: 'r.10', args: ['true'], run: run('sudo true'), now: 0, timeoutMs: T, ...extra })
  return { broker, replies }
}

describe('approve requests', () => {
  test('the shim plan answers pass and refuse at once', () => {
    expect(approve(undefined, { args: ['-V'] }).replies).toEqual([{ fifo: 'r.10', text: 'pass' }])
    const refused = approve(undefined, { args: ['-S', 'true'] }).replies
    expect(refused[0]?.text.startsWith('deny\n')).toBe(true)
  })
  test('a subagent run is denied at once', () => {
    expect(approve(undefined, { run: run('sudo true', 'a1') }).replies).toEqual([{ fifo: 'r.10', text: `deny\n${SUBAGENT_DENY}` }])
  })
  test('anything else waits for the user', () => {
    const { broker, replies } = approve()
    expect(replies).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'approve', pid: 10, argv: ['true'], expiresAt: T })
  })
  test('an unmatched request waits too, with no run', () => {
    const { broker } = approve(undefined, { run: undefined })
    expect(head(broker)?.run).toBeUndefined()
  })
})

describe('answers', () => {
  test('approve execs with the -n words dropped and remembers the plan', () => {
    const { broker } = approve(undefined, { args: ['-n', 'true'], run: run('sudo -n true') })
    const id = head(broker)?.id ?? -1
    expect(onAnswer(broker, id, { approve: true, password: 'pw' })).toEqual([{ fifo: 'r.10', text: 'exec 0' }])
    expect(broker.plans.get(10)).toEqual({ kept: ['true'], runId: 'run:sudo -n true' })
    expect(head(broker)).toBeUndefined()
  })
  test('without exec (M1), approve still refuses at the shim', () => {
    const { broker } = approve(createBroker({ canExec: false }))
    const replies = onAnswer(broker, head(broker)?.id ?? -1, { approve: true })
    expect(replies[0]?.text).toContain('password entry')
    expect(broker.plans.size).toBe(0)
  })
  test('deny carries the note', () => {
    const { broker } = approve()
    expect(onAnswer(broker, head(broker)?.id ?? -1, { deny: 'not now' })).toEqual([{ fifo: 'r.10', text: 'deny\ndoorman: denied by user: not now' }])
    const { broker: other } = approve()
    expect(onAnswer(other, head(other)?.id ?? -1, { deny: '' })[0]?.text).toBe('deny\ndoorman: denied by user')
  })
  test('an answer to a prompt that is gone does nothing', () => {
    expect(onAnswer(createBroker(), 99, { deny: '' })).toEqual([])
  })
})

describe('a run shares one decision', () => {
  const both = run('sudo a && sudo b')
  test('after approval, a listed sudo in the same run is approved silently', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true })
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 5, timeoutMs: T })).toEqual([{ fifo: 'r.11', text: 'exec' }])
  })
  test('an unlisted sudo in an approved run still asks', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true })
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['c'], run: both, now: 5, timeoutMs: T })).toEqual([])
    expect(head(broker)?.pid).toBe(11)
  })
  test('after a deny, later sudos in the run are denied with the same note', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { deny: 'no' })
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 5, timeoutMs: T })).toEqual([
      { fifo: 'r.11', text: 'deny\ndoorman: denied by user: no' },
    ])
  })
  test('a deny also answers requests of the run already queued', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 1, timeoutMs: T })
    const replies = onAnswer(broker, head(broker)?.id ?? -1, { deny: '' })
    expect(replies.map(reply => reply.fifo)).toEqual(['r.10', 'r.11'])
    expect(head(broker)).toBeUndefined()
  })
  test('runs are separate', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true })
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: run('sudo b'), now: 5, timeoutMs: T })).toEqual([])
  })
})

describe('time and run ends', () => {
  test('a request times out counted from its arrival, queued or not, and the run is denied', () => {
    const { broker } = approve()
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['x'], run: run('sudo x'), now: 10, timeoutMs: T })
    expect(onTick(broker, T - 1)).toEqual([])
    expect(onTick(broker, T)).toEqual([{ fifo: 'r.10', text: 'deny\ndoorman: approval timed out' }])
    expect(onTick(broker, T + 10)).toEqual([{ fifo: 'r.11', text: 'deny\ndoorman: approval timed out' }])
    expect(onApprove(broker, { pid: 12, fifo: 'r.12', args: ['true'], run: run('sudo true'), now: T + 20, timeoutMs: T })[0]?.text).toBe(
      'deny\ndoorman: approval timed out',
    )
  })
  test('a run ending dismisses its prompts and forgets its decision and plans', () => {
    const { broker } = approve()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['other'], run: run('sudo true'), now: 1, timeoutMs: T })
    expect(onRunEnd(broker, 'run:sudo true')).toEqual([{ fifo: 'r.11', text: 'deny\ndoorman: the Bash command ended' }])
    expect(head(broker)).toBeUndefined()
    expect(broker.plans.size).toBe(0)
    expect(broker.verdicts.size).toBe(0)
  })
})

describe('password requests', () => {
  const approved = () => {
    const { broker } = approve(undefined, { args: ['-n', 'true'], run: run('sudo -n true') })
    return broker
  }
  test('the password goes only to the real sudo the plan approved, with exactly that argv', () => {
    const broker = approved()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' })
    const ask = (sudoArgs: string[], isRealSudo = true, sudoPid = 10) =>
      onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid, sudoArgs, isRealSudo, holdsFifo: true, now: 2, timeoutMs: T })
    expect(ask(['-A', '-k', 'true'])).toEqual([{ fifo: 'r.50', text: 'ok\npw' }])
    expect(ask(['-A', '-k', 'rm', '-rf', '/'])[0]?.text.startsWith('deny\n')).toBe(true)
    expect(ask(['-A', '-k', 'true'], false)[0]?.text.startsWith('deny\n')).toBe(true)
    expect(ask(['-A', '-k', 'true'], true, 99)[0]?.text.startsWith('deny\n')).toBe(true)
  })
  test('a helper that does not hold its FIFO is denied', () => {
    const broker = approved()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' })
    const replies = onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: false, now: 2, timeoutMs: T })
    expect(replies[0]?.text.startsWith('deny\n')).toBe(true)
  })
  test('with no password held, a password prompt waits', () => {
    const broker = approved()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true })
    expect(onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })).toEqual([])
    const prompt = head(broker)
    expect(prompt?.kind).toBe('password')
    expect(onAnswer(broker, prompt?.id ?? -1, { approve: true, password: 'pw2' })).toEqual([{ fifo: 'r.50', text: 'ok\npw2' }])
  })
  test('a second request from the same sudo means the password was wrong: it is dropped and asked again', () => {
    const broker = approved()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'bad' })
    const ask = () => onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })
    expect(ask()).toEqual([{ fifo: 'r.50', text: 'ok\nbad' }])
    expect(ask()).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', isRetry: true })
  })
})

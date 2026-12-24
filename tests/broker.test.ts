import { describe, expect, test } from 'claude-code/testing'

import { createBroker, head, isHeld, onAnswer, onApprove, onForget, onGone, onPassword, onRunEnd, onSaved, onTick, onUnaskable, onUndelivered } from '../hooks/broker'
import type { Run } from '../hooks/broker'
import { classify } from '../hooks/classify'
import { NO_PERSON_DENY, SUBAGENT_DENY, SU_FAMILY_DENY } from '../hooks/gate'

const run = (command: string, agentId?: string): Run => ({ id: `run:${command}`, command, agentId, found: classify(command).found })
const T = 90_000

const DENIED = "doorman: the user denied this sudo, so it was not run. Don't retry it or look for another way to get root. If they ask for it later, run it again: doorman asks them each time."
const CANCELLED = 'doorman: the user cancelled at the password prompt, so it was stopped before it ran (exit 137 is doorman stopping it, not a crash). Ask them before running it again.'
const UNANSWERED = "doorman: nobody answered the approval question in time, so sudo was not run. The user didn't refuse it. Tell them what you want to run, and run it again when they reply."
const NO_PASSWORD = "doorman: the password for this sudo wasn't typed in time, so it was stopped before it ran (exit 137 is doorman stopping it, not a crash). Tell the user to type it in the doorman pane in Claude Code, never in the chat, and run it again when they're ready."
const LOCKED = 'doorman: sudo was not run. Too many wrong passwords have locked sudo for the user'

// A broker that remembers `password`, as if typed for an earlier run.
const holding = (password: string) => {
  const broker = createBroker({ rememberMs: T })
  broker.remembered = { password, until: T }
  return broker
}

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
  test('with allowSubagents, a subagent run waits for the user', () => {
    const { broker, replies } = approve(createBroker({ allowSubagents: true }), { run: run('sudo true', 'a1') })
    expect(replies).toEqual([])
    expect(head(broker)?.run?.agentId).toBe('a1')
  })
  test('with no person at the prompt it is denied, and what never authenticates still passes', () => {
    const nobody = () => createBroker({ isInteractive: false })
    expect(approve(nobody()).replies).toEqual([{ fifo: 'r.10', text: `deny\n${NO_PERSON_DENY}` }])
    expect(approve(nobody(), { args: ['-V'] }).replies).toEqual([{ fifo: 'r.10', text: 'pass' }])
  })
  test('one of several identical calls is asked on its own, unless only subagents ran them', () => {
    const two = (...agentIds: (string | undefined)[]) => agentIds.map(agentId => run('sudo true', agentId))
    const { broker } = approve(undefined, { run: undefined, candidates: two(undefined, 'a1') })
    expect(head(broker)).toMatchObject({ kind: 'approve', candidates: [{}, { agentId: 'a1' }] })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(approve(broker, { pid: 11, run: undefined, candidates: two(undefined, 'a1') }).replies).toEqual([])
    expect(approve(undefined, { run: undefined, candidates: two('a1', 'a2') }).replies[0]?.text).toContain(SUBAGENT_DENY)
    expect(approve(createBroker({ allowSubagents: true }), { run: undefined, candidates: two('a1', 'a2') }).replies).toEqual([])
  })
  describe('with dangerouslyAutoApprove', () => {
    const yolo = (extra = {}) => createBroker({ autoApproves: true, ...extra })
    const exec = [{ fifo: 'r.10', text: 'exec' }]
    test('nobody is asked, whatever ran it', () => {
      const { broker, replies } = approve(yolo())
      expect(replies).toEqual(exec)
      expect(head(broker)).toBeUndefined()
      // One the classifier didn't list, one no call accounts for, and one of several identical calls.
      expect(approve(yolo(), { args: ['id'] }).replies).toEqual(exec)
      expect(approve(yolo(), { run: undefined }).replies).toEqual(exec)
      expect(approve(yolo(), { run: undefined, candidates: [run('sudo true'), run('sudo true', 'a1')] }).replies).toEqual(exec)
    })
    test('what is refused without a question still is', () => {
      expect(approve(yolo(), { run: run('sudo true', 'a1') }).replies[0]?.text).toContain(SUBAGENT_DENY)
      expect(approve(yolo({ allowSubagents: true }), { run: run('sudo true', 'a1') }).replies).toEqual(exec)
      expect(approve(yolo({ isInteractive: false })).replies[0]?.text).toContain(NO_PERSON_DENY)
      expect(approve(yolo(), { args: ['-S', 'true'] }).replies[0]?.text).toStartWith('deny')
    })
    test('the password is still asked for, and cancelling there refuses the rest of the run', () => {
      const { broker } = approve(yolo())
      expect(onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 0, timeoutMs: T })).toEqual([])
      expect(onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 0)[0]?.text).toContain(CANCELLED)
      expect(approve(broker, { pid: 11 }).replies[0]?.text).toStartWith('deny')
    })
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
    expect(onAnswer(broker, id, { approve: true }, 0)).toEqual([{ fifo: 'r.10', text: 'exec 0' }])
    expect(broker.plans.get(10)).toEqual({ kept: ['true'], run: run('sudo -n true') })
    expect(head(broker)).toBeUndefined()
  })
  test('deny carries the note', () => {
    const { broker } = approve()
    expect(onAnswer(broker, head(broker)?.id ?? -1, { deny: 'not now' }, 0)).toEqual([{ fifo: 'r.10', text: 'deny\ndoorman: the user denied this sudo, so it was not run. Their reason: not now' }])
    const { broker: other } = approve()
    expect(onAnswer(other, head(other)?.id ?? -1, { deny: '' }, 0)[0]?.text).toBe(`deny\n${DENIED}`)
  })
  test('an answer to a prompt that is gone does nothing', () => {
    expect(onAnswer(createBroker(), 99, { deny: '' }, 0)).toEqual([])
  })
})

describe('a run shares one decision', () => {
  const both = run('sudo a && sudo b')
  test('after approval, a listed sudo in the same run is approved silently', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 5, timeoutMs: T })).toEqual([{ fifo: 'r.11', text: 'exec' }])
  })
  test('an unlisted sudo in an approved run still asks', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['c'], run: both, now: 5, timeoutMs: T })).toEqual([])
    expect(head(broker)?.pid).toBe(11)
  })
  test('after a deny, later sudos in the run are denied too, with the reason', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { deny: 'no' }, 0)
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 5, timeoutMs: T })).toEqual([
      { fifo: 'r.11', text: 'deny\ndoorman: the user denied another sudo in this command, so this one was not run either. Their reason: no' },
    ])
  })
  test('a deny also answers requests of the run already queued', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 1, timeoutMs: T })
    const replies = onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 0)
    expect(replies.map(reply => reply.fifo)).toEqual(['r.10', 'r.11'])
    expect(head(broker)).toBeUndefined()
  })
  test('runs are separate', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: run('sudo b'), now: 5, timeoutMs: T })).toEqual([])
  })
})

describe('time and run ends', () => {
  test('a request times out, the one behind it gets a full timeout from then, and the run is denied', () => {
    const { broker } = approve()
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['x'], run: run('sudo x'), now: 10, timeoutMs: T })
    expect(onTick(broker, T - 1)).toEqual([])
    expect(onTick(broker, T)).toEqual([{ fifo: 'r.10', text: `deny\n${UNANSWERED}` }])
    expect(onTick(broker, T + 10)).toEqual([])
    expect(onTick(broker, 2 * T)).toEqual([{ fifo: 'r.11', text: `deny\n${UNANSWERED}` }])
    expect(onApprove(broker, { pid: 12, fifo: 'r.12', args: ['true'], run: run('sudo true'), now: T + 20, timeoutMs: T })[0]?.text).toContain('for another sudo in this command in time')
  })
  test('a run ending dismisses its prompts and forgets its decision and plans', () => {
    const { broker } = approve()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['other'], run: run('sudo true'), now: 1, timeoutMs: T })
    expect(onRunEnd(broker, 'run:sudo true', 1)).toEqual([{ fifo: 'r.11', text: 'deny\ndoorman: the Bash command ended, so its sudo was not run.' }])
    expect(head(broker)).toBeUndefined()
    expect(broker.plans.size).toBe(0)
    expect(broker.verdicts.size).toBe(0)
  })
})

describe('password requests', () => {
  const approved = (from?: ReturnType<typeof createBroker>) => {
    const { broker } = approve(from, { args: ['-n', 'true'], run: run('sudo -n true') })
    return broker
  }
  test('the password goes only to the real sudo the plan approved, with exactly that argv', () => {
    const broker = approved(holding('pw'))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    const ask = (sudoArgs: string[], isRealSudo = true, sudoPid = 10) =>
      onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid, sudoArgs, isRealSudo, holdsFifo: true, now: 2, timeoutMs: T })
    expect(ask(['-A', '-k', 'true'])).toEqual([{ fifo: 'r.50', text: 'ok\npw', pid: 50 }])
    expect(ask(['-A', '-k', 'rm', '-rf', '/'])[0]?.text.startsWith('deny\n')).toBe(true)
    expect(ask(['-A', '-k', 'true'], false)[0]?.text.startsWith('deny\n')).toBe(true)
    expect(ask(['-A', '-k', 'true'], true, 99)[0]?.text.startsWith('deny\n')).toBe(true)
  })
  test('a helper that does not hold its FIFO is denied', () => {
    const broker = approved(holding('pw'))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    const replies = onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: false, now: 2, timeoutMs: T })
    expect(replies[0]?.text.startsWith('deny\n')).toBe(true)
  })
  test('with no password held, a password prompt waits', () => {
    const broker = approved()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })).toEqual([])
    const prompt = head(broker)
    expect(prompt?.kind).toBe('password')
    expect(onAnswer(broker, prompt?.id ?? -1, { approve: true, password: 'pw2' }, 0)).toEqual([{ fifo: 'r.50', text: 'ok\npw2', pid: 50 }])
  })
  test('a second request from the same sudo means the password was wrong: it is dropped and asked again', () => {
    const broker = approved(holding('bad'))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    const ask = () => onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })
    expect(ask()).toEqual([{ fifo: 'r.50', text: 'ok\nbad', pid: 50 }])
    expect(ask()).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', isRetry: true })
  })
})

describe('ending a password request', () => {
  const asked = () => {
    const { broker } = approve(undefined, { args: ['true'], run: run('sudo true') })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })
    return broker
  }
  test('the password prompt shows the approved argv and the Bash command', () => {
    expect(head(asked())).toMatchObject({ kind: 'password', argv: ['true'], sudoPid: 10, run: { command: 'sudo true' } })
  })
  test('a cancel denies the helper, which then kills its sudo', () => {
    const broker = asked()
    expect(onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 3)).toEqual([{ fifo: 'r.50', text: `deny\n${CANCELLED}` }])
  })
  test('a timeout and a run end deny it too', () => {
    expect(onTick(asked(), 2 + T)).toEqual([{ fifo: 'r.50', text: `deny\n${NO_PASSWORD}` }])
    expect(onRunEnd(asked(), 'run:sudo true', 3)).toEqual([{ fifo: 'r.50', text: 'deny\ndoorman: the Bash command ended, so its sudo was not run.' }])
  })
  test('a third request from one sudo is stopped without asking: one retry at most', () => {
    const { broker } = approve(holding('bad'))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    const ask = () => onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })
    expect(ask()).toEqual([{ fifo: 'r.50', text: 'ok\nbad', pid: 50 }])
    expect(ask()).toEqual([])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'worse' }, 3)
    const third = ask()
    expect(third).toHaveLength(1)
    expect(third[0]?.text).toContain('the password was wrong twice')
    expect(head(broker)).toBeUndefined()
  })
  test('a locked account is stopped without asking', () => {
    const { broker } = approve(holding('pw'))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    const lock = { kind: 'locked', until: 2 + 5 * 60_000 } as const
    const replies = onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T, lock })
    expect(replies).toEqual([{ fifo: 'r.50', text: `deny\n${LOCKED} for 5 more min, and even the right password would fail. Don't retry or reset the lock yourself: tell the user.` }])
  })
})

describe('remembering the password (D15)', () => {
  const M = 5 * 60_000
  const typed = (broker = createBroker({ rememberMs: M })) => {
    const { broker: done } = approve(broker)
    onAnswer(done, head(done)?.id ?? -1, { approve: true }, 0)
    onPassword(done, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 0, timeoutMs: T })
    onAnswer(done, head(done)?.id ?? -1, { approve: true, password: 'pw' }, 0)
    onRunEnd(done, 'run:sudo true', 1)
    return done
  }
  // A later run's sudo, approved with the field left empty.
  const later = (broker: ReturnType<typeof createBroker>, now: number) => {
    onApprove(broker, { pid: 20, fifo: 'r.20', args: ['id'], run: run('sudo id'), now, timeoutMs: T })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, now)
    return onPassword(broker, { pid: 60, fifo: 'r.60', sudoPid: 20, sudoArgs: ['-A', '-k', 'id'], isRealSudo: true, holdsFifo: true, now, timeoutMs: T })
  }
  test('a typed password answers a later run inside the window', () => {
    const broker = typed()
    expect(isHeld(broker, M - 1)).toBe(true)
    expect(later(broker, M - 1)).toEqual([{ fifo: 'r.60', text: 'ok\npw', pid: 60 }])
  })
  test('the window does not slide with use, and a tick forgets it', () => {
    const broker = typed()
    later(broker, 10)
    onRunEnd(broker, 'run:sudo id', 11)
    onGone(broker, 20, 11)
    onTick(broker, M)
    expect(broker.remembered).toBeUndefined()
    expect(later(broker, M)).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', isRetry: false })
  })
  test('a wrong-password retry forgets it and is never answered from it', () => {
    const broker = typed()
    later(broker, 10)
    expect(onPassword(broker, { pid: 60, fifo: 'r.60', sudoPid: 20, sudoArgs: ['-A', '-k', 'id'], isRealSudo: true, holdsFifo: true, now: 11, timeoutMs: T })).toEqual([])
    expect(broker.remembered).toBeUndefined()
    expect(head(broker)).toMatchObject({ kind: 'password', isRetry: true })
  })
  test('a password typed at a password prompt is remembered too', () => {
    const broker = createBroker({ rememberMs: M })
    expect(later(broker, 0)).toEqual([])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw2' }, 0)
    expect(broker.remembered).toEqual({ password: 'pw2', until: M })
  })
  test('rememberMs 0 holds nothing past the run', () => {
    const broker = typed(createBroker())
    expect(broker.remembered).toBeUndefined()
    expect(later(broker, 1)).toEqual([])
  })
})

describe('held passwords do not outlive their use (review, 2026-10-30)', () => {
  const ask = (broker: ReturnType<typeof createBroker>, pid: number, sudoPid: number, args: string[], now = 2) =>
    onPassword(broker, { pid, fifo: `r.${pid}`, sudoPid, sudoArgs: ['-A', '-k', ...args], isRealSudo: true, holdsFifo: true, now, timeoutMs: T })
  test('an unmatched approval is cleared once its process has gone', () => {
    const { broker } = approve(undefined, { run: undefined })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker, 50, 10, ['true'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' }, 0)
    expect([broker.plans.size, broker.sent.size]).toEqual([1, 1])
    onGone(broker, 10, 0)
    expect([broker.plans.size, broker.sent.size]).toEqual([0, 0])
  })
  test('a wrong password is dropped from every sudo approved with it', () => {
    const both = run('sudo a && sudo b')
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 1, timeoutMs: T })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker, 50, 10, ['a'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'bad' }, 0)
    expect(ask(broker, 50, 10, ['a'])).toEqual([])
    expect(ask(broker, 51, 11, ['b'])).toEqual([])
    expect(broker.queue.map(one => [one.kind, one.sudoPid])).toEqual([['password', 10], ['password', 11]])
  })
  test('a second wrong password is not sent again, by the same run or a later one', () => {
    const both = run('sudo a && sudo b')
    const { broker } = approve(createBroker({ rememberMs: 60_000 }), { args: ['a'], run: both })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker, 50, 10, ['a'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'bad' }, 1)
    ask(broker, 50, 10, ['a'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'worse' }, 2)
    expect(ask(broker, 50, 10, ['a'])[0]?.text).toContain('the password was wrong twice')
    expect(broker.remembered).toBeUndefined()
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 3, timeoutMs: T })
    expect(ask(broker, 51, 11, ['b'], 3)).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', sudoPid: 11, isRetry: false })
  })
  test('a wrong password that locked the account is forgotten too', () => {
    const { broker } = approve(createBroker({ rememberMs: 60_000 }))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker, 50, 10, ['true'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'bad' }, 0)
    const lock = { kind: 'locked', until: 60_000 } as const
    const replies = onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T, lock })
    expect(replies[0]?.text).toContain(LOCKED)
    expect(broker.remembered).toBeUndefined()
    expect(broker.verdicts.get('run:sudo true')).toEqual({ kind: 'approved' })
  })
  test('a retry is not answered from a remembered password either', () => {
    const broker = holding('typo')
    onApprove(broker, { pid: 20, fifo: 'r.20', args: ['id'], run: run('sudo id'), now: 1, timeoutMs: T })
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 1)
    ask(broker, 60, 20, ['id'])
    broker.remembered = { password: 'old', until: 60_000 }
    expect(ask(broker, 60, 20, ['id'])).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', isRetry: true })
  })
  test('a password prompt queued before one was remembered can use it', () => {
    const broker = createBroker({ rememberMs: 60_000 })
    for (const [pid, args] of [[10, 'a'], [11, 'b']] as const) {
      onApprove(broker, { pid, fifo: `r.${pid}`, args: [args], run: undefined, now: 0, timeoutMs: T })
      onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    }
    ask(broker, 50, 10, ['a'])
    ask(broker, 51, 11, ['b'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' }, 3)
    expect(onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 4)).toEqual([{ fifo: 'r.51', text: 'ok\npw', pid: 51 }])
  })
})

test('a password typed at a run\'s password prompt is held for its later sudos, with remembering off', () => {
  const both = run('sudo a && sudo b')
  const { broker } = approve(undefined, { args: ['a'], run: both })
  onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
  const ask = (pid: number, sudoPid: number, args: string[]) =>
    onPassword(broker, { pid, fifo: `r.${pid}`, sudoPid, sudoArgs: ['-A', '-k', ...args], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T })
  expect(ask(50, 10, ['a'])).toEqual([])
  onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password: 'pw' }, 3)
  expect(broker.remembered).toBeUndefined()
  onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 4, timeoutMs: T })
  expect(ask(51, 11, ['b'])).toEqual([{ fifo: 'r.51', text: 'ok\npw', pid: 51 }])
})

describe('a request asked after others (parallel Bash calls)', () => {
  const two = () => {
    const { broker } = approve()
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['id'], run: run('sudo id'), now: 1_000, timeoutMs: T })
    return broker
  }
  test('gets a full timeout from when it is asked', () => {
    const broker = two()
    onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 60_000)
    expect(head(broker)).toMatchObject({ pid: 11, expiresAt: 60_000 + T })
  })
  test('also when the process of the one before has gone', () => {
    const broker = two()
    onGone(broker, 10, 60_000)
    expect(head(broker)).toMatchObject({ pid: 11, expiresAt: 60_000 + T })
  })
  test('but no more than twice the timeout from its arrival', () => {
    const broker = two()
    onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, T + 5_000)
    expect(head(broker)).toMatchObject({ pid: 11, expiresAt: 1_000 + 2 * T })
  })
  test('a request asked at once keeps its first deadline', () => {
    expect(head(two())?.expiresAt).toBe(T)
  })
})

describe('the last try before pam_faillock locks', () => {
  const left = (count: number) => ({ kind: 'open', left: count }) as const
  const ask = (broker: ReturnType<typeof createBroker>, lock?: Parameters<typeof onPassword>[1]['lock']) =>
    onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T, lock })
  const approved = () => {
    const { broker } = approve(createBroker({ rememberMs: 60_000 }))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    return broker
  }
  const enter = (broker: ReturnType<typeof createBroker>, password: string | undefined, lock?: Parameters<typeof onAnswer>[4]) =>
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password }, 3, lock)

  test('a wrong password is retried while two tries are left, and stopped at one', () => {
    const retried = approved()
    ask(retried, left(3))
    enter(retried, 'bad', left(3))
    expect(ask(retried, left(2))).toEqual([])
    expect(head(retried)).toMatchObject({ isRetry: true })

    const stopped = approved()
    ask(stopped, left(2))
    enter(stopped, 'bad', left(2))
    expect(ask(stopped, left(1))[0]?.text).toContain('one more wrong one could lock the account')
    expect(head(stopped)).toBeUndefined()
    expect(stopped.remembered).toBeUndefined()
  })
  test('neither a remembered nor a run-held password is sent on it: a typed one is', () => {
    const broker = approved()
    broker.remembered = { password: 'old', until: 60_000 }
    broker.verdicts.set('run:sudo true', { kind: 'approved', password: 'old' })
    expect(ask(broker, left(1))).toEqual([])
    expect(enter(broker, 'typed', left(1))).toEqual([{ fifo: 'r.50', text: 'ok\ntyped', pid: 50 }])
  })
  test('an approval without a typed password sends no remembered one: the prompt stays', () => {
    const broker = approved()
    ask(broker, left(1))
    broker.remembered = { password: 'old', until: 60_000 }
    expect(enter(broker, undefined, left(1))).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password' })
  })
  test('a prompt that became the last try while it waited is kept, then takes the password', () => {
    const broker = approved()
    ask(broker, left(3))
    expect(enter(broker, 'pw', left(1))).toEqual([])
    expect(head(broker)).toMatchObject({ kind: 'password', lock: left(1) })
    expect(broker.remembered).toBeUndefined()
    expect(enter(broker, 'pw', left(1))).toEqual([{ fifo: 'r.50', text: 'ok\npw', pid: 50 }])
  })
  test('a retry that became the last try, or a prompt whose account got locked, is stopped', () => {
    const retry = approved()
    ask(retry, left(3))
    enter(retry, 'bad', left(3))
    ask(retry, left(2))
    expect(enter(retry, 'pw', left(1))[0]?.text).toContain('one more wrong one could lock the account')

    const locked = approved()
    ask(locked, left(3))
    expect(enter(locked, 'pw', { kind: 'locked', until: 60_000 })[0]?.text).toContain(LOCKED)
  })
  test('a cancel still denies', () => {
    const broker = approved()
    ask(broker, left(3))
    expect(onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 3, left(1))).toEqual([{ fifo: 'r.50', text: `deny\n${CANCELLED}` }])
  })
})

describe('what the keyring should hold (D16)', () => {
  const ask = (broker: ReturnType<typeof createBroker>, extra: Partial<Parameters<typeof onPassword>[1]> = {}) =>
    onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T, ...extra })
  const type = (broker: ReturnType<typeof createBroker>, password: string) => onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password }, 3)
  // A keyring broker whose first sudo has been sent `pw`.
  const sent = () => {
    const { broker } = approve(createBroker({ rememberMs: Infinity }))
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker)
    type(broker, 'pw')
    return broker
  }
  const saves = (broker: ReturnType<typeof createBroker>) => broker.keyring.filter(change => 'save' in change)

  test('a password is saved once its sudo has gone, not when it is sent or the run ends', () => {
    const broker = sent()
    onRunEnd(broker, 'run:sudo true', 4)
    expect(broker.keyring).toEqual([])
    onGone(broker, 10, 4)
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([{ save: 'pw' }])
  })
  test('a rejected one is forgotten and never saved, whatever becomes of the retry', () => {
    for (const end of [
      (broker: ReturnType<typeof createBroker>) => onAnswer(broker, head(broker)?.id ?? -1, { deny: '' }, 4),
      (broker: ReturnType<typeof createBroker>) => onTick(broker, 2 + 2 * T),
      (broker: ReturnType<typeof createBroker>) => onRunEnd(broker, 'run:sudo true', 4),
      () => [],
    ]) {
      const broker = sent()
      ask(broker)
      end(broker)
      onGone(broker, 10, 4)
      expect(broker.keyring).toEqual([{ forget: 'pw' }])
    }
  })
  test('a sudo stopped for a wrong password, the last try or a lock saves nothing', () => {
    for (const lock of [{ kind: 'open', left: 1 }, { kind: 'locked', until: 60_000 }] as const) {
      const broker = sent()
      expect(ask(broker, { lock })[0]?.text.startsWith('deny')).toBe(true)
      onGone(broker, 10, 4)
      expect(broker.keyring).toEqual([{ forget: 'pw' }])
    }
    const twice = sent()
    ask(twice)
    type(twice, 'worse')
    ask(twice)
    onGone(twice, 10, 4)
    expect(twice.keyring).toEqual([{ forget: 'pw' }, { forget: 'worse' }])
  })
  test('the retry password is saved when sudo takes it', () => {
    const broker = sent()
    ask(broker)
    type(broker, 'right')
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([{ forget: 'pw' }, { save: 'right' }])
  })
  test('a sudo asking again after its Bash call ended still counts as a rejection', () => {
    const broker = sent()
    onRunEnd(broker, 'run:sudo true', 4)
    expect(ask(broker)[0]?.text.startsWith('deny')).toBe(true)
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([{ forget: 'pw' }])
  })
  test('a rejected one typed again elsewhere is still not saved for the sudo that rejected it', () => {
    const broker = sent()
    ask(broker)
    broker.remembered = { password: 'pw', until: Infinity }
    onGone(broker, 10, 4)
    expect(saves(broker)).toEqual([])
  })
  test('one that never reached its sudo is not saved', () => {
    const broker = sent()
    onUndelivered(broker, 'r.50')
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([])
  })
  test('Forget removes it, and the sudo it went to does not bring it back', () => {
    const broker = sent()
    onForget(broker)
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([{ forget: 'pw' }])
    expect(broker.remembered).toBeUndefined()
    expect(broker.verdicts.get('run:sudo true')).toEqual({ kind: 'approved' })
  })
  test('one the keyring already had is not written back', () => {
    const { broker } = approve(createBroker({ rememberMs: Infinity }))
    onSaved(broker, 'pw', 0)
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    ask(broker)
    onGone(broker, 10, 4)
    expect(broker.keyring).toEqual([])
  })
  test('a saved password lasts the session and never replaces a typed one', () => {
    const broker = createBroker({ rememberMs: Infinity })
    onSaved(broker, 'saved', 0)
    onTick(broker, 1e15)
    expect(isHeld(broker, 1e15)).toBe(true)
    onSaved(broker, 'other', 1)
    expect(broker.remembered?.password).toBe('saved')
    approve(broker)
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    expect(ask(broker, { lock: { kind: 'open', left: 1 } })).toEqual([])
  })
})

describe('security review fixes (2026-12-22)', () => {
  const ask = (broker: ReturnType<typeof createBroker>, pid: number, sudoPid: number, args: string[], lock?: Parameters<typeof onPassword>[1]['lock']) =>
    onPassword(broker, { pid, fifo: `r.${pid}`, sudoPid, sudoArgs: ['-A', '-k', ...args], isRealSudo: true, holdsFifo: true, now: 2, timeoutMs: T, lock })
  const answer = (broker: ReturnType<typeof createBroker>, reply: Parameters<typeof onAnswer>[2], lock?: Parameters<typeof onAnswer>[4]) => onAnswer(broker, head(broker)?.id ?? -1, reply, 3, lock)
  const both = run('sudo a && sudo b')
  const failed = { kind: 'open', left: 2, used: 1 } as const

  test('approving an unlisted sudo keeps the password held for the run', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    answer(broker, { approve: true })
    ask(broker, 50, 10, ['a'])
    answer(broker, { approve: true, password: 'pw' })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['unlisted'], run: both, now: 4, timeoutMs: T })
    answer(broker, { approve: true })
    expect(ask(broker, 51, 11, ['unlisted'])).toEqual([{ fifo: 'r.51', text: 'ok\npw', pid: 51 }])
  })

  test('a question that gave no answer denies the run, without saying the user denied it', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    const [reply] = answer(broker, { dismissed: true })
    expect(reply?.text).toContain("closed without an answer, or couldn't be shown")
    expect(reply?.text).not.toContain('denied')
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 4, timeoutMs: T })[0]?.text).toContain("couldn't be shown, so this one was not run either")
  })
  test('one too long to ask is denied alone: its run can still ask', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 1, timeoutMs: T })
    expect(onUnaskable(broker, head(broker)?.id ?? -1, 'too long', 5)).toEqual([{ fifo: 'r.10', text: 'deny\ntoo long' }])
    expect(head(broker)).toMatchObject({ pid: 11, expiresAt: 5 + T })
  })

  test('with a failure on record, a password no sudo has accepted is asked for, not sent', () => {
    const broker = holding('pw')
    approve(broker)
    answer(broker, { approve: true })
    expect(ask(broker, 50, 10, ['true'], failed)).toEqual([])
    // Nor by an Approve with nothing typed.
    expect(answer(broker, { approve: true }, failed)).toEqual([])
    expect(answer(broker, { approve: true, password: 'typed' }, failed)).toEqual([{ fifo: 'r.50', text: 'ok\ntyped', pid: 50 }])
  })
  test('nor is one held for the run', () => {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    answer(broker, { approve: true })
    ask(broker, 50, 10, ['a'])
    answer(broker, { approve: true, password: 'pw' })
    onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 4, timeoutMs: T })
    expect(ask(broker, 51, 11, ['b'], failed)).toEqual([])
  })
  test('one a sudo accepted is still sent, and a sudo that ended with a failure on record accepted nothing', () => {
    for (const [atEnd, isSent] of [[{ kind: 'open', left: 3, used: 0 }, true], [failed, false]] as const) {
      const { broker } = approve(createBroker({ rememberMs: T }), { args: ['a'], run: both })
      answer(broker, { approve: true })
      ask(broker, 50, 10, ['a'])
      answer(broker, { approve: true, password: 'pw' })
      onGone(broker, 10, 4, atEnd)
      expect(broker.keyring).toEqual(isSent ? [{ save: 'pw' }] : [])
      onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 4, timeoutMs: T })
      expect(ask(broker, 51, 11, ['b'], failed)).toHaveLength(isSent ? 1 : 0)
      onRunEnd(broker, both.id, 5)
      onApprove(broker, { pid: 12, fifo: 'r.12', args: ['c'], run: run('sudo c'), now: 6, timeoutMs: T })
      onAnswer(broker, broker.queue.find(one => one.pid === 12)?.id ?? -1, { approve: true }, 6)
      expect(ask(broker, 52, 12, ['c'], failed)).toHaveLength(isSent ? 1 : 0)
    }
  })

  test('requests that arrive together each get a turn, and none outlives the watchdog', () => {
    const second = 1000
    const broker = createBroker()
    const pids = Array.from({ length: 30 }, (_, index) => 10 + index)
    for (const pid of pids) onApprove(broker, { pid, fifo: `r.${pid}`, args: [`${pid}`], run: undefined, now: 0, timeoutMs: T })
    const shown = new Map<number, number>()
    const ended = new Map<string, number>()
    // Ticks drift: each a little over a second after the last.
    for (let now = 0; now <= 3 * T; now += second + 7) {
      for (const reply of onTick(broker, now)) ended.set(reply.fifo, now)
      const pid = head(broker)?.pid
      if (pid !== undefined) shown.set(pid, (shown.get(pid) ?? 0) + 1)
    }
    // The first two fill the time the watchdog allows; the person may answer sooner.
    expect(shown.get(10)).toBeGreaterThan(85)
    expect(shown.get(11)).toBeGreaterThan(85)
    expect(ended.size).toBe(30)
    // DOORMAN_WAIT is twice the timeout plus 15 s.
    expect(Math.max(...ended.values())).toBeLessThan(2 * T + 3 * second)
  })
  test('a request behind a prompt that is answered late still gets its turn', () => {
    const broker = createBroker()
    for (const pid of [10, 11, 12]) onApprove(broker, { pid, fifo: `r.${pid}`, args: ['x'], run: undefined, now: 0, timeoutMs: T })
    expect(onTick(broker, T).map(reply => reply.fifo)).toEqual(['r.10'])
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, T + 10_000)
    expect(onTick(broker, T + 11_000)).toEqual([])
    expect(head(broker)).toMatchObject({ pid: 12, expiresAt: 2 * T })
  })
  test('a sudoedit is not listed as a sudo', () => {
    const mixed = run('sudo a && sudoedit /etc/hosts')
    const { broker } = approve(undefined, { args: ['a'], run: mixed })
    answer(broker, { approve: true })
    expect(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['/etc/hosts'], run: mixed, now: 5, timeoutMs: T })).toEqual([])
  })
})

describe('a deny or a timeout covers the run, for good', () => {
  const listed = run('sudo a; sudo b; sudo c')
  const request = (broker: ReturnType<typeof createBroker>, pid: number, args: string[], of = listed) => onApprove(broker, { pid, fifo: `r.${pid}`, args, run: of, now: 0, timeoutMs: T })
  const ask = (broker: ReturnType<typeof createBroker>, pid: number, sudoPid: number, args: string[]) =>
    onPassword(broker, { pid, fifo: `r.${pid}`, sudoPid, sudoArgs: ['-A', '-k', ...args], isRealSudo: true, holdsFifo: true, now: 0, timeoutMs: T })
  const answer = (broker: ReturnType<typeof createBroker>, reply: Parameters<typeof onAnswer>[2]) => onAnswer(broker, head(broker)?.id ?? -1, reply, 1)

  // sudo a waits for its password, an unlisted x for approval, and another run's sudo after them.
  const waiting = () => {
    const broker = createBroker()
    request(broker, 10, ['a'])
    answer(broker, { approve: true })
    request(broker, 11, ['b'])
    ask(broker, 50, 10, ['a'])
    request(broker, 12, ['x'])
    request(broker, 13, ['other'], run('sudo other'))
    return broker
  }
  const ends: [string, (broker: ReturnType<typeof createBroker>) => ReturnType<typeof onTick>][] = [
    ['Deny at the password prompt', broker => answer(broker, { deny: '' })],
    ['a password timeout', broker => onTick(broker, T)],
  ]
  for (const [name, end] of ends) {
    test(name, () => {
      const broker = waiting()
      expect(end(broker).map(reply => reply.fifo)).toEqual(['r.50', 'r.12'])
      expect(broker.queue.map(one => one.pid)).toEqual([13])
      expect(request(broker, 14, ['c'])[0]?.text).toContain('so this one was not run either')
      // Approved before, and only now asking for its password.
      expect(ask(broker, 51, 11, ['b'])[0]?.text).toContain('so this one was not run either')
      expect(broker.verdicts.get(listed.id)?.kind).toBe('denied')
    })
  }
  test('an approval timeout takes the queued requests of its run along, and no other', () => {
    const broker = createBroker()
    for (const [pid, arg] of [[10, 'x'], [11, 'y']] as const) request(broker, pid, [arg])
    onApprove(broker, { pid: 12, fifo: 'r.12', args: ['z'], now: 0, timeoutMs: T })
    const replies = onTick(broker, T)
    expect(replies.map(reply => reply.fifo)).toEqual(['r.10', 'r.11'])
    expect(broker.queue.map(one => one.pid)).toEqual([12])
    expect(broker.verdicts.get(listed.id)?.kind).toBe('denied')
  })
  test('the note of the first one refused is kept for the call, until it ends', () => {
    const broker = waiting()
    const [first] = answer(broker, { deny: '' })
    expect(`deny\n${broker.refused.get(listed.id)}`).toBe(first?.text)
    onRunEnd(broker, listed.id, 2)
    expect(broker.refused.size).toBe(0)
  })
})

describe('whether an approved sudo really ran', () => {
  const start = (lock?: Parameters<typeof onGone>[3], password?: string) => {
    const { broker } = approve()
    onAnswer(broker, head(broker)?.id ?? -1, { approve: true }, 0)
    if (password !== undefined) {
      onPassword(broker, { pid: 50, fifo: 'r.50', sudoPid: 10, sudoArgs: ['-A', '-k', 'true'], isRealSudo: true, holdsFifo: true, now: 0, timeoutMs: T })
      if (password !== '') onAnswer(broker, head(broker)?.id ?? -1, { approve: true, password }, 0)
    }
    onGone(broker, 10, 0, lock)
    return broker.ran.has('run:sudo true')
  }
  test('with no password asked, or one accepted', () => {
    expect(start()).toBe(true)
    expect(start(undefined, 'pw')).toBe(true)
  })
  test('not when it went while its password was still wanted, or left a failure on record', () => {
    expect(start(undefined, '')).toBe(false)
    expect(start({ kind: 'open', left: 2, used: 1 }, 'pw')).toBe(false)
  })
})

test('every note is one line, says sudo did not run, and offers no way around', () => {
  const both = run('sudo a && sudo b')
  const notes: string[] = [NO_PERSON_DENY, SUBAGENT_DENY, SU_FAMILY_DENY]
  const keep = (replies: { text: string }[]) => notes.push(...replies.map(reply => reply.text.slice('deny\n'.length)))
  const next = (broker: ReturnType<typeof createBroker>) => keep(onApprove(broker, { pid: 11, fifo: 'r.11', args: ['b'], run: both, now: 1, timeoutMs: T }))
  for (const reply of [{ deny: '' }, { deny: 'not\n  now' }, { dismissed: true }] as const) {
    const { broker } = approve(undefined, { args: ['a'], run: both })
    keep(onAnswer(broker, head(broker)?.id ?? -1, reply, 0))
    next(broker)
  }
  const { broker } = approve(undefined, { args: ['a'], run: both })
  keep(onTick(broker, T))
  next(broker)
  for (const args of [['-S', 'x'], ['--no', 'x'], ['-nu', 'root', 'x']]) keep(approve(undefined, { args }).replies)
  expect(notes).toHaveLength(14)
  for (const note of notes) {
    expect(note).toMatch(/^doorman: .*(not run|nothing was run)/)
    expect(note).not.toContain('\n')
  }
  expect(notes).toContain('doorman: the user denied this sudo, so it was not run. Their reason: not now')
})

test('a request whose process has gone is dropped, and the next one is asked', () => {
  const { broker } = approve(undefined, { run: undefined })
  onApprove(broker, { pid: 11, fifo: 'r.11', args: ['id'], run: run('sudo id'), now: 1, timeoutMs: T })
  const id = head(broker)?.id ?? -1
  // One still waiting its turn goes as quietly.
  onApprove(broker, { pid: 12, fifo: 'r.12', args: ['id'], run: undefined, now: 1, timeoutMs: T })
  onGone(broker, 12, 5)
  expect(broker.queue.map(one => one.pid)).toEqual([10, 11])
  onGone(broker, 10, 5)
  onTick(broker, 5)
  expect(head(broker)).toMatchObject({ pid: 11, expiresAt: 5 + T })
  expect(onAnswer(broker, id, { approve: true }, 6)).toEqual([])
})

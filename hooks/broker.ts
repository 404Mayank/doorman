// The approval state machine (docs/spec.md § Approval). Pure: callers pass the
// facts they verified through /proc and the time, and perform the replies it returns.

import type { Found } from './classify'
import { SUBAGENT_DENY } from './gate'
import { planShim } from './shim-plan'

export type Run = { id: string; command: string; agentId?: string; found: Found[] }

/** Text for one requester's reply FIFO. */
export type Reply = { fifo: string; text: string }

export type Prompt = {
  id: number
  kind: 'approve' | 'password'
  /** The shim's pid, or the askpass helper's. */
  pid: number
  /** What sudo was given: the words after `sudo`. Empty for a password prompt. */
  argv: string[]
  run?: Run
  arrivedAt: number
  expiresAt: number
  /** A password prompt after sudo rejected the last password. */
  isRetry: boolean
}

type Queued = Prompt & { fifo: string; drop: number[]; sudoPid?: number }

type Verdict = { kind: 'approved'; password?: string } | { kind: 'denied'; note: string }

export type Broker = {
  /** False until password entry exists (M1): an approval then still refuses at the shim. */
  canExec: boolean
  /** Per run, what the user decided. */
  verdicts: Map<string, Verdict>
  /** Per approved shim pid (the pid sudo runs as after exec): the arguments it may run with. */
  plans: Map<number, { kept: string[]; runId?: string }>
  /** Passwords held for an approved shim pid, until its run ends. */
  passwords: Map<number, string>
  /** Sudo pids already sent a password; a second request means it was wrong. */
  answered: Set<number>
  queue: Queued[]
  nextId: number
}

export const createBroker = (options: { canExec: boolean } = { canExec: true }): Broker => ({
  canExec: options.canExec,
  verdicts: new Map(),
  plans: new Map(),
  passwords: new Map(),
  answered: new Set(),
  queue: [],
  nextId: 1,
})

const NOT_YET = 'doorman: approved, but password entry arrives in a later build, so sudo was not run.'
const TIMED_OUT = 'doorman: approval timed out'
const RUN_ENDED = 'doorman: the Bash command ended'
const NOT_VERIFIED = 'doorman: this password request did not come from a sudo doorman approved.'

const deny = (fifo: string, note: string): Reply => ({ fifo, text: `deny\n${note}` })
const exec = (fifo: string, drop: number[]): Reply => ({ fifo, text: ['exec', ...drop].join(' ') })
const deniedNote = (note: string) => (note === '' ? 'doorman: denied by user' : `doorman: denied by user: ${note}`)

export const head = (broker: Broker): Prompt | undefined => broker.queue[0]

const keptArgs = (args: readonly string[], drop: readonly number[]) => args.filter((_, index) => !drop.includes(index))

const isListed = (run: Run, args: readonly string[]) =>
  run.found.some(one => one.kind === 'sudo' && one.words.length === args.length + 1 && one.words.slice(1).every((word, index) => word === args[index]))

// Runs the shim: records the plan and holds the run's password for its pid.
const approveShim = (broker: Broker, item: { pid: number; fifo: string; argv: string[]; drop: number[]; run?: Run }, password: string | undefined): Reply => {
  if (!broker.canExec) return deny(item.fifo, NOT_YET)
  broker.plans.set(item.pid, { kept: keptArgs(item.argv, item.drop), runId: item.run?.id })
  if (password !== undefined) broker.passwords.set(item.pid, password)
  return exec(item.fifo, item.drop)
}

export const onApprove = (
  broker: Broker,
  request: { pid: number; fifo: string; args: string[]; run?: Run; now: number; timeoutMs: number },
): Reply[] => {
  const { pid, fifo, args, run, now, timeoutMs } = request
  const plan = planShim(args)
  if (plan.kind === 'pass') return [{ fifo, text: 'pass' }]
  if (plan.kind === 'refuse') return [deny(fifo, plan.note)]
  if (run?.agentId !== undefined) return [deny(fifo, SUBAGENT_DENY)]

  const verdict = run === undefined ? undefined : broker.verdicts.get(run.id)
  if (verdict?.kind === 'denied') return [deny(fifo, verdict.note)]
  if (verdict?.kind === 'approved' && run !== undefined && isListed(run, args)) {
    return [approveShim(broker, { pid, fifo, argv: args, drop: plan.drop, run }, verdict.password)]
  }

  broker.queue.push({ id: broker.nextId++, kind: 'approve', pid, fifo, argv: args, drop: plan.drop, run, arrivedAt: now, expiresAt: now + timeoutMs, isRetry: false })
  return []
}

export const onAnswer = (
  broker: Broker,
  promptId: number,
  answer: { approve: true; password?: string } | { deny: string },
): Reply[] => {
  const index = broker.queue.findIndex(item => item.id === promptId)
  const item = broker.queue[index]
  if (item === undefined) return []
  broker.queue.splice(index, 1)

  if (item.kind === 'password') {
    if ('deny' in answer || answer.password === undefined) return [deny(item.fifo, 'deny' in answer ? deniedNote(answer.deny) : deniedNote(''))]
    if (item.sudoPid !== undefined) {
      broker.passwords.set(item.sudoPid, answer.password)
      broker.answered.add(item.sudoPid)
    }
    return [{ fifo: item.fifo, text: `ok\n${answer.password}` }]
  }

  if ('deny' in answer) {
    const note = deniedNote(answer.deny)
    const replies = [deny(item.fifo, note)]
    if (item.run !== undefined) {
      broker.verdicts.set(item.run.id, { kind: 'denied', note })
      for (const other of broker.queue.filter(one => one.run?.id === item.run?.id)) replies.push(deny(other.fifo, note))
      broker.queue = broker.queue.filter(one => one.run?.id !== item.run?.id)
    }
    return replies
  }

  const replies = [approveShim(broker, item, answer.password)]
  if (item.run !== undefined) {
    const run = item.run
    broker.verdicts.set(run.id, { kind: 'approved', password: answer.password })
    // Queued requests of the run that it listed now pass too.
    for (const other of broker.queue.filter(one => one.kind === 'approve' && one.run?.id === run.id && isListed(run, one.argv))) {
      replies.push(approveShim(broker, other, answer.password))
      broker.queue = broker.queue.filter(one => one.id !== other.id)
    }
  }
  return replies
}

export const onPassword = (
  broker: Broker,
  request: { pid: number; fifo: string; sudoPid: number; sudoArgs: string[]; isRealSudo: boolean; holdsFifo: boolean; now: number; timeoutMs: number },
): Reply[] => {
  const { pid, fifo, sudoPid, sudoArgs, isRealSudo, holdsFifo, now, timeoutMs } = request
  const plan = broker.plans.get(sudoPid)
  const expected = plan === undefined ? undefined : ['-A', '-k', ...plan.kept]
  const isPlanned = expected !== undefined && expected.length === sudoArgs.length && expected.every((word, index) => word === sudoArgs[index])
  if (!isRealSudo || !holdsFifo || !isPlanned) return [deny(fifo, NOT_VERIFIED)]

  const isRetry = broker.answered.has(sudoPid)
  if (isRetry) {
    broker.passwords.delete(sudoPid)
    const runId = plan?.runId
    const verdict = runId === undefined ? undefined : broker.verdicts.get(runId)
    if (runId !== undefined && verdict?.kind === 'approved') broker.verdicts.set(runId, { kind: 'approved' })
  }
  const password = broker.passwords.get(sudoPid)
  if (password !== undefined) {
    broker.answered.add(sudoPid)
    return [{ fifo, text: `ok\n${password}` }]
  }
  const run = plan?.runId === undefined ? undefined : { id: plan.runId, command: '', found: [] }
  broker.queue.push({ id: broker.nextId++, kind: 'password', pid, fifo, argv: [], drop: [], run, sudoPid, arrivedAt: now, expiresAt: now + timeoutMs, isRetry })
  return []
}

export const onTick = (broker: Broker, now: number): Reply[] => {
  const replies: Reply[] = []
  for (const item of broker.queue.filter(one => one.expiresAt <= now)) {
    if (item.kind === 'approve' && item.run !== undefined) broker.verdicts.set(item.run.id, { kind: 'denied', note: TIMED_OUT })
    replies.push(deny(item.fifo, item.kind === 'password' ? 'doorman: password prompt timed out' : TIMED_OUT))
  }
  broker.queue = broker.queue.filter(one => one.expiresAt > now)
  return replies
}

export const onRunEnd = (broker: Broker, runId: string): Reply[] => {
  const replies = broker.queue.filter(one => one.run?.id === runId).map(one => deny(one.fifo, RUN_ENDED))
  broker.queue = broker.queue.filter(one => one.run?.id !== runId)
  broker.verdicts.delete(runId)
  for (const [pid, plan] of broker.plans) {
    if (plan.runId !== runId) continue
    broker.plans.delete(pid)
    broker.passwords.delete(pid)
    broker.answered.delete(pid)
  }
  return replies
}

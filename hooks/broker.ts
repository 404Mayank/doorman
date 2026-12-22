// The approval state machine (docs/spec.md § Approval). Pure: callers pass the
// facts they verified through /proc and the time, and perform the replies it returns.

import type { Found } from './classify'
import { hasFailure, isLastTry } from './faillock'
import type { Lock } from './faillock'
import { NO_PERSON_DENY, SUBAGENT_DENY } from './gate'
import { planShim } from './shim-plan'

/** `description` is the Bash call's own, as its model wrote it. `isTyped`: the person ran it, with `!`. */
export type Run = { id: string; command: string; description?: string; agentId?: string; isTyped?: boolean; found: Found[] }

/** Text for one requester's reply FIFO. `pid` is set on a password: it's written through that helper's fd once nothing else holds the FIFO. */
export type Reply = { fifo: string; text: string; pid?: number }

export type Prompt = {
  id: number
  kind: 'approve' | 'password'
  /** The shim's pid, or the askpass helper's. */
  pid: number
  /** What sudo was given: the words after `sudo`. For a password prompt, the approved ones. */
  argv: string[]
  run?: Run
  /** With no `run`: the identical running calls it may come from. */
  candidates?: Run[]
  /** For a password prompt: the real sudo asking. */
  sudoPid?: number
  /** pam_faillock's state when the request arrived, or when the user last answered it, if it was checked. */
  lock?: Lock
  arrivedAt: number
  expiresAt: number
  /** A password prompt after sudo rejected the last password. */
  isRetry: boolean
}

// `isAsked`: it has been the head; its deadline then moved once (promote).
type Queued = Prompt & { fifo: string; drop: number[]; timeoutMs: number; isAsked: boolean }

// `isAccepted`: a sudo has taken this password, so it isn't what a failure on record came from.
type Verdict = { kind: 'approved'; password?: string; isAccepted?: boolean } | { kind: 'denied'; note: string }

/** `password`: typed at a password prompt. `dismissed`: the question gave no answer. */
type Answer = { approve: true; password?: string } | { deny: string } | { dismissed: true }

/** What the saved entry should now do: take a password sudo accepted, or lose one if it holds it. */
export type KeyringChange = { save: string } | { forget: string }

export type Broker = {
  /** How long a typed password is remembered across runs (D15); 0 = only for its run. */
  rememberMs: number
  /** The allowSubagents option; the gate reads it here too. */
  allowSubagents: boolean
  /** A person is at the prompt (`session.start`); the gate reads it here too. */
  isInteractive: boolean
  /** Per run, what the user decided. */
  verdicts: Map<string, Verdict>
  /** Per approved shim pid (the pid sudo runs as after exec): the arguments it may run with. */
  plans: Map<number, { kept: string[]; run?: Run }>
  /** What was last sent to each sudo pid, and how many times; another request from it means that was wrong. Kept until the process has gone. */
  sent: Map<number, { count: number; password: string; fifo: string; isRejected?: boolean }>
  /** `until` is Infinity when the keyring holds passwords too (register sets rememberMs so). `isSaved`: the keyring has had it, so it isn't written again. `isAccepted`: as in Verdict. */
  remembered?: { password: string; until: number; isSaved?: boolean; isAccepted?: boolean }
  /** For register to perform, in order; it drops them when the keyring is off. */
  keyring: KeyringChange[]
  queue: Queued[]
  nextId: number
}

export const createBroker = (options: { rememberMs?: number; allowSubagents?: boolean; isInteractive?: boolean } = {}): Broker => ({
  rememberMs: options.rememberMs ?? 0,
  allowSubagents: options.allowSubagents ?? false,
  isInteractive: options.isInteractive ?? true,
  verdicts: new Map(),
  plans: new Map(),
  sent: new Map(),
  keyring: [],
  queue: [],
  nextId: 1,
})

const TIMED_OUT = 'doorman: approval timed out'
const RUN_ENDED = 'doorman: the Bash command ended'
const DISMISSED = "doorman: sudo was not approved: the question was dismissed, or couldn't be shown."
const NOT_VERIFIED = 'doorman: this password request did not come from a sudo doorman approved.'
const TWICE_WRONG = 'doorman: wrong password twice; doorman stopped sudo before a third try could lock the account. If the user wants to try again, run the same command again: doorman asks them for the password afresh.'
// Claude Code doesn't draw a question while a `!` command runs.
const UNSEEN = "doorman: this sudo isn't in the command as you typed it, and doorman can't ask you about it while a ! command runs, so it was not run. Ask Claude to run the command, or use another terminal."
const LAST_TRY = 'doorman: wrong password; doorman stopped sudo because one more could lock the account. If the user wants to try again, run the same command again: doorman warns them and asks for the password afresh.'
const lockedNote = (until: number, now: number) =>
  until === Infinity
    ? 'doorman: your account is locked by pam_faillock until `faillock --reset` is run; sudo would reject even the right password.'
    : `doorman: your account is locked by pam_faillock for ${Math.ceil((until - now) / 60_000)} more min; sudo would reject even the right password.`

const deny = (fifo: string, note: string): Reply => ({ fifo, text: `deny\n${note}` })
const exec = (fifo: string, drop: number[]): Reply => ({ fifo, text: ['exec', ...drop].join(' ') })
const deniedNote = (note: string) => (note === '' ? 'doorman: denied by user' : `doorman: denied by user: ${note}`)

const noteOf = (answer: Exclude<Answer, { approve: true }>) => ('dismissed' in answer ? DISMISSED : deniedNote(answer.deny))

export const head = (broker: Broker): Prompt | undefined => broker.queue[0]

// A request asked only after others gets a full timeout from then, but never more than
// twice the timeout from its arrival (the requester's watchdog, DOORMAN_WAIT, allows that).
const promote = (broker: Broker, now: number) => {
  const first = broker.queue[0]
  if (first === undefined || first.isAsked) return
  first.isAsked = true
  first.expiresAt = Math.min(first.arrivedAt + 2 * first.timeoutMs, Math.max(first.expiresAt, now + first.timeoutMs))
}

export const isHeld = (broker: Broker, now: number) => broker.remembered !== undefined && broker.remembered.until > now

// Neither the last try before a lock is spent on a held password, nor any try while a failure
// is on record that this password, not yet accepted by a sudo, may have caused.
const maySend = (held: { isAccepted?: boolean }, lock: Lock | undefined) => !isLastTry(lock) && (held.isAccepted === true || !hasFailure(lock))

/** The remembered password, if it may be sent without typing it again. */
export const heldPassword = (broker: Broker, now: number, lock: Lock | undefined) =>
  broker.remembered !== undefined && isHeld(broker, now) && maySend(broker.remembered, lock) ? broker.remembered.password : undefined

const remember = (broker: Broker, password: string, now: number) => {
  if (broker.rememberMs > 0) broker.remembered = { password, until: now + broker.rememberMs }
}

const sendPassword = (broker: Broker, to: { pid: number; fifo: string; sudoPid: number }, password: string): Reply => {
  broker.sent.set(to.sudoPid, { count: (broker.sent.get(to.sudoPid)?.count ?? 0) + 1, password, fifo: to.fifo })
  return { fifo: to.fifo, text: `ok\n${password}`, pid: to.pid }
}

// No held copy of it is sent again, other sudos approved with it included, and the saved one goes.
const forget = (broker: Broker, password: string) => {
  for (const [runId, verdict] of broker.verdicts) if (verdict.kind === 'approved' && verdict.password === password) broker.verdicts.set(runId, { kind: 'approved' })
  if (broker.remembered?.password === password) broker.remembered = undefined
  broker.keyring.push({ forget: password })
}

/** The person's Forget press: the remembered password goes now, not when its window ends. */
export const onForget = (broker: Broker) => {
  if (broker.remembered !== undefined) forget(broker, broker.remembered.password)
}

/** The keyring has this password. */
export const onStored = (broker: Broker, password: string) => {
  if (broker.remembered?.password === password) broker.remembered.isSaved = true
}

/** The password read from the keyring; one typed in the meantime stays. */
export const onSaved = (broker: Broker, password: string, now: number) => {
  // Only a password sudo accepted is ever saved.
  broker.remembered ??= { password, until: now + broker.rememberMs, isSaved: true, isAccepted: true }
}

/** The password for this reply didn't reach its sudo, so sudo can't have accepted it. */
export const onUndelivered = (broker: Broker, fifo: string) => {
  for (const [pid, sent] of broker.sent) if (sent.fifo === fifo) broker.sent.delete(pid)
}

const keptArgs = (args: readonly string[], drop: readonly number[]) => args.filter((_, index) => !drop.includes(index))

/** Whether the classifier listed a sudo with these arguments in the run. */
export const isListed = (run: Run, args: readonly string[]) =>
  run.found.some(one => one.kind === 'sudo' && one.words.length === args.length + 1 && one.words.slice(1).every((word, index) => word === args[index]))

// Runs the shim and records what its sudo may run with.
const approveShim = (broker: Broker, item: { pid: number; fifo: string; argv: string[]; drop: number[]; run?: Run }): Reply => {
  broker.plans.set(item.pid, { kept: keptArgs(item.argv, item.drop), run: item.run })
  return exec(item.fifo, item.drop)
}

export const onApprove = (
  broker: Broker,
  request: { pid: number; fifo: string; args: string[]; run?: Run; candidates?: Run[]; now: number; timeoutMs: number; lock?: Lock },
): Reply[] => {
  const { pid, fifo, args, run, candidates = [], now, timeoutMs, lock } = request
  const plan = planShim(args)
  if (plan.kind === 'pass') return [{ fifo, text: 'pass' }]
  if (plan.kind === 'refuse') return [deny(fifo, plan.note)]
  if (!broker.isInteractive) return [deny(fifo, NO_PERSON_DENY)]
  const from = run === undefined ? candidates : [run]
  if (from.length > 0 && from.every(one => one.agentId !== undefined) && !broker.allowSubagents) return [deny(fifo, SUBAGENT_DENY)]

  // Typing the sudo was the approval.
  if (run?.isTyped) {
    if (!isListed(run, args)) return [deny(fifo, UNSEEN)]
    if (!broker.verdicts.has(run.id)) broker.verdicts.set(run.id, { kind: 'approved' })
  }

  const verdict = run === undefined ? undefined : broker.verdicts.get(run.id)
  if (verdict?.kind === 'denied') return [deny(fifo, verdict.note)]
  if (verdict?.kind === 'approved' && run !== undefined && isListed(run, args)) {
    return [approveShim(broker, { pid, fifo, argv: args, drop: plan.drop, run })]
  }

  broker.queue.push({ id: broker.nextId++, kind: 'approve', pid, fifo, argv: args, drop: plan.drop, run, candidates, lock, arrivedAt: now, expiresAt: now + timeoutMs, timeoutMs, isAsked: broker.queue.length === 0, isRetry: false })
  return []
}

export const onAnswer = (
  broker: Broker,
  promptId: number,
  answer: Answer,
  now: number,
  lock?: Lock,
): Reply[] => {
  const index = broker.queue.findIndex(item => item.id === promptId)
  const item = broker.queue[index]
  if (item === undefined) return []
  // Another sudo may have used up tries since this prompt was shown. If this became the
  // last one, the prompt stays, now with the warning, and takes the password again.
  const wasLastTry = isLastTry(item.lock)
  if (lock !== undefined) item.lock = lock
  // So does one approved on a remembered password that may no longer be sent.
  if (item.kind === 'password' && 'approve' in answer && !item.isRetry && item.lock?.kind !== 'locked') {
    if (!wasLastTry && isLastTry(item.lock)) return []
    if (answer.password === undefined && heldPassword(broker, now, item.lock) === undefined) return []
  }
  broker.queue.splice(index, 1)
  // Whatever happens below, the next request is asked from now.
  try {
    return answerItem(broker, item, answer, now)
  } finally {
    promote(broker, now)
  }
}

const answerItem = (broker: Broker, item: Queued, answer: Answer, now: number): Reply[] => {
  if (item.kind === 'password') {
    if (!('approve' in answer)) return [deny(item.fifo, noteOf(answer))]
    if (item.lock?.kind === 'locked') return [deny(item.fifo, lockedNote(item.lock.until, now))]
    if (item.isRetry && isLastTry(item.lock)) return [deny(item.fifo, LAST_TRY)]
    const password = answer.password ?? heldPassword(broker, now, item.lock)
    if (password === undefined || item.sudoPid === undefined) return [deny(item.fifo, deniedNote(''))]
    if (answer.password !== undefined) {
      remember(broker, answer.password, now)
      // Held for the run too, so its later sudos don't ask again (spec § Password).
      if (item.run !== undefined && broker.verdicts.get(item.run.id)?.kind === 'approved') broker.verdicts.set(item.run.id, { kind: 'approved', password: answer.password })
    }
    return [sendPassword(broker, { pid: item.pid, fifo: item.fifo, sudoPid: item.sudoPid }, password)]
  }

  if (!('approve' in answer)) {
    const note = noteOf(answer)
    const replies = [deny(item.fifo, note)]
    if (item.run !== undefined) {
      broker.verdicts.set(item.run.id, { kind: 'denied', note })
      for (const other of broker.queue.filter(one => one.run?.id === item.run?.id)) replies.push(deny(other.fifo, note))
      broker.queue = broker.queue.filter(one => one.run?.id !== item.run?.id)
    }
    return replies
  }

  const replies = [approveShim(broker, item)]
  if (item.run !== undefined) {
    const run = item.run
    // One approved already keeps its password: this was a sudo it hadn't listed.
    if (broker.verdicts.get(run.id)?.kind !== 'approved') broker.verdicts.set(run.id, { kind: 'approved' })
    // Queued requests of the run that it listed now pass too.
    for (const other of broker.queue.filter(one => one.kind === 'approve' && one.run?.id === run.id && isListed(run, one.argv))) {
      replies.push(approveShim(broker, other))
      broker.queue = broker.queue.filter(one => one.id !== other.id)
    }
  }
  return replies
}

/** The question for this request can't be shown. Nobody refused anything, so its run isn't denied with it. */
export const onUnaskable = (broker: Broker, promptId: number, note: string, now: number): Reply[] => {
  const replies = broker.queue.filter(one => one.id === promptId).map(one => deny(one.fifo, note))
  broker.queue = broker.queue.filter(one => one.id !== promptId)
  promote(broker, now)
  return replies
}

export const onPassword = (
  broker: Broker,
  request: { pid: number; fifo: string; sudoPid: number; sudoArgs: string[]; isRealSudo: boolean; holdsFifo: boolean; now: number; timeoutMs: number; lock?: Lock },
): Reply[] => {
  const { pid, fifo, sudoPid, sudoArgs, isRealSudo, holdsFifo, now, timeoutMs, lock } = request
  // A real sudo asking again rejected what it was sent, whatever else is wrong with this request.
  const last = broker.sent.get(sudoPid)
  if (last !== undefined && isRealSudo) {
    last.isRejected = true
    forget(broker, last.password)
  }
  const plan = broker.plans.get(sudoPid)
  const expected = plan === undefined ? undefined : ['-A', '-k', ...plan.kept]
  const isPlanned = plan !== undefined && expected !== undefined && expected.length === sudoArgs.length && expected.every((word, index) => word === sudoArgs[index])
  if (!isRealSudo || !holdsFifo || !isPlanned) return [deny(fifo, NOT_VERIFIED)]

  const isRetry = last !== undefined
  // One retry at most: each wrong try is a faillock strike (D29).
  if ((last?.count ?? 0) >= 2) return [deny(fifo, TWICE_WRONG)]
  if (lock?.kind === 'locked') return [deny(fifo, lockedNote(lock.until, now))]

  if (isRetry && isLastTry(lock)) return [deny(fifo, LAST_TRY)]

  // A retry is never answered by itself.
  const verdict = plan.run === undefined ? undefined : broker.verdicts.get(plan.run.id)
  const runPassword = verdict?.kind === 'approved' && maySend(verdict, lock) ? verdict.password : undefined
  const password = isRetry ? undefined : (runPassword ?? heldPassword(broker, now, lock))
  if (password !== undefined) return [sendPassword(broker, { pid, fifo, sudoPid }, password)]
  broker.queue.push({ id: broker.nextId++, kind: 'password', pid, fifo, argv: plan.kept, drop: [], run: plan.run, sudoPid, lock, arrivedAt: now, expiresAt: now + timeoutMs, timeoutMs, isAsked: broker.queue.length === 0, isRetry })
  return []
}

export const onTick = (broker: Broker, now: number): Reply[] => {
  if (!isHeld(broker, now)) broker.remembered = undefined
  const replies: Reply[] = []
  // One still waiting its turn is late only once nothing is left of the time promote could give it.
  const isLate = (one: Queued) => (one.isAsked ? one.expiresAt : one.arrivedAt + 2 * one.timeoutMs) <= now
  for (const item of broker.queue.filter(isLate)) {
    if (item.kind === 'approve' && item.run !== undefined) broker.verdicts.set(item.run.id, { kind: 'denied', note: TIMED_OUT })
    replies.push(deny(item.fifo, item.kind === 'password' ? 'doorman: password prompt timed out' : TIMED_OUT))
  }
  broker.queue = broker.queue.filter(one => !isLate(one))
  promote(broker, now)
  return replies
}

/** The process `pid` has gone, and with it any request it made; `lock` is pam_faillock's state since. A Bash call can end while its sudo runs on, and an unmatched request has no run end. */
export const onGone = (broker: Broker, pid: number, lock?: Lock) => {
  // The one way a password counts as accepted: its sudo ended without asking again. With
  // `passwd_tries=1`, or a sudo killed before PAM answered, a wrong one ends so too, but where
  // that could lock the account, pam_faillock has recorded it.
  const sent = broker.sent.get(pid)
  if (sent !== undefined && !sent.isRejected && !hasFailure(lock)) {
    for (const verdict of broker.verdicts.values()) if (verdict.kind === 'approved' && verdict.password === sent.password) verdict.isAccepted = true
    // Saved only if still the remembered one (not since forgotten, rejected elsewhere or replaced).
    // One the keyring already had isn't written back: another session may have removed it since.
    const held = broker.remembered
    if (held?.password === sent.password) {
      held.isAccepted = true
      if (!held.isSaved) broker.keyring.push({ save: sent.password })
    }
  }
  broker.queue = broker.queue.filter(one => one.pid !== pid)
  broker.plans.delete(pid)
  broker.sent.delete(pid)
}

export const onRunEnd = (broker: Broker, runId: string, now: number): Reply[] => {
  const replies = broker.queue.filter(one => one.run?.id === runId).map(one => deny(one.fifo, RUN_ENDED))
  broker.queue = broker.queue.filter(one => one.run?.id !== runId)
  broker.verdicts.delete(runId)
  for (const [pid, plan] of broker.plans) if (plan.run?.id === runId) broker.plans.delete(pid)
  promote(broker, now)
  return replies
}

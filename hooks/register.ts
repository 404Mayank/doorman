import { atom, read, update } from 'claude-code'
import type { AgentInfo, ProcessRunInit, Register } from 'claude-code'

import { NOT_VERIFIED, createBroker, head, heldPassword, isListed, onAnswer, onApprove, onForget, onGone, onPassword, onRunEnd, onSaved, onStored, onTick, onUnaskable, onUndelivered } from './broker'
import type { Reply, Run } from './broker'
import { classify } from './classify'
import type { Found } from './classify'
import { hasFailure, isLastTry, lockState, parseFaillock, parseFaillockConf } from './faillock'
import type { FaillockConf, Lock } from './faillock'
import { decideAfter, decideBefore } from './gate'
import { clearArgv, lookupArgv, probeArgv, readLookup, storeArgv } from './keyring'
import { APPROVE, DENY, MAX_QUESTION, RETYPE, approveQuestion, askOptions, focusKey, forgetTyped, isInPane, isShownWhole, PANE, paneOptions, registerUi, unmatchedLines } from './pane'
import type { Subagent } from './pane'
import { isRealSudo, parentOf, splitCmdline, topShell } from './procs'
import { evalText, matchRuns } from './runs'
import { planShim } from './shim-plan'
import type { PromptView } from '../types'

const REQUEST = /^(approve|password) ([0-9]+) (r\.[0-9]+\.[0-9]+)$/

// The same state the pane draws (hooks/pane.tsx); the engine wants each written here.
const promptState = atom({ plugin: 'doorman', key: 'prompt' } as const, null)
const nowState = atom({ plugin: 'doorman', key: 'now' } as const, 0)
const placedState = atom({ plugin: 'doorman', key: 'isPlaced' } as const, false)
const lastIdState = atom({ plugin: 'doorman', key: 'lastId' } as const, 0)

// What the machinery needs from the engine, as closures session.start builds over its
// `$` (the engine wants `$` spelled at each call site, never passed around).
type Io = {
  run: (argv: readonly string[], init?: ProcessRunInit) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  read: (path: string) => Promise<string>
  fdTargets: (pid: number) => Promise<string[]>
  now: () => Promise<number>
  sleep: (ms: number) => Promise<void>
  agents: () => Promise<AgentInfo[]>
  setView: (view: PromptView | null, now: number) => Promise<void>
  open: (view: PromptView) => Promise<boolean>
  close: () => Promise<void>
  // Whether a question asked now can be withdrawn (docs/spec.md § Approval dialog).
  canWithdraw: () => Promise<boolean>
  // Undefined when it gave no answer. Aborting `signal` takes the dialog down.
  ask: (question: string, options: { options: string[]; header: string }, signal: AbortSignal | undefined) => Promise<string | undefined>
  log: (text: string) => void
  warn: (text: string) => void
}

// Running Bash and Monitor calls, for matching a sudo request to the command it came from. `topPid`: its
// top shell, once a request matched it. A background call's stays until that shell has gone.
type Call = Omit<Run, 'id'> & { topPid?: number; isBackground?: boolean }
const running = new Map<string, Call>()
// Both set from the plugin's options in register (userConfig in .claude-plugin/plugin.json).
let broker = createBroker()
let timeoutMs = 90_000
let io: Io | undefined
let context: { root: string; dir: string; claudePid: number } | undefined
let account: { user: string; conf: FaillockConf } | undefined
// Set when the rememberAcrossSessions option is on and the keyring answered at session start.
let isKeyring = false
// secret-tool calls run one after another, in the order the broker asked for them.
let keyringWork: Promise<void> = Promise.resolve()
// The saved password's lookup: once, and again only after doorman forgets one.
let savedLookup: Promise<void> | undefined
// The local clock's offset from UTC, for the time the approval question gives (`date +%z`).
let utcOffsetMs = 0
// A verified shim request from a matched sudo-only run proves a bare `sudo` reaches the shim.
let hasSeenShim = false
// The loops (undefined: the main one) already told, after a sudo ran, how doorman works.
const told = new Set<string | undefined>()
// The prompt the pane shows and since when it has been open, and the approve prompt last put to the user.
let shown: { id: number; at: number } | undefined
let askedPromptId: number | undefined
// What withdraws each approval dialog now up, by its request's id.
const asking = new Map<number, AbortController>()
// On Remote Control, a dialog open this long after Claude's turn has ended is asked again.
const REASK_MS = 1000
// A key meant for whatever had the keyboard before can't approve: an Approve sooner than this after its pane opened is
// ignored, and no dialog follows one that doorman closed any sooner.
const SETTLE_MS = 500
// When doorman last closed a dialog whose request had ended.
let closedAt = -Infinity
// The sudo last approved in the pane, which stays open for the password that sudo may ask for next:
// closed, only the person could open it again in a narrow terminal. A sudo that needs none says so
// only by ending, so not for longer than LINGER_MS.
let lingering: { pid: number; until: number } | undefined
const LINGER_MS = 3000
// The last one-word prompt held back, for the password prompt then up. It may be the password.
let heldBack: { text: string; at: number } | undefined

// Before a password goes out: removes the FIFO's path, so nothing new can open it by
// name, then looks for any process but the helper and its watchdog that already holds it.
// Claude's Bash runs as the user and could otherwise read it (docs/spec.md § Request protocol).
// Answers why the password can't go out.
const channelFault = async (fifo: string, helper: number): Promise<string | undefined> => {
  if (io === undefined || context === undefined) return 'doorman is not running'
  const unchecked = (why: string) => `doorman couldn't check who else could read it (${why})`
  const removed = await io.run(['rm', '-f', fifo]).catch(() => undefined)
  if (removed?.exitCode !== 0) return unchecked("its pipe couldn't be removed")
  const scan = await io.run([`${context.root}/bin/doorman-holders`, fifo], { timeoutMs: 5000 }).catch(() => undefined)
  const holders = (scan?.stdout ?? '').split('\n').filter(line => line !== '').map(Number)
  // The helper always holds its FIFO, so a scan that misses it didn't work (no GNU find, say).
  if (!holders.includes(helper)) return unchecked("the search didn't work")
  for (const pid of holders) {
    if (pid === helper || (await parentOf(pid, io.read)) === helper) continue
    return `another process could have read it (pid ${pid}: ${(await cmdlineOf(pid))?.join(' ').replace(/\s+/g, ' ').slice(0, 80) ?? 'gone'})`
  }
  return undefined
}

// That other reader can take the deny too (seen live), leaving the helper waiting on its
// watchdog with the Bash call held open. So stop the asker now: the real sudo, killed while
// it waits on askpass (no faillock strike), then the helper, once /proc still shows each.
const stopAsker = async (helper: number) => {
  if (io === undefined || context === undefined) return
  const sudoPid = await parentOf(helper, io.read)
  if (sudoPid !== undefined && (await isRealSudo(sudoPid, io.read))) await io.run(['kill', '-KILL', String(sudoPid)]).catch(() => undefined)
  if ((await cmdlineOf(helper))?.includes(`${context.root}/bin/doorman-askpass`)) await io.run(['kill', '-KILL', String(helper)]).catch(() => undefined)
}

// A locked keyring can hold a call open with its own unlock dialog, so each is bounded.
const secretTool = async (argv: readonly string[], stdin?: string) =>
  io?.run(argv, { ...(stdin === undefined ? {} : { stdin }), timeoutMs: Math.min(30_000, timeoutMs / 2) }).catch(() => undefined)

const queueKeyring = (work: () => Promise<void>) => {
  keyringWork = keyringWork.then(work).catch(error => io?.log(`a keyring step failed: ${String(error)}`))
  return keyringWork
}

const loadSaved = () =>
  (savedLookup ??= queueKeyring(async () => {
    if (account === undefined || io === undefined) return
    const saved = readLookup(await secretTool(lookupArgv(account.user)))
    if (saved.kind === 'found') onSaved(broker, saved.password, await io.now())
    else if (saved.kind === 'unavailable') io.warn("the saved password couldn't be read from the keyring.")
  }))

const save = async (password: string) => {
  if (account === undefined || io === undefined) return
  const { user } = account
  const saved = readLookup(await secretTool(lookupArgv(user)))
  if (saved.kind === 'unavailable') return
  if (saved.kind === 'found' && saved.password === password) return onStored(broker, password)
  if ((await secretTool(storeArgv(user), password))?.exitCode !== 0) return io.warn("the password couldn't be saved in the keyring.")
  onStored(broker, password)
  if (saved.kind === 'missing') io.warn(`your sudo password is now saved in the keyring, where Claude can read it while the keyring is unlocked. Remove it with "Approve, type password again", or: ${clearArgv(user).join(' ')}`)
}

// Removes the saved entry only while it holds `password`: another session may have saved a newer one.
const removeSaved = async (password: string) => {
  if (account === undefined || io === undefined) return
  const { user } = account
  const saved = readLookup(await secretTool(lookupArgv(user)))
  const failed = `the saved password couldn't be removed from the keyring. Run: ${clearArgv(user).join(' ')}`
  if (saved.kind === 'unavailable') return io.warn(failed)
  if (saved.kind === 'found' && saved.password === password && (await secretTool(clearArgv(user)))?.exitCode !== 0) io.warn(failed)
}

const syncKeyring = () => {
  for (const change of broker.keyring.splice(0)) {
    if (!isKeyring) continue
    if ('save' in change) void queueKeyring(() => save(change.save))
    else {
      // The entry may now be another session's newer password: look again when one is needed.
      savedLookup = undefined
      void queueKeyring(() => removeSaved(change.forget))
    }
  }
}

// The FIFOs a password is on its way to. Until that has ended, nothing tells whether its sudo got it.
const sending = new Set<string>()

const send = async (replies: readonly Reply[]) => {
  if (io === undefined || context === undefined) return
  const { run, warn } = io
  const writer = `${context.root}/bin/doorman-reply`
  const reply = (fifo: string, text: string, pid?: number) =>
    run([writer, fifo, ...(pid === undefined ? [] : [String(pid)])], { stdin: `${text}\n`, timeoutMs: 2000 }).catch(() => undefined)
  for (const one of replies) {
    if (one.pid === undefined) {
      await reply(one.fifo, one.text)
      continue
    }
    sending.add(one.fifo)
    const fault = await channelFault(one.fifo, one.pid)
    if (fault === undefined && (await reply(one.fifo, one.text, one.pid))?.exitCode !== 0) onUndelivered(broker, one.fifo)
    sending.delete(one.fifo)
    if (fault === undefined) continue
    // Before the deny: it makes the helper kill sudo, which must not read as acceptance.
    const note = `doorman: the password was not sent, because ${fault}. sudo was stopped. Don't retry: tell the user.`
    onUndelivered(broker, one.fifo, note)
    warn(`the password was not sent, because ${fault}.`)
    await reply(one.fifo, `deny\n${note}`, one.pid)
    await stopAsker(one.pid)
  }
}

// pam_faillock's state now, or undefined where it can't be read (no faillock binary).
const lockNow = async (now: number): Promise<Lock | undefined> => {
  if (io === undefined || account === undefined) return undefined
  const { user, conf } = account
  // Debian leaves /usr/sbin, where faillock is, out of a user's PATH.
  const argv = ['sh', '-c', 'PATH=$PATH:/usr/sbin exec faillock "$@"', 'faillock', ...(conf.dir === undefined ? [] : ['--dir', conf.dir]), '--user', user]
  const result = await io.run(argv, { env: { TZ: 'UTC0' }, timeoutMs: 2000 }).catch(() => undefined)
  return result?.exitCode === 0 ? lockState(parseFaillock(result.stdout), conf, now) : undefined
}

// The words after `sudo` of each one listed.
const sudosOf = (found: readonly Found[]) => found.filter(one => one.kind === 'sudo').map(one => one.words.slice(1))

// Never shown in part, so not asked at all.
const refuseTooLong = async (promptId: number, length: number, now: number) => {
  const note = `doorman: this sudo command is too long to show the user for approval (the question would take ${length} characters, and ${MAX_QUESTION} fit), so it was not run. Split it into shorter commands, or write long content to a file first and use that file in a short sudo command. Tell the user what is in the file.`
  await send(onUnaskable(broker, promptId, note, now))
  await syncUi()
}

const syncUi = async () => {
  if (io === undefined) return
  syncKeyring()
  const now = await io.now()
  // From here to setView nothing is awaited: runs overlap, and one deciding on what it read before
  // the queue changed could close the pane of a request that came since.
  const prompt = head(broker)
  // Only the head is ever asked about, so a dialog for any other request has outlived it.
  for (const [id, up] of asking) {
    if (id === prompt?.id) continue
    up.abort()
    closedAt = now
  }
  const lock = prompt?.lock
  const view: PromptView | null =
    prompt === undefined
      ? null
      : {
          id: prompt.id,
          kind: prompt.kind,
          argv: prompt.argv,
          command: (prompt.run ?? prompt.candidates?.[0])?.command,
          sudos: sudosOf(prompt.run?.found ?? []),
          expiresAt: prompt.expiresAt,
          isRetry: prompt.isRetry,
          waiting: broker.queue.length - 1,
          isPasswordHeld: heldPassword(broker, now, lock) !== undefined,
          allowsSubagents: broker.allowSubagents,
          sudoPid: prompt.sudoPid,
          // $.state holds JSON, which has no Infinity.
          lockedUntil: lock?.kind !== 'locked' ? undefined : lock.until === Infinity ? 'reset' : lock.until,
          triesLeft: lock?.kind === 'open' && (isLastTry(lock) || hasFailure(lock)) ? lock.left : undefined,
        }
  const inPane = view !== null && isInPane(view) ? view : undefined
  const isNew = view?.kind === 'approve' && view.id !== askedPromptId
  if (isNew) {
    askedPromptId = view.id
    const length = inPane === undefined ? 0 : unmatchedLines(inPane, now).join('\n').length
    if (length > MAX_QUESTION) return refuseTooLong(view.id, length, now)
  }
  const plan = lingering === undefined ? undefined : broker.plans.get(lingering.pid)
  const isLingering = view === null && lingering !== undefined && now < lingering.until && plan !== undefined && !plan.hasAsked
  if (!isLingering) lingering = undefined
  const isChanged = inPane?.id !== shown?.id && !isLingering
  if (isChanged) {
    forgetTyped(inPane?.id)
    heldBack = undefined
    // Infinity until the pane is open, which can take a while on a slow machine.
    shown = inPane === undefined ? undefined : { id: inPane.id, at: Infinity }
  }
  await io.setView(view, now)
  // Unless a later run has decided otherwise meanwhile.
  if (isChanged && shown?.id === inPane?.id) {
    await (inPane === undefined ? io.close() : io.open(inPane))
    if (inPane !== undefined && shown?.id === inPane.id) shown.at = await io.now()
  }
  if (isNew && inPane === undefined) void askApproval(view, prompt?.run === undefined ? (prompt?.candidates ?? []) : [prompt.run], now)
}

// Who to name in the question for each call: a subagent or teammate, or undefined for the main loop.
// The engine drops an agent from its list some time after it ends.
const subagentsOf = async (runs: readonly Run[]): Promise<(Subagent | undefined)[]> => {
  const agents = io === undefined || runs.every(run => run.agentId === undefined) ? [] : await io.agents().catch(() => [])
  return runs.map(run => {
    if (run.agentId === undefined) return undefined
    const agent = agents.find(one => one.id === run.agentId)
    return { isTeammate: agent?.teammateId !== undefined, type: agent?.type, task: agent?.description, reason: run.description }
  })
}

// Asks until there is an answer or the request has ended: a question withdrawn as Claude's turn ended is asked again.
const askUntilAnswered = async (promptId: number, question: string, options: ReturnType<typeof askOptions>) => {
  if (io === undefined) return { isWithdrawn: true }
  const canWithdraw = await io.canWithdraw().catch(() => false)
  const settling = closedAt + SETTLE_MS - (await io.now())
  if (settling > 0) await io.sleep(settling)
  // Nothing is awaited between this check and the question: syncUi closes only a dialog that is already up.
  while (head(broker)?.id === promptId) {
    const up = new AbortController()
    if (canWithdraw) asking.set(promptId, up)
    const answer = await io.ask(question, options, canWithdraw ? up.signal : undefined).catch(() => undefined)
    asking.delete(promptId)
    if (answer !== undefined || !up.signal.aborted) return { answer }
  }
  return { isWithdrawn: true }
}

// Approval is Claude Code's own question dialog: it takes the keyboard by itself and
// reaches Remote Control (docs/gotchas.md § Mod API). One that can't be withdrawn can outlast its
// request, and an answer then does nothing. Other's text is the deny note; a dismissal denies.
// A dismissal and a dialog that couldn't be shown both give no answer, told apart only by their message.
const askApproval = async (view: PromptView, runs: readonly Run[], now: number) => {
  if (io === undefined) return
  const question = approveQuestion(view, now, utcOffsetMs, await subagentsOf(runs))
  if (question.length > MAX_QUESTION) return refuseTooLong(view.id, question.length, await io.now())
  const { answer, isWithdrawn } = await askUntilAnswered(view.id, question, askOptions(view))
  if (isWithdrawn) return
  const isApproved = answer === APPROVE || answer === RETYPE
  const replies = onAnswer(broker, view.id, isApproved ? { approve: true } : answer === undefined ? { dismissed: true } : { deny: answer === DENY ? '' : answer }, await io.now())
  // Never echo the answer: Other's text could be a mistyped password, and notices are kept in the transcript.
  if (replies.length === 0) io.warn('that sudo request had already ended, so your answer did nothing.')
  else if (answer === RETYPE) onForget(broker)
  await send(replies)
  await syncUi()
}

const cmdlineOf = async (pid: number) => {
  try {
    return io === undefined ? undefined : splitCmdline(await io.read(`/proc/${pid}/cmdline`))
  } catch {
    return undefined
  }
}

// Drops what's held for each sudo, and each request, whose process has gone (onGone). Call syncUi after it.
const dropGone = async () => {
  if (io === undefined) return
  for (const pid of new Set([...broker.plans.keys(), ...broker.sent.keys(), ...broker.queue.map(one => one.pid)])) {
    // Left to a later tick: gone before its password arrived, it accepted nothing.
    if (sending.has(broker.sent.get(pid)?.fifo ?? '')) continue
    if ((await parentOf(pid, io.read)) !== undefined) continue
    const now = await io.now()
    onGone(broker, pid, now, broker.sent.has(pid) ? await lockNow(now) : undefined)
  }
}

const endCall = async (id: string, now: number) => {
  running.delete(id)
  // dropGone may have emptied the queue of an approved run, and the tick then has nothing to run for.
  const isApproved = broker.verdicts.get(id)?.kind === 'approved'
  const replies = onRunEnd(broker, id, now)
  if (replies.length === 0 && !isApproved) return
  await send(replies)
  await syncUi()
}

const askedInBackground = () => [...running].filter(([, call]) => call.isBackground && call.topPid !== undefined)

// Ends the background calls whose top shell has gone. Only one that asked for sudo has anything to drop.
const endBackground = async () => {
  for (const [id, { topPid = 0 }] of askedInBackground()) {
    if (io !== undefined && (await parentOf(topPid, io.read)) !== context?.claudePid) await endCall(id, await io.now())
  }
}

// Before `command` runs again: ends its background calls when no child of Claude Code runs it any
// more, or the new call's sudo could be from either.
const endBackgroundOf = async (command: string) => {
  const ids = [...running].filter(([, call]) => call.isBackground && call.command === command).map(([id]) => id)
  if (ids.length === 0 || io === undefined || context === undefined) return
  const listed = await io.run(['sh', '-c', 'grep -lsx "PPid:[[:space:]]*$1" /proc/[0-9]*/status', 'children', String(context.claudePid)], { timeoutMs: 2000 }).catch(() => undefined)
  if (listed === undefined) return
  for (const [, pid] of listed.stdout.matchAll(/^\/proc\/(\d+)\//gm)) if (evalText((await cmdlineOf(Number(pid))) ?? []) === command) return
  for (const id of ids) await endCall(id, await io.now())
}

const handleRequest = async (line: string) => {
  const match = REQUEST.exec(line)
  if (match === null || io === undefined || context === undefined) return
  const [, type, pidText = '', name = ''] = match
  const { root, dir, claudePid } = context
  const pid = Number(pidText)
  const fifo = `${dir}/${name}`
  const read = io.read
  const now = await io.now()
  const cmdline = await cmdlineOf(pid)
  // The requester holds its own reply FIFO while it waits.
  const isHolding = (await io.fdTargets(pid)).includes(fifo)
  const refuse = (note: string) => send([{ fifo, text: `deny\n${note}` }])

  if (type === 'approve') {
    const at = cmdline?.indexOf(`${root}/bin/sudo`) ?? -1
    if (cmdline === undefined || at < 0 || !isHolding) return refuse(NOT_VERIFIED)
    // So the question can say a password is remembered. Not for what never authenticates.
    if (isKeyring && broker.remembered === undefined && planShim(cmdline.slice(at + 1)).kind === 'approve') {
      await loadSaved()
      // An unlock dialog can outlast the shim: don't ask for a request that has gone.
      if (!(await io.fdTargets(pid)).includes(fifo)) return
    }
    const top = await topShell(pid, claudePid, read)
    const topCmdline = top === undefined ? undefined : await cmdlineOf(top)
    const calls: Run[] = [...running].map(([id, call]) => ({ id, ...call }))
    const matched = topCmdline === undefined ? [] : matchRuns(topCmdline, calls)
    // Of identical calls, one known by its shell is told apart from the others.
    const known = matched.filter(one => running.get(one.id)?.topPid === top)
    const candidates = known.length > 0 ? known : matched.filter(one => running.get(one.id)?.topPid === undefined)
    const run = candidates.length === 1 ? candidates[0] : undefined
    const args = cmdline.slice(at + 1)
    if (run !== undefined) {
      const call = running.get(run.id)
      if (call !== undefined) call.topPid = top
      // Not `env sudo`, say: it skips an alias or function that a bare `sudo` would run.
      if (classify(run.command).isSudoOnly && isListed(run, args)) hasSeenShim = true
    }
    await send(onApprove(broker, { pid, fifo, args, run, candidates, now, timeoutMs, lock: await lockNow(now) }))
  } else {
    const sudoPid = cmdline?.includes(`${root}/bin/doorman-askpass`) ? await parentOf(pid, read) : undefined
    if (sudoPid === undefined) return refuse(NOT_VERIFIED)
    const sudoArgs = (await cmdlineOf(sudoPid))?.slice(1) ?? []
    const isReal = await isRealSudo(sudoPid, read)
    // An earlier sudo of the run may just have ended, having accepted the password.
    await dropGone()
    await send(onPassword(broker, { pid, fifo, sudoPid, sudoArgs, isRealSudo: isReal, holdsFifo: isHolding, now, timeoutMs, lock: await lockNow(now) }))
  }
  await syncUi()
}

const answer = async (promptId: number, reply: { approve: true; password?: string } | { deny: string }) => {
  if (io === undefined) return
  const now = await io.now()
  const lock = await lockNow(now)
  // Set with the answer, no sooner: a syncUi that still finds the request in the queue clears it.
  const asked = broker.queue.find(one => one.id === promptId)
  if (asked?.kind === 'approve' && 'approve' in reply) lingering = { pid: asked.pid, until: now + LINGER_MS }
  await send(onAnswer(broker, promptId, reply, now, lock))
  await syncUi()
}

// The tools whose `command` runs in a shell under Claude Code.
const SHELL_TOOLS = ['Bash', 'Monitor'] as const

const CAN_USE_SUDO =
  "You can use sudo, but only when the task really needs root. Run it as plain sudo from the Bash tool: doorman asks the user to approve each command and gets any password from them itself. If the task can be done without root, do it without."
const HOW_IT_WORKS = 'The user approved this sudo through doorman. Nothing is cached: each new sudo command asks them again, and sudo -n or sudo -v proves nothing. Use plain sudo.'
const AUTO_APPROVED =
  "doorman ran this sudo without asking the user, because they turned that on. So nobody has checked your sudo commands: run only what the task needs, and ask the user before anything that is hard to undo. Use plain sudo."
const SKIPPED_DOORMAN = "That sudo didn't go through doorman. Run it as plain sudo from the Bash tool. Don't use sudo -S, and don't ask the user for their password."

// What Claude reads after a foreground call's result, `text`, and the user doesn't see.
const notesAfter = (runId: string, agentId: string | undefined, text: string): string[] => {
  const notes: string[] = []
  const refused = broker.refused.get(runId)
  // Hidden by a `2>/dev/null`, say.
  if (refused !== undefined && !text.includes(refused)) notes.push(refused)
  if (refused === undefined && broker.ran.has(runId) && !told.has(agentId)) {
    told.add(agentId)
    notes.push(broker.autoApproves ? AUTO_APPROVED : HOW_IT_WORKS)
  }
  if (context !== undefined && /^sudo: .*a terminal is required to /im.test(text)) notes.push(SKIPPED_DOORMAN)
  return notes
}

export const register: Register = (on, options) => {
  timeoutMs = Number(options.timeoutSeconds) * 1000
  broker = createBroker({ rememberMs: Number(options.rememberMinutes) * 60_000, allowSubagents: options.allowSubagents === true, autoApproves: options.dangerouslyAutoApprove === true })
  isKeyring = false
  savedLookup = undefined

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    broker.isInteractive = e.isInteractive
    // One process, then the environment, before anything slower: until then a sudo the person types goes
    // straight to the real one. The path is resolved, as the scripts resolve themselves: a request must
    // come from this very one. With no runtime directory of the user's own (a container, some ssh logins,
    // WSL), a private one in /tmp. After a reload, the one from before: sudos wait there, and commands
    // already running go on asking there. Only this Claude Code's own, whose pid ends it: a session
    // started from another's Bash inherits that one's DOORMAN_DIR.
    const setup = `readlink -f "$1"; echo $PPID; case $2 in */doorman/$PPID) [ -O "$2" ] && echo "\${2%/doorman/*}" && exit;; esac; [ -w "$XDG_RUNTIME_DIR" ] && echo "$XDG_RUNTIME_DIR" || mktemp -d /tmp/doorman-XXXXXXXX`
    const before = (await $.env.get('DOORMAN_DIR')) ?? ''
    const [root = '', pidText = '', runtime = ''] = (await $.process.run(['sh', '-c', setup, 'sh', $.plugin.root, before])).stdout.split('\n')
    const claudePid = Number(pidText)
    if (runtime === '' || !Number.isInteger(claudePid)) {
      $.ui.log("doorman can't start: it found no private directory for its requests; sudo works as it would without it.")
      return started
    }
    const dir = `${runtime}/doorman/${claudePid}`
    context = { root, dir, claudePid }
    await $.env.set('DOORMAN_DIR', dir)
    // A request asked late may run to twice the timeout from its arrival (promote in hooks/broker.ts).
    await $.env.set('DOORMAN_WAIT', String((2 * timeoutMs) / 1000 + 15))
    // Last: without DOORMAN_DIR the shim passes sudo through.
    const path = (await $.env.get('PATH')) ?? ''
    if (!path.split(':').includes(`${root}/bin`)) await $.env.set('PATH', `${root}/bin:${path}`)
    if (broker.autoApproves) $.ui.log('YOLO is on: every sudo runs as root without asking you. Turn it off under /plugin, doorman, Configure options.')
    const user = (await $.process.run(['id', '-un'])).stdout.trim()
    const zone = /^([+-])(\d\d)(\d\d)$/.exec((await $.process.run(['date', '+%z'])).stdout.trim())
    if (zone !== null) utcOffsetMs = (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60_000
    const conf = parseFaillockConf(await $.fs.read('/etc/security/faillock.conf').then(String, () => ''))
    account = user === '' ? undefined : { user, conf }
    // Remembering needs ptrace_scope >= 1, so Claude's Bash can't read the mod's memory (D15).
    const ptraceScope = await $.fs.read('/proc/sys/kernel/yama/ptrace_scope').then(String, () => '0')
    if (ptraceScope.trim() === '0') broker.rememberMs = 0
    if (options.rememberAcrossSessions === true && user !== '') {
      const probe = await $.process.run(probeArgv(user), { timeoutMs: 5000 }).catch(() => undefined)
      isKeyring = readLookup(probe).kind !== 'unavailable'
      // The keyring already exposes the password, so it's held for the session, whatever ptrace_scope says.
      if (isKeyring) broker.rememberMs = Infinity
      else $.ui.log("rememberAcrossSessions is on, but secret-tool or its keyring service isn't available, so no password is saved.")
    }
    if (broker.rememberMs === 0 && Number(options.rememberMinutes) > 0) {
      $.ui.log("the password isn't remembered between commands: kernel.yama.ptrace_scope is 0 or missing, so Claude's commands could read it from memory.")
    }
    io = {
      run: (argv, init) => $.process.run(argv, init),
      read: async path => String(await $.fs.read(path)),
      fdTargets: async pid => {
        const targets: string[] = []
        const entries = await $.fs.list(`/proc/${pid}/fd`).catch(() => [])
        for (const entry of entries) {
          const stat = await $.fs.stat(`/proc/${pid}/fd/${entry.name}`, { resolve: true }).catch(() => undefined)
          if (stat?.realPath !== undefined) targets.push(stat.realPath)
        }
        return targets
      },
      now: () => $.clock.now(),
      sleep: ms => $.clock.sleep(ms),
      agents: () => $.agent.list(),
      setView: async (view, now) => {
        await update($, nowState, () => now)
        // Before its question is asked, so no number on screen is used again after a reload. With no
        // prompt too: one step fewer would let that view overtake an older one still being written.
        await update($, lastIdState, last => Math.max(last, view?.id ?? 0))
        await update($, promptState, () => view)
      },
      open: async view => {
        const opened = await $.ui.open(paneOptions(view))
        await update($, placedState, () => opened.isPlaced)
        // autoFocus acts only when the pane takes the keyboard; a pane already holding
        // it keeps its ring where it was (Deny, say), so put it where this prompt starts.
        void $.ui.focus({ requestId: PANE, key: focusKey(view) }).catch(() => undefined)
        return opened.isPlaced
      },
      // Unlike $.ui.ask, $.agent.call needs the tool in the main loop's list.
      canWithdraw: async () => (await $.tool.list()).some(tool => tool.name === 'AskUserQuestion'),
      ask: async (question, options, signal) => {
        if (signal === undefined) return $.ui.ask(question, options)
        const input = { questions: [{ question, header: options.header, multiSelect: false, options: options.options.map(label => ({ label, description: '' })) }] }
        const { result } = await $.agent.call({ tool: 'AskUserQuestion', input }, { signal })
        return (result as { answers?: Record<string, string> } | undefined)?.answers?.[question]
      },
      close: async () => {
        await $.ui.close({ id: PANE })
        await update($, placedState, () => false)
      },
      log: text => $.ui.log(text, { to: 'debug' }),
      warn: text => $.ui.log(text),
    }

    // $.state outlives a module reload but the broker doesn't: drop a prompt left from before, and
    // number on from it, in case its dialog is still up somewhere (docs/spec.md § Approval dialog).
    broker.nextId = Math.max(broker.nextId, (await read($, lastIdState)) + 1)
    await update($, promptState, () => null)
    await $.ui.close({ id: PANE })

    // The listener lives as long as the module (docs/gotchas.md § Live spike).
    void (async () => {
      let buffer = ''
      for await (const chunk of $.process.spawn({ argv: [`${root}/bin/doorman-listen`, dir] })) {
        if (chunk.stream !== 'stdout') continue
        buffer += chunk.text
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          void handleRequest(line).catch(error => io?.log(`a request failed: ${String(error)}`))
        }
      }
      $.ui.log('the request listener stopped; sudo is refused until the session restarts.')
    })()

    $.clock.every(1000, () => {
      // A password held for the session alone needs no tick.
      const isExpiring = broker.remembered !== undefined && broker.remembered.until !== Infinity
      if (broker.queue.length === 0 && !isExpiring && broker.plans.size === 0 && broker.sent.size === 0 && askedInBackground().length === 0 && lingering === undefined) return
      void (async () => {
        await dropGone()
        await endBackground()
        await send(onTick(broker, await $.clock.now()))
        await syncUi()
      })()
    })
    return started
  })

  // Told only where a sudo can be approved, and never where nobody would check it.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (context === undefined || !broker.isInteractive || broker.autoApproves) return composed
    if (e.traits.includes('teammate') && !broker.allowSubagents) return composed
    return { sections: [...composed.sections, { id: 'doorman:sudo', text: CAN_USE_SUDO, scope: 'session' }] }
  })

  // A password typed while doorman's prompt lacked the keyboard lands in Claude's input box.
  // While a password is wanted, a one-word prompt from the composer is held back once;
  // sending the same one again within 30 s sends it.
  on('prompt.submit', async ($, e, next) => {
    const now = await $.clock.now()
    const text = e.text.trim()
    const isSentAgain = heldBack?.text === text && now - heldBack.at < 30_000
    if (e.origin.kind !== 'composer' || head(broker)?.kind !== 'password' || !/^\S+$/.test(text) || isSentAgain) return next(e)
    heldBack = { text, at: now }
    return { drop: "doorman is waiting for your sudo password, and this one-word message may be it, so it wasn't sent. Type the password in doorman's prompt; to send this to Claude, send it again." }
  })

  on('tool.check', { tool: SHELL_TOOLS }, async ($, e, next) => {
    const command = (e.input as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const classification = classify(command)
    const situation = {
      classification,
      agentId: e.agentId,
      approver: e.approver,
      allowsSubagents: broker.allowSubagents,
      isInteractive: broker.isInteractive,
      ceiling: e.ceiling,
      // With nobody asked, Claude Code's own review is the only one left.
      isArmed: hasSeenShim && !broker.autoApproves,
      isShownWhole: isShownWhole(command, sudosOf(classification.found)),
    }
    const early = decideBefore(situation)
    if (early !== undefined) return early
    const verdict = await next(e)
    return e.tool === 'Bash' ? decideAfter(situation, verdict) : verdict
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: SHELL_TOOLS }, async ($, e, next) => {
    // A Monitor can watch a WebSocket instead.
    if (e.command === undefined) return next(e)
    await endBackgroundOf(e.command)
    const call: Call = { command: e.command, description: e.description, agentId: e.agentId, found: classify(e.command).found }
    running.set(e.tool_use_id, call)
    try {
      const answered = await next(e)
      // Started in the background or moved there: the call has answered, but its shell runs on.
      const result = answered.isError ? undefined : (answered.result as { backgroundTaskId?: string; taskId?: string } | undefined)
      call.isBackground = (e.tool === 'Monitor' ? result?.taskId : result?.backgroundTaskId) !== undefined
      if (call.isBackground || answered.deny !== undefined) return answered
      // An approved sudo of this call has gone by now, which tells whether it ran.
      if (broker.verdicts.get(e.tool_use_id)?.kind === 'approved') await dropGone()
      const notes = notesAfter(e.tool_use_id, e.agentId, answered.text ?? '')
      return notes.length === 0 ? answered : { ...answered, context: [...(answered.context ?? []), ...notes] }
    } finally {
      if (!call.isBackground) await endCall(e.tool_use_id, await $.clock.now())
    }
  })

  // The Android app drops a question that is open as Claude's turn ends (docs/gotchas.md § Mod API), but
  // keeps one asked after it. The wait lets the app finish with the turn first.
  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    // Set while Remote Control is on. Elsewhere asking again would only lose what is typed under Other.
    if (e.agentId === undefined && (await $.env.get('CLAUDE_CODE_BRIDGE_SESSION_ID')) !== undefined) $.clock.after(REASK_MS, () => asking.forEach(up => up.abort()))
    return completed
  })

  registerUi(on, {
    approve: async (promptId, password) => {
      if (io === undefined || shown?.id !== promptId) return
      if (head(broker)?.kind === 'approve') {
        const now = await io.now()
        if (now - shown.at < SETTLE_MS) return
      }
      await answer(promptId, { approve: true, password })
    },
    deny: promptId => answer(promptId, { deny: '' }),
    forget: async () => {
      onForget(broker)
      await syncUi()
    },
  })
}

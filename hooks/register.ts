import { atom, update } from 'claude-code'
import type { AgentInfo, ProcessRunInit, Register } from 'claude-code'

import { createBroker, head, heldPassword, isListed, onAnswer, onApprove, onForget, onGone, onPassword, onRunEnd, onSaved, onStored, onTick, onUnaskable, onUndelivered } from './broker'
import type { Reply, Run } from './broker'
import { classify } from './classify'
import type { Found } from './classify'
import { hasFailure, isLastTry, lockState, parseFaillock, parseFaillockConf } from './faillock'
import type { FaillockConf, Lock } from './faillock'
import { decideAfter, decideBefore } from './gate'
import { clearArgv, lookupArgv, probeArgv, readLookup, storeArgv } from './keyring'
import { APPROVE, DENY, MAX_QUESTION, RETYPE, approveQuestion, askOptions, forgetTyped, PANE, PANE_OPTIONS, registerUi } from './pane'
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

// What the machinery needs from the engine, as closures session.start builds over its
// `$` (the engine wants `$` spelled at each call site, never passed around).
type Io = {
  run: (argv: readonly string[], init?: ProcessRunInit) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  read: (path: string) => Promise<string>
  fdTargets: (pid: number) => Promise<string[]>
  now: () => Promise<number>
  agents: () => Promise<AgentInfo[]>
  setView: (view: PromptView | null, now: number) => Promise<void>
  open: () => Promise<boolean>
  close: () => Promise<void>
  ask: (question: string, options: { options: string[]; header: string }) => Promise<string>
  log: (text: string) => void
  warn: (text: string) => void
}

// Running Bash calls, for matching a sudo request to the command it came from. `topPid`: its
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
// Whether Claude Code's prompt is in shell mode, where Enter runs a `!` command.
let isShellMode = false
// The password prompt the pane shows, and the approve prompt last put to the dialog.
let shownPromptId: number | undefined
let askedPromptId: number | undefined
// The last one-word prompt held back, for the password prompt then up. It may be the password.
let heldBack: { text: string; at: number } | undefined

// Before a password goes out: removes the FIFO's path, so nothing new can open it by
// name, then names any process but the helper and its watchdog that already holds it.
// Claude's Bash runs as the user and could otherwise read it (docs/spec.md § Request protocol).
const otherHolder = async (fifo: string, helper: number): Promise<string | undefined> => {
  if (io === undefined || context === undefined) return 'doorman is not running'
  const removed = await io.run(['rm', '-f', fifo]).catch(() => undefined)
  if (removed?.exitCode !== 0) return "its path couldn't be removed"
  const scan = await io.run([`${context.root}/bin/doorman-holders`, fifo], { timeoutMs: 5000 }).catch(() => undefined)
  const holders = (scan?.stdout ?? '').split('\n').filter(line => line !== '').map(Number)
  // The helper always holds its FIFO, so a scan that misses it didn't work (no GNU find, say).
  if (!holders.includes(helper)) return 'the check for other readers failed'
  for (const pid of holders) {
    if (pid === helper || (await parentOf(pid, io.read)) === helper) continue
    return `pid ${pid} (${(await cmdlineOf(pid))?.join(' ').slice(0, 80) ?? 'gone'})`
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
    const other = await otherHolder(one.fifo, one.pid)
    if (other === undefined) {
      if ((await reply(one.fifo, one.text, one.pid))?.exitCode !== 0) onUndelivered(broker, one.fifo)
      continue
    }
    // Before the deny: it makes the helper kill sudo, which must not read as acceptance.
    onUndelivered(broker, one.fifo)
    warn(`another process could read the password, so it wasn't sent: ${other}.`)
    await reply(one.fifo, `deny\ndoorman: another process held the password channel open (${other}), so the password was not sent.`, one.pid)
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

const syncUi = async () => {
  if (io === undefined) return
  syncKeyring()
  const prompt = head(broker)
  const now = await io.now()
  const lock = prompt?.lock
  const view: PromptView | null =
    prompt === undefined
      ? null
      : {
          id: prompt.id,
          kind: prompt.kind,
          argv: prompt.argv,
          command: (prompt.run ?? prompt.candidates?.[0])?.command,
          isTyped: prompt.run?.isTyped,
          sudos: (prompt.run?.found ?? []).filter(one => one.kind === 'sudo').map(one => one.words.slice(1)),
          expiresAt: prompt.expiresAt,
          isRetry: prompt.isRetry,
          waiting: broker.queue.length - 1,
          isPasswordHeld: heldPassword(broker, now, lock) !== undefined,
          sudoPid: prompt.sudoPid,
          // $.state holds JSON, which has no Infinity.
          lockedUntil: lock?.kind !== 'locked' ? undefined : lock.until === Infinity ? 'reset' : lock.until,
          triesLeft: lock?.kind === 'open' && (isLastTry(lock) || hasFailure(lock)) ? lock.left : undefined,
        }
  await io.setView(view, now)
  const passwordId = prompt?.kind === 'password' ? prompt.id : undefined
  if (passwordId !== shownPromptId) {
    forgetTyped(passwordId)
    heldBack = undefined
  }
  if (passwordId === undefined) {
    if (shownPromptId !== undefined) await io.close()
    shownPromptId = undefined
  } else if (passwordId !== shownPromptId) {
    shownPromptId = passwordId
    await io.open()
  }
  if (view?.kind === 'approve' && view.id !== askedPromptId) {
    askedPromptId = view.id
    void askApproval(view, prompt?.run === undefined ? (prompt?.candidates ?? []) : [prompt.run], now)
  }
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

// Approval is Claude Code's own question dialog: it takes the keyboard by itself and
// reaches Remote Control (docs/gotchas.md § Mod API). The mod can't close it, so an
// answer after the request ended does nothing. Other's text is the deny note; a dismissal denies.
// It rejects for a dismissal and for a dialog that couldn't be shown, told apart only by its message.
const askApproval = async (view: PromptView, runs: readonly Run[], now: number) => {
  if (io === undefined) return
  const question = approveQuestion(view, now, utcOffsetMs, await subagentsOf(runs), broker.allowSubagents)
  if (question.length > MAX_QUESTION) {
    const note = `doorman: this sudo command is too long to show the user for approval (the question would take ${question.length} characters, and ${MAX_QUESTION} fit), so it was not run. Write long content to a file first, then use that file in a short sudo command.`
    await send(onUnaskable(broker, view.id, note, await io.now()))
    return syncUi()
  }
  const answer = await io.ask(question, askOptions(view)).catch(() => undefined)
  if (answer === RETYPE) onForget(broker)
  const isApproved = answer === APPROVE || answer === RETYPE
  const replies = onAnswer(broker, view.id, isApproved ? { approve: true } : answer === undefined ? { dismissed: true } : { deny: answer === DENY ? '' : answer }, await io.now())
  // Never echo the answer: Other's text could be a mistyped password, and notices are kept in the transcript.
  if (replies.length === 0) io.warn('that sudo request had already ended, so your answer did nothing.')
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

// Drops what's held for each sudo, and each request, whose process has gone (onGone).
const dropGone = async () => {
  if (io === undefined) return
  for (const pid of new Set([...broker.plans.keys(), ...broker.sent.keys(), ...broker.queue.map(one => one.pid)])) {
    if ((await parentOf(pid, io.read)) === undefined) onGone(broker, pid, broker.sent.has(pid) ? await lockNow(await io.now()) : undefined)
  }
}

const endCall = async (id: string, now: number) => {
  running.delete(id)
  const replies = onRunEnd(broker, id, now)
  if (replies.length === 0) return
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
    if (cmdline === undefined || at < 0 || !isHolding) return refuse('doorman: this request did not come from the doorman sudo shim.')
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
    if (cmdline === undefined || !cmdline.includes(`${root}/bin/doorman-askpass`)) {
      return refuse('doorman: this request did not come from the doorman askpass helper.')
    }
    const sudoPid = await parentOf(pid, read)
    if (sudoPid === undefined) return refuse('doorman: the sudo behind this request has gone.')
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
  await send(onAnswer(broker, promptId, reply, now, await lockNow(now)))
  await syncUi()
}

export const register: Register = (on, options) => {
  timeoutMs = Number(options.timeoutSeconds) * 1000
  broker = createBroker({ rememberMs: Number(options.rememberMinutes) * 60_000, allowSubagents: options.allowSubagents === true })
  isKeyring = false
  savedLookup = undefined

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    broker.isInteractive = e.isInteractive
    // Resolved, as the scripts resolve themselves: a request must come from this very path.
    const root = (await $.process.run(['readlink', '-f', $.plugin.root])).stdout.trim()
    // No runtime directory of the user's own (a container, some ssh logins, WSL): a private one in /tmp.
    const findRuntime = '[ -w "$XDG_RUNTIME_DIR" ] && echo "$XDG_RUNTIME_DIR" || mktemp -d /tmp/doorman-XXXXXXXX'
    const runtime = (await $.process.run(['sh', '-c', findRuntime])).stdout.trim()
    const claudePid = Number((await $.process.run(['sh', '-c', 'echo $PPID'])).stdout.trim())
    if (runtime === '' || !Number.isInteger(claudePid)) {
      $.ui.log("doorman can't start: it found no private directory for its requests; sudo works as it would without it.")
      return started
    }
    const dir = `${runtime}/doorman/${claudePid}`
    context = { root, dir, claudePid }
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
      agents: () => $.agent.list(),
      setView: async (view, now) => {
        await update($, nowState, () => now)
        await update($, promptState, () => view)
      },
      open: async () => {
        const opened = await $.ui.open(PANE_OPTIONS)
        await update($, placedState, () => opened.isPlaced)
        // autoFocus acts only when the pane takes the keyboard; a pane already holding
        // it keeps its ring where it was (Deny, say), so put it on the password field.
        void $.ui.focus({ requestId: PANE, key: 'password' }).catch(() => undefined)
        return opened.isPlaced
      },
      ask: (question, options) => $.ui.ask(question, options),
      close: async () => {
        await $.ui.close({ id: PANE })
        await update($, placedState, () => false)
      },
      log: text => $.ui.log(text, { to: 'debug' }),
      warn: text => $.ui.log(text),
    }

    // $.state outlives a module reload but the broker doesn't: drop a prompt left from before.
    await update($, promptState, () => null)
    await $.ui.close({ id: PANE })

    const path = (await $.env.get('PATH')) ?? ''
    if (!path.split(':').includes(`${root}/bin`)) await $.env.set('PATH', `${root}/bin:${path}`)
    await $.env.set('DOORMAN_DIR', dir)
    // A request asked late may run to twice the timeout from its arrival (promote in hooks/broker.ts).
    await $.env.set('DOORMAN_WAIT', String((2 * timeoutMs) / 1000 + 15))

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
      if (broker.queue.length === 0 && !isExpiring && broker.plans.size === 0 && broker.sent.size === 0 && askedInBackground().length === 0) return
      void (async () => {
        await dropGone()
        await endBackground()
        await send(onTick(broker, await $.clock.now()))
        await syncUi()
      })()
    })
    return started
  })

  // A `!` command raises no tool.call and shows in no event before it ends, but its Enter does.
  // It's recorded as a background call: nothing tells when it ends but its shell.
  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    isShellMode = e.props.isShellMode === true
    return next(e)
  })
  on('ui.key', { component: 'Prompt', key: 'return' }, async ($, e, next) => {
    if (isShellMode && e.action === 'chat:submit') {
      const command = (await $.prompt.read()).text.trim()
      await endBackgroundOf(command)
      running.set(`typed:${await $.clock.now()}`, { command, isTyped: true, isBackground: true, found: classify(command).found })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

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

  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e.input as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const situation = {
      classification: classify(command),
      agentId: e.agentId,
      approver: e.approver,
      allowsSubagents: broker.allowSubagents,
      isInteractive: broker.isInteractive,
      ceiling: e.ceiling,
      isArmed: hasSeenShim,
    }
    const early = decideBefore(situation)
    if (early !== undefined) return early
    return decideAfter(situation, await next(e))
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    await endBackgroundOf(e.command)
    const call: Call = { command: e.command, description: e.description, agentId: e.agentId, found: classify(e.command).found }
    running.set(e.tool_use_id, call)
    try {
      const answered = await next(e)
      // Started in the background or moved there: the call has answered, but its shell runs on.
      call.isBackground = (answered.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId !== undefined
      return answered
    } finally {
      if (!call.isBackground) await endCall(e.tool_use_id, await $.clock.now())
    }
  })

  registerUi(on, {
    approve: (promptId, password) => answer(promptId, { approve: true, password }),
    deny: promptId => answer(promptId, { deny: '' }),
    forget: async () => {
      onForget(broker)
      await syncUi()
    },
  })
}

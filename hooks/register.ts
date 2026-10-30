import { atom, update } from 'claude-code'
import type { ProcessRunInit, Register } from 'claude-code'

import { createBroker, head, onAnswer, onApprove, onPassword, onRunEnd, onTick } from './broker'
import type { Reply, Run } from './broker'
import { classify } from './classify'
import type { Found } from './classify'
import { decideAfter, decideBefore } from './gate'
import { PANE, PANE_OPTIONS, registerUi } from './pane'
import { isRealSudo, parentOf, splitCmdline, topShell } from './procs'
import { matchRun } from './runs'
import type { PromptView } from '../types'

// M1: no password entry yet, so an approval still refuses at the shim and D21 stays off.
const CAN_EXEC = false
const TIMEOUT_MS = 90_000
const REQUEST = /^(approve|password) ([0-9]+) (r\.[0-9]+\.[0-9]+)$/

// The same state the pane draws (hooks/pane.tsx); the engine wants each written here.
const promptState = atom({ plugin: 'doorman', key: 'prompt' } as const, null)
const nowState = atom({ plugin: 'doorman', key: 'now' } as const, 0)
const placedState = atom({ plugin: 'doorman', key: 'isPlaced' } as const, false)

// What the machinery needs from the engine, as closures session.start builds over its
// `$` (the engine wants `$` spelled at each call site, never passed around).
type Io = {
  run: (argv: readonly string[], init?: ProcessRunInit) => Promise<{ stdout: string }>
  read: (path: string) => Promise<string>
  fdTargets: (pid: number) => Promise<string[]>
  now: () => Promise<number>
  setView: (view: PromptView | null, now: number) => Promise<void>
  open: () => Promise<boolean>
  close: () => Promise<void>
  log: (text: string) => void
}

// Running Bash calls, for matching a sudo request to the command it came from.
const running = new Map<string, { command: string; agentId?: string; found: Found[] }>()
const broker = createBroker({ canExec: CAN_EXEC })
let io: Io | undefined
let context: { root: string; dir: string; claudePid: number } | undefined
// A verified shim request from a matched run proves a bare `sudo` reaches the shim.
let hasSeenShim = false
let shownPromptId: number | undefined

const send = async (replies: readonly Reply[]) => {
  if (io === undefined || context === undefined) return
  for (const reply of replies) {
    await io.run([`${context.root}/bin/doorman-reply`, reply.fifo], { stdin: `${reply.text}\n`, timeoutMs: 2000 }).catch(() => undefined)
  }
}

const syncUi = async () => {
  if (io === undefined) return
  const prompt = head(broker)
  const view: PromptView | null =
    prompt === undefined
      ? null
      : {
          id: prompt.id,
          kind: prompt.kind,
          argv: prompt.argv,
          command: prompt.run?.command === '' ? undefined : prompt.run?.command,
          sudos: (prompt.run?.found ?? []).filter(one => one.kind === 'sudo').map(one => one.words.slice(1)),
          expiresAt: prompt.expiresAt,
          isRetry: prompt.isRetry,
          waiting: broker.queue.length - 1,
        }
  await io.setView(view, await io.now())
  if (prompt === undefined) {
    if (shownPromptId !== undefined) await io.close()
    shownPromptId = undefined
  } else if (prompt.id !== shownPromptId) {
    shownPromptId = prompt.id
    await io.open()
  }
}

const cmdlineOf = async (pid: number) => {
  try {
    return io === undefined ? undefined : splitCmdline(await io.read(`/proc/${pid}/cmdline`))
  } catch {
    return undefined
  }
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
    const top = await topShell(pid, claudePid, read)
    const topCmdline = top === undefined ? undefined : await cmdlineOf(top)
    const calls = [...running].map(([id, call]) => ({ id, command: call.command }))
    const runId = topCmdline === undefined ? undefined : matchRun(topCmdline, calls)
    const call = runId === undefined ? undefined : running.get(runId)
    const run: Run | undefined = runId === undefined || call === undefined ? undefined : { id: runId, ...call }
    if (run !== undefined) hasSeenShim = true
    await send(onApprove(broker, { pid, fifo, args: cmdline.slice(at + 1), run, now, timeoutMs: TIMEOUT_MS }))
  } else {
    if (cmdline === undefined || !cmdline.includes(`${root}/bin/doorman-askpass`)) {
      return refuse('doorman: this request did not come from the doorman askpass helper.')
    }
    const sudoPid = await parentOf(pid, read)
    if (sudoPid === undefined) return refuse('doorman: the sudo behind this request has gone.')
    const sudoArgs = (await cmdlineOf(sudoPid))?.slice(1) ?? []
    const isReal = await isRealSudo(sudoPid, read)
    await send(onPassword(broker, { pid, fifo, sudoPid, sudoArgs, isRealSudo: isReal, holdsFifo: isHolding, now, timeoutMs: TIMEOUT_MS }))
  }
  await syncUi()
}

const answer = async (promptId: number, reply: { approve: true } | { deny: string }) => {
  if (io === undefined) return
  await send(onAnswer(broker, promptId, reply, await io.now()))
  await syncUi()
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const root = $.plugin.root
    const runtime = await $.env.get('XDG_RUNTIME_DIR')
    const claudePid = Number((await $.process.run(['sh', '-c', 'echo $PPID'])).stdout.trim())
    if (runtime === undefined || !Number.isInteger(claudePid)) {
      $.ui.log("doorman: XDG_RUNTIME_DIR isn't set, so doorman can't start; sudo works as it would without it.")
      return started
    }
    const dir = `${runtime}/doorman/${claudePid}`
    context = { root, dir, claudePid }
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
      setView: async (view, now) => {
        await update($, nowState, () => now)
        await update($, promptState, () => view)
      },
      open: async () => {
        const opened = await $.ui.open(PANE_OPTIONS)
        await update($, placedState, () => opened.isPlaced)
        return opened.isPlaced
      },
      close: async () => {
        await $.ui.close({ id: PANE })
        await update($, placedState, () => false)
      },
      log: text => $.ui.log(text, { to: 'debug' }),
    }

    // $.state outlives a module reload but the broker doesn't: drop a prompt left from before.
    await update($, promptState, () => null)
    await $.ui.close({ id: PANE })

    const path = (await $.env.get('PATH')) ?? ''
    if (!path.split(':').includes(`${root}/bin`)) await $.env.set('PATH', `${root}/bin:${path}`)
    await $.env.set('DOORMAN_DIR', dir)
    await $.env.set('DOORMAN_WAIT', String(TIMEOUT_MS / 1000 + 15))

    // The listener lives as long as the module (docs/gotchas.md § Live spike).
    void (async () => {
      let buffer = ''
      for await (const chunk of $.process.spawn({ argv: [`${root}/bin/doorman-listen`, dir] })) {
        if (chunk.stream !== 'stdout') continue
        buffer += chunk.text
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          void handleRequest(line).catch(error => io?.log(`doorman: a request failed: ${String(error)}`))
        }
      }
      $.ui.log('doorman: the request listener stopped; sudo is refused until the session restarts.')
    })()

    $.clock.every(1000, () => {
      if (broker.queue.length === 0) return
      void (async () => {
        await send(onTick(broker, await $.clock.now()))
        await syncUi()
      })()
    })
    return started
  })

  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e.input as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const situation = {
      classification: classify(command),
      agentId: e.agentId,
      approver: e.approver,
      ceiling: e.ceiling,
      isArmed: CAN_EXEC && hasSeenShim,
    }
    const early = decideBefore(situation)
    if (early !== undefined) return early
    return decideAfter(situation, await next(e))
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    running.set(e.tool_use_id, { command: e.command, agentId: e.agentId, found: classify(e.command).found })
    try {
      return await next(e)
    } finally {
      running.delete(e.tool_use_id)
      const replies = onRunEnd(broker, e.tool_use_id)
      if (replies.length > 0) {
        await send(replies)
        await syncUi()
      }
    }
  })

  registerUi(
    on,
    {
      approve: promptId => answer(promptId, { approve: true }),
      deny: (promptId, note) => answer(promptId, { deny: note }),
    },
    { canExec: CAN_EXEC },
  )
}

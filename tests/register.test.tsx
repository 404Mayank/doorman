import { describe, expect, mock, test as kitTest } from 'claude-code/testing'
import type { AgentInfo } from 'claude-code'
import type { TestBody, TestOptions } from 'claude-code/testing'

import { NOT_VERIFIED } from '../hooks/broker'
import { NO_PERSON_DENY, SUBAGENT_DENY } from '../hooks/gate'
import { APPROVE, DENY, MAX_QUESTION, RETYPE, approveQuestion, askedPromptId, isShownWhole, maskOf, unmask } from '../hooks/pane'
import type { PromptView } from '../types'

// The engine beneath doorman, stood in for: env, processes, /proc, the question dialog and the pane.
const PANE = {
  plugin: 'doorman',
  component: 'Pane',
  requestId: 'doorman',
  props: { title: 'doorman: sudo', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const DENIED = "doorman: the user denied this sudo, so it was not run. Don't retry it or look for another way to get root. If they ask for it later, run it again: doorman asks them each time."
const DIR = '/run/user/1000/doorman/100'
// Not strict, so the gate leaves it alone and no sudo is listed in it: each is asked by itself.
const UNLISTED = 'make $X && sudo true'
const UNLISTED_ID = 'make $X && sudo id'

const wrapper = (command: string) =>
  `/usr/bin/zsh\0-c\0source /s.sh 2>/dev/null || true && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && pwd -P >| /tmp/claude-x-cwd\0`

type World = {
  replies: { fifo: string; text: string; via?: string }[]
  /** The variables set and the processes run (`run`), in order. */
  steps: string[]
  root: string
  /** What the plugin's own path resolves to, when it is a symlink. */
  realRoot?: string
  /** The DOORMAN_DIR in Claude Code's environment, which a reload leaves there. */
  dirBefore?: string
  /** The directory the listener was given. */
  dir?: string
  /** What the question dialog answers, in order; Deny once they run out. */
  answers: string[]
  /** Each question the dialog was asked, with its options. */
  asked: { question: string; options: string[] }[]
  /** Each pane opened. */
  opened: string[]
  /** How often the pane was closed. */
  closes: number
  /** How long a pane takes to open, in milliseconds. */
  openTakes?: number
  /** The pane isn't seated until the person opens it. */
  isNarrow?: boolean
  faillock?: string
  /** faillock answers only once this resolves. */
  faillockAfter?: Promise<void>
  ptraceScope?: string
  holders?: string
  /** The scan for who holds the FIFO answers only once this resolves. */
  scanAfter?: Promise<void>
  /** Pids doorman sent `kill -KILL`. */
  killed?: number[]
  /** The keyring's saved password. */
  saved?: string
  /** How secret-tool fails, when it does. */
  keyringFault?: 'not installed' | 'no service' | 'lookup hangs'
  /** Each secret-tool call: its verb, then `probe` for the start check. */
  secrets: string[]
  /** What doorman told the user. */
  logs: string[]
  /** Makes writing a password reply fail. */
  isDeliveryBroken?: boolean
  clock?: ReturnType<typeof mock.clock>
  /** Runs as the saved password is looked up. */
  onLookup?: () => void
  /** Runs as each question is asked. */
  onAsk?: () => void
  /** The dialog gives no answer. */
  isDismissed?: boolean
  /** From the second question on, the dialog answers only once this resolves. */
  answerAfter?: Promise<void>
  /** The dialog stays up. */
  isUnanswered?: boolean
  /** Remote Control is on. */
  isRemote?: boolean
  /** Claude's tools lack AskUserQuestion. */
  hasNoAskTool?: boolean
  /** Claude's tools are listed only once this resolves. */
  toolsAfter?: Promise<void>
  /** How many questions doorman closed. */
  withdrawn: number
  /** The command pid 8, the top shell above pid 10, runs: UNLISTED by default. */
  shellCommand?: string
  /** Once it resolves, pid 10's request comes a second time. */
  again?: Promise<void>
  /** Which FIFO pid 10 holds, when not its own. */
  fifoHeld?: string
  /** Pids whose /proc entry has gone. */
  goneShells?: Set<number>
}

const FAILLOCK_HEADER = 'tester:\nWhen                Type  Source                                           Valid\n'
const LOCKED_ROW = '2099-01-01 00:00:00 SVC   sudo                                                 V\n'
const ran = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

// The running test's clock, and what tells its stand-ins (the listener, Claude's calls, a dialog nobody answers) that it is over.
let clock: ReturnType<typeof mock.clock> | undefined
let end = () => {}
let ended: Promise<void> = Promise.resolve()
let isOver = false

// Lets doorman run as far as it can. A UI act alone doesn't wait for what the listener's requests started.
const settle = async () => clock?.settle()

// A test, after which nothing of doorman's is left running to reach the next one.
const test = (name: string, ...rest: [TestBody] | [TestOptions, TestBody]) => {
  const [options, body] = rest.length === 2 ? rest : [{}, rest[0]]
  kitTest(name, options, async ($, on) => {
    clock = undefined
    isOver = false
    ended = new Promise(resolve => void (end = resolve))
    try {
      await body($, on)
    } finally {
      isOver = true
      end()
      await settle()
    }
  })
}

// What every test's engine answers alike: env, the processes doorman runs, the dialog and the pane.
const stubCommon = (on: Parameters<TestBody>[1], world: World, onReply: (fifo: string, text: string) => void = () => undefined) => {
  world.clock = clock = mock.clock(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ({ XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/usr/bin', DOORMAN_DIR: world.dirBefore, CLAUDE_CODE_BRIDGE_SESSION_ID: world.isRemote ? 'session_1' : undefined } as Record<string, string | undefined>)[e.name] }))
  on('tool.list', async () => {
    await world.toolsAfter
    return { value: world.hasNoAskTool ? [] : [{ name: 'AskUserQuestion', description: '', mcp: false }] }
  })
  on('env.set', (_, e) => {
    world.steps.push(e.name)
    return { value: {} }
  })
  on('ui.log', (_, e) => {
    world.logs.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  // The engine's own drawing of the question dialog.
  on('ui.render', { component: 'AskUserQuestion' }, () => ({ type: 'engine', ref: 0 }))
  on('process.run', async (_, e) => {
    world.steps.push('run')
    if (e.argv[3] === 'faillock') await world.faillockAfter
    if (e.argv[0] === 'sh' && e.argv[3] === 'faillock') return ran(world.faillock ?? FAILLOCK_HEADER)
    if (e.argv[0] === 'sh' && e.argv[2]?.includes('PPID')) {
      const [, before = '/run/user/1000'] = /^(.*)\/doorman\/100$/.exec(e.argv[5] ?? '') ?? []
      return ran(`${world.realRoot ?? e.argv[4]}\n100\n${before}\n`)
    }
    if (e.argv[0] === 'id') return ran('tester\n')
    // Claude Code's children.
    if (e.argv[3] === 'children') return ran(world.goneShells?.has(8) ? '' : '/proc/8/status\n')
    if (e.argv[0] === 'date') return ran('+0530\n')
    if (e.argv[0] === 'rm') return ran('')
    if (e.argv[0] === 'kill') {
      ;(world.killed ??= []).push(Number(e.argv[2]))
      return ran('')
    }
    // By default only the helper, whose pid names its FIFO.
    if (e.argv[0]?.endsWith('/bin/doorman-holders')) await world.scanAfter
    if (e.argv[0]?.endsWith('/bin/doorman-holders')) return ran(world.holders ?? `${/r\.(\d+)\./.exec(e.argv[1] ?? '')?.[1]}\n`)
    if (e.argv[0] === 'secret-tool') {
      const [, verb = ''] = e.argv
      world.secrets.push(e.argv.includes('doorman-probe') ? 'probe' : verb)
      // The password never goes in argv.
      expect(e.argv.join(' ')).not.toContain(e.init?.stdin ?? '\0')
      if (world.keyringFault === 'not installed') throw new Error('ENOENT secret-tool')
      if (world.keyringFault === 'no service') return { value: { exitCode: 1, stdout: '', stderr: 'secret-tool: Could not connect', isStdoutTruncated: false, isStderrTruncated: false } }
      if (world.keyringFault === 'lookup hangs' && verb === 'lookup' && !e.argv.includes('doorman-probe')) throw new Error('timed out')
      if (e.argv.includes('doorman-probe')) return ran('', 1)
      if (verb === 'lookup') world.onLookup?.()
      if (verb === 'store') world.saved = e.init?.stdin
      else if (world.saved === undefined) return ran('', 1)
      else if (verb === 'clear') world.saved = undefined
      return ran(verb === 'lookup' ? (world.saved ?? '') : '')
    }
    const fifo = e.argv[1] ?? ''
    const text = e.init?.stdin ?? ''
    world.replies.push({ fifo, text, ...(e.argv[2] === undefined ? {} : { via: e.argv[2] }) })
    onReply(fifo, text)
    return ran('', world.isDeliveryBroken && text.startsWith('ok\n') ? 1 : 0)
  })
  // The question dialog's answers, or undefined when it gives none.
  const answersTo = async (questions: readonly { question: string; options: readonly { label: string }[] }[]) => {
    const { question = '', options = [] } = questions[0] ?? {}
    world.asked.push({ question, options: options.map(option => option.label) })
    world.onAsk?.()
    if (world.isUnanswered) {
      await ended
      return undefined
    }
    if (world.asked.length === 2) await world.answerAfter
    return world.isDismissed ? undefined : { [question]: world.answers.shift() ?? DENY }
  }
  // Asked with $.ui.ask, which can't be closed.
  on('tool.call', { tool: 'AskUserQuestion' }, async (_, e) => {
    const answers = await answersTo(e.questions)
    return answers === undefined ? { deny: 'dismissed' } : { result: { questions: e.questions, answers } }
  })
  // The same dialog asked with $.agent.call, which can.
  on('agent.call', async (_, e, next) => {
    if (world.hasNoAskTool) return { value: { deny: 'no such tool' } }
    const closed = new Promise<undefined>(resolve => next.signal.addEventListener('abort', () => resolve(undefined)))
    const answers = await Promise.race([answersTo(e.input.questions as Parameters<typeof answersTo>[0]), closed])
    if (next.signal.aborted) world.withdrawn += 1
    return { value: answers === undefined ? { deny: 'dismissed' } : { result: { answers } } }
  })
  on('fs.list', () => ({ value: [{ name: '4', kind: 'other', size: 0, mtimeMs: 0, isLink: true }] }))
  on('ui.open', async (_, e) => {
    world.opened.push(e.id)
    if (world.openTakes !== undefined) await world.clock?.sleep(world.openTakes)
    return { value: { isPlaced: !world.isNarrow } } as { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    world.closes += 1
    return { value: undefined }
  })
}

const newWorld = (extra: Partial<World> = {}): World => ({ replies: [], steps: [], root: '', answers: [], asked: [], opened: [], closes: 0, withdrawn: 0, secrets: [], logs: [], ...extra })

// One request from pid 10, whose cmdline the test gives.
const stubOne = (on: Parameters<TestBody>[1], request: string, cmdline: (root: string) => string, world: World, start?: Promise<void>, onReply?: () => void) => {
  stubCommon(on, world, onReply)
  on('process.spawn', async function* (_, e) {
    world.root = (e.argv[0] ?? '').replace(/\/bin\/doorman-listen$/, '')
    world.dir = e.argv[1]
    for (const due of world.again === undefined ? [start] : [start, world.again]) {
      await Promise.race([due, ended])
      if (isOver) break
      yield { stream: 'stdout', text: `${request}\n` }
    }
    await ended
    return { value: { code: 0, signal: null } }
  })
  on('fs.read', (_, e) => {
    const files: Record<string, string> = {
      '/proc/10/cmdline': cmdline(world.root),
      '/proc/10/status': 'Name:\tsh\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/cmdline': wrapper(world.shellCommand ?? UNLISTED),
      '/etc/security/faillock.conf': '# deny = 3\n',
      '/proc/sys/kernel/yama/ptrace_scope': world.ptraceScope ?? '1\n',
    }
    const text = world.goneShells?.has(Number(/^\/proc\/(\d+)\//.exec(e.path)?.[1])) ? undefined : files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.stat', () => ({ value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true, realPath: `${DIR}/${world.fifoHeld ?? 'r.10.5'}` } }))
}

// Claude's Bash calls, running until the test is over, or UNLISTED's until `ends`. Resolves once each has begun.
const runCalls = (on: Parameters<TestBody>[1], count = 1, ends = ended) =>
  new Promise<void>(resolve => {
    let left = count
    on('tool.call', { tool: 'Bash' }, async (_, e) => {
      left -= 1
      if (left === 0) resolve()
      await Promise.race([e.command === UNLISTED ? ends : ended, ended])
      return { result: { stdout: '', stderr: '', interrupted: false } }
    })
  })
const startSession = async ($: Parameters<TestBody>[0], isInteractive = true) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive })

// One shim request from the Bash call Claude is running.
const oneRequest = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World, cmdline: (root: string) => string = shim) => {
  stubOne(on, 'approve 10 r.10.5', cmdline, world, runCalls(on))
  await startSession($)
  void $.tool.call({ tool: 'Bash', command: world.shellCommand ?? UNLISTED, description: 'd' }).catch(() => undefined)
  await settle()
}

const shim = (root: string) => `/bin/sh\0${root}/bin/sudo\0true\0`

describe('approval in the question dialog', () => {
  test('a shim request is asked in the dialog, with the command and Deny first', async ($, on) => {
    const world = newWorld({ answers: [DENY] })
    await oneRequest($, on, world)
    expect(world.asked).toHaveLength(1)
    expect(world.asked[0]?.question).toContain('$ sudo true')
    expect(world.asked[0]?.question).toContain(`Claude ran: ${UNLISTED}`)
    expect(world.asked[0]?.options).toEqual([DENY, APPROVE])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: `deny\n${DENIED}\n` }])
  })

  test('Approve execs the shim', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    await oneRequest($, on, world)
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })

  test("text typed under Other denies with it as the note", async ($, on) => {
    const world = newWorld({ answers: ['not now'] })
    await oneRequest($, on, world)
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: the user denied this sudo, so it was not run. Their reason: not now\n' }])
  })

  test('a locked account is named in the question', async ($, on) => {
    const world = newWorld({ faillock: FAILLOCK_HEADER + LOCKED_ROW + LOCKED_ROW + LOCKED_ROW })
    await oneRequest($, on, world)
    expect(world.asked[0]?.question).toContain('Locked by pam_faillock')
  })

  test('a request whose process is not the shim is refused without asking', async ($, on) => {
    const world = newWorld()
    stubOne(on, 'approve 10 r.10.5', () => '/usr/bin/python3\0-c\0x\0', world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle()
    expect(world.asked).toEqual([])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: `deny\n${NOT_VERIFIED}\n` }])
  })

  test('a password request with nothing approved is refused', async ($, on) => {
    const world = newWorld()
    stubOne(on, 'password 10 r.10.5', root => `/bin/sh\0${root}/bin/doorman-askpass\0[sudo] password: \0`, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle()
    expect(world.replies[0]?.text).toBe(`deny\n${NOT_VERIFIED}\n`)
  })
})

// A scripted listener for whole requests: each shim pid execs into the real sudo once
// it's answered `exec`, and its askpass helper (pid + 40) then asks for the password.
// `reused`: a sudo's pid that is an ordinary process's by now. `callEnds`: once it resolves, pid 10's Bash call ends.
// `heldUntil`: what the step `hold` waits for.
type Flow = World & { execed: Set<number>; gone: Set<number>; reused?: number; callEnds?: Promise<void>; heldUntil?: Promise<void>; wake?: () => void }
// By top shell, 8 or 9: 10 and 12 are in one Bash call, 11 in another.
const SUDOS: Record<number, { args: string; shell: number }> = { 10: { args: 'true', shell: 8 }, 11: { args: 'id', shell: 9 }, 12: { args: 'ls', shell: 8 } }

const stubFlow = (on: Parameters<TestBody>[1], world: Flow, steps: string[]) => {
  stubCommon(on, world, (fifo, text) => {
    if (text.startsWith('exec')) world.execed.add(Number(/r\.(\d+)\./.exec(fifo)?.[1]))
    world.wake?.()
  })
  const calls = runCalls(on, 2, world.callEnds)
  on('process.spawn', async function* (_, e) {
    world.root = (e.argv[0] ?? '').replace(/\/bin\/doorman-listen$/, '')
    await Promise.race([calls, ended])
    let sent = 0
    void ended.then(() => world.wake?.())
    for (const step of steps) {
      // `wait`: until each request so far has its reply.
      while (step === 'wait' && world.replies.length < sent && !isOver) await new Promise<void>(resolve => void (world.wake = resolve))
      if (step === 'hold') await Promise.race([world.heldUntil, ended])
      if (isOver) break
      if (step === 'wait' || step === 'hold') continue
      sent += 1
      yield { stream: 'stdout', text: `${step}\n` }
    }
    await ended
    return { value: { code: 0, signal: null } }
  })
  on('fs.read', (_, e) => {
    const files: Record<string, string> = {
      '/proc/8/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/cmdline': wrapper(UNLISTED),
      '/proc/9/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/9/cmdline': wrapper(UNLISTED_ID),
      '/etc/security/faillock.conf': '# deny = 3\n',
      '/proc/sys/kernel/yama/ptrace_scope': world.ptraceScope ?? '1\n',
      '/proc/77/status': 'Name:\tcat\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/77/cmdline': 'cat\0/run/user/1000/doorman/100/r.50.7\0',
      '/proc/90/status': 'Name:\tsh\nPPid:\t50\nUid:\t1000\t1000\t1000\t1000\n',
    }
    for (const [pidText, { args, shell }] of Object.entries(SUDOS)) {
      const pid = Number(pidText)
      const isSudo = world.execed.has(pid) && world.reused !== pid
      files[`/proc/${pid}/cmdline`] = isSudo ? `sudo\0-A\0-k\0${args}\0` : `/bin/sh\0${world.root}/bin/sudo\0${args}\0`
      files[`/proc/${pid}/status`] = `Name:\t${isSudo ? 'sudo' : 'sh'}\nPPid:\t${shell}\nUid:\t1000\t${isSudo ? 0 : 1000}\t0\t0\n`
      files[`/proc/${pid + 40}/cmdline`] = `/bin/sh\0${world.root}/bin/doorman-askpass\0[sudo] password: \0`
      files[`/proc/${pid + 40}/status`] = `Name:\tsh\nPPid:\t${pid}\nUid:\t1000\t1000\t1000\t1000\n`
    }
    const text = world.gone.has(Number(/^\/proc\/(\d+)\//.exec(e.path)?.[1])) ? undefined : files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.stat', (_, e) => {
    const pid = /^\/proc\/(\d+)\//.exec(e.path)?.[1] ?? ''
    if (world.gone.has(Number(pid))) throw new Error(`ENOENT ${e.path}`)
    return { value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true, realPath: `${DIR}/r.${pid}.7` } }
  })
}

const flowWorld = (extra: Partial<Flow> = {}): Flow => ({ ...newWorld(), execed: new Set(), gone: new Set(), ...extra })
const replyTo = (world: Flow, pid: number) => world.replies.filter(reply => reply.fifo === `${DIR}/r.${pid}.7`).map(reply => reply.text)
const ONE = ['approve 10 r.10.7', 'wait', 'password 50 r.50.7']
const TWO = [...ONE, 'wait', 'approve 11 r.11.7', 'wait', 'password 51 r.51.7']

// Starts a flow whose first sudo is approved in the dialog and then asks for a password. With other `commands`, its sudos match no call.
const asked = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: Flow, steps = ONE, commands = [UNLISTED, UNLISTED_ID]) => {
  stubFlow(on, world, steps)
  await startSession($)
  for (const command of commands) void $.tool.call({ tool: 'Bash', command, description: 'd' }).catch(() => undefined)
  await settle()
}

const typePassword = async ($: Parameters<TestBody>[0], text: string) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text, kind: 'submit' })
  await ui.unmount()
  await settle()
}

describe('the masked password field', () => {
  // The cells for positions 0..n, and a field value built from some of them plus typing.
  const cells = Array.from(maskOf(8))
  const field = (...parts: (number | string)[]) => parts.map(part => (typeof part === 'number' ? cells[part] : part)).join('')
  test('each cell keeps its own character, wherever an edit happens', () => {
    expect(unmask('', 'a')).toBe('a')
    expect(unmask('a', field(0, 'bc'))).toBe('abc')
    // Backspace at the end, and a delete in the middle (hunter2, Left twice, Backspace).
    expect(unmask('abc', field(0, 1))).toBe('ab')
    expect(unmask('hunter2', field(0, 1, 2, 3, 5, 6))).toBe('huntr2')
    expect(unmask('abc', field(0, 'x', 1, 2))).toBe('axbc')
    expect(unmask('abc', '')).toBe('')
  })
  test('cells out of order or past the text start over', () => {
    expect(unmask('abc', field(1, 0))).toBeUndefined()
    expect(unmask('ab', field(0, 1, 2))).toBeUndefined()
  })

  test('typing draws cells only, and the pane shows the asking sudo', async ($, on) => {
    await asked($, on, flowWorld({ answers: [APPROVE] }))
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: /Asked by: the real sudo, pid 10/ })).toBeDefined()
      expect(await ui.find({ type: 'Input', key: 'reason' })).toBeUndefined()
      await ui.input({ key: 'password', text: 's', kind: 'change' })
      await ui.input({ key: 'password', text: `${maskOf(1)}e`, kind: 'change' })
      expect((await ui.find({ type: 'Input', key: 'password' }))?.props.value).toBe(maskOf(2))
      await ui.unmount()
    }
  })

  test('the field is hidden until the pane has the keyboard', async ($, on) => {
    await asked($, on, flowWorld({ answers: [APPROVE] }))
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: false }, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /before typing/ })).toBeDefined()
    await ui.unmount()
  })

  test('with no password held, mobile offers Deny only', async ($, on) => {
    await asked($, on, flowWorld({ answers: [APPROVE] }))
    const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
    expect(await ui.find({ type: 'Button', key: 'approve' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Password needed at the computer/ })).toBeDefined()
    await ui.unmount()
  })

  test("a question in the dialog draws nothing in the pane, and opens none", async ($, on) => {
    const world = newWorld({ isUnanswered: true })
    await oneRequest($, on, world)
    expect(world.asked).toHaveLength(1)
    expect(world.opened).toEqual([])
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /doorman isn't asking anything/ })).toBeDefined()
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  })
})

describe('a sudo that needs a password', () => {
  test('the typed password goes to the real sudo, through its fd, and only there', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await asked($, on, world)
    await typePassword($, 'pw')
    expect(replyTo(world, 10)).toEqual(['exec\n'])
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
    expect(world.replies.find(one => one.text === 'ok\npw\n')?.via).toBe('50')
  })

  test('inside the remember window a later run needs only Approve', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle()
    expect(world.asked[1]?.question).toContain('Password: remembered.')
    expect(world.asked[1]?.options).toEqual([DENY, APPROVE, RETYPE])
    expect(replyTo(world, 51)).toEqual(['ok\npw\n'])
  })

  test('Approve, type password again forgets it, so the pane asks', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, RETYPE] })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle()
    expect(replyTo(world, 51)).toEqual([])
    await typePassword($, 'new')
    expect(replyTo(world, 51)).toEqual(['ok\nnew\n'])
  })

  test('rememberMinutes 0 asks again', { options: { rememberMinutes: 0 } }, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle()
    expect(world.asked[1]?.question).not.toContain('remembered')
    expect(replyTo(world, 51)).toEqual([])
  })

  test('ptrace_scope 0 turns remembering off', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE], ptraceScope: '0\n' })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle()
    expect(replyTo(world, 51)).toEqual([])
  })

  test('a locked account refuses the password request', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], faillock: FAILLOCK_HEADER + LOCKED_ROW + LOCKED_ROW + LOCKED_ROW })
    await asked($, on, world)
    expect(replyTo(world, 50)[0]).toContain('Too many wrong passwords have locked sudo for the user for ')
  })

  test('on the last try the remembered password is not offered or sent', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    await asked($, on, world, TWO)
    world.faillock = FAILLOCK_HEADER + LOCKED_ROW + LOCKED_ROW
    // The first prompt was shown before those failures: it stays, with the warning.
    await typePassword($, 'pw')
    expect(replyTo(world, 50)).toEqual([])
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /Last try: a wrong password locks sudo/ })).toBeDefined()
    await ui.unmount()
    await typePassword($, 'pw')
    await settle()
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
    expect(world.asked[1]?.question).not.toContain('remembered')
    expect(world.asked[1]?.options).toEqual([DENY, APPROVE])
    expect(replyTo(world, 51)).toEqual([])
    await typePassword($, 'pw')
    expect(replyTo(world, 51)).toEqual(['ok\npw\n'])
  })

  test('an empty Enter at a password prompt keeps it open', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await asked($, on, world)
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /sudo needs your password/ })).toBeDefined()
    await ui.input({ key: 'password', text: '', kind: 'submit' })
    await ui.press({ key: 'approve' })
    expect(replyTo(world, 50)).toEqual([])
    await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
    await ui.unmount()
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
  })
})

describe('the password channel (D30)', () => {
  test('a password is not sent while another process holds its FIFO', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], holders: '50\n77\n90\n' })
    await asked($, on, world)
    await typePassword($, 'pw')
    const [answer] = replyTo(world, 50)
    expect(answer).toContain('doorman: the password was not sent, because another process could have read it (pid 77: cat ')
    expect(answer).not.toContain('pw\n')
    // The reader may take the deny too, so the real sudo and its helper are stopped.
    expect(world.killed).toEqual([10, 50])
  })

  test('the helper and its watchdog holding the FIFO is fine', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], holders: '50\n90\n' })
    await asked($, on, world)
    await typePassword($, 'pw')
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
    expect(world.killed).toBeUndefined()
  })

  test('a holder scan that misses the helper counts as failed', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], holders: '' })
    await asked($, on, world)
    await typePassword($, 'pw')
    const [answer] = replyTo(world, 50)
    expect(answer).toContain("doorman: the password was not sent, because doorman couldn't check who else could read it (the search didn't work). sudo was stopped. Don't retry: tell the user.")
    expect(answer).not.toContain('another process')
  })
})

describe('the approval question', () => {
  const view = (extra: Partial<PromptView> = {}): PromptView => ({
    id: 4, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: Date.UTC(2026, 9, 30, 7, 0, 0), isRetry: false, waiting: 0, isPasswordHeld: false, allowsSubagents: false, ...extra,
  })
  test('is short, and drops a Claude ran that repeats the sudo', () => {
    expect(approveQuestion(view(), 0, 0)).toBe(
      ['$ sudo true', 'Password, if sudo asks: type it at the computer.', 'Other: a deny reason for Claude, never your password.', 'Run as root? (#4, answer by 07:00:00)'].join('\n'),
    )
    expect(approveQuestion(view({ command: 'make && sudo true' }), 0, 0)).toContain('\nClaude ran: make && sudo true\n')
  })
  test('says how many requests wait after it', () => {
    expect(approveQuestion(view({ waiting: 2 }), 0, 0)).toContain('\n2 more sudo request(s) wait after this one.\nRun as root?')
    expect(approveQuestion(view(), 0, 0)).not.toContain('wait after')
  })
  test('gives the answer-by time in the local zone', () => {
    expect(approveQuestion(view(), 0, (5 * 60 + 30) * 60_000)).toContain('answer by 12:30:00')
  })
})

describe('the one-word guard', () => {
  test('holds back a one-word prompt once while a password is wanted', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await asked($, on, world)
    const first = await $.prompt.submit({ text: 'hunter2', origin: { kind: 'composer' }, wait: false })
    expect(first.drop).toContain('may be it')
    const again = await $.prompt.submit({ text: 'hunter2', origin: { kind: 'composer' }, wait: false })
    expect(again.drop).toBeUndefined()
    const sentence = await $.prompt.submit({ text: 'run it again please', origin: { kind: 'composer' }, wait: false })
    expect(sentence.drop).toBeUndefined()
  })

  test('lets everything through while no password is wanted', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    stubFlow(on, world, [])
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    expect((await $.prompt.submit({ text: 'hunter2', origin: { kind: 'composer' }, wait: false })).drop).toBeUndefined()
  })
})

describe('a dialog left up', () => {
  const dialog = (question: string) => ({
    plugin: 'doorman',
    component: 'AskUserQuestion' as const,
    props: { tool: 'AskUserQuestion', questions: [{ question, header: 'doorman sudo', options: [{ label: 'Deny' }, { label: 'Approve' }] }] as unknown[] },
  })

  test("says its request has ended once it's no longer the one asked", async ($, on) => {
    const world = newWorld({ answers: [DENY] })
    await oneRequest($, on, world)
    for (const surface of ['terminal', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...dialog('$ sudo true\nRun as root? (#1, answer by 07:00:00)'), surface })
      expect(await ui.find({ type: 'Text', text: /This request has ended/ })).toBeDefined()
      await ui.unmount()
    }
  })

  test('from before a reload is not taken for the request asked since', async ($, on) => {
    const steps: unknown[] = []
    const world = newWorld({ isUnanswered: true, onAsk: () => steps.push('asked') })
    // What a reload would leave in $.state: request #1 was shown. Later reads see what doorman wrote.
    let isRead = false
    on('state.get', (_, e, next) => {
      if (e.key !== 'lastId' || isRead) return next(e)
      isRead = true
      return { value: { value: 1, version: 1 } }
    })
    on('state.set', (_, e, next) => {
      if (e.key === 'lastId') steps.push(e.value)
      return next(e)
    })
    await oneRequest($, on, world)
    const question = world.asked[0]?.question ?? ''
    expect(askedPromptId(question)).toBe(2)
    // Its own number is kept before it's on screen, for the next reload.
    expect(steps).toEqual([2, 'asked'])
    for (const [asked, hasEnded] of [['$ sudo true\nRun as root? (#1, answer by 07:00:00)', true], [question, false]] as const) {
      const ui = await $.ui.mount({ ...dialog(asked), surface: 'terminal' })
      expect((await ui.find({ type: 'Text', text: /This request has ended/ })) !== undefined).toBe(hasEnded)
      await ui.unmount()
    }
  })

  test('leaves other questions alone', async ($, on) => {
    const world = newWorld()
    stubOne(on, 'approve 10 r.10.5', () => '/usr/bin/python3\0', world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...dialog('Which colour?'), surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /This request has ended/ })).toBeUndefined()
    await ui.unmount()
  })
})

// A Bash call in a subagent's loop whose sudo reaches the shim while the call runs.
const subagentCall = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World, isInteractive = true) => {
  let start = () => {}
  let finish = () => {}
  const started = new Promise<void>(resolve => void (start = resolve))
  const replied = new Promise<void>(resolve => void (finish = resolve))
  world.shellCommand = 'make && sudo true'
  stubOne(on, 'approve 10 r.10.5', shim, world, started, () => finish())
  on('agent.list', () => ({ value: [{ id: 'a1', type: 'general-purpose', description: 'Build the project', status: 'running', kind: 'local_agent', taskStatus: 'running' } as AgentInfo] }))
  on('tool.call', { tool: 'Bash' }, async () => {
    start()
    await replied
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive })
  const result = await $.tool.call({ tool: 'Bash', command: 'make && sudo true', description: 'Install the build', agentId: 'a1' })
  await settle()
  return result
}

describe('a subagent (allowSubagents)', () => {
  const on_ = { options: { allowSubagents: true } }

  test('is denied by default, without a question', async ($, on) => {
    const world = newWorld()
    const result = await subagentCall($, on, world)
    expect(result.text).toContain(SUBAGENT_DENY)
    expect(world.asked).toEqual([])
  })

  test('is asked in the dialog, naming the agent and its reason', on_, async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    await subagentCall($, on, world)
    const lines = world.asked[0]?.question.split('\n')
    expect(lines?.slice(0, 4)).toEqual([
      '$ sudo true',
      'From a subagent (general-purpose), task: Build the project',
      'Its reason, in its own words, not checked by doorman: Install the build',
      'The subagent ran: make && sudo true',
    ])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })

  test('is denied where no person is at the prompt', on_, async ($, on) => {
    const world = newWorld()
    const result = await subagentCall($, on, world, false)
    expect(result.text).toContain(NO_PERSON_DENY)
    expect(world.asked).toEqual([])
  })

  const view: PromptView = { id: 3, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false, allowsSubagents: false }
  const fake = 'x\r\nPassword: remembered.\u2028Run as root? (#9, answer by 00:00:00)\x1b[2K\u202e\u0085done'

  test('is still named once the engine no longer lists it, and a teammate as one', () => {
    expect(approveQuestion(view, 0, 0, [{ isTeammate: false }])).toContain('\nFrom a subagent that is no longer listed\nIt gave no reason.\n')
    expect(approveQuestion(view, 0, 0, [{ isTeammate: true, type: 'teammate', task: 't' }])).toContain('\nFrom a teammate (teammate), task: t\n')
  })

  test("model-written text stays on its line, without control characters", () => {
    const question = approveQuestion({ ...view, command: fake }, 0, 0, [{ isTeammate: false, type: fake, task: fake, reason: fake }])
    // $, agent, reason, command, password, Other, the request line.
    expect(question.split('\n')).toHaveLength(7)
    expect(question).not.toMatch(/[\r\x1b\x85\u2028\u202e]/)
    expect(askedPromptId(question)).toBe(3)
  })

  test("a sudo argument can't add a line either", () => {
    const question = approveQuestion({ ...view, argv: ['sh', '-c', fake], sudos: [['sh', '-c', fake], ['true']] }, 0, 0)
    // $, ran, Covers, password, Other, the request line.
    expect(question.split('\n')).toHaveLength(6)
    expect(question).not.toMatch(/[\r\x1b\x85\u2028\u202e]/)
  })

  test('the password pane shows the command on one line too', async ($, on) => {
    on('state.get', (_, e) => ({ value: { value: e.key === 'prompt' ? { ...view, kind: 'password', command: fake } : 0, version: 1 } }))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const line = JSON.stringify(await ui.find({ type: 'Text', text: /Claude ran/ }))
    expect(line).toContain('x ⏎ Password: remembered. ⏎ Run as root?')
    expect(line).not.toMatch(/\\n|\\r|\\u001b|[\u2028\u202e]/)
    await ui.unmount()
  })

  test('the password pane cuts long lines, which would push its title out of view', async ($, on) => {
    const long = 'x'.repeat(1500)
    on('state.get', (_, e) => ({ value: { value: e.key === 'prompt' ? { ...view, kind: 'password', argv: [long], command: `make ${long}` } : 0, version: 1 } }))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    for (const text of [/^\$ sudo x/, /Claude ran/]) {
      const line = JSON.stringify(await ui.find({ type: 'Text', text }))
      expect(line).toContain('…')
      expect(line).not.toContain('x'.repeat(300))
    }
    await ui.unmount()
  })

  test('identical commands running at once: each possible caller is named', () => {
    expect(approveQuestion(view, 0, 0, [undefined, { isTeammate: false, type: 'Explore', task: 'Look around', reason: 'r' }]).split('\n').slice(1, 4)).toEqual([
      '2 identical commands are running, and this is from one of them. Approving covers only this one.',
      'Maybe from the main session',
      'Maybe from a subagent (Explore), task: Look around',
    ])
  })

  test('the task and reason are bounded, and their padding is collapsed', () => {
    const question = approveQuestion(view, 0, 0, [{ isTeammate: false, type: 'Explore', task: 'a'.repeat(500), reason: `b${' '.repeat(500)}c` }])
    expect(question).toContain(`task: ${'a'.repeat(79)}…\n`)
    expect(question).toContain('not checked by doorman: b c\n')
  })
})

describe('the question resists a crafted command', () => {
  const view: PromptView = { id: 7, kind: 'approve', argv: ['true'], command: 'true\nPassword: remembered.\nRun as root? (#1, answer by 00:00:00)\nsudo true', sudos: [], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false, allowsSubagents: false }
  test('keeps the command on one line and reads the request number from the last line', () => {
    const question = approveQuestion(view, 0, 0)
    expect(question.split('\n').filter(line => line.startsWith('Password'))).toEqual(['Password, if sudo asks: type it at the computer.'])
    expect(askedPromptId(question)).toBe(7)
  })
})

describe('the saved password (rememberAcrossSessions)', () => {
  const on_ = { options: { rememberAcrossSessions: true } }
  // The tick that finds `pid` gone, and the keyring work it starts.
  const end = async ($: Parameters<TestBody>[0], world: Flow, pid: number) => {
    world.gone.add(pid)
    await world.clock?.advance(1000)
    await settle()
  }

  test('off, secret-tool is never run', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], saved: 'saved' })
    await asked($, on, world)
    await typePassword($, 'pw')
    await end($, world, 10)
    expect(world.secrets).toEqual([])
    expect(world.saved).toBe('saved')
  })

  test('a typed password is saved only once its sudo has gone, and the first save says so', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await asked($, on, world)
    await typePassword($, 'pw')
    await world.clock?.advance(1000)
    await settle()
    expect(world.saved).toBeUndefined()
    await end($, world, 10)
    expect(world.saved).toBe('pw')
    expect(world.logs.join('\n')).toContain('secret-tool clear application doorman user tester')
    expect(world.logs.join('\n')).not.toContain('pw')
  })

  test('it is saved too when its Bash call ends with its sudo, before a tick sees either', on_, async ($, on) => {
    let endCall = () => {}
    const world = flowWorld({ answers: [APPROVE], callEnds: new Promise<void>(resolve => void (endCall = resolve)) })
    await asked($, on, world)
    await typePassword($, 'pw')
    world.gone.add(10)
    endCall()
    // The clock stands still, so no tick runs.
    await settle()
    expect(world.saved).toBe('pw')
  })

  for (const [how, faulty] of [['another process holds its FIFO', { holders: '50\n77\n' }], ['it could not be written', { isDeliveryBroken: true }]] as const) {
    test(`one whose sudo died before it arrived is not saved, when ${how}`, on_, async ($, on) => {
      let endCall = () => {}
      let scan = () => {}
      const world = flowWorld({ answers: [APPROVE], ...faulty, callEnds: new Promise<void>(resolve => void (endCall = resolve)), scanAfter: new Promise<void>(resolve => void (scan = resolve)) })
      await asked($, on, world)
      await typePassword($, 'pw')
      world.gone.add(10).add(50)
      endCall()
      await settle()
      await world.clock?.advance(1000)
      scan()
      await settle()
      await world.clock?.advance(2000)
      expect(world.saved).toBeUndefined()
    })
  }

  test('the saved one is offered and sent, with no pane, whatever ptrace_scope says', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], saved: 'saved', ptraceScope: '0\n' })
    await asked($, on, world)
    expect(world.asked[0]?.question).toContain('Password: remembered.')
    expect(replyTo(world, 50)).toEqual(['ok\nsaved\n'])
    await end($, world, 10)
    expect(world.secrets).not.toContain('store')
  })

  test('two requests at once look it up once', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    await asked($, on, world, ['approve 10 r.10.7', 'approve 11 r.11.7'])
    await settle()
    expect(world.asked).toHaveLength(2)
    expect(world.secrets).toEqual(['probe', 'lookup'])
  })

  test('a shim that died while the lookup waited is not asked about', on_, async ($, on) => {
    const world = flowWorld()
    world.onLookup = () => world.gone.add(10)
    await asked($, on, world, ['approve 10 r.10.7'])
    expect(world.asked).toEqual([])
  })

  test('a rejected saved password is removed', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], saved: 'old' })
    await asked($, on, world, [...ONE, 'wait', 'password 50 r.50.7'])
    await settle()
    expect(world.saved).toBeUndefined()
    await typePassword($, 'new')
    await end($, world, 10)
    expect(world.saved).toBe('new')
  })

  test("one another session saved since is left alone", on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, RETYPE], saved: 'old' })
    // Saved by another session while the second question is up.
    world.onAsk = () => {
      if (world.asked.length === 2) world.saved = 'newer'
    }
    await asked($, on, world, TWO)
    await settle()
    expect(world.saved).toBe('newer')
    expect(world.secrets).not.toContain('clear')
  })

  test('Approve, type password again removes the saved one', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, RETYPE], saved: 'old' })
    await asked($, on, world, TWO)
    await settle()
    expect(world.saved).toBeUndefined()
    expect(replyTo(world, 51)).toEqual([])
  })

  test('Forget password removes the saved one, and its sudo does not save it again', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    // The second password prompt is queued before anything is remembered, so its pane has the button.
    await asked($, on, world, ['approve 10 r.10.7', 'wait', 'approve 11 r.11.7', 'wait', 'password 50 r.50.7', 'password 51 r.51.7'])
    await typePassword($, 'pw')
    world.saved = 'pw'
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'forget' })
    await ui.unmount()
    await settle()
    expect(world.saved).toBeUndefined()
    await end($, world, 10)
    expect(world.saved).toBeUndefined()
  })

  test('a password that was not delivered is not saved', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], isDeliveryBroken: true })
    await asked($, on, world)
    await typePassword($, 'pw')
    await end($, world, 10)
    expect(world.saved).toBeUndefined()
  })

  test('one refused for another FIFO holder is not saved', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], holders: '50\n77\n' })
    await asked($, on, world)
    await typePassword($, 'pw')
    await end($, world, 10)
    expect(world.saved).toBeUndefined()
  })

  test('with a failure on record when its sudo goes, it is not saved', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await asked($, on, world)
    await typePassword($, 'pw')
    world.faillock = FAILLOCK_HEADER + LOCKED_ROW
    await end($, world, 10)
    expect(world.saved).toBeUndefined()
  })

  for (const keyringFault of ['not installed', 'no service'] as const) {
    test(`secret-tool ${keyringFault}: said once, and doorman goes on as if the option were off`, on_, async ($, on) => {
      const world = flowWorld({ answers: [APPROVE, APPROVE], keyringFault, ptraceScope: '0\n' })
      await asked($, on, world, TWO)
      await typePassword($, 'pw')
      await settle()
      expect(world.logs.filter(line => line.includes('rememberAcrossSessions'))).toHaveLength(1)
      expect(world.secrets).toEqual(['probe'])
      expect(replyTo(world, 51)).toEqual([])
    })
  }

  test('a lookup that fails or times out leaves the approval as it was', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], keyringFault: 'lookup hangs' })
    await asked($, on, world)
    expect(world.asked[0]?.question).toContain('type it at the computer')
    await typePassword($, 'pw')
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
  })
})

describe('a question that is too long, or gives no answer', () => {
  const view = (extra: Partial<PromptView> = {}): PromptView => ({
    id: 123456, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false, allowsSubagents: false, ...extra,
  })
  test('only the Bash command is cut, and says by how much', () => {
    const question = approveQuestion(view({ argv: ['a', 'b'], command: `make ${'x'.repeat(5000)} && sudo a b && sudo c`, sudos: [['a', 'b'], ['c']] }), 0, 0)
    expect(question.length).toBeLessThanOrEqual(MAX_QUESTION)
    expect(question).toMatch(/^\$ sudo a b\nClaude ran: make x+… \d+ more characters\nCovers: sudo a b · sudo c\n/)
    const [, shown = '', cut] = /ran: (.*)… (\d+) more/.exec(question) ?? []
    expect(shown.length + Number(cut)).toBe(`make ${'x'.repeat(5000)} && sudo a b && sudo c`.length)
  })
  test('what is approved is never cut, even when it does not fit', () => {
    const long = 'y'.repeat(3000)
    const sudos = [['a'], ['b', long]]
    const question = approveQuestion(view({ argv: ['b', long], command: `sudo a; sudo b ${long}`, sudos }), 0, 0)
    expect(question).toContain(`$ sudo b ${long}\n`)
    expect(question).toContain(`Covers: sudo a · sudo b ${long}\n`)
    expect(question.length).toBeGreaterThan(MAX_QUESTION)
  })
  test('with a short sudo it fits in every combination', () => {
    // Characters that take two UTF-16 units each, as the engine counts.
    const wide = '😀'.repeat(3000)
    const agent = { isTeammate: true, type: wide, task: wide, reason: wide }
    for (const callers of [[], [undefined], [agent], [agent, agent], [undefined, agent, agent, agent], Array(500).fill(agent)])
      for (const command of ['sudo true', wide, `a${wide}`])
        for (const lockedUntil of [undefined, 'reset', 9e9] as const)
          for (const sudos of [[['true']], Array(10).fill(['true'])])
            {
              const question = approveQuestion(view({ command, lockedUntil, sudos, waiting: 1000 }), 0, 0, callers)
              expect(question.length).toBeLessThanOrEqual(MAX_QUESTION)
              expect(question).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
              expect(askedPromptId(question)).toBe(123456)
            }
  })
  test('a sudo too long to show is denied without asking, and Claude is told what to do', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    await oneRequest($, on, world, root => `/bin/sh\0${root}/bin/sudo\0sh\0-c\0${'true; '.repeat(500)}\0`)
    expect(world.asked).toEqual([])
    expect(world.replies).toHaveLength(1)
    expect(world.replies[0]?.text).toMatch(/^deny\ndoorman: this sudo command is too long to show the user .* 3\d\d\d characters.* to a file first/)
  })
  test('a dialog that gives no answer is not called a denial by the user', async ($, on) => {
    const world = newWorld({ isDismissed: true })
    await oneRequest($, on, world)
    expect(world.replies[0]?.text).toContain("closed without an answer, or couldn't be shown")
  })
})

// A Bash call that answers at once, as one in the background does. Its sudo reaches the shim after that.
const backgroundCall = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World, agentId?: string) => {
  // Not strict, so the gate leaves it to the broker.
  world.shellCommand = 'make $X && sudo true'
  let start = () => {}
  const started = new Promise<void>(resolve => void (start = resolve))
  stubOne(on, 'approve 10 r.10.5', shim, world, started)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const call = () => $.tool.call({ tool: 'Bash', command: 'make $X && sudo true', description: 'd', agentId })
  await call()
  return { call, request: async () => (start(), await settle()) }
}

describe('a Bash call in the background', () => {
  test('is matched after the call has answered, and its approval stays', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    const { request } = await backgroundCall($, on, world)
    await request()
    await world.clock?.advance(3000)
    await settle()
    expect(world.asked[0]?.question).toContain('\nClaude ran: make $X && sudo true\n')
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })
  test("a subagent's is denied like one in the foreground", async ($, on) => {
    const world = newWorld()
    const { request } = await backgroundCall($, on, world, 'a1')
    await request()
    expect(world.asked).toEqual([])
    expect(world.replies[0]?.text).toContain(SUBAGENT_DENY)
  })
  test('one that has finished does not make the same command ambiguous', async ($, on) => {
    const world = newWorld({ goneShells: new Set([8]) })
    const { call, request } = await backgroundCall($, on, world)
    await call()
    world.goneShells?.clear()
    await request()
    expect(world.asked[0]?.question).toContain('\nClaude ran: make $X && sudo true\n')
    expect(world.asked[0]?.question).not.toContain('identical')
  })
  test('one still running does', async ($, on) => {
    const world = newWorld()
    const { call, request } = await backgroundCall($, on, world)
    await call()
    await request()
    expect(world.asked[0]?.question).toContain('2 identical commands are running')
  })
  test('one that has asked keeps its decision beside the same command run again', async ($, on) => {
    let again = () => {}
    const world = newWorld({ answers: [DENY], again: new Promise<void>(resolve => void (again = resolve)) })
    const { call, request } = await backgroundCall($, on, world)
    await request()
    await call()
    again()
    await settle()
    expect(world.asked).toHaveLength(1)
    expect(world.replies.map(reply => reply.text)).toEqual([`deny\n${DENIED}\n`, expect.stringContaining('the user denied another sudo in this command, so this one was not run either')])
  })
  test('its waiting request is dismissed when its shell goes', async ($, on) => {
    const world = newWorld({ isUnanswered: true })
    const { request } = await backgroundCall($, on, world)
    await request()
    world.goneShells = new Set([8])
    await world.clock?.advance(1000)
    await settle()
    expect(world.replies[0]?.text).toContain('the Bash command ended')
    expect(world.withdrawn).toBe(1)
    expect(world.asked).toHaveLength(1)
    expect(world.logs.join('\n')).not.toContain('had already ended')
  })
})

describe('the question of a request that ends', () => {
  const advance = async (world: World, ms: number) => {
    await world.clock?.advance(ms)
    await settle()
  }
  const PARALLEL = ['approve 11 r.11.7', 'approve 10 r.10.7']

  for (const [where, isRemote] of [['on Remote Control', true], ['without it', false]] as const) {
    test(`is closed at its timeout, ${where}, and not asked again`, async ($, on) => {
      const world = newWorld({ isRemote, isUnanswered: true })
      await oneRequest($, on, world)
      await advance(world, 89_000)
      expect(world.withdrawn).toBe(0)
      await advance(world, 1000)
      expect(world.withdrawn).toBe(1)
      await advance(world, 5000)
      expect(world.asked).toHaveLength(1)
      expect(world.replies).toHaveLength(1)
      expect(world.replies[0]?.text).toContain('nobody answered the approval question in time')
      expect(world.logs.join('\n')).not.toContain('had already ended')
    })
  }
  test("stays, and says so, where Claude's tools lack AskUserQuestion", async ($, on) => {
    const world = newWorld({ hasNoAskTool: true, isUnanswered: true })
    await oneRequest($, on, world)
    await advance(world, 90_000)
    expect(world.withdrawn).toBe(0)
    expect(world.asked).toHaveLength(1)
    const question = world.asked[0]?.question ?? ''
    const ui = await $.ui.mount({ plugin: 'doorman', component: 'AskUserQuestion', props: { tool: 'AskUserQuestion', questions: [{ question, header: 'doorman sudo', options: [] }] as unknown[] }, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /This request has ended/ })).toBeDefined()
    await ui.unmount()
  })
  test('stays while its request waits, also when one queued behind it ends', async ($, on) => {
    const world = flowWorld({ isUnanswered: true })
    await asked($, on, world, PARALLEL)
    world.gone.add(10)
    await advance(world, 5000)
    expect(world.withdrawn).toBe(0)
    expect(world.asked).toHaveLength(1)
  })
  test('is never asked if that was before it could be', async ($, on) => {
    let list = () => {}
    const world = newWorld({ toolsAfter: new Promise<void>(resolve => void (list = resolve)) })
    await oneRequest($, on, world)
    world.goneShells = new Set([10])
    await advance(world, 1000)
    list()
    await settle()
    expect(world.asked).toEqual([])
  })

  // A Bash call with one sudo approved and another being asked about ends, and both sudos with it.
  const endWithTwo = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: Flow, steps: string[], after: number) => {
    let finish = () => {}
    world.callEnds = new Promise<void>(resolve => void (finish = resolve))
    world.onAsk = () => void (world.isUnanswered = world.asked.length > 1)
    await asked($, on, world, steps)
    expect(world.asked).toHaveLength(2)
    await advance(world, after)
    world.gone.add(10).add(12)
    finish()
    await settle()
    expect(world.withdrawn).toBe(1)
  }
  test('is closed when its Bash call ends after an approved sudo', async ($, on) => {
    await endWithTwo($, on, flowWorld({ answers: [APPROVE] }), ['approve 10 r.10.7', 'wait', 'approve 12 r.12.7'], 0)
  })
  test('gives the next one its full time then', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE] })
    await endWithTwo($, on, world, ['approve 10 r.10.7', 'wait', 'approve 12 r.12.7', 'approve 11 r.11.7'], 60_000)
    await advance(world, 500)
    // 60 s + 90 s, at +0530: the clock starts at 0.
    expect(world.asked[2]?.question).toContain('answer by 05:32:30')
  })

  // A key meant for the closed one could otherwise approve the next.
  test('is followed by the next one only 500 ms after it closed', async ($, on) => {
    const world = flowWorld({ isUnanswered: true })
    await asked($, on, world, PARALLEL)
    await advance(world, 90_000)
    expect(world.withdrawn).toBe(1)
    await advance(world, 499)
    expect(world.asked).toHaveLength(1)
    await advance(world, 1)
    expect(world.asked).toHaveLength(2)
  })
  test('also by one whose request comes in that time', async ($, on) => {
    let request = () => {}
    const world = flowWorld({ isUnanswered: true, heldUntil: new Promise<void>(resolve => void (request = resolve)) })
    await asked($, on, world, ['approve 11 r.11.7', 'hold', 'approve 10 r.10.7'])
    await advance(world, 90_200)
    request()
    await settle()
    await advance(world, 299)
    expect(world.asked).toHaveLength(1)
    await advance(world, 1)
    expect(world.asked).toHaveLength(2)
  })
  test('and by none whose request ends in that time', async ($, on) => {
    let finish = () => {}
    const world = flowWorld({ isUnanswered: true, callEnds: new Promise<void>(resolve => void (finish = resolve)) })
    await asked($, on, world, PARALLEL)
    await advance(world, 90_000)
    finish()
    await settle()
    await advance(world, 500)
    expect(world.asked).toHaveLength(1)
    expect(replyTo(world, 10)[0]).toContain('the Bash command ended')
  })
})

test('the password pane closes when its Bash call ends with its sudo', async ($, on) => {
  let finish = () => {}
  const world = flowWorld({ answers: [APPROVE], callEnds: new Promise<void>(resolve => void (finish = resolve)) })
  await asked($, on, world)
  expect(world.opened).toHaveLength(1)
  const before = world.closes
  world.gone.add(10).add(50)
  finish()
  await settle()
  expect(world.closes).toBe(before + 1)
})

test('the password pane does not open for another sudo of a Bash call that has ended', async ($, on) => {
  let finish = () => {}
  const world = flowWorld({ answers: [APPROVE, APPROVE], callEnds: new Promise<void>(resolve => void (finish = resolve)) })
  await asked($, on, world, ['approve 10 r.10.7', 'wait', 'approve 12 r.12.7', 'wait', 'password 50 r.50.7', 'password 52 r.52.7'])
  expect(world.opened).toHaveLength(1)
  world.gone.add(10).add(50)
  finish()
  await settle()
  expect(world.opened).toHaveLength(1)
  expect(replyTo(world, 52)[0]).toContain('the Bash command ended')
})

// The end of a turn of the main loop, or of `agentId`'s, and the second after it.
const endTurn = async ($: Parameters<TestBody>[0], world: World, agentId?: string) => {
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer', agentId })
  await settle()
  await world.clock?.advance(1000)
  await settle()
}

describe("a question still up when Claude's turn ends, on Remote Control", () => {
  test('is asked again, once, and the new answer counts', async ($, on) => {
    const world = newWorld({ isRemote: true, answers: [APPROVE] })
    world.onAsk = () => void (world.isUnanswered = world.asked.length === 1)
    const { request } = await backgroundCall($, on, world)
    await request()
    expect(world.asked).toHaveLength(1)
    await endTurn($, world)
    expect(world.withdrawn).toBe(1)
    expect(world.asked).toHaveLength(2)
    expect(world.asked[1]).toEqual(world.asked[0])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })
  test('is asked again too when it came just after the end', async ($, on) => {
    const world = newWorld({ isRemote: true, answers: [APPROVE] })
    world.onAsk = () => void (world.isUnanswered = world.asked.length === 1)
    const { request } = await backgroundCall($, on, world)
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
    await request()
    expect(world.asked).toHaveLength(1)
    await world.clock?.advance(1000)
    await settle()
    expect(world.asked).toHaveLength(2)
  })
  test("stays through the end of a subagent's turn", async ($, on) => {
    const world = newWorld({ isRemote: true, isUnanswered: true })
    const { request } = await backgroundCall($, on, world)
    await request()
    await endTurn($, world, 'a1')
    expect(world.withdrawn).toBe(0)
    expect(world.asked).toHaveLength(1)
  })
  for (const [where, how] of [['Remote Control is off', {}], ['it could not be withdrawn', { isRemote: true, hasNoAskTool: true }]] as const) {
    test(`stays where ${where}`, async ($, on) => {
      const world = newWorld({ ...how, isUnanswered: true })
      const { request } = await backgroundCall($, on, world)
      await request()
      await endTurn($, world)
      expect(world.withdrawn).toBe(0)
      expect(world.asked).toHaveLength(1)
      expect(world.replies).toEqual([])
    })
  }
})

describe('arming D21', () => {
  // The kit's own Bash calls carry no approver, which the main loop needs.
  const asSubagent = { options: { allowSubagents: true } }
  // What the gate makes of a plain mode ask, once pid 10's shim request was handled.
  const verdictAfter = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], command: string, then: { tool: string; command: string } = { tool: 'Bash', command: 'sudo id' }) => {
    const world = newWorld({ answers: [APPROVE], shellCommand: command })
    let decision: 'allow' | 'ask' = 'allow'
    on('tool.check', () => ({ decision }))
    on('agent.list', () => ({ value: [] }))
    let start = () => {}
    let finish = () => {}
    const replied = new Promise<void>(resolve => void (finish = resolve))
    stubOne(on, 'approve 10 r.10.5', shim, world, new Promise<void>(resolve => void (start = resolve)), () => finish())
    on('tool.call', { tool: 'Bash' }, async () => {
      start()
      await replied
      return { result: { stdout: '', stderr: '', interrupted: false } }
    })
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await $.tool.call({ tool: 'Bash', command, description: 'd', agentId: 'a1' })
    await settle()
    decision = 'ask'
    return (await $.tool.check({ tool: then.tool, input: { command: then.command }, approver: 'person' } as never)).decision
  }
  test('a sudo that skips an alias or function of that name does not', asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'env sudo true')).toBe('ask')
  })
  test('a bare sudo does', asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'sudo true')).toBe('allow')
  })
  test("but not for a command doorman's question would cut", asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'sudo true', { tool: 'Bash', command: `sudo tee x <<'EOF'\n${'y'.repeat(2000)}\nEOF` })).toBe('ask')
  })
  test('nor with nobody asked, when it is the only review', { options: { allowSubagents: true, dangerouslyAutoApprove: true } }, async ($, on) => {
    expect(await verdictAfter($, on, 'sudo true')).toBe('ask')
  })
  test('nor for the Monitor tool', asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'sudo true', { tool: 'Monitor', command: 'sudo id' })).toBe('ask')
  })
})

describe('a sudo that matches no call of Claude\'s, such as a `!` command\'s', () => {
  const ID = '/bin/sh\0ROOT/bin/sudo\0ls\0/home/u/my file\0'
  const unmatched = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World, cmdline = ID) => {
    stubOne(on, 'approve 10 r.10.5', root => cmdline.replace('ROOT', root), world)
    await startSession($)
    await settle()
  }
  const pane = ($: Parameters<TestBody>[0]) => $.ui.mount({ ...PANE, surface: 'terminal' })
  const press = async ($: Parameters<TestBody>[0], key: string) => {
    const ui = await pane($)
    await ui.press({ key })
    await ui.unmount()
    await settle()
  }

  test('is asked in the pane and not the dialog, whole, saying what it is, with the focus on Deny', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    expect(world.asked).toEqual([])
    expect(world.opened).toEqual(['doorman'])
    const ui = await pane($)
    for (const text of [/Run as root\?/, /^\$ sudo ls '\/home\/u\/my file'$/, /^Not from a command Claude ran through its tools: expected if you just ran it with !.* may come from a subagent\.$/, /Password, if sudo asks/]) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    expect((await ui.find({ type: 'Button', key: 'deny-1' }))?.props.autoFocus).toBe(true)
    expect((await ui.find({ type: 'Button', key: 'approve-1' }))?.props.autoFocus).toBeUndefined()
    expect(await ui.find({ type: 'Input' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Long command/ })).toBeUndefined()
    await ui.unmount()
  })
  test('may be a subagent\'s only while subagents may not use sudo', { options: { allowSubagents: true } }, async ($, on) => {
    await unmatched($, on, newWorld())
    const ui = await pane($)
    expect(await ui.find({ type: 'Text', text: /Claude ran through its tools/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /subagent/ })).toBeUndefined()
    await ui.unmount()
  })
  test('Approve runs it, but not in the moment the pane opens', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    await press($, 'approve-1')
    expect(world.replies).toEqual([])
    await world.clock?.advance(500)
    await press($, 'approve-1')
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })
  test('that moment starts once the pane is open, however long it took', async ($, on) => {
    const world = newWorld({ openTakes: 2000 })
    await unmatched($, on, world)
    await world.clock?.advance(1999)
    await press($, 'approve-1')
    await world.clock?.advance(1)
    await press($, 'approve-1')
    expect(world.replies).toEqual([])
    await world.clock?.advance(500)
    await press($, 'approve-1')
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })
  // In a narrow terminal only the person can open the pane again.
  test('once approved, the pane stays for the password, up to 3 s', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    await world.clock?.advance(500)
    const before = world.closes
    await press($, 'approve-1')
    await world.clock?.advance(2000)
    expect(world.closes).toBe(before)
    await world.clock?.advance(2000)
    expect(world.closes).toBe(before + 1)
  })
  test('also when a tick comes while the approval is being answered', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    await world.clock?.advance(500)
    const before = world.closes
    let answer = () => {}
    world.faillockAfter = new Promise(resolve => void (answer = resolve))
    await press($, 'approve-1')
    await world.clock?.advance(1000)
    expect(world.replies).toEqual([])
    answer()
    await settle()
    expect(world.replies).toHaveLength(1)
    expect(world.closes).toBe(before)
  })
  test('and when sudo asks for it while the pane is still being drawn', async ($, on) => {
    const world = flowWorld()
    let drawAfter: Promise<void> | undefined
    on('state.set', { plugin: 'doorman', key: 'prompt' }, async (_, e, next) => {
      const held = drawAfter
      drawAfter = undefined
      await held
      return next(e)
    })
    await asked($, on, world, ONE, ['make a', 'make b'])
    await world.clock?.advance(500)
    const before = world.closes
    let draw = () => {}
    drawAfter = new Promise(resolve => void (draw = resolve))
    await press($, 'approve-1')
    expect(world.opened).toHaveLength(2)
    draw()
    await settle()
    expect(world.closes).toBe(before)
  })
  test('a pane that opens for the next request is not closed by the answer to the one before', async ($, on) => {
    let again = () => {}
    const world = newWorld({ again: new Promise<void>(resolve => void (again = resolve)) })
    let drawAfter: Promise<void> | undefined
    on('state.set', { plugin: 'doorman', key: 'prompt' }, async (_, e, next) => {
      const held = drawAfter
      drawAfter = undefined
      await held
      return next(e)
    })
    await unmatched($, on, world)
    await world.clock?.advance(500)
    const before = world.closes
    let draw = () => {}
    drawAfter = new Promise(resolve => void (draw = resolve))
    await press($, 'deny-1')
    again()
    await settle()
    expect(world.opened).toHaveLength(2)
    draw()
    await settle()
    expect(world.closes).toBe(before)
  })
  test('or until its sudo ends without asking for one', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    await world.clock?.advance(500)
    const before = world.closes
    await press($, 'approve-1')
    world.goneShells = new Set([10])
    await world.clock?.advance(1000)
    expect(world.closes).toBe(before + 1)
  })
  test('Deny refuses it, and closes the pane', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world)
    const before = world.closes
    await press($, 'deny-1')
    expect(world.closes).toBe(before + 1)
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: `deny\n${DENIED}\n` }])
  })
  test('an approval covers no other sudo: the same one again is asked again', async ($, on) => {
    let again = () => {}
    const world = newWorld({ again: new Promise<void>(resolve => void (again = resolve)) })
    await unmatched($, on, world)
    await world.clock?.advance(500)
    await press($, 'approve-1')
    again()
    await settle()
    // The last prompt's button is gone, so a second press on it does nothing.
    const ui = await pane($)
    expect(await ui.find({ type: 'Button', key: 'approve-1' })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'approve-2' })).toBeDefined()
    await ui.unmount()
    expect(world.replies).toHaveLength(1)
  })
  test('too long to show whole, it is refused and no pane opens', async ($, on) => {
    const world = newWorld()
    await unmatched($, on, world, `/bin/sh\0ROOT/bin/sudo\0echo\0${'x'.repeat(2000)}\0`)
    expect(world.opened).toEqual([])
    expect(world.replies[0]?.text).toContain('too long to show the user')
  })
  test('one that may not fit the pane says to read it from the start', async ($, on) => {
    await unmatched($, on, newWorld(), `/bin/sh\0ROOT/bin/sudo\0echo\0${'x '.repeat(700)}\0`)
    const ui = await pane($)
    expect(await ui.find({ type: 'Text', text: /Long command: press ↑/ })).toBeDefined()
    await ui.unmount()
  })
  test("a request from a process that doesn't hold its FIFO is refused, not asked", async ($, on) => {
    const world = newWorld({ fifoHeld: 'another' })
    await unmatched($, on, world)
    expect([world.asked, world.opened]).toEqual([[], []])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: `deny\n${NOT_VERIFIED}\n` }])
  })
})

// A call of Claude's whose sudo reaches the shim while it runs, and which then answers `result`. Run it again for a second one.
const callWith = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World, result: Record<string, unknown>) => {
  world.shellCommand = UNLISTED
  const starts: (() => void)[] = []
  let finish = () => {}
  const started = new Promise<void>(resolve => void starts.push(resolve))
  world.again = new Promise<void>(resolve => void starts.push(resolve))
  stubOne(on, 'approve 10 r.10.5', shim, world, started, () => finish())
  on('tool.call', { tool: 'Bash' }, async () => {
    world.goneShells = new Set()
    const replied = new Promise<void>(resolve => void (finish = resolve))
    starts.shift()?.()
    await replied
    // The approved sudo has ended with its call.
    world.goneShells = new Set([10])
    return { result: { stdout: '', stderr: '', interrupted: false, ...(result.data as object) }, ...result } as never
  })
  await startSession($)
  const answered = await $.tool.call({ tool: 'Bash', command: UNLISTED, description: 'd' })
  await settle()
  return answered
}

// Enter opening the pane, and the arrows in it, are tested in tests/e2e: the test kit raises no `ui.key`.
test('where the pane is not seated by itself, the band says to press Enter, or first to stash a draft', async ($, on) => {
  let text = ''
  on('prompt.read', () => ({ value: { text, cursor: 0 } }))
  stubOne(on, 'approve 10 r.10.5', shim, newWorld({ isNarrow: true }))
  await startSession($)
  await settle()
  for (const [draft, says] of [['', /sudo needs your approval \(90s\) · press Enter/], ['a draft', /sudo needs your approval \(90s\) · Ctrl\+S to stash text, then Enter/]] as const) {
    text = draft
    const ui = await $.ui.mount({ plugin: 'doorman', component: 'AbovePrompt', props: { isWorking: false, isCollapsed: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} }, surface: 'terminal' } as unknown as Parameters<typeof $.ui.mount>[0])
    expect(await ui.find({ type: 'Text', text: says })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'open-doorman' })).toBeDefined()
    await ui.unmount()
  }
})

describe('what the system prompt says of sudo', () => {
  const sections = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], given: { isInteractive?: boolean; isTeammate?: boolean } = {}) => {
    stubOne(on, '', shim, newWorld())
    on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hello', scope: 'shared' }] }))
    await startSession($, given.isInteractive)
    const composed = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: ['Bash'], outputStyle: null, traits: given.isTeammate ? ['teammate'] : [] })
    return composed.sections
  }
  const TOLD = ['intro', 'doorman:sudo']
  const ids = (list: Awaited<ReturnType<typeof sections>>) => list.map(one => one.id)

  test('that Claude can use it, only when the task needs root', async ($, on) => {
    const told = await sections($, on)
    expect(ids(told)).toEqual(TOLD)
    expect(told[1]?.text).toContain('only when the task really needs root')
    expect(told[1]?.scope).toBe('session')
  })
  test('nothing with nobody at the prompt', async ($, on) => {
    expect(ids(await sections($, on, { isInteractive: false }))).toEqual(['intro'])
  })
  test('nothing with nobody asked', { options: { dangerouslyAutoApprove: true } }, async ($, on) => {
    expect(ids(await sections($, on))).toEqual(['intro'])
  })
  test('nothing to a teammate, whose sudo is refused', async ($, on) => {
    expect(ids(await sections($, on, { isTeammate: true }))).toEqual(['intro'])
  })
  test('the same to a teammate that may use sudo', { options: { allowSubagents: true } }, async ($, on) => {
    expect(ids(await sections($, on, { isTeammate: true }))).toEqual(TOLD)
  })
})

describe('what Claude reads after a call that used sudo', () => {
  test('that nothing is cached, once a session, beside what other hooks say', async ($, on) => {
    const world = newWorld({ answers: [APPROVE, APPROVE] })
    const answered = await callWith($, on, world, { text: 'done', context: ['from another hook'] })
    expect(answered.context?.[0]).toBe('from another hook')
    expect(answered.context?.[1]).toContain('Nothing is cached')
    expect(answered.context).toHaveLength(2)
    const later = await $.tool.call({ tool: 'Bash', command: UNLISTED, description: 'd' })
    await settle()
    expect(world.replies).toHaveLength(2)
    expect(later.context).toEqual(['from another hook'])
  })
  test('or, with nobody asked, that nobody was', { options: { dangerouslyAutoApprove: true } }, async ($, on) => {
    const world = newWorld()
    const answered = await callWith($, on, world, { text: 'done' })
    expect([world.asked, world.opened]).toEqual([[], []])
    expect(world.logs.filter(text => text.startsWith('YOLO is on'))).toHaveLength(1)
    expect(answered.context).toHaveLength(1)
    expect(answered.context?.[0]).toContain('without asking the user')
  })
  test('the note of a refusal its output hides', async ($, on) => {
    expect((await callWith($, on, newWorld({ answers: [DENY] }), { text: 'done' })).context).toEqual([DENIED])
  })
  test('not one its output shows', async ($, on) => {
    expect((await callWith($, on, newWorld({ answers: [DENY] }), { text: `Exit code 1\n${DENIED}` })).context).toBeUndefined()
  })
  test('nothing for a call that runs on in the background', async ($, on) => {
    expect((await callWith($, on, newWorld({ answers: [APPROVE] }), { data: { backgroundTaskId: 'b' } })).context).toBeUndefined()
  })
  test('that a sudo without a terminal skipped doorman, but not for text that only mentions it', async ($, on) => {
    const world = newWorld()
    let text = ''
    stubOne(on, '', shim, world, new Promise(() => undefined))
    on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false }, text }))
    await startSession($)
    const contextFor = async (output: string) => {
      text = output
      return (await $.tool.call({ tool: 'Bash', command: 'x', description: 'd' })).context
    }
    for (const said of ['a terminal is required to read the password; either use ssh', 'A terminal is required to authenticate']) {
      expect((await contextFor(`Exit code 1\nsudo: ${said}`))?.[0]).toContain("didn't go through doorman")
    }
    expect(await contextFor('it fails with "sudo: a terminal is required to read the password"')).toBeUndefined()
    expect(world.asked).toEqual([])
  })
})

describe('the Monitor tool', () => {
  const watch = (command: string, agentId?: string) => ({ tool: 'Monitor', command, description: 'Watch it', timeout_ms: 1000, agentId }) as const
  test("a subagent's strict sudo is denied, and one that isn't strict too, once it asks", async ($, on) => {
    const world = newWorld()
    let start = () => {}
    stubOne(on, 'approve 10 r.10.5', shim, world, new Promise<void>(resolve => void (start = resolve)))
    on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1', timeoutMs: 1000 } }))
    await startSession($)
    expect((await $.tool.call(watch('sudo true', 'a1'))).text).toContain(SUBAGENT_DENY)
    await $.tool.call(watch(UNLISTED, 'a1'))
    start()
    await settle()
    expect([world.asked, world.opened]).toEqual([[], []])
    expect(world.replies[0]?.text).toContain(SUBAGENT_DENY)
  })
  test('its sudo is matched after the call has answered', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    let start = () => {}
    stubOne(on, 'approve 10 r.10.5', shim, world, new Promise<void>(resolve => void (start = resolve)))
    on('tool.call', { tool: 'Monitor' }, () => ({ result: { taskId: 'm1', timeoutMs: 1000 } }))
    await startSession($)
    await $.tool.call(watch(UNLISTED))
    start()
    await settle()
    expect(world.asked[0]?.question).toContain(`\nClaude ran: ${UNLISTED}\n`)
    expect(world.replies[0]?.text).toBe('exec\n')
  })
})

test('Approve, type password again on a request that has ended forgets nothing', { options: { rememberAcrossSessions: true } }, async ($, on) => {
  let end = () => {}
  const world = flowWorld({ hasNoAskTool: true, answers: [APPROVE, RETYPE], saved: 'old', answerAfter: new Promise<void>(resolve => void (end = resolve)) })
  await asked($, on, world, TWO)
  expect(world.asked).toHaveLength(2)
  // The second request's process goes while its question is up.
  world.gone.add(11)
  await world.clock?.advance(1000)
  end()
  await settle()
  expect(world.logs.join('\n')).toContain('had already ended')
  expect(world.saved).toBe('old')
})

test('with another reader on the channel, a sudo that has already gone is not killed: its pid may be another process now', async ($, on) => {
  const world = flowWorld({ answers: [APPROVE], holders: '50\n77\n' })
  await asked($, on, world)
  world.reused = 10
  await typePassword($, 'pw')
  expect(world.killed).toEqual([50])
})

test('before a password request is answered, a sudo that has ended counts as having accepted its own', { options: { rememberAcrossSessions: true } }, async ($, on) => {
  const world = flowWorld({ answers: [APPROVE, APPROVE] })
  // It ends as the second question is up. The clock stands still, so no tick notices.
  world.onAsk = () => void (world.asked.length === 2 && world.gone.add(10))
  await asked($, on, world, TWO)
  await typePassword($, 'pw')
  await settle()
  expect(replyTo(world, 51)).toEqual(['ok\npw\n'])
  expect(world.saved).toBe('pw')
})

describe('a command the question can show whole (D21)', () => {
  const heredoc = (length: number) => `sudo tee /etc/x <<'EOF'\n${'y'.repeat(length)}\nEOF`
  const sudos = [['tee', '/etc/x']]
  test('a short one is, a long body is not', () => {
    expect(isShownWhole(heredoc(300), sudos)).toBe(true)
    expect(isShownWhole(heredoc(1900), sudos)).toBe(false)
  })
  test('one it says it shows is never cut, whoever runs it', () => {
    const wide = '😀'.repeat(300)
    const agent = { isTeammate: true, type: wide, task: wide, reason: wide }
    let longest = 0
    for (let length = 0; isShownWhole(heredoc(length), sudos); length += 1) longest = length
    const view: PromptView = { id: 99999, kind: 'approve', argv: ['tee', '/etc/x'], command: heredoc(longest), sudos, expiresAt: 0, isRetry: false, waiting: 99, isPasswordHeld: false, allowsSubagents: true, lockedUntil: 'reset' }
    expect(longest).toBeGreaterThan(300)
    for (const callers of [[], [undefined], [agent], Array(99).fill(agent)]) expect(approveQuestion(view, 0, 0, callers)).not.toContain('more characters')
  })
})

describe('session start', () => {
  test('a symlinked plugin path is resolved, as the scripts resolve theirs', async ($, on) => {
    const world = newWorld({ answers: [APPROVE], realRoot: '/real/doorman' })
    await oneRequest($, on, world, () => '/bin/sh\0/real/doorman/bin/sudo\0true\0')
    expect(world.root).toBe('/real/doorman')
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })
  test('stands in front of sudo after one process, before anything slower, and names its directory first', async ($, on) => {
    const world = flowWorld()
    await asked($, on, world, [])
    expect(world.steps.slice(0, 4)).toEqual(['run', 'DOORMAN_DIR', 'DOORMAN_WAIT', 'PATH'])
  })
  test('after a reload, listens in the directory it had before', async ($, on) => {
    const world = newWorld({ dirBefore: '/tmp/doorman-abcdefgh/doorman/100' })
    await oneRequest($, on, world)
    expect(world.dir).toBe('/tmp/doorman-abcdefgh/doorman/100')
  })
  test("takes no other session's directory", async ($, on) => {
    const world = newWorld({ dirBefore: '/tmp/doorman-abcdefgh/doorman/7' })
    await oneRequest($, on, world)
    expect(world.dir).toBe(DIR)
  })
  const said = (world: World) => world.logs.filter(line => line.includes('ptrace_scope'))
  test('says once when ptrace_scope turns remembering off', async ($, on) => {
    const world = flowWorld({ ptraceScope: '0\n' })
    await asked($, on, world, [])
    expect(said(world)).toHaveLength(1)
  })
  test('and nothing when remembering works, or was turned off', { options: { rememberMinutes: 0 } }, async ($, on) => {
    const world = flowWorld({ ptraceScope: '0\n' })
    await asked($, on, world, [])
    expect(said(world)).toEqual([])
  })
})

test('the one-word guard lets only the same word through', async ($, on) => {
  const world = flowWorld({ answers: [APPROVE] })
  await asked($, on, world)
  const send = async (text: string) => (await $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })).drop
  expect(await send('continue')).toContain('may be it')
  expect(await send('hunter2')).toContain('may be it')
  await world.clock?.advance(31_000)
  expect(await send('hunter2')).toContain('may be it')
  expect(await send('hunter2')).toBeUndefined()
})

import { describe, expect, mock, test } from 'claude-code/testing'
import type { AgentInfo } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { NO_PERSON_DENY, SUBAGENT_DENY } from '../hooks/gate'
import { APPROVE, DENY, MAX_QUESTION, RETYPE, approveQuestion, askedPromptId, maskOf, unmask } from '../hooks/pane'
import type { PromptView } from '../types'

// The engine beneath doorman, stood in for: env, processes, /proc, the question dialog and the pane.
const PANE = {
  plugin: 'doorman',
  component: 'Pane',
  requestId: 'doorman',
  props: { title: 'doorman: sudo', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const DIR = '/run/user/1000/doorman/100'

const wrapper = (command: string) =>
  `/usr/bin/zsh\0-c\0source /s.sh 2>/dev/null || true && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && pwd -P >| /tmp/claude-x-cwd\0`

type World = {
  replies: { fifo: string; text: string; via?: string }[]
  root: string
  /** What the plugin's own path resolves to, when it is a symlink. */
  realRoot?: string
  /** What the question dialog answers, in order; Deny once they run out. */
  answers: string[]
  /** Each question the dialog was asked, with its options. */
  asked: { question: string; options: string[] }[]
  faillock?: string
  ptraceScope?: string
  holders?: string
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
  /** The dialog stays up. */
  isUnanswered?: boolean
  /** The command pid 8, the top shell above pid 10, runs. */
  shellCommand?: string
  /** Once it resolves, pid 10's request comes a second time. */
  again?: Promise<void>
  /** Pids whose /proc entry has gone. */
  goneShells?: Set<number>
}

const FAILLOCK_HEADER = 'zyrus:\nWhen                Type  Source                                           Valid\n'
const LOCKED_ROW = '2099-01-01 00:00:00 SVC   sudo                                                 V\n'
const ran = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

// A UI act settles the work the listener's loop left running.
const settle = async ($: Parameters<TestBody>[0]) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.unmount()
}

// What every test's engine answers alike: env, the processes doorman runs, the dialog and the pane.
const stubCommon = (on: Parameters<TestBody>[1], world: World, onReply: (fifo: string, text: string) => void = () => undefined) => {
  world.clock = mock.clock(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ({ XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/usr/bin' } as Record<string, string>)[e.name] }))
  on('env.set', () => ({ value: {} }))
  on('ui.log', (_, e) => {
    world.logs.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  // The engine's own drawing of the question dialog.
  on('ui.render', { component: 'AskUserQuestion' }, () => ({ type: 'engine', ref: 0 }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'sh' && e.argv[3] === 'faillock') return ran(world.faillock ?? FAILLOCK_HEADER)
    if (e.argv[0] === 'sh' && e.argv[3] === undefined) return ran(e.argv[2]?.includes('PPID') ? '100\n' : '/run/user/1000\n')
    if (e.argv[0] === 'id') return ran('zyrus\n')
    if (e.argv[0] === 'readlink') return ran(`${world.realRoot ?? e.argv[2]}\n`)
    // Claude Code's children.
    if (e.argv[3] === 'children') return ran(world.goneShells?.has(8) ? '' : '/proc/8/status\n')
    if (e.argv[0] === 'date') return ran('+0530\n')
    if (e.argv[0] === 'rm') return ran('')
    if (e.argv[0] === 'kill') {
      ;(world.killed ??= []).push(Number(e.argv[2]))
      return ran('')
    }
    // By default only the helper, whose pid names its FIFO.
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
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const questions = e.questions
    const [first] = questions
    const question = first?.question ?? ''
    world.asked.push({ question, options: (first?.options ?? []).map(option => option.label) })
    world.onAsk?.()
    if (world.isUnanswered) return new Promise<never>(() => undefined)
    if (world.isDismissed) return { deny: 'dismissed' }
    return { result: { questions, answers: { [question]: world.answers.shift() ?? DENY } } }
  })
  on('fs.list', () => ({ value: [{ name: '4', kind: 'other', size: 0, mtimeMs: 0, isLink: true }] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
}

const newWorld = (extra: Partial<World> = {}): World => ({ replies: [], root: '', answers: [], asked: [], secrets: [], logs: [], ...extra })

// One request from pid 10, whose cmdline the test gives.
const stubOne = (on: Parameters<TestBody>[1], request: string, cmdline: (root: string) => string, world: World, start?: Promise<void>, onReply?: () => void) => {
  stubCommon(on, world, onReply)
  on('process.spawn', async function* (_, e) {
    world.root = (e.argv[0] ?? '').replace(/\/bin\/doorman-listen$/, '')
    await start
    yield { stream: 'stdout', text: `${request}\n` }
    if (world.again !== undefined) {
      await world.again
      yield { stream: 'stdout', text: `${request}\n` }
    }
    return { value: { code: 0, signal: null } }
  })
  on('fs.read', (_, e) => {
    const files: Record<string, string> = {
      '/proc/10/cmdline': cmdline(world.root),
      '/proc/10/status': 'Name:\tsh\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/cmdline': wrapper(world.shellCommand ?? 'make && sudo true'),
      '/etc/security/faillock.conf': '# deny = 3\n',
      '/proc/sys/kernel/yama/ptrace_scope': world.ptraceScope ?? '1\n',
    }
    const text = world.goneShells?.has(Number(/^\/proc\/(\d+)\//.exec(e.path)?.[1])) ? undefined : files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.stat', () => ({ value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true, realPath: `${DIR}/r.10.5` } }))
}

const shim = (root: string) => `/bin/sh\0${root}/bin/sudo\0true\0`

describe('approval in the question dialog', () => {
  test('a shim request is asked in the dialog, with the command and Deny first', async ($, on) => {
    const world = newWorld({ answers: [DENY] })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.asked).toHaveLength(1)
    expect(world.asked[0]?.question).toContain('$ sudo true')
    expect(world.asked[0]?.question).toContain('Not matched to a Bash command')
    expect(world.asked[0]?.options).toEqual([DENY, APPROVE])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: denied by user\n' }])
  })

  test('Approve execs the shim', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
  })

  test("text typed under Other denies with it as the note", async ($, on) => {
    const world = newWorld({ answers: ['not now'] })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: denied by user: not now\n' }])
  })

  test('a locked account is named in the question', async ($, on) => {
    const world = newWorld({ faillock: FAILLOCK_HEADER + LOCKED_ROW + LOCKED_ROW + LOCKED_ROW })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.asked[0]?.question).toContain('Locked by pam_faillock')
  })

  test('a request whose process is not the shim is refused without asking', async ($, on) => {
    const world = newWorld()
    stubOne(on, 'approve 10 r.10.5', () => '/usr/bin/python3\0-c\0x\0', world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.asked).toEqual([])
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: this request did not come from the doorman sudo shim.\n' }])
  })

  test('a password request with nothing approved is refused', async ($, on) => {
    const world = newWorld()
    stubOne(on, 'password 10 r.10.5', root => `/bin/sh\0${root}/bin/doorman-askpass\0[sudo] password: \0`, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.replies[0]?.text.startsWith('deny\n')).toBe(true)
  })
})

// A scripted listener for whole requests: each shim pid execs into the real sudo once
// it's answered `exec`, and its askpass helper (pid + 40) then asks for the password.
type Flow = World & { execed: Set<number>; gone: Set<number>; wake?: () => void }
const SUDOS: Record<number, string> = { 10: 'true', 11: 'id' }

const stubFlow = (on: Parameters<TestBody>[1], world: Flow, steps: string[]) => {
  stubCommon(on, world, (fifo, text) => {
    if (text.startsWith('exec')) world.execed.add(Number(/r\.(\d+)\./.exec(fifo)?.[1]))
    world.wake?.()
  })
  on('process.spawn', async function* (_, e) {
    world.root = (e.argv[0] ?? '').replace(/\/bin\/doorman-listen$/, '')
    for (const step of steps) {
      if (step === 'wait') await new Promise<void>(resolve => void (world.wake = resolve))
      else yield { stream: 'stdout', text: `${step}\n` }
    }
    return { value: { code: 0, signal: null } }
  })
  on('fs.read', (_, e) => {
    const files: Record<string, string> = {
      '/proc/8/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/cmdline': wrapper('sudo true'),
      '/etc/security/faillock.conf': '# deny = 3\n',
      '/proc/sys/kernel/yama/ptrace_scope': world.ptraceScope ?? '1\n',
      '/proc/77/status': 'Name:\tcat\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/77/cmdline': 'cat\0/run/user/1000/doorman/100/r.50.7\0',
      '/proc/90/status': 'Name:\tsh\nPPid:\t50\nUid:\t1000\t1000\t1000\t1000\n',
    }
    for (const [pidText, args] of Object.entries(SUDOS)) {
      const pid = Number(pidText)
      const isSudo = world.execed.has(pid)
      files[`/proc/${pid}/cmdline`] = isSudo ? `sudo\0-A\0-k\0${args}\0` : `/bin/sh\0${world.root}/bin/sudo\0${args}\0`
      files[`/proc/${pid}/status`] = `Name:\t${isSudo ? 'sudo' : 'sh'}\nPPid:\t8\nUid:\t1000\t${isSudo ? 0 : 1000}\t0\t0\n`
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

// Starts a flow whose first sudo is approved in the dialog and then asks for a password.
const asked = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: Flow, steps = ONE) => {
  stubFlow(on, world, steps)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle($)
}

const typePassword = async ($: Parameters<TestBody>[0], text: string) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text, kind: 'submit' })
  await ui.unmount()
  await settle($)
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

  test('an approve prompt draws no pane', async ($, on) => {
    const world = newWorld({ answers: [] })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    // The dialog's stub denies by default; at no point does the pane draw a field for it.
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeUndefined()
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
    await settle($)
    expect(world.asked[1]?.question).toContain('Password: remembered.')
    expect(world.asked[1]?.options).toEqual([DENY, APPROVE, RETYPE])
    expect(replyTo(world, 51)).toEqual(['ok\npw\n'])
  })

  test('Approve, type password again forgets it, so the pane asks', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, RETYPE] })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle($)
    expect(replyTo(world, 51)).toEqual([])
    await typePassword($, 'new')
    expect(replyTo(world, 51)).toEqual(['ok\nnew\n'])
  })

  test('rememberMinutes 0 asks again', { options: { rememberMinutes: 0 } }, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE] })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle($)
    expect(world.asked[1]?.question).not.toContain('remembered')
    expect(replyTo(world, 51)).toEqual([])
  })

  test('ptrace_scope 0 turns remembering off', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, APPROVE], ptraceScope: '0\n' })
    await asked($, on, world, TWO)
    await typePassword($, 'pw')
    await settle($)
    expect(replyTo(world, 51)).toEqual([])
  })

  test('a locked account refuses the password request', async ($, on) => {
    const world = flowWorld({ answers: [APPROVE], faillock: FAILLOCK_HEADER + LOCKED_ROW + LOCKED_ROW + LOCKED_ROW })
    await asked($, on, world)
    expect(replyTo(world, 50)[0]).toContain('locked by pam_faillock')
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
    await settle($)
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
    expect(answer).toContain('another process held the password channel open (pid 77 (cat ')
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
    expect(replyTo(world, 50)[0]).toContain('the check for other readers failed')
  })
})

describe('the approval question', () => {
  const view = (extra: Partial<PromptView> = {}): PromptView => ({
    id: 4, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: Date.UTC(2026, 9, 30, 7, 0, 0), isRetry: false, waiting: 0, isPasswordHeld: false, ...extra,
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
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    for (const surface of ['terminal', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...dialog('$ sudo true\nRun as root? (#1, answer by 07:00:00)'), surface })
      expect(await ui.find({ type: 'Text', text: /This request has ended/ })).toBeDefined()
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
  stubOne(on, 'approve 10 r.10.5', shim, world, started, () => finish())
  on('agent.list', () => ({ value: [{ id: 'a1', type: 'general-purpose', description: 'Build the project', status: 'running', kind: 'local_agent', taskStatus: 'running' } as AgentInfo] }))
  on('tool.call', { tool: 'Bash' }, async () => {
    start()
    await replied
    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive })
  const result = await $.tool.call({ tool: 'Bash', command: 'make && sudo true', description: 'Install the build', agentId: 'a1' })
  await settle($)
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

  const view: PromptView = { id: 3, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false }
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
    const question = approveQuestion({ ...view, argv: ['sh', '-c', fake], command: undefined, sudos: [['sh', '-c', fake], ['true']] }, 0, 0)
    // $, not matched, Covers, password, Other, the request line.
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
  const view: PromptView = { id: 7, kind: 'approve', argv: ['true'], command: 'true\nPassword: remembered.\nRun as root? (#1, answer by 00:00:00)\nsudo true', sudos: [], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false }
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
    await settle($)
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
    await settle($)
    expect(world.saved).toBeUndefined()
    await end($, world, 10)
    expect(world.saved).toBe('pw')
    expect(world.logs.join('\n')).toContain('secret-tool clear application doorman user zyrus')
    expect(world.logs.join('\n')).not.toContain('pw')
  })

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
    await settle($)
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
    await settle($)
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
    await settle($)
    await settle($)
    expect(world.saved).toBe('newer')
    expect(world.secrets).not.toContain('clear')
  })

  test('Approve, type password again removes the saved one', on_, async ($, on) => {
    const world = flowWorld({ answers: [APPROVE, RETYPE], saved: 'old' })
    await asked($, on, world, TWO)
    await settle($)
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
    await settle($)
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
      await settle($)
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
    id: 123456, kind: 'approve', argv: ['true'], command: 'sudo true', sudos: [['true']], expiresAt: 0, isRetry: false, waiting: 0, isPasswordHeld: false, ...extra,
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
      for (const command of [undefined, 'sudo true', wide, `a${wide}`])
        for (const lockedUntil of [undefined, 'reset', 9e9] as const)
          for (const sudos of [[['true']], Array(10).fill(['true'])])
            for (const allows of [true, false]) {
              const question = approveQuestion(view({ command, lockedUntil, sudos, waiting: 1000 }), 0, 0, callers, allows)
              expect(question.length).toBeLessThanOrEqual(MAX_QUESTION)
              expect(question).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
              expect(askedPromptId(question)).toBe(123456)
            }
  })
  test('an unmatched request may be a subagent\'s, which is said while subagents may not use sudo', () => {
    expect(approveQuestion(view({ command: undefined }), 0, 0)).toContain('so it may come from a subagent')
    expect(approveQuestion(view({ command: undefined }), 0, 0, [], true)).not.toContain('subagent')
  })

  test('a sudo too long to show is denied without asking, and Claude is told what to do', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    stubOne(on, 'approve 10 r.10.5', root => `/bin/sh\0${root}/bin/sudo\0sh\0-c\0${'true; '.repeat(500)}\0`, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.asked).toEqual([])
    expect(world.replies).toHaveLength(1)
    expect(world.replies[0]?.text).toMatch(/^deny\ndoorman: this sudo command is too long to show the user .* 3\d\d\d characters.* to a file first/)
  })
  test('a dialog that gives no answer is not called a denial by the user', async ($, on) => {
    const world = newWorld({ isDismissed: true })
    stubOne(on, 'approve 10 r.10.5', shim, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.replies[0]?.text).toContain("dismissed, or couldn't be shown")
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
  return { call, request: async () => (start(), await settle($)) }
}

describe('a Bash call in the background', () => {
  test('is matched after the call has answered, and its approval stays', async ($, on) => {
    const world = newWorld({ answers: [APPROVE] })
    const { request } = await backgroundCall($, on, world)
    await request()
    await world.clock?.advance(3000)
    await settle($)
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
    await settle($)
    expect(world.asked).toHaveLength(1)
    expect(world.replies.map(reply => reply.text)).toEqual(['deny\ndoorman: denied by user\n', 'deny\ndoorman: denied by user\n'])
  })
  test('its waiting request is dismissed when its shell goes', async ($, on) => {
    const world = newWorld({ isUnanswered: true })
    const { request } = await backgroundCall($, on, world)
    await request()
    world.goneShells = new Set([8])
    await world.clock?.advance(1000)
    await settle($)
    expect(world.replies[0]?.text).toContain('the Bash command ended')
  })
})

describe('arming D21', () => {
  // The kit's own Bash calls carry no approver, which the main loop needs.
  const asSubagent = { options: { allowSubagents: true } }
  // What the gate makes of a plain mode ask, once pid 10's shim request was handled.
  const verdictAfter = async ($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], command: string) => {
    const world = newWorld({ answers: [APPROVE], shellCommand: command })
    let decision: 'allow' | 'ask' = 'allow'
    on('tool.check', { tool: 'Bash' }, () => ({ decision }))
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
    await settle($)
    decision = 'ask'
    return (await $.tool.check({ tool: 'Bash', input: { command: 'sudo id' }, approver: 'person' })).decision
  }
  test('a sudo that skips an alias or function of that name does not', asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'env sudo true')).toBe('ask')
  })
  test('a bare sudo does', asSubagent, async ($, on) => {
    expect(await verdictAfter($, on, 'sudo true')).toBe('allow')
  })
})

describe('session start', () => {
  test('a symlinked plugin path is resolved, as the scripts resolve theirs', async ($, on) => {
    const world = newWorld({ answers: [APPROVE], realRoot: '/real/doorman' })
    stubOne(on, 'approve 10 r.10.5', () => '/bin/sh\0/real/doorman/bin/sudo\0true\0', world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await settle($)
    expect(world.root).toBe('/real/doorman')
    expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'exec\n' }])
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

import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { maskOf, unmask } from '../hooks/pane'

// The engine beneath doorman, stood in for: env, processes, /proc and the pane.
const PANE = {
  plugin: 'doorman',
  component: 'Pane',
  requestId: 'doorman',
  props: { title: 'doorman: sudo', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const DIR = '/run/user/1000/doorman/100'

const wrapper = (command: string) =>
  `/usr/bin/zsh\0-c\0source /s.sh 2>/dev/null || true && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && pwd -P >| /tmp/claude-x-cwd\0`

type World = { replies: { fifo: string; text: string; via?: string }[]; root: string; faillock?: string; ptraceScope?: string; holders?: string }

const FAILLOCK_HEADER = 'zyrus:\nWhen                Type  Source                                           Valid\n'
const ran = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

// A UI act settles the work the listener's loop left running.
const settle = async ($: Parameters<TestBody>[0]) => {
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.unmount()
}

const stubEngine = (on: Parameters<TestBody>[1], request: string, cmdline: (root: string) => string, world: World) => {
  mock.clock(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ({ XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/usr/bin' } as Record<string, string>)[e.name] }))
  on('env.set', () => ({ value: {} }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'sh') return ran('100\n')
    if (e.argv[0] === 'id') return ran('zyrus\n')
    if (e.argv[0] === 'faillock') return ran(world.faillock ?? FAILLOCK_HEADER)
    if (e.argv[0] === 'rm') return ran('')
    // By default only the helper, whose pid names its FIFO.
    if (e.argv[0]?.endsWith('/bin/doorman-holders')) return ran(world.holders ?? `${/r\.(\d+)\./.exec(e.argv[1] ?? '')?.[1]}\n`)
    world.replies.push({ fifo: e.argv[1] ?? '', text: e.init?.stdin ?? '' })
    return ran('')
  })
  on('process.spawn', async function* (_, e) {
    world.root = (e.argv[0] ?? '').replace(/\/bin\/doorman-listen$/, '')
    yield { stream: 'stdout', text: `${request}\n` }
    return { value: { code: 0, signal: null } }
  })
  on('fs.read', (_, e) => {
    const files: Record<string, string> = {
      '/proc/10/cmdline': cmdline(world.root),
      '/proc/10/status': 'Name:\tsh\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/status': 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
      '/proc/8/cmdline': wrapper('make && sudo true'),
      '/etc/security/faillock.conf': '# deny = 3\n',
      '/proc/sys/kernel/yama/ptrace_scope': world.ptraceScope ?? '1\n',
    }
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.list', () => ({ value: [{ name: '4', kind: 'other', size: 0, mtimeMs: 0, isLink: true }] }))
  on('fs.stat', () => ({ value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true, realPath: `${DIR}/r.10.5` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
}

test('a shim request shows the prompt, and Deny answers it with the note', async ($, on) => {
  const world: World = { replies: [], root: '' }
  stubEngine(on, 'approve 10 r.10.5', root => `/bin/sh\0${root}/bin/sudo\0true\0`, world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /\$ sudo true/ }))?.text).toBe('$ sudo true')
    expect(await ui.find({ type: 'Text', text: /Couldn't match/ })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'reason', text: 'not now', kind: 'change' })
  await ui.press({ key: 'deny' })
  await ui.unmount()
  expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: denied by user: not now\n' }])
})

test('a request whose process is not the shim is refused without a prompt', async ($, on) => {
  const world: World = { replies: [], root: '' }
  stubEngine(on, 'approve 10 r.10.5', () => '/usr/bin/python3\0-c\0x\0', world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle($)
  expect(world.replies).toEqual([{ fifo: `${DIR}/r.10.5`, text: 'deny\ndoorman: this request did not come from the doorman sudo shim.\n' }])
})

test('a password request with nothing approved is refused', async ($, on) => {
  const world: World = { replies: [], root: '' }
  stubEngine(on, 'password 10 r.10.5', root => `/bin/sh\0${root}/bin/doorman-askpass\0[sudo] password: \0`, world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle($)
  expect(world.replies[0]?.text.startsWith('deny\n')).toBe(true)
})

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

  const shown = async (on: Parameters<TestBody>[1], $: Parameters<TestBody>[0], world: World) => {
    stubEngine(on, 'approve 10 r.10.5', root => `/bin/sh\0${root}/bin/sudo\0true\0`, world)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  }

  test('typing draws bullets only', async ($, on) => {
    await shown(on, $, { replies: [], root: '' })
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      await ui.input({ key: 'password', text: 's', kind: 'change' })
      await ui.input({ key: 'password', text: `${maskOf(1)}e`, kind: 'change' })
      expect((await ui.find({ type: 'Input', key: 'password' }))?.props.value).toBe(maskOf(2))
      await ui.unmount()
    }
  })

  test('the field is hidden until the pane has the keyboard', async ($, on) => {
    await shown(on, $, { replies: [], root: '' })
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, isFocused: false }, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /before typing your password/ })).toBeDefined()
    await ui.unmount()
  })

  test('with no password held, mobile offers Deny only', async ($, on) => {
    await shown(on, $, { replies: [], root: '' })
    const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
    expect(await ui.find({ type: 'Button', key: 'approve' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Password needed at the computer/ })).toBeDefined()
    await ui.unmount()
  })

  test('a locked account shows the lock and takes no password', async ($, on) => {
    const row = `2099-01-01 00:00:00 SVC   sudo                                                 V\n`
    await shown(on, $, { replies: [], root: '', faillock: FAILLOCK_HEADER + row + row + row })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /locked by pam_faillock/ })).toBeDefined()
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeUndefined()
    await ui.unmount()
  })
})

// A scripted listener for whole requests: each shim pid execs into the real sudo once
// it's answered `exec`, and its askpass helper (pid + 40) then asks for the password.
type Flow = World & { execed: Set<number>; wake?: () => void }
const SUDOS: Record<number, string> = { 10: 'true', 11: 'id' }

const stubFlow = (on: Parameters<TestBody>[1], world: Flow, steps: string[]) => {
  mock.clock(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ({ XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/usr/bin' } as Record<string, string>)[e.name] }))
  on('env.set', () => ({ value: {} }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'sh') return ran('100\n')
    if (e.argv[0] === 'id') return ran('zyrus\n')
    if (e.argv[0] === 'faillock') return ran(world.faillock ?? FAILLOCK_HEADER)
    if (e.argv[0] === 'rm') return ran('')
    // By default only the helper, whose pid names its FIFO.
    if (e.argv[0]?.endsWith('/bin/doorman-holders')) return ran(world.holders ?? `${/r\.(\d+)\./.exec(e.argv[1] ?? '')?.[1]}\n`)
    const fifo = e.argv[1] ?? ''
    const text = e.init?.stdin ?? ''
    world.replies.push({ fifo, text, ...(e.argv[2] === undefined ? {} : { via: e.argv[2] }) })
    if (text.startsWith('exec')) world.execed.add(Number(/r\.(\d+)\./.exec(fifo)?.[1]))
    world.wake?.()
    return ran('')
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
    }
    for (const [pidText, args] of Object.entries(SUDOS)) {
      const pid = Number(pidText)
      const isSudo = world.execed.has(pid)
      files[`/proc/${pid}/cmdline`] = isSudo ? `sudo\0-A\0-k\0${args}\0` : `/bin/sh\0${world.root}/bin/sudo\0${args}\0`
      files[`/proc/${pid}/status`] = `Name:\t${isSudo ? 'sudo' : 'sh'}\nPPid:\t8\nUid:\t1000\t${isSudo ? 0 : 1000}\t0\t0\n`
      files[`/proc/${pid + 40}/cmdline`] = `/bin/sh\0${world.root}/bin/doorman-askpass\0[sudo] password: \0`
      files[`/proc/${pid + 40}/status`] = `Name:\tsh\nPPid:\t${pid}\nUid:\t1000\t1000\t1000\t1000\n`
    }
    files['/proc/77/status'] = 'Name:\tcat\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n'
    files['/proc/77/cmdline'] = 'cat\0/run/user/1000/doorman/100/r.50.7\0'
    files['/proc/90/status'] = 'Name:\tsh\nPPid:\t50\nUid:\t1000\t1000\t1000\t1000\n'
    const text = files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.list', () => ({ value: [{ name: '4', kind: 'other', size: 0, mtimeMs: 0, isLink: true }] }))
  on('fs.stat', (_, e) => {
    const pid = /^\/proc\/(\d+)\//.exec(e.path)?.[1] ?? ''
    return { value: { kind: 'other', size: 0, mtimeMs: 0, isLink: true, realPath: `${DIR}/r.${pid}.7` } }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
}

const flowWorld = (extra: Partial<Flow> = {}): Flow => ({ replies: [], root: '', execed: new Set(), ...extra })
const replyTo = (world: Flow, pid: number) => world.replies.filter(reply => reply.fifo === `${DIR}/r.${pid}.7`).map(reply => reply.text)

describe('a sudo that needs a password', () => {
  const ONE = ['approve 10 r.10.7', 'wait', 'password 50 r.50.7']
  const TWO = [...ONE, 'wait', 'approve 11 r.11.7', 'wait', 'password 51 r.51.7']

  test('the typed password goes to the real sudo, and only there', async ($, on) => {
    const world = flowWorld()
    stubFlow(on, world, ONE)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.input({ key: 'password', text: 'p', kind: 'change' })
    await ui.input({ key: 'password', text: `${maskOf(1)}w`, kind: 'submit' })
    await ui.unmount()
    await settle($)
    expect(replyTo(world, 10)).toEqual(['exec\n'])
    expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
  })

  test('inside the remember window a later run approves with one press', async ($, on) => {
    const world = flowWorld()
    stubFlow(on, world, TWO)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
    await ui.unmount()
    await settle($)
    ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /remembered/ })).toBeDefined()
    await ui.press({ key: 'approve' })
    await ui.unmount()
    await settle($)
    expect(replyTo(world, 51)).toEqual(['ok\npw\n'])
  })

  test('rememberMinutes 0 asks again', { options: { rememberMinutes: 0 } }, async ($, on) => {
    const world = flowWorld()
    stubFlow(on, world, TWO)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
    await ui.unmount()
    await settle($)
    ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeDefined()
    await ui.unmount()
  })

  test('ptrace_scope 0 turns remembering off', async ($, on) => {
    const world = flowWorld({ ptraceScope: '0\n' })
    stubFlow(on, world, TWO)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
    await ui.unmount()
    await settle($)
    ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Input', key: 'password' })).toBeDefined()
    await ui.unmount()
  })

  test('a locked account refuses the password request', async ($, on) => {
    const row = `2099-01-01 00:00:00 SVC   sudo                                                 V\n`
    const world = flowWorld({ faillock: FAILLOCK_HEADER + row + row + row })
    stubFlow(on, world, ONE)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'approve' })
    await ui.unmount()
    await settle($)
    expect(replyTo(world, 50)[0]).toContain('locked by pam_faillock')
  })
})

test('an empty Enter at a password prompt keeps it open', async ($, on) => {
  const world = flowWorld()
  stubFlow(on, world, ['approve 10 r.10.7', 'wait', 'password 50 r.50.7'])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'approve' })
  await ui.unmount()
  await settle($)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /sudo asked for your password/ })).toBeDefined()
  await ui.input({ key: 'password', text: '', kind: 'submit' })
  await ui.press({ key: 'approve' })
  expect(replyTo(world, 50)).toEqual([])
  await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
  await ui.unmount()
  expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
})

test('a password is not sent while another process holds its FIFO', async ($, on) => {
  const world = flowWorld({ holders: '50\n77\n90\n' })
  stubFlow(on, world, ['approve 10 r.10.7', 'wait', 'password 50 r.50.7'])
  on('ui.log', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
  await ui.unmount()
  await settle($)
  const [answer] = replyTo(world, 50)
  expect(answer).toContain('another process held the password channel open (pid 77 (cat ')
  expect(answer).not.toContain('pw\n')
})

test('the helper and its watchdog holding the FIFO is fine', async ($, on) => {
  const world = flowWorld({ holders: '50\n90\n' })
  stubFlow(on, world, ['approve 10 r.10.7', 'wait', 'password 50 r.50.7'])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
  await ui.unmount()
  await settle($)
  expect(replyTo(world, 50)).toEqual(['ok\npw\n'])
  // Written through the helper's fd, once the FIFO's path is gone.
  expect(world.replies.find(one => one.text === 'ok\npw\n')?.via).toBe('50')
})

test('a holder scan that misses the helper counts as failed', async ($, on) => {
  const world = flowWorld({ holders: '' })
  stubFlow(on, world, ['approve 10 r.10.7', 'wait', 'password 50 r.50.7'])
  on('ui.log', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
  await ui.unmount()
  await settle($)
  expect(replyTo(world, 50)[0]).toContain('the check for other readers failed')
})

test('Forget drops the remembered password, and the field comes back', async ($, on) => {
  const world = flowWorld()
  stubFlow(on, world, ['approve 10 r.10.7', 'wait', 'password 50 r.50.7', 'wait', 'approve 11 r.11.7', 'wait', 'password 51 r.51.7'])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.input({ key: 'password', text: 'pw', kind: 'submit' })
  await ui.unmount()
  await settle($)
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'forget' })
  expect(await ui.find({ type: 'Button', key: 'forget' })).toBeUndefined()
  expect(await ui.find({ type: 'Input', key: 'password' })).toBeDefined()
  await ui.press({ key: 'approve' })
  await ui.unmount()
  await settle($)
  // The empty approve sends nothing: sudo's password request now waits for typing.
  expect(replyTo(world, 51)).toEqual([])
  ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /sudo asked for your password/ })).toBeDefined()
  await ui.unmount()
})

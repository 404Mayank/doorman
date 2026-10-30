import { describe, expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { unmask } from '../hooks/pane'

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

type World = { replies: { fifo: string; text: string }[]; root: string; faillock?: string; ptraceScope?: string }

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

test('a password request in M1 is refused: nothing was approved to run', async ($, on) => {
  const world: World = { replies: [], root: '' }
  stubEngine(on, 'password 10 r.10.5', root => `/bin/sh\0${root}/bin/doorman-askpass\0[sudo] password: \0`, world)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle($)
  expect(world.replies[0]?.text.startsWith('deny\n')).toBe(true)
})

describe('the masked password field', () => {
  test('bullets keep what was typed, new text is added, and an edit mid-way starts over', () => {
    expect(unmask('', 'a')).toBe('a')
    expect(unmask('a', '•bc')).toBe('abc')
    expect(unmask('abc', '••')).toBe('ab')
    expect(unmask('abc', '')).toBe('')
    expect(unmask('abc', '•x••')).toBeUndefined()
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
      await ui.input({ key: 'password', text: '•e', kind: 'change' })
      expect((await ui.find({ type: 'Input', key: 'password' }))?.props.value).toBe('••')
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

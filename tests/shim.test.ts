import { describe, expect, test } from 'claude-code/testing'

import { isRealSudo, parseStatus, splitCmdline, topShell } from '../hooks/procs'
import { evalText, matchRuns } from '../hooks/runs'
import { planShim } from '../hooks/shim-plan'

describe('planShim', () => {
  test('invocations that never authenticate pass through', () => {
    for (const args of [[], ['-V'], ['-k'], ['-K'], ['-h'], ['--version'], ['--vers'], ['--help'], ['--reset-timestamp'], ['--remove-timestamp']]) {
      expect(planShim(args)).toEqual({ kind: 'pass' })
    }
  })
  test('-k with a command is an approval, not a pass', () => {
    expect(planShim(['-k', 'true'])).toEqual({ kind: 'approve', drop: [] })
  })
  test('password sources other than doorman are refused', () => {
    for (const args of [['-S', 'true'], ['--stdin', 'true'], ['--std', 'true'], ['-A', 'true'], ['--askpass', 'true'], ['-uroot', '-AS', 'x'], ['-nS', 'x']]) {
      expect(planShim(args).kind).toBe('refuse')
    }
  })
  test('unknown or ambiguous long options are refused', () => {
    expect(planShim(['--nonsense', 'x']).kind).toBe('refuse')
    expect(planShim(['--no', 'x']).kind).toBe('refuse')
  })
  test('-n and --non-interactive are dropped, wherever they stand among the options', () => {
    expect(planShim(['-n', 'true'])).toEqual({ kind: 'approve', drop: [0] })
    expect(planShim(['-u', 'root', '-n', 'true'])).toEqual({ kind: 'approve', drop: [2] })
    expect(planShim(['--non-interactive', '-n', 'true'])).toEqual({ kind: 'approve', drop: [0, 1] })
    expect(planShim(['--non-i', 'true'])).toEqual({ kind: 'approve', drop: [0] })
  })
  test('a -n after the command belongs to the command', () => {
    expect(planShim(['head', '-n', '5', '/etc/shadow'])).toEqual({ kind: 'approve', drop: [] })
  })
  test('-n inside a cluster is refused with a note', () => {
    const plan = planShim(['-nu', 'root', 'true'])
    expect(plan.kind).toBe('refuse')
    expect(plan.kind === 'refuse' && plan.note).toContain('-n')
  })
  test('a -u argument that looks like -n is not dropped', () => {
    expect(planShim(['-u', '-n', 'true'])).toEqual({ kind: 'approve', drop: [] })
  })
})

describe('procs', () => {
  const STATUS = 'Name:\tsudo\nUmask:\t0022\nState:\tS (sleeping)\nPPid:\t4242\nUid:\t1000\t0\t0\t0\n'
  test('parseStatus reads name, parent and effective uid', () => {
    expect(parseStatus(STATUS)).toEqual({ name: 'sudo', ppid: 4242, euid: 0 })
    expect(parseStatus('garbage')).toBeUndefined()
  })
  test('splitCmdline splits on NUL', () => {
    expect(splitCmdline('/bin/sh\0/x/bin/sudo\0a b\0\0')).toEqual(['/bin/sh', '/x/bin/sudo', 'a b', ''])
  })
  const tree: Record<number, string> = {
    10: 'Name:\tsudo\nPPid:\t9\nUid:\t1000\t1000\t1000\t1000\n',
    9: 'Name:\tzsh\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
    8: 'Name:\tzsh\nPPid:\t100\nUid:\t1000\t1000\t1000\t1000\n',
    100: 'Name:\tclaude\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\n',
    20: 'Name:\tsh\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\n',
    30: 'Name:\tsudo\nPPid:\t8\nUid:\t1000\t0\t0\t0\n',
    31: 'Name:\tsudo\nPPid:\t8\nUid:\t1000\t1000\t1000\t1000\n',
  }
  const read = async (path: string) => {
    const pid = Number(/^\/proc\/(\d+)\/status$/.exec(path)?.[1])
    const text = tree[pid]
    if (text === undefined) throw new Error(`ENOENT ${path}`)
    return text
  }
  test('topShell is the ancestor whose parent is claude', async () => {
    expect(await topShell(10, 100, read)).toBe(8)
    expect(await topShell(8, 100, read)).toBe(8)
  })
  test('topShell is undefined outside claude or for a gone process', async () => {
    expect(await topShell(20, 100, read)).toBeUndefined()
    expect(await topShell(999, 100, read)).toBeUndefined()
  })
  test('isRealSudo needs the name sudo and effective uid 0', async () => {
    expect(await isRealSudo(30, read)).toBe(true)
    expect(await isRealSudo(31, read)).toBe(false)
    expect(await isRealSudo(9, read)).toBe(false)
    expect(await isRealSudo(999, read)).toBe(false)
  })
})

describe('runs', () => {
  // The form Claude Code's Bash tool uses (captured 2026-10-28).
  const quote = (command: string) => `'${command.replaceAll("'", `'"'"'`)}'`
  // Claude Code adds `< /dev/null` when the command doesn't redirect its own stdin.
  const shell = (command: string, stdin = ' < /dev/null') => [
    '/usr/bin/zsh',
    '-c',
    `source /home/u/.claude/shell-snapshots/snapshot-zsh-1.sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL 2>/dev/null || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && eval ${quote(command)}${stdin} && pwd -P >| /tmp/claude-ab12-cwd`,
  ]
  test('evalText recovers the command, quotes and newlines included', () => {
    for (const command of ['sudo true', `echo "it's a 'test'"`, "make && sudo make install\necho done", "x ''", "'", '']) {
      expect(evalText(shell(command))).toBe(command)
      expect(evalText(shell(command, ''))).toBe(command)
    }
    expect(evalText(shell('sudo true', ' < /etc/passwd'))).toBeUndefined()
  })
  test('evalText is undefined for other command lines', () => {
    expect(evalText(['/bin/sh', '/x/bin/sudo', 'true'])).toBeUndefined()
    expect(evalText(['/usr/bin/zsh', '-c', 'eval \'unterminated'])).toBeUndefined()
    expect(evalText(['/usr/bin/zsh', '-c', 'echo hi'])).toBeUndefined()
  })
  test('matchRuns gives every running call with that command', () => {
    const running = [
      { id: 'a', command: 'sudo true' },
      { id: 'b', command: 'sudo a && sudo b' },
      { id: 'c', command: 'sudo a && sudo b' },
    ]
    expect(matchRuns(shell('sudo true'), running).map(call => call.id)).toEqual(['a'])
    expect(matchRuns(shell('sudo a && sudo b'), running).map(call => call.id)).toEqual(['b', 'c'])
    expect(matchRuns(shell('sudo other'), running)).toEqual([])
  })
})

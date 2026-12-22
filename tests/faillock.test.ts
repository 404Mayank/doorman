import { describe, expect, test } from 'claude-code/testing'

import { isLastTry, lockState, parseFaillock, parseFaillockConf } from '../hooks/faillock'

// The shape faillock printed on the dev machine (2026-10-30, TZ=UTC0).
const table = (...rows: string[]) =>
  ['zyrus:', 'When                Type  Source                                           Valid', ...rows].join('\n') + '\n'
const row = (when: string, valid = 'V') => `${when} SVC   sudo                                                 ${valid}`
const at = (when: string) => Date.parse(`${when.replace(' ', 'T')}Z`)

const DEFAULT_CONF = parseFaillockConf('# deny = 3\n# fail_interval = 900\n')

describe('faillock.conf', () => {
  test('all comments gives pam_faillock defaults', () => {
    expect(DEFAULT_CONF).toEqual({ deny: 3, failIntervalMs: 900_000, unlockMs: 600_000, dir: undefined })
  })
  test('set values win, and never means 0', () => {
    expect(parseFaillockConf('deny = 5\nfail_interval=60 # one minute\nunlock_time = never\ndir = /var/lib/faillock\naudit\n')).toEqual({
      deny: 5,
      failIntervalMs: 60_000,
      unlockMs: 0,
      dir: '/var/lib/faillock',
    })
  })
  test('a value that is not a number keeps the default', () => {
    expect(parseFaillockConf('deny = lots\n').deny).toBe(3)
  })
})

describe('faillock output', () => {
  test('an empty table has no failures', () => {
    expect(parseFaillock(table())).toEqual([])
  })
  test('valid rows count, invalid ones do not', () => {
    expect(parseFaillock(table(row('2026-10-30 02:32:56'), row('2026-10-30 02:40:00', 'I')))).toEqual([at('2026-10-30 02:32:56')])
  })
})

describe('lock state', () => {
  const now = at('2026-10-30 03:00:00')
  const minutesAgo = (minutes: number) => now - minutes * 60_000
  test('failures inside the interval use up tries', () => {
    expect(lockState([], DEFAULT_CONF, now)).toEqual({ kind: 'open', left: 3, used: 0 })
    expect(lockState([minutesAgo(1), minutesAgo(20)], DEFAULT_CONF, now)).toEqual({ kind: 'open', left: 2, used: 1 })
  })
  test('deny failures lock until the last one plus the unlock time', () => {
    expect(lockState([minutesAgo(3), minutesAgo(2), minutesAgo(1)], DEFAULT_CONF, now)).toEqual({ kind: 'locked', until: minutesAgo(1) + 600_000 })
  })
  test('the window counts back from the latest failure, not from now', () => {
    // Failures at 15.5, 9.5 and 8.5 min ago: within 15 min of the latest, so locked until 10 min after it.
    expect(lockState([minutesAgo(15.5), minutesAgo(9.5), minutesAgo(8.5)], DEFAULT_CONF, now)).toEqual({ kind: 'locked', until: minutesAgo(8.5) + 600_000 })
  })
  test('past the unlock time the old failures no longer count', () => {
    expect(lockState([minutesAgo(14), minutesAgo(13), minutesAgo(12)], DEFAULT_CONF, now)).toEqual({ kind: 'open', left: 3, used: 0 })
  })
  test('unlock_time 0 locks until a reset', () => {
    const conf = { ...DEFAULT_CONF, unlockMs: 0 }
    expect(lockState([minutesAgo(60), minutesAgo(59), minutesAgo(58)], conf, now)).toEqual({ kind: 'locked', until: Infinity })
  })
  test('the last try is the one whose failure locks', () => {
    expect(isLastTry(lockState([minutesAgo(2), minutesAgo(1)], DEFAULT_CONF, now))).toBe(true)
    expect(isLastTry(lockState([minutesAgo(1)], DEFAULT_CONF, now))).toBe(false)
    expect(isLastTry(lockState([minutesAgo(3), minutesAgo(2), minutesAgo(1)], DEFAULT_CONF, now))).toBe(false)
    expect(isLastTry(undefined)).toBe(false)
  })
  test('deny 0 never locks', () => {
    expect(lockState([minutesAgo(1), minutesAgo(1), minutesAgo(1)], { ...DEFAULT_CONF, deny: 0 }, now)).toEqual({ kind: 'open' })
  })
})

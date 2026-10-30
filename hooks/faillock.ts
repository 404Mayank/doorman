// pam_faillock's view of the account (docs/spec.md § Password). Pure: register reads
// faillock.conf and runs `faillock --user <user>` with TZ=UTC0, and passes the text.

export type FaillockConf = { deny: number; failIntervalMs: number; unlockMs: number; dir?: string }

/** `until` is Infinity while only `faillock --reset` unlocks. `left` is absent when nothing locks. */
export type Lock = { kind: 'locked'; until: number } | { kind: 'open'; left?: number }

// pam_faillock's documented defaults (faillock.conf(5)).
const DEFAULTS: Record<string, number> = { deny: 3, fail_interval: 900, unlock_time: 600 }

export const parseFaillockConf = (text: string): FaillockConf => {
  const values = new Map<string, string>()
  for (const raw of text.split('\n')) {
    const match = /^([a-z_]+)\s*=\s*(\S+)$/.exec(raw.replace(/#.*/, '').trim())
    if (match !== null) values.set(match[1] ?? '', match[2] ?? '')
  }
  const number = (name: string) => {
    const value = values.get(name)
    // faillock.conf(5): "0 has the same meaning as value never".
    if (name === 'unlock_time' && value === 'never') return 0
    const parsed = Number(value)
    return value !== undefined && Number.isInteger(parsed) && parsed >= 0 ? parsed : (DEFAULTS[name] ?? 0)
  }
  return { deny: number('deny'), failIntervalMs: number('fail_interval') * 1000, unlockMs: number('unlock_time') * 1000, dir: values.get('dir') }
}

/** The times of the valid failures in `faillock --user` output, run with TZ=UTC0. */
export const parseFaillock = (stdout: string): number[] => {
  const times: number[] = []
  for (const line of stdout.split('\n')) {
    const match = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\s.*\sV\s*$/.exec(line)
    if (match === null) continue
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number]
    times.push(Date.UTC(year, month - 1, day, hour, minute, second))
  }
  return times
}

export const lockState = (failures: readonly number[], conf: FaillockConf, now: number): Lock => {
  if (conf.deny === 0) return { kind: 'open' }
  const recent = failures.filter(time => now - time < conf.failIntervalMs)
  if (recent.length < conf.deny) return { kind: 'open', left: conf.deny - recent.length }
  const until = conf.unlockMs === 0 ? Infinity : Math.max(...recent) + conf.unlockMs
  // Past the unlock time the old failures may still count, so assume one more locks again.
  return now < until ? { kind: 'locked', until } : { kind: 'open', left: 1 }
}

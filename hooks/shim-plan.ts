// What the sudo shim does with its arguments (docs/spec.md § Shim). Pure.

import { hasOption, parseSudoArgs } from './sudo-options'

export type ShimPlan =
  /** Run the real sudo unchanged: it never authenticates. */
  | { kind: 'pass' }
  /** Don't run sudo; tell Claude why. */
  | { kind: 'refuse'; note: string }
  /** Ask the user; on approval run the real sudo with `-A -k`, minus these argument indices. */
  | { kind: 'approve'; drop: number[] }

const PASS_SHORT = new Set(['-V', '-k', '-K', '-h'])
const PASS_LONG = new Set(['version', 'help', 'reset-timestamp', 'remove-timestamp'])

/** Plans for the words after `sudo`. */
export const planShim = (args: readonly string[]): ShimPlan => {
  const parsed = parseSudoArgs(args)
  if (!parsed.isKnown) return { kind: 'refuse', note: 'doorman: this sudo was not run: one of its options is unknown to doorman or ambiguous. Write long options out in full.' }

  if (args.length === 0) return { kind: 'pass' }
  const [only] = parsed.options
  if (args.length === 1 && only !== undefined) {
    if (only.kind === 'short' ? PASS_SHORT.has(args[0] ?? '') : PASS_LONG.has(only.name)) return { kind: 'pass' }
  }

  if (hasOption(parsed.options, 'S', 'stdin') || hasOption(parsed.options, 'A', 'askpass')) {
    return { kind: 'refuse', note: "doorman: this sudo was not run: -S and -A can't be used here, since doorman gets the password itself. Run the command again without them. Never ask the user for the password." }
  }

  const drop: number[] = []
  for (const option of parsed.options) {
    if (option.kind === 'long' ? option.name === 'non-interactive' : option.letters === 'n') {
      drop.push(option.index)
    } else if (option.kind === 'short' && option.letters.includes('n')) {
      return { kind: 'refuse', note: 'doorman: this sudo was not run: leave -n out, or write it as an option of its own.' }
    }
  }
  return { kind: 'approve', drop }
}

// sudo 1.9's command-line options, read the way its parser (src/parse_args.c) reads
// them. Shared by the classifier (D21) and the shim plan. Pure.

// Short options that take an argument: the rest of the word, or the next word.
const SHORT_WITH_ARGUMENT = new Set(['a', 'c', 'u', 'g', 'p', 'C', 'D', 'R', 'T', 'U', 'r', 't'])

// getopt_long takes any unambiguous prefix (`--sh` is `--shell`).
const LONG = [
  'askpass', 'auth-type', 'background', 'bell', 'chdir', 'chroot', 'close-from', 'command-timeout',
  'edit', 'group', 'help', 'host', 'list', 'login', 'login-class', 'no-update', 'non-interactive',
  'other-user', 'preserve-env', 'preserve-groups', 'prompt', 'remove-timestamp', 'reset-timestamp',
  'role', 'set-home', 'shell', 'stdin', 'type', 'user', 'validate', 'version',
]
const LONG_WITH_ARGUMENT = new Set([
  'auth-type', 'chdir', 'chroot', 'close-from', 'command-timeout', 'group', 'login-class', 'other-user',
  'prompt', 'role', 'type', 'user',
])

export type SudoOption =
  /** `letters`: the flags of one short-option word, up to an argument-taking one. */
  | { kind: 'short'; index: number; letters: string }
  | { kind: 'long'; index: number; name: string }

export type SudoArgs =
  /** An unknown or ambiguous long option: sudo refuses it. */
  | { isKnown: false }
  | {
      isKnown: true
      options: SudoOption[]
      /** A `VAR=value` word before the command, which sudo takes as an environment setting. */
      hasEnvWord: boolean
      /** Where the command starts in `args`; `args.length` when there is none. */
      commandIndex: number
    }

/** Reads the words after `sudo`. */
export const parseSudoArgs = (args: readonly string[]): SudoArgs => {
  const options: SudoOption[] = []
  let hasEnvWord = false
  let at = 0
  while (at < args.length) {
    const text = args[at] ?? ''
    if (text === '--') return { isKnown: true, options, hasEnvWord, commandIndex: at + 1 }
    if (text.startsWith('--')) {
      const [given = '', ...value] = text.slice(2).split('=')
      const matches = LONG.filter(name => name.startsWith(given))
      const name = LONG.includes(given) ? given : matches.length === 1 ? matches[0] : undefined
      if (name === undefined) return { isKnown: false }
      options.push({ kind: 'long', index: at, name })
      at += LONG_WITH_ARGUMENT.has(name) && value.length === 0 ? 2 : 1
      continue
    }
    if (text.startsWith('-') && text !== '-') {
      const flags = text.slice(1)
      let letters = flags
      let takesNext = false
      for (const [index, flag] of [...flags].entries()) {
        if (SHORT_WITH_ARGUMENT.has(flag)) {
          letters = flags.slice(0, index + 1)
          takesNext = index === flags.length - 1
          break
        }
      }
      options.push({ kind: 'short', index: at, letters })
      at += takesNext ? 2 : 1
      continue
    }
    // sudo takes `VAR=value` before the command as an environment setting and keeps
    // reading options after it.
    if (/^[^/=][^=]*=/.test(text)) {
      hasEnvWord = true
      at += 1
      continue
    }
    return { isKnown: true, options, hasEnvWord, commandIndex: at }
  }
  return { isKnown: true, options, hasEnvWord, commandIndex: args.length }
}

/** Whether a short letter or a long name appears among the options. */
export const hasOption = (options: readonly SudoOption[], short: string, long: string): boolean =>
  options.some(option => (option.kind === 'short' ? option.letters.includes(short) : option.name === long))

// Reads a Bash command line with certainty or not at all. Only a small grammar
// is accepted: plain or simply quoted words, the list operators && || ; | and
// newlines, fd dups, a /dev/null target, quoted heredocs and static herestrings.
// Anything else is not strict, and the gate leaves such a command to the engine:
// the sudo shim still catches any real sudo inside it. See docs/spec.md § Classifier.

export type Kind = 'sudo' | 'su' | 'pkexec' | 'run0' | 'doas'

export type Found = {
  kind: Kind
  /** The command word and its arguments after quote removal. */
  words: string[]
}

export type Classification = {
  /** The whole line was read with certainty. When false, `found` is empty. */
  isStrict: boolean
  /** Privilege commands in command position. */
  found: Found[]
  /** Every command is a bare sudo of a non-shell, so D21 may skip the mode's decider. */
  isSudoOnly: boolean
}

type Word = { text: string; isPlain: boolean }

type Simple = { assignments: number; words: Word[] }

const KINDS = new Map<string, Kind>([
  ['sudo', 'sudo'],
  ['sudoedit', 'sudo'],
  ['su', 'su'],
  ['pkexec', 'pkexec'],
  ['run0', 'run0'],
  ['doas', 'doas'],
])

// Reserved words: a command line using them is outside the grammar.
const RESERVED = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac',
  'select', 'function', 'time', 'coproc', 'repeat', 'foreach', 'end', 'always',
])

// Commands that hand root an arbitrary program. A sudo with one anywhere in what it
// runs is never sudo-only (best effort: an editor or pager can spawn a shell too).
const ROOT_SHELL = /^(sh|bash|zsh|dash|ksh|mksh|fish|csh|tcsh|busybox|su|sudo|env|python[0-9.]*|perl[0-9.]*|ruby[0-9.]*|node|php[0-9.]*|lua[0-9.]*)$/
// sudo's short options that take an argument, and its long ones written without `=`.
const SUDO_SHORT_WITH_ARGUMENT = new Set(['u', 'g', 'p', 'C', 'D', 'R', 'T', 'U', 'r', 't'])
const SUDO_LONG_WITH_ARGUMENT = new Set([
  '--user', '--group', '--prompt', '--close-from', '--chdir', '--chroot', '--role', '--type',
  '--other-user', '--command-timeout', '--host',
])
const SUDO_LONG_SHELL = new Set(['--shell', '--login', '--edit'])

const PLAIN = /[A-Za-z0-9_.\/:=@%+,-]/
const BOUNDARY = /^(?:[ \t\n;&|<>]|$)/
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const FD_DUP = /^[0-9]?>&[0-9]/
const DEV_NULL = /^(?:[0-9]?>>?|&>>?)[ \t]*\/dev\/null/
const HEREDOC = /^<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)")/

const NOT_STRICT: Classification = { isStrict: false, found: [], isSudoOnly: false }

export const classify = (command: string): Classification => {
  const commands = parse(command)
  if (commands === undefined) return NOT_STRICT

  const found: Found[] = []
  for (const simple of commands) {
    const first = simple.words[0]
    const kind = first === undefined ? undefined : KINDS.get(basename(first.text))
    if (kind !== undefined) found.push({ kind, words: simple.words.map(word => word.text) })
  }
  const isSudoOnly = commands.length > 0 && commands.every(isBareSudo)

  return { isStrict: true, found, isSudoOnly }
}

const isBareSudo = (simple: Simple): boolean => {
  const first = simple.words[0]
  if (simple.assignments > 0) return false
  if (first === undefined || !first.isPlain || first.text !== 'sudo') return false

  // Walk sudo's options to the command it runs.
  let at = 1
  while (at < simple.words.length) {
    const text = simple.words[at]?.text ?? ''
    if (text === '--') {
      at += 1
      break
    }
    if (text.startsWith('--')) {
      const name = text.split('=')[0] ?? text
      if (SUDO_LONG_SHELL.has(name)) return false
      at += SUDO_LONG_WITH_ARGUMENT.has(text) ? 2 : 1
      continue
    }
    if (!text.startsWith('-') || text === '-') break
    const flags = text.slice(1)
    let takesNext = false
    for (const [index, flag] of [...flags].entries()) {
      if (flag === 's' || flag === 'i' || flag === 'e') return false
      if (SUDO_SHORT_WITH_ARGUMENT.has(flag)) {
        // The argument is the rest of this word, or the next word.
        takesNext = index === flags.length - 1
        break
      }
    }
    at += takesNext ? 2 : 1
  }
  return simple.words.slice(at).every(word => !ROOT_SHELL.test(basename(word.text)))
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

// Splits the line into simple commands, or answers undefined when any part is
// outside the grammar.
const parse = (source: string): Simple[] | undefined => {
  const commands: Simple[] = []
  const heredocs: { delimiter: string; stripsTabs: boolean }[] = []
  let current: Simple = { assignments: 0, words: [] }
  let hasRedirect = false
  let pos = 0

  // Ends a simple command at an operator; an empty one there is outside the grammar.
  const end = (isOptional: boolean): boolean => {
    if (current.words.length === 0) return isOptional && current.assignments === 0 && !hasRedirect
    commands.push(current)
    current = { assignments: 0, words: [] }
    hasRedirect = false
    return true
  }

  const readHeredocBodies = (): boolean => {
    for (const heredoc of heredocs.splice(0)) {
      let isClosed = false
      while (pos < source.length && !isClosed) {
        const lineEnd = source.indexOf('\n', pos)
        const line = source.slice(pos, lineEnd < 0 ? source.length : lineEnd)
        pos = lineEnd < 0 ? source.length : lineEnd + 1
        isClosed = (heredoc.stripsTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter
      }
      if (!isClosed) return false
    }
    return true
  }

  // Reads one word from `pos`, or answers undefined outside the grammar.
  const readWord = (): Word | undefined => {
    let text = ''
    let isPlain = true
    while (pos < source.length && !BOUNDARY.test(source.slice(pos, pos + 1))) {
      const char = source[pos] ?? ''
      if (char === "'") {
        const close = source.indexOf("'", pos + 1)
        if (close < 0) return undefined
        const inner = source.slice(pos + 1, close)
        if (inner.includes('\n')) return undefined
        text += inner
        isPlain = false
        pos = close + 1
      } else if (char === '"') {
        const close = source.indexOf('"', pos + 1)
        if (close < 0) return undefined
        const inner = source.slice(pos + 1, close)
        if (/[$`\\!\n]/.test(inner)) return undefined
        text += inner
        isPlain = false
        pos = close + 1
      } else if (PLAIN.test(char) && !(char === '=' && text === '' && isPlain)) {
        text += char
        pos += 1
      } else return undefined
    }
    return { text, isPlain }
  }

  while (pos < source.length) {
    const rest = source.slice(pos)
    const char = source[pos] ?? ''
    if (char === ' ' || char === '\t') {
      pos += 1
      continue
    }
    if (char === '\n') {
      if (!end(true)) return undefined
      pos += 1
      if (!readHeredocBodies()) return undefined
      continue
    }

    const redirect = FD_DUP.exec(rest) ?? DEV_NULL.exec(rest)
    if (redirect !== null && BOUNDARY.test(rest.slice(redirect[0].length))) {
      hasRedirect = true
      pos += redirect[0].length
      continue
    }
    if (rest.startsWith('<<<')) {
      pos += 3
      while (source[pos] === ' ' || source[pos] === '\t') pos += 1
      const start = pos
      if (readWord() === undefined || pos === start) return undefined
      hasRedirect = true
      continue
    }
    const heredoc = HEREDOC.exec(rest)
    if (heredoc !== null && BOUNDARY.test(rest.slice(heredoc[0].length))) {
      heredocs.push({ delimiter: heredoc[2] ?? heredoc[3] ?? '', stripsTabs: heredoc[1] === '-' })
      hasRedirect = true
      pos += heredoc[0].length
      continue
    }
    if (char === '<' || char === '>') return undefined

    const operator = /^(&&|\|\||;|\|)/.exec(rest)?.[0]
    if (operator !== undefined) {
      if (rest.startsWith('|&') || rest.startsWith(';;')) return undefined
      if (!end(operator === ';')) return undefined
      pos += operator.length
      // A list operator other than `;` needs a command after it.
      if (operator !== ';' && /^[ \t\n]*$/.test(source.slice(pos))) return undefined
      continue
    }
    if (char === '&') return undefined

    const start = pos
    const word = readWord()
    if (word === undefined || pos === start) return undefined
    if (current.words.length === 0) {
      if (word.isPlain && ASSIGNMENT.test(word.text)) {
        current.assignments += 1
        continue
      }
      if (RESERVED.has(word.text)) return undefined
    }
    current.words.push(word)
  }
  if (heredocs.length > 0) return undefined
  if (!end(true)) return undefined

  return commands
}

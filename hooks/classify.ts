// Finds the privilege commands a shell command line would run, by command
// position rather than by text. Pure: no engine calls. See docs/spec.md § Classifier.

export type Kind = 'sudo' | 'su' | 'pkexec' | 'run0' | 'doas'

export type Found = {
  kind: Kind
  /** The command word and its arguments after quote removal. */
  words: string[]
  /** False when any word holds an expansion, a substitution or a glob. */
  isStatic: boolean
}

export type Classification = {
  found: Found[]
  /** Every simple command is a bare, static sudo that reaches the shim first (D21). */
  isSudoOnly: boolean
  /** Some part could not be read with certainty. Never a reason to deny. */
  isUnclear: boolean
}

type Word = { text: string; raw: string; isStatic: boolean }

type Simple = {
  assignments: number
  words: Word[]
  hasOtherRedirect: boolean
  hasProcessSubstitution: boolean
  isNested: boolean
}

type Parsed = { commands: Simple[]; isUnclear: boolean }

const KINDS: Record<string, Kind> = {
  sudo: 'sudo',
  sudoedit: 'sudo',
  su: 'su',
  pkexec: 'pkexec',
  run0: 'run0',
  doas: 'doas',
}

// Reserved words after which the next word is again in command position.
const LEADING = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '{', '!', 'time', '-'])
// Reserved words that close a construct; they run nothing.
const CLOSING = new Set(['fi', 'done', 'esac', '}'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const OPERATOR = new Set([';', '&', '|', '(', ')', '\n', '<', '>'])
const BLANK = new Set([' ', '\t'])
const NAME = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/

// Wrappers that run their remaining words as a command: the options that take
// an argument, and how many positional words come before the command.
const WRAPPERS: Record<string, { withArgument: Set<string>; positionals: number }> = {
  env: { withArgument: new Set(['-u', '--unset', '-C', '--chdir']), positionals: 0 },
  command: { withArgument: new Set(), positionals: 0 },
  builtin: { withArgument: new Set(), positionals: 0 },
  exec: { withArgument: new Set(['-a']), positionals: 0 },
  nohup: { withArgument: new Set(), positionals: 0 },
  setsid: { withArgument: new Set(), positionals: 0 },
  noglob: { withArgument: new Set(), positionals: 0 },
  nocorrect: { withArgument: new Set(), positionals: 0 },
  nice: { withArgument: new Set(['-n', '--adjustment']), positionals: 0 },
  stdbuf: { withArgument: new Set(['-i', '-o', '-e', '--input', '--output', '--error']), positionals: 0 },
  timeout: { withArgument: new Set(['-s', '--signal', '-k', '--kill-after']), positionals: 1 },
  xargs: {
    withArgument: new Set(['-a', '--arg-file', '-d', '--delimiter', '-E', '-e', '-I', '-i', '-L', '-l', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars']),
    positionals: 0,
  },
}

export const classify = (command: string): Classification => {
  const parsed = parse(command, false)
  const found: Found[] = []
  let isUnclear = parsed.isUnclear
  let isSudoOnly = parsed.commands.length > 0 && !parsed.isUnclear

  for (const simple of parsed.commands) {
    const result = analyze(simple.words, 0, false)
    found.push(...result.found)
    isUnclear ||= result.isUnclear
    const first = simple.words[0]
    const isBareSudo =
      !simple.isNested &&
      simple.assignments === 0 &&
      !simple.hasOtherRedirect &&
      !simple.hasProcessSubstitution &&
      first !== undefined &&
      (first.raw === 'sudo' || first.raw === '\\sudo') &&
      simple.words.every(word => word.isStatic)
    isSudoOnly &&= isBareSudo
  }

  return { found, isSudoOnly: isSudoOnly && !isUnclear, isUnclear }
}

// Reads the words from `index` on as one command, unwrapping wrappers.
const analyze = (words: Word[], index: number, isViaXargs: boolean): { found: Found[]; isUnclear: boolean } => {
  const word = words[index]
  if (word === undefined) return { found: [], isUnclear: false }
  if (!word.isStatic) return { found: [], isUnclear: true }

  const name = basename(word.text.startsWith('=') ? word.text.slice(1) : word.text)
  const kind = KINDS[name]
  if (kind !== undefined) {
    const rest = words.slice(index)
    return {
      found: [{ kind, words: rest.map(one => one.text), isStatic: !isViaXargs && rest.every(one => one.isStatic) }],
      isUnclear: false,
    }
  }

  if (SHELLS.has(name)) return analyzeShell(words, index + 1)
  if (name === 'eval') return analyzeScript(words.slice(index + 1))
  if (name === 'find') return analyzeFind(words, index + 1)
  if (name === 'command' && ['-v', '-V'].includes(words[index + 1]?.text ?? '')) {
    return { found: [], isUnclear: false }
  }

  const wrapper = WRAPPERS[name]
  if (wrapper === undefined) return { found: [], isUnclear: false }
  if (name === 'env' && words.slice(index + 1).some(one => /^(-S|--split-string)/.test(one.text))) {
    return { found: [], isUnclear: true }
  }

  let next = index + 1
  while (next < words.length) {
    const text = words[next]?.text ?? ''
    if (text === '--') {
      next += 1
      break
    }
    if (name === 'env' && NAME.test(text)) {
      next += 1
      continue
    }
    if (!text.startsWith('-') || text === '-') break
    next += wrapper.withArgument.has(text) ? 2 : 1
  }
  next += wrapper.positionals

  return analyze(words, next, isViaXargs || name === 'xargs')
}

// `sh -c 'script'`: the script is the first non-option word after an option holding `c`.
const analyzeShell = (words: Word[], index: number): { found: Found[]; isUnclear: boolean } => {
  let hasC = false
  let next = index
  while (next < words.length) {
    const text = words[next]?.text ?? ''
    if (!text.startsWith('-') || text === '-' || text === '--') break
    if (/^-[a-zA-Z]*c/.test(text)) hasC = true
    next += 1
  }
  if (!hasC) return { found: [], isUnclear: false }
  const script = words[next]
  if (script === undefined) return { found: [], isUnclear: false }
  return analyzeScript([script])
}

const analyzeScript = (words: Word[]): { found: Found[]; isUnclear: boolean } => {
  if (words.length === 0) return { found: [], isUnclear: false }
  if (!words.every(word => word.isStatic)) return { found: [], isUnclear: true }
  const inner = classify(words.map(word => word.text).join(' '))
  return { found: inner.found, isUnclear: inner.isUnclear }
}

// `find … -exec cmd … ;` and its relatives, as many as there are.
const analyzeFind = (words: Word[], index: number): { found: Found[]; isUnclear: boolean } => {
  const found: Found[] = []
  let isUnclear = false
  for (let at = index; at < words.length; at += 1) {
    if (!['-exec', '-execdir', '-ok', '-okdir'].includes(words[at]?.text ?? '')) continue
    let end = at + 1
    while (end < words.length && ![';', '+'].includes(words[end]?.text ?? '')) end += 1
    const result = analyze(words.slice(at + 1, end), 0, false)
    found.push(...result.found)
    isUnclear ||= result.isUnclear
    at = end
  }
  return { found, isUnclear }
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

// Splits a command line into simple commands. Nested commands (substitutions,
// unquoted heredoc bodies) are parsed too and returned beside the outer ones.
const parse = (source: string, isNested: boolean): Parsed => {
  const commands: Simple[] = []
  let isUnclear = false
  let pos = 0
  let current = fresh(isNested)
  const heredocs: { delimiter: string; isQuoted: boolean; stripsTabs: boolean }[] = []
  // `for x in …`, `case …`, `[[ … ]]`: the rest of this command is not commands.
  let skipping: 'none' | 'list' | 'test' = 'none'

  const end = () => {
    if (current.words.length > 0 || current.assignments > 0) commands.push(current)
    current = fresh(isNested)
    skipping = 'none'
  }

  const addNested = (inner: string) => {
    const parsed = parse(inner, true)
    commands.push(...parsed.commands)
    isUnclear ||= parsed.isUnclear
  }

  // Reads up to the matching close of `$(`, `<(`, `>(` or `(`, from just after the open.
  const readBalanced = (): string | undefined => {
    let depth = 1
    const start = pos
    while (pos < source.length) {
      const char = source[pos]
      if (char === '\\') pos += 2
      else if (char === "'") {
        const close = source.indexOf("'", pos + 1)
        if (close < 0) return undefined
        pos = close + 1
      } else if (char === '"') {
        pos += 1
        while (pos < source.length && source[pos] !== '"') pos += source[pos] === '\\' ? 2 : 1
        pos += 1
      } else if (char === '(') {
        depth += 1
        pos += 1
      } else if (char === ')') {
        depth -= 1
        pos += 1
        if (depth === 0) return source.slice(start, pos - 1)
      } else pos += 1
    }
    return undefined
  }

  const readBacktick = (): string | undefined => {
    const start = pos
    while (pos < source.length && source[pos] !== '`') pos += source[pos] === '\\' ? 2 : 1
    if (pos >= source.length) return undefined
    pos += 1
    return source.slice(start, pos - 1)
  }

  // Reads `$…` from the `$`; returns false when it was a bare `$`.
  const readDollar = (word: Word): boolean => {
    const next = source[pos + 1]
    if (next === '(') {
      if (source[pos + 2] === '(') {
        pos += 3
        if (readBalanced() === undefined) isUnclear = true
        else if (source[pos] === ')') pos += 1
      } else {
        pos += 2
        const inner = readBalanced()
        if (inner === undefined) isUnclear = true
        else addNested(inner)
      }
    } else if (next === '{') {
      const close = source.indexOf('}', pos + 2)
      if (close < 0) isUnclear = true
      pos = close < 0 ? source.length : close + 1
    } else if (next !== undefined && /[A-Za-z0-9_?#@*!$-]/.test(next)) {
      pos += 2
      if (/[A-Za-z_]/.test(next)) while (pos < source.length && /[A-Za-z0-9_]/.test(source[pos] ?? '')) pos += 1
    } else return false
    word.isStatic = false
    return true
  }

  const readWord = (): Word => {
    const word: Word = { text: '', raw: '', isStatic: true }
    const start = pos
    while (pos < source.length) {
      const char = source[pos] ?? ''
      if (BLANK.has(char) || OPERATOR.has(char)) {
        // `X=(a b)`: an array assignment holds its parentheses.
        if (char === '(' && NAME.test(word.text) && word.text.endsWith('=')) {
          pos += 1
          if (readBalanced() === undefined) isUnclear = true
          word.isStatic = false
          continue
        }
        break
      }
      if (char === '\\') {
        if (source[pos + 1] === '\n') pos += 2
        else {
          word.text += source[pos + 1] ?? ''
          pos += 2
        }
      } else if (char === "'") {
        const close = source.indexOf("'", pos + 1)
        if (close < 0) {
          isUnclear = true
          word.text += source.slice(pos + 1)
          pos = source.length
        } else {
          word.text += source.slice(pos + 1, close)
          pos = close + 1
        }
      } else if (char === '$' && source[pos + 1] === "'") {
        pos += 2
        while (pos < source.length && source[pos] !== "'") {
          word.text += source[pos] === '\\' ? (source[pos + 1] ?? '') : source[pos]
          pos += source[pos] === '\\' ? 2 : 1
        }
        if (pos >= source.length) isUnclear = true
        pos += 1
      } else if (char === '"') {
        pos += 1
        while (pos < source.length && source[pos] !== '"') {
          const inner = source[pos] ?? ''
          if (inner === '\\' && '$`"\\\n'.includes(source[pos + 1] ?? '')) {
            if (source[pos + 1] !== '\n') word.text += source[pos + 1]
            pos += 2
          } else if (inner === '$') {
            if (!readDollar(word)) {
              word.text += '$'
              pos += 1
            }
          } else if (inner === '`') {
            pos += 1
            const nested = readBacktick()
            if (nested === undefined) isUnclear = true
            else addNested(nested)
            word.isStatic = false
          } else {
            word.text += inner
            pos += 1
          }
        }
        if (pos >= source.length) isUnclear = true
        pos += 1
      } else if (char === '$') {
        if (!readDollar(word)) {
          word.text += '$'
          pos += 1
        }
      } else if (char === '`') {
        pos += 1
        const nested = readBacktick()
        if (nested === undefined) isUnclear = true
        else addNested(nested)
        word.isStatic = false
      } else {
        if ('*?['.includes(char) || (char === '~' && word.text === '' && pos === start)) word.isStatic = false
        word.text += char
        pos += 1
      }
    }
    word.raw = source.slice(start, pos)
    return word
  }

  // Skips the bodies of the heredocs opened on the line that just ended.
  const readHeredocBodies = () => {
    for (const heredoc of heredocs.splice(0)) {
      const start = pos
      let bodyEnd = source.length
      let found = false
      while (pos < source.length) {
        const lineEnd = source.indexOf('\n', pos)
        const line = source.slice(pos, lineEnd < 0 ? source.length : lineEnd)
        const next = lineEnd < 0 ? source.length : lineEnd + 1
        if ((heredoc.stripsTabs ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) {
          bodyEnd = pos
          pos = next
          found = true
          break
        }
        pos = next
      }
      if (!found) isUnclear = true
      if (!heredoc.isQuoted) scanForSubstitutions(source.slice(start, bodyEnd))
    }
  }

  // An unquoted heredoc body runs its `$(…)` and backticks, nothing else.
  const scanForSubstitutions = (body: string) => {
    const inner = parse(extractSubstitutions(body), true)
    commands.push(...inner.commands)
    isUnclear ||= inner.isUnclear
  }

  while (pos < source.length) {
    const char = source[pos] ?? ''
    if (BLANK.has(char)) {
      pos += 1
      continue
    }
    if (char === '\\' && source[pos + 1] === '\n') {
      pos += 2
      continue
    }
    if (char === '#' && (pos === 0 || BLANK.has(source[pos - 1] ?? '') || OPERATOR.has(source[pos - 1] ?? ''))) {
      while (pos < source.length && source[pos] !== '\n') pos += 1
      continue
    }
    if (char === '\n') {
      end()
      pos += 1
      readHeredocBodies()
      continue
    }
    if (skipping === 'test') {
      // Inside `[[ … ]]`, `<` and `>` compare; only `]]` closes it.
      const word = readWord()
      if (word.raw === '' && pos < source.length) pos += 1
      if (word.raw === ']]') skipping = 'none'
      continue
    }
    if (char === ';' || char === '&' || char === '|') {
      const two = source.slice(pos, pos + 2)
      if (two === '&>') {
        pos += source[pos + 2] === '>' ? 3 : 2
        current.hasOtherRedirect = true
        readWord()
        continue
      }
      end()
      pos += ['&&', '||', ';;', ';&', '|&'].includes(two) ? 2 : 1
      continue
    }
    if (char === '(' || char === ')') {
      if (char === '(' && source[pos + 1] === '(' && current.words.length === 0) {
        // `(( … ))` arithmetic runs nothing.
        pos += 2
        if (readBalanced() === undefined) isUnclear = true
        else if (source[pos] === ')') pos += 1
        continue
      }
      end()
      pos += 1
      continue
    }
    if ((char === '<' || char === '>') && source[pos + 1] === '(') {
      pos += 2
      const inner = readBalanced()
      if (inner === undefined) isUnclear = true
      else addNested(inner)
      current.hasProcessSubstitution = true
      if (skipping === 'none') current.words.push({ text: '', raw: '<(…)', isStatic: false })
      continue
    }
    if (char === '<' || char === '>' || (/[0-9]/.test(char) && /^[0-9]+[<>]/.test(source.slice(pos)))) {
      while (/[0-9]/.test(source[pos] ?? '')) pos += 1
      const op = /^(<<<|<<-|<<|>>|>&|<&|<>|>\||<|>)/.exec(source.slice(pos))?.[0] ?? '<'
      pos += op.length
      while (BLANK.has(source[pos] ?? '')) pos += 1
      const target = readWord()
      if (op === '<<' || op === '<<-') {
        heredocs.push({ delimiter: target.text, isQuoted: target.raw !== target.text, stripsTabs: op === '<<-' })
      } else if (op !== '<<<') current.hasOtherRedirect = true
      continue
    }

    const word = readWord()
    if (word.raw === '') {
      pos += 1
      continue
    }
    if (skipping === 'list') continue
    const isCommandPosition = current.words.length === 0
    if (isCommandPosition && word.isStatic && word.raw === word.text) {
      if (LEADING.has(word.text) || CLOSING.has(word.text)) continue
      if (word.text === 'function') {
        readWordAfterBlanks()
        continue
      }
      if (word.text === 'for' || word.text === 'select') {
        current.words.push(word)
        skipping = 'list'
        continue
      }
      if (word.text === 'case') {
        current.words.push(word)
        skipping = 'list'
        isUnclear = true
        continue
      }
      if (word.text === '[[') {
        current.words.push(word)
        skipping = 'test'
        continue
      }
    }
    if (isCommandPosition && NAME.test(word.text) && NAME.test(word.raw.replace(/["']/g, ''))) {
      current.assignments += 1
      continue
    }
    current.words.push(word)
  }
  end()
  if (heredocs.length > 0) isUnclear = true

  return { commands, isUnclear }

  function readWordAfterBlanks() {
    while (BLANK.has(source[pos] ?? '')) pos += 1
    readWord()
  }
}

const fresh = (isNested: boolean): Simple => ({
  assignments: 0,
  words: [],
  hasOtherRedirect: false,
  hasProcessSubstitution: false,
  isNested,
})

// Pulls each `$(…)` and backtick body out of heredoc text, one per line.
const extractSubstitutions = (body: string): string => {
  const out: string[] = []
  for (let at = 0; at < body.length; at += 1) {
    if (body[at] === '\\') {
      at += 1
      continue
    }
    if (body[at] === '$' && body[at + 1] === '(' && body[at + 2] !== '(') {
      let depth = 1
      let close = at + 2
      while (close < body.length && depth > 0) {
        if (body[close] === '(') depth += 1
        else if (body[close] === ')') depth -= 1
        close += 1
      }
      out.push(body.slice(at + 2, close - 1))
      at = close - 1
    } else if (body[at] === '`') {
      const close = body.indexOf('`', at + 1)
      if (close < 0) break
      out.push(body.slice(at + 1, close))
      at = close
    }
  }
  return out.join('\n')
}

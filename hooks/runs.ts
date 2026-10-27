// Matching a sudo's top shell to the Bash call it runs (D18). Pure.

const EVAL = "&& eval '"

/**
 * The command a Bash call's top shell runs. Claude Code's form is
 * `<shell> -c "<preamble> && eval '<command>' && pwd -P >| <file>"`, with each `'`
 * in the command written as `'"'"'`.
 */
export const evalText = (cmdline: readonly string[]): string | undefined => {
  const script = cmdline[1] === '-c' ? cmdline[2] : undefined
  if (script === undefined) return undefined
  const start = script.indexOf(EVAL)
  if (start < 0) return undefined
  let text = ''
  let pos = start + EVAL.length
  while (pos < script.length) {
    const close = script.indexOf("'", pos)
    if (close < 0) return undefined
    text += script.slice(pos, close)
    if (script.startsWith(`'"'"'`, close)) {
      text += "'"
      pos = close + 5
      continue
    }
    return script.startsWith("' && pwd -P", close) ? text : undefined
  }
  return undefined
}

/** The id of the one running call whose command the top shell runs; undefined when not exactly one. */
export const matchRun = (cmdline: readonly string[], running: readonly { id: string; command: string }[]): string | undefined => {
  const text = evalText(cmdline)
  if (text === undefined) return undefined
  const matches = running.filter(call => call.command === text)
  return matches.length === 1 ? matches[0]?.id : undefined
}

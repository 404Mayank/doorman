// Matching a sudo's top shell to the Bash call it runs (D18). Pure.

const EVAL = "&& eval '"

/**
 * The command a Bash call's top shell runs. Claude Code's form is
 * `<shell> -c "<preamble> && eval '<command>'[ < /dev/null] && pwd -P >| <file>"`,
 * with each `'` in the command written as `'"'"'`. The `< /dev/null` appears when the
 * command doesn't redirect its own stdin (seen live 2026-10-28).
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
    const rest = script.slice(close + 1)
    return rest.startsWith(' && pwd -P') || rest.startsWith(' < /dev/null && pwd -P') ? text : undefined
  }
  return undefined
}

/** The running calls whose command the top shell runs. Nothing on the process tells identical ones apart. */
export const matchRuns = <Call extends { command: string }>(cmdline: readonly string[], running: readonly Call[]): Call[] => {
  const text = evalText(cmdline)
  return text === undefined ? [] : running.filter(call => call.command === text)
}

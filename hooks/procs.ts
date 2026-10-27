// Reading the kernel's view of a process through /proc (docs/spec.md § Verification).
// Pure over a `read` function, so tests can supply a fake /proc.

export type Read = (path: string) => Promise<string>

export type Status = { name: string; ppid: number; euid: number }

export const parseStatus = (text: string): Status | undefined => {
  const name = /^Name:\t(.*)$/m.exec(text)?.[1]
  const ppid = /^PPid:\t(\d+)$/m.exec(text)?.[1]
  // Uid: real, effective, saved, filesystem.
  const euid = /^Uid:\t\d+\t(\d+)\t/m.exec(text)?.[1]
  if (name === undefined || ppid === undefined || euid === undefined) return undefined
  return { name, ppid: Number(ppid), euid: Number(euid) }
}

export const splitCmdline = (text: string): string[] => (text.endsWith('\0') ? text.slice(0, -1) : text).split('\0')

const status = async (pid: number, read: Read): Promise<Status | undefined> => {
  try {
    return parseStatus(await read(`/proc/${pid}/status`))
  } catch {
    return undefined
  }
}

/** The ancestor of `pid` (or `pid` itself) whose parent is Claude Code: the Bash call's top shell. */
export const topShell = async (pid: number, claudePid: number, read: Read): Promise<number | undefined> => {
  let current = pid
  for (let depth = 0; depth < 64; depth += 1) {
    const found = await status(current, read)
    if (found === undefined || found.ppid <= 1) return undefined
    if (found.ppid === claudePid) return current
    current = found.ppid
  }
  return undefined
}

/** A process the user can't fake: named sudo and running with effective uid 0. */
export const isRealSudo = async (pid: number, read: Read): Promise<boolean> => {
  const found = await status(pid, read)
  return found !== undefined && found.name === 'sudo' && found.euid === 0
}

export const parentOf = async (pid: number, read: Read): Promise<number | undefined> => (await status(pid, read))?.ppid

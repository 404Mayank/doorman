// The saved password in the Secret Service keyring (docs/spec.md § Password). Pure:
// register runs secret-tool and passes what it printed. The password only ever goes on stdin.

const attributes = (service: string, user: string) => ['application', service, 'user', user]

export const lookupArgv = (user: string) => ['secret-tool', 'lookup', ...attributes('doorman', user)]
export const storeArgv = (user: string) => ['secret-tool', 'store', '--label=doorman: sudo password', ...attributes('doorman', user)]
export const clearArgv = (user: string) => ['secret-tool', 'clear', ...attributes('doorman', user)]
// Looks up an entry nobody stores: it shows whether the service answers, and with no item
// to unlock it shouldn't raise a locked keyring's dialog.
export const probeArgv = (user: string) => ['secret-tool', 'lookup', ...attributes('doorman-probe', user)]

export type Lookup = { kind: 'found'; password: string } | { kind: 'missing' } | { kind: 'unavailable' }

/** `result` is undefined when secret-tool didn't run or ran out of time. */
export const readLookup = (result: { exitCode: number; stdout: string; stderr: string } | undefined): Lookup => {
  if (result?.exitCode === 0) return { kind: 'found', password: result.stdout }
  // A missing entry is exit 1 with nothing said; a missing service says why.
  return result?.exitCode === 1 && result.stderr === '' ? { kind: 'missing' } : { kind: 'unavailable' }
}

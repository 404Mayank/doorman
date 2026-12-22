// doorman's $.state contract: what the prompt pane and band draw. Never the password.

export type PromptView = {
  id: number
  kind: 'approve' | 'password'
  /** What sudo was given, after `sudo`. */
  argv: string[]
  /** The Bash command, when the request matched one. */
  command?: string
  /** The person ran it, with `!`. */
  isTyped?: boolean
  /** Every sudo the classifier listed in that command, each as its words after `sudo`. */
  sudos: string[][]
  expiresAt: number
  isRetry: boolean
  /** Requests waiting behind this one. */
  waiting: number
  /** A password is remembered (D15) and may be sent, so Approve needs no typing. False on the last try before a lock. */
  isPasswordHeld: boolean
  /** For a password prompt: the real sudo asking, verified through /proc. */
  sudoPid?: number
  /** pam_faillock locks the account until then, or until `faillock --reset` is run. */
  lockedUntil?: number | 'reset'
  /** Wrong passwords left before pam_faillock locks, once some are used or only one is left. */
  triesLeft?: number
}

declare module 'claude-code' {
  interface PluginState {
    doorman: {
      prompt: PromptView | null
      now: number
      isPlaced: boolean
      /** Bumped on each keystroke in the password field, to redraw its bullets. Never the text or its length. */
      typed: number
    }
  }
}

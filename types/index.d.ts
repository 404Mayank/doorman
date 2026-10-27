// doorman's $.state contract: what the prompt pane and band draw. Never the password.

export type PromptView = {
  id: number
  kind: 'approve' | 'password'
  /** What sudo was given, after `sudo`. */
  argv: string[]
  /** The Bash command, when the request matched one. */
  command?: string
  /** Every sudo the classifier listed in that command, each as its words after `sudo`. */
  sudos: string[][]
  expiresAt: number
  isRetry: boolean
  /** Requests waiting behind this one. */
  waiting: number
}

declare module 'claude-code' {
  interface PluginState {
    doorman: {
      prompt: PromptView | null
      now: number
      isPlaced: boolean
    }
  }
}

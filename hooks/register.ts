import type { Register } from 'claude-code'

import { classify } from './classify'
import type { Found } from './classify'
import { decideAfter, decideBefore } from './gate'

// The listener and shim aren't built yet, so D21's allow stays off (docs/spec.md § Gate).
const IS_ARMED = false

// Running Bash calls, for matching a sudo request to the command it came from.
const running = new Map<string, { command: string; agentId?: string; found: Found[] }>()

export const register: Register = on => {
  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e.input as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const situation = {
      classification: classify(command),
      agentId: e.agentId,
      approver: e.approver,
      ceiling: e.ceiling,
      isArmed: IS_ARMED,
    }
    const early = decideBefore(situation)
    if (early !== undefined) return early
    return decideAfter(situation, await next(e))
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    running.set(e.tool_use_id, { command: e.command, agentId: e.agentId, found: classify(e.command).found })
    try {
      return await next(e)
    } finally {
      running.delete(e.tool_use_id)
    }
  })
}

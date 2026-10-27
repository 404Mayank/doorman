import type { Register } from 'claude-code'

import { classify } from './classify'

export const register: Register = on => {
  on('tool.check', { tool: 'Bash' }, ($, e, next) => {
    $.ui.log(`doorman smoke: ${classify(String((e.input as { command?: unknown }).command))}`, { to: 'debug' })
    return next(e)
  })
}

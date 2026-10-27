export const classify = (command: string): boolean => /\bsudo\b/.test(command)

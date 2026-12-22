// The gate's decision for a Bash call, as a pure function. See docs/spec.md § Gate.

import type { EventResult } from 'claude-code'

import type { Classification } from './classify'

type Verdict = EventResult<'tool.check'>

export type Situation = {
  classification: Classification
  /** Set inside a subagent's or teammate's loop. */
  agentId?: string
  /** Who answers asks: `person`, `host`, or absent where nobody can be asked. */
  approver?: 'host' | 'person'
  /** The allowSubagents option is on. */
  allowsSubagents: boolean
  /** The session has a person at the prompt (`session.start`). */
  isInteractive: boolean
  /** The organization's most permissive verdict for the tool, if set. */
  ceiling?: Verdict['decision']
  /** The listener and the shim are live, so a sudo reaches the doorman prompt. */
  isArmed: boolean
  /** doorman's question would show the whole command. */
  isShownWhole: boolean
}

export const SU_FAMILY_DENY = "doorman: su, pkexec, run0 and doas can't be used here, so nothing was run. Use sudo instead (sudo -u <user> … for another user): the user is asked to approve it."
export const SUBAGENT_DENY =
  "doorman: subagents can't use sudo here, so this was not run. Don't look for another way to get root. Finish what you can, then put the exact sudo command and why it's needed in your final report, for the main session to run."
export const NO_PERSON_DENY = "doorman: sudo needs a person to approve it, and doorman can't ask one in this session, so it was not run. Don't retry: give the user the exact command to run in their own terminal."

/** Before the engine decides: a deny doorman makes whatever the engine would say. */
export const decideBefore = (situation: Situation): Verdict | undefined => {
  const kinds = situation.classification.found.map(one => one.kind)
  if (kinds.length === 0) return undefined
  if (situation.agentId !== undefined && !situation.allowsSubagents) return { decision: 'deny', reason: SUBAGENT_DENY }
  // A background subagent may have no approver, yet the main session's dialog can still be answered.
  const hasPerson = situation.agentId === undefined ? situation.approver === 'person' : situation.isInteractive
  if (!hasPerson) return { decision: 'deny', reason: NO_PERSON_DENY }
  // Last: it offers sudo, which only works where the two above don't apply.
  return kinds.every(kind => kind === 'sudo' || kind === 'sudoedit') ? undefined : { decision: 'deny', reason: SU_FAMILY_DENY }
}

/** After the engine decided: D21 lets a sudo-only command skip the mode's decider. */
export const decideAfter = (situation: Situation, verdict: Verdict): Verdict => {
  const isPlainModeAsk =
    verdict.decision === 'ask' &&
    verdict.rule === undefined &&
    verdict.hook === undefined &&
    verdict.setting === undefined &&
    verdict.plugin === undefined
  if (!isPlainModeAsk || !situation.isArmed || situation.ceiling === 'ask') return verdict
  if (!situation.classification.isSudoOnly || !situation.isShownWhole) return verdict
  return { decision: 'allow', reason: 'doorman: every command here is a sudo the doorman prompt will show before it runs.' }
}

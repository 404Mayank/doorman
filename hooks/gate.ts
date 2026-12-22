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
}

export const SU_FAMILY_DENY =
  'doorman: su, pkexec, run0 and doas cannot take a password here; use sudo, which asks for approval and the password in a doorman prompt.'
export const SUBAGENT_DENY = 'doorman: only the main session can use sudo; ask the user to run this from the main conversation.'
export const NO_PERSON_DENY = 'doorman: sudo needs a person at the doorman prompt, and nobody can be asked here.'

/** Before the engine decides: a deny doorman makes whatever the engine would say. */
export const decideBefore = (situation: Situation): Verdict | undefined => {
  const kinds = new Set(situation.classification.found.map(one => one.kind))
  if (kinds.has('su') || kinds.has('pkexec') || kinds.has('run0') || kinds.has('doas')) {
    return { decision: 'deny', reason: SU_FAMILY_DENY }
  }
  if (!kinds.has('sudo') && !kinds.has('sudoedit')) return undefined
  if (situation.agentId !== undefined && !situation.allowsSubagents) return { decision: 'deny', reason: SUBAGENT_DENY }
  // A background subagent may have no approver, yet the main session's dialog can still be answered.
  const hasPerson = situation.agentId === undefined ? situation.approver === 'person' : situation.isInteractive
  return hasPerson ? undefined : { decision: 'deny', reason: NO_PERSON_DENY }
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
  if (!situation.classification.isSudoOnly) return verdict
  return { decision: 'allow', reason: 'doorman: every command here is a sudo the doorman prompt will show before it runs.' }
}

/** Shared structural parser and formatting helpers for companion body action outcomes. */
import type { BodyAction } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { CompanionBodyActionOutcome } from './types.ts'

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isBodyAction(value: unknown): value is BodyAction {
  return value === 'comfort'
    || value === 'annoy'
    || value === 'calm'
    || value === 'reroll'
    || value === 'feed'
    || value === 'drink'
    || value === 'rest'
}

/**
 * Parse an optional body action response safely while remaining compatible with legacy `void` mocks.
 * @param raw - Untyped value returned by `actBody`.
 * @returns Normalized {@link CompanionBodyActionOutcome}, or `undefined` for `void` / unrecognized payloads.
 */
export function parseBodyActionOutcome(raw: unknown): CompanionBodyActionOutcome | undefined {
  if (!isObjectRecord(raw)) return undefined
  if (!isBodyAction(raw.action) || typeof raw.reactionLine !== 'string') return undefined
  const deltas: { readonly key: string; readonly label: string; readonly delta: number }[] = Array.isArray(raw.deltas)
    ? raw.deltas
      .filter(isObjectRecord)
      .filter(item =>
        typeof item.key === 'string'
        && typeof item.label === 'string'
        && typeof item.delta === 'number'
        && Number.isFinite(item.delta))
      .map(item => ({
        key: String(item.key),
        label: String(item.label),
        delta: Number(item.delta),
      }))
    : []
  return {
    action: raw.action,
    moodLabelBefore: typeof raw.moodLabelBefore === 'string' ? raw.moodLabelBefore : '',
    moodLabelAfter: typeof raw.moodLabelAfter === 'string' ? raw.moodLabelAfter : '',
    deltas,
    intimacyDelta: typeof raw.intimacyDelta === 'number' && Number.isFinite(raw.intimacyDelta) ? raw.intimacyDelta : 0,
    saturated: raw.saturated === true,
    reactionLine: raw.reactionLine,
  }
}

/**
 * Format a signed numeric delta cleanly without noisy trailing decimals.
 * @param delta - Numeric change value returned by the companion body action.
 * @returns Signed string such as `+12`, `-5`, or `0`.
 */
export function formatSignedBodyDelta(delta: number): string {
  const rounded = Number.isInteger(delta) ? delta : Number(delta.toFixed(1))
  return rounded > 0 ? `+${rounded}` : String(rounded)
}

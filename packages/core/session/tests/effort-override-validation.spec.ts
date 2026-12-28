/**
 * Validation tests for `request/effort-override` session events at the seed/load boundary.
 */

import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import {
  buildSessionHeader,
  checkSessionLog,
  deriveEventMessage,
  KNOWN_SESSION_EVENT_TYPES,
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
  type SessionId,
} from '../src/index.ts'

const SESSION_ID = brandString<SessionId>('effort-override-validation')

function makeOverrideEvent(data: unknown): SessionEvent {
  return {
    type: 'request/effort-override',
    seq: SessionSeq(0),
    time: 1_700_000_000_000,
    data,
  } as SessionEvent
}

describe('request/effort-override validation', () => {
  it('registers request/effort-override in KNOWN_SESSION_EVENT_TYPES and accepts valid payloads', () => {
    expect(KNOWN_SESSION_EVENT_TYPES.has('request/effort-override')).toBe(true)

    const valid = makeOverrideEvent({
      turn: 1,
      step: 1,
      effort: brandString<ReasoningEffortId>('low'),
      reason: 'light-step',
    })
    const result = checkSessionLog(
      SESSION_ID,
      buildSessionHeader(SESSION_ID, { createdAt: 1 }),
      [valid],
      SessionLogOffset(0),
      'snapshot',
    )
    expect(result.events).toHaveLength(1)
    expect(deriveEventMessage(valid)).toBeNull()
  })

  it.each([
    ['null payload', null],
    ['array payload', []],
    ['negative turn', { turn: -1, step: 1, effort: 'low', reason: 'r' }],
    ['non-integer turn', { turn: 1.5, step: 1, effort: 'low', reason: 'r' }],
    ['string turn', { turn: '1', step: 1, effort: 'low', reason: 'r' }],
    ['negative step', { turn: 1, step: -1, effort: 'low', reason: 'r' }],
    ['non-integer step', { turn: 1, step: 0.5, effort: 'low', reason: 'r' }],
    ['empty effort', { turn: 1, step: 1, effort: '', reason: 'r' }],
    ['non-string effort', { turn: 1, step: 1, effort: 123, reason: 'r' }],
    ['non-string reason', { turn: 1, step: 1, effort: 'low', reason: 42 }],
    ['missing reason', { turn: 1, step: 1, effort: 'low' }],
  ])('rejects invalid payload (%s) in both snapshot and detached restore modes', (_label, data) => {
    const header = buildSessionHeader(SESSION_ID, { createdAt: 1 })
    const event = makeOverrideEvent(data)
    for (const mode of ['snapshot', 'detached'] as const) {
      expect(() => checkSessionLog(
        SESSION_ID,
        structuredClone(header),
        [structuredClone(event)],
        SessionLogOffset(0),
        mode,
      )).toThrow(/seed request\/effort-override at index 0 has invalid payload/)
    }
  })

  it('rejects -0 turn/step in both snapshot (lossless JSON) and detached restore modes', () => {
    const header = buildSessionHeader(SESSION_ID, { createdAt: 1 })
    for (const data of [
      { turn: -0, step: 1, effort: 'low', reason: 'r' },
      { turn: 1, step: -0, effort: 'low', reason: 'r' },
    ]) {
      const event = makeOverrideEvent(data)
      expect(() => checkSessionLog(
        SESSION_ID,
        structuredClone(header),
        [structuredClone(event)],
        SessionLogOffset(0),
        'snapshot',
      )).toThrow(/not losslessly JSON-serializable/)
      expect(() => checkSessionLog(
        SESSION_ID,
        structuredClone(header),
        [structuredClone(event)],
        SessionLogOffset(0),
        'detached',
      )).toThrow(/seed request\/effort-override at index 0 has invalid payload/)
    }
  })
})

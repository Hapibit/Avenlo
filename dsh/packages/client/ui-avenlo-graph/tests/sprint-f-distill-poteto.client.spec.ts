// @vitest-environment jsdom
/**
 * Sprint F Wave F1 (Poteto Rule 2: RED-before-GREEN) regression for Graph distill-context:
 * - P2-UI-2: `clearPendingDistillContextFromEvent` scopes clears by `distillId` so an older card cannot wipe a newer card's distill
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearPendingDistillContext,
  clearPendingDistillContextFromEvent,
  getPendingDistillContext,
  recordPendingDistillContext,
} from '../src/client/distill-context.ts'

describe('Sprint F Wave F1 Graph Distill Context Poteto Regression (P2-UI-2)', () => {
  afterEach(() => {
    clearPendingDistillContext('sess-distill-1')
  })

  it('P2-UI-2: ignores clear event whose distillId does not match the active pending distill for that session', () => {
    recordPendingDistillContext({ sessionId: 'sess-distill-1', title: 'Card A', distillId: 'call-a' })
    recordPendingDistillContext({ sessionId: 'sess-distill-1', title: 'Card B', distillId: 'call-b' })

    // Card A unmounts/cancels -> MUST NOT wipe Card B's active pending distill!
    clearPendingDistillContextFromEvent({ sessionId: 'sess-distill-1', distillId: 'call-a' })
    expect(getPendingDistillContext('sess-distill-1')?.title).toBe('Card B')

    // Matching distillId clears cleanly
    clearPendingDistillContextFromEvent({ sessionId: 'sess-distill-1', distillId: 'call-b' })
    expect(getPendingDistillContext('sess-distill-1')).toBeUndefined()
  })
})

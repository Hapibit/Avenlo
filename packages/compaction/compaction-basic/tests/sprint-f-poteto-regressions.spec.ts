/**
 * Sprint F Wave F2 (Poteto Rule 2: RED-before-GREEN) regressions for compaction-basic:
 * - P2-Compaction-1: small-window / capped-threshold specs never invert `preCompactTokens < progressiveMaskTokens`
 * - P2-Compaction-2: `PreCompactionKey` includes `foldMode` so `'deep'` and `'granular'` keys never collide
 */
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { resolveCompactSpec, resolveConfig, resolveTargetPolicy } from '../src/config.ts'
import { buildPreCompactionKey, preCompactionKeysEqual } from '../src/precompact.ts'

describe('Sprint F Wave F2 Compaction Poteto Regressions (P2-Compaction)', () => {
  it('P2-Compaction-1: clamps preCompactTokens >= progressiveMaskTokens on small-window / maxThresholdTokens models', () => {
    const config = resolveConfig({
      thresholdRatio: 0.9,
      progressiveMaskRatio: 0.72,
      preCompactRatio: 0.75,
      maxThresholdTokens: 96_000,
      headroomTokens: 4_096,
      retainRatio: 0.16,
    })
    const policy = resolveTargetPolicy(config, { provider: 'aliyun-bailian', model: 'qwen-vl-max' })
    const spec = resolveCompactSpec(policy, 131_072, 8_192)
    expect(spec.progressiveMaskTokens).toBeGreaterThan(0)
    expect(spec.preCompactTokens).toBeGreaterThanOrEqual(spec.progressiveMaskTokens)
    expect(spec.preCompactTokens).toBeLessThan(spec.thresholdTokens)
  })

  it('P2-Compaction-2: PreCompactionKey includes foldMode and distinguishes deep vs granular keys', () => {
    const session = Session.create(SessionId('sprint-f-fold-key'))
    const seq1 = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
    const seq2 = session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'world' }],
        source: { kind: 'model', provider: 'mock', model: 'm' },
      }),
    }, { surfaceOp: 'append' }).seq

    const deepKey = buildPreCompactionKey(session, seq1, seq2, [seq1, seq2] as SessionSeq[], 'mock/m', 'deep')
    const granularKey = buildPreCompactionKey(session, seq1, seq2, [seq1, seq2] as SessionSeq[], 'mock/m', 'granular')
    expect(deepKey.foldMode).toBe('deep')
    expect(granularKey.foldMode).toBe('granular')
    expect(preCompactionKeysEqual(deepKey, granularKey)).toBe(false)
  })
})

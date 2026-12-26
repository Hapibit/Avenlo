/**
 * Unit tests for strict camelCase/snake_case alias normalization and zero-silent-drop
 * unknown-key rejection across all `@deepseek-ai/dsh-avenlo-memory` tools.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import {
  normalizeExperienceToolArgs,
  normalizeMemoryDraftArgs,
  normalizeMemoryForgetArgs,
  normalizeMemoryIndexArgs,
  normalizeMemoryProposeArgs,
  normalizeMemoryReviewArgs,
  normalizeMemorySearchArgs,
  normalizeMemoryWriteArgs,
  normalizeRecentNoteArgs,
  normalizeStudyReviewArgs,
} from '../src/tools-arg-aliases.ts'

describe('memory tool strict alias normalization & zero-silent-drop guards', () => {
  it('normalizes valid camelCase aliases across search, write, draft, forget, note, study_review, and experience tools', () => {
    expect(normalizeMemorySearchArgs({ query: 'tea', crossWorkspace: true, top_k: 5 } as never))
      .toMatchObject({ query: 'tea', cross_workspace: true, limit: 5 })

    expect(normalizeMemoryWriteArgs({
      text: 'Prefers dark roast',
      expiresAt: '2026-12-31T00:00:00Z',
      derivedFrom: ['m1'],
      sourceSeq: 7,
      artifactRef: 'notes/a.md',
      evolutionIntent: 'change',
    } as never, 'remember')).toMatchObject({
      expires_at: '2026-12-31T00:00:00.000Z',
      derived_from: ['m1'],
      source_seq: 7,
      artifact_ref: 'notes/a.md',
      evolution_intent: 'change',
    })

    expect(normalizeMemoryDraftArgs({ derivedFrom: ['m2'], sourceSeq: 9 } as never))
      .toMatchObject({ derived_from: ['m2'], source_seq: 9 })

    expect(normalizeMemoryForgetArgs({ ids: ['m1'], sourceSeq: 3 } as never))
      .toMatchObject({ ids: ['m1'], source_seq: 3 })

    expect(normalizeRecentNoteArgs({ memoryIds: ['m1'], sourceSeq: 4 } as never))
      .toMatchObject({ memory_ids: ['m1'], source_seq: 4 })

    expect(normalizeStudyReviewArgs({ id: 'm1', rating: 3, sourceSeq: 5 } as never))
      .toMatchObject({ source_seq: 5 })

    expect(normalizeExperienceToolArgs({ action: 'remember', candidateId: 'cand-1' } as never))
      .toMatchObject({ action: 'remember', candidate_id: 'cand-1' })

    expect(normalizeMemoryProposeArgs({ text: 'pitfall', evidenceRefs: ['src/a.ts'] } as never))
      .toMatchObject({ evidence_refs: ['src/a.ts'] })
  })

  it('rejects conflicting dual keys and wrong-typed alias values loudly', () => {
    expect(() => normalizeMemorySearchArgs({ query: 'tea', limit: 5, top_k: 8 } as never))
      .toThrow('冲突')
    expect(() => normalizeMemorySearchArgs({ query: 'tea', crossWorkspace: 'true' } as never))
      .toThrow('布尔值')
    expect(() => normalizeMemorySearchArgs({ query: 'tea', topK: 3.5 } as never))
      .toThrow('安全整数')
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2026-01-01', expiresAt: '2026-02-01' } as never, 'remember'))
      .toThrow('冲突')
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2026-02-31T00:00:00Z' }, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2025-02-29T00:00:00Z' }, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2026-12-31' }, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2026-12-31T10:00:00' }, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ expires_at: '2026-12-31T10:00:00+25:00' }, 'remember'))
      .toThrow(ToolArgsError)
    expect(normalizeMemoryWriteArgs({ expires_at: '2024-02-29T12:00:00+08:00' }, 'remember').expires_at)
      .toBe('2024-02-29T04:00:00.000Z')
    expect(() => normalizeMemoryWriteArgs({ merge: ['m1'] } as never, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ merge: ['m1', ' m1 '] } as never, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ merge: ['m1', ''] } as never, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ merge: ['m1', 'm2'], replaces: 'm3' } as never, 'remember'))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryReviewArgs({ ids: [] }))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryReviewArgs({ ids: ['d1', ' d1 '] }))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryReviewArgs({ ids: ['d1', ''] }))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryReviewArgs({ ids: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9'] }))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryWriteArgs({ evolutionIntent: 'overwrite' } as never, 'correct'))
      .toThrow('evolution_intent')
  })

  it('rejects unrecognized keys loudly across all memory tools so parameters are never silently dropped', () => {
    expect(() => normalizeMemoryIndexArgs({ domain: 'personal', filter: 'x' } as never))
      .toThrow('不支持的参数字段 filter')
    expect(() => normalizeMemorySearchArgs({ query: 'tea', max_results: 5 } as never))
      .toThrow('不支持的参数字段 max_results')
    expect(() => normalizeMemoryWriteArgs({ text: 'ok', merge: ['m1'] } as never, 'correct'))
      .toThrow('不支持的参数字段 merge')
    expect(() => normalizeMemoryReviewArgs({ ids: ['m1'], approve: true } as never))
      .toThrow('不支持的参数字段 approve')
    expect(() => normalizeExperienceToolArgs({ action: 'list', candidate_id: 'cand-1' } as never))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryProposeArgs({ text: 'pitfall', evidence_refs: ['a'], evidenceRefs: ['b'] } as never))
      .toThrow(ToolArgsError)
    expect(() => normalizeMemoryProposeArgs({ text: 'pitfall', refs: ['a'] } as never))
      .toThrow(ToolArgsError)
  })
})

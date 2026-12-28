import { expect, it, vi } from 'vitest'
import { verifyRagliteSearch } from '../src/raglite/citations.ts'
import type { KnowledgeReadResult, KnowledgeSearchResponse } from '../src/types.ts'

const path = '.avenlo/knowledge/guide.pdf'
const sha256 = 'a'.repeat(64)
const revisionId = '36a7488c-2062-4fce-9d2a-44e741b10014'
const excerpt = '台风造成滞留时，每晚报销上限为 620 元。'

it('quotes the retrieved passage near the end of a long physical page', async () => {
  const content = '费用说明。'.repeat(1550) + '\n' + excerpt + '\n审批须留存记录。'
  const read = vi.fn(async (): Promise<KnowledgeReadResult> => ({
    path, format: 'pdf', page: 2, currentSha256: sha256, indexedSha256: sha256, revisionId, stale: false, content,
  }))
  const raw: KnowledgeSearchResponse = { workspaceRoot: 'a', autoSynced: false, totalHits: 1, hits: [
    { path, format: 'pdf', page: 2, sha256, revisionId, score: 1, snippet: excerpt },
  ] }
  const result = await verifyRagliteSearch({ read, currentRevisionIds: async () => new Set([revisionId]) },
    'a', raw, new AbortController().signal, async () => {}, true)
  expect(result.hits[0]?.snippet).toContain('620')
  expect(result.hits[0]?.verifiedSource?.content).toContain(excerpt)
  expect(result.hits[0]?.verifiedSource?.content.length).toBeLessThanOrEqual(4000)
})

it('drops evidence revoked while ownership is checked at the end of a lookup', async () => {
  let active = true
  const result = await verifyRagliteSearch({
    read: async () => ({ path, format: 'pdf', page: 2, currentSha256: sha256, revisionId, stale: false, content: excerpt }),
    currentRevisionIds: async () => active ? new Set([revisionId]) : new Set(),
  }, 'a', { workspaceRoot: 'a', autoSynced: false, totalHits: 1, hits: [
    { path, format: 'pdf', page: 2, sha256, revisionId, score: 1, snippet: excerpt },
  ] }, new AbortController().signal, async () => { active = false }, true)
  expect(result.hits).toEqual([])
  expect(result.avenloKnowledgeCitations).toEqual([])
})

it('does not cite an adjacent page on its own when the ranked passage fails verification', async () => {
  const hit = { path, format: 'pdf' as const, sha256, revisionId, snippet: excerpt, score: 1 }
  const result = await verifyRagliteSearch({
    read: async (_path, slice) => ({
      path, format: 'pdf', page: slice?.page ?? 1, currentSha256: sha256, revisionId,
      stale: false, content: slice?.page === 1 ? 'Different source text' : excerpt,
    }),
    currentRevisionIds: async () => new Set([revisionId]),
  }, 'a', {
    workspaceRoot: 'a', autoSynced: false, totalHits: 1,
    hits: [{ ...hit, page: 1 }], supportingHits: [{ ...hit, page: 2, score: 0 }],
  }, new AbortController().signal, async () => {}, true)
  expect(result.hits).toEqual([])
  expect(result.supportingHits).toEqual([])
  expect(result.avenloKnowledgeCitations).toEqual([])
})

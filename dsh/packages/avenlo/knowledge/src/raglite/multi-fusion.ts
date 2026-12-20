/**
 * Multi-library RRF search fusion, status/file collation, and fatal search error classification.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/multi-fusion
 */

import { z } from 'zod'
import type { WorkspaceKnowledgeAccess } from '../access.ts'
import { WorkerTaskAbortedError } from '../shared/abort.ts'
import type {
  KnowledgeFileDetail,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
} from '../types.ts'
import { UnavailableOriginalError } from './originals.ts'
import { RagliteSchemaError } from './sqlite-index.ts'

const MULTI_LIBRARY_RRF_K = 60
const MULTI_LIBRARY_SCORE_FLOOR = 0.2

export function mergeRetrievalMode(
  modes: readonly (KnowledgeSearchResponse['retrievalMode'] | undefined)[],
): KnowledgeSearchResponse['retrievalMode'] | undefined {
  const present = modes.filter((m): m is NonNullable<KnowledgeSearchResponse['retrievalMode']> => m !== undefined)
  if (present.length === 0) return undefined
  if (present.includes('hybrid')) return 'hybrid'
  const unique = new Set(present)
  if (unique.size > 1) return 'hybrid'
  return present[0]
}

export function compareFiles(a: KnowledgeFileDetail, b: KnowledgeFileDetail): number {
  return a.path.localeCompare(b.path) || (a.libraryId ?? '').localeCompare(b.libraryId ?? '')
}

function normalizeLibraryHitScore(
  score: number,
  retrievalMode: KnowledgeSearchResponse['retrievalMode'],
  reranked: boolean | undefined,
  maxAbsScore: number,
): number {
  if (!Number.isFinite(score) || score <= 0) return 0
  if (reranked) return Math.min(1, score)
  if ((retrievalMode === 'hybrid' || retrievalMode === 'vector' || retrievalMode === 'lexical') && maxAbsScore <= 0.02) {
    return Math.min(1, score * MULTI_LIBRARY_RRF_K)
  }
  if (retrievalMode === 'lexical') {
    return score / (score + 4)
  }
  return Math.min(1, score)
}

interface RankedLibraryHitCandidate {
  readonly hit: KnowledgeSearchHit
  readonly fusedScore: number
  readonly absScore: number
  readonly normalizedScore: number
}

function compareRankedCandidates(a: RankedLibraryHitCandidate, b: RankedLibraryHitCandidate): number {
  return b.fusedScore - a.fusedScore
    || b.absScore - a.absScore
    || b.normalizedScore - a.normalizedScore
    || (a.hit.libraryId ?? '').localeCompare(b.hit.libraryId ?? '')
    || a.hit.path.localeCompare(b.hit.path)
    || (a.hit.page ?? 0) - (b.hit.page ?? 0)
}

function fusionHitDedupKey(hit: KnowledgeSearchHit): string {
  return `${hit.libraryId ?? ''}\0${hit.path}\0${hit.page ?? ''}\0${hit.startLine ?? ''}\0${hit.sha256}`
}

/**
 * Fuse per-library search responses using score-floored reciprocal rank fusion.
 * @param perStore - Ranked search responses collected from each queried RAGLite library.
 * @param topK - Maximum fused hits to retain.
 * @returns Deduplicated, fused top-K search hits ordered by fused score.
 */
export function fuseMultiLibraryHits(
  perStore: readonly KnowledgeSearchResponse[],
  topK: number,
): readonly KnowledgeSearchHit[] {
  const deduped = new Map<string, RankedLibraryHitCandidate>()
  for (const response of perStore) {
    const maxAbsScore = Math.max(...response.hits.map(hit => Math.abs(hit.score)), 1e-9)
    for (const [rank, hit] of response.hits.entries()) {
      const absScore = normalizeLibraryHitScore(hit.score, response.retrievalMode, response.reranked, maxAbsScore)
      const confidence = absScore <= 0 ? 0 : Math.min(1, absScore / MULTI_LIBRARY_SCORE_FLOOR)
      const fusedScore = confidence / (MULTI_LIBRARY_RRF_K + rank + 1)
      const normalizedScore = hit.score > 0 ? hit.score / maxAbsScore : 0
      const candidate: RankedLibraryHitCandidate = { hit, fusedScore, absScore, normalizedScore }
      const key = fusionHitDedupKey(hit)
      const existing = deduped.get(key)
      if (existing === undefined || compareRankedCandidates(candidate, existing) < 0) {
        deduped.set(key, candidate)
      }
    }
  }
  const rankedCandidates = [...deduped.values()].sort(compareRankedCandidates)
  return rankedCandidates.slice(0, topK).map(({ hit, fusedScore }) => ({
    ...hit,
    score: fusedScore,
  }))
}

export function isFatalMultiLibrarySearchError(reason: unknown): reason is Error {
  if (reason instanceof z.ZodError
    || reason instanceof SyntaxError
    || reason instanceof RangeError
    || reason instanceof RagliteSchemaError
    || reason instanceof UnavailableOriginalError
    || reason instanceof WorkerTaskAbortedError) {
    return true
  }
  if (!(reason instanceof Error)) return false
  if ('errcode' in reason && (reason.errcode === 11 || reason.errcode === 26)) return true
  if (reason.name === 'AbortError'
    || reason.name === 'ZodError'
    || reason.name === 'SyntaxError'
    || reason.name === 'RangeError'
    || reason.name === 'RagliteSchemaError'
    || reason.name === 'UnavailableOriginalError'
    || reason.name === 'WorkerTaskAbortedError') {
    return true
  }
  const msg = reason.message
  return msg.includes('database disk image is malformed')
    || msg.includes('file is not a database')
    || msg.includes('SQLITE_CORRUPT')
    || msg.includes('SQLITE_NOTADB')
    || msg.includes('清单格式')
    || msg.includes('版本或归属不匹配')
    || msg.includes('SHA-256')
    || msg.includes('已损坏')
    || msg.includes('已删除或不可用')
    || msg.includes('向量模型设置已变化')
    || msg.includes('检索条数无效')
}

export async function collectAllFiles(store: WorkspaceKnowledgeAccess, signal?: AbortSignal): Promise<readonly KnowledgeFileDetail[]> {
  const items: KnowledgeFileDetail[] = []
  let offset = 0
  for (;;) {
    signal?.throwIfAborted()
    const page = await store.files(offset, 100, signal)
    items.push(...page.items)
    offset += page.items.length
    if (offset >= page.total || page.items.length === 0) break
  }
  return items
}

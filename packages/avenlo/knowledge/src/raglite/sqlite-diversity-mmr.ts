/**
 * Pure multi-document oversampling, Token Jaccard MMR deduplication, and Reciprocal Rank Fusion helpers.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-diversity-mmr
 */

import {
  fastLowerNfkc,
  forEachHanNgram,
  HAN_RUN,
  RAW_TOKEN_PATTERN,
} from './query-encoding.ts'
import type { RagliteChunkDiversityMeta } from './sqlite-types.ts'

const MMR_NEAR_DUP_JACCARD_THRESHOLD = 0.80
const MMR_REDUNDANCY_PENALTY = 0.45

/**
 * Extract normalized word and Han unigram/bigram token sets used for same-document MMR Jaccard similarity.
 * @param text - Chunk body text (raw or pre-lowercased NFKC).
 * @param alreadyNormalizedLower - Whether `text` is already NFKC-lowercased.
 * @returns Token set for Jaccard overlap checks.
 */
export function tokenizeForMmrJaccard(text: string, alreadyNormalizedLower = false): ReadonlySet<string> {
  const normalized = alreadyNormalizedLower ? text : fastLowerNfkc(text)
  const tokens = new Set<string>()
  for (const raw of normalized.match(RAW_TOKEN_PATTERN) ?? []) {
    if (HAN_RUN.test(raw)) {
      forEachHanNgram(
        raw,
        (ch, isStop) => { if (!isStop) tokens.add(ch) },
        (bg, bothStop) => { if (!bothStop) tokens.add(bg) },
      )
    } else if (raw.length > 0) {
      tokens.add(raw)
    }
  }
  return tokens
}

function tokenJaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left]
  let intersection = 0
  for (const token of smaller) if (larger.has(token)) intersection += 1
  return intersection === 0 ? 0 : intersection / (left.size + right.size - intersection)
}

/**
 * Compute the per-document hit cap used to preserve cross-document diversity in multi-document scopes.
 * @param limit - Final requested hit limit.
 * @returns Per-document cap (`>= 2`).
 */
export function computeMultiDocPerDocCap(limit: number): number {
  return Math.max(2, Math.ceil(limit * 0.5))
}

/**
 * Select an oversampled lane slice while reserving room across documents in multi-document scopes.
 * @param sorted - Pre-sorted lane candidates (`score` descending, `chunkId` ascending).
 * @param oversample - Maximum number of lane items to keep for fusion.
 * @param limit - Target final hit limit used to derive per-document lane cap.
 * @param activeDocCount - Number of active documents in the search scope.
 * @param metaByChunkId - Document ownership lookup table for candidate chunks.
 * @returns Deterministically sorted oversampled lane slice.
 */
export function selectOversampledLane(
  sorted: readonly { readonly chunkId: string; readonly score: number }[],
  oversample: number,
  limit: number,
  activeDocCount: number,
  metaByChunkId: ReadonlyMap<string, RagliteChunkDiversityMeta>,
): Array<{ readonly chunkId: string; readonly score: number }> {
  if (activeDocCount <= 1 || sorted.length <= oversample) return sorted.slice(0, oversample)
  const lanePerDocCap = Math.max(limit, Math.ceil(oversample * 0.5))
  const selected: Array<{ readonly chunkId: string; readonly score: number }> = []
  const deferred: Array<{ readonly chunkId: string; readonly score: number }> = []
  const docCounts = new Map<string, number>()
  for (const item of sorted) {
    const docId = metaByChunkId.get(item.chunkId)?.docId ?? item.chunkId
    const count = docCounts.get(docId) ?? 0
    if (count < lanePerDocCap) {
      selected.push(item)
      docCounts.set(docId, count + 1)
      if (selected.length >= oversample) break
    } else {
      deferred.push(item)
    }
  }
  for (const item of deferred) {
    if (selected.length >= oversample) break
    selected.push(item)
  }
  return selected.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
}

/**
 * Apply deterministic multi-document per-doc capping and same-document Token Jaccard MMR redundancy damping.
 * Single-document scopes (`activeDocCount <= 1` or single-document hit pools) bypass the per-doc cap while keeping
 * near-duplicate suppression for overlapping windows.
 * @param ranked - Pre-sorted candidate hits (`score` descending, `chunkId` tie-break).
 * @param limit - Target number of returned hits.
 * @param activeDocCount - Number of active documents in the search scope.
 * @param metaByChunkId - Document ownership and body lookup table for candidates.
 * @param resolveMmrTokens - Optional token-set resolver for same-document Jaccard MMR redundancy damping.
 * @returns Deterministically diversified top-`limit` hits.
 */
export function selectDiverseRagliteHits(
  ranked: readonly { readonly chunkId: string; readonly score: number }[],
  limit: number,
  activeDocCount: number,
  metaByChunkId: ReadonlyMap<string, RagliteChunkDiversityMeta>,
  resolveMmrTokens?: (chunkId: string) => ReadonlySet<string> | undefined,
): Array<{ readonly chunkId: string; readonly score: number }> {
  if (ranked.length <= 1 || limit <= 1) return ranked.slice(0, limit)
  const targetCount = Math.min(limit, ranked.length)
  const docIds = new Array<string>(ranked.length)
  const distinctDocs = new Set<string>()
  let isNonNegativeDescending = true
  let prevScore = Number.POSITIVE_INFINITY
  for (let i = 0; i < ranked.length; i += 1) {
    const item = ranked[i]
    const docId = item !== undefined ? (metaByChunkId.get(item.chunkId)?.docId ?? item.chunkId) : ''
    docIds[i] = docId
    distinctDocs.add(docId)
    if (item === undefined || item.score < 0 || item.score > prevScore) isNonNegativeDescending = false
    else prevScore = item.score
  }

  const perDocCap = activeDocCount > 1 && distinctDocs.size > 1 ? computeMultiDocPerDocCap(limit) : limit
  const selected: Array<{ readonly chunkId: string; readonly score: number }> = []
  const chosenFlags = new Uint8Array(ranked.length)
  const maxSameDocSim = new Float64Array(ranked.length)
  const computedSimCount = new Uint32Array(ranked.length)
  const docCounts = new Map<string, number>()
  const selectedByDoc = new Map<string, number[]>()
  const tokenCache = new Array<ReadonlySet<string> | undefined>(ranked.length)

  const getTokens = (idx: number): ReadonlySet<string> => {
    let cached = tokenCache[idx]
    if (cached === undefined) {
      const chunkId = ranked[idx]?.chunkId
      cached = (chunkId !== undefined ? resolveMmrTokens?.(chunkId) : undefined)
        ?? tokenizeForMmrJaccard(chunkId !== undefined ? (metaByChunkId.get(chunkId)?.body ?? '') : '')
      tokenCache[idx] = cached
    }
    return cached
  }

  const pickBestCandidate = (respectCap: boolean): number => {
    let bestIdx = -1
    let bestEffective = Number.NEGATIVE_INFINITY
    let bestChunkId = ''
    for (let i = 0; i < ranked.length; i += 1) {
      if (chosenFlags[i] !== 0) continue
      const candidate = ranked[i]
      if (candidate === undefined) continue
      if (isNonNegativeDescending && bestIdx !== -1 && candidate.score < bestEffective) break
      const docId = docIds[i] ?? candidate.chunkId
      if (respectCap && (docCounts.get(docId) ?? 0) >= perDocCap) continue
      const chosenSameDoc = selectedByDoc.get(docId)
      if (chosenSameDoc !== undefined) {
        let checked = computedSimCount[i] ?? 0
        if (checked < chosenSameDoc.length) {
          const candTokens = getTokens(i)
          let maxSim = maxSameDocSim[i] ?? 0
          if (candTokens.size > 0) {
            for (; checked < chosenSameDoc.length; checked += 1) {
              const prevIdx = chosenSameDoc[checked]
              if (prevIdx === undefined) continue
              const prevTokens = getTokens(prevIdx)
              if (prevTokens.size > 0) maxSim = Math.max(maxSim, tokenJaccardSimilarity(prevTokens, candTokens))
            }
          }
          maxSameDocSim[i] = maxSim
          computedSimCount[i] = chosenSameDoc.length
        }
      }
      const sim = maxSameDocSim[i] ?? 0
      const effective = sim >= MMR_NEAR_DUP_JACCARD_THRESHOLD ? candidate.score * (1 - MMR_REDUNDANCY_PENALTY * sim) : candidate.score
      if (bestIdx === -1 || effective > bestEffective
        || (effective === bestEffective && candidate.chunkId.localeCompare(bestChunkId) < 0)) {
        bestIdx = i
        bestEffective = effective
        bestChunkId = candidate.chunkId
      }
    }
    return bestIdx
  }

  for (const respectCap of [true, false]) {
    while (selected.length < targetCount) {
      const nextIdx = pickBestCandidate(respectCap)
      if (nextIdx === -1) break
      const chosen = ranked[nextIdx]
      if (chosen === undefined) break
      chosenFlags[nextIdx] = 1
      selected.push(chosen)
      const chosenDocId = docIds[nextIdx] ?? chosen.chunkId
      docCounts.set(chosenDocId, (docCounts.get(chosenDocId) ?? 0) + 1)
      let indices = selectedByDoc.get(chosenDocId)
      if (indices === undefined) {
        indices = []
        selectedByDoc.set(chosenDocId, indices)
      }
      indices.push(nextIdx)
    }
  }
  return selected
}

function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  weights: readonly number[],
  k = 60,
): Array<{ readonly chunkId: string; readonly score: number }> {
  const scores = new Map<string, number>()
  for (const [laneIndex, ranking] of rankings.entries()) {
    const weight = weights[laneIndex] ?? 1
    for (const [rank, chunkId] of ranking.entries()) scores.set(chunkId, (scores.get(chunkId) ?? 0) + weight / (k + rank))
  }
  return [...scores.entries()]
    .map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
}

/**
 * Fuse dense, lexical, and exact-match lanes with intent-aware Reciprocal Rank Fusion weights.
 * @param denseRanked - Dense cosine candidate lane.
 * @param lexicalRanked - BM25F lexical candidate lane.
 * @param exactRanked - Exact-phrase/compound candidate lane.
 * @param isExactIntent - Whether the query signals an identifier/clause exact-match intent.
 * @param includeCandidates - Whether Host-side reranking candidates are requested.
 * @returns Deterministically fused candidate list ordered by RRF score descending.
 */
export function fuseSearchLanes(
  denseRanked: readonly { readonly chunkId: string; readonly score: number }[],
  lexicalRanked: readonly { readonly chunkId: string; readonly score: number }[],
  exactRanked: readonly { readonly chunkId: string; readonly score: number }[],
  isExactIntent: boolean,
  includeCandidates: boolean | undefined,
): Array<{ readonly chunkId: string; readonly score: number }> {
  if (denseRanked.length === 0) {
    return includeCandidates === true ? reciprocalRankFusion([lexicalRanked.map(i => i.chunkId)], [1.0]) : [...lexicalRanked]
  }
  const denseIds = denseRanked.map(i => i.chunkId)
  const lexicalIds = lexicalRanked.map(i => i.chunkId)
  const exactIds = exactRanked.map(i => i.chunkId)
  const denseTop = denseRanked[0]?.score ?? 0
  const denseTail = denseRanked[Math.min(denseRanked.length - 1, 9)]?.score ?? denseTop
  const lowDenseContrast = denseRanked.length >= 5 && (denseTop - denseTail) < 0.05
  if (isExactIntent && exactIds.length > 0) return reciprocalRankFusion([denseIds, lexicalIds, exactIds], [0.25, 0.40, 0.35])
  if (isExactIntent) return reciprocalRankFusion([denseIds, lexicalIds], [0.35, 0.65])
  if (exactIds.length > 0) {
    return reciprocalRankFusion([denseIds, lexicalIds, exactIds], lowDenseContrast ? [0.28, 0.40, 0.32] : [0.50, 0.28, 0.22])
  }
  return reciprocalRankFusion([denseIds, lexicalIds], [0.68, 0.32])
}

/**
 * Adapted from CodfishYao/dsh-knowledge-base-local 1.2.6, commit
 * e98ccfc3ff9113f2dc686ff6eeec408331c466ee (MIT), src/tokenize.js and src/util.js.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/codfish/tokenize
 */

import { extractCompoundIdentifiers } from '../bm25.ts'

const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u
const LATIN_CHAR = /[a-z0-9_+.#]/i

const EN_STOP = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'for', 'from',
  'had', 'has', 'have', 'he', 'her', 'his', 'i', 'if', 'in', 'into', 'is', 'it',
  'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'she', 'so', 'that',
  'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'was',
  'we', 'were', 'what', 'when', 'which', 'who', 'will', 'with', 'you', 'your',
])

const ZH_STOP = new Set([
  '的', '了', '是', '在', '和', '与', '及', '或', '也', '就', '都', '而', '被',
  '把', '对', '为', '以', '于', '中', '上', '下', '个', '这', '那', '有', '我',
  '你', '他', '它', '们', '之', '其', '并', '但', '很', '还', '要', '会', '能',
  '可', '吗', '呢', '啊', '吧', '着', '过', '得', '地', '嘛', '呀',
])

/**
 * Segment Codfish search text into Latin terms and overlapping CJK bigrams.
 * @param text - Free text to normalize and tokenize.
 * @returns Ordered terms, including repetitions.
 */
export function terms(text: string): string[] {
  const out: string[] = []
  const source = text.normalize('NFKC').toLowerCase()
  let at = 0
  while (at < source.length) {
    const char = source.charAt(at)
    if (CJK_CHAR.test(char)) {
      let end = at + 1
      while (CJK_CHAR.test(source.charAt(end))) end++
      if (end - at === 1) {
        if (!ZH_STOP.has(char)) out.push(char)
      } else {
        for (let index = at; index + 1 < end; index++) {
          const first = source.charAt(index)
          const second = source.charAt(index + 1)
          if (ZH_STOP.has(first) && ZH_STOP.has(second)) continue
          out.push(first + second)
        }
      }
      at = end
      continue
    }
    if (LATIN_CHAR.test(char)) {
      let end = at + 1
      while (LATIN_CHAR.test(source.charAt(end))) end++
      const word = source.slice(at, end).replace(/^[.#+]+|[.#+]+$/g, '')
      if ((word.length >= 2 || /^\d$/.test(word)) && !EN_STOP.has(word)) out.push(word)
      at = end
      continue
    }
    at++
  }
  const seenLatin = new Set(out)
  for (const compound of extractCompoundIdentifiers(source)) {
    if (!seenLatin.has(compound)) {
      seenLatin.add(compound)
      out.push(compound)
    }
    if (compound.includes('.') || compound.includes('-') || compound.includes('/')) {
      for (const part of compound.split(/[.\-/]/u)) {
        if (part.length >= 2 && !EN_STOP.has(part) && !seenLatin.has(part)) {
          seenLatin.add(part)
          out.push(part)
        }
      }
    }
  }
  return out
}

/**
 * Count the terms used by Codfish BM25 and its local lexical hash.
 * @param tokens - Ordered, normalized terms.
 * @returns A frequency map with one entry per distinct term.
 */
export function termFrequency(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1)
  return counts
}

/** Committed workspace corpus statistics used to rank eligible chunks. */
export interface CorpusStats {
  readonly df: ReadonlyMap<string, number>
  readonly avgdl: number
  readonly total: number
}

/**
 * Compute the term weighting shared by Codfish BM25 and hashing.
 * @param df - Count of chunks containing this term.
 * @param total - Count of chunks in the corpus.
 * @returns Inverse document frequency with Codfish smoothing.
 */
export function idf(df: number, total: number): number {
  return Math.log((total + 1) / (df + 0.5)) + 1
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * Build Codfish's signed, normalized lexical hashing vector.
 * @param frequencies - Counts of the normalized terms.
 * @param dimension - Hash bucket count.
 * @param stats - Statistics from the same published corpus as the query.
 * @returns A deterministic lexical feature vector.
 */
export function hashVector(frequencies: ReadonlyMap<string, number>, dimension: number, stats: CorpusStats): Float32Array {
  const vector = new Float32Array(dimension)
  for (const [term, count] of frequencies) {
    const hash = fnv1a(term)
    const index = hash % dimension
    const sign = (hash & 0x80000000) !== 0 ? -1 : 1
    vector[index] = (vector[index] ?? 0) + sign * (1 + Math.log(count)) * idf(stats.df.get(term) ?? 0, stats.total)
  }
  normalizeVector(vector)
  return vector
}

/**
 * L2-normalize a floating-point vector in place.
 * @param vector - Vector to normalize.
 * @returns Whether the vector has a finite, nonzero length.
 */
export function normalizeVector(vector: Float32Array): boolean {
  let squaredLength = 0
  for (const component of vector) squaredLength += component * component
  const norm = Math.sqrt(squaredLength)
  if (norm <= 0 || !Number.isFinite(norm)) return false
  for (const [index, component] of vector.entries()) vector[index] = component / norm
  return true
}

/**
 * Compute Codfish's dot product over L2-normalized vectors.
 * @param left - First vector.
 * @param right - Second vector.
 * @returns The cosine similarity, or zero for different dimensions.
 */
export function cosine(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) return 0
  let dot = 0
  for (const [index, component] of left.entries()) dot += component * (right[index] ?? 0)
  return dot
}

/**
 * Compute Codfish BM25 over a chunk's term frequencies.
 * @param frequencies - Normalized chunk terms and counts.
 * @param queryTerms - Ordered normalized query terms.
 * @param stats - Committed corpus statistics.
 * @param uniqueTerms - Chunk length under Codfish's distinct-term convention.
 * @returns Raw BM25 score.
 */
export function bm25(
  frequencies: ReadonlyMap<string, number>,
  queryTerms: readonly string[],
  stats: CorpusStats,
  uniqueTerms: number,
): number {
  const k1 = 1.2
  const b = 0.75
  const dl = uniqueTerms || 1
  let score = 0
  for (const term of queryTerms) {
    const tf = frequencies.get(term)
    if (!tf) continue
    const weight = idf(stats.df.get(term) ?? 0, stats.total)
    score += (weight * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / stats.avgdl))
  }
  return score
}

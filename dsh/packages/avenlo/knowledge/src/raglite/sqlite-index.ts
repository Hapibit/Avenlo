/**
 * Cross-platform `node:sqlite` + BM25F FTS5 + dense vector + RRF index for RAGLite workspace revisions.
 * Eliminates external CPython/DuckDB subprocesses while preserving revision-scoped retrieval, v1->v2 migration, and adjacent support.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/sqlite-index
 */

import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { throwIfWorkerAborted, WorkerTaskAbortedError } from '../codfish/search.ts'
import { normalizeVector } from '../codfish/tokenize.ts'
import {
  buildBilingualQueryConcepts,
  detectExactQueryIntent,
  expandBilingualEngineeringSynonyms,
  extractCompoundIdentifiers,
  hasOrderedProximity,
  isStructuralTocChunk,
  isTocQuery,
} from '../bm25.ts'
import type { KnowledgeChunk, KnowledgeFileFormat, KnowledgeSearchHit } from '../types.ts'

const RAGLITE_APP_ID = 0x4156524c
/** Current monotonic SQLite user_version for the 3-column BM25F RAGLite schema. */
export const RAGLITE_SCHEMA_VERSION = 3

/** Error thrown when an existing SQLite database belongs to a different format or an incompatible higher RAGLite schema version. */
export class RagliteSchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RagliteSchemaError'
  }
}
const MAX_VECTOR_CACHE_ENTRIES = 8
const MAX_VECTOR_CACHE_BYTES = 32 * 1024 * 1024
const MAX_CHUNK_CACHE_BYTES = 16 * 1024 * 1024
const MAX_LEXICAL_CORPUS_CHUNKS = 4096
const MAX_OPEN_RAGLITE_DBS = 16
const MAX_PREPARED_STATEMENTS_PER_DB = 64
const MAX_TRACKED_COUNTER_PATHS = 64
const VECTOR_CANCEL_CHECK_INTERVAL = 512
const MAX_FTS_QUERY_TOKENS = 128
const MAX_RERANK_CANDIDATE_CHARS = 1_800
const MAX_DOC_ID_CACHE_ENTRIES = 16_384
const MMR_NEAR_DUP_JACCARD_THRESHOLD = 0.80
const MMR_REDUNDANCY_PENALTY = 0.45
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

const BM25F_K1 = 1.2
const BM25F_WEIGHT_PATH = 3.0
const BM25F_WEIGHT_SECTION = 2.0
const BM25F_WEIGHT_BODY = 1.0
const BM25F_B_PATH = 0.2
const BM25F_B_SECTION = 0.3
const BM25F_B_BODY = 0.65

const HAN_RUN = /^[\p{Script_Extensions=Han}]+$/u
const RAW_TOKEN_PATTERN =
  /(?<![a-z0-9_])c\+\+|(?<![a-z0-9_])c#|(?<![a-z0-9_])\.net(?![a-z_])|[\p{Script_Extensions=Han}]+|[\p{L}\p{N}_]+/giu
const COMPOUND_QUERY = /例外|但书|分别|同时|以及|还需|还要|并且|一并|两种情况|\b(?:exception|exceptions|unless|both|and also)\b/iu
const FORWARD_REFERENCE = /下(?:一)?页|下一段|下段|\bnext (?:page|paragraph)\b/iu
const BACKWARD_REFERENCE = /上(?:一)?页|上一段|上段|\bprevious (?:page|paragraph)\b/iu
const VALID_FORMATS = new Set<KnowledgeFileFormat>(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text'])

/** High-frequency Chinese function characters excluded from single-character `u<hex>` fallback tokens. */
const STOP_HAN_CHARS: ReadonlySet<string> = new Set(
  Array.from('的了是在我有你他她它们这那个和与或都也就还把被让给向从到对为着过得地吗呢吧啊哦呀嘛什么怎哪谁几多少很太更最不没别'),
)

/** Exact logical path and content digest authorized by the owning workspace manifest. */
export interface RagliteRevisionRef {
  readonly path: string
  readonly sha256: string
}

/** Parsed chunks for a single immutable workspace document revision. */
export interface RagliteSourcePayload extends RagliteRevisionRef {
  readonly format: KnowledgeFileFormat
  readonly chunks: readonly KnowledgeChunk[]
}

/** Prepared vector segment bound to one chunk ordinal within a document revision. */
export interface RagliteEncodedSegment {
  readonly chunkIndex: number
  readonly segmentIndex: number
  readonly vector: readonly number[]
}

/** Worker payload for inserting or refreshing a document revision and optional embeddings. */
export interface RagliteReplaceWorkerRequest {
  readonly dbPath: string
  readonly source: RagliteSourcePayload
  readonly vectorModel?: string
  readonly segments?: readonly RagliteEncodedSegment[]
  readonly reuseShaVectors?: boolean
}

/** Worker payload checking whether chunks and embeddings for a source revision are already persisted. */
export interface RagliteCheckRevisionWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly chunkHash?: string
  readonly vectorModel?: string
  readonly expectedSegments?: number
  readonly allowShaVectorReuse?: boolean
}

/** Revision persistence status returned by `executeRagliteCheckRevision`. */
export interface RagliteCheckRevisionResult {
  readonly hasChunks: boolean
  readonly hasVectors: boolean
  readonly hasReusableShaVectors: boolean
}

/** Worker payload reading cached chunks for an already-indexed revision or matching content digest. */
export interface RagliteReadChunksWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly format?: KnowledgeFileFormat
  readonly markdownPath?: boolean
}

/** Worker payload resolving an exact cached chunk slice without unpacking the original archive. */
export interface RagliteReadSliceWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
  readonly page?: number
  readonly sheet?: string
  readonly startLine?: number
  readonly endLine?: number
}

/** Cached chunk slice lookup result returned by `executeRagliteReadSlice`. */
export interface RagliteReadSliceResult {
  readonly hit: boolean
  readonly page?: number
  readonly sheet?: string
  readonly startLine?: number
  readonly endLine?: number
  readonly content?: string
}

/** Candidate metadata returned alongside search hits when Host-side cross-encoder reranking is enabled. */
export interface RagliteRerankCandidate {
  readonly chunkId: string
  readonly rrfScore: number
  readonly rerankText: string
}

/** Worker payload for ranking active revisions with 3-field FTS5 BM25F, dense cosine, and RRF. */
export interface RagliteSearchWorkerRequest {
  readonly dbPath: string
  readonly query: string
  readonly active: readonly RagliteRevisionRef[]
  readonly limit: number
  readonly includeCandidates?: boolean
  readonly embedding?: {
    readonly modelKey: string
    readonly vector: readonly number[]
  }
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Worker payload for re-assembling physically adjacent `supportingHits` after Host-side reranking. */
export interface RagliteNeighborsWorkerRequest {
  readonly dbPath: string
  readonly query: string
  readonly anchorChunkIds: readonly string[]
  readonly excludeChunkIds: readonly string[]
  readonly cancelBuffer?: SharedArrayBuffer
}

/** Worker payload for reclaiming a revoked revision from SQLite. */
export interface RagliteRemoveWorkerRequest {
  readonly dbPath: string
  readonly path: string
  readonly sha256: string
}

/** Ranked primary and supporting hits returned by the RAGLite SQLite worker. */
export interface RagliteWorkerSearchResult {
  readonly hits: readonly KnowledgeSearchHit[]
  readonly supportingHits?: readonly KnowledgeSearchHit[]
  readonly candidates?: readonly RagliteRerankCandidate[]
  readonly retrievalMode: 'lexical' | 'hybrid' | 'vector'
}

const docIdCache = new Map<string, string>()

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function resolveDocId(path: string, sha256: string): string {
  const key = `${path}\0${sha256}`
  const cached = docIdCache.get(key)
  if (cached !== undefined) return cached
  const docId = sha256Text(key)
  if (docIdCache.size >= MAX_DOC_ID_CACHE_ENTRIES) {
    const oldestKey = docIdCache.keys().next().value
    if (oldestKey !== undefined) {
      docIdCache.delete(oldestKey)
    }
  }
  docIdCache.set(key, docId)
  return docId
}

function throwIfCancelledView(cancelView?: Int32Array): void {
  if (cancelView !== undefined && Atomics.load(cancelView, 0) !== 0) {
    throw new WorkerTaskAbortedError()
  }
}

function isFormat(value: unknown): value is KnowledgeFileFormat {
  return typeof value === 'string' && VALID_FORMATS.has(value as KnowledgeFileFormat)
}

function hexEncodeTerm(prefix: 't' | 's' | 'u', raw: string): string {
  return `${prefix}${Buffer.from(raw, 'utf8').toString('hex')}`
}

function splitCompoundSubparts(rawWord: string): string[] {
  const underscoreSegments = rawWord
    .split('_')
    .map(seg => seg.toLowerCase())
    .filter(seg => seg.length > 0)
  const camelAndDigitExpanded = rawWord
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9]+)/g, '$1 $2')
    .replace(/([0-9]+)([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/\s+/)
    .filter(part => part.length > 0)
  const lowerWhole = rawWord.toLowerCase()
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of [...underscoreSegments, ...camelAndDigitExpanded]) {
    if (part !== lowerWhole && !seen.has(part)) {
      seen.add(part)
      out.push(part)
    }
  }
  return out
}

/**
 * Extract the extensionless basename stem of a file path so directory prefixes and file extensions
 * do not pollute BM25F `path_tokens`.
 * @param filePath - Logical or workspace-relative file path.
 * @returns Basename without its trailing file extension.
 */
export function stripPathBasenameStem(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/g, '')
  const slashIdx = normalized.lastIndexOf('/')
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  const dotIdx = base.lastIndexOf('.')
  if (dotIdx > 0) {
    return base.slice(0, dotIdx)
  }
  return base
}

/**
 * Encode normalized index-side FTS5 tokens (`t<hex>` whole/bigram, `s<hex>` subword, `u<hex>` non-stop Han char).
 * @param value - Text of one field (`path` stem, `section + tableHeader`, or `body`).
 * @returns Space-delimited FTS5 token string compatible with `unicode61`.
 */
export function encodeRagliteIndexTokens(value: string): string {
  const normalized = value.normalize('NFKC')
  if (normalized.trim().length === 0) return ''
  const matches = normalized.match(RAW_TOKEN_PATTERN) ?? []
  const primaryTokens: string[] = []
  const pureStopBigrams: string[] = []

  for (const compound of extractCompoundIdentifiers(normalized)) {
    primaryTokens.push(hexEncodeTerm('t', compound))
    if (compound.includes('.') || compound.includes('-') || compound.includes('/')) {
      for (const part of compound.split(/[.\-/]/u)) {
        if (part.length >= 2 && part !== compound) {
          primaryTokens.push(hexEncodeTerm('s', part))
        }
      }
      const lastDot = compound.lastIndexOf('.')
      const lastDash = compound.lastIndexOf('-')
      const cut = Math.max(lastDot, lastDash)
      if (cut > 1) {
        const prefix = compound.slice(0, cut)
        if (prefix.length >= 3 && prefix !== compound) {
          primaryTokens.push(hexEncodeTerm('s', prefix))
        }
      }
    }
  }

  for (const raw of matches) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      primaryTokens.push(hexEncodeTerm('t', lower))
      continue
    }
    if (lower === '.net') {
      primaryTokens.push(hexEncodeTerm('t', '.net'))
      primaryTokens.push(hexEncodeTerm('s', 'net'))
      continue
    }
    if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined) {
          primaryTokens.push(hexEncodeTerm('t', ch))
          if (!STOP_HAN_CHARS.has(ch)) {
            primaryTokens.push(hexEncodeTerm('u', ch))
          }
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          const bigram = `${first}${second}`
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) {
            pureStopBigrams.push(hexEncodeTerm('t', bigram))
          } else {
            primaryTokens.push(hexEncodeTerm('t', bigram))
          }
        }
        for (const ch of chars) {
          if (!STOP_HAN_CHARS.has(ch)) {
            primaryTokens.push(hexEncodeTerm('u', ch))
          }
        }
      }
      continue
    }
    primaryTokens.push(hexEncodeTerm('t', lower))
    for (const subpart of splitCompoundSubparts(raw)) {
      primaryTokens.push(hexEncodeTerm('s', subpart))
    }
  }

  const finalTokens = primaryTokens.length > 0 ? primaryTokens : pureStopBigrams
  return finalTokens.join(' ')
}

function encodePathTokens(filePath: string): string {
  return encodeRagliteIndexTokens(stripPathBasenameStem(filePath))
}

function encodeSectionTokens(section: string | null | undefined, tableHeader: string | null | undefined): string {
  const combined = [section, tableHeader]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join('\n')
  return encodeRagliteIndexTokens(combined)
}

interface RagliteQueryPlan {
  readonly weights: ReadonlyMap<string, number>
  readonly tier1Weights: ReadonlyMap<string, number>
  readonly tier2Weights: ReadonlyMap<string, number>
  readonly andFtsExpr?: string
  readonly exactCompounds: readonly string[]
  readonly queryConcepts: readonly (readonly string[])[]
  readonly orderedTerms: readonly string[]
  readonly isExactIntent: boolean
  readonly isTocIntent: boolean
  readonly normalizedQuery: string
  readonly highlightTerms: readonly string[]
}

function encodeConceptFtsAtoms(variant: string): readonly string[] {
  const normalized = variant.normalize('NFKC').trim()
  if (normalized.length === 0) return []
  const compoundTokens: string[] = []
  for (const compound of extractCompoundIdentifiers(normalized)) {
    const tok = hexEncodeTerm('t', compound)
    if (!compoundTokens.includes(tok)) compoundTokens.push(tok)
  }
  if (compoundTokens.length === 1 && compoundTokens[0] !== undefined) {
    const sTok = hexEncodeTerm('s', normalized.toLowerCase())
    return [compoundTokens[0], sTok]
  }
  if (compoundTokens.length > 1) {
    return [`(${compoundTokens.slice(0, 6).join(' AND ')})`]
  }

  const parts: string[] = []
  let singleAsciiSubword: string | undefined
  for (const raw of normalized.match(RAW_TOKEN_PATTERN) ?? []) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#' || lower === '.net') {
      parts.push(hexEncodeTerm('t', lower))
    } else if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined && !STOP_HAN_CHARS.has(ch)) {
          parts.push(hexEncodeTerm('t', ch))
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) continue
          parts.push(hexEncodeTerm('t', `${first}${second}`))
        }
      }
    } else if (lower.length >= 2) {
      parts.push(hexEncodeTerm('t', lower))
      singleAsciiSubword = parts.length === 1 ? hexEncodeTerm('s', lower) : undefined
    }
    if (parts.length >= 6) break
  }
  if (parts.length === 0) return []
  if (parts.length === 1 && parts[0] !== undefined) {
    return singleAsciiSubword !== undefined ? [parts[0], singleAsciiSubword] : [parts[0]]
  }
  return [`(${parts.slice(0, 6).join(' AND ')})`]
}

function formatConceptGroup(variants: readonly string[]): string | undefined {
  const atoms: string[] = []
  for (const variant of variants) {
    for (const atom of encodeConceptFtsAtoms(variant)) {
      if (!atoms.includes(atom)) atoms.push(atom)
      if (atoms.length >= 8) break
    }
    if (atoms.length >= 8) break
  }
  if (atoms.length === 0) return undefined
  if (atoms.length === 1) return atoms[0]
  return `(${atoms.join(' OR ')})`
}

function buildAndFtsExpression(
  conceptList: readonly (readonly string[])[],
  exactCompounds: readonly string[],
  orderedTerms: ReadonlySet<string>,
): string | undefined {
  const compoundSet = new Set(exactCompounds.map(item => item.toLowerCase()))
  const prioritizedConcepts = [...conceptList].sort((a, b) => {
    const aCompound = a.some(v => compoundSet.has(v.toLowerCase())) ? 1 : 0
    const bCompound = b.some(v => compoundSet.has(v.toLowerCase())) ? 1 : 0
    if (aCompound !== bCompound) return bCompound - aCompound
    return a.length - b.length
  })

  if (exactCompounds.length >= 2 && conceptList.length > 5) {
    const compoundGroups: string[] = []
    for (const cid of exactCompounds.slice(0, 4)) {
      const grp = formatConceptGroup([cid])
      if (grp !== undefined && !compoundGroups.includes(grp)) compoundGroups.push(grp)
    }
    if (compoundGroups.length >= 2) return compoundGroups.join(' AND ')
  }

  const groupExprs: string[] = []
  for (const variants of prioritizedConcepts.slice(0, 5)) {
    const grp = formatConceptGroup(variants)
    if (grp !== undefined && !groupExprs.includes(grp)) {
      groupExprs.push(grp)
    }
  }
  if (groupExprs.length < 2 && orderedTerms.size >= 2) {
    groupExprs.length = 0
    for (const term of orderedTerms) {
      const grp = formatConceptGroup([term])
      if (grp !== undefined && !groupExprs.includes(grp)) {
        groupExprs.push(grp)
      }
      if (groupExprs.length >= 5) break
    }
  }
  return groupExprs.length >= 2 ? groupExprs.join(' AND ') : undefined
}

const QUERY_PLAN_CACHE_MAX = 64
const queryPlanCache = new Map<string, RagliteQueryPlan>()

/**
 * Build tiered weighted query-side FTS5 lookup tokens (`1.0` exact/compound/bigram, `0.85` subword, `0.55` bilingual synonym,
 * `0.35` 1-char Han, `0.25` multi-char Han unigram fallback), separating Tier 1 core terms from Tier 2 unigram/subword fallback
 * to prevent `MAX_FTS_QUERY_TOKENS` truncation and `LIMIT` candidate starvation.
 * @param query - Raw user or model query text.
 * @returns Tiered FTS5 token weights, exact/concept metadata, and plain-text highlight substrings.
 */
export function buildRagliteQueryPlan(query: string): RagliteQueryPlan {
  const cached = queryPlanCache.get(query)
  if (cached !== undefined) {
    queryPlanCache.delete(query)
    queryPlanCache.set(query, cached)
    return cached
  }
  const normalized = fastLowerNfkcRaw(query)
  const matches = normalized.match(RAW_TOKEN_PATTERN) ?? []
  const tier1Weights = new Map<string, number>()
  const tier1Priorities = new Map<string, number>()
  const hanBigramKeys = new Set<string>()
  const tier2Weights = new Map<string, number>()
  const fallbackStopWeights = new Map<string, number>()
  const exactCompoundSet = new Set<string>()
  const primaryHighlightSet = new Set<string>()
  const subwordHighlightSet = new Set<string>()
  const singleCharHighlightSet = new Set<string>()
  const orderedTermSet = new Set<string>()

  const upsertWeight = (target: Map<string, number>, token: string, weight: number): void => {
    const prev = target.get(token) ?? 0
    if (weight > prev) target.set(token, weight)
  }
  const upsertTier1 = (token: string, weight: number, priority: number): void => {
    upsertWeight(tier1Weights, token, weight)
    const prevPri = tier1Priorities.get(token) ?? 0
    if (priority > prevPri) tier1Priorities.set(token, priority)
  }

  for (const compound of extractCompoundIdentifiers(normalized)) {
    exactCompoundSet.add(compound)
    upsertTier1(hexEncodeTerm('t', compound), 1.0, 4)
    primaryHighlightSet.add(compound)
    orderedTermSet.add(compound)
    if (compound.includes('.') || compound.includes('-') || compound.includes('/')) {
      for (const part of compound.split(/[.\-/]/u)) {
        if (part.length >= 2 && part !== compound) {
          upsertWeight(tier2Weights, hexEncodeTerm('s', part), 0.75)
          upsertWeight(tier2Weights, hexEncodeTerm('t', part), 0.75)
          subwordHighlightSet.add(part)
        }
      }
    }
  }

  for (const raw of matches) {
    const lower = raw.toLowerCase()
    if (lower === 'c++' || lower === 'c#') {
      upsertTier1(hexEncodeTerm('t', lower), 1.0, 4)
      primaryHighlightSet.add(lower)
      orderedTermSet.add(lower)
      continue
    }
    if (lower === '.net') {
      upsertTier1(hexEncodeTerm('t', '.net'), 1.0, 4)
      upsertWeight(tier2Weights, hexEncodeTerm('t', 'net'), 0.85)
      upsertWeight(tier2Weights, hexEncodeTerm('s', 'net'), 0.85)
      primaryHighlightSet.add('.net')
      subwordHighlightSet.add('net')
      orderedTermSet.add('.net')
      continue
    }
    if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined) {
          if (STOP_HAN_CHARS.has(ch)) {
            upsertWeight(fallbackStopWeights, hexEncodeTerm('t', ch), 0.25)
          } else {
            upsertTier1(hexEncodeTerm('t', ch), 1.0, 2)
            upsertWeight(tier2Weights, hexEncodeTerm('u', ch), 0.35)
            singleCharHighlightSet.add(ch)
          }
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i++) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          const bigram = `${first}${second}`
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) {
            upsertWeight(fallbackStopWeights, hexEncodeTerm('t', bigram), 0.25)
          } else {
            const bigramKey = hexEncodeTerm('t', bigram)
            upsertTier1(bigramKey, 1.0, 2)
            hanBigramKeys.add(bigramKey)
            primaryHighlightSet.add(bigram)
          }
        }
        let segment: string[] = []
        for (const ch of chars) {
          if (STOP_HAN_CHARS.has(ch)) {
            if (segment.length >= 2) orderedTermSet.add(segment.join(''))
            segment = []
          } else {
            segment.push(ch)
            upsertWeight(tier2Weights, hexEncodeTerm('u', ch), 0.25)
            singleCharHighlightSet.add(ch)
          }
        }
        if (segment.length >= 2) orderedTermSet.add(segment.join(''))
      }
      continue
    }
    const isCompoundAsciiId =
      raw.includes('_')
      || /[a-z][A-Z]/u.test(raw)
      || /[A-Z]{2,}[a-z]/u.test(raw)
      || /[A-Za-z]\d|\d[A-Za-z]/u.test(raw)
    const asciiPriority = isCompoundAsciiId ? 4 : (lower.length >= 2 ? 3 : 2)
    upsertTier1(hexEncodeTerm('t', lower), 1.0, asciiPriority)
    upsertWeight(tier2Weights, hexEncodeTerm('s', lower), 0.85)
    primaryHighlightSet.add(lower)
    if (lower.length >= 2) orderedTermSet.add(lower)
    if (raw.includes('_') || /[a-z][A-Z]/u.test(raw) || /[A-Z]{2,}[a-z]/u.test(raw)) {
      exactCompoundSet.add(lower)
    }
    for (const subpart of splitCompoundSubparts(raw)) {
      upsertWeight(tier2Weights, hexEncodeTerm('t', subpart), 0.85)
      upsertWeight(tier2Weights, hexEncodeTerm('s', subpart), 0.85)
      if (subpart.length >= 2) subwordHighlightSet.add(subpart)
    }
  }

  const synonymPhrases = expandBilingualEngineeringSynonyms(normalized)
  const synonymHighlightSet = new Set<string>()
  for (const phrase of synonymPhrases) {
    const pLower = phrase.toLowerCase()
    synonymHighlightSet.add(pLower)
    for (const raw of phrase.match(RAW_TOKEN_PATTERN) ?? []) {
      const lower = raw.toLowerCase()
      if (HAN_RUN.test(raw)) {
        const chars = Array.from(raw)
        for (let i = 0; i + 1 < chars.length; i += 1) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          if (STOP_HAN_CHARS.has(first) && STOP_HAN_CHARS.has(second)) continue
          const bigram = `${first}${second}`
          const bigramKey = hexEncodeTerm('t', bigram)
          if (!tier1Weights.has(bigramKey)) {
            upsertTier1(bigramKey, 0.55, 1)
          }
        }
      } else if (lower.length >= 2) {
        const lowerKey = hexEncodeTerm('t', lower)
        if (!tier1Weights.has(lowerKey)) {
          upsertTier1(lowerKey, 0.55, 1)
        }
      }
    }
  }

  const conceptList = buildBilingualQueryConcepts(normalized)

  if (hanBigramKeys.size > 12) {
    const dampedWeight = Math.max(0.1, Math.min(1.0, 12 / hanBigramKeys.size))
    for (const key of hanBigramKeys) {
      const current = tier1Weights.get(key)
      if (current !== undefined && current > dampedWeight) {
        tier1Weights.set(key, dampedWeight)
      }
    }
  }

  const boundedTier1Weights: ReadonlyMap<string, number> = tier1Weights.size > MAX_FTS_QUERY_TOKENS
    ? new Map(
      [...tier1Weights.entries()]
        .sort((a, b) => (tier1Priorities.get(b[0]) ?? 0) - (tier1Priorities.get(a[0]) ?? 0) || b[1] - a[1])
        .slice(0, MAX_FTS_QUERY_TOKENS),
    )
    : tier1Weights

  const combinedWeights = new Map<string, number>()
  const addBounded = (source: ReadonlyMap<string, number>, priorities?: ReadonlyMap<string, number>): void => {
    const sorted = [...source.entries()].sort((a, b) => {
      if (priorities !== undefined) {
        const priDiff = (priorities.get(b[0]) ?? 0) - (priorities.get(a[0]) ?? 0)
        if (priDiff !== 0) return priDiff
      }
      return b[1] - a[1]
    })
    for (const [k, v] of sorted) {
      if (combinedWeights.size >= MAX_FTS_QUERY_TOKENS) break
      const prev = combinedWeights.get(k) ?? 0
      if (v > prev) combinedWeights.set(k, v)
    }
  }

  if (boundedTier1Weights.size > 0 || tier2Weights.size > 0) {
    addBounded(boundedTier1Weights, tier1Priorities)
    addBounded(tier2Weights)
  } else {
    addBounded(fallbackStopWeights)
  }

  const orderedHighlights = [
    ...exactCompoundSet,
    ...[...primaryHighlightSet].filter(item => !exactCompoundSet.has(item)),
    ...[...subwordHighlightSet].filter(item => !primaryHighlightSet.has(item) && !exactCompoundSet.has(item)),
    ...[...synonymHighlightSet].filter(item => !primaryHighlightSet.has(item)),
    ...singleCharHighlightSet,
  ]

  const andFtsExpr = buildAndFtsExpression(conceptList, [...exactCompoundSet], orderedTermSet)

  const plan: RagliteQueryPlan = {
    weights: combinedWeights,
    tier1Weights: boundedTier1Weights,
    tier2Weights,
    ...(andFtsExpr === undefined ? {} : { andFtsExpr }),
    exactCompounds: [...exactCompoundSet],
    queryConcepts: conceptList,
    orderedTerms: [...orderedTermSet],
    isExactIntent: detectExactQueryIntent(normalized),
    isTocIntent: isTocQuery(normalized),
    normalizedQuery: normalized.trim().toLowerCase(),
    highlightTerms: orderedHighlights,
  }
  if (queryPlanCache.size >= QUERY_PLAN_CACHE_MAX) {
    const oldest = queryPlanCache.keys().next().value
    if (oldest !== undefined) queryPlanCache.delete(oldest)
  }
  queryPlanCache.set(query, plan)
  return plan
}

function encodeFloat32Vector(
  values: readonly number[],
): { readonly vector: Float32Array; readonly bytes: Uint8Array; readonly dimensions: number } | null {
  if (values.length === 0 || values.length > 4096) return null
  const array = Float32Array.from(values)
  if (!normalizeVector(array)) return null
  if (IS_LITTLE_ENDIAN) {
    return {
      vector: array,
      bytes: Buffer.from(array.buffer, array.byteOffset, array.byteLength),
      dimensions: array.length,
    }
  }
  const buffer = Buffer.allocUnsafe(Float32Array.BYTES_PER_ELEMENT * array.length)
  for (const [index, item] of array.entries()) {
    buffer.writeFloatLE(item, index * Float32Array.BYTES_PER_ELEMENT)
  }
  return { vector: array, bytes: buffer, dimensions: array.length }
}

function decodeBlobIntoFloat32(
  blob: Uint8Array,
  target: Float32Array,
  targetOffset: number,
  dimensions: number,
  scratchBytes: Uint8Array,
  scratchFloats: Float32Array,
): void {
  if (IS_LITTLE_ENDIAN) {
    if ((blob.byteOffset & 3) === 0) {
      const aligned = new Float32Array(blob.buffer, blob.byteOffset, dimensions)
      target.set(aligned, targetOffset)
      return
    }
    scratchBytes.set(blob)
    target.set(scratchFloats, targetOffset)
    return
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  for (let index = 0; index < dimensions; index += 1) {
    target[targetOffset + index] = view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true)
  }
}

/**
 * Compute a 4-way unrolled dot product over L2-normalized `Float32Array` vectors.
 * @param vectors - Contiguous matrix buffer containing document segment vectors.
 * @param offset - Starting float index of the candidate vector inside `vectors`.
 * @param query - Normalized query vector buffer.
 * @param dimensions - Embedding vector dimensionality.
 * @returns Dot product similarity, or `0` when bounds are invalid.
 */
export function dotProduct4Way(
  vectors: Float32Array,
  offset: number,
  query: Float32Array,
  dimensions: number,
): number {
  if (dimensions <= 0 || offset < 0 || offset + dimensions > vectors.length || dimensions > query.length) {
    return 0
  }
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  const unrolledEnd = dimensions & ~3
  let d = 0
  for (; d < unrolledEnd; d += 4) {
    const base = offset + d
    s0 += (vectors[base] ?? 0) * (query[d] ?? 0)
    s1 += (vectors[base + 1] ?? 0) * (query[d + 1] ?? 0)
    s2 += (vectors[base + 2] ?? 0) * (query[d + 2] ?? 0)
    s3 += (vectors[base + 3] ?? 0) * (query[d + 3] ?? 0)
  }
  let tail = 0
  for (; d < dimensions; d += 1) {
    tail += (vectors[offset + d] ?? 0) * (query[d] ?? 0)
  }
  return (s0 + s1) + (s2 + s3) + tail
}

interface ScoredChunkItem {
  chunkId: string
  score: number
}

function isWorseScoredChunk(a: ScoredChunkItem, b: ScoredChunkItem): boolean {
  return a.score < b.score || (a.score === b.score && a.chunkId.localeCompare(b.chunkId) > 0)
}

/**
 * Fixed-capacity min-heap tracking the highest-scoring distinct `chunkId`s in O(K) memory,
 * deduplicating multi-segment chunks by maximum score and preserving `b.score - a.score || a.chunkId.localeCompare(b.chunkId)` tie order.
 */
export class TopKMinHeap {
  private readonly heap: ScoredChunkItem[] = []
  private readonly indexById = new Map<string, number>()

  constructor(readonly capacity: number) {}

  /** Current number of distinct chunks retained in the heap. */
  get size(): number {
    return this.heap.length
  }

  /** Minimum positive score currently required to enter a full heap (`0` before capacity is reached). */
  get minThreshold(): number {
    return this.heap.length >= this.capacity ? (this.heap[0]?.score ?? 0) : 0
  }

  /**
   * Insert or upgrade a candidate chunk score while enforcing fixed heap capacity and deterministic tie-breaking.
   * @param chunkId - Stable chunk identifier.
   * @param score - Positive finite similarity score.
   */
  push(chunkId: string, score: number): void {
    if (score <= 0 || !Number.isFinite(score) || this.capacity <= 0) return

    const root = this.heap[0]
    if (this.heap.length >= this.capacity && root !== undefined) {
      if (score < root.score) return
      if (score === root.score) {
        if (this.indexById.has(chunkId) || chunkId.localeCompare(root.chunkId) >= 0) return
        this.indexById.delete(root.chunkId)
        root.chunkId = chunkId
        root.score = score
        this.indexById.set(chunkId, 0)
        this.siftDown(0)
        return
      }
    }

    const existingIndex = this.indexById.get(chunkId)
    if (existingIndex !== undefined) {
      const existing = this.heap[existingIndex]
      if (existing !== undefined && score > existing.score) {
        existing.score = score
        this.siftDown(existingIndex)
      }
      return
    }

    if (this.heap.length < this.capacity) {
      const idx = this.heap.length
      this.heap.push({ chunkId, score })
      this.indexById.set(chunkId, idx)
      this.siftUp(idx)
      return
    }

    if (root !== undefined) {
      this.indexById.delete(root.chunkId)
      root.chunkId = chunkId
      root.score = score
      this.indexById.set(chunkId, 0)
      this.siftDown(0)
    }
  }

  /**
   * Merge all retained items from this heap into `target`, preserving max-score deduplication.
   * @param target - Destination heap receiving this heap's entries.
   */
  drainInto(target: TopKMinHeap): void {
    for (const item of this.heap) {
      target.push(item.chunkId, item.score)
    }
  }

  /**
   * Materialize retained entries sorted by descending `score` with lexicographical `chunkId` tie-breaking.
   * @returns Sorted descending array of `{ chunkId, score }` pairs.
   */
  toSortedDescending(): Array<{ readonly chunkId: string; readonly score: number }> {
    return this.heap
      .map(item => ({ chunkId: item.chunkId, score: item.score }))
      .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
  }

  private siftUp(index: number): void {
    let idx = index
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1
      const current = this.heap[idx]
      const parent = this.heap[parentIdx]
      if (current === undefined || parent === undefined || !isWorseScoredChunk(current, parent)) break
      this.swap(idx, parentIdx)
      idx = parentIdx
    }
  }

  private siftDown(index: number): void {
    let idx = index
    const len = this.heap.length
    while (true) {
      const leftIdx = idx * 2 + 1
      if (leftIdx >= len) break
      const rightIdx = leftIdx + 1
      let worstIdx = leftIdx
      const left = this.heap[leftIdx]
      const right = rightIdx < len ? this.heap[rightIdx] : undefined
      if (left !== undefined && right !== undefined && isWorseScoredChunk(right, left)) {
        worstIdx = rightIdx
      }
      const current = this.heap[idx]
      const worst = this.heap[worstIdx]
      if (current === undefined || worst === undefined || !isWorseScoredChunk(worst, current)) break
      this.swap(idx, worstIdx)
      idx = worstIdx
    }
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i]
    const b = this.heap[j]
    if (a === undefined || b === undefined) return
    this.heap[i] = b
    this.heap[j] = a
    this.indexById.set(b.chunkId, i)
    this.indexById.set(a.chunkId, j)
  }
}

const SQL_SELECT_DOC_CHUNK_HASH = 'SELECT chunk_hash FROM raglite_documents WHERE doc_id = ?'
const SQL_DELETE_EMBEDDINGS_BY_DOC =
  'DELETE FROM raglite_embeddings WHERE chunk_id IN (SELECT chunk_id FROM raglite_chunks WHERE doc_id = ?)'
const SQL_DELETE_CHUNKS_BY_DOC = 'DELETE FROM raglite_chunks WHERE doc_id = ?'
const SQL_UPDATE_DOC = 'UPDATE raglite_documents SET format = ?, chunk_hash = ? WHERE doc_id = ?'
const SQL_INSERT_DOC =
  'INSERT INTO raglite_documents (doc_id, path, sha256, format, chunk_hash) VALUES (?, ?, ?, ?, ?)'
const SQL_INSERT_CHUNK = `
  INSERT INTO raglite_chunks (
    chunk_id, doc_id, chunk_index, section, table_header, body, page, start_line, end_line,
    path_tokens, section_tokens, search_tokens
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`
const SQL_INSERT_EMBEDDING = `
  INSERT INTO raglite_embeddings (chunk_id, segment_index, model_key, dimensions, vector)
  VALUES (?, ?, ?, ?, ?)
`
const SQL_SELECT_DOC_ID_BY_REV = 'SELECT doc_id FROM raglite_documents WHERE path = ? AND sha256 = ?'
const SQL_DELETE_DOC = 'DELETE FROM raglite_documents WHERE doc_id = ?'
const SQL_SELECT_NEIGHBOR_CHUNK = `
  SELECT c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.doc_id = ? AND c.chunk_index = ?
`
const SQL_SELECT_PARENT_SECTION_CHUNK = `
  SELECT c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.doc_id = ? AND c.section = ? AND c.chunk_index < ?
  ORDER BY c.chunk_index ASC
  LIMIT 1
`
const SQL_SELECT_VECTOR_CHUNK_COUNT = `
  SELECT COUNT(DISTINCT e.chunk_id) AS chunk_count
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE c.doc_id = ? AND e.model_key = ?
`
const SQL_SELECT_SHA_DONOR_DOCS = `
  SELECT doc_id, chunk_hash, format, path
  FROM raglite_documents
  WHERE sha256 = ?
`
const SQL_SELECT_DONOR_EMBEDDINGS = `
  SELECT c.chunk_index, e.segment_index, e.dimensions, e.vector
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE c.doc_id = ? AND e.model_key = ?
  ORDER BY c.chunk_index ASC, e.segment_index ASC
`
const SQL_SELECT_DOC_CHUNKS = `
  SELECT section, table_header, body, page, start_line, end_line
  FROM raglite_chunks
  WHERE doc_id = ?
  ORDER BY chunk_index ASC
`
const SQL_SELECT_CHUNKS_BY_PAGE = `
  SELECT body, page
  FROM raglite_chunks
  WHERE doc_id = ? AND page = ?
  ORDER BY chunk_index ASC
`
const SQL_SELECT_CHUNKS_OVERLAPPING_RANGE = `
  SELECT d.format, c.section, c.table_header, c.body, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.doc_id = ? AND (? IS NULL OR c.section = ?)
    AND c.start_line IS NOT NULL AND c.end_line IS NOT NULL
    AND c.start_line <= ? AND c.end_line >= ?
  ORDER BY c.chunk_index ASC
`
const SQL_SELECT_ALL_EMBEDDINGS = `
  SELECT e.chunk_id, c.doc_id, e.vector
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE e.model_key = ? AND e.dimensions = ?
`
const SQL_GROUP_CHUNK_COUNTS =
  'SELECT doc_id, COUNT(*) AS total FROM raglite_chunks GROUP BY doc_id'
const SQL_FTS_SEARCH = `
  SELECT c.rowid AS rid, c.chunk_id, c.doc_id, bm25(raglite_chunks_fts, 3.0, 2.0, 1.0) AS fts_bm25
  FROM raglite_chunks_fts
  JOIN raglite_chunks c ON c.rowid = raglite_chunks_fts.rowid
  WHERE raglite_chunks_fts MATCH ? AND c.doc_id IN (SELECT value FROM json_each(?))
  ORDER BY fts_bm25 ASC, c.chunk_id ASC
  LIMIT ?
`
const SQL_FTS_SEARCH_ALL_DOCS = `
  SELECT c.rowid AS rid, c.chunk_id, c.doc_id, bm25(raglite_chunks_fts, 3.0, 2.0, 1.0) AS fts_bm25
  FROM raglite_chunks_fts
  JOIN raglite_chunks c ON c.rowid = raglite_chunks_fts.rowid
  WHERE raglite_chunks_fts MATCH ?
  ORDER BY fts_bm25 ASC, c.chunk_id ASC
  LIMIT ?
`
const SQL_SELECT_ALL_CACHE_CHUNKS = `
  SELECT c.rowid AS rid, c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line,
    c.path_tokens, c.section_tokens, c.search_tokens
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  ORDER BY c.doc_id ASC, c.chunk_index ASC
`
const SQL_SELECT_CACHE_CHUNKS_BY_ROWIDS = `
  SELECT c.rowid AS rid, c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line,
    c.path_tokens, c.section_tokens, c.search_tokens
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.rowid IN (SELECT value FROM json_each(?))
`
const SQL_SELECT_CACHE_CHUNKS_BY_IDS = `
  SELECT c.rowid AS rid, c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line,
    c.path_tokens, c.section_tokens, c.search_tokens
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.chunk_id IN (SELECT value FROM json_each(?))
`
const SQL_SELECT_CHUNK_TOC_FIELDS = `
  SELECT c.chunk_id, c.doc_id, c.section, c.body
  FROM raglite_chunks c
  WHERE c.chunk_id IN (SELECT value FROM json_each(?))
`
const SQL_COUNT_EMBEDDINGS =
  'SELECT COUNT(*) AS count FROM raglite_embeddings WHERE model_key = ? AND dimensions = ?'
const SQL_SCAN_ACTIVE_EMBEDDINGS = `
  SELECT e.chunk_id, e.vector
  FROM raglite_embeddings e
  JOIN raglite_chunks c ON c.chunk_id = e.chunk_id
  WHERE e.model_key = ? AND e.dimensions = ? AND c.doc_id IN (SELECT value FROM json_each(?))
`
const SQL_SCAN_ALL_EMBEDDINGS = `
  SELECT e.chunk_id, e.vector
  FROM raglite_embeddings e
  WHERE e.model_key = ? AND e.dimensions = ?
`
const SQL_SELECT_CHUNKS_BY_IDS = `
  SELECT c.chunk_id, c.doc_id, c.chunk_index, d.path, d.sha256, d.format,
    c.section, c.table_header, c.body, c.page, c.start_line, c.end_line
  FROM raglite_chunks c
  JOIN raglite_documents d ON d.doc_id = c.doc_id
  WHERE c.chunk_id IN (SELECT value FROM json_each(?))
`

interface DbSnapshotMeta {
  readonly dataVersion: number
  readonly docChunkCounts: ReadonlyMap<string, number>
  readonly embeddingCounts: Map<string, number>
}

interface CachedRagliteChunk {
  readonly rid: number
  readonly row: LocatedRow
  readonly pathStemLower: string
  readonly sectionLower: string
  readonly bodyLower: string
  readonly isToc: boolean
  readonly pathStats: FieldTokenStats
  readonly sectionStats: FieldTokenStats
  readonly bodyStats: FieldTokenStats
  readonly diversityMeta: RagliteChunkDiversityMeta
  mmrTokens?: ReadonlySet<string>
  readonly estimatedBytes: number
}

interface RagliteCorpusIndex {
  readonly totalChunks: number
  readonly avgTotalDl: number
  readonly postings: Map<string, CachedRagliteChunk[]>
  readonly byDocChunks: Map<string, CachedRagliteChunk[]>
}

interface RagliteChunkCache {
  readonly dataVersion: number
  readonly mutationSeq: number
  readonly byRid: Map<number, CachedRagliteChunk>
  readonly byId: Map<string, CachedRagliteChunk>
  bytes: number
  corpusIndex?: RagliteCorpusIndex | undefined
  corpusOversized?: boolean | undefined
}

interface OpenRagliteDatabase {
  readonly db: DatabaseSync
  readonly statements: Map<string, StatementSync>
  mutationSeq: number
  readonly fileDev: bigint
  readonly fileIno: bigint
  snapshotMeta?: DbSnapshotMeta | undefined
  chunkCache?: RagliteChunkCache | undefined
}

interface DocVectorBlock {
  readonly chunkIds: readonly string[]
  readonly vectors: Float32Array
  readonly count: number
  readonly bytes: number
}

interface DenseVectorMatrixCacheEntry {
  readonly dbPath: string
  readonly modelKey: string
  readonly dimensions: number
  readonly docs: Map<string, DocVectorBlock>
  count: number
  bytes: number
  dataVersion: number
  mutationSeq: number
}

interface VectorCacheCounters {
  fullLoads: number
  cacheHits: number
  incrementalUpdates: number
  incrementalRemovals: number
  fullInvalidations: number
}

/** Read-only snapshot of worker-local dense vector cache state and lifecycle telemetry. */
export interface RagliteVectorCacheTelemetry {
  /** Number of cached `(dbPath, modelKey, dimensions)` matrix entries currently retained. */
  readonly entries: number
  /** Total number of per-document vector blocks currently retained across matching entries. */
  readonly docCount: number
  /** Total number of dense segment vectors currently retained across matching entries. */
  readonly vectorCount: number
  /** Total `Float32Array` payload bytes currently retained across matching entries. */
  readonly totalBytes: number
  /** Number of full-table SQLite BLOB loads performed to populate cache entries. */
  readonly fullLoads: number
  /** Number of dense searches satisfied directly from the in-memory vector cache. */
  readonly cacheHits: number
  /** Number of incremental per-document vector block upserts applied without full invalidation. */
  readonly incrementalUpdates: number
  /** Number of incremental per-document vector block removals applied without full invalidation. */
  readonly incrementalRemovals: number
  /** Number of full vector cache invalidations triggered by model/dimension changes, resets, or closes. */
  readonly fullInvalidations: number
  /** Number of cached `StatementSync` handles currently retained on open SQLite connections. */
  readonly preparedStatements: number
}

const openDatabases = new Map<string, OpenRagliteDatabase>()
const databaseStatementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
const vectorMatrixCache = new Map<string, DenseVectorMatrixCacheEntry>()
const vectorCacheCounters = new Map<string, VectorCacheCounters>()
let vectorCacheTotalBytes = 0

function prepareCached(db: DatabaseSync, sql: string): StatementSync {
  const cache = databaseStatementCaches.get(db)
  if (cache === undefined) {
    return db.prepare(sql)
  }
  const existing = cache.get(sql)
  if (existing !== undefined) {
    if (cache.size > 1) {
      cache.delete(sql)
      cache.set(sql, existing)
    }
    return existing
  }
  const stmt = db.prepare(sql)
  if (cache.size >= MAX_PREPARED_STATEMENTS_PER_DB) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) {
      cache.delete(oldestKey)
    }
  }
  cache.set(sql, stmt)
  return stmt
}

function touchVectorCacheCounters(resolvedPath: string): VectorCacheCounters {
  const existing = vectorCacheCounters.get(resolvedPath)
  if (existing !== undefined) {
    vectorCacheCounters.delete(resolvedPath)
    vectorCacheCounters.set(resolvedPath, existing)
    return existing
  }
  if (vectorCacheCounters.size >= MAX_TRACKED_COUNTER_PATHS) {
    for (const candidatePath of vectorCacheCounters.keys()) {
      if (!openDatabases.has(candidatePath)) {
        vectorCacheCounters.delete(candidatePath)
        break
      }
    }
    if (vectorCacheCounters.size >= MAX_TRACKED_COUNTER_PATHS) {
      const oldestPath = vectorCacheCounters.keys().next().value
      if (oldestPath !== undefined) {
        vectorCacheCounters.delete(oldestPath)
      }
    }
  }
  const created: VectorCacheCounters = {
    fullLoads: 0,
    cacheHits: 0,
    incrementalUpdates: 0,
    incrementalRemovals: 0,
    fullInvalidations: 0,
  }
  vectorCacheCounters.set(resolvedPath, created)
  return created
}

function vectorCacheKey(dbPath: string, modelKey: string, dimensions: number): string {
  return `${resolve(dbPath)}\0${modelKey}\0${dimensions}`
}

function getVectorCacheEntry(key: string): DenseVectorMatrixCacheEntry | undefined {
  const existing = vectorMatrixCache.get(key)
  if (existing === undefined) return undefined
  if (vectorMatrixCache.size > 1) {
    vectorMatrixCache.delete(key)
    vectorMatrixCache.set(key, existing)
  }
  return existing
}

function setVectorCacheEntry(key: string, entry: DenseVectorMatrixCacheEntry): void {
  if (entry.count <= 0 || entry.bytes <= 0 || entry.bytes > MAX_VECTOR_CACHE_BYTES) return
  const previous = vectorMatrixCache.get(key)
  if (previous !== undefined) {
    vectorMatrixCache.delete(key)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - previous.bytes)
  }
  for (const [oldestKey, oldestEntry] of vectorMatrixCache.entries()) {
    if (vectorMatrixCache.size + 1 <= MAX_VECTOR_CACHE_ENTRIES
      && vectorCacheTotalBytes + entry.bytes <= MAX_VECTOR_CACHE_BYTES) {
      break
    }
    vectorMatrixCache.delete(oldestKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - oldestEntry.bytes)
  }
  vectorMatrixCache.set(key, entry)
  vectorCacheTotalBytes += entry.bytes
}

/**
 * Clear retained dense vector matrix cache entries for a specific database path or all databases.
 * @param dbPath - Optional database path restricting invalidation; omitted clears every cached database.
 */
export function invalidateRagliteVectorCache(dbPath?: string): void {
  if (dbPath === undefined) {
    const affectedPaths = new Set<string>()
    for (const entry of vectorMatrixCache.values()) {
      affectedPaths.add(entry.dbPath)
    }
    vectorMatrixCache.clear()
    vectorCacheTotalBytes = 0
    for (const affected of affectedPaths) {
      touchVectorCacheCounters(affected).fullInvalidations += 1
    }
    return
  }
  const resolvedPath = resolve(dbPath)
  let cleared = 0
  for (const [key, entry] of [...vectorMatrixCache.entries()]) {
    if (entry.dbPath !== resolvedPath) continue
    vectorMatrixCache.delete(key)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - entry.bytes)
    cleared += 1
  }
  if (cleared > 0) {
    touchVectorCacheCounters(resolvedPath).fullInvalidations += 1
  }
}

function readSqliteDataVersion(db: DatabaseSync): number {
  const row = prepareCached(db, 'PRAGMA data_version').get()
  return typeof row?.data_version === 'number' ? row.data_version : 0
}

function getDbMutationSeq(resolvedPath: string): number {
  return openDatabases.get(resolvedPath)?.mutationSeq ?? 0
}

function bumpDbMutationSeq(resolvedPath: string): number {
  const handle = openDatabases.get(resolvedPath)
  if (handle === undefined) return 0
  handle.mutationSeq += 1
  return handle.mutationSeq
}

function removeDocFromVectorCache(
  dbPath: string,
  docId: string,
  currentDataVersion?: number,
  nextMutationSeq?: number,
): void {
  const resolvedPath = resolve(dbPath)
  let removedAny = false
  for (const [key, entry] of [...vectorMatrixCache.entries()]) {
    if (entry.dbPath !== resolvedPath) continue
    if (currentDataVersion !== undefined && entry.dataVersion !== currentDataVersion) {
      invalidateRagliteVectorCache(resolvedPath)
      return
    }
    if (nextMutationSeq !== undefined) {
      entry.mutationSeq = nextMutationSeq
    }
    const block = entry.docs.get(docId)
    if (block === undefined) continue
    entry.docs.delete(docId)
    entry.count = Math.max(0, entry.count - block.count)
    entry.bytes = Math.max(0, entry.bytes - block.bytes)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - block.bytes)
    if (entry.count <= 0 || entry.docs.size === 0) {
      vectorMatrixCache.delete(key)
    }
    removedAny = true
  }
  if (removedAny) {
    touchVectorCacheCounters(resolvedPath).incrementalRemovals += 1
  }
}

interface CommittedEncodedSegment {
  readonly chunkId: string
  readonly vector: Float32Array
  readonly dimensions: number
  readonly validChunkIndex: boolean
}

function upsertDocInVectorCache(
  dbPath: string,
  docId: string,
  modelKey: string,
  segments: readonly CommittedEncodedSegment[],
  currentDataVersion?: number,
  nextMutationSeq?: number,
): void {
  if (segments.length === 0) return
  const resolvedPath = resolve(dbPath)
  const dbEntries: Array<[string, DenseVectorMatrixCacheEntry]> = []
  for (const pair of vectorMatrixCache.entries()) {
    if (pair[1].dbPath === resolvedPath) {
      dbEntries.push(pair)
    }
  }
  if (dbEntries.length === 0) return

  const firstSegment = segments[0]
  if (firstSegment === undefined) return
  const uniformDimensions = firstSegment.dimensions
  for (const segment of segments) {
    if (!segment.validChunkIndex || segment.dimensions !== uniformDimensions) {
      invalidateRagliteVectorCache(resolvedPath)
      return
    }
  }

  for (const [, entry] of dbEntries) {
    if (
      entry.modelKey !== modelKey
      || entry.dimensions !== uniformDimensions
      || (currentDataVersion !== undefined && entry.dataVersion !== currentDataVersion)
    ) {
      invalidateRagliteVectorCache(resolvedPath)
      return
    }
  }

  const targetKey = vectorCacheKey(resolvedPath, modelKey, uniformDimensions)
  const targetEntry = vectorMatrixCache.get(targetKey)
  if (targetEntry === undefined) {
    invalidateRagliteVectorCache(resolvedPath)
    return
  }

  const chunkIds: string[] = []
  const vectors = new Float32Array(segments.length * uniformDimensions)
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    if (segment === undefined) continue
    chunkIds.push(segment.chunkId)
    vectors.set(segment.vector, i * uniformDimensions)
  }
  const newBlock: DocVectorBlock = {
    chunkIds,
    vectors,
    count: chunkIds.length,
    bytes: vectors.byteLength,
  }

  const previousBlock = targetEntry.docs.get(docId)
  const prevBytes = previousBlock?.bytes ?? 0
  const prevCount = previousBlock?.count ?? 0
  const nextEntryBytes = targetEntry.bytes - prevBytes + newBlock.bytes
  const nextEntryCount = targetEntry.count - prevCount + newBlock.count

  if (nextEntryBytes > MAX_VECTOR_CACHE_BYTES) {
    vectorMatrixCache.delete(targetKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - targetEntry.bytes)
    touchVectorCacheCounters(resolvedPath).fullInvalidations += 1
    return
  }

  targetEntry.docs.set(docId, newBlock)
  targetEntry.count = nextEntryCount
  targetEntry.bytes = nextEntryBytes
  if (currentDataVersion !== undefined) {
    targetEntry.dataVersion = currentDataVersion
  }
  if (nextMutationSeq !== undefined) {
    targetEntry.mutationSeq = nextMutationSeq
  }
  vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - prevBytes + newBlock.bytes)

  vectorMatrixCache.delete(targetKey)
  vectorMatrixCache.set(targetKey, targetEntry)

  for (const [oldestKey, oldestEntry] of [...vectorMatrixCache.entries()]) {
    if (vectorCacheTotalBytes <= MAX_VECTOR_CACHE_BYTES || oldestKey === targetKey) break
    vectorMatrixCache.delete(oldestKey)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - oldestEntry.bytes)
  }

  touchVectorCacheCounters(resolvedPath).incrementalUpdates += 1
}

/**
 * Snapshot worker-local dense vector matrix LRU cache counts and retained byte size.
 * @param dbPath - Optional database path restricting the reported totals.
 * @returns Cached entry count and total retained `Float32Array` byte usage.
 */
export function ragliteVectorCacheStats(dbPath?: string): { readonly entries: number; readonly totalBytes: number } {
  if (dbPath === undefined) {
    return { entries: vectorMatrixCache.size, totalBytes: vectorCacheTotalBytes }
  }
  const resolvedPath = resolve(dbPath)
  let entries = 0
  let totalBytes = 0
  for (const entry of vectorMatrixCache.values()) {
    if (entry.dbPath !== resolvedPath) continue
    entries += 1
    totalBytes += entry.bytes
  }
  return { entries, totalBytes }
}

/**
 * Snapshot read-only dense vector cache occupancy, incremental update counters, and prepared statement counts.
 * @param dbPath - Optional database path restricting the reported telemetry; omitted aggregates all databases.
 * @returns Current cache occupancy and cumulative load/hit/patch/invalidation counters.
 */
export function getRagliteVectorCacheStats(dbPath?: string): RagliteVectorCacheTelemetry {
  if (dbPath === undefined) {
    let docCount = 0
    let vectorCount = 0
    for (const entry of vectorMatrixCache.values()) {
      docCount += entry.docs.size
      vectorCount += entry.count
    }
    let fullLoads = 0
    let cacheHits = 0
    let incrementalUpdates = 0
    let incrementalRemovals = 0
    let fullInvalidations = 0
    for (const counters of vectorCacheCounters.values()) {
      fullLoads += counters.fullLoads
      cacheHits += counters.cacheHits
      incrementalUpdates += counters.incrementalUpdates
      incrementalRemovals += counters.incrementalRemovals
      fullInvalidations += counters.fullInvalidations
    }
    let preparedStatements = 0
    for (const handle of openDatabases.values()) {
      preparedStatements += handle.statements.size
    }
    return {
      entries: vectorMatrixCache.size,
      docCount,
      vectorCount,
      totalBytes: vectorCacheTotalBytes,
      fullLoads,
      cacheHits,
      incrementalUpdates,
      incrementalRemovals,
      fullInvalidations,
      preparedStatements,
    }
  }
  const resolvedPath = resolve(dbPath)
  let entries = 0
  let docCount = 0
  let vectorCount = 0
  let totalBytes = 0
  for (const entry of vectorMatrixCache.values()) {
    if (entry.dbPath !== resolvedPath) continue
    entries += 1
    docCount += entry.docs.size
    vectorCount += entry.count
    totalBytes += entry.bytes
  }
  const counters = vectorCacheCounters.get(resolvedPath)
  const preparedStatements = openDatabases.get(resolvedPath)?.statements.size ?? 0
  return {
    entries,
    docCount,
    vectorCount,
    totalBytes,
    fullLoads: counters?.fullLoads ?? 0,
    cacheHits: counters?.cacheHits ?? 0,
    incrementalUpdates: counters?.incrementalUpdates ?? 0,
    incrementalRemovals: counters?.incrementalRemovals ?? 0,
    fullInvalidations: counters?.fullInvalidations ?? 0,
    preparedStatements,
  }
}

function closeDbQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {}
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch {}
}

function openRagliteDb(dbPath: string): DatabaseSync {
  const key = resolve(dbPath)
  const existing = openDatabases.get(key)
  if (existing !== undefined) {
    const currentStats = statSync(key, { bigint: true, throwIfNoEntry: false })
    const replaced = currentStats === undefined
      || (currentStats.ino !== 0n && existing.fileIno !== 0n
        && (currentStats.dev !== existing.fileDev || currentStats.ino !== existing.fileIno))
    if (!replaced) {
      if (openDatabases.size > 1) {
        openDatabases.delete(key)
        openDatabases.set(key, existing)
      }
      return existing.db
    }
    discardRagliteDb(key)
  }
  mkdirSync(dirname(key), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(key)
  try {
    ensureRagliteSchema(db)
  } catch (error) {
    closeDbQuietly(db)
    throw error
  }
  for (const [oldestKey, oldestHandle] of [...openDatabases.entries()]) {
    if (openDatabases.size < MAX_OPEN_RAGLITE_DBS) break
    openDatabases.delete(oldestKey)
    disposeOpenRagliteHandle(oldestHandle)
  }
  const statements = new Map<string, StatementSync>()
  const stats = statSync(key, { bigint: true, throwIfNoEntry: false })
  openDatabases.set(key, {
    db,
    statements,
    mutationSeq: 0,
    fileDev: stats?.dev ?? 0n,
    fileIno: stats?.ino ?? 0n,
  })
  databaseStatementCaches.set(db, statements)
  return db
}

function disposeOpenRagliteHandle(handle: OpenRagliteDatabase): void {
  handle.snapshotMeta = undefined
  handle.chunkCache = undefined
  handle.statements.clear()
  databaseStatementCaches.delete(handle.db)
  closeDbQuietly(handle.db)
}

function discardRagliteDb(dbPath: string): void {
  invalidateRagliteVectorCache(dbPath)
  const key = resolve(dbPath)
  const handle = openDatabases.get(key)
  if (handle === undefined) return
  openDatabases.delete(key)
  disposeOpenRagliteHandle(handle)
}

/**
 * Close and clear cached SQLite handles, prepared statements, and vector matrices held by the RAGLite worker thread.
 * @param dbPath - Optional specific database path to close; omitted closes all cached databases.
 */
export function closeRagliteDatabases(dbPath?: string): void {
  if (dbPath !== undefined) {
    discardRagliteDb(dbPath)
    return
  }
  invalidateRagliteVectorCache()
  docIdCache.clear()
  for (const [key, handle] of [...openDatabases.entries()]) {
    openDatabases.delete(key)
    disposeOpenRagliteHandle(handle)
  }
}

function withRagliteDb<T>(dbPath: string, run: (db: DatabaseSync) => T): T {
  const db = openRagliteDb(dbPath)
  try {
    return run(db)
  } catch (error) {
    if (!(error instanceof WorkerTaskAbortedError)) {
      discardRagliteDb(dbPath)
    }
    throw error
  }
}

const CREATE_FTS_V2_SQL = `
  CREATE VIRTUAL TABLE IF NOT EXISTS raglite_chunks_fts USING fts5(
    path_tokens,
    section_tokens,
    search_tokens,
    content='raglite_chunks',
    content_rowid='rowid',
    tokenize='unicode61',
    detail='column'
  );
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ai AFTER INSERT ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(rowid, path_tokens, section_tokens, search_tokens)
      VALUES (new.rowid, new.path_tokens, new.section_tokens, new.search_tokens);
  END;
  CREATE TRIGGER IF NOT EXISTS raglite_chunks_ad AFTER DELETE ON raglite_chunks BEGIN
    INSERT INTO raglite_chunks_fts(raglite_chunks_fts, rowid, path_tokens, section_tokens, search_tokens)
      VALUES ('delete', old.rowid, old.path_tokens, old.section_tokens, old.search_tokens);
  END;
`

function migrateRagliteSchemaV1ToV2(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(`
      DROP TRIGGER IF EXISTS raglite_chunks_ai;
      DROP TRIGGER IF EXISTS raglite_chunks_ad;
      DROP TRIGGER IF EXISTS raglite_chunks_au;
      DROP TABLE IF EXISTS raglite_chunks_fts;
    `)
    const columnRows = db.prepare('PRAGMA table_info(raglite_chunks)').all()
    const existingColumns = new Set(
      columnRows.flatMap(col => (typeof col.name === 'string' ? [col.name] : [])),
    )
    if (!existingColumns.has('path_tokens')) {
      db.exec("ALTER TABLE raglite_chunks ADD COLUMN path_tokens TEXT NOT NULL DEFAULT '';")
    }
    if (!existingColumns.has('section_tokens')) {
      db.exec("ALTER TABLE raglite_chunks ADD COLUMN section_tokens TEXT NOT NULL DEFAULT '';")
    }
    if (!existingColumns.has('table_header')) {
      db.exec('ALTER TABLE raglite_chunks ADD COLUMN table_header TEXT;')
    }

    db.exec(CREATE_FTS_V2_SQL)
    db.exec(`PRAGMA application_id = ${RAGLITE_APP_ID}; PRAGMA user_version = 2;`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

function migrateRagliteSchemaV2ToV3(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const storedRows = db.prepare(`
      SELECT c.rowid, d.path, c.section, c.table_header, c.body
      FROM raglite_chunks c
      JOIN raglite_documents d ON d.doc_id = c.doc_id
    `).all()
    const backfillStmt = db.prepare(`
      UPDATE raglite_chunks
      SET path_tokens = ?, section_tokens = ?, search_tokens = ?
      WHERE rowid = ?
    `)
    const pathTokenCache = new Map<string, string>()
    for (const row of storedRows) {
      if (typeof row.rowid !== 'number' || typeof row.path !== 'string' || typeof row.body !== 'string') continue
      let pathTokens = pathTokenCache.get(row.path)
      if (pathTokens === undefined) {
        pathTokens = encodePathTokens(row.path)
        pathTokenCache.set(row.path, pathTokens)
      }
      const section = typeof row.section === 'string' ? row.section : null
      const tableHeader = typeof row.table_header === 'string' ? row.table_header : null
      const sectionTokens = encodeSectionTokens(section, tableHeader)
      const bodyTokens = encodeRagliteIndexTokens(row.body)
      backfillStmt.run(pathTokens, sectionTokens, bodyTokens, row.rowid)
    }

    db.exec("INSERT INTO raglite_chunks_fts(raglite_chunks_fts) VALUES('rebuild');")
    db.exec(`PRAGMA application_id = ${RAGLITE_APP_ID}; PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};`)
    db.exec('COMMIT')
  } catch (error) {
    rollbackQuietly(db)
    throw error
  }
}

function ensureRagliteSchema(db: DatabaseSync): void {
  const rawAppId = db.prepare('PRAGMA application_id').get()?.application_id
  const rawVersion = db.prepare('PRAGMA user_version').get()?.user_version
  const appId = typeof rawAppId === 'number' ? rawAppId : Number(rawAppId ?? 0)
  const version = typeof rawVersion === 'number' ? rawVersion : Number(rawVersion ?? 0)

  if (!Number.isSafeInteger(appId) || !Number.isSafeInteger(version) || version < 0) {
    throw new RagliteSchemaError('knowledge: SQLite 数据库头部版本信息非法，拒绝打开或修改。')
  }
  if (appId !== 0 && appId !== RAGLITE_APP_ID) {
    throw new RagliteSchemaError(
      `knowledge: 拒绝打开非 RAGLite 异源 SQLite 数据库（application_id=0x${(appId >>> 0).toString(16)}）。`,
    )
  }
  if (appId === 0) {
    if (version !== 0) {
      throw new RagliteSchemaError(
        `knowledge: 拒绝打开带未知 user_version=${String(version)} 的非 RAGLite SQLite 数据库。`,
      )
    }
    const existingEntry = db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
    if (existingEntry !== undefined) {
      throw new RagliteSchemaError('knowledge: 拒绝向非空异源 SQLite 数据库混入 RAGLite 表结构。')
    }
  } else if (version > RAGLITE_SCHEMA_VERSION) {
    throw new RagliteSchemaError(
      `knowledge: RAGLite 数据库版本 v${String(version)} 高于当前运行时支持的 v${String(RAGLITE_SCHEMA_VERSION)}，拒绝打开或降级。`,
    )
  } else if (version === 0) {
    const existingEntry = db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
    if (existingEntry !== undefined) {
      throw new RagliteSchemaError('knowledge: RAGLite 数据库缺失有效 schema user_version，拒绝覆盖既有对象。')
    }
  }

  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
  if (appId === RAGLITE_APP_ID && version === RAGLITE_SCHEMA_VERSION) return
  db.exec('PRAGMA journal_mode = WAL;')

  let currentVersion = version
  if (appId === RAGLITE_APP_ID && currentVersion === 1) {
    migrateRagliteSchemaV1ToV2(db)
    currentVersion = 2
  }
  if (appId === RAGLITE_APP_ID && currentVersion === 2) {
    migrateRagliteSchemaV2ToV3(db)
    return
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS raglite_documents (
      doc_id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      format TEXT NOT NULL,
      chunk_hash TEXT NOT NULL,
      UNIQUE (path, sha256)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS raglite_chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      chunk_id TEXT NOT NULL UNIQUE,
      doc_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      section TEXT,
      table_header TEXT,
      body TEXT NOT NULL,
      page INTEGER,
      start_line INTEGER,
      end_line INTEGER,
      path_tokens TEXT NOT NULL DEFAULT '',
      section_tokens TEXT NOT NULL DEFAULT '',
      search_tokens TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS raglite_chunks_doc_idx ON raglite_chunks(doc_id, chunk_index);
    ${CREATE_FTS_V2_SQL}
    CREATE TABLE IF NOT EXISTS raglite_embeddings (
      chunk_id TEXT NOT NULL,
      segment_index INTEGER NOT NULL,
      model_key TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      vector BLOB NOT NULL,
      PRIMARY KEY (chunk_id, segment_index)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS raglite_embeddings_model_idx ON raglite_embeddings(model_key, dimensions);
    PRAGMA application_id = ${RAGLITE_APP_ID};
    PRAGMA user_version = ${RAGLITE_SCHEMA_VERSION};
  `)
}

/**
 * Deterministically split long text into `<= 512` character sentence-aligned segments for dense embedding.
 * @param text - Extracted chunk text.
 * @returns Non-empty segments preserving exact substring text.
 */
export function segmentRagliteText(text: string): string[] {
  const chars = Array.from(text)
  const n = chars.length
  const minLen = 128
  const maxLen = 512
  if (n <= maxLen) return text.trim().length > 0 ? [text] : []
  const firstValid = minLen - 1
  const lastValid = n - minLen - 1
  if (lastValid < firstValid) return [text]

  const threshold = 0.25
  const scores = chars.map((ch, idx) => {
    if ('。！？!?；;\n'.includes(ch)) return 0.55 - threshold
    const next = chars[idx + 1]
    if (ch === '.' && next !== undefined && /\s/u.test(next)) return 0.5 - threshold
    if (/\s/u.test(ch)) return 0.15 - threshold
    return -threshold
  })

  const dp = new Float64Array(n).fill(Number.NEGATIVE_INFINITY)
  const back = new Int32Array(n).fill(-1)
  const dqScores: number[] = []
  const dqIndices: number[] = []
  let dqHead = 0

  for (let i = firstValid; i <= lastValid; i++) {
    const j = i - minLen
    const dpJ = j >= firstValid ? (dp[j] ?? Number.NEGATIVE_INFINITY) : Number.NEGATIVE_INFINITY
    if (Number.isFinite(dpJ)) {
      while (dqScores.length > dqHead && (dqScores[dqScores.length - 1] ?? Number.NEGATIVE_INFINITY) <= dpJ) {
        dqScores.pop()
        dqIndices.pop()
      }
      dqScores.push(dpJ)
      dqIndices.push(j)
    }
    while (dqIndices.length > dqHead && (dqIndices[dqHead] ?? 0) < i - maxLen) {
      dqHead += 1
    }
    const scoreI = scores[i] ?? -threshold
    if (i + 1 <= maxLen) dp[i] = scoreI
    const bestWindow = dqScores[dqHead]
    const bestIndex = dqIndices[dqHead]
    const currentBest = dp[i] ?? Number.NEGATIVE_INFINITY
    if (dqScores.length > dqHead && bestWindow !== undefined && bestIndex !== undefined && bestWindow + scoreI > currentBest) {
      dp[i] = bestWindow + scoreI
      back[i] = bestIndex
    }
  }

  const answerMin = Math.max(firstValid, n - maxLen - 1)
  let bestScore = Number.NEGATIVE_INFINITY
  let bestLast = -1
  for (let i = answerMin; i <= lastValid; i++) {
    const candidate = dp[i] ?? Number.NEGATIVE_INFINITY
    if (candidate > bestScore) {
      bestScore = candidate
      bestLast = i
    }
  }

  if (bestLast === -1) {
    const fallback: string[] = []
    for (let offset = 0; offset < n; offset += maxLen) {
      const part = chars.slice(offset, offset + maxLen).join('')
      if (part.trim().length > 0) fallback.push(part)
    }
    return fallback
  }

  const boundaries: number[] = []
  for (let pos = bestLast; pos >= 0; pos = back[pos] ?? -1) {
    boundaries.push(pos + 1)
  }
  boundaries.reverse()
  const cuts = [0, ...boundaries, n]
  const segments: string[] = []
  for (let idx = 0; idx + 1 < cuts.length; idx++) {
    const slice = chars.slice(cuts[idx] ?? 0, cuts[idx + 1] ?? n).join('')
    if (slice.trim().length > 0) segments.push(slice)
  }
  return segments
}

/**
 * Compute a canonical, key-order-independent SHA-256 digest of the persisted RAGLite chunk fields.
 * @param chunks - Extracted or SQLite-restored document chunks.
 * @returns Hex-encoded SHA-256 digest stable across parser and SQLite round-trips.
 */
export function computeRagliteChunkHash(chunks: readonly KnowledgeChunk[]): string {
  const canonical = chunks.map(c => [
    c.text,
    c.section ?? null,
    c.tableHeader ?? null,
    c.page ?? null,
    c.startLine ?? null,
    c.endLine ?? null,
  ])
  return sha256Text(JSON.stringify(canonical))
}

/**
 * Execute an atomic RAGLite document replacement inside the worker thread.
 * @param request - Target SQLite path, parsed source chunks, and optional dense segment vectors.
 * @returns Whether dense segment vectors were committed in this transaction.
 */
export function executeRagliteReplace(request: RagliteReplaceWorkerRequest): { readonly committedVectors: boolean } {
  const { dbPath, source, vectorModel, segments, reuseShaVectors } = request
  const resolvedPath = resolve(dbPath)
  return withRagliteDb(dbPath, (db) => {
    const docId = resolveDocId(source.path, source.sha256)
    const chunkHash = computeRagliteChunkHash(source.chunks)
    db.exec('BEGIN IMMEDIATE')
    try {
      let chunksReplaced = false
      let embeddingsCleared = false
      const existing = prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(docId)
      if (existing === undefined || existing.chunk_hash !== chunkHash) {
        chunksReplaced = true
        if (existing !== undefined) {
          prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
          embeddingsCleared = true
          prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(docId)
          prepareCached(db, SQL_UPDATE_DOC).run(source.format, chunkHash, docId)
        } else {
          prepareCached(db, SQL_INSERT_DOC).run(docId, source.path, source.sha256, source.format, chunkHash)
        }
        const pathTokens = encodePathTokens(source.path)
        const insertChunk = prepareCached(db, SQL_INSERT_CHUNK)
        for (const [index, chunk] of source.chunks.entries()) {
          const chunkId = sha256Text(`${docId}-${index}`)
          const sectionTokens = encodeSectionTokens(chunk.section, chunk.tableHeader)
          const bodyTokens = encodeRagliteIndexTokens(chunk.text)
          insertChunk.run(
            chunkId,
            docId,
            index,
            chunk.section ?? null,
            chunk.tableHeader ?? null,
            chunk.text,
            chunk.page ?? null,
            chunk.startLine ?? null,
            chunk.endLine ?? null,
            pathTokens,
            sectionTokens,
            bodyTokens,
          )
        }
      }

      const encodedSegments: CommittedEncodedSegment[] = []
      const chunkCount = source.chunks.length
      if (vectorModel !== undefined && segments !== undefined && segments.length > 0) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
        embeddingsCleared = true
        const insertVec = prepareCached(db, SQL_INSERT_EMBEDDING)
        for (const seg of segments) {
          const encoded = encodeFloat32Vector(seg.vector)
          if (encoded === null) continue
          const chunkId = sha256Text(`${docId}-${seg.chunkIndex}`)
          insertVec.run(chunkId, seg.segmentIndex, vectorModel, encoded.dimensions, encoded.bytes)
          encodedSegments.push({
            chunkId,
            vector: encoded.vector,
            dimensions: encoded.dimensions,
            validChunkIndex: Number.isInteger(seg.chunkIndex) && seg.chunkIndex >= 0 && seg.chunkIndex < chunkCount,
          })
        }
      } else if (vectorModel !== undefined && reuseShaVectors === true && chunkCount > 0) {
        const donorRows = prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(source.sha256)
        const donor = donorRows.find(row =>
          typeof row.doc_id === 'string' && row.doc_id !== docId && row.chunk_hash === chunkHash,
        )
        if (donor !== undefined && typeof donor.doc_id === 'string') {
          const donorVecs = prepareCached(db, SQL_SELECT_DONOR_EMBEDDINGS).all(donor.doc_id, vectorModel)
          const donorChunkCount = new Set(donorVecs.map(v => v.chunk_index)).size
          if (donorVecs.length > 0 && donorChunkCount === chunkCount) {
            prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(docId)
            embeddingsCleared = true
            const insertVec = prepareCached(db, SQL_INSERT_EMBEDDING)
            const scratch = new Map<number, { bytes: Uint8Array; floats: Float32Array }>()
            for (const row of donorVecs) {
              if (
                typeof row.chunk_index !== 'number'
                || typeof row.segment_index !== 'number'
                || typeof row.dimensions !== 'number'
                || !(row.vector instanceof Uint8Array)
              ) {
                continue
              }
              const chunkId = sha256Text(`${docId}-${row.chunk_index}`)
              insertVec.run(chunkId, row.segment_index, vectorModel, row.dimensions, row.vector)
              let pair = scratch.get(row.dimensions)
              if (pair === undefined) {
                const buf = new Uint8Array(row.dimensions * Float32Array.BYTES_PER_ELEMENT)
                pair = { bytes: buf, floats: new Float32Array(buf.buffer) }
                scratch.set(row.dimensions, pair)
              }
              const decoded = new Float32Array(row.dimensions)
              decodeBlobIntoFloat32(row.vector, decoded, 0, row.dimensions, pair.bytes, pair.floats)
              encodedSegments.push({
                chunkId,
                vector: decoded,
                dimensions: row.dimensions,
                validChunkIndex: Number.isInteger(row.chunk_index) && row.chunk_index >= 0 && row.chunk_index < chunkCount,
              })
            }
          }
        }
      }

      db.exec('COMMIT')
      const resolvedHandle = openDatabases.get(resolvedPath)
      if (resolvedHandle !== undefined) {
        resolvedHandle.snapshotMeta = undefined
        if (chunksReplaced) {
          resolvedHandle.chunkCache = undefined
        }
      }
      const committedVectors = encodedSegments.length > 0
      const currentDataVersion = readSqliteDataVersion(db)
      if (chunksReplaced || committedVectors || embeddingsCleared) {
        const nextSeq = bumpDbMutationSeq(resolvedPath)
        if (vectorModel !== undefined && committedVectors) {
          upsertDocInVectorCache(dbPath, docId, vectorModel, encodedSegments, currentDataVersion, nextSeq)
        } else if (embeddingsCleared) {
          removeDocFromVectorCache(dbPath, docId, currentDataVersion, nextSeq)
        }
      }
      return { committedVectors }
    } catch (error) {
      rollbackQuietly(db)
      throw error
    }
  })
}

/**
 * Remove a revoked document revision and its chunks/vectors inside the worker thread.
 * @param request - Target SQLite path and revoked revision identity.
 * @returns Null completion marker for worker IPC.
 */
export function executeRagliteRemove(request: RagliteRemoveWorkerRequest): null {
  const { dbPath, path, sha256 } = request
  const resolvedPath = resolve(dbPath)
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = prepareCached(db, SQL_SELECT_DOC_ID_BY_REV).get(path, sha256)
      const removedDocId = row !== undefined && typeof row.doc_id === 'string' ? row.doc_id : undefined
      if (removedDocId !== undefined) {
        prepareCached(db, SQL_DELETE_EMBEDDINGS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_CHUNKS_BY_DOC).run(removedDocId)
        prepareCached(db, SQL_DELETE_DOC).run(removedDocId)
      }
      db.exec('COMMIT')
      if (removedDocId !== undefined) {
        const resolvedHandle = openDatabases.get(resolvedPath)
        if (resolvedHandle !== undefined) {
          resolvedHandle.snapshotMeta = undefined
          resolvedHandle.chunkCache = undefined
        }
        const currentDataVersion = readSqliteDataVersion(db)
        const nextSeq = bumpDbMutationSeq(resolvedPath)
        removeDocFromVectorCache(dbPath, removedDocId, currentDataVersion, nextSeq)
      }
      return null
    } catch (error) {
      rollbackQuietly(db)
      throw error
    }
  })
}

/**
 * Inspect whether chunks and dense embeddings for `(path, sha256)` or another matching SHA donor are persisted.
 * @param request - Target database path, revision identity, optional chunk hash, and vector model.
 * @returns Existence flags enabling zero-reparse and zero-reembed incremental ingestion.
 */
export function executeRagliteCheckRevision(request: RagliteCheckRevisionWorkerRequest): RagliteCheckRevisionResult {
  const { dbPath, path, sha256, chunkHash, vectorModel, expectedSegments, allowShaVectorReuse } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const docId = resolveDocId(path, sha256)
      const existing = prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(docId)
      const hasChunks = existing !== undefined
        && typeof existing.chunk_hash === 'string'
        && (chunkHash === undefined || existing.chunk_hash === chunkHash)
      let hasVectors = false
      if (hasChunks && vectorModel !== undefined) {
        const countRow = prepareCached(db, SQL_SELECT_VECTOR_CHUNK_COUNT).get(docId, vectorModel)
        const vecChunkCount = typeof countRow?.chunk_count === 'number' ? countRow.chunk_count : 0
        hasVectors = expectedSegments !== undefined ? vecChunkCount === expectedSegments : vecChunkCount > 0
      }
      let hasReusableShaVectors = false
      if (!hasVectors && vectorModel !== undefined && allowShaVectorReuse === true && chunkHash !== undefined) {
        const donorRows = prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(sha256)
        for (const donor of donorRows) {
          if (typeof donor.doc_id !== 'string' || donor.doc_id === docId || donor.chunk_hash !== chunkHash) continue
          const countRow = prepareCached(db, SQL_SELECT_VECTOR_CHUNK_COUNT).get(donor.doc_id, vectorModel)
          const vecChunkCount = typeof countRow?.chunk_count === 'number' ? countRow.chunk_count : 0
          if (expectedSegments !== undefined ? vecChunkCount === expectedSegments : vecChunkCount > 0) {
            hasReusableShaVectors = true
            break
          }
        }
      }
      return { hasChunks, hasVectors, hasReusableShaVectors }
    } finally {
      rollbackQuietly(db)
    }
  })
}

function isMarkdownFilename(filePath: string): boolean {
  return /\.(?:md|markdown|mdx)$/iu.test(filePath)
}

/**
 * Load persisted chunks for an exact `(path, sha256)` revision or another indexed revision sharing identical content SHA-256.
 * @param request - Target database path, logical path, SHA-256 digest, and optional format/markdown constraints.
 * @returns Cached chunks in ordinal order, or `null` when unavailable.
 */
export function executeRagliteReadChunks(request: RagliteReadChunksWorkerRequest): readonly KnowledgeChunk[] | null {
  const { dbPath, path, sha256, format, markdownPath } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const exactDocId = resolveDocId(path, sha256)
      let targetDocId: string | undefined
      if (prepareCached(db, SQL_SELECT_DOC_CHUNK_HASH).get(exactDocId) !== undefined) {
        targetDocId = exactDocId
      } else {
        const donors = prepareCached(db, SQL_SELECT_SHA_DONOR_DOCS).all(sha256)
        for (const donor of donors) {
          if (typeof donor.doc_id !== 'string' || typeof donor.path !== 'string') continue
          if (format !== undefined && donor.format !== format) continue
          if (format === 'text' && markdownPath !== undefined && isMarkdownFilename(donor.path) !== markdownPath) continue
          targetDocId = donor.doc_id
          break
        }
      }
      if (targetDocId === undefined) return null
      const rows = prepareCached(db, SQL_SELECT_DOC_CHUNKS).all(targetDocId)
      if (rows.length === 0) return null
      const chunks: KnowledgeChunk[] = []
      for (const row of rows) {
        if (typeof row.body !== 'string') return null
        chunks.push({
          text: row.body,
          ...(typeof row.section === 'string' ? { section: row.section } : {}),
          ...(typeof row.table_header === 'string' ? { tableHeader: row.table_header } : {}),
          ...(typeof row.page === 'number' ? { page: row.page } : {}),
          ...(typeof row.start_line === 'number' ? { startLine: row.start_line } : {}),
          ...(typeof row.end_line === 'number' ? { endLine: row.end_line } : {}),
        })
      }
      return chunks
    } finally {
      rollbackQuietly(db)
    }
  })
}

/**
 * Resolve an exact single-chunk citation slice directly from SQLite without re-parsing the original package.
 * Falls back cleanly (`{ hit: false }`) whenever overlapping or partial ranges require original-file slicing.
 * @param request - Target database path, revision identity, and requested page or line range.
 * @returns Cached chunk slice payload or `{ hit: false }`.
 */
export function executeRagliteReadSlice(request: RagliteReadSliceWorkerRequest): RagliteReadSliceResult {
  const { dbPath, path, sha256, page, sheet, startLine, endLine } = request
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const docId = resolveDocId(path, sha256)
      if (page !== undefined && startLine === undefined && endLine === undefined && sheet === undefined) {
        const rows = prepareCached(db, SQL_SELECT_CHUNKS_BY_PAGE).all(docId, page)
        if (rows.length === 1 && typeof rows[0]?.body === 'string' && rows[0].body.length > 0) {
          return { hit: true, page, content: rows[0].body }
        }
        return { hit: false }
      }
      if (startLine !== undefined && endLine !== undefined && page === undefined) {
        const targetSheet = sheet ?? null
        const rows = prepareCached(db, SQL_SELECT_CHUNKS_OVERLAPPING_RANGE).all(
          docId,
          targetSheet,
          targetSheet,
          endLine,
          startLine,
        )
        const only = rows.length === 1 ? rows[0] : undefined
        if (
          only !== undefined
          && typeof only.body === 'string'
          && only.format !== 'text'
          && only.start_line === startLine
          && only.end_line === endLine
        ) {
          return {
            hit: true,
            ...(typeof only.section === 'string' && sheet !== undefined ? { sheet: only.section } : {}),
            startLine,
            endLine,
            content: only.body,
          }
        }
      }
      return { hit: false }
    } finally {
      rollbackQuietly(db)
    }
  })
}

interface LocatedRow {
  readonly chunkId: string
  readonly docId: string
  readonly chunkIndex: number
  readonly path: string
  readonly sha256: string
  readonly format: KnowledgeFileFormat
  readonly section: string | null
  readonly tableHeader: string | null
  readonly body: string
  readonly page: number | null
  readonly startLine: number | null
  readonly endLine: number | null
}

function buildExcerpt(body: string, highlightTerms: readonly string[], precomputedBodyLower?: string): string {
  const maxChars = 500
  if (body.length <= maxChars) return body
  const normalized = precomputedBodyLower ?? fastLowerNfkc(body)
  let earliest = -1
  for (const term of highlightTerms) {
    if (Array.from(term).length < 3) continue
    const pos = normalized.indexOf(term)
    if (pos >= 0) {
      earliest = pos
      break
    }
  }
  if (earliest === -1) {
    for (const term of highlightTerms) {
      if (Array.from(term).length < 2) continue
      const pos = normalized.indexOf(term)
      if (pos >= 0) {
        earliest = pos
        break
      }
    }
  }
  if (earliest === -1) {
    for (const term of highlightTerms) {
      if (Array.from(term).length !== 1) continue
      const pos = normalized.indexOf(term)
      if (pos >= 0 && (earliest === -1 || pos < earliest)) earliest = pos
    }
  }
  let start = Math.max(0, (earliest >= 0 ? earliest : 0) - 100)
  if (start > 0 && /[\uDC00-\uDFFF]/u.test(body.charAt(start))) start -= 1
  let end = Math.min(body.length, start + maxChars)
  if (end < body.length && /[\uDC00-\uDFFF]/u.test(body.charAt(end))) end -= 1
  return `${start > 0 ? '…' : ''}${body.slice(start, end)}${end < body.length ? '…' : ''}`
}

function toSearchHit(
  row: LocatedRow,
  score: number,
  highlightTerms: readonly string[],
  precomputedBodyLower?: string,
): KnowledgeSearchHit {
  const roundedScore = score > 0 ? Math.max(0.0001, Math.round(score * 10_000) / 10_000) : 0
  return {
    path: row.path,
    sha256: row.sha256,
    format: row.format,
    score: roundedScore,
    snippet: buildExcerpt(row.body, highlightTerms, precomputedBodyLower),
    ...(row.section === null ? {} : { section: row.section }),
    ...(row.tableHeader === null ? {} : { tableHeader: row.tableHeader }),
    ...(row.page === null ? {} : { page: row.page }),
    ...(row.startLine === null ? {} : { startLine: row.startLine }),
    ...(row.endLine === null ? {} : { endLine: row.endLine }),
  }
}

function buildRerankPassage(row: LocatedRow): string {
  const parts = [row.section, row.tableHeader, row.body].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  )
  const joined = parts.join('\n')
  if (joined.length <= MAX_RERANK_CANDIDATE_CHARS) return joined
  let end = MAX_RERANK_CANDIDATE_CHARS
  if (/[\uDC00-\uDFFF]/u.test(joined.charAt(end))) end -= 1
  return joined.slice(0, end)
}

function physicallyAdjacent(before: LocatedRow, after: LocatedRow): boolean {
  if (before.page !== null || after.page !== null) {
    return before.page !== null && after.page !== null && after.page - before.page >= 0 && after.page - before.page <= 1
  }
  if (before.format === 'xlsx' && before.section !== after.section) return false
  return before.endLine === null || after.startLine === null || after.startLine <= before.endLine + 1
}

function reciprocalRankFusion(
  rankings: readonly (readonly string[])[],
  weights: readonly number[],
  k = 60,
): Array<{ readonly chunkId: string; readonly score: number }> {
  const scores = new Map<string, number>()
  for (const [laneIndex, ranking] of rankings.entries()) {
    const weight = weights[laneIndex] ?? 1
    for (const [rank, chunkId] of ranking.entries()) {
      scores.set(chunkId, (scores.get(chunkId) ?? 0) + weight / (k + rank))
    }
  }
  return [...scores.entries()]
    .map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
}

function parseLocatedRow(raw: Record<string, unknown>): LocatedRow | undefined {
  if (typeof raw.chunk_id !== 'string' || typeof raw.doc_id !== 'string' || typeof raw.chunk_index !== 'number'
    || typeof raw.path !== 'string' || typeof raw.sha256 !== 'string' || !isFormat(raw.format)
    || typeof raw.body !== 'string') {
    return undefined
  }
  return {
    chunkId: raw.chunk_id,
    docId: raw.doc_id,
    chunkIndex: raw.chunk_index,
    path: raw.path,
    sha256: raw.sha256,
    format: raw.format,
    section: typeof raw.section === 'string' ? raw.section : null,
    tableHeader: typeof raw.table_header === 'string' ? raw.table_header : null,
    body: raw.body,
    page: typeof raw.page === 'number' ? raw.page : null,
    startLine: typeof raw.start_line === 'number' ? raw.start_line : null,
    endLine: typeof raw.end_line === 'number' ? raw.end_line : null,
  }
}

const MAX_SUPPORTING_ITEMS = 2
const MAX_SUPPORTING_CONTEXT_CHARS = 1_200

function collectSupportingNeighbors(
  db: DatabaseSync,
  anchorRows: readonly LocatedRow[],
  excludedChunkIds: ReadonlySet<string>,
  query: string,
  highlightTerms: readonly string[],
  precomputedTocRequested?: boolean,
  chunkCache?: RagliteChunkCache,
): KnowledgeSearchHit[] {
  if (anchorRows.length === 0) return []
  const compound = COMPOUND_QUERY.test(query)
  const tocRequested = precomputedTocRequested ?? isTocQuery(query)
  const seen = new Set(excludedChunkIds)
  const supportingHits: KnowledgeSearchHit[] = []
  let usedContextChars = 0
  const byDocChunks = chunkCache?.corpusIndex?.byDocChunks
  const neighborStmt = byDocChunks === undefined ? prepareCached(db, SQL_SELECT_NEIGHBOR_CHUNK) : undefined
  const parentStmt = byDocChunks === undefined ? prepareCached(db, SQL_SELECT_PARENT_SECTION_CHUNK) : undefined

  const tryAcceptNeighbor = (candidate: LocatedRow): boolean => {
    if (supportingHits.length >= MAX_SUPPORTING_ITEMS || seen.has(candidate.chunkId)) return false
    const cached = chunkCache?.byId.get(candidate.chunkId)
    const candidateIsToc = cached?.isToc ?? isStructuralTocChunk(candidate.section, candidate.body)
    if (!tocRequested && candidateIsToc) return false
    const hit = { ...toSearchHit(candidate, 0, highlightTerms, cached?.bodyLower), score: 0 }
    if (supportingHits.length > 0 && usedContextChars + hit.snippet.length > MAX_SUPPORTING_CONTEXT_CHARS) {
      return false
    }
    seen.add(candidate.chunkId)
    supportingHits.push(hit)
    usedContextChars += hit.snippet.length
    return true
  }

  for (const anchor of anchorRows.slice(0, 2)) {
    const docChunks = byDocChunks?.get(anchor.docId)
    const offsets: number[] = []
    if (compound || FORWARD_REFERENCE.test(anchor.body)) offsets.push(1)
    if (compound || BACKWARD_REFERENCE.test(anchor.body)) offsets.push(-1)
    for (const offset of offsets) {
      const targetIndex = anchor.chunkIndex + offset
      let neighbor: LocatedRow | undefined
      if (docChunks !== undefined) {
        neighbor = docChunks.find(c => c.row.chunkIndex === targetIndex)?.row
      } else if (neighborStmt !== undefined) {
        const rawNeighbor = neighborStmt.get(anchor.docId, targetIndex)
        if (rawNeighbor !== undefined) neighbor = parseLocatedRow(rawNeighbor)
      }
      if (neighbor === undefined || seen.has(neighbor.chunkId)) continue
      const [before, after] = offset > 0 ? [anchor, neighbor] : [neighbor, anchor]
      if (!physicallyAdjacent(before, after)) continue
      tryAcceptNeighbor(neighbor)
      if (supportingHits.length >= MAX_SUPPORTING_ITEMS) break
    }
    if (supportingHits.length < MAX_SUPPORTING_ITEMS && anchor.section !== null && anchor.section.includes(' > ')) {
      let currentSection = anchor.section
      while (supportingHits.length < MAX_SUPPORTING_ITEMS) {
        const sepIdx = currentSection.lastIndexOf(' > ')
        if (sepIdx <= 0) break
        const parentSection = currentSection.slice(0, sepIdx)
        let parentRow: LocatedRow | undefined
        if (docChunks !== undefined) {
          for (let i = 0; i < docChunks.length; i += 1) {
            const candidate = docChunks[i]?.row
            if (candidate !== undefined && candidate.chunkIndex < anchor.chunkIndex && candidate.section === parentSection) {
              parentRow = candidate
              break
            }
          }
        } else if (parentStmt !== undefined) {
          const rawParent = parentStmt.get(anchor.docId, parentSection, anchor.chunkIndex)
          if (rawParent !== undefined) parentRow = parseLocatedRow(rawParent)
        }
        if (parentRow !== undefined) {
          tryAcceptNeighbor(parentRow)
        }
        currentSection = parentSection
      }
    }
    if (supportingHits.length >= MAX_SUPPORTING_ITEMS) break
  }
  return supportingHits
}

function loadOrReadDenseVectorMatrix(
  db: DatabaseSync,
  dbPath: string,
  modelKey: string,
  dimensions: number,
  totalCount: number,
  currentDataVersion: number,
  currentMutationSeq: number,
  cancelBuffer?: SharedArrayBuffer,
): DenseVectorMatrixCacheEntry {
  const resolvedPath = resolve(dbPath)
  const key = vectorCacheKey(resolvedPath, modelKey, dimensions)
  const cached = getVectorCacheEntry(key)
  if (cached !== undefined) {
    if (
      cached.dataVersion === currentDataVersion
      && cached.mutationSeq === currentMutationSeq
      && cached.count === totalCount
    ) {
      touchVectorCacheCounters(resolvedPath).cacheHits += 1
      return cached
    }
    vectorMatrixCache.delete(key)
    vectorCacheTotalBytes = Math.max(0, vectorCacheTotalBytes - cached.bytes)
    touchVectorCacheCounters(resolvedPath).fullInvalidations += 1
  }
  const pendingByDoc = new Map<string, { readonly chunkIds: string[]; readonly blobs: Uint8Array[] }>()
  const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
  let loaded = 0
  const rows = prepareCached(db, SQL_SELECT_ALL_EMBEDDINGS).iterate(modelKey, dimensions)
  for (const row of rows) {
    if (loaded > 0 && loaded % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
      throwIfWorkerAborted(cancelBuffer)
    }
    if (typeof row.chunk_id !== 'string' || typeof row.doc_id !== 'string' || !(row.vector instanceof Uint8Array)) continue
    if (row.vector.byteLength !== expectedBlobBytes || loaded >= totalCount) continue
    let group = pendingByDoc.get(row.doc_id)
    if (group === undefined) {
      group = { chunkIds: [], blobs: [] }
      pendingByDoc.set(row.doc_id, group)
    }
    group.chunkIds.push(row.chunk_id)
    group.blobs.push(row.vector)
    loaded += 1
  }

  const docs = new Map<string, DocVectorBlock>()
  let totalBytes = 0
  let decoded = 0
  const scratchBytes = new Uint8Array(expectedBlobBytes)
  const scratchFloats = new Float32Array(scratchBytes.buffer)
  for (const [docId, group] of pendingByDoc.entries()) {
    const docCount = group.blobs.length
    const vectors = new Float32Array(docCount * dimensions)
    for (let i = 0; i < docCount; i++) {
      if (decoded > 0 && decoded % VECTOR_CANCEL_CHECK_INTERVAL === 0) {
        throwIfWorkerAborted(cancelBuffer)
      }
      const blob = group.blobs[i]
      if (blob === undefined) continue
      decodeBlobIntoFloat32(blob, vectors, i * dimensions, dimensions, scratchBytes, scratchFloats)
      decoded += 1
    }
    const block: DocVectorBlock = {
      chunkIds: group.chunkIds,
      vectors,
      count: docCount,
      bytes: vectors.byteLength,
    }
    docs.set(docId, block)
    totalBytes += block.bytes
  }

  touchVectorCacheCounters(resolvedPath).fullLoads += 1
  const entry: DenseVectorMatrixCacheEntry = {
    dbPath: resolvedPath,
    modelKey,
    dimensions,
    docs,
    count: loaded,
    bytes: totalBytes,
    dataVersion: currentDataVersion,
    mutationSeq: currentMutationSeq,
  }
  if (loaded > 0) {
    setVectorCacheEntry(key, entry)
  }
  return entry
}

function scoreDenseVectorBlock(
  block: DocVectorBlock,
  dimensions: number,
  queryArray: Float32Array,
  heap: TopKMinHeap,
  scannedStart: number,
  cancelView?: Int32Array,
): number {
  let scanned = scannedStart
  const { chunkIds, vectors, count } = block
  if (dimensions <= 0 || queryArray.length < dimensions || vectors.length < count * dimensions) {
    return scanned
  }
  const unrolledEnd = dimensions & ~3
  let threshold = heap.minThreshold
  for (let i = 0, offset = 0; i < count; i += 1, offset += dimensions) {
    if (cancelView !== undefined && scanned > 0 && (scanned & (VECTOR_CANCEL_CHECK_INTERVAL - 1)) === 0) {
      throwIfCancelledView(cancelView)
    }
    scanned += 1
    let s0 = 0
    let s1 = 0
    let s2 = 0
    let s3 = 0
    let d = 0
    for (; d < unrolledEnd; d += 4) {
      const base = offset + d
      s0 += (vectors[base] ?? 0) * (queryArray[d] ?? 0)
      s1 += (vectors[base + 1] ?? 0) * (queryArray[d + 1] ?? 0)
      s2 += (vectors[base + 2] ?? 0) * (queryArray[d + 2] ?? 0)
      s3 += (vectors[base + 3] ?? 0) * (queryArray[d + 3] ?? 0)
    }
    let tail = 0
    for (; d < dimensions; d += 1) {
      tail += (vectors[offset + d] ?? 0) * (queryArray[d] ?? 0)
    }
    const sim = (s0 + s1) + (s2 + s3) + tail
    if (sim > threshold || (sim === threshold && threshold > 0)) {
      if (Number.isFinite(sim)) {
        const chunkId = chunkIds[i]
        if (chunkId !== undefined) {
          heap.push(chunkId, sim)
          threshold = heap.minThreshold
        }
      }
    }
  }
  return scanned
}

interface FieldTokenStats {
  readonly dl: number
  readonly tf: ReadonlyMap<string, number>
}

const EMPTY_TF_MAP: ReadonlyMap<string, number> = new Map()

function buildFieldTokenStats(encoded: string): FieldTokenStats {
  const len = encoded.length
  if (len === 0) return { dl: 0, tf: EMPTY_TF_MAP }
  const tf = new Map<string, number>()
  let dl = 0
  let pos = 0
  while (pos < len) {
    const spaceIdx = encoded.indexOf(' ', pos)
    const end = spaceIdx === -1 ? len : spaceIdx
    if (end > pos) {
      dl += 1
      const token = encoded.slice(pos, end)
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }
    if (spaceIdx === -1) break
    pos = spaceIdx + 1
  }
  return { dl, tf }
}

interface ChunkBuildMemo {
  readonly pathStats: Map<string, { readonly stemLower: string; readonly stats: FieldTokenStats }>
  readonly sectionStats: Map<string, { readonly sectionLower: string; readonly stats: FieldTokenStats }>
}

function buildCachedRagliteChunk(
  raw: Record<string, unknown>,
  memo?: ChunkBuildMemo,
): CachedRagliteChunk | undefined {
  if (typeof raw.rid !== 'number') return undefined
  const row = parseLocatedRow(raw)
  if (row === undefined) return undefined
  if (
    typeof raw.path_tokens !== 'string'
    || typeof raw.section_tokens !== 'string'
    || typeof raw.search_tokens !== 'string'
  ) {
    return undefined
  }
  let pathStemLower: string
  let pathStats: FieldTokenStats
  if (memo !== undefined) {
    const pathKey = `${row.path}\0${raw.path_tokens}`
    let cachedPath = memo.pathStats.get(pathKey)
    if (cachedPath === undefined) {
      cachedPath = {
        stemLower: fastLowerNfkc(stripPathBasenameStem(row.path)),
        stats: buildFieldTokenStats(raw.path_tokens),
      }
      memo.pathStats.set(pathKey, cachedPath)
    }
    pathStemLower = cachedPath.stemLower
    pathStats = cachedPath.stats
  } else {
    pathStemLower = fastLowerNfkc(stripPathBasenameStem(row.path))
    pathStats = buildFieldTokenStats(raw.path_tokens)
  }

  let sectionLower: string
  let sectionStats: FieldTokenStats
  if (memo !== undefined) {
    const sectionKey = `${row.section ?? ''}\0${raw.section_tokens}`
    let cachedSection = memo.sectionStats.get(sectionKey)
    if (cachedSection === undefined) {
      cachedSection = {
        sectionLower: row.section === null ? '' : fastLowerNfkc(row.section),
        stats: buildFieldTokenStats(raw.section_tokens),
      }
      memo.sectionStats.set(sectionKey, cachedSection)
    }
    sectionLower = cachedSection.sectionLower
    sectionStats = cachedSection.stats
  } else {
    sectionLower = row.section === null ? '' : fastLowerNfkc(row.section)
    sectionStats = buildFieldTokenStats(raw.section_tokens)
  }

  const bodyLower = fastLowerNfkc(row.body)
  const isToc = isStructuralTocChunk(row.section, row.body)
  const bodyStats = buildFieldTokenStats(raw.search_tokens)
  const estimatedBytes = Math.max(
    512,
    (row.body.length + raw.search_tokens.length + row.path.length) * 4 + bodyStats.tf.size * 48,
  )
  return {
    rid: raw.rid,
    row,
    pathStemLower,
    sectionLower,
    bodyLower,
    isToc,
    pathStats,
    sectionStats,
    bodyStats,
    diversityMeta: { docId: row.docId, body: row.body },
    estimatedBytes,
  }
}

function storeChunkInCache(cache: RagliteChunkCache, chunk: CachedRagliteChunk): void {
  if (chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES) return
  const existing = cache.byRid.get(chunk.rid)
  if (existing !== undefined) {
    cache.bytes = Math.max(0, cache.bytes - existing.estimatedBytes)
    cache.byRid.delete(chunk.rid)
    cache.byId.delete(existing.row.chunkId)
  }
  while (cache.bytes + chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES && cache.byRid.size > 0) {
    const oldest = cache.byRid.entries().next().value
    if (oldest === undefined) break
    const [oldRid, oldChunk] = oldest
    cache.byRid.delete(oldRid)
    cache.byId.delete(oldChunk.row.chunkId)
    cache.bytes = Math.max(0, cache.bytes - oldChunk.estimatedBytes)
  }
  cache.byRid.set(chunk.rid, chunk)
  cache.byId.set(chunk.row.chunkId, chunk)
  cache.bytes += chunk.estimatedBytes
}

function getOrCreateChunkCache(
  handle: OpenRagliteDatabase | undefined,
  dataVersion: number,
  mutationSeq: number,
): RagliteChunkCache {
  const existing = handle?.chunkCache
  if (
    existing !== undefined
    && existing.dataVersion === dataVersion
    && existing.mutationSeq === mutationSeq
  ) {
    return existing
  }
  const fresh: RagliteChunkCache = {
    dataVersion,
    mutationSeq,
    byRid: new Map(),
    byId: new Map(),
    bytes: 0,
  }
  if (handle !== undefined) {
    handle.chunkCache = fresh
  }
  return fresh
}

function ensureCorpusIndex(
  db: DatabaseSync,
  handle: OpenRagliteDatabase | undefined,
  chunkCache: RagliteChunkCache,
  totalDbChunks: number,
): RagliteCorpusIndex | undefined {
  if (handle === undefined || totalDbChunks === 0 || totalDbChunks > MAX_LEXICAL_CORPUS_CHUNKS) {
    return undefined
  }
  if (chunkCache.corpusIndex !== undefined) return chunkCache.corpusIndex
  if (chunkCache.corpusOversized === true) return undefined

  const postings = new Map<string, CachedRagliteChunk[]>()
  const byDocChunks = new Map<string, CachedRagliteChunk[]>()
  let count = 0
  let totalDl = 0

  for (const raw of prepareCached(db, SQL_SELECT_ALL_CACHE_CHUNKS).all()) {
    if (typeof raw.rid !== 'number') continue
    let chunk = chunkCache.byRid.get(raw.rid)
    if (chunk === undefined) {
      chunk = buildCachedRagliteChunk(raw)
      if (chunk === undefined) continue
      if (chunkCache.bytes + chunk.estimatedBytes > MAX_CHUNK_CACHE_BYTES) {
        chunkCache.corpusOversized = true
        return undefined
      }
      storeChunkInCache(chunkCache, chunk)
    }
    count += 1
    totalDl += chunk.pathStats.dl + chunk.sectionStats.dl + chunk.bodyStats.dl
    let docList = byDocChunks.get(chunk.row.docId)
    if (docList === undefined) {
      docList = []
      byDocChunks.set(chunk.row.docId, docList)
    }
    docList.push(chunk)

    const pTf = chunk.pathStats.tf
    const sTf = chunk.sectionStats.tf
    const bTf = chunk.bodyStats.tf
    for (const tok of pTf.keys()) {
      let list = postings.get(tok)
      if (list === undefined) {
        list = []
        postings.set(tok, list)
      }
      list.push(chunk)
    }
    for (const tok of sTf.keys()) {
      if (pTf.has(tok)) continue
      let list = postings.get(tok)
      if (list === undefined) {
        list = []
        postings.set(tok, list)
      }
      list.push(chunk)
    }
    for (const tok of bTf.keys()) {
      if (pTf.has(tok) || sTf.has(tok)) continue
      let list = postings.get(tok)
      if (list === undefined) {
        list = []
        postings.set(tok, list)
      }
      list.push(chunk)
    }
  }

  const corpus: RagliteCorpusIndex = {
    totalChunks: count,
    avgTotalDl: Math.max(1, totalDl / Math.max(1, count)),
    postings,
    byDocChunks,
  }
  chunkCache.corpusIndex = corpus
  return corpus
}

function indexTokenFactor(token: string): number {
  if (token.startsWith('u')) return 0.35
  if (token.startsWith('s')) return 0.85
  return 1.0
}

const FULLWIDTH_OR_COMPAT_RE = /[\uFF00-\uFFEF\u3000\u00A0\u2000-\u206F]/u

function fastLowerNfkcRaw(text: string): string {
  return FULLWIDTH_OR_COMPAT_RE.test(text) ? text.normalize('NFKC') : text
}

function fastLowerNfkc(text: string): string {
  return FULLWIDTH_OR_COMPAT_RE.test(text) ? text.normalize('NFKC').toLowerCase() : text.toLowerCase()
}

function hasBoundaryTokenMatch(lowerText: string, needle: string): boolean {
  if (needle.length === 0) return false
  const isAsciiId = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-'
  const isAsciiAlphaNum = (ch: string) => (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
  const isDigit = (ch: string) => ch >= '0' && ch <= '9'
  const isHanNeedle = /^[\p{Script_Extensions=Han}0-9]+$/u.test(needle)
  let pos = lowerText.indexOf(needle)
  while (pos >= 0) {
    const before = pos > 0 ? lowerText.charAt(pos - 1) : ''
    const afterIdx = pos + needle.length
    const after = afterIdx < lowerText.length ? lowerText.charAt(afterIdx) : ''
    if (isHanNeedle) {
      if (!isDigit(before) && !isDigit(after)) return true
    } else {
      const beforeDotCont = before === '.' && pos >= 2 && isAsciiAlphaNum(lowerText.charAt(pos - 2))
      const afterDotCont = after === '.' && afterIdx + 1 < lowerText.length && isAsciiAlphaNum(lowerText.charAt(afterIdx + 1))
      if (!isAsciiId(before) && !isAsciiId(after) && !beforeDotCont && !afterDotCont) {
        return true
      }
    }
    pos = lowerText.indexOf(needle, pos + 1)
  }
  return false
}

/** Lightweight chunk metadata used by multi-document cap and same-document MMR deduplication. */
export interface RagliteChunkDiversityMeta {
  readonly docId: string
  readonly body: string
}

function tokenizeForMmrJaccard(text: string, alreadyNormalizedLower = false): ReadonlySet<string> {
  const normalized = alreadyNormalizedLower ? text : fastLowerNfkc(text)
  const tokens = new Set<string>()
  const matches = normalized.match(RAW_TOKEN_PATTERN)
  if (matches === null) return tokens
  for (const raw of matches) {
    if (HAN_RUN.test(raw)) {
      const chars = Array.from(raw)
      if (chars.length === 1) {
        const ch = chars[0]
        if (ch !== undefined && !STOP_HAN_CHARS.has(ch)) {
          tokens.add(ch)
        }
      } else {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          const first = chars[i] ?? ''
          const second = chars[i + 1] ?? ''
          if (!STOP_HAN_CHARS.has(first) || !STOP_HAN_CHARS.has(second)) {
            tokens.add(`${first}${second}`)
          }
        }
      }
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
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1
  }
  if (intersection === 0) return 0
  return intersection / (left.size + right.size - intersection)
}

function selectOversampledLane(
  sorted: readonly { readonly chunkId: string; readonly score: number }[],
  oversample: number,
  limit: number,
  activeDocCount: number,
  metaByChunkId: ReadonlyMap<string, RagliteChunkDiversityMeta>,
): Array<{ readonly chunkId: string; readonly score: number }> {
  if (activeDocCount <= 1 || sorted.length <= oversample) {
    return sorted.slice(0, oversample)
  }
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
  selected.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
  return selected
}

function computeMultiDocPerDocCap(limit: number): number {
  return Math.max(2, Math.ceil(limit * 0.5))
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
  if (ranked.length <= 1 || limit <= 1) {
    return ranked.slice(0, limit)
  }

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
    if (item === undefined || item.score < 0 || item.score > prevScore) {
      isNonNegativeDescending = false
    } else {
      prevScore = item.score
    }
  }

  const enforcePerDocCap = activeDocCount > 1 && distinctDocs.size > 1
  const perDocCap = enforcePerDocCap ? computeMultiDocPerDocCap(limit) : limit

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
      const resolved = chunkId !== undefined ? resolveMmrTokens?.(chunkId) : undefined
      if (resolved !== undefined) {
        cached = resolved
      } else {
        const body = chunkId !== undefined ? (metaByChunkId.get(chunkId)?.body ?? '') : ''
        cached = tokenizeForMmrJaccard(body)
      }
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
      if (isNonNegativeDescending && bestIdx !== -1 && candidate.score < bestEffective) {
        break
      }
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
              if (prevTokens.size === 0) continue
              const sim = tokenJaccardSimilarity(prevTokens, candTokens)
              if (sim > maxSim) maxSim = sim
            }
          }
          maxSameDocSim[i] = maxSim
          computedSimCount[i] = chosenSameDoc.length
        }
      }

      const sim = maxSameDocSim[i] ?? 0
      const effective = sim >= MMR_NEAR_DUP_JACCARD_THRESHOLD
        ? candidate.score * (1 - MMR_REDUNDANCY_PENALTY * sim)
        : candidate.score

      if (
        bestIdx === -1
        || effective > bestEffective
        || (effective === bestEffective && candidate.chunkId.localeCompare(bestChunkId) < 0)
      ) {
        bestIdx = i
        bestEffective = effective
        bestChunkId = candidate.chunkId
      }
    }
    return bestIdx
  }

  const commitCandidate = (chosenIdx: number): void => {
    const chosen = ranked[chosenIdx]
    if (chosen === undefined) return
    chosenFlags[chosenIdx] = 1
    selected.push(chosen)
    const chosenDocId = docIds[chosenIdx] ?? chosen.chunkId
    docCounts.set(chosenDocId, (docCounts.get(chosenDocId) ?? 0) + 1)
    let indices = selectedByDoc.get(chosenDocId)
    if (indices === undefined) {
      indices = []
      selectedByDoc.set(chosenDocId, indices)
    }
    indices.push(chosenIdx)
  }

  while (selected.length < targetCount) {
    const nextIdx = pickBestCandidate(true)
    if (nextIdx === -1) break
    commitCandidate(nextIdx)
  }

  while (selected.length < targetCount) {
    const nextIdx = pickBestCandidate(false)
    if (nextIdx === -1) break
    commitCandidate(nextIdx)
  }

  return selected
}

/**
 * Execute revision-confined 3-field BM25F + dense vector + RRF retrieval inside the worker thread.
 * @param request - Target SQLite path, query text, active revisions, optional query vector, and cancellation slot.
 * @returns Ranked primary and adjacent supporting hits with contributing retrieval mode and optional rerank candidates.
 */
export function executeRagliteSearch(request: RagliteSearchWorkerRequest): RagliteWorkerSearchResult {
  const { dbPath, query, active, limit, includeCandidates, embedding, cancelBuffer } = request
  const cancelView = cancelBuffer === undefined ? undefined : new Int32Array(cancelBuffer)
  throwIfCancelledView(cancelView)
  if (query.trim().length === 0 || active.length === 0 || limit < 1) {
    return { hits: [], retrievalMode: 'lexical' }
  }
  const resolvedPath = resolve(dbPath)
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const activeDocIds = new Set(active.map(rev => resolveDocId(rev.path, rev.sha256)))
      if (activeDocIds.size === 0) return { hits: [], retrievalMode: 'lexical' }
      const handle = openDatabases.get(resolvedPath)
      const currentDataVersion = readSqliteDataVersion(db)
      const currentMutationSeq = getDbMutationSeq(resolvedPath)
      const chunkCache = getOrCreateChunkCache(handle, currentDataVersion, currentMutationSeq)
      let snapshotMeta = handle?.snapshotMeta
      if (snapshotMeta === undefined || snapshotMeta.dataVersion !== currentDataVersion) {
        const groupRows = prepareCached(db, SQL_GROUP_CHUNK_COUNTS).all()
        const docChunkCounts = new Map<string, number>()
        for (const row of groupRows) {
          if (typeof row.doc_id === 'string' && typeof row.total === 'number' && row.total > 0) {
            docChunkCounts.set(row.doc_id, row.total)
          }
        }
        snapshotMeta = {
          dataVersion: currentDataVersion,
          docChunkCounts,
          embeddingCounts: new Map<string, number>(),
        }
        if (handle !== undefined) {
          handle.snapshotMeta = snapshotMeta
        }
      }

      let totalDbChunks = 0
      let activeTotal = 0
      let matchedDocs = 0
      for (const [docId, count] of snapshotMeta.docChunkCounts) {
        totalDbChunks += count
        if (activeDocIds.has(docId)) {
          activeTotal += count
          matchedDocs += 1
        }
      }
      if (activeTotal <= 0) {
        return { hits: [], retrievalMode: 'lexical' }
      }
      const allDocsActive = matchedDocs === snapshotMeta.docChunkCounts.size
      const docIdJson = allDocsActive ? '' : JSON.stringify([...activeDocIds])

      throwIfCancelledView(cancelView)
      const oversample = Math.max(limit * 2, 40)
      const queryPlan = buildRagliteQueryPlan(query)
      const lexicalRanked: Array<{ readonly chunkId: string; readonly score: number }> = []
      const exactRanked: Array<{ readonly chunkId: string; readonly score: number }> = []
      const diversityMetaByChunkId = new Map<string, RagliteChunkDiversityMeta>()
      const queryChunksByRid = new Map<number, CachedRagliteChunk>()
      const queryChunksById = new Map<string, CachedRagliteChunk>()

      const corpusIndex = ensureCorpusIndex(db, handle, chunkCache, totalDbChunks)

      if (queryPlan.weights.size > 0) {
        const tier1Keys = queryPlan.tier1Weights.size > 0 ? [...queryPlan.tier1Weights.keys()] : [...queryPlan.weights.keys()]
        const tier1Limit = Math.max(256, oversample * 4)
        const perDocCandidateCap = activeDocIds.size > 1 ? computeMultiDocPerDocCap(limit) : Number.POSITIVE_INFINITY
        const docHitCounts = new Map<string, number>()
        let effectiveHits = 0
        let andHitCount = 0
        let ftsHits: Array<{ readonly rid: number; readonly ftsBm25: number }> = []
        const seenRids = new Set<number>()
        const recordFtsHit = (rid: number, ftsBm25: number, docId: string | undefined): void => {
          if (seenRids.has(rid)) return
          seenRids.add(rid)
          ftsHits.push({ rid, ftsBm25 })
          if (docId === undefined || perDocCandidateCap === Number.POSITIVE_INFINITY) {
            effectiveHits += 1
            return
          }
          const prevCount = docHitCounts.get(docId) ?? 0
          if (prevCount < perDocCandidateCap) {
            docHitCounts.set(docId, prevCount + 1)
            effectiveHits += 1
          }
        }
        const shouldScanTier2 = (): boolean => {
          if (queryPlan.tier1Weights.size === 0 || queryPlan.tier2Weights.size === 0) return false
          const threshold = andHitCount > 0 ? Math.max(limit * 2, 16) : oversample
          return effectiveHits < threshold
        }

        if (corpusIndex !== undefined) {
          const scoreTerms = new Set<string>()
          const collectPostingHits = (tokens: readonly string[]): void => {
            for (const tok of tokens) {
              scoreTerms.add(tok)
              const list = corpusIndex.postings.get(tok)
              if (list === undefined) continue
              for (const chunk of list) {
                if (!allDocsActive && !activeDocIds.has(chunk.row.docId)) continue
                recordFtsHit(chunk.rid, 0, chunk.row.docId)
              }
            }
          }
          collectPostingHits(tier1Keys)
          if (shouldScanTier2()) {
            const tier2OnlyKeys = [...queryPlan.weights.keys()].filter(k => !queryPlan.tier1Weights.has(k))
            if (tier2OnlyKeys.length > 0) {
              collectPostingHits(tier2OnlyKeys)
            }
          }
          if (ftsHits.length > 0) {
            const corpusN = corpusIndex.totalChunks
            const avgD = corpusIndex.avgTotalDl
            const termIdfs: Array<{ readonly tok: string; readonly idf: number }> = []
            for (const tok of scoreTerms) {
              const dfVal = corpusIndex.postings.get(tok)?.length ?? 0
              if (dfVal === 0) continue
              const idf = Math.max(1e-6, Math.log((corpusN - dfVal + 0.5) / (dfVal + 0.5)))
              termIdfs.push({ tok, idf })
            }
            for (let i = 0; i < ftsHits.length; i += 1) {
              const hit = ftsHits[i]
              if (hit === undefined) continue
              const chunk = chunkCache.byRid.get(hit.rid)
              if (chunk === undefined) continue
              const docD = Math.max(1, chunk.pathStats.dl + chunk.sectionStats.dl + chunk.bodyStats.dl)
              const dlNorm = 1 - 0.75 + 0.75 * (docD / avgD)
              let bm25Score = 0
              for (const { tok, idf } of termIdfs) {
                const f = 3.0 * (chunk.pathStats.tf.get(tok) ?? 0)
                  + 2.0 * (chunk.sectionStats.tf.get(tok) ?? 0)
                  + (chunk.bodyStats.tf.get(tok) ?? 0)
                if (f > 0) {
                  bm25Score += idf * ((f * 2.2) / (f + 1.2 * dlNorm))
                }
              }
              ftsHits[i] = { rid: hit.rid, ftsBm25: -bm25Score }
            }
            if (ftsHits.length > tier1Limit) {
              ftsHits.sort((a, b) => a.ftsBm25 - b.ftsBm25 || a.rid - b.rid)
              ftsHits = ftsHits.slice(0, tier1Limit)
            }
          }
        } else {
          const ftsStmt = prepareCached(db, allDocsActive ? SQL_FTS_SEARCH_ALL_DOCS : SQL_FTS_SEARCH)
          const runFts = (expr: string, rowLimit: number): Record<string, unknown>[] =>
            allDocsActive ? ftsStmt.all(expr, rowLimit) : ftsStmt.all(expr, docIdJson, rowLimit)
          const appendFtsRows = (rows: readonly Record<string, unknown>[]): void => {
            for (const row of rows) {
              if (typeof row.rid === 'number') {
                recordFtsHit(
                  row.rid,
                  typeof row.fts_bm25 === 'number' ? row.fts_bm25 : 0,
                  typeof row.doc_id === 'string' ? row.doc_id : undefined,
                )
              }
            }
          }
          if (queryPlan.andFtsExpr !== undefined) {
            const andLimit = Math.max(128, oversample * 2)
            const andRows = runFts(queryPlan.andFtsExpr, andLimit)
            andHitCount = andRows.length
            appendFtsRows(andRows)
          }
          const tier1Rows = runFts(tier1Keys.join(' OR '), tier1Limit)
          appendFtsRows(tier1Rows)
          if (shouldScanTier2()) {
            const tier2ExprKeys = tier1Rows.length < tier1Limit
              ? [...queryPlan.weights.keys()].filter(k => !queryPlan.tier1Weights.has(k))
              : [...queryPlan.weights.keys()]
            if (tier2ExprKeys.length > 0) {
              const tier2Limit = Math.max(oversample * 2, 96)
              appendFtsRows(runFts(tier2ExprKeys.join(' OR '), tier2Limit))
            }
          }

          if (ftsHits.length > 0) {
            const missingRids: number[] = []
            for (const hit of ftsHits) {
              const existing = chunkCache.byRid.get(hit.rid)
              if (existing !== undefined) {
                queryChunksByRid.set(hit.rid, existing)
                queryChunksById.set(existing.row.chunkId, existing)
              } else {
                missingRids.push(hit.rid)
              }
            }
            if (missingRids.length > 0) {
              const payloadRows = prepareCached(db, SQL_SELECT_CACHE_CHUNKS_BY_ROWIDS).all(JSON.stringify(missingRids))
              const batchMemo: ChunkBuildMemo = {
                pathStats: new Map(),
                sectionStats: new Map(),
              }
              for (const raw of payloadRows) {
                const cached = buildCachedRagliteChunk(raw, batchMemo)
                if (cached !== undefined) {
                  queryChunksByRid.set(cached.rid, cached)
                  queryChunksById.set(cached.row.chunkId, cached)
                  storeChunkInCache(chunkCache, cached)
                }
              }
            }
          }
        }

        interface Bm25fCandidate {
          readonly chunk: CachedRagliteChunk
          readonly ftsBm25: number
          readonly matchQi: readonly number[]
          readonly matchPTf: readonly number[]
          readonly matchSTf: readonly number[]
          readonly matchBTf: readonly number[]
        }

        const qTokens: string[] = []
        const qWeightFactors: number[] = []
        for (const [token, qWeight] of queryPlan.weights) {
          if (qWeight <= 0) continue
          qTokens.push(token)
          qWeightFactors.push(Math.min(indexTokenFactor(token), qWeight))
        }
        const qLen = qTokens.length
        const qDfs = new Int32Array(qLen)
        const candidates: Bm25fCandidate[] = []
        let totalPathDl = 0
        let totalSectionDl = 0
        let totalBodyDl = 0

        for (const hit of ftsHits) {
          const chunk = queryChunksByRid.get(hit.rid) ?? chunkCache.byRid.get(hit.rid)
          if (chunk === undefined) continue
          diversityMetaByChunkId.set(chunk.row.chunkId, chunk.diversityMeta)
          const matchQi: number[] = []
          const matchPTf: number[] = []
          const matchSTf: number[] = []
          const matchBTf: number[] = []
          const pTfMap = chunk.pathStats.tf
          const sTfMap = chunk.sectionStats.tf
          const bTfMap = chunk.bodyStats.tf
          for (let qi = 0; qi < qLen; qi += 1) {
            const tok = qTokens[qi]
            if (tok === undefined) continue
            const pTf = pTfMap.get(tok) ?? 0
            const sTf = sTfMap.get(tok) ?? 0
            const bTf = bTfMap.get(tok) ?? 0
            if (pTf > 0 || sTf > 0 || bTf > 0) {
              qDfs[qi] = (qDfs[qi] ?? 0) + 1
              matchQi.push(qi)
              matchPTf.push(pTf)
              matchSTf.push(sTf)
              matchBTf.push(bTf)
            }
          }
          if (matchQi.length === 0) continue
          totalPathDl += chunk.pathStats.dl
          totalSectionDl += chunk.sectionStats.dl
          totalBodyDl += chunk.bodyStats.dl
          candidates.push({
            chunk,
            ftsBm25: Number.isFinite(hit.ftsBm25) ? Math.max(0, -hit.ftsBm25) : 0,
            matchQi,
            matchPTf,
            matchSTf,
            matchBTf,
          })
        }

        if (candidates.length > 0) {
          const avgPathDl = Math.max(1, totalPathDl / candidates.length)
          const avgSectionDl = Math.max(1, totalSectionDl / candidates.length)
          const avgBodyDl = Math.max(1, totalBodyDl / candidates.length)
          const qIdfWeights = new Float64Array(qLen)
          for (let qi = 0; qi < qLen; qi += 1) {
            const docFreq = Math.min(activeTotal, qDfs[qi] ?? 1)
            const idf = Math.log(1 + Math.max(0.05, (activeTotal - docFreq + 0.5) / (docFreq + 0.5)))
            qIdfWeights[qi] = (qWeightFactors[qi] ?? 0) * idf
          }
          const exactCompoundTokens = queryPlan.exactCompounds.map(cid => ({
            cid,
            tToken: hexEncodeTerm('t', cid),
          }))
          const scored: Array<{ readonly chunkId: string; readonly score: number }> = []
          const exactScored: Array<{ readonly chunkId: string; readonly score: number }> = []

          for (const candidate of candidates) {
            const chunk = candidate.chunk
            const pathLenNorm = 1 - BM25F_B_PATH + BM25F_B_PATH * (Math.max(1, chunk.pathStats.dl) / avgPathDl)
            const secLenNorm = 1 - BM25F_B_SECTION + BM25F_B_SECTION * (Math.max(1, chunk.sectionStats.dl) / avgSectionDl)
            const bodyLenNorm = 1 - BM25F_B_BODY + BM25F_B_BODY * (Math.max(1, chunk.bodyStats.dl) / avgBodyDl)
            let score = 0
            const matchCount = candidate.matchQi.length
            for (let m = 0; m < matchCount; m += 1) {
              const qi = candidate.matchQi[m]
              const pathTf = candidate.matchPTf[m]
              const sectionTf = candidate.matchSTf[m]
              const bodyTf = candidate.matchBTf[m]
              if (qi === undefined || pathTf === undefined || sectionTf === undefined || bodyTf === undefined) continue
              const normPath = pathTf > 0 ? BM25F_WEIGHT_PATH * (pathTf / pathLenNorm) : 0
              const normSection = sectionTf > 0 ? BM25F_WEIGHT_SECTION * (sectionTf / secLenNorm) : 0
              const normBody = bodyTf > 0 ? BM25F_WEIGHT_BODY * (bodyTf / bodyLenNorm) : 0
              const pseudoTf = normPath + normSection + normBody
              if (pseudoTf <= 0) continue
              score += (qIdfWeights[qi] ?? 0) * ((pseudoTf * (BM25F_K1 + 1)) / (pseudoTf + BM25F_K1))
            }

            if (candidate.ftsBm25 > 0) {
              score += 0.25 * Math.min(20, candidate.ftsBm25)
            }

            let exactScore = 0
            if (queryPlan.queryConcepts.length > 1) {
              let matchedConcepts = 0
              for (const conceptVariants of queryPlan.queryConcepts) {
                const hitConcept = conceptVariants.some(variant =>
                  chunk.pathStemLower.includes(variant)
                  || chunk.sectionLower.includes(variant)
                  || chunk.bodyLower.includes(variant),
                )
                if (hitConcept) matchedConcepts += 1
              }
              const coverage = matchedConcepts / queryPlan.queryConcepts.length
              score *= 0.4 + 0.6 * coverage
              if (matchedConcepts === queryPlan.queryConcepts.length) {
                exactScore += 2.2
              }
            }
            if (queryPlan.normalizedQuery.length >= 2) {
              if (chunk.pathStemLower.includes(queryPlan.normalizedQuery)) {
                score += 4.5
                exactScore += 4.5
              } else if (chunk.sectionLower.includes(queryPlan.normalizedQuery)) {
                score += 3.0
                exactScore += 3.0
              } else if (chunk.bodyLower.includes(queryPlan.normalizedQuery)) {
                score += 1.8
                exactScore += 1.8
              }
            }

            if (exactCompoundTokens.length > 0) {
              let matchedCompounds = 0
              let compoundFieldScore = 0
              for (const { cid, tToken } of exactCompoundTokens) {
                if (chunk.pathStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.pathStemLower, cid)) {
                  matchedCompounds += 1
                  compoundFieldScore += 4.5
                } else if (chunk.sectionStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.sectionLower, cid)) {
                  matchedCompounds += 1
                  compoundFieldScore += 3.2
                } else if (chunk.bodyStats.tf.has(tToken) || hasBoundaryTokenMatch(chunk.bodyLower, cid)) {
                  matchedCompounds += 1
                  compoundFieldScore += 2.2
                }
              }
              if (matchedCompounds > 0) {
                const totalCompounds = exactCompoundTokens.length
                const allBonus = matchedCompounds === totalCompounds ? 2.5 : 0
                const ratio = matchedCompounds / totalCompounds
                const boost = (compoundFieldScore / totalCompounds) * ratio + allBonus
                score += boost
                exactScore += boost
              } else {
                score *= 0.25
              }
            }

            if (queryPlan.orderedTerms.length >= 2) {
              if (hasOrderedProximity(chunk.sectionLower, queryPlan.orderedTerms)) {
                score += 1.6
              } else if (hasOrderedProximity(chunk.bodyLower, queryPlan.orderedTerms)) {
                score += 1.1
              }
            }

            if (chunk.isToc) {
              if (queryPlan.isTocIntent) {
                score *= 1.8
                exactScore *= 1.5
              } else {
                score *= 0.15
                exactScore = 0
              }
            }

            if (score > 0) scored.push({ chunkId: chunk.row.chunkId, score })
            if (exactScore > 0) exactScored.push({ chunkId: chunk.row.chunkId, score: exactScore })
          }

          scored.sort((a, bSort) => bSort.score - a.score || a.chunkId.localeCompare(bSort.chunkId))
          lexicalRanked.push(...selectOversampledLane(scored, oversample, limit, activeDocIds.size, diversityMetaByChunkId))
          exactScored.sort((a, bSort) => bSort.score - a.score || a.chunkId.localeCompare(bSort.chunkId))
          exactRanked.push(...selectOversampledLane(exactScored, oversample, limit, activeDocIds.size, diversityMetaByChunkId))
        }
      }

      throwIfCancelledView(cancelView)
      const denseRanked: Array<{ readonly chunkId: string; readonly score: number }> = []
      if (embedding !== undefined) {
        const queryArray = Float32Array.from(embedding.vector)
        const dimensions = queryArray.length
        if (dimensions > 0 && dimensions <= 4096 && normalizeVector(queryArray)) {
          const embCacheKey = `${embedding.modelKey}\0${dimensions}`
          let totalVectors = snapshotMeta.embeddingCounts.get(embCacheKey)
          if (totalVectors === undefined) {
            const countRow = prepareCached(db, SQL_COUNT_EMBEDDINGS).get(embedding.modelKey, dimensions)
            totalVectors = typeof countRow?.count === 'number' ? countRow.count : 0
            snapshotMeta.embeddingCounts.set(embCacheKey, totalVectors)
          }
          throwIfCancelledView(cancelView)
          if (totalVectors > 0) {
            const heapCapacity = Math.max(oversample * 2, 80)
            const denseHeap = new TopKMinHeap(heapCapacity)
            if (totalVectors * dimensions * Float32Array.BYTES_PER_ELEMENT <= MAX_VECTOR_CACHE_BYTES) {
              const entry = loadOrReadDenseVectorMatrix(
                db,
                dbPath,
                embedding.modelKey,
                dimensions,
                totalVectors,
                currentDataVersion,
                currentMutationSeq,
                cancelBuffer,
              )
              let scanned = 0
              if (allDocsActive) {
                for (const block of entry.docs.values()) {
                  scanned = scoreDenseVectorBlock(
                    block,
                    dimensions,
                    queryArray,
                    denseHeap,
                    scanned,
                    cancelView,
                  )
                }
              } else if (activeDocIds.size <= entry.docs.size) {
                for (const docId of activeDocIds) {
                  const block = entry.docs.get(docId)
                  if (block === undefined) continue
                  scanned = scoreDenseVectorBlock(
                    block,
                    dimensions,
                    queryArray,
                    denseHeap,
                    scanned,
                    cancelView,
                  )
                }
              } else {
                for (const [docId, block] of entry.docs.entries()) {
                  if (!activeDocIds.has(docId)) continue
                  scanned = scoreDenseVectorBlock(
                    block,
                    dimensions,
                    queryArray,
                    denseHeap,
                    scanned,
                    cancelView,
                  )
                }
              }
            } else {
              const expectedBlobBytes = dimensions * Float32Array.BYTES_PER_ELEMENT
              const scratchBytes = new Uint8Array(expectedBlobBytes)
              const scratchFloats = new Float32Array(scratchBytes.buffer)
              const vecRows = allDocsActive
                ? prepareCached(db, SQL_SCAN_ALL_EMBEDDINGS).iterate(embedding.modelKey, dimensions)
                : prepareCached(db, SQL_SCAN_ACTIVE_EMBEDDINGS).iterate(embedding.modelKey, dimensions, docIdJson)
              let scanned = 0
              for (const row of vecRows) {
                if (scanned > 0 && (scanned & (VECTOR_CANCEL_CHECK_INTERVAL - 1)) === 0) {
                  throwIfCancelledView(cancelView)
                }
                scanned += 1
                if (typeof row.chunk_id !== 'string' || !(row.vector instanceof Uint8Array)) continue
                if (row.vector.byteLength !== expectedBlobBytes) continue
                let sim: number
                if (IS_LITTLE_ENDIAN && (row.vector.byteOffset & 3) === 0) {
                  const aligned = new Float32Array(row.vector.buffer, row.vector.byteOffset, dimensions)
                  sim = dotProduct4Way(aligned, 0, queryArray, dimensions)
                } else {
                  decodeBlobIntoFloat32(row.vector, scratchFloats, 0, dimensions, scratchBytes, scratchFloats)
                  sim = dotProduct4Way(scratchFloats, 0, queryArray, dimensions)
                }
                if (sim > 0 && Number.isFinite(sim)) {
                  denseHeap.push(row.chunk_id, sim)
                }
              }
            }
            const preDense = denseHeap.toSortedDescending()
            if (preDense.length > 0) {
              const tocIds = new Set<string>()
              const missingTocIds: string[] = []
              for (const item of preDense) {
                const cached = queryChunksById.get(item.chunkId) ?? chunkCache.byId.get(item.chunkId)
                if (cached !== undefined) {
                  if (!diversityMetaByChunkId.has(item.chunkId)) {
                    diversityMetaByChunkId.set(item.chunkId, cached.diversityMeta)
                  }
                  if (cached.isToc) tocIds.add(item.chunkId)
                } else {
                  missingTocIds.push(item.chunkId)
                }
              }
              if (missingTocIds.length > 0) {
                const tocRows = prepareCached(db, SQL_SELECT_CHUNK_TOC_FIELDS).all(JSON.stringify(missingTocIds))
                for (const row of tocRows) {
                  if (typeof row.chunk_id === 'string' && typeof row.doc_id === 'string' && typeof row.body === 'string') {
                    if (!diversityMetaByChunkId.has(row.chunk_id)) {
                      diversityMetaByChunkId.set(row.chunk_id, { docId: row.doc_id, body: row.body })
                    }
                    const sec = typeof row.section === 'string' ? row.section : null
                    if (isStructuralTocChunk(sec, row.body)) {
                      tocIds.add(row.chunk_id)
                    }
                  }
                }
              }
              if (tocIds.size > 0) {
                const tocFactor = queryPlan.isTocIntent ? 1.5 : 0.25
                for (let i = 0; i < preDense.length; i += 1) {
                  const item = preDense[i]
                  if (item !== undefined && tocIds.has(item.chunkId)) {
                    preDense[i] = { chunkId: item.chunkId, score: item.score * tocFactor }
                  }
                }
                preDense.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
              }
            }
            denseRanked.push(...selectOversampledLane(preDense, oversample, limit, activeDocIds.size, diversityMetaByChunkId))
          }
        }
      }

      const fuseRanked = () => {
        if (denseRanked.length === 0) {
          return includeCandidates === true
            ? reciprocalRankFusion([lexicalRanked.map(item => item.chunkId)], [1.0])
            : lexicalRanked
        }
        const denseIds = denseRanked.map(item => item.chunkId)
        const lexicalIds = lexicalRanked.map(item => item.chunkId)
        const exactIds = exactRanked.map(item => item.chunkId)
        const denseTop = denseRanked[0]?.score ?? 0
        const denseTail = denseRanked[Math.min(denseRanked.length - 1, 9)]?.score ?? denseTop
        const lowDenseContrast = denseRanked.length >= 5 && (denseTop - denseTail) < 0.05
        if (queryPlan.isExactIntent && exactIds.length > 0) {
          return reciprocalRankFusion([denseIds, lexicalIds, exactIds], [0.25, 0.40, 0.35])
        }
        if (queryPlan.isExactIntent) {
          return reciprocalRankFusion([denseIds, lexicalIds], [0.35, 0.65])
        }
        if (exactIds.length > 0) {
          const weights = lowDenseContrast ? [0.28, 0.40, 0.32] : [0.50, 0.28, 0.22]
          return reciprocalRankFusion([denseIds, lexicalIds, exactIds], weights)
        }
        return reciprocalRankFusion([denseIds, lexicalIds], [0.68, 0.32])
      }

      const fusedCandidates = fuseRanked()
      const resolveCachedMmrTokens = (chunkId: string): ReadonlySet<string> | undefined => {
        const cached = queryChunksById.get(chunkId) ?? chunkCache.byId.get(chunkId)
        if (cached === undefined) return undefined
        if (cached.mmrTokens === undefined) {
          cached.mmrTokens = tokenizeForMmrJaccard(cached.bodyLower, true)
        }
        return cached.mmrTokens
      }
      const ranked = selectDiverseRagliteHits(
        fusedCandidates,
        limit,
        activeDocIds.size,
        diversityMetaByChunkId,
        resolveCachedMmrTokens,
      )

      const retrievalMode: RagliteWorkerSearchResult['retrievalMode'] = denseRanked.length > 0
        ? (lexicalRanked.length > 0 ? 'hybrid' : 'vector')
        : 'lexical'

      if (ranked.length === 0) return { hits: [], retrievalMode }

      const locatedById = new Map<string, LocatedRow>()
      const missingChunkIds: string[] = []
      for (const item of ranked) {
        const cached = queryChunksById.get(item.chunkId) ?? chunkCache.byId.get(item.chunkId)
        if (cached !== undefined) {
          locatedById.set(item.chunkId, cached.row)
        } else {
          missingChunkIds.push(item.chunkId)
        }
      }
      if (missingChunkIds.length > 0) {
        const detailRows = prepareCached(db, SQL_SELECT_CACHE_CHUNKS_BY_IDS).all(JSON.stringify(missingChunkIds))
        for (const raw of detailRows) {
          const cached = buildCachedRagliteChunk(raw)
          if (cached !== undefined) {
            queryChunksByRid.set(cached.rid, cached)
            queryChunksById.set(cached.row.chunkId, cached)
            storeChunkInCache(chunkCache, cached)
            locatedById.set(cached.row.chunkId, cached.row)
          } else {
            const parsed = parseLocatedRow(raw)
            if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
          }
        }
      }

      const hits: KnowledgeSearchHit[] = []
      const candidates: RagliteRerankCandidate[] = []
      const anchorRows: LocatedRow[] = []
      for (const { chunkId, score } of ranked) {
        const row = locatedById.get(chunkId)
        if (row === undefined) continue
        const bodyLower = (queryChunksById.get(chunkId) ?? chunkCache.byId.get(chunkId))?.bodyLower
        hits.push(toSearchHit(row, score, queryPlan.highlightTerms, bodyLower))
        if (anchorRows.length < 2) anchorRows.push(row)
        if (includeCandidates === true) {
          candidates.push({
            chunkId,
            rrfScore: score,
            rerankText: buildRerankPassage(row),
          })
        }
      }

      const supportingHits = collectSupportingNeighbors(
        db,
        anchorRows,
        new Set(ranked.map(item => item.chunkId)),
        query,
        queryPlan.highlightTerms,
        queryPlan.isTocIntent,
        chunkCache,
      )

      return {
        hits,
        retrievalMode,
        ...(supportingHits.length === 0 ? {} : { supportingHits }),
        ...(includeCandidates === true ? { candidates } : {}),
      }
    } finally {
      rollbackQuietly(db)
    }
  })
}

/**
 * Re-assemble physically adjacent `supportingHits` for newly top-ranked chunks after Host-side reranking.
 * @param request - Target SQLite path, query text, reranked Top-2 anchor chunk IDs, and excluded primary chunk IDs.
 * @returns Up to two physically adjacent supporting hits from the same active document revisions.
 */
export function executeRagliteNeighbors(request: RagliteNeighborsWorkerRequest): readonly KnowledgeSearchHit[] {
  const { dbPath, query, anchorChunkIds, excludeChunkIds, cancelBuffer } = request
  throwIfWorkerAborted(cancelBuffer)
  if (anchorChunkIds.length === 0) return []
  return withRagliteDb(dbPath, (db) => {
    db.exec('BEGIN')
    try {
      const topIds = anchorChunkIds.slice(0, 2)
      const detailRows = prepareCached(db, SQL_SELECT_CHUNKS_BY_IDS).all(JSON.stringify(topIds))

      const locatedById = new Map<string, LocatedRow>()
      for (const raw of detailRows) {
        const parsed = parseLocatedRow(raw)
        if (parsed !== undefined) locatedById.set(parsed.chunkId, parsed)
      }
      const orderedAnchors = topIds.flatMap((id) => {
        const row = locatedById.get(id)
        return row === undefined ? [] : [row]
      })
      const queryPlan = buildRagliteQueryPlan(query)
      return collectSupportingNeighbors(
        db,
        orderedAnchors,
        new Set([...topIds, ...excludeChunkIds]),
        query,
        queryPlan.highlightTerms,
      )
    } finally {
      rollbackQuietly(db)
    }
  })
}

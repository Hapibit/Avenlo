/** Structure-aware JSON sampling, line-aligned content slicing, and block measurement cache. */

import { createHash } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { codePointLength, PRUNE_MARKER, utf16IndexForCodePointOffset } from './config.ts'
import { isOmissionNotice } from './notices.ts'
import { compactSpillLocator, extractSpillLocators } from './spill.ts'
import { isPlainRecord } from './tool-parsers.ts'
import type { ResolvedConfig } from './types.ts'

/** Cached Unicode code-point measurement and omission status for a `ContentBlock[]`. */
export interface CachedBlockStats {
  /** Total Unicode code points across all text blocks. */
  readonly chars: number
  /** Whether the array is non-empty and contains only `text` blocks. */
  readonly hasOnlyText: boolean
  /** Concatenated string content across all `text` blocks. */
  readonly concatenated: string
  /** Whether the concatenated content is already an omission placeholder. */
  readonly isOmission: boolean
  /** Lazily computed SHA-256 hex digest of `concatenated`. */
  sha256Hex?: string
}

const PRIORITY_JSON_KEYS: ReadonlySet<string> = new Set([
  'ok',
  'success',
  'status',
  'error',
  'message',
  'code',
  'path',
  'filePath',
  'id',
  'name',
  'total',
  'count',
  'length',
  'summary',
])

interface JsonSampleSpec {
  readonly maxKeys: number
  readonly maxStrLen: number
  readonly headItems: number
  readonly tailItems: number
  readonly maxDepth: number
}

const JSON_SAMPLE_TIERS: readonly JsonSampleSpec[] = [
  { maxKeys: 12, maxStrLen: 240, headItems: 4, tailItems: 2, maxDepth: 3 },
  { maxKeys: 8, maxStrLen: 120, headItems: 3, tailItems: 1, maxDepth: 2 },
  { maxKeys: 6, maxStrLen: 64, headItems: 2, tailItems: 1, maxDepth: 2 },
  { maxKeys: 4, maxStrLen: 32, headItems: 1, tailItems: 1, maxDepth: 1 },
  { maxKeys: 3, maxStrLen: 24, headItems: 1, tailItems: 0, maxDepth: 1 },
  { maxKeys: 2, maxStrLen: 16, headItems: 0, tailItems: 0, maxDepth: 1 },
]

/** Caches per-content-array text statistics and SHA-256 digests without retaining disposed payloads. */
export class BlockStatsTracker {
  private readonly cache = new WeakMap<readonly ContentBlock[], CachedBlockStats>()

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content blocks to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    return this.getStats(blocks).chars
  }

  /**
   * Compute or return cached text metrics and omission flags for `blocks`.
   * @param blocks - tool-result content blocks.
   * @returns cached block statistics.
   */
  getStats(blocks: readonly ContentBlock[]): CachedBlockStats {
    const cached = this.cache.get(blocks)
    if (cached !== undefined) return cached

    let chars = 0
    let hasOnlyText = blocks.length > 0
    let concatenated = ''
    for (const block of blocks) {
      if (block.type === 'text') {
        chars += codePointLength(block.text)
        concatenated += block.text
      } else {
        hasOnlyText = false
      }
    }
    const stats: CachedBlockStats = {
      chars,
      hasOnlyText,
      concatenated,
      isOmission: hasOnlyText && isOmissionNotice(concatenated),
    }
    this.cache.set(blocks, stats)
    return stats
  }

  /**
   * Compute or return the cached SHA-256 hex digest of `blocks`'s concatenated text.
   * @param blocks - tool-result content blocks.
   * @param stats - optional precomputed block stats.
   * @returns lowercase SHA-256 hex digest.
   */
  getSha256(blocks: readonly ContentBlock[], stats?: CachedBlockStats): string {
    const resolvedStats = stats ?? this.getStats(blocks)
    if (resolvedStats.sha256Hex !== undefined) return resolvedStats.sha256Hex
    const digest = createHash('sha256').update(resolvedStats.concatenated, 'utf8').digest('hex')
    resolvedStats.sha256Hex = digest
    return digest
  }
}

function truncateJsonString(value: string, maxLen: number): string {
  if (codePointLength(value) <= maxLen) return value
  if (maxLen <= 3) {
    return value.slice(0, utf16IndexForCodePointOffset(value, Math.max(0, maxLen)))
  }
  const cut = utf16IndexForCodePointOffset(value, maxLen - 3)
  return `${value.slice(0, cut)}...`
}

function summarizeJsonNode(
  value: unknown,
  spec: JsonSampleSpec,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return truncateJsonString(value, spec.maxStrLen)
  if (typeof value !== 'object') return null

  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (depth >= spec.maxDepth) return `[Array(${String(value.length)})]`
      const total = value.length
      if (total === 0) return []
      const headCount = Math.min(total, spec.headItems)
      const tailCount = Math.min(Math.max(0, total - headCount), spec.tailItems)
      if (headCount + tailCount >= total) {
        return value.map(item => summarizeJsonNode(item, spec, depth + 1, seen))
      }
      const sampled: unknown[] = []
      for (let i = 0; i < headCount; i += 1) {
        sampled.push(summarizeJsonNode(value[i], spec, depth + 1, seen))
      }
      sampled.push(`[... ${String(total - headCount - tailCount)} items omitted ...]`)
      for (let i = total - tailCount; i < total; i += 1) {
        sampled.push(summarizeJsonNode(value[i], spec, depth + 1, seen))
      }
      return sampled
    }

    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (depth >= spec.maxDepth) return `[Object(${String(keys.length)})]`
    const ordered: string[] = []
    for (const key of keys) {
      if (PRIORITY_JSON_KEYS.has(key)) ordered.push(key)
    }
    for (const key of keys) {
      if (!PRIORITY_JSON_KEYS.has(key)) ordered.push(key)
    }
    const maxKeys = depth === 0 ? spec.maxKeys : Math.min(spec.maxKeys, 4)
    const out: Record<string, unknown> = {}
    let kept = 0
    for (const key of ordered) {
      if (kept >= maxKeys) break
      if (key === '_omittedKeys' || key === '_spill' || key === '_pruned') continue
      const field = record[key]
      if (field === undefined) continue
      out[key] = summarizeJsonNode(field, spec, depth + 1, seen)
      kept += 1
    }
    const omitted = ordered.length - kept
    if (omitted > 0) {
      out['_omittedKeys'] = omitted
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function buildMinimalJsonFallback(
  isArray: boolean,
  locatorText: string | undefined,
): unknown {
  if (locatorText === undefined) {
    return isArray ? ['[... pruned ...]'] : { _pruned: true }
  }
  return isArray
    ? [`[... pruned ... | ${locatorText}]`]
    : { _pruned: true, _spill: locatorText }
}

/**
 * Sample an oversized JSON object/array down to a valid serialized JSON string within budget,
 * preserving priority keys and required spill locators.
 * @param parsed - parsed root JSON object or array.
 * @param maxJsonChars - hard upper bound on serialized code points.
 * @param configuredJsonChars - preferred target code-point budget before relaxing to `maxJsonChars`.
 * @param locators - spill locator strings that must remain verbatim in the output.
 * @returns valid JSON text within budget, or `undefined` if no tier fits.
 */
export function buildPrunedJsonText(
  parsed: Record<string, unknown> | unknown[],
  maxJsonChars: number,
  configuredJsonChars: number,
  locators: readonly string[],
): string | undefined {
  const serializeValid = (
    value: unknown,
    budgetLimit: number,
    requiredLocators: readonly string[],
  ): string | undefined => {
    if (value === undefined) return undefined
    const serialized = JSON.stringify(value)
    if (codePointLength(serialized) > budgetLimit) return undefined
    if (serialized.includes('\uFFFD')) return undefined
    for (const locator of requiredLocators) {
      if (!serialized.includes(locator)) return undefined
    }
    try {
      JSON.parse(serialized)
      return serialized
    } catch {
      return undefined
    }
  }

  const buildCandidate = (spec: JsonSampleSpec, locatorText: string | undefined): unknown => {
    const base = summarizeJsonNode(parsed, spec, 0, new WeakSet<object>())
    if (locatorText === undefined) return base
    if (Array.isArray(base)) {
      const items: unknown[] = base
      const markerIdx = items.findIndex(
        item => typeof item === 'string' && item.startsWith('[... ') && item.endsWith(' items omitted ...]'),
      )
      if (markerIdx !== -1) {
        const next: unknown[] = [...items]
        next[markerIdx] = `${String(items[markerIdx]).slice(0, -1)} | ${locatorText}]`
        return next
      }
      if (items.length === 0) return [locatorText]
      const headItem: unknown = items[0]
      return [headItem, locatorText]
    }
    if (isPlainRecord(base)) {
      return { ...base, _spill: locatorText }
    }
    return { _spill: locatorText, _pruned: true }
  }

  const rawJoinedLocator = locators.length > 0 ? locators.join(' | ') : undefined
  const compactedLocators = locators.length > 0 ? locators.map(compactSpillLocator) : []
  const compactJoinedLocator = compactedLocators.length > 0
    ? compactedLocators.join(' | ')
    : undefined
  const budgetsToTry = configuredJsonChars < maxJsonChars
    ? [configuredJsonChars, maxJsonChars]
    : [maxJsonChars]

  const locatorCandidates: Array<{
    readonly text: string | undefined
    readonly required: readonly string[]
  }> = []
  if (rawJoinedLocator === undefined) {
    locatorCandidates.push({ text: undefined, required: [] })
  } else if (compactJoinedLocator !== rawJoinedLocator) {
    locatorCandidates.push(
      { text: rawJoinedLocator, required: locators },
      { text: compactJoinedLocator, required: compactedLocators },
    )
  } else {
    locatorCandidates.push({ text: rawJoinedLocator, required: locators })
  }

  const isRootArray = Array.isArray(parsed)
  for (const limit of budgetsToTry) {
    for (const { text: locatorText, required } of locatorCandidates) {
      for (const spec of JSON_SAMPLE_TIERS) {
        const candidate = buildCandidate(spec, locatorText)
        const hit = serializeValid(candidate, limit, required)
        if (hit !== undefined) return hit
      }
      const minimal = buildMinimalJsonFallback(isRootArray, locatorText)
      const hit = serializeValid(minimal, limit, required)
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function snapHeadEndToLineBoundary(text: string, headEndCodePoints: number, utf16Cut: number): number {
  if (!text.includes('\n')) return utf16Cut
  const searchFrom = Math.max(0, utf16Cut - 1)
  const newlineIdx = text.lastIndexOf('\n', searchFrom)
  if (newlineIdx <= 0) return utf16Cut
  const keptChars = codePointLength(text.slice(0, newlineIdx))
  if (keptChars < Math.max(1, Math.floor(headEndCodePoints * 0.4))) return utf16Cut
  return newlineIdx
}

function snapTailStartToLineBoundary(
  text: string,
  rawTailCodePoints: number,
  utf16Cut: number,
): { readonly index: number; readonly prependNewline: boolean } {
  if (!text.includes('\n')) return { index: utf16Cut, prependNewline: false }
  if (utf16Cut === 0 || text.charCodeAt(utf16Cut - 1) === 10) {
    return { index: utf16Cut, prependNewline: false }
  }
  const nextNewline = text.indexOf('\n', utf16Cut)
  if (nextNewline === -1 || nextNewline + 1 >= text.length) {
    return { index: utf16Cut, prependNewline: false }
  }
  const snappedChars = codePointLength(text.slice(nextNewline + 1))
  if (snappedChars < Math.max(1, Math.floor(rawTailCodePoints * 0.4))) {
    return { index: utf16Cut, prependNewline: false }
  }
  return { index: nextNewline + 1, prependNewline: true }
}

/**
 * Slice rich-block content along Unicode code-point and line boundaries while preserving
 * non-text blocks in place and inserting {@link PRUNE_MARKER} plus optional extra text.
 * @param blocks - original tool-result content blocks.
 * @param totalChars - total code points across text blocks in `blocks`.
 * @param headChars - leading code points to retain.
 * @param tailChars - trailing code points to retain.
 * @param extraAfterMarker - optional locator text appended immediately after {@link PRUNE_MARKER}.
 * @returns sliced blocks, concatenated output text, and whether the marker was inserted.
 */
export function sliceContentWithBudget(
  blocks: readonly ContentBlock[],
  totalChars: number,
  headChars: number,
  tailChars: number,
  extraAfterMarker: string,
): { readonly pruned: ContentBlock[]; readonly combinedText: string; readonly markerInserted: boolean } {
  const removedStart = headChars
  const removedEnd = totalChars - tailChars
  const pruned: ContentBlock[] = []
  let combinedText = ''
  let consumed = 0
  let markerInserted = false

  for (const block of blocks) {
    if (block.type !== 'text') {
      pruned.push(block)
      continue
    }

    const blockLen = codePointLength(block.text)
    const blockStart = consumed
    const blockEnd = blockStart + blockLen
    const headEnd = Math.min(blockLen, Math.max(0, removedStart - blockStart))
    const tailStart = Math.min(blockLen, Math.max(0, removedEnd - blockStart))
    const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
    const marker = intersectsRemoved && !markerInserted ? `${PRUNE_MARKER}${extraAfterMarker}` : ''
    if (marker.length > 0) markerInserted = true

    let headText = ''
    if (headEnd === blockLen) {
      headText = block.text
    } else if (headEnd > 0) {
      const rawCut = utf16IndexForCodePointOffset(block.text, headEnd)
      const alignedCut = snapHeadEndToLineBoundary(block.text, headEnd, rawCut)
      headText = block.text.slice(0, alignedCut)
    }

    let tailText = ''
    if (tailStart === 0) {
      tailText = block.text
    } else if (tailStart < blockLen) {
      const rawTailStart = utf16IndexForCodePointOffset(block.text, tailStart)
      const alignedTail = snapTailStartToLineBoundary(block.text, blockLen - tailStart, rawTailStart)
      const body = block.text.slice(alignedTail.index)
      tailText = alignedTail.prependNewline && marker.length === 0 && !headText.endsWith('\n')
        ? `\n${body}`
        : body
    }

    const text = headText + marker + tailText
    if (text.length > 0) {
      pruned.push({ ...block, text })
      combinedText += text
    }
    consumed = blockEnd
  }

  return { pruned, combinedText, markerInserted }
}

function allocateLocatorSliceBudget(
  budget: ResolvedConfig,
  configuredContentBudget: number,
  joined: string,
  joinedChars: number,
): { readonly headChars: number; readonly tailChars: number; readonly extraAfterMarker: string } {
  if (joinedChars > configuredContentBudget) {
    return { headChars: 0, tailChars: 0, extraAfterMarker: joined }
  }
  for (const [pad, newlineSuffix] of [[2, '\n\n'], [1, '\n']] as const) {
    if (budget.tailChars > 0 && joinedChars + pad < configuredContentBudget) {
      const deduct = joinedChars + pad
      const headDeducted = Math.min(budget.headChars, deduct)
      const headChars = budget.headChars - headDeducted
      const tailChars = budget.tailChars - Math.min(budget.tailChars, deduct - headDeducted)
      return {
        headChars,
        tailChars,
        extraAfterMarker: tailChars > 0 ? `${joined}${newlineSuffix}` : joined,
      }
    }
  }
  return {
    headChars: Math.max(0, Math.min(budget.headChars, configuredContentBudget - joinedChars)),
    tailChars: 0,
    extraAfterMarker: joined,
  }
}

/**
 * Replace an over-budget payload with structural JSON sampling or line-aligned head/tail slicing,
 * preserving rich non-text blocks and any existing or newly created spill locators.
 * @param blocks - original tool-result content blocks.
 * @param statsTracker - block stats cache for measuring and caching concatenated text.
 * @param budget - resolved pruning budget.
 * @param injectedSpillLocator - optional spill locator created by offloading `blocks`.
 * @returns pruned content blocks, or `null` when `blocks` fits within `budget.thresholdChars`.
 */
export function pruneContentWithBudget(
  blocks: readonly ContentBlock[],
  statsTracker: BlockStatsTracker,
  budget: ResolvedConfig,
  injectedSpillLocator?: string,
): ContentBlock[] | null {
  const stats = statsTracker.getStats(blocks)
  const totalChars = stats.chars
  if (totalChars <= budget.thresholdChars) return null

  const locators = extractSpillLocators(blocks)
  if (injectedSpillLocator !== undefined && !locators.includes(injectedSpillLocator)) {
    locators.push(injectedSpillLocator)
  }

  const trimmed = stats.concatenated.trim()
  if (trimmed.length >= 2 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = undefined
    }
    if (isPlainRecord(parsed) || Array.isArray(parsed)) {
      const maxJsonChars = Math.min(budget.thresholdChars, totalChars - 1)
      const configuredJsonChars = Math.min(
        maxJsonChars,
        Math.max(
          codePointLength(PRUNE_MARKER) + 2,
          budget.headChars + codePointLength(PRUNE_MARKER) + budget.tailChars,
        ),
      )
      const jsonText = buildPrunedJsonText(parsed, maxJsonChars, configuredJsonChars, locators)
      if (jsonText !== undefined) {
        const prunedBlocks: ContentBlock[] = []
        let emittedJson = false
        for (const block of blocks) {
          if (block.type === 'text') {
            if (!emittedJson) {
              prunedBlocks.push({ ...block, text: jsonText })
              emittedJson = true
            }
          } else {
            prunedBlocks.push(block)
          }
        }
        if (!emittedJson) {
          prunedBlocks.push({ type: 'text', text: jsonText })
        }
        return prunedBlocks
      }
    }
  }

  const initial = sliceContentWithBudget(blocks, totalChars, budget.headChars, budget.tailChars, '')
  if (!initial.markerInserted) {
    throw /* plain-error: internal invariant violation matching sibling pruner checks. */ new Error(
      'tool-result prune: failed to locate the removed text span',
    )
  }

  const missingLocators = locators.filter(loc => !initial.combinedText.includes(loc))
  let finalPruned = initial.pruned
  if (missingLocators.length > 0) {
    const markerChars = codePointLength(PRUNE_MARKER)
    const maxContentBudget = Math.min(
      budget.thresholdChars - markerChars,
      totalChars - 1 - markerChars,
    )
    const configuredContentBudget = Math.min(budget.headChars + budget.tailChars, maxContentBudget)
    if (maxContentBudget > 0) {
      let joined = missingLocators.join('\n')
      let joinedChars = codePointLength(joined)
      const needsCompact = (budget.tailChars > 0 ? joinedChars + 2 : joinedChars) > configuredContentBudget
      if (needsCompact) {
        joined = missingLocators.map(compactSpillLocator).join('\n')
        joinedChars = codePointLength(joined)
      }

      const effectiveBudget = joinedChars <= configuredContentBudget ? configuredContentBudget : maxContentBudget
      if (joinedChars > effectiveBudget) {
        joined = joined.slice(0, utf16IndexForCodePointOffset(joined, Math.max(0, effectiveBudget)))
        joinedChars = codePointLength(joined)
      }

      if (joinedChars > 0) {
        const allocation = allocateLocatorSliceBudget(budget, configuredContentBudget, joined, joinedChars)
        const adjusted = sliceContentWithBudget(
          blocks,
          totalChars,
          allocation.headChars,
          allocation.tailChars,
          allocation.extraAfterMarker,
        )
        if (adjusted.markerInserted) {
          finalPruned = adjusted.pruned
        }
      }
    }
  }

  const charsAfter = statsTracker.measureContent(finalPruned)
  /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
  if (charsAfter > budget.thresholdChars || charsAfter >= totalChars) {
    throw /* plain-error: internal invariant violation matching sibling pruner checks. */ new Error(
      'tool-result prune: replacement must be smaller and within threshold',
    )
  }
  return finalPruned
}

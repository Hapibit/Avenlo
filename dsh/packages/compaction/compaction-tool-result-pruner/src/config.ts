/** Configuration resolution for deterministic tool-result pruning. */

import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ResolvedStaleReadPruneOptions,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
} from './types.ts'

/** Fixed marker substituted for every removed middle span. */
export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

/** Low-friction defaults for coding-agent tool output. */
export const DEFAULTS: ResolvedConfig = deepFreeze({
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
})

/** Default budgets for age-aware progressive masking of older tool outputs. */
export const AGED_PRUNE_DEFAULTS: ResolvedAgedPruneOptions = deepFreeze({
  protectRecentUserTurns: 2,
  agedThresholdChars: 2048,
  agedHeadChars: 768,
  agedTailChars: 512,
})

/** Default thresholds for lossless deduplication of identical repeated tool results. */
export const DUPLICATE_PRUNE_DEFAULTS: ResolvedDuplicatePruneOptions = deepFreeze({
  minDuplicateChars: 512,
})

/** Default thresholds for folding superseded or post-mutation stale file reads. */
export const STALE_READ_PRUNE_DEFAULTS: ResolvedStaleReadPruneOptions = deepFreeze({
  minStaleReadChars: 512,
  protectRecentUserTurns: 1,
})

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'thresholdChars',
  'headChars',
  'tailChars',
])

const AGED_OPTION_KEYS: ReadonlySet<string> = new Set([
  'protectRecentUserTurns',
  'agedThresholdChars',
  'agedHeadChars',
  'agedTailChars',
])

const DUPLICATE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'minDuplicateChars',
])

const STALE_READ_OPTION_KEYS: ReadonlySet<string> = new Set([
  'minStaleReadChars',
  'protectRecentUserTurns',
])

/**
 * Count Unicode code points without splitting surrogate pairs or allocating
 * intermediate arrays. Semantics match `Array.from(text).length` for BMP,
 * astral surrogate pairs, and lone surrogates.
 * @param text - text to measure.
 * @returns the Unicode code-point count.
 */
export function codePointLength(text: string): number {
  let count = 0
  const len = text.length
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        i += 1
      }
    }
    count += 1
  }
  return count
}

/**
 * Map a Unicode code-point offset to its exact UTF-16 code-unit index without
 * allocating intermediate arrays or splitting surrogate pairs.
 * @param text - text to scan.
 * @param targetCodePoints - non-negative code-point offset from the start of `text`.
 * @returns UTF-16 code-unit index corresponding to `targetCodePoints` (clamped to `[0, text.length]`).
 */
export function utf16IndexForCodePointOffset(text: string, targetCodePoints: number): number {
  if (targetCodePoints <= 0) return 0
  let utf16 = 0
  let cp = 0
  const len = text.length
  while (utf16 < len && cp < targetCodePoints) {
    const code = text.charCodeAt(utf16)
    if (code >= 0xD800 && code <= 0xDBFF && utf16 + 1 < len) {
      const next = text.charCodeAt(utf16 + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) {
        utf16 += 2
        cp += 1
        continue
      }
    }
    utf16 += 1
    cp += 1
  }
  return utf16
}

/**
 * Resolve and validate pruning budgets.
 * @param config - raw plugin configuration.
 * @returns a detached deeply immutable configuration.
 */
export function resolveConfig(config: ToolResultPruneConfig = {}): ResolvedConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(
        `ToolResultPruneConfig: unknown key "${key}" `
        + '(allowed: thresholdChars, headChars, tailChars)',
      )
    }
  }

  const resolved: ResolvedConfig = {
    thresholdChars: config.thresholdChars ?? DEFAULTS.thresholdChars,
    headChars: config.headChars ?? DEFAULTS.headChars,
    tailChars: config.tailChars ?? DEFAULTS.tailChars,
  }
  assertPositiveInteger('ToolResultPruneConfig', 'thresholdChars', resolved.thresholdChars)
  assertNonNegativeInteger('ToolResultPruneConfig', 'headChars', resolved.headChars)
  assertNonNegativeInteger('ToolResultPruneConfig', 'tailChars', resolved.tailChars)

  const emittedChars = resolved.headChars
    + codePointLength(PRUNE_MARKER)
    + resolved.tailChars
  if (emittedChars > resolved.thresholdChars) {
    throw new Error(
      `ToolResultPruneConfig: headChars + marker + tailChars (${emittedChars}) `
      + `must be at most thresholdChars (${resolved.thresholdChars})`,
    )
  }
  return deepFreeze(structuredClone(resolved))
}

/**
 * Resolve and validate options for age-aware progressive tool-result masking.
 * @param options - optional overrides for recent-turn protection and aged budgets.
 * @returns a detached deeply immutable aged-pruning configuration.
 */
export function resolveAgedPruneOptions(options: AgedPruneOptions = {}): ResolvedAgedPruneOptions {
  for (const key of Object.keys(options)) {
    if (!AGED_OPTION_KEYS.has(key)) {
      throw new Error(
        `AgedPruneOptions: unknown key "${key}" `
        + '(allowed: protectRecentUserTurns, agedThresholdChars, agedHeadChars, agedTailChars)',
      )
    }
  }

  const resolved: ResolvedAgedPruneOptions = {
    protectRecentUserTurns: options.protectRecentUserTurns ?? AGED_PRUNE_DEFAULTS.protectRecentUserTurns,
    agedThresholdChars: options.agedThresholdChars ?? AGED_PRUNE_DEFAULTS.agedThresholdChars,
    agedHeadChars: options.agedHeadChars ?? AGED_PRUNE_DEFAULTS.agedHeadChars,
    agedTailChars: options.agedTailChars ?? AGED_PRUNE_DEFAULTS.agedTailChars,
  }
  assertNonNegativeInteger('AgedPruneOptions', 'protectRecentUserTurns', resolved.protectRecentUserTurns)
  assertPositiveInteger('AgedPruneOptions', 'agedThresholdChars', resolved.agedThresholdChars)
  assertNonNegativeInteger('AgedPruneOptions', 'agedHeadChars', resolved.agedHeadChars)
  assertNonNegativeInteger('AgedPruneOptions', 'agedTailChars', resolved.agedTailChars)

  const emittedChars = resolved.agedHeadChars
    + codePointLength(PRUNE_MARKER)
    + resolved.agedTailChars
  if (emittedChars > resolved.agedThresholdChars) {
    throw new Error(
      `AgedPruneOptions: agedHeadChars + marker + agedTailChars (${emittedChars}) `
      + `must be at most agedThresholdChars (${resolved.agedThresholdChars})`,
    )
  }
  return deepFreeze(structuredClone(resolved))
}

/**
 * Resolve and validate options for lossless deduplication of identical tool results.
 * @param options - optional overrides for the minimum duplicate code-point threshold.
 * @returns a detached deeply immutable duplicate-deduplication configuration.
 */
export function resolveDuplicatePruneOptions(
  options: DuplicatePruneOptions = {},
): ResolvedDuplicatePruneOptions {
  for (const key of Object.keys(options)) {
    if (!DUPLICATE_OPTION_KEYS.has(key)) {
      throw new Error(
        `DuplicatePruneOptions: unknown key "${key}" `
        + '(allowed: minDuplicateChars)',
      )
    }
  }

  const resolved: ResolvedDuplicatePruneOptions = {
    minDuplicateChars: options.minDuplicateChars ?? DUPLICATE_PRUNE_DEFAULTS.minDuplicateChars,
  }
  assertPositiveInteger('DuplicatePruneOptions', 'minDuplicateChars', resolved.minDuplicateChars)
  return deepFreeze(structuredClone(resolved))
}

/**
 * Resolve and validate options for folding superseded or post-mutation stale file reads.
 * @param options - optional overrides for minimum read size and recent-turn mutation protection.
 * @returns a detached deeply immutable stale-read folding configuration.
 */
export function resolveStaleReadPruneOptions(
  options: StaleReadPruneOptions = {},
): ResolvedStaleReadPruneOptions {
  for (const key of Object.keys(options)) {
    if (!STALE_READ_OPTION_KEYS.has(key)) {
      throw new Error(
        `StaleReadPruneOptions: unknown key "${key}" `
        + '(allowed: minStaleReadChars, protectRecentUserTurns)',
      )
    }
  }

  const resolved: ResolvedStaleReadPruneOptions = {
    minStaleReadChars: options.minStaleReadChars ?? STALE_READ_PRUNE_DEFAULTS.minStaleReadChars,
    protectRecentUserTurns: options.protectRecentUserTurns ?? STALE_READ_PRUNE_DEFAULTS.protectRecentUserTurns,
  }
  assertPositiveInteger('StaleReadPruneOptions', 'minStaleReadChars', resolved.minStaleReadChars)
  assertNonNegativeInteger('StaleReadPruneOptions', 'protectRecentUserTurns', resolved.protectRecentUserTurns)
  return deepFreeze(structuredClone(resolved))
}

function assertPositiveInteger(scope: string, name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${scope}: ${name} (${value}) must be a positive integer`)
  }
}

function assertNonNegativeInteger(scope: string, name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${scope}: ${name} (${value}) must be a non-negative integer`)
  }
}

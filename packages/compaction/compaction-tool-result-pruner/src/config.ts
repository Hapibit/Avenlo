/** Configuration resolution for deterministic tool-result pruning. */

import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  AgedPruneOptions,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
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

/**
 * Count Unicode code points without splitting surrogate pairs.
 * @param text - text to measure.
 * @returns the Unicode code-point count.
 */
export function codePointLength(text: string): number {
  return Array.from(text).length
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

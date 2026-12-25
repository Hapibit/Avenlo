/**
 * Load-time validation and routed-model policy resolution for compaction-basic.
 *
 * @module @deepseek-ai/dsh-compaction-basic/config
 */

import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { DEFAULT_PROACTIVE_FOLD_CONFIG, type ResolvedProactiveFoldConfig } from './agent-fold.ts'
import type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Default request-pressure fraction for every routed model. */
const DEFAULT_THRESHOLD_RATIO = 0.8

/** Default pre-threshold pressure fraction for 0-LLM progressive observation masking. */
export const DEFAULT_PROGRESSIVE_MASK_RATIO = 0.55

/** Default verbatim-tail fraction for every routed model. */
const DEFAULT_RETAIN_RATIO = 0.16

/** Fields shared by top-level defaults and exact-target overrides. */
const POLICY_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'compactionRetries',
  'maxOverflowRetries',
  'progressiveMaskRatio',
  'preCompactRatio',
  'maxThresholdTokens',
  'maxReservedCompletionTokens',
  'maxProgressiveMaskTokens',
  'maxRetainTokens',
] as const

/** Complete public top-level configuration key set. */
const BASIC_COMPACT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...POLICY_CONFIG_KEYS,
  'modelPolicies',
  'auto',
  'proactiveFold',
])

/** Validated key set for `proactiveFold`. */
const PROACTIVE_FOLD_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'triggerRatio',
  'minSpanTokens',
  'minToolCalls',
  'retainRecentSubtasks',
])

/** Complete exact-target override key set. */
const MODEL_POLICY_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  ...POLICY_CONFIG_KEYS,
])

/** Target-specific pressure configuration failure eligible for warning suppression. */
export class TargetPressureConfigError extends Error {
  /**
   * @param targetKey - exact provider/model route used as the warning key.
   * @param message - actionable configuration failure detail.
   */
  constructor(readonly targetKey: string, message: string) {
    super(message)
  }
}

/**
 * Resolve and validate service defaults plus exact-target partial overrides.
 * @param config - untrusted plugin configuration after Loader normalization.
 * @returns detached immutable defaults and validated exact-target overrides.
 */
export function resolveConfig(config: BasicCompactionConfig = {}): ResolvedConfig {
  validateKeys(config, BASIC_COMPACT_CONFIG_KEYS, 'BasicCompactionConfig')
  validatePolicy(config, 'BasicCompactionConfig')
  if (config.auto !== undefined && typeof config.auto !== 'boolean') {
    throw new Error('BasicCompactionConfig: auto must be a boolean')
  }

  const headroomTokens = config.headroomTokens ?? 65_536
  const maxTokens = config.maxTokens ?? headroomTokens
  assertPositiveInteger('BasicCompactionConfig.maxTokens (explicit or from headroomTokens)', maxTokens)
  const thresholdRatio = config.thresholdRatio ?? DEFAULT_THRESHOLD_RATIO
  const progressiveMaskRatio = normalizeProgressiveMaskRatio(config.progressiveMaskRatio)
  const preCompactRatio = config.preCompactRatio
  const retention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO })
  validateRatioRetention(thresholdRatio, retention, 'BasicCompactionConfig')
  validateProgressiveMaskRatio(thresholdRatio, progressiveMaskRatio, 'BasicCompactionConfig')
  const modelPolicies = resolveModelPolicies(config.modelPolicies)
  const proactiveFold = resolveProactiveFold(config.proactiveFold)
  for (const [index, policy] of modelPolicies.entries()) {
    if (policy.maxTokens === undefined && config.maxTokens === undefined
      && policy.headroomTokens !== undefined) {
      policy.maxTokens = policy.headroomTokens
    }
    assertPositiveInteger(
      `BasicCompactionConfig: modelPolicies[${index}].maxTokens (explicit or from headroomTokens)`,
      policy.maxTokens ?? maxTokens,
    )
    const policyThresholdRatio = policy.thresholdRatio ?? thresholdRatio
    validateRatioRetention(
      policyThresholdRatio,
      resolveRetention(policy, retention),
      `BasicCompactionConfig: modelPolicies[${index}]`,
    )
    const policyProgressiveMaskRatio = policy.progressiveMaskRatio !== undefined
      ? normalizeProgressiveMaskRatio(policy.progressiveMaskRatio)
      : progressiveMaskRatio
    validateProgressiveMaskRatio(
      policyThresholdRatio,
      policyProgressiveMaskRatio,
      `BasicCompactionConfig: modelPolicies[${index}]`,
    )
  }

  return deepFreeze({
    thresholdRatio,
    headroomTokens,
    ...retention,
    summarizationProvider: config.summarizationProvider ?? '',
    summarizationModel: config.summarizationModel ?? '',
    maxTokens,
    compactionRetries: config.compactionRetries ?? 1,
    maxOverflowRetries: config.maxOverflowRetries ?? 1,
    ...progressiveMaskRatio === undefined ? {} : { progressiveMaskRatio },
    ...preCompactRatio === undefined ? {} : { preCompactRatio },
    ...config.maxThresholdTokens === undefined ? {} : { maxThresholdTokens: config.maxThresholdTokens },
    ...config.maxReservedCompletionTokens === undefined
      ? {}
      : { maxReservedCompletionTokens: config.maxReservedCompletionTokens },
    ...config.maxProgressiveMaskTokens === undefined
      ? {}
      : { maxProgressiveMaskTokens: config.maxProgressiveMaskTokens },
    ...config.maxRetainTokens === undefined ? {} : { maxRetainTokens: config.maxRetainTokens },
    modelPolicies,
    auto: config.auto ?? true,
    ...proactiveFold === undefined ? {} : { proactiveFold },
  })
}

/**
 * Merge the exact provider/model override over the validated default policy.
 * @param config - validated service defaults and override table.
 * @param target - exact durable provider/model route to match.
 * @returns detached immutable policy before model-capacity scaling.
 */
export function resolveTargetPolicy(
  config: ResolvedConfig,
  target: Pick<LlmCallConfig, 'provider' | 'model'>,
): ResolvedTargetPolicy {
  const override = config.modelPolicies.find(policy => (
    policy.provider === target.provider && policy.model === target.model
  ))
  const inheritedRetention: ResolvedRetention = config.retainTokens === undefined
    ? { retainRatio: config.retainRatio }
    : { retainTokens: config.retainTokens }
  const progressiveMaskRatio = override?.progressiveMaskRatio !== undefined
    ? normalizeProgressiveMaskRatio(override.progressiveMaskRatio)
    : config.progressiveMaskRatio
  const preCompactRatio = override?.preCompactRatio !== undefined
    ? override.preCompactRatio
    : config.preCompactRatio
  const maxThresholdTokens = override?.maxThresholdTokens ?? config.maxThresholdTokens
  const maxReservedCompletionTokens = override?.maxReservedCompletionTokens ?? config.maxReservedCompletionTokens
  const maxProgressiveMaskTokens = override?.maxProgressiveMaskTokens ?? config.maxProgressiveMaskTokens
  const maxRetainTokens = override?.maxRetainTokens ?? config.maxRetainTokens
  return deepFreeze({
    target: { provider: target.provider, model: target.model },
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? config.headroomTokens,
    ...resolveRetention(override ?? {}, inheritedRetention),
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
    summarizationModel: override?.summarizationModel ?? config.summarizationModel,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    compactionRetries: override?.compactionRetries ?? config.compactionRetries,
    maxOverflowRetries: override?.maxOverflowRetries ?? config.maxOverflowRetries,
    ...progressiveMaskRatio === undefined ? {} : { progressiveMaskRatio },
    ...preCompactRatio === undefined ? {} : { preCompactRatio },
    ...maxThresholdTokens === undefined ? {} : { maxThresholdTokens },
    ...maxReservedCompletionTokens === undefined ? {} : { maxReservedCompletionTokens },
    ...maxProgressiveMaskTokens === undefined ? {} : { maxProgressiveMaskTokens },
    ...maxRetainTokens === undefined ? {} : { maxRetainTokens },
  })
}

/**
 * Scale one routed policy into concrete token budgets for its model capacity.
 *
 * Pressure is capped by both the window fraction and the capacity remaining
 * after the routed output reservation plus compaction headroom. Retention scales
 * the message budget before headroom is deducted.
 *
 * @param policy - merged policy for the exact routed target.
 * @param contextWindow - positive adapter-owned capacity for that target.
 * @param reservedCompletionTokens - output tokens one routed request reserves.
 * @returns detached immutable pressure and retention budgets.
 */
export function resolveCompactSpec(
  policy: ResolvedTargetPolicy,
  contextWindow: number,
  reservedCompletionTokens: number,
): ResolvedCompactSpec {
  const targetKey = `${policy.target.provider}/${policy.target.model}`
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: contextWindow (${contextWindow}) must be a positive integer`,
    )
  }
  if (!Number.isInteger(reservedCompletionTokens) || reservedCompletionTokens < 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: reservedCompletionTokens (${reservedCompletionTokens}) `
      + 'must be a non-negative integer',
    )
  }
  const effectiveReservedCompletionTokens = policy.maxReservedCompletionTokens === undefined
    ? reservedCompletionTokens
    : Math.min(reservedCompletionTokens, policy.maxReservedCompletionTokens)
  const messageBudgetTokens = contextWindow - effectiveReservedCompletionTokens
  if (messageBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `of its ${contextWindow}-token context window, leaving no message budget; configure `
      + "the adapter model's contextWindow above the effective request maxTokens",
    )
  }
  const pressureBudgetTokens = messageBudgetTokens - policy.headroomTokens
  if (pressureBudgetTokens <= 0) {
    throw new TargetPressureConfigError(
      targetKey,
      `compaction-basic: ${targetKey} reserves ${reservedCompletionTokens} completion tokens `
      + `and ${policy.headroomTokens} headroom tokens of its ${contextWindow}-token context `
      + 'window, leaving no pressure budget; reduce the effective request maxTokens or '
      + 'compaction headroomTokens, or configure a larger adapter model contextWindow',
    )
  }
  const rawThresholdTokens = Math.floor(Math.min(
    contextWindow * policy.thresholdRatio,
    pressureBudgetTokens,
  ))
  const thresholdTokens = policy.maxThresholdTokens === undefined
    ? rawThresholdTokens
    : Math.min(rawThresholdTokens, policy.maxThresholdTokens)
  const effectiveProgressiveMaskRatio = policy.progressiveMaskRatio !== undefined
    ? policy.progressiveMaskRatio
    : (DEFAULT_PROGRESSIVE_MASK_RATIO < policy.thresholdRatio ? DEFAULT_PROGRESSIVE_MASK_RATIO : 0)
  const rawProgressiveMaskTokens = effectiveProgressiveMaskRatio > 0
    ? Math.floor(Math.min(
      contextWindow * effectiveProgressiveMaskRatio,
      pressureBudgetTokens * (effectiveProgressiveMaskRatio / policy.thresholdRatio),
    ))
    : 0
  const cappedProgressiveMaskTokens = policy.maxProgressiveMaskTokens === undefined
    ? rawProgressiveMaskTokens
    : Math.min(rawProgressiveMaskTokens, policy.maxProgressiveMaskTokens)
  const progressiveMaskTokens = effectiveProgressiveMaskRatio > 0 && thresholdTokens > 1
    ? Math.min(cappedProgressiveMaskTokens, thresholdTokens - 1)
    : 0
  const rawPreCompactTokens = typeof policy.preCompactRatio === 'number' && thresholdTokens > 1
    ? Math.min(Math.floor(thresholdTokens * policy.preCompactRatio), thresholdTokens - 1)
    : 0
  const preCompactTokens = rawPreCompactTokens > 0
    ? Math.min(Math.max(rawPreCompactTokens, progressiveMaskTokens), thresholdTokens - 1)
    : 0
  const rawRetainTokens = policy.retainTokens === undefined
    ? Math.floor(messageBudgetTokens * policy.retainRatio)
    : policy.retainTokens
  const retainTokens = policy.maxRetainTokens === undefined
    ? rawRetainTokens
    : Math.min(rawRetainTokens, policy.maxRetainTokens)
  if (retainTokens >= thresholdTokens) {
    throw new TargetPressureConfigError(
      targetKey,
      `BasicCompactionConfig: ${policy.target.provider}/${policy.target.model} retainTokens `
      + `(${retainTokens}) must be less than threshold tokens ${thresholdTokens}`,
    )
  }
  return deepFreeze({
    target: { ...policy.target },
    contextWindow,
    thresholdRatio: policy.thresholdRatio,
    thresholdTokens,
    progressiveMaskTokens,
    preCompactTokens,
    retainTokens,
    summarizationProvider: policy.summarizationProvider,
    summarizationModel: policy.summarizationModel,
    maxTokens: policy.maxTokens,
    compactionRetries: policy.compactionRetries,
    maxOverflowRetries: policy.maxOverflowRetries,
    ...policy.progressiveMaskRatio === undefined ? {} : { progressiveMaskRatio: policy.progressiveMaskRatio },
    ...policy.preCompactRatio === undefined ? {} : { preCompactRatio: policy.preCompactRatio },
    ...policy.maxThresholdTokens === undefined ? {} : { maxThresholdTokens: policy.maxThresholdTokens },
    ...policy.maxProgressiveMaskTokens === undefined
      ? {}
      : { maxProgressiveMaskTokens: policy.maxProgressiveMaskTokens },
    ...policy.maxRetainTokens === undefined ? {} : { maxRetainTokens: policy.maxRetainTokens },
  })
}

/**
 * Resolve the concrete token threshold where opt-in AgentFold proactive subtask folding
 * activates below `thresholdTokens`.
 *
 * Applies the same `thresholdTokens > 1` and strictly-below-threshold invariants as
 * `progressiveMaskTokens` and `preCompactTokens` so tiny budgets never collapse to `0`
 * (matching empty sessions) and floating-point rounding near `1` never equals `thresholdTokens`.
 *
 * @param thresholdTokens - Resolved Layer-2 compaction trigger in tokens.
 * @param proactiveFold - Validated proactive folding configuration, if any.
 * @returns Positive token threshold strictly below `thresholdTokens`, or `undefined` when disabled.
 */
export function resolveProactiveFoldThresholdTokens(
  thresholdTokens: number,
  proactiveFold?: ResolvedProactiveFoldConfig,
): number | undefined {
  if (proactiveFold === undefined || !proactiveFold.enabled || thresholdTokens <= 1) {
    return undefined
  }
  return Math.max(1, Math.min(Math.floor(thresholdTokens * proactiveFold.triggerRatio), thresholdTokens - 1))
}

/** Choose an explicit retention form or inherit the already-resolved fallback. */
function resolveRetention(
  config: CompactionPolicyConfig,
  fallback: ResolvedRetention,
): ResolvedRetention {
  if (config.retainTokens !== undefined) return { retainTokens: config.retainTokens }
  if (config.retainRatio !== undefined) return { retainRatio: config.retainRatio }
  return fallback
}

/** Reject a capacity-independent retention conflict at plugin load. */
function validateRatioRetention(
  thresholdRatio: number,
  retention: ResolvedRetention,
  name: string,
): void {
  if (retention.retainRatio !== undefined && retention.retainRatio >= thresholdRatio) {
    throw new Error(
      `${name}: retainRatio (${retention.retainRatio}) must be less than `
      + `the resolved thresholdRatio (${thresholdRatio})`,
    )
  }
}

/** Normalize optional `progressiveMaskRatio` (`false` maps to disabled `0`). */
function normalizeProgressiveMaskRatio(value: number | false | undefined): number | undefined {
  if (value === undefined) return undefined
  return value === false ? 0 : value
}

/** Reject an explicit progressive masking ratio at or above `thresholdRatio`. */
function validateProgressiveMaskRatio(
  thresholdRatio: number,
  progressiveMaskRatio: number | undefined,
  name: string,
): void {
  if (progressiveMaskRatio !== undefined && progressiveMaskRatio > 0 && progressiveMaskRatio >= thresholdRatio) {
    throw new Error(
      `${name}: progressiveMaskRatio (${progressiveMaskRatio}) must be less than `
      + `the resolved thresholdRatio (${thresholdRatio})`,
    )
  }
}

/** Validate and materialize optional AgentFold proactive folding settings. */
function resolveProactiveFold(configured: unknown): ResolvedProactiveFoldConfig | undefined {
  if (configured === undefined) return undefined
  const name = 'BasicCompactionConfig.proactiveFold'
  if (!isUnknownRecord(configured)) {
    throw new Error(`${name} must be an object`)
  }
  validateKeys(configured, PROACTIVE_FOLD_KEYS, name)
  if (configured.enabled !== undefined && typeof configured.enabled !== 'boolean') {
    throw new Error(`${name}.enabled must be a boolean`)
  }
  if (configured.triggerRatio !== undefined) {
    if (typeof configured.triggerRatio !== 'number' || !Number.isFinite(configured.triggerRatio)
      || configured.triggerRatio <= 0 || configured.triggerRatio >= 1) {
      const display = typeof configured.triggerRatio === 'number'
        ? String(configured.triggerRatio)
        : typeof configured.triggerRatio
      throw new Error(`${name}.triggerRatio (${display}) must be a number in (0, 1)`)
    }
  }
  if (configured.minSpanTokens !== undefined) {
    assertPositiveInteger(`${name}.minSpanTokens`, configured.minSpanTokens)
  }
  if (configured.minToolCalls !== undefined) {
    assertNonNegativeInteger(`${name}.minToolCalls`, configured.minToolCalls)
  }
  if (configured.retainRecentSubtasks !== undefined) {
    assertPositiveInteger(`${name}.retainRecentSubtasks`, configured.retainRecentSubtasks)
  }
  return {
    enabled: configured.enabled ?? DEFAULT_PROACTIVE_FOLD_CONFIG.enabled,
    triggerRatio: configured.triggerRatio ?? DEFAULT_PROACTIVE_FOLD_CONFIG.triggerRatio,
    minSpanTokens: configured.minSpanTokens ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minSpanTokens,
    minToolCalls: configured.minToolCalls ?? DEFAULT_PROACTIVE_FOLD_CONFIG.minToolCalls,
    retainRecentSubtasks: configured.retainRecentSubtasks
      ?? DEFAULT_PROACTIVE_FOLD_CONFIG.retainRecentSubtasks,
  }
}

/** Validate, detach, and reject duplicate exact-target policies. */
function resolveModelPolicies(configured: unknown): ModelCompactPolicyConfig[] {
  if (configured === undefined) return []
  if (!Array.isArray(configured)) {
    throw new Error('BasicCompactionConfig: modelPolicies must be an array')
  }
  const seen = new Set<string>()
  return configured.map((source: unknown, index) => {
    const name = `BasicCompactionConfig: modelPolicies[${index}]`
    assertModelPolicy(source, name)
    const key = `${source.provider}\u0000${source.model}`
    if (seen.has(key)) {
      throw new Error(
        `BasicCompactionConfig: duplicate model policy for ${source.provider}/${source.model}`,
      )
    }
    seen.add(key)
    return { ...source }
  })
}

/** Validate one untrusted exact-target override and narrow its public type. */
function assertModelPolicy(
  source: unknown,
  name: string,
): asserts source is ModelCompactPolicyConfig {
  if (!isUnknownRecord(source)) throw new Error(`${name} must be an object`)
  validateKeys(source, MODEL_POLICY_KEYS, name)
  assertNonEmptyString(`${name}.provider`, source.provider)
  assertNonEmptyString(`${name}.model`, source.model)
  validatePolicy(source, name)
}

/** Validate the fields common to defaults and exact-target partial overrides. */
function validatePolicy(
  config: CompactionPolicyConfig | Record<string, unknown>,
  name: string,
): void {
  const thresholdRatio = config.thresholdRatio
  const headroomTokens = config.headroomTokens
  const retainRatio = config.retainRatio
  const retainTokens = config.retainTokens
  const maxTokens = config.maxTokens
  const compactionRetries = config.compactionRetries
  const maxOverflowRetries = config.maxOverflowRetries
  const progressiveMaskRatio = config.progressiveMaskRatio
  const preCompactRatio = config.preCompactRatio
  const maxThresholdTokens = config.maxThresholdTokens
  const maxReservedCompletionTokens = config.maxReservedCompletionTokens
  const maxProgressiveMaskTokens = config.maxProgressiveMaskTokens
  const maxRetainTokens = config.maxRetainTokens
  if (thresholdRatio !== undefined) assertRatio(`${name}.thresholdRatio`, thresholdRatio)
  if (headroomTokens !== undefined) assertNonNegativeInteger(`${name}.headroomTokens`, headroomTokens)
  if (retainRatio !== undefined) assertRatio(`${name}.retainRatio`, retainRatio)
  if (retainTokens !== undefined) assertNonNegativeInteger(`${name}.retainTokens`, retainTokens)
  if (retainRatio !== undefined && retainTokens !== undefined) {
    throw new Error(`${name}: retainRatio and retainTokens are mutually exclusive`)
  }
  if (maxTokens !== undefined) assertPositiveInteger(`${name}.maxTokens`, maxTokens)
  if (compactionRetries !== undefined) {
    assertNonNegativeInteger(`${name}.compactionRetries`, compactionRetries)
  }
  if (maxOverflowRetries !== undefined) {
    assertNonNegativeInteger(`${name}.maxOverflowRetries`, maxOverflowRetries)
  }
  if (progressiveMaskRatio !== undefined) {
    assertProgressiveMaskRatio(`${name}.progressiveMaskRatio`, progressiveMaskRatio)
  }
  if (preCompactRatio !== undefined) {
    assertPreCompactRatio(`${name}.preCompactRatio`, preCompactRatio)
  }
  if (maxThresholdTokens !== undefined) {
    assertPositiveInteger(`${name}.maxThresholdTokens`, maxThresholdTokens)
  }
  if (maxReservedCompletionTokens !== undefined) {
    assertNonNegativeInteger(`${name}.maxReservedCompletionTokens`, maxReservedCompletionTokens)
  }
  if (maxProgressiveMaskTokens !== undefined) {
    assertPositiveInteger(`${name}.maxProgressiveMaskTokens`, maxProgressiveMaskTokens)
  }
  if (maxRetainTokens !== undefined) {
    assertPositiveInteger(`${name}.maxRetainTokens`, maxRetainTokens)
  }

  validateSummarizationPair(config, name)
}

/** Require one scope to omit, clear, or replace the summarization target as a pair. */
function validateSummarizationPair(
  config: CompactionPolicyConfig | Record<string, unknown>,
  name: string,
): void {
  const provider = config.summarizationProvider
  const model = config.summarizationModel
  if (provider !== undefined && typeof provider !== 'string') {
    throw new Error(`${name}.summarizationProvider must be a string`)
  }
  if (model !== undefined && typeof model !== 'string') {
    throw new Error(`${name}.summarizationModel must be a string`)
  }
  if (provider === undefined && model === undefined) return
  if (provider === undefined || model === undefined
    || (provider.length === 0) !== (model.length === 0)) {
    throw new Error(
      `${name}: summarizationProvider and summarizationModel must be set together `
      + 'as an empty or non-empty pair',
    )
  }
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateKeys(config: object, keys: ReadonlySet<string>, name: string): void {
  for (const key of Object.keys(config)) {
    if (!keys.has(key)) throw new Error(`${name}: unknown key "${key}"`)
  }
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNonEmptyString(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} must be a non-empty string`)
  }
}

function assertPositiveInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} (${String(value)}) must be a positive integer`)
  }
}

function assertNonNegativeInteger(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} (${String(value)}) must be a non-negative integer`)
  }
}

function assertRatio(name: string, value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${name} (${String(value)}) must be a number in (0, 1]`)
  }
}

function assertProgressiveMaskRatio(name: string, value: unknown): asserts value is number | false {
  if (value === false) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
    throw new Error(`${name} (${String(value)}) must be a number in [0, 1) or false`)
  }
}

function assertPreCompactRatio(name: string, value: unknown): asserts value is number | false {
  if (value === false) return
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new Error(`${name} (${String(value)}) must be a number in (0, 1) or false`)
  }
}

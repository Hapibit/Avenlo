/** Configuration resolution for deterministic tool-result pruning. */

import { resolve } from 'node:path'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  AgedPruneOptions,
  DuplicatePruneOptions,
  FoldSupersededSearchesOptions,
  ResolvedAgedPruneOptions,
  ResolvedConfig,
  ResolvedDuplicatePruneOptions,
  ResolvedFoldSupersededSearchesOptions,
  ResolvedStaleReadPruneOptions,
  StaleReadPruneOptions,
  ToolResultPruneConfig,
} from './types.ts'

/** Fixed marker substituted for every removed middle span (39 Unicode code points). */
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

/** Default thresholds for folding superseded or stale search/outline outputs. */
export const SEARCH_FOLD_DEFAULTS: ResolvedFoldSupersededSearchesOptions = deepFreeze({
  minSearchChars: 512,
  protectRecentUserTurns: 2,
})

/** Default minimum original code-point size before spilling full pruned output to disk. */
export const DEFAULT_SPILL_MIN_CHARS = 4096

/** Directory prefix used when creating private per-pruner ephemeral spill roots in `os.tmpdir()`. */
export const AUTO_SPILL_DIR_PREFIX = 'dsh-tool-spill-'

/** Default age cutoff (24 hours) for sweeping orphaned ephemeral auto-spill directories. */
export const DEFAULT_AUTO_SPILL_TTL_MS = 24 * 60 * 60 * 1000

/** Default tool names and prefixes protected from aged observation masking (memory, goal, todo, plan, search, GUI observation). */
export const DEFAULT_PROTECTED_AGED_TOOL_NAMES: readonly string[] = deepFreeze([
  'avenlo_memory_*',
  'avenlo_observe_*',
  'avenlo_browser_*',
  'avenlo_cua_*',
  'get_goal',
  'create_goal',
  'update_goal',
  'todo_write',
  'exit_plan_mode',
  'avenlo_tools_search',
])

/** Tool-name prefixes whose payloads MUST remain RAM-only and NEVER spill to disk. */
export const NO_SPILL_TOOL_PREFIXES: readonly string[] = deepFreeze([
  'avenlo_observe_',
  'avenlo_browser_',
  'avenlo_cua_',
  'avenlo_readonly_ptc',
])

/**
 * Determine whether `toolName` must remain RAM-only and never spill pruned content
 * to disk (`dsh-tool-spill-*`). Fails closed (`true`) when `toolName` is unknown
 * or empty so orphaned tool outputs never leak to disk.
 * @param toolName - tool name resolved from the corresponding `tool/call`.
 * @returns `true` when disk spilling is strictly forbidden for this tool.
 */
export function isNoSpillToolName(toolName: string | undefined): boolean {
  const normalized = toolName?.trim().toLowerCase()
  if (normalized === undefined || normalized.length === 0) return true
  for (const prefix of NO_SPILL_TOOL_PREFIXES) {
    if (normalized.startsWith(prefix)) return true
  }
  return false
}

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'thresholdChars',
  'headChars',
  'tailChars',
  'spillDir',
  'spillMinChars',
  'protectedToolNames',
])

const AGED_OPTION_KEYS: ReadonlySet<string> = new Set([
  'protectRecentUserTurns',
  'agedThresholdChars',
  'agedHeadChars',
  'agedTailChars',
  'protectedToolNames',
  'spillDir',
])

const DUPLICATE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'minDuplicateChars',
])

const STALE_READ_OPTION_KEYS: ReadonlySet<string> = new Set([
  'minStaleReadChars',
  'protectRecentUserTurns',
])

const SEARCH_FOLD_OPTION_KEYS: ReadonlySet<string> = new Set([
  'minSearchChars',
  'protectRecentUserTurns',
])

const SURROGATE_RE = /[\uD800-\uDFFF]/

/**
 * Count Unicode code points without splitting surrogate pairs or allocating
 * intermediate arrays. Semantics match `Array.from(text).length` for BMP,
 * astral surrogate pairs, and lone surrogates.
 * @param text - text to measure.
 * @returns the Unicode code-point count.
 */
export function codePointLength(text: string): number {
  const len = text.length
  if (len === 0 || !SURROGATE_RE.test(text)) return len
  let count = 0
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
  const len = text.length
  if (targetCodePoints >= len && !SURROGATE_RE.test(text)) return len
  if (!SURROGATE_RE.test(text)) return targetCodePoints
  let utf16 = 0
  let cp = 0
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

const NT_DEVICE_PREFIX_RE = /^[\\/]{1,2}\?\?(?:[\\/]|$)/u
const WIN32_DEVICE_NAMESPACE_RE = /^[\\/]{2}[.?](?:[\\/]|$)/u
const UNC_BACKSLASH_RE = /^\\\\[^?\\]/u
const UNC_SLASH_RE = /^\/\/[^/]/u
const MIXED_UNC_RE = /^(?:\\\/|\/\\)[^\\/]/u

/**
 * Determine whether a raw spill path contains NUL bytes, Windows NT/Win32 device
 * prefixes (`\??\`, `/??/`, `\\?\`, `\\.\`, `//?/`, `//./`), or UNC/SMB remote prefixes.
 * @param raw - raw path string to inspect before resolution or filesystem calls.
 * @returns `true` when the path is unsafe and must be rejected.
 */
export function isUnsafeSpillPath(raw: string): boolean {
  if (raw.includes('\0')) return true
  const trimmed = raw.trim()
  return NT_DEVICE_PREFIX_RE.test(trimmed)
    || WIN32_DEVICE_NAMESPACE_RE.test(trimmed)
    || UNC_BACKSLASH_RE.test(trimmed)
    || UNC_SLASH_RE.test(trimmed)
    || MIXED_UNC_RE.test(trimmed)
}

/**
 * Assert that a raw spill path does not contain NUL bytes, Windows NT/Win32 device
 * prefixes, or UNC/SMB remote prefixes prior to `path.resolve` or `fs.lstat`.
 * @param raw - raw path string to validate.
 * @param label - optional context label included in the thrown error message.
 * @throws when `raw` matches an unsafe device, UNC/SMB, or NUL-byte pattern.
 */
export function assertSafeSpillPath(raw: string, label: string = 'spill path'): void {
  if (isUnsafeSpillPath(raw)) {
    const printable = raw.replaceAll('\0', '\\0')
    throw /* plain-error: reject unsafe device, UNC/SMB, or NUL-byte spill paths before fs calls. */ new Error(
      `${label}: unsafe spill path rejected (device prefix, UNC/SMB share, or NUL byte): ${printable}`,
    )
  }
}

/**
 * Normalize `'auto'` or an explicit filesystem directory for reversible tool-result spilling.
 * `'auto'` stays symbolic so config resolution stays side-effect-free and each pruner lazily
 * allocates its own private `0o700` temp directory on first spill.
 * @param raw - raw `spillDir` option.
 * @param scope - owner config label used in error messages.
 * @returns `'auto'`, resolved absolute directory path, or `undefined` when omitted.
 */
export function normalizeSpillDir(raw: string | undefined, scope: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${scope}: spillDir must be a non-empty string`,
    )
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${scope}: spillDir must be a non-empty string`,
    )
  }
  if (trimmed === 'auto' && !raw.includes('\0')) return 'auto'
  assertSafeSpillPath(raw, `${scope}: spillDir`)
  return resolve(trimmed)
}

function normalizeProtectedToolNames(
  raw: readonly string[] | undefined,
  scope: string,
): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${scope}: protectedToolNames must be an array of non-empty strings`,
    )
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
        `${scope}: protectedToolNames entries must be non-empty strings`,
      )
    }
    out.push(item.trim())
  }
  return out
}

/**
 * Determine whether `toolName` is exempt from aged observation masking under `patterns`
 * (supporting exact tool names and trailing-`*` prefix wildcards such as `'avenlo_memory_*'`).
 * @param toolName - tool name resolved from the corresponding `tool/call`.
 * @param patterns - exact names or trailing-`*` prefix patterns.
 * @returns `true` when the tool output must stay protected from aged masking.
 */
export function isProtectedToolName(
  toolName: string | undefined,
  patterns: readonly string[],
): boolean {
  if (toolName === undefined || toolName.length === 0 || patterns.length === 0) return false
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1)
      if (toolName.startsWith(prefix)) return true
    } else if (toolName === pattern) {
      return true
    }
  }
  return false
}

/**
 * Resolve and validate pruning budgets.
 * @param config - raw plugin configuration.
 * @returns a detached deeply immutable configuration.
 */
export function resolveConfig(config: ToolResultPruneConfig = {}): ResolvedConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
        `ToolResultPruneConfig: unknown key "${key}" `
        + '(allowed: thresholdChars, headChars, tailChars, spillDir, spillMinChars, protectedToolNames)',
      )
    }
  }

  const spillDir = normalizeSpillDir(config.spillDir, 'ToolResultPruneConfig')
  const protectedToolNames = normalizeProtectedToolNames(config.protectedToolNames, 'ToolResultPruneConfig')
  if (config.spillMinChars !== undefined) {
    assertPositiveInteger('ToolResultPruneConfig', 'spillMinChars', config.spillMinChars)
  }

  const resolved: ResolvedConfig = {
    thresholdChars: config.thresholdChars ?? DEFAULTS.thresholdChars,
    headChars: config.headChars ?? DEFAULTS.headChars,
    tailChars: config.tailChars ?? DEFAULTS.tailChars,
    ...(spillDir === undefined ? {} : { spillDir }),
    ...(config.spillMinChars === undefined ? {} : { spillMinChars: config.spillMinChars }),
    ...(protectedToolNames === undefined ? {} : { protectedToolNames }),
  }
  assertPositiveInteger('ToolResultPruneConfig', 'thresholdChars', resolved.thresholdChars)
  assertNonNegativeInteger('ToolResultPruneConfig', 'headChars', resolved.headChars)
  assertNonNegativeInteger('ToolResultPruneConfig', 'tailChars', resolved.tailChars)

  const emittedChars = resolved.headChars
    + codePointLength(PRUNE_MARKER)
    + resolved.tailChars
  if (emittedChars > resolved.thresholdChars) {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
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
      throw /* plain-error: plugin option validation matching sibling checks. */ new Error(
        `AgedPruneOptions: unknown key "${key}" `
        + '(allowed: protectRecentUserTurns, agedThresholdChars, agedHeadChars, agedTailChars, protectedToolNames, spillDir)',
      )
    }
  }

  const spillDir = normalizeSpillDir(options.spillDir, 'AgedPruneOptions')
  const protectedToolNames = normalizeProtectedToolNames(options.protectedToolNames, 'AgedPruneOptions')

  const resolved: ResolvedAgedPruneOptions = {
    protectRecentUserTurns: options.protectRecentUserTurns ?? AGED_PRUNE_DEFAULTS.protectRecentUserTurns,
    agedThresholdChars: options.agedThresholdChars ?? AGED_PRUNE_DEFAULTS.agedThresholdChars,
    agedHeadChars: options.agedHeadChars ?? AGED_PRUNE_DEFAULTS.agedHeadChars,
    agedTailChars: options.agedTailChars ?? AGED_PRUNE_DEFAULTS.agedTailChars,
    ...(protectedToolNames === undefined ? {} : { protectedToolNames }),
    ...(spillDir === undefined ? {} : { spillDir }),
  }
  assertNonNegativeInteger('AgedPruneOptions', 'protectRecentUserTurns', resolved.protectRecentUserTurns)
  assertPositiveInteger('AgedPruneOptions', 'agedThresholdChars', resolved.agedThresholdChars)
  assertNonNegativeInteger('AgedPruneOptions', 'agedHeadChars', resolved.agedHeadChars)
  assertNonNegativeInteger('AgedPruneOptions', 'agedTailChars', resolved.agedTailChars)

  const emittedChars = resolved.agedHeadChars
    + codePointLength(PRUNE_MARKER)
    + resolved.agedTailChars
  if (emittedChars > resolved.agedThresholdChars) {
    throw /* plain-error: plugin option validation matching sibling checks. */ new Error(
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
      throw /* plain-error: plugin option validation matching sibling checks. */ new Error(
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
      throw /* plain-error: plugin option validation matching sibling checks. */ new Error(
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

/**
 * Resolve and validate options for folding superseded or stale search/outline outputs.
 * @param options - optional overrides for minimum search size and recent-turn protection.
 * @returns a detached deeply immutable search-folding configuration.
 */
export function resolveFoldSupersededSearchesOptions(
  options: FoldSupersededSearchesOptions = {},
): ResolvedFoldSupersededSearchesOptions {
  for (const key of Object.keys(options)) {
    if (!SEARCH_FOLD_OPTION_KEYS.has(key)) {
      throw /* plain-error: plugin option validation matching sibling checks. */ new Error(
        `FoldSupersededSearchesOptions: unknown key "${key}" `
        + '(allowed: minSearchChars, protectRecentUserTurns)',
      )
    }
  }

  const resolved: ResolvedFoldSupersededSearchesOptions = {
    minSearchChars: options.minSearchChars ?? SEARCH_FOLD_DEFAULTS.minSearchChars,
    protectRecentUserTurns: options.protectRecentUserTurns ?? SEARCH_FOLD_DEFAULTS.protectRecentUserTurns,
  }
  assertPositiveInteger('FoldSupersededSearchesOptions', 'minSearchChars', resolved.minSearchChars)
  assertNonNegativeInteger('FoldSupersededSearchesOptions', 'protectRecentUserTurns', resolved.protectRecentUserTurns)
  return deepFreeze(structuredClone(resolved))
}

function assertPositiveInteger(scope: string, name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${scope}: ${name} (${value}) must be a positive integer`,
    )
  }
}

function assertNonNegativeInteger(scope: string, name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw /* plain-error: plugin load-time config validation matching sibling checks. */ new Error(
      `${scope}: ${name} (${value}) must be a non-negative integer`,
    )
  }
}

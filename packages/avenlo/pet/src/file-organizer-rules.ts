/**
 * Pure domain module for user-configurable desktop file organizer exclusion whitelists,
 * custom extension/keyword category overrides, and dry-run preview types.
 * Zero I/O, zero RegExp compiled from user input (ReDoS-immune).
 */
import type { PetFileSniffResult } from './types.ts'

/** Maximum number of entries retained per rule collection after normalization. */
export const MAX_ORGANIZE_USER_RULES = 64

const MAX_PATTERN_LENGTH = 128
const MAX_KEYWORD_LENGTH = 64
const MAX_EXTENSION_LENGTH = 24
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu
const VALID_EXTENSION_BARE_RE = /^[a-z0-9][a-z0-9_+-]*$/u
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** Keyword-to-category override rule matched against filename and optional sniff excerpt. */
export interface OrganizeKeywordRule {
  readonly keyword: string
  readonly category: string
}

/** User-configurable exclusion patterns and custom classification overrides for file organization. */
export interface PetOrganizeUserRules {
  readonly excludePatterns?: readonly string[]
  readonly extensionOverrides?: Readonly<Record<string, string>>
  readonly keywordOverrides?: readonly OrganizeKeywordRule[]
}

/** Bounded, validated organizer rules ready for deterministic evaluation. */
export interface NormalizedOrganizeUserRules {
  readonly excludePatterns: readonly string[]
  readonly extensionOverrides: Readonly<Record<string, string>>
  readonly keywordOverrides: readonly OrganizeKeywordRule[]
}

/** Result returned when a file matches a user-defined extension or keyword override rule. */
export interface OrganizeUserRuleMatch {
  readonly category: string
  readonly reason: string
  readonly matchedBy: 'keyword' | 'extension'
  readonly ruleKey: string
}

/** Deterministic skip reason reported during dry-run organization preview. */
export type PetOrganizeSkipReason =
  | 'restricted'
  | 'excluded-by-rule'
  | 'missing'
  | 'not-a-file'
  | 'too-large'
  | 'already-in-warehouse'
  | 'transient'
  | 'invalid-path'

/** Planned move outcome for one candidate file during dry-run organization preview. */
export interface PetOrganizePreviewMoveItem {
  readonly action: 'move'
  readonly sourcePath: string
  readonly targetCategory: string
  readonly plannedDestPath: string
  readonly reason: string
  readonly matchedCustomRule: boolean
}

/** Planned skip outcome for one candidate file during dry-run organization preview. */
export interface PetOrganizePreviewSkipItem {
  readonly action: 'skip'
  readonly sourcePath: string
  readonly reason: PetOrganizeSkipReason
  readonly detail: string
}

/** Discriminated dry-run preview outcome for a single candidate file path. */
export type PetOrganizePreviewItem = PetOrganizePreviewMoveItem | PetOrganizePreviewSkipItem

/**
 * Check whether a string contains any ASCII control characters (`0x00..0x1f` or `0x7f`).
 * @param value - Input string to inspect.
 * @returns `true` if `value` contains at least one ASCII control character.
 */
export function hasOrganizerControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 31 || code === 127) return true
  }
  return false
}

/**
 * Validate and trim an organizer semantic category folder name, rejecting path traversal,
 * illegal filesystem characters, control characters, and Windows reserved device names.
 * @param category - Candidate category folder name.
 * @returns Trimmed, filesystem-safe category folder name.
 */
export function sanitizeCategoryName(category: string): string {
  const trimmed = category.trim()
  if (
    trimmed.length === 0
    || trimmed.length > 48
    || hasOrganizerControlChars(trimmed)
    || /[<>:"/\\|?*]/u.test(trimmed)
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.endsWith('.')
    || WINDOWS_RESERVED_NAME_RE.test(trimmed)
  ) {
    throw new Error('pet: invalid organize category name')
  }
  return trimmed
}

function trySanitizeCategoryName(category: unknown): string | undefined {
  if (typeof category !== 'string') return undefined
  try {
    return sanitizeCategoryName(category)
  } catch {
    return undefined
  }
}

function normalizeExtensionKey(rawExt: string): string | undefined {
  const trimmed = rawExt.trim().toLowerCase()
  if (trimmed.length === 0 || hasOrganizerControlChars(trimmed)) return undefined
  const bare = trimmed.startsWith('.') ? trimmed.slice(1) : trimmed
  if (
    bare.length === 0
    || bare.length > MAX_EXTENSION_LENGTH
    || !VALID_EXTENSION_BARE_RE.test(bare)
  ) {
    return undefined
  }
  return `.${bare}`
}

function isReadonlyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function normalizeExclusionPattern(rawPattern: unknown): string | undefined {
  if (typeof rawPattern !== 'string') return undefined
  const trimmed = rawPattern.trim()
  if (
    trimmed.length === 0
    || trimmed.length > MAX_PATTERN_LENGTH
    || hasOrganizerControlChars(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

/**
 * Normalize and bound untrusted user organizer rules.
 * Caps each rule collection (`excludePatterns`, `extensionOverrides`, `keywordOverrides`) to at most
 * {@link MAX_ORGANIZE_USER_RULES} entries and drops invalid patterns, extensions, or category names
 * (validated via {@link sanitizeCategoryName}).
 * @param input - Optional raw user organizer rules.
 * @returns Safe, bounded, deduplicated rule set ready for evaluation.
 */
export function normalizeOrganizeUserRules(
  input: PetOrganizeUserRules | undefined,
): NormalizedOrganizeUserRules {
  const excludePatterns: string[] = []
  const seenPatterns = new Set<string>()
  const rawExcludePatterns: unknown = input?.excludePatterns
  if (isReadonlyArray(rawExcludePatterns)) {
    for (const rawPattern of rawExcludePatterns) {
      if (excludePatterns.length >= MAX_ORGANIZE_USER_RULES) break
      const pattern = normalizeExclusionPattern(rawPattern)
      if (pattern === undefined) continue
      const key = pattern.toLowerCase()
      if (seenPatterns.has(key)) continue
      seenPatterns.add(key)
      excludePatterns.push(pattern)
    }
  }

  const extensionOverrides: Record<string, string> = {}
  let extCount = 0
  const rawExtensions: unknown = input?.extensionOverrides
  if (typeof rawExtensions === 'object' && rawExtensions !== null && !Array.isArray(rawExtensions)) {
    const extRecord: Record<string, unknown> = { ...rawExtensions }
    for (const [rawExt, rawCategory] of Object.entries(extRecord)) {
      if (extCount >= MAX_ORGANIZE_USER_RULES) break
      if (FORBIDDEN_RECORD_KEYS.has(rawExt)) continue
      const extKey = normalizeExtensionKey(rawExt)
      if (extKey === undefined || Object.hasOwn(extensionOverrides, extKey)) continue
      const cleanCategory = trySanitizeCategoryName(rawCategory)
      if (cleanCategory === undefined) continue
      extensionOverrides[extKey] = cleanCategory
      extCount += 1
    }
  }

  const keywordOverrides: OrganizeKeywordRule[] = []
  const seenKeywords = new Set<string>()
  const rawKeywordOverrides: unknown = input?.keywordOverrides
  if (isReadonlyArray(rawKeywordOverrides)) {
    for (const rawRule of rawKeywordOverrides) {
      if (keywordOverrides.length >= MAX_ORGANIZE_USER_RULES) break
      if (typeof rawRule !== 'object' || rawRule === null || Array.isArray(rawRule)) continue
      const ruleRecord: Record<string, unknown> = { ...rawRule }
      const rawKeyword = ruleRecord['keyword']
      if (typeof rawKeyword !== 'string') continue
      const keyword = rawKeyword.trim()
      if (
        keyword.length === 0
        || keyword.length > MAX_KEYWORD_LENGTH
        || hasOrganizerControlChars(keyword)
      ) {
        continue
      }
      const key = keyword.toLowerCase()
      if (seenKeywords.has(key)) continue
      const cleanCategory = trySanitizeCategoryName(ruleRecord['category'])
      if (cleanCategory === undefined) continue
      seenKeywords.add(key)
      keywordOverrides.push({ keyword, category: cleanCategory })
    }
  }

  return {
    excludePatterns,
    extensionOverrides,
    keywordOverrides,
  }
}

/**
 * Match a lowercase string against a simple `*` / `?` glob pattern in polynomial time without RegExp
 * (strictly immune to catastrophic backtracking / ReDoS).
 */
function matchSimpleWildcard(value: string, pattern: string): boolean {
  let vi = 0
  let pi = 0
  let starIdx = -1
  let matchIdx = 0

  while (vi < value.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === value[vi])) {
      vi += 1
      pi += 1
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi
      matchIdx = vi
      pi += 1
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx += 1
      vi = matchIdx
    } else {
      return false
    }
  }

  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1
  }

  return pi === pattern.length
}

function normalizePosixForMatching(filePath: string): {
  readonly lowerPath: string
  readonly lowerBase: string
} {
  const posixPath = filePath.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const lastSlash = posixPath.lastIndexOf('/')
  const base = lastSlash >= 0 ? posixPath.slice(lastSlash + 1) : posixPath
  return {
    lowerPath: posixPath.toLowerCase(),
    lowerBase: base.toLowerCase(),
  }
}

/**
 * Find the first exclusion pattern matching `filePath` using safe simple wildcard (`*`, `?`)
 * or case-insensitive substring matching without compiling regular expressions.
 * @param filePath - Local file path to test against the exclusion whitelist.
 * @param patterns - Optional exclusion pattern list (bounded to {@link MAX_ORGANIZE_USER_RULES}).
 * @returns The first matched pattern string, or `undefined` when no pattern matches.
 */
export function findMatchingOrganizeExclusion(
  filePath: string,
  patterns: readonly string[] | undefined,
): string | undefined {
  const rawPatterns: unknown = patterns
  if (!isReadonlyArray(rawPatterns) || rawPatterns.length === 0) return undefined
  const { lowerPath, lowerBase } = normalizePosixForMatching(filePath)
  if (lowerBase.length === 0) return undefined

  let checked = 0
  for (const rawPattern of rawPatterns) {
    if (checked >= MAX_ORGANIZE_USER_RULES) break
    const pattern = normalizeExclusionPattern(rawPattern)
    if (pattern === undefined) continue
    checked += 1

    const hasPathSep = pattern.includes('/') || pattern.includes('\\')
    const hasWildcard = pattern.includes('*') || pattern.includes('?')

    if (hasPathSep) {
      const normPat = pattern.replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase()
      if (normPat.length === 0) continue
      if (hasWildcard) {
        const isRooted = normPat.startsWith('/') || /^[a-z]:\//u.test(normPat)
        if (
          matchSimpleWildcard(lowerPath, normPat)
          || (!isRooted && matchSimpleWildcard(lowerPath, `*/${normPat}`))
        ) {
          return pattern
        }
      } else if (lowerPath.includes(normPat)) {
        return pattern
      }
      continue
    }

    const lowerPat = pattern.toLowerCase()
    if (hasWildcard) {
      if (matchSimpleWildcard(lowerBase, lowerPat)) return pattern
    } else if (lowerBase.includes(lowerPat)) {
      return pattern
    }
  }

  return undefined
}

/**
 * Return whether `filePath` is excluded by any user-configured whitelist pattern.
 * @param filePath - Local file path to test against the exclusion whitelist.
 * @param patterns - Optional exclusion pattern list (`*`/`?` globs or case-insensitive substrings).
 * @returns `true` if `filePath` matches an exclusion pattern and must be skipped.
 */
export function matchesOrganizeExclusion(
  filePath: string,
  patterns: readonly string[] | undefined,
): boolean {
  return findMatchingOrganizeExclusion(filePath, patterns) !== undefined
}

/**
 * Apply validated user keyword and extension override rules to a sniffed file.
 * Precedence: `keywordOverrides` (more specific filename/excerpt match) run before
 * `extensionOverrides` (type-level extension mapping). Callers MUST enforce
 * `isRestrictedOrganizerPath` and exclusion whitelist checks before invoking this function.
 * @param sniff - Bounded local file sniff output.
 * @param rules - Optional user organizer rules (normalized defensively on entry).
 * @returns Matched custom category and rationale, or `undefined` to fall back to built-in rules.
 */
export function applyOrganizeUserRules(
  sniff: PetFileSniffResult,
  rules: PetOrganizeUserRules | undefined,
): OrganizeUserRuleMatch | undefined {
  if (rules === undefined) return undefined
  const normalized = normalizeOrganizeUserRules(rules)

  if (normalized.keywordOverrides.length > 0) {
    const haystack = `${sniff.name} ${sniff.excerpt ?? ''}`.toLowerCase()
    for (const rule of normalized.keywordOverrides) {
      if (haystack.includes(rule.keyword.toLowerCase())) {
        return {
          category: rule.category,
          reason: `匹配自定义关键词规则「${rule.keyword}」，归入「${rule.category}」`,
          matchedBy: 'keyword',
          ruleKey: rule.keyword,
        }
      }
    }
  }

  const extKey = normalizeExtensionKey(sniff.ext)
  if (extKey !== undefined && Object.hasOwn(normalized.extensionOverrides, extKey)) {
    const category = normalized.extensionOverrides[extKey]
    if (category !== undefined) {
      return {
        category,
        reason: `匹配自定义扩展名规则（${extKey}），归入「${category}」`,
        matchedBy: 'extension',
        ruleKey: extKey,
      }
    }
  }

  return undefined
}

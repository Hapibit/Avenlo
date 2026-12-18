/**
 * Linear-time ReDoS-safe workspace-relative glob normalization, compilation,
 * and bounded LRU / array-identity matcher caching for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/glob-engine
 */

import { toPosixSlashes } from './shared.ts'
import { PracticeError } from './types.ts'

const MAX_COMPILED_GLOB_CACHE = 512
const MAX_BRACE_EXPANSION_BRANCHES = 64

/**
 * Normalize and validate a single workspace-relative glob pattern.
 * @param raw - Raw glob string supplied by a caller.
 * @returns Canonical forward-slash glob stripped of redundant `./` or `/` prefixes.
 */
export function normalizeGlobPattern(raw: string): string {
  if (raw.includes('\0')) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: glob 规则不能包含空字符（NUL）')
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('!')) {
    throw new PracticeError('INVALID_BOUNDARY', `practice: glob 规则「${raw}」不支持前导 "!" 取反语法`)
  }
  const normalized = toPosixSlashes(trimmed)
    .replace(/^(?:\.\/)+/u, '')
    .replace(/^\/+/u, '')
    .replace(/\/{2,}/gu, '/')
    .replace(/\/+$/u, '')
  if (normalized.length === 0) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: glob 规则不能为空字符串')
  }
  const segments = normalized.split('/')
  if (segments.some(segment => segment === '..' || segment === '.')) {
    throw new PracticeError('INVALID_BOUNDARY', `practice: glob 规则「${raw}」不能包含上级或当前目录跳转片段`)
  }
  return normalized
}

/**
 * Normalize, validate, and deduplicate a list of glob patterns.
 * @param patterns - Optional raw glob list.
 * @param options - Validation options (`requiredNonEmpty` rejects empty lists).
 * @returns Deduplicated canonical glob list in first-seen order.
 */
export function normalizeGlobList(
  patterns: readonly string[] | undefined,
  options: { readonly requiredNonEmpty?: boolean } = {},
): string[] {
  const seen = new Set<string>()
  for (const item of patterns ?? []) {
    seen.add(normalizeGlobPattern(item))
  }
  const result = [...seen]
  if (options.requiredNonEmpty === true && result.length === 0) {
    throw new PracticeError('INVALID_BOUNDARY', 'practice: 开启 protected-core 至少需要一条有效的 protectedGlobs 规则')
  }
  return result
}

function escapeRegexChar(ch: string): string {
  return /[.+^$()|[\]\\{}]/u.test(ch) ? `\\${ch}` : ch
}

interface BraceGroupMatch {
  readonly closeIndex: number
  readonly parts: readonly string[]
}

function findMatchingBraceGroup(pattern: string, openIndex: number): BraceGroupMatch | null {
  if (pattern.charAt(openIndex) !== '{') return null
  const parts: string[] = []
  let partStart = openIndex + 1
  let depth = 1
  let hasTopLevelComma = false
  for (let i = openIndex + 1; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i)
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        if (!hasTopLevelComma) return null
        parts.push(pattern.slice(partStart, i))
        return { closeIndex: i, parts }
      }
    } else if (ch === ',' && depth === 1) {
      hasTopLevelComma = true
      parts.push(pattern.slice(partStart, i))
      partStart = i + 1
    }
  }
  return null
}

function cleanExpandedBranch(branch: string): string {
  return branch
    .replace(/\/{2,}/gu, '/')
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
}

function hasGlobstarInsideBraces(pattern: string): boolean {
  let depth = 0
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i)
    if (ch === '{') depth += 1
    else if (ch === '}') depth = Math.max(0, depth - 1)
    else if (depth > 0 && ch === '*' && pattern[i + 1] === '*') return true
  }
  return false
}

function collapseRedundantGlobStars(normalized: string): string {
  let prev = ''
  let collapsed = normalized
  while (collapsed !== prev) {
    prev = collapsed
    collapsed = collapsed
      .replace(/(?:^|\/)\*\*(?:\/\*\*)+(?=\/|$)/gu, match => (match.startsWith('/') ? '/**' : '**'))
      .replace(/(^|\/)\*\*\/((?:\*\/)+)\*\*(?=\/|$)/gu, '$1$2**')
  }
  if (collapsed.includes('***')) {
    collapsed = collapsed.replace(/\*{3,}/gu, '**')
  }
  return collapsed
}

function globSegmentBodyToRegex(pattern: string): string {
  let index = 0
  let out = ''
  while (index < pattern.length) {
    const ch = pattern.charAt(index)
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        const prevIsStartOrSlash = index === 0 || pattern[index - 1] === '/'
        const nextIndex = index + 2
        if (prevIsStartOrSlash && pattern[nextIndex] === '/') {
          out += '(?:[^/]+/)*'
          index += 3
          continue
        }
        if (prevIsStartOrSlash && nextIndex === pattern.length) {
          out = out.endsWith('/') ? `${out.slice(0, -1)}(?:/.*)?` : `${out}.*`
          index += 2
          continue
        }
        out += '.*'
        index += 2
        continue
      }
      out += '[^/]*'
      index += 1
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      index += 1
      continue
    }
    if (ch === '{') {
      const group = findMatchingBraceGroup(pattern, index)
      if (group !== null) {
        const alts = group.parts
          .map(part => globSegmentBodyToRegex(collapseRedundantGlobStars(part)))
          .join('|')
        out += `(?:${alts})`
        index = group.closeIndex + 1
        continue
      }
    }
    out += escapeRegexChar(ch)
    index += 1
  }
  return out
}

const compiledGlobCache = new Map<string, RegExp>()

/**
 * Compile a canonical workspace-relative glob into an anchored ReDoS-safe regular expression.
 * @param pattern - Normalized glob pattern from {@link normalizeGlobPattern}.
 * @param caseInsensitive - Whether matching ignores ASCII/Unicode case (defaults to `win32`).
 * @returns Compiled regular expression matching normalized relative paths.
 */
export function compileGlob(
  pattern: string,
  caseInsensitive: boolean = process.platform === 'win32',
): RegExp {
  const key = `${caseInsensitive ? 'i' : 's'}\0${pattern}`
  const cached = compiledGlobCache.get(key)
  if (cached !== undefined) {
    compiledGlobCache.delete(key)
    compiledGlobCache.set(key, cached)
    return cached
  }
  const normalized = normalizeGlobPattern(pattern)
  const collapsed = collapseRedundantGlobStars(normalized)
  const rawExpanded = expandRawFiniteBraces(collapsed)
  let regexBody: string
  if (
    rawExpanded !== null
    && (rawExpanded.some(branch => branch !== cleanExpandedBranch(branch)) || hasGlobstarInsideBraces(collapsed))
  ) {
    const cleaned = deduplicateNonEmptyBranches(rawExpanded)
    const onlyBranch = cleaned[0]
    if (cleaned.length === 0) {
      regexBody = '(?!)'
    } else if (cleaned.length === 1 && onlyBranch !== undefined) {
      regexBody = globSegmentBodyToRegex(onlyBranch)
    } else {
      regexBody = `(?:${cleaned.map(branch => globSegmentBodyToRegex(branch)).join('|')})`
    }
  } else {
    regexBody = globSegmentBodyToRegex(collapsed)
  }
  const compiled = new RegExp(`^${regexBody}$`, caseInsensitive ? 'iu' : 'u')
  if (compiledGlobCache.size >= MAX_COMPILED_GLOB_CACHE) {
    const oldest = compiledGlobCache.keys().next().value
    if (oldest !== undefined) compiledGlobCache.delete(oldest)
  }
  compiledGlobCache.set(key, compiled)
  return compiled
}

type CompiledSegment =
  | { readonly kind: 'globstar' }
  | { readonly kind: 'literal'; readonly expected: string }
  | { readonly kind: 'suffix'; readonly suffix: string; readonly minLen: number }
  | { readonly kind: 'prefix'; readonly prefix: string; readonly minLen: number }
  | { readonly kind: 'regex'; readonly regex: RegExp }

type BranchMatcher =
  | { readonly kind: 'exact'; readonly expected: string }
  | { readonly kind: 'prefix-dir'; readonly dir: string; readonly dirSlash: string }
  | { readonly kind: 'any-suffix'; readonly suffix: string; readonly minBasenameLen: number }
  | { readonly kind: 'any-basename'; readonly basename: string }
  | {
    readonly kind: 'segments'
    readonly segments: readonly CompiledSegment[]
    readonly requiredIncludes: readonly string[]
    readonly lastSuffix: string | undefined
  }
  | { readonly kind: 'regex'; readonly regex: RegExp }

function hasInlineDoubleStar(branch: string): boolean {
  for (const part of branch.split('/')) {
    if (part.includes('**') && part !== '**') return true
  }
  return false
}

function compileSingleSegment(rawSegment: string, caseInsensitive: boolean): CompiledSegment {
  if (rawSegment === '**') return { kind: 'globstar' }
  const cased = caseInsensitive ? rawSegment.toLowerCase() : rawSegment
  if (!cased.includes('*') && !cased.includes('?')) {
    return { kind: 'literal', expected: cased }
  }
  const firstStar = cased.indexOf('*')
  const secondStar = cased.indexOf('*', firstStar + 1)
  if (!cased.includes('?') && firstStar !== -1 && secondStar === -1) {
    if (firstStar === 0) {
      const suffix = cased.slice(1)
      return { kind: 'suffix', suffix, minLen: suffix.length }
    }
    if (firstStar === cased.length - 1) {
      const prefix = cased.slice(0, -1)
      return { kind: 'prefix', prefix, minLen: prefix.length }
    }
  }
  let body = ''
  for (let i = 0; i < rawSegment.length; i += 1) {
    const ch = rawSegment.charAt(i)
    if (ch === '*') {
      while (i + 1 < rawSegment.length && rawSegment.charAt(i + 1) === '*') i += 1
      body += '[^/]*'
    } else if (ch === '?') {
      body += '[^/]'
    } else {
      body += escapeRegexChar(ch)
    }
  }
  return { kind: 'regex', regex: new RegExp(`^${body}$`, caseInsensitive ? 'iu' : 'u') }
}

function matchSingleSegment(seg: CompiledSegment, rawValue: string, casedValue: string): boolean {
  switch (seg.kind) {
    case 'literal':
      return casedValue === seg.expected
    case 'suffix':
      return casedValue.length >= seg.minLen && casedValue.endsWith(seg.suffix)
    case 'prefix':
      return casedValue.length >= seg.minLen && casedValue.startsWith(seg.prefix)
    case 'regex':
      return seg.regex.test(rawValue)
    case 'globstar':
      return true
  }
}

const DP_SCRATCH_CAP = 128
const dpScratchA = new Uint8Array(DP_SCRATCH_CAP)
const dpScratchB = new Uint8Array(DP_SCRATCH_CAP)

function matchSegmentPlan(
  planSegs: readonly CompiledSegment[],
  pathSegs: readonly string[],
  casedPathSegs: readonly string[],
): boolean {
  const pLen = planSegs.length
  const needed = pLen + 1
  let dp = needed <= DP_SCRATCH_CAP ? dpScratchA : new Uint8Array(needed)
  let nextDp = needed <= DP_SCRATCH_CAP ? dpScratchB : new Uint8Array(needed)
  dp.fill(0, 0, needed)
  dp[0] = 1
  for (let j = 0; j < pLen; j += 1) {
    if (planSegs[j]?.kind === 'globstar' && dp[j] === 1) {
      dp[j + 1] = 1
    }
  }
  for (let i = 0; i < pathSegs.length; i += 1) {
    const rawSeg = pathSegs[i] ?? ''
    const casedSeg = casedPathSegs[i] ?? rawSeg
    nextDp.fill(0, 0, needed)
    for (let j = 0; j < pLen; j += 1) {
      const pat = planSegs[j]
      if (pat === undefined) continue
      if (pat.kind === 'globstar') {
        if (dp[j] === 1 || dp[j + 1] === 1) nextDp[j + 1] = 1
      } else if (dp[j] === 1 && matchSingleSegment(pat, rawSeg, casedSeg)) {
        nextDp[j + 1] = 1
      }
    }
    for (let j = 0; j < pLen; j += 1) {
      if (planSegs[j]?.kind === 'globstar' && nextDp[j] === 1) {
        nextDp[j + 1] = 1
      }
    }
    const tmp = dp
    dp = nextDp
    nextDp = tmp
  }
  return dp[pLen] === 1
}

function expandRawFiniteBraces(pattern: string): string[] | null {
  let branches: string[] = [pattern]
  for (let pass = 0; pass < 16; pass += 1) {
    let expandedAny = false
    const next: string[] = []
    for (const item of branches) {
      let openIdx = -1
      let matchedGroup: BraceGroupMatch | null = null
      let searchFrom = 0
      while (searchFrom < item.length) {
        const open = item.indexOf('{', searchFrom)
        if (open === -1) break
        const group = findMatchingBraceGroup(item, open)
        if (group !== null) {
          openIdx = open
          matchedGroup = group
          break
        }
        searchFrom = open + 1
      }
      if (openIdx === -1 || matchedGroup === null) {
        next.push(item)
        if (next.length > MAX_BRACE_EXPANSION_BRANCHES) return null
        continue
      }
      expandedAny = true
      const prefix = item.slice(0, openIdx)
      const suffix = item.slice(matchedGroup.closeIndex + 1)
      for (const alt of matchedGroup.parts) {
        next.push(`${prefix}${alt}${suffix}`)
        if (next.length > MAX_BRACE_EXPANSION_BRANCHES) return null
      }
    }
    branches = next
    if (!expandedAny) return branches
  }
  return null
}

function deduplicateNonEmptyBranches(rawBranches: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const rawBranch of rawBranches) {
    const cleaned = collapseRedundantGlobStars(cleanExpandedBranch(rawBranch))
    if (cleaned.length > 0) seen.add(cleaned)
  }
  return [...seen]
}

function expandFiniteBraces(pattern: string): string[] | null {
  const rawBranches = expandRawFiniteBraces(pattern)
  if (rawBranches === null) return null
  return deduplicateNonEmptyBranches(rawBranches)
}

function compileBranchMatcher(branch: string, caseInsensitive: boolean): BranchMatcher {
  const collapsed = collapseRedundantGlobStars(branch)
  if (hasInlineDoubleStar(collapsed)) {
    return { kind: 'regex', regex: compileGlob(collapsed, caseInsensitive) }
  }
  const cased = caseInsensitive ? collapsed.toLowerCase() : collapsed
  if (!cased.includes('*') && !cased.includes('?')) {
    return { kind: 'exact', expected: cased }
  }
  if (cased.endsWith('/**')) {
    const dir = cased.slice(0, -3)
    if (!dir.includes('*') && !dir.includes('?')) {
      return { kind: 'prefix-dir', dir, dirSlash: `${dir}/` }
    }
  }
  if (cased.startsWith('**/')) {
    const tail = cased.slice(3)
    if (!tail.includes('/') && !tail.includes('?')) {
      if (!tail.includes('*')) {
        return { kind: 'any-basename', basename: tail }
      }
      const firstStar = tail.indexOf('*')
      if (firstStar === 0 && tail.indexOf('*', 1) === -1) {
        const suffix = tail.slice(1)
        return { kind: 'any-suffix', suffix, minBasenameLen: suffix.length }
      }
    }
  }
  const segs = collapsed.split('/').map(seg => compileSingleSegment(seg, caseInsensitive))
  const requiredIncludes: string[] = []
  for (const seg of segs) {
    if (seg.kind === 'literal') requiredIncludes.push(seg.expected)
  }
  const lastSeg = segs[segs.length - 1]
  const lastSuffix = lastSeg?.kind === 'suffix'
    ? lastSeg.suffix
    : lastSeg?.kind === 'literal'
      ? lastSeg.expected
      : undefined
  return { kind: 'segments', segments: segs, requiredIncludes, lastSuffix }
}

interface CompiledGlobEntry {
  readonly rawPattern: string
  readonly branches: readonly BranchMatcher[]
}

const compiledMatcherCache = new Map<string, CompiledGlobEntry>()
const compiledGlobListCache = new WeakMap<readonly string[], {
  readonly caseInsensitive: boolean
  readonly snapshot: readonly string[]
  readonly matchers: readonly CompiledGlobEntry[]
}>()

function getCompiledGlobEntry(rawPattern: string, caseInsensitive: boolean): CompiledGlobEntry {
  const key = `${caseInsensitive ? 'i' : 's'}\0${rawPattern}`
  const cached = compiledMatcherCache.get(key)
  if (cached !== undefined) {
    compiledMatcherCache.delete(key)
    compiledMatcherCache.set(key, cached)
    return cached
  }
  const normalized = normalizeGlobPattern(rawPattern)
  const expanded = expandFiniteBraces(collapseRedundantGlobStars(normalized))
  const branches: readonly BranchMatcher[] = expanded === null
    ? [{ kind: 'regex', regex: compileGlob(normalized, caseInsensitive) }]
    : expanded.map(branch => compileBranchMatcher(branch, caseInsensitive))
  const entry: CompiledGlobEntry = { rawPattern, branches }
  if (compiledMatcherCache.size >= MAX_COMPILED_GLOB_CACHE) {
    const oldest = compiledMatcherCache.keys().next().value
    if (oldest !== undefined) compiledMatcherCache.delete(oldest)
  }
  compiledMatcherCache.set(key, entry)
  return entry
}

function getCompiledGlobList(globs: readonly string[], caseInsensitive: boolean): readonly CompiledGlobEntry[] {
  const cached = compiledGlobListCache.get(globs)
  if (cached !== undefined && cached.caseInsensitive === caseInsensitive && cached.snapshot.length === globs.length) {
    let same = true
    for (let i = 0; i < globs.length; i += 1) {
      if (cached.snapshot[i] !== globs[i]) {
        same = false
        break
      }
    }
    if (same) return cached.matchers
  }
  const matchers = globs.map(glob => getCompiledGlobEntry(glob, caseInsensitive))
  compiledGlobListCache.set(globs, {
    caseInsensitive,
    snapshot: [...globs],
    matchers,
  })
  return matchers
}

function cleanRelativeMatchPath(relativePath: string): string {
  const len = relativePath.length
  if (len === 0) return ''
  const firstCode = relativePath.charCodeAt(0)
  const lastCode = relativePath.charCodeAt(len - 1)
  if (
    !relativePath.includes('\\')
    && !relativePath.includes('//')
    && !relativePath.includes('.')
    && firstCode !== 47
    && lastCode !== 47
  ) {
    return relativePath
  }
  let normalized = relativePath.includes('\\') ? toPosixSlashes(relativePath) : relativePath
  if (normalized.includes('//')) {
    normalized = normalized.replace(/\/{2,}/gu, '/')
  }
  if (
    normalized.includes('/./')
    || normalized.startsWith('./')
    || normalized.endsWith('/.')
    || normalized === '.'
  ) {
    normalized = normalized
      .split('/')
      .filter(seg => seg.length > 0 && seg !== '.')
      .join('/')
  }
  if (normalized.length === 0) return ''
  return normalized.charCodeAt(0) === 47 || normalized.charCodeAt(normalized.length - 1) === 47
    ? normalized.replace(/^\/+/u, '').replace(/\/+$/u, '')
    : normalized
}

/**
 * Test whether a normalized relative path matches at least one glob pattern in guaranteed linear time
 * across arbitrary nested globstars (`**`) and cached pattern lists.
 * @param relativePath - Forward-slash workspace-relative path.
 * @param globs - Normalized glob patterns.
 * @returns The first matched glob pattern, or `undefined` when none match.
 */
export function findMatchingGlob(
  relativePath: string,
  globs: readonly string[],
): string | undefined {
  if (globs.length === 0) return undefined
  const clean = cleanRelativeMatchPath(relativePath)
  if (clean.length === 0) return undefined

  const caseInsensitive = process.platform === 'win32'
  const entries = getCompiledGlobList(globs, caseInsensitive)
  const casedClean = caseInsensitive ? clean.toLowerCase() : clean
  let lastSlash = -2
  let pathSegs: readonly string[] | undefined
  let casedPathSegs: readonly string[] | undefined

  for (const entry of entries) {
    for (const branch of entry.branches) {
      switch (branch.kind) {
        case 'exact':
          if (casedClean === branch.expected) return entry.rawPattern
          break
        case 'prefix-dir':
          if (casedClean === branch.dir || casedClean.startsWith(branch.dirSlash)) return entry.rawPattern
          break
        case 'any-basename': {
          if (lastSlash === -2) lastSlash = casedClean.lastIndexOf('/')
          const base = lastSlash === -1 ? casedClean : casedClean.slice(lastSlash + 1)
          if (base === branch.basename) return entry.rawPattern
          break
        }
        case 'any-suffix': {
          if (lastSlash === -2) lastSlash = casedClean.lastIndexOf('/')
          const baseLen = casedClean.length - (lastSlash + 1)
          if (baseLen >= branch.minBasenameLen && casedClean.endsWith(branch.suffix)) return entry.rawPattern
          break
        }
        case 'segments': {
          if (branch.lastSuffix !== undefined && !casedClean.endsWith(branch.lastSuffix)) break
          let hasLiterals = true
          for (const req of branch.requiredIncludes) {
            if (!casedClean.includes(req)) {
              hasLiterals = false
              break
            }
          }
          if (!hasLiterals) break
          if (pathSegs === undefined) {
            pathSegs = clean.split('/')
            casedPathSegs = caseInsensitive ? casedClean.split('/') : pathSegs
          }
          if (matchSegmentPlan(branch.segments, pathSegs, casedPathSegs ?? pathSegs)) return entry.rawPattern
          break
        }
        case 'regex':
          if (branch.regex.test(clean)) return entry.rawPattern
          break
      }
    }
  }
  return undefined
}

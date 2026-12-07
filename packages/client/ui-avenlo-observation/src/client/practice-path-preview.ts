/**
 * Pure, ReDoS-safe workspace-relative path glob preview matcher for Practice Guard.
 * Uses an iterative tokenized dynamic-programming matcher (`O(pattern * path)` time,
 * `O(path)` space) with zero `RegExp` backtracking.
 * @module @deepseek-ai/dsh-client-ui-avenlo-observation/client/practice-path-preview
 */

/** Evaluation verdict for a user-typed workspace-relative path against Practice Guard rules. */
export type PracticePathVerdict = 'protected' | 'allowed-override' | 'unprotected' | 'empty'

/** Detailed preview outcome including normalized path and matched rule when applicable. */
export interface PracticePathPreviewResult {
  /** Evaluated protection status for the candidate path. */
  readonly verdict: PracticePathVerdict
  /** Forward-slash normalized workspace-relative path, or `""` when blank. */
  readonly normalizedPath: string
  /** First matching protected or allow glob rule that determined the verdict, when applicable. */
  readonly matchedRule?: string
}

/** Optional matching behavior flags for {@link matchPracticeGlob} and preview evaluators. */
export interface PracticePathMatchOptions {
  /** Match characters case-insensitively when `true` (defaults to `false`). */
  readonly caseInsensitive?: boolean
}

type GlobToken =
  | { readonly kind: 'any-segment-prefix' }
  | { readonly kind: 'any-suffix' }
  | { readonly kind: 'double-star' }
  | { readonly kind: 'single-star' }
  | { readonly kind: 'question' }
  | { readonly kind: 'literal'; readonly ch: string }

function collapseSlashes(input: string): string {
  let out = ''
  let prevSlash = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i)
    if (ch === '/') {
      if (!prevSlash) out += '/'
      prevSlash = true
    } else {
      out += ch
      prevSlash = false
    }
  }
  return out
}

/**
 * Normalize a raw workspace-relative path or glob using POSIX forward slashes.
 * Converts Windows `\` separators to `/`, collapses duplicate slashes, and strips
 * redundant leading `./` or `/` and trailing `/` segments.
 * @param raw - User-typed relative path or glob pattern.
 * @returns Canonical forward-slash path, or `""` when empty or containing NUL bytes.
 */
export function normalizePracticeRelativePath(raw: string): string {
  if (raw.includes('\0')) return ''
  let normalized = collapseSlashes(raw.trim().replaceAll('\\', '/'))
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    if (normalized.startsWith('./')) normalized = normalized.slice(2)
    else normalized = normalized.slice(1)
  }
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  if (normalized === '.') return ''
  return normalized
}

function normalizePracticeGlob(raw: string): string | undefined {
  const normalized = normalizePracticeRelativePath(raw)
  if (normalized.length === 0) return undefined
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return undefined
  }
  return normalized
}

function collapseRedundantDoubleStars(pattern: string): string {
  let collapsed = pattern
  while (collapsed.includes('/**/**/')) {
    collapsed = collapsed.replaceAll('/**/**/', '/**/')
  }
  while (collapsed.startsWith('**/**/')) {
    collapsed = collapsed.slice(3)
  }
  while (collapsed.endsWith('/**/**')) {
    collapsed = collapsed.slice(0, -3)
  }
  while (collapsed === '**/**') {
    collapsed = '**'
  }
  return collapsed
}

function tokenizeGlob(pattern: string): readonly GlobToken[] {
  const collapsed = collapseRedundantDoubleStars(pattern)
  const tokens: GlobToken[] = []
  let index = 0
  while (index < collapsed.length) {
    const ch = collapsed.charAt(index)
    if (ch === '*' && collapsed.charAt(index + 1) === '*') {
      const prevIsStartOrSlash = index === 0 || collapsed.charAt(index - 1) === '/'
      const nextIndex = index + 2
      if (prevIsStartOrSlash && collapsed.charAt(nextIndex) === '/') {
        const last = tokens[tokens.length - 1]
        if (last?.kind !== 'any-segment-prefix') {
          tokens.push({ kind: 'any-segment-prefix' })
        }
        index += 3
        continue
      }
      if (prevIsStartOrSlash && nextIndex === collapsed.length) {
        const last = tokens[tokens.length - 1]
        if (last !== undefined && last.kind === 'literal' && last.ch === '/') {
          tokens.pop()
          tokens.push({ kind: 'any-suffix' })
        } else if (last?.kind !== 'double-star') {
          tokens.push({ kind: 'double-star' })
        }
        index += 2
        continue
      }
      const last = tokens[tokens.length - 1]
      if (last?.kind !== 'double-star') {
        tokens.push({ kind: 'double-star' })
      }
      index += 2
      continue
    }
    if (ch === '*') {
      const last = tokens[tokens.length - 1]
      if (last?.kind !== 'single-star') {
        tokens.push({ kind: 'single-star' })
      }
      index += 1
      continue
    }
    if (ch === '?') {
      tokens.push({ kind: 'question' })
      index += 1
      continue
    }
    tokens.push({ kind: 'literal', ch })
    index += 1
  }
  return tokens
}

/**
 * Match a workspace-relative path against a single glob supporting `**`, `*`, and `?`
 * without regular expressions or backtracking.
 * @param pattern - Raw glob rule (Windows `\` separators are normalized to `/`).
 * @param candidatePath - Raw candidate relative path (Windows `\` separators are normalized to `/`).
 * @param options - Optional matching flags such as `caseInsensitive`.
 * @returns `true` when the normalized candidate path matches the normalized glob pattern.
 */
export function matchPracticeGlob(
  pattern: string,
  candidatePath: string,
  options: PracticePathMatchOptions = {},
): boolean {
  const normalizedPattern = normalizePracticeGlob(pattern)
  const normalizedPath = normalizePracticeRelativePath(candidatePath)
  if (normalizedPattern === undefined || normalizedPath.length === 0) return false

  const effectivePattern = options.caseInsensitive === true ? normalizedPattern.toLowerCase() : normalizedPattern
  const effectivePath = options.caseInsensitive === true ? normalizedPath.toLowerCase() : normalizedPath
  const tokens = tokenizeGlob(effectivePattern)
  const pathLength = effectivePath.length

  let dp = new Array<boolean>(pathLength + 1).fill(false)
  dp[0] = true

  for (const token of tokens) {
    const next = new Array<boolean>(pathLength + 1).fill(false)
    switch (token.kind) {
      case 'literal': {
        for (let j = 0; j < pathLength; j += 1) {
          if (dp[j] === true && effectivePath.charAt(j) === token.ch) {
            next[j + 1] = true
          }
        }
        break
      }
      case 'question': {
        for (let j = 0; j < pathLength; j += 1) {
          if (dp[j] === true && effectivePath.charAt(j) !== '/') {
            next[j + 1] = true
          }
        }
        break
      }
      case 'single-star': {
        for (let j = 0; j <= pathLength; j += 1) {
          if (dp[j] === true) {
            next[j] = true
          }
          if (j > 0 && next[j - 1] === true && effectivePath.charAt(j - 1) !== '/') {
            next[j] = true
          }
        }
        break
      }
      case 'double-star': {
        let reachable = false
        for (let j = 0; j <= pathLength; j += 1) {
          if (dp[j] === true) reachable = true
          if (reachable) next[j] = true
        }
        break
      }
      case 'any-segment-prefix': {
        let seen = false
        for (let j = 0; j <= pathLength; j += 1) {
          if (dp[j] === true) {
            next[j] = true
            seen = true
          }
          if (seen && j > 0 && effectivePath.charAt(j - 1) === '/') {
            next[j] = true
          }
        }
        break
      }
      case 'any-suffix': {
        let slashOpen = false
        for (let j = 0; j <= pathLength; j += 1) {
          if (dp[j] === true) next[j] = true
          if (slashOpen) next[j] = true
          if (dp[j] === true && j < pathLength && effectivePath.charAt(j) === '/') {
            slashOpen = true
          }
        }
        break
      }
    }
    dp = next
  }

  return dp[pathLength] === true
}

/**
 * Preview whether a user-typed relative path would be blocked by `protectedPaths`, explicitly
 * allowed via `allowPaths` override, unprotected, or empty, returning the first matched rule.
 * @param candidatePath - Raw workspace-relative path typed by the user.
 * @param protectedPaths - List of protected glob patterns.
 * @param allowPaths - Optional list of allow-override glob patterns evaluated when protected.
 * @param options - Optional matching flags such as `caseInsensitive`.
 * @returns Structured preview result with `verdict`, `normalizedPath`, and optional `matchedRule`.
 */
export function previewPracticePathProtection(
  candidatePath: string,
  protectedPaths: readonly string[],
  allowPaths: readonly string[] = [],
  options: PracticePathMatchOptions = {},
): PracticePathPreviewResult {
  const normalizedPath = normalizePracticeRelativePath(candidatePath)
  if (normalizedPath.length === 0) {
    return { verdict: 'empty', normalizedPath: '' }
  }

  let matchedProtected: string | undefined
  for (const rule of protectedPaths) {
    if (matchPracticeGlob(rule, normalizedPath, options)) {
      matchedProtected = rule.trim()
      break
    }
  }
  if (matchedProtected === undefined) {
    return { verdict: 'unprotected', normalizedPath }
  }

  for (const rule of allowPaths) {
    if (matchPracticeGlob(rule, normalizedPath, options)) {
      return { verdict: 'allowed-override', normalizedPath, matchedRule: rule.trim() }
    }
  }

  return { verdict: 'protected', normalizedPath, matchedRule: matchedProtected }
}

/**
 * Evaluate a user-typed relative path against `(protectedPaths, allowPaths)` and return its protection verdict.
 * @param candidatePath - Raw workspace-relative path typed by the user.
 * @param protectedPaths - List of protected glob patterns.
 * @param allowPaths - Optional list of allow-override glob patterns evaluated when protected.
 * @param options - Optional matching flags such as `caseInsensitive`.
 * @returns `'protected'`, `'allowed-override'`, `'unprotected'`, or `'empty'`.
 */
export function evaluatePracticePathProtection(
  candidatePath: string,
  protectedPaths: readonly string[],
  allowPaths: readonly string[] = [],
  options: PracticePathMatchOptions = {},
): PracticePathVerdict {
  return previewPracticePathProtection(candidatePath, protectedPaths, allowPaths, options).verdict
}

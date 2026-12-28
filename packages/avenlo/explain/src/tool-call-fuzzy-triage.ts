/**
 * Pure malformed-JSON syntax triage and synonym/fuzzy parameter & enum matchers
 * for `@deepseek-ai/dsh-avenlo-explain` tool-call diagnostics.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-call-fuzzy-triage
 */

import { boundedDamerauLevenshtein, isPlainRecord } from './tool-deferral-search.ts'

const PARAMETER_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['query', 'q', 'keyword', 'keywords', 'search', 'term'],
  ['path', 'file_path', 'filepath', 'file', 'target_file', 'filename', 'doc_path'],
  ['limit', 'top_k', 'topk', 'max_results', 'count', 'size'],
  ['text', 'content', 'body', 'message', 'fact'],
  ['replaces', 'replace_id', 'target_id', 'old_id'],
  ['document_id', 'doc_id', 'docid'],
  ['chunk_id', 'chunkid'],
  ['node_id', 'nodeid'],
  ['skill_id', 'skillid'],
  ['pet_id', 'petid'],
  ['element_id', 'elementid', 'selector'],
  ['expected_hash', 'expectedhash', 'sha256', 'hash'],
  ['expected_updated_at', 'expectedupdatedat', 'updated_at', 'version'],
  ['source_seq', 'sourceseq', 'seq'],
  ['summary_only', 'summaryonly'],
  ['cross_workspace', 'crossworkspace'],
  ['preferredheight', 'preferred_height', 'height'],
  ['protectedglobs', 'protected_globs', 'protected_files', 'globs'],
  ['allowglobs', 'allow_globs', 'allowed_globs'],
  ['pattern', 'regex', 'regexp'],
  ['offset', 'start_line', 'startline'],
  ['url', 'uri', 'href', 'link'],
  ['command', 'cmd'],
]

const ENUM_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['add', 'create', 'new', 'insert', 'append'],
  ['remove', 'delete', 'del', 'rm', 'drop'],
  ['update', 'edit', 'modify', 'patch', 'change', 'set'],
  ['get', 'read', 'view', 'show', 'fetch', 'inspect', 'status'],
  ['list', 'ls', 'all', 'browse', 'index'],
  ['write', 'save', 'put'],
  ['accept', 'approve', 'confirm', 'ok', 'yes'],
  ['dismiss', 'reject', 'cancel', 'decline', 'no'],
  ['click', 'tap', 'press'],
  ['double_click', 'dblclick', 'doubleclick'],
  ['type_text', 'type', 'input', 'write_text'],
  ['press_key', 'key', 'keypress'],
  ['hotkey', 'shortcut', 'combo'],
]

function buildPairLookup(groups: readonly (readonly string[])[]): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, Set<string>>()
  for (const group of groups) {
    const normalized = group.map(compactKey)
    for (const key of normalized) {
      let bucket = map.get(key)
      if (bucket === undefined) {
        bucket = new Set<string>()
        map.set(key, bucket)
      }
      for (const peer of normalized) {
        if (peer !== key) bucket.add(peer)
      }
    }
  }
  return map
}

/**
 * Collapse case and `_`/`-`/whitespace separators for canonical parameter/enum comparison.
 * @param name - Raw parameter or enum token to normalize.
 * @returns Lowercased alphanumeric-only key.
 */
export function compactKey(name: string): string {
  return name.trim().toLowerCase().replaceAll(/[^a-z0-9]+/gu, '')
}

const PARAMETER_SYNONYM_MAP = buildPairLookup(PARAMETER_SYNONYM_GROUPS)
const ENUM_SYNONYM_MAP = buildPairLookup(ENUM_SYNONYM_GROUPS)

/** Return `true` when `value` trims to a valid JSON-encoded plain object string. */
export function looksLikeJsonObjectString(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    return isPlainRecord(JSON.parse(trimmed))
  } catch {
    return false
  }
}

/** Brace/bracket balance and string-escape scan result for a JSON object substring. */
export interface JsonObjectScanResult {
  readonly endIndex: number
  readonly curlyBalance: number
  readonly squareBalance: number
  readonly inString: boolean
  readonly hasRawNewlineInString: boolean
}

/** Scan a JSON object substring starting at `startIdx`, tracking brace/bracket depth and string escapes. */
export function scanJsonObjectFrom(text: string, startIdx: number): JsonObjectScanResult {
  let curlyBalance = 0, squareBalance = 0, inString = false, escaped = false, hasRawNewlineInString = false, endIndex = -1
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      else if (ch === '\n' || ch === '\r') hasRawNewlineInString = true
    } else if (ch === '"') inString = true
    else if (ch === '{') curlyBalance += 1
    else if (ch === '}') {
      curlyBalance -= 1
      if (curlyBalance === 0 && squareBalance === 0) {
        endIndex = i
        break
      }
    } else if (ch === '[') squareBalance += 1
    else if (ch === ']') squareBalance -= 1
  }
  return { endIndex, curlyBalance, squareBalance, inString, hasRawNewlineInString }
}

/**
 * Diagnose why raw string tool arguments failed `JSON.parse` (e.g. markdown fence,
 * trailing comma, single quotes, double-encoded JSON, concatenated objects / leading or trailing text,
 * unbalanced braces/brackets, or unescaped control newlines) without mutating anything.
 * @param raw - Raw unparsed tool argument string received from the model.
 * @returns Up to three concise syntax-repair hints.
 */
export function diagnoseMalformedJsonArgs(raw: string): readonly string[] {
  const trimmed = raw.trim()
  const hints: string[] = []
  if (trimmed.length === 0) {
    hints.push('Arguments payload was empty text; pass a valid JSON object (e.g. `{}`).')
    return hints
  }

  const hasCodeFence = /^```/u.test(trimmed) || trimmed.includes('```')
  if (hasCodeFence) {
    hints.push('Remove Markdown code fences (```json ... ```) and pass raw JSON object arguments directly.')
  }

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'string') {
      if (looksLikeJsonObjectString(parsed)) {
        hints.push('Arguments were double-encoded as a JSON string; pass the JSON object directly without outer quotes/escaping.')
        return hints
      }
      hints.push('Arguments parsed as a plain string instead of a JSON object `{...}`.')
      return hints
    }
    if (Array.isArray(parsed)) {
      hints.push('Arguments must be a JSON object `{...}`, not a JSON array `[...]`.')
      return hints
    }
    if (isPlainRecord(parsed)) {
      hints.push('Arguments arrived as a JSON-encoded string (double-encoded JSON); pass the JSON object directly without outer quotes/escaping.')
      return hints
    }
    const kindLabel = parsed === null ? 'null' : typeof parsed
    hints.push(`Arguments parsed as ${kindLabel} instead of a JSON object \`{...}\`.`)
    return hints
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error)
    if (/,\s*[}\]]/u.test(trimmed)) {
      hints.push('JSON syntax error: remove trailing comma before `}` or `]`.')
    }
    if (/\{\s*'[^']+'\s*:/u.test(trimmed) || /,\s*'[^']+'\s*:/u.test(trimmed)) {
      hints.push('JSON syntax error: use double quotes (`"key"`) instead of single quotes (`\'key\'`).')
    }

    const startsWithObject = trimmed.startsWith('{')
    const firstBrace = !startsWithObject && !trimmed.startsWith('[') && !trimmed.startsWith('"')
      ? trimmed.indexOf('{')
      : -1
    const leadingBeforeBrace = firstBrace > 0 ? trimmed.slice(0, firstBrace).trim() : ''
    const hasLeadingProse = firstBrace > 0 && !hasCodeFence && !/^[}\]\s]+$/u.test(leadingBeforeBrace)
    const scanStart = hasLeadingProse ? firstBrace : 0
    const scan = scanJsonObjectFrom(trimmed, scanStart)

    if (hasLeadingProse) {
      hints.push('JSON syntax error: pass a single RFC 8259 JSON object per tool call with no leading or trailing text.')
    } else if (startsWithObject && scan.endIndex !== -1 && scan.endIndex < trimmed.length - 1) {
      const trailingAfterFirstObject = trimmed.slice(scan.endIndex + 1).trim()
      if (/^[}\]\s]+$/u.test(trailingAfterFirstObject)) {
        hints.push('JSON syntax error: extra closing `}` or `]` in arguments.')
      } else if (trailingAfterFirstObject.length > 0 && !(hasCodeFence && /^`+$/u.test(trailingAfterFirstObject))) {
        hints.push('JSON syntax error: pass a single RFC 8259 JSON object per tool call with no concatenated objects or trailing text.')
      }
    }
    if (scan.hasRawNewlineInString) {
      hints.push('JSON syntax error: escape literal newlines inside strings as `\\n`.')
    }
    if (scan.inString) {
      hints.push('JSON syntax error: unclosed string literal (arguments may have been truncated).')
    } else if (scan.curlyBalance > 0 || scan.squareBalance > 0) {
      hints.push('JSON syntax error: unclosed `{` or `[` (arguments appear truncated; shorten payload or split into smaller steps).')
    } else if (scan.curlyBalance < 0 || scan.squareBalance < 0) {
      hints.push('JSON syntax error: extra closing `}` or `]` in arguments.')
    }

    if (hints.length === 0) {
      hints.push(`Arguments failed JSON parsing (${msg.slice(0, 120)}); resend a valid RFC 8259 JSON object.`)
    }
  }
  return hints.slice(0, 3)
}

/**
 * Resolve the closest declared schema parameter name for an unrecognized key
 * using exact separator-insensitive normalization (camelCase <-> snake_case),
 * synonym lookup, and bounded Damerau-Levenshtein distance <= 2.
 * @param unknownKey - Unrecognized parameter name supplied by the caller.
 * @param declaredKeys - Canonical parameter names declared by the schema.
 * @param missingRequired - Currently missing required keys given tie-break priority.
 * @returns Closest declared parameter name, or `undefined` if no high-confidence match exists.
 */
export function findClosestParameterName(
  unknownKey: string,
  declaredKeys: readonly string[],
  missingRequired: readonly string[] = [],
): string | undefined {
  const unknownCompact = compactKey(unknownKey)
  if (unknownCompact.length === 0 || declaredKeys.length === 0) return undefined
  const missingSet = new Set(missingRequired)

  // Pass 1: exact camelCase/snake_case/case-insensitive match.
  for (const key of declaredKeys) {
    if (compactKey(key) === unknownCompact) return key
  }

  // Pass 2: high-precision synonym match (prioritize missing required fields).
  const synonyms = PARAMETER_SYNONYM_MAP.get(unknownCompact)
  if (synonyms !== undefined) {
    const missingSyn = declaredKeys.find(key => missingSet.has(key) && synonyms.has(compactKey(key)))
    if (missingSyn !== undefined) return missingSyn
    const anySyn = declaredKeys.find(key => synonyms.has(compactKey(key)))
    if (anySyn !== undefined) return anySyn
  }

  // Pass 3: bounded edit distance <= 2 (strict guard against short-word false positives).
  let bestKey: string | undefined
  let bestScore = Number.POSITIVE_INFINITY
  const maxDist = unknownCompact.length <= 4 ? 1 : 2
  for (const key of declaredKeys) {
    const candidateCompact = compactKey(key)
    if (candidateCompact.length < 3 || unknownCompact.length < 3) continue
    const dist = boundedDamerauLevenshtein(unknownCompact, candidateCompact, maxDist)
    if (dist > maxDist) continue
    const maxLen = Math.max(unknownCompact.length, candidateCompact.length)
    if (dist / maxLen > 0.35) continue
    const priorityScore = dist - (missingSet.has(key) ? 0.25 : 0)
    if (priorityScore < bestScore) {
      bestScore = priorityScore
      bestKey = key
    }
  }
  return bestKey
}

/**
 * Resolve the closest declared enum value for an invalid string input
 * using case-folding, separator normalization, action synonyms, and edit distance <= 2.
 * @param given - Invalid string value supplied by the caller.
 * @param allowed - Allowed enum values declared by the schema.
 * @returns Closest allowed string value, or `undefined` when none is close enough.
 */
export function findClosestEnumValue(given: string, allowed: readonly unknown[]): string | undefined {
  const stringAllowed = allowed.filter((entry): entry is string => typeof entry === 'string')
  if (stringAllowed.length === 0) return undefined
  const givenCompact = compactKey(given)
  if (givenCompact.length === 0) return undefined

  for (const option of stringAllowed) {
    if (compactKey(option) === givenCompact) return option
  }
  const synonyms = ENUM_SYNONYM_MAP.get(givenCompact)
  if (synonyms !== undefined) {
    const synMatch = stringAllowed.find(option => synonyms.has(compactKey(option)))
    if (synMatch !== undefined) return synMatch
  }
  const maxDist = givenCompact.length <= 4 ? 1 : 2
  let best: string | undefined
  let bestDist = maxDist + 1
  for (const option of stringAllowed) {
    const optCompact = compactKey(option)
    if (optCompact.length < 2) continue
    const dist = boundedDamerauLevenshtein(givenCompact, optCompact, maxDist)
    if (dist < bestDist && dist / Math.max(givenCompact.length, optCompact.length) <= 0.4) {
      bestDist = dist
      best = option
    }
  }
  return best
}

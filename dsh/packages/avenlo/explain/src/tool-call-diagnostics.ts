/**
 * Schema-aware tool-call failure diagnostics, malformed JSON syntax triage,
 * parameter/enum fuzzy-repair hints, and per-agent reliability telemetry
 * for `@deepseek-ai/dsh-avenlo-explain`.
 *
 * Pure and deterministic (zero LLM calls, zero input mutation): preserves
 * `dsh`'s `Model-visible ⟺ logged` invariant while turning cryptic validation
 * failures into actionable 1-hop self-healing instructions.
 *
 * @module @deepseek-ai/dsh-avenlo-explain/tool-call-diagnostics
 */

import { RUN_CODE_NAME, ToolArgsError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { AVENLO_TOOLS_SEARCH_NAME } from './tool-deferral-catalog.ts'
import { boundedDamerauLevenshtein, findNearMissDeferredToolsInCatalog, formatActivatedParameterSummary, isPlainRecord } from './tool-deferral-search.ts'
import type { IndexedDeferredTool } from './tool-deferral-search.ts'

export { ToolCallReliabilityTracker, classifyToolErrorKind } from './tool-call-telemetry.ts'
export type { ToolCallErrorKind, ToolCallReliabilitySnapshot } from './tool-call-telemetry.ts'

/** Structured diagnosis produced for one failing tool call against its live JSON Schema. */
export interface ToolCallFailureDiagnosis {
  readonly kind: 'malformed_json' | 'invalid_args'
  readonly hints: readonly string[]
  readonly schemaSkeleton?: string
  readonly formatted: string
}

const MAX_DIAGNOSTIC_HINTS = 6
const MAX_SCHEMA_SKELETON_CHARS = 360
const MAX_ENUM_PREVIEW_ITEMS = 8
const MAX_JSON_PREVIEW_CHARS = 90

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

function isIntegerString(value: string): boolean {
  return /^-?\d+$/u.test(value.trim())
}

function isFiniteNumberString(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  const parsed = Number(trimmed)
  return Number.isFinite(parsed)
}

function isBooleanString(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return lower === 'true' || lower === 'false'
}

function looksLikeJsonArrayString(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return false
  try {
    return Array.isArray(JSON.parse(trimmed))
  } catch {
    return false
  }
}

function looksLikeJsonObjectString(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    return isPlainRecord(JSON.parse(trimmed))
  } catch {
    return false
  }
}

function formatEnumPreview(values: readonly unknown[]): string {
  const shown = values.slice(0, MAX_ENUM_PREVIEW_ITEMS).map(v => JSON.stringify(v)).join('|')
  return values.length > MAX_ENUM_PREVIEW_ITEMS ? `${shown}|...` : shown
}

function formatInlineExample(raw: unknown): string | undefined {
  const candidate: unknown = Array.isArray(raw) && raw.length > 0 ? raw[0] : raw
  if (candidate === undefined) return undefined
  try {
    const serialized: unknown = JSON.stringify(candidate)
    if (typeof serialized !== 'string') return undefined
    return serialized.length <= MAX_JSON_PREVIEW_CHARS
      ? serialized
      : `${serialized.slice(0, MAX_JSON_PREVIEW_CHARS - 3)}...`
  } catch {
    return undefined
  }
}

interface JsonObjectScanResult {
  readonly endIndex: number
  readonly curlyBalance: number
  readonly squareBalance: number
  readonly inString: boolean
  readonly hasRawNewlineInString: boolean
}

function scanJsonObjectFrom(text: string, startIdx: number): JsonObjectScanResult {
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

/**
 * Render a compact, bounded JSON-like schema skeleton highlighting required fields,
 * enums, and optional parameters so a model can recover in 1 retry.
 * @param schema - Live tool parameter JSON Schema object.
 * @returns Compact schema skeleton string, or `undefined` if `schema` lacks properties.
 */
export function buildCompactSchemaSkeleton(schema: unknown): string | undefined {
  if (!isPlainRecord(schema)) return undefined
  const rawProps = schema['properties']
  if (!isPlainRecord(rawProps)) return undefined
  const rawReq = schema['required']
  const requiredSet = new Set(
    Array.isArray(rawReq) ? rawReq.filter((entry): entry is string => typeof entry === 'string') : [],
  )
  const requiredParts: string[] = []
  const optionalParts: string[] = []
  for (const [key, propNode] of Object.entries(rawProps)) {
    if (!isPlainRecord(propNode)) continue
    const typeLabel = typeof propNode['type'] === 'string'
      ? propNode['type']
      : Array.isArray(propNode['type'])
        ? (propNode['type'].filter((t): t is string => typeof t === 'string').join('|') || 'any')
        : (Array.isArray(propNode['oneOf']) || Array.isArray(propNode['anyOf'])) ? 'union' : 'any'
    const enumValues = Array.isArray(propNode['enum']) && propNode['enum'].length > 0
      ? formatEnumPreview(propNode['enum'])
      : undefined
    const descriptor = enumValues !== undefined ? enumValues : typeLabel
    const exampleText = requiredSet.has(key) && propNode['examples'] !== undefined
      ? formatInlineExample(propNode['examples'])
      : undefined
    const token = requiredSet.has(key)
      ? (exampleText !== undefined ? `${key}: ${descriptor} (e.g. ${exampleText})` : `${key}: ${descriptor}`)
      : `${key}?: ${descriptor}`
    if (requiredSet.has(key)) requiredParts.push(token)
    else optionalParts.push(token)
  }
  if (requiredParts.length === 0 && optionalParts.length === 0) return '{}'
  const combined = [
    ...requiredParts,
    ...optionalParts.slice(0, Math.max(2, 8 - requiredParts.length)),
  ].join(', ')
  const ellipsis = optionalParts.length > Math.max(2, 8 - requiredParts.length) ? ', ...' : ''
  const skeleton = `{ ${combined}${ellipsis} }`
  return skeleton.length <= MAX_SCHEMA_SKELETON_CHARS
    ? skeleton
    : `${skeleton.slice(0, MAX_SCHEMA_SKELETON_CHARS - 3)}...`
}

function resolveEffectivePropSchema(propNode: Record<string, unknown>): {
  readonly expectedType?: string
  readonly enumValues?: readonly unknown[]
  readonly allowsNull: boolean
} {
  const directEnum = Array.isArray(propNode['enum']) ? propNode['enum'] : undefined
  if (typeof propNode['type'] === 'string') {
    return {
      expectedType: propNode['type'],
      ...(directEnum === undefined ? {} : { enumValues: directEnum }),
      allowsNull: propNode['type'] === 'null',
    }
  }
  if (Array.isArray(propNode['type'])) {
    const types = propNode['type'].filter((t): t is string => typeof t === 'string')
    const allowsNull = types.includes('null')
    const nonNullTypes = types.filter(t => t !== 'null')
    const expectedType = nonNullTypes.length === 1 ? nonNullTypes[0] : undefined
    return {
      ...(expectedType === undefined ? {} : { expectedType }),
      ...(directEnum === undefined ? {} : { enumValues: directEnum }),
      allowsNull,
    }
  }
  if (directEnum !== undefined) {
    return { enumValues: directEnum, allowsNull: directEnum.includes(null) }
  }
  const union = Array.isArray(propNode['oneOf'])
    ? propNode['oneOf']
    : Array.isArray(propNode['anyOf'])
      ? propNode['anyOf']
      : undefined
  if (union === undefined) return { allowsNull: false }
  const branches = union.filter(isPlainRecord)
  const allowsNull = branches.some(b => b['type'] === 'null')
  const nonNull = branches.filter(b => b['type'] !== 'null')
  const primary = nonNull.length === 1 ? nonNull[0] : undefined
  const expectedType = primary !== undefined && typeof primary['type'] === 'string' ? primary['type'] : undefined
  const enumValues = primary !== undefined && Array.isArray(primary['enum']) ? primary['enum'] : undefined
  return {
    ...(expectedType === undefined ? {} : { expectedType }),
    ...(enumValues === undefined ? {} : { enumValues }),
    allowsNull,
  }
}

function collectObjectDiagnostics(
  schema: Record<string, unknown>,
  rawObj: Record<string, unknown>,
  prefix: string,
  hints: string[],
  depth: number,
  reportAllUnknownKeys = false,
): void {
  const rawProps = schema['properties']
  if (!isPlainRecord(rawProps)) return
  const declaredKeys = Object.keys(rawProps)
  const rawReq = schema['required']
  const requiredKeys = Array.isArray(rawReq)
    ? rawReq.filter((entry): entry is string => typeof entry === 'string')
    : []
  const missingRequired = requiredKeys.filter(key => !Object.hasOwn(rawObj, key) || rawObj[key] === undefined)

  // 1. Unrecognized keys -> closest declared / missing required key mapping.
  for (const key of Object.keys(rawObj)) {
    if (rawObj[key] === undefined || Object.hasOwn(rawProps, key)) continue
    const qualified = prefix.length > 0 ? `${prefix}.${key}` : key
    const suggestion = findClosestParameterName(key, declaredKeys, missingRequired)
    if (suggestion !== undefined) {
      const targetQualified = prefix.length > 0 ? `${prefix}.${suggestion}` : suggestion
      hints.push(`Unrecognized parameter "${qualified}" -> use "${targetQualified}".`)
    } else if (schema['additionalProperties'] === false || missingRequired.length > 0 || (reportAllUnknownKeys && depth === 0)) {
      const validPreview = declaredKeys.length > 0
        ? `declared: ${declaredKeys.slice(0, 8).join(', ')}${declaredKeys.length > 8 ? ', ...' : ''}`
        : 'this tool accepts no parameters; pass `{}`'
      hints.push(`Unrecognized parameter "${qualified}" (${validPreview}).`)
    }
    if (hints.length >= MAX_DIAGNOSTIC_HINTS) return
  }

  // 2. Type coercion & enum near-miss hints on declared keys.
  for (const [key, propNode] of Object.entries(rawProps)) {
    if (hints.length >= MAX_DIAGNOSTIC_HINTS) return
    if (!Object.hasOwn(rawObj, key) || rawObj[key] === undefined || !isPlainRecord(propNode)) continue
    const val = rawObj[key]
    const qualified = prefix.length > 0 ? `${prefix}.${key}` : key
    const { expectedType, enumValues, allowsNull } = resolveEffectivePropSchema(propNode)
    const isRequired = requiredKeys.includes(key)

    if (val === null && (expectedType !== undefined || enumValues !== undefined) && !allowsNull && !(enumValues?.includes(null))) {
      hints.push(isRequired
        ? `Field "${qualified}" is required and received null -> pass a valid ${expectedType ?? 'non-null'} value.`
        : `Field "${qualified}" received null -> omit optional field instead of passing null.`)
      continue
    }

    if (expectedType === 'integer' && typeof val === 'number' && Number.isFinite(val) && !Number.isInteger(val)) {
      hints.push(`Field "${qualified}" expects an integer (whole number), received ${String(val)} -> pass an integer such as ${String(Math.round(val))}.`)
      continue
    }
    if (expectedType === 'integer' && typeof val === 'string' && isIntegerString(val)) {
      const parsedInt = Number(val.trim())
      if (enumValues === undefined || enumValues.includes(parsedInt)) {
        hints.push(`Field "${qualified}" got string ${JSON.stringify(val)} -> pass JSON integer ${val.trim()} (unquoted).`)
        continue
      }
    }
    if (expectedType === 'integer' && typeof val === 'string' && isFiniteNumberString(val)) {
      const rounded = Math.round(Number(val.trim()))
      if (enumValues === undefined || enumValues.includes(rounded)) {
        hints.push(`Field "${qualified}" got string ${JSON.stringify(val)} -> pass an unquoted JSON integer (e.g. ${String(rounded)}).`)
        continue
      }
    }
    if (expectedType === 'number' && typeof val === 'string' && isFiniteNumberString(val)) {
      const parsedNum = Number(val.trim())
      if (enumValues === undefined || enumValues.includes(parsedNum)) {
        hints.push(`Field "${qualified}" got string ${JSON.stringify(val)} -> pass JSON number ${val.trim()} (unquoted).`)
        continue
      }
    }
    if (expectedType === 'boolean' && typeof val === 'string' && isBooleanString(val)) {
      const parsedBool = val.trim().toLowerCase() === 'true'
      if (enumValues === undefined || enumValues.includes(parsedBool)) {
        hints.push(`Field "${qualified}" got string ${JSON.stringify(val)} -> pass JSON boolean ${String(parsedBool)} (unquoted).`)
        continue
      }
    }
    if (expectedType === 'array') {
      if (typeof val === 'string') {
        const preview = val.length <= 80 ? val : `${val.slice(0, 77)}...`
        hints.push(looksLikeJsonArrayString(val)
          ? `Field "${qualified}" got a JSON-encoded string -> pass a JSON array directly, not a quoted string.`
          : `Field "${qualified}" expects an array -> wrap the value in a JSON array, e.g. [${JSON.stringify(preview)}].`)
        continue
      }
      if (typeof val === 'number' || typeof val === 'boolean') {
        hints.push(`Field "${qualified}" expects an array -> wrap the value in a JSON array, e.g. [${JSON.stringify(val)}].`)
        continue
      }
      if (isPlainRecord(val)) {
        hints.push(`Field "${qualified}" expects an array -> wrap the object in a JSON array \`[{...}]\`.`)
        continue
      }
    }
    if (expectedType === 'object' && typeof val === 'string' && looksLikeJsonObjectString(val)) {
      hints.push(`Field "${qualified}" got a JSON-encoded string -> pass a JSON object directly, not a quoted string.`)
      continue
    }

    if (enumValues !== undefined && enumValues.length > 0 && !enumValues.includes(val)) {
      const closest = typeof val === 'string'
        ? findClosestEnumValue(val, enumValues)
        : (typeof val === 'number' || typeof val === 'boolean') && enumValues.includes(String(val))
          ? String(val)
          : undefined
      const valText = typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
        ? JSON.stringify(val)
        : (formatInlineExample(val) ?? typeof val)
      hints.push(closest !== undefined
        ? `Field "${qualified}" value ${valText} is invalid -> did you mean ${JSON.stringify(closest)}? (allowed: ${formatEnumPreview(enumValues)})`
        : `Field "${qualified}" value ${valText} is invalid -> allowed values: ${formatEnumPreview(enumValues)}.`)
      continue
    }

    if (expectedType === 'string') {
      if (isPlainRecord(val) || Array.isArray(val)) {
        hints.push(`Field "${qualified}" expects a string -> serialize the object/array with JSON.stringify(...) as a string.`)
        continue
      }
      if (typeof val === 'number' || typeof val === 'boolean') {
        hints.push(`Field "${qualified}" expects a string -> pass ${JSON.stringify(String(val))} (quoted string).`)
        continue
      }
    }

    // 3. Recurse 1 level into nested objects & arrays of objects (e.g. `command`, `delta`, `ops[i]`).
    if (depth < 1) {
      if ((expectedType === 'object' || isPlainRecord(propNode['properties'])) && isPlainRecord(val)) {
        collectObjectDiagnostics(propNode, val, qualified, hints, depth + 1, false)
      } else if (expectedType === 'array' && Array.isArray(val) && isPlainRecord(propNode['items'])) {
        const itemSchema = propNode['items']
        for (let idx = 0; idx < Math.min(val.length, 3); idx += 1) {
          const item: unknown = val[idx]
          if (isPlainRecord(item)) {
            collectObjectDiagnostics(itemSchema, item, `${qualified}[${String(idx)}]`, hints, depth + 1, false)
          }
          if (hints.length >= MAX_DIAGNOSTIC_HINTS) return
        }
      }
    }
  }
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function extractInspectableJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isPlainRecord(parsed)) return parsed
    if (typeof parsed === 'string') return tryParseJsonObject(parsed.trim())
    return undefined
  } catch {
    const firstBrace = trimmed.indexOf('{')
    if (firstBrace === -1) return undefined
    const scan = scanJsonObjectFrom(trimmed, firstBrace)
    return scan.endIndex === -1 ? undefined : tryParseJsonObject(trimmed.slice(firstBrace, scan.endIndex + 1))
  }
}

/**
 * Inspect `rawArgs` against a tool's live JSON `schema` and generate surgical,
 * bounded repair hints for malformed JSON, misspelled/camelCase keys, type
 * mismatches, null optional fields, and enum near-misses.
 * @param schema - Live tool parameter JSON Schema.
 * @param rawArgs - Raw arguments value (or malformed JSON string) from the failed call.
 * @param options - Optional diagnostic controls (e.g. reporting all unknown top-level keys).
 * @returns Structured diagnosis with hints and optional schema skeleton, or `undefined`.
 */
export function diagnoseToolArgumentsAgainstSchema(
  schema: unknown,
  rawArgs: unknown,
  options: { readonly reportAllUnknownKeys?: boolean } = {},
): ToolCallFailureDiagnosis | undefined {
  if (typeof rawArgs === 'string') {
    const hints = [...diagnoseMalformedJsonArgs(rawArgs)]
    if (isPlainRecord(schema)) {
      const innerParsed = extractInspectableJsonObject(rawArgs)
      if (innerParsed !== undefined) {
        collectObjectDiagnostics(schema, innerParsed, '', hints, 0, options.reportAllUnknownKeys === true)
      }
    }
    const schemaSkeleton = buildCompactSchemaSkeleton(schema)
    const lines = [
      ...(hints.length > 0 ? ['Argument repair hints:', ...hints.map(hint => `- ${hint}`)] : []),
      ...(schemaSkeleton !== undefined ? [`Expected schema: ${schemaSkeleton}`] : []),
    ]
    return {
      kind: 'malformed_json',
      hints,
      ...(schemaSkeleton === undefined ? {} : { schemaSkeleton }),
      formatted: lines.join('\n'),
    }
  }

  if (!isPlainRecord(schema)) return undefined
  const hints: string[] = []
  if (isPlainRecord(rawArgs)) {
    collectObjectDiagnostics(schema, rawArgs, '', hints, 0, options.reportAllUnknownKeys === true)
  } else if (rawArgs !== undefined) {
    const receivedKind = rawArgs === null ? 'null' : Array.isArray(rawArgs) ? 'array' : typeof rawArgs
    hints.push(`Arguments must be a JSON object \`{...}\` (received ${receivedKind}).`)
  }

  const rawReq = schema['required']
  const requiredKeys = Array.isArray(rawReq)
    ? rawReq.filter((entry): entry is string => typeof entry === 'string')
    : []
  const missingCount = isPlainRecord(rawArgs)
    ? requiredKeys.filter(key => !Object.hasOwn(rawArgs, key) || rawArgs[key] === undefined).length
    : requiredKeys.length
  const includeSkeleton = !isPlainRecord(rawArgs) || hints.length > 0 || missingCount >= 1
  const schemaSkeleton = includeSkeleton ? buildCompactSchemaSkeleton(schema) : undefined

  if (hints.length === 0 && schemaSkeleton === undefined) return undefined
  const lines = [
    ...(hints.length > 0 ? ['Argument repair hints:', ...hints.map(hint => `- ${hint}`)] : []),
    ...(schemaSkeleton !== undefined ? [`Expected schema: ${schemaSkeleton}`] : []),
  ]
  return {
    kind: 'invalid_args',
    hints,
    ...(schemaSkeleton === undefined ? {} : { schemaSkeleton }),
    formatted: lines.join('\n'),
  }
}

/**
 * Enrich an existing `INVALID_ARGS` error message with surgical repair hints and
 * a compact schema skeleton without duplicating hints already present.
 * @param toolName - Name of the tool that rejected its arguments.
 * @param schema - Live tool parameter JSON Schema.
 * @param rawArgs - Raw arguments payload that failed validation.
 * @param existingText - Existing error feedback text emitted by the tool or validator.
 * @returns Combined enriched error message, or `undefined` when no guidance can be added.
 */
export function enrichInvalidToolArgsContent(
  toolName: string,
  schema: unknown,
  rawArgs: unknown,
  existingText: string,
): string | undefined {
  if (existingText.includes('Argument repair hints:') || existingText.includes('Expected schema:')) {
    return undefined
  }
  const diagnosis = diagnoseToolArgumentsAgainstSchema(schema, rawArgs, { reportAllUnknownKeys: true })
  if (diagnosis === undefined || diagnosis.formatted.length === 0) return undefined
  const header = `Repair guidance for \`${toolName}\`:`
  const block = `${header}\n${diagnosis.formatted}`
  return existingText.length > 0 ? `${existingText}\n\n${block}` : block
}

function normalizeCamelSnakeAliasesForPreflight(schema: Record<string, unknown>, rawArgs: unknown): unknown {
  if (!isPlainRecord(rawArgs) || !isPlainRecord(schema['properties'])) return rawArgs
  const props = schema['properties']
  const byCompact = new Map<string, string[]>()
  for (const key of Object.keys(props)) {
    const ck = compactKey(key)
    if (ck.length === 0) continue
    const list = byCompact.get(ck)
    if (list === undefined) byCompact.set(ck, [key])
    else list.push(key)
  }
  let cloned: Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined || Object.hasOwn(props, key)) continue
    const matches = byCompact.get(compactKey(key))
    const target = matches?.length === 1 ? matches[0] : undefined
    if (target === undefined || (Object.hasOwn(rawArgs, target) && rawArgs[target] !== undefined)) continue
    cloned ??= { ...rawArgs }
    cloned[target] = value
    Reflect.deleteProperty(cloned, key)
  }
  return cloned ?? rawArgs
}

/**
 * Build the model-facing 1-hop activation + preflight schema check message for a deferred tool.
 * @param input - Deferred tool descriptor, raw attempted arguments, and active PTC mode flag.
 * @returns Formatted activation guidance with preflight argument diagnostics if applicable.
 */
export function formatExactDeferredActivationMessage(input: {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
  readonly rawArgs: unknown
  readonly ptcMode: boolean
}): string {
  const paramSummary = formatActivatedParameterSummary(input.parameters)
  const shortDesc = input.description.trim().slice(0, 180)
  const preflightNotes: string[] = []
  if (isPlainRecord(input.parameters)) {
    const preflightArgs = normalizeCamelSnakeAliasesForPreflight(input.parameters, input.rawArgs)
    const violations = validateJsonSchemaValue(input.parameters, preflightArgs, '')
    const diagnosis = diagnoseToolArgumentsAgainstSchema(input.parameters, preflightArgs)
    if (violations.length > 0) {
      preflightNotes.push(`Preflight argument check (fix before retrying): ${violations.slice(0, 4).join('; ')}`)
      if (diagnosis !== undefined && diagnosis.hints.length > 0) {
        preflightNotes.push(...diagnosis.hints.map(hint => `- ${hint}`))
      }
    } else if (diagnosis !== undefined && diagnosis.hints.length > 0) {
      preflightNotes.push('Preflight argument check (fix before retrying):')
      preflightNotes.push(...diagnosis.hints.map(hint => `- ${hint}`))
    }
  }
  const retryLine = input.ptcMode
    ? `Use \`${RUN_CODE_NAME}\` and invoke \`await tools.${input.name}(...)\` on your next step (never call \`${input.name}\` directly outside \`${RUN_CODE_NAME}\`, and no \`${AVENLO_TOOLS_SEARCH_NAME}\` call is needed).`
    : `Retry calling \`${input.name}\` directly on your next step (no \`${AVENLO_TOOLS_SEARCH_NAME}\` call needed).`
  return [
    `Deferred tool \`${input.name}\` was not activated yet and has now been activated for your next step.`,
    ...(shortDesc.length > 0 ? [`Purpose: ${shortDesc}`] : []),
    `Parameters: ${paramSummary}`,
    ...preflightNotes,
    retryLine,
  ].join('\n')
}

/**
 * Build the model-facing near-miss catalog suggestion message when an unknown tool name is close to deferred tools.
 * @param candidates - Ranked near-miss deferred tools from the agent's catalog.
 * @param existingText - Original unknown-tool error text.
 * @param ptcMode - Whether the active session routes deferred tools through `run_code`.
 * @returns Enriched error message suggesting `select:` activation, or `undefined` if empty.
 */
export function formatNearMissDeferredToolMessage(
  candidates: readonly IndexedDeferredTool[],
  existingText: string,
  ptcMode: boolean,
): string | undefined {
  const primary = candidates[0]
  if (primary === undefined) return undefined
  const candidateLines = candidates.map((hit) => {
    const desc = hit.description.trim().slice(0, 100)
    return `- \`${hit.name}\`${desc.length > 0 ? `: ${desc}` : ''} ${hit.parametersSummary}`
  })
  const searchGuidance = ptcMode
    ? `Use \`${RUN_CODE_NAME}\` and call \`await tools.${AVENLO_TOOLS_SEARCH_NAME}({ query: "select:${primary.name}" })\` to inspect schemas and activate the tool before invoking \`await tools.<name>(...)\` inside \`${RUN_CODE_NAME}\`.`
    : `Call \`${AVENLO_TOOLS_SEARCH_NAME}({ query: "select:${primary.name}" })\` to inspect schemas and activate the tool before retrying.`
  const recoveryNote = [
    'Closest matching deferred tool(s) in catalog (not auto-activated):',
    ...candidateLines,
    searchGuidance,
  ].join('\n')
  return existingText.length > 0 ? `${existingText}\n\n${recoveryNote}` : recoveryNote
}

/**
 * Build explicit diagnostics for any requested `select:` names that were already visible or not found.
 * @param requestedNames - Lowercased tool names explicitly requested after `select:`.
 * @param matchedNames - Tool names matched from the deferred catalog.
 * @param catalog - Scoped deferred tool catalog used to compute near-miss suggestions.
 * @param isVisible - Predicate returning whether a tool name is already visible on the agent.
 * @returns Optional `alreadyVisible`, `notFound`, and near-miss `suggestions` lists.
 */
export function summarizeDirectSelectFeedback(
  requestedNames: readonly string[],
  matchedNames: readonly string[],
  catalog: readonly IndexedDeferredTool[],
  isVisible: (name: string) => boolean,
): {
  readonly alreadyVisible?: readonly string[]
  readonly notFound?: readonly string[]
  readonly suggestions?: readonly string[]
} {
  const matchedLower = new Set(matchedNames.flatMap((n) => {
    const lower = n.toLowerCase()
    return lower.startsWith('avenlo_') ? [lower, lower.slice('avenlo_'.length)] : [lower]
  }))
  const alreadyVisibleSet = new Set<string>()
  const notFound: string[] = []
  const suggestionSet = new Set<string>()
  for (const name of requestedNames) {
    if (matchedLower.has(name)) continue
    if (isVisible(name)) {
      alreadyVisibleSet.add(name)
      continue
    }
    if (!name.startsWith('avenlo_') && isVisible(`avenlo_${name}`)) {
      alreadyVisibleSet.add(`avenlo_${name}`)
      continue
    }
    notFound.push(name)
    for (const hit of findNearMissDeferredToolsInCatalog(catalog, name)) suggestionSet.add(hit.name)
  }
  const alreadyVisible = [...alreadyVisibleSet]
  return {
    ...(alreadyVisible.length > 0 ? { alreadyVisible } : {}),
    ...(notFound.length > 0 ? { notFound } : {}),
    ...(suggestionSet.size > 0 ? { suggestions: [...suggestionSet].slice(0, 5) } : {}),
  }
}

/**
 * Strictly normalize `avenlo_tools_search` arguments (rejecting unknown keys, wrong types, and dual-key conflicts).
 * @param rawArgs - Raw argument object supplied to `avenlo_tools_search`.
 * @param declaredLimit - Optional canonical `limit` parameter value.
 * @param query - Search or `select:` query string.
 * @param maxResultsPerSearch - Default per-search result cap configured on the deferral service.
 * @returns Clamped integer result limit in `[1, 12]`.
 */
export function resolveSearchToolLimit(
  rawArgs: Record<string, unknown>,
  declaredLimit: number | undefined,
  query: string,
  maxResultsPerSearch: number,
): number {
  const allowedKeys = new Set(['query', 'category', 'limit', 'top_k', 'topK'])
  const unknownKeys = Object.keys(rawArgs).filter(k => rawArgs[k] !== undefined && !allowedKeys.has(k))
  if (unknownKeys.length > 0) {
    throw new ToolArgsError([`avenlo_tools_search: 不支持的参数字段 ${unknownKeys.join(', ')}（可用：query, category, limit）`])
  }
  const presentLimitKeys = ['limit', 'top_k', 'topK'].filter(k => Object.hasOwn(rawArgs, k) && rawArgs[k] !== undefined)
  if (presentLimitKeys.length > 1) {
    throw new ToolArgsError([`avenlo_tools_search: 请勿同时传入冲突的数量上限参数：${presentLimitKeys.join(', ')}`])
  }
  const aliasVal = rawArgs['top_k'] ?? rawArgs['topK']
  if (aliasVal !== undefined && (typeof aliasVal !== 'number' || !Number.isSafeInteger(aliasVal))) {
    throw new ToolArgsError(['avenlo_tools_search: limit 必须为 1–12 之间的整数'])
  }
  const requested = declaredLimit ?? (typeof aliasVal === 'number' ? aliasVal : undefined)
  const isDirectBatch = query.trim().toLowerCase().startsWith('select:')
  const baseLimit = isDirectBatch ? Math.max(maxResultsPerSearch, 12) : maxResultsPerSearch
  return Math.min(12, Math.max(1, requested ?? baseLimit))
}

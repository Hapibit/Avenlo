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

import type { Context } from '@deepseek-ai/cordis'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { extractTextFromBlocks, isPlainRecord } from './shared-utils.ts'
import {
  diagnoseMalformedJsonArgs,
  findClosestEnumValue,
  findClosestParameterName,
  looksLikeJsonObjectString,
  scanJsonObjectFrom,
} from './tool-call-fuzzy-triage.ts'

export { compactKey, diagnoseMalformedJsonArgs, findClosestEnumValue, findClosestParameterName } from './tool-call-fuzzy-triage.ts'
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

const INVALID_ARGS_ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID_ARGS',
  'TOOL_ARGS_INVALID',
  'JSON_SCHEMA_INVALID',
  'MALFORMED_JSON_ARGS',
])

const INVALID_ARGS_MESSAGE_RE = /^(?:invalid arguments:|INVALID_ARGS\b|avenlo_voice_hangup:\s*(?:参数必须|不支持的参数|reason\s*必须|immediate\s*必须))/iu

/**
 * Mount pure stateless 1-hop parameter diagnostics directly on `tools/post-execute`.
 * Enriches invalid-argument failures only when the called tool was resolved and visible (`exec.definition !== undefined`),
 * preserves downstream `block` decisions, and introduces zero KV-cache or tool-list side effects.
 * @param ctx - Host plugin Cordis context.
 * @param lifetime - Optional plugin lifetime abort signal.
 * @returns Idempotent disposer removing the `tools/post-execute` listener.
 */
export function installToolCallDiagnostics(ctx: Context, lifetime?: AbortSignal): () => void {
  const stop = ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (lifetime?.aborted === true) return decision
    if (decision.kind !== 'accept' || !result.isError) return decision
    const definition = exec.definition
    if (definition === undefined) return decision
    const currentContent = decision.content ?? result.content
    const existingText = extractTextFromBlocks(currentContent) || result.error.message
    const errorCode = result.error.info?.code
    const isInvalidArgs = (errorCode !== undefined && INVALID_ARGS_ERROR_CODES.has(errorCode))
      || result.error.info?.name === 'ToolArgsError'
      || typeof exec.arguments === 'string'
      || INVALID_ARGS_MESSAGE_RE.test(existingText.trim())
    if (!isInvalidArgs) return decision

    const enriched = enrichInvalidToolArgsContent(exec.name, definition.parameters, exec.arguments, existingText)
    if (enriched === undefined) return decision
    return {
      kind: 'accept',
      content: [{ type: 'text', text: enriched }],
      ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
    }
  }, { global: true })

  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    stop()
  }
  ctx.effect(() => dispose)
  return dispose
}

/**
 * Lossless entry-point argument normalization for tool execution pipelines.
 * Purely internal to `@deepseek-ai/dsh-tools`; schema validators remain strict.
 * @module dsh-tools/arg-normalize
 */

import { isPlainJsonRecord } from './json-schema.ts'

const MAX_NORMALIZE_DEPTH = 32
const SAFE_INTEGER_STRING = /^(?:0|-?[1-9]\d*)$/
const FINITE_DECIMAL_STRING = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/
const POSITIVE_ZERO_DECIMAL_STRING = /^0(?:\.0+)?(?:[eE][+-]?\d+)?$/
const EMPTY_REQUIRED: ReadonlySet<string> = new Set()

function hasUnsupportedCombinator(schema: Record<string, unknown>): boolean {
  return Object.hasOwn(schema, 'oneOf')
    || Object.hasOwn(schema, 'anyOf')
    || Object.hasOwn(schema, 'allOf')
    || Object.hasOwn(schema, '$ref')
}

function getExplicitSingleType(schema: unknown): string | undefined {
  if (!isPlainJsonRecord(schema) || hasUnsupportedCombinator(schema)) return undefined
  const type = Object.hasOwn(schema, 'type') ? schema['type'] : undefined
  return typeof type === 'string' ? type : undefined
}

function isSingleNonNullablePropertySchema(schema: unknown): boolean {
  const type = getExplicitSingleType(schema)
  if (type === undefined || type === 'null') return false
  const record = schema as Record<string, unknown>
  return !(Object.hasOwn(record, 'nullable') && record['nullable'] === true)
}

function coerceSafeIntegerString(value: string): number | string {
  if (!SAFE_INTEGER_STRING.test(value)) return value
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && !Object.is(parsed, -0) ? parsed : value
}

function coerceFiniteNumberString(value: string): number | string {
  if (!FINITE_DECIMAL_STRING.test(value)) return value
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || Object.is(parsed, -0)) return value
  if (parsed === 0 && !POSITIVE_ZERO_DECIMAL_STRING.test(value)) return value
  return parsed
}

function coerceBooleanString(value: string): boolean | string {
  if (value === 'true') return true
  if (value === 'false') return false
  return value
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function normalizeValue(
  value: unknown,
  schema: unknown,
  depth: number,
  seenSchemas: Set<object>,
  seenValues: Set<object>,
): unknown {
  if (depth > MAX_NORMALIZE_DEPTH) return value
  const type = getExplicitSingleType(schema)
  if (type === undefined) return value
  const schemaRecord = schema as Record<string, unknown>

  switch (type) {
    case 'integer':
      return typeof value === 'string' ? coerceSafeIntegerString(value) : value
    case 'number':
      return typeof value === 'string' ? coerceFiniteNumberString(value) : value
    case 'boolean':
      return typeof value === 'string' ? coerceBooleanString(value) : value
    case 'object': {
      if (!isPlainJsonRecord(value)) return value
      const properties = Object.hasOwn(schemaRecord, 'properties') ? schemaRecord['properties'] : undefined
      if (!isPlainJsonRecord(properties)) return value
      if (seenSchemas.has(schemaRecord) || seenValues.has(value)) return value

      const rawRequired = Object.hasOwn(schemaRecord, 'required') ? schemaRecord['required'] : undefined
      const required = Array.isArray(rawRequired)
        ? new Set(rawRequired.filter((entry): entry is string => typeof entry === 'string'))
        : EMPTY_REQUIRED

      seenSchemas.add(schemaRecord)
      seenValues.add(value)
      try {
        let changed = false
        const entries = Object.entries(value)
        const nextEntries: Array<readonly [string, unknown]> = []
        for (const [key, entryValue] of entries) {
          const propSchema = Object.hasOwn(properties, key) ? properties[key] : undefined
          if (propSchema === undefined) {
            nextEntries.push([key, entryValue])
            continue
          }
          if (entryValue === null && !required.has(key) && isSingleNonNullablePropertySchema(propSchema)) {
            changed = true
            continue
          }
          const normalized = normalizeValue(entryValue, propSchema, depth + 1, seenSchemas, seenValues)
          if (!Object.is(normalized, entryValue)) changed = true
          nextEntries.push([key, normalized])
        }
        if (!changed) return value
        const copy: Record<string, unknown> = {}
        for (const [key, entryValue] of nextEntries) {
          defineOwnDataProperty(copy, key, entryValue)
        }
        return copy
      } finally {
        seenSchemas.delete(schemaRecord)
        seenValues.delete(value)
      }
    }
    case 'array': {
      if (!Array.isArray(value)) return value
      const items = Object.hasOwn(schemaRecord, 'items') ? schemaRecord['items'] : undefined
      if (!isPlainJsonRecord(items)) return value
      if (seenSchemas.has(schemaRecord) || seenValues.has(value)) return value

      seenSchemas.add(schemaRecord)
      seenValues.add(value)
      try {
        let changed = false
        const nextItems = new Array<unknown>(value.length)
        for (let index = 0; index < value.length; index++) {
          const entry: unknown = value[index]
          const normalized = normalizeValue(entry, items, depth + 1, seenSchemas, seenValues)
          if (!Object.is(normalized, entry)) changed = true
          nextItems[index] = normalized
        }
        return changed ? nextItems : value
      } finally {
        seenSchemas.delete(schemaRecord)
        seenValues.delete(value)
      }
    }
    default:
      return value
  }
}

/**
 * Losslessly normalize top-level and nested object arguments against explicit
 * single-type fields in a tool's parameter schema without mutating the input.
 * Ambiguous schemas (`oneOf`, `anyOf`, union type arrays, invalid schemas) are
 * passed through untouched.
 * @param args - snapshotted candidate tool arguments.
 * @param schema - tool parameter JSON Schema object.
 * @returns normalized arguments, or the original value when unchanged or inapplicable.
 */
export function normalizeToolArgs(args: unknown, schema: unknown): unknown {
  if (!isPlainJsonRecord(args) || !isPlainJsonRecord(schema)) return args
  return normalizeValue(args, schema, 0, new Set(), new Set())
}

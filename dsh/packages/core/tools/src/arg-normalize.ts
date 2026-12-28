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
const KNOWN_SCHEMA_TYPES: ReadonlySet<string> = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
])

type JsonScalar = string | number | boolean | null

function hasHardUnsupportedCombinator(schema: Record<string, unknown>): boolean {
  return Object.hasOwn(schema, 'allOf') || Object.hasOwn(schema, '$ref')
}

function hasAnyCombinator(schema: Record<string, unknown>): boolean {
  return hasHardUnsupportedCombinator(schema)
    || Object.hasOwn(schema, 'oneOf')
    || Object.hasOwn(schema, 'anyOf')
}

function getExplicitSingleType(schema: unknown): string | undefined {
  if (!isPlainJsonRecord(schema) || hasAnyCombinator(schema)) return undefined
  const type = Object.hasOwn(schema, 'type') ? schema['type'] : undefined
  return typeof type === 'string' ? type : undefined
}

interface ResolvedTypeArray {
  readonly type: string
  readonly nullable: boolean
}

function resolveSingleTypeArray(schema: Record<string, unknown>): ResolvedTypeArray | undefined {
  if (hasAnyCombinator(schema) || !Object.hasOwn(schema, 'type')) return undefined
  const rawType = schema['type']
  if (!Array.isArray(rawType) || rawType.length === 0) return undefined
  let nonNullType: string | undefined
  let nullable = false
  for (const entry of rawType) {
    if (typeof entry !== 'string' || !KNOWN_SCHEMA_TYPES.has(entry)) return undefined
    if (entry === 'null') {
      nullable = true
      continue
    }
    if (nonNullType !== undefined && nonNullType !== entry) return undefined
    nonNullType = entry
  }
  if (nonNullType === undefined) return undefined
  return { type: nonNullType, nullable }
}

function isSingleNonNullablePropertySchema(schema: unknown): boolean {
  const type = getExplicitSingleType(schema)
  if (type === undefined || type === 'null') return false
  const record = schema as Record<string, unknown>
  return !(Object.hasOwn(record, 'nullable') && record['nullable'] === true)
}

function isNullOnlySchema(schema: Record<string, unknown>): boolean {
  if (hasAnyCombinator(schema)) return false
  if (!Object.hasOwn(schema, 'type')) {
    if (Object.hasOwn(schema, 'const')) return schema['const'] === null
    if (Object.hasOwn(schema, 'enum')) {
      const rawEnum = schema['enum']
      return Array.isArray(rawEnum) && rawEnum.length > 0 && rawEnum.every(entry => entry === null)
    }
    return false
  }
  const type = schema['type']
  if (type === 'null') return true
  return Array.isArray(type) && type.length > 0 && type.every(entry => entry === 'null')
}

function isJsonScalar(value: unknown): value is JsonScalar {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

function getLiteralAllowedValues(schema: unknown): readonly JsonScalar[] | undefined {
  if (!isPlainJsonRecord(schema) || hasAnyCombinator(schema)) return undefined
  const hasConst = Object.hasOwn(schema, 'const')
  const hasEnum = Object.hasOwn(schema, 'enum')
  if (!hasConst && !hasEnum) return undefined

  let enumValues: JsonScalar[] | undefined
  if (hasEnum) {
    const rawEnum = schema['enum']
    if (!Array.isArray(rawEnum) || rawEnum.length === 0 || !rawEnum.every(isJsonScalar)) return undefined
    enumValues = rawEnum
  }
  if (hasConst) {
    const rawConst = schema['const']
    if (!isJsonScalar(rawConst)) return undefined
    if (enumValues !== undefined) {
      return enumValues.some(item => item === rawConst) ? [rawConst] : []
    }
    return [rawConst]
  }
  return enumValues
}

function getUnionBranches(schema: Record<string, unknown>): readonly Record<string, unknown>[] | undefined {
  if (hasHardUnsupportedCombinator(schema) || Object.hasOwn(schema, 'type')) return undefined
  const hasOneOf = Object.hasOwn(schema, 'oneOf')
  const hasAnyOf = Object.hasOwn(schema, 'anyOf')
  if (hasOneOf === hasAnyOf) return undefined
  const rawBranches = hasOneOf ? schema['oneOf'] : schema['anyOf']
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return undefined
  for (const branch of rawBranches) {
    if (!isPlainJsonRecord(branch)) return undefined
  }
  return rawBranches as readonly Record<string, unknown>[]
}

function isObjectBranchSchema(schema: Record<string, unknown>): boolean {
  if (getExplicitSingleType(schema) !== 'object') return false
  const properties = Object.hasOwn(schema, 'properties') ? schema['properties'] : undefined
  return isPlainJsonRecord(properties)
}

function matchDiscriminatedObjectBranch(
  value: Record<string, unknown>,
  branches: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  if (branches.length < 2) return undefined
  for (const branch of branches) {
    if (!isObjectBranchSchema(branch)) return undefined
  }

  let matchedBranch: Record<string, unknown> | undefined
  let matchedHasLiteralDiscriminant = false
  let compatibleCount = 0

  for (const branch of branches) {
    const properties = branch['properties'] as Record<string, unknown>
    const rawRequired = Object.hasOwn(branch, 'required') ? branch['required'] : undefined
    const required = Array.isArray(rawRequired)
      ? new Set(rawRequired.filter((entry): entry is string => typeof entry === 'string'))
      : EMPTY_REQUIRED

    let ruledOut = false
    let hasLiteralMatch = false

    for (const [key, propSchema] of Object.entries(properties)) {
      const allowedValues = getLiteralAllowedValues(propSchema)
      if (allowedValues === undefined) continue
      if (Object.hasOwn(value, key)) {
        const entryValue = value[key]
        if (isJsonScalar(entryValue) && allowedValues.some(item => item === entryValue)) {
          hasLiteralMatch = true
        } else {
          ruledOut = true
          break
        }
      } else if (required.has(key)) {
        ruledOut = true
        break
      }
    }

    if (!ruledOut) {
      compatibleCount += 1
      if (compatibleCount > 1) return undefined
      matchedBranch = branch
      matchedHasLiteralDiscriminant = hasLiteralMatch
    }
  }

  return compatibleCount === 1 && matchedHasLiteralDiscriminant ? matchedBranch : undefined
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

function normalizeBySingleType(
  value: unknown,
  type: string,
  schemaRecord: Record<string, unknown>,
  depth: number,
  seenSchemas: Set<object>,
  seenValues: Set<object>,
): unknown {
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

function normalizeValue(
  value: unknown,
  schema: unknown,
  depth: number,
  seenSchemas: Set<object>,
  seenValues: Set<object>,
): unknown {
  if (depth > MAX_NORMALIZE_DEPTH || !isPlainJsonRecord(schema)) return value

  const singleType = getExplicitSingleType(schema)
  if (singleType !== undefined) {
    return normalizeBySingleType(value, singleType, schema, depth, seenSchemas, seenValues)
  }

  const resolvedTypeArray = resolveSingleTypeArray(schema)
  if (resolvedTypeArray !== undefined) {
    if (value === null && resolvedTypeArray.nullable) return value
    return normalizeBySingleType(value, resolvedTypeArray.type, schema, depth, seenSchemas, seenValues)
  }

  const branches = getUnionBranches(schema)
  if (branches === undefined || seenSchemas.has(schema)) return value

  let hasNullBranch = false
  const nonNullBranches: Record<string, unknown>[] = []
  for (const branch of branches) {
    if (isNullOnlySchema(branch)) {
      hasNullBranch = true
    } else {
      nonNullBranches.push(branch)
    }
  }

  let selectedBranch: Record<string, unknown> | undefined
  if (hasNullBranch && nonNullBranches.length === 1) {
    if (value === null) return value
    selectedBranch = nonNullBranches[0]
  } else if (isPlainJsonRecord(value)) {
    selectedBranch = matchDiscriminatedObjectBranch(value, nonNullBranches)
  }
  if (selectedBranch === undefined) return value

  seenSchemas.add(schema)
  try {
    return normalizeValue(value, selectedBranch, depth + 1, seenSchemas, seenValues)
  } finally {
    seenSchemas.delete(schema)
  }
}

/**
 * Losslessly normalize top-level and nested object arguments against explicit
 * single-type fields, unambiguous nullable single-type arrays/unions, and
 * uniquely discriminated object unions without mutating the input. Ambiguous
 * unions (`oneOf`/`anyOf` without a unique match, multi-type arrays, `allOf`,
 * `$ref`, invalid schemas) are passed through untouched.
 * @param args - snapshotted candidate tool arguments.
 * @param schema - tool parameter JSON Schema object.
 * @returns normalized arguments, or the original value when unchanged or inapplicable.
 */
export function normalizeToolArgs(args: unknown, schema: unknown): unknown {
  if (!isPlainJsonRecord(args) || !isPlainJsonRecord(schema)) return args
  return normalizeValue(args, schema, 0, new Set(), new Set())
}

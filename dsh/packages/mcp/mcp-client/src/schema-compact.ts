/**
 * Spec-safe JSON Schema compaction for MCP tool definitions.
 *
 * Strips token-wasting metadata noise (`$schema`, `$id`, `$comment`,
 * `examples`, empty/whitespace-only `description`, `deprecated: false`, and
 * redundant property `title`s) while preserving 100% of JSON Schema
 * structural and validation semantics. Pure, non-mutating, and deterministic.
 *
 * @module @deepseek-ai/dsh-mcp-client
 */

import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'

/** Top-level and nested metadata keywords that add prompt tokens without validation semantics. */
const STRIPPED_METADATA_KEYS = new Set<string>([
  '$schema',
  '$id',
  '$comment',
  'examples',
])

/** Map-of-subschemas keywords whose keys are definition or pattern identifiers, not property names. */
const SUBSCHEMA_MAP_KEYS = new Set<string>([
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
])

/** Single-subschema keywords that may hold either a schema object or a boolean schema. */
const SINGLE_SUBSCHEMA_KEYS = new Set<string>([
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'additionalItems',
  'unevaluatedItems',
  'unevaluatedProperties',
])

/** Array-of-subschemas keywords whose elements may be schema objects or boolean schemas. */
const SUBSCHEMA_ARRAY_KEYS = new Set<string>([
  'prefixItems',
  'anyOf',
  'oneOf',
  'allOf',
])

/** Narrow an unknown value to a plain key-value record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalize an identifier or title by lowercasing and removing spaces, underscores, and hyphens. */
function normalizeTitleIdentifier(text: string): string {
  return text.toLowerCase().replace(/[\s_-]+/g, '')
}

/** Whether a trimmed property `title` merely repeats the property's own key name. */
function isRedundantPropertyTitle(trimmedTitle: string, propertyName: string): boolean {
  const normalizedTitle = normalizeTitleIdentifier(trimmedTitle)
  const normalizedProp = normalizeTitleIdentifier(propertyName)
  return normalizedTitle.length > 0 && normalizedTitle === normalizedProp
}

/** Deep-clone a JSON-like value verbatim without stripping schema keywords inside data literals. */
function cloneDataValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return []
    ancestors.add(value)
    const cloned = value.map(item => cloneDataValue(item, ancestors))
    ancestors.delete(value)
    return cloned
  }
  if (isPlainRecord(value)) {
    if (ancestors.has(value)) return {}
    ancestors.add(value)
    const cloned: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      cloned[key] = cloneDataValue(entry, ancestors)
    }
    ancestors.delete(value)
    return cloned
  }
  return value
}

/** Recursively compact one JSON Schema object node without mutating the input. */
function compactSchemaObject(
  node: Record<string, unknown>,
  propertyName: string | undefined,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  if (ancestors.has(node)) return {}
  ancestors.add(node)

  const compacted: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue
    if (STRIPPED_METADATA_KEYS.has(key)) continue
    if (key === 'deprecated' && value === false) continue

    if (key === 'description' && typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) compacted.description = trimmed
      continue
    }

    if (key === 'title' && typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length === 0) continue
      if (propertyName !== undefined && isRedundantPropertyTitle(trimmed, propertyName)) continue
      compacted.title = trimmed
      continue
    }

    if (key === 'properties' && isPlainRecord(value)) {
      const properties: Record<string, unknown> = {}
      for (const [propKey, propValue] of Object.entries(value)) {
        if (propValue === undefined) continue
        properties[propKey] = isPlainRecord(propValue)
          ? compactSchemaObject(propValue, propKey, ancestors)
          : cloneDataValue(propValue, ancestors)
      }
      compacted.properties = properties
      continue
    }

    if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainRecord(value)) {
      const mapCopy: Record<string, unknown> = {}
      for (const [entryKey, entryValue] of Object.entries(value)) {
        if (entryValue === undefined) continue
        mapCopy[entryKey] = isPlainRecord(entryValue)
          ? compactSchemaObject(entryValue, undefined, ancestors)
          : cloneDataValue(entryValue, ancestors)
      }
      compacted[key] = mapCopy
      continue
    }

    if (key === 'items') {
      if (isPlainRecord(value)) {
        compacted.items = compactSchemaObject(value, undefined, ancestors)
      } else if (Array.isArray(value)) {
        compacted.items = value.map(item => isPlainRecord(item)
          ? compactSchemaObject(item, undefined, ancestors)
          : cloneDataValue(item, ancestors))
      } else {
        compacted.items = cloneDataValue(value, ancestors)
      }
      continue
    }

    if (SINGLE_SUBSCHEMA_KEYS.has(key)) {
      compacted[key] = isPlainRecord(value)
        ? compactSchemaObject(value, undefined, ancestors)
        : cloneDataValue(value, ancestors)
      continue
    }

    if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      compacted[key] = value.map(item => isPlainRecord(item)
        ? compactSchemaObject(item, undefined, ancestors)
        : cloneDataValue(item, ancestors))
      continue
    }

    compacted[key] = cloneDataValue(value, ancestors)
  }

  ancestors.delete(node)
  return compacted
}

/**
 * Compact a raw MCP tool input JSON Schema object by stripping non-semantic
 * metadata noise while preserving all structural and validation keywords.
 * Pure, non-mutating, and deterministic.
 * @param schema - Raw JSON Schema object to compact.
 * @returns A newly allocated compacted JSON Schema object.
 */
export function compactToolInputSchema(schema: Record<string, unknown>): Record<string, unknown>
/**
 * Compact a typed `dsh-tools` {@link JsonSchemaNode} by stripping non-semantic
 * metadata noise while preserving all structural and validation keywords.
 * Pure, non-mutating, and deterministic.
 * @param schema - Typed JSON Schema node to compact.
 * @returns A newly allocated compacted {@link JsonSchemaNode}.
 */
export function compactToolInputSchema(schema: JsonSchemaNode): JsonSchemaNode
export function compactToolInputSchema(
  schema: Record<string, unknown> | JsonSchemaNode,
): Record<string, unknown> | JsonSchemaNode {
  const raw: unknown = schema
  if (!isPlainRecord(raw)) return {}
  return compactSchemaObject(raw, undefined, new WeakSet())
}

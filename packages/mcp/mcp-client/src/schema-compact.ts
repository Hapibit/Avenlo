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

/** Maximum recursion depth for schema compaction and literal data cloning. */
const MAX_SCHEMA_DEPTH = 64

/** Narrow an unknown value to a plain key-value record. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Define an own enumerable data property safely without mutating `[[Prototype]]` on `"__proto__"`. */
function defineOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
    return
  }
  obj[key] = value
}

/** Normalize an identifier or title by lowercasing and removing spaces, underscores, and hyphens. */
function normalizeTitleIdentifier(text: string): string {
  return text.toLowerCase().replace(/[\s_-]+/gu, '')
}

/** Whether a trimmed property `title` merely repeats the property's own key name. */
function isRedundantPropertyTitle(trimmedTitle: string, propertyName: string): boolean {
  const normalizedTitle = normalizeTitleIdentifier(trimmedTitle)
  const normalizedProp = normalizeTitleIdentifier(propertyName)
  return normalizedTitle.length > 0 && normalizedTitle === normalizedProp
}

interface CompactState {
  readonly ancestors: WeakSet<object>
  readonly schemaMemo: WeakMap<object, Record<string, unknown>>
  readonly schemaDepthMemo: WeakMap<object, Map<number, Record<string, unknown>>>
  readonly dataMemo: WeakMap<object, unknown>
  readonly dataDepthMemo: WeakMap<object, Map<number, unknown>>
}

interface CompactNodeResult<T> {
  readonly value: T
  readonly hitCycle: boolean
  readonly hitDepth: boolean
}

function storeDepthMemo<T>(
  cache: WeakMap<object, Map<number, T>>,
  node: object,
  depth: number,
  value: T,
): void {
  let byDepth = cache.get(node)
  if (byDepth === undefined) {
    byDepth = new Map()
    cache.set(node, byDepth)
  }
  byDepth.set(depth, value)
}

/** Deep-clone a JSON-like value verbatim without stripping schema keywords inside data literals. */
function cloneDataValue(value: unknown, depth: number, state: CompactState): CompactNodeResult<unknown> {
  if (Array.isArray(value)) {
    if (state.ancestors.has(value)) return { value: [], hitCycle: true, hitDepth: false }
    const cached = state.dataMemo.get(value)
    if (cached !== undefined) return { value: cached, hitCycle: false, hitDepth: false }
    if (depth >= MAX_SCHEMA_DEPTH) return { value: [], hitCycle: false, hitDepth: true }
    const cachedAtDepth = state.dataDepthMemo.get(value)?.get(depth)
    if (cachedAtDepth !== undefined) return { value: cachedAtDepth, hitCycle: false, hitDepth: true }

    state.ancestors.add(value)
    let hitCycle = false
    let hitDepth = false
    const cloned: unknown[] = []
    for (const item of value) {
      const child = cloneDataValue(item, depth + 1, state)
      if (child.hitCycle) hitCycle = true
      if (child.hitDepth) hitDepth = true
      cloned.push(child.value)
    }
    state.ancestors.delete(value)

    if (!hitCycle && !hitDepth) {
      state.dataMemo.set(value, cloned)
    } else if (!hitCycle && hitDepth) {
      storeDepthMemo(state.dataDepthMemo, value, depth, cloned)
    }
    return { value: cloned, hitCycle, hitDepth }
  }
  if (isPlainRecord(value)) {
    if (state.ancestors.has(value)) return { value: {}, hitCycle: true, hitDepth: false }
    const cached = state.dataMemo.get(value)
    if (cached !== undefined) return { value: cached, hitCycle: false, hitDepth: false }
    if (depth >= MAX_SCHEMA_DEPTH) return { value: {}, hitCycle: false, hitDepth: true }
    const cachedAtDepth = state.dataDepthMemo.get(value)?.get(depth)
    if (cachedAtDepth !== undefined) return { value: cachedAtDepth, hitCycle: false, hitDepth: true }

    state.ancestors.add(value)
    let hitCycle = false
    let hitDepth = false
    const cloned: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue
      const child = cloneDataValue(entry, depth + 1, state)
      if (child.hitCycle) hitCycle = true
      if (child.hitDepth) hitDepth = true
      defineOwnProp(cloned, key, child.value)
    }
    state.ancestors.delete(value)

    if (!hitCycle && !hitDepth) {
      state.dataMemo.set(value, cloned)
    } else if (!hitCycle && hitDepth) {
      storeDepthMemo(state.dataDepthMemo, value, depth, cloned)
    }
    return { value: cloned, hitCycle, hitDepth }
  }
  return { value, hitCycle: false, hitDepth: false }
}

/** Strip a redundant `title` from a memoized canonical property schema without mutating the cached copy. */
function compactPropertySchema(
  node: Record<string, unknown>,
  propertyName: string,
  depth: number,
  state: CompactState,
): CompactNodeResult<Record<string, unknown>> {
  const base = compactSchemaObject(node, depth, state)
  const title = Object.hasOwn(base.value, 'title') ? base.value.title : undefined
  if (typeof title !== 'string' || !isRedundantPropertyTitle(title, propertyName)) {
    return base
  }
  const withoutTitle: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(base.value)) {
    if (key === 'title') continue
    defineOwnProp(withoutTitle, key, entry)
  }
  return { value: withoutTitle, hitCycle: base.hitCycle, hitDepth: base.hitDepth }
}

/** Recursively compact one JSON Schema object node canonically without mutating the input. */
function compactSchemaObject(
  node: Record<string, unknown>,
  depth: number,
  state: CompactState,
): CompactNodeResult<Record<string, unknown>> {
  if (state.ancestors.has(node)) return { value: {}, hitCycle: true, hitDepth: false }
  const cached = state.schemaMemo.get(node)
  if (cached !== undefined) return { value: cached, hitCycle: false, hitDepth: false }
  if (depth >= MAX_SCHEMA_DEPTH) return { value: {}, hitCycle: false, hitDepth: true }
  const cachedAtDepth = state.schemaDepthMemo.get(node)?.get(depth)
  if (cachedAtDepth !== undefined) return { value: cachedAtDepth, hitCycle: false, hitDepth: true }

  state.ancestors.add(node)
  const flags = { hitCycle: false, hitDepth: false }
  const record = <T>(res: CompactNodeResult<T>): T => {
    if (res.hitCycle) flags.hitCycle = true
    if (res.hitDepth) flags.hitDepth = true
    return res.value
  }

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
      compacted.title = trimmed
      continue
    }

    if (key === 'properties' && isPlainRecord(value)) {
      const properties: Record<string, unknown> = {}
      for (const [propKey, propValue] of Object.entries(value)) {
        if (propValue === undefined) continue
        const child = isPlainRecord(propValue)
          ? compactPropertySchema(propValue, propKey, depth + 1, state)
          : cloneDataValue(propValue, depth + 1, state)
        defineOwnProp(properties, propKey, record(child))
      }
      defineOwnProp(compacted, key, properties)
      continue
    }

    if (SUBSCHEMA_MAP_KEYS.has(key) && isPlainRecord(value)) {
      const mapCopy: Record<string, unknown> = {}
      for (const [entryKey, entryValue] of Object.entries(value)) {
        if (entryValue === undefined) continue
        const child = isPlainRecord(entryValue)
          ? compactSchemaObject(entryValue, depth + 1, state)
          : cloneDataValue(entryValue, depth + 1, state)
        defineOwnProp(mapCopy, entryKey, record(child))
      }
      defineOwnProp(compacted, key, mapCopy)
      continue
    }

    if (key === 'items') {
      if (isPlainRecord(value)) {
        defineOwnProp(compacted, key, record(compactSchemaObject(value, depth + 1, state)))
      } else if (Array.isArray(value)) {
        defineOwnProp(
          compacted,
          key,
          value.map(item => record(isPlainRecord(item)
            ? compactSchemaObject(item, depth + 1, state)
            : cloneDataValue(item, depth + 1, state))),
        )
      } else {
        defineOwnProp(compacted, key, record(cloneDataValue(value, depth + 1, state)))
      }
      continue
    }

    if (SINGLE_SUBSCHEMA_KEYS.has(key)) {
      const child = isPlainRecord(value)
        ? compactSchemaObject(value, depth + 1, state)
        : cloneDataValue(value, depth + 1, state)
      defineOwnProp(compacted, key, record(child))
      continue
    }

    if (SUBSCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      defineOwnProp(
        compacted,
        key,
        value.map(item => record(isPlainRecord(item)
          ? compactSchemaObject(item, depth + 1, state)
          : cloneDataValue(item, depth + 1, state))),
      )
      continue
    }

    defineOwnProp(compacted, key, record(cloneDataValue(value, depth + 1, state)))
  }

  state.ancestors.delete(node)
  if (!flags.hitCycle && !flags.hitDepth) {
    state.schemaMemo.set(node, compacted)
  } else if (!flags.hitCycle && flags.hitDepth) {
    storeDepthMemo(state.schemaDepthMemo, node, depth, compacted)
  }
  return { value: compacted, hitCycle: flags.hitCycle, hitDepth: flags.hitDepth }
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
  const state: CompactState = {
    ancestors: new WeakSet(),
    schemaMemo: new WeakMap(),
    schemaDepthMemo: new WeakMap(),
    dataMemo: new WeakMap(),
    dataDepthMemo: new WeakMap(),
  }
  return compactSchemaObject(raw, 0, state).value
}

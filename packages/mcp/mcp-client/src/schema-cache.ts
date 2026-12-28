/**
 * Bounded LRU caches and single-hash canonical digestion for MCP tool schemas.
 * @module
 */

import { createHash } from 'node:crypto'
import { types } from 'node:util'
import type { JsonSchemaType, Tool } from '@modelcontextprotocol/client'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { describeError } from './diagnostic.ts'
import { freezeDetachedParameters } from './freeze-parameters.ts'
import { compactToolInputSchema } from './schema-compact.ts'

/** Maximum number of entries retained by each schema LRU cache. */
export const MAX_SCHEMA_CACHE_ENTRIES = 512

/** Maximum canonical JSON string length eligible for LRU caching. */
export const MAX_CACHEABLE_JSON_CHARS = 65_536

const MAX_SERIALIZE_DEPTH = 64
const MAX_PLAIN_TREE_NODES = 4_096
const MAX_INLINE_NODE_CHARS = 16_384

/** A tool's compiled structured-output check, or why its advertised output schema cannot be compiled. */
export type OutputCheck = { compileError: string } | {
  /**
   * @param structured - `structuredContent` of a successful result.
   * @returns why the value violates the advertised output schema, or undefined when it conforms.
   */
  check(structured: unknown): string | undefined
}

interface DigestMemoEntry {
  readonly token: string
  readonly maxObjDepth: number
}

interface DigestState {
  readonly ancestors: WeakSet<object>
  readonly memo: WeakMap<object, DigestMemoEntry>
  readonly depthMemo: WeakMap<object, Map<number, string>>
}

interface DigestNodeResult {
  readonly token: string
  readonly hitCycle: boolean
  readonly hitDepth: boolean
  readonly maxObjDepth: number
}

function encodePrimitiveToken(value: unknown): string {
  if (value === undefined) return 'u:'
  if (value === null) return 'n:'
  if (typeof value === 'boolean') return value ? 't:' : 'f:'
  if (typeof value === 'number') return `m:${Object.is(value, -0) ? '0' : String(value)};`
  if (typeof value === 'string') return `s:${value.length}:${value};`
  if (typeof value === 'bigint') return `g:${value.toString()};`
  if (typeof value === 'symbol') return `y:${String(value).length}:${String(value)};`
  return 'x:'
}

function serializeCanonicalNode(value: unknown, depth: number, state: DigestState): DigestNodeResult {
  if (value === null || typeof value !== 'object') {
    return { token: encodePrimitiveToken(value), hitCycle: false, hitDepth: false, maxObjDepth: -1 }
  }
  if (state.ancestors.has(value)) return { token: 'c:', hitCycle: true, hitDepth: false, maxObjDepth: 0 }
  if (depth >= MAX_SERIALIZE_DEPTH) return { token: 'd:', hitCycle: false, hitDepth: true, maxObjDepth: 0 }
  const cached = state.memo.get(value)
  if (cached !== undefined && depth + cached.maxObjDepth < MAX_SERIALIZE_DEPTH) {
    return { token: cached.token, hitCycle: false, hitDepth: false, maxObjDepth: cached.maxObjDepth }
  }
  const cachedAtDepth = state.depthMemo.get(value)?.get(depth)
  if (cachedAtDepth !== undefined) return { token: cachedAtDepth, hitCycle: false, hitDepth: true, maxObjDepth: 0 }

  state.ancestors.add(value)
  let hitCycle = false
  let hitDepth = false
  let maxObjDepth = 0
  const parts: string[] = []
  if (Array.isArray(value)) {
    parts.push(`a:${value.length}:`)
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index]
      if (item === undefined) {
        parts.push('n:')
      } else {
        const child = serializeCanonicalNode(item, depth + 1, state)
        hitCycle ||= child.hitCycle
        hitDepth ||= child.hitDepth
        maxObjDepth = Math.max(maxObjDepth, child.maxObjDepth + 1)
        parts.push(child.token)
      }
    }
  } else {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => {
        if (left < right) return -1
        if (left > right) return 1
        return 0
      })
    parts.push(`o:${entries.length}:`)
    for (const [key, entry] of entries) {
      const child = serializeCanonicalNode(entry, depth + 1, state)
      hitCycle ||= child.hitCycle
      hitDepth ||= child.hitDepth
      maxObjDepth = Math.max(maxObjDepth, child.maxObjDepth + 1)
      parts.push(`${key.length}:${key}=`, child.token)
    }
  }
  parts.push(';')
  state.ancestors.delete(value)

  const rawToken = parts.join('')
  const token = depth > 0 && rawToken.length > MAX_INLINE_NODE_CHARS
    ? `h:${createHash('sha256').update(rawToken).digest('hex')};`
    : rawToken
  if (!hitCycle && !hitDepth) {
    state.memo.set(value, { token, maxObjDepth })
  } else if (!hitCycle && hitDepth) {
    const byDepth = state.depthMemo.get(value) ?? new Map<number, string>()
    byDepth.set(depth, token)
    state.depthMemo.set(value, byDepth)
  }
  return { token, hitCycle, hitDepth, maxObjDepth }
}

/**
 * Compute a deterministic, collision-resistant SHA-256 hex digest for any JSON-like value.
 * @param value - Value to digest canonically.
 * @returns Lowercase 64-character SHA-256 hex digest.
 */
export function stableDigestValue(value: unknown): string {
  const state: DigestState = { ancestors: new WeakSet(), memo: new WeakMap(), depthMemo: new WeakMap() }
  return createHash('sha256').update(serializeCanonicalNode(value, 0, state).token).digest('hex')
}

function isPlainEnumerableData(desc: PropertyDescriptor | undefined): desc is PropertyDescriptor {
  return desc !== undefined && desc.get === undefined && desc.set === undefined && desc.enumerable === true
}

interface PlainJsonScanState {
  readonly seen: Set<object>
  visited: number
  hasSubschemaIdentifier: boolean
}

interface PlainJsonCacheKey {
  readonly key: string
  readonly hasSubschemaIdentifier: boolean
}

function isPlainJsonNode(value: unknown, depth: number, state: PlainJsonScanState): boolean {
  if (state.visited >= MAX_PLAIN_TREE_NODES) return false
  state.visited += 1
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object' || depth >= MAX_SERIALIZE_DEPTH || types.isProxy(value)) return false
  if (state.seen.has(value)) return false
  state.seen.add(value)

  const proto: unknown = Object.getPrototypeOf(value)
  if (Array.isArray(value)) {
    if (proto !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) return false
    for (let index = 0; index < value.length; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, index)
      if (!isPlainEnumerableData(desc) || !isPlainJsonNode(desc.value, depth + 1, state)) return false
    }
    return true
  }
  if (proto !== Object.prototype) return false
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false
    if (key === '$id' || key === '$anchor' || key === '$dynamicAnchor') {
      state.hasSubschemaIdentifier = true
    }
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!isPlainEnumerableData(desc) || !isPlainJsonNode(desc.value, depth + 1, state)) return false
  }
  return true
}

function tryPlainJsonCacheKey(value: unknown): PlainJsonCacheKey | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const state: PlainJsonScanState = { seen: new Set(), visited: 0, hasSubschemaIdentifier: false }
  if (!isPlainJsonNode(value, 0, state)) return undefined
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized !== 'string' || serialized.length > MAX_CACHEABLE_JSON_CHARS) return undefined
    return { key: serialized, hasSubschemaIdentifier: state.hasSubschemaIdentifier }
  } catch {
    return undefined
  }
}

function lruGet<T>(cache: Map<string, T>, key: string): T | undefined {
  const hit = cache.get(key)
  if (hit === undefined) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function lruSet<T>(cache: Map<string, T>, key: string, value: T): boolean {
  if (cache.has(key)) {
    cache.delete(key)
    cache.set(key, value)
    return false
  }
  const oldest = cache.size >= MAX_SCHEMA_CACHE_ENTRIES ? cache.keys().next().value : undefined
  if (oldest !== undefined) cache.delete(oldest)
  cache.set(key, value)
  return oldest !== undefined
}

const compactSchemaCache = new Map<string, Record<string, unknown>>()

/**
 * Compact and deeply freeze an MCP tool input schema with bounded LRU caching.
 * Exotic, cyclic, oversized, or non-plain inputs bypass the cache safely.
 * @param raw - Raw MCP tool input schema object.
 * @returns A compacted schema object, deeply frozen and shared when cacheable.
 */
export function compactToolInputSchemaFrozenCached(raw: Record<string, unknown>): Record<string, unknown> {
  const cacheKey = tryPlainJsonCacheKey(raw)
  if (cacheKey === undefined) return compactToolInputSchema(raw)
  const hit = lruGet(compactSchemaCache, cacheKey.key)
  if (hit !== undefined) return hit
  const frozen = freezeDetachedParameters(compactToolInputSchema(raw))
  if (isDeepFrozen(frozen)) lruSet(compactSchemaCache, cacheKey.key, frozen)
  return frozen
}

const ORIGINAL_GET_VALIDATOR: unknown = Object.getOwnPropertyDescriptor(
  AjvJsonSchemaValidator.prototype,
  'getValidator',
)?.value
const outputCheckCache = new Map<string, OutputCheck>()
let outputValidator = new AjvJsonSchemaValidator()
let outputValidatorEvictions = 0

function compileWithValidator(validators: AjvJsonSchemaValidator, schema: unknown): OutputCheck {
  let validate: ReturnType<AjvJsonSchemaValidator['getValidator']>
  try {
    validate = validators.getValidator(schema as JsonSchemaType)
  } catch (error) {
    return { compileError: describeError(error) }
  }
  return {
    check(structured) {
      if (structured === undefined) return 'the tool has an output schema but returned no structured content'
      try {
        const result = validate(structured)
        return result.valid ? undefined : `structured content does not match the output schema: ${result.errorMessage}`
      } catch (error) {
        return `structured content could not be validated: ${describeError(error)}`
      }
    },
  }
}

/**
 * Compile one tool's advertised output schema with bounded LRU caching and Ajv rotation.
 * Exotic, cyclic, oversized, or spied-validator calls bypass the cache safely.
 * @param tool - Listed tool; a tool without `outputSchema` needs no check.
 * @returns The compiled check, a compile failure, or undefined without an output schema.
 */
export function compileOutputCheckCached(tool: Tool): OutputCheck | undefined {
  const schema = tool.outputSchema
  if (schema === undefined) return undefined
  const currentGetValidator: unknown = Object.getOwnPropertyDescriptor(
    AjvJsonSchemaValidator.prototype,
    'getValidator',
  )?.value
  if (currentGetValidator !== ORIGINAL_GET_VALIDATOR) return compileWithValidator(outputValidator, schema)
  const cacheKey = tryPlainJsonCacheKey(schema)
  if (cacheKey === undefined) return compileWithValidator(new AjvJsonSchemaValidator(), schema)
  const hit = lruGet(outputCheckCache, cacheKey.key)
  if (hit !== undefined) return hit
  // Any `$id`/`$anchor`/`$dynamicAnchor` registers in Ajv's ref table and could leak across servers.
  const validator = cacheKey.hasSubschemaIdentifier
    ? new AjvJsonSchemaValidator()
    : outputValidator
  const compiled = compileWithValidator(validator, schema)
  if (lruSet(outputCheckCache, cacheKey.key, compiled) && ++outputValidatorEvictions >= MAX_SCHEMA_CACHE_ENTRIES) {
    outputValidator = new AjvJsonSchemaValidator()
    outputValidatorEvictions = 0
  }
  return compiled
}

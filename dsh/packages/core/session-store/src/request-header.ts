/**
 * Request-header reconstruction utilities over full `request/header` session
 * events. Anyone holding a session log reconstructs the {@link EpochHeader}
 * any request was built under by taking the latest canonical snapshot; the
 * loop uses the same equality helper to avoid logging unchanged headers. The
 * route metadata of `request/context` events is reconstructed the same way.
 *
 * @module @deepseek-ai/dsh-session-store/request-header
 */

import { callConfigEquals } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, RequestContext, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionStateDefinition } from '@deepseek-ai/dsh-session-data'
import { isDeepFrozen, isRuntimeProxy } from '@deepseek-ai/dsh-util-values'

/**
 * Normalize a header to canonical form: an empty tool list becomes an absent
 * field, matching how requests are built. Logging, folding, and comparison use
 * this one representation.
 * @param header - the header to normalize (not mutated).
 * @returns the canonical header.
 */
export function canonicalHeader(header: EpochHeader): EpochHeader {
  const adapterDefaults = header.adapterDefaults
  return {
    config: header.config,
    ...adapterDefaults?.reasoningEffort === true || adapterDefaults?.maxTokens === true
      ? { adapterDefaults }
      : {},
    ...header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {},
  }
}

/**
 * Cached canonical JSON representations for deeply frozen {@link ToolSchema} objects.
 * Entries are only read and written when {@link isDeepFrozen} holds so mutable or
 * shallow-frozen schemas never serve stale serializations.
 */
const serializedSchemaCache = new WeakMap<ToolSchema, string>()

/**
 * Cached canonical JSON representations for deeply frozen `ToolSchema.parameters` objects.
 * Entries are only read and written when {@link isDeepFrozen} holds so mutable or
 * shallow-frozen parameter schemas never serve stale serializations.
 */
const serializedParametersCache = new WeakMap<Record<string, unknown>, string>()

/** Canonical JSON representation of one tool schema, memoized only when deeply frozen. */
function serializedSchema(schema: ToolSchema): string {
  if (!isDeepFrozen(schema)) return JSON.stringify(schema)
  const cached = serializedSchemaCache.get(schema)
  if (cached !== undefined) return cached
  const serialized = JSON.stringify(schema)
  serializedSchemaCache.set(schema, serialized)
  return serialized
}

/** Canonical JSON representation of one parameter schema, memoized only when deeply frozen. */
function serializedParameters(parameters: Record<string, unknown>): string {
  if (!isDeepFrozen(parameters)) return JSON.stringify(parameters)
  const cached = serializedParametersCache.get(parameters)
  if (cached !== undefined) return cached
  const serialized = JSON.stringify(parameters)
  serializedParametersCache.set(parameters, serialized)
  return serialized
}

function isStandardSchemaKey(key: string): boolean {
  return key === 'name' || key === 'description' || key === 'parameters' || key === 'deferLoading'
}

/**
 * Report whether a schema object has only plain own enumerable data properties
 * on a plain prototype without a `toJSON` hook or `Proxy` wrapper. Deeply frozen
 * schemas already satisfy this by construction of {@link isDeepFrozen}.
 */
function hasOnlyPlainDataProps(schema: ToolSchema, keys: readonly string[]): boolean {
  if (isDeepFrozen(schema)) return true
  if (isRuntimeProxy(schema) !== false) return false
  const proto: unknown = Object.getPrototypeOf(schema)
  if (proto !== Object.prototype && proto !== null) return false
  if ('toJSON' in schema) return false
  if (Object.getOwnPropertyNames(schema).length !== keys.length) return false
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (key === undefined) return false
    const desc = Object.getOwnPropertyDescriptor(schema, key)
    if (desc === undefined || desc.get !== undefined || desc.set !== undefined) return false
  }
  return true
}

/**
 * Report whether two schemas share the exact same ordered set of standard
 * {@link ToolSchema} keys (preserving wire JSON key order) with no extra keys.
 */
function hasMatchingStandardSchemaKeys(aKeys: readonly string[], bKeys: readonly string[]): boolean {
  if (aKeys.length !== bKeys.length || aKeys.length > 4) return false
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i]
    if (key === undefined || key !== bKeys[i] || !isStandardSchemaKey(key)) return false
  }
  return true
}

/** Canonical JSON equality for tool schemas assembled through the same path. */
function sameSchema(a: ToolSchema, b: ToolSchema): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (!hasOnlyPlainDataProps(a, aKeys) || !hasOnlyPlainDataProps(b, bKeys)) {
    return serializedSchema(a) === serializedSchema(b)
  }
  if (
    a.name !== b.name
    || a.description !== b.description
    || a.deferLoading !== b.deferLoading
  ) return false
  if (hasMatchingStandardSchemaKeys(aKeys, bKeys)) {
    if (a.parameters === b.parameters) return true
    if (isDeepFrozen(a.parameters) && isDeepFrozen(b.parameters)) {
      return serializedParameters(a.parameters) === serializedParameters(b.parameters)
    }
  }
  return serializedSchema(a) === serializedSchema(b)
}

/**
 * Field-wise equality over canonical headers. Tool schemas compare in order.
 * @param a - one canonical header.
 * @param b - the other.
 * @returns whether config, adapter defaults, and tools all match.
 */
export function headerEquals(a: EpochHeader, b: EpochHeader): boolean {
  if (!callConfigEquals(a.config, b.config)) return false
  if (a === b) return true
  if (
    a.adapterDefaults?.reasoningEffort !== b.adapterDefaults?.reasoningEffort
    || a.adapterDefaults?.maxTokens !== b.adapterDefaults?.maxTokens
  ) return false
  const at = a.tools
  const bt = b.tools
  if (at === bt) return true
  if (at === undefined || at.length === 0) return bt === undefined || bt.length === 0
  if (bt === undefined || at.length !== bt.length) return false
  for (let i = 0; i < at.length; i += 1) {
    const left = at[i]
    const right = bt[i]
    if (left === right) continue
    if (left === undefined || right === undefined || !sameSchema(left, right)) return false
  }
  return true
}

/** Request-header transition: a `request/header` event yields its canonical header; any other event returns `state` itself. */
function applyRequestHeader(state: EpochHeader | null, event: SessionEvent): EpochHeader | null {
  return event.type === 'request/header' ? canonicalHeader(event.data.header) : state
}

/** Request-context transition: a `request/context` event yields a copy of its route metadata; any other event returns `state` itself. */
function applyRequestContext(state: RequestContext | null, event: SessionEvent): RequestContext | null {
  return event.type === 'request/context' ? { ...event.data } : state
}

/**
 * State definition that `Session.requestHeader()` reads: the canonical
 * {@link EpochHeader} of the latest `request/header` event, or `null` before
 * the first one.
 */
export const requestHeaderStateDefinition = {
  key: 'requestHeader',
  init: () => null,
  apply: applyRequestHeader,
} satisfies SessionStateDefinition<'requestHeader', EpochHeader | null>

/**
 * State definition that `Session.requestContext()` reads: a copy of the latest
 * `request/context` event's route metadata, or `null` before the first one.
 */
export const requestContextStateDefinition = {
  key: 'requestContext',
  init: () => null,
  apply: applyRequestContext,
} satisfies SessionStateDefinition<'requestContext', RequestContext | null>

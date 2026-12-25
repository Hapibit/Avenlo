/** Map system snapshots, tool changes, and conversation turns to Messages using the configured route capability. */

import { LlmError, requestImageHandleText } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, ImageAttachmentAccessResolver, Message, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { DeepSeekConnectionOptions as Connection } from './types.ts'
import type { DeepSeekFileId } from './file-id.ts'
import { readReplay } from './replay.ts'
import type { WireBlock, WireInput, WireMessage, WireRequest } from './wire-types.ts'

/** Maximum raw image byte length eligible for base64 memoization (20 MiB). */
const MAX_CACHED_BASE64_IMAGE_BYTES = 20 * 1024 * 1024

/** Maximum entry count retained in the keyed base64 image LRU cache. */
export const MAX_BASE64_LRU_ENTRIES = 64

/** Maximum total encoded base64 byte budget retained in the keyed LRU cache (48 MiB). */
export const MAX_BASE64_LRU_BYTES = 48 * 1024 * 1024

/** Bounded keyed LRU + GC-safe WeakMap cache for zero-copy base64 image encoding. */
export interface Base64ImageCache {
  /** Encode immutable image bytes, reusing keyed LRU or GC-safe WeakMap memoization. */
  encode(data: Uint8Array, cacheKey?: string): string
  /** Current number of keyed entries retained in the LRU cache. */
  readonly size: number
  /** Total encoded base64 byte count retained in the LRU cache. */
  readonly totalBytes: number
  /** Clear all keyed LRU entries and reset retained byte accounting. */
  clear(): void
}

function unsupported(type: string): never {
  throw new LlmError(`DeepSeek Messages cannot represent ${type}`, 'UNSUPPORTED_CONTENT')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function canonicalizePlainObject(
  value: Record<string, unknown>,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  if (ancestors.has(value)) return value
  ancestors.add(value)
  try {
    const keys = Object.keys(value).sort()
    const sorted: Record<string, unknown> = {}
    for (const key of keys) {
      const canonical = canonicalizeWireValueInner(value[key], ancestors)
      if (key === '__proto__') {
        Object.defineProperty(sorted, key, {
          value: canonical,
          enumerable: true,
          writable: true,
          configurable: true,
        })
      } else {
        sorted[key] = canonical
      }
    }
    return sorted
  } finally {
    ancestors.delete(value)
  }
}

function canonicalizeWireValueInner(value: unknown, ancestors: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return value
    ancestors.add(value)
    try {
      return value.map(item => canonicalizeWireValueInner(item, ancestors))
    } finally {
      ancestors.delete(value)
    }
  }
  if (isPlainObject(value)) {
    return canonicalizePlainObject(value, ancestors)
  }
  return value
}

/**
 * Recursively canonicalize a wire JSON value by sorting plain object keys
 * lexicographically while preserving arrays, primitives, non-plain objects,
 * and cyclic references safely without mutating the input.
 * @param value - Value to canonicalize for deterministic JSON serialization.
 * @returns A canonicalized copy for plain objects and arrays, or the original value otherwise.
 */
export function canonicalizeWireValue(value: unknown): unknown {
  return canonicalizeWireValueInner(value, new WeakSet())
}

function encodeZeroCopyBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
}

/**
 * Create a bounded LRU + GC-safe `WeakMap` base64 image cache so fresh `Uint8Array` buffers read
 * from disk across turns still hit when keyed by stable attachment variant identity.
 * @param maxEntries - Maximum keyed entries retained in the LRU map.
 * @param maxBytes - Maximum total encoded base64 byte count retained in the LRU map.
 * @returns Isolated base64 image cache instance.
 */
export function createBase64ImageCache(
  maxEntries: number = MAX_BASE64_LRU_ENTRIES,
  maxBytes: number = MAX_BASE64_LRU_BYTES,
): Base64ImageCache {
  const weakCache = new WeakMap<Uint8Array, string>()
  const lru = new Map<string, string>()
  let totalBytes = 0

  return {
    get size(): number {
      return lru.size
    },
    get totalBytes(): number {
      return totalBytes
    },
    clear(): void {
      lru.clear()
      totalBytes = 0
    },
    encode(data: Uint8Array, cacheKey?: string): string {
      if (data.byteLength > MAX_CACHED_BASE64_IMAGE_BYTES) {
        return encodeZeroCopyBase64(data)
      }
      if (cacheKey !== undefined && cacheKey.length > 0) {
        const hit = lru.get(cacheKey)
        if (hit !== undefined) {
          lru.delete(cacheKey)
          lru.set(cacheKey, hit)
          return hit
        }
        const encoded = weakCache.get(data) ?? encodeZeroCopyBase64(data)
        weakCache.set(data, encoded)
        if (maxEntries > 0 && encoded.length <= maxBytes) {
          for (const [oldKey, oldValue] of lru) {
            if (lru.size < maxEntries && totalBytes + encoded.length <= maxBytes) break
            lru.delete(oldKey)
            totalBytes -= oldValue.length
          }
          lru.set(cacheKey, encoded)
          totalBytes += encoded.length
        }
        return encoded
      }
      const cached = weakCache.get(data)
      if (cached !== undefined) return cached
      const encoded = encodeZeroCopyBase64(data)
      weakCache.set(data, encoded)
      return encoded
    },
  }
}

const defaultBase64ImageCache = createBase64ImageCache()

function requestImageCacheKey(attachment: ImageAttachmentRef, version: RequestImageAttachment): string {
  return `${version.variantId}|${attachment.attachmentId}|${version.mediaType}|${version.width}x${version.height}|${version.data.byteLength}`
}

/**
 * Encode immutable inline image bytes to RFC 4648 base64, memoizing across turns in a bounded
 * keyed LRU cache (max 64 entries / 48 MiB encoded bytes) when `cacheKey` is supplied, or in a
 * GC-safe `WeakMap` keyed by the `Uint8Array` instance otherwise, up to 20 MiB raw bytes.
 * @param data - Immutable encoded image bytes.
 * @param cacheKey - Optional deterministic attachment-variant identity key for cross-turn LRU hits.
 * @returns Base64-encoded image string.
 */
export function encodeImageBase64Cached(data: Uint8Array, cacheKey?: string): string {
  return defaultBase64ImageCache.encode(data, cacheKey)
}

/** Historical arguments that Messages cannot represent use empty input; durable content stays unchanged. */
function toolInput(raw: string): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(raw) } catch (_invalidToolHistoryJson) {
    return {}
  }
  return isPlainObject(value)
    ? canonicalizePlainObject(value, new WeakSet())
    : {}
}

function assistant(message: Message, model: string, onReplayDegrade?: (reason: string) => void): WireBlock[] {
  const replay = readReplay(message, model, onReplayDegrade)
  return message.content.flatMap((block, index): WireBlock | WireBlock[] => {
    switch (block.type) {
      case 'text': return block.text.length === 0 ? [] : { type: 'text', text: block.text }
      case 'reasoning': return {
        type: 'thinking', thinking: block.text,
        ...replay?.[index]?.signature === undefined ? {} : { signature: replay[index].signature },
      }
      case 'tool-call': return { type: 'tool_use', id: block.id, name: block.name, input: toolInput(block.arguments) }
      default: return unsupported(`assistant content ${block.type}`)
    }
  })
}

/** Serialize one complete request using already prepared image bytes.
 * User and tool-result content omits reasoning and tool-call blocks.
 * Empty assistant text blocks and empty user/assistant messages are skipped;
 * empty tool results retain their call ids.
 * Developer messages, already projected for this route by `LlmRuntime`, become
 * system-role updates after the preceding user turn, with tool changes as
 * `tool_addition` and `tool_removal` references to the declared tool.
 * @param options - provider-neutral request.
 * @param connection - validated defaults and thinking policy.
 * @param history - image-projected history with complete system snapshots; durable messages remain unchanged.
 * @param images - request versions for retained images.
 * @param access - execution-world paths for image descriptions.
 * @param onReplayDegrade - diagnostic for discarded native replay metadata.
 * @param fileIds - resolved Files references; omission selects inline image bytes.
 * @returns the Messages API JSON body.
 */
export function serialize(
  options: GenerateOptions, connection: Connection, history: readonly RequestMessage[],
  images: ReadonlyMap<ImageAttachmentRef['attachmentId'], RequestImageAttachment>, access: ImageAttachmentAccessResolver,
  onReplayDegrade?: (reason: string) => void,
  fileIds?: ReadonlyMap<ImageAttachmentRef['attachmentId'], DeepSeekFileId>,
): WireRequest {
  const model = connection.models.find(entry => entry.id === options.model)
  const inHistory = model?.systemPromptUpdate === 'in-history'
  const input = (blocks: readonly ContentBlock[]): WireInput[] => blocks.flatMap((block): WireInput[] => {
    if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text }] : []
    if (block.type === 'reasoning' || block.type === 'tool-call') return []
    if (block.type !== 'image') return unsupported(`user/tool-result content ${block.type}`)
    const version = images.get(block.attachment.attachmentId)
    if (version === undefined) throw new LlmError('DeepSeek Messages request image is missing', 'INVALID_REQUEST')
    const fileId = fileIds?.get(block.attachment.attachmentId)
    if (fileIds !== undefined && fileId === undefined) throw new LlmError('DeepSeek Messages request file id is missing', 'INVALID_REQUEST')
    return [
      { type: 'text', text: requestImageHandleText(block.attachment, version, access(block.attachment)) },
      fileId === undefined
        ? {
          type: 'image',
          source: {
            type: 'base64',
            media_type: version.mediaType,
            data: encodeImageBase64Cached(version.data, requestImageCacheKey(block.attachment, version)),
          },
        }
        : { type: 'image', source: { type: 'file', file_id: fileId } },
    ]
  })
  const messages: WireMessage[] = []
  let historySystem: string | undefined
  const systemUpdates: WireMessage[] = []
  // Harness admits system updates before user input. Messages places the same
  // update after that user/tool-result turn and before the next assistant.
  const flushSystemUpdates = () => {
    if (systemUpdates.length === 0) return
    if (messages.at(-1)?.role !== 'user') return unsupported('system update without a preceding user or tool-result turn')
    messages.push(...systemUpdates.splice(0))
  }
  for (const message of history) {
    if (message.role === 'developer') {
      const content = message.content.flatMap((block): WireBlock[] => {
        switch (block.type) {
          case 'text': return block.text.length === 0 ? [] : [{ type: 'text', text: block.text }]
          case 'tool-addition': return [{ type: 'tool_addition', tool: { type: 'tool_reference', name: block.toolName } }]
          case 'tool-removal': return [{ type: 'tool_removal', tool: { type: 'tool_reference', name: block.toolName } }]
          default: return unsupported(`developer content ${block.type}`)
        }
      })
      if (content.length > 0) systemUpdates.push({ role: 'system', content })
      continue
    }
    if (message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
      return unsupported('tool-change blocks outside developer messages')
    }
    if (message.role === 'system') {
      const texts = message.content.filter(block => block.type === 'text')
      if (texts.length !== message.content.length) return unsupported('non-text system message')
      const text = texts.map(block => block.text).join('')
      if (inHistory && messages.length > 0) {
        if (text.length === 0) return unsupported('empty in-history system update')
        systemUpdates.push({ role: 'system', content: [{ type: 'text', text }] })
      } else {
        historySystem = text
      }
      continue
    }
    const content: WireBlock[] = message.role === 'assistant'
      ? assistant(message, options.model, onReplayDegrade)
      : message.role === 'tool'
        ? [{ type: 'tool_result', tool_use_id: message.toolCallId, content: input(message.content), ...message.isError === undefined ? {} : { is_error: message.isError } }]
        : message.content.flatMap((block): WireBlock[] => input([block]))
    if ((message.role === 'user' || message.role === 'assistant') && content.length === 0) continue
    if (message.role === 'assistant') flushSystemUpdates()
    const wireRole = message.role === 'tool' ? 'user' : message.role
    const previous = messages.at(-1)
    if (previous?.role === wireRole) previous.content.push(...content)
    else messages.push({ role: wireRole, content })
  }
  flushSystemUpdates()
  let pending = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      const calls = message.content.filter(block => block.type === 'tool_use')
      pending = new Set(calls.map(block => block.id))
      if (pending.size !== calls.length) throw new LlmError('DeepSeek Messages duplicate tool call id', 'INVALID_REQUEST')
    } else if (message.role === 'user') {
      const results = message.content.filter(block => block.type === 'tool_result')
      for (const result of results) {
        if (!pending.delete(result.tool_use_id)) throw new LlmError('DeepSeek Messages tool result has no matching call', 'INVALID_REQUEST')
      }
      if (pending.size > 0) throw new LlmError('DeepSeek Messages tool calls need immediate results', 'INVALID_REQUEST')
      message.content = [...results, ...message.content.filter(block => block.type !== 'tool_result')]
    }
  }
  if (pending.size > 0) throw new LlmError('DeepSeek Messages history ends with unresolved tools', 'INVALID_REQUEST')
  const effort = options.reasoningEffort ?? (connection.defaults.reasoningEffort ?? (connection.defaults.thinking === 'disabled' ? 'off' : 'high'))
  // Avenlo: accept the 5-level `xhigh` tier and map it cleanly to DeepSeek's wire `max` effort.
  if (!['off', 'low', 'high', 'xhigh', 'max'].includes(effort) || (connection.defaults.thinking === 'disabled' && effort !== 'off')) {
    throw new LlmError(`DeepSeek Messages does not support reasoning effort ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
  const wireEffort: 'low' | 'high' | 'max' = effort === 'xhigh' ? 'max' : (effort as 'low' | 'high' | 'max')
  const system = [options.system, historySystem].filter(Boolean).join('\n\n')
  return {
    model: options.model, stream: true, messages,
    max_tokens: options.maxTokens ?? model?.maxTokens ?? connection.maxTokens,
    thinking: { type: effort === 'off' ? 'disabled' : 'enabled' },
    ...effort === 'off' ? {} : { output_config: { effort: wireEffort } },
    ...system.length === 0 ? {} : { system },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...options.stop === undefined ? {} : { stop_sequences: options.stop },
    ...options.tools === undefined ? {} : {
      tools: options.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: isPlainObject(tool.parameters)
          ? canonicalizePlainObject(tool.parameters, new WeakSet())
          : tool.parameters,
        ...tool.deferLoading === true ? { defer_loading: true as const } : {},
      })),
    },
  }
}

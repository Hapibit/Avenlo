/**
 * Single-source CJK-aware heuristic token estimator shared across `dsh-llm`
 * output-cap fitting and `dsh-token-meter` measurement/breakdown surfaces so
 * all prompt-sizing surfaces produce identical estimates.
 *
 * @module @deepseek-ai/dsh-llm/estimate
 */

import { isDeepFrozen, isRuntimeProxy } from '@deepseek-ai/dsh-util-values'
import type { ContentBlock, GenerateOptions, RequestMessage, ToolSchema } from './types.ts'

/** Fixed text-density divisor: four quarter-token units equal one token (~4 ASCII chars/token). */
const CHARS_PER_TOKEN = 4

/** Quarter-token units per character by script class when non-ASCII text appears. */
const ASCII_QUARTER_TOKENS = 1
const NON_ASCII_QUARTER_TOKENS = 2
const CJK_QUARTER_TOKENS = 4

/** Blank-line separator (`\n\n`) between non-empty system-prompt blocks. */
const SYSTEM_SEPARATOR_QUARTER_TOKENS = 2 * ASCII_QUARTER_TOKENS

/** Printable ASCII + standard whitespace check so pure-ASCII strings skip per-char scanning. */
const NON_PRINTABLE_ASCII_RE = /[^\t\n\r\x20-\x7f]/

/** Any character requiring JSON string escaping or non-ASCII quarter-token weighting. */
const JSON_STRING_SPECIAL_RE = /[^\x20\x21\x23-\x5b\x5d-\x7f]/

/** Fixed ASCII quarter-token counts for JSON framing and standard ToolSchema fields. */
const JSON_CONTAINER_BRACKETS_QUARTER_TOKENS = 2 * ASCII_QUARTER_TOKENS
const JSON_COMMA_QUARTER_TOKENS = ASCII_QUARTER_TOKENS
const JSON_QUOTE_PAIR_QUARTER_TOKENS = 2 * ASCII_QUARTER_TOKENS
const JSON_SHORT_ESCAPE_QUARTER_TOKENS = 2 * ASCII_QUARTER_TOKENS
const JSON_UNICODE_ESCAPE_QUARTER_TOKENS = 6 * ASCII_QUARTER_TOKENS
const NAME_KEY_PREFIX_QUARTER_TOKENS = '"name":'.length * ASCII_QUARTER_TOKENS
const DESCRIPTION_KEY_PREFIX_QUARTER_TOKENS = '"description":'.length * ASCII_QUARTER_TOKENS
const PARAMETERS_KEY_PREFIX_QUARTER_TOKENS = '"parameters":'.length * ASCII_QUARTER_TOKENS
const DEFER_LOADING_TRUE_QUARTER_TOKENS = '"deferLoading":true'.length * ASCII_QUARTER_TOKENS
const DEFER_LOADING_FALSE_QUARTER_TOKENS = '"deferLoading":false'.length * ASCII_QUARTER_TOKENS

/** Per-block structural overhead for JSON framing and type tags. */
export const BLOCK_OVERHEAD = 4

/** Role-field framing overhead added to every priced message. */
export const ROLE_OVERHEAD = 4

/** GC-safe token-count caches keyed exclusively by deep-frozen object graphs. */
const toolSchemasTokensCache = new WeakMap<readonly ToolSchema[], number>()
const toolSchemaQuarterCache = new WeakMap<ToolSchema, number>()
const toolParametersQuarterCache = new WeakMap<object, number>()
const messageTokensCache = new WeakMap<RequestMessage, number>()
const contentTokensCache = new WeakMap<readonly ContentBlock[], number>()
const systemMessageTokensCache = new WeakMap<Pick<RequestMessage, 'content'>, number>()

/** Memoize a numeric estimate on a deep-frozen object graph without narrowing `K` to `never`. */
function memoizeFrozen<K extends object>(
  cache: WeakMap<K, number>,
  key: K,
  compute: () => number,
): number {
  if (!isDeepFrozen(key)) return compute()
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const value = compute()
  cache.set(key, value)
  return value
}

/** Whether a UTF-16 code unit lies in CJK ideographs, Kana, Hangul, or fullwidth punctuation/forms (~1 char/token). */
function isCjkOrFullwidthCode(code: number): boolean {
  return (code >= 0x1100 && code <= 0x11FF)
    || (code >= 0x3000 && code <= 0x303F)
    || (code >= 0x3040 && code <= 0x30FF)
    || (code >= 0x3130 && code <= 0x318F)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0x4E00 && code <= 0x9FFF)
    || (code >= 0xAC00 && code <= 0xD7AF)
    || (code >= 0xF900 && code <= 0xFAFF)
    || (code >= 0xFF00 && code <= 0xFFEF)
}

/** Sum quarter-token units for plain text without allocating a combined buffer. */
function estimateTextQuarterTokens(text: string): number {
  if (!NON_PRINTABLE_ASCII_RE.test(text)) {
    return text.length * ASCII_QUARTER_TOKENS
  }
  let units = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code <= 0x7F) {
      units += ASCII_QUARTER_TOKENS
    } else if (isCjkOrFullwidthCode(code)) {
      units += CJK_QUARTER_TOKENS
    } else {
      units += NON_ASCII_QUARTER_TOKENS
    }
  }
  return units
}

/** Sum quarter-token units of `JSON.stringify(text)` without allocating an escaped string. */
function estimateJsonStringQuarterTokens(text: string): number {
  if (!JSON_STRING_SPECIAL_RE.test(text)) {
    return (text.length + 2) * ASCII_QUARTER_TOKENS
  }
  let units = JSON_QUOTE_PAIR_QUARTER_TOKENS
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (
      code === 0x22
      || code === 0x5C
      || code === 0x08
      || code === 0x09
      || code === 0x0A
      || code === 0x0C
      || code === 0x0D
    ) {
      units += JSON_SHORT_ESCAPE_QUARTER_TOKENS
    } else if (code < 0x20) {
      units += JSON_UNICODE_ESCAPE_QUARTER_TOKENS
    } else if (code <= 0x7F) {
      units += ASCII_QUARTER_TOKENS
    } else if (code >= 0xD800 && code <= 0xDBFF) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
      if (next >= 0xDC00 && next <= 0xDFFF) {
        units += 2 * NON_ASCII_QUARTER_TOKENS
        index++
      } else {
        units += JSON_UNICODE_ESCAPE_QUARTER_TOKENS
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      units += JSON_UNICODE_ESCAPE_QUARTER_TOKENS
    } else if (isCjkOrFullwidthCode(code)) {
      units += CJK_QUARTER_TOKENS
    } else {
      units += NON_ASCII_QUARTER_TOKENS
    }
  }
  return units
}

/**
 * Heuristically estimate token count for plain text with CJK awareness.
 *
 * Pure ASCII takes a fast path (~4 chars/token) so ASCII baselines stay exact.
 * When non-ASCII characters appear, each code unit contributes quarter-token
 * units: ASCII -> 1 (~4 chars/token), CJK/Kana/Hangul/fullwidth -> 4 (~1 char/token),
 * other non-ASCII -> 2 (~2 chars/token), rounded up to whole tokens.
 * @param text - plain text to price without mutation.
 * @returns heuristic token count (`0` for an empty string).
 */
export function estimateTextTokens(text: string): number {
  return Math.ceil(estimateTextQuarterTokens(text) / CHARS_PER_TOKEN)
}

/**
 * Structural JSON price of one block outside the typed pricing arms: the
 * fixed heuristic for merge-extended blocks and for image references, whose
 * request price is route-owned rather than fixed. Image offload marks do not
 * change this reference-only heuristic; route pricing owns their placeholders.
 * @param block - block to price without mutation.
 * @returns heuristic tokens for the block's JSON structure.
 */
export function estimateStructuralBlock(block: ContentBlock): number {
  if (block.type === 'image') {
    const { offloaded: _offloaded, ...reference } = block
    return BLOCK_OVERHEAD + estimateTextTokens(JSON.stringify(reference))
  }
  return BLOCK_OVERHEAD + estimateTextTokens(JSON.stringify(block))
}

/** Compute uncached token count for content blocks under the CJK-aware heuristic. */
function computeContentTokens(blocks: readonly ContentBlock[]): number {
  let tokens = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += estimateTextTokens(block.text) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += estimateTextTokens(block.name)
          + estimateTextTokens(block.arguments)
          + BLOCK_OVERHEAD
        break
      default:
        // ContentBlockMap is merge-extensible; unknown blocks (and image
        // references, whose request price is route-owned) retain a
        // conservative structural JSON price under the heuristic.
        tokens += estimateStructuralBlock(block)
    }
  }
  return tokens
}

/**
 * Price content blocks under the CJK-aware heuristic.
 * @param blocks - content blocks to price without mutation.
 * @returns heuristic tokens including per-block structural overhead.
 */
export function estimateContent(blocks: readonly ContentBlock[]): number {
  return memoizeFrozen(contentTokensCache, blocks, () => computeContentTokens(blocks))
}

/**
 * Price a raw system prompt string with unified `.trim()` normalization and
 * role framing, matching {@link estimateSystemMessage}.
 * @param text - raw system prompt text.
 * @returns heuristic system-prompt tokens; `0` when empty or whitespace-only.
 */
export function estimateSystemText(text: string): number {
  const trimmed = text.trim()
  return trimmed.length === 0 ? 0 : estimateTextTokens(trimmed) + ROLE_OVERHEAD
}

/** Compute uncached token count for a system-role message. */
function computeSystemMessageTokens(message: Pick<RequestMessage, 'content'>): number {
  let quarterTokens = 0
  for (const block of message.content) {
    const text = block.type === 'text' ? block.text.trim() : JSON.stringify(block)
    if (text.length === 0) continue
    if (quarterTokens > 0) quarterTokens += SYSTEM_SEPARATOR_QUARTER_TOKENS
    quarterTokens += estimateTextQuarterTokens(text)
  }
  return quarterTokens === 0 ? 0 : Math.ceil(quarterTokens / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}

/**
 * Price the rendered system prompt: a system-role message's trimmed text blocks
 * joined by blank lines plus role framing, with no per-block overhead.
 * @param message - system-role message to price without mutation.
 * @returns heuristic system-prompt tokens; `0` for empty or whitespace-only content.
 */
export function estimateSystemMessage(message: Pick<RequestMessage, 'content'>): number {
  return memoizeFrozen(systemMessageTokensCache, message, () => computeSystemMessageTokens(message))
}

/**
 * Heuristically price one model-visible message.
 * @param message - message to price without mutation.
 * @returns content and role-framing tokens; a system-role message prices as
 *   {@link estimateSystemMessage}.
 */
export function estimateMessage(message: RequestMessage): number {
  if (message.role === 'system') return estimateSystemMessage(message)
  return memoizeFrozen(messageTokensCache, message, () => estimateContent(message.content) + ROLE_OVERHEAD)
}

/**
 * Compute exact quarter-tokens for a plain standard ToolSchema whose `parameters` is deep-frozen,
 * reusing the cached `parameters` quarter-token count; returns `undefined` on any non-standard shape.
 */
function tryEstimateDecomposedToolSchemaQuarterTokens(tool: ToolSchema): number | undefined {
  if (isRuntimeProxy(tool) !== false) return undefined
  const proto: unknown = Object.getPrototypeOf(tool)
  if (proto !== Object.prototype && proto !== null) return undefined
  if ('toJSON' in tool) return undefined
  const keys = Object.keys(tool)
  if (keys.length === 0 || keys.length > 4) return undefined

  let quarterTokens = JSON_CONTAINER_BRACKETS_QUARTER_TOKENS
  let emittedFields = 0
  let sawFrozenParameters = false

  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(tool, key)
    if (desc === undefined || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return undefined
    }
    let fieldQuarterTokens: number
    switch (key) {
      case 'name': {
        const value: unknown = tool.name
        if (value === undefined) continue
        if (typeof value !== 'string') return undefined
        fieldQuarterTokens = NAME_KEY_PREFIX_QUARTER_TOKENS + estimateJsonStringQuarterTokens(value)
        break
      }
      case 'description': {
        const value: unknown = tool.description
        if (value === undefined) continue
        if (typeof value !== 'string') return undefined
        fieldQuarterTokens = DESCRIPTION_KEY_PREFIX_QUARTER_TOKENS + estimateJsonStringQuarterTokens(value)
        break
      }
      case 'deferLoading': {
        const value: unknown = tool.deferLoading
        if (value === undefined) continue
        if (typeof value !== 'boolean') return undefined
        fieldQuarterTokens = value ? DEFER_LOADING_TRUE_QUARTER_TOKENS : DEFER_LOADING_FALSE_QUARTER_TOKENS
        break
      }
      case 'parameters': {
        const value: unknown = tool.parameters
        if (value === undefined) continue
        if (!isDeepFrozen(value)) return undefined
        sawFrozenParameters = true
        fieldQuarterTokens = PARAMETERS_KEY_PREFIX_QUARTER_TOKENS
          + memoizeFrozen(
            toolParametersQuarterCache,
            value,
            () => estimateTextQuarterTokens(JSON.stringify(value)),
          )
        break
      }
      default:
        return undefined
    }
    if (emittedFields > 0) quarterTokens += JSON_COMMA_QUARTER_TOKENS
    quarterTokens += fieldQuarterTokens
    emittedFields++
  }

  return sawFrozenParameters ? quarterTokens : undefined
}

/** Check whether a value is a plain non-Proxy Array instance without widening `readonly T[]` to `any[]`. */
function isPlainArray(value: unknown): boolean {
  return isRuntimeProxy(value) === false
    && Array.isArray(value)
    && Object.getPrototypeOf(value) === Array.prototype
}

/** Check whether an array entry is a non-null non-Proxy object without a custom `toJSON` hook. */
function isPlainToolCandidate(value: unknown): boolean {
  return typeof value === 'object'
    && value !== null
    && isRuntimeProxy(value) === false
    && !('toJSON' in value)
}

/** Compute quarter-token count for one serialized tool schema, reusing cached frozen `parameters`. */
function computeToolSchemaQuarterTokens(tool: ToolSchema): number {
  const decomposed = tryEstimateDecomposedToolSchemaQuarterTokens(tool)
  if (decomposed !== undefined) return decomposed
  return estimateTextQuarterTokens(JSON.stringify(tool))
}

/** Price one tool schema in quarter-tokens, memoizing deep-frozen schemas by identity. */
function estimateToolSchemaQuarterTokens(tool: ToolSchema): number {
  return memoizeFrozen(toolSchemaQuarterCache, tool, () => computeToolSchemaQuarterTokens(tool))
}

/** Compute uncached token count for a non-empty tool schema list using per-tool and per-parameter caches. */
function computeToolSchemasTokens(tools: readonly ToolSchema[]): number {
  if (!isPlainArray(tools) || 'toJSON' in tools) {
    return estimateTextTokens(JSON.stringify(tools)) + BLOCK_OVERHEAD
  }
  let quarterTokens = JSON_CONTAINER_BRACKETS_QUARTER_TOKENS + (tools.length - 1) * JSON_COMMA_QUARTER_TOKENS
  for (let index = 0; index < tools.length; index++) {
    const tool = tools[index]
    if (tool === undefined || !isPlainToolCandidate(tool)) {
      return estimateTextTokens(JSON.stringify(tools)) + BLOCK_OVERHEAD
    }
    quarterTokens += estimateToolSchemaQuarterTokens(tool)
  }
  return Math.ceil(quarterTokens / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}

/**
 * Price tool schema declarations under the CJK-aware heuristic.
 * @param tools - declared tool schemas, or undefined when absent.
 * @returns heuristic tool-schema tokens; `0` when absent or empty.
 */
export function estimateToolSchemasTokens(tools: readonly ToolSchema[] | undefined): number {
  if (tools === undefined || tools.length === 0) return 0
  return memoizeFrozen(toolSchemasTokensCache, tools, () => computeToolSchemasTokens(tools))
}

/**
 * Heuristically estimate the input tokens of a request from its system prompt,
 * messages, and tool schemas using the single-source CJK-aware estimator.
 * @param options - request fields contributing to prompt input.
 * @returns estimated input token count.
 */
export function estimateRequestInputTokens(
  options: Pick<GenerateOptions, 'system' | 'messages' | 'tools'>,
): number {
  let tokens = 0
  if (options.system !== undefined) {
    tokens += estimateSystemText(options.system)
  }
  for (const message of options.messages) {
    tokens += estimateMessage(message)
  }
  tokens += estimateToolSchemasTokens(options.tools)
  return tokens
}

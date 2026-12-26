/**
 * Single-source CJK-aware heuristic token estimator shared across `dsh-llm`
 * output-cap fitting and `dsh-token-meter` measurement/breakdown surfaces so
 * all prompt-sizing surfaces produce identical estimates.
 *
 * @module @deepseek-ai/dsh-llm/estimate
 */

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

/** Per-block structural overhead for JSON framing and type tags. */
export const BLOCK_OVERHEAD = 4

/** Role-field framing overhead added to every priced message. */
export const ROLE_OVERHEAD = 4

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

/**
 * Price content blocks under the CJK-aware heuristic.
 * @param blocks - content blocks to price without mutation.
 * @returns heuristic tokens including per-block structural overhead.
 */
export function estimateContent(blocks: readonly ContentBlock[]): number {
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
 * Price a raw system prompt string with unified `.trim()` normalization and
 * role framing, matching {@link estimateSystemMessage}.
 * @param text - raw system prompt text.
 * @returns heuristic system-prompt tokens; `0` when empty or whitespace-only.
 */
export function estimateSystemText(text: string): number {
  const trimmed = text.trim()
  return trimmed.length === 0 ? 0 : estimateTextTokens(trimmed) + ROLE_OVERHEAD
}

/**
 * Price the rendered system prompt: a system-role message's trimmed text blocks
 * joined by blank lines plus role framing, with no per-block overhead.
 * @param message - system-role message to price without mutation.
 * @returns heuristic system-prompt tokens; `0` for empty or whitespace-only content.
 */
export function estimateSystemMessage(message: Pick<RequestMessage, 'content'>): number {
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
 * Heuristically price one model-visible message.
 * @param message - message to price without mutation.
 * @returns content and role-framing tokens; a system-role message prices as
 *   {@link estimateSystemMessage}.
 */
export function estimateMessage(message: RequestMessage): number {
  if (message.role === 'system') return estimateSystemMessage(message)
  return estimateContent(message.content) + ROLE_OVERHEAD
}

/**
 * Price tool schema declarations under the CJK-aware heuristic.
 * @param tools - declared tool schemas, or undefined when absent.
 * @returns heuristic tool-schema tokens; `0` when absent or empty.
 */
export function estimateToolSchemasTokens(tools: readonly ToolSchema[] | undefined): number {
  if (tools === undefined || tools.length === 0) return 0
  return estimateTextTokens(JSON.stringify(tools)) + BLOCK_OVERHEAD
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

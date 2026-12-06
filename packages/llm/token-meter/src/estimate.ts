/**
 * Fixed-density heuristic token pricing shared by the meter service and the
 * pure context-breakdown projection, so both surfaces price identical content
 * to identical numbers.
 *
 * @module @deepseek-ai/dsh-token-meter/estimate
 */

import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { EpochHeader } from '@deepseek-ai/dsh-session'

/** Fixed text-density estimate used until exact tokenization is needed. */
const CHARS_PER_TOKEN = 4

/** Quarter-token units per character by script class when non-ASCII text appears. */
const ASCII_QUARTER_TOKENS = 1
const NON_ASCII_QUARTER_TOKENS = 2
const CJK_QUARTER_TOKENS = 4

/** Printable ASCII + standard whitespace check so pure-ASCII strings skip per-char scanning. */
const NON_PRINTABLE_ASCII_RE = /[^\t\n\r\x20-\x7f]/

/** Per-block structural overhead for JSON framing and type tags. */
const BLOCK_OVERHEAD = 4

/** Role-field framing overhead added to every priced message. */
export const ROLE_OVERHEAD = 4

/** Whether a UTF-16 code unit lies in CJK, Kana, or fullwidth punctuation/forms blocks (~1 char/token). */
function isCjkOrFullwidthCode(code: number): boolean {
  return (code >= 0x3000 && code <= 0x303F)
    || (code >= 0x3040 && code <= 0x30FF)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0x4E00 && code <= 0x9FFF)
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
 * Pure ASCII takes a fast path (~4 chars/token) so every ASCII baseline stays
 * exact. When non-ASCII characters appear, each character contributes
 * quarter-token units: ASCII -> 1, CJK/fullwidth -> 4 (~1 char/token), other
 * non-ASCII -> 2 (~2 chars/token), rounded up to whole tokens.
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
 * Price content blocks recursively under the fixed density heuristic.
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
        // conservative structural JSON price under the fixed heuristic.
        tokens += estimateStructuralBlock(block)
    }
  }
  return tokens
}

/**
 * Price the rendered system prompt: the `system/message` surface node's text.
 * Adapters serialize the prompt as a plain string — a system-role message or
 * the request's system field — not as a typed content block, so the price is
 * text density plus role framing with no per-block overhead.
 * @param message - system-role message to price without mutation.
 * @returns heuristic system-prompt tokens; 0 for empty content ("no system prompt").
 */
export function estimateSystemMessage(message: Message): number {
  if (message.content.length === 0) return 0
  let quarterTokens = 0
  for (const block of message.content) {
    quarterTokens += estimateTextQuarterTokens(block.type === 'text' ? block.text : JSON.stringify(block))
  }
  return Math.ceil(quarterTokens / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}

/**
 * Heuristically price one model-visible message.
 * @param message - message to price without mutation.
 * @returns content and role-framing tokens under the fixed heuristic; a
 *   system-role message prices as {@link estimateSystemMessage}.
 */
export function estimateMessage(message: Message): number {
  if (message.role === 'system') return estimateSystemMessage(message)
  return estimateContent(message.content) + ROLE_OVERHEAD
}

/**
 * Price the tool-schema part of a canonical request envelope — the envelope's
 * only priced field, since the system prompt is a surface node.
 * @param header - canonical envelope, or undefined before any request.
 * @returns heuristic tool-schema tokens; 0 when absent or empty.
 */
export function estimateToolsTokens(header: EpochHeader | undefined): number {
  if (header?.tools === undefined || header.tools.length === 0) return 0
  return estimateTextTokens(JSON.stringify(header.tools)) + BLOCK_OVERHEAD
}

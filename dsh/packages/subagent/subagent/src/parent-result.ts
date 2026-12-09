/**
 * Bounded parent-result handoff helpers. Protects a delegating parent Agent's
 * context window and prompt cache from oversized child replies while keeping
 * short outputs untouched and avoiding split UTF-16 surrogate pairs.
 *
 * @module @deepseek-ai/dsh-subagent/parent-result
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Default character ceiling for child closing text delivered into a parent session. */
export const DEFAULT_SUBAGENT_RESULT_MAX_CHARS = 16_000

const HIGH_SURROGATE_MIN = 0xD800
const HIGH_SURROGATE_MAX = 0xDBFF
const LOW_SURROGATE_MIN = 0xDC00
const LOW_SURROGATE_MAX = 0xDFFF

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= HIGH_SURROGATE_MIN && codeUnit <= HIGH_SURROGATE_MAX
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= LOW_SURROGATE_MIN && codeUnit <= LOW_SURROGATE_MAX
}

function slicePrefixCodePointSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (maxUnits >= text.length) return text
  let end = maxUnits
  if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return text.slice(0, end)
}

function sliceSuffixCodePointSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return ''
  if (maxUnits >= text.length) return text
  let start = text.length - maxUnits
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1
  }
  return text.slice(start)
}

function formatOmittedMarker(omittedChars: number): string {
  return `\n\n[... ${omittedChars} chars omitted ...]\n\n`
}

/**
 * Deterministically bound child result text for parent-context delivery without
 * splitting UTF-16 surrogate pairs.
 *
 * Strings within `maxChars` are returned verbatim. Oversized strings are trimmed
 * to a head + explicit omitted-character marker + tail preserving both opening
 * findings and trailing summaries, always within `maxChars` UTF-16 code units.
 *
 * @param text - raw child assistant text to bound.
 * @param maxChars - maximum UTF-16 code units allowed in the returned string; defaults to {@link DEFAULT_SUBAGENT_RESULT_MAX_CHARS}.
 * @returns verbatim `text` when within `maxChars`, otherwise a code-point-safe bounded string.
 * @throws {RangeError} when `maxChars` is not a non-negative safe integer.
 */
export function boundSubagentResultText(
  text: string,
  maxChars: number = DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
): string {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new RangeError('subagent result maxChars must be a non-negative safe integer')
  }
  if (text.length <= maxChars) return text
  if (maxChars === 0) return ''

  const worstMarker = formatOmittedMarker(text.length)
  if (maxChars <= worstMarker.length) {
    return `${slicePrefixCodePointSafe(text, maxChars - 1)}…`
  }

  const available = maxChars - worstMarker.length
  const headBudget = available === 1 ? 1 : Math.max(1, Math.floor(available * 0.6))
  const tailBudget = available - headBudget
  const head = slicePrefixCodePointSafe(text, headBudget)
  const tail = sliceSuffixCodePointSafe(text, tailBudget)
  const omitted = text.length - head.length - tail.length
  return `${head}${formatOmittedMarker(omitted)}${tail}`
}

/**
 * Filter a child's output blocks to nonempty text blocks and enforce a combined
 * character ceiling for parent settlement delivery.
 *
 * When the combined text fits within `maxChars`, the original text blocks are
 * returned unchanged in order. When the combined text exceeds `maxChars`, it is
 * joined and bounded via {@link boundSubagentResultText}.
 *
 * @param blocks - final child assistant content blocks.
 * @param maxChars - maximum combined UTF-16 code units delivered to the parent; defaults to {@link DEFAULT_SUBAGENT_RESULT_MAX_CHARS}.
 * @returns nonempty text blocks bounded to at most `maxChars` combined code units.
 * @throws {RangeError} when `maxChars` is not a non-negative safe integer.
 */
export function boundSubagentResultBlocks(
  blocks: readonly ContentBlock[],
  maxChars: number = DEFAULT_SUBAGENT_RESULT_MAX_CHARS,
): ContentBlock[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) {
    throw new RangeError('subagent result maxChars must be a non-negative safe integer')
  }
  const textBlocks: Extract<ContentBlock, { type: 'text' }>[] = []
  let totalChars = 0
  for (const block of blocks) {
    if (block.type === 'text' && block.text.length > 0) {
      textBlocks.push(block)
      totalChars += block.text.length
    }
  }
  if (totalChars <= maxChars) return textBlocks
  const bounded = boundSubagentResultText(
    textBlocks.map(block => block.text).join(''),
    maxChars,
  )
  return bounded.length > 0 ? [{ type: 'text', text: bounded }] : []
}

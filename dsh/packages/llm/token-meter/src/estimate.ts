/**
 * CJK-aware heuristic token pricing shared by the meter service, the pure
 * context-breakdown projection, and `dsh-llm` output-cap fitting, delegating
 * directly to `@deepseek-ai/dsh-llm/message` so all surfaces price identical
 * content to identical numbers.
 *
 * @module @deepseek-ai/dsh-token-meter/estimate
 */

import {
  ROLE_OVERHEAD,
  estimateContent,
  estimateMessage,
  estimateStructuralBlock,
  estimateSystemMessage,
  estimateTextTokens,
  estimateToolSchemasTokens,
} from '@deepseek-ai/dsh-llm/message'
import type { EpochHeader } from '@deepseek-ai/dsh-session'

export {
  ROLE_OVERHEAD,
  estimateContent,
  estimateMessage,
  estimateStructuralBlock,
  estimateSystemMessage,
  estimateTextTokens,
}

/**
 * Price the tool-schema part of a canonical request envelope — the envelope's
 * only priced field, since the system prompt is a surface node.
 * @param header - canonical envelope, or undefined before any request.
 * @returns heuristic tool-schema tokens; 0 when absent or empty.
 */
export function estimateToolsTokens(header: EpochHeader | undefined): number {
  return estimateToolSchemasTokens(header?.tools)
}

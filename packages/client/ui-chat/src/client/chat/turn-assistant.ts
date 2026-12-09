import type { ChatNode } from '../contract/chat-nodes.ts'
import type { AssistantBlock, ChatSnapshot } from '../contract/snapshot.ts'

/**
 * Collect visible prose from one Assistant lifecycle.
 * @param blocks - Assistant content blocks.
 * @returns concatenated text blocks.
 */
export function assistantText(blocks: readonly AssistantBlock[]): string {
  return blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join('')
}

function userNodeText(node: ChatNode<'user'>): string | undefined {
  const texts: string[] = []
  for (const block of node.data.content) {
    const candidate = block as { type?: string; text?: string }
    if (candidate.type === 'text' && typeof candidate.text === 'string' && candidate.text.trim().length > 0) {
      texts.push(candidate.text)
    }
  }
  const joined = texts.join('\n').trim()
  return joined.length > 0 ? joined : undefined
}

/**
 * Resolve the primary user text prompt that initiated a Turn, when present in
 * the loaded Chat snapshot.
 * @param snapshot - Current Chat snapshot.
 * @param turn - Turn number to inspect.
 * @returns Trimmed user prompt text, or undefined when unavailable.
 */
export function turnUserPromptText(snapshot: ChatSnapshot, turn: number): string | undefined {
  const keys = snapshot.locations.getTurn(turn)
  for (const key of keys) {
    const node = snapshot.nodes.get(key) as ChatNode | undefined
    if (node?.kind !== 'user') continue
    const text = userNodeText(node)
    if (text !== undefined) return text
  }
  const firstKey = keys[0]
  if (firstKey === undefined) return undefined
  const ordered = snapshot.nodes.values()
  const firstIndex = ordered.findIndex(node => node.key === firstKey)
  if (firstIndex <= 0) return undefined
  for (let index = firstIndex - 1; index >= 0; index--) {
    const candidate = ordered[index] as ChatNode | undefined
    if (candidate === undefined) continue
    if (candidate.location.kind === 'turn' || candidate.location.kind === 'step') {
      if (candidate.location.turn.turn !== turn) break
    }
    if (candidate.kind === 'user') {
      return userNodeText(candidate)
    }
  }
  return undefined
}

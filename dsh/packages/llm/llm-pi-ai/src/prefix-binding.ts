/**
 * Replay signed Anthropic thinking only when a stored digest matches the reconstructed request prefix.
 * Change {@link DIGEST_SEED} if pi-ai changes wire serialization without changing the context objects
 * hashed here.
 * @see [Replay and vocabulary](../README.md#replay-and-vocabulary)
 * @module dsh-llm-pi-ai/prefix-binding
 */

import { createHash } from 'node:crypto'
import type { Api, AssistantMessage, Context as PiContext } from '@earendil-works/pi-ai'
import { isDeepFrozen, isRuntimeProxy } from '@deepseek-ai/dsh-util-values'

/** Recorded request-prefix digests of reconstructed assistant messages, owned by one context conversion. */
export type PrefixDigests = Map<AssistantMessage, string>

/** Wire protocol whose thinking signatures bind to the request prefix. */
const PREFIX_BOUND_API = 'anthropic-messages'

/** Seed of every digest chain; changing the digest input or its serialization requires a new seed. */
const DIGEST_SEED = 'dsh-llm-pi-ai/prefix-binding/v2'

interface HeaderDigestCacheEntry {
  systemPrompt: string | null
  digest: string
}

interface ChainDigestCacheEntry {
  previous: string
  digest: string
}

const frozenJsonCache = new WeakMap<object, string>()
const frozenHeaderDigestCache = new WeakMap<object, HeaderDigestCacheEntry>()
const frozenChainDigestCache = new WeakMap<object, ChainDigestCacheEntry>()

function stringifyDeepFrozen(value: object): string {
  const cached = frozenJsonCache.get(value)
  if (cached !== undefined) return cached
  const serialized = JSON.stringify(value)
  frozenJsonCache.set(value, serialized)
  return serialized
}

function stringifyFrozenOrLive(value: object): string {
  return isDeepFrozen(value) ? stringifyDeepFrozen(value) : JSON.stringify(value)
}

function isPlainArray(value: unknown): value is readonly unknown[] {
  return isRuntimeProxy(value) === false
    && Array.isArray(value)
    && Object.getPrototypeOf(value) === Array.prototype
    && !('toJSON' in value)
}

function tryStringifyFrozenArray(items: readonly unknown[]): string | undefined {
  if (items.length === 0) return '[]'
  const parts: string[] = []
  for (let index = 0; index < items.length; index++) {
    const desc = Object.getOwnPropertyDescriptor(items, index)
    if (
      desc === undefined
      || desc.get !== undefined
      || desc.set !== undefined
      || desc.enumerable !== true
    ) {
      return undefined
    }
    const item: unknown = desc.value
    if (!isDeepFrozen(item)) return undefined
    parts.push(stringifyDeepFrozen(item))
  }
  return `[${parts.join(',')}]`
}

function stringifyTools(tools: NonNullable<PiContext['tools']>): string {
  if (isDeepFrozen(tools)) {
    const cached = frozenJsonCache.get(tools)
    if (cached !== undefined) return cached
    const serialized = (isPlainArray(tools) ? tryStringifyFrozenArray(tools) : undefined)
      ?? JSON.stringify(tools)
    frozenJsonCache.set(tools, serialized)
    return serialized
  }
  if (isPlainArray(tools)) {
    const serialized = tryStringifyFrozenArray(tools)
    if (serialized !== undefined) return serialized
  }
  return JSON.stringify(tools)
}

function chainRaw(previous: string, json: string): string {
  return createHash('sha256').update(previous).update('\0').update(json).digest('hex')
}

function hashHeader(context: PiContext): string {
  const systemPrompt = context.systemPrompt ?? null
  const tools = context.tools ?? null
  if (isDeepFrozen(tools)) {
    const cached = frozenHeaderDigestCache.get(tools)
    if (cached !== undefined && cached.systemPrompt === systemPrompt) return cached.digest
  }
  const systemJson = JSON.stringify(systemPrompt)
  const toolsJson = tools === null ? 'null' : stringifyTools(tools)
  const digest = createHash('sha256')
    .update(DIGEST_SEED)
    .update('\0{"systemPrompt":')
    .update(systemJson)
    .update(',"tools":')
    .update(toolsJson)
    .update('}')
    .digest('hex')
  if (isDeepFrozen(tools)) {
    frozenHeaderDigestCache.set(tools, { systemPrompt, digest })
  }
  return digest
}

function chainMessage(previous: string, message: PiContext['messages'][number]): string {
  if (isDeepFrozen(message)) {
    const cached = frozenChainDigestCache.get(message)
    if (cached !== undefined && cached.previous === previous) return cached.digest
  }
  const json = stringifyFrozenOrLive(message)
  const digest = chainRaw(previous, json)
  if (isDeepFrozen(message)) {
    frozenChainDigestCache.set(message, { previous, digest })
  }
  return digest
}

/** Index of the assistant message whose tool round the request continues with tool results, or -1. */
function openToolRoundAssistant(messages: PiContext['messages']): number {
  let results = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as PiContext['messages'][number]
    if (message.role === 'assistant') return results > 0 ? index : -1
    if (message.role !== 'toolResult') return -1
    results++
  }
  return -1
}

/** Whether a thinking block carries a signature or redacted payload that binds it to its prefix. */
function signed(block: AssistantMessage['content'][number]): boolean {
  return block.type === 'thinking' && (block.redacted === true || (block.thinkingSignature ?? '').length > 0)
}

/** Copy of an assistant message without its signed thinking blocks. */
function withoutSignedThinking(message: AssistantMessage): AssistantMessage {
  return { ...message, content: message.content.filter(block => !signed(block)) }
}

/** Context whose stale thinking is removed, with the digest of the complete request. */
export interface PrefixBoundContext {
  /** Context to send; equal to the input when nothing was removed. */
  context: PiContext
  /** Digest of the sent context, recorded with the response; absent for other protocols. */
  digest?: string
}

/**
 * Remove signed thinking from replayed Anthropic Messages assistant messages
 * whose request prefix changed since they were generated, or whose replay
 * state records no prefix digest. Manual thinking requires the final
 * assistant turn of a tool round to start with a thinking block, so with
 * `manualThinking` the assistant message whose tool round the request
 * continues keeps its thinking.
 * @param context - converted request context.
 * @param api - wire protocol of the requested model.
 * @param prefixDigests - recorded digests the context conversion collected.
 * @param manualThinking - whether the request enables budget-based rather than adaptive thinking.
 * @param onOmitted - called once with the number of messages whose thinking was removed, when there are any.
 * @returns the context to send and, for Anthropic Messages, its digest.
 */
export function bindThinkingToPrefix(
  context: PiContext,
  api: Api,
  prefixDigests: PrefixDigests,
  manualThinking: boolean,
  onOmitted: (count: number) => void,
): PrefixBoundContext {
  if (api !== PREFIX_BOUND_API) return { context }
  const kept = manualThinking ? openToolRoundAssistant(context.messages) : -1
  let digest = hashHeader(context)
  let messages: PiContext['messages'] | undefined
  let omitted = 0
  for (let index = 0; index < context.messages.length; index++) {
    const original = context.messages[index]
    if (original === undefined) continue
    let message = original
    if (
      message.role === 'assistant' && message.api === PREFIX_BOUND_API && index !== kept
      && prefixDigests.get(message) !== digest && message.content.some(signed)
    ) {
      message = withoutSignedThinking(message)
      messages ??= context.messages.slice()
      messages[index] = message
      omitted++
    }
    digest = chainMessage(digest, message)
  }
  if (messages === undefined) return { context, digest }
  onOmitted(omitted)
  return { context: { ...context, messages }, digest }
}

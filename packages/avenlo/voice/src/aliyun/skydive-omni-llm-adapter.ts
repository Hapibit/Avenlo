/**
 * Direct OpenAI-compatible `LlmAdapter` for Alibaba Cloud Model Studio `qwen3.8-omni-flash`,
 * powering the Skydive desktop-control backend Agent loop without DeepSeek API calls.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmAdapter,
  LlmFailure,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ProviderRequestId,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { asPlainRecord } from '../host-utils.js'
import { aliyunWorkspaceHeaders, type AliyunConfig } from './config.js'

/** Registered `ctx.llm` provider route id for Skydive's Aliyun Omni HTTP executor. */
export const SKYDIVE_OMNI_LLM_PROVIDER = 'avenlo-aliyun-omni'
/** Default Aliyun multimodal model id executed by the Skydive backend Agent. */
export const SKYDIVE_OMNI_LLM_DEFAULT_MODEL = 'qwen3.8-omni-flash'

const WORKSPACE_HOST_RE = /^[a-z0-9][a-z0-9-]*\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/iu
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const CHAT_COMPLETIONS_PATH = '/compatible-mode/v1/chat/completions'
const ALLOWED_WORKSPACE_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/compatible-mode/v1',
  '/compatible-mode/v1/',
  CHAT_COMPLETIONS_PATH,
  `${CHAT_COMPLETIONS_PATH}/`,
])
const CONTEXT_OVERFLOW_RE = new RegExp(
  'context[\\s_-](?:length|window)[\\s_-](?:exceed(?:ed|s)?|overflow|limit)'
  + '|maximum\\s+context\\s+(?:length|window)'
  + '|too\\s+(?:long|large)\\s+for\\s+(?:this|the)\\s+model',
  'iu',
)
const QUOTA_EXCEEDED_RE = new RegExp(
  '(?:insufficient[\\s_-]+(?:quota|balance|credits?)'
  + '|quota[\\s_-]+(?:exceeded|exhausted)|out[\\s_-]+of[\\s_-]+credits?)',
  'iu',
)
const BEARER_SECRET_RE = /Bearer\s+\S+/giu
const SK_SECRET_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/gu
const USER_AGENT_HEADER = 'deepseek-harness/0.2.1 (+https://github.com/deepseek-ai/deepseek-harness)'

/** Scrub exact API keys, Bearer tokens, and `sk-*` keys from provider diagnostics before surfacing errors. */
export function redactSecrets(text: string, apiKey?: string): string {
  let scrubbed = text
  const trimmedKey = apiKey?.trim()
  if (trimmedKey !== undefined && trimmedKey.length > 0) {
    scrubbed = scrubbed.replaceAll(trimmedKey, '[REDACTED]')
  }
  return scrubbed
    .replaceAll(BEARER_SECRET_RE, 'Bearer [REDACTED]')
    .replaceAll(SK_SECRET_RE, '[REDACTED]')
}

/** Minimal attachment store slice required to read image bytes for multimodal requests. */
export interface SkydiveAttachmentReader {
  readImageRequest?(
    ref: ImageAttachmentRef,
    target: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<{ readonly data: Uint8Array; readonly mediaType: string }>
  readImage?(
    ref: ImageAttachmentRef,
    signal?: AbortSignal,
  ): Promise<{ readonly data: Uint8Array; readonly ref: ImageAttachmentRef }>
}

/** Options for {@link aliyunWorkspaceChatCompletionsUrl} and {@link canUseSkydiveOmniLlmConfig}. */
export interface SkydiveOmniEndpointOptions {
  /** Permit loopback (`127.0.0.1` / `localhost` / `::1`) endpoints strictly in unit tests. */
  readonly allowLoopback?: boolean
}

/** Dependencies injected into {@link SkydiveOmniLlmAdapter}. */
export interface SkydiveOmniLlmAdapterOptions extends SkydiveOmniEndpointOptions {
  /** Dynamically resolve live Aliyun workspace + API key on each request so Settings updates take effect immediately. */
  readonly resolveConfig: (signal?: AbortSignal) => Promise<AliyunConfig> | AliyunConfig
  /** Optional attachment store lookup for encoding durable `ImageBlock` screenshots into data URIs. */
  readonly resolveAttachments?: () => SkydiveAttachmentReader | undefined
  /** Default HTTP model id (defaults to `qwen3.8-omni-flash`). */
  readonly defaultModel?: string
  /** Optional custom `fetch` implementation for deterministic unit tests. */
  readonly fetch?: typeof globalThis.fetch
}

/**
 * Typed error whose own `code` and frozen `failure` snapshot are preserved across package
 * boundaries by `@deepseek-ai/dsh-llm`'s `normalizeLlmFailure`.
 */
export class SkydiveOmniLlmError extends Error {
  readonly code: string
  readonly failure: LlmFailure

  constructor(
    message: string,
    code: string,
    options?: {
      readonly cause?: unknown
      readonly status?: number
      readonly providerRetryAfterMs?: number
      readonly requestId?: ProviderRequestId
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SkydiveOmniLlmError'
    this.code = code
    const status = options?.status !== undefined && Number.isInteger(options.status)
      && options.status >= 100 && options.status <= 599
      ? options.status
      : undefined
    const providerRetryAfterMs = options?.providerRetryAfterMs !== undefined
      && Number.isFinite(options.providerRetryAfterMs) && options.providerRetryAfterMs > 0
      ? options.providerRetryAfterMs
      : undefined
    const requestId = options?.requestId !== undefined && options.requestId.length > 0
      ? options.requestId
      : undefined
    this.failure = Object.freeze({
      message,
      code,
      ...(status === undefined ? {} : { status }),
      ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
      ...(requestId === undefined ? {} : { requestId }),
    })
  }
}

/**
 * Validate and build the official Alibaba Cloud Model Studio workspace OpenAI-compatible
 * Chat Completions URL: `https://{workspaceId}.{cn-beijing|ap-southeast-1}.maas.aliyuncs.com/compatible-mode/v1/chat/completions`.
 * Rejects shared DashScope hosts without workspace isolation, arbitrary hosts, embedded credentials,
 * non-443 ports, fragments, and query parameters.
 */
export function aliyunWorkspaceChatCompletionsUrl(
  baseUrl: string,
  options?: SkydiveOmniEndpointOptions,
): string {
  const raw = baseUrl.trim()
  if (!raw) {
    throw new SkydiveOmniLlmError('Aliyun workspace base URL is required for Skydive Omni LLM', 'INVALID_ENDPOINT')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch (cause) {
    throw new SkydiveOmniLlmError('Invalid Aliyun workspace base URL', 'INVALID_ENDPOINT', { cause })
  }
  if (url.username || url.password || url.hash || url.search) {
    throw new SkydiveOmniLlmError('Invalid Aliyun workspace chat completions endpoint', 'INVALID_ENDPOINT')
  }
  const hostname = url.hostname.toLowerCase()
  const isOfficialWorkspace = WORKSPACE_HOST_RE.test(hostname)
  const isLoopback = options?.allowLoopback === true && LOOPBACK_HOSTS.has(hostname)
  if (!isOfficialWorkspace && !isLoopback) {
    throw new SkydiveOmniLlmError(
      'Aliyun Skydive Omni LLM requires an official Model Studio workspace endpoint',
      'INVALID_ENDPOINT',
    )
  }
  if (isOfficialWorkspace) {
    if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443') || !ALLOWED_WORKSPACE_PATHS.has(url.pathname)) {
      throw new SkydiveOmniLlmError('Invalid Aliyun workspace chat completions endpoint', 'INVALID_ENDPOINT')
    }
    return `https://${hostname}${CHAT_COMPLETIONS_PATH}`
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SkydiveOmniLlmError('Loopback Skydive Omni LLM URL must use http or https', 'INVALID_ENDPOINT')
  }
  const normalizedPath = url.pathname.replace(/\/+$/u, '')
  const path = normalizedPath.endsWith(CHAT_COMPLETIONS_PATH) ? normalizedPath : `${normalizedPath}${CHAT_COMPLETIONS_PATH}`
  return `${url.origin}${path}`
}

/** Return `true` when `config` carries a usable API key and valid Model Studio workspace URL. */
export function canUseSkydiveOmniLlmConfig(
  config: AliyunConfig | undefined,
  options?: SkydiveOmniEndpointOptions,
): boolean {
  if (config === undefined || config.apiKey.trim().length === 0) return false
  try {
    aliyunWorkspaceChatCompletionsUrl(config.baseUrl, options)
    return true
  } catch {
    return false
  }
}

type WireContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

type WireMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string | readonly WireContentPart[] }
  | {
    readonly role: 'assistant'
    readonly content: string | null
    readonly tool_calls?: readonly {
      readonly id: string
      readonly type: 'function'
      readonly function: { readonly name: string; readonly arguments: string }
    }[]
  }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string }

function offloadedPlaceholder(ref: ImageAttachmentRef): string {
  const name = ref.name === undefined ? String(ref.attachmentId) : `${JSON.stringify(ref.name)} (${String(ref.attachmentId)})`
  return `[image omitted to fit request image limits; ${name}.]`
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const desc = Object.getOwnPropertyDescriptor(error, 'code')
  return desc !== undefined && 'value' in desc && typeof desc.value === 'string' ? desc.value : undefined
}

async function encodeImageBlock(
  ref: ImageAttachmentRef,
  attachments: SkydiveAttachmentReader | undefined,
  signal: AbortSignal | undefined,
  cache: Map<string, string>,
): Promise<string> {
  const key = String(ref.attachmentId)
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  if (attachments === undefined) {
    throw new SkydiveOmniLlmError('Image attachment store is unavailable for multimodal Skydive Omni request', 'UNSUPPORTED_CONTENT')
  }
  let bytes: Uint8Array | undefined
  let mediaType: string | undefined
  if (typeof attachments.readImageRequest === 'function') {
    try {
      const version = await attachments.readImageRequest(
        ref,
        { width: ref.width, height: ref.height, maxBytes: ref.bytes },
        signal,
      )
      bytes = version.data
      mediaType = version.mediaType
    } catch (error: unknown) {
      if (errorCodeOf(error) !== 'ATTACHMENT_PROJECTION_UNSUPPORTED' || typeof attachments.readImage !== 'function') {
        throw error
      }
    }
  }
  if (bytes === undefined || mediaType === undefined) {
    if (typeof attachments.readImage === 'function') {
      const stored = await attachments.readImage(ref, signal)
      bytes = stored.data
      mediaType = stored.ref.mediaType
    } else {
      throw new SkydiveOmniLlmError('Mounted attachment store cannot read image bytes', 'UNSUPPORTED_CONTENT')
    }
  }
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  const dataUrl = `data:${mediaType};base64,${base64}`
  cache.set(key, dataUrl)
  return dataUrl
}

function collectPlainText(blocks: readonly ContentBlock[]): string {
  let out = ''
  for (const block of blocks) {
    if (block.type === 'text') out += block.text
  }
  return out
}

async function serializeMessages(
  options: GenerateOptions,
  attachments: SkydiveAttachmentReader | undefined,
  signal: AbortSignal | undefined,
): Promise<WireMessage[]> {
  const conversation: WireMessage[] = []
  const imageCache = new Map<string, string>()
  const systemParts: string[] = []
  if (options.system !== undefined && options.system.length > 0) systemParts.push(options.system)
  const messages: readonly RequestMessage[] = options.messages
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (message.role === 'system') {
      const text = collectPlainText(message.content)
      if (text.length > 0) systemParts.push(text)
      continue
    }
    if (message.role === 'developer') {
      const text = collectPlainText(message.content)
      if (text.length > 0) conversation.push({ role: 'user', content: text })
      continue
    }
    if (message.role === 'user') {
      const parts: WireContentPart[] = []
      let hasImage = false
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          if (block.offloaded === true) {
            parts.push({ type: 'text', text: offloadedPlaceholder(block.attachment) })
          } else {
            hasImage = true
            const url = await encodeImageBlock(block.attachment, attachments, signal, imageCache)
            parts.push({ type: 'image_url', image_url: { url } })
          }
        }
      }
      if (parts.length === 0) continue
      if (!hasImage) {
        conversation.push({ role: 'user', content: parts.map(p => (p.type === 'text' ? p.text : '')).join('') })
      } else {
        conversation.push({ role: 'user', content: parts })
      }
      continue
    }
    if (message.role === 'assistant') {
      const text = collectPlainText(message.content)
      const toolCalls = message.content
        .filter((block): block is Extract<ContentBlock, { type: 'tool-call' }> => block.type === 'tool-call')
        .map(tc => ({
          id: String(tc.id),
          type: 'function' as const,
          function: { name: tc.name, arguments: tc.arguments },
        }))
      if (text.length === 0 && toolCalls.length === 0) continue
      conversation.push({
        role: 'assistant',
        content: text.length > 0 ? text : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      })
      continue
    }
    // Exhaustive over RequestMessage['role']: remaining messages are `role: 'tool'`.
    const pendingImages: WireContentPart[] = []
    let j = i
    for (; j < messages.length && messages[j]?.role === 'tool'; j += 1) {
      const toolMsg = messages[j]
      if (toolMsg.role !== 'tool') break
      const textLines: string[] = []
      let hadImages = false
      for (const block of toolMsg.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) textLines.push(block.text)
        } else if (block.type === 'image') {
          if (block.offloaded === true) {
            textLines.push(offloadedPlaceholder(block.attachment))
          } else {
            hadImages = true
            const url = await encodeImageBlock(block.attachment, attachments, signal, imageCache)
            pendingImages.push({ type: 'image_url', image_url: { url } })
          }
        }
      }
      const joined = textLines.join('\n')
      const content = joined.length > 0 ? joined : (hadImages ? '(see attached image)' : '(no tool output)')
      conversation.push({ role: 'tool', tool_call_id: String(toolMsg.toolCallId), content })
    }
    i = j - 1
    if (pendingImages.length > 0) {
      conversation.push({
        role: 'user',
        content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, ...pendingImages],
      })
    }
  }
  const effectiveSystem = systemParts.join('\n\n')
  return effectiveSystem.length > 0
    ? [{ role: 'system', content: effectiveSystem }, ...conversation]
    : conversation
}

function buildRequestBody(
  options: GenerateOptions,
  model: string,
  messages: readonly WireMessage[],
  includeEnableThinking: boolean,
): Record<string, unknown> {
  const wireTools = (options.tools ?? [])
    .filter(tool => tool.deferLoading !== true)
    .map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
  return {
    model,
    messages,
    modalities: ['text'],
    stream: true,
    stream_options: { include_usage: true },
    ...(includeEnableThinking ? { enable_thinking: false } : {}),
    ...(wireTools.length > 0 ? { tools: wireTools } : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop: options.stop } : {}),
  }
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1_000)
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now()
    return delta > 0 ? delta : undefined
  }
  return undefined
}

function parseErrorDetail(
  rawText: string,
  status: number,
  apiKey?: string,
): { readonly message: string; readonly detail: string } {
  let parsedMessage: string | undefined
  let parsedCode: string | undefined
  let parsedType: string | undefined
  try {
    const parsed = asPlainRecord(JSON.parse(rawText))
    const errObj = asPlainRecord(parsed?.error) ?? parsed
    if (typeof errObj?.message === 'string' && errObj.message.trim().length > 0) parsedMessage = errObj.message.trim()
    if (typeof errObj?.code === 'string' && errObj.code.trim().length > 0) parsedCode = errObj.code.trim()
    if (typeof errObj?.type === 'string' && errObj.type.trim().length > 0) parsedType = errObj.type.trim()
  } catch (error: unknown) {
    // Non-JSON error bodies fall back to HTTP status + truncated raw text below.
    if (!(error instanceof SyntaxError)) {
      console.warn('[avenlo-voice] Aliyun Omni error JSON parse failed:', error instanceof Error ? error.message : typeof error)
    }
  }
  const rawMessage = parsedMessage ?? (rawText.trim().slice(0, 300) || `Aliyun Omni HTTP ${String(status)}`)
  const message = redactSecrets(rawMessage, apiKey)
  const detail = redactSecrets([parsedCode, parsedType, rawMessage].filter(Boolean).join(' '), apiKey)
  return { message, detail }
}

function classifyHttpError(status: number, detail: string): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (CONTEXT_OVERFLOW_RE.test(detail)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (QUOTA_EXCEEDED_RE.test(detail)) return 'QUOTA'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 413 || status === 422) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return 'HTTP_ERROR'
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const promptTokens = typeof rec.prompt_tokens === 'number' && Number.isSafeInteger(rec.prompt_tokens) && rec.prompt_tokens >= 0
    ? rec.prompt_tokens
    : undefined
  const outputTokens = typeof rec.completion_tokens === 'number' && Number.isSafeInteger(rec.completion_tokens) && rec.completion_tokens >= 0
    ? rec.completion_tokens
    : undefined
  if (promptTokens === undefined || outputTokens === undefined) return undefined
  const promptDetails = asPlainRecord(rec.prompt_tokens_details)
  const completionDetails = asPlainRecord(rec.completion_tokens_details)
  const cached = typeof promptDetails?.cached_tokens === 'number' && Number.isSafeInteger(promptDetails.cached_tokens) && promptDetails.cached_tokens > 0
    ? promptDetails.cached_tokens
    : undefined
  const reasoning = typeof completionDetails?.reasoning_tokens === 'number'
    && Number.isSafeInteger(completionDetails.reasoning_tokens) && completionDetails.reasoning_tokens > 0
    ? completionDetails.reasoning_tokens
    : undefined
  const totalTokens = typeof rec.total_tokens === 'number' && Number.isSafeInteger(rec.total_tokens) && rec.total_tokens >= 0
    ? rec.total_tokens
    : promptTokens + outputTokens
  const inputTokens = cached === undefined ? promptTokens : Math.max(0, promptTokens - cached)
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached === undefined ? {} : { cacheReadTokens: cached }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}

async function* parseSseDataLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let eventData: string[] = []
  const flushEvent = (): string | undefined => {
    if (eventData.length === 0) return undefined
    const joined = eventData.join('\n').trim()
    eventData = []
    return joined.length > 0 ? joined : undefined
  }
  const onAbort = (): void => {
    void reader.cancel().catch((error: unknown) => {
      if (!signal?.aborted) {
        console.warn('[avenlo-voice] Skydive Omni SSE abort cancel failed:', error instanceof Error ? error.message : typeof error)
      }
    })
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      if (signal?.aborted) throw new SkydiveOmniLlmError('Skydive Omni LLM stream aborted', 'ABORTED')
      const read = await reader.read()
      if (signal?.aborted) throw new SkydiveOmniLlmError('Skydive Omni LLM stream aborted', 'ABORTED')
      if (read.done) break
      buffer += decoder.decode(read.value, { stream: true })
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.length === 0) {
          const payload = flushEvent()
          if (payload !== undefined) yield payload
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('data:')) {
          const value = line.slice(5)
          eventData.push(value.startsWith(' ') ? value.slice(1) : value)
        }
      }
    }
    buffer += decoder.decode()
    for (const line of buffer.split(/\r?\n/u)) {
      if (line.startsWith('data:')) {
        const value = line.slice(5)
        eventData.push(value.startsWith(' ') ? value.slice(1) : value)
      }
    }
    const tail = flushEvent()
    if (tail !== undefined) yield tail
  } finally {
    signal?.removeEventListener('abort', onAbort)
    try {
      await reader.cancel()
    } catch (error: unknown) {
      if (!signal?.aborted) {
        console.warn('[avenlo-voice] Skydive Omni SSE reader cancel failed:', error instanceof Error ? error.message : typeof error)
      }
    }
  }
}

interface ToolCallAccumulator {
  readonly blockIndex: number
  id: string
  name: string
  arguments: string
  closed: boolean
}

async function* translateOpenAiSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  apiKey?: string,
): AsyncGenerator<StreamChunk> {
  let nextBlockIndex = 0
  let reasoningBlock: { readonly index: number; text: string; closed: boolean } | undefined
  let textBlock: { readonly index: number; text: string; closed: boolean } | undefined
  const toolCalls = new Map<number, ToolCallAccumulator>()
  let usage: TokenUsage | undefined
  let finishReason: string | undefined
  let sawDone = false

  const closeReasoning = function* (): Generator<StreamChunk> {
    if (reasoningBlock !== undefined && !reasoningBlock.closed) {
      reasoningBlock.closed = true
      yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: reasoningBlock.text } }
    }
  }
  const closeText = function* (): Generator<StreamChunk> {
    if (textBlock !== undefined && !textBlock.closed) {
      textBlock.closed = true
      yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }
  }

  for await (const rawPayload of parseSseDataLines(body, signal)) {
    if (rawPayload === '[DONE]') {
      sawDone = true
      break
    }
    let parsed: Record<string, unknown> | undefined
    try {
      parsed = asPlainRecord(JSON.parse(rawPayload))
    } catch (cause) {
      throw new SkydiveOmniLlmError('Aliyun Omni SSE chunk is invalid JSON', 'MALFORMED_RESPONSE', { cause })
    }
    if (parsed === undefined) continue
    const errorObj = asPlainRecord(parsed.error)
    if (errorObj !== undefined) {
      const rawMsg = typeof errorObj.message === 'string' && errorObj.message.trim().length > 0
        ? errorObj.message.trim()
        : 'Aliyun Omni stream error'
      const msg = redactSecrets(rawMsg, apiKey)
      const rawCode = typeof errorObj.code === 'string' || typeof errorObj.code === 'number' ? String(errorObj.code) : ''
      const code = classifyHttpError(500, `${redactSecrets(rawCode, apiKey)} ${msg}`)
      throw new SkydiveOmniLlmError(msg, code)
    }
    const chunkUsage = parseUsage(parsed.usage)
    if (chunkUsage !== undefined) usage = chunkUsage
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    const choice = asPlainRecord(choices[0])
    if (choice === undefined) continue
    if (chunkUsage === undefined) {
      const choiceUsage = parseUsage(choice.usage)
      if (choiceUsage !== undefined) usage = choiceUsage
    }
    const delta = asPlainRecord(choice.delta)
    if (delta !== undefined) {
      const reasoningDelta = typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' && delta.reasoning.length > 0
          ? delta.reasoning
          : ''
      if (reasoningDelta.length > 0) {
        if (reasoningBlock === undefined || reasoningBlock.closed) {
          reasoningBlock = { index: nextBlockIndex++, text: '', closed: false }
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoningDelta
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoningDelta }
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        yield* closeReasoning()
        if (textBlock === undefined || textBlock.closed) {
          textBlock = { index: nextBlockIndex++, text: '', closed: false }
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        textBlock.text += delta.content
        yield { type: 'text-delta', index: textBlock.index, text: delta.content }
      }
      if (Array.isArray(delta.tool_calls)) {
        yield* closeReasoning()
        yield* closeText()
        for (const rawTool of delta.tool_calls as readonly unknown[]) {
          const tc = asPlainRecord(rawTool)
          if (tc === undefined) continue
          const wireIdx = typeof tc.index === 'number' && Number.isInteger(tc.index) && tc.index >= 0
            ? tc.index
            : toolCalls.size
          let entry = toolCalls.get(wireIdx)
          if (entry === undefined) {
            entry = { blockIndex: nextBlockIndex++, id: '', name: '', arguments: '', closed: false }
            toolCalls.set(wireIdx, entry)
            yield { type: 'block-start', index: entry.blockIndex, blockType: 'tool-call' }
          }
          const deltaId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : undefined
          if (deltaId !== undefined && entry.id.length === 0) entry.id = deltaId
          const fn = asPlainRecord(tc.function)
          const deltaName = typeof fn?.name === 'string' && fn.name.length > 0 ? fn.name : undefined
          if (deltaName !== undefined && (entry.name.length === 0 || (deltaId === undefined && deltaName !== entry.name))) {
            entry.name += deltaName
          }
          const argsDelta = typeof fn?.arguments === 'string' ? fn.arguments : ''
          entry.arguments += argsDelta
          const effectiveId = brandString<ToolCallId>(entry.id || `call_${String(entry.blockIndex)}`)
          yield {
            type: 'tool-call-delta',
            index: entry.blockIndex,
            id: effectiveId,
            ...(entry.name.length > 0 ? { name: entry.name } : {}),
            argumentsDelta: argsDelta,
          }
        }
      }
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason
    }
  }

  yield* closeReasoning()
  yield* closeText()
  const orderedTools = [...toolCalls.values()].sort((a, b) => a.blockIndex - b.blockIndex)
  for (const entry of orderedTools) {
    if (entry.closed) continue
    entry.closed = true
    yield {
      type: 'block-end',
      index: entry.blockIndex,
      block: {
        type: 'tool-call',
        id: brandString<ToolCallId>(entry.id || `call_${String(entry.blockIndex)}`),
        name: entry.name,
        arguments: entry.arguments || '{}',
      },
    }
  }

  const emittedBlocks = nextBlockIndex
  if (finishReason === undefined && !sawDone) {
    throw new SkydiveOmniLlmError('Aliyun Omni stream ended before completion', 'STREAM_CLOSED')
  }
  let reason: FinishReason
  if (finishReason === 'length') {
    reason = { kind: 'max-tokens' }
  } else if (finishReason === 'content_filter') {
    reason = { kind: 'error', failure: { message: 'Response blocked by provider content filter', code: 'CONTENT_FILTER' } }
  } else if (orderedTools.length > 0) {
    reason = { kind: 'tool-calls' }
  } else if (emittedBlocks === 0) {
    reason = { kind: 'error', failure: { message: 'Aliyun Omni returned a completed response with no content', code: 'EMPTY_RESPONSE' } }
  } else {
    reason = { kind: 'stop' }
  }
  if (usage !== undefined) yield { type: 'usage', usage }
  yield { type: 'finish', reason }
}

/** OpenAI-compatible `LlmAdapter` targeting Alibaba Cloud Model Studio `qwen3.8-omni-flash`. */
export class SkydiveOmniLlmAdapter implements LlmAdapter {
  private readonly defaultModel: string
  private readonly fetchImpl: typeof globalThis.fetch

  constructor(private readonly options: SkydiveOmniLlmAdapterOptions) {
    this.defaultModel = options.defaultModel?.trim() || SKYDIVE_OMNI_LLM_DEFAULT_MODEL
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Aliyun Qwen3.8 Omni (Skydive)' }
  }

  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    return undefined
  }

  imageRequestPricing(_provider: string, _model: string): LlmImageRequestPricing | undefined {
    return undefined
  }

  imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** Internal Skydive route: stay hidden from GUI/ACP/subagent model pickers while `resolveModel` serves core routing. */
  listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model === SKYDIVE_OMNI_LLM_DEFAULT_MODEL ? 'Qwen3.8 Omni Flash' : model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 65_536 },
      defaultMaxTokens: 4_096,
    })
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    signal?.throwIfAborted()
    const resolvedConfig = await this.options.resolveConfig(signal)
    const modelInfo = await this.resolveModel(provider, model, signal)
    return {
      model: modelInfo,
      stream: options => this.streamWithConfig(options, resolvedConfig),
      streamEphemeral: options => this.streamWithConfig(options, resolvedConfig),
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamDynamic(options)
  }

  private async *streamDynamic(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    options.signal?.throwIfAborted()
    const resolvedConfig = await this.options.resolveConfig(options.signal)
    yield* this.streamWithConfig(options, resolvedConfig)
  }

  private async *streamWithConfig(
    options: GenerateOptions,
    config: AliyunConfig,
  ): AsyncGenerator<StreamChunk> {
    const signal = options.signal
    if (signal?.aborted) throw new SkydiveOmniLlmError('Skydive Omni LLM request aborted', 'ABORTED')
    const apiKey = config.apiKey.trim()
    if (!apiKey) {
      throw new SkydiveOmniLlmError('Aliyun API key is required for Skydive Omni LLM', 'AUTH')
    }
    const endpoint = aliyunWorkspaceChatCompletionsUrl(config.baseUrl, {
      ...(this.options.allowLoopback === true ? { allowLoopback: true } : {}),
    })
    const attachments = this.options.resolveAttachments?.()
    const wireMessages = await serializeMessages(options, attachments, signal)
    const model = options.model.trim() || this.defaultModel
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: `Bearer ${apiKey}`,
      'user-agent': USER_AGENT_HEADER,
      ...aliyunWorkspaceHeaders(config.workspaceId),
    }
    const post = async (includeEnableThinking: boolean): Promise<Response> => {
      try {
        return await this.fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(buildRequestBody(options, model, wireMessages, includeEnableThinking)),
          redirect: 'error',
          ...(signal === undefined ? {} : { signal }),
        })
      } catch (cause) {
        if (signal?.aborted) throw new SkydiveOmniLlmError('Skydive Omni LLM request aborted', 'ABORTED', { cause })
        throw new SkydiveOmniLlmError('Aliyun Omni HTTP transport failed', 'TRANSPORT', { cause })
      }
    }

    let response = await post(true)
    if (!response.ok && response.status === 400) {
      const errorText = await response.text()
      if (/enable_thinking/iu.test(errorText)) {
        if (signal?.aborted) throw new SkydiveOmniLlmError('Skydive Omni LLM request aborted', 'ABORTED')
        response = await post(false)
      } else {
        throw this.buildHttpError(response, errorText, apiKey)
      }
    }
    if (!response.ok) {
      const errorText = await response.text()
      throw this.buildHttpError(response, errorText, apiKey)
    }
    if (response.body === null) {
      throw new SkydiveOmniLlmError('Aliyun Omni returned an empty HTTP response body', 'EMPTY_RESPONSE')
    }
    yield* translateOpenAiSseStream(response.body, signal, apiKey)
  }

  private buildHttpError(response: Response, rawText: string, apiKey: string): SkydiveOmniLlmError {
    const { message, detail } = parseErrorDetail(rawText, response.status, apiKey)
    const code = classifyHttpError(response.status, detail)
    const retryAfterMs = parseRetryAfterMs(response.headers)
    const rawRequestId = response.headers.get('x-request-id')?.trim() || response.headers.get('request-id')?.trim()
    return new SkydiveOmniLlmError(message, code, {
      status: response.status,
      ...(retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs }),
      ...(rawRequestId ? { requestId: brandString<ProviderRequestId>(rawRequestId) } : {}),
    })
  }
}

/** Create an OpenAI-compatible {@link SkydiveOmniLlmAdapter} for `qwen3.8-omni-flash`. */
export function createSkydiveOmniLlmAdapter(options: SkydiveOmniLlmAdapterOptions): SkydiveOmniLlmAdapter {
  return new SkydiveOmniLlmAdapter(options)
}

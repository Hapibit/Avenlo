/**
 * Harness request-history conversion into pi-ai's Context vocabulary.
 *
 * @module dsh-llm-pi-ai/context
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import {
  encodeImageBase64Cached,
  extractTextContent,
  requestImageBase64CacheKey,
  requestImageBudgetFailure,
  uniqueRequestImageRefs,
} from '@deepseek-ai/dsh-llm/message'
import { contentHasImage, LlmError, offloadedImageText, projectOffloadedImages, requestImageHandleText } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, ImageAttachmentAccessResolver, Message, RequestMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { AttachmentId } from '@deepseek-ai/dsh-attachment/types'
import type {
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { AssistantMessage, Context as PiContext, ImageContent, Message as PiMessage, SystemMessage, TextContent, Tool as PiTool } from '@earendil-works/pi-ai'
import { deepFreeze, freezeFlatPlain, isDeepFrozen } from '@deepseek-ai/dsh-util-values'
import { toPiAssistant } from './replay.ts'
import type { PrefixDigests } from './prefix-binding.ts'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import {
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_MAX_HEIGHT,
  DEFAULT_REQUEST_IMAGE_MAX_WIDTH,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
} from './config.ts'

const MAX_TOOLS_PER_SHARED_PARAMS = 64
const NO_OUTPUT_CONTENT: TextContent[] = deepFreeze([{ type: 'text', text: '(no output)' }])

interface CachedToolResult {
  toolName: string
  converted: PiMessage
}

interface CachedAssistantMessage {
  assistant: AssistantMessage
  prefixDigest: string | undefined
  degradeReason: string | undefined
  toolCalls: readonly (readonly [ToolCallId, string])[]
}

interface CachedSystemMessage {
  native?: PiMessage | null
  fallback?: PiMessage | null
}

interface CachedDeveloperMessage {
  addedToolNames: readonly string[]
  toolsAdded: readonly PiTool[]
  converted: PiMessage | null
}

const validatedMessages = new WeakSet<object>()
const frozenSystemTextCache = new WeakMap<object, string>()
const frozenPiToolCache = new WeakMap<object, PiTool>()
const frozenPiToolByParamsCache = new WeakMap<object, Map<string, PiTool>>()
const frozenToolsArrayCache = new WeakMap<object, PiTool[]>()
const frozenUserMessageCache = new WeakMap<object, PiMessage>()
const frozenToolResultCache = new WeakMap<object, CachedToolResult>()
const frozenAssistantCache = new WeakMap<object, CachedAssistantMessage>()
const frozenSystemMessageCache = new WeakMap<object, CachedSystemMessage>()
const frozenDeveloperCache = new WeakMap<object, CachedDeveloperMessage>()

function isFrozenObject(value: object): boolean {
  return isDeepFrozen(value)
}

function textBlocks(content: readonly ContentBlock[]): TextContent[] {
  return content.filter((block): block is TextContent => block.type === 'text' && block.text.length > 0)
}

/** Pre-join system text with blank lines because pi-ai joins separate blocks with single newlines. */
function systemText(content: readonly ContentBlock[]): string {
  return extractTextContent(content, { separator: '\n\n', trim: true })
}

function systemTextOf(message: RequestMessage): string {
  if (!isFrozenObject(message)) return systemText(message.content)
  const cached = frozenSystemTextCache.get(message)
  if (cached !== undefined) return cached
  const text = systemText(message.content)
  frozenSystemTextCache.set(message, text)
  return text
}

/** Recover the pi-ai toolResult message for one harness tool-role message. */
function toolResultOf(
  message: Extract<Message, { role: 'tool' }>,
  toolNames: Map<ToolCallId, string>,
  content: (TextContent | ImageContent)[],
): PiMessage {
  return {
    role: 'toolResult',
    toolCallId: message.toolCallId,
    toolName: toolNames.get(message.toolCallId) ?? 'unknown',
    content: content.length > 0 ? content : [{ type: 'text', text: '(no output)' }],
    isError: message.isError ?? false,
    timestamp: 0,
  }
}

function textToolResultOf(
  message: Extract<Message, { role: 'tool' }>,
  toolNames: Map<ToolCallId, string>,
): PiMessage {
  const toolName = toolNames.get(message.toolCallId) ?? 'unknown'
  if (isFrozenObject(message)) {
    const cached = frozenToolResultCache.get(message)
    if (cached !== undefined && cached.toolName === toolName) return cached.converted
    const blocks = textBlocks(message.content)
    const content = blocks.length > 0 ? freezeFlatPlain(blocks) : NO_OUTPUT_CONTENT
    const converted = freezeFlatPlain<PiMessage>({
      role: 'toolResult',
      toolCallId: message.toolCallId,
      toolName,
      content,
      isError: message.isError ?? false,
      timestamp: 0,
    })
    frozenToolResultCache.set(message, { toolName, converted })
    return converted
  }
  return toolResultOf(message, toolNames, textBlocks(message.content))
}

function textUserMessageOf(message: RequestMessage): PiMessage {
  if (isFrozenObject(message)) {
    const cached = frozenUserMessageCache.get(message)
    if (cached !== undefined) return cached
    const content = freezeFlatPlain(textBlocks(message.content))
    const converted = freezeFlatPlain<PiMessage>({ role: 'user', content, timestamp: 0 })
    frozenUserMessageCache.set(message, converted)
    return converted
  }
  return { role: 'user', content: textBlocks(message.content), timestamp: 0 }
}

/** Reject misplaced tool-change blocks and unsupported image roles before replay or image offloading. */
function assertSupportedHistory(messages: readonly RequestMessage[]): void {
  for (const message of messages) {
    const frozen = isDeepFrozen(message)
    if (frozen && validatedMessages.has(message)) continue
    if (message.role !== 'developer' && message.content.some(block => block.type === 'tool-addition' || block.type === 'tool-removal')) {
      throw new LlmError('Tool-change blocks require developer role', 'UNSUPPORTED_CONTENT')
    }
    if (message.role !== 'user' && message.role !== 'tool' && contentHasImage(message.content)) {
      throw new LlmError(
        `pi-ai cannot represent an image in an in-history ${message.role} message`,
        'UNSUPPORTED_CONTENT',
      )
    }
    if (message.role === 'system' && message.content.some(block => block.type !== 'text')) {
      throw new LlmError('pi-ai cannot represent non-text system messages', 'UNSUPPORTED_CONTENT')
    }
    if (frozen) validatedMessages.add(message)
  }
}

function userContent(
  blocks: readonly ContentBlock[],
  requestImages: ReadonlyMap<AttachmentId, RequestImageAttachment>,
  resolveImageAccess: ImageAttachmentAccessResolver,
): (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        break
      case 'image': {
        const version = requestImages.get(block.attachment.attachmentId) as RequestImageAttachment
        content.push({
          type: 'text',
          text: requestImageHandleText(block.attachment, version, resolveImageAccess(block.attachment)),
        })
        content.push({
          type: 'image',
          data: encodeImageBase64Cached(version.data, requestImageBase64CacheKey(block.attachment, version)),
          mimeType: version.mediaType,
        })
        break
      }
      default:
        // Other merge-extensible blocks are not user-input vocabulary for pi-ai.
        break
    }
  }
  return content
}

/** Convert a projected declaration without its harness-owned activation marker. */
function piTool(tool: NonNullable<GenerateOptions['tools']>[number]): PiTool {
  const frozenTool = isDeepFrozen(tool)
  if (frozenTool) {
    const cached = frozenPiToolCache.get(tool)
    if (cached !== undefined) return cached
  }
  const { name, description, parameters } = tool
  if (typeof name === 'string' && typeof description === 'string' && isDeepFrozen(parameters)) {
    const key = `${String(name.length)}:${name}:${description}`
    let byScalar = frozenPiToolByParamsCache.get(parameters)
    const hit = byScalar?.get(key)
    if (hit !== undefined) {
      if (frozenTool) frozenPiToolCache.set(tool, hit)
      return hit
    }
    const converted = freezeFlatPlain<PiTool>({ name, description, parameters })
    if (byScalar === undefined) {
      byScalar = new Map()
      frozenPiToolByParamsCache.set(parameters, byScalar)
    }
    if (byScalar.size < MAX_TOOLS_PER_SHARED_PARAMS) byScalar.set(key, converted)
    if (frozenTool) frozenPiToolCache.set(tool, converted)
    return converted
  }
  return { name, description, parameters }
}

function toolsOf(options: GenerateOptions): PiTool[] | undefined {
  const source = options.tools
  if (source === undefined) return undefined
  const frozenSource = isDeepFrozen(source)
  if (frozenSource) {
    const cached = frozenToolsArrayCache.get(source)
    if (cached !== undefined) return cached
  }
  const converted: PiTool[] = []
  let allFrozen = true
  for (const tool of source) {
    if (tool.deferLoading) continue
    const next = piTool(tool)
    if (!isDeepFrozen(next)) allFrozen = false
    converted.push(next)
  }
  if (allFrozen) freezeFlatPlain(converted)
  if (frozenSource) frozenToolsArrayCache.set(source, converted)
  return converted
}

/** The request split into pi-ai's initial `systemPrompt` slot and the history that converts to `messages`. */
interface SystemPromptSplit {
  /** Text for pi-ai's `systemPrompt`; `undefined` sends no system prompt. */
  systemPrompt: string | undefined
  /** History messages that convert to pi-ai `messages`. */
  messages: readonly RequestMessage[]
}

/** Combine request-level text and leading system history into the initial prompt. */
function splitSystemPrompt(options: GenerateOptions): SystemPromptSplit {
  const text = [options.system]
  let end = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    text.push(systemTextOf(message))
    end++
  }
  const systemPrompt = text.filter(Boolean).join('\n\n')
  return { systemPrompt: systemPrompt || undefined, messages: options.messages.slice(end) }
}

/** Assemble the request-level pi-ai context envelope shared by both conversion paths. */
function piContext(systemPrompt: string | undefined, options: GenerateOptions, messages: PiMessage[]): PiContext {
  const tools = toolsOf(options)
  return {
    ...systemPrompt !== undefined ? { systemPrompt } : {},
    messages,
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
  }
}

/** Keep one developer event in one system update, resolving its projected tool declarations. */
function appendDeveloper(message: Extract<Message, { role: 'developer' }>, options: GenerateOptions, messages: PiMessage[]): void {
  const frozenMessage = isDeepFrozen(message)
  if (frozenMessage) {
    const cached = frozenDeveloperCache.get(message)
    if (cached !== undefined) {
      let matched = true
      for (let index = 0; index < cached.addedToolNames.length; index++) {
        const toolName = cached.addedToolNames[index]
        const tool = options.tools?.find(candidate => candidate.name === toolName)
        if (tool === undefined) {
          throw new LlmError(`pi-ai tool update references undeclared tool "${String(toolName)}"`, 'INVALID_REQUEST')
        }
        if (piTool(tool) !== cached.toolsAdded[index]) {
          matched = false
          break
        }
      }
      if (matched) {
        if (cached.converted !== null) messages.push(cached.converted)
        return
      }
    }
  }
  const content = systemTextOf(message)
  const addedToolNames: string[] = []
  const toolsAdded: PiTool[] = []
  const toolsRemoved: NonNullable<SystemMessage['toolsRemoved']> = []
  let allToolsFrozen = true
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        break
      case 'tool-addition': {
        const tool = options.tools?.find(candidate => candidate.name === block.toolName)
        if (tool === undefined) throw new LlmError(`pi-ai tool update references undeclared tool "${block.toolName}"`, 'INVALID_REQUEST')
        const convertedTool = piTool(tool)
        if (!isDeepFrozen(convertedTool)) allToolsFrozen = false
        addedToolNames.push(block.toolName)
        toolsAdded.push(convertedTool)
        break
      }
      case 'tool-removal':
        toolsRemoved.push({ name: block.toolName })
        break
      default:
        throw new LlmError(`pi-ai cannot represent developer content ${block.type}`, 'UNSUPPORTED_CONTENT')
    }
  }
  if (content.length === 0 && toolsAdded.length === 0 && toolsRemoved.length === 0) {
    if (frozenMessage) frozenDeveloperCache.set(message, { addedToolNames, toolsAdded, converted: null })
    return
  }
  if (frozenMessage && allToolsFrozen) {
    const frozenAdded = toolsAdded.length === 0 ? toolsAdded : freezeFlatPlain(toolsAdded)
    const frozenRemoved = toolsRemoved.length === 0 ? toolsRemoved : deepFreeze(toolsRemoved)
    const converted = freezeFlatPlain<PiMessage>({
      role: 'system',
      content,
      timestamp: 0,
      ...frozenAdded.length === 0 ? {} : { toolsAdded: frozenAdded },
      ...frozenRemoved.length === 0 ? {} : { toolsRemoved: frozenRemoved },
    })
    frozenDeveloperCache.set(message, { addedToolNames, toolsAdded: frozenAdded, converted })
    messages.push(converted)
    return
  }
  messages.push({
    role: 'system',
    content,
    timestamp: 0,
    ...toolsAdded.length === 0 ? {} : { toolsAdded },
    ...toolsRemoved.length === 0 ? {} : { toolsRemoved },
  })
}

function appendAssistant(
  message: Extract<Message, { role: 'assistant' }>,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): void {
  if (isDeepFrozen(message)) {
    let cached = frozenAssistantCache.get(message)
    if (cached === undefined) {
      let degradeReason: string | undefined
      const capturedDigests: PrefixDigests = new Map()
      const assistant = toPiAssistant(
        message,
        (reason) => { degradeReason = reason },
        capturedDigests,
      )
      const prefixDigest = capturedDigests.get(assistant)
      deepFreeze(assistant)
      const toolCalls: (readonly [ToolCallId, string])[] = []
      for (const block of assistant.content) {
        if (block.type === 'toolCall') toolCalls.push([brandString<ToolCallId>(block.id), block.name])
      }
      cached = { assistant, prefixDigest, degradeReason, toolCalls }
      frozenAssistantCache.set(message, cached)
    }
    if (cached.degradeReason !== undefined) onReplayDegrade?.(cached.degradeReason)
    if (cached.prefixDigest !== undefined) prefixDigests?.set(cached.assistant, cached.prefixDigest)
    for (const [id, name] of cached.toolCalls) toolNames.set(id, name)
    messages.push(cached.assistant)
    return
  }
  const assistant = toPiAssistant(message, onReplayDegrade, prefixDigests)
  for (const block of assistant.content) {
    if (block.type === 'toolCall') toolNames.set(brandString<ToolCallId>(block.id), block.name)
  }
  messages.push(assistant)
}

/** Append shared system, developer, and assistant roles; true when consumed. */
function appendSharedHistory(
  message: RequestMessage,
  options: GenerateOptions,
  messages: PiMessage[],
  toolNames: Map<ToolCallId, string>,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): boolean {
  if (message.role === 'developer') {
    appendDeveloper(message, options, messages)
    return true
  }
  if (message.role === 'system') {
    if (isFrozenObject(message)) {
      let entry = frozenSystemMessageCache.get(message)
      const cached = supportsMidConvoSystemMessages ? entry?.native : entry?.fallback
      if (cached !== undefined) {
        if (cached !== null) messages.push(cached)
        return true
      }
      const content = systemTextOf(message)
      let converted: PiMessage | null = null
      if (content.length > 0) {
        converted = supportsMidConvoSystemMessages
          ? freezeFlatPlain<PiMessage>({ role: 'system', content, timestamp: 0 })
          : freezeFlatPlain<PiMessage>({
            role: 'user',
            content: `<system-reminder>\n${content.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`,
            timestamp: 0,
          })
      }
      if (entry === undefined) {
        entry = {}
        frozenSystemMessageCache.set(message, entry)
      }
      if (supportsMidConvoSystemMessages) entry.native = converted
      else entry.fallback = converted
      if (converted !== null) messages.push(converted)
      return true
    }
    const content = systemText(message.content)
    if (content.length > 0) {
      if (supportsMidConvoSystemMessages) {
        messages.push({ role: 'system', content, timestamp: 0 })
      } else {
        const reminder = content.replaceAll('</system-reminder>', '<\\/system-reminder>')
        messages.push({ role: 'user', content: `<system-reminder>\n${reminder}\n</system-reminder>`, timestamp: 0 })
      }
    }
    return true
  }
  if (message.role === 'assistant') {
    appendAssistant(message, messages, toolNames, onReplayDegrade, prefixDigests)
    return true
  }
  return false
}

function textOnlyContext(
  options: GenerateOptions,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): PiContext {
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []
  for (const message of split.messages) {
    if (contentHasImage(message.content)) {
      throw new LlmError('pi-ai image conversion requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    if (appendSharedHistory(message, options, messages, toolNames, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)) continue
    if (message.role === 'tool') {
      messages.push(textToolResultOf(message, toolNames))
      continue
    }
    messages.push(textUserMessageOf(message))
  }
  return piContext(split.systemPrompt, options, messages)
}

/** Inputs that bind deterministic request images to one current tool execution world. */
export interface PiImageRequestContext {
  /** Durable provider that resolves request-image bytes and provider-owned host objects. */
  attachments: AttachmentStore
  /** Resolve current tool access separately from deterministic request-image versions. */
  resolveImageAccess: ImageAttachmentAccessResolver
  /** Request-level bound on the base64-encoded payload of retained images; omission leaves the bound unchecked. */
  maxRequestImageBytes?: number
  /** Request-level bound on retained image occurrences; omission leaves the count unchecked. */
  maxRequestImages?: number
  /** Oldest occurrences offloaded per count overflow; omission offloads the minimum. */
  imageOffloadCountQuantum?: number
  /** Resolved image limits for the route. Omission uses the adapter defaults without catalog limits. */
  requestImagePolicy?: PiImageRequestBudget
}

/** Per-route budgets from which each request image's target is derived. */
export interface PiImageRequestBudget {
  /** Total-pixel budget; larger sources are downscaled proportionally. */
  maxPixels: number
  /** Maximum request width in pixels. */
  maxWidth: number
  /** Maximum request height in pixels. */
  maxHeight: number
  /** Hard encoded-byte limit for one request image; pi also uses it as the preferred target. */
  maxImageBytes: number
}

/**
 * Resolve the request target for one source under the route budgets.
 * @param ref - normalized source image.
 * @param budget - resolved route pixel and byte limits.
 * @returns dimensions and byte target shared by serialization and screenshot coordinate mapping.
 */
export function requestImageTarget(ref: ImageAttachmentRef, budget: PiImageRequestBudget): ImageRequestTarget {
  return {
    ...requestImageDimensions(ref.width, ref.height, budget.maxPixels, budget.maxWidth, budget.maxHeight),
    maxImageBytes: budget.maxImageBytes,
    imageTargetBytes: budget.maxImageBytes,
  }
}

/**
 * Convert text-only harness history to a synchronous pi-ai Context. Tool
 * result names are recovered from preceding assistant tool calls.
 * @param options - projected request; one-shot system text precedes the leading history prompt.
 * @param images - absent; selects the synchronous conversion.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @param prefixDigests - receives the recorded request-prefix digest of each replayed assistant message that has one.
 * @returns the pi-ai context; `tools` is omitted when the request declares none.
 * @throws {LlmError} `UNSUPPORTED_CONTENT` for images in any history role, including a leading system message.
 */
export function toPiContext(
  options: GenerateOptions,
  images?: undefined,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
  prefixDigests?: PrefixDigests,
): PiContext
/**
 * Convert harness history to a pi-ai Context while resolving durable images.
 * Tool result names are recovered from preceding assistant tool calls. Image
 * occurrences the surface marks offloaded become text placeholders; when the
 * retained occurrences still exceed `maxRequestImages` or their exact base64
 * payload exceeds `maxRequestImageBytes`, the call fails with
 * `IMAGE_OFFLOAD_REQUIRED` naming how many more oldest occurrences must be
 * offloaded, rounded up to `imageOffloadCountQuantum` for a count overflow.
 * @param options - projected request; one-shot system text precedes the leading history prompt.
 * @param images - attachment provider, current path resolver, and request limits.
 * @param onReplayDegrade - forwarded to {@link toPiAssistant} for each assistant message.
 * @param supportsMidConvoSystemMessages - native model capability; otherwise later system text becomes a user-role system-reminder.
 * @param prefixDigests - receives the recorded request-prefix digest of each replayed assistant message that has one.
 * @returns the asynchronously resolved pi-ai context.
 */
export function toPiContext(
  options: GenerateOptions,
  images: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages?: boolean,
  prefixDigests?: PrefixDigests,
): Promise<PiContext>
export function toPiContext(
  options: GenerateOptions,
  images?: PiImageRequestContext,
  onReplayDegrade?: (reason: string) => void,
  supportsMidConvoSystemMessages = false,
  prefixDigests?: PrefixDigests,
): PiContext | Promise<PiContext> {
  return images === undefined
    ? textOnlyContext(options, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)
    : toPiContextWithImages(options, images, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)
}

async function toPiContextWithImages(
  options: GenerateOptions,
  images: PiImageRequestContext,
  supportsMidConvoSystemMessages: boolean,
  onReplayDegrade?: (reason: string) => void,
  prefixDigests?: PrefixDigests,
): Promise<PiContext> {
  const { attachments, resolveImageAccess, maxRequestImageBytes, maxRequestImages, imageOffloadCountQuantum } = images
  const requestImagePolicy = images.requestImagePolicy ?? {
    maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    maxWidth: DEFAULT_REQUEST_IMAGE_MAX_WIDTH,
    maxHeight: DEFAULT_REQUEST_IMAGE_MAX_HEIGHT,
    maxImageBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  }
  assertSupportedHistory(options.messages)
  const split = splitSystemPrompt(options)
  const refs = uniqueRequestImageRefs(split.messages)
  const requestImages = new Map(await Promise.all(refs.map(async (ref) => {
    const version = await attachments.readImageRequest(ref, requestImageTarget(ref, requestImagePolicy), options.signal)
    return [ref.attachmentId, version] as const
  })))
  const failure = requestImageBudgetFailure(split.messages, requestImages, {
    representation: 'base64',
    ...maxRequestImageBytes === undefined ? {} : { maxBytes: maxRequestImageBytes },
    ...maxRequestImages === undefined ? {} : { maxImages: maxRequestImages },
    ...imageOffloadCountQuantum === undefined ? {} : { countQuantum: imageOffloadCountQuantum },
  }, 'pi-ai request images exceed the route image budget')
  if (failure !== undefined) throw LlmError.fromFailure(failure)
  const exactMessages = projectOffloadedImages(
    split.messages,
    ref => offloadedImageText(ref, resolveImageAccess(ref)),
  )
  const toolNames = new Map<ToolCallId, string>()
  const messages: PiMessage[] = []

  for (const message of exactMessages) {
    if (appendSharedHistory(message, options, messages, toolNames, supportsMidConvoSystemMessages, onReplayDegrade, prefixDigests)) continue
    if (message.role === 'tool') {
      messages.push(contentHasImage(message.content)
        ? toolResultOf(message, toolNames, userContent(message.content, requestImages, resolveImageAccess))
        : textToolResultOf(message, toolNames))
      continue
    }
    if (!contentHasImage(message.content)) {
      messages.push(textUserMessageOf(message))
      continue
    }
    const content = userContent(message.content, requestImages, resolveImageAccess)
    messages.push({ role: 'user', content, timestamp: 0 })
  }

  return piContext(split.systemPrompt, options, messages)
}

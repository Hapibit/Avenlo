/**
 * Multi-turn QQ LLM message assembly and verified owner desktop memory recall helpers.
 *
 * @module packages/avenlo/qq/src/qq-history.ts
 */

import type { QqMemoryAdapter } from './memory-lens.ts'
import { stripLeadingSpeakerPrefixes } from './memory-tombstone-guard.ts'
import { escapeXmlText } from './qq-shared-utils.ts'
import {
  sliceUtf16Safe,
  type DshHostContextLike,
  type DshLlmServiceLike,
  type DshLlmStreamChunk,
  type LoggerLike,
  type QqChatMessageItem,
  type QqTurnPrincipal,
} from './types.ts'
import {
  buildReasoningEffortConfigure,
  consumeLlmTextStream,
  isUnsupportedReasoningEffortError,
} from './vision-router.ts'

/** Normalized user turn message (`RequestUserInput`-compatible) passed to `ctx.llm`. */
export interface QqLlmUserMessage {
  readonly role: 'user'
  readonly content: readonly unknown[]
}

/** Normalized assistant turn message (`AssistantMessage`-compatible) passed to `ctx.llm`. */
export interface QqLlmAssistantMessage {
  readonly id: string
  readonly role: 'assistant'
  readonly content: readonly unknown[]
  readonly source: {
    readonly kind: 'model'
    readonly provider: string
    readonly model: string
  }
}

/** Normalized LLM turn message passed to `ctx.llm.prepareCall` / `ctx.llm.stream`. */
export type QqLlmMessage = QqLlmUserMessage | QqLlmAssistantMessage

/** Normalized desktop/core owner memory record used in QQ system prompt assembly. */
export interface DesktopOwnerMemoryHit {
  readonly id: string
  readonly content: string
  readonly category: string
}

const DEFAULT_MAX_HISTORY_MESSAGES = 10
const DEFAULT_MAX_HISTORY_CHARS = 3_600
const MAX_SINGLE_HISTORY_TEXT_CHARS = 800
const MAX_QUOTE_TEXT_CHARS = 240
const PREFIX_DEDUP_MIN_CHARS = 32
const PREFIX_DEDUP_SLICE_CHARS = 120
const INVISIBLE_CONTROL_RE = /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\uFEFF]/gu

function cleanHistoryText(raw: string, maxChars: number): string {
  return sliceUtf16Safe(raw.replace(INVISIBLE_CONTROL_RE, ''), maxChars).trim()
}

function formatHistoryEntryText(item: QqChatMessageItem, principal: QqTurnPrincipal): string {
  const body = escapeXmlText(cleanHistoryText(item.text, MAX_SINGLE_HISTORY_TEXT_CHARS))
  const quote = item.quoteText ? escapeXmlText(cleanHistoryText(item.quoteText, MAX_QUOTE_TEXT_CHARS)) : ''
  if (!body && !quote) return ''
  if (item.direction === 'out') return body
  const sender = principal.surface === 'qq_group'
    ? escapeXmlText(cleanHistoryText(item.senderName, 32).replace(/[\[\]\r\n<>]/gu, '').trim())
    : ''
  const withSender = sender ? `[${sender}]: ${body}` : body
  if (!quote) return withSender
  return withSender ? `${withSender} (引用: ${quote})` : `(引用: ${quote})`
}

function isTextContentPart(part: unknown): part is { readonly type: 'text'; readonly text: string } {
  return (
    typeof part === 'object'
    && part !== null
    && 'type' in part
    && part.type === 'text'
    && 'text' in part
    && typeof part.text === 'string'
  )
}

/** Keep a monotonic per-scope row-ID watermark so bounded SQLite `listMessages` slices evict history in whole chunks. */
export function stabilizeEpochChunkedHistory(
  anchors: Map<string, number>,
  scopeKey: string,
  rows: readonly QqChatMessageItem[],
  chunkSize = DEFAULT_MAX_HISTORY_MESSAGES,
  maxScopes = 256,
): readonly QqChatMessageItem[] {
  if (rows.length === 0) return rows
  const safeChunk = Math.max(1, Math.trunc(chunkSize))
  const maxRetained = safeChunk * 2
  const anchorId = anchors.get(scopeKey)
  let start = 0
  if (anchorId !== undefined) {
    const idx = rows.findIndex((item) => {
      const idNum = Number(item.id)
      return Number.isSafeInteger(idNum) && idNum >= anchorId
    })
    if (idx >= 0) start = idx
    else anchors.delete(scopeKey)
  }
  let slice = start > 0 ? rows.slice(start) : rows
  if (slice.length > maxRetained) {
    const pivot = slice[safeChunk]
    const pivotId = pivot ? Number(pivot.id) : NaN
    if (Number.isSafeInteger(pivotId) && pivotId > 0) {
      anchors.delete(scopeKey)
      anchors.set(scopeKey, pivotId)
      if (anchors.size > maxScopes) {
        const oldest = anchors.keys().next()
        if (!oldest.done) anchors.delete(oldest.value)
      }
    }
    slice = slice.slice(safeChunk)
  }
  return slice
}

/**
 * Build a provider-safe, strictly alternating `user`/`assistant` message array from prior
 * `qq_chat_messages` rows in `principal.scopeKey` plus the current inbound user prompt.
 * @param params - Scoped chat history snapshot (taken BEFORE recording the current turn), principal, and current turn payload.
 * @returns Strictly alternating `QqLlmMessage[]` always starting and ending with `role: 'user'`.
 */
export function buildMultiTurnLlmMessages(params: {
  readonly history: readonly QqChatMessageItem[]
  readonly principal: QqTurnPrincipal
  readonly currentUserPrompt: string
  readonly currentDynamicPrefix?: string | undefined
  readonly currentImageParts?: readonly unknown[] | undefined
  readonly maxHistoryMessages?: number | undefined
  readonly maxHistoryChars?: number | undefined
  readonly epochChunked?: boolean | undefined
  readonly assistantProvider?: string | undefined
  readonly assistantModel?: string | undefined
}): readonly QqLlmMessage[] {
  const maxMessages = params.maxHistoryMessages !== undefined && Number.isFinite(params.maxHistoryMessages)
    ? Math.max(0, Math.trunc(params.maxHistoryMessages))
    : DEFAULT_MAX_HISTORY_MESSAGES
  const maxChars = params.maxHistoryChars !== undefined && Number.isFinite(params.maxHistoryChars)
    ? Math.max(0, Math.trunc(params.maxHistoryChars))
    : DEFAULT_MAX_HISTORY_CHARS

  const scopedEntries: Array<{ readonly role: 'user' | 'assistant'; readonly text: string }> = []
  if (maxMessages > 0 && maxChars > 0) {
    for (const item of params.history) {
      if (item.scopeKey !== params.principal.scopeKey) continue
      const text = formatHistoryEntryText(item, params.principal)
      if (!text) continue
      scopedEntries.push({
        role: item.direction === 'out' ? 'assistant' : 'user',
        text,
      })
    }
  }

  const selectedReversed: Array<{ readonly role: 'user' | 'assistant'; readonly text: string }> = []
  if (params.epochChunked === true && scopedEntries.length > 0 && maxMessages > 0 && maxChars > 0) {
    const chunkSize = Math.max(1, maxMessages)
    // Retain chunkSize..2*chunkSize entries before evicting a whole chunk to keep multi-turn KV-cache prefixes stable.
    let startIdx = scopedEntries.length > chunkSize
      ? Math.max(0, Math.floor((scopedEntries.length - 1) / chunkSize) - 1) * chunkSize
      : 0
    let totalChars = 0
    for (let i = startIdx; i < scopedEntries.length; i += 1) {
      totalChars += scopedEntries[i]?.text.length ?? 0
    }
    while (totalChars > maxChars && startIdx + chunkSize < scopedEntries.length) {
      for (let i = startIdx; i < startIdx + chunkSize; i += 1) {
        totalChars -= scopedEntries[i]?.text.length ?? 0
      }
      startIdx += chunkSize
    }
    while (totalChars > maxChars && startIdx < scopedEntries.length - 1) {
      totalChars -= scopedEntries[startIdx]?.text.length ?? 0
      startIdx += 1
    }
    const windowEntries = scopedEntries.slice(startIdx)
    if (windowEntries.length === 1 && (windowEntries[0]?.text.length ?? 0) > maxChars) {
      const only = windowEntries[0]
      const clipped = only ? sliceUtf16Safe(only.text, maxChars).trim() : ''
      if (only && clipped) selectedReversed.push({ role: only.role, text: clipped })
    } else {
      for (let i = windowEntries.length - 1; i >= 0; i -= 1) {
        const entry = windowEntries[i]
        if (entry) selectedReversed.push(entry)
      }
    }
  } else {
    let usedChars = 0
    for (let i = scopedEntries.length - 1; i >= 0; i -= 1) {
      if (selectedReversed.length >= maxMessages) break
      const entry = scopedEntries[i]
      if (!entry) continue
      if (usedChars + entry.text.length > maxChars) {
        if (selectedReversed.length === 0 && maxChars > 0) {
          const clipped = sliceUtf16Safe(entry.text, maxChars).trim()
          if (clipped) {
            selectedReversed.push({ role: entry.role, text: clipped })
            usedChars += clipped.length
          }
        }
        break
      }
      selectedReversed.push(entry)
      usedChars += entry.text.length
    }
  }
  selectedReversed.reverse()

  const normalized: Array<{ role: 'user' | 'assistant'; text: string }> = []
  for (const entry of selectedReversed) {
    const prev = normalized[normalized.length - 1]
    if (prev && prev.role === entry.role) {
      prev.text = `${prev.text}\n${entry.text}`
    } else {
      normalized.push({ role: entry.role, text: entry.text })
    }
  }

  while (normalized.length > 0 && normalized[0]?.role === 'assistant') {
    normalized.shift()
  }

  const imageParts = params.currentImageParts ?? []
  const currentText = params.currentUserPrompt
  const dynamicPrefix = params.currentDynamicPrefix?.trim() ?? ''
  const trailing = normalized[normalized.length - 1]
  let finalUserText = currentText
  if (trailing && trailing.role === 'user') {
    normalized.pop()
    const wrappedTrailing = `<prior_untrusted_messages trust="data_only">\n${trailing.text}\n</prior_untrusted_messages>`
    finalUserText = currentText.trim().length > 0 ? `${wrappedTrailing}\n${currentText}` : wrappedTrailing
  }
  const mountedUserText = dynamicPrefix
    ? (finalUserText.trim().length > 0 ? `${dynamicPrefix}\n\n${finalUserText}` : dynamicPrefix)
    : finalUserText

  const assistantProvider = params.assistantProvider?.trim() || 'avenlo-qq'
  const assistantModel = params.assistantModel?.trim() || 'qq-history'
  const messages: QqLlmMessage[] = normalized.map((turn, idx): QqLlmMessage => {
    if (turn.role === 'assistant') {
      return {
        id: `qq_hist_${idx}`,
        role: 'assistant',
        content: [{ type: 'text' as const, text: turn.text }],
        source: { kind: 'model', provider: assistantProvider, model: assistantModel },
      }
    }
    return {
      role: 'user',
      content: [{ type: 'text' as const, text: turn.text }],
    }
  })
  messages.push({
    role: 'user',
    content: [{ type: 'text' as const, text: mountedUserText }, ...imageParts],
  })
  return messages
}

type QqLlmAssistantInput = Omit<QqLlmAssistantMessage, 'id' | 'source'> & {
  readonly id?: string | undefined
  readonly source?: {
    readonly kind?: string | undefined
    readonly provider?: string | undefined
    readonly model?: string | undefined
  } | undefined
}

function normalizeRequestMessagesForLlm(
  messages: ReadonlyArray<QqLlmUserMessage | QqLlmAssistantInput>,
  provider: string,
  model: string,
): readonly QqLlmMessage[] {
  const safeProvider = provider.trim() || 'avenlo-qq'
  const safeModel = model.trim() || 'qq-history'
  return messages.map((msg, idx): QqLlmMessage => {
    if (msg.role !== 'assistant') return msg
    const src = msg.source
    const validProvider = typeof src?.provider === 'string' && src.provider.length > 0 ? src.provider : ''
    const validModel = typeof src?.model === 'string' && src.model.length > 0 ? src.model : ''
    const hasValidSource = src?.kind === 'model' && validProvider.length > 0 && validModel.length > 0
    const hasValidId = typeof msg.id === 'string' && msg.id.length > 0
    if (hasValidSource && hasValidId) {
      return {
        id: msg.id,
        role: 'assistant',
        content: msg.content,
        source: { kind: 'model', provider: validProvider, model: validModel },
      }
    }
    return {
      id: hasValidId ? msg.id : `qq_hist_${idx}`,
      role: 'assistant',
      content: msg.content,
      source: hasValidSource
        ? { kind: 'model', provider: validProvider, model: validModel }
        : { kind: 'model', provider: safeProvider, model: safeModel },
    }
  })
}

/**
 * Flatten a multi-turn `QqLlmMessage[]` array into a single-turn content array for legacy
 * `llm.generate` test seams while preserving multimodal parts on the final user turn.
 * @param messages - Normalized alternating messages from `buildMultiTurnLlmMessages`.
 * @returns Content parts array suitable for `DshLlmServiceLike.generate`.
 */
export function flattenMessagesForLegacyGenerate(messages: readonly QqLlmMessage[]): readonly unknown[] {
  const last = messages[messages.length - 1]
  if (!last) return []
  if (messages.length === 1) return last.content

  const historyLines: string[] = []
  for (let i = 0; i < messages.length - 1; i += 1) {
    const msg = messages[i]
    if (!msg) continue
    const label = msg.role === 'assistant' ? 'Assistant' : 'User'
    const text = msg.content.filter(isTextContentPart).map(part => part.text).join('\n').trim()
    if (text) historyLines.push(`${label}: ${text}`)
  }
  if (historyLines.length === 0) return last.content

  const prefix = `<conversation_history>\n${historyLines.join('\n')}\n</conversation_history>\n`
  const [firstPart, ...restParts] = last.content
  if (isTextContentPart(firstPart)) {
    return [{ ...firstPart, text: `${prefix}${firstPart.text}` }, ...restParts]
  }
  return [{ type: 'text' as const, text: prefix.trimEnd() }, ...last.content]
}

function normalizeMemoryForDedup(text: string): string {
  return stripLeadingSpeakerPrefixes(text.normalize('NFKC'))
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase()
}

function isDuplicateNormalizedMemory(
  normalized: string,
  seenExact: ReadonlySet<string>,
  seenPrefixes: ReadonlySet<string>,
  seenLongNormalized: readonly string[],
): boolean {
  if (!normalized || seenExact.has(normalized)) return true
  if (normalized.length < PREFIX_DEDUP_MIN_CHARS) return false
  const prefix = sliceUtf16Safe(normalized, PREFIX_DEDUP_SLICE_CHARS)
  if (seenPrefixes.has(prefix)) return true
  for (const existing of seenLongNormalized) {
    if (existing.startsWith(normalized) || normalized.startsWith(existing)) return true
  }
  return false
}

/**
 * Read owner global memories from the live desktop `avenloMemoryDigest` service when available.
 * Defaults to passing `{ excludeQqBridged: true }` unless overridden via `options`.
 * @param digest - Optional `avenloMemoryDigest` host service.
 * @param query - Current turn prompt text.
 * @param limit - Maximum memories requested.
 * @param log - Optional scoped logger.
 * @param options - Optional recall flags (defaults to `{ excludeQqBridged: true }`).
 * @returns Mapped owner memories or empty array when unavailable.
 */
export function readDesktopOwnerMemories(
  digest: DshHostContextLike['avenloMemoryDigest'],
  query: string,
  limit: number,
  log?: LoggerLike,
  options?: { readonly excludeQqBridged?: boolean | undefined },
): readonly DesktopOwnerMemoryHit[] {
  if (typeof digest?.recallOwnerGlobal !== 'function') return []
  try {
    const excludeQqBridged = options?.excludeQqBridged ?? true
    const hits = digest.recallOwnerGlobal(query, limit, { excludeQqBridged })
    const mapped: DesktopOwnerMemoryHit[] = []
    for (const item of hits) {
      const content = item.text.trim()
      if (item.id && content) {
        mapped.push({
          id: item.id,
          content,
          category: item.category || 'user_fact',
        })
      }
    }
    return mapped
  } catch (err) {
    log?.warn?.(`[avenlo-qq] desktop owner memory recall skipped: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/**
 * Resolve verified owner desktop/core memories for a QQ turn, preferring live `avenlo-memory`
 * recall and falling back to direct SQLite recall (excluding `qq-owner:*` and already-recalled
 * `bridgedCoreId`s before `LIMIT`) when unavailable or empty.
 * Strictly returns `[]` for all `social_dm:*` / `social_group:*` or mismatched owner principals.
 * @param params - Turn principal, scoped memories for ID + prefix dedup, query text, recall hooks, and clock.
 * @returns Deduplicated owner memories for prompt injection.
 */
export function resolveOwnerCoreMemoriesForTurn(params: {
  readonly principal: QqTurnPrincipal
  readonly memory: QqMemoryAdapter
  readonly scopedMemories: ReadonlyArray<{ readonly content: string; readonly bridgedCoreId?: string | undefined }>
  readonly query: string
  readonly limit: number
  readonly nowMs: number
  readonly recallDesktopOwnerMemories?: ((query: string, limit: number) => readonly DesktopOwnerMemoryHit[]) | undefined
  readonly log?: LoggerLike | undefined
}): Array<{ readonly content: string }> {
  const { principal, memory } = params
  if (
    principal.lens !== 'owner_main'
    || principal.batchTrust !== 'owner_trusted'
    || memory.getVerifiedOwnerQqId() !== principal.primarySenderId
  ) {
    return []
  }

  const bridgedCoreIds = new Set<string>()
  const seenExact = new Set<string>()
  const seenPrefixes = new Set<string>()
  const seenLongNormalized: string[] = []
  for (const item of params.scopedMemories) {
    const bridgedId = item.bridgedCoreId?.trim()
    if (bridgedId) bridgedCoreIds.add(bridgedId)
    const norm = normalizeMemoryForDedup(item.content)
    if (!norm) continue
    seenExact.add(norm)
    if (norm.length >= PREFIX_DEDUP_MIN_CHARS) {
      seenPrefixes.add(sliceUtf16Safe(norm, PREFIX_DEDUP_SLICE_CHARS))
      seenLongNormalized.push(norm)
    }
  }

  let desktopHits: readonly DesktopOwnerMemoryHit[] = []
  if (typeof params.recallDesktopOwnerMemories === 'function') {
    try {
      desktopHits = params.recallDesktopOwnerMemories(params.query, params.limit)
    } catch (err) {
      params.log?.warn?.(
        `[avenlo-qq] desktop owner memory recall failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const filterAndDedup = (raw: readonly DesktopOwnerMemoryHit[]): Array<{ readonly content: string }> => {
    const seenIds = new Set<string>(bridgedCoreIds)
    const localExact = new Set<string>(seenExact)
    const localPrefixes = new Set<string>(seenPrefixes)
    const localLong = [...seenLongNormalized]
    const deduped: Array<{ readonly content: string }> = []
    for (const item of raw) {
      if (item.id && seenIds.has(item.id)) continue
      const norm = normalizeMemoryForDedup(item.content)
      if (isDuplicateNormalizedMemory(norm, localExact, localPrefixes, localLong)) continue
      if (item.id) seenIds.add(item.id)
      localExact.add(norm)
      if (norm.length >= PREFIX_DEDUP_MIN_CHARS) {
        localPrefixes.add(sliceUtf16Safe(norm, PREFIX_DEDUP_SLICE_CHARS))
        localLong.push(norm)
      }
      deduped.push(item)
      if (deduped.length >= params.limit) break
    }
    return deduped
  }

  if (desktopHits.length > 0) {
    const dedupedDesktop = filterAndDedup(desktopHits)
    if (dedupedDesktop.length > 0) return dedupedDesktop
  }

  const sqliteHits = memory.recallOwnerCoreMemories(principal, params.query, params.limit, params.nowMs, {
    excludeQqBridged: true,
    excludeCoreIds: bridgedCoreIds,
  })
  return filterAndDedup(sqliteHits)
}

/**
 * Execute one multi-turn QQ reply call against `prepareCall`, `stream`, or legacy `generate`.
 * When `reasoningEffort` is requested (e.g. `'off'` on lightweight auxiliary calls), negotiates
 * safely via `prepareCall` `configure` or retries once without `reasoningEffort` on unsupported models.
 * @param llm - Host LLM service.
 * @param req - Provider, model, system prompt, alternating messages, token cap, optional effort, and abort signal.
 * @returns Trimmed assistant reply text.
 */
export async function generateTurnReply(
  llm: DshLlmServiceLike,
  req: {
    readonly provider: string
    readonly model: string
    readonly system: string
    readonly messages: readonly QqLlmMessage[]
    readonly maxTokens: number
    readonly hasImages?: boolean | undefined
    readonly reasoningEffort?: string | undefined
    readonly signal: AbortSignal
    readonly onUsage?: ((usage: NonNullable<DshLlmStreamChunk['usage']>) => void) | undefined
  },
): Promise<string> {
  const hasImages = Boolean(req.hasImages)
  const requestedEffort = req.reasoningEffort
  const normalizedMessages = normalizeRequestMessagesForLlm(req.messages, req.provider, req.model)
  if (typeof llm.prepareCall === 'function') {
    const configure = requestedEffort !== undefined
      ? buildReasoningEffortConfigure(requestedEffort, { fallbackOff: true })
      : undefined
    const prepared = configure !== undefined
      ? await llm.prepareCall({ provider: req.provider, model: req.model, maxTokens: req.maxTokens }, req.signal, configure)
      : await llm.prepareCall({ provider: req.provider, model: req.model, maxTokens: req.maxTokens }, req.signal)
    const input = { ...prepared.config, system: req.system, messages: normalizedMessages, signal: req.signal }
    const iterable = !hasImages && prepared.streamEphemeral
      ? prepared.streamEphemeral(input)
      : prepared.stream(input)
    const consumed = await consumeLlmTextStream(iterable, { signal: req.signal, trim: true })
    if (consumed.usage !== undefined) req.onUsage?.(consumed.usage)
    return consumed.text
  }
  if (typeof llm.stream === 'function') {
    const runStream = async (effort?: string): Promise<string> => {
      if (typeof llm.stream !== 'function') throw new Error('ctx.llm missing stream')
      const streamed = await consumeLlmTextStream(
        llm.stream({
          provider: req.provider,
          model: req.model,
          system: req.system,
          messages: normalizedMessages,
          maxTokens: req.maxTokens,
          signal: req.signal,
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        }),
        { signal: req.signal, trim: true },
      )
      if (streamed.usage !== undefined) req.onUsage?.(streamed.usage)
      return streamed.text
    }
    if (requestedEffort === undefined) return runStream()
    try {
      return await runStream(requestedEffort)
    } catch (err) {
      if (req.signal.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (!isUnsupportedReasoningEffortError(msg)) throw err
      return runStream(undefined)
    }
  }
  if (typeof llm.generate === 'function') {
    const runGenerate = async (effort?: string): Promise<string> => {
      if (typeof llm.generate !== 'function') throw new Error('ctx.llm missing generate')
      const res = await llm.generate({
        provider: req.provider,
        model: req.model,
        content: flattenMessagesForLegacyGenerate(req.messages),
        maxTokens: req.maxTokens,
        systemPrompt: req.system,
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      })
      return res.text.trim()
    }
    if (requestedEffort === undefined) return runGenerate()
    try {
      return await runGenerate(requestedEffort)
    } catch (err) {
      if (req.signal.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      if (!isUnsupportedReasoningEffortError(msg)) throw err
      return runGenerate(undefined)
    }
  }
  throw new Error('ctx.llm missing prepareCall/stream/generate')
}

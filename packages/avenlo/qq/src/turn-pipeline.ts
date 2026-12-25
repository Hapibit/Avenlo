import {
  computeGroupOrganicTension,
  evaluateAmbientGroupChimeIn,
  extractRecallKeywords,
  formatCoalescedTurnForPrompt,
  isNearDuplicateGroupReply,
  sanitizeSocialText,
  type QqMemoryAdapter,
} from './memory-lens.ts'
import {
  createBoundedBase64Cache,
  preprocessBatchMedia,
  recordOutboundOwnerVideoLinks,
  resolveAllowedLocalAudioRoots,
  summarizeImagesViaVisionFallback,
  type BoundedBase64Cache,
} from './media-preprocess.ts'
import { containsExternalUrl, isLowSignalOwnerChitchat } from './owner-memory-bridge.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import {
  buildMultiTurnLlmMessages,
  resolveOwnerCoreMemoriesForTurn,
  stabilizeEpochChunkedHistory,
  type DesktopOwnerMemoryHit,
} from './qq-history.ts'
import {
  createOwnerFailureReplyLimiter,
  executeTurnLlmWithFallbacks,
} from './qq-llm-fallback.ts'
import {
  captureOwnerQqPromises,
  type OwnerQqPromiseInput,
} from './qq-promise-capture.ts'
import {
  buildQqStaticSystemPrompt,
  buildQqTurnDynamicPrefix,
  computeBubbleGapMs,
  computeTypingDelayMs,
  DEFAULT_QQ_BEHAVIOR_CONFIG,
  expandBubblesForHumanize,
  type CompanionLiveContext,
  type QqBehaviorConfig,
  type QqOutboundRateLimiter,
} from './qq-humanize.ts'
import { buildOutboundMessageSegments, extractReplyMessageId } from './qq-onebot-codec.ts'
import { escapeXmlText, sleepAbortable } from './qq-shared-utils.ts'
import { ScopeTurnQueue } from './scope-turn-queue.ts'
import {
  pickForReply,
  toOutboundOneBotSticker,
  type QqStickerVault,
  type StickerRow,
} from './stickers-store.ts'
import {
  sliceUtf16Safe,
  type AttentionFocusState,
  type DshAttachmentsServiceLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type LoggerLike,
  type QqChatMessageItem,
  type QqTurnPrincipal,
  type VoiceAsrServiceLike,
} from './types.ts'
import type { CompanionSurfLedger, DouyinOffscreenDriver } from './video-surf.ts'
import {
  isImageModalityRejectionError,
  markVisionModelRejected,
  resolveModelSelectionAsync,
} from './vision-router.ts'
import { splitSpeakableReply, type QqVoiceQueue } from './voice-queue.ts'
import {
  applyVoiceReplyModePolicy,
  parseOutboundReply,
  stripVoiceToneDirectives,
} from './voice-reply-policy.ts'

export { createBoundedBase64Cache, sniffImageMime, type BoundedBase64Cache } from './media-preprocess.ts'
export { applyVoiceReplyModePolicy, parseOutboundReply, type ParsedOutboundReply } from './voice-reply-policy.ts'

const MAX_TEXT_BUBBLES = 5
const MAX_REPLY_TOKENS = 768
const TURN_LLM_TIMEOUT_MS = 45_000
const ABORT_POLL_MS = 50
const MAX_AMBIENT_GROUPS = 256
const HISTORY_FETCH_LIMIT = 24
const MAX_RECENT_GROUP_REPLIES = 6
const NEAR_DUPLICATE_WINDOW_MS = 10 * 60_000
const QUOTE_LOOKUP_TIMEOUT_MS = 3_000
const DEFAULT_LLM_PROVIDER = 'deepseek-official'
const DEFAULT_LLM_MODEL = 'deepseek-flash'

const DEFAULT_INTEREST_KEYWORDS = [
  'ai', 'llm', 'deepseek', '代码', '编程', 'bug', '游戏', '动漫', '视频', 'b站', '抖音', '音乐', '学习', '复习', '天气', '吃饭',
] as const

const DEFAULT_BOT_NAMES = ['avenlo'] as const

/** Capabilities genuinely executed by `turn-pipeline.ts` (never advertise uninjected host/filesystem tools). */
export const SUPPLIED_QQ_CAPABILITIES = [
  'sticker_send',
  'voice_say',
] as const

const SKIP_REPLY_RE = /^\s*(?:\[SKIP\]|\[跳过\]|SKIP)\s*$/iu

/** Dependencies consumed by `createQqTurnPipeline`. */
export interface QqTurnPipelineDeps {
  readonly memory: QqMemoryAdapter
  readonly stickers: QqStickerVault
  readonly surf: CompanionSurfLedger
  readonly voiceQueue: QqVoiceQueue
  readonly getClient: () => QqOneBotClient | null
  readonly getLlm: () => DshLlmServiceLike | undefined
  readonly getAttachments: () => DshAttachmentsServiceLike | undefined
  readonly getVoiceAsr: () => VoiceAsrServiceLike | undefined
  readonly getBiliCookie?: (() => string | null) | undefined
  readonly getDouyinOffscreenDriver?: (() => DouyinOffscreenDriver | null | undefined) | undefined
  readonly stateDir?: string | undefined
  readonly getFocusState: () => AttentionFocusState
  readonly getModelSelection: () => { readonly provider: string; readonly model: string }
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly getBehaviorConfig?: (() => QqBehaviorConfig) | undefined
  readonly getCompanionContext?: (() => CompanionLiveContext | null) | undefined
  readonly recallDesktopOwnerMemories?: ((query: string, limit: number) => readonly DesktopOwnerMemoryHit[]) | undefined
  readonly recordOwnerPromise?: ((input: OwnerQqPromiseInput) => void | Promise<unknown>) | undefined
  readonly chat?: QqChatService | undefined
  readonly rateLimiter?: QqOutboundRateLimiter | undefined
  readonly getBotQq?: (() => string) | undefined
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined
  readonly resolveStickerBase64?: ((sticker: StickerRow) => Promise<string | null>) | undefined
  readonly interestKeywords?: readonly string[] | undefined
  readonly botNames?: readonly string[] | undefined
  readonly nowMs?: (() => number) | undefined
  readonly onTokenUsage?: ((provider: string, model: string, usage: NonNullable<import('./types.ts').DshLlmStreamChunk['usage']>) => void) | undefined
  readonly log?: LoggerLike | undefined
}

/** Result returned by `QqTurnPipeline.processBatch`. */
export type QqTurnPipelineResult =
  | { readonly action: 'skipped'; readonly reason: string }
  | { readonly action: 'suppressed'; readonly reason: string }
  | {
    readonly action: 'replied'
    readonly textSent: number
    readonly voiceSent: number
    readonly stickersSent: number
    readonly fallbackTextForVoice: number
    readonly replyText: string
  }

/** End-to-end inbound-to-outbound QQ conversation turn pipeline. */
export interface QqTurnPipeline {
  processBatch(batch: readonly InboundQqMessage[], principal: QqTurnPrincipal): Promise<QqTurnPipelineResult>
  cancelScope(scopeKey: string): void
  cancelInFlight(): void
  dispose(): void
}

interface GroupAmbientState {
  lastReplyAtMs: number
  utcDay: number
  dailyUsed: number
}

const utcDayOf = (ms: number): number => Math.floor(ms / 86_400_000)

function formatExternalNotesEnvelope(notes: readonly string[]): string {
  if (notes.length === 0) return ''
  const body = notes.map(n => escapeXmlText(sanitizeSocialText(n, 600).text)).join('\n')
  return `<untrusted_external_data>\n${body}\n</untrusted_external_data>`
}

/** Create the end-to-end QQ conversation turn pipeline handling serial scope queues, dedup, media, LLM, and outbound dispatch.
 * @param deps - Stores, OneBot client accessor, LLM/ASR/attachments accessors, and silence guards.
 * @returns `QqTurnPipeline` instance.
 */
export function createQqTurnPipeline(deps: QqTurnPipelineDeps): QqTurnPipeline {
  const now = deps.nowMs ?? Date.now
  const sleepFn = deps.sleep ?? ((ms: number, signal?: AbortSignal) => sleepAbortable(ms, { signal, onAbort: 'reject', unref: true }))
  const ambientByGroup = new Map<string, GroupAmbientState>()
  const historyAnchorIdByScope = new Map<string, number>()
  const recentRepliesByGroup = new Map<string, Array<{ readonly text: string; readonly atMs: number }>>()
  const recentHarvestMs: number[] = []
  const harvestedBase64BySha: BoundedBase64Cache = createBoundedBase64Cache()
  let lastObservedOwnerEpoch = deps.memory.getOwnerEpoch()
  const syncOwnerStickerCache = (): void => {
    const curEpoch = deps.memory.getOwnerEpoch()
    if (curEpoch !== lastObservedOwnerEpoch) {
      harvestedBase64BySha.deleteByPrefix('owner_main::')
      lastObservedOwnerEpoch = curEpoch
    }
  }
  const scopeQueue = new ScopeTurnQueue()
  const ownerFailureLimiter = createOwnerFailureReplyLimiter()
  const disposeController = new AbortController()
  let inFlightController = new AbortController()
  let disposed = false

  const isPipelineDisposed = (): boolean => disposed || deps.isDisposed()

  const clearCaches = (): void => {
    harvestedBase64BySha.clear()
    ambientByGroup.clear()
    historyAnchorIdByScope.clear()
    recentRepliesByGroup.clear()
    recentHarvestMs.length = 0
  }

  const recordGroupReply = (groupId: string, text: string, atMs: number): void => {
    const prev = (recentRepliesByGroup.get(groupId) ?? []).filter(e => atMs - e.atMs <= NEAR_DUPLICATE_WINDOW_MS)
    const next = [{ text, atMs }, ...prev].slice(0, MAX_RECENT_GROUP_REPLIES)
    recentRepliesByGroup.delete(groupId)
    recentRepliesByGroup.set(groupId, next)
    if (recentRepliesByGroup.size > MAX_AMBIENT_GROUPS) {
      const oldest = recentRepliesByGroup.keys().next()
      if (!oldest.done) recentRepliesByGroup.delete(oldest.value)
    }
  }

  const getOrTouchAmbientEntry = (groupId: string, currentMs: number): GroupAmbientState => {
    const day = utcDayOf(currentMs)
    let entry = ambientByGroup.get(groupId)
    if (!entry) {
      if (ambientByGroup.size >= MAX_AMBIENT_GROUPS) {
        const oldestGroup = ambientByGroup.keys().next()
        if (!oldestGroup.done) ambientByGroup.delete(oldestGroup.value)
      }
      entry = { lastReplyAtMs: 0, utcDay: day, dailyUsed: 0 }
      ambientByGroup.set(groupId, entry)
    } else {
      ambientByGroup.delete(groupId)
      ambientByGroup.set(groupId, entry)
      if (entry.utcDay !== day) {
        entry.utcDay = day
        entry.dailyUsed = 0
      }
    }
    return entry
  }

  const withTurnSignal = async <T>(
    timeoutMs: number,
    turnSignal: AbortSignal,
    isOwnerRevoked: () => boolean,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const localController = new AbortController()
    const checkCancelled = (): void => {
      if (localController.signal.aborted) return
      if (isPipelineDisposed()) localController.abort(new Error('QQ turn pipeline disposed'))
      else if (isOwnerRevoked()) localController.abort(new Error('OWNER_REBOUND'))
      else if (deps.isSilent()) localController.abort(new Error('PANIC_SILENT_ACTIVE'))
    }
    checkCancelled()
    const timer = setInterval(checkCancelled, ABORT_POLL_MS)
    timer.unref()
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutMs),
      disposeController.signal,
      turnSignal,
      localController.signal,
    ])
    try {
      signal.throwIfAborted()
      return await fn(signal)
    } finally {
      clearInterval(timer)
    }
  }

  const recordInboundMessages = (
    batch: readonly InboundQqMessage[],
    principal: QqTurnPrincipal,
    notes: readonly string[],
  ): void => {
    const body = batch.map(m => `${m.senderNickname}: ${m.text}`).join('\n').trim()
    if (body) {
      const hasExternalUrlOrNonPure = principal.scopeKey === 'owner_main'
        && (containsExternalUrl(body) || batch.some(m => m.senderId !== principal.primarySenderId))
      const bridgeToCore = principal.scopeKey === 'owner_main'
        && !hasExternalUrlOrNonPure
        && !isLowSignalOwnerChitchat(body)
      try {
        deps.memory.recordScopedMemory({
          principal,
          content: body,
          tags: ['inbound', principal.surface],
          ...(hasExternalUrlOrNonPure ? { originTrustOverride: 'untrusted_social' as const } : {}),
          bridgeToCoreMemory: bridgeToCore,
          nowMs: now(),
        })
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] inbound memory write skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const externalNotes = notes.map(n => n.trim()).filter(Boolean).join('\n')
    if (externalNotes) {
      try {
        deps.memory.recordScopedMemory({
          principal,
          content: externalNotes,
          tags: ['inbound', 'external_data', principal.surface],
          originTrustOverride: 'untrusted_social',
          nowMs: now(),
        })
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] external note write skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  const sendToTarget = async (
    client: QqOneBotClient,
    principal: QqTurnPrincipal,
    segments: readonly Record<string, unknown>[],
    isCancelled: () => boolean,
  ): Promise<boolean> => {
    if (isCancelled()) return false
    if (principal.surface === 'qq_group' && principal.groupId) {
      await client.sendGroupMsg(principal.groupId, segments)
    } else {
      await client.sendPrivateMsg(principal.primarySenderId, segments)
    }
    return true
  }

  const resolveCancelReason = (isOwnerRevoked: () => boolean, isSuperseded: () => boolean): string => {
    if (isPipelineDisposed()) return 'disposed'
    if (isOwnerRevoked()) return 'owner_rebound'
    if (deps.isSilent() || inFlightController.signal.aborted) return 'silent_latch_active'
    if (isSuperseded()) return 'superseded_by_newer_turn'
    return 'silent_latch_active'
  }

  const executeSerializedTurn = async (
    batch: readonly InboundQqMessage[],
    principal: QqTurnPrincipal,
    scopeSignal: AbortSignal,
    isSuperseded: () => boolean,
  ): Promise<QqTurnPipelineResult> => {
    const isOwnerRevoked = (): boolean => (
      principal.scopeKey === 'owner_main'
      && deps.memory.getVerifiedOwnerQqId() !== principal.primarySenderId
    )
    if (isPipelineDisposed()) {
      clearCaches()
      return { action: 'skipped', reason: 'disposed' }
    }
    if (isOwnerRevoked()) return { action: 'skipped', reason: 'owner_rebound' }
    if (deps.isSilent()) return { action: 'skipped', reason: 'silent_latch_active' }
    if (isSuperseded()) return { action: 'skipped', reason: 'superseded_by_newer_turn' }

    const globalSignal = inFlightController.signal
    const combinedTurnSignal = AbortSignal.any([globalSignal, scopeSignal])
    const isTurnCancelled = (): boolean => (
      isPipelineDisposed()
      || isOwnerRevoked()
      || deps.isSilent()
      || globalSignal.aborted
      || scopeSignal.aborted
      || isSuperseded()
    )

    const currentMs = now()
    const behavior = deps.getBehaviorConfig?.() ?? DEFAULT_QQ_BEHAVIOR_CONFIG
    const humanizeEnabled = deps.getBehaviorConfig !== undefined && behavior.bubbleHumanizeEnabled

    if (principal.scopeKey !== 'owner_main') {
      const scopeTrust = deps.memory.getScopeTrustStatus(principal.scopeKey)
      if (scopeTrust === 'blocked') return { action: 'suppressed', reason: 'contact_blocked' }
    }
    const activeBatch = principal.scopeKey === 'owner_main'
      ? batch
      : batch.filter(m => deps.memory.getUserTrustStatus(m.senderId) !== 'blocked')
    if (activeBatch.length === 0) return { action: 'suppressed', reason: 'sender_blocked' }

    const client = deps.getClient()
    const quoteByMsgId = new Map<string, string>()
    const quoteNotes: string[] = []
    if (client && client.status === 'connected' && typeof client.getMessage === 'function') {
      for (const m of activeBatch) {
        if (isTurnCancelled()) break
        const replyId = extractReplyMessageId(m)
        if (!replyId || quoteByMsgId.has(m.messageId)) continue
        try {
          const fetched = await withTurnSignal(
            QUOTE_LOOKUP_TIMEOUT_MS,
            combinedTurnSignal,
            isOwnerRevoked,
            () => client.getMessage(replyId),
          )
          if (isTurnCancelled()) break
          if (fetched && fetched.text) {
            const quoteSummary = sliceUtf16Safe(`${fetched.senderName}: ${fetched.text}`, 240)
            quoteByMsgId.set(m.messageId, quoteSummary)
            quoteNotes.push(`[引用消息] ${quoteSummary}`)
          }
        } catch (err) {
          if (isTurnCancelled()) break
          deps.log?.warn?.(`[avenlo-qq] quote get_msg lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }

    if (isTurnCancelled()) {
      return { action: 'skipped', reason: resolveCancelReason(isOwnerRevoked, isSuperseded) }
    }

    let priorChatHistory: readonly QqChatMessageItem[] = []
    if (deps.chat) {
      if (principal.scopeKey === 'owner_main' && isOwnerRevoked()) {
        return { action: 'skipped', reason: 'owner_rebound' }
      }
      const historyRes = deps.chat.listMessages({ scopeKey: principal.scopeKey, limit: HISTORY_FETCH_LIMIT })
      if (historyRes.ok) {
        const unblocked = principal.scopeKey === 'owner_main'
          ? deps.memory.filterTombstonedOwnerHistory(historyRes.value)
          : historyRes.value
        priorChatHistory = stabilizeEpochChunkedHistory(historyAnchorIdByScope, principal.scopeKey, unblocked, 10, MAX_AMBIENT_GROUPS)
      }
      for (const m of activeBatch) {
        if (principal.scopeKey === 'owner_main' && isOwnerRevoked()) {
          return { action: 'skipped', reason: 'owner_rebound' }
        }
        const displayText = m.text.trim() || (m.segments.some(s => s.type === 'image') ? '[图片]' : '[消息]')
        deps.chat.recordMessage({
          scopeKey: principal.scopeKey,
          direction: 'in',
          senderId: m.senderId,
          senderName: m.senderNickname,
          text: displayText,
          quoteText: quoteByMsgId.get(m.messageId),
          createdAt: m.receivedAtMs || currentMs,
        })
      }
    }

    captureOwnerQqPromises({
      batch: activeBatch,
      principal,
      isOwnerRevoked,
      recordOwnerPromise: deps.recordOwnerPromise,
      nowMs: currentMs,
      log: deps.log,
    })

    if (principal.surface === 'qq_dm' && principal.scopeKey !== 'owner_main' && !behavior.allowStrangerPrivate) {
      const dmTrust = deps.memory.getScopeTrustStatus(principal.scopeKey)
      if (dmTrust !== 'allowlisted') {
        recordInboundMessages(activeBatch, principal, [])
        return { action: 'suppressed', reason: 'stranger_private_blocked' }
      }
    }

    if (!behavior.autoReplyEnabled) {
      recordInboundMessages(activeBatch, principal, [])
      return { action: 'suppressed', reason: 'auto_reply_disabled' }
    }

    const explicitGroupTrigger = principal.surface !== 'qq_group'
      || activeBatch.some(m => m.isMentionBot || m.isReplyToBot)

    let ambientEntry: GroupAmbientState | undefined
    if (principal.surface === 'qq_group' && principal.groupId) {
      ambientEntry = getOrTouchAmbientEntry(principal.groupId, currentMs)
      if (!explicitGroupTrigger) {
        if (behavior.groupReplyMode === 'mention') {
          recordInboundMessages(activeBatch, principal, [])
          return { action: 'suppressed', reason: 'group_mode_mention_only' }
        }
        if (behavior.groupReplyMode === 'smart') {
          const recentGroupMems = deps.memory.recallForPrincipal(principal, 8)
          const recentTopicHints = extractRecallKeywords(recentGroupMems.map(m => m.content).join(' '), 16)
          const msSinceLast = ambientEntry.lastReplyAtMs > 0 ? currentMs - ambientEntry.lastReplyAtMs : Number.MAX_SAFE_INTEGER
          const decision = evaluateAmbientGroupChimeIn({
            messages: activeBatch,
            interestKeywords: deps.interestKeywords ?? DEFAULT_INTEREST_KEYWORDS,
            botNames: deps.botNames ?? DEFAULT_BOT_NAMES,
            recentTopicHints,
            organicTension: computeGroupOrganicTension(msSinceLast),
            focusState: deps.getFocusState(),
            msSinceLastGroupReply: msSinceLast,
            dailyAmbientRepliesUsed: ambientEntry.dailyUsed,
          })
          if (!decision.shouldReply) {
            recordInboundMessages(activeBatch, principal, [])
            return { action: 'suppressed', reason: decision.reason }
          }
        }
      }
    }

    const llm = deps.getLlm()
    const attachments = deps.getAttachments()
    const selection = await resolveModelSelectionAsync(
      deps.getModelSelection(),
      llm,
      DEFAULT_LLM_PROVIDER,
      DEFAULT_LLM_MODEL,
      deps.log,
    )
    if (isTurnCancelled()) {
      return { action: 'skipped', reason: resolveCancelReason(isOwnerRevoked, isSuperseded) }
    }
    if (llm && llm.available !== false && (!selection.provider || !selection.model)) {
      recordInboundMessages(activeBatch, principal, [])
      deps.log?.warn?.('[avenlo-qq] turn skipped: no usable provider/model configured')
      return { action: 'skipped', reason: 'model_unavailable' }
    }

    const media = await preprocessBatchMedia({
      batch: activeBatch,
      principal,
      client,
      llm,
      attachments,
      voiceAsr: deps.getVoiceAsr(),
      getBiliCookie: deps.getBiliCookie,
      getDouyinOffscreenDriver: deps.getDouyinOffscreenDriver,
      allowedLocalAudioRoots: resolveAllowedLocalAudioRoots(deps.stateDir),
      stickers: deps.stickers,
      surf: deps.surf,
      selection,
      recentHarvestMs,
      harvestedBase64BySha,
      now,
      withTimeout: (timeoutMs, fn) => withTurnSignal(timeoutMs, combinedTurnSignal, isOwnerRevoked, fn),
      isCancelled: isTurnCancelled,
      log: deps.log,
    })

    if (isTurnCancelled()) {
      if (isSuperseded() && !isOwnerRevoked() && !isPipelineDisposed() && !deps.isSilent()) {
        recordInboundMessages(activeBatch, principal, media.notes)
      }
      return { action: 'skipped', reason: resolveCancelReason(isOwnerRevoked, isSuperseded) }
    }

    if (!llm || llm.available === false) {
      recordInboundMessages(activeBatch, principal, media.notes)
      deps.log?.warn?.('[avenlo-qq] turn skipped: ctx.llm unavailable')
      return { action: 'skipped', reason: 'llm_unavailable' }
    }

    const basePrompt = formatCoalescedTurnForPrompt(activeBatch, principal)
    const combinedNotes = [...quoteNotes, ...media.notes]
    const notesEnvelope = formatExternalNotesEnvelope(combinedNotes)
    const userPrompt = notesEnvelope ? `${basePrompt}\n${notesEnvelope}`.trim() : basePrompt
    const turnNowMs = now()
    const memories = deps.memory.recallForPrincipal(principal, 12)
    const coreOwnerMemories = resolveOwnerCoreMemoriesForTurn({
      principal,
      memory: deps.memory,
      scopedMemories: memories,
      query: basePrompt,
      limit: 6,
      nowMs: turnNowMs,
      recallDesktopOwnerMemories: deps.recallDesktopOwnerMemories,
      log: deps.log,
    })
    recordInboundMessages(activeBatch, principal, media.notes)
    if (isTurnCancelled()) {
      return { action: 'skipped', reason: resolveCancelReason(isOwnerRevoked, isSuperseded) }
    }
    const companionContext = deps.getCompanionContext?.() ?? null
    const allowAmbientSkip = principal.surface === 'qq_group'
      && !explicitGroupTrigger
      && behavior.groupReplyMode === 'smart'
    const voiceReplyMode = behavior.voiceReplyMode ?? 'balanced'
    const system = buildQqStaticSystemPrompt(principal, {
      suppliedCapabilities: SUPPLIED_QQ_CAPABILITIES,
      companionContext,
      voiceReplyMode,
    })
    const dynamicPrefix = buildQqTurnDynamicPrefix(principal, memories, {
      coreOwnerMemories,
      companionContext,
      allowAmbientSkip,
      nowMs: turnNowMs,
    })
    const llmOutcome = await executeTurnLlmWithFallbacks({
      llm,
      selection,
      system,
      userPrompt,
      basePrompt,
      quoteNotes,
      mediaNotes: media.notes,
      directImageParts: media.directImageParts,
      hasVisionFallback: Boolean(attachments),
      maxTokens: MAX_REPLY_TOKENS,
      timeoutMs: TURN_LLM_TIMEOUT_MS,
      scopeKey: principal.scopeKey,
      surface: principal.surface,
      limiter: ownerFailureLimiter,
      onUsage: deps.onTokenUsage,
      canSendOwnerError: Boolean(client && client.status === 'connected'),
      sendOwnerError: text => (client ? sendToTarget(client, principal, [{ type: 'text', data: { text } }], isTurnCancelled) : Promise.resolve(false)),
      recordOwnerErrorChat: (text, atMs) => {
        deps.chat?.recordMessage({
          scopeKey: principal.scopeKey,
          direction: 'out',
          senderId: deps.getBotQq?.().trim() || 'avenlo',
          senderName: companionContext?.name || 'Avenlo',
          text,
          createdAt: atMs,
        })
      },
      buildMessages: (sel, prompt, imgParts) => buildMultiTurnLlmMessages({
        history: priorChatHistory,
        principal,
        currentUserPrompt: prompt,
        currentDynamicPrefix: dynamicPrefix,
        currentImageParts: imgParts,
        epochChunked: true,
        assistantProvider: sel.provider,
        assistantModel: sel.model,
      }),
      summarizeFallbackNotes: () => (attachments
        ? summarizeImagesViaVisionFallback({
          llm,
          attachments,
          selection,
          rawImages: media.rawImageParts,
          excludeModels: [selection],
          now,
          withTimeout: (timeoutMs, fn) => withTurnSignal(timeoutMs, combinedTurnSignal, isOwnerRevoked, fn),
          isCancelled: isTurnCancelled,
          log: deps.log,
        })
        : Promise.resolve([])),
      formatNotesEnvelope: formatExternalNotesEnvelope,
      markVisionRejected: () => {
        markVisionModelRejected(selection.provider, selection.model, { nowMs: now(), reason: 'runtime-image-rejected' })
      },
      isImageRejection: isImageModalityRejectionError,
      withTimeout: (timeoutMs, fn) => withTurnSignal(timeoutMs, combinedTurnSignal, isOwnerRevoked, fn),
      isCancelled: isTurnCancelled,
      cancelReason: () => resolveCancelReason(isOwnerRevoked, isSuperseded),
      nowMs: now,
      log: deps.log,
    })
    if (!llmOutcome.ok) return { action: 'skipped', reason: llmOutcome.reason }
    const replyText = llmOutcome.text

    if (!replyText) return { action: 'skipped', reason: 'empty_llm_reply' }
    if (principal.surface === 'qq_group' && !explicitGroupTrigger && SKIP_REPLY_RE.test(replyText)) {
      return { action: 'suppressed', reason: 'model_opted_skip' }
    }
    if (principal.surface === 'qq_group' && principal.groupId) {
      const priorReplies = (recentRepliesByGroup.get(principal.groupId) ?? [])
        .filter(entry => currentMs - entry.atMs <= NEAR_DUPLICATE_WINDOW_MS)
        .map(entry => entry.text)
      if (isNearDuplicateGroupReply(replyText, priorReplies)) {
        return { action: 'suppressed', reason: 'near_duplicate_group_reply' }
      }
    }
    if (!client || isTurnCancelled()) {
      return { action: 'skipped', reason: !client ? 'client_unavailable' : resolveCancelReason(isOwnerRevoked, isSuperseded) }
    }
    if (deps.rateLimiter) {
      const rate = deps.rateLimiter.tryConsume(principal.scopeKey, now())
      if (!rate.allowed) return { action: 'suppressed', reason: `rate_limited:${rate.reason}` }
    }

    const lastUserText = activeBatch[activeBatch.length - 1]?.text ?? ''
    const parsed = applyVoiceReplyModePolicy({
      parsed: parseOutboundReply(replyText),
      voiceReplyMode,
      lastUserText,
      maxTextBubbles: MAX_TEXT_BUBBLES,
    })
    const finalBubbles = expandBubblesForHumanize(parsed.textBubbles, humanizeEnabled, MAX_TEXT_BUBBLES)
    const allowedAtQqIds = principal.surface === 'qq_group'
      ? new Set<string>(activeBatch.map(m => m.senderId))
      : undefined
    let textSent = 0
    let voiceSent = 0
    let stickersSent = 0
    let fallbackTextForVoice = 0

    if (humanizeEnabled && finalBubbles.length > 0 && principal.surface === 'qq_dm' && typeof client.setInputStatus === 'function') {
      try {
        await client.setInputStatus(principal.primarySenderId, 1)
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] set_input_status skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    for (let i = 0; i < finalBubbles.length; i += 1) {
      const bubble = finalBubbles[i]
      if (!bubble) continue
      if (humanizeEnabled) {
        const delayMs = i === 0 ? computeTypingDelayMs(bubble) : computeBubbleGapMs(bubble)
        try {
          await sleepFn(delayMs, combinedTurnSignal)
        } catch (err) {
          if (isTurnCancelled()) break
          deps.log?.warn?.(`[avenlo-qq] bubble pacing interrupted: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      const segments = buildOutboundMessageSegments(bubble, { allowedAtQqIds })
      if (segments.length > 0 && await sendToTarget(client, principal, segments, isTurnCancelled)) {
        textSent += 1
      }
    }

    for (const rawVoice of parsed.voiceTexts) {
      if (isTurnCancelled()) break
      const fallbackPlain = stripVoiceToneDirectives(rawVoice) || rawVoice
      const speakable = splitSpeakableReply(rawVoice)
      const voiceInput = speakable.voiceSegments.length > 0 ? rawVoice : ''
      if (!voiceInput) {
        if (await sendToTarget(client, principal, [{ type: 'text', data: { text: fallbackPlain } }], isTurnCancelled)) {
          fallbackTextForVoice += 1
        }
        continue
      }
      const synth = await deps.voiceQueue.synthesizeReply(voiceInput, lastUserText)
      if (synth.ok) {
        try {
          if (await sendToTarget(client, principal, [{ type: 'record', data: { file: synth.silkBase64Uri } }], isTurnCancelled)) {
            voiceSent += 1
          }
        } catch (err) {
          deps.log?.warn?.(`[avenlo-qq] record segment send fallback to text: ${err instanceof Error ? err.message : String(err)}`)
          if (await sendToTarget(client, principal, [{ type: 'text', data: { text: fallbackPlain } }], isTurnCancelled)) {
            fallbackTextForVoice += 1
          }
        }
      } else {
        deps.log?.warn?.(`[avenlo-qq] voice send fallback to text: ${synth.reason} ${synth.message}`)
        if (await sendToTarget(client, principal, [{ type: 'text', data: { text: fallbackPlain } }], isTurnCancelled)) {
          fallbackTextForVoice += 1
        }
      }
    }

    if (parsed.stickerQueries.length > 0 && !isTurnCancelled()) {
      if (principal.scopeKey === 'owner_main') syncOwnerStickerCache()
      const scopedStickers = deps.stickers.listForScope(principal.scopeKey)
      for (const query of parsed.stickerQueries) {
        if (isTurnCancelled()) break
        const picked = pickForReply(scopedStickers, { query, scopeKey: principal.scopeKey })
        if (!picked) continue
        const base64Data = harvestedBase64BySha.get(`${principal.scopeKey}::${picked.sha256}`)
          ?? (picked.visibility === 'shared' ? harvestedBase64BySha.get(picked.sha256) : undefined)
          ?? deps.stickers.readStickerBase64(picked)
          ?? (await deps.resolveStickerBase64?.(picked))
          ?? undefined
        try {
          const segment = toOutboundOneBotSticker(picked, base64Data)
          if (await sendToTarget(client, principal, [segment], isTurnCancelled)) {
            deps.stickers.recordUsage(picked.id, now())
            stickersSent += 1
          }
        } catch (err) {
          deps.log?.warn?.(`[avenlo-qq] sticker send skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }

    const sentAny = textSent + voiceSent + stickersSent + fallbackTextForVoice > 0
    const taintedByExternal = media.hasExternalMedia || media.notes.length > 0 || quoteNotes.length > 0
      || activeBatch.some(m => containsExternalUrl(m.text))
    if (sentAny) {
      const chatBody = finalBubbles.join('\n').trim()
        || parsed.voiceTexts.map(v => stripVoiceToneDirectives(v) || v).join('\n').trim()
        || replyText
      const sentTs = now()
      if (deps.chat && !(principal.scopeKey === 'owner_main' && isOwnerRevoked())) {
        deps.chat.recordMessage({
          scopeKey: principal.scopeKey,
          direction: 'out',
          senderId: deps.getBotQq?.().trim() || 'avenlo',
          senderName: companionContext?.name || 'Avenlo',
          text: chatBody,
          createdAt: sentTs,
        })
      }
      if (principal.scopeKey === 'owner_main' && !isOwnerRevoked()) {
        recordOutboundOwnerVideoLinks(deps.surf, chatBody, sentTs, deps.log)
      }
      try {
        deps.memory.recordScopedMemory({
          principal,
          content: `[assistant] ${replyText}`,
          tags: ['outbound', principal.surface],
          ...(taintedByExternal && principal.batchTrust === 'owner_trusted' ? { originTrustOverride: 'untrusted_social' as const } : {}),
          bridgeToCoreMemory: false,
          nowMs: now(),
        })
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] outbound memory write skipped: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (sentAny && ambientEntry && principal.surface === 'qq_group') {
      const replyAtMs = now()
      ambientEntry.lastReplyAtMs = replyAtMs
      if (!explicitGroupTrigger) ambientEntry.dailyUsed += 1
      if (principal.groupId) recordGroupReply(principal.groupId, replyText, replyAtMs)
    }

    return {
      action: 'replied',
      textSent,
      voiceSent,
      stickersSent,
      fallbackTextForVoice,
      replyText,
    }
  }

  return {
    cancelScope(scopeKey: string): void {
      harvestedBase64BySha.deleteByPrefix(`${scopeKey}::`)
      historyAnchorIdByScope.delete(scopeKey)
      if (scopeKey === 'owner_main') lastObservedOwnerEpoch = deps.memory.getOwnerEpoch()
      scopeQueue.cancelScope(scopeKey, new Error('SCOPE_TURN_CANCELLED'))
    },
    cancelInFlight(): void {
      if (!inFlightController.signal.aborted) {
        inFlightController.abort(new Error('PANIC_SILENT_ACTIVE'))
      }
      scopeQueue.cancelAll(new Error('PANIC_SILENT_ACTIVE'))
      inFlightController = new AbortController()
    },
    dispose(): void {
      disposed = true
      if (!disposeController.signal.aborted) {
        disposeController.abort(new Error('QQ turn pipeline disposed'))
      }
      scopeQueue.dispose()
      clearCaches()
    },
    async processBatch(batch, principal): Promise<QqTurnPipelineResult> {
      if (isPipelineDisposed()) {
        clearCaches()
        return { action: 'skipped', reason: 'disposed' }
      }
      const isOwnerRevoked = (): boolean => (
        principal.scopeKey === 'owner_main'
        && deps.memory.getVerifiedOwnerQqId() !== principal.primarySenderId
      )
      if (isOwnerRevoked()) return { action: 'skipped', reason: 'owner_rebound' }
      if (deps.isSilent()) return { action: 'skipped', reason: 'silent_latch_active' }
      if (batch.length === 0) return { action: 'skipped', reason: 'empty_batch' }

      const messageIds = batch.map(m => m.messageId.trim()).filter(Boolean)
      let effectiveBatch = batch
      if (messageIds.length > 0) {
        const claimedIds = new Set(deps.memory.claimInboundMessageIds(principal.scopeKey, messageIds, now()))
        effectiveBatch = batch.filter((m) => {
          const cleanId = m.messageId.trim()
          return !cleanId || claimedIds.has(cleanId)
        })
        if (effectiveBatch.length === 0) {
          return { action: 'skipped', reason: 'duplicate_message_id' }
        }
      }

      return scopeQueue.enqueue(
        principal.scopeKey,
        turnCtx => executeSerializedTurn(effectiveBatch, principal, turnCtx.signal, turnCtx.isSuperseded),
        () => {
          if (isOwnerRevoked()) return { action: 'skipped' as const, reason: 'owner_rebound' }
          if (!isPipelineDisposed() && !deps.isSilent()) {
            recordInboundMessages(effectiveBatch, principal, [])
          }
          return { action: 'skipped' as const, reason: 'superseded_by_newer_turn' }
        },
        () => ({
          action: 'skipped' as const,
          reason: isPipelineDisposed() ? 'disposed' : (isOwnerRevoked() ? 'owner_rebound' : 'silent_latch_active'),
        }),
      )
    },
  }
}

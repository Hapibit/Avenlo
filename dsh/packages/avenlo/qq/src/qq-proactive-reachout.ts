/**
 * Scheduled and manual QQ proactive owner reachout ("她主动找我") controller with
 * tension accrual, overnight quiet-hours wrap-around, KV persistence, and strict safety gates.
 *
 * @module packages/avenlo/qq/src/qq-proactive-reachout.ts
 */

import { COMPANION_KV_DDL } from './config-store.ts'
import { recordOutboundOwnerVideoLinks } from './media-preprocess.ts'
import { sanitizeSocialText } from './memory-lens-policy.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import type { CompanionSurfLedger } from './video-surf.ts'
import {
  buildMultiTurnLlmMessages,
  resolveOwnerCoreMemoriesForTurn,
  type DesktopOwnerMemoryHit,
} from './qq-history.ts'
import { formatHonestLlmErrorDetail, generateReplyWithFallback } from './qq-llm-fallback.ts'
import {
  buildQqStaticSystemPrompt,
  buildQqTurnDynamicPrefix,
  type CompanionLiveContext,
  type QqOutboundRateLimiter,
} from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import {
  DEFAULT_PROACTIVE_REACHOUT_CONFIG,
  isInQuietHours,
  isRecord,
  stripOuterQuotes,
} from './qq-shared-utils.ts'
import {
  resolveSqlRunner,
  sliceUtf16Safe,
  type AttentionFocusState,
  type AvenloSqlSource,
  type DshLlmServiceLike,
  type DshLlmStreamChunk,
  type LoggerLike,
  type QqProactiveReachoutReceipt,
  type QqProactiveReachoutStatus,
  type QqTurnPrincipal,
  type SqlRunner,
} from './types.ts'
import { emitQqTokenUsage, resolveModelSelectionAsync } from './vision-router.ts'

/** KV key persisting last proactive reachout timestamp in `companion_kv`. */
export const PROACTIVE_REACHOUT_STATE_KV_KEY = 'avenlo_qq:proactive_reachout_v1' as const

/** Canonical reason codes emitted by `QqProactiveReachoutController.runTick` (paired with `locales/proactive.ts`). */
export const PROACTIVE_REACHOUT_REASONS = [
  'already_running',
  'disposed',
  'panic_silent_active',
  'missing_verified_owner',
  'gateway_not_connected',
  'reachout_disabled',
  'focus_state_blocked:DND_OR_CALL',
  'focus_state_blocked:L0_CODING_FLOW',
  'quiet_hours_active',
  'min_interval_not_met',
  'below_tension_threshold',
  'rate_limited',
  'llm_unavailable',
  'owner_rebound',
  'llm_empty_reply',
  'sent_before_owner_rebound',
  'sent',
] as const

const PROACTIVE_SCHEDULER_INTERVAL_MS = 5 * 60_000
const PROACTIVE_LLM_TIMEOUT_MS = 25_000
const PROACTIVE_MAX_TOKENS = 160
const PROACTIVE_MAX_CHARS = 120
const DEFAULT_PROVIDER = 'deepseek-official'
const DEFAULT_MODEL = 'deepseek-flash'
const PROACTIVE_SHARED_CAPABILITIES = ['sticker_send', 'voice_say'] as const
const PROACTIVE_TURN_DIRECTIVE =
  'proactive_reachout_mode: true（本轮为主动给对方发一条简短消息：如有 current_address_hint 请优先使用该称呼、不要默认叫“主人”；只输出 1 条自然、真诚、简短的纯中文消息，不超过 120 字，不加引号、不加解释、不带 Markdown，不要使用 |||、[voice:...] 或 <sticker:...>。）'

function attachProactiveTurnDirective(dynamicPrefix: string): string {
  const closeTag = '\n</turn_directives>'
  const closeIdx = dynamicPrefix.indexOf(closeTag)
  if (closeIdx >= 0) {
    return `${dynamicPrefix.slice(0, closeIdx)}\n${PROACTIVE_TURN_DIRECTIVE}${dynamicPrefix.slice(closeIdx)}`
  }
  const block = `<turn_directives trust="system">\n${PROACTIVE_TURN_DIRECTIVE}\n</turn_directives>`
  return dynamicPrefix ? `${block}\n${dynamicPrefix}` : block
}

export { DEFAULT_PROACTIVE_REACHOUT_CONFIG, isInQuietHours }

/** Runtime proactive reachout configuration read dynamically from settings state. */
export interface QqProactiveReachoutConfig {
  readonly enabled: boolean
  readonly minIntervalMinutes: number
  readonly quietStartHour: number
  readonly quietEndHour: number
  readonly threshold: number
  readonly ratePerMin: number
}

const PROACTIVE_RECENT_SURF_WINDOW_MS = 24 * 60 * 60_000

/** Optional live hooks used to ground QQ proactive owner reachouts in real current context. */
export interface ProactiveReachoutCueInput {
  readonly companion?: CompanionLiveContext | null | undefined
  readonly recentSurfEntry?: {
    readonly title: string
    readonly platform?: 'bilibili' | 'douyin' | undefined
  } | null | undefined
}

/**
 * Build a context-rich user-turn prompt cue for proactive owner reachouts using optional live
 * companion activity/mood, today's pending due promise, or a recently surfed video title.
 * Degrades cleanly to the neutral greeting cue when no live hooks are available.
 */
export function buildProactiveReachoutPromptCue(input: ProactiveReachoutCueInput = {}): string {
  const cues: string[] = []
  const companion = input.companion
  if (companion) {
    const activity = companion.ambientActivity.trim()
    const location = companion.ambientLocation.trim()
    const mood = companion.moodLabel.trim()
    const selfParts: string[] = []
    if (activity) {
      selfParts.push(location ? `${sliceUtf16Safe(activity, 48)}（${sliceUtf16Safe(location, 24)}）` : sliceUtf16Safe(activity, 48))
    }
    if (mood) selfParts.push(`心情${sliceUtf16Safe(mood, 24)}`)
    if (selfParts.length > 0) {
      cues.push(`你此刻状态（模拟背景）：${selfParts.join('，')}`)
    }
    const duePromise = companion.duePromises.map(p => p.trim()).find(Boolean)
    if (duePromise) {
      cues.push(`今日待办约定：${sliceUtf16Safe(duePromise, 60)}`)
    }
  }
  const rawSurfTitle = input.recentSurfEntry?.title.trim() ?? ''
  if (rawSurfTitle) {
    const sanitized = sanitizeSocialText(rawSurfTitle, 60)
    if (sanitized.text && !sanitized.flags.includes('prompt_override_phrase')) {
      const platformLabel = input.recentSurfEntry?.platform === 'douyin' ? '抖音' : 'B 站'
      cues.push(`刚在${platformLabel}刷到的视频：《${sanitized.text}》`)
    }
  }
  if (cues.length === 0) {
    return '（距离上次聊天已经过了一段时间，请你自然地主动开启一句轻松的问候或关心。）'
  }
  return `（距离上次聊天已经过了一段时间，请你自然地主动开启一句轻松的问候或关心；可挑选其中 1 个当下素材自然聊起，不必生硬全提，且不要把模拟日常说成和对方共同经历过：${cues.join('；')}。）`
}

/** Controller handle for scheduled and manual QQ proactive owner reachouts. */
export interface QqProactiveReachoutController {
  getStatus(nowMs?: number): QqProactiveReachoutStatus
  runTick(opts: { readonly manual: boolean }): Promise<QqProactiveReachoutReceipt>
  dispose(): void
}

function loadPersistedLastSentAtMs(sql: SqlRunner): number | null {
  return sql.read((prepare) => {
    const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(PROACTIVE_REACHOUT_STATE_KV_KEY)
    if (!row || typeof row.value_json !== 'string') return null
    try {
      const parsed: unknown = JSON.parse(row.value_json)
      if (isRecord(parsed) && typeof parsed.lastSentAtMs === 'number' && Number.isFinite(parsed.lastSentAtMs) && parsed.lastSentAtMs > 0) {
        return parsed.lastSentAtMs
      }
      return null
    } catch (err) {
      if (err instanceof SyntaxError) return null
      throw err
    }
  }, null)
}

function savePersistedLastSentAtMs(sql: SqlRunner, lastSentAtMs: number): void {
  sql.writeTx((prepare) => {
    prepare(
      `INSERT INTO companion_kv (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(PROACTIVE_REACHOUT_STATE_KV_KEY, JSON.stringify({ lastSentAtMs }), lastSentAtMs)
  }, 'qq_config')
}

/**
 * Create the QQ proactive owner reachout controller with 5-minute `.unref()` scheduling,
 * KV-persisted anti-spam timestamp, quiet-hours wrap-around, and real LLM message generation.
 * @param deps - SQLite store, QQ stores, LLM/companion accessors, and silence/dispose guards.
 * @returns `QqProactiveReachoutController` handle.
 */
export function createQqProactiveReachoutController(deps: {
  readonly sql: AvenloSqlSource
  readonly memory: QqMemoryAdapter
  readonly chat: QqChatService
  readonly surf?: CompanionSurfLedger | undefined
  readonly rateLimiter: QqOutboundRateLimiter
  readonly getConfig: () => QqProactiveReachoutConfig
  readonly getClient: () => QqOneBotClient | null
  readonly getLlm: () => DshLlmServiceLike | undefined
  readonly getModelSelection: () => { readonly provider: string; readonly model: string }
  readonly getCompanionContext?: (() => CompanionLiveContext | null) | undefined
  readonly recallDesktopOwnerMemories?: ((query: string, limit: number) => readonly DesktopOwnerMemoryHit[]) | undefined
  readonly getBotQq: () => string
  readonly getFocusLevel?: (() => AttentionFocusState) | undefined
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly schedulerIntervalMs?: number | undefined
  readonly onTokenUsage?: ((provider: string, model: string, usage: NonNullable<DshLlmStreamChunk['usage']>) => void) | undefined
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}): QqProactiveReachoutController {
  const sql = resolveSqlRunner(deps.sql)
  sql.execDdl(COMPANION_KV_DDL)
  const now = deps.nowMs ?? Date.now
  const startedAtMs = now()
  let lastSentAtMs: number | null = loadPersistedLastSentAtMs(sql)
  let lastReason: string | null = null
  let inFlight = false
  let localDisposed = false
  const disposeController = new AbortController()

  const isClosed = (): boolean => localDisposed || deps.isDisposed()

  const readLastOwnerActivityAtMs = (): number => {
    const res = deps.chat.listMessages({ scopeKey: 'owner_main', limit: 1 })
    if (!res.ok || res.value.length === 0) return 0
    return res.value[res.value.length - 1]?.createdAt ?? 0
  }

  const computeSnapshot = (currentMs: number): {
    readonly status: QqProactiveReachoutStatus
    readonly elapsedMin: number
  } => {
    const cfg = deps.getConfig()
    const lastOwnerMsgMs = readLastOwnerActivityAtMs()
    const baseMs = Math.max(lastSentAtMs ?? startedAtMs, lastOwnerMsgMs)
    const elapsedMin = Math.max(0, (currentMs - baseMs) / 60_000)
    const tension = Math.min(100, Math.round(elapsedMin * cfg.ratePerMin))
    const inQuietHours = isInQuietHours(currentMs, cfg.quietStartHour, cfg.quietEndHour)
    return {
      elapsedMin,
      status: {
        enabled: cfg.enabled,
        tension,
        threshold: cfg.threshold,
        ratePerMin: cfg.ratePerMin,
        minIntervalMinutes: cfg.minIntervalMinutes,
        quietStartHour: cfg.quietStartHour,
        quietEndHour: cfg.quietEndHour,
        inQuietHours,
        lastSentAtMs,
        lastReason,
      },
    }
  }

  const runTick = async (opts: { readonly manual: boolean }): Promise<QqProactiveReachoutReceipt> => {
    const t = now()
    if (inFlight) {
      return { sent: false, reason: 'already_running', status: computeSnapshot(t).status }
    }
    const { status: preStatus, elapsedMin } = computeSnapshot(t)
    const fail = (reason: string, atMs = t): QqProactiveReachoutReceipt => {
      lastReason = reason
      return { sent: false, reason, status: computeSnapshot(atMs).status }
    }

    if (isClosed()) return fail('disposed')
    if (deps.isSilent()) return fail('panic_silent_active')
    const ownerQq = deps.memory.getVerifiedOwnerQqId()
    if (!ownerQq) return fail('missing_verified_owner')
    const client = deps.getClient()
    if (!client || client.status !== 'connected') return fail('gateway_not_connected')

    if (!opts.manual) {
      if (!preStatus.enabled) return fail('reachout_disabled')
      const focusLevel = deps.getFocusLevel?.()
      if (focusLevel === 'DND_OR_CALL' || focusLevel === 'L0_CODING_FLOW') {
        return fail(`focus_state_blocked:${focusLevel}`)
      }
      if (preStatus.inQuietHours) return fail('quiet_hours_active')
      if (elapsedMin < preStatus.minIntervalMinutes) return fail('min_interval_not_met')
      if (preStatus.tension < preStatus.threshold) return fail('below_tension_threshold')
    }

    if (!deps.rateLimiter.check('owner_main', t).allowed) {
      return fail('rate_limited')
    }

    const llm = deps.getLlm()
    if (!llm || llm.available === false) return fail('llm_unavailable')

    inFlight = true
    try {
      const selection = await resolveModelSelectionAsync(
        deps.getModelSelection(),
        llm,
        DEFAULT_PROVIDER,
        DEFAULT_MODEL,
        deps.log,
      )
      if (!selection.provider || !selection.model) return fail('llm_unavailable')
      if (isClosed()) return fail('disposed')
      if (deps.isSilent()) return fail('panic_silent_active')
      if (deps.memory.getVerifiedOwnerQqId() !== ownerQq) return fail('owner_rebound')

      const companion = deps.getCompanionContext?.() ?? null
      const personaName = companion?.name || 'Avenlo'
      const syntheticPrincipal: QqTurnPrincipal = {
        surface: 'qq_dm',
        lens: 'owner_main',
        scopeKey: 'owner_main',
        preset: 'avenlo-qq-owner',
        batchTrust: 'owner_trusted',
        primarySenderId: ownerQq,
        containsNonOwner: false,
        distinctSpeakers: 1,
      }
      const recentChatRes = deps.chat.listMessages({ scopeKey: 'owner_main', limit: 6 })
      const recentHistory = recentChatRes.ok
        ? deps.memory.filterTombstonedOwnerHistory(recentChatRes.value)
        : []
      const scopedMems = deps.memory.recallForPrincipal(syntheticPrincipal, 6)
      const ownerCoreMems = resolveOwnerCoreMemoriesForTurn({
        principal: syntheticPrincipal,
        memory: deps.memory,
        scopedMemories: scopedMems,
        query: recentHistory.map(m => m.text).join(' '),
        limit: 4,
        nowMs: t,
        recallDesktopOwnerMemories: deps.recallDesktopOwnerMemories,
        log: deps.log,
      })

      const recentSurfEntry = (() => {
        if (!deps.surf) return null
        try {
          const freshCutoff = t - PROACTIVE_RECENT_SURF_WINDOW_MS
          return deps.surf.listRecentEntries(5).find(e => e.createdAtMs >= freshCutoff && e.title.trim().length > 0) ?? null
        } catch (err) {
          deps.log?.warn?.(`[avenlo-qq] proactive reachout surf read skipped: ${err instanceof Error ? err.message : String(err)}`)
          return null
        }
      })()

      // Reuse the shared static QQ system prompt prefix so proactive reachouts hit the same KV-cache as regular owner turns.
      const systemPrompt = buildQqStaticSystemPrompt(syntheticPrincipal, {
        suppliedCapabilities: PROACTIVE_SHARED_CAPABILITIES,
        companionContext: companion,
      })
      const baseDynamicPrefix = buildQqTurnDynamicPrefix(syntheticPrincipal, scopedMems, {
        coreOwnerMemories: ownerCoreMems,
        companionContext: companion,
        nowMs: t,
      })
      const dynamicPrefix = attachProactiveTurnDirective(baseDynamicPrefix)
      const promptCue = buildProactiveReachoutPromptCue({ companion, recentSurfEntry })
      const buildMessages = (sel: { readonly provider: string; readonly model: string }) => buildMultiTurnLlmMessages({
        history: recentHistory,
        principal: syntheticPrincipal,
        currentUserPrompt: promptCue,
        currentDynamicPrefix: dynamicPrefix,
        maxHistoryMessages: 6,
        maxHistoryChars: 1_200,
        assistantProvider: sel.provider,
        assistantModel: sel.model,
      })

      const signal = AbortSignal.any([AbortSignal.timeout(PROACTIVE_LLM_TIMEOUT_MS), disposeController.signal])
      let recordedUsage: { readonly provider: string; readonly model: string; readonly usage: NonNullable<DshLlmStreamChunk['usage']> } | undefined
      let replyProvider = selection.provider
      let replyModel = selection.model
      let generated: string
      try {
        const reply = await generateReplyWithFallback({
          llm,
          primary: selection,
          system: systemPrompt,
          buildMessages,
          maxTokens: PROACTIVE_MAX_TOKENS,
          hasImages: false,
          reasoningEffort: 'off',
          signal,
          isCancelled: () => isClosed() || deps.isSilent(),
          onUsage: (provider, model, usage) => { recordedUsage = { provider, model, usage } },
          log: deps.log,
        })
        generated = reply.text
        replyProvider = reply.provider
        replyModel = reply.model
      } catch (err) {
        const detail = formatHonestLlmErrorDetail(err, 160)
        deps.log?.warn?.(`[avenlo-qq] proactive reachout LLM failed: ${detail}`)
        return fail(`llm_failed:${detail}`)
      }
      emitQqTokenUsage({
        llm,
        provider: recordedUsage?.provider ?? replyProvider,
        model: recordedUsage?.model ?? replyModel,
        usage: recordedUsage?.usage,
        responseText: generated,
        promptChars: systemPrompt.length + dynamicPrefix.length + promptCue.length,
        onTokenUsage: deps.onTokenUsage,
        nowMs: now,
        log: deps.log,
      })

      const cleanText = sliceUtf16Safe(stripOuterQuotes(generated, 'cjk'), PROACTIVE_MAX_CHARS)
      if (!cleanText) return fail('llm_empty_reply')

      const sentAt = now()
      if (isClosed()) return fail('disposed', sentAt)
      if (deps.isSilent()) return fail('panic_silent_active', sentAt)
      if (!opts.manual) {
        const latestCfg = deps.getConfig()
        if (!latestCfg.enabled) return fail('reachout_disabled', sentAt)
        if (isInQuietHours(sentAt, latestCfg.quietStartHour, latestCfg.quietEndHour)) {
          return fail('quiet_hours_active', sentAt)
        }
      }
      if (deps.memory.getVerifiedOwnerQqId() !== ownerQq) return fail('owner_rebound', sentAt)
      const activeClient = deps.getClient()
      if (!activeClient || activeClient.status !== 'connected') return fail('gateway_not_connected', sentAt)

      const rate = deps.rateLimiter.tryConsume('owner_main', sentAt)
      if (!rate.allowed) return fail('rate_limited', sentAt)

      try {
        await activeClient.sendPrivateMsg(ownerQq, buildOutboundMessageSegments(cleanText))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        deps.log?.warn?.(`[avenlo-qq] proactive reachout send failed: ${msg}`)
        return fail(`send_failed:${sliceUtf16Safe(msg, 64)}`, sentAt)
      }

      if (deps.memory.getVerifiedOwnerQqId() !== ownerQq || isClosed()) {
        lastReason = 'sent_before_owner_rebound'
        return {
          sent: true,
          reason: 'sent_before_owner_rebound',
          text: cleanText,
          sentAtMs: sentAt,
          status: computeSnapshot(sentAt).status,
        }
      }

      deps.chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'out',
        senderId: deps.getBotQq().trim() || 'avenlo',
        senderName: personaName,
        text: cleanText,
        createdAt: sentAt,
      })
      recordOutboundOwnerVideoLinks(deps.surf, cleanText, sentAt, deps.log)
      lastSentAtMs = sentAt
      lastReason = 'sent'
      try {
        savePersistedLastSentAtMs(sql, sentAt)
      } catch (err) {
        deps.log?.warn?.(
          `[avenlo-qq] proactive reachout state persist skipped: ${err instanceof Error ? err.message : String(err)}`,
        )
      }

      return {
        sent: true,
        reason: 'sent',
        text: cleanText,
        sentAtMs: sentAt,
        status: computeSnapshot(sentAt).status,
      }
    } finally {
      inFlight = false
    }
  }

  const intervalMs = Math.max(10_000, Math.trunc(deps.schedulerIntervalMs ?? PROACTIVE_SCHEDULER_INTERVAL_MS))
  const timer = setInterval(() => {
    void runTick({ manual: false }).then(undefined, (err: unknown) => {
      deps.log?.warn?.(
        `[avenlo-qq] proactive reachout scheduler warning: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }, intervalMs)
  timer.unref()

  return {
    getStatus: (atMs = now()) => computeSnapshot(atMs).status,
    runTick,
    dispose(): void {
      localDisposed = true
      clearInterval(timer)
      if (!disposeController.signal.aborted) {
        disposeController.abort(new Error('QQ proactive reachout controller disposed'))
      }
    },
  }
}

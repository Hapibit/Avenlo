/**
 * Scheduled and manual QQ proactive owner reachout ("她主动找我") controller with
 * tension accrual, overnight quiet-hours wrap-around, KV persistence, and strict safety gates.
 *
 * @module packages/avenlo/qq/src/qq-proactive-reachout.ts
 */

import { COMPANION_KV_DDL } from './config-store.ts'
import { recordOutboundOwnerVideoLinks } from './media-preprocess.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import type { CompanionSurfLedger } from './video-surf.ts'
import {
  buildMultiTurnLlmMessages,
  generateTurnReply,
  resolveOwnerCoreMemoriesForTurn,
  type DesktopOwnerMemoryHit,
} from './qq-history.ts'
import {
  pickPrimaryOwnerAddress,
  type CompanionLiveContext,
  type QqOutboundRateLimiter,
} from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import {
  resolveSqlRunner,
  sliceUtf16Safe,
  type AvenloSqlSource,
  type DshLlmServiceLike,
  type LoggerLike,
  type QqProactiveReachoutReceipt,
  type QqProactiveReachoutStatus,
  type QqTurnPrincipal,
  type SqlRunner,
} from './types.ts'
import { resolveModelSelectionAsync } from './vision-router.ts'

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

/** Defaults for QQ proactive owner reachout configuration. */
export const DEFAULT_PROACTIVE_REACHOUT_CONFIG = {
  enabled: false,
  minIntervalMinutes: 90,
  quietStartHour: 23,
  quietEndHour: 8,
  threshold: 85,
  ratePerMin: 0.75,
} as const

/** Runtime proactive reachout configuration read dynamically from settings state. */
export interface QqProactiveReachoutConfig {
  readonly enabled: boolean
  readonly minIntervalMinutes: number
  readonly quietStartHour: number
  readonly quietEndHour: number
  readonly threshold: number
  readonly ratePerMin: number
}

/**
 * Determine whether `nowMs` falls inside the configured local quiet-hours window.
 * Supports same-day (`start < end`) and overnight wrap-around (`start > end`, e.g. `23..8`).
 * Equal hours (`start === end`) disable quiet hours (`false`).
 * @param nowMs - Current timestamp in milliseconds.
 * @param startHour - Quiet window start hour (`0..23`).
 * @param endHour - Quiet window end hour (`0..23`).
 * @returns `true` when local hour is inside quiet hours.
 */
export function isInQuietHours(nowMs: number, startHour: number, endHour: number): boolean {
  const start = Math.trunc(startHour)
  const end = Math.trunc(endHour)
  if (start === end) return false
  const hour = new Date(nowMs).getHours()
  if (start < end) return hour >= start && hour < end
  return hour >= start || hour < end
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
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'lastSentAtMs' in parsed) {
        const val = (parsed as { readonly lastSentAtMs?: unknown }).lastSentAtMs
        return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null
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

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('“') && trimmed.endsWith('”'))
    || (trimmed.startsWith('「') && trimmed.endsWith('」'))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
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
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly schedulerIntervalMs?: number | undefined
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
      const primaryAddr = pickPrimaryOwnerAddress(companion, t)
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
      const recentHistory = recentChatRes.ok ? recentChatRes.value : []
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

      const systemLines = [
        `你是 ${personaName}，正在 QQ 上自然地主动给对方发一条简短消息。`,
        ...(companion?.description ? [`基础人设：${companion.description}`] : []),
        ...(companion?.moodLabel ? [`当前心情：${companion.moodLabel}`] : []),
        ...(companion?.ambientActivity ? [`你此刻在做：${companion.ambientActivity}`] : []),
        ...(primaryAddr
          ? [`请优先用你在搭子设置里记下的称呼「${primaryAddr}」自然称呼对方，不要默认叫“主人”。`]
          : []),
        ...(ownerCoreMems.length > 0
          ? ['参考长期记忆（仅作自然背景，不必生硬提及）：', ...ownerCoreMems.map(m => `- ${sliceUtf16Safe(m.content, 100)}`)]
          : []),
        '只输出 1 条自然、真诚、简短的中文消息（不超过 120 字），不加引号、不加解释、不带 Markdown。',
      ]

      const messages = buildMultiTurnLlmMessages({
        history: recentHistory,
        principal: syntheticPrincipal,
        currentUserPrompt: '（距离上次聊天已经过了一段时间，请你自然地主动开启一句轻松的问候或关心。）',
        maxHistoryMessages: 6,
        maxHistoryChars: 1_200,
        assistantProvider: selection.provider,
        assistantModel: selection.model,
      })

      const signal = AbortSignal.any([AbortSignal.timeout(PROACTIVE_LLM_TIMEOUT_MS), disposeController.signal])
      let generated: string
      try {
        generated = await generateTurnReply(llm, {
          provider: selection.provider,
          model: selection.model,
          system: systemLines.join('\n'),
          messages,
          maxTokens: PROACTIVE_MAX_TOKENS,
          hasImages: false,
          reasoningEffort: 'off',
          signal,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const causeDetail = err instanceof Error && err.cause instanceof Error ? ` (cause: ${err.cause.message})` : ''
        deps.log?.warn?.(`[avenlo-qq] proactive reachout LLM failed: ${msg}${causeDetail}`)
        return fail(`llm_failed:${sliceUtf16Safe(msg, 64)}`)
      }

      const cleanText = sliceUtf16Safe(stripOuterQuotes(generated), PROACTIVE_MAX_CHARS)
      if (!cleanText) return fail('llm_empty_reply')

      const sentAt = now()
      if (isClosed()) return fail('disposed', sentAt)
      if (deps.isSilent()) return fail('panic_silent_active', sentAt)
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

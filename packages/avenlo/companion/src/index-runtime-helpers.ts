/** `avenlo-companion` 宿主运行时辅助：隐私滤镜读取、启动期失效记忆证据对账、`pluginState` 离散结构门控与外部只读服务桥接。 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssembleContext, PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { bucketDesktopPulseMinutes, type ExpressionContextOptions } from './context.ts'
import { CompanionCoreDb } from './core-db-client.ts'
import { extractSessionBlockText, isGenuineDesktopHumanUserSource } from './cross-surface-growth-material.ts'
import { extractAssistantPromise, extractExplicitOwnerPromise } from './owner-promise-extract.ts'
import { countActiveSharedMemories, recordDesktopChatTurn } from './relationship-metrics.ts'
import {
  isAvenloCoreDbPort,
  readCoreDbPort,
  readCoreDbReadOnlyPort,
  readDesktopPulseService,
  readMemoryContextService,
  readVoiceProbeService,
} from './service-contracts.ts'
import {
  DESKTOP_OWNER_PROMISE_SOURCE,
  getOptionalService,
  isPersonalHistoryIsolatedLens,
  isRecord,
  listLiveRootAgents,
  pickDefined,
  readMemorySessionLens,
  type CompanionMemoryLens,
} from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionOwnerChatPromiseInput, CompanionSnapshot } from './types.ts'

export { isPersonalHistoryIsolatedLens, readMemorySessionLens, type CompanionMemoryLens }

/** 投射至全局 `pluginState` 的离散模拟心情载荷（剥离连续 `current` 浮点、易变 `updatedAt` 时间戳与 `lastSource`，杜绝 KV-Cache 漂移）。 */
export type CompanionPluginStateMood = Omit<CompanionSnapshot['mood'], 'current' | 'updatedAt' | 'lastSource'>

/** 投射至全局 `pluginState` 的离散模拟生理载荷（剥离连续 `current` 浮点、易变 `updatedAt` 时间戳与 `lastSource`，保留离散标签与体感提示）。 */
export type CompanionPluginStateVitals = Omit<NonNullable<CompanionSnapshot['vitals']>, 'current' | 'updatedAt' | 'lastSource'>

/** 投射至全局 `pluginState` 的离散搭子快照（不改动原始 `CompanionSnapshot` 精确数值）。 */
export type CompanionPluginStateSnapshot = Omit<CompanionSnapshot, 'mood' | 'vitals'> & {
  readonly mood: CompanionPluginStateMood
  readonly vitals?: CompanionPluginStateVitals
}

/** 搭子全局 `pluginState` 允许写入的快照载荷联合类型。 */
export type CompanionPluginStatePayload = CompanionPluginStateSnapshot | Omit<CompanionPluginStateSnapshot, 'mood'>

/** `publish()` 可选发布控制参数（仅显式状态写入工具可强制同步连续值至 `pluginState`）。 */
export interface CompanionPublishOptions {
  readonly forcePluginState?: boolean
}

/** `plugin-state:current` 上下文名称与排序常量，供隐私隔离会话二次脱敏使用。 */
export const PLUGIN_STATE_CURRENT_CONTEXT_NAME = 'plugin-state:current'
export const PLUGIN_STATE_CURRENT_CONTEXT_ORDER = PluginState.CURRENT_CONTEXT_ORDER

/** 只读冻结的 `plugin-state:current` 影子装配种子。 */
export const PLUGIN_STATE_SHADOW_SEED: PromptAssembly = (() => {
  const seed: PromptAssembly = {
    sections: [],
    contexts: [{ name: PLUGIN_STATE_CURRENT_CONTEXT_NAME, text: '' }],
    tools: [],
    variables: {},
    systemUpdates: () => [],
  }
  Object.freeze(seed.contexts[0])
  Object.freeze(seed.contexts)
  Object.freeze(seed.sections)
  Object.freeze(seed.tools)
  Object.freeze(seed.variables)
  return Object.freeze(seed)
})()

/** 读取宿主全局 `plugin-state:current` 上下文快照文本，供无痕/工作区会话脱敏重投影使用。 */
export function readGlobalPluginStateText(ctx: Context, context: AssembleContext): string {
  const { scope: _scope, ...globalContext } = context
  const probeAgent = context.agent === undefined ? undefined : (Object.create(context.agent) as Agent)
  const refreshed = ctx.systemPrompt.refreshContext(PLUGIN_STATE_SHADOW_SEED, {
    ...globalContext,
    ...(probeAgent === undefined ? {} : { agent: probeAgent }),
  })
  return refreshed.contexts.find(entry => entry.name === PLUGIN_STATE_CURRENT_CONTEXT_NAME)?.text ?? ''
}

/** 将 `avenloDesktopPulse` 快照规整为 `AttentionArbiter` 所需的脱敏专注信号。 */
export function extractArbiterFocusFromPulse(snap: unknown): {
  readonly desktopCategory: string | null
  readonly desktopPaused: boolean
  readonly pauseReason: string | null
  readonly continuousMinutes: number
  readonly idleMs: number
} | undefined {
  if (!isRecord(snap)) return undefined
  const desktopCategory = typeof snap['category'] === 'string' ? snap['category'] : null
  const desktopPaused = snap['paused'] === true
  const pauseReason = typeof snap['pauseReason'] === 'string' ? snap['pauseReason'] : null
  const rawMin = snap['continuousMinutes']
  const rawMs = snap['continuousCategoryMs']
  const continuousMinutes = typeof rawMin === 'number' && Number.isFinite(rawMin)
    ? Math.max(0, Math.floor(rawMin))
    : typeof rawMs === 'number' && Number.isFinite(rawMs)
      ? Math.max(0, Math.floor(rawMs / 60_000))
      : 0
  const idleMs = typeof snap['idleMs'] === 'number' && Number.isFinite(snap['idleMs']) ? snap['idleMs'] : 0
  return { desktopCategory, desktopPaused, pauseReason, continuousMinutes, idleMs }
}

/** 读取脱敏后的桌面脉冲类别与分桶连续分钟数，绝不透传原始窗口标题或进程名。 */
export function readSanitizedDesktopPulse(ctx: Context): ExpressionContextOptions['desktopPulse'] {
  const service = readDesktopPulseService(ctx)
  if (service === undefined) return undefined
  try {
    const snap: unknown = service.current()
    if (!isRecord(snap)) return undefined
    if (snap['enabled'] !== true || snap['paused'] === true) return undefined
    const rawCategory = snap['category']
    if (typeof rawCategory !== 'string') return undefined
    const category = rawCategory.trim()
    if (category.length === 0 || category === 'blind' || !/^[a-z0-9_-]{1,32}$/iu.test(category)) return undefined
    const rawMinutes = snap['continuousMinutes']
    const rawMs = snap['continuousCategoryMs']
    const rawMinutesVal = typeof rawMinutes === 'number' && Number.isFinite(rawMinutes)
      ? Math.max(0, Math.floor(rawMinutes))
      : typeof rawMs === 'number' && Number.isFinite(rawMs)
        ? Math.max(0, Math.floor(rawMs / 60_000))
        : 0
    return { category, continuousMinutes: bucketDesktopPulseMinutes(rawMinutesVal) }
  } catch (pulseError) {
    ctx.logger.debug('companion: desktop pulse read failed: %s', pulseError)
    return undefined
  }
}

const SHARED_MEMORY_COUNT_TTL_MS = 60_000

/** 创建带 60s TTL 与变更订阅自动失效的长期活跃共享记忆总数读取器（直接查 `avenlo-core.sqlite` `memories` 表，无 12 条 / 7 天窗截断）。 */
export function createSharedMemoryCountReader(
  ctx: Context,
  fallbackCoreDb?: CompanionCoreDb,
): {
  read(now?: number): number
  invalidate(): void
  dispose(): void
} {
  let cached: { count: number; fetchedAt: number; dbRef: unknown; version: string } | undefined
  let subscribedDb: unknown
  let unsubscribe: (() => void) | undefined

  const clearSubscription = (): void => {
    if (unsubscribe !== undefined) {
      try {
        unsubscribe()
      } catch (err) {
        ctx.logger.debug('companion: shared memory unsubscribe cleanup skipped: %s', err)
      }
      unsubscribe = undefined
    }
    subscribedDb = undefined
  }

  const invalidate = (): void => {
    cached = undefined
  }

  return {
    read(now = Date.now()): number {
      const safeNow = Number.isFinite(now) ? now : Date.now()
      const db = readCoreDbPort(ctx) ?? readCoreDbReadOnlyPort(ctx) ?? fallbackCoreDb
      if (db === undefined) {
        clearSubscription()
        cached = undefined
        return 0
      }
      if (db !== subscribedDb) {
        clearSubscription()
        cached = undefined
        subscribedDb = db
        if (isAvenloCoreDbPort(db)) {
          try {
            unsubscribe = db.subscribeDomainChanged((event) => {
              if (event.domain === 'memory') invalidate()
            })
          } catch (subErr) {
            ctx.logger.debug('companion: shared memory domain subscribe skipped: %s', subErr)
          }
        }
      }
      const version = db instanceof CompanionCoreDb
        ? db.getChangeStamp()
        : isAvenloCoreDbPort(db)
          ? String(db.getSqliteDataVersion())
          : ''
      if (
        cached !== undefined
        && cached.dbRef === db
        && cached.version === version
        && safeNow >= cached.fetchedAt
        && safeNow - cached.fetchedAt < SHARED_MEMORY_COUNT_TTL_MS
      ) {
        return cached.count
      }
      const count = countActiveSharedMemories(db, (memoryErr) => {
        ctx.logger.debug('companion: shared memory count read degraded: %s', memoryErr)
      })
      cached = { count, fetchedAt: safeNow, dbRef: db, version }
      return count
    },
    invalidate,
    dispose(): void {
      clearSubscription()
      cached = undefined
    },
  }
}

/**
 * 监听桌面根会话真实人类聊天消息，单调递增关系成长中的电脑聊天轮次与活跃日期。
 * 跳过子代理、QQ 桥接、语音转写（`voice-final`）、Skydive 续步、静默模式及无痕/工作区隔离会话。
 */
export function maybeRecordDesktopChatTurn(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly session: { readonly id: string; readonly header: { readonly origin?: string } }
  readonly event: SessionEvent
  readonly signal: AbortSignal
  readonly onRecorded: () => void
}): void {
  const { ctx, store, session, event, signal, onRecorded } = params
  if (signal.aborted || session.header.origin === 'subagent') return
  if (event.type !== 'user/message') return
  const agents = ctx.get('agents')
  if (agents !== undefined && !listLiveRootAgents(ctx).some(root => root.session.id === session.id)) return
  const source = event.data.source
  if (!isGenuineDesktopHumanUserSource(source)) return
  if ('form' in source && source.form === 'voice-final') return
  if (store.silent()) return
  if (isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) return
  if (extractSessionBlockText(event.data.content).length === 0) return
  const recorded = recordDesktopChatTurn(
    store.coreDb(),
    event.time > 0 ? event.time : Date.now(),
    (error) => {
      ctx.logger.debug('companion: desktop chat turn count skipped: %s', error)
    },
  )
  if (recorded) onRecorded()
}

/** 探测当前是否存在进行中的实时语音通话。 */
export function hasActiveVoiceCall(ctx: Context): boolean {
  const service = readVoiceProbeService(ctx, 'avenloVoicePresence')
  if (service === undefined || typeof service.hasActiveCall !== 'function') return false
  try {
    return (service as { hasActiveCall(): unknown }).hasActiveCall() === true
  } catch (callError) {
    ctx.logger.debug('companion: voice presence probe failed: %s', callError)
    return false
  }
}

/** 探测指定会话是否处于活跃语音通话或 Skydive 桌面接管态（仅用于收束口吻尾注）。 */
export function isSessionVoiceOrSkydiveActive(ctx: Context, sessionId: string): boolean {
  const trimmed = sessionId.trim()
  if (trimmed.length === 0) return false
  if (trimmed.startsWith('avenlo-skydive-')) return true
  const voice = readVoiceProbeService(ctx, 'avenloVoicePresence')
  if (voice !== undefined && typeof voice.hasActiveCall === 'function') {
    try {
      if ((voice as { hasActiveCall(id?: string): unknown }).hasActiveCall(trimmed) === true) return true
    } catch (callError) {
      ctx.logger.debug('companion: session voice probe failed: %s', callError)
    }
  }
  const skydiveTurns = getOptionalService(ctx, 'avenloSkydiveTurns')
  if (skydiveTurns instanceof Set && skydiveTurns.has(trimmed)) return true
  const pulse = readDesktopPulseService(ctx)
  if (pulse !== undefined && 'currentSkydiveControlEpoch' in pulse && typeof pulse.currentSkydiveControlEpoch === 'function') {
    try {
      if ((pulse.currentSkydiveControlEpoch as (id: string) => unknown)(trimmed) as number > 0) return true
    } catch (epochError) {
      ctx.logger.debug('companion: skydive control epoch probe failed: %s', epochError)
    }
  }
  return false
}

const PLUGIN_STATE_BLOCK_RE = /^<current_plugin_state>\r?\n([\s\S]*)\r?\n<\/current_plugin_state>$/u

/**
 * 针对当前隔离根会话（`incognito` 或 `workspace`）将 `<current_plugin_state>` 中 `avenlo-companion` 域的 `value.growth` 脱敏为 `[]`
 * （`incognito` 同步清空自定义私人称呼 `style.userAddresses` 与 `style.custom`），保持其他状态域与 JSON 键序不变。
 * @param rawText - 全局 `plugin-state:current` 原始输出文本。
 * @param onError - 可选解析退化诊断回调。
 * @param lens - 当前会话隐私滤镜（默认 `'incognito'`）。
 * @returns 当前会话可见的 `<current_plugin_state>` 文本。
 */
export function redactIncognitoCompanionPluginStateText(
  rawText: string,
  onError?: (error: unknown) => void,
  lens: CompanionMemoryLens = 'incognito',
): string {
  if (rawText.length === 0 || !isPersonalHistoryIsolatedLens(lens)) return rawText
  const match = PLUGIN_STATE_BLOCK_RE.exec(rawText)
  if (match?.[1] === undefined) return rawText
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1])
  } catch (parseError: unknown) {
    onError?.(parseError)
    if (!(parseError instanceof SyntaxError)) throw parseError
    return rawText
  }
  if (!Array.isArray(parsed)) return rawText
  const stripPersonaCustom = lens === 'incognito'
  const needsRedaction = parsed.some((entry: unknown) => {
    if (!isRecord(entry) || entry['domain'] !== 'avenlo-companion') return false
    const val = entry['value']
    if (!isRecord(val)) return false
    if (Array.isArray(val['growth']) && val['growth'].length > 0) return true
    const persona = val['persona']
    if (!stripPersonaCustom || !isRecord(persona)) return false
    const style = persona['style']
    if (!isRecord(style)) return false
    return (Array.isArray(style['userAddresses']) && style['userAddresses'].length > 0)
      || (typeof style['custom'] === 'string' && style['custom'].length > 0)
  })
  if (!needsRedaction) return rawText
  const redacted = parsed.map((entry: unknown) => {
    if (!isRecord(entry) || entry['domain'] !== 'avenlo-companion') return entry
    const val = entry['value']
    if (!isRecord(val)) return entry
    const persona = val['persona']
    if (stripPersonaCustom && isRecord(persona)) {
      const style = persona['style']
      if (isRecord(style)) {
        return {
          ...entry,
          value: {
            ...val,
            persona: {
              ...persona,
              style: {
                ...style,
                ...(Object.hasOwn(style, 'userAddresses') ? { userAddresses: [] } : {}),
                ...(Object.hasOwn(style, 'custom') ? { custom: '' } : {}),
              },
            },
            growth: [],
          },
        }
      }
    }
    return { ...entry, value: { ...val, growth: [] } }
  })
  return `<current_plugin_state>\n${JSON.stringify(redacted)}\n</current_plugin_state>`
}

/**
 * 提取全局 `pluginState` 的离散语义结构骨架（剥离事件毫秒时间戳与单调递增 `eventNo`），
 * 使微小的桌宠互动数值漂移与自然时间衰减绝不改写 `<current_plugin_state>` 击穿并发会话 KV-Cache。
 * @param payload - 待投影的全局状态载荷。
 * @returns 仅保留离散人设、开关、成长、离散心情与体感标签/提示的结构对象。
 */
const NEUTRAL_MOOD_DECAY_REASONS = new Set<string>([
  '当前模拟状态，非用户情绪推断',
  '模拟状态随时间回落，非用户情绪推断',
])

export function zeroCompanionContinuousFloats(payload: CompanionPluginStatePayload): unknown {
  const nextMood = 'mood' in payload
    ? {
      mood: {
        label: payload.mood.label,
        reason: NEUTRAL_MOOD_DECAY_REASONS.has(payload.mood.reason) ? 'neutral' : payload.mood.reason,
        simulated: payload.mood.simulated,
      },
    }
    : {}
  const nextVitals = payload.vitals === undefined
    ? {}
    : {
      vitals: {
        label: payload.vitals.label,
        hints: payload.vitals.hints,
        simulated: payload.vitals.simulated,
      },
    }
  return { ...payload, ...nextMood, ...nextVitals }
}

/**
 * 将投射至 `pluginState` 的模拟心情与生理快照剥离连续 `current` 浮点、易变 `updatedAt` 时间戳与 `lastSource`，
 * 并过滤已由 `<companion_expression>` 独立投影的 `subjective_insight` 避免双写，不改动原始 Store 精确快照。
 * @param snapshot - `CompanionStore.snapshot()` 返回的已结算全局快照。
 * @returns 不含连续 `current` 浮点、`updatedAt` 与 `lastSource` 的离散全局快照副本。
 */
export function quantizeCompanionSnapshotForPluginState(snapshot: CompanionSnapshot): CompanionPluginStateSnapshot {
  const dedupedGrowth = snapshot.growth.filter(item => item.stream !== 'subjective_insight')
  const {
    current: _moodCurrent,
    updatedAt: _moodUpdatedAt,
    lastSource: _moodLastSource,
    ...moodStable
  } = snapshot.mood
  if (snapshot.vitals === undefined) {
    return { ...snapshot, growth: dedupedGrowth, mood: moodStable }
  }
  const {
    current: _vitalsCurrent,
    updatedAt: _vitalsUpdatedAt,
    lastSource: _vitalsLastSource,
    ...vitalsStable
  } = snapshot.vitals
  return {
    ...snapshot,
    growth: dedupedGrowth,
    mood: moodStable,
    vitals: vitalsStable,
  }
}

/**
 * 在启动或 `avenloMemoryContext` 挂载后，将 `persona.json` 中绑定 `evidenceMemoryIds` 的成长条目与存活记忆库幂等对账，
 * 自动清理离线删除或崩溃遗留的孤儿记忆证据引用（已一致时零文件锁、零写盘）。
 * @param params - 上下文、CompanionStore、生命周期信号与有实质变更时的通知回调。
 */
export async function reconcileStartupMemoryEvidence(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly signal: AbortSignal
  readonly onChanged: () => void
}): Promise<void> {
  const { ctx, store, signal, onChanged } = params
  const isAborted = (): boolean => signal.aborted
  if (isAborted()) return
  const referenced = new Set<string>()
  for (const item of store.persona().growth) {
    for (const refId of item.evidenceMemoryIds ?? []) {
      const trimmed = refId.trim()
      if (trimmed.length > 0) referenced.add(trimmed)
    }
  }
  if (referenced.size === 0) return
  const service = readMemoryContextService(ctx)
  if (service === undefined) return
  const ids = [...referenced]
  const missingIds: string[] = []
  if (typeof service.classifyMemoryIds === 'function') {
    const res: unknown = service.classifyMemoryIds(ids)
    if (!isRecord(res)) return
    const liveSet = res['liveIds'] instanceof Set ? res['liveIds'] : undefined
    const missingSet = res['missingIds'] instanceof Set ? res['missingIds'] : undefined
    if (missingSet === undefined || (liveSet?.size === 0 && missingSet.size === 0)) return
    for (const item of missingSet) {
      if (typeof item === 'string' && item.length > 0) missingIds.push(item)
    }
  } else if (typeof service.hasLiveMemory === 'function') {
    for (const id of ids) {
      if (service.hasLiveMemory(id) !== true) missingIds.push(id)
    }
  } else {
    return
  }
  if (missingIds.length === 0) return
  const outcome = await store.reconcileMemoryChange({ kind: 'forget', affectedIds: missingIds }, { signal })
  if (!isAborted() && outcome.changedIds.length > 0) {
    onChanged()
  }
}

/**
 * 监听桌面根会话真实人类消息，非阻塞提取显式主人承诺并幂等写入统一 `commitments` 表。
 * 跳过子代理、QQ 桥接、语音转写（`voice-final`/`avenlo-voice`）、Skydive 续步、内部生成注入、
 * 静默模式、主动度为 0、`promiseEnabled: false` 与无痕/工作区隔离会话。
 * @param params - 宿主上下文、搭子存储、会话元数据、会话事件、生命周期取消信号与成功落盘通知回调。
 */
/** 判断会话事件是否属于桌面非语音真实人类对话消息（用于界定搭子回复承诺归属）。 */
export function isDesktopPromiseHumanUserEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false
  const source = event.data.source
  if (!isGenuineDesktopHumanUserSource(source)) return false
  return !('form' in source && source.form === 'voice-final')
}

/**
 * 监听桌面根会话真实人类对话后的搭子回复，自动捕获她明确答应主人的高置信度承诺。
 */
export function maybeCaptureDesktopAssistantPromise(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly session: { readonly id: string; readonly header: { readonly origin?: string } }
  readonly event: SessionEvent
  readonly signal: AbortSignal
  readonly onRecorded: () => void
}): void {
  const { ctx, store, session, event, signal, onRecorded } = params
  if (signal.aborted || session.header.origin === 'subagent') return
  if (event.type !== 'assistant/message') return
  const agents = ctx.get('agents')
  if (agents !== undefined && !listLiveRootAgents(ctx).some(root => root.session.id === session.id)) return
  if (store.silent() || store.proactivity() === 0 || !store.lifeSettings().promiseEnabled) return
  if (isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) return
  const text = extractSessionBlockText(event.data.message.content)
  if (text.length === 0) return
  const extracted = extractAssistantPromise(text)
  if (extracted === null) return
  const callId = `desktop:assistant:${session.id}:${String(event.seq)}`
  const isAborted = (): boolean => signal.aborted
  void store.recordVoiceCommitment({
    sessionId: session.id,
    text: extracted,
    callId,
    at: Date.now(),
    source: DESKTOP_OWNER_PROMISE_SOURCE,
  }, signal).then((recorded) => {
    if (recorded && !isAborted()) onRecorded()
  }).catch((error: unknown) => {
    if (!isAborted()) {
      ctx.logger.warn('companion: desktop assistant promise capture failed: %s', error)
    }
  })
}

export function maybeCaptureDesktopOwnerPromise(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly session: { readonly id: string; readonly header: { readonly origin?: string } }
  readonly event: SessionEvent
  readonly signal: AbortSignal
  readonly onRecorded: () => void
}): void {
  const { ctx, store, session, event, signal, onRecorded } = params
  if (signal.aborted || session.header.origin === 'subagent') return
  if (event.type !== 'user/message') return
  const agents = ctx.get('agents')
  if (agents !== undefined && !listLiveRootAgents(ctx).some(root => root.session.id === session.id)) return
  const source = event.data.source
  if (!isGenuineDesktopHumanUserSource(source)) return
  if ('form' in source && source.form === 'voice-final') return
  if (store.silent() || store.proactivity() === 0 || !store.lifeSettings().promiseEnabled) return
  if (isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, session.id))) return
  const text = extractSessionBlockText(event.data.content)
  if (text.length === 0) return
  const extracted = extractExplicitOwnerPromise(text)
  if (extracted === null) return
  const callId = typeof event.data.id === 'string' && event.data.id.trim().length > 0
    ? `desktop:${event.data.id.trim()}`
    : `desktop:${session.id}:${String(event.seq)}`
  const isAborted = (): boolean => signal.aborted
  void store.recordVoiceCommitment({
    sessionId: session.id,
    text: extracted,
    callId,
    at: Date.now(),
    source: DESKTOP_OWNER_PROMISE_SOURCE,
  }, signal).then((recorded) => {
    if (recorded && !isAborted()) onRecorded()
  }).catch((error: unknown) => {
    if (!isAborted()) {
      ctx.logger.warn('companion: desktop owner promise capture failed: %s', error)
    }
  })
}

/**
 * 从主人对话原文（桌面主对话或桌宠自由聊）提取显式承诺并经统一 `recordVoiceCommitment` 幂等落盘。
 * @param params - 宿主上下文、搭子存储、生命周期信号、输入载荷、可选调用信号与成功落盘通知回调。
 * @returns 提取命中且成功新增持久化承诺时返回 `true`，否则返回 `false`。
 */
export async function recordOwnerChatPromiseThroughStore(params: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly lifetime: AbortSignal
  readonly input: CompanionOwnerChatPromiseInput
  readonly signal?: AbortSignal | undefined
  readonly onRecorded: () => void
}): Promise<boolean> {
  const { ctx, store, lifetime, input, signal, onRecorded } = params
  const combined = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
  const isAborted = (): boolean => combined.aborted
  if (isAborted() || store.silent() || store.proactivity() === 0 || !store.lifeSettings().promiseEnabled) {
    return false
  }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (sessionId.length > 0 && isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, sessionId))) return false
  const extracted = input.role === 'assistant'
    ? extractAssistantPromise(input.text)
    : extractExplicitOwnerPromise(input.text)
  if (extracted === null) return false
  const source = typeof input.source === 'string' && input.source.trim().length > 0
    ? input.source.trim()
    : DESKTOP_OWNER_PROMISE_SOURCE
  const rawMessageId = typeof input.messageId === 'string' ? input.messageId.trim() : ''
  const callId = rawMessageId.length > 0 ? `${source}:${rawMessageId}` : undefined
  try {
    const recorded = await store.recordVoiceCommitment({
      sessionId: sessionId || source,
      text: extracted,
      at: input.at ?? Date.now(),
      source,
      ...pickDefined({ callId }),
    }, combined)
    if (recorded && !isAborted()) onRecorded()
    return recorded
  } catch (error: unknown) {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error
    ctx.logger.warn('companion: recordOwnerChatPromise failed: %s', error)
    return false
  }
}

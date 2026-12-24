/** `avenlo-companion` 宿主运行时辅助：隐私滤镜读取、启动期失效记忆证据对账、`pluginState` 离散结构门控与外部只读服务桥接。 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssembleContext, PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { bucketDesktopPulseMinutes, type ExpressionContextOptions } from './context.ts'
import { classifyMoodLevel } from './kv-cache-shield.ts'
import {
  readDesktopPulseService,
  readMemoryContextService,
  readMemoryDigestService,
  readVoiceProbeService,
} from './service-contracts.ts'
import { isRecord, readMemorySessionLens, type CompanionMemoryLens } from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionSnapshot } from './types.ts'

export { readMemorySessionLens, type CompanionMemoryLens }

/** 搭子全局 `pluginState` 允许写入的快照载荷联合类型。 */
export type CompanionPluginStatePayload = CompanionSnapshot | Omit<CompanionSnapshot, 'mood'>

/** `publish()` 可选发布控制参数（仅显式状态写入工具可强制同步连续值至 `pluginState`）。 */
export interface CompanionPublishOptions {
  readonly forcePluginState?: boolean
}

/** `plugin-state:current` 上下文名称与排序常量，供隐私隔离会话二次脱敏使用。 */
export const PLUGIN_STATE_CURRENT_CONTEXT_NAME = 'plugin-state:current'
export const PLUGIN_STATE_CURRENT_CONTEXT_ORDER = 220

/** 只读冻结的 `plugin-state:current` 影子装配种子。 */
export const PLUGIN_STATE_SHADOW_SEED: PromptAssembly = (() => {
  const seed: PromptAssembly = {
    sections: [],
    contexts: [{ name: PLUGIN_STATE_CURRENT_CONTEXT_NAME, text: '' }],
    tools: [],
    variables: {},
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

/** 创建带 60s TTL 与变更订阅自动失效的跨会话脱敏记忆条数只读读取器。 */
export function createSharedMemoryCountReader(ctx: Context): {
  read(now?: number): number
  invalidate(): void
  dispose(): void
} {
  let cached: { count: number; fetchedAt: number; serviceRef: unknown } | undefined
  let subscribedService: unknown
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
    subscribedService = undefined
  }

  const invalidate = (): void => {
    cached = undefined
  }

  return {
    read(now = Date.now()): number {
      const safeNow = Number.isFinite(now) ? now : Date.now()
      const service = readMemoryDigestService(ctx)
      if (service === undefined) {
        clearSubscription()
        cached = undefined
        return 0
      }
      if (service !== subscribedService) {
        clearSubscription()
        cached = undefined
        subscribedService = service
        if (typeof service.subscribe === 'function') {
          try {
            const unsub: unknown = service.subscribe(invalidate)
            if (typeof unsub === 'function') {
              unsubscribe = () => { (unsub as () => void)() }
            }
          } catch (subErr) {
            ctx.logger.debug('companion: shared memory digest subscribe skipped: %s', subErr)
          }
        }
      }
      if (
        cached !== undefined
        && cached.serviceRef === service
        && safeNow >= cached.fetchedAt
        && safeNow - cached.fetchedAt < SHARED_MEMORY_COUNT_TTL_MS
      ) {
        return cached.count
      }
      try {
        const items: unknown = service.getPetDigest(safeNow, { maxItems: 12 })
        const count = Array.isArray(items) ? items.length : 0
        cached = { count, fetchedAt: safeNow, serviceRef: service }
        return count
      } catch (memoryErr) {
        ctx.logger.debug('companion: shared memory digest read degraded: %s', memoryErr)
        return cached?.serviceRef === service ? cached.count : 0
      }
    },
    invalidate,
    dispose(): void {
      clearSubscription()
      cached = undefined
    },
  }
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

/** 判断当前会话隐私滤镜是否需要屏蔽跨会话个人成长、主观洞察、到期约定与跨会话生活记录（`'incognito'` 与 `'workspace'` 均隔离）。 */
export function isPersonalHistoryIsolatedLens(lens: CompanionMemoryLens): boolean {
  return lens === 'incognito' || lens === 'workspace'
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

function quantizeStep001(value: number): number {
  const rounded = Math.round(value * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

/**
 * 提取全局 `pluginState` 的离散语义结构骨架（剥离 `0.01` 连续浮点、事件毫秒时间戳与单调递增 `eventNo`），
 * 使微小的桌宠互动数值漂移与自然时间衰减绝不改写 `<current_plugin_state>` 击穿并发会话 KV-Cache。
 * @param payload - 待投影的全局状态载荷。
 * @returns 仅保留离散人设、开关、成长、离散心情档位与体感标签/提示的结构对象。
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
        tier: classifyMoodLevel(payload.mood, true),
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
 * 将投射至 `pluginState` 的模拟心情与生理数值量化到 `0.01` 步长，并过滤已由 `<companion_expression>` 独立投影的
 * `subjective_insight` 避免双写，不改动原始 Store 精确快照。
 * @param snapshot - `CompanionStore.snapshot()` 返回的已结算全局快照。
 * @returns 字段顺序保持不变、连续浮点已按 `0.01` 分桶的新快照副本。
 */
export function quantizeCompanionSnapshotForPluginState(snapshot: CompanionSnapshot): CompanionSnapshot {
  const dedupedGrowth = snapshot.growth.filter(item => item.stream !== 'subjective_insight')
  const quantizedMood: CompanionSnapshot['mood'] = {
    ...snapshot.mood,
    current: {
      energy: quantizeStep001(snapshot.mood.current.energy),
      warmth: quantizeStep001(snapshot.mood.current.warmth),
      calm: quantizeStep001(snapshot.mood.current.calm),
    },
  }
  if (snapshot.vitals === undefined) {
    return { ...snapshot, growth: dedupedGrowth, mood: quantizedMood }
  }
  return {
    ...snapshot,
    growth: dedupedGrowth,
    mood: quantizedMood,
    vitals: {
      ...snapshot.vitals,
      current: {
        hunger: quantizeStep001(snapshot.vitals.current.hunger),
        thirst: quantizeStep001(snapshot.vitals.current.thirst),
        sleepiness: quantizeStep001(snapshot.vitals.current.sleepiness),
      },
    },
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

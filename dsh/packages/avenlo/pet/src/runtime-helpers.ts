/** Internal Host runtime helpers for `avenlo-pet` (root-agent lookup, 0.4 plan-mode guard, and companion probes). */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { debugPetOptionalError } from './ephemeral-chat.ts'
import type { ProactiveLearningHighlight, ProactivePulseView } from './proactive-engine.ts'
import { readCompanionService } from './service-contracts.ts'
import { finiteNumber, isRecord, nonEmptyTrimmed, pickDefined } from './shared.ts'
import type { PetStore } from './store.ts'

const DESKTOP_PULSE_IDLE_CUTOFF_MS = 3 * 60_000

interface AgentListLike {
  list?(): readonly Agent[]
  get?(id: Agent['id']): Agent | undefined
}

/** Return all currently live root (non-subagent) agents from a 0.4 `AgentRegistry`. */
export function listLiveRootAgents(agents: AgentListLike | undefined): Agent[] {
  if (agents === undefined || typeof agents.list !== 'function') return []
  return agents.list().filter(agent => (agent.session as { header?: { origin?: string } } | undefined)?.header?.origin !== 'subagent')
}

/** Return whether `agent` is currently registered as a live root (non-subagent) agent. */
export function isLiveRootAgent(agents: AgentListLike | undefined, agent: Agent | undefined): agent is Agent {
  if (agents === undefined || agent === undefined) return false
  if ((agent.session as { header?: { origin?: string } } | undefined)?.header?.origin === 'subagent') return false
  if (typeof agents.get === 'function' && agents.get(agent.id) !== agent) return false
  if (typeof agents.list === 'function') return agents.list().includes(agent)
  return true
}

interface OptionalPlanModeService {
  get?(agent: Agent): { readonly active?: boolean; readonly pending?: boolean } | undefined
  isRestricted?(agent: Agent): boolean
}

interface OptionalAgentPresetsLookup {
  serviceFor?(agent: Agent, name: 'planMode'): unknown
}

function isPlanModeServiceRestricted(candidate: unknown, agent: Agent): boolean {
  if (!isRecord(candidate)) return false
  const plan: OptionalPlanModeService = candidate
  if (typeof plan.get === 'function') {
    const state: unknown = plan.get(agent)
    if (isRecord(state) && (state['active'] === true || state['pending'] === true)) return true
  }
  return typeof plan.isRestricted === 'function' && plan.isRestricted(agent)
}

function resolveContextPlanMode(ctx: Context, agent: Agent): unknown {
  const agentPresets = (ctx as { get?(key: string): unknown }).get?.('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scoped = agentPresets?.serviceFor?.(agent, 'planMode')
  if (scoped !== undefined) return scoped
  return (ctx as { get?(key: string): unknown }).get?.('planMode')
}

/**
 * 判断目标 Agent 当前是否处于只读计划模式（含 `active: true` 与待生效的 `pending: true`）。
 * 优先解析 Preset 隔离的 `agentPresets.serviceFor(agent, 'planMode')`，未命中隔离服务时再回退上下文 `planMode`。
 */
export function isAgentInReadOnlyPlanMode(ctx: Context, agent: Agent): boolean {
  const agentPresets = (agent.ctx as { get?(key: string): unknown }).get?.('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scopedFromAgent = agentPresets?.serviceFor?.(agent, 'planMode')
  if (scopedFromAgent !== undefined) return isPlanModeServiceRestricted(scopedFromAgent, agent)
  const hostPresets = (ctx as { get?(key: string): unknown }).get?.('agentPresets') as OptionalAgentPresetsLookup | undefined
  const scopedFromHost = hostPresets?.serviceFor?.(agent, 'planMode')
  if (scopedFromHost !== undefined) return isPlanModeServiceRestricted(scopedFromHost, agent)
  if (isPlanModeServiceRestricted(resolveContextPlanMode(agent.ctx, agent), agent)) return true
  return ctx !== agent.ctx && isPlanModeServiceRestricted(resolveContextPlanMode(ctx, agent), agent)
}

/**
 * 在只读计划模式（`active` 或 `pending`）下拦截桌宠写入/控制工具，拒绝副作用落盘或触发动作。
 */
export function assertNotInPlanMode(ctx: Context, agent: Agent, actionLabel: string): void {
  if (isAgentInReadOnlyPlanMode(ctx, agent)) {
    throw new Error(`pet (${actionLabel}): 当前处于只读计划模式（plan mode），已阻止修改操作，请退出计划模式后重试。`)
  }
}

export function logPetProbeFallback(ctx: Context, scope: string, error: unknown): void {
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    ctx.logger.warn('pet: unexpected %s fault (%s)', scope, error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    return
  }
  debugPetOptionalError(ctx, scope, error)
}

/**
 * 将 L0 桌面节奏感知状态平滑映射为桌宠陪工姿态；空闲、暂停、隐私盲区或未启用时返回 `null`。
 */
export function deriveDesktopPulseWorkPosture(
  pulse: Pick<ProactivePulseView, 'enabled' | 'paused' | 'category' | 'idleMs'>,
): { readonly state: 'working' | 'thinking'; readonly task: string } | null {
  if (!pulse.enabled || pulse.paused || pulse.idleMs >= DESKTOP_PULSE_IDLE_CUTOFF_MS) return null
  switch (pulse.category) {
    case 'coding':
      return { state: 'working', task: '陪你写代码' }
    case 'terminal':
      return { state: 'working', task: '陪你敲终端' }
    case 'docs':
      return { state: 'working', task: '陪你看文档' }
    case 'video':
      return { state: 'thinking', task: '陪你看视频' }
    default:
      return null
  }
}

/**
 * 轻量读取搭子基础愤怒度（`anger()`）与心情标签（`moodLabel()`）；缺失轻量接口时仅回退 `snapshot()`，绝不触发整月 `bodyOverview` 重算。
 */
export function readCompanionAngerSnapshot(ctx: Context, store: PetStore): {
  readonly anger?: number
  readonly moodLabel?: string
  readonly userSleeping?: boolean
} | undefined {
  const service = readCompanionService(ctx)
  const userSleeping = store.isUserSleeping()
  if (service === undefined) {
    return userSleeping ? { userSleeping: true } : undefined
  }
  try {
    let rawAnger = typeof service.anger === 'function' ? finiteNumber(service.anger()) : undefined
    let label = typeof service.moodLabel === 'function' ? nonEmptyTrimmed(service.moodLabel()) : undefined
    if ((rawAnger === undefined || typeof service.moodLabel !== 'function') && typeof service.snapshot === 'function') {
      const snap = service.snapshot()
      const snapRec = isRecord(snap) ? snap : undefined
      const rawMood = isRecord(snapRec?.mood) ? snapRec.mood : undefined
      label ??= nonEmptyTrimmed(rawMood?.label)
      rawAnger ??= finiteNumber(snapRec?.anger) ?? finiteNumber(rawMood?.anger)
    }
    if (label !== undefined) store.applyMoodLabel(undefined, label)
    return pickDefined({
      anger: rawAnger,
      moodLabel: label,
      userSleeping: userSleeping ? (true as const) : undefined,
    })
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'companion-anger-snapshot', error)
    return userSleeping ? { userSleeping: true } : undefined
  }
}

function normalizeLearningHighlightEntry(raw: unknown): ProactiveLearningHighlight | undefined {
  if (!isRecord(raw)) return undefined
  const kind = raw.kind
  if (kind !== 'confused' && kind !== 'aha' && kind !== 'explored') return undefined
  const topic = nonEmptyTrimmed(raw.topic)
  if (topic === undefined) return undefined
  return {
    topic,
    kind,
    ...pickDefined({ title: nonEmptyTrimmed(raw.title), at: finiteNumber(raw.at) }),
  }
}

/**
 * Safely read up to 6 recent interactive learning highlights (`confused`/`aha`/`explored`) from `avenloCompanion`.
 */
export function readCompanionLearningHighlights(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
): readonly ProactiveLearningHighlight[] {
  const service = readCompanionService(ctx)
  if (service === undefined) return []
  try {
    let rawList: unknown
    if (typeof service.learningHighlights === 'function') {
      rawList = service.learningHighlights()
    } else if (typeof service.recentLearningHighlights === 'function') {
      rawList = (service.recentLearningHighlights as () => unknown)()
    } else if (Array.isArray(service.recentLearningHighlights)) {
      rawList = service.recentLearningHighlights
    } else if (typeof service.lifeHeroSnapshot === 'function') {
      const hero = service.lifeHeroSnapshot(sessionId, nowMs)
      rawList = isRecord(hero) ? hero.recentLearningHighlights : undefined
    }
    const cleanSession = sessionId?.trim()
    if ((!Array.isArray(rawList) || rawList.length === 0) && cleanSession) {
      if (typeof service.learningTrailFor === 'function') {
        rawList = service.learningTrailFor(cleanSession, nowMs)
      } else if (typeof service.learningSignalFor === 'function') {
        const single: unknown = service.learningSignalFor(cleanSession, nowMs)
        rawList = single === undefined ? [] : [single]
      }
    }
    if (!Array.isArray(rawList)) return []
    const result: ProactiveLearningHighlight[] = []
    for (const entry of rawList) {
      const normalized = normalizeLearningHighlightEntry(entry)
      if (normalized !== undefined) result.push(normalized)
      if (result.length >= 6) break
    }
    return result
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'companion-learning-highlights', error)
    return []
  }
}

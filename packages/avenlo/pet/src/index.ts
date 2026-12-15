/** Host桌宠的单一生命周期：先收口持久操作，再撤回工具、Remote和自有域。 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { PetStore } from './store.ts'
import { TodoStore } from './todo-store.ts'
import { TodoReminderLeases } from './todo-reminder-lease.ts'
declare module '@deepseek-ai/cordis' {
  interface Context {
    avenloPetTodos: TodoStore
    /** Host 侧只读已核验桌宠输入来源服务（绑定 sessionId + messageId + requestId，纯内存零落盘）。 */
    avenloPetPresence: {
      verifiedPetTextForMessage?(sessionId: string, messageId: string): string | undefined
      isVerifiedPetMessage?(sessionId: string, messageId: string, requestId?: string): boolean
    }
  }
  interface Events {
    /**
     * Broadcast global panic silence state so pet proactive and ambient notices halt immediately.
     * @param silent - Effective global panic silence flag (`true` when panic mute engages).
     * @mode emit
     */
    'avenlo/panic-silent'(silent: boolean): void
    /**
     * Broadcast explicit companion silence toggle changes committed by the owner.
     * @param silent - Effective explicit silence flag (`true` when muted, `false` when unmuted).
     * @mode emit
     */
    'avenlo/silent-changed'(silent: boolean): void
    /**
     * Broadcast when an opt-in scheduled companion diary or dayplan commits cleanly.
     * @param info - Committed root Session identity and generated artifact kind.
     * @mode emit
     */
    'avenlo/companion-life-generated'(info: { sessionId: string; kind: 'diary' | 'dayplan' }): void
  }
}
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { readCompanionPersonaContext } from './ephemeral-chat.ts'
import { FlowBreakTracker } from './flow-break.ts'
import {
  InnerStateNoticeScheduler,
  ProactiveNoticeBudget,
  type AmbientAttentionGate,
  type InnerStateSnapshot,
} from './inner-state-notices.ts'
import {
  ProactiveEngine,
  VIBE_POLICIES,
  type PetMemoryDigestView,
  type ProactiveLearningHighlight,
  type ProactivePulseView,
} from './proactive-engine.ts'
import {
  resolveCompanionVoiceTier,
  type CompanionStyleVoiceInput,
  type CompanionVoiceTier,
} from './proactive-prompts.ts'
import { DesktopFileWatcher } from './desktop-watcher.ts'
import { PetFileOrganizer } from './file-organizer.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { PetUiRemote, readCompanionPosture } from './remote.ts'
import { desktopInteractionSettings, proactiveChatSettings } from './state.ts'
import { registerPetTools } from './tools.ts'
import { petWorkTransition, taskFromTodo, workTaskFromEvent } from './work.ts'
import type { Config } from './config.ts'
export { Config } from './config.ts'
export type * from './types.ts'
export { DesktopFileWatcher, type DesktopDiscoveryPayload } from './desktop-watcher.ts'
export {
  DEFAULT_PET_WAREHOUSE_DIR_NAME,
  PET_ORGANIZE_CATEGORIES,
  PetFileOrganizer,
  classifySniffedFile,
  defaultPetWarehouseDir,
  isRestrictedOrganizerPath,
  sniffLocalFile,
} from './file-organizer.ts'
export {
  MAX_ORGANIZE_USER_RULES,
  applyOrganizeUserRules,
  matchesOrganizeExclusion,
  normalizeOrganizeUserRules,
  sanitizeCategoryName,
} from './file-organizer-rules.ts'
export type {
  NormalizedOrganizeUserRules,
  OrganizeKeywordRule,
  OrganizeUserRuleMatch,
  PetOrganizePreviewItem,
  PetOrganizePreviewMoveItem,
  PetOrganizePreviewSkipItem,
  PetOrganizeSkipReason,
  PetOrganizeUserRules,
} from './file-organizer-rules.ts'
export { PetUiRemote } from './remote.ts'
export { extractPetChatReplyText } from './store.ts'
export { applyMoodLabel, isValidVibePreset, proactiveChatSettings, setVibePreset } from './state.ts'
export {
  HUNGER_THRESHOLD,
  InnerStateNoticeScheduler,
  ProactiveNoticeBudget,
  SLEEPINESS_THRESHOLD,
  THIRST_THRESHOLD,
} from './inner-state-notices.ts'
export type { AmbientAttentionGate, ProactiveFeedbackOutcome } from './inner-state-notices.ts'
export {
  ProactiveEngine,
  buildUnifiedProspectiveIntents,
  formatProspectiveIntentNote,
} from './proactive-engine.ts'
export { resolveCompanionVoiceTier } from './proactive-prompts.ts'
export type { CompanionStyleVoiceInput, CompanionVoiceTier } from './proactive-prompts.ts'
export type {
  PetMemoryDigestView,
  ProactiveCalibrationSnapshot,
  ProactiveDailyUsage,
  ProactiveEngineOptions,
  ProactiveLearningHighlight,
  ProactivePulseView,
  ProspectiveIntentInput,
  ProspectiveIntentItem,
  ProspectiveIntentSource,
  ProspectiveTriggerCue,
} from './proactive-engine.ts'
/** Cordis函数插件身份。 */
export const name = 'avenlo-pet'
/** 本包只依赖官方状态、Agent和工具服务。 */
export const inject = ['pluginState', 'agents', 'tools']

const DESKTOP_PULSE_WORK_KEY = 'avenlo-desktop-pulse'
const DESKTOP_PULSE_IDLE_CUTOFF_MS = 3 * 60_000

/**
 * 将 L0 桌面节奏感知状态平滑映射为桌宠陪工姿态；空闲、暂停、隐私盲区或未启用时返回 `null`。
 * @param pulse - 最新 L0 桌面节奏快照。
 * @returns 目标陪工状态与精简中文提示文案；无需陪工时返回 `null`。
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
function readCompanionProactivity(ctx: Context): number | undefined {
  const raw: unknown = ctx.get('avenloCompanion')
  if (typeof raw !== 'object' || raw === null || !('proactivity' in raw) || typeof raw.proactivity !== 'function') {
    return undefined
  }
  const value: unknown = raw.proactivity.call(raw)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function hasActiveVoiceCall(ctx: Context): boolean {
  const raw: unknown = ctx.get('avenloVoicePresence')
  if (typeof raw !== 'object' || raw === null || !('hasActiveCall' in raw) || typeof raw.hasActiveCall !== 'function') {
    return false
  }
  try {
    return raw.hasActiveCall.call(raw) === true
  } catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function readCompanionVoiceTier(ctx: Context): CompanionVoiceTier {
  const service = asRecord(ctx.get('avenloCompanion'))
  if (service === undefined || typeof service.snapshot !== 'function') return 'playful'
  try {
    const snap = asRecord(service.snapshot.call(service))
    const style = asRecord(asRecord(snap?.persona)?.style)
    if (style === undefined) return 'playful'
    const input: CompanionStyleVoiceInput = {
      ...(typeof style.playfulness === 'number' && Number.isFinite(style.playfulness) ? { playfulness: style.playfulness } : {}),
      ...(typeof style.cute === 'number' && Number.isFinite(style.cute) ? { cute: style.cute } : {}),
      ...(typeof style.sass === 'number' && Number.isFinite(style.sass) ? { sass: style.sass } : {}),
    }
    return resolveCompanionVoiceTier(input)
  } catch {
    return 'playful'
  }
}

function readAttentionGate(ctx: Context): AmbientAttentionGate | undefined {
  const raw = asRecord(ctx.get('avenloAttentionGate'))
  if (
    raw === undefined
    || typeof raw.canEmitAmbient !== 'function'
    || typeof raw.recordAmbientEmitted !== 'function'
  ) {
    return undefined
  }
  const canEmitFn = raw.canEmitAmbient
  const recordEmitFn = raw.recordAmbientEmitted
  const recordFeedbackFn = typeof raw.recordAmbientFeedback === 'function' ? raw.recordAmbientFeedback : undefined
  const supersedeIgnoredFn = typeof raw.supersedeAmbientIgnored === 'function' ? raw.supersedeAmbientIgnored : undefined
  const hydrateCalibrationFn = typeof raw.hydrateAmbientCalibration === 'function' ? raw.hydrateAmbientCalibration : undefined
  const getCalibrationFn = typeof raw.getAmbientCalibration === 'function' ? raw.getAmbientCalibration : undefined
  return {
    canEmitAmbient: (category, nowMs, options) => canEmitFn.call(raw, category, nowMs, options) === true,
    recordAmbientEmitted: (category, nowMs) => {
      recordEmitFn.call(raw, category, nowMs)
    },
    ...(recordFeedbackFn === undefined
      ? {}
      : {
        recordAmbientFeedback: (category, outcome, nowMs): unknown =>
          recordFeedbackFn.call(raw, category, outcome, nowMs),
      }),
    ...(supersedeIgnoredFn === undefined
      ? {}
      : {
        supersedeAmbientIgnored: (category, outcome, nowMs): unknown =>
          supersedeIgnoredFn.call(raw, category, outcome, nowMs),
      }),
    ...(hydrateCalibrationFn === undefined
      ? {}
      : {
        hydrateAmbientCalibration: (entries) => {
          hydrateCalibrationFn.call(raw, entries)
        },
      }),
    ...(getCalibrationFn === undefined
      ? {}
      : {
        getAmbientCalibration: (category) => {
          const snap = asRecord(getCalibrationFn.call(raw, category))
          if (
            snap !== undefined
            && typeof snap.cooldownMultiplier === 'number'
            && typeof snap.consecutiveNegative === 'number'
          ) {
            return {
              cooldownMultiplier: snap.cooldownMultiplier,
              consecutiveNegative: snap.consecutiveNegative,
            }
          }
          return undefined
        },
      }),
  }
}

function readCompanionInnerState(ctx: Context, store: PetStore): InnerStateSnapshot | undefined {
  const service = asRecord(ctx.get('avenloCompanion'))
  if (service === undefined || typeof service.snapshot !== 'function') return undefined
  try {
    const snap = asRecord(service.snapshot.call(service))
    const current = asRecord(asRecord(snap?.vitals)?.current)
    const hunger = current?.hunger
    const thirst = current?.thirst
    const sleepiness = current?.sleepiness
    const vitals = typeof hunger === 'number' && Number.isFinite(hunger)
      && typeof thirst === 'number' && Number.isFinite(thirst)
      && typeof sleepiness === 'number' && Number.isFinite(sleepiness)
      ? { hunger, thirst, sleepiness }
      : undefined
    let resting: 'awake' | 'nap' | 'sleep' | undefined
    if (typeof service.ambientNow === 'function') {
      const rawResting = asRecord(service.ambientNow.call(service))?.resting
      if (rawResting === 'awake' || rawResting === 'nap' || rawResting === 'sleep') {
        resting = rawResting
      }
    }
    const primaryRoot = ctx.agents.roots()[0]
    const sessionId = primaryRoot?.session.id ?? null
    const userSleeping = store.isUserSleeping()
    return {
      sessionId,
      ...(vitals === undefined ? {} : { vitals }),
      ...(resting === undefined ? {} : { resting }),
      ...(userSleeping ? { userSleeping: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 轻量读取搭子基础愤怒度（`anger()`）与心情标签（`moodLabel()`）；缺失轻量接口时仅回退 `snapshot()`，绝不触发整月 `bodyOverview` 重算。
 * @param ctx - Host Cordis 上下文。
 * @param store - 用于同步非空心情标签及读取用户入睡状态的桌宠 Store。
 * @returns 规范化后的搭子愤怒与心情快照，或不可用时的 `undefined`。
 */
export function readCompanionAngerSnapshot(ctx: Context, store: PetStore): {
  readonly anger?: number
  readonly moodLabel?: string
  readonly userSleeping?: boolean
} | undefined {
  const service = asRecord(ctx.get('avenloCompanion'))
  const userSleeping = store.isUserSleeping()
  if (service === undefined) {
    return userSleeping ? { userSleeping: true } : undefined
  }
  try {
    let rawAnger: number | undefined
    if (typeof service.anger === 'function') {
      const candidate: unknown = service.anger.call(service)
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        rawAnger = candidate
      }
    }
    let label: string | undefined
    if (typeof service.moodLabel === 'function') {
      const candidate: unknown = service.moodLabel.call(service)
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        label = candidate.trim()
      }
    }
    if (rawAnger === undefined || typeof service.moodLabel !== 'function') {
      const snap = typeof service.snapshot === 'function'
        ? asRecord(service.snapshot.call(service))
        : undefined
      const rawMood = asRecord(snap?.mood)
      if (label === undefined) {
        label = typeof rawMood?.label === 'string' && rawMood.label.trim().length > 0
          ? rawMood.label.trim()
          : undefined
      }
      if (rawAnger === undefined) {
        rawAnger = typeof snap?.anger === 'number' && Number.isFinite(snap.anger)
          ? snap.anger
          : typeof rawMood?.anger === 'number' && Number.isFinite(rawMood.anger)
            ? rawMood.anger
            : undefined
      }
    }
    if (label !== undefined) store.applyMoodLabel(undefined, label)
    return {
      ...(rawAnger === undefined ? {} : { anger: rawAnger }),
      ...(label === undefined ? {} : { moodLabel: label }),
      ...(userSleeping ? { userSleeping: true } : {}),
    }
  } catch {
    return userSleeping ? { userSleeping: true } : undefined
  }
}

function readDesktopPulseSnapshot(ctx: Context): ProactivePulseView | undefined {
  const pulse = asRecord(ctx.get('avenloDesktopPulse'))
  if (pulse === undefined || typeof pulse.current !== 'function') return undefined
  try {
    const snap = asRecord(pulse.current.call(pulse))
    if (snap === undefined || typeof snap.enabled !== 'boolean' || typeof snap.category !== 'string') return undefined
    return {
      enabled: snap.enabled,
      category: snap.category,
      paused: snap.paused === true,
      ...(typeof snap.pauseReason === 'string' ? { pauseReason: snap.pauseReason } : {}),
      ...(typeof snap.processTag === 'string' ? { processTag: snap.processTag } : {}),
      idleMs: typeof snap.idleMs === 'number' && Number.isFinite(snap.idleMs) ? snap.idleMs : 0,
      continuousCategoryMs: typeof snap.continuousCategoryMs === 'number' && Number.isFinite(snap.continuousCategoryMs)
        ? snap.continuousCategoryMs
        : 0,
      switchCount5m: typeof snap.switchCount5m === 'number' && Number.isFinite(snap.switchCount5m) ? snap.switchCount5m : 0,
      ideTerminalPingPong5m: typeof snap.ideTerminalPingPong5m === 'number' && Number.isFinite(snap.ideTerminalPingPong5m)
        ? snap.ideTerminalPingPong5m
        : 0,
      sampledAt: typeof snap.sampledAt === 'number' && Number.isFinite(snap.sampledAt) ? snap.sampledAt : Date.now(),
    }
  } catch {
    return undefined
  }
}

function readMemoryDigestSnapshot(ctx: Context, nowMs: number = Date.now()): PetMemoryDigestView | undefined {
  const digestService = asRecord(ctx.get('avenloMemoryDigest'))
  if (digestService === undefined || typeof digestService.getPetDigest !== 'function') return undefined
  try {
    const rawValue: unknown = digestService.getPetDigest.call(digestService, nowMs)
    if (Array.isArray(rawValue)) {
      const promises: string[] = []
      const recentTopics: string[] = []
      const openThreads: string[] = []
      const items: { id: string; kind?: string; text: string }[] = []
      for (const entry of rawValue) {
        const item = asRecord(entry)
        if (item === undefined) continue
        const text = typeof item.summary === 'string' && item.summary.trim().length > 0
          ? item.summary.trim()
          : typeof item.text === 'string' && item.text.trim().length > 0
            ? item.text.trim()
            : ''
        if (text.length === 0) continue
        const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : text
        const kind = typeof item.kind === 'string' && item.kind.trim().length > 0 ? item.kind.trim() : undefined
        if (items.length < 6) {
          items.push({ id, ...(kind === undefined ? {} : { kind }), text })
        }
        if (item.kind === 'promise' && promises.length < 4) promises.push(text)
        else if (item.kind === 'habit' && recentTopics.length < 4) recentTopics.push(text)
        else if (openThreads.length < 4) openThreads.push(text)
      }
      const summary = promises[0] ?? openThreads[0] ?? recentTopics[0]
      if (summary === undefined) return undefined
      return {
        summary,
        ...(recentTopics.length > 0 ? { recentTopics } : {}),
        ...(openThreads.length > 0 ? { openThreads } : {}),
        ...(promises.length > 0 ? { promises } : {}),
        ...(items.length > 0 ? { items } : {}),
      }
    }
    const raw = asRecord(rawValue)
    if (raw === undefined) return undefined
    const toStrings = (val: unknown): readonly string[] | undefined => {
      if (!Array.isArray(val)) return undefined
      const items = val.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      return items.length > 0 ? items.slice(0, 4) : undefined
    }
    const items = Array.isArray(raw.items)
      ? raw.items
        .map((entry) => {
          const item = asRecord(entry)
          if (item === undefined) return undefined
          const text = typeof item.summary === 'string' && item.summary.trim().length > 0
            ? item.summary.trim()
            : typeof item.text === 'string' && item.text.trim().length > 0
              ? item.text.trim()
              : ''
          if (!text) return undefined
          const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : text
          const kind = typeof item.kind === 'string' && item.kind.trim().length > 0 ? item.kind.trim() : undefined
          return { id, ...(kind === undefined ? {} : { kind }), text }
        })
        .filter((entry): entry is { id: string; kind?: string; text: string } => entry !== undefined)
        .slice(0, 6)
      : undefined
    const summary = typeof raw.summary === 'string' && raw.summary.trim().length > 0 ? raw.summary.trim() : undefined
    const moodHint = typeof raw.moodHint === 'string' && raw.moodHint.trim().length > 0 ? raw.moodHint.trim() : undefined
    const recentTopics = toStrings(raw.recentTopics)
    const openThreads = toStrings(raw.openThreads)
    const promises = toStrings(raw.promises)
    if (!summary && !moodHint && !recentTopics && !openThreads && !promises && (!items || items.length === 0)) return undefined
    return {
      ...(summary === undefined ? {} : { summary }),
      ...(moodHint === undefined ? {} : { moodHint }),
      ...(recentTopics === undefined ? {} : { recentTopics }),
      ...(openThreads === undefined ? {} : { openThreads }),
      ...(promises === undefined ? {} : { promises }),
      ...(items === undefined || items.length === 0 ? {} : { items }),
    }
  } catch {
    return undefined
  }
}

function normalizeLearningHighlightEntry(raw: unknown): ProactiveLearningHighlight | undefined {
  const item = asRecord(raw)
  if (item === undefined) return undefined
  const kind = item.kind
  if (kind !== 'confused' && kind !== 'aha' && kind !== 'explored') return undefined
  const topic = typeof item.topic === 'string' ? item.topic.trim() : ''
  if (!topic) return undefined
  const title = typeof item.title === 'string' && item.title.trim().length > 0 ? item.title.trim() : undefined
  const at = typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : undefined
  return {
    topic,
    kind,
    ...(title === undefined ? {} : { title }),
    ...(at === undefined ? {} : { at }),
  }
}

/**
 * Safely read up to 6 recent interactive learning highlights (`confused`/`aha`/`explored`) from `avenloCompanion`.
 * @param ctx - Host Cordis context.
 * @param sessionId - Optional root session identifier for session-scoped fallback trails.
 * @param nowMs - Evaluation timestamp in Unix milliseconds.
 * @returns Normalized list of recent learning highlights, or an empty array when unavailable.
 */
export function readCompanionLearningHighlights(
  ctx: Context,
  sessionId?: string,
  nowMs = Date.now(),
): readonly ProactiveLearningHighlight[] {
  const service = asRecord(ctx.get('avenloCompanion'))
  if (service === undefined) return []
  try {
    let rawList: unknown
    if (typeof service.learningHighlights === 'function') {
      rawList = service.learningHighlights.call(service)
    } else if (typeof service.recentLearningHighlights === 'function') {
      rawList = service.recentLearningHighlights.call(service)
    } else if (Array.isArray(service.recentLearningHighlights)) {
      rawList = service.recentLearningHighlights
    } else if (typeof service.lifeHeroSnapshot === 'function') {
      rawList = asRecord(service.lifeHeroSnapshot.call(service, sessionId, nowMs))?.recentLearningHighlights
    }
    const cleanSession = sessionId?.trim()
    if ((!Array.isArray(rawList) || rawList.length === 0) && cleanSession) {
      if (typeof service.learningTrailFor === 'function') {
        rawList = service.learningTrailFor.call(service, cleanSession, nowMs)
      } else if (typeof service.learningSignalFor === 'function') {
        const single: unknown = service.learningSignalFor.call(service, cleanSession, nowMs)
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
  } catch {
    return []
  }
}

/**
 * @param ctx Host插件fiber。
 * @param config 有界部署配置。
 * @returns 已打开Store、状态域和真实根工具。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  // 同一effect中的资源逆序串行释放；独立fiber effects会并发卸载，不能承担提交收口顺序。
  await ctx.effect(async () => {
    const lifetime = new AbortController()
    let feedbackWriteQueue: Promise<void> = Promise.resolve()
    const flushFeedbackWrites = async (): Promise<void> => {
      for (;;) {
        const current = feedbackWriteQueue
        await current
        if (current === feedbackWriteQueue) break
      }
    }
    const store = await PetStore.open(dshHomePath('avenlo', 'pet', 'pet.json'), config)
    ctx.effect(() => async () => {
      lifetime.abort(new Error('pet plugin disposed'))
      await flushFeedbackWrites()
      await store.close()
    })
    const domain = ctx.pluginState.register('avenlo-pet', { scope: { kind: 'global' }, maxBytes: store.limits.maxSnapshotBytes, rootsOnly: true })
    let lastJson: string | undefined
    const publish = () => {
      if (lifetime.signal.aborted || ctx.fiber.uid === null) return
      // 只发布有界集合摘要；逐宠完整视图通过工具和owner流读取。
      const nextJson = JSON.stringify(store.cachedCollectionView())
      if (nextJson === lastJson) return
      lastJson = nextJson
      const value: unknown = JSON.parse(nextJson)
      domain.write(value as Parameters<DomainHandle['write']>[0])
    }
    publish(); ctx.effect(() => store.subscribe(publish))
    const todos = new TodoStore(dshHomePath('avenlo', 'pet', 'todos.json'))
    ctx.provide('avenloPetTodos', todos)
    ctx.provide('avenloPetPresence', {
      verifiedPetTextForMessage: (sessionId: string, messageId: string) =>
        store.verifiedPetTextForMessage(sessionId, messageId),
      isVerifiedPetMessage: (sessionId: string, messageId: string, requestId?: string) =>
        store.isVerifiedPetMessage(sessionId, messageId, requestId),
    })
    let panicSilent = false
    const allRootsIdle = () => ctx.agents.roots().every(
      agent => agent.status === 'idle' && agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0,
    )
    const resolveActivePetView = () => {
      try {
        return store.view()
      } catch {
        const firstId = store.cachedCollectionView().pets[0]?.petId
        return firstId === undefined ? undefined : store.viewFor(firstId)
      }
    }
    const proactiveBudget = new ProactiveNoticeBudget({
      minGapMs: 5 * 60_000,
      maxDailyNotices: () => {
        const profile = resolveActivePetView()?.profile
        const preset = profile === undefined ? 'normal-buddy' : proactiveChatSettings(profile).vibePreset
        return VIBE_POLICIES[preset].healthyDailyCap
      },
    })
    const resolvePrimaryRootAgent = (): Agent | undefined => {
      const roots = ctx.agents.roots()
      if (roots.length === 0) return undefined
      const bound = resolveActivePetView()?.boundSessionId ?? null
      if (bound !== null) {
        const matched = roots.find(agent => agent.session.id === bound)
        if (matched !== undefined) return matched
      }
      return roots[0]
    }
    const readAmbientNowView = (): {
      readonly activity?: string
      readonly summary?: string
      readonly resting?: string
      readonly duePromises?: readonly (string | { readonly id?: string; readonly text: string; readonly targetDate?: string })[]
    } | undefined => {
      const service = asRecord(ctx.get('avenloCompanion'))
      if (service === undefined || typeof service.ambientNow !== 'function') return undefined
      try {
        const raw = asRecord(service.ambientNow.call(service))
        if (raw === undefined) return undefined
        const activity = typeof raw.activity === 'string' && raw.activity.trim().length > 0 ? raw.activity.trim() : undefined
        const summary = typeof raw.summary === 'string' && raw.summary.trim().length > 0 ? raw.summary.trim() : undefined
        const resting = typeof raw.resting === 'string' && raw.resting.trim().length > 0 ? raw.resting.trim() : undefined
        const duePromises: (string | { readonly id?: string; readonly text: string; readonly targetDate?: string })[] = []
        if (Array.isArray(raw.duePromises)) {
          for (const entry of raw.duePromises) {
            if (typeof entry === 'string' && entry.trim().length > 0) {
              duePromises.push(entry.replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 64))
            } else {
              const rec = asRecord(entry)
              const id = typeof rec?.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim().slice(0, 80) : undefined
              const text = typeof rec?.text === 'string'
                ? rec.text.replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 44)
                : ''
              const targetDate = typeof rec?.targetDate === 'string'
                ? rec.targetDate.replaceAll(/[\x00-\x1f\x7f]/gu, '').trim().slice(0, 16)
                : ''
              if (text.length > 0) {
                duePromises.push({
                  ...(id === undefined ? {} : { id }),
                  text,
                  ...(targetDate.length > 0 ? { targetDate } : {}),
                })
              }
            }
            if (duePromises.length >= 4) break
          }
        }
        if (activity === undefined && summary === undefined && resting === undefined && duePromises.length === 0) return undefined
        return {
          ...(activity === undefined ? {} : { activity }),
          ...(summary === undefined ? {} : { summary }),
          ...(resting === undefined ? {} : { resting }),
          ...(duePromises.length === 0 ? {} : { duePromises }),
        }
      } catch {
        return undefined
      }
    }
    const feedbackStatePath = dshHomePath('avenlo', 'pet', 'proactive-feedback.json')
    let initialFeedbackState: import('./proactive-engine.ts').ProactiveFeedbackState | undefined
    if (existsSync(feedbackStatePath)) {
      try {
        const rawFeedback: unknown = JSON.parse(await readFile(feedbackStatePath, 'utf8'))
        const doc = asRecord(rawFeedback)
        if (doc?.version === 1 && Array.isArray(doc.calibration) && Array.isArray(doc.retiredIntentIds)) {
          const calibration = doc.calibration
            .map(item => asRecord(item))
            .filter((item): item is Record<string, unknown> => item !== undefined && typeof item.kind === 'string' && typeof item.cooldownMultiplier === 'number')
            .map(item => ({
              kind: item.kind as string,
              cooldownMultiplier: item.cooldownMultiplier as number,
              consecutiveNegative: typeof item.consecutiveNegative === 'number' ? item.consecutiveNegative : 0,
              positiveStreak: typeof item.positiveStreak === 'number' ? item.positiveStreak : 0,
              replied: typeof item.replied === 'number' ? item.replied : 0,
              dismissed: typeof item.dismissed === 'number' ? item.dismissed : 0,
              ignored: typeof item.ignored === 'number' ? item.ignored : 0,
              silencedAfter: typeof item.silencedAfter === 'number' ? item.silencedAfter : 0,
              ...(typeof item.lastFeedbackAt === 'number' && Number.isFinite(item.lastFeedbackAt) ? { lastFeedbackAt: item.lastFeedbackAt } : {}),
            }))
          const retiredIntentIds = doc.retiredIntentIds.filter((entry): entry is string => typeof entry === 'string')
          initialFeedbackState = { version: 1, calibration, retiredIntentIds }
        }
      } catch {
        /* Missing or damaged derived feedback calibration file starts fresh. */
      }
    }
    const proactiveEngine = new ProactiveEngine({
      ctx,
      budget: proactiveBudget,
      attentionGate: () => readAttentionGate(ctx),
      voiceTier: () => readCompanionVoiceTier(ctx),
      readProfile: () => resolveActivePetView()?.profile,
      allRootsIdle,
      resolveRootAgent: resolvePrimaryRootAgent,
      isSilent: () => readCompanionPosture(ctx).silent,
      isPanicSilent: () => panicSilent,
      hasActiveCall: () => hasActiveVoiceCall(ctx),
      readProactivity: () => readCompanionProactivity(ctx),
      readDesktopPulse: () => readDesktopPulseSnapshot(ctx),
      readPersonaContext: (sessionId, nowMs) => readCompanionPersonaContext(ctx, sessionId, nowMs),
      readCompanionSnapshot: () => readCompanionAngerSnapshot(ctx, store),
      readMemoryDigest: () => readMemoryDigestSnapshot(ctx),
      readSurfacedDigestIds: () => store.readSurfacedDigestIds(),
      markDigestSurfaced: (id, atMs) => {
        void store.recordSurfacedDigest(id, atMs).catch(() => undefined)
      },
      readAmbientNow: readAmbientNowView,
      readUpcomingTodos: () => todos.cachedUpcoming(4),
      readLearningHighlights: (sessionId, nowMs) => readCompanionLearningHighlights(ctx, sessionId, nowMs),
      pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
      clearNotices: () => { store.clearSilentNotices() },
      ...(initialFeedbackState === undefined ? {} : { initialFeedbackState }),
      onFeedbackStateChanged: (nextState) => {
        if (lifetime.signal.aborted) return
        const serialized = `${JSON.stringify(nextState, null, 2)}\n`
        feedbackWriteQueue = feedbackWriteQueue
          .then(async () => {
            await mkdir(dirname(feedbackStatePath), { recursive: true, mode: 0o700 })
            await withFileLock(
              feedbackStatePath,
              () => writeFileAtomic(feedbackStatePath, serialized, { mode: 0o600, dirMode: 0o700 }),
              { waitMs: 5_000 },
            )
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`pet: failed to persist proactive feedback state: ${error instanceof Error ? error.message : String(error)}`)
          })
      },
    })
    const organizer = new PetFileOrganizer({
      dbPath: dshHomePath('avenlo', 'pet', 'organizer.sqlite'),
    })
    ctx.effect(() => () => { organizer.close() })
    const desktopWatcher = new DesktopFileWatcher({
      onFileDiscovered: (discovery) => {
        if (lifetime.signal.aborted || panicSilent) return
        if (readCompanionPosture(ctx).silent || hasActiveVoiceCall(ctx)) return
        const activePet = resolveActivePetView()
        if (!activePet?.enabled || !desktopInteractionSettings(activePet.profile).desktopWatchEnabled) return
        const targetSession = resolvePrimaryRootAgent()?.session.id ?? null
        const clippedName = discovery.name.length > 96 ? `${discovery.name.slice(0, 95)}…` : discovery.name
        const askDraft = `桌面上刚新增了「${clippedName}」，帮我看看这是什么文件以及怎么处理比较合适？`
        const actions = [
          ...(discovery.path.length <= 512
            ? [{
              id: 'organize-file' as const,
              label: '帮我归档',
              primary: true,
              draft: discovery.path,
            }]
            : []),
          {
            id: 'ask-file' as const,
            label: '聊聊文件',
            draft: askDraft.slice(0, 512),
            ...(targetSession === null ? {} : { sessionId: targetSession }),
          },
          {
            id: 'dismiss' as const,
            label: '先不管',
          },
        ] as const
        const teaser = discovery.quip !== undefined && discovery.quip.length > 0
          ? discovery.quip
          : discovery.reason.length > 0
            ? `${clippedName}（${discovery.reason}），要我帮收进「${discovery.category}」吗？`
            : `桌面上刚落了个「${clippedName}」，看着像${discovery.category}，要顺手归档吗？`
        const imageName = (discovery.reason.includes('空白') || discovery.quip !== undefined)
          && Object.hasOwn(MEME_DESCRIPTIONS, '吃白饭的大肥鱼')
          ? '吃白饭的大肥鱼'
          : Object.hasOwn(MEME_DESCRIPTIONS, 'Ciallo')
            ? 'Ciallo'
            : undefined
        store.pushSilentNotice(targetSession, teaser, 14_000, {
          noticeId: `desktop-watch-${randomUUID().slice(0, 12)}`,
          actions,
          priority: 'interactive',
          ...(imageName === undefined ? {} : { imageName }),
          ...(discovery.iconDip === undefined ? {} : { walkTarget: discovery.iconDip }),
        })
      },
    })
    const syncDesktopWatcher = () => {
      const cached = store.cachedDesktopInteraction()
      const want = Boolean(
        !panicSilent
        && !readCompanionPosture(ctx).silent
        && cached?.enabled
        && cached.config.desktopWatchEnabled,
      )
      void desktopWatcher.setEnabled(want).catch(() => {})
    }
    const deferredBootTimers = new Set<ReturnType<typeof setTimeout>>()
    const scheduleDeferredPostBoot = (task: () => void): void => {
      if (lifetime.signal.aborted) return
      const timer = setTimeout(() => {
        deferredBootTimers.delete(timer)
        if (!lifetime.signal.aborted) task()
      }, 0)
      timer.unref()
      deferredBootTimers.add(timer)
    }
    ctx.effect(() => () => {
      for (const timer of deferredBootTimers) clearTimeout(timer)
      deferredBootTimers.clear()
    }, 'pet deferred boot timers')
    scheduleDeferredPostBoot(() => { syncDesktopWatcher() })
    new PetUiRemote(
      ctx,
      store,
      lifetime.signal,
      todos,
      new TodoReminderLeases(dshHomePath('avenlo', 'pet', 'todo-reminder-leases.json'), todos),
      proactiveEngine,
      organizer,
      () => { syncDesktopWatcher() },
    )
    ctx.effect(() => {
      const unsubStore = store.subscribe(() => { syncDesktopWatcher() })
      const claimed = ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => { store.observeWhisperClaim(agent, message, turn) }, { global: true })
      const discarded = ctx.on('agent/inbox/discarded', ({ agent, message }) => { store.observeWhisperDiscard(agent, message) }, { global: true })
      return () => { unsubStore(); claimed(); discarded() }
    }, 'pet whisper attribution')
    ctx.effect(() => {
      const flowBreak = new FlowBreakTracker({
        allRootsIdle,
        budget: proactiveBudget,
        attentionGate: () => readAttentionGate(ctx),
        pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
        isSilent: () => readCompanionPosture(ctx).silent,
        isPanicSilent: () => panicSilent,
        hasActiveCall: () => hasActiveVoiceCall(ctx),
        proactivity: () => readCompanionProactivity(ctx),
      })
      const innerStateNotices = new InnerStateNoticeScheduler({
        budget: proactiveBudget,
        attentionGate: () => readAttentionGate(ctx),
        voiceTier: () => readCompanionVoiceTier(ctx),
        quickChatActions: true,
        allRootsIdle,
        isSilent: () => readCompanionPosture(ctx).silent,
        isPanicSilent: () => panicSilent,
        proactivity: () => readCompanionProactivity(ctx),
        hasActiveCall: () => hasActiveVoiceCall(ctx),
        readCompanionState: () => readCompanionInnerState(ctx, store),
        pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
        clearNotices: () => { store.clearSilentNotices() },
      })
      let lastDesktopPulseSnapshot: ProactivePulseView | undefined
      let appliedDesktopPulseKey: string | null = null
      const clearDesktopPulsePosture = () => {
        if (appliedDesktopPulseKey === null) return
        appliedDesktopPulseKey = null
        store.clearWork(DESKTOP_PULSE_WORK_KEY)
      }
      const syncDesktopPulsePosture = (pulse: ProactivePulseView | undefined = lastDesktopPulseSnapshot) => {
        if (lifetime.signal.aborted) return
        if (panicSilent || readCompanionPosture(ctx).silent || !allRootsIdle()) {
          clearDesktopPulsePosture()
          return
        }
        const next = pulse === undefined ? null : deriveDesktopPulseWorkPosture(pulse)
        if (next === null) {
          clearDesktopPulsePosture()
          return
        }
        const nextKey = `${next.state}:${next.task}`
        if (appliedDesktopPulseKey === nextKey) return
        appliedDesktopPulseKey = nextKey
        store.setWork(DESKTOP_PULSE_WORK_KEY, next.state, next.task)
      }
      void ctx.inject(['avenloDesktopPulse'], (pulseCtx) => {
        const rawService: unknown = pulseCtx.get('avenloDesktopPulse')
        if (typeof rawService !== 'object' || rawService === null) return
        const pulseObj = rawService as {
          isEnabled?(): boolean
          subscribe?(listener: (snap: unknown) => void): (() => void) | void
        }
        // Authoritative L0 enabled state lives in observation's persisted settings-store; never override it from pet.json on startup.
        const initialPulse = readDesktopPulseSnapshot(ctx)
        if (initialPulse !== undefined) {
          lastDesktopPulseSnapshot = initialPulse
          syncDesktopPulsePosture(initialPulse)
        }
        if (typeof pulseObj.subscribe === 'function') {
          const unsubscribe = pulseObj.subscribe((rawSnap: unknown) => {
            if (lifetime.signal.aborted) return
            const pulse = readDesktopPulseSnapshot(ctx) ?? (asRecord(rawSnap) as ProactivePulseView | undefined)
            if (pulse === undefined || typeof pulse.enabled !== 'boolean') return
            lastDesktopPulseSnapshot = pulse
            const rootSid = resolvePrimaryRootAgent()?.session.id ?? null
            flowBreak.observeDesktopPulse(pulse, rootSid)
            proactiveEngine.onDesktopPulse(pulse)
            syncDesktopPulsePosture(pulse)
          })
          if (typeof unsubscribe === 'function') {
            pulseCtx.effect(() => () => {
              unsubscribe()
              lastDesktopPulseSnapshot = undefined
              clearDesktopPulsePosture()
            })
          }
        }
      })
      void ctx.inject(['avenloMemoryDigest'], (digestCtx) => {
        const rawService: unknown = digestCtx.get('avenloMemoryDigest')
        if (typeof rawService !== 'object' || rawService === null) return
        const digestObj = rawService as {
          subscribe?(listener: () => void): (() => void) | void
        }
        if (!lifetime.signal.aborted) {
          scheduleDeferredPostBoot(() => { void proactiveEngine.evaluateTick() })
        }
        if (typeof digestObj.subscribe === 'function') {
          const unsubscribe = digestObj.subscribe(() => {
            if (!lifetime.signal.aborted) void proactiveEngine.evaluateTick()
          })
          if (typeof unsubscribe === 'function') {
            digestCtx.effect(() => () => { unsubscribe() })
          }
        }
      })
      void ctx.inject(['avenloCompanion'], (compCtx) => {
        if (!lifetime.signal.aborted) {
          proactiveEngine.syncCalibrationToAttentionGate()
        }
        const persistedVibe = resolveActivePetView()?.profile.proactiveChat?.vibePreset
        if (persistedVibe === undefined || lifetime.signal.aborted) return
        scheduleDeferredPostBoot(() => {
          const compSvc = asRecord(compCtx.get('avenloCompanion'))
          if (compSvc !== undefined && typeof compSvc.setVibePreset === 'function') {
            void Promise.resolve(compSvc.setVibePreset.call(
              compSvc,
              persistedVibe,
              lifetime.signal,
              { preserveSilent: true },
            )).catch(() => {})
            return
          }
          if (readCompanionPosture(ctx).silent && persistedVibe !== 'focus-silent') return
          const compUi = asRecord(compCtx.get('avenloCompanionUi'))
          if (compUi !== undefined && typeof compUi.setVibePreset === 'function') {
            void Promise.resolve(compUi.setVibePreset.call(compUi, persistedVibe, lifetime.signal)).catch(() => {})
          }
        })
      })
      const offLife = ctx.on('avenlo/companion-life-generated', (info) => {
        if (lifetime.signal.aborted) return
        innerStateNotices.onLifeGenerated(info)
      }, { global: true })
      const offPanic = ctx.on('avenlo/panic-silent', (silent) => {
        panicSilent = silent
        if (silent) {
          flowBreak.abortPending()
          clearDesktopPulsePosture()
        } else {
          syncDesktopPulsePosture()
        }
        innerStateNotices.onPanicSilent(silent)
        proactiveEngine.onPanicSilent(silent)
        syncDesktopWatcher()
      }, { global: true })
      const offSilent = ctx.on('avenlo/silent-changed', (silent) => {
        if (silent) {
          flowBreak.abortPending()
          clearDesktopPulsePosture()
        } else {
          panicSilent = false
          syncDesktopPulsePosture()
        }
        innerStateNotices.onSilentChanged(silent)
        proactiveEngine.onSilentChanged(silent)
        syncDesktopWatcher()
      }, { global: true })
      const off = ctx.on('session/event', (session: unknown, event: unknown) => {
        if (lifetime.signal.aborted) return
        store.observeWhisperSessionEvent(session as Session, event as SessionEvent)
        const header = (session as { header?: { id?: unknown; displayTitle?: unknown; title?: unknown }; id?: unknown } | null)?.header
        const id = header?.id ?? (session as { id?: unknown } | null)?.id
        if (typeof id !== 'string' || !ctx.agents.roots().some(agent => agent.session.id === id)) return
        const rawTitle = typeof header?.displayTitle === 'string' && header.displayTitle.trim().length > 0
          ? header.displayTitle.trim()
          : typeof header?.title === 'string' && header.title.trim().length > 0
            ? header.title.trim()
            : undefined
        store.observeChatSessionEvent(session as Session, event as SessionEvent)
        flowBreak.observe(brandString<SessionId>(id), event)
        const eventType = (event as { type?: unknown } | null)?.type
        if (eventType === 'turn/start') {
          proactiveEngine.onTurnStart()
        }
        if (eventType === 'user/message') {
          const msgSource = asRecord(asRecord((event as { data?: unknown } | null)?.data)?.source)
          const sourceKind = msgSource?.kind
          if (sourceKind === undefined || sourceKind === 'user' || sourceKind === 'avenlo-pet' || sourceKind === 'avenlo-voice') {
            proactiveEngine.recordUserActivity()
          }
        }
        if (eventType === 'turn/end') {
          innerStateNotices.onRootTurnSettled()
        }
        if (eventType === 'todo/write') {
          store.setWorkTask(id, taskFromTodo(event))
          return
        }
        const state = petWorkTransition(event)
        if (state === undefined) return
        if (state !== null && state !== 'success') {
          clearDesktopPulsePosture()
        }
        store.setWork(id, state, workTaskFromEvent(event), rawTitle)
      }, { global: true })
      return () => {
        clearDesktopPulsePosture()
        desktopWatcher.dispose()
        off()
        offLife()
        offPanic()
        offSilent()
        flowBreak.dispose()
        innerStateNotices.dispose()
        proactiveEngine.dispose()
      }
    }, 'pet session work status')
    const installed = new Map<Agent, ReturnType<Context['inject']>>()
    const install = async (agent: Agent) => {
      if (!ctx.agents.roots().includes(agent) || installed.has(agent)) return
      const fiber = agent.ctx.inject(['tools'], (owner) => {
        owner.fiber.assertActive()
        lifetime.signal.throwIfAborted()
        registerPetTools(owner, agent, store, lifetime.signal)
      })
      installed.set(agent, fiber)
      await fiber
    }
    ctx.on('agent/created', async ({ agent }) => { await install(agent) })
    const retiring = new Set<Promise<void>>()
    const offSessionDisposed = ctx.on('session/disposed', (session: unknown) => {
      const id = (session as { id?: unknown } | null)?.id
      if (typeof id === 'string' && id.length > 0) {
        store.clearVerifiedPetSession(id)
      }
    })
    ctx.on('agent/disposed', ({ agent }) => {
      store.observeWhisperAgentDisposed(agent)
      store.clearWork(agent.session.id)
      if (ctx.get('sessions')?.get(agent.session.id) === undefined) {
        store.clearVerifiedPetSession(agent.session.id)
      }
      const fiber = installed.get(agent)
      installed.delete(agent)
      if (fiber === undefined) return
      const task: Promise<void> = Promise.resolve(fiber.dispose())
        .catch((error: unknown) => { ctx.logger.error(error) })
        .finally(() => { retiring.delete(task) })
      retiring.add(task)
    })
    const shutdown = async () => {
      offSessionDisposed()
      lifetime.abort(new Error('pet plugin disposed'))
      await flushFeedbackWrites()
      await store.close()
      const fibers = [...installed.values()]; installed.clear()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
      while (retiring.size > 0) await Promise.all([...retiring])
    }
    for (const agent of ctx.agents.list()) await install(agent)
    return shutdown
  }, 'pet owner lifecycle')
}

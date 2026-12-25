/** Host桌宠的单一生命周期：先收口持久操作，再撤回工具、Remote和自有域。 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-plugin-state'
import type { DomainHandle } from '@deepseek-ai/dsh-plugin-state'
import type {} from '@deepseek-ai/dsh-tools'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { openPetCoreDb } from './core-db-client.ts'
import {
  debugPetOptionalError, isIncognitoPetSession, readCompanionPersonaContext, readPetSessionMemoryLens,
} from './ephemeral-chat.ts'
import { hasActiveVoiceCall } from './remote-whisper.ts'
import {
  readAttentionArbiterPort, readCompanionService, readCompanionUiService, readCoreDbPort,
  readDesktopPulseService, readMemoryDigestService, type FocusSignalInput,
} from './service-contracts.ts'
import { PetStore } from './store.ts'
import { projectPluginStateCollectionView } from './store-runtime-views.ts'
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
import { wrapAttentionGateService } from './ambient-replan-dispatcher.ts'
import { createPetProactiveDeliveryBridge } from './proactive-delivery-bridge.ts'
import { parseProactiveFeedbackStateJson } from './proactive-replan-bridge.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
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
import { WindowsDesktopEnvironment } from './windows-known-folders.ts'
import { MEME_DESCRIPTIONS } from './meme-descriptions.ts'
import { PetUiRemote, readCompanionPosture } from './remote.ts'
import { desktopInteractionSettings, proactiveChatSettings } from './state.ts'
import { collapseWhitespace, finiteNumber, isRecord, nonEmptyTrimmed, pickDefined } from './shared.ts'
import { registerPetTools } from './tools.ts'
import { petWorkTransition, taskFromTodo, workTaskFromEvent } from './work.ts'
import type { Config } from './config.ts'
export { Config } from './config.ts'
export type * from './types.ts'
export { buildFileOrganizePreview, previewOrganizeItems } from './organizer-preview.ts'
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
export { resolveCompanionVoiceTier, type CompanionStyleVoiceInput, type CompanionVoiceTier } from './proactive-prompts.ts'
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
  const service = readCompanionService(ctx)
  if (typeof service?.proactivity !== 'function') return undefined
  const value: unknown = service.proactivity()
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function logPetProbeFallback(ctx: Context, scope: string, error: unknown): void {
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    ctx.logger.warn('pet: unexpected %s fault (%s)', scope, error instanceof Error ? `${error.name}: ${error.message}` : String(error))
    return
  }
  debugPetOptionalError(ctx, scope, error)
}

function readCompanionVoiceTier(ctx: Context): CompanionVoiceTier {
  const service = readCompanionService(ctx)
  if (typeof service?.snapshot !== 'function') return 'playful'
  try {
    const rawSnap = service.snapshot()
    const snap = isRecord(rawSnap) ? rawSnap : undefined
    const persona = isRecord(snap?.persona) ? snap.persona : undefined
    const style = isRecord(persona?.style) ? persona.style : undefined
    if (style === undefined) return 'playful'
    const input: CompanionStyleVoiceInput = pickDefined({
      playfulness: finiteNumber(style.playfulness),
      cute: finiteNumber(style.cute),
    })
    return resolveCompanionVoiceTier(input)
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'companion-voice-tier', error)
    return 'playful'
  }
}

function readAttentionArbiter(ctx: Context): AmbientAttentionGate | undefined {
  return wrapAttentionGateService(readAttentionArbiterPort(ctx))
}

function syncArbiterFocusSignal(ctx: Context, signal: FocusSignalInput): void {
  try { readAttentionArbiter(ctx)?.updateFocusSignal?.(signal) }
  catch (error: unknown) { logPetProbeFallback(ctx, 'attention-arbiter-focus', error) }
}

function readCompanionInnerState(ctx: Context, store: PetStore): InnerStateSnapshot | undefined {
  const service = readCompanionService(ctx)
  if (typeof service?.snapshot !== 'function') return undefined
  try {
    const snap = service.snapshot()
    const vitalsRaw = isRecord(snap) && isRecord(snap.vitals) && isRecord(snap.vitals.current)
      ? snap.vitals.current
      : undefined
    const hunger = finiteNumber(vitalsRaw?.hunger)
    const thirst = finiteNumber(vitalsRaw?.thirst)
    const sleepiness = finiteNumber(vitalsRaw?.sleepiness)
    const vitals = hunger !== undefined && thirst !== undefined && sleepiness !== undefined
      ? { hunger, thirst, sleepiness }
      : undefined
    let resting: 'awake' | 'nap' | 'sleep' | undefined
    if (typeof service.ambientNow === 'function') {
      const ambient = service.ambientNow()
      const rawResting = isRecord(ambient) ? ambient.resting : undefined
      if (rawResting === 'awake' || rawResting === 'nap' || rawResting === 'sleep') {
        resting = rawResting
      }
    }
    const primaryRoot = ctx.agents.roots()[0]
    const sessionId = primaryRoot?.session.id ?? null
    const userSleeping = store.isUserSleeping()
    return {
      sessionId,
      ...pickDefined({ vitals, resting, userSleeping: userSleeping ? (true as const) : undefined }),
    }
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'companion-inner-state', error)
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

function parseDesktopPulseSnap(rawSnap: unknown): ProactivePulseView | undefined {
  if (!isRecord(rawSnap) || typeof rawSnap.enabled !== 'boolean' || typeof rawSnap.category !== 'string') return undefined
  return {
    enabled: rawSnap.enabled,
    category: rawSnap.category,
    paused: rawSnap.paused === true,
    ...pickDefined({
      pauseReason: typeof rawSnap.pauseReason === 'string' ? rawSnap.pauseReason : undefined,
      processTag: typeof rawSnap.processTag === 'string' ? rawSnap.processTag : undefined,
    }),
    idleMs: finiteNumber(rawSnap.idleMs) ?? 0,
    continuousCategoryMs: finiteNumber(rawSnap.continuousCategoryMs) ?? 0,
    switchCount5m: finiteNumber(rawSnap.switchCount5m) ?? 0,
    ideTerminalPingPong5m: finiteNumber(rawSnap.ideTerminalPingPong5m) ?? 0,
    sampledAt: finiteNumber(rawSnap.sampledAt) ?? Date.now(),
  }
}

function readDesktopPulseSnapshot(ctx: Context): ProactivePulseView | undefined {
  const pulse = readDesktopPulseService(ctx)
  if (typeof pulse?.current !== 'function') return undefined
  try {
    return parseDesktopPulseSnap(pulse.current())
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'desktop-pulse-snapshot', error)
    return undefined
  }
}

function normalizeDigestEntry(entry: unknown): { id: string; kind?: string; text: string } | undefined {
  if (!isRecord(entry)) return undefined
  const text = nonEmptyTrimmed(entry.summary) ?? nonEmptyTrimmed(entry.text)
  if (text === undefined) return undefined
  const id = nonEmptyTrimmed(entry.id) ?? text
  const kind = nonEmptyTrimmed(entry.kind)
  return { id, ...pickDefined({ kind }), text }
}

function boundNonEmptyStrings(val: unknown): readonly string[] | undefined {
  if (!Array.isArray(val)) return undefined
  const items = val.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
  return items.length > 0 ? items.slice(0, 4) : undefined
}

function readMemoryDigestSnapshot(ctx: Context, nowMs: number = Date.now()): PetMemoryDigestView | undefined {
  const digestService = readMemoryDigestService(ctx)
  if (digestService === undefined) return undefined
  try {
    const rawValue: unknown = digestService.getPetDigest(nowMs)
    if (Array.isArray(rawValue)) {
      const promises: string[] = []
      const recentTopics: string[] = []
      const openThreads: string[] = []
      const items: { id: string; kind?: string; text: string }[] = []
      for (const entry of rawValue) {
        const normalized = normalizeDigestEntry(entry)
        if (normalized === undefined) continue
        if (items.length < 6) items.push(normalized)
        if (normalized.kind === 'promise' && promises.length < 4) promises.push(normalized.text)
        else if (normalized.kind === 'habit' && recentTopics.length < 4) recentTopics.push(normalized.text)
        else if (openThreads.length < 4) openThreads.push(normalized.text)
      }
      const summary = promises[0] ?? openThreads[0] ?? recentTopics[0]
      if (summary === undefined) return undefined
      return {
        summary,
        ...pickDefined({
          recentTopics: recentTopics.length > 0 ? recentTopics : undefined,
          openThreads: openThreads.length > 0 ? openThreads : undefined,
          promises: promises.length > 0 ? promises : undefined,
          items: items.length > 0 ? items : undefined,
        }),
      }
    }
    if (!isRecord(rawValue)) return undefined
    const items = Array.isArray(rawValue.items)
      ? rawValue.items
        .map(normalizeDigestEntry)
        .filter((entry): entry is { id: string; kind?: string; text: string } => entry !== undefined)
        .slice(0, 6)
      : undefined
    const summary = nonEmptyTrimmed(rawValue.summary)
    const moodHint = nonEmptyTrimmed(rawValue.moodHint)
    const recentTopics = boundNonEmptyStrings(rawValue.recentTopics)
    const openThreads = boundNonEmptyStrings(rawValue.openThreads)
    const promises = boundNonEmptyStrings(rawValue.promises)
    if (!summary && !moodHint && !recentTopics && !openThreads && !promises && (!items || items.length === 0)) {
      return undefined
    }
    return pickDefined({
      summary,
      moodHint,
      recentTopics,
      openThreads,
      promises,
      items: items !== undefined && items.length > 0 ? items : undefined,
    })
  } catch (error: unknown) {
    logPetProbeFallback(ctx, 'memory-digest-snapshot', error)
    return undefined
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

/**
 * @param ctx Host插件fiber。
 * @param config 有界部署配置。
 * @returns 已打开Store、状态域和真实根工具。
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  // 同一effect中的资源逆序串行释放；独立fiber effects会并发卸载，不能承担提交收口顺序。
  await ctx.effect(async () => {
    const lifetime = new AbortController()
    const sharedPort = readCoreDbPort(ctx)
    const coreDb = openPetCoreDb(sharedPort ?? dshHomePath('avenlo', 'avenlo-core.sqlite'))
    const cleanupRefs: { store?: PetStore; todos?: TodoStore; offSessionDisposed?: () => void } = {}
    let shutdownReady = false; let cleanupPromise: Promise<void> | undefined
    const installed = new Map<Agent, ReturnType<Context['inject']>>(); const retiring = new Set<Promise<void>>()
    const cleanupAll = (): Promise<void> => (cleanupPromise ??= (async () => {
      cleanupRefs.offSessionDisposed?.(); lifetime.abort(new Error('pet plugin disposed'))
      cleanupRefs.todos?.dispose(); await cleanupRefs.store?.close(); coreDb.close()
      const fibers = [...installed.values()]; installed.clear()
      await Promise.all(fibers.map(fiber => fiber.dispose()))
      while (retiring.size > 0) await Promise.all([...retiring])
    })())
    ctx.effect(() => async () => { if (!shutdownReady) await cleanupAll() })
    void ctx.inject(['avenloCoreDb'], (dbScope) => {
      const port = readCoreDbPort(dbScope)
      if (port !== undefined && coreDb.attachExternalPort(port)) {
        dbScope.effect(() => () => { coreDb.detachExternalPort(port) })
      }
    })
    const store = await PetStore.open(coreDb, config, dshHomePath('avenlo', 'pet', 'assets')); cleanupRefs.store = store
    const todos = new TodoStore(coreDb); cleanupRefs.todos = todos
    const domain = ctx.pluginState.register('avenlo-pet', { scope: { kind: 'global' }, maxBytes: store.limits.maxSnapshotBytes, rootsOnly: true })
    let lastJson: string | undefined
    const publish = () => {
      if (lifetime.signal.aborted || ctx.fiber.uid === null) return
      // 只发布去除易变 placement 坐标与单调 revision 的有界摘要，避免拖宠触发 KV-Cache 抖动；完整视图归工具与 Remote。
      const nextJson = JSON.stringify(projectPluginStateCollectionView(store.cachedCollectionView()))
      if (nextJson === lastJson) return
      lastJson = nextJson
      const value: unknown = JSON.parse(nextJson)
      domain.write(value as Parameters<DomainHandle['write']>[0])
    }
    publish(); ctx.effect(() => store.subscribe(publish))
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
      readonly duePromises?: readonly (
        | string
        | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number }
      )[]
    } | undefined => {
      const service = readCompanionService(ctx)
      if (typeof service?.ambientNow !== 'function') return undefined
      try {
        const raw = service.ambientNow()
        if (!isRecord(raw)) return undefined
        const activity = nonEmptyTrimmed(raw.activity)
        const summary = nonEmptyTrimmed(raw.summary)
        const resting = nonEmptyTrimmed(raw.resting)
        const duePromises: (
          | string
          | { readonly id?: string; readonly text: string; readonly targetDate?: string; readonly dueAt?: number }
        )[] = []
        if (Array.isArray(raw.duePromises)) {
          for (const entry of raw.duePromises) {
            if (typeof entry === 'string' && entry.trim().length > 0) {
              duePromises.push(collapseWhitespace(entry).slice(0, 64))
            } else if (isRecord(entry)) {
              const id = nonEmptyTrimmed(entry.id)?.slice(0, 80)
              const text = typeof entry.text === 'string' ? collapseWhitespace(entry.text).slice(0, 44) : ''
              const targetDate = typeof entry.targetDate === 'string' ? collapseWhitespace(entry.targetDate).slice(0, 16) : ''
              const dueAt = typeof entry.dueAt === 'number' && Number.isFinite(entry.dueAt) && entry.dueAt > 0 ? entry.dueAt : undefined
              if (text.length > 0) {
                duePromises.push({
                  ...pickDefined({ id, dueAt }),
                  text,
                  ...(targetDate.length > 0 ? { targetDate } : {}),
                })
              }
            }
            if (duePromises.length >= 4) break
          }
        }
        if (activity === undefined && summary === undefined && resting === undefined && duePromises.length === 0) return undefined
        return pickDefined({
          activity,
          summary,
          resting,
          duePromises: duePromises.length > 0 ? duePromises : undefined,
        })
      } catch (error: unknown) {
        logPetProbeFallback(ctx, 'companion-ambient-now', error)
        return undefined
      }
    }
    let initialFeedbackState: import('./proactive-engine.ts').ProactiveFeedbackState | undefined
    const rawFeedbackJson = coreDb.withRead((_db, prepare) => {
      const row = prepare('SELECT payload_json FROM pet_proactive_feedback WHERE singleton = 1').get()
      return isRecord(row) && typeof row['payload_json'] === 'string' ? row['payload_json'] : undefined
    }, undefined)
    if (rawFeedbackJson !== undefined) {
      try { initialFeedbackState = parseProactiveFeedbackStateJson(rawFeedbackJson) }
      catch (error: unknown) { debugPetOptionalError(ctx, 'proactive-feedback-load', error) }
    }
    const proactiveDelivery = createPetProactiveDeliveryBridge({
      ctx,
      pushDesktopBubble: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
      readDesktopIdleMs: () => { const p = readDesktopPulseSnapshot(ctx); return p?.enabled && !p.paused ? p.idleMs : undefined },
      hasActiveVoiceCall: () => hasActiveVoiceCall(ctx),
      isAborted: () => lifetime.signal.aborted,
    })
    const deliverProactiveNotice = (input: Parameters<typeof proactiveDelivery.deliver>[0]) => proactiveDelivery.deliver(input)
    const proactiveEngine = new ProactiveEngine({
      ctx,
      budget: proactiveBudget,
      attentionGate: () => readAttentionArbiter(ctx),
      voiceTier: () => readCompanionVoiceTier(ctx),
      readProfile: () => resolveActivePetView()?.profile,
      allRootsIdle,
      resolveRootAgent: resolvePrimaryRootAgent,
      isSilent: () => readCompanionPosture(ctx).silent,
      isPanicSilent: () => panicSilent,
      hasActiveCall: () => hasActiveVoiceCall(ctx),
      readProactivity: () => readCompanionProactivity(ctx),
      readDesktopPulse: () => readDesktopPulseSnapshot(ctx),
      readSessionLens: sessionId => readPetSessionMemoryLens(ctx, sessionId),
      readPersonaContext: (sid, nowMs) => (isIncognitoPetSession(ctx, sid) ? undefined : readCompanionPersonaContext(ctx, sid, nowMs)),
      readCompanionSnapshot: () => readCompanionAngerSnapshot(ctx, store),
      readMemoryDigest: sid => (isIncognitoPetSession(ctx, sid) ? undefined : readMemoryDigestSnapshot(ctx)),
      readSurfacedDigestIds: () => store.readSurfacedDigestIds(),
      markDigestSurfaced: (id, atMs) => {
        void store.recordSurfacedDigest(id, atMs).catch((error: unknown) => {
          logPetProbeFallback(ctx, 'record-surfaced-digest', error)
        })
      },
      readAmbientNow: readAmbientNowView,
      readUpcomingTodos: () => todos.cachedUpcoming(4),
      readLearningHighlights: (sid, nowMs) => (isIncognitoPetSession(ctx, sid) ? [] : readCompanionLearningHighlights(ctx, sid, nowMs)),
      pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
      deliverNotice: deliverProactiveNotice,
      clearNotices: () => { store.clearSilentNotices() },
      ...pickDefined({ initialFeedbackState }),
      onFeedbackStateChanged: (nextState) => {
        if (lifetime.signal.aborted) return
        try {
          coreDb.withImmediateTx((_db, prepare) => {
            prepare(
              `INSERT INTO pet_proactive_feedback (singleton, payload_json, updated_at)
               VALUES (1, ?, ?)
               ON CONFLICT(singleton) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
            ).run(JSON.stringify(nextState), Date.now())
          })
        } catch (error: unknown) {
          ctx.logger.warn(`pet: failed to persist proactive feedback state: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })
    const desktopEnv = new WindowsDesktopEnvironment()
    const organizer = new PetFileOrganizer({ coreDb, env: desktopEnv })
    ctx.effect(() => () => { organizer.close() })
    const desktopWatcher = new DesktopFileWatcher({
      env: desktopEnv,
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
            ...pickDefined({ sessionId: targetSession ?? undefined }),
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
          ...pickDefined({ imageName, walkTarget: discovery.iconDip }),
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
      void desktopWatcher.setEnabled(want).catch((error: unknown) => {
        debugPetOptionalError(ctx, 'desktop-watcher-toggle', error)
      })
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
      new TodoReminderLeases(coreDb, todos),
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
        attentionGate: () => readAttentionArbiter(ctx),
        pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
        deliverNotice: deliverProactiveNotice,
        isSilent: () => readCompanionPosture(ctx).silent,
        isPanicSilent: () => panicSilent,
        hasActiveCall: () => hasActiveVoiceCall(ctx),
        proactivity: () => readCompanionProactivity(ctx),
      })
      const innerStateNotices = new InnerStateNoticeScheduler({
        budget: proactiveBudget,
        attentionGate: () => readAttentionArbiter(ctx),
        voiceTier: () => readCompanionVoiceTier(ctx),
        quickChatActions: true,
        allRootsIdle,
        isSilent: () => readCompanionPosture(ctx).silent,
        isPanicSilent: () => panicSilent,
        proactivity: () => readCompanionProactivity(ctx),
        hasActiveCall: () => hasActiveVoiceCall(ctx),
        readCompanionState: () => readCompanionInnerState(ctx, store),
        readDesktopPulse: () => readDesktopPulseSnapshot(ctx),
        pushNotice: (sessionId, text, ttlMs, options) => store.pushSilentNotice(sessionId, text, ttlMs, options),
        deliverNotice: deliverProactiveNotice,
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
      const pushPulseToArbiter = (pulse: ProactivePulseView): void => {
        syncArbiterFocusSignal(ctx, {
          desktopCategory: pulse.enabled ? pulse.category : null, desktopPaused: pulse.paused,
          pauseReason: pulse.pauseReason ?? null, continuousMinutes: Math.floor(pulse.continuousCategoryMs / 60_000),
          idleMs: pulse.enabled ? pulse.idleMs : 0,
          inCall: hasActiveVoiceCall(ctx), dnd: panicSilent || readCompanionPosture(ctx).silent, nowMs: pulse.sampledAt,
        })
      }
      void ctx.inject(['avenloDesktopPulse'], (pulseCtx) => {
        const pulseObj = readDesktopPulseService(pulseCtx)
        if (pulseObj === undefined) return
        const initialPulse = readDesktopPulseSnapshot(ctx)
        if (initialPulse !== undefined) {
          lastDesktopPulseSnapshot = initialPulse
          pushPulseToArbiter(initialPulse)
          syncDesktopPulsePosture(initialPulse)
        }
        if (typeof pulseObj.subscribe === 'function') {
          const unsubscribe = pulseObj.subscribe((rawSnap: unknown) => {
            if (lifetime.signal.aborted) return
            const pulse = readDesktopPulseSnapshot(ctx) ?? parseDesktopPulseSnap(rawSnap)
            if (pulse === undefined) return
            lastDesktopPulseSnapshot = pulse
            pushPulseToArbiter(pulse)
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
        const digestObj = readMemoryDigestService(digestCtx)
        if (digestObj === undefined) return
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
      void ctx.inject(['avenloAttentionArbiter'], (arbiterCtx) => {
        if (lifetime.signal.aborted) return
        const gate = wrapAttentionGateService(readAttentionArbiterPort(arbiterCtx))
        if (gate !== undefined) {
          const detach = proactiveDelivery.attachArbiter(gate)
          arbiterCtx.effect(() => detach)
        }
        proactiveEngine.syncCalibrationToAttentionGate()
        innerStateNotices.attachWakeupSchedule()
        if (lastDesktopPulseSnapshot !== undefined) pushPulseToArbiter(lastDesktopPulseSnapshot)
      })
      void ctx.inject(['avenloCompanion'], (compCtx) => {
        if (!lifetime.signal.aborted) {
          proactiveEngine.syncCalibrationToAttentionGate()
          innerStateNotices.attachWakeupSchedule()
        }
        const persistedVibe = resolveActivePetView()?.profile.proactiveChat?.vibePreset
        if (persistedVibe === undefined || lifetime.signal.aborted) return
        scheduleDeferredPostBoot(() => {
          const onVibeSyncError = (error: unknown): void => {
            debugPetOptionalError(ctx, 'companion-vibe-sync', error)
          }
          const compSvc = readCompanionService(compCtx)
          if (typeof compSvc?.setVibePreset === 'function') {
            void Promise.resolve(compSvc.setVibePreset(persistedVibe, lifetime.signal, { preserveSilent: true }))
              .catch(onVibeSyncError)
            return
          }
          if (readCompanionPosture(ctx).silent || persistedVibe === 'focus-silent') return
          const compUi = readCompanionUiService(compCtx)
          if (typeof compUi?.setVibePreset === 'function') {
            void Promise.resolve(compUi.setVibePreset(persistedVibe, lifetime.signal)).catch(onVibeSyncError)
          }
        })
      })
      const offLife = ctx.on('avenlo/companion-life-generated', (info) => {
        if (lifetime.signal.aborted) return
        innerStateNotices.onLifeGenerated(info)
      }, { global: true })
      const applySilenceTransition = (silent: boolean, fromPanic: boolean) => {
        if (lifetime.signal.aborted) return
        if (fromPanic) panicSilent = silent
        else if (!silent) panicSilent = false
        syncArbiterFocusSignal(ctx, { dnd: silent || panicSilent || readCompanionPosture(ctx).silent, inCall: hasActiveVoiceCall(ctx) })
        if (silent) { flowBreak.abortPending(); clearDesktopPulsePosture() } else { syncDesktopPulsePosture() }
        if (fromPanic) { innerStateNotices.onPanicSilent(silent); proactiveEngine.onPanicSilent(silent) }
        else { innerStateNotices.onSilentChanged(silent); proactiveEngine.onSilentChanged(silent) }
        syncDesktopWatcher()
      }
      const offPanic = ctx.on('avenlo/panic-silent', (silent) => { applySilenceTransition(silent, true) }, { global: true })
      const offSilent = ctx.on('avenlo/silent-changed', (silent) => { applySilenceTransition(silent, false) }, { global: true })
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
          syncArbiterFocusSignal(ctx, { activeChatTurn: true, lastChatActivityAt: Date.now(), inCall: hasActiveVoiceCall(ctx) })
          proactiveEngine.onTurnStart()
        }
        if (eventType === 'user/message') {
          const data = isRecord((event as { data?: unknown } | null)?.data) ? (event as { data?: unknown }).data : undefined
          const msgSource = isRecord(data) && isRecord(data.source) ? data.source : undefined
          const sourceKind = msgSource?.kind
          if (sourceKind === undefined || sourceKind === 'user' || sourceKind === 'avenlo-pet' || sourceKind === 'avenlo-voice') {
            syncArbiterFocusSignal(ctx, { lastChatActivityAt: Date.now(), inCall: hasActiveVoiceCall(ctx) })
            proactiveEngine.recordUserActivity()
          }
        }
        if (eventType === 'turn/end') {
          syncArbiterFocusSignal(ctx, { activeChatTurn: !allRootsIdle(), lastChatActivityAt: Date.now(), inCall: hasActiveVoiceCall(ctx) })
          innerStateNotices.onRootTurnSettled()
          proactiveEngine.onTurnEnd()
        }
        if (eventType === 'todo/write') {
          store.setWorkTask(id, taskFromTodo(event))
          return
        }
        const rawState = petWorkTransition(event)
        if (rawState === undefined) return
        const state = eventType === 'turn/end' && (rawState === 'success' || rawState === 'error') && hasActiveVoiceCall(ctx, id)
          ? null : rawState
        if (state !== null && state !== 'success') clearDesktopPulsePosture()
        store.setWork(id, state, workTaskFromEvent(event), rawTitle)
      }, { global: true })
      return () => {
        clearDesktopPulsePosture(); desktopWatcher.dispose(); off(); offLife(); offPanic(); offSilent()
        flowBreak.dispose(); innerStateNotices.dispose(); proactiveEngine.dispose(); proactiveDelivery.dispose()
      }
    }, 'pet session work status')
    const install = async (agent: Agent) => {
      if (lifetime.signal.aborted || !ctx.agents.roots().includes(agent) || installed.has(agent)) return
      const fiber = agent.ctx.inject(['tools'], (owner) => {
        owner.fiber.assertActive()
        lifetime.signal.throwIfAborted()
        registerPetTools(owner, agent, store, lifetime.signal)
      })
      installed.set(agent, fiber)
      await fiber
    }
    ctx.on('agent/created', async ({ agent }) => { await install(agent) })
    const offSessionDisposed = ctx.on('session/disposed', (session: unknown) => {
      const id = (session as { id?: unknown } | null)?.id
      if (typeof id === 'string' && id.length > 0) store.clearVerifiedPetSession(id)
    }); cleanupRefs.offSessionDisposed = offSessionDisposed
    ctx.on('agent/disposed', ({ agent }) => {
      store.observeWhisperAgentDisposed(agent); store.clearWork(agent.session.id)
      if (ctx.get('sessions')?.get(agent.session.id) === undefined) store.clearVerifiedPetSession(agent.session.id)
      const fiber = installed.get(agent); installed.delete(agent)
      if (fiber === undefined) return
      const task: Promise<void> = Promise.resolve(fiber.dispose())
        .catch((error: unknown) => { ctx.logger.error(error) })
        .finally(() => { retiring.delete(task) })
      retiring.add(task)
    })
    for (const agent of ctx.agents.list()) await install(agent)
    shutdownReady = true
    return () => cleanupAll()
  }, 'pet owner lifecycle')
}

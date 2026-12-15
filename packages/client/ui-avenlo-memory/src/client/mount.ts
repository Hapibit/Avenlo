/** Source-safe boundary between generated Remote contributions and the UI. */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-resources/client'
import type { MemoryDreamHygieneResult, MemoryHealthReport, MemoryId, MemoryRecord, SessionMemoryLens } from '@deepseek-ai/dsh-avenlo-memory/types'
import type {
  CompanionAmbientNow,
  CompanionAmbientPromiseItem,
  CompanionAmbientTimelineItem,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createMemoryEmbeddingSettings, type MemoryProfileConfig } from './embedding-settings.ts'
import { MemoryEntry } from './MemoryEntry.tsx'
import { MemorySettingsPage } from './MemorySettingsPage.tsx'
import { MemoryToolChip } from './MemoryToolChip.tsx'
import { createPanicController, PANIC_TOGGLE_EVENT } from './PanicSwitch.tsx'
import { ownerMemoryResourceProvider, memoryResourceProvider, lifestyleResourceProvider } from './resource.ts'
import { COMPANION_PANEL_ID, CompanionIcon, CompanionPage } from './CompanionPage.tsx'
import type {
  CompanionCapsuleRuntime,
  CompanionConsolidateResult,
  CompanionProactiveBudget,
  CompanionVibePreset,
} from './CompanionCapsule.tsx'
import type { MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import { NS, en, zh } from './locales.ts'
import type {
  CompanionAttentionEscalation,
  CompanionDailyBriefingCue,
  CompanionDailyBriefingItem,
  CompanionDailyBriefingSource,
  CompanionExtendedPetAction,
  CompanionHumanActions,
  CompanionLearningHighlight,
  CompanionLifeHeroSnapshot,
  CompanionPetDigestItem,
  CompanionProactiveBudgetPatch,
  CompanionRelationshipMilestone,
  CompanionRelationshipStageId,
  CompanionRelationshipSummary,
  CompanionRootSessionOption,
  CompanionTeachingStyle,
  MemoryChangeSubscription,
  MemoryDueStudyReviewItem,
  MemoryEntryInjected,
  MemoryOwnerInjected,
  MemoryPendingSuggestionsSummary,
  MemorySettingsInjected,
  PersonalTodo,
  PersonalTodoActions,
} from './types.ts'
import { parseBodyActionOutcome } from './body-action-outcome.ts'
import { requestStyleTrial } from './style-trial.ts'

export const inject = ['remote', 'slots', 'locale', 'resources', 'sessions']

const PROACTIVE_SYNC_EVENT = 'avenlo:proactive-settings-sync'
const VIBE_PROACTIVITY_FALLBACK: Readonly<Record<CompanionVibePreset, number>> = {
  'focus-silent': 0,
  'quiet-companion': 25,
  'normal-buddy': 55,
  'chatty-clingy': 85,
}

function replyValue<T>(reply: RemoteResult<T>): T {
  if (!reply.ok) throw reply.error
  return reply.value
}

function unwrapDynamicReply(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && 'ok' in raw && typeof Reflect.get(raw, 'ok') === 'boolean') {
    if (Reflect.get(raw, 'ok') === false) {
      const err: unknown = Reflect.get(raw, 'error')
      throw err instanceof Error ? err : new Error(typeof err === 'string' && err.length > 0 ? err : 'Remote request failed')
    }
    return Reflect.get(raw, 'value')
  }
  return raw
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isVibePreset(value: unknown): value is CompanionVibePreset {
  return value === 'focus-silent' || value === 'quiet-companion' || value === 'normal-buddy' || value === 'chatty-clingy'
}

function getOptionalMethod(
  target: object,
  name: string,
): ((...args: readonly unknown[]) => unknown) | undefined {
  const candidate: unknown = Reflect.get(target, name)
  return typeof candidate === 'function'
    ? (candidate as (...args: readonly unknown[]) => unknown)
    : undefined
}

function emptyMemoryHealthReport(): MemoryHealthReport {
  return {
    generatedAt: new Date(0).toISOString(),
    score: 100,
    grade: 'healthy',
    summary: {
      activeCount: 0,
      coreCoveredCount: 0,
      indexedOverflowCount: 0,
      topicBucketCount: 0,
      duplicateClusterCount: 0,
      contradictionCount: 0,
      attentionCount: 0,
      rotCandidateCount: 0,
    },
    duplicates: [],
    contradictions: [],
    needsAttention: [],
    rotCandidates: [],
    topicBuckets: [],
  }
}

function emptyDreamHygieneResult(): MemoryDreamHygieneResult {
  return {
    report: emptyMemoryHealthReport(),
    stagedDrafts: [],
    skippedExisting: 0,
  }
}

/**
 * Install memory entry points even when the optional companion Remote is unavailable.
 * @param ctx - Client context.
 * @param contributions - Required memory Remote followed by the optional companion Remote.
 * @returns the complete reverse-order withdrawal.
 */
export async function mountMemoryUi(ctx: Context, contributions: readonly TypertRemoteContribution[]): Promise<() => Promise<void>> {
  const remotes: (() => void | Promise<void>)[] = []
  const disposeRemotes = async (): Promise<void> => { for (const dispose of [...remotes].reverse()) await dispose() }
  try {
    for (const [index, contribution] of contributions.entries()) {
      try { remotes.push(await ctx.remote.$mount(contribution)) }
      catch (error) {
        if (index === 0) throw error
        ctx.logger.warn('Avenlo companion Remote could not be mounted')
      }
    }
    const ui = ctx.inject(['remote.avenloMemory'], registerUi)
    try { await ui } catch (error) { await ui.dispose(); throw error }
    return async () => { await ui.dispose(); await disposeRemotes() }
  } catch (error) {
    await disposeRemotes()
    throw error
  }
}

function optionalCompanion(ctx: Context): Context['remote']['avenloCompanion'] | undefined {
  const installed: unknown = ctx.get('remote.avenloCompanion')
  return installed === null || installed === undefined ? undefined : installed as Context['remote']['avenloCompanion']
}

function optionalService(ctx: Context, name: string): Record<string, unknown> | undefined {
  try {
    const target: unknown = (ctx.get as (key: string) => unknown)(name)
    return isObjectRecord(target) ? target : undefined
  } catch {
    return undefined
  }
}

type MemoryRemoteWithRevert = Omit<Context['remote']['avenloMemory'], 'revertWrite'> & {
  revertWrite: (
    agentId: SessionId,
    id: MemoryId,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<unknown>>
}

type CompanionRemoteWithPanic = Omit<Context['remote']['avenloCompanion'], 'panicSilence'> & {
  panicSilence?: (signal?: AbortSignal) => Promise<RemoteResult<{ silent: boolean }>>
}

interface LiveExpressionSnapshot {
  readonly silent: boolean
  readonly moodLabel: string
  readonly pendingCount?: number | undefined
  readonly sessionLens?: SessionMemoryLens | undefined
}

interface LiveExpressionPatch {
  readonly silent?: boolean | undefined
  readonly moodLabel?: string | undefined
  readonly pendingCount?: number | undefined
  readonly sessionLens?: SessionMemoryLens | undefined
}

interface LiveExpressionTracker {
  getSnapshot(sessionId?: string): LiveExpressionSnapshot
  update(patch: LiveExpressionPatch, sessionId?: string): void
  subscribe(listener: () => void): () => void
}

function createLiveExpressionTracker(): LiveExpressionTracker {
  let silent = false
  let moodLabel = ''
  let defaultPendingCount: number | undefined
  let defaultSnapshot: LiveExpressionSnapshot = {
    silent: false,
    moodLabel: '',
  }
  const pendingBySession = new Map<string, number>()
  const lensBySession = new Map<string, SessionMemoryLens>()
  const snapshotsBySession = new Map<string, LiveExpressionSnapshot>()
  const listeners = new Set<() => void>()

  const buildSnapshot = (sessionId?: string): LiveExpressionSnapshot => {
    const pendingCount = sessionId === undefined ? defaultPendingCount : pendingBySession.get(sessionId)
    const sessionLens = sessionId === undefined ? undefined : lensBySession.get(sessionId)
    return {
      silent,
      moodLabel,
      ...(pendingCount === undefined ? {} : { pendingCount }),
      ...(sessionLens === undefined ? {} : { sessionLens }),
    }
  }

  return {
    getSnapshot(sessionId) {
      if (sessionId === undefined) return defaultSnapshot
      const cached = snapshotsBySession.get(sessionId)
      if (cached !== undefined) return cached
      const next = buildSnapshot(sessionId)
      snapshotsBySession.set(sessionId, next)
      if (snapshotsBySession.size > 64) {
        const oldest = snapshotsBySession.keys().next()
        if (!oldest.done) snapshotsBySession.delete(oldest.value)
      }
      return next
    },
    update(patch, sessionId) {
      let changed = false
      if (patch.silent !== undefined && patch.silent !== silent) {
        silent = patch.silent
        changed = true
      }
      if (patch.moodLabel !== undefined && patch.moodLabel !== moodLabel) {
        moodLabel = patch.moodLabel
        changed = true
      }
      if (changed) {
        defaultSnapshot = buildSnapshot()
        snapshotsBySession.clear()
      }
      if (patch.pendingCount !== undefined) {
        if (sessionId === undefined) {
          if (patch.pendingCount !== defaultPendingCount) {
            defaultPendingCount = patch.pendingCount
            defaultSnapshot = buildSnapshot()
            changed = true
          }
        } else if (pendingBySession.get(sessionId) !== patch.pendingCount) {
          pendingBySession.set(sessionId, patch.pendingCount)
          if (pendingBySession.size > 64) {
            const oldest = pendingBySession.keys().next()
            if (!oldest.done) pendingBySession.delete(oldest.value)
          }
          snapshotsBySession.delete(sessionId)
          changed = true
        }
      }
      if (patch.sessionLens !== undefined && sessionId !== undefined) {
        if (lensBySession.get(sessionId) !== patch.sessionLens) {
          lensBySession.set(sessionId, patch.sessionLens)
          if (lensBySession.size > 64) {
            const oldest = lensBySession.keys().next()
            if (!oldest.done) lensBySession.delete(oldest.value)
          }
          snapshotsBySession.delete(sessionId)
          changed = true
        }
      }
      if (!changed) return
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function registerUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }))
  const read = { avenloMemory: ctx.remote.avenloMemory, get avenloCompanion() { return optionalCompanion(ctx) } }
  ctx.effect(() => ctx.resources.register(memoryResourceProvider(read)))
  ctx.effect(() => ctx.resources.register(ownerMemoryResourceProvider(read)))
  ctx.inject(['remote.avenloCompanion'], (service) => {
    service.effect(() => service.resources.register(lifestyleResourceProvider(service.remote.avenloCompanion)))
  })
  const t = ctx.locale.bind(NS)
  const liveExpression = createLiveExpressionTracker()

  const subscribeChanges: MemoryChangeSubscription = (refresh, signal) => {
    let attempt: AbortController | undefined
    const watch = async (stream: (attemptSignal: AbortSignal) => AsyncIterable<number>, attemptSignal: AbortSignal): Promise<void> => {
      try {
        for await (const _revision of stream(attemptSignal)) {
          if (attemptSignal.aborted) return
          refresh()
        }
      } catch {
        if (!attemptSignal.aborted) ctx.logger.warn('Avenlo memory or companion live updates were interrupted')
      }
    }
    const connect = (): void => {
      attempt?.abort()
      if (signal.aborted) return
      attempt = new AbortController()
      const attemptSignal = AbortSignal.any([signal, attempt.signal])
      void watch(current => ctx.remote.avenloMemory.watchChanges(current), attemptSignal)
      const companion = optionalCompanion(ctx)
      if (companion !== undefined) void watch(current => companion.watchSettingsChanges(current), attemptSignal)
    }
    const unsubscribe = ctx.on('connection/reset', connect)
    if (signal.aborted) { unsubscribe(); return }
    signal.addEventListener('abort', () => { unsubscribe(); attempt?.abort() }, { once: true })
    connect()
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: COMPANION_PANEL_ID, locale: NS,
    inject: (): MemoryOwnerInjected => ({
      ...optionalCompanion(ctx) === undefined ? {} : { companionActions: humanCompanionActions(ctx, liveExpression) },
      todoActions: personalTodoActions(ctx),
      getProactiveBudget: (signal, sessionId) => readProactiveBudgetFromRemotes(ctx, sessionId, signal),
      setProactiveBudget: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
      consolidateNow: (sessionId, trigger, signal) =>
        runConsolidateNowOnRemote(ctx.remote.avenloMemory, sessionId, trigger, signal, liveExpression),
      getCueStatus: async (sessionId, signal) =>
        (await readCueStatusFromRemote(ctx.remote.avenloMemory, sessionId, signal, liveExpression))
        ?? { count: 0, shouldPrompt: false },
      getPetDigest: (signal, sessionId) => readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal),
      getDailyBriefing: (signal, sessionId) => readDailyBriefingFromRemotes(ctx, sessionId, signal),
      subscribeChanges,
      listEscalations: (sessionId, signal) => listEscalationsFromCompanion(ctx, sessionId, signal),
      acknowledgeEscalation: (id, signal) => acknowledgeEscalationOnCompanion(ctx, id, signal),
      requestReview: async (sessionId, signal) => replyValue(await ctx.remote.avenloMemory.requestReview(sessionId, signal)),
      verifyLedger: async signal => replyValue(await ctx.remote.avenloMemory.verifyLedger(signal)),
      inspectHealth: async (signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'inspectOwnerHealth')
        if (fn === undefined) return emptyMemoryHealthReport()
        return replyValue(await (
          fn.call(ctx.remote.avenloMemory, signal) as ReturnType<typeof ctx.remote.avenloMemory.inspectOwnerHealth>
        ))
      },
      runDreamHygiene: async (signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'runOwnerDreamHygiene')
        if (fn === undefined) return emptyDreamHygieneResult()
        return replyValue(await (
          fn.call(ctx.remote.avenloMemory, signal) as ReturnType<typeof ctx.remote.avenloMemory.runOwnerDreamHygiene>
        ))
      },
      promoteToGlobal: async (id, signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'moveOrPromoteOwner')
        if (fn === undefined) return {}
        replyValue(await (fn.call(ctx.remote.avenloMemory, id, { scope: { kind: 'global' } }, signal) as ReturnType<typeof ctx.remote.avenloMemory.moveOrPromoteOwner>))
        return {}
      },
      reverifyRecord: async (id, signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'moveOrPromoteOwner')
        if (fn === undefined) return {}
        const callResult = await (
          fn.call(ctx.remote.avenloMemory, id, {}, signal) as ReturnType<typeof ctx.remote.avenloMemory.moveOrPromoteOwner>
        )
        replyValue(callResult)
        return {}
      },
      listDueStudyReviews: (signal, limit = 10) =>
        readDueStudyReviewsFromRemote(ctx.remote.avenloMemory, undefined, limit, signal),
      recordStudyReview: async (id, rating, signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'recordOwnerStudyReview')
        if (fn === undefined) return {}
        const callResult = await (
          fn.call(ctx.remote.avenloMemory, id, rating, signal) as ReturnType<typeof ctx.remote.avenloMemory.recordOwnerStudyReview>
        )
        const res = replyValue(callResult)
        return { promotedToMastered: res.promotedToMastered }
      },
      listPendingSuggestions: (sessionId, signal) =>
        readPendingSuggestionsFromRemote(ctx.remote.avenloMemory, sessionId, signal),
      settlePendingSuggestions: (sessionId, signal) =>
        settlePendingSuggestionsOnRemote(ctx.remote.avenloMemory, sessionId, signal),
      dismissPendingSuggestions: (sessionId, signal) =>
        dismissPendingSuggestionsOnRemote(ctx.remote.avenloMemory, sessionId, signal),
      rollbackCausalClosure: async (targetId, signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'rollbackOwnerCausalClosure')
        if (fn === undefined) return {}
        const callResult = await (
          fn.call(ctx.remote.avenloMemory, targetId, signal) as ReturnType<typeof ctx.remote.avenloMemory.rollbackOwnerCausalClosure>
        )
        replyValue(callResult)
        return {}
      },
      scanLocalCardEdits: async (signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'scanLocalCardEdits')
        if (fn === undefined) return { scannedFiles: 0, diffs: [], bulkDeleteTripped: false, deletedRatio: 0 }
        return replyValue(await (fn.call(ctx.remote.avenloMemory, signal) as ReturnType<typeof ctx.remote.avenloMemory.scanLocalCardEdits>))
      },
      commitLocalCardEdits: async (diffs, signal) => {
        const fn = getOptionalMethod(ctx.remote.avenloMemory, 'commitLocalCardEdits')
        if (fn === undefined) return { updated: 0, deleted: 0, skipped: 0 }
        const callResult = await (
          fn.call(ctx.remote.avenloMemory, [...diffs], signal) as ReturnType<typeof ctx.remote.avenloMemory.commitLocalCardEdits>
        )
        return replyValue(callResult)
      },
      setMemoryPreference: async (id, update, expected, signal) => {
        replyValue(await ctx.remote.avenloMemory.setOwnerPreference(id, update, expected, signal))
      },
      prepareMemory: async (command, signal) => replyValue(await ctx.remote.avenloMemory.prepareOwner(command, signal)),
      commitMemory: async (id, signal) => replyValue(await ctx.remote.avenloMemory.commitOwner(id, signal)),
      cancelMemory: async (id, signal) => { replyValue(await ctx.remote.avenloMemory.cancelOwner(id, signal)) },
      removeRecent: async (id, signal) => { replyValue(await ctx.remote.avenloMemory.removeOwnerRecent(id, signal)) },
      unshareRecent: async (id, signal) => { replyValue(await ctx.remote.avenloMemory.unshareOwnerRecent(id, signal)) },
    }),
  }, CompanionPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: COMPANION_PANEL_ID, order: 20, locale: NS,
    label: () => optionalCompanion(ctx) === undefined ? t('title') : t('companionNavigation'),
  }, CompanionIcon))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'avenlo-memory-entry', order: -6, locale: NS,
    inject: sessionId => ({
      ...entryActions(ctx, sessionId, liveExpression),
      subscribeChanges,
      capsuleRuntime: createCapsuleRuntime(ctx, sessionId, liveExpression),
    }),
  }, MemoryEntry))

  const undoMemoryWrite = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    const memoryRemote = ctx.remote.avenloMemory as MemoryRemoteWithRevert
    replyValue(await memoryRemote.revertWrite(sessionId, memoryId as MemoryId, signal))
  }
  const muteMemoryForSession = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    const muteFn = getOptionalMethod(ctx.remote.avenloMemory, 'muteRecordForSession')
    if (muteFn === undefined) return
    unwrapDynamicReply(await Promise.resolve(muteFn.call(ctx.remote.avenloMemory, sessionId, memoryId as MemoryId, signal)))
  }
  const openMemoryPanel = (sessionId: SessionId): void => {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('avenlo:open-memory-entry', { detail: { sessionId, open: true } }))
    }
  }
  const slotInject = Reflect.get(ctx.slots, 'inject')
  const slotRegister = Reflect.get(ctx.slots, 'register')
  if (typeof slotInject === 'function' && typeof slotRegister === 'function') {
    const injectToolView: unknown = Reflect.apply(slotInject, ctx.slots, [
      'tool.call.toolview',
      function* () {
        for (const key of ['avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct', 'avenlo_memory_forget']) {
          yield Reflect.apply(slotRegister, ctx.slots, [
            {
              name: 'tool.call.toolview',
              key,
              locale: NS,
              inject: (sessionId: SessionId) => ({ t, undoMemoryWrite, muteMemoryForSession, openMemoryPanel, sessionId }),
            },
            MemoryToolChip,
          ])
        }
      },
    ])
    if (typeof injectToolView === 'function') {
      ctx.effect(() => injectToolView as () => void)
    }
  }

  const panic = createPanicController({
    setCompanionSilent: async (silent, signal) => {
      const remote = optionalCompanion(ctx)
      if (remote === undefined) return
      const companionRemote: CompanionRemoteWithPanic = remote
      if (silent) {
        const reply = typeof companionRemote.panicSilence === 'function'
          ? await companionRemote.panicSilence(signal)
          : await companionRemote.setSilent(true, signal)
        replyValue(reply)
        return
      }
      replyValue(await companionRemote.setSilent(false, signal))
    },
    stopAllVoice: async () => {
      const voice = ctx.get('avenloVoice') as { stopAllSessions?: () => unknown } | undefined
      if (typeof voice?.stopAllSessions === 'function') {
        await Promise.resolve(voice.stopAllSessions())
      }
    },
    revokeAllObservation: async (signal) => {
      const obs = (ctx.get as (key: string) => { revokeAll?: (sig: AbortSignal) => unknown } | undefined)(
        'remote.avenloObservation',
      )
      if (typeof obs?.revokeAll === 'function') {
        const res: unknown = await Promise.resolve(obs.revokeAll(signal))
        if (res !== null && typeof res === 'object' && Reflect.get(res, 'ok') === false) {
          const err: unknown = Reflect.get(res, 'error')
          throw err instanceof Error ? err : new Error(typeof err === 'string' && err.length > 0 ? err : 'Failed to revoke observation')
        }
      }
    },
  })
  ctx.effect(() => {
    let hydrateAttempt: AbortController | undefined
    let stopped = false
    const isStopped = (signal: AbortSignal): boolean => signal.aborted || stopped
    const syncFromCompanion = (): void => {
      hydrateAttempt?.abort()
      if (stopped) return
      const companion = optionalCompanion(ctx) as Partial<Pick<Context['remote']['avenloCompanion'], 'watchExpression'>> | undefined
      if (typeof companion?.watchExpression !== 'function') return
      const controller = new AbortController()
      hydrateAttempt = controller
      const watchExpression = companion.watchExpression.bind(companion)
      void (async () => {
        try {
          for await (const expr of watchExpression(controller.signal)) {
            if (isStopped(controller.signal)) return
            liveExpression.update({ silent: expr.silent, moodLabel: expr.moodLabel })
            panic.syncMuted(expr.silent, { syncPetHide: true })
          }
        } catch {
          if (!isStopped(controller.signal)) {
            ctx.logger.warn('Avenlo companion expression sync was interrupted')
          }
        }
      })()
    }
    const offReset = ctx.on('connection/reset', syncFromCompanion)
    syncFromCompanion()
    return () => {
      stopped = true
      offReset()
      hydrateAttempt?.abort()
    }
  })
  ctx.effect(() => {
    const bridgeAbort = new AbortController()
    const recentSent = new Map<string, number>()
    const forwardLearningReaction = (raw: unknown): void => {
      if (bridgeAbort.signal.aborted || !isObjectRecord(raw)) return
      const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
      const kind = raw.kind
      const topic = typeof raw.topic === 'string' ? raw.topic.trim() : ''
      if (!sessionId || !topic || (kind !== 'explored' && kind !== 'aha' && kind !== 'confused')) return
      const title = typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title.trim() : undefined
      const detail = typeof raw.detail === 'string' && raw.detail.trim().length > 0 ? raw.detail.trim() : undefined
      const callId = typeof raw.callId === 'string' ? raw.callId.trim() : ''
      const now = Date.now()
      for (const [key, exp] of recentSent) {
        if (exp <= now) recentSent.delete(key)
      }
      const dedupKey = `${sessionId}|${callId}|${kind}|${topic}|${detail ?? ''}`
      if (recentSent.has(dedupKey)) return
      recentSent.set(dedupKey, now + 1500)
      const companion = optionalCompanion(ctx)
      const recordFn = companion === undefined ? undefined : getOptionalMethod(companion, 'recordLearningSignal')
      if (recordFn !== undefined) {
        void Promise.resolve(
          recordFn.call(companion, sessionId, kind, topic, title, detail, bridgeAbort.signal),
        ).catch(() => {})
      }
      if (kind === 'aha' || kind === 'confused') {
        const memoryExplainFn = getOptionalMethod(ctx.remote.avenloMemory, 'recordExplainReaction')
        if (memoryExplainFn !== undefined) {
          void Promise.resolve(
            memoryExplainFn.call(
              ctx.remote.avenloMemory,
              sessionId,
              {
                kind,
                topic,
                ...(title === undefined ? {} : { title }),
                ...(detail === undefined ? {} : { detail }),
              },
              bridgeAbort.signal,
            ),
          ).catch(() => {})
        }
      }
    }
    const onWindowExplainReaction = (event: Event): void => {
      forwardLearningReaction((event as CustomEvent<unknown>).detail)
    }
    const offCordis = (ctx.on as (
      eventName: string,
      listener: (payload: unknown) => void,
      options?: { global?: boolean },
    ) => () => void)(
      'avenlo/explain-reaction',
      forwardLearningReaction,
      { global: true },
    )
    if (typeof window !== 'undefined') {
      window.addEventListener('avenlo-explain:reaction', onWindowExplainReaction)
    }
    return () => {
      bridgeAbort.abort()
      offCordis()
      if (typeof window !== 'undefined') {
        window.removeEventListener('avenlo-explain:reaction', onWindowExplainReaction)
      }
    }
  })
  ctx.effect(() => {
    const syncAbort = new AbortController()
    const isEditableElement = (el: Element | null): boolean =>
      el !== null && (
        Boolean(el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'))
        || (el instanceof HTMLElement && el.isContentEditable)
      )
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key === 'Process' || event.repeat) return
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'm') {
        const target = event.target instanceof Element ? event.target : null
        const active = typeof document !== 'undefined' && document.activeElement instanceof Element
          ? document.activeElement
          : null
        if (isEditableElement(target) || isEditableElement(active)) return
        event.preventDefault()
        void panic.toggle()
      }
    }
    const onCustomToggle = (event: Event) => {
      const custom = event as CustomEvent<{ muted?: unknown } | null | undefined>
      const rawMuted = custom.detail !== null && typeof custom.detail === 'object' ? custom.detail.muted : undefined
      const muted = typeof rawMuted === 'boolean' ? rawMuted : undefined
      void panic.toggle(muted)
    }
    const onProactiveSyncEvent = (event: Event) => {
      const custom = event as CustomEvent<Record<string, unknown> | null | undefined>
      const detail = custom.detail
      if (!isObjectRecord(detail)) return
      const preset = detail.vibePreset
      if (isVibePreset(preset)) {
        const companion = optionalCompanion(ctx)
        const setVibe = companion !== undefined ? getOptionalMethod(companion, 'setVibePreset') : undefined
        if (setVibe !== undefined && companion !== undefined) {
          void Promise.resolve(setVibe.call(companion, preset, syncAbort.signal)).catch(() => {})
        }
      }
      if (typeof detail.ambientSightEnabled === 'boolean') {
        const obs = optionalService(ctx, 'remote.avenloObservation')
        const setAmbient = obs !== undefined ? getOptionalMethod(obs, 'setAmbientEnabled') : undefined
        if (setAmbient !== undefined && obs !== undefined) {
          void Promise.resolve(setAmbient.call(obs, detail.ambientSightEnabled, syncAbort.signal)).catch(() => {})
        }
      }
      if (detail.source !== 'pet-settings') {
        const pet = optionalService(ctx, 'remote.avenloPet')
        const setProactive = pet !== undefined ? getOptionalMethod(pet, 'setProactiveSettings') : undefined
        if (setProactive !== undefined && pet !== undefined) {
          void Promise.resolve(setProactive.call(pet, detail, syncAbort.signal)).catch(() => {})
        }
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener(PANIC_TOGGLE_EVENT, onCustomToggle)
      window.addEventListener(PROACTIVE_SYNC_EVENT, onProactiveSyncEvent)
    }
    return () => {
      syncAbort.abort()
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener(PANIC_TOGGLE_EVENT, onCustomToggle)
        window.removeEventListener(PROACTIVE_SYNC_EVENT, onProactiveSyncEvent)
      }
      panic.dispose()
    }
  })
  // Avenlo: hide the sidebar footer panic-mute button for a cleaner Codex-inspired sidebar;
  // keyboard shortcut (Ctrl/Cmd+Shift+M) and PANIC_TOGGLE_EVENT remain active.
  ctx.inject(['configForms'], (settingsCtx) => {
    const profile = settingsCtx.configForms.get<MemoryProfileConfig>('avenlo-memory')
    const embedding = createMemoryEmbeddingSettings(profile)
    settingsCtx.effect(() => embedding.dispose)
    settingsCtx.slots.inject('settings.section', () => settingsCtx.slots.register({
      name: 'settings.section',
      id: 'avenlo-memory',
      order: 52,
      locale: NS,
      label: () => t('memorySettingsTitle'),
      inject: (): MemorySettingsInjected => ({
        embedding: embedding.actions,
        hooks: { embeddingSettings: embedding.store },
        readStorageDir: async (signal?: AbortSignal) => {
          try {
            const raw = await ctx.remote.avenloMemory.ownerOverview('all', 0, 0, 0, 0, signal ?? new AbortController().signal)
            const overview = replyValue(raw)
            return typeof overview.storageDir === 'string' && overview.storageDir.trim() !== ''
              ? overview.storageDir
              : undefined
          } catch {
            return undefined
          }
        },
        warmVectors: async (signal?: AbortSignal) => {
          const fn = getOptionalMethod(ctx.remote.avenloMemory, 'warmVectors')
          if (fn === undefined) return { warmed: 0, skipped: true }
          const raw = await Promise.resolve(fn.call(ctx.remote.avenloMemory, signal ?? new AbortController().signal))
          const val = unwrapDynamicReply(raw)
          if (isObjectRecord(val) && typeof val.warmed === 'number') {
            return { warmed: val.warmed, skipped: val.skipped === true }
          }
          return { warmed: 0, skipped: true }
        },
      }),
    }, MemorySettingsPage))
  })
}

function parseProactiveReply(raw: unknown): Partial<CompanionProactiveBudget> {
  if (!isObjectRecord(raw)) return {}
  return {
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(isVibePreset(raw.vibePreset) ? { vibePreset: raw.vibePreset } : {}),
    ...(typeof raw.ambientSightEnabled === 'boolean' ? { ambientSightEnabled: raw.ambientSightEnabled } : {}),
    ...(typeof raw.voiceEnabled === 'boolean' ? { voiceEnabled: raw.voiceEnabled } : {}),
    ...(typeof raw.voiceHotkey === 'string' ? { voiceHotkey: raw.voiceHotkey } : {}),
    ...(typeof raw.dailyTurnsUsed === 'number' && Number.isFinite(raw.dailyTurnsUsed) ? { dailyTurnsUsed: raw.dailyTurnsUsed } : {}),
    ...(typeof raw.dailyTokensUsed === 'number' && Number.isFinite(raw.dailyTokensUsed) ? { dailyTokensUsed: raw.dailyTokensUsed } : {}),
    ...(typeof raw.dailyMaxTurns === 'number' && Number.isFinite(raw.dailyMaxTurns) ? { dailyMaxTurns: raw.dailyMaxTurns } : {}),
    ...(typeof raw.dailyMaxTokens === 'number' && Number.isFinite(raw.dailyMaxTokens) ? { dailyMaxTokens: raw.dailyMaxTokens } : {}),
  }
}

async function readInitialPetSnapshot(pet: Record<string, unknown>, signal: AbortSignal): Promise<Partial<CompanionProactiveBudget>> {
  const watchFn = getOptionalMethod(pet, 'watch')
  if (watchFn === undefined) return {}
  const firstFrameAbort = new AbortController()
  const combined = AbortSignal.any([signal, firstFrameAbort.signal])
  try {
    const iterable = watchFn.call(pet, combined)
    if (!isObjectRecord(iterable) || typeof Reflect.get(iterable, Symbol.asyncIterator) !== 'function') return {}
    const iteratorFactory = Reflect.get(iterable, Symbol.asyncIterator) as () => AsyncIterator<unknown>
    const iterator = iteratorFactory.call(iterable)
    try {
      const step = await iterator.next()
      if (step.done || !isObjectRecord(step.value)) return {}
      const profile: unknown = Reflect.get(step.value, 'profile')
      if (!isObjectRecord(profile)) return {}
      const proactiveChat: unknown = Reflect.get(profile, 'proactiveChat')
      const chatRecord = isObjectRecord(proactiveChat) ? proactiveChat : undefined
      return {
        ...(typeof chatRecord?.enabled === 'boolean' ? { enabled: chatRecord.enabled } : {}),
        ...(isVibePreset(chatRecord?.vibePreset) ? { vibePreset: chatRecord.vibePreset } : {}),
        ...(typeof profile.ambientSightEnabled === 'boolean' ? { ambientSightEnabled: profile.ambientSightEnabled } : {}),
        ...(typeof chatRecord?.voiceEnabled === 'boolean' ? { voiceEnabled: chatRecord.voiceEnabled } : {}),
        ...(typeof chatRecord?.voiceHotkey === 'string' ? { voiceHotkey: chatRecord.voiceHotkey } : {}),
        ...(typeof chatRecord?.dailyMaxTurns === 'number' && Number.isFinite(chatRecord.dailyMaxTurns)
          ? { dailyMaxTurns: chatRecord.dailyMaxTurns }
          : {}),
        ...(typeof chatRecord?.dailyMaxTokens === 'number' && Number.isFinite(chatRecord.dailyMaxTokens)
          ? { dailyMaxTokens: chatRecord.dailyMaxTokens }
          : {}),
      }
    } finally {
      firstFrameAbort.abort()
      void iterator.return?.().catch(() => {})
    }
  } catch {
    return {}
  }
}

function createCapsuleRuntime(
  ctx: Context,
  sessionId: SessionId,
  liveExpression: LiveExpressionTracker,
): CompanionCapsuleRuntime {
  const memoryRemote = ctx.remote.avenloMemory
  const reviewDraftSingle = async (id: string, approve: boolean, signal: AbortSignal): Promise<void> => {
    if (!approve) {
      const rejectMethod = getOptionalMethod(memoryRemote, 'reject')
      if (rejectMethod !== undefined) {
        unwrapDynamicReply(await Promise.resolve(rejectMethod.call(memoryRemote, sessionId, [id], signal)))
        return
      }
    }
    const prepareOwner = getOptionalMethod(memoryRemote, 'prepareOwner')
    const commitOwner = getOptionalMethod(memoryRemote, 'commitOwner')
    const cancelOwner = getOptionalMethod(memoryRemote, 'cancelOwner')
    if (prepareOwner !== undefined && commitOwner !== undefined) {
      const plan = replyValue(await memoryRemote.prepareOwner({
        kind: 'review',
        approveIds: approve ? [id as MemoryId] : [],
        rejectIds: approve ? [] : [id as MemoryId],
      }, signal))
      let committed = false
      try {
        signal.throwIfAborted()
        replyValue(await memoryRemote.commitOwner(plan.id, signal))
        committed = true
        return
      } finally {
        if (!committed && cancelOwner !== undefined) {
          void Promise.resolve(cancelOwner.call(memoryRemote, plan.id, new AbortController().signal)).catch(() => {})
        }
      }
    }
    if (!approve) {
      throw new Error('memory: reject unavailable')
    }
    replyValue(await memoryRemote.review(sessionId, [id as MemoryId], signal))
  }

  return {
    getLiveExpression: () => liveExpression.getSnapshot(sessionId),
    subscribeLiveExpression: listener => liveExpression.subscribe(listener),
    async readCapsuleStatus(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      const [cueStatus, pendingDraftsCount, proactive, dueReviews] = await Promise.all([
        readCueStatusFromRemote(memoryRemote, effectiveSession, signal),
        readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal),
        readProactiveBudgetFromRemotes(ctx, effectiveSession, signal),
        readDueStudyReviewsFromRemote(memoryRemote, effectiveSession, 10, signal),
      ])
      liveExpression.update({ pendingCount: (cueStatus?.count ?? 0) + pendingDraftsCount }, effectiveSession)
      let teachingStyle: CompanionTeachingStyle | undefined
      const companion = optionalCompanion(ctx)
      const readHero = companion === undefined ? undefined : getOptionalMethod(companion, 'getLifeHeroSnapshot')
      if (readHero !== undefined && companion !== undefined) {
        try {
          const rawHero = unwrapDynamicReply(await Promise.resolve(readHero.call(companion, effectiveSession, signal)))
          if (isObjectRecord(rawHero)) {
            teachingStyle = parseLifeHeroSnapshot(rawHero).teachingStyle
          }
        } catch {
          // 教学风格读取失败时静默回退默认档位，不阻断胶囊面板。
        }
      }
      let sessionLens: SessionMemoryLens | undefined
      const getPolicyFn = getOptionalMethod(memoryRemote, 'getSessionPolicy')
      if (getPolicyFn !== undefined) {
        try {
          const rawPolicy = unwrapDynamicReply(await Promise.resolve(getPolicyFn.call(memoryRemote, effectiveSession, signal)))
          if (isObjectRecord(rawPolicy)) {
            const rawLens = rawPolicy.lens
            if (rawLens === 'full' || rawLens === 'workspace' || rawLens === 'incognito') {
              sessionLens = rawLens
              liveExpression.update({ sessionLens: rawLens }, effectiveSession)
            }
          }
        } catch {
          // Optional session lens read degrades silently when unavailable.
        }
      }
      return {
        ...(cueStatus === undefined ? {} : { cueStatus }),
        pendingDraftsCount,
        dueStudyReviewCount: dueReviews.length,
        proactive,
        ...(teachingStyle === undefined ? {} : { teachingStyle }),
        ...(sessionLens === undefined ? {} : { sessionLens }),
      }
    },
    async setSessionLens(targetSessionId, lens, signal) {
      const setLensFn = getOptionalMethod(memoryRemote, 'setSessionLens')
      if (setLensFn === undefined) return
      unwrapDynamicReply(await Promise.resolve(setLensFn.call(memoryRemote, targetSessionId, lens, signal)))
      liveExpression.update({ sessionLens: lens }, targetSessionId)
    },
    listDueStudyReviews: (targetSessionId, signal) =>
      readDueStudyReviewsFromRemote(memoryRemote, targetSessionId ?? sessionId, 10, signal),
    recordStudyReview: async (targetSessionId, id, rating, signal) => {
      const fn = getOptionalMethod(memoryRemote, 'recordStudyReview')
      if (fn === undefined) return {}
      const result = await (
        fn.call(memoryRemote, targetSessionId ?? sessionId, id, rating, signal) as ReturnType<typeof memoryRemote.recordStudyReview>
      )
      if (!result.ok) throw result.error
      return { promotedToMastered: result.value.promotedToMastered }
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const companion = optionalCompanion(ctx)
      const setFn = companion === undefined ? undefined : getOptionalMethod(companion, 'setTeachingStyle')
      if (setFn === undefined || companion === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      unwrapDynamicReply(await Promise.resolve(setFn.call(companion, style, signal)))
    },
    prefillSessionDraft: (targetSessionId, text) => prefillSessionDraftInContext(ctx, targetSessionId, text),
    setProactiveSettings: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (targetSessionId, trigger, signal) =>
      runConsolidateNowOnRemote(memoryRemote, targetSessionId, trigger, signal, liveExpression),
    async dismissCuePrompt(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      const dismissFn = getOptionalMethod(memoryRemote, 'dismissCuePrompt')
      if (dismissFn !== undefined) {
        unwrapDynamicReply(
          await Promise.resolve(dismissFn.call(memoryRemote, effectiveSession, signal)),
        )
      }
      const remainingDrafts = await readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal)
      liveExpression.update({ pendingCount: remainingDrafts }, effectiveSession)
    },
    approveDraft: (id, signal) => reviewDraftSingle(id, true, signal),
    rejectDraft: (id, signal) => reviewDraftSingle(id, false, signal),
    async revertMemoryWrite(id, signal) {
      const revertFn = getOptionalMethod(memoryRemote, 'revertWrite')
      if (revertFn !== undefined) {
        unwrapDynamicReply(
          await Promise.resolve(revertFn.call(memoryRemote, sessionId, id as MemoryId, signal)),
        )
        return
      }
      replyValue(await memoryRemote.forget(sessionId, [id as MemoryId], signal))
    },
    openStudio() {
      const layout = optionalService(ctx, 'layout')
      const selectPanel = layout !== undefined ? getOptionalMethod(layout, 'selectPanel') : undefined
      if (selectPanel !== undefined && layout !== undefined) {
        try {
          selectPanel.call(layout, COMPANION_PANEL_ID)
          return true
        } catch {
          return false
        }
      }
      return false
    },
  }
}

/** Optional namespace is owned and mounted by the pet UI; do not mount it a second time. */
function personalTodoActions(ctx: Context): PersonalTodoActions {
  type Result = { ok: true; value: unknown } | { ok: false; error: Error }
  type Remote = {
    listTodos(signal: AbortSignal): Promise<Result>
    addTodo(input: { text: string; dueAt: number | null }, signal: AbortSignal): Promise<Result>
    updateTodo(
      id: string, patch: { text?: string; dueAt?: number | null; done?: boolean }, expectedUpdatedAt: number, signal: AbortSignal,
    ): Promise<Result>
    removeTodo(id: string, expectedUpdatedAt: number, signal: AbortSignal): Promise<Result>
  }
  const getRemote = (): Remote | undefined => {
    const value: unknown = ctx.get('remote.avenloPet')
    if (value === null || typeof value !== 'object') return undefined
    const supportedMethods = ['listTodos', 'addTodo', 'updateTodo', 'removeTodo']
    if (!supportedMethods.every(name => typeof Reflect.get(value, name) === 'function')) return undefined
    return value as Remote
  }
  const required = (): Remote => { const remote = getRemote(); if (!remote) throw new Error('个人待办暂不可用'); return remote }
  const value = async (result: Promise<Result>): Promise<unknown> => {
    const reply = await result
    if (!reply.ok) throw reply.error
    return reply.value
  }
  return {
    available: () => getRemote() !== undefined,
    async list(signal) {
      const result = await value(required().listTodos(signal))
      if (!Array.isArray(result)) throw new Error('invalid todo list')
      return result.map((item: unknown): PersonalTodo => {
        if (item === null || typeof item !== 'object') throw new Error('invalid todo item')
        const id: unknown = Reflect.get(item, 'id'), text: unknown = Reflect.get(item, 'text')
        const done: unknown = Reflect.get(item, 'done'), dueAt: unknown = Reflect.get(item, 'dueAt')
        const updatedAt: unknown = Reflect.get(item, 'updatedAt')
        if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)
          || typeof id !== 'string' || typeof text !== 'string' || typeof done !== 'boolean'
          || !(dueAt === null || typeof dueAt === 'number' && Number.isFinite(dueAt))) throw new Error('invalid todo item')
        return { id, text, done, dueAt, updatedAt }
      })
    },
    async add(input, signal) { await value(required().addTodo(input, signal)) },
    async update(id, patch, expected, signal) {
      if (await value(required().updateTodo(id, patch, expected, signal)) === null) throw new Error('待办不存在')
    },
    async remove(id, expected, signal) { if (await value(required().removeTodo(id, expected, signal)) === 0) throw new Error('待办不存在') },
  }
}

function entryActions(ctx: Context, sessionId: SessionId, liveExpression?: LiveExpressionTracker): MemoryEntryInjected {
  const companion = optionalCompanion(ctx)
  return {
    sessionId,
    listEscalations: (targetSessionId, signal) => listEscalationsFromCompanion(ctx, targetSessionId ?? sessionId, signal),
    acknowledgeEscalation: (id, signal) => acknowledgeEscalationOnCompanion(ctx, id, signal),
    ...(companion === undefined ? {} : {
      companionActions: humanCompanionActions(ctx, liveExpression),
      setGrowthEnabled: async (enabled: boolean, signal: AbortSignal) => {
        replyValue(await companion.setGrowthEnabled(sessionId, enabled, signal))
        return {}
      },
    }),
    setPreference: async (id, update, expected, signal) => {
      const result = await ctx.remote.avenloMemory.setSessionPreference(sessionId, id, update, expected, signal)
      if (!result.ok) throw result.error
    },
    review: async (ids, signal) => {
      const result = await ctx.remote.avenloMemory.review(sessionId, ids, signal)
      if (!result.ok) throw result.error
      return { cancelled: result.value.approve.length + result.value.reject.length === 0 }
    },
    remember: async (text, category, scope, expiresAt, signal) => {
      const result = await ctx.remote.avenloMemory.remember(sessionId, text, category, scope, expiresAt, signal)
      if (!result.ok) throw result.error
      return result.value
    },
    correct: async (id, text, expiresAt, signal) => {
      const result = await ctx.remote.avenloMemory.correct(sessionId, id, text, expiresAt, signal)
      if (!result.ok) throw result.error
      return result.value
    },
    forget: async (ids, signal) => {
      const result = await ctx.remote.avenloMemory.forget(sessionId, ids, signal)
      if (!result.ok) throw result.error
      return {}
    },
    changeScope: async (id, kind, signal) => {
      const result = await ctx.remote.avenloMemory.changeScope(sessionId, id, kind, signal)
      if (!result.ok) throw result.error
      return result.value
    },
    undo: async (id, signal) => {
      const result = await ctx.remote.avenloMemory.undo(sessionId, id, signal)
      if (!result.ok) throw result.error
      return {}
    },
    promoteToGlobal: async (id, signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'moveOrPromote')
      if (fn === undefined) return {}
      const result = await (fn.call(ctx.remote.avenloMemory, sessionId, id, { scopeKind: 'global' }, signal) as ReturnType<typeof ctx.remote.avenloMemory.moveOrPromote>)
      if (!result.ok) throw result.error
      return {}
    },
    reverifyRecord: async (id, signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'moveOrPromote')
      if (fn === undefined) return {}
      const result = await (
        fn.call(ctx.remote.avenloMemory, sessionId, id, {}, signal) as ReturnType<typeof ctx.remote.avenloMemory.moveOrPromote>
      )
      if (!result.ok) throw result.error
      return {}
    },
    listDueStudyReviews: (signal, limit = 10) =>
      readDueStudyReviewsFromRemote(ctx.remote.avenloMemory, sessionId, limit, signal),
    recordStudyReview: async (id, rating, signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'recordStudyReview')
      if (fn === undefined) return {}
      const result = await (
        fn.call(ctx.remote.avenloMemory, sessionId, id, rating, signal) as ReturnType<typeof ctx.remote.avenloMemory.recordStudyReview>
      )
      if (!result.ok) throw result.error
      return { promotedToMastered: result.value.promotedToMastered }
    },
    listPendingSuggestions: (targetSessionId, signal) =>
      readPendingSuggestionsFromRemote(ctx.remote.avenloMemory, targetSessionId, signal),
    settlePendingSuggestions: (targetSessionId, signal) =>
      settlePendingSuggestionsOnRemote(ctx.remote.avenloMemory, targetSessionId, signal),
    dismissPendingSuggestions: (targetSessionId, signal) =>
      dismissPendingSuggestionsOnRemote(ctx.remote.avenloMemory, targetSessionId, signal),
    rollbackCausalClosure: async (targetId, signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'rollbackCausalClosure')
      if (fn === undefined) return {}
      const result = await (
        fn.call(ctx.remote.avenloMemory, sessionId, targetId, signal) as ReturnType<typeof ctx.remote.avenloMemory.rollbackCausalClosure>
      )
      if (!result.ok) throw result.error
      return {}
    },
    inspectHealth: async (signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'inspectHealth')
      if (fn === undefined) return emptyMemoryHealthReport()
      return replyValue(await (
        fn.call(ctx.remote.avenloMemory, sessionId, signal) as ReturnType<typeof ctx.remote.avenloMemory.inspectHealth>
      ))
    },
    runDreamHygiene: async (signal) => {
      const fn = getOptionalMethod(ctx.remote.avenloMemory, 'runDreamHygiene')
      if (fn === undefined) return emptyDreamHygieneResult()
      return replyValue(await (
        fn.call(ctx.remote.avenloMemory, sessionId, signal) as ReturnType<typeof ctx.remote.avenloMemory.runDreamHygiene>
      ))
    },
    setCautious: async (enabled, signal) => {
      const result = await ctx.remote.avenloMemory.setCautious(sessionId, enabled, signal)
      if (!result.ok) throw result.error
      return {}
    },
    removeRecent: async (id, signal) => {
      const result = await ctx.remote.avenloMemory.removeRecent(sessionId, id, signal)
      if (!result.ok) throw result.error
      return {}
    },
    unshareRecent: async (id, signal) => {
      const result = await ctx.remote.avenloMemory.unshareRecent(sessionId, id, signal)
      if (!result.ok) throw result.error
      return {}
    },
  }
}

function parseEscalationList(raw: unknown): readonly CompanionAttentionEscalation[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isObjectRecord)
    .flatMap((entry): readonly CompanionAttentionEscalation[] => {
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      const title = typeof entry.title === 'string' ? entry.title.trim() : ''
      if (!id || !title) return []
      const severity: CompanionAttentionEscalation['severity'] = entry.severity === 'critical'
        ? 'critical'
        : entry.severity === 'info'
          ? 'info'
          : 'warning'
      const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim().length > 0
        ? entry.sessionId.trim()
        : null
      const kind = typeof entry.kind === 'string' ? entry.kind : ''
      const detail = typeof entry.detail === 'string' && entry.detail.trim().length > 0 ? entry.detail : undefined
      const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0
      const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : createdAt
      const occurrences = typeof entry.occurrences === 'number' && Number.isFinite(entry.occurrences) && entry.occurrences >= 1
        ? Math.floor(entry.occurrences)
        : 1
      return [{
        id,
        sessionId,
        kind,
        title,
        ...(detail === undefined ? {} : { detail }),
        severity,
        createdAt,
        updatedAt,
        occurrences,
        suspended: entry.suspended === true,
      }]
    })
}

async function listEscalationsFromCompanion(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionAttentionEscalation[]> {
  const companion = optionalCompanion(ctx)
  if (companion === undefined) return []
  const listFn = getOptionalMethod(companion, 'listEscalations')
  if (listFn === undefined) return []
  try {
    const raw = unwrapDynamicReply(await Promise.resolve(listFn.call(companion, sessionId, signal)))
    return parseEscalationList(raw)
  } catch {
    return []
  }
}

async function acknowledgeEscalationOnCompanion(
  ctx: Context,
  id: string,
  signal: AbortSignal,
): Promise<boolean> {
  const companion = optionalCompanion(ctx)
  if (companion === undefined) return false
  const ackFn = getOptionalMethod(companion, 'acknowledgeEscalation')
  if (ackFn === undefined) return false
  try {
    const raw = unwrapDynamicReply(await Promise.resolve(ackFn.call(companion, id, signal)))
    return raw === true
  } catch {
    return false
  }
}

function readAvailableRootSessions(ctx: Context): readonly CompanionRootSessionOption[] {
  const sessions: unknown = Reflect.get(ctx, 'sessions')
  if (sessions === null || typeof sessions !== 'object') return []
  const list: unknown = Reflect.get(sessions, 'list')
  const listGetSnapshot: unknown = list !== null && typeof list === 'object' ? Reflect.get(list, 'getSnapshot') : undefined
  const directGetSnapshot: unknown = Reflect.get(sessions, 'getSnapshot')
  const target = typeof listGetSnapshot === 'function' ? list : sessions
  const getSnapshot = typeof listGetSnapshot === 'function' ? listGetSnapshot : directGetSnapshot
  if (typeof getSnapshot !== 'function') return []
  try {
    const snapshot: unknown = Reflect.apply(getSnapshot, target, [])
    if (snapshot === null || typeof snapshot !== 'object') return []
    const byId: unknown = Reflect.get(snapshot, 'byId')
    if (byId === null || typeof byId !== 'object') return []
    const items: { id: string; label: string; updatedAt: number; live?: boolean }[] = []
    for (const entry of Object.values(byId)) {
      if (entry === null || typeof entry !== 'object') continue
      const id: unknown = Reflect.get(entry, 'id')
      const parentId: unknown = Reflect.get(entry, 'parentId')
      const origin: unknown = Reflect.get(entry, 'origin')
      if (typeof id !== 'string' || id.trim().length === 0 || parentId !== undefined || origin === 'subagent') continue
      const displayTitle: unknown = Reflect.get(entry, 'displayTitle')
      const updatedAt: unknown = Reflect.get(entry, 'updatedAt')
      const retainedBy: unknown = Reflect.get(entry, 'retainedBy')
      const hasRetainedMeta = retainedBy !== null && typeof retainedBy === 'object'
      const mainView: unknown = hasRetainedMeta ? Reflect.get(retainedBy, 'mainView') : undefined
      const live = hasRetainedMeta ? (typeof mainView === 'number' && mainView > 0) : undefined
      const label = typeof displayTitle === 'string' && displayTitle.trim().length > 0
        ? `${displayTitle.trim()} (${id})`
        : id
      items.push({
        id,
        label,
        updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : 0,
        ...(live === undefined ? {} : { live }),
      })
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    return items.map(({ id, label, live }) => (
      live === undefined ? { id, label } : { id, label, live }
    ))
  } catch {
    return []
  }
}

async function readPendingDraftCountFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  signal: AbortSignal,
): Promise<number> {
  try {
    const overviewFn = sessionId !== undefined ? getOptionalMethod(memoryRemote, 'overview') : undefined
    if (overviewFn !== undefined && sessionId !== undefined) {
      const raw = unwrapDynamicReply(await Promise.resolve(overviewFn.call(memoryRemote, sessionId, 0, 0, 0, 0, signal)))
      if (isObjectRecord(raw) && typeof raw.pendingTotal === 'number' && Number.isFinite(raw.pendingTotal)) {
        return Math.max(0, Math.floor(raw.pendingTotal))
      }
    }
    const ownerOverviewFn = getOptionalMethod(memoryRemote, 'ownerOverview')
    if (ownerOverviewFn !== undefined) {
      const raw = unwrapDynamicReply(await Promise.resolve(ownerOverviewFn.call(memoryRemote, 'all', 0, 0, 0, 0, signal)))
      if (isObjectRecord(raw) && typeof raw.pendingTotal === 'number' && Number.isFinite(raw.pendingTotal)) {
        return Math.max(0, Math.floor(raw.pendingTotal))
      }
    }
  } catch (err) {
    // 忽略可选待确认草稿计数读取失败，避免阻塞胶囊状态刷新。
    void err
  }
  return 0
}

async function readCueStatusFromRemote(
  memoryRemote: object,
  sessionId: string | undefined,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<MemoryDigestCueInfo | undefined> {
  const getCueStatus = getOptionalMethod(memoryRemote, 'getCueStatus')
  if (getCueStatus === undefined) return undefined
  try {
    const rawCue = unwrapDynamicReply(
      await Promise.resolve(getCueStatus.call(memoryRemote, sessionId, signal)),
    )
    if (isObjectRecord(rawCue) && typeof rawCue.count === 'number') {
      const cueStatus: MemoryDigestCueInfo = {
        count: rawCue.count,
        shouldPrompt: rawCue.shouldPrompt === true,
        ...(typeof rawCue.lastDreamDay === 'string' ? { lastDreamDay: rawCue.lastDreamDay } : {}),
      }
      liveExpression?.update({ pendingCount: rawCue.count }, sessionId)
      return cueStatus
    }
  } catch (err) {
    // Optional cue status is skipped when unsupported by the connected Host.
    void err
  }
  return undefined
}

function parsePetDigestItems(raw: unknown): readonly CompanionPetDigestItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isObjectRecord)
    .filter(item => typeof item.id === 'string' && (typeof item.summary === 'string' || typeof item.text === 'string'))
    .slice(0, 3)
    .map((item): CompanionPetDigestItem => {
      const rawKind = item.kind
      const kind: CompanionPetDigestItem['kind'] = rawKind === 'habit' || rawKind === 'promise' ? rawKind : 'topic'
      const rawCategory = item.category
      const category: CompanionPetDigestItem['category'] =
        rawCategory === 'user_fact' || rawCategory === 'ai_background' || rawCategory === 'shared_experience'
          ? rawCategory
          : 'cue'
      const body = typeof item.text === 'string' ? item.text : typeof item.summary === 'string' ? item.summary : ''
      const brief = typeof item.summary === 'string' && item.summary.trim().length > 0 ? item.summary : body
      return {
        id: String(item.id),
        kind,
        category,
        text: body,
        summary: brief,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      }
    })
}

async function readPetDigestFromRemote(
  ctx: Context,
  memoryRemote: object,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionPetDigestItem[]> {
  const remoteFn = getOptionalMethod(memoryRemote, 'getPetDigest')
  if (remoteFn !== undefined) {
    const raw = unwrapDynamicReply(await Promise.resolve(remoteFn.call(memoryRemote, sessionId, signal)))
    return parsePetDigestItems(raw)
  }
  const digestSvc = optionalService(ctx, 'avenloMemoryDigest')
  const localFn = digestSvc !== undefined ? getOptionalMethod(digestSvc, 'getPetDigest') : undefined
  if (localFn !== undefined && digestSvc !== undefined) {
    return parsePetDigestItems(localFn.call(digestSvc))
  }
  throw new Error('avenloMemory: getPetDigest is unavailable on this transport')
}

const PROACTIVE_FALLBACK_STORAGE_KEY = 'avenlo.companion.proactive-budget.v1'

function localCalendarDay(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function readLocalProactiveFallback(): Partial<CompanionProactiveBudget> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(PROACTIVE_FALLBACK_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return {}
    return parseProactiveReply(JSON.parse(raw))
  } catch {
    return {}
  }
}

function writeLocalProactiveFallback(patch: CompanionProactiveBudgetPatch): Partial<CompanionProactiveBudget> {
  const merged: Partial<CompanionProactiveBudget> = {
    ...readLocalProactiveFallback(),
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.vibePreset === undefined ? {} : { vibePreset: patch.vibePreset }),
    ...(patch.ambientSightEnabled === undefined ? {} : { ambientSightEnabled: patch.ambientSightEnabled }),
    ...(patch.voiceEnabled === undefined ? {} : { voiceEnabled: patch.voiceEnabled }),
    ...(patch.voiceHotkey === undefined ? {} : { voiceHotkey: patch.voiceHotkey }),
    ...(patch.dailyMaxTurns === undefined ? {} : { dailyMaxTurns: patch.dailyMaxTurns }),
    ...(patch.dailyMaxTokens === undefined ? {} : { dailyMaxTokens: patch.dailyMaxTokens }),
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROACTIVE_FALLBACK_STORAGE_KEY, JSON.stringify(merged))
    } catch {
      // Blocked storage degrades silently; companion-side persistence still carries settings.
    }
  }
  return merged
}

async function readProactiveFromCompanionFallback(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Partial<CompanionProactiveBudget>> {
  const local = readLocalProactiveFallback()
  const companion = optionalCompanion(ctx)
  if (companion === undefined) return local
  let lifePart: Partial<CompanionProactiveBudget> = {}
  const lifeOverviewFn = getOptionalMethod(companion, 'lifeOverview')
  if (lifeOverviewFn !== undefined) {
    try {
      const raw = unwrapDynamicReply(await Promise.resolve(lifeOverviewFn.call(companion, localCalendarDay(), signal)))
      const settings = isObjectRecord(raw) && isObjectRecord(raw.settings) ? raw.settings : undefined
      if (settings !== undefined) {
        lifePart = {
          ...(typeof settings.proactiveEnabled === 'boolean' ? { enabled: settings.proactiveEnabled } : {}),
          ...(typeof settings.proactiveVoiceEnabled === 'boolean' ? { voiceEnabled: settings.proactiveVoiceEnabled } : {}),
          ...(typeof settings.proactiveVoiceHotkey === 'string' ? { voiceHotkey: settings.proactiveVoiceHotkey } : {}),
          ...(typeof settings.proactiveDailyMaxTurns === 'number' && Number.isFinite(settings.proactiveDailyMaxTurns)
            ? { dailyMaxTurns: settings.proactiveDailyMaxTurns }
            : {}),
          ...(typeof settings.proactiveDailyMaxTokens === 'number' && Number.isFinite(settings.proactiveDailyMaxTokens)
            ? { dailyMaxTokens: settings.proactiveDailyMaxTokens }
            : {}),
        }
      }
    } catch {
      // Older companion hosts without lifeOverview or proactive keys safely fall back to local mirror.
    }
  }
  let heroVibe: CompanionVibePreset | undefined
  const heroFn = getOptionalMethod(companion, 'getLifeHeroSnapshot')
  if (heroFn !== undefined) {
    try {
      const rawHero = unwrapDynamicReply(await Promise.resolve(heroFn.call(companion, sessionId, signal)))
      if (isObjectRecord(rawHero) && isVibePreset(rawHero.vibePreset)) {
        heroVibe = rawHero.vibePreset
      }
    } catch {
      // Ignore optional hero vibe hydration errors.
    }
  }
  return {
    ...local,
    ...lifePart,
    ...(heroVibe === undefined ? {} : { vibePreset: heroVibe }),
  }
}

/**
 * Read the companion proactive-budget settings from remote pet/companion services with local fallback.
 * @param ctx - Client Cordis context holding optional remote service proxies.
 * @param sessionId - Optional active session id used for fallback queries.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @returns Partial proactive-budget snapshot parsed from remote or fallback state.
 */
export async function readProactiveBudgetFromRemotes(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Partial<CompanionProactiveBudget>> {
  const pet = optionalService(ctx, 'remote.avenloPet')
  if (pet === undefined) return readProactiveFromCompanionFallback(ctx, sessionId, signal)
  const getProactive = getOptionalMethod(pet, 'getProactiveSettings') ?? getOptionalMethod(pet, 'getProactiveBudget')
  if (getProactive !== undefined) {
    try {
      const raw = getProactive.name === 'getProactiveSettings' || getOptionalMethod(pet, 'getProactiveSettings') === getProactive
        ? await Promise.resolve(getProactive.call(pet, {}, signal))
        : await Promise.resolve(getProactive.call(pet, signal))
      return parseProactiveReply(unwrapDynamicReply(raw))
    } catch (err) {
      void err
      return readInitialPetSnapshot(pet, signal)
    }
  }
  return readInitialPetSnapshot(pet, signal)
}

async function setVibePresetOnCompanion(
  ctx: Context,
  preset: CompanionVibePreset,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<void> {
  const companion = optionalCompanion(ctx)
  if (companion !== undefined) {
    const setVibe = getOptionalMethod(companion, 'setVibePreset')
    if (setVibe !== undefined) {
      unwrapDynamicReply(await Promise.resolve(setVibe.call(companion, preset, signal)))
    } else {
      const setProactivity = getOptionalMethod(companion, 'setProactivity')
      if (setProactivity !== undefined) {
        unwrapDynamicReply(
          await Promise.resolve(setProactivity.call(companion, VIBE_PROACTIVITY_FALLBACK[preset], signal)),
        )
      } else if (typeof companion.setSilent === 'function') {
        replyValue(await companion.setSilent(preset === 'focus-silent', signal))
      }
    }
  }
  liveExpression?.update({ silent: preset === 'focus-silent' })
}

/**
 * Persist a companion proactive-budget patch to remote pet/companion services and sync local fallback.
 * @param ctx - Client Cordis context holding optional remote service proxies.
 * @param patch - Partial proactive-budget update requested by the user.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @param liveExpression - Optional live-expression tracker updated when silent vibe changes.
 * @returns Resulting partial proactive-budget snapshot after persistence.
 */
export async function writeProactiveBudgetToRemotes(
  ctx: Context,
  patch: CompanionProactiveBudgetPatch,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<Partial<CompanionProactiveBudget>> {
  const pet = optionalService(ctx, 'remote.avenloPet')
  const writer = pet !== undefined
    ? (getOptionalMethod(pet, 'setProactiveBudget') ?? getOptionalMethod(pet, 'setProactiveSettings'))
    : undefined
  if (writer !== undefined && pet !== undefined) {
    const raw = unwrapDynamicReply(await Promise.resolve(writer.call(pet, patch, signal)))
    if (patch.vibePreset !== undefined) {
      liveExpression?.update({ silent: patch.vibePreset === 'focus-silent' })
    }
    const parsed = parseProactiveReply(raw)
    writeLocalProactiveFallback(patch)
    return parsed
  }
  if (patch.vibePreset !== undefined) {
    await setVibePresetOnCompanion(ctx, patch.vibePreset, signal, liveExpression)
  }
  const lifeSettingsPatch: Record<string, unknown> = {}
  if (patch.enabled !== undefined) lifeSettingsPatch.proactiveEnabled = patch.enabled
  if (patch.voiceEnabled !== undefined) lifeSettingsPatch.proactiveVoiceEnabled = patch.voiceEnabled
  if (patch.voiceHotkey !== undefined) lifeSettingsPatch.proactiveVoiceHotkey = patch.voiceHotkey
  if (patch.dailyMaxTurns !== undefined) lifeSettingsPatch.proactiveDailyMaxTurns = patch.dailyMaxTurns
  if (patch.dailyMaxTokens !== undefined) lifeSettingsPatch.proactiveDailyMaxTokens = patch.dailyMaxTokens
  if (Object.keys(lifeSettingsPatch).length > 0) {
    const companion = optionalCompanion(ctx)
    const applyLifeFn = companion === undefined ? undefined : getOptionalMethod(companion, 'applyLife')
    if (applyLifeFn !== undefined && companion !== undefined) {
      try {
        unwrapDynamicReply(await Promise.resolve(applyLifeFn.call(companion, {
          kind: 'settings',
          settings: lifeSettingsPatch,
        }, signal)))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!message.includes('unknown setting')) {
          throw err
        }
      }
    }
  }
  return writeLocalProactiveFallback(patch)
}

function isBriefingSource(value: unknown): value is CompanionDailyBriefingSource {
  return value === 'pet-todo' || value === 'companion-promise' || value === 'memory-promise'
}

function isBriefingCue(value: unknown): value is CompanionDailyBriefingCue {
  return value === 'overdue'
    || value === 'due-soon'
    || value === 'time-window'
    || value === 'return-greeting'
    || value === 'idle-gentle'
}

function parseDailyBriefingItems(raw: unknown): readonly CompanionDailyBriefingItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isObjectRecord)
    .flatMap((entry): readonly CompanionDailyBriefingItem[] => {
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      const text = typeof entry.text === 'string' ? entry.text.trim() : ''
      if (id.length === 0 || text.length === 0 || !isBriefingSource(entry.source)) return []
      const triggerCue: CompanionDailyBriefingCue = isBriefingCue(entry.triggerCue) ? entry.triggerCue : 'idle-gentle'
      const priority = typeof entry.priority === 'number' && Number.isFinite(entry.priority) ? entry.priority : 30
      const dueAt = typeof entry.dueAt === 'number' && Number.isFinite(entry.dueAt) && entry.dueAt > 0
        ? entry.dueAt
        : undefined
      const targetDate = typeof entry.targetDate === 'string' && entry.targetDate.trim().length > 0
        ? entry.targetDate.trim()
        : undefined
      const rawId = typeof entry.rawId === 'string' && entry.rawId.trim().length > 0 ? entry.rawId.trim() : undefined
      const updatedAt = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : undefined
      return [{
        id,
        source: entry.source,
        text,
        ...(dueAt === undefined ? {} : { dueAt }),
        ...(targetDate === undefined ? {} : { targetDate }),
        triggerCue,
        priority,
        ...(rawId === undefined ? {} : { rawId }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
      }]
    })
}

function normalizeBriefingKey(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replaceAll(/[\p{P}\p{S}\s]+/gu, '')
}

/**
 * Read daily briefing items from the pet Remote when available, falling back to
 * local aggregation across personal todos, companion life hero promises, and memory promises.
 * @param ctx - Client Cordis context.
 * @param sessionId - Optional active Session id used to scope remote reads.
 * @param signal - Abort signal cancelling in-flight remote calls.
 * @returns Deduplicated briefing items ordered by priority.
 */
export async function readDailyBriefingFromRemotes(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<readonly CompanionDailyBriefingItem[]> {
  const pet = optionalService(ctx, 'remote.avenloPet')
  const remoteBriefing = pet === undefined ? undefined : getOptionalMethod(pet, 'getDailyBriefing')
  if (remoteBriefing !== undefined && pet !== undefined) {
    try {
      const raw = unwrapDynamicReply(
        await Promise.resolve(remoteBriefing.call(pet, { ...(sessionId ? { sessionId } : {}), maxItems: 6 }, signal)),
      )
      return parseDailyBriefingItems(raw)
    } catch {
      // Fall back to client-side aggregation across companion/memory/todos when pet remote is unavailable.
    }
  }

  const byKey = new Map<string, CompanionDailyBriefingItem>()
  const nowMs = Date.now()
  const today = localCalendarDay()
  const pushUnique = (item: CompanionDailyBriefingItem): void => {
    const key = normalizeBriefingKey(item.text)
    if (!key) return
    const existing = byKey.get(key)
    if (
      existing === undefined
      || item.priority > existing.priority
      || (item.priority === existing.priority && item.id.localeCompare(existing.id) < 0)
    ) {
      byKey.set(key, item)
    }
  }

  const todos = personalTodoActions(ctx)
  if (todos.available()) {
    try {
      const list = await todos.list(signal)
      for (const todo of list) {
        if (todo.done) continue
        const dueAt = todo.dueAt !== null && todo.dueAt > 0 ? todo.dueAt : undefined
        const triggerCue: CompanionDailyBriefingCue = dueAt === undefined
          ? 'idle-gentle'
          : dueAt <= nowMs
            ? 'overdue'
            : dueAt - nowMs <= 2 * 60 * 60_000
              ? 'due-soon'
              : dueAt - nowMs <= 24 * 60 * 60_000
                ? 'time-window'
                : 'idle-gentle'
        const priority = triggerCue === 'overdue'
          ? 103
          : triggerCue === 'due-soon'
            ? 88
            : triggerCue === 'time-window'
              ? 68
              : dueAt === undefined
                ? 33
                : 43
        pushUnique({
          id: `todo:${todo.id}`,
          source: 'pet-todo',
          text: todo.text,
          ...(dueAt === undefined ? {} : { dueAt }),
          triggerCue,
          priority,
          rawId: todo.id,
          updatedAt: todo.updatedAt,
        })
      }
    } catch {
      // Ignore optional todo fallback failures.
    }
  }

  const companion = optionalCompanion(ctx)
  const readHero = companion === undefined ? undefined : getOptionalMethod(companion, 'getLifeHeroSnapshot')
  if (readHero !== undefined && companion !== undefined) {
    try {
      const rawHero = unwrapDynamicReply(await Promise.resolve(readHero.call(companion, sessionId, signal)))
      if (isObjectRecord(rawHero)) {
        const hero = parseLifeHeroSnapshot(rawHero)
        for (const promise of hero.ambientNow.duePromises) {
          const triggerCue: CompanionDailyBriefingCue = promise.targetDate && promise.targetDate < today
            ? 'overdue'
            : promise.targetDate === today
              ? 'time-window'
              : 'idle-gentle'
          const priority = triggerCue === 'overdue' ? 92 : triggerCue === 'time-window' ? 72 : 42
          pushUnique({
            id: `promise:${promise.id}`,
            source: 'companion-promise',
            text: promise.text,
            ...(promise.targetDate ? { targetDate: promise.targetDate } : {}),
            triggerCue,
            priority,
            rawId: promise.id,
          })
        }
      }
    } catch {
      // Ignore optional companion hero fallback failures.
    }
  }

  try {
    const digestItems = await readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal)
    for (const item of digestItems) {
      if (item.kind !== 'promise') continue
      pushUnique({
        id: `mem:${item.id}`,
        source: 'memory-promise',
        text: item.summary || item.text,
        triggerCue: 'return-greeting',
        priority: 31,
        rawId: item.id,
      })
    }
  } catch {
    // Ignore optional memory digest fallback failures.
  }

  return [...byKey.values()]
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
    .slice(0, 6)
}

function isMemoryRecordLike(value: unknown): value is MemoryRecord {
  return isObjectRecord(value) && typeof value.id === 'string' && typeof value.text === 'string'
}

function parseDueStudyReviewItems(raw: unknown): readonly MemoryDueStudyReviewItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isObjectRecord)
    .flatMap((entry): readonly MemoryDueStudyReviewItem[] => {
      if (!isMemoryRecordLike(entry.record)) return []
      const urgency = typeof entry.urgency === 'number' && Number.isFinite(entry.urgency) ? entry.urgency : 0.5
      return [{ record: entry.record, urgency }]
    })
}

async function readDueStudyReviewsFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  limit: number,
  signal: AbortSignal,
): Promise<readonly MemoryDueStudyReviewItem[]> {
  try {
    if (sessionId === undefined) {
      const ownerFn = getOptionalMethod(memoryRemote, 'listOwnerDueStudyReviews')
      if (ownerFn === undefined) return []
      const raw = unwrapDynamicReply(await Promise.resolve(ownerFn.call(memoryRemote, limit, signal)))
      return parseDueStudyReviewItems(raw)
    }
    const fn = getOptionalMethod(memoryRemote, 'listDueStudyReviews')
    if (fn === undefined) return []
    const raw = unwrapDynamicReply(await Promise.resolve(fn.call(memoryRemote, sessionId, limit, signal)))
    return parseDueStudyReviewItems(raw)
  } catch {
    return []
  }
}

async function readPendingSuggestionsFromRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<MemoryPendingSuggestionsSummary> {
  const fn = getOptionalMethod(memoryRemote, 'listPendingSubagentProposals')
  if (fn === undefined) return { count: 0, previews: [] }
  try {
    const raw = unwrapDynamicReply(await Promise.resolve(fn.call(memoryRemote, sessionId, signal)))
    if (!isObjectRecord(raw) || typeof raw.count !== 'number') return { count: 0, previews: [] }
    const previews = Array.isArray(raw.previews)
      ? raw.previews
        .filter(isObjectRecord)
        .filter(item => typeof item.id === 'string' && typeof item.text === 'string')
        .map(item => ({ id: String(item.id), text: String(item.text) }))
      : []
    return { count: Math.max(0, Math.floor(raw.count)), previews }
  } catch {
    return { count: 0, previews: [] }
  }
}

async function settlePendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly committed: number; readonly drafts: number; readonly abstained: number }> {
  const fn = getOptionalMethod(memoryRemote, 'settleSubagentProposals')
  if (fn === undefined) return { committed: 0, drafts: 0, abstained: 0 }
  const raw = unwrapDynamicReply(await Promise.resolve(fn.call(memoryRemote, sessionId, signal)))
  if (!isObjectRecord(raw)) return { committed: 0, drafts: 0, abstained: 0 }
  return {
    committed: Array.isArray(raw.committed) ? raw.committed.length : 0,
    drafts: Array.isArray(raw.drafts) ? raw.drafts.length : 0,
    abstained: typeof raw.abstained === 'number' && Number.isFinite(raw.abstained) ? raw.abstained : 0,
  }
}

async function dismissPendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly dismissed: number }> {
  const fn = getOptionalMethod(memoryRemote, 'dismissSubagentProposals')
  if (fn === undefined) return { dismissed: 0 }
  const raw = unwrapDynamicReply(await Promise.resolve(fn.call(memoryRemote, sessionId, signal)))
  if (!isObjectRecord(raw) || typeof raw.dismissed !== 'number') return { dismissed: 0 }
  return { dismissed: Math.max(0, Math.floor(raw.dismissed)) }
}

async function runConsolidateNowOnRemote(
  memoryRemote: Context['remote']['avenloMemory'],
  targetSessionId: SessionId,
  trigger: 'manual' | 'compaction',
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<CompanionConsolidateResult> {
  const consolidateFn = getOptionalMethod(memoryRemote, 'consolidateNow')
  if (consolidateFn !== undefined) {
    const raw = unwrapDynamicReply(
      await Promise.resolve(consolidateFn.call(memoryRemote, targetSessionId, trigger, signal)),
    )
    if (isObjectRecord(raw)) {
      const committed = Array.isArray(raw.committed)
        ? raw.committed
          .filter(isObjectRecord)
          .filter(row => typeof row.id === 'string' && typeof row.text === 'string')
          .map(row => ({
            id: String(row.id),
            text: String(row.text),
            sourceRefs: Array.isArray(row.sourceRefs)
              ? row.sourceRefs.filter((ref): ref is string => typeof ref === 'string')
              : [],
          }))
        : []
      const drafts = Array.isArray(raw.drafts)
        ? raw.drafts
          .filter(isObjectRecord)
          .filter(row => typeof row.id === 'string' && typeof row.text === 'string')
          .map(row => ({
            id: String(row.id),
            text: String(row.text),
            reason: typeof row.reason === 'string' ? row.reason : '',
          }))
        : []
      liveExpression?.update({ pendingCount: drafts.length }, targetSessionId)
      return {
        committed,
        drafts,
        ...(typeof raw.skippedReason === 'string' ? { skippedReason: raw.skippedReason } : {}),
      }
    }
  }
  if (typeof memoryRemote.requestReview === 'function') {
    const fallback = replyValue(await memoryRemote.requestReview(targetSessionId, signal))
    return {
      committed: [],
      drafts: [],
      skippedReason: fallback.text.trim(),
    }
  }
  return { committed: [], drafts: [] }
}

function isRelationshipStageId(value: unknown): value is CompanionRelationshipStageId {
  return value === 'acquaintance'
    || value === 'warming'
    || value === 'partner'
    || value === 'tacit'
    || value === 'soulmate'
}

function isExtendedPetAction(value: unknown): value is CompanionExtendedPetAction {
  return value === 'sleep'
    || value === 'wake'
    || value === 'feed'
    || value === 'petting'
    || value === 'drink'
    || value === 'poke'
    || value === 'tickle'
    || value === 'soothe'
    || value === 'tail-slap'
    || value === 'sulking'
}

function parseAmbientSnapshot(raw: unknown): CompanionAmbientNow {
  const obj = isObjectRecord(raw) ? raw : {}
  const duePromises: CompanionAmbientPromiseItem[] = Array.isArray(obj.duePromises)
    ? obj.duePromises
      .filter(isObjectRecord)
      .filter(p => typeof p.id === 'string' && typeof p.text === 'string')
      .map(p => ({
        id: String(p.id),
        text: String(p.text),
        targetDate: typeof p.targetDate === 'string' ? p.targetDate : '',
      }))
    : []
  const timeline: CompanionAmbientTimelineItem[] = Array.isArray(obj.timeline)
    ? obj.timeline
      .filter(isObjectRecord)
      .filter(row => typeof row.title === 'string')
      .map((row): CompanionAmbientTimelineItem => ({
        title: String(row.title),
        ...(typeof row.location === 'string' ? { location: row.location } : {}),
        start: typeof row.start === 'string' ? row.start : '',
        end: typeof row.end === 'string' ? row.end : '',
        kind: row.kind === 'plan' || row.kind === 'rest' ? row.kind : 'routine',
        active: row.active === true,
      }))
    : []
  return {
    simulated: true,
    activity: typeof obj.activity === 'string' ? obj.activity : '',
    location: typeof obj.location === 'string' ? obj.location : '',
    start: typeof obj.start === 'string' ? obj.start : '',
    end: typeof obj.end === 'string' ? obj.end : '',
    resting: obj.resting === 'nap' || obj.resting === 'sleep' ? obj.resting : 'awake',
    duePromises,
    timeline,
    summary: typeof obj.summary === 'string' ? obj.summary : '',
  }
}

function parseRelationshipSnapshot(raw: unknown): CompanionRelationshipSummary {
  const obj = isObjectRecord(raw) ? raw : {}
  const milestones: CompanionRelationshipMilestone[] = Array.isArray(obj.milestones)
    ? obj.milestones
      .filter(isObjectRecord)
      .filter(m => typeof m.id === 'string' && typeof m.title === 'string')
      .map((m): CompanionRelationshipMilestone => ({
        id: String(m.id),
        title: String(m.title),
        detail: typeof m.detail === 'string' ? m.detail : '',
        achieved: m.achieved === true,
        ...(typeof m.achievedAt === 'number' && Number.isFinite(m.achievedAt) ? { achievedAt: m.achievedAt } : {}),
      }))
    : []
  return {
    stageId: isRelationshipStageId(obj.stageId) ? obj.stageId : 'acquaintance',
    stageLabel: typeof obj.stageLabel === 'string' ? obj.stageLabel : '',
    toneHint: typeof obj.toneHint === 'string' ? obj.toneHint : '',
    score: typeof obj.score === 'number' && Number.isFinite(obj.score) ? obj.score : 0,
    progressPercent: typeof obj.progressPercent === 'number' && Number.isFinite(obj.progressPercent) ? obj.progressPercent : 0,
    ...(typeof obj.nextStageLabel === 'string' ? { nextStageLabel: obj.nextStageLabel } : {}),
    companionDays: typeof obj.companionDays === 'number' && Number.isFinite(obj.companionDays) ? obj.companionDays : 1,
    promisesKept: typeof obj.promisesKept === 'number' && Number.isFinite(obj.promisesKept) ? obj.promisesKept : 0,
    milestones,
  }
}

function parseLifeHeroSnapshot(raw: Record<string, unknown>): CompanionLifeHeroSnapshot {
  const vitalsObj = isObjectRecord(raw.vitals) ? raw.vitals : {}
  const momentObj = isObjectRecord(raw.recentPetMoment) ? raw.recentPetMoment : undefined
  const recentPetMoment = momentObj !== undefined
    && isExtendedPetAction(momentObj.kind)
    && typeof momentObj.summary === 'string'
    ? {
      kind: momentObj.kind,
      at: typeof momentObj.at === 'number' && Number.isFinite(momentObj.at) ? momentObj.at : 0,
      expiresAt: typeof momentObj.expiresAt === 'number' && Number.isFinite(momentObj.expiresAt) ? momentObj.expiresAt : 0,
      summary: momentObj.summary,
    }
    : undefined
  const rawTeachingStyle = raw.teachingStyle
  const teachingStyle = rawTeachingStyle === 'analogy-first'
    || rawTeachingStyle === 'hands-on-lab'
    || rawTeachingStyle === 'concise-direct'
    || rawTeachingStyle === 'balanced'
    ? rawTeachingStyle
    : 'balanced'
  const recentLearningHighlights = Array.isArray(raw.recentLearningHighlights)
    ? raw.recentLearningHighlights
      .filter((entry): entry is Record<string, unknown> => isObjectRecord(entry))
      .flatMap((entry): readonly CompanionLearningHighlight[] => {
        const topic = typeof entry.topic === 'string' ? entry.topic.trim() : ''
        const kind: CompanionLearningHighlight['kind'] | undefined = entry.kind === 'aha'
          ? 'aha'
          : entry.kind === 'confused'
            ? 'confused'
            : entry.kind === 'explored'
              ? 'explored'
              : undefined
        const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : 0
        if (!topic || kind === undefined) return []
        const title = typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : undefined
        const sessionId = typeof entry.sessionId === 'string' && entry.sessionId.trim().length > 0
          ? entry.sessionId.trim()
          : undefined
        const graphFilePath = typeof entry.graphFilePath === 'string' && entry.graphFilePath.trim().length > 0
          ? entry.graphFilePath.trim()
          : undefined
        let sourceDoc: { readonly path: string; readonly page?: number } | undefined
        if (isObjectRecord(entry.sourceDoc)) {
          const docPath = typeof entry.sourceDoc.path === 'string' ? entry.sourceDoc.path.trim() : ''
          if (docPath.length > 0) {
            const rawPage = entry.sourceDoc.page
            const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1
              ? rawPage
              : undefined
            sourceDoc = page === undefined ? { path: docPath } : { path: docPath, page }
          }
        }
        return [{
          topic,
          ...(title === undefined ? {} : { title }),
          kind,
          at,
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(graphFilePath === undefined ? {} : { graphFilePath }),
          ...(sourceDoc === undefined ? {} : { sourceDoc }),
        }]
      })
      .slice(0, 16)
    : undefined
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    silent: raw.silent === true,
    moodLabel: typeof raw.moodLabel === 'string' ? raw.moodLabel : '',
    vitals: {
      hunger: typeof vitalsObj.hunger === 'number' && Number.isFinite(vitalsObj.hunger) ? vitalsObj.hunger : 0,
      thirst: typeof vitalsObj.thirst === 'number' && Number.isFinite(vitalsObj.thirst) ? vitalsObj.thirst : 0,
      sleepiness: typeof vitalsObj.sleepiness === 'number' && Number.isFinite(vitalsObj.sleepiness) ? vitalsObj.sleepiness : 0,
      label: typeof vitalsObj.label === 'string' ? vitalsObj.label : '',
    },
    ambientNow: parseAmbientSnapshot(raw.ambientNow),
    ...(recentPetMoment === undefined ? {} : { recentPetMoment }),
    relationship: parseRelationshipSnapshot(raw.relationship),
    autoScheduleEnabled: raw.autoScheduleEnabled === true,
    diaryHour: typeof raw.diaryHour === 'number' && Number.isFinite(raw.diaryHour) ? raw.diaryHour : 23,
    vibePreset: isVibePreset(raw.vibePreset) ? raw.vibePreset : 'normal-buddy',
    teachingStyle,
    ...(recentLearningHighlights !== undefined && recentLearningHighlights.length > 0
      ? { recentLearningHighlights }
      : {}),
  }
}

function openSessionInWorkspace(ctx: Context, sessionId: SessionId): void {
  const uiWorkspace = optionalService(ctx, 'uiWorkspace')
  const openSession = uiWorkspace !== undefined ? getOptionalMethod(uiWorkspace, 'openSession') : undefined
  if (openSession !== undefined && uiWorkspace !== undefined) {
    try {
      openSession.call(uiWorkspace, String(sessionId))
    } catch {
      /* 导航失败不影响已写入的草稿。 */
    }
  }
}

function prefillSessionDraftViaScope(ctx: Context, sessionId: SessionId, text: string): boolean {
  try {
    const sessions = optionalService(ctx, 'sessions')
    const scopeFn = sessions !== undefined ? getOptionalMethod(sessions, 'scope') : undefined
    const scope = scopeFn !== undefined && sessions !== undefined ? scopeFn.call(sessions, sessionId) : undefined
    if (!isObjectRecord(scope)) return false
    const scopeGet = getOptionalMethod(scope, 'get')
    const conversation = scopeGet !== undefined ? scopeGet.call(scope, 'conversation') : undefined
    if (!isObjectRecord(conversation)) return false
    const input = isObjectRecord(conversation.input) ? conversation.input : undefined
    const forFn = input !== undefined ? getOptionalMethod(input, 'for') : undefined
    const sessionInput = forFn !== undefined && input !== undefined ? forFn.call(input, scope) : undefined
    if (!isObjectRecord(sessionInput)) return false
    const setDraft = getOptionalMethod(sessionInput, 'setDraft')
    if (setDraft === undefined) return false
    const stateObj = isObjectRecord(sessionInput.state) ? sessionInput.state : undefined
    const getSnapshot = stateObj !== undefined ? getOptionalMethod(stateObj, 'getSnapshot') : undefined
    const snap = getSnapshot !== undefined && stateObj !== undefined ? getSnapshot.call(stateObj) : undefined
    const currentDraft = isObjectRecord(snap) && typeof snap.draft === 'string' ? snap.draft : ''
    const phase = isObjectRecord(snap) && typeof snap.phase === 'string' ? snap.phase : undefined
    if (phase !== undefined && phase !== 'plain') return false
    const nextDraft = currentDraft.trim().length === 0
      ? text
      : `${currentDraft.replace(/\s+$/u, '')}\n\n${text}`
    setDraft.call(sessionInput, nextDraft)
    const focus = getOptionalMethod(sessionInput, 'focus')
    if (focus !== undefined) focus.call(sessionInput)
    openSessionInWorkspace(ctx, sessionId)
    return true
  } catch {
    return false
  }
}

function prefillSessionDraftInContext(ctx: Context, sessionId: SessionId, rawText: string): boolean | Promise<boolean> {
  const text = rawText.trim()
  if (text.length === 0) return false
  try {
    const sessions = optionalService(ctx, 'sessions')
    const usingFn = sessions !== undefined ? getOptionalMethod(sessions, 'using') : undefined
    const conversation = optionalService(ctx, 'conversation')
    const input = conversation !== undefined && isObjectRecord(conversation.input) ? conversation.input : undefined
    const requestInit = input !== undefined ? getOptionalMethod(input, 'requestDraftInitialization') : undefined
    if (usingFn !== undefined && sessions !== undefined && requestInit !== undefined && input !== undefined) {
      const inputFor = getOptionalMethod(input, 'for')
      return Promise.resolve(
        usingFn.call(
          sessions,
          sessionId,
          { source: 'avenloCompanion' },
          (reference: unknown) => {
            if (!isObjectRecord(reference) || !isObjectRecord(reference.binding)) return false
            const result = requestInit.call(input, reference.binding, {
              prompt: text,
              whenDraftExists: 'append',
            })
            if (result === 'blocked') return false
            if (inputFor !== undefined && 'ctx' in reference.binding) {
              try {
                const sessionInput = inputFor.call(input, reference.binding.ctx)
                const focus = isObjectRecord(sessionInput) ? getOptionalMethod(sessionInput, 'focus') : undefined
                focus?.call(sessionInput)
              } catch {
                /* 目标会话尚未挂载 Composer 时忽略 focus 失败。 */
              }
            }
            openSessionInWorkspace(ctx, sessionId)
            return true
          },
        ),
      )
        .then(applied => Boolean(applied))
        .catch(() => prefillSessionDraftViaScope(ctx, sessionId, text))
    }
  } catch {
    // Fall through to legacy sessions.scope prefill path.
  }
  return prefillSessionDraftViaScope(ctx, sessionId, text)
}

function humanCompanionActions(ctx: Context, liveExpression?: LiveExpressionTracker): CompanionHumanActions {
  const companion = () => {
    const remote = optionalCompanion(ctx)
    if (remote === undefined) throw new Error('Avenlo companion Remote is unavailable')
    return remote
  }
  return {
    readDayPlan: async (date, signal) => replyValue(await companion().readDayPlan(date, signal)),
    applyLife: async (command, signal) => { replyValue(await companion().applyLife(command, signal)) },
    configureAutoSchedule: async (enabled, sessionId, signal) =>
      replyValue(await companion().configureAutoSchedule(enabled, sessionId, signal)),
    getLifeHeroSnapshot: async (signal, sessionId) => {
      const remote = companion()
      const readHero = getOptionalMethod(remote, 'getLifeHeroSnapshot')
      if (readHero === undefined) {
        throw new Error('avenloCompanion: getLifeHeroSnapshot is unavailable')
      }
      const raw = unwrapDynamicReply(
        await Promise.resolve(readHero.call(remote, sessionId, signal)),
      )
      if (!isObjectRecord(raw)) {
        throw new Error('avenloCompanion: invalid hero snapshot response')
      }
      return parseLifeHeroSnapshot(raw)
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const remote = companion()
      const setFn = getOptionalMethod(remote, 'setTeachingStyle')
      if (setFn === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      unwrapDynamicReply(await Promise.resolve(setFn.call(remote, style, signal)))
    },
    prefillSessionDraft: (sessionId, text) => prefillSessionDraftInContext(ctx, sessionId, text),
    getProactiveBudget: (signal, sessionId) => readProactiveBudgetFromRemotes(ctx, sessionId, signal),
    setProactiveBudget: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (sessionId, trigger, signal) =>
      runConsolidateNowOnRemote(ctx.remote.avenloMemory, sessionId, trigger, signal, liveExpression),
    getCueStatus: async (sessionId, signal) =>
      (await readCueStatusFromRemote(ctx.remote.avenloMemory, sessionId, signal, liveExpression))
      ?? { count: 0, shouldPrompt: false },
    getPetDigest: (signal, sessionId) => readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal),
    getDailyBriefing: (signal, sessionId) => readDailyBriefingFromRemotes(ctx, sessionId, signal),
    listRootSessions: () => readAvailableRootSessions(ctx),
    removeLifeHistory: async (target, signal) => { replyValue(await companion().removeLifeHistory(target, signal)) },
    updateBody: async (update, signal) => { replyValue(await companion().updateBody(update, signal)) },
    actBody: async (action, day, signal) => {
      const reply: unknown = await companion().actBody(action, day, signal)
      return parseBodyActionOutcome(unwrapDynamicReply(reply))
    },
    generate: async (sessionId, kind, date, signal) => {
      const remote = companion()
      const silentMethod = getOptionalMethod(remote, 'generateLifeSilently')
      if (silentMethod !== undefined) {
        unwrapDynamicReply(await Promise.resolve(silentMethod.call(remote, kind, date, signal)))
        return
      }
      replyValue(await remote.enqueueGeneration(sessionId, kind, date, signal))
    },
    generateSilently: async (kind, date, signal) => {
      const remote = companion()
      const silentMethod = getOptionalMethod(remote, 'generateLifeSilently')
      if (silentMethod !== undefined) {
        unwrapDynamicReply(await Promise.resolve(silentMethod.call(remote, kind, date, signal)))
        return
      }
      throw new Error('companion: 后台静默生成暂不可用。')
    },
    tryStyle: (sessionId, signal) => requestStyleTrial(async (target, requestSignal) => {
      const result = await companion().enqueueStyleTrial(target, requestSignal)
      if (!result.ok) throw result.error
      const value: unknown = result.value
      if (typeof value !== 'object' || value === null || !('text' in value) || typeof value.text !== 'string') {
        throw new Error('companion: style preview did not return text')
      }
      return value.text
    }, sessionId, signal),
    evolveGrowth: async (sessionId, signal, scope = 'current') =>
      replyValue(await companion().requestGrowthEvolution(sessionId, scope, signal)),
    clearGrowth: async signal => replyValue(await companion().clearGrowth(signal)),
    personaBaseline: async signal => replyValue(await companion().personaBaseline(signal)),
    savePersonaBaseline: async (signal) => { replyValue(await companion().savePersonaBaseline(signal)) },
    restorePersonaBaseline: async signal => replyValue(await companion().restorePersonaBaseline(signal)),
    setSilent: async (silent, signal) => { replyValue(await companion().setSilent(silent, signal)) },
    ambientOverview: async signal => replyValue(await companion().ambientOverview(signal)),
    watchAmbient: signal => companion().watchAmbient(signal),
    savePersona: async (update, expected, signal) => replyValue(await companion().savePersona(update, expected, signal)).persona,
    setGrowthEnabled: async (enabled, signal) => { replyValue(await companion().setGlobalGrowthEnabled(enabled, signal)) },
    addGrowth: async (text, signal) => replyValue(await companion().addGrowth(text, signal)),
    editGrowth: async (id, update, signal) => replyValue(await companion().editGrowth(id, update, signal)).persona,
    removeGrowth: async (id, signal) => replyValue(await companion().removeGrowth(id, signal)).persona,
  }
}

import { createQqRemoteBridge } from './qq/qq-remote-bridge.ts'
/** Source-safe boundary between generated Remote contributions and the UI. */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  callOptionalMethod, getOptionalMethod, isPlainRecord, pickDefined, unwrapDynamicReply,
} from '@deepseek-ai/dsh-client-ui-primitives'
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
  CompanionAmbientNow, CompanionAmbientPromiseItem, CompanionAmbientTimelineItem,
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
  CompanionCapsuleRuntime, CompanionConsolidateResult, CompanionProactiveBudget, CompanionVibePreset,
} from './CompanionCapsule.tsx'
import type { MemoryDigestCueInfo } from './MemoryDigestCard.tsx'
import { NS, en, zh } from './locales.ts'
import type {
  CompanionAttentionEscalation, CompanionDailyBriefingCue, CompanionDailyBriefingItem, CompanionDailyBriefingSource,
  CompanionExtendedPetAction, CompanionHumanActions, CompanionLearningHighlight, CompanionLifeHeroSnapshot,
  CompanionPetDigestItem, CompanionProactiveBudgetPatch, CompanionRelationshipMilestone, CompanionRelationshipStageId,
  CompanionRelationshipSummary, CompanionRootSessionOption, CompanionTeachingStyle, MemoryChangeSubscription,
  MemoryDueStudyReviewItem, MemoryEntryInjected, MemoryOwnerInjected, MemoryPendingSuggestionsSummary,
  MemorySettingsInjected, PersonalTodo, PersonalTodoActions,
} from './types.ts'
import { bindMemoryV4EntryActions } from './v4-actions.ts'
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

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isVibePreset(value: unknown): value is CompanionVibePreset {
  return value === 'focus-silent' || value === 'quiet-companion' || value === 'normal-buddy' || value === 'chatty-clingy'
}

type DebugLogger = { debug(message: string, ...args: unknown[]): void }

function finiteNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function callBestEffort(
  logger: DebugLogger | undefined,
  label: string,
  target: unknown,
  name: string,
  signal: AbortSignal | undefined,
  ...args: readonly unknown[]
): void {
  void callOptionalMethod(target, name, ...args).catch((error: unknown) => {
    logOptionalError(logger, label, error, signal)
  })
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException))
    && error.name === 'AbortError'
}

function logOptionalError(logger: DebugLogger | undefined, context: string, error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || isAbortError(error)) return
  logger?.debug('%s: %s', context, error instanceof Error ? error.message : String(error))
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
    return isRecordObject(target) ? target : undefined
  } catch (error: unknown) {
    logOptionalError(ctx.logger, `optionalService(${name})`, error)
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
      ...sharedCompanionBriefingActions(ctx, liveExpression),
      subscribeChanges,
      ...sharedMemoryEntryActions(ctx, undefined),
      requestReview: async (sessionId, signal) => unwrapDynamicReply(await ctx.remote.avenloMemory.requestReview(sessionId, signal)),
      verifyLedger: async signal => unwrapDynamicReply(await ctx.remote.avenloMemory.verifyLedger(signal)),
      scanLocalCardEdits: async signal =>
        await callOptionalMethod<Awaited<ReturnType<NonNullable<MemoryOwnerInjected['scanLocalCardEdits']>>>>(
          ctx.remote.avenloMemory,
          'scanLocalCardEdits',
          signal,
        ) ?? { scannedFiles: 0, diffs: [], bulkDeleteTripped: false, deletedRatio: 0 },
      commitLocalCardEdits: async (diffs, signal) =>
        await callOptionalMethod<{ readonly updated: number; readonly deleted: number; readonly skipped: number }>(
          ctx.remote.avenloMemory,
          'commitLocalCardEdits',
          [...diffs],
          signal,
        ) ?? { updated: 0, deleted: 0, skipped: 0 },
      setMemoryPreference: async (id, update, expected, signal) => {
        unwrapDynamicReply(await ctx.remote.avenloMemory.setOwnerPreference(id, update, expected, signal))
      },
      prepareMemory: async (command, signal) => unwrapDynamicReply(await ctx.remote.avenloMemory.prepareOwner(command, signal)),
      commitMemory: async (id, signal) => unwrapDynamicReply(await ctx.remote.avenloMemory.commitOwner(id, signal)),
      cancelMemory: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.cancelOwner(id, signal)) },
      removeRecent: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.removeOwnerRecent(id, signal)) },
      unshareRecent: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.unshareOwnerRecent(id, signal)) },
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
    unwrapDynamicReply(await memoryRemote.revertWrite(sessionId, memoryId as MemoryId, signal))
  }
  const muteMemoryForSession = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    await callOptionalMethod(ctx.remote.avenloMemory, 'muteRecordForSession', sessionId, memoryId as MemoryId, signal)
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
      if (silent && getOptionalMethod(companionRemote, 'panicSilence') !== undefined) {
        await callOptionalMethod(companionRemote, 'panicSilence', signal)
        return
      }
      unwrapDynamicReply(await companionRemote.setSilent(silent, signal))
    },
    stopAllVoice: async () => {
      await callOptionalMethod(ctx.get('avenloVoice'), 'stopAllSessions')
    },
    revokeAllObservation: async (signal) => {
      await callOptionalMethod((ctx.get as (key: string) => unknown)('remote.avenloObservation'), 'revokeAll', signal)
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
      if (bridgeAbort.signal.aborted || !isRecordObject(raw)) return
      const sessionId = nonEmptyString(raw.sessionId) ?? ''
      const kind = raw.kind
      const topic = nonEmptyString(raw.topic) ?? ''
      if (!sessionId || !topic || (kind !== 'explored' && kind !== 'aha' && kind !== 'confused')) return
      const title = nonEmptyString(raw.title)
      const detail = nonEmptyString(raw.detail)
      const callId = nonEmptyString(raw.callId) ?? ''
      const now = Date.now()
      for (const [key, exp] of recentSent) {
        if (exp <= now) recentSent.delete(key)
      }
      const dedupKey = `${sessionId}|${callId}|${kind}|${topic}|${detail ?? ''}`
      if (recentSent.has(dedupKey)) return
      recentSent.set(dedupKey, now + 1500)
      callBestEffort(
        ctx.logger,
        'companion.recordLearningSignal',
        optionalCompanion(ctx),
        'recordLearningSignal',
        bridgeAbort.signal,
        sessionId,
        kind,
        topic,
        title,
        detail,
        bridgeAbort.signal,
      )
      if (kind === 'aha' || kind === 'confused') {
        callBestEffort(
          ctx.logger,
          'avenloMemory.recordExplainReaction',
          ctx.remote.avenloMemory,
          'recordExplainReaction',
          bridgeAbort.signal,
          sessionId,
          pickDefined({ kind, topic, title, detail }),
          bridgeAbort.signal,
        )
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
      const detail = (event as CustomEvent<Record<string, unknown> | null | undefined>).detail
      if (!isRecordObject(detail)) return
      if (isVibePreset(detail.vibePreset)) {
        callBestEffort(ctx.logger, 'companion.setVibePreset', optionalCompanion(ctx), 'setVibePreset', syncAbort.signal, detail.vibePreset, syncAbort.signal)
      }
      if (typeof detail.ambientSightEnabled === 'boolean') {
        callBestEffort(ctx.logger, 'avenloObservation.setAmbientEnabled', optionalService(ctx, 'remote.avenloObservation'), 'setAmbientEnabled', syncAbort.signal, detail.ambientSightEnabled, syncAbort.signal)
      }
      if (detail.source !== 'pet-settings') {
        callBestEffort(ctx.logger, 'avenloPet.setProactiveSettings', optionalService(ctx, 'remote.avenloPet'), 'setProactiveSettings', syncAbort.signal, detail, syncAbort.signal)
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
            const overview = unwrapDynamicReply(raw)
            return nonEmptyString(overview.storageDir)
          } catch (error: unknown) {
            logOptionalError(ctx.logger, 'avenloMemory.readStorageDir', error, signal)
            return undefined
          }
        },
        warmVectors: async (signal?: AbortSignal) => {
          const val = await callOptionalMethod(ctx.remote.avenloMemory, 'warmVectors', signal ?? new AbortController().signal)
          if (isPlainRecord(val) && typeof val.warmed === 'number') {
            return { warmed: val.warmed, skipped: val.skipped === true }
          }
          return { warmed: 0, skipped: true }
        },
      }),
    }, MemorySettingsPage))
  })
}

function parseProactiveReply(raw: unknown): Partial<CompanionProactiveBudget> {
  if (!isPlainRecord(raw)) return {}
  return pickDefined({
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    vibePreset: isVibePreset(raw.vibePreset) ? raw.vibePreset : undefined,
    ambientSightEnabled: typeof raw.ambientSightEnabled === 'boolean' ? raw.ambientSightEnabled : undefined,
    voiceEnabled: typeof raw.voiceEnabled === 'boolean' ? raw.voiceEnabled : undefined,
    voiceHotkey: typeof raw.voiceHotkey === 'string' ? raw.voiceHotkey : undefined,
    dailyTurnsUsed: finiteNum(raw.dailyTurnsUsed),
    dailyTokensUsed: finiteNum(raw.dailyTokensUsed),
    dailyMaxTurns: finiteNum(raw.dailyMaxTurns),
    dailyMaxTokens: finiteNum(raw.dailyMaxTokens),
  })
}

async function readInitialPetSnapshot(
  pet: Record<string, unknown>,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<Partial<CompanionProactiveBudget>> {
  const watchFn = getOptionalMethod(pet, 'watch')
  if (watchFn === undefined) return {}
  const firstFrameAbort = new AbortController()
  const combined = AbortSignal.any([signal, firstFrameAbort.signal])
  try {
    const iterable = watchFn.call(pet, combined)
    if (!isRecordObject(iterable) || typeof Reflect.get(iterable, Symbol.asyncIterator) !== 'function') return {}
    const iteratorFactory = Reflect.get(iterable, Symbol.asyncIterator) as () => AsyncIterator<unknown>
    const iterator = iteratorFactory.call(iterable)
    try {
      const step = await iterator.next()
      if (step.done || !isPlainRecord(step.value)) return {}
      const profile = isPlainRecord(step.value.profile) ? step.value.profile : undefined
      if (profile === undefined) return {}
      const chatRecord = isPlainRecord(profile.proactiveChat) ? profile.proactiveChat : undefined
      return pickDefined({
        ...parseProactiveReply(chatRecord),
        ambientSightEnabled: typeof profile.ambientSightEnabled === 'boolean' ? profile.ambientSightEnabled : undefined,
        dailyTurnsUsed: undefined,
        dailyTokensUsed: undefined,
      })
    } finally {
      firstFrameAbort.abort()
      void iterator.return?.().catch((error: unknown) => {
        logOptionalError(logger, 'avenloPet.watch.return', error, firstFrameAbort.signal)
      })
    }
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloPet.readInitialSnapshot', error, signal)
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
    if (!approve && getOptionalMethod(memoryRemote, 'reject') !== undefined) {
      await callOptionalMethod(memoryRemote, 'reject', sessionId, [id], signal)
      return
    }
    if (getOptionalMethod(memoryRemote, 'prepareOwner') !== undefined && getOptionalMethod(memoryRemote, 'commitOwner') !== undefined) {
      const plan = unwrapDynamicReply(await memoryRemote.prepareOwner({
        kind: 'review',
        approveIds: approve ? [id as MemoryId] : [],
        rejectIds: approve ? [] : [id as MemoryId],
      }, signal))
      let committed = false
      try {
        signal.throwIfAborted()
        unwrapDynamicReply(await memoryRemote.commitOwner(plan.id, signal))
        committed = true
        return
      } finally {
        if (!committed) {
          callBestEffort(ctx.logger, 'avenloMemory.cancelOwner', memoryRemote, 'cancelOwner', undefined, plan.id, new AbortController().signal)
        }
      }
    }
    if (!approve) throw new Error('memory: reject unavailable')
    unwrapDynamicReply(await memoryRemote.review(sessionId, [id as MemoryId], signal))
  }

  return {
    getLiveExpression: () => liveExpression.getSnapshot(sessionId),
    subscribeLiveExpression: listener => liveExpression.subscribe(listener),
    async readCapsuleStatus(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      const [cueStatus, pendingDraftsCount, proactive, dueReviews] = await Promise.all([
        readCueStatusFromRemote(memoryRemote, effectiveSession, signal, undefined, ctx.logger),
        readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal, ctx.logger),
        readProactiveBudgetFromRemotes(ctx, effectiveSession, signal),
        readDueStudyReviewsFromRemote(memoryRemote, effectiveSession, 10, signal, ctx.logger),
      ])
      liveExpression.update({ pendingCount: (cueStatus?.count ?? 0) + pendingDraftsCount }, effectiveSession)
      let teachingStyle: CompanionTeachingStyle | undefined
      try {
        const rawHero = await callOptionalMethod(optionalCompanion(ctx), 'getLifeHeroSnapshot', effectiveSession, signal)
        if (isPlainRecord(rawHero)) teachingStyle = parseLifeHeroSnapshot(rawHero).teachingStyle
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
      }
      let sessionLens: SessionMemoryLens | undefined
      try {
        const rawPolicy = await callOptionalMethod(memoryRemote, 'getSessionPolicy', effectiveSession, signal)
        if (isPlainRecord(rawPolicy) && (rawPolicy.lens === 'full' || rawPolicy.lens === 'workspace' || rawPolicy.lens === 'incognito')) {
          sessionLens = rawPolicy.lens
          liveExpression.update({ sessionLens }, effectiveSession)
        }
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'avenloMemory.getSessionPolicy', error, signal)
      }
      return pickDefined({
        cueStatus,
        pendingDraftsCount,
        dueStudyReviewCount: dueReviews.length,
        proactive,
        teachingStyle,
        sessionLens,
      })
    },
    async setSessionLens(targetSessionId, lens, signal) {
      if (getOptionalMethod(memoryRemote, 'setSessionLens') === undefined) return
      await callOptionalMethod(memoryRemote, 'setSessionLens', targetSessionId, lens, signal)
      liveExpression.update({ sessionLens: lens }, targetSessionId)
    },
    listDueStudyReviews: (targetSessionId, signal) =>
      readDueStudyReviewsFromRemote(memoryRemote, targetSessionId ?? sessionId, 10, signal, ctx.logger),
    recordStudyReview: async (targetSessionId, id, rating, signal) => {
      const value = await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(
        memoryRemote,
        'recordStudyReview',
        targetSessionId ?? sessionId,
        id,
        rating,
        signal,
      )
      return pickDefined({ promotedToMastered: value?.promotedToMastered })
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const companion = optionalCompanion(ctx)
      if (companion === undefined || getOptionalMethod(companion, 'setTeachingStyle') === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      await callOptionalMethod(companion, 'setTeachingStyle', style, signal)
    },
    prefillSessionDraft: (targetSessionId, text) => prefillSessionDraftInContext(ctx, targetSessionId, text),
    setProactiveSettings: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (targetSessionId, trigger, signal) =>
      runConsolidateNowOnRemote(memoryRemote, targetSessionId, trigger, signal, liveExpression),
    async dismissCuePrompt(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      await callOptionalMethod(memoryRemote, 'dismissCuePrompt', effectiveSession, signal)
      const remainingDrafts = await readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal, ctx.logger)
      liveExpression.update({ pendingCount: remainingDrafts }, effectiveSession)
    },
    approveDraft: (id, signal) => reviewDraftSingle(id, true, signal),
    rejectDraft: (id, signal) => reviewDraftSingle(id, false, signal),
    async revertMemoryWrite(id, signal) {
      if (getOptionalMethod(memoryRemote, 'revertWrite') !== undefined) {
        await callOptionalMethod(memoryRemote, 'revertWrite', sessionId, id as MemoryId, signal)
        return
      }
      unwrapDynamicReply(await memoryRemote.forget(sessionId, [id as MemoryId], signal))
    },
    openStudio() {
      const layout = optionalService(ctx, 'layout')
      const selectPanel = getOptionalMethod(layout, 'selectPanel')
      if (selectPanel === undefined || layout === undefined) return false
      try {
        selectPanel.call(layout, COMPANION_PANEL_ID)
        return true
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'layout.selectPanel', error)
        return false
      }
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
    if (!supportedMethods.every(name => getOptionalMethod(value, name) !== undefined)) return undefined
    return value as Remote
  }
  const required = (): Remote => { const remote = getRemote(); if (!remote) throw new Error('个人待办暂不可用'); return remote }
  return {
    available: () => getRemote() !== undefined,
    async list(signal) {
      const result = unwrapDynamicReply(await required().listTodos(signal))
      if (!Array.isArray(result)) throw new Error('invalid todo list')
      return result.map((item: unknown): PersonalTodo => {
        if (item === null || typeof item !== 'object') throw new Error('invalid todo item')
        const id: unknown = Reflect.get(item, 'id'), text: unknown = Reflect.get(item, 'text')
        const done: unknown = Reflect.get(item, 'done'), dueAt: unknown = Reflect.get(item, 'dueAt')
        const updatedAt: unknown = Reflect.get(item, 'updatedAt')
        if (finiteNum(updatedAt) === undefined || typeof id !== 'string' || typeof text !== 'string'
          || typeof done !== 'boolean' || !(dueAt === null || finiteNum(dueAt) !== undefined)) {
          throw new Error('invalid todo item')
        }
        return { id, text, done, dueAt: dueAt as number | null, updatedAt: updatedAt as number }
      })
    },
    async add(input, signal) { unwrapDynamicReply(await required().addTodo(input, signal)) },
    async update(id, patch, expected, signal) {
      if (unwrapDynamicReply(await required().updateTodo(id, patch, expected, signal)) === null) throw new Error('待办不存在')
    },
    async remove(id, expected, signal) {
      if (unwrapDynamicReply(await required().removeTodo(id, expected, signal)) === 0) throw new Error('待办不存在')
    },
  }
}

function sharedCompanionBriefingActions(
  ctx: Context,
  liveExpression?: LiveExpressionTracker,
): Pick<
  CompanionHumanActions,
  'getProactiveBudget' | 'setProactiveBudget' | 'consolidateNow' | 'getCueStatus' | 'getPetDigest' | 'getDailyBriefing'
> {
  return {
    getProactiveBudget: (signal, sessionId) => readProactiveBudgetFromRemotes(ctx, sessionId, signal),
    setProactiveBudget: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (sessionId, trigger, signal) =>
      runConsolidateNowOnRemote(ctx.remote.avenloMemory, sessionId, trigger, signal, liveExpression),
    getCueStatus: async (sessionId, signal) =>
      (await readCueStatusFromRemote(ctx.remote.avenloMemory, sessionId, signal, liveExpression, ctx.logger))
      ?? { count: 0, shouldPrompt: false },
    getPetDigest: (signal, sessionId) => readPetDigestFromRemote(ctx, ctx.remote.avenloMemory, sessionId, signal),
    getDailyBriefing: (signal, sessionId) => readDailyBriefingFromRemotes(ctx, sessionId, signal),
  }
}

function sharedMemoryEntryActions(
  ctx: Context,
  sessionId: SessionId | undefined,
): Pick<
  MemoryEntryInjected,
  | 'listEscalations' | 'acknowledgeEscalation' | 'inspectHealth' | 'runDreamHygiene'
  | 'promoteToGlobal' | 'reverifyRecord' | 'listDueStudyReviews' | 'recordStudyReview'
  | 'listPendingSuggestions' | 'settlePendingSuggestions' | 'dismissPendingSuggestions' | 'rollbackCausalClosure'
  | 'listProspectiveTriggers' | 'addProspectiveTrigger' | 'resolveProspectiveTrigger'
  | 'snoozeProspectiveTrigger' | 'removeProspectiveTrigger' | 'dismissRippleAlert' | 'resolveConflictPair' | 'loadGraphRecords' | 'correctWithIntent'
> {
  const memoryRemote = ctx.remote.avenloMemory
  const moveOrPromote = async (id: MemoryId, scopePatch: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, never>> => {
    if (sessionId === undefined) {
      await callOptionalMethod(memoryRemote, 'moveOrPromoteOwner', id, scopePatch, signal)
    } else {
      await callOptionalMethod(memoryRemote, 'moveOrPromote', sessionId, id, scopePatch, signal)
    }
    return {}
  }
  return {
    listEscalations: (targetSessionId, signal) => listEscalationsFromCompanion(ctx, targetSessionId ?? sessionId, signal),
    acknowledgeEscalation: (id, signal) => acknowledgeEscalationOnCompanion(ctx, id, signal),
    inspectHealth: async signal =>
      (sessionId === undefined
        ? await callOptionalMethod<MemoryHealthReport>(memoryRemote, 'inspectOwnerHealth', signal)
        : await callOptionalMethod<MemoryHealthReport>(memoryRemote, 'inspectHealth', sessionId, signal))
      ?? emptyMemoryHealthReport(),
    runDreamHygiene: async signal =>
      (sessionId === undefined
        ? await callOptionalMethod<MemoryDreamHygieneResult>(memoryRemote, 'runOwnerDreamHygiene', signal)
        : await callOptionalMethod<MemoryDreamHygieneResult>(memoryRemote, 'runDreamHygiene', sessionId, signal))
      ?? emptyDreamHygieneResult(),
    promoteToGlobal: (id, signal) =>
      moveOrPromote(id, sessionId === undefined ? { scope: { kind: 'global' } } : { scopeKind: 'global' }, signal),
    reverifyRecord: (id, signal) => moveOrPromote(id, {}, signal),
    listDueStudyReviews: (signal, limit = 10) =>
      readDueStudyReviewsFromRemote(memoryRemote, sessionId, limit, signal, ctx.logger),
    recordStudyReview: async (id, rating, signal) => {
      const value = sessionId === undefined
        ? await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(memoryRemote, 'recordOwnerStudyReview', id, rating, signal)
        : await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(memoryRemote, 'recordStudyReview', sessionId, id, rating, signal)
      return pickDefined({ promotedToMastered: value?.promotedToMastered })
    },
    listPendingSuggestions: (targetSessionId, signal) =>
      readPendingSuggestionsFromRemote(memoryRemote, targetSessionId, signal, ctx.logger),
    settlePendingSuggestions: (targetSessionId, signal) =>
      settlePendingSuggestionsOnRemote(memoryRemote, targetSessionId, signal),
    dismissPendingSuggestions: (targetSessionId, signal) =>
      dismissPendingSuggestionsOnRemote(memoryRemote, targetSessionId, signal),
    rollbackCausalClosure: async (targetId, signal) => {
      if (sessionId === undefined) {
        await callOptionalMethod(memoryRemote, 'rollbackOwnerCausalClosure', targetId, signal)
      } else {
        await callOptionalMethod(memoryRemote, 'rollbackCausalClosure', sessionId, targetId, signal)
      }
      return {}
    },
    ...bindMemoryV4EntryActions(memoryRemote, sessionId),
  }
}

function entryActions(ctx: Context, sessionId: SessionId, liveExpression?: LiveExpressionTracker): MemoryEntryInjected {
  const companion = optionalCompanion(ctx)
  const memoryRemote = ctx.remote.avenloMemory
  return {
    sessionId,
    ...(companion === undefined ? {} : {
      companionActions: humanCompanionActions(ctx, liveExpression),
      setGrowthEnabled: async (enabled: boolean, signal: AbortSignal) => {
        unwrapDynamicReply(await companion.setGrowthEnabled(sessionId, enabled, signal))
        return {}
      },
    }),
    ...sharedMemoryEntryActions(ctx, sessionId),
    setPreference: async (id, update, expected, signal) => {
      unwrapDynamicReply(await memoryRemote.setSessionPreference(sessionId, id, update, expected, signal))
    },
    review: async (ids, signal) => {
      const value = unwrapDynamicReply(await memoryRemote.review(sessionId, ids, signal))
      return { cancelled: value.approve.length + value.reject.length === 0 }
    },
    remember: async (text, category, scope, expiresAt, signal) =>
      unwrapDynamicReply(await memoryRemote.remember(sessionId, text, category, scope, expiresAt, signal)),
    correct: async (id, text, expiresAt, signal) =>
      unwrapDynamicReply(await memoryRemote.correct(sessionId, id, text, expiresAt, signal)),
    forget: async (ids, signal) => {
      unwrapDynamicReply(await memoryRemote.forget(sessionId, ids, signal))
      return {}
    },
    changeScope: async (id, kind, signal) => unwrapDynamicReply(await memoryRemote.changeScope(sessionId, id, kind, signal)),
    undo: async (id, signal) => {
      unwrapDynamicReply(await memoryRemote.undo(sessionId, id, signal))
      return {}
    },
    setCautious: async (enabled, signal) => {
      unwrapDynamicReply(await memoryRemote.setCautious(sessionId, enabled, signal))
      return {}
    },
    removeRecent: async (id, signal) => {
      unwrapDynamicReply(await memoryRemote.removeRecent(sessionId, id, signal))
      return {}
    },
    unshareRecent: async (id, signal) => {
      unwrapDynamicReply(await memoryRemote.unshareRecent(sessionId, id, signal))
      return {}
    },
  }
}

function parseEscalationList(raw: unknown): readonly CompanionAttentionEscalation[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .flatMap((entry): readonly CompanionAttentionEscalation[] => {
      const id = nonEmptyString(entry.id) ?? ''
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
  try {
    return parseEscalationList(await callOptionalMethod(optionalCompanion(ctx), 'listEscalations', sessionId, signal))
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.listEscalations', error, signal)
    return []
  }
}

async function acknowledgeEscalationOnCompanion(
  ctx: Context,
  id: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return (await callOptionalMethod(optionalCompanion(ctx), 'acknowledgeEscalation', id, signal)) === true
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.acknowledgeEscalation', error, signal)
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
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.getSnapshot', error)
    return []
  }
}

async function readPendingDraftCountFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<number> {
  try {
    const raw = sessionId !== undefined
      ? await callOptionalMethod(memoryRemote, 'overview', sessionId, 0, 0, 0, 0, signal)
      : undefined
    const pending = isPlainRecord(raw) ? finiteNum(raw.pendingTotal) : undefined
    if (pending !== undefined) return Math.max(0, Math.floor(pending))
    const ownerRaw = await callOptionalMethod(memoryRemote, 'ownerOverview', 'all', 0, 0, 0, 0, signal)
    const ownerPending = isPlainRecord(ownerRaw) ? finiteNum(ownerRaw.pendingTotal) : undefined
    if (ownerPending !== undefined) return Math.max(0, Math.floor(ownerPending))
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.readPendingDraftCount', error, signal)
  }
  return 0
}

async function readCueStatusFromRemote(
  memoryRemote: object,
  sessionId: string | undefined,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
  logger?: DebugLogger,
): Promise<MemoryDigestCueInfo | undefined> {
  try {
    const rawCue = await callOptionalMethod(memoryRemote, 'getCueStatus', sessionId, signal)
    if (isPlainRecord(rawCue) && typeof rawCue.count === 'number') {
      const cueStatus: MemoryDigestCueInfo = pickDefined({
        count: rawCue.count,
        shouldPrompt: rawCue.shouldPrompt === true,
        lastDreamDay: typeof rawCue.lastDreamDay === 'string' ? rawCue.lastDreamDay : undefined,
      })
      liveExpression?.update({ pendingCount: rawCue.count }, sessionId)
      return cueStatus
    }
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.getCueStatus', error, signal)
  }
  return undefined
}

function parsePetDigestItems(raw: unknown): readonly CompanionPetDigestItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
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
      const brief = nonEmptyString(item.summary) !== undefined ? String(item.summary) : body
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
  if (getOptionalMethod(memoryRemote, 'getPetDigest') !== undefined) {
    return parsePetDigestItems(await callOptionalMethod(memoryRemote, 'getPetDigest', sessionId, signal))
  }
  const digestSvc = optionalService(ctx, 'avenloMemoryDigest')
  const localFn = getOptionalMethod(digestSvc, 'getPetDigest')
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

function readLocalProactiveFallback(logger?: DebugLogger): Partial<CompanionProactiveBudget> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(PROACTIVE_FALLBACK_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return {}
    return parseProactiveReply(JSON.parse(raw))
  } catch (error: unknown) {
    logOptionalError(logger, 'localStorage.readProactiveFallback', error)
    return {}
  }
}

function writeLocalProactiveFallback(patch: CompanionProactiveBudgetPatch, logger?: DebugLogger): Partial<CompanionProactiveBudget> {
  const merged: Partial<CompanionProactiveBudget> = {
    ...readLocalProactiveFallback(logger),
    ...pickDefined({
      enabled: patch.enabled,
      vibePreset: patch.vibePreset,
      ambientSightEnabled: patch.ambientSightEnabled,
      voiceEnabled: patch.voiceEnabled,
      voiceHotkey: patch.voiceHotkey,
      dailyMaxTurns: patch.dailyMaxTurns,
      dailyMaxTokens: patch.dailyMaxTokens,
    }),
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PROACTIVE_FALLBACK_STORAGE_KEY, JSON.stringify(merged))
    } catch (error: unknown) {
      logOptionalError(logger, 'localStorage.writeProactiveFallback', error)
    }
  }
  return merged
}

async function readProactiveFromCompanionFallback(
  ctx: Context,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<Partial<CompanionProactiveBudget>> {
  const local = readLocalProactiveFallback(ctx.logger)
  const companion = optionalCompanion(ctx)
  if (companion === undefined) return local
  let lifePart: Partial<CompanionProactiveBudget> = {}
  try {
    const raw = await callOptionalMethod(companion, 'lifeOverview', localCalendarDay(), signal)
    const settings = isPlainRecord(raw) && isPlainRecord(raw.settings) ? raw.settings : undefined
    if (settings !== undefined) {
      lifePart = pickDefined({
        enabled: typeof settings.proactiveEnabled === 'boolean' ? settings.proactiveEnabled : undefined,
        voiceEnabled: typeof settings.proactiveVoiceEnabled === 'boolean' ? settings.proactiveVoiceEnabled : undefined,
        voiceHotkey: typeof settings.proactiveVoiceHotkey === 'string' ? settings.proactiveVoiceHotkey : undefined,
        dailyMaxTurns: finiteNum(settings.proactiveDailyMaxTurns),
        dailyMaxTokens: finiteNum(settings.proactiveDailyMaxTokens),
      })
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.lifeOverview', error, signal)
  }
  let heroVibe: CompanionVibePreset | undefined
  try {
    const rawHero = await callOptionalMethod(companion, 'getLifeHeroSnapshot', sessionId, signal)
    if (isPlainRecord(rawHero) && isVibePreset(rawHero.vibePreset)) {
      heroVibe = rawHero.vibePreset
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
  }
  return pickDefined({
    ...local,
    ...lifePart,
    vibePreset: heroVibe ?? lifePart.vibePreset ?? local.vibePreset,
  })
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
  const hasSettingsReader = getOptionalMethod(pet, 'getProactiveSettings') !== undefined
  const hasBudgetReader = hasSettingsReader || getOptionalMethod(pet, 'getProactiveBudget') !== undefined
  if (hasBudgetReader) {
    try {
      const raw = hasSettingsReader
        ? await callOptionalMethod(pet, 'getProactiveSettings', {}, signal)
        : await callOptionalMethod(pet, 'getProactiveBudget', signal)
      return parseProactiveReply(raw)
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.getProactiveSettings', error, signal)
      return readInitialPetSnapshot(pet, signal, ctx.logger)
    }
  }
  return readInitialPetSnapshot(pet, signal, ctx.logger)
}

async function setVibePresetOnCompanion(
  ctx: Context,
  preset: CompanionVibePreset,
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<void> {
  const companion = optionalCompanion(ctx)
  if (companion !== undefined) {
    if (getOptionalMethod(companion, 'setVibePreset') !== undefined) {
      await callOptionalMethod(companion, 'setVibePreset', preset, signal)
    } else if (getOptionalMethod(companion, 'setProactivity') !== undefined) {
      await callOptionalMethod(companion, 'setProactivity', VIBE_PROACTIVITY_FALLBACK[preset], signal)
    } else if (typeof companion.setSilent === 'function') {
      unwrapDynamicReply(await companion.setSilent(preset === 'focus-silent', signal))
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
  const methodName = pet === undefined
    ? undefined
    : getOptionalMethod(pet, 'setProactiveBudget') !== undefined
      ? 'setProactiveBudget'
      : getOptionalMethod(pet, 'setProactiveSettings') !== undefined
        ? 'setProactiveSettings'
        : undefined
  if (methodName !== undefined && pet !== undefined) {
    const raw = await callOptionalMethod(pet, methodName, patch, signal)
    if (patch.vibePreset !== undefined) {
      liveExpression?.update({ silent: patch.vibePreset === 'focus-silent' })
    }
    const parsed = parseProactiveReply(raw)
    writeLocalProactiveFallback(patch, ctx.logger)
    return parsed
  }
  if (patch.vibePreset !== undefined) {
    await setVibePresetOnCompanion(ctx, patch.vibePreset, signal, liveExpression)
  }
  const lifeSettingsPatch = pickDefined({
    proactiveEnabled: patch.enabled,
    proactiveVoiceEnabled: patch.voiceEnabled,
    proactiveVoiceHotkey: patch.voiceHotkey,
    proactiveDailyMaxTurns: patch.dailyMaxTurns,
    proactiveDailyMaxTokens: patch.dailyMaxTokens,
  })
  if (Object.keys(lifeSettingsPatch).length > 0) {
    try {
      await callOptionalMethod(optionalCompanion(ctx), 'applyLife', { kind: 'settings', settings: lifeSettingsPatch }, signal)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!message.includes('unknown setting')) throw err
    }
  }
  return writeLocalProactiveFallback(patch, ctx.logger)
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
    .filter(isPlainRecord)
    .flatMap((entry): readonly CompanionDailyBriefingItem[] => {
      const id = nonEmptyString(entry.id) ?? ''
      const text = nonEmptyString(entry.text) ?? ''
      if (id.length === 0 || text.length === 0 || !isBriefingSource(entry.source)) return []
      const dueAt = finiteNum(entry.dueAt)
      return [pickDefined({
        id,
        source: entry.source,
        text,
        dueAt: dueAt !== undefined && dueAt > 0 ? dueAt : undefined,
        targetDate: nonEmptyString(entry.targetDate),
        triggerCue: isBriefingCue(entry.triggerCue) ? entry.triggerCue : 'idle-gentle',
        priority: finiteNum(entry.priority) ?? 30,
        rawId: nonEmptyString(entry.rawId),
        updatedAt: finiteNum(entry.updatedAt),
      })]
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
  if (getOptionalMethod(pet, 'getDailyBriefing') !== undefined) {
    try {
      return parseDailyBriefingItems(
        await callOptionalMethod(pet, 'getDailyBriefing', { ...(sessionId ? { sessionId } : {}), maxItems: 6 }, signal),
      )
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.getDailyBriefing', error, signal)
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
    } catch (error: unknown) {
      logOptionalError(ctx.logger, 'avenloPet.todos.list', error, signal)
    }
  }

  try {
    const rawHero = await callOptionalMethod(optionalCompanion(ctx), 'getLifeHeroSnapshot', sessionId, signal)
    if (isPlainRecord(rawHero)) {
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
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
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
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'avenloMemory.getPetDigest', error, signal)
  }

  return [...byKey.values()]
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
    .slice(0, 6)
}

function isMemoryRecordLike(value: unknown): value is MemoryRecord {
  return isPlainRecord(value) && typeof value.id === 'string' && typeof value.text === 'string'
}

function parseDueStudyReviewItems(raw: unknown): readonly MemoryDueStudyReviewItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter(isPlainRecord)
    .flatMap((entry): readonly MemoryDueStudyReviewItem[] => {
      if (!isMemoryRecordLike(entry.record)) return []
      return [{ record: entry.record, urgency: finiteNum(entry.urgency) ?? 0.5 }]
    })
}

async function readDueStudyReviewsFromRemote(
  memoryRemote: object,
  sessionId: SessionId | undefined,
  limit: number,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<readonly MemoryDueStudyReviewItem[]> {
  try {
    const raw = sessionId === undefined
      ? await callOptionalMethod(memoryRemote, 'listOwnerDueStudyReviews', limit, signal)
      : await callOptionalMethod(memoryRemote, 'listDueStudyReviews', sessionId, limit, signal)
    return parseDueStudyReviewItems(raw)
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.listDueStudyReviews', error, signal)
    return []
  }
}

async function readPendingSuggestionsFromRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
  logger?: DebugLogger,
): Promise<MemoryPendingSuggestionsSummary> {
  try {
    const raw = await callOptionalMethod(memoryRemote, 'listPendingSubagentProposals', sessionId, signal)
    if (!isPlainRecord(raw) || typeof raw.count !== 'number') return { count: 0, previews: [] }
    const previews = Array.isArray(raw.previews)
      ? raw.previews
        .filter(isPlainRecord)
        .filter(item => typeof item.id === 'string' && typeof item.text === 'string')
        .map(item => ({ id: String(item.id), text: String(item.text) }))
      : []
    return { count: Math.max(0, Math.floor(raw.count)), previews }
  } catch (error: unknown) {
    logOptionalError(logger, 'avenloMemory.listPendingSubagentProposals', error, signal)
    return { count: 0, previews: [] }
  }
}

async function settlePendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly committed: number; readonly drafts: number; readonly abstained: number }> {
  const raw = await callOptionalMethod(memoryRemote, 'settleSubagentProposals', sessionId, signal)
  if (!isPlainRecord(raw)) return { committed: 0, drafts: 0, abstained: 0 }
  return {
    committed: Array.isArray(raw.committed) ? raw.committed.length : 0,
    drafts: Array.isArray(raw.drafts) ? raw.drafts.length : 0,
    abstained: finiteNum(raw.abstained) ?? 0,
  }
}

async function dismissPendingSuggestionsOnRemote(
  memoryRemote: object,
  sessionId: SessionId,
  signal: AbortSignal,
): Promise<{ readonly dismissed: number }> {
  const raw = await callOptionalMethod(memoryRemote, 'dismissSubagentProposals', sessionId, signal)
  if (!isPlainRecord(raw) || typeof raw.dismissed !== 'number') return { dismissed: 0 }
  return { dismissed: Math.max(0, Math.floor(raw.dismissed)) }
}

async function runConsolidateNowOnRemote(
  memoryRemote: Context['remote']['avenloMemory'],
  targetSessionId: SessionId,
  trigger: 'manual' | 'compaction',
  signal: AbortSignal,
  liveExpression?: LiveExpressionTracker,
): Promise<CompanionConsolidateResult> {
  if (getOptionalMethod(memoryRemote, 'consolidateNow') !== undefined) {
    const raw = await callOptionalMethod(memoryRemote, 'consolidateNow', targetSessionId, trigger, signal)
    if (isPlainRecord(raw)) {
      const committed = Array.isArray(raw.committed)
        ? raw.committed
          .filter(isPlainRecord)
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
          .filter(isPlainRecord)
          .filter(row => typeof row.id === 'string' && typeof row.text === 'string')
          .map(row => ({
            id: String(row.id),
            text: String(row.text),
            reason: typeof row.reason === 'string' ? row.reason : '',
          }))
        : []
      liveExpression?.update({ pendingCount: drafts.length }, targetSessionId)
      return pickDefined({
        committed,
        drafts,
        skippedReason: typeof raw.skippedReason === 'string' ? raw.skippedReason : undefined,
      })
    }
  }
  if (typeof memoryRemote.requestReview === 'function') {
    const fallback = unwrapDynamicReply(await memoryRemote.requestReview(targetSessionId, signal))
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
  const obj = isPlainRecord(raw) ? raw : {}
  const duePromises: CompanionAmbientPromiseItem[] = Array.isArray(obj.duePromises)
    ? obj.duePromises
      .filter(isPlainRecord)
      .filter(p => typeof p.id === 'string' && typeof p.text === 'string')
      .map(p => ({
        id: String(p.id),
        text: String(p.text),
        targetDate: typeof p.targetDate === 'string' ? p.targetDate : '',
      }))
    : []
  const timeline: CompanionAmbientTimelineItem[] = Array.isArray(obj.timeline)
    ? obj.timeline
      .filter(isPlainRecord)
      .filter(row => typeof row.title === 'string')
      .map((row): CompanionAmbientTimelineItem => {
        const kind: CompanionAmbientTimelineItem['kind'] = row.kind === 'plan' || row.kind === 'rest' ? row.kind : 'routine'
        return pickDefined({
          title: String(row.title),
          location: typeof row.location === 'string' ? row.location : undefined,
          start: typeof row.start === 'string' ? row.start : '',
          end: typeof row.end === 'string' ? row.end : '',
          kind,
          active: row.active === true,
        })
      })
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
  const obj = isPlainRecord(raw) ? raw : {}
  const milestones: CompanionRelationshipMilestone[] = Array.isArray(obj.milestones)
    ? obj.milestones
      .filter(isPlainRecord)
      .filter(m => typeof m.id === 'string' && typeof m.title === 'string')
      .map((m): CompanionRelationshipMilestone => pickDefined({
        id: String(m.id),
        title: String(m.title),
        detail: typeof m.detail === 'string' ? m.detail : '',
        achieved: m.achieved === true,
        achievedAt: finiteNum(m.achievedAt),
      }))
    : []
  return pickDefined({
    stageId: isRelationshipStageId(obj.stageId) ? obj.stageId : 'acquaintance',
    stageLabel: typeof obj.stageLabel === 'string' ? obj.stageLabel : '',
    toneHint: typeof obj.toneHint === 'string' ? obj.toneHint : '',
    score: finiteNum(obj.score) ?? 0,
    progressPercent: finiteNum(obj.progressPercent) ?? 0,
    nextStageLabel: typeof obj.nextStageLabel === 'string' ? obj.nextStageLabel : undefined,
    companionDays: finiteNum(obj.companionDays) ?? 1,
    promisesKept: finiteNum(obj.promisesKept) ?? 0,
    milestones,
  })
}

function parseLifeHeroSnapshot(raw: Record<string, unknown>): CompanionLifeHeroSnapshot {
  const vitalsObj = isPlainRecord(raw.vitals) ? raw.vitals : {}
  const momentObj = isPlainRecord(raw.recentPetMoment) ? raw.recentPetMoment : undefined
  const recentPetMoment = momentObj !== undefined
    && isExtendedPetAction(momentObj.kind)
    && typeof momentObj.summary === 'string'
    ? {
      kind: momentObj.kind,
      at: finiteNum(momentObj.at) ?? 0,
      expiresAt: finiteNum(momentObj.expiresAt) ?? 0,
      summary: momentObj.summary,
    }
    : undefined
  const rawTeachingStyle = raw.teachingStyle
  const teachingStyle: CompanionTeachingStyle = rawTeachingStyle === 'analogy-first'
    || rawTeachingStyle === 'hands-on-lab'
    || rawTeachingStyle === 'concise-direct'
    || rawTeachingStyle === 'balanced'
    ? rawTeachingStyle
    : 'balanced'
  const recentLearningHighlights = Array.isArray(raw.recentLearningHighlights)
    ? raw.recentLearningHighlights
      .filter(isPlainRecord)
      .flatMap((entry): readonly CompanionLearningHighlight[] => {
        const topic = nonEmptyString(entry.topic) ?? ''
        const kind: CompanionLearningHighlight['kind'] | undefined = entry.kind === 'aha'
          ? 'aha'
          : entry.kind === 'confused'
            ? 'confused'
            : entry.kind === 'explored'
              ? 'explored'
              : undefined
        if (!topic || kind === undefined) return []
        let sourceDoc: { readonly path: string; readonly page?: number } | undefined
        if (isPlainRecord(entry.sourceDoc)) {
          const docPath = nonEmptyString(entry.sourceDoc.path) ?? ''
          if (docPath.length > 0) {
            const rawPage = entry.sourceDoc.page
            const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : undefined
            sourceDoc = pickDefined({ path: docPath, page })
          }
        }
        return [pickDefined({
          topic,
          title: nonEmptyString(entry.title),
          kind,
          at: finiteNum(entry.at) ?? 0,
          sessionId: nonEmptyString(entry.sessionId),
          graphFilePath: nonEmptyString(entry.graphFilePath),
          sourceDoc,
        })]
      })
      .slice(0, 16)
    : undefined
  return pickDefined({
    name: typeof raw.name === 'string' ? raw.name : '',
    silent: raw.silent === true,
    moodLabel: typeof raw.moodLabel === 'string' ? raw.moodLabel : '',
    vitals: {
      hunger: finiteNum(vitalsObj.hunger) ?? 0,
      thirst: finiteNum(vitalsObj.thirst) ?? 0,
      sleepiness: finiteNum(vitalsObj.sleepiness) ?? 0,
      label: typeof vitalsObj.label === 'string' ? vitalsObj.label : '',
    },
    ambientNow: parseAmbientSnapshot(raw.ambientNow),
    recentPetMoment,
    relationship: parseRelationshipSnapshot(raw.relationship),
    autoScheduleEnabled: raw.autoScheduleEnabled === true,
    diaryHour: finiteNum(raw.diaryHour) ?? 23,
    vibePreset: isVibePreset(raw.vibePreset) ? raw.vibePreset : 'normal-buddy',
    teachingStyle,
    recentLearningHighlights: recentLearningHighlights !== undefined && recentLearningHighlights.length > 0
      ? recentLearningHighlights
      : undefined,
  })
}

function openSessionInWorkspace(ctx: Context, sessionId: SessionId): void {
  const uiWorkspace = optionalService(ctx, 'uiWorkspace')
  const openSession = getOptionalMethod(uiWorkspace, 'openSession')
  if (openSession === undefined || uiWorkspace === undefined) return
  try {
    openSession.call(uiWorkspace, String(sessionId))
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'uiWorkspace.openSession', error)
  }
}

function focusSessionInput(ctx: Context, sessionInput: unknown): void {
  const focus = getOptionalMethod(sessionInput, 'focus')
  if (focus === undefined || !isRecordObject(sessionInput)) return
  try {
    focus.call(sessionInput)
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'conversation.input.focus', error)
  }
}

function prefillSessionDraftViaScope(ctx: Context, sessionId: SessionId, text: string): boolean {
  try {
    const sessions = optionalService(ctx, 'sessions')
    const scope = getOptionalMethod(sessions, 'scope')?.call(sessions, sessionId)
    if (!isRecordObject(scope)) return false
    const conversation = getOptionalMethod(scope, 'get')?.call(scope, 'conversation')
    if (!isRecordObject(conversation)) return false
    const input = isRecordObject(conversation.input) ? conversation.input : undefined
    const sessionInput = getOptionalMethod(input, 'for')?.call(input, scope)
    const setDraft = getOptionalMethod(sessionInput, 'setDraft')
    if (!isRecordObject(sessionInput) || setDraft === undefined) return false
    const stateObj = isRecordObject(sessionInput.state) ? sessionInput.state : undefined
    const snap = getOptionalMethod(stateObj, 'getSnapshot')?.call(stateObj)
    const currentDraft = isRecordObject(snap) && typeof snap.draft === 'string' ? snap.draft : ''
    const phase = isRecordObject(snap) && typeof snap.phase === 'string' ? snap.phase : undefined
    if (phase !== undefined && phase !== 'plain') return false
    setDraft.call(sessionInput, currentDraft.trim().length === 0 ? text : `${currentDraft.replace(/\s+$/u, '')}\n\n${text}`)
    focusSessionInput(ctx, sessionInput)
    openSessionInWorkspace(ctx, sessionId)
    return true
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.scope.prefill', error)
    return false
  }
}

function prefillSessionDraftInContext(ctx: Context, sessionId: SessionId, rawText: string): boolean | Promise<boolean> {
  const text = rawText.trim()
  if (text.length === 0) return false
  try {
    const sessions = optionalService(ctx, 'sessions')
    const usingFn = getOptionalMethod(sessions, 'using')
    const conversation = optionalService(ctx, 'conversation')
    const input = conversation !== undefined && isRecordObject(conversation.input) ? conversation.input : undefined
    const requestInit = getOptionalMethod(input, 'requestDraftInitialization')
    if (usingFn !== undefined && sessions !== undefined && requestInit !== undefined && input !== undefined) {
      const inputFor = getOptionalMethod(input, 'for')
      return Promise.resolve(
        usingFn.call(
          sessions,
          sessionId,
          { source: 'avenloCompanion' },
          (reference: unknown) => {
            if (!isRecordObject(reference) || !isRecordObject(reference.binding)) return false
            if (requestInit.call(input, reference.binding, { prompt: text, whenDraftExists: 'append' }) === 'blocked') {
              return false
            }
            if (inputFor !== undefined && 'ctx' in reference.binding) {
              focusSessionInput(ctx, inputFor.call(input, reference.binding.ctx))
            }
            openSessionInWorkspace(ctx, sessionId)
            return true
          },
        ),
      )
        .then(applied => Boolean(applied))
        .catch((error: unknown) => {
          logOptionalError(ctx.logger, 'sessions.using.prefill', error)
          return prefillSessionDraftViaScope(ctx, sessionId, text)
        })
    }
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'sessions.using.prefillSetup', error)
  }
  return prefillSessionDraftViaScope(ctx, sessionId, text)
}

function humanCompanionActions(ctx: Context, liveExpression?: LiveExpressionTracker): CompanionHumanActions {
  const companion = () => {
    const remote = optionalCompanion(ctx)
    if (remote === undefined) throw new Error('Avenlo companion Remote is unavailable')
    return remote
  }
  const runSilentGeneration = async (kind: Parameters<NonNullable<CompanionHumanActions['generate']>>[1], date: string, signal: AbortSignal): Promise<boolean> => {
    const remote = companion()
    if (getOptionalMethod(remote, 'generateLifeSilently') === undefined) return false
    await callOptionalMethod(remote, 'generateLifeSilently', kind, date, signal)
    return true
  }
  const qqRemote = createQqRemoteBridge(ctx, () => { callBestEffort(ctx.logger, 'qq.panicSilent', optionalCompanion(ctx), 'setSilent', undefined, true) })
  return {
    ...(qqRemote === undefined ? {} : { qqRemote }),
    readDayPlan: async (date, signal) => unwrapDynamicReply(await companion().readDayPlan(date, signal)),
    applyLife: async (command, signal) => { unwrapDynamicReply(await companion().applyLife(command, signal)) },
    configureAutoSchedule: async (enabled, sessionId, signal) =>
      unwrapDynamicReply(await companion().configureAutoSchedule(enabled, sessionId, signal)),
    getLifeHeroSnapshot: async (signal, sessionId) => {
      const remote = companion()
      if (getOptionalMethod(remote, 'getLifeHeroSnapshot') === undefined) {
        throw new Error('avenloCompanion: getLifeHeroSnapshot is unavailable')
      }
      const raw = await callOptionalMethod(remote, 'getLifeHeroSnapshot', sessionId, signal)
      if (!isPlainRecord(raw)) {
        throw new Error('avenloCompanion: invalid hero snapshot response')
      }
      return parseLifeHeroSnapshot(raw)
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const remote = companion()
      if (getOptionalMethod(remote, 'setTeachingStyle') === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      await callOptionalMethod(remote, 'setTeachingStyle', style, signal)
    },
    prefillSessionDraft: (sessionId, text) => prefillSessionDraftInContext(ctx, sessionId, text),
    ...sharedCompanionBriefingActions(ctx, liveExpression),
    listRootSessions: () => readAvailableRootSessions(ctx),
    removeLifeHistory: async (target, signal) => { unwrapDynamicReply(await companion().removeLifeHistory(target, signal)) },
    updateBody: async (update, signal) => { unwrapDynamicReply(await companion().updateBody(update, signal)) },
    actBody: async (action, day, signal) =>
      parseBodyActionOutcome(unwrapDynamicReply(await companion().actBody(action, day, signal))),
    generate: async (sessionId, kind, date, signal) => {
      if (await runSilentGeneration(kind, date, signal)) return
      unwrapDynamicReply(await companion().enqueueGeneration(sessionId, kind, date, signal))
    },
    generateSilently: async (kind, date, signal) => {
      if (!await runSilentGeneration(kind, date, signal)) {
        throw new Error('companion: 后台静默生成暂不可用。')
      }
    },
    tryStyle: (sessionId, signal) => requestStyleTrial(async (target, requestSignal) => {
      const value: unknown = unwrapDynamicReply(await companion().enqueueStyleTrial(target, requestSignal))
      if (typeof value !== 'object' || value === null || !('text' in value) || typeof value.text !== 'string') {
        throw new Error('companion: style preview did not return text')
      }
      return value.text
    }, sessionId, signal),
    evolveGrowth: async (sessionId, signal, scope = 'current') =>
      unwrapDynamicReply(await companion().requestGrowthEvolution(sessionId, scope, signal)),
    clearGrowth: async signal => unwrapDynamicReply(await companion().clearGrowth(signal)),
    personaBaseline: async signal => unwrapDynamicReply(await companion().personaBaseline(signal)),
    savePersonaBaseline: async (signal) => { unwrapDynamicReply(await companion().savePersonaBaseline(signal)) },
    restorePersonaBaseline: async signal => unwrapDynamicReply(await companion().restorePersonaBaseline(signal)),
    setSilent: async (silent, signal) => { unwrapDynamicReply(await companion().setSilent(silent, signal)) },
    ambientOverview: async signal => unwrapDynamicReply(await companion().ambientOverview(signal)),
    watchAmbient: signal => companion().watchAmbient(signal),
    savePersona: async (update, expected, signal) => unwrapDynamicReply(await companion().savePersona(update, expected, signal)).persona,
    setGrowthEnabled: async (enabled, signal) => { unwrapDynamicReply(await companion().setGlobalGrowthEnabled(enabled, signal)) },
    addGrowth: async (text, signal) => unwrapDynamicReply(await companion().addGrowth(text, signal)),
    editGrowth: async (id, update, signal) => unwrapDynamicReply(await companion().editGrowth(id, update, signal)).persona,
    removeGrowth: async (id, signal) => unwrapDynamicReply(await companion().removeGrowth(id, signal)).persona,
  }
}

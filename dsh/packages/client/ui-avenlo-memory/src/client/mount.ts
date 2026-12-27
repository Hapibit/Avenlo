/** Source-safe boundary between generated Remote contributions and the UI. */
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { QqUiAssembly } from './contract/qq-contract.ts'
import { callOptionalMethod, getOptionalMethod, isPlainRecord, pickDefined, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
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
import type { MemoryId } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createMemoryEmbeddingSettings, type MemoryProfileConfig } from './embedding-settings.ts'
import { MemoryEntry } from './MemoryEntry.tsx'
import { readCompanionClip } from './companion-appearance.ts'
import { LazyMemorySettingsPage } from './memory-lazy-panels.tsx'
import { MemoryToolChip } from './MemoryToolChip.tsx'
import { MEMORY_TOOLVIEW_MAP } from './memory-toolviews.tsx'
import { COMPANION_QQ_TOOLVIEW_MAP } from './companion-qq-toolviews.tsx'
import { createPanicController, handlePanicToggleEvent, PANIC_TOGGLE_EVENT } from './PanicSwitch.tsx'
import { ownerMemoryResourceProvider, memoryResourceProvider, lifestyleResourceProvider } from './resource.ts'
import { COMPANION_PANEL_ID, CompanionIcon, CompanionPage } from './CompanionPage.tsx'
import { NS, en, zh } from './locales.ts'
import type {
  MemoryChangeSubscription, MemoryEntryInjected, MemoryOwnerInjected, MemorySettingsInjected,
} from './types.ts'
import {
  callBestEffort,
  createLiveExpressionTracker,
  isVibePreset,
  logOptionalError,
  nonEmptyString,
  optionalCompanion,
  optionalService,
  type LiveExpressionTracker,
} from './mount-helpers.ts'
import { sharedMemoryEntryActions } from './mount-memory-remote.ts'
import { createCapsuleRuntime } from './mount-capsule-remote.ts'
import {
  humanCompanionActions,
  personalTodoActions,
  readDailyBriefingFromRemotes,
  readProactiveBudgetFromRemotes,
  sharedCompanionBriefingActions,
  writeProactiveBudgetToRemotes,
} from './mount-companion-remote.ts'

export {
  readDailyBriefingFromRemotes,
  readProactiveBudgetFromRemotes,
  writeProactiveBudgetToRemotes,
}

export const inject = ['remote', 'slots', 'locale', 'resources', 'sessions']

const PROACTIVE_SYNC_EVENT = 'avenlo:proactive-settings-sync'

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

/**
 * Install memory entry points even when the optional companion Remote is unavailable.
 * @param ctx - Client context.
 * @param contributions - Required memory Remote followed by the optional companion Remote.
 * @param qqAssembly - Optional QQ domain bridge and pane assembled at the package entry.
 * @returns the complete reverse-order withdrawal.
 */
export async function mountMemoryUi(
  ctx: Context,
  contributions: readonly TypertRemoteContribution[],
  qqAssembly?: QqUiAssembly,
): Promise<() => Promise<void>> {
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
    const ui = ctx.inject(['remote:avenloMemory'], (inner) => { registerUi(inner, qqAssembly) })
    try { await ui } catch (error) { await ui.dispose(); throw error }
    return async () => { await ui.dispose(); await disposeRemotes() }
  } catch (error) {
    await disposeRemotes()
    throw error
  }
}

function registerUi(ctx: Context, qqAssembly?: QqUiAssembly): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }))
  const read = { avenloMemory: ctx.remote.avenloMemory, get avenloCompanion() { return optionalCompanion(ctx) } }
  ctx.effect(() => ctx.resources.register(memoryResourceProvider(read)))
  ctx.effect(() => ctx.resources.register(ownerMemoryResourceProvider(read)))
  ctx.inject(['remote:avenloCompanion'], (service) => {
    service.effect(() => service.resources.register(lifestyleResourceProvider(service.remote.avenloCompanion)))
  })
  const t = ctx.locale.bind(NS)
  const liveExpression = createLiveExpressionTracker()

  const subscribeChanges: MemoryChangeSubscription = (refresh, signal) => {
    let attempt: AbortController | undefined
    const watch = async (
      stream: (attemptSignal: AbortSignal) => AsyncIterable<number>,
      attemptSignal: AbortSignal,
      scope: 'memory' | 'companion',
    ): Promise<void> => {
      try {
        for await (const _revision of stream(attemptSignal)) {
          if (attemptSignal.aborted) return
          refresh(scope)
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
      void watch(current => ctx.remote.avenloMemory.watchChanges(current), attemptSignal, 'memory')
      const companion = optionalCompanion(ctx)
      if (companion !== undefined) void watch(current => companion.watchSettingsChanges(current), attemptSignal, 'companion')
    }
    const unsubscribe = ctx.on('connection/reset', connect)
    if (signal.aborted) { unsubscribe(); return }
    signal.addEventListener('abort', () => { unsubscribe(); attempt?.abort() }, { once: true })
    connect()
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: COMPANION_PANEL_ID, locale: NS,
    inject: (): MemoryOwnerInjected => ({
      ...(optionalCompanion(ctx) === undefined
        ? {}
        : { companionActions: {
          ...humanCompanionActions(ctx, liveExpression, undefined, qqAssembly),
          readCompanionClip: signal => readCompanionClip(optionalService(ctx, 'remote:avenloPet'), signal),
        } }),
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
        ) ?? { scannedFiles: 0, diffs: [], bulkDeleteTripped: false, deletedRatio: 0, readOnlyExport: true },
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
      ...entryActions(ctx, sessionId, liveExpression, qqAssembly),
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
              inject: (sessionId: SessionId) => ({ undoMemoryWrite, muteMemoryForSession, openMemoryPanel, sessionId }),
            },
            MemoryToolChip,
          ])
        }
        for (const [key, Component] of [...Object.entries(MEMORY_TOOLVIEW_MAP), ...Object.entries(COMPANION_QQ_TOOLVIEW_MAP)]) {
          yield Reflect.apply(slotRegister, ctx.slots, [
            { name: 'tool.call.toolview', key, locale: NS },
            Component,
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
      if (remote === undefined) throw new Error('Companion service unavailable')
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
      await callOptionalMethod((ctx.get as (key: string) => unknown)('remote:avenloObservation'), 'revokeAll', signal)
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
      if (bridgeAbort.signal.aborted || !isPlainRecord(raw)) return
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
    const onCustomToggle = (event: Event) => { handlePanicToggleEvent(event, panic) }
    const onProactiveSyncEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown> | null | undefined>).detail
      if (!isPlainRecord(detail)) return
      if (isVibePreset(detail.vibePreset)) {
        callBestEffort(ctx.logger, 'companion.setVibePreset', optionalCompanion(ctx), 'setVibePreset', syncAbort.signal, detail.vibePreset, syncAbort.signal)
      }
      if (typeof detail.ambientSightEnabled === 'boolean') {
        callBestEffort(ctx.logger, 'avenloObservation.setAmbientEnabled', optionalService(ctx, 'remote:avenloObservation'), 'setAmbientEnabled', syncAbort.signal, detail.ambientSightEnabled, syncAbort.signal)
      }
      if (detail.source !== 'pet-settings') {
        callBestEffort(ctx.logger, 'avenloPet.setProactiveSettings', optionalService(ctx, 'remote:avenloPet'), 'setProactiveSettings', syncAbort.signal, detail, syncAbort.signal)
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
    }, LazyMemorySettingsPage))
  })
}

function entryActions(
  ctx: Context,
  sessionId: SessionId,
  liveExpression?: LiveExpressionTracker,
  qqAssembly?: QqUiAssembly,
): MemoryEntryInjected {
  const companion = optionalCompanion(ctx)
  const memoryRemote = ctx.remote.avenloMemory
  return {
    sessionId,
    ...(companion === undefined ? {} : {
      companionActions: humanCompanionActions(ctx, liveExpression, sessionId, qqAssembly),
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

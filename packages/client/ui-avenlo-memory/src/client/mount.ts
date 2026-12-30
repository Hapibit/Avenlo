/** Source-safe boundary between generated Remote contributions and the UI. */
import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { remoteErrorOf, type RemoteResult, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { QqUiAssembly } from './contract/qq-contract.ts'
import { callOptionalMethod, getOptionalMethod, isPlainRecord, pickDefined, registerAvenloToolViews, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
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
import {
  MemoryTurnCapsule,
  type MemoryTurnCapsuleHookFace,
  type TurnCapsuleActivityView,
  type TurnCapsuleMemoryItem,
} from './MemoryTurnCapsule.tsx'
import { MEMORY_TOOLVIEW_MAP } from './memory-toolviews.tsx'
import { COMPANION_QQ_TOOLVIEW_MAP } from './companion-qq-toolviews.tsx'
import { createPanicController, handlePanicToggleEvent, PANIC_TOGGLE_EVENT } from './PanicSwitch.tsx'
import {
  STREAM_RECONNECT_DELAYS_MS,
  lifestyleResourceProvider,
  memoryResourceProvider,
  ownerMemoryResourceProvider,
  waitWithAbort,
} from './resource.ts'
import { COMPANION_PANEL_ID, CompanionIcon, CompanionPage } from './CompanionPage.tsx'
import { NS, en, zh } from './locales.ts'
import type {
  EntryActionResult, MemoryChangeSubscription, MemoryEntryInjected, MemoryLocaleHookFace, MemoryOwnerInjected, MemorySettingsInjected,
} from './types.ts'
import {
  callBestEffort,
  createLiveExpressionTracker,
  extractSessionMutedIds,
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

const MAX_SUBSCRIBE_RETRIES = 8

function parseActivityItems(raw: unknown, kind: 'recalled' | 'captured'): readonly TurnCapsuleMemoryItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: TurnCapsuleMemoryItem[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue
    const id = nonEmptyString(entry.id)
    const summary = nonEmptyString(entry.summary)
    if (id === undefined || summary === undefined) continue
    items.push({ id, summary, kind })
    if (items.length >= 8) break
  }
  return items.length > 0 ? items : undefined
}

function parseMemoryActivityView(raw: unknown): TurnCapsuleActivityView | undefined {
  if (!isPlainRecord(raw)) return undefined
  const recalledCount = typeof raw.recalledCount === 'number' && Number.isFinite(raw.recalledCount) && raw.recalledCount >= 0
    ? Math.floor(raw.recalledCount)
    : undefined
  const writtenCount = typeof raw.writtenCount === 'number' && Number.isFinite(raw.writtenCount) && raw.writtenCount >= 0
    ? Math.floor(raw.writtenCount)
    : undefined
  if (recalledCount === undefined || writtenCount === undefined) return undefined
  const recentRecalled = parseActivityItems(raw.recentRecalled, 'recalled')
  const recentCaptured = parseActivityItems(raw.recentCaptured, 'captured')
  return {
    recalledCount,
    writtenCount,
    ...(recentRecalled === undefined ? {} : { recentRecalled }),
    ...(recentCaptured === undefined ? {} : { recentCaptured }),
  }
}

function observeMemoryActivity(
  ctx: Context,
  sessionId: SessionId,
): MemoryTurnCapsuleHookFace['hooks']['memoryActivity'] {
  const list = (ctx.sessions as { readonly list?: { getSnapshot(): unknown; subscribe(listener: () => void): () => void } }).list
  if (list === undefined || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') {
    return { getSnapshot: () => undefined, subscribe: () => () => {} }
  }
  let cachedRaw: unknown
  let cachedView: TurnCapsuleActivityView | undefined
  return {
    getSnapshot: () => {
      const snap = list.getSnapshot()
      const bySession = isPlainRecord(snap) && isPlainRecord(snap.projectionsBySession)
        ? snap.projectionsBySession[sessionId]
        : undefined
      const values = isPlainRecord(bySession) && isPlainRecord(bySession.values)
        ? bySession.values
        : undefined
      const raw = values?.avenloMemoryActivity
      if (raw !== cachedRaw) {
        cachedRaw = raw
        cachedView = parseMemoryActivityView(raw)
      }
      return cachedView
    },
    subscribe: listener => list.subscribe(listener),
  }
}

function isSignalActive(signal: AbortSignal): boolean {
  return !signal.aborted
}

function isDeterministicStreamError(error: unknown): boolean {
  const remote = remoteErrorOf(error)
  const code = remote?.code ?? ''
  const message = remote?.message ?? (error instanceof Error ? error.message : String(error))
  if (/(?:unauthorized|forbidden|permission|invalid|unauthenticated|denied|not[_-]?found|unsupported)/iu.test(code)) {
    return true
  }
  return /\b(?:401|403)\b|unauthorized|forbidden|permission\s+denied|invalid\s+(?:session|token|argument|address|request)/iu.test(message)
}

function summarizeStreamError(error: unknown): string {
  const remote = remoteErrorOf(error)
  if (remote !== undefined) {
    return remote.message ? `${remote.code}: ${remote.message}` : remote.code
  }
  if (error instanceof Error) {
    return error.message ? `${error.name}: ${error.message}` : error.name
  }
  return String(error)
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

const COMPANION_PACKAGE = '@deepseek-ai/dsh-avenlo-companion'
const TOKEN_USAGE_SUBPATH = '@deepseek-ai/dsh-avenlo-companion/token-usage'
const TOKEN_USAGE_NAMESPACE = 'avenloTokenUsage'
const QQ_PACKAGE = '@deepseek-ai/dsh-avenlo-qq'

async function readEnabledHostModules(ctx: Context): Promise<ReadonlySet<string> | undefined> {
  const inventory = optionalService(ctx, 'remote:pluginInventory')
  if (inventory === undefined || getOptionalMethod(inventory, 'list') === undefined) {
    return undefined
  }
  try {
    const raw = await callOptionalMethod(inventory, 'list')
    const snapshot = unwrapDynamicReply(raw)
    if (!isPlainRecord(snapshot) || !Array.isArray(snapshot.entries)) {
      ctx.logger.warn('Avenlo plugin inventory returned an unexpected payload; skipping optional companion and QQ Remotes')
      return new Set<string>()
    }
    const enabled = new Set<string>()
    for (const entry of snapshot.entries) {
      if (!isPlainRecord(entry)) continue
      const moduleName = nonEmptyString(entry.moduleName)
      if (moduleName === undefined) continue
      if (entry.enabled === true && entry.fiberPhase !== 'failed' && entry.fiberPhase !== 'unloading') {
        enabled.add(moduleName)
      }
    }
    return enabled
  } catch (error: unknown) {
    logOptionalError(ctx.logger, 'pluginInventory.list', error)
    ctx.logger.warn('Avenlo plugin inventory could not be read; skipping optional companion and QQ Remotes')
    return new Set<string>()
  }
}

/**
 * Install memory entry points even when the optional companion or QQ Remotes are unavailable.
 * @param ctx - Client context.
 * @param contributions - Required memory Remote followed by optional companion and QQ Remotes.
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
    const enabledModules = await readEnabledHostModules(ctx)
    const selectContribution = (
      contribution: TypertRemoteContribution,
      index: number,
    ): TypertRemoteContribution | undefined => {
      if (index === 0 || enabledModules === undefined) return contribution
      if (contribution.package === COMPANION_PACKAGE) {
        if (enabledModules.has(COMPANION_PACKAGE)) return contribution
        if (!enabledModules.has(TOKEN_USAGE_SUBPATH)) return undefined
        const usageDescriptors = contribution.descriptors.filter(d => d.namespace === TOKEN_USAGE_NAMESPACE)
        return usageDescriptors.length > 0
          ? { package: contribution.package, descriptors: usageDescriptors }
          : undefined
      }
      if (contribution.package === QQ_PACKAGE) return enabledModules.has(QQ_PACKAGE) ? contribution : undefined
      return contribution
    }
    let qqMounted = enabledModules === undefined || enabledModules.has(QQ_PACKAGE)
    for (const [index, contribution] of contributions.entries()) {
      const selected = selectContribution(contribution, index)
      if (selected === undefined) continue
      try { remotes.push(await ctx.remote.$mount(selected)) }
      catch (error) {
        if (index === 0) throw error
        if (contribution.package === QQ_PACKAGE) qqMounted = false
        ctx.logger.warn(`Avenlo optional Remote (${contribution.package}) could not be mounted`)
      }
    }
    const effectiveQqAssembly = qqMounted ? qqAssembly : undefined
    const ui = ctx.inject(['remote:avenloMemory'], (inner) => { registerUi(inner, effectiveQqAssembly) })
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
  const companionReadyListeners = new Set<() => void>()
  ctx.inject(['remote:avenloCompanion'], (service) => {
    for (const listener of companionReadyListeners) listener()
    service.effect(() => service.resources.register(lifestyleResourceProvider(service.remote.avenloCompanion)))
  })
  const t = ctx.locale.bind(NS)
  const liveExpression = createLiveExpressionTracker()
  const EMPTY_MUTED_IDS: readonly MemoryId[] = []
  const policyHydrationInFlight = new Map<SessionId, Promise<void>>()
  const policyMutationGen = new Map<SessionId, number>()
  const bumpPolicyMutationGen = (targetSessionId: SessionId): void => {
    policyMutationGen.set(targetSessionId, (policyMutationGen.get(targetSessionId) ?? 0) + 1)
  }
  const mountAbort = new AbortController()
  ctx.effect(() => () => { mountAbort.abort() })
  const hydrateSessionPolicy = (targetSessionId: SessionId, _signal: AbortSignal): Promise<void> => {
    if (mountAbort.signal.aborted || getOptionalMethod(ctx.remote.avenloMemory, 'getSessionPolicy') === undefined) {
      return Promise.resolve()
    }
    const existing = policyHydrationInFlight.get(targetSessionId)
    if (existing !== undefined) return existing
    const genAtStart = policyMutationGen.get(targetSessionId) ?? 0
    const task = callOptionalMethod(ctx.remote.avenloMemory, 'getSessionPolicy', targetSessionId, mountAbort.signal)
      .then((rawPolicy) => {
        if (mountAbort.signal.aborted) return
        if ((policyMutationGen.get(targetSessionId) ?? 0) !== genAtStart) return
        const mutedIds = extractSessionMutedIds(rawPolicy)
        if (mutedIds !== undefined) {
          liveExpression.update({ mutedIds }, targetSessionId)
        }
      })
      .catch((error: unknown) => {
        logOptionalError(ctx.logger, 'avenloMemory.getSessionPolicy', error, mountAbort.signal)
      })
      .finally(() => {
        if (policyHydrationInFlight.get(targetSessionId) === task) {
          policyHydrationInFlight.delete(targetSessionId)
        }
      })
    policyHydrationInFlight.set(targetSessionId, task)
    return task
  }

  const subscribeChanges: MemoryChangeSubscription = (refresh, signal) => {
    let attempt: AbortController | undefined
    let attemptSignal: AbortSignal | undefined
    let companionStarted = false
    const lastRevisions: Partial<Record<'memory' | 'companion', number>> = {}
    const watch = async (
      stream: (currentSignal: AbortSignal) => AsyncIterable<number>,
      currentSignal: AbortSignal,
      scope: 'memory' | 'companion',
    ): Promise<void> => {
      let retryIndex = 0
      let consecutiveFailures = 0
      while (isSignalActive(currentSignal)) {
        let firstFrame = true
        let streamFailed = false
        try {
          for await (const revision of stream(currentSignal)) {
            if (!isSignalActive(currentSignal)) return
            retryIndex = 0
            consecutiveFailures = 0
            const prev = lastRevisions[scope]
            lastRevisions[scope] = revision
            if (firstFrame) {
              firstFrame = false
              if (prev === undefined || prev === revision) continue
            }
            refresh(scope)
          }
        } catch (error: unknown) {
          streamFailed = true
          if (!isSignalActive(currentSignal)) return
          const detail = summarizeStreamError(error)
          if (isDeterministicStreamError(error)) {
            ctx.logger.warn(`Avenlo ${scope} live updates stopped after non-retryable error (${detail})`)
            return
          }
          consecutiveFailures += 1
          ctx.logger.warn(`Avenlo ${scope} live updates were interrupted (${detail})`)
          if (consecutiveFailures >= MAX_SUBSCRIBE_RETRIES) {
            ctx.logger.warn(`Avenlo ${scope} live updates paused after ${MAX_SUBSCRIBE_RETRIES} consecutive failures`)
            return
          }
        }
        if (!isSignalActive(currentSignal)) return
        if (!streamFailed) {
          consecutiveFailures += 1
          if (consecutiveFailures >= MAX_SUBSCRIBE_RETRIES) {
            ctx.logger.warn(`Avenlo ${scope} live updates paused after ${MAX_SUBSCRIBE_RETRIES} consecutive stream closes`)
            return
          }
        }
        const delayMs = STREAM_RECONNECT_DELAYS_MS[Math.min(retryIndex, STREAM_RECONNECT_DELAYS_MS.length - 1)] ?? 15_000
        retryIndex = Math.min(retryIndex + 1, STREAM_RECONNECT_DELAYS_MS.length - 1)
        if (!await waitWithAbort(delayMs, currentSignal)) return
      }
    }
    const startCompanionIfAvailable = (): void => {
      if (companionStarted || signal.aborted || attemptSignal === undefined || attemptSignal.aborted) return
      const companion = optionalCompanion(ctx)
      if (companion === undefined) return
      companionStarted = true
      void watch(current => companion.watchSettingsChanges(current), attemptSignal, 'companion')
    }
    const connect = (): void => {
      attempt?.abort()
      if (signal.aborted) return
      attempt = new AbortController()
      attemptSignal = AbortSignal.any([signal, attempt.signal])
      companionStarted = false
      void watch(current => ctx.remote.avenloMemory.watchChanges(current), attemptSignal, 'memory')
      startCompanionIfAvailable()
    }
    companionReadyListeners.add(startCompanionIfAvailable)
    const unsubscribe = ctx.on('connection/reset', connect)
    const cleanup = (): void => {
      companionReadyListeners.delete(startCompanionIfAvailable)
      unsubscribe()
      attempt?.abort()
    }
    if (signal.aborted) { cleanup(); return }
    signal.addEventListener('abort', cleanup, { once: true })
    connect()
  }
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: COMPANION_PANEL_ID, locale: NS,
    inject: (): MemoryOwnerInjected & MemoryLocaleHookFace => ({
      hooks: { locale: ctx.locale },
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
      setMemoryPreference: async (id, update, expected, signal) => {
        unwrapDynamicReply(await ctx.remote.avenloMemory.setOwnerPreference(id, update, expected, signal))
      },
      prepareMemory: async (command, signal) => unwrapDynamicReply(await ctx.remote.avenloMemory.prepareOwner(command, signal)),
      commitMemory: async (id, signal) => unwrapDynamicReply(await ctx.remote.avenloMemory.commitOwner(id, signal)),
      cancelMemory: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.cancelOwner(id, signal)) },
      importOwnerMemory: async (item, signal) => {
        if (getOptionalMethod(ctx.remote.avenloMemory, 'importOwnerMemory') !== undefined) {
          return normalizeImportActionResult(
            await callOptionalMethod(ctx.remote.avenloMemory, 'importOwnerMemory', item, signal),
          )
        }
        if (hasRichImportMetadata(item)) {
          throw new Error(LEGACY_HOST_IMPORT_METADATA_ERROR)
        }
        const plan = unwrapDynamicReply(await ctx.remote.avenloMemory.prepareOwner({
          kind: 'remember',
          text: item.text,
          category: item.category,
          ...(item.scope === undefined ? {} : { scope: item.scope }),
          ...(item.expiresAt === undefined ? {} : { expiresAt: item.expiresAt }),
        }, signal))
        const committed = unwrapDynamicReply(await ctx.remote.avenloMemory.commitOwner(plan.id, signal))
        return committed.write === undefined ? {} : { state: committed.write.state }
      },
      removeRecent: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.removeOwnerRecent(id, signal)) },
      unshareRecent: async (id, signal) => { unwrapDynamicReply(await ctx.remote.avenloMemory.unshareOwnerRecent(id, signal)) },
    }),
  }, CompanionPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: COMPANION_PANEL_ID, order: 20, locale: NS,
    label: () => optionalCompanion(ctx) === undefined ? t('memoryNavigation') : t('companionNavigation'),
  }, CompanionIcon))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities', id: 'avenlo-memory-entry', order: -6, locale: NS,
    inject: sessionId => ({
      ...entryActions(ctx, sessionId, liveExpression, qqAssembly),
      subscribeChanges,
      capsuleRuntime: createCapsuleRuntime(ctx, sessionId, liveExpression),
      hooks: { locale: ctx.locale },
    }),
  }, MemoryEntry))

  const undoMemoryWrite = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    const memoryRemote = ctx.remote.avenloMemory as MemoryRemoteWithRevert
    unwrapDynamicReply(await memoryRemote.revertWrite(sessionId, memoryId as MemoryId, signal))
  }
  const muteMemoryForSession = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    bumpPolicyMutationGen(sessionId)
    const raw = await callOptionalMethod(ctx.remote.avenloMemory, 'muteRecordForSession', sessionId, memoryId as MemoryId, signal)
    bumpPolicyMutationGen(sessionId)
    const serverMuted = extractSessionMutedIds(raw)
    const currentMuted = liveExpression.getSnapshot(sessionId).mutedIds ?? EMPTY_MUTED_IDS
    const targetId = memoryId as MemoryId
    const nextMuted = serverMuted ?? (currentMuted.includes(targetId) ? currentMuted : [...currentMuted, targetId])
    liveExpression.update({ mutedIds: nextMuted }, sessionId)
  }
  const unmuteMemoryForSession = async (sessionId: SessionId, memoryId: string, signal: AbortSignal): Promise<void> => {
    bumpPolicyMutationGen(sessionId)
    const raw = await callOptionalMethod(ctx.remote.avenloMemory, 'unmuteRecordForSession', sessionId, memoryId as MemoryId, signal)
    bumpPolicyMutationGen(sessionId)
    const serverMuted = extractSessionMutedIds(raw)
    const currentMuted = liveExpression.getSnapshot(sessionId).mutedIds ?? EMPTY_MUTED_IDS
    const targetId = memoryId as MemoryId
    const nextMuted = serverMuted ?? currentMuted.filter(id => id !== targetId)
    liveExpression.update({ mutedIds: nextMuted }, sessionId)
  }
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'avenlo-memory-turn-capsule',
    order: 2,
    locale: NS,
    inject: (sessionId: SessionId) => ({
      sessionId,
      hooks: { memoryActivity: observeMemoryActivity(ctx, sessionId) },
      onCorrect: async (id: string, text: string, signal: AbortSignal) => {
        unwrapDynamicReply(await ctx.remote.avenloMemory.correct(sessionId, id as MemoryId, text, undefined, signal))
      },
      onRevert: async (id: string, kind: 'recalled' | 'captured', signal: AbortSignal) => {
        if (kind === 'captured' && getOptionalMethod(ctx.remote.avenloMemory, 'revertWrite') !== undefined) {
          await undoMemoryWrite(sessionId, id, signal)
          return
        }
        unwrapDynamicReply(await ctx.remote.avenloMemory.forget(sessionId, [id as MemoryId], signal))
      },
      onMuteForSession: (id: string, signal: AbortSignal) => muteMemoryForSession(sessionId, id, signal),
    }),
  }, MemoryTurnCapsule))
  const openMemoryPanel = (sessionId: SessionId): void => {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('avenlo:open-memory-entry', { detail: { sessionId, open: true } }))
    }
  }
  const memoryChipInject = (sessionId: SessionId) => ({
    undoMemoryWrite,
    muteMemoryForSession,
    unmuteMemoryForSession,
    getMutedIds: () => liveExpression.getSnapshot(sessionId).mutedIds ?? EMPTY_MUTED_IDS,
    subscribeMutedIds: (listener: () => void) => liveExpression.subscribe(listener),
    hydrateMutedIds: (signal: AbortSignal) => hydrateSessionPolicy(sessionId, signal),
    openMemoryPanel,
    sessionId,
  })
  registerAvenloToolViews(ctx.slots, NS, [
    ...(['avenlo_memory_search', 'avenlo_memory_remember', 'avenlo_memory_correct', 'avenlo_memory_forget'] as const).map(
      key => ({ key, component: MemoryToolChip, inject: memoryChipInject }),
    ),
    ...[...Object.entries(MEMORY_TOOLVIEW_MAP), ...Object.entries(COMPANION_QQ_TOOLVIEW_MAP)].map(
      ([key, component]) => ({ key, component }),
    ),
  ])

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
      recentSent.clear()
      offCordis()
      if (typeof window !== 'undefined') {
        window.removeEventListener('avenlo-explain:reaction', onWindowExplainReaction)
      }
    }
  })
  ctx.effect(() => {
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
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener(PANIC_TOGGLE_EVENT, onCustomToggle)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener(PANIC_TOGGLE_EVENT, onCustomToggle)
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
    settingsCtx.slots.inject('settings.section.icon', () => settingsCtx.slots.register({
      name: 'settings.section.icon',
      id: 'avenlo-memory',
    }, MemoryNavIcon))
    settingsCtx.slots.inject('settings.section', () => settingsCtx.slots.register({
      name: 'settings.section',
      id: 'avenlo-memory',
      order: 52,
      locale: NS,
      label: () => t('memorySettingsTitle'),
      inject: (): MemorySettingsInjected => ({
        embedding: embedding.actions,
        hooks: { embeddingSettings: embedding.store },
        retryConfig: () => {
          const describe = typeof settingsCtx.configForms.describe === 'function'
            ? settingsCtx.configForms.describe()
            : undefined
          if (describe === undefined) return
          void describe.ensure({ refresh: true }).catch((error: unknown) => {
            logOptionalError(ctx.logger, 'configForms.describe.ensure', error)
          })
        },
        readStorageDir: async (signal?: AbortSignal) => {
          const ownerOverview = getOptionalMethod(ctx.remote.avenloMemory, 'ownerOverview')
          if (ownerOverview === undefined) {
            throw new Error('avenloMemory.ownerOverview unavailable')
          }
          try {
            const raw = await ownerOverview.call(
              ctx.remote.avenloMemory,
              'all',
              0,
              0,
              0,
              0,
              signal ?? new AbortController().signal,
            )
            const overview = unwrapDynamicReply(raw)
            return isPlainRecord(overview) ? nonEmptyString(overview.storageDir) : undefined
          } catch (error: unknown) {
            logOptionalError(ctx.logger, 'avenloMemory.readStorageDir', error, signal)
            throw error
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

function MemoryNavIcon({ size }: { size: number }) {
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    createElement('circle', { cx: '10.5', cy: '10.5', r: '7' }),
    createElement('path', { d: 'M15.8 15.8L20.5 20.5' }),
    createElement('path', {
      d: 'M10.5 7.2l.8 2.5 2.5.8-2.5.8-.8 2.5-.8-2.5-2.5-.8 2.5-.8.8-2.5Z',
      fill: 'currentColor',
      stroke: 'none',
    }),
  )
}

const LEGACY_HOST_IMPORT_METADATA_ERROR =
  '当前连接的 Host 版本不支持保留域、类型、主题、标签或置顶元数据的记忆备份导入，请升级 Host 后重试。'

function hasRichImportMetadata(item: {
  readonly domain?: unknown
  readonly kind?: unknown
  readonly topic?: unknown
  readonly tags?: readonly unknown[] | undefined
  readonly pinned?: unknown
}): boolean {
  return item.domain !== undefined
    || item.kind !== undefined
    || (typeof item.topic === 'string' && item.topic.trim().length > 0)
    || (Array.isArray(item.tags) && item.tags.length > 0)
    || item.pinned === true
}

function normalizeImportActionResult(raw: unknown): EntryActionResult {
  if (!isPlainRecord(raw)) return {}
  if (raw.cancelled === true) return { cancelled: true }
  if (raw.state === 'active' || raw.state === 'draft') return { state: raw.state }
  return {}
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
    importBackupItem: async (item, scopeKind, signal) => {
      if (getOptionalMethod(memoryRemote, 'importMemory') !== undefined) {
        const payload = pickDefined({
          text: item.body,
          category: item.category,
          scopeKind,
          domain: item.domain,
          kind: item.kind,
          topic: item.topic,
          tags: item.tags === undefined ? undefined : [...item.tags],
          pinned: item.pinned,
          expiresAt: item.expiresAt,
        })
        return normalizeImportActionResult(
          await callOptionalMethod(memoryRemote, 'importMemory', sessionId, payload, signal),
        )
      }
      if (hasRichImportMetadata(item)) {
        throw new Error(LEGACY_HOST_IMPORT_METADATA_ERROR)
      }
      return unwrapDynamicReply(await memoryRemote.remember(sessionId, item.body, item.category, scopeKind, item.expiresAt, signal))
    },
    correct: async (id, text, expiresAt, signal) =>
      unwrapDynamicReply(await memoryRemote.correct(sessionId, id, text, expiresAt, signal)),
    unmuteForSession: async (id, signal) => {
      const raw = await callOptionalMethod(memoryRemote, 'unmuteRecordForSession', sessionId, id, signal)
      if (liveExpression !== undefined) {
        const serverMuted = extractSessionMutedIds(raw)
        const currentMuted = liveExpression.getSnapshot(sessionId).mutedIds ?? []
        const nextMuted = serverMuted ?? currentMuted.filter(item => item !== id)
        liveExpression.update({ mutedIds: nextMuted }, sessionId)
      }
    },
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

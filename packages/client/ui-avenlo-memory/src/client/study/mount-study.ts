/**
 * Register the independent Study Workbench sidebar launcher (`sidebar.panellist`)
 * and full-screen main workspace (`main`) backed by `remote.avenloMemory`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, type RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  AVENLO_OPEN_KNOWLEDGE_EVENT,
  AVENLO_OPEN_MEMORY_EVENT,
  callOptionalMethod,
  getOptionalMethod,
  pickDefined,
  sanitizeClientStudySourceRef,
  unwrapDynamicReply,
  type StudyOpenKnowledgeDetail,
  type StudyOpenMemoryDetail,
  type StudyPromptEventDetail,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryId,
  MemoryOwnerCommand,
  MemoryOwnerPlan,
  MemoryOwnerResult,
  StudyEscapeHatchInput,
  StudyEscapeHatchResult,
  StudyWorkbenchOverview,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import { COMPANION_PANEL_ID } from '../CompanionPage.tsx'
import type { StudyWorkbenchPageInjected } from '../contract/study-contract.ts'
import { LazyStudyWorkbenchPage } from '../memory-lazy-panels.tsx'
import {
  deliverStudyPromptInContext,
  logOptionalError,
  nonEmptyString,
  optionalService,
  readAvailableRootSessions,
} from '../mount-helpers.ts'
import { extractFileBasename } from './study-helpers.ts'
import { STUDY_PANEL_ID, STUDY_WORKBENCH_NS, en, zh } from './study-locales.ts'
import { StudyWorkbenchIcon } from './StudyWorkbenchIcon.tsx'

interface StudyMemoryRemoteClient {
  getOwnerStudyOverview(
    limit: number | undefined,
    signal?: AbortSignal,
  ): Promise<RemoteResult<StudyWorkbenchOverview>>
  enqueueStudyEscapeHatch?(
    input: StudyEscapeHatchInput,
    signal?: AbortSignal,
  ): Promise<RemoteResult<StudyEscapeHatchResult>>
  recordOwnerStudyReview?(
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal?: AbortSignal,
  ): Promise<RemoteResult<{ readonly promotedToMastered?: boolean }>>
  prepareOwner?(command: MemoryOwnerCommand, signal?: AbortSignal): Promise<RemoteResult<MemoryOwnerPlan>>
  commitOwner?(planId: string, signal?: AbortSignal): Promise<RemoteResult<MemoryOwnerResult>>
  watchChanges?(signal?: AbortSignal): AsyncIterable<number>
}

interface AvailabilityStore {
  readonly getAvailable: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

function isStudyMemoryRemoteClient(value: unknown): value is StudyMemoryRemoteClient {
  if (typeof value !== 'object' || value === null) return false
  return typeof Reflect.get(value, 'getOwnerStudyOverview') === 'function'
}

function optionalStudyMemoryRemote(ctx: Context): StudyMemoryRemoteClient | undefined {
  const raw: unknown = (ctx as { get(key: string): unknown }).get('remote:avenloMemory')
  return isStudyMemoryRemoteClient(raw) ? raw : undefined
}

function createAvailabilityStore(ctx: Context): AvailabilityStore {
  const listeners = new Set<() => void>()
  let available = optionalStudyMemoryRemote(ctx) !== undefined

  const setAvailable = (next: boolean): void => {
    if (next === available) return
    available = next
    for (const listener of listeners) listener()
  }

  const sync = (): void => {
    setAvailable(optionalStudyMemoryRemote(ctx) !== undefined)
  }

  ctx.inject(['remote:avenloMemory'], (scope) => {
    setAvailable(optionalStudyMemoryRemote(scope) !== undefined || optionalStudyMemoryRemote(ctx) !== undefined)
    scope.effect(() => () => {
      setAvailable(false)
    })
  })

  ctx.effect(() => {
    const offReset = ctx.on('connection/reset', sync)
    return () => {
      offReset()
      listeners.clear()
    }
  })

  return {
    getAvailable: () => {
      const current = optionalStudyMemoryRemote(ctx) !== undefined
      if (current !== available) available = current
      return available
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function resolvePreferredSessionId(ctx: Context): string | undefined {
  const sessions = readAvailableRootSessions(ctx)
  return sessions.find(item => item.live)?.id ?? sessions[0]?.id
}

function createStudyInjected(
  ctx: Context,
  availability: AvailabilityStore,
  t: (key: 'promptGraphFollowUp', params?: Record<string, string | number>) => string,
): StudyWorkbenchPageInjected {
  const startStudyPrompt = (detail: StudyPromptEventDetail): Promise<boolean> =>
    deliverStudyPromptInContext(ctx, detail)

  return {
    get available(): boolean {
      return availability.getAvailable()
    },
    getAvailable: availability.getAvailable,
    subscribeAvailable: availability.subscribe,
    loadOverview: async (limit, signal) => {
      const remote = optionalStudyMemoryRemote(ctx)
      if (remote === undefined) {
        throw new RemoteError(
          'avenlo-study/remote-unavailable',
          'avenloMemory.getOwnerStudyOverview remote unavailable',
          { operation: 'getOwnerStudyOverview' },
        )
      }
      return unwrapDynamicReply(await remote.getOwnerStudyOverview(limit, signal))
    },
    recordReview: async (id, rating, signal) => {
      const remote = optionalStudyMemoryRemote(ctx)
      if (remote === undefined) {
        throw new RemoteError(
          'avenlo-study/remote-unavailable',
          'avenloMemory.recordOwnerStudyReview remote unavailable',
          { operation: 'recordOwnerStudyReview' },
        )
      }
      const value = await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(
        remote,
        'recordOwnerStudyReview',
        id,
        rating,
        signal,
      )
      return pickDefined({ promotedToMastered: value?.promotedToMastered })
    },
    enqueueEscapeHatch: async (input, signal) => {
      const remote = optionalStudyMemoryRemote(ctx)
      if (remote === undefined || typeof remote.enqueueStudyEscapeHatch !== 'function') {
        throw new RemoteError(
          'avenlo-study/remote-unavailable',
          'avenloMemory.enqueueStudyEscapeHatch remote unavailable',
          { operation: 'enqueueStudyEscapeHatch' },
        )
      }
      return unwrapDynamicReply(await remote.enqueueStudyEscapeHatch(input, signal))
    },
    forgetCard: async (id, signal) => {
      const remote = optionalStudyMemoryRemote(ctx)
      if (remote === undefined || typeof remote.prepareOwner !== 'function' || typeof remote.commitOwner !== 'function') {
        throw new RemoteError(
          'avenlo-study/remote-unavailable',
          'avenloMemory.prepareOwner remote unavailable',
          { operation: 'forgetCard' },
        )
      }
      const plan = unwrapDynamicReply(await remote.prepareOwner({ kind: 'forget', ids: [id] }, signal))
      unwrapDynamicReply(await remote.commitOwner(plan.id, signal))
    },
    openKnowledgeSource: (sourceRef: StudySourceRef, fallbackQuery?: string): boolean => {
      if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return false
      const clean = sanitizeClientStudySourceRef(sourceRef)
      const query = nonEmptyString(fallbackQuery) ?? clean?.path ?? clean?.title
      if (clean === undefined && query === undefined) return false
      const detail: StudyOpenKnowledgeDetail = pickDefined({
        sessionId: resolvePreferredSessionId(ctx),
        open: true,
        query,
        libraryId: clean?.libraryId,
        workspaceId: clean?.workspaceId,
        path: clean?.path,
        title: clean?.title,
        page: clean?.page,
        startLine: clean?.startLine,
        expectedSha256: clean?.expectedSha256,
      })
      const event = new CustomEvent<StudyOpenKnowledgeDetail>(AVENLO_OPEN_KNOWLEDGE_EVENT, {
        detail,
        cancelable: true,
      })
      window.dispatchEvent(event)
      return event.defaultPrevented
    },
    openMemoryBook: (query?: string): boolean => {
      const layout = optionalService(ctx, 'layout')
      const selectPanel = getOptionalMethod(layout, 'selectPanel')
      let switched = false
      if (layout !== undefined && selectPanel !== undefined) {
        try {
          selectPanel.call(layout, COMPANION_PANEL_ID)
          switched = true
        } catch (error: unknown) {
          logOptionalError(ctx.logger, 'layout.selectPanel', error)
          return false
        }
      }
      if (!switched) return false
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        const detail: StudyOpenMemoryDetail = pickDefined({
          open: true as const,
          domain: 'study' as const,
          query: nonEmptyString(query),
        })
        window.dispatchEvent(new CustomEvent<StudyOpenMemoryDetail>(AVENLO_OPEN_MEMORY_EVENT, { detail }))
      }
      return true
    },
    openGraphFile: async (graphFilePath: string, nodeId?: string): Promise<boolean> => {
      const cleanPath = nonEmptyString(graphFilePath)
      if (cleanPath === undefined) return false
      const cleanNodeId = nonEmptyString(nodeId)
      const cleanRef = sanitizeClientStudySourceRef(pickDefined({ graphFilePath: cleanPath, nodeId: cleanNodeId }))
      if (cleanRef?.graphFilePath === undefined) return false
      const name = extractFileBasename(cleanRef.graphFilePath)
      return startStudyPrompt({
        prompt: t('promptGraphFollowUp', { name }),
        agentPreset: 'study-scaffold',
        sourceRef: cleanRef,
      })
    },
    triggerVoiceTeachBack: async (prompt: string): Promise<boolean> => {
      const voice = optionalService(ctx, 'avenloVoice')
      if (voice === undefined) return false
      const sessionId = resolvePreferredSessionId(ctx)
      if (sessionId === undefined) return false
      const sessionOf = getOptionalMethod(voice, 'sessionOf')
      const setPtt = getOptionalMethod(voice, 'setPushToTalk')
      let started = false
      try {
        if (sessionOf !== undefined) {
          const voiceSession: unknown = sessionOf.call(voice, sessionId)
          if (typeof voiceSession === 'object' && voiceSession !== null) {
            const startFn = getOptionalMethod(voiceSession, 'start')
            const sessionPtt = getOptionalMethod(voiceSession, 'setPushToTalk')
            const readPhase = (): unknown => {
              const snapshot: unknown = Reflect.get(voiceSession, 'snapshot')
              return typeof snapshot === 'object' && snapshot !== null ? Reflect.get(snapshot, 'phase') : undefined
            }
            const phase = readPhase()
            if (startFn !== undefined && (phase === undefined || phase === 'idle' || phase === 'error')) {
              await startFn.call(voiceSession)
              started = readPhase() !== 'error'
            } else if (sessionPtt !== undefined) {
              const res = await sessionPtt.call(voiceSession, true)
              started = res !== false
            }
          }
        }
        if (!started && setPtt !== undefined) {
          const res = await setPtt.call(voice, true, sessionId)
          started = res !== false
        }
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'avenlo-study.triggerVoiceTeachBack', error)
        return false
      }
      if (!started) return false
      await startStudyPrompt({ prompt, sessionId, agentPreset: 'study-socratic' })
      return true
    },
    startStudyPrompt,
    subscribeChanges: (onChanged, signal) => {
      let attempt: AbortController | undefined
      let lastRevision: number | undefined
      const connect = (): void => {
        attempt?.abort()
        if (signal.aborted) return
        const remote = optionalStudyMemoryRemote(ctx)
        if (remote === undefined || typeof remote.watchChanges !== 'function') return
        const watchChanges = remote.watchChanges.bind(remote)
        attempt = new AbortController()
        const combined = AbortSignal.any([signal, attempt.signal])
        void (async () => {
          let firstFrame = true
          try {
            for await (const rev of watchChanges(combined)) {
              if (combined.aborted) return
              const prev = lastRevision
              lastRevision = rev
              if (firstFrame) {
                firstFrame = false
                if (prev === undefined || prev === rev) continue
              }
              onChanged()
            }
          } catch (error: unknown) {
            if (!combined.aborted) {
              logOptionalError(ctx.logger, 'avenlo-study.watchChanges', error, combined)
            }
          }
        })()
      }
      const unsubscribe = ctx.on('connection/reset', connect)
      if (signal.aborted) {
        unsubscribe()
        return
      }
      signal.addEventListener('abort', () => {
        unsubscribe()
        attempt?.abort()
      }, { once: true })
      connect()
    },
  }
}

/**
 * Register the Study Workbench locale, sidebar icon (`order: 22`), and full-screen main workspace.
 * @param ctx - Mounted client plugin context.
 */
export function registerStudyWorkbenchUi(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(STUDY_WORKBENCH_NS, { zh, en }))
  const t = ctx.locale.bind(STUDY_WORKBENCH_NS)
  const availability = createAvailabilityStore(ctx)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: STUDY_PANEL_ID,
    locale: STUDY_WORKBENCH_NS,
    inject: (): StudyWorkbenchPageInjected => createStudyInjected(ctx, availability, t),
  }, LazyStudyWorkbenchPage))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: STUDY_PANEL_ID,
    order: 22,
    locale: STUDY_WORKBENCH_NS,
    label: () => t('navigationLabel'),
  }, StudyWorkbenchIcon))
}

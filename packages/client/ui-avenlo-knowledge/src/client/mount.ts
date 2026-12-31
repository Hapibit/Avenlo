/** Mount the workspace knowledge controls in the Session header and system settings. */
import { createElement, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { getOptionalMethod, isPlainRecord, pickDefined, registerAvenloToolViews } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { KnowledgeCitationOverlay } from './KnowledgeCitationOverlay.tsx'
import { KnowledgeEntry } from './KnowledgeEntry.tsx'
import { KnowledgeSettings } from './KnowledgeSettingsLazy.tsx'
import { en, NS, zh } from './locales.ts'
import type { KnowledgeUiKey } from './locales.ts'
import { unwrapKnowledgeRemote } from './remote.ts'
import type { KnowledgeEntryInjected, KnowledgeLibraryActions, KnowledgeSettingsInjected } from './remote.ts'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from './embedding-settings.ts'
import { createOcrSettings } from './ocr-settings.ts'
import { createRerankSettings } from './rerank-settings.ts'
import { createWorkspaceUpload } from './workspace-upload.ts'
import { KnowledgeTurnCitations, type PrefillKnowledgeDraft, type RenderKnowledgeOriginal } from './KnowledgeCitations.tsx'
import { fetchVerifyAnswerCitations } from './knowledge-citation.ts'
import {
  KNOWLEDGE_TOOLVIEW_NS,
  knowledgeToolviewEn,
  knowledgeToolviewZh,
  type KnowledgeToolviewKey,
} from './knowledge-toolview-locales.ts'
import { KNOWLEDGE_TOOLVIEW_ENTRIES } from './knowledge-toolviews.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Workspace knowledge base interface copy. */
    avenloKnowledge: KnowledgeUiKey
    /** Chat tool-call card copy for `avenlo_kb_*` tools. */
    avenloKnowledgeToolviews: KnowledgeToolviewKey
  }
}

/** Required client services injected before mounting `remote.avenloKnowledge`. */
export const inject = ['remote', 'fileUpload', 'slots', 'locale', 'uiSession', 'configForms']

/**
 * Mount the `avenloKnowledge` Remote descriptor and register both workspace knowledge entries.
 * @param ctx - Client plugin context.
 * @param contribution - Generated `avenloKnowledge` Remote descriptor.
 * @returns Reverse-order async teardown function.
 */
export async function mountKnowledgeUi(
  ctx: Context,
  contribution: TypertRemoteContribution,
): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(contribution)
  try {
    const ui = ctx.inject(['remote:avenloKnowledge'], registerKnowledgeUi)
    try {
      await ui
    } catch (error) {
      await ui.dispose()
      throw error
    }
    return async () => {
      await ui.dispose()
      await disposeRemote()
    }
  } catch (error) {
    await disposeRemote()
    throw error
  }
}

function registerKnowledgeUi(innerCtx: Context): void {
  innerCtx.effect(() => innerCtx.locale.register(NS, { zh, en }), 'avenlo-knowledge: dictionaries')
  innerCtx.effect(
    () => innerCtx.locale.register(KNOWLEDGE_TOOLVIEW_NS, { zh: knowledgeToolviewZh, en: knowledgeToolviewEn }),
    'avenlo-knowledge: toolview dictionaries',
  )
  const t = innerCtx.locale.bind(NS)
  const workspaceStatus: KnowledgeSettingsInjected['workspaceStatus'] = (workspaceId, signal) =>
    unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.workspaceStatus(workspaceId, signal))
  const watchWorkspaceStatus: NonNullable<KnowledgeSettingsInjected['watchWorkspaceStatus']> = (workspaceId, signal) =>
    innerCtx.remote.avenloKnowledge.watchWorkspaceStatus(workspaceId, signal)
  const syncWorkspace: KnowledgeSettingsInjected['syncWorkspace'] = (workspaceId, paths, signal) =>
    unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.syncWorkspace(workspaceId, paths, signal))
  const searchWorkspaceIndex: KnowledgeSettingsInjected['searchWorkspaceIndex'] = (workspaceId, query, signal, filter) =>
    unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.searchWorkspaceIndex(workspaceId, query, filter, signal))
  const uploadWorkspaceFile = createWorkspaceUpload(innerCtx.fileUpload)
  const renderOriginal: RenderKnowledgeOriginal = async (data, page, canvas, signal) => {
    const previews = innerCtx.get('documentPreviews')
    const render = getOptionalMethod(previews, 'renderPdfOriginalPage')
    if (render === undefined) throw new Error('PDF renderer unavailable')
    const rendered: unknown = await render.call(previews, data, page, canvas, signal)
    if (isPlainRecord(rendered) && typeof rendered.width === 'number') {
      const height = typeof rendered.height === 'number' ? rendered.height : undefined
      const numPages = typeof rendered.numPages === 'number' ? rendered.numPages : undefined
      return {
        width: rendered.width,
        ...(height === undefined ? {} : { height }),
        ...(numPages === undefined ? {} : { numPages }),
      }
    }
    throw new Error('PDF renderer returned invalid dimensions')
  }
  const prefillDraft: PrefillKnowledgeDraft = async (sessionId, prompt) => {
    const trimmed = prompt.trim()
    if (trimmed.length === 0) return
    try {
      const readService = (name: string): unknown => getOptionalMethod(innerCtx, 'get')?.call(innerCtx, name)
      const sessions = readService('sessions') as {
        using?: <T>(
          id: string,
          options: { readonly source: string },
          fn: (ref: { readonly binding: { readonly ctx: unknown } }) => Promise<T>,
        ) => Promise<T>
        scope?: (id: string) => { get(name: string): unknown } | undefined
      } | undefined
      const conversation = readService('conversation') as {
        input?: {
          requestDraftInitialization?: (
            binding: unknown,
            options: { readonly prompt: string; readonly whenDraftExists: 'append' | 'replace' },
          ) => string
          for?: (scope: unknown) => {
            setDraft?: (text: string) => void
            focus?: () => void
            state?: { getSnapshot?: () => { readonly draft?: string; readonly phase?: string } }
          } | undefined
        }
      } | undefined
      if (typeof sessions?.using === 'function' && typeof conversation?.input?.requestDraftInitialization === 'function') {
        const initDraft = conversation.input.requestDraftInitialization.bind(conversation.input)
        const inputFor = conversation.input.for?.bind(conversation.input)
        await sessions.using(sessionId, { source: 'avenloKnowledge' }, (reference) => {
          initDraft(reference.binding, { prompt: trimmed, whenDraftExists: 'append' })
          try {
            inputFor?.(reference.binding.ctx)?.focus?.()
          } catch (error) {
            innerCtx.logger.debug('knowledge citation composer focus failed: %s', error)
          }
          return Promise.resolve()
        })
        return
      }
      const scope = typeof sessions?.scope === 'function' ? sessions.scope(sessionId) : undefined
      const scopedConversation = scope?.get('conversation') as typeof conversation
      const sessionInput = scopedConversation?.input?.for?.(scope)
      if (typeof sessionInput?.setDraft === 'function') {
        const snap = sessionInput.state?.getSnapshot?.()
        if (snap?.phase !== undefined && snap.phase !== 'plain') return
        const existing = snap?.draft ?? ''
        const nextDraft = existing.trim().length === 0
          ? trimmed
          : `${existing.replace(/\s+$/u, '')}\n\n${trimmed}`
        sessionInput.setDraft(nextDraft)
        sessionInput.focus?.()
      }
    } catch (error) {
      innerCtx.logger.debug('knowledge citation composer prefill degraded: %s', error)
    }
  }
  const remoteApi: Partial<typeof innerCtx.remote.avenloKnowledge> = innerCtx.remote.avenloKnowledge
  const wrapRemote = <Args extends unknown[], R>(
    fn: ((...args: Args) => Promise<RemoteResult<R>>) | undefined,
  ): ((...args: Args) => Promise<R>) | undefined =>
    typeof fn === 'function' ? (...args) => unwrapKnowledgeRemote(fn(...args)) : undefined

  const libraries = buildLibrariesActions(remoteApi, wrapRemote)
  const profile = innerCtx.configForms.get<KnowledgeProfileConfig>('avenlo-knowledge')
  const embedding = createEmbeddingSettings(profile)
  const rerank = createRerankSettings(profile)
  const ocr = createOcrSettings(profile)
  const localPdfOcrStatus: NonNullable<KnowledgeSettingsInjected['localPdfOcrStatus']> = (signal) => {
    const readStatus = wrapRemote(remoteApi.localPdfOcrStatus)
    return readStatus === undefined
      ? Promise.resolve({ source: 'none', bundledAvailable: false })
      : readStatus(signal)
  }
  const readCitationPreview = wrapRemote(remoteApi.readCitationPreview)
  const syncSession = wrapRemote(remoteApi.sync)
  const syncWorkspaceRemote = wrapRemote(remoteApi.syncWorkspace)
  const resyncControllers = new Set<AbortController>()
  innerCtx.effect(() => () => {
    for (const controller of resyncControllers) controller.abort()
    resyncControllers.clear()
  }, 'avenlo-knowledge: abort active citation resyncs')
  const hasResyncTarget = libraries !== undefined || syncWorkspaceRemote !== undefined || syncSession !== undefined
  const resyncByTarget = async (
    target: { readonly libraryId?: string; readonly workspaceId?: string },
    citationSessionId?: string,
  ): Promise<void> => {
    const controller = new AbortController()
    resyncControllers.add(controller)
    try {
      if (target.libraryId !== undefined && libraries !== undefined) {
        await libraries.syncLibrary(
          target.libraryId,
          target.workspaceId !== undefined && target.workspaceId !== '' ? target.workspaceId : undefined,
          controller.signal,
        )
        return
      }
      if (target.workspaceId !== undefined && target.workspaceId !== '' && syncWorkspaceRemote !== undefined) {
        await syncWorkspaceRemote(target.workspaceId, undefined, controller.signal)
        return
      }
      if (citationSessionId !== undefined && syncSession !== undefined) {
        await syncSession(citationSessionId, controller.signal)
      }
    } finally {
      resyncControllers.delete(controller)
    }
  }
  const resyncTurnCitation: ComponentProps<typeof KnowledgeTurnCitations>['onResync'] =
    hasResyncTarget
      ? (citation, citationSessionId) => resyncByTarget(citation, citationSessionId)
      : undefined
  const openSettings = (): void => {
    try {
      const entries = getOptionalMethod(innerCtx.slots, 'entries')?.call(innerCtx.slots, 'sidebar.settings')
      if (!Array.isArray(entries) || entries.length === 0) return
      const first: unknown = entries[0]
      const store: unknown = typeof first === 'object' && first !== null ? Reflect.get(first, 'store') : undefined
      const instance = getOptionalMethod(store, 'create')?.call(store)
      const actions: unknown = typeof instance === 'object' && instance !== null ? Reflect.get(instance, 'actions') : undefined
      const openSection = getOptionalMethod(actions, 'openSection')
      if (openSection !== undefined) {
        openSection.call(actions, 'avenlo-knowledge')
        return
      }
      getOptionalMethod(actions, 'open')?.call(actions)
    } catch (error) {
      innerCtx.logger.debug('knowledge settings shell open skipped: %s', error)
    }
  }
  const provideActions = (): KnowledgeEntryInjected => ({
    status: (sessionId, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.status(sessionId, signal)),
    watchStatus: (sessionId, signal) => innerCtx.remote.avenloKnowledge.watchStatus(sessionId, signal),
    subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
    searchIndex: (sessionId, query, signal, filter) =>
      unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.searchIndex(sessionId, query, filter, signal)),
    sync: (sessionId, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.sync(sessionId, signal)),
    renderOriginal,
    prefillDraft,
    uploadWorkspaceFile,
    openSettings,
    embeddingSettings: embedding.store,
    ocrSettings: ocr.store,
    localPdfOcrStatus,
    ...pickDefined({
      readCitationPreview,
      libraries: libraries === undefined
        ? undefined
        : {
          workspaceLibraries: libraries.workspaceLibraries,
          setWorkspaceLibraries: libraries.setWorkspaceLibraries,
          listLibraries: libraries.listLibraries,
          createLibrary: libraries.createLibrary,
        },
    }),
    workspaceActions: {
      status: workspaceStatus,
      watchStatus: watchWorkspaceStatus,
      searchIndex: searchWorkspaceIndex,
      sync: (workspaceId, signal) => syncWorkspace(workspaceId, undefined, signal),
    },
  })
  innerCtx.slots.inject('conversation.session.header.utilities', () =>
    innerCtx.slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: 'avenlo-knowledge-entry',
        order: -4,
        locale: NS,
        inject: provideActions,
      },
      KnowledgeEntry,
    ),
  )
  const current = innerCtx.uiSession.adapter.current
  const settingsSession = {
    getSnapshot: () => current.getSnapshot().key,
    subscribe: (listener: () => void) => current.subscribe(listener),
  }
  const getActiveWorkspaceId = (): string | undefined => {
    const activeSid = current.getSnapshot().key
    if (activeSid === undefined) return undefined
    const sessions = innerCtx.get('sessions')
    const getSnapshot = getOptionalMethod(sessions, 'getSnapshot')
    if (getSnapshot === undefined) return undefined
    try {
      const snap: unknown = getSnapshot.call(sessions)
      if (!isPlainRecord(snap) || !isPlainRecord(snap.byId)) return undefined
      const row: unknown = snap.byId[activeSid]
      if (!isPlainRecord(row)) return undefined
      const ws = row.workspaceId
      return typeof ws === 'string' && ws.trim() !== '' ? ws.trim() : undefined
    } catch {
      return undefined
    }
  }
  if (typeof document !== 'undefined') {
    innerCtx.effect(() => {
      const host = document.createElement('div')
      host.dataset.avenloKnowledgeOverlay = 'true'
      document.body.appendChild(host)
      const root = createRoot(host)
      const renderOverlay = () => {
        root.render(createElement(KnowledgeCitationOverlay, {
          prefillDraft,
          getActiveSessionId: () => current.getSnapshot().key,
          getActiveWorkspaceId,
          t: innerCtx.locale.bind(NS),
          ...pickDefined({
            readCitationPreview,
            onResync: hasResyncTarget ? resyncByTarget : undefined,
          }),
        }))
      }
      renderOverlay()
      const unsubLocale = typeof innerCtx.locale.subscribe === 'function'
        ? innerCtx.locale.subscribe(renderOverlay)
        : undefined
      return () => {
        unsubLocale?.()
        root.unmount()
        host.remove()
      }
    }, 'avenlo-knowledge: global citation preview overlay')
  }
  innerCtx.slots.inject('conversation.chat.turnTail', () => innerCtx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'avenlo-knowledge-citations',
    locale: NS,
    inject: () => ({
      renderOriginal,
      prefillDraft,
      verifyAnswerCitations: fetchVerifyAnswerCitations,
      ...pickDefined({ readCitationPreview, onResync: resyncTurnCitation }),
      hooks: { activeSession: settingsSession },
    }),
  }, KnowledgeTurnCitations))
  registerAvenloToolViews(
    innerCtx.slots,
    KNOWLEDGE_TOOLVIEW_NS,
    KNOWLEDGE_TOOLVIEW_ENTRIES.map(([key, component]) => ({ key, component })),
  )
  const ragflow: NonNullable<KnowledgeSettingsInjected['ragflow']> = {
    profile,
    connection: signal => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.ragflowConnection(signal)),
    setKey: (endpoint, key, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.setRagflowCredential(endpoint, key, signal)),
    create: (workspaceId, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.createPrivateDataset(workspaceId, signal)),
  }
  innerCtx.effect(() => embedding.dispose, 'avenlo-knowledge: embedding settings subscription')
  innerCtx.effect(() => rerank.dispose, 'avenlo-knowledge: rerank settings subscription')
  innerCtx.effect(() => ocr.dispose, 'avenlo-knowledge: ocr settings subscription')
  innerCtx.slots.inject('settings.section.icon', () => innerCtx.slots.register({
    name: 'settings.section.icon',
    id: 'avenlo-knowledge',
  }, KnowledgeSectionIcon))
  innerCtx.slots.inject('settings.section', () => innerCtx.slots.register({
    name: 'settings.section',
    id: 'avenlo-knowledge',
    order: 50,
    locale: NS,
    label: () => t('settingsTitle'),
    inject: () => ({
      ragflow,
      ...pickDefined({ libraries }),
      workspaceStatus,
      watchWorkspaceStatus,
      syncWorkspace,
      searchWorkspaceIndex,
      uploadWorkspaceFile,
      renderOriginal,
      ...pickDefined({ readCitationPreview }),
      discoverLocalEmbeddings: signal => wrapRemote(remoteApi.discoverLocalEmbeddings)?.(signal) ?? Promise.resolve([]),
      testEmbeddingConnection: (request, signal) =>
        wrapRemote(remoteApi.testEmbeddingConnection)?.(request, signal)
          ?? Promise.resolve({ ok: false, latencyMs: 0, error: t('embeddingProbeUnsupported') }),
      localPdfOcrStatus,
      inspectLocalPdfOcr: (runtimeDirectory, modelDirectory, signal) =>
        unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.inspectLocalPdfOcr(runtimeDirectory, modelDirectory, signal)),
      removeWorkspaceOriginal: (workspaceId, path, expectedSha256, expectedRevisionId, signal) =>
        unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.removeWorkspaceOriginal(
          workspaceId, path, expectedSha256, expectedRevisionId, signal,
        )),
      workspaceFiles: (workspaceId, offset, limit, signal) =>
        unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.workspaceFiles(workspaceId, offset, limit, signal)),
      subscribeReset: refresh => innerCtx.on('connection/reset', refresh),
      embedding: embedding.actions,
      rerank: rerank.actions,
      ocr: ocr.actions,
      hooks: {
        settingsSession,
        embeddingSettings: embedding.store,
        rerankSettings: rerank.store,
        ocrSettings: ocr.store,
      },
    }) satisfies KnowledgeSettingsInjected,
  }, KnowledgeSettings))
}

function KnowledgeSectionIcon({ size }: { size: number }) {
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
    createElement('path', { d: 'M12 6.5c-1.8-1.4-4.5-2-7.5-2-.8 0-1.5.7-1.5 1.5v11.5c0 .8.7 1.5 1.5 1.5 3 0 5.7.6 7.5 2' }),
    createElement('path', { d: 'M12 6.5c1.8-1.4 4.5-2 7.5-2 .8 0 1.5.7 1.5 1.5v11.5c0 .8-.7 1.5-1.5 1.5-3 0-5.7.6-7.5 2' }),
    createElement('path', { d: 'M12 6.5V21' }),
  )
}

function buildLibrariesActions(
  remoteApi: Partial<Context['remote']['avenloKnowledge']>,
  wrapRemote: <Args extends unknown[], R>(
    fn: ((...args: Args) => Promise<RemoteResult<R>>) | undefined,
  ) => ((...args: Args) => Promise<R>) | undefined,
): KnowledgeLibraryActions | undefined {
  const listLibraries = wrapRemote(remoteApi.listLibraries)
  const createLibrary = wrapRemote(remoteApi.createLibrary)
  const renameLibrary = wrapRemote(remoteApi.renameLibrary)
  const deleteLibrary = wrapRemote(remoteApi.deleteLibrary)
  const workspaceLibraries = wrapRemote(remoteApi.workspaceLibraries)
  const setWorkspaceLibraries = wrapRemote(remoteApi.setWorkspaceLibraries)
  const libraryStatus = wrapRemote(remoteApi.libraryStatus)
  const libraryFiles = wrapRemote(remoteApi.libraryFiles)
  const syncLibrary = wrapRemote(remoteApi.syncLibrary)
  const removeLibraryOriginal = wrapRemote(remoteApi.removeLibraryOriginal)
  const searchLibraryFn = remoteApi.searchLibrary
  const listLinkedFolders = wrapRemote(remoteApi.listLinkedFolders)
  const linkLibraryFolder = wrapRemote(remoteApi.linkLibraryFolder)
  const unlinkLibraryFolder = wrapRemote(remoteApi.unlinkLibraryFolder)
  if (
    listLibraries === undefined
    || createLibrary === undefined
    || renameLibrary === undefined
    || deleteLibrary === undefined
    || workspaceLibraries === undefined
    || setWorkspaceLibraries === undefined
    || libraryStatus === undefined
    || libraryFiles === undefined
    || syncLibrary === undefined
    || removeLibraryOriginal === undefined
    || typeof searchLibraryFn !== 'function'
  ) {
    return undefined
  }
  return {
    listLibraries,
    createLibrary,
    renameLibrary,
    deleteLibrary,
    workspaceLibraries,
    setWorkspaceLibraries,
    libraryStatus,
    libraryFiles,
    syncLibrary,
    removeLibraryOriginal,
    ...pickDefined({ listLinkedFolders, linkLibraryFolder, unlinkLibraryFolder }),
    searchLibrary: (libraryId, query, signal, filter, workspaceId) =>
      unwrapKnowledgeRemote(searchLibraryFn(libraryId, query, filter, workspaceId, signal)),
  }
}

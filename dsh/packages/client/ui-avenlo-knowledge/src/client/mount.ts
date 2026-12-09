/** Mount the workspace knowledge controls in the Session header and system settings. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-knowledge/remote'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { KnowledgeEntry } from './KnowledgeEntry.tsx'
import { KnowledgeSettings } from './KnowledgeSettingsPage.tsx'
import { en, NS, zh } from './locales.ts'
import type { KnowledgeUiKey } from './locales.ts'
import { unwrapKnowledgeRemote } from './remote.ts'
import type { KnowledgeEntryInjected, KnowledgeLibraryActions, KnowledgeSettingsInjected } from './remote.ts'
import { createEmbeddingSettings, type KnowledgeProfileConfig } from './embedding-settings.ts'
import { createOcrSettings } from './ocr-settings.ts'
import { createRerankSettings } from './rerank-settings.ts'
import { createWorkspaceUpload } from './workspace-upload.ts'
import { KnowledgeTurnCitations, type PrefillKnowledgeDraft, type RenderKnowledgeOriginal } from './KnowledgeCitations.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Workspace knowledge base interface copy. */
    avenloKnowledge: KnowledgeUiKey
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
    const ui = ctx.inject(['remote.avenloKnowledge'], registerKnowledgeUi)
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
    const render = innerCtx.get('documentPreviews')?.renderPdfOriginalPage
    if (render === undefined) throw new Error('PDF renderer unavailable')
    return render(data, page, canvas, signal)
  }
  const prefillDraft: PrefillKnowledgeDraft = async (sessionId, prompt) => {
    const trimmed = prompt.trim()
    if (trimmed.length === 0) return
    try {
      const readService = (name: string): unknown => {
        const getter: unknown = Reflect.get(innerCtx, 'get')
        return typeof getter === 'function' ? Reflect.apply(getter, innerCtx, [name]) : undefined
      }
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
          try { inputFor?.(reference.binding.ctx)?.focus?.() } catch { /* Composer may not be mounted yet. */ }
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
    } catch {
      // Composer prefill degrades silently when the session or conversation service is unavailable.
    }
  }
  const remoteApi: Partial<typeof innerCtx.remote.avenloKnowledge> = innerCtx.remote.avenloKnowledge
  const {
    listLibraries,
    createLibrary,
    renameLibrary,
    deleteLibrary,
    workspaceLibraries,
    setWorkspaceLibraries,
    libraryStatus,
    libraryFiles,
    syncLibrary,
    searchLibrary,
    removeLibraryOriginal,
  } = remoteApi
  const libraries: KnowledgeLibraryActions | undefined = typeof listLibraries === 'function'
    && typeof createLibrary === 'function'
    && typeof renameLibrary === 'function'
    && typeof deleteLibrary === 'function'
    && typeof workspaceLibraries === 'function'
    && typeof setWorkspaceLibraries === 'function'
    && typeof libraryStatus === 'function'
    && typeof libraryFiles === 'function'
    && typeof syncLibrary === 'function'
    && typeof searchLibrary === 'function'
    && typeof removeLibraryOriginal === 'function'
    ? {
      listLibraries: signal => unwrapKnowledgeRemote(listLibraries(signal)),
      createLibrary: (name, signal) => unwrapKnowledgeRemote(createLibrary(name, signal)),
      renameLibrary: (libraryId, name, signal) => unwrapKnowledgeRemote(renameLibrary(libraryId, name, signal)),
      deleteLibrary: (libraryId, signal) => unwrapKnowledgeRemote(deleteLibrary(libraryId, signal)),
      workspaceLibraries: (workspaceId, signal) => unwrapKnowledgeRemote(workspaceLibraries(workspaceId, signal)),
      setWorkspaceLibraries: (workspaceId, attachedLibraryIds, defaultLibraryId, signal) =>
        unwrapKnowledgeRemote(setWorkspaceLibraries(workspaceId, attachedLibraryIds, defaultLibraryId, signal)),
      libraryStatus: (libraryId, signal) => unwrapKnowledgeRemote(libraryStatus(libraryId, signal)),
      libraryFiles: (libraryId, offset, limit, signal) => unwrapKnowledgeRemote(libraryFiles(libraryId, offset, limit, signal)),
      syncLibrary: (libraryId, workspaceId, signal) => unwrapKnowledgeRemote(syncLibrary(libraryId, workspaceId, signal)),
      searchLibrary: (libraryId, query, signal, filter, workspaceId) =>
        unwrapKnowledgeRemote(searchLibrary(libraryId, query, filter, workspaceId, signal)),
      removeLibraryOriginal: (libraryId, path, expectedSha256, expectedRevisionId, signal) =>
        unwrapKnowledgeRemote(removeLibraryOriginal(libraryId, path, expectedSha256, expectedRevisionId, signal)),
    }
    : undefined
  const profile = innerCtx.configForms.get<KnowledgeProfileConfig>('avenlo-knowledge')
  const embedding = createEmbeddingSettings(profile)
  const rerank = createRerankSettings(profile)
  const ocr = createOcrSettings(profile)
  const localPdfOcrStatus: NonNullable<KnowledgeSettingsInjected['localPdfOcrStatus']> = (signal) => {
    const readStatus = remoteApi.localPdfOcrStatus
    if (typeof readStatus !== 'function') {
      return Promise.resolve({ source: 'none', bundledAvailable: false })
    }
    return unwrapKnowledgeRemote(readStatus(signal))
  }
  const openSettings = (): void => {
    try {
      const readEntries: unknown = Reflect.get(innerCtx.slots, 'entries')
      if (typeof readEntries !== 'function') return
      const entries: unknown = Reflect.apply(readEntries, innerCtx.slots, ['sidebar.settings'])
      if (!Array.isArray(entries) || entries.length === 0) return
      const first: unknown = entries[0]
      if (first === null || typeof first !== 'object') return
      const store: unknown = Reflect.get(first, 'store')
      if (store === null || typeof store !== 'object') return
      const createStore: unknown = Reflect.get(store, 'create')
      if (typeof createStore !== 'function') return
      const instance: unknown = Reflect.apply(createStore, store, [])
      if (instance === null || typeof instance !== 'object') return
      const actions: unknown = Reflect.get(instance, 'actions')
      if (actions === null || typeof actions !== 'object') return
      const openSection: unknown = Reflect.get(actions, 'openSection')
      if (typeof openSection === 'function') {
        Reflect.apply(openSection, actions, ['avenlo-knowledge'])
        return
      }
      const openModal: unknown = Reflect.get(actions, 'open')
      if (typeof openModal === 'function') {
        Reflect.apply(openModal, actions, [])
      }
    } catch {
      // Settings shell may be absent in isolated test harnesses.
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
    ...(libraries === undefined ? {} : {
      libraries: {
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
  innerCtx.slots.inject('conversation.chat.turnTail', () => innerCtx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'avenlo-knowledge-citations',
    locale: NS,
    inject: () => ({ renderOriginal, prefillDraft, hooks: { activeSession: settingsSession } }),
  }, KnowledgeTurnCitations))
  const ragflow: NonNullable<KnowledgeSettingsInjected['ragflow']> = {
    profile,
    connection: signal => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.ragflowConnection(signal)),
    setKey: (endpoint, key, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.setRagflowCredential(endpoint, key, signal)),
    create: (workspaceId, signal) => unwrapKnowledgeRemote(innerCtx.remote.avenloKnowledge.createPrivateDataset(workspaceId, signal)),
  }
  innerCtx.effect(() => embedding.dispose, 'avenlo-knowledge: embedding settings subscription')
  innerCtx.effect(() => rerank.dispose, 'avenlo-knowledge: rerank settings subscription')
  innerCtx.effect(() => ocr.dispose, 'avenlo-knowledge: ocr settings subscription')
  innerCtx.slots.inject('settings.section', () => innerCtx.slots.register({
    name: 'settings.section',
    id: 'avenlo-knowledge',
    order: 50,
    locale: NS,
    label: () => t('settingsTitle'),
    inject: () => ({
      ragflow,
      ...(libraries === undefined ? {} : { libraries }),
      workspaceStatus,
      watchWorkspaceStatus,
      syncWorkspace,
      searchWorkspaceIndex,
      uploadWorkspaceFile,
      renderOriginal,
      discoverLocalEmbeddings: (signal) => {
        const discover = remoteApi.discoverLocalEmbeddings
        if (typeof discover !== 'function') {
          return Promise.resolve([])
        }
        return unwrapKnowledgeRemote(discover(signal))
      },
      testEmbeddingConnection: (request, signal) => {
        const probe = remoteApi.testEmbeddingConnection
        if (typeof probe !== 'function') {
          return Promise.resolve({
            ok: false,
            latencyMs: 0,
            error: t('embeddingProbeUnsupported'),
          })
        }
        return unwrapKnowledgeRemote(probe(request, signal))
      },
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

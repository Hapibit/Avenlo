import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceKnowledgeAccessManager } from './access.ts'
import { disposeAllKnowledgeWorkers } from './codfish/index.ts'
import { configuredKnowledgeServices, knowledgeConfig } from './host.ts'
import type { Config as KnowledgeConfig } from './host.ts'
import { createLocalPdfOcr, disposeLocalPdfOcrHost } from './local-pdf-ocr.ts'
import { registerWorkspaceKnowledge } from './mount.ts'
import { createRagliteLibraryManager, ragliteConsentScope } from './raglite/multi-access.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from './raglite/store.ts'
import { BoundedWorkspaceStores, MAX_WORKSPACE_STORES } from './store-lru.ts'

/** Options for the revision-aware embedded knowledge plugin. */
export type Config = KnowledgeConfig
export const Config = knowledgeConfig(10_000)
export const name = 'avenlo-raglite-knowledge'
export { MAX_WORKSPACE_STORES }

/** Register standalone named RAGLite libraries with multi-library workspace mounting. */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const lifetime = new AbortController()
  const services = configuredKnowledgeServices(ctx, config, createLocalPdfOcr)
  const stores = new BoundedWorkspaceStores<RagliteWorkspaceStore>(MAX_WORKSPACE_STORES)
  const libraryBackend = createRagliteLibraryManager(
    ctx,
    stores,
    (record, directory) => {
      const embedding = () => {
        const scope = ragliteConsentScope.getStore()
        return scope !== undefined && scope.workspaceId !== '' && scope.root !== ''
          ? services.embedding(scope.root, scope.workspaceId)
          : services.embedding('', '__no_workspace__')
      }
      const rerank = () => {
        const scope = ragliteConsentScope.getStore()
        return scope !== undefined && scope.workspaceId !== '' && scope.root !== ''
          ? services.rerank(scope.root, scope.workspaceId)
          : services.rerank('', '__no_workspace__')
      }
      return new RagliteWorkspaceStore(
        '',
        record.id,
        directory,
        createNodeRagliteEngine(directory, embedding, rerank),
        {
          workspaceId: record.legacyWorkspaceId ?? record.id,
          libraryId: record.id,
          libraryName: record.name,
          allowCrossWorkspace: true,
          maxIndexedFiles: config.maxIndexedFiles ?? 10_000,
          bailianEmbedding: () => embedding()?.documentScope === 'knowledge-directory',
          pdfOcr: services.pdfOcr,
          ...(config.maxFileBytes === undefined ? {} : { maxFileBytes: config.maxFileBytes }),
          ...(config.chunkTargetChars === undefined ? {} : { chunkTargetChars: config.chunkTargetChars }),
        },
      )
    },
  )

  const manager: WorkspaceKnowledgeAccessManager = {
    forCanonicalWorkspace(root, hash, workspaceId, workspaceTitle) {
      return libraryBackend.forWorkspace(root, hash, workspaceId, workspaceTitle)
    },
    forGlobal() {
      return libraryBackend.forGlobal()
    },
    libraries: libraryBackend.libraries,
    evictWorkspace(workspaceId) {
      libraryBackend.evictWorkspaceView(workspaceId)
    },
    pruneUnregistered() {},
    async close() {
      libraryBackend.clearWorkspaceViews()
      await stores.closeAll()
    },
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    libraryBackend.clearWorkspaceViews()
    await stores.closeAll()
    await disposeAllKnowledgeWorkers()
    await disposeLocalPdfOcrHost()
  })
  await registerWorkspaceKnowledge(ctx, manager, lifetime.signal, 'raglite', services.localPdfOcrStatus)
}

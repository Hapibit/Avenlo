import type { KnowledgeEmbeddingProvider } from '../local-embedding.ts'
import { WorkspaceKnowledgeManager as Manager, WorkspaceKnowledgeStore as Store } from '../store.ts'
import type { WorkspaceKnowledgeBackend, WorkspacePdfOcrSource } from '../store.ts'
import { MAX_WORKSPACE_STORES } from '../store-lru.ts'
import type { KnowledgeStoreLimits } from '../types.ts'
import { detectKnowledgeFormat, parseDocumentBytes, readDocumentSlice } from './import.ts'
import {
  disposeKnowledgeWorker,
  pathsMissingEmbeddings,
  pathsMissingEmbeddingsAsync,
  publishKnowledgeSnapshot,
  readCommittedSnapshot,
  readCommittedSnapshotAsync,
  searchCodfishIndexAsync,
} from './index.ts'

/** The parser, durable index, resident worker disposal, and ranking used by the workspace knowledge plugin. */
export const codfishBackend: WorkspaceKnowledgeBackend = {
  indexFilename: 'codfish-v1.2.6.sqlite',
  detectKnowledgeFormat,
  parseDocumentBytes,
  readDocumentSlice,
  readCommittedSnapshot,
  readCommittedSnapshotAsync,
  publishKnowledgeSnapshot,
  pathsMissingEmbeddings,
  pathsMissingEmbeddingsAsync,
  searchIndex: searchCodfishIndexAsync,
  closeIndex: disposeKnowledgeWorker,
}

/** Workspace store using the default CodfishYao backend. */
export class WorkspaceKnowledgeStore extends Store {
  constructor(
    workspaceRoot: string,
    workspaceHash: string,
    limits: KnowledgeStoreLimits = {},
    embedding?: KnowledgeEmbeddingProvider,
    pdfOcr?: WorkspacePdfOcrSource,
  ) {
    super(workspaceRoot, workspaceHash, codfishBackend, limits, embedding, pdfOcr)
  }
}

/** Workspace manager using the default CodfishYao backend with bounded 16-entry LRU eviction. */
export class WorkspaceKnowledgeManager extends Manager {
  constructor(
    limits: KnowledgeStoreLimits = {},
    embedding?: KnowledgeEmbeddingProvider,
    pdfOcr?: WorkspacePdfOcrSource,
    isRegistered?: (workspaceId: string | undefined, workspaceRoot: string) => boolean,
    maxStores = MAX_WORKSPACE_STORES,
  ) {
    super(codfishBackend, limits, embedding, pdfOcr, isRegistered, maxStores)
  }
}

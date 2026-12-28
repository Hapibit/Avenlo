import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import { pickDefined } from '../shared/utils.ts'
import type { KnowledgeFileDetail } from '../types.ts'
import { KnowledgeUploadError } from '../upload.ts'
import { discardOriginal, ORIGINAL_SLOT_PATTERN, originalRevisionId } from './originals.ts'

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u)
export const formatSchema = z.enum(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'tsv', 'text'])
export const topKSchema = z.int().min(1).max(20)
export const formatListSchema = z.array(formatSchema)
export const filePageRangeSchema = z.object({ offset: z.int().nonnegative(), limit: z.int().min(1).max(100) })

const originalSchema = z.object({
  slot: z.string().regex(ORIGINAL_SLOT_PATTERN),
  sha256: sha256Schema,
  size: z.int().positive(),
  fileIdentity: z.string(),
})

const sourceSchema = z.object({
  path: z.string(),
  current: originalSchema,
  history: z.array(originalSchema),
  previousSha256: sha256Schema.optional(),
  previousRevisionId: z.uuidv4().optional(),
  format: formatSchema,
  status: z.enum(['indexed', 'ocr_required', 'unsupported', 'error', 'processing']),
  pendingIndex: z.boolean(),
  embeddingModelKey: z.string().optional(),
  chunkCount: z.int().nonnegative(),
  diagnostic: z.string().optional(),
  blankPages: z.array(z.int().positive()).optional(),
  ocrKey: z.string().optional(),
  ocrPages: z.array(z.object({ page: z.int().positive(), text: z.string() })).optional(),
})

export const manifestSchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  workspaceRoot: z.string(),
  lastSyncedAt: z.string().nullable(),
  files: z.array(sourceSchema),
  revocations: z.array(z.object({ path: z.string(), original: originalSchema })),
})

export type Source = z.infer<typeof sourceSchema>
export type Manifest = z.infer<typeof manifestSchema>

export interface ManifestCacheEntry {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly manifest: Manifest
}

export interface BatchRollbackRevision {
  readonly path: string
  readonly sha256: string
}

export const INDEX_FAILURE = '资料索引更新失败，请同步重试。'
export const CLEANUP_FAILURE = '资料已撤销，存储清理未完成，请同步重试。'
export const VECTORS_UNAVAILABLE = '词向量未更新，当前可按关键词检索同版资料。'
export const OCR_INCOMPLETE = '本次识别未覆盖已索引的全部页，已保留同版资料的正文。'

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
  return Object.freeze(value)
}

export function validOcrKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0
}

export function normalizeCrossWorkspacePrefix(prefix: string): string {
  const normalized = prefix.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+|\/+$/gu, '')
  if (normalized.length === 0) return ''
  if (isAbsolute(prefix) || /^[a-zA-Z]:/u.test(prefix)
    || normalized.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('knowledge: 检索路径前缀无效。')
  }
  return normalized
}

export function fileDetail(
  source: Source,
  libraryMeta?: { readonly libraryId: string; readonly libraryName: string },
): KnowledgeFileDetail {
  const { path, format, status, chunkCount, diagnostic, blankPages, current, embeddingModelKey } = source
  return {
    ...(libraryMeta ?? {}),
    path,
    format,
    status,
    chunkCount,
    sha256: current.sha256,
    revisionId: originalRevisionId(current),
    size: current.size,
    ...pickDefined({ embeddingModelKey, diagnostic, blankPages }),
  }
}

export function isCurrent(source: Source | undefined, snapshot: Source): source is Source {
  return source?.current.slot === snapshot.current.slot && source.current.sha256 === snapshot.current.sha256
}

export function versionConflict(): KnowledgeUploadError {
  return new KnowledgeUploadError('knowledge/version-conflict', '资料版本已变化，请刷新后重试。')
}

/**
 * Roll back uncommitted SQLite revisions and staged `.original-*` slots after a failed or aborted batch import.
 * Cleanup never receives the caller's aborted `AbortSignal` so index and disk reclamation always completes.
 */
export async function rollbackBatchUploads(
  directory: string,
  stagedSlots: Iterable<string>,
  indexedRevisions: Iterable<BatchRollbackRevision>,
  removeIndexed: ((path: string, sha256: string) => Promise<void>) | undefined,
  reportIncomplete?: (error: unknown) => void,
): Promise<void> {
  const reportCleanupError = (error: unknown): void => {
    if (reportIncomplete !== undefined) reportIncomplete(error)
    else reportKnowledgeUnexpectedFallback('raglite-batch-rollback', error)
  }
  if (removeIndexed !== undefined) {
    for (const revision of indexedRevisions) {
      try {
        await removeIndexed(revision.path, revision.sha256)
      } catch (error: unknown) {
        reportCleanupError(error)
      }
    }
  }
  for (const slot of stagedSlots) {
    try {
      await discardOriginal(directory, slot)
    } catch (error: unknown) {
      reportCleanupError(error)
    }
  }
}

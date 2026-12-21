import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import { isMissing } from './originals.ts'

/** Pattern matching host-issued UUIDv4 independent library identifiers. */
export const KNOWLEDGE_LIBRARY_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

export const LEGACY_HASH_DIR_PATTERN = /^[a-f0-9]{64}$/u
export const STANDALONE_DIR_PATTERN = /^libraries\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
export const MAX_LIBRARY_NAME_CHARS = 80

export const libraryRecordSchema = z.object({
  id: z.string().regex(KNOWLEDGE_LIBRARY_ID),
  name: z.string().min(1).max(MAX_LIBRARY_NAME_CHARS),
  storageDir: z.string().refine(
    value => LEGACY_HASH_DIR_PATTERN.test(value) || STANDALONE_DIR_PATTERN.test(value),
    'Invalid library storage directory',
  ),
  createdAt: z.string(),
  updatedAt: z.string(),
  legacyWorkspaceId: z.string().optional(),
  legacyWorkspaceRoot: z.string().optional(),
  linkedFolders: z.array(z.string()).readonly().optional(),
})

export const workspaceBindingSchema = z.object({
  mode: z.enum(['global', 'custom']).optional(),
  attachedLibraryIds: z.array(z.string().regex(KNOWLEDGE_LIBRARY_ID)),
  defaultLibraryId: z.string().regex(KNOWLEDGE_LIBRARY_ID).nullable(),
})

export const registrySchema = z.object({
  version: z.literal(1),
  initialized: z.boolean().optional(),
  libraries: z.record(z.string(), libraryRecordSchema),
  workspaceBindings: z.record(z.string(), workspaceBindingSchema),
})

const legacyManifestSummarySchema = z.object({
  version: z.literal(1),
  workspaceId: z.string(),
  workspaceRoot: z.string(),
  lastSyncedAt: z.string().nullable(),
  files: z.array(z.object({
    status: z.string(),
    chunkCount: z.number().int().nonnegative(),
  })),
})

/** Persistent metadata record describing one standalone RAGLite library. */
export type RagliteLibraryRecord = Readonly<z.infer<typeof libraryRecordSchema>>
export type WorkspaceBindingRecord = z.infer<typeof workspaceBindingSchema>
export type RegistryDocument = z.infer<typeof registrySchema>

export function emptyRegistry(): RegistryDocument {
  return { version: 1, libraries: {}, workspaceBindings: {} }
}

function collapseControlWhitespace(text: string): string {
  return text.replace(/\p{Cc}+/gu, ' ').trim()
}

/**
 * Validate and normalize a user-supplied independent library display name.
 * @param raw - Raw library name supplied by the owner UI or workspace metadata.
 * @returns Trimmed, control-character-free library name within the character limit.
 */
export function normalizeLibraryName(raw: string): string {
  const collapsed = collapseControlWhitespace(raw)
  if (collapsed.length === 0 || collapsed.length > MAX_LIBRARY_NAME_CHARS) {
    throw new Error(`knowledge: 资料库名称须为 1–${MAX_LIBRARY_NAME_CHARS} 个字符。`)
  }
  return collapsed
}

export function defaultLibraryName(workspaceTitle: string | undefined, workspaceRoot: string, workspaceId: string): string {
  const fromTitle = workspaceTitle === undefined ? '' : collapseControlWhitespace(workspaceTitle)
  if (fromTitle.length > 0 && fromTitle.length <= MAX_LIBRARY_NAME_CHARS) return fromTitle
  const fromFolder = collapseControlWhitespace(basename(workspaceRoot))
  if (fromFolder.length > 0 && fromFolder.length <= MAX_LIBRARY_NAME_CHARS) return fromFolder
  return `默认资料库 (${workspaceId.slice(0, 8)})`
}

/**
 * Compute the legacy per-workspace RAGLite directory hash preserved for zero-reindex migration.
 * @param workspaceId - Registered workspace identifier.
 * @param workspaceRoot - Canonical absolute workspace root path.
 * @returns 64-hex-character SHA-256 directory name used by legacy RAGLite stores.
 */
export function legacyWorkspaceStorageDir(workspaceId: string, workspaceRoot: string): string {
  return createHash('sha256').update(JSON.stringify([workspaceId, workspaceRoot])).digest('hex')
}

export async function readManifestSummary(libraryDir: string): Promise<{
  readonly fileCount: number
  readonly indexedFileCount: number
  readonly totalChunks: number
  readonly lastSyncedAt: string | null
  readonly workspaceId?: string
  readonly workspaceRoot?: string
} | null> {
  try {
    const raw = await readFile(join(libraryDir, 'originals.json'), 'utf8')
    const parsed = legacyManifestSummarySchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return null
    const { files, lastSyncedAt, workspaceId, workspaceRoot } = parsed.data
    let indexedFileCount = 0
    let totalChunks = 0
    for (const file of files) {
      if (file.status === 'indexed') {
        indexedFileCount += 1
        totalChunks += file.chunkCount
      }
    }
    return {
      fileCount: files.length,
      indexedFileCount,
      totalChunks,
      lastSyncedAt,
      workspaceId,
      workspaceRoot,
    }
  } catch (error) {
    if (!isMissing(error)) {
      reportKnowledgeUnexpectedFallback('raglite-manifest-summary', error)
    }
    return null
  }
}

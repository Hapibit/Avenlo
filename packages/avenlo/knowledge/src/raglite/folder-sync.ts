/**
 * Incremental delta sync and purge operations for arbitrary local folders linked to RAGLite libraries.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/folder-sync
 */

import { createHash } from 'node:crypto'
import type { Dirent, Stats } from 'node:fs'
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { DEFAULT_MAX_FILE_BYTES, type WorkspaceKnowledgeAccess } from '../access.ts'
import { createDiskFileStream } from '../disk-file-stream.ts'
import { debugKnowledgeOptionalError } from '../events.ts'
import { detectKnowledgeFormat } from '../parsers.ts'
import { assertKnowledgeUploadName, KNOWLEDGE_ORIGINAL_DIRECTORY, KnowledgeUploadError } from '../upload.ts'
import { assertRealpathInsideWorkspace } from '../workspace.ts'
import {
  type LinkedFolderEntryState,
  linkedFolderTag,
  linkedLogicalPrefix,
  normalizePathKey,
  readLinkedFolderState,
  writeLinkedFolderState,
} from './folder-validation.ts'
import { isMissing } from './originals.ts'

const DEFAULT_MAX_LINKED_FILES = 10_000

/** Target standalone library store and storage directory bound to a folder watcher. */
export interface LinkedFolderStoreTarget {
  readonly libraryId: string
  readonly libraryDir: string
  readonly store: Pick<WorkspaceKnowledgeAccess, 'files' | 'importOriginal' | 'removeOriginal'>
    & Partial<Pick<WorkspaceKnowledgeAccess, 'indexedFileRefs' | 'importOriginalsBatch' | 'removeOriginalsBatch'>>
  readonly maxFileBytes?: number
  readonly maxFiles?: number
}

/** Delta summary produced by synchronizing one or more linked folders for a library. */
export interface LinkedFolderSyncResult {
  readonly added: readonly string[]
  readonly updated: readonly string[]
  readonly removed: readonly string[]
  readonly unchangedCount: number
  readonly truncated?: boolean
}

interface DiscoveredFolderFile {
  readonly relativePath: string
  readonly linkedRelativePath: string
  readonly logicalPath: string
  readonly absPath: string
  readonly size: number
  readonly mtimeMs: number
}

function isValidRelativeSegments(relPosix: string): boolean {
  const parts = relPosix.split('/')
  if (parts.length === 0 || relPosix.length > 900) return false
  for (const part of parts) {
    try {
      assertKnowledgeUploadName(part)
    } catch (error) {
      if (error instanceof KnowledgeUploadError) return false
      throw error
    }
  }
  return true
}

function shouldSkipDirectoryName(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules' || name === '__pycache__'
}

async function scanLinkedFolderFiles(
  canonicalFolder: string,
  maxFileBytes: number,
  maxFiles: number,
  signal: AbortSignal | undefined,
  onSkippedLink?: (entryPath: string, error: unknown) => void,
): Promise<{ readonly files: DiscoveredFolderFile[]; readonly truncated: boolean }> {
  const tag = linkedFolderTag(canonicalFolder)
  const results: DiscoveredFolderFile[] = []
  const rootCanonical = normalizePathKey(await realpath(canonicalFolder))
  const visitedDirs = new Set<string>([rootCanonical])
  const stack: string[] = [canonicalFolder]
  let truncated = false

  while (stack.length > 0 && !truncated) {
    signal?.throwIfAborted()
    const currentDir = stack.pop()
    if (currentDir === undefined) break
    let entries: Dirent[]
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      signal?.throwIfAborted()
      const absPath = join(currentDir, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      let resolvedStat: Stats | undefined
      if (entry.isSymbolicLink()) {
        try {
          await assertRealpathInsideWorkspace(canonicalFolder, absPath)
          resolvedStat = await stat(absPath)
          isDirectory = resolvedStat.isDirectory()
          isFile = resolvedStat.isFile()
        } catch (error) {
          if (!isMissing(error)) onSkippedLink?.(absPath, error)
          continue
        }
      }
      if (isDirectory) {
        if (!shouldSkipDirectoryName(entry.name)) {
          try {
            const realDir = normalizePathKey(await realpath(absPath))
            if (!visitedDirs.has(realDir)) {
              visitedDirs.add(realDir)
              stack.push(absPath)
            }
          } catch (error) {
            if (!isMissing(error)) onSkippedLink?.(absPath, error)
          }
        }
        continue
      }
      if (!isFile || entry.name.startsWith('.')) continue
      if (detectKnowledgeFormat(entry.name) === undefined) continue
      const relPosix = relative(canonicalFolder, absPath).split(sep).join('/')
      if (!isValidRelativeSegments(relPosix)) continue
      let fileStat = resolvedStat
      if (fileStat === undefined) {
        try {
          fileStat = await stat(absPath)
        } catch (error) {
          if (isMissing(error)) continue
          throw error
        }
      }
      if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > maxFileBytes) continue
      if (results.length >= maxFiles) {
        truncated = true
        break
      }
      const linkedRelativePath = `linked/${tag}/${relPosix}`
      results.push({
        relativePath: relPosix,
        linkedRelativePath,
        logicalPath: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/${linkedRelativePath}`,
        absPath,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      })
    }
  }
  return { files: results, truncated }
}

async function computeFileSha256(absPath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  const stream = createReadStream(absPath)
  const feedChunk = (chunk: unknown): void => {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) hash.update(chunk)
  }
  if (signal !== undefined) {
    const onAbort = (): void => { stream.destroy() }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted()
        feedChunk(chunk)
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  } else {
    for await (const chunk of stream) {
      feedChunk(chunk)
    }
  }
  return hash.digest('hex')
}

async function collectIndexedByPath(
  store: LinkedFolderStoreTarget['store'],
  signal: AbortSignal,
): Promise<Map<string, { readonly path: string; readonly sha256?: string; readonly revisionId?: string }>> {
  if (store.indexedFileRefs !== undefined) {
    const refs = await store.indexedFileRefs(signal)
    const map = new Map<string, { readonly path: string; readonly sha256?: string; readonly revisionId?: string }>()
    for (const [path, ref] of refs) {
      map.set(path, { path, sha256: ref.sha256, revisionId: ref.revisionId })
    }
    return map
  }
  const map = new Map<string, { readonly path: string; readonly sha256?: string; readonly revisionId?: string }>()
  let offset = 0
  for (;;) {
    signal.throwIfAborted()
    const page = await store.files(offset, 100, signal)
    for (const item of page.items) {
      map.set(item.path, {
        path: item.path,
        ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
        ...(item.revisionId === undefined ? {} : { revisionId: item.revisionId }),
      })
    }
    offset += page.items.length
    if (page.items.length === 0 || offset >= page.total) break
  }
  return map
}

interface PendingUploadRecord {
  readonly file: DiscoveredFolderFile
  readonly sha256: string
  readonly expectedSha256?: string
  readonly expectedRevisionId?: string
  readonly isNew: boolean
}

/**
 * Perform an incremental `mtimeMs + size` + SHA-256 delta sync of `canonicalFolder` into `target`.
 */
export async function syncLinkedFolder(
  target: LinkedFolderStoreTarget,
  canonicalFolder: string,
  signal: AbortSignal,
  onSkippedLink?: (entryPath: string, error: unknown) => void,
): Promise<LinkedFolderSyncResult> {
  signal.throwIfAborted()
  const maxFileBytes = target.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxFiles = target.maxFiles ?? DEFAULT_MAX_LINKED_FILES
  const folderPrefix = linkedLogicalPrefix(canonicalFolder)
  const state = await readLinkedFolderState(target.libraryDir)
  const nextEntries: Record<string, LinkedFolderEntryState> = { ...state.entries }
  let stateDirty = false

  const { files: discovered, truncated } = await scanLinkedFolderFiles(
    canonicalFolder,
    maxFileBytes,
    maxFiles,
    signal,
    onSkippedLink,
  )
  const indexedByPath = await collectIndexedByPath(target.store, signal)
  const seenPaths = new Set<string>()
  const added: string[] = []
  const updated: string[] = []
  const removed: string[] = []
  const pendingUploads: PendingUploadRecord[] = []
  let unchangedCount = 0

  const validateTarget = async (): Promise<void> => {
    signal.throwIfAborted()
    const dirStat = await lstat(canonicalFolder)
    if (!dirStat.isDirectory()) throw new Error('knowledge: 关联目录已不可用。')
  }
  const reportIncomplete = (err: unknown): void => {
    debugKnowledgeOptionalError(undefined, 'linked-folder-import', err)
  }

  for (const file of discovered) {
    signal.throwIfAborted()
    const cached = nextEntries[file.logicalPath]
    const indexed = indexedByPath.get(file.logicalPath)
    if (
      cached !== undefined
      && cached.mtimeMs === file.mtimeMs
      && cached.size === file.size
      && indexed !== undefined
      && indexed.sha256 === cached.sha256
    ) {
      seenPaths.add(file.logicalPath)
      unchangedCount += 1
      continue
    }
    let sha256: string
    try {
      sha256 = await computeFileSha256(file.absPath, signal)
    } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    seenPaths.add(file.logicalPath)
    if (indexed !== undefined && indexed.sha256 === sha256) {
      nextEntries[file.logicalPath] = {
        folderPath: canonicalFolder,
        relativePath: file.relativePath,
        mtimeMs: file.mtimeMs,
        size: file.size,
        sha256,
      }
      stateDirty = true
      unchangedCount += 1
      continue
    }
    pendingUploads.push({
      file,
      sha256,
      isNew: indexed === undefined,
      ...(indexed?.sha256 === undefined ? {} : { expectedSha256: indexed.sha256 }),
      ...(indexed?.sha256 !== undefined && indexed.revisionId !== undefined
        ? { expectedRevisionId: indexed.revisionId }
        : {}),
    })
  }

  const buildUpload = (item: PendingUploadRecord) => ({
    name: basename(item.file.absPath),
    linkedRelativePath: item.file.linkedRelativePath,
    ...(item.expectedSha256 === undefined ? {} : { expectedSha256: item.expectedSha256 }),
    ...(item.expectedRevisionId === undefined ? {} : { expectedRevisionId: item.expectedRevisionId }),
    body: createDiskFileStream(item.file.absPath, signal),
    signal,
    validateWorkspace: validateTarget,
    reportIncomplete,
  })

  if (pendingUploads.length === 1 || target.store.importOriginalsBatch === undefined) {
    for (const item of pendingUploads) {
      await target.store.importOriginal(buildUpload(item))
      nextEntries[item.file.logicalPath] = {
        folderPath: canonicalFolder,
        relativePath: item.file.relativePath,
        mtimeMs: item.file.mtimeMs,
        size: item.file.size,
        sha256: item.sha256,
      }
      stateDirty = true
      if (item.isNew) added.push(item.file.logicalPath)
      else updated.push(item.file.logicalPath)
    }
  } else if (pendingUploads.length > 1) {
    await target.store.importOriginalsBatch(
      pendingUploads.map(item => () => buildUpload(item)),
      signal,
    )
    for (const item of pendingUploads) {
      nextEntries[item.file.logicalPath] = {
        folderPath: canonicalFolder,
        relativePath: item.file.relativePath,
        mtimeMs: item.file.mtimeMs,
        size: item.file.size,
        sha256: item.sha256,
      }
      if (item.isNew) added.push(item.file.logicalPath)
      else updated.push(item.file.logicalPath)
    }
    stateDirty = true
  }

  if (truncated) {
    onSkippedLink?.(
      canonicalFolder,
      new Error(`knowledge: 关联目录文件数量达到上限（${maxFiles}），已暂停超限部分同步与删除清理。`),
    )
  } else {
    const pendingRemovals: Array<{ readonly path: string; readonly expectedSha256: string; readonly expectedRevisionId?: string }> = []
    for (const item of indexedByPath.values()) {
      signal.throwIfAborted()
      if (!item.path.startsWith(folderPrefix) || seenPaths.has(item.path)) continue
      if (target.store.removeOriginal !== undefined && item.sha256 !== undefined) {
        pendingRemovals.push({
          path: item.path,
          expectedSha256: item.sha256,
          ...(item.revisionId === undefined ? {} : { expectedRevisionId: item.revisionId }),
        })
      }
      if (Object.hasOwn(nextEntries, item.path)) {
        Reflect.deleteProperty(nextEntries, item.path)
        stateDirty = true
      }
    }
    if (pendingRemovals.length === 1 || target.store.removeOriginalsBatch === undefined) {
      for (const item of pendingRemovals) {
        if (target.store.removeOriginal === undefined) break
        await target.store.removeOriginal(item.path, item.expectedSha256, signal, validateTarget, item.expectedRevisionId)
        removed.push(item.path)
      }
    } else if (pendingRemovals.length > 1) {
      await target.store.removeOriginalsBatch(pendingRemovals, signal, validateTarget)
      for (const item of pendingRemovals) removed.push(item.path)
    }

    for (const key of Object.keys(nextEntries)) {
      if (key.startsWith(folderPrefix) && !seenPaths.has(key)) {
        Reflect.deleteProperty(nextEntries, key)
        stateDirty = true
      }
    }
  }

  if (stateDirty) {
    await writeLinkedFolderState(target.libraryDir, { version: 1, entries: nextEntries })
  }
  return { added, updated, removed, unchangedCount, ...(truncated ? { truncated: true } : {}) }
}

/** Remove all indexed files and persisted watcher state associated with an unlinked folder. */
export async function purgeLinkedFolderDocuments(
  target: LinkedFolderStoreTarget,
  folderPath: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  signal.throwIfAborted()
  const prefix = linkedLogicalPrefix(folderPath)
  const indexedByPath = await collectIndexedByPath(target.store, signal)
  const state = await readLinkedFolderState(target.libraryDir)
  const nextEntries: Record<string, LinkedFolderEntryState> = { ...state.entries }
  const removed: string[] = []
  let stateDirty = false

  const pendingRemovals: Array<{ readonly path: string; readonly expectedSha256: string; readonly expectedRevisionId?: string }> = []
  for (const item of indexedByPath.values()) {
    signal.throwIfAborted()
    if (!item.path.startsWith(prefix)) continue
    if (target.store.removeOriginal !== undefined && item.sha256 !== undefined) {
      pendingRemovals.push({
        path: item.path,
        expectedSha256: item.sha256,
        ...(item.revisionId === undefined ? {} : { expectedRevisionId: item.revisionId }),
      })
    }
  }
  if (pendingRemovals.length === 1 || target.store.removeOriginalsBatch === undefined) {
    for (const item of pendingRemovals) {
      if (target.store.removeOriginal === undefined) break
      await target.store.removeOriginal(item.path, item.expectedSha256, signal, undefined, item.expectedRevisionId)
      removed.push(item.path)
    }
  } else if (pendingRemovals.length > 1) {
    await target.store.removeOriginalsBatch(pendingRemovals, signal)
    for (const item of pendingRemovals) removed.push(item.path)
  }
  for (const key of Object.keys(nextEntries)) {
    if (key.startsWith(prefix)) {
      Reflect.deleteProperty(nextEntries, key)
      stateDirty = true
    }
  }
  if (stateDirty) {
    await writeLinkedFolderState(target.libraryDir, { version: 1, entries: nextEntries })
  }
  return removed
}

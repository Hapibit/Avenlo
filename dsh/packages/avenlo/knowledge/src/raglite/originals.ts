import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath, rm, type FileHandle } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { assertKnowledgeUploadName, KNOWLEDGE_ORIGINAL_DIRECTORY, publishKnowledgeOriginal } from '../upload.ts'
import type { WorkspaceKnowledgeUpload } from '../upload.ts'
import { assertRealpathInsideWorkspace, resolveInsideWorkspace } from '../workspace.ts'

/** Metadata for an immutable original file stored in a private UUIDv4 slot directory. */
export interface StoredOriginal {
  readonly slot: string
  readonly sha256: string
  readonly size: number
  readonly fileIdentity: string
}

const SLOT_PREFIX = '.original-'
/** Pattern matching valid `.original-<uuidv4>` slot directory names. */
export const ORIGINAL_SLOT_PATTERN = /^\.original-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u

/**
 * Extract the UUIDv4 revision identifier from a stored original slot record.
 * @param original - Stored original slot metadata.
 * @returns UUIDv4 revision ID without the `.original-` prefix.
 */
export function originalRevisionId(original: StoredOriginal): string {
  return original.slot.slice(SLOT_PREFIX.length)
}

/** Raised when a requested original slot is missing, revoked, or fails integrity verification. */
export class UnavailableOriginalError extends Error {
  override readonly name = 'UnavailableOriginalError'

  constructor() { super('knowledge: 资料原件不存在或内容已变化。') }
}

/**
 * Test whether an unknown error is an `ENOENT` filesystem error.
 * @param error - Caught error value.
 * @returns True when `error.code === 'ENOENT'`.
 */
export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/**
 * Normalize and validate a logical `.avenlo/knowledge/<name>` path inside `root`.
 * @param root - Canonical workspace root directory.
 * @param candidate - Candidate relative path.
 * @returns Validated POSIX relative path under `.avenlo/knowledge/`.
 */
export function logicalOriginalPath(root: string, candidate: string): string {
  const { relativePath } = resolveInsideWorkspace(root, candidate)
  const prefix = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/`
  if (!relativePath.startsWith(prefix)) throw new UnavailableOriginalError()
  assertKnowledgeUploadName(relativePath.slice(prefix.length))
  return relativePath
}

/**
 * Normalize and validate a workspace-independent logical `.avenlo/knowledge/<name>` path.
 * @param candidate - Candidate relative path inside an independent library.
 * @returns Validated POSIX relative path under `.avenlo/knowledge/`.
 */
export function logicalLibraryOriginalPath(candidate: string): string {
  const normalized = candidate.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  const prefix = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/`
  if (!normalized.startsWith(prefix)) throw new UnavailableOriginalError()
  const suffix = normalized.slice(prefix.length)
  if (suffix.length === 0 || suffix.length > 1024) throw new UnavailableOriginalError()
  for (const segment of suffix.split('/')) {
    assertKnowledgeUploadName(segment)
  }
  return normalized
}

/**
 * Resolve and validate the logical `.avenlo/knowledge/` path for an incoming upload or linked-folder sync.
 * @param allowNested - Whether multi-segment relative paths are permitted (standalone libraries only).
 * @param upload - Upload metadata holding `name` and optional `linkedRelativePath`.
 * @returns Validated POSIX logical path under `.avenlo/knowledge/`.
 */
export function resolveUploadLogicalPath(
  allowNested: boolean,
  upload: Pick<WorkspaceKnowledgeUpload, 'name' | 'linkedRelativePath'>,
): string {
  if (allowNested && upload.linkedRelativePath !== undefined) {
    const cleanRel = upload.linkedRelativePath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
    return logicalLibraryOriginalPath(`${KNOWLEDGE_ORIGINAL_DIRECTORY}/${cleanRel}`)
  }
  assertKnowledgeUploadName(upload.name)
  return `${KNOWLEDGE_ORIGINAL_DIRECTORY}/${upload.name}`
}

/**
 * Reject private state directories situated inside the user workspace directory.
 * @param workspaceRoot - Canonical workspace root directory.
 * @param directory - Candidate Host-owned state directory.
 */
export function assertPrivateDirectory(workspaceRoot: string, directory: string): void {
  try {
    resolveInsideWorkspace(workspaceRoot, directory)
  } catch {
    return
  }
  throw new Error('knowledge: 原件目录必须位于工作区之外。')
}

function originalSlot(directory: string, slot: string): string {
  if (!ORIGINAL_SLOT_PATTERN.test(slot)) throw new UnavailableOriginalError()
  return join(directory, slot)
}

function sameFile(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino && first.size === second.size
    && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs
    && second.isFile() && second.nlink === 1n
}

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/**
 * Stage an uploaded binary stream into a fresh `.original-<uuidv4>` directory slot.
 * @param directory - Private workspace state directory.
 * @param maxFileBytes - Maximum accepted original byte size.
 * @param upload - Upload stream, filename, and workspace validation hooks.
 * @returns Committed slot metadata with SHA-256 and inode identity.
 */
export async function stageOriginal(
  directory: string, maxFileBytes: number, upload: WorkspaceKnowledgeUpload,
): Promise<StoredOriginal> {
  const slot = `${SLOT_PREFIX}${randomUUID()}`
  const target = originalSlot(directory, slot)
  await mkdir(target, { mode: 0o700 })
  try {
    const { path, sha256, size } = await publishKnowledgeOriginal(target, maxFileBytes, upload)
    const { stat } = await originalFile(directory, path, { slot, size })
    return { slot, sha256, size, fileIdentity: identity(stat) }
  } catch (error) {
    await discardOriginal(directory, slot).catch(upload.reportIncomplete)
    throw error
  }
}

/**
 * Remove a staged or revoked `.original-<uuidv4>` directory after realpath confinement check.
 * @param directory - Private workspace state directory.
 * @param slot - Validated `.original-<uuidv4>` directory name.
 */
export async function discardOriginal(directory: string, slot: string): Promise<void> {
  const target = originalSlot(directory, slot)
  await assertRealpathInsideWorkspace(directory, target)
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

async function originalFile(
  directory: string, path: string, original: Pick<StoredOriginal, 'slot' | 'size'>,
): Promise<{ readonly filename: string; readonly stat: BigIntStats }> {
  const slot = originalSlot(directory, original.slot)
  const { absolutePath: filename } = resolveInsideWorkspace(slot, path)
  try {
    const canonicalDirectory = await realpath(directory)
    const { absolutePath: expectedFilename } = resolveInsideWorkspace(originalSlot(canonicalDirectory, original.slot), path)
    const canonical = await realpath(filename)
    const stat = await lstat(filename, { bigint: true })
    if (relative(expectedFilename, canonical).length !== 0 || !stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(original.size)) {
      throw new UnavailableOriginalError()
    }
    return { filename: canonical, stat }
  } catch (error) {
    if (!isMissing(error)) throw error
    throw new UnavailableOriginalError()
  }
}

const STREAM_HASH_CHUNK_BYTES = 64 * 1024

/** Opened original file handle paired with its pre-read stat snapshot and post-read TOCTOU verifier. */
export interface VerifiedOriginalHandle {
  readonly handle: FileHandle
  readonly stat: BigIntStats
  readonly identityMatched: boolean
  readonly verifyAfterRead: () => Promise<void>
}

/**
 * Open an immutable original file handle with size, realpath, and pre/post-read inode TOCTOU verification.
 * Caller owns `handle` and must close it in a `finally` block.
 * @param directory - Private workspace state directory.
 * @param path - Logical `.avenlo/knowledge/` path.
 * @param original - Expected stored original metadata.
 * @param maxFileBytes - Maximum permitted byte length.
 * @param signal - Optional cancellation signal.
 * @returns Verified file handle, stat snapshot, inode identity match flag, and post-read verifier.
 */
export async function openVerifiedOriginalHandle(
  directory: string,
  path: string,
  original: StoredOriginal,
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<VerifiedOriginalHandle> {
  signal?.throwIfAborted()
  if (original.size > maxFileBytes) throw new UnavailableOriginalError()
  const { filename, stat } = await originalFile(directory, path, original)
  const handle = await open(filename, 'r').catch((error: unknown) => {
    if (isMissing(error)) throw new UnavailableOriginalError()
    throw error
  })
  try {
    signal?.throwIfAborted()
    if (!sameFile(stat, await handle.stat({ bigint: true }))) throw new UnavailableOriginalError()
    const identityMatched = identity(stat) === original.fileIdentity
    const verifyAfterRead = async (): Promise<void> => {
      signal?.throwIfAborted()
      if (!sameFile(stat, (await originalFile(directory, path, original)).stat)) {
        throw new UnavailableOriginalError()
      }
    }
    return { handle, stat, identityMatched, verifyAfterRead }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/**
 * Verify the SHA-256 digest of an already-opened original handle using bounded 64 KiB streaming reads.
 * @param handle - Open read-only file handle verified against `original`.
 * @param original - Expected stored original size and SHA-256 digest.
 * @param signal - Optional cancellation signal checked between chunks.
 * @returns Resolves when the full file digest matches `original.sha256`; otherwise throws {@link UnavailableOriginalError}.
 */
export async function verifyStoredOriginalSha256Streaming(
  handle: FileHandle,
  original: Pick<StoredOriginal, 'size' | 'sha256'>,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const hash = createHash('sha256')
  if (original.size > 0) {
    const buffer = new Uint8Array(Math.min(STREAM_HASH_CHUNK_BYTES, original.size))
    let offset = 0
    while (offset < original.size) {
      signal?.throwIfAborted()
      const toRead = Math.min(buffer.byteLength, original.size - offset)
      const { bytesRead } = await handle.read(buffer, 0, toRead, offset)
      if (bytesRead === 0) throw new UnavailableOriginalError()
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
  }
  signal?.throwIfAborted()
  if (hash.digest('hex') !== original.sha256) {
    throw new UnavailableOriginalError()
  }
}

/**
 * Verify that a stored original slot still matches its recorded inode identity or SHA-256 digest.
 * @param directory - Private workspace state directory.
 * @param path - Logical `.avenlo/knowledge/` path.
 * @param original - Expected stored original metadata.
 * @param signal - Optional cancellation signal.
 */
export async function checkStoredOriginal(directory: string, path: string, original: StoredOriginal, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const { stat } = await originalFile(directory, path, original)
  if (identity(stat) !== original.fileIdentity) {
    const opened = await openVerifiedOriginalHandle(directory, path, original, original.size, signal)
    try {
      await verifyStoredOriginalSha256Streaming(opened.handle, original, signal)
      await opened.verifyAfterRead()
    } finally {
      await opened.handle.close()
    }
  }
}

/**
 * Read and SHA-256-verify the exact bytes of a stored original slot.
 * @param directory - Private workspace state directory.
 * @param path - Logical `.avenlo/knowledge/` path.
 * @param original - Expected stored original metadata.
 * @param maxFileBytes - Maximum permitted byte length.
 * @param signal - Optional cancellation signal.
 * @returns Verified raw bytes of the stored original.
 */
export async function readStoredOriginal(
  directory: string, path: string, original: StoredOriginal, maxFileBytes: number, signal?: AbortSignal,
): Promise<Uint8Array> {
  const { handle, verifyAfterRead } = await openVerifiedOriginalHandle(directory, path, original, maxFileBytes, signal)
  try {
    const bytes = new Uint8Array(original.size)
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new UnavailableOriginalError()
      offset += bytesRead
    }
    if (createHash('sha256').update(bytes).digest('hex') !== original.sha256) {
      throw new UnavailableOriginalError()
    }
    await verifyAfterRead()
    signal?.throwIfAborted()
    return bytes
  } finally {
    await handle.close()
  }
}

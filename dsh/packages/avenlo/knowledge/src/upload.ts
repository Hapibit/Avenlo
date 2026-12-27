/** Streamed upload of one workspace knowledge original. */

import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, type BigIntStats } from 'node:fs'
import { link, lstat, mkdir, open, rm, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { cancelKnowledgeStream } from './events.ts'
import type { KnowledgeUploadErrorCode, KnowledgeUploadResult } from './types.ts'

/** Owner-only streaming endpoint on the Connection Fetch registry. */
export const KNOWLEDGE_UPLOAD_PATH = '/api/avenlo/knowledge/upload'

/** Owner-only binary endpoint used by verified original-page citations. */
export const KNOWLEDGE_ORIGINAL_PATH = '/api/avenlo/knowledge/original'

/** Native publication identity captured by citations and owner mutation requests. */
export const KNOWLEDGE_REVISION_ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u

/** Workspace-relative directory reserved for knowledge originals. */
export const KNOWLEDGE_ORIGINAL_DIRECTORY = '.avenlo/knowledge'

/** Rejected upload with a public error safe to return to the caller. */
export class KnowledgeUploadError extends Error {
  /**
   * @param code - Stable machine-readable upload error.
   * @param message - User-facing explanation of the failure.
   * @param options - Optional underlying Host error.
   */
  constructor(readonly code: KnowledgeUploadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

/** Context of one authenticated upload, confined to its registered workspace. */
export interface WorkspaceKnowledgeUpload {
  readonly name: string
  /** Optional multi-segment relative path under `.avenlo/knowledge/` for Host-watched linked folders. */
  readonly linkedRelativePath?: string
  /** Target independent library identifier when routing into a multi-library workspace. */
  readonly libraryId?: string
  /** The revision observed when the owner explicitly chose to replace this file. */
  readonly expectedSha256?: string
  /** Publication captured alongside the hash by the same owner action. */
  readonly expectedRevisionId?: string
  readonly body: ReadableStream<Uint8Array> | null
  readonly signal: AbortSignal
  /** Check that the workspace is still registered at the captured directory identity. */
  readonly validateWorkspace: () => Promise<void>
  /** Report an incomplete operation with the current original preserved. */
  readonly reportIncomplete: (error: unknown) => void
}

const HARDLINK_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'])
const TRANSIENT_READ_RETRY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EACCES', 'EPERM'])
const DEDUP_VERIFY_RETRY_DELAYS_MS = [15, 25, 40, 60, 80, 120, 160] as const

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

async function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function linkOrExclusiveCopy(
  source: string,
  destination: string,
  signal: AbortSignal,
  onCleanupError: (error: unknown) => void,
): Promise<boolean> {
  try {
    await link(source, destination)
    return true
  } catch (error) {
    const code = codeOf(error)
    if (code === 'EEXIST') return false
    if (code === undefined || !HARDLINK_UNSUPPORTED_CODES.has(code)) throw error
  }
  let destinationHandle: FileHandle | undefined
  try {
    destinationHandle = await open(
      destination,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    )
  } catch (openError) {
    if (codeOf(openError) === 'EEXIST') return false
    throw openError
  }
  let sourceHandle: FileHandle | undefined
  try {
    sourceHandle = await open(source, 'r')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      signal.throwIfAborted()
      const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      let written = 0
      while (written < bytesRead) {
        signal.throwIfAborted()
        const step = await destinationHandle.write(buffer, written, bytesRead - written)
        if (step.bytesWritten <= 0) throw new Error('Unable to advance knowledge fallback copy.')
        written += step.bytesWritten
      }
    }
    await destinationHandle.sync()
    await destinationHandle.close()
    destinationHandle = undefined
    await sourceHandle.close()
    sourceHandle = undefined
    return true
  } catch (copyError) {
    if (sourceHandle !== undefined) {
      try { await sourceHandle.close() } catch (closeError) { onCleanupError(closeError) }
    }
    if (destinationHandle !== undefined) {
      try { await destinationHandle.close() } catch (closeError) { onCleanupError(closeError) }
    }
    try {
      const partial = await lstat(destination)
      if (partial.isFile() && !partial.isSymbolicLink()) await unlink(destination)
    } catch (cleanupError) {
      if (codeOf(cleanupError) !== 'ENOENT') onCleanupError(cleanupError)
    }
    throw copyError
  }
}

function sameInode(first: BigIntStats, second: BigIntStats): boolean {
  return first.dev === second.dev && first.ino === second.ino
}

/**
 * Reject non-portable or potentially interpreted workspace file names.
 * @param name - User-provided file name from the browser picker or HTTP query.
 */
export function assertKnowledgeUploadName(name: string): void {
  const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu
  if (name.length === 0 || name !== name.trim() || name.startsWith('.') || name.endsWith('.')
    || Buffer.byteLength(name, 'utf8') > 255 || /[<>:"/\\|?*\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) || device.test(name)) {
    throw new KnowledgeUploadError('knowledge/invalid-name', '请选择名称有效的单个文件。')
  }
}

async function checkedDirectory(path: string): Promise<BigIntStats> {
  try {
    const info = await lstat(path, { bigint: true })
    if (info.isDirectory() && !info.isSymbolicLink()) return info
  } catch (error) {
    throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区的知识库资料目录不可用。', { cause: error })
  }
  throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区的知识库资料目录不可用。')
}

async function ensureDirectory(path: string): Promise<BigIntStats> {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if (codeOf(error) !== 'EEXIST') throw error
  }
  return checkedDirectory(path)
}

async function* uploadChunks(
  body: ReadableStream<Uint8Array> | null, signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  if (body === null) return
  const reader = body.getReader()
  const cancel = () => { cancelKnowledgeStream(reader, 'knowledge-upload-reader-cancel', signal) }
  signal.addEventListener('abort', cancel, { once: true })
  let complete = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const item = await reader.read()
      if (item.done) {
        complete = true
        return
      }
      yield item.value
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    if (!complete) cancel()
    reader.releaseLock()
  }
}

async function sameOriginal(path: string, size: number, sha256: string, signal: AbortSignal): Promise<boolean> {
  // Concurrent identical retries unlink their own staging hardlink (updating ctimeNs on Windows NTFS),
  // and concurrent non-hardlink writers may still be flushing bytes right after EEXIST creation.
  for (let attempt = 0; attempt <= DEDUP_VERIFY_RETRY_DELAYS_MS.length; attempt += 1) {
    signal.throwIfAborted()
    try {
      const entry = await lstat(path, { bigint: true })
      if (!entry.isFile() || entry.isSymbolicLink()) return false
      if (entry.size === BigInt(size)) {
        const source = await open(path, 'r')
        try {
          const initial = await source.stat({ bigint: true })
          if (sameInode(initial, entry) && initial.size === entry.size) {
            const hash = createHash('sha256')
            const bytes = source.createReadStream({ autoClose: false, start: 0, end: size - 1, signal }) as AsyncIterable<Buffer>
            for await (const chunk of bytes) {
              hash.update(chunk)
            }
            const latest = await lstat(path, { bigint: true })
            const contentStable = sameInode(latest, initial)
              && latest.size === initial.size
              && latest.mtimeNs === initial.mtimeNs
              && hash.digest('hex') === sha256
            if (contentStable && latest.ctimeNs === initial.ctimeNs) return true
          }
        } finally {
          await source.close()
        }
      }
    } catch (error) {
      const code = codeOf(error)
      if (code === undefined || !TRANSIENT_READ_RETRY_CODES.has(code)) throw error
    }
    const delayMs = DEDUP_VERIFY_RETRY_DELAYS_MS[attempt]
    if (delayMs === undefined) return false
    await delayWithSignal(delayMs, signal)
  }
  return false
}

/**
 * Publish the original atomically without replacing another file or symlink.
 * @param root - Canonical workspace root from the registry.
 * @param maxFileBytes - Maximum bytes allowed by the workspace index configuration.
 * @param upload - Original streams, cancellation, and registered directory guard.
 * @returns Workspace-relative path, byte length, and SHA-256 of the complete original.
 */
export async function publishKnowledgeOriginal(root: string, maxFileBytes: number, upload: WorkspaceKnowledgeUpload): Promise<{
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly created: boolean
}> {
  const { name, linkedRelativePath, body, signal, validateWorkspace, reportIncomplete } = upload
  const normalizedLinked = linkedRelativePath?.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '')
  const segments = normalizedLinked === undefined ? [name] : normalizedLinked.split('/')
  if (segments.length === 0 || segments.some(seg => seg.length === 0)) {
    throw new KnowledgeUploadError('knowledge/invalid-name', '请选择名称有效的单个文件。')
  }
  for (const seg of segments) assertKnowledgeUploadName(seg)
  const relativeTarget = segments.join('/')
  const avenlo = join(root, '.avenlo')
  const directory = join(root, KNOWLEDGE_ORIGINAL_DIRECTORY)
  await validateWorkspace()
  const avenloIdentity = await ensureDirectory(avenlo)
  await validateWorkspace()
  const directoryIdentity = await ensureDirectory(directory)
  const checkStorageDirectories = async (
    nested: ReadonlyArray<{ readonly path: string; readonly identity: BigIntStats }> = [],
  ) => {
    if (!sameInode(avenloIdentity, await checkedDirectory(avenlo))
      || !sameInode(directoryIdentity, await checkedDirectory(directory))) {
      throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区的知识库资料目录已变化，请重试。')
    }
    for (const entry of nested) {
      if (!sameInode(entry.identity, await checkedDirectory(entry.path))) {
        throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区的知识库资料目录已变化，请重试。')
      }
    }
  }
  await validateWorkspace()
  await checkStorageDirectories()
  const staging = join(directory, `.upload-${randomUUID()}.tmp`)
  const destination = join(directory, ...segments)
  const target = await open(staging, 'wx', 0o600)
  let stagedIdentity: BigIntStats | undefined
  let size = 0
  const hash = createHash('sha256')
  async function* boundedChunks(): AsyncIterable<Uint8Array> {
    for await (const chunk of uploadChunks(body, signal)) {
      size += chunk.byteLength
      if (size > maxFileBytes) {
        throw new KnowledgeUploadError('knowledge/file-too-large', `文件超过当前知识库的 ${maxFileBytes.toLocaleString('zh-CN')} 字节上限。`)
      }
      hash.update(chunk)
      yield chunk
    }
  }
  try {
    try {
      stagedIdentity = await target.stat({ bigint: true })
      await target.writeFile(boundedChunks(), { signal })
      signal.throwIfAborted()
      if (size === 0) throw new KnowledgeUploadError('knowledge/empty-file', '文件为空，请选择含有内容的文件。')
      await target.sync()
    } finally {
      await target.close()
    }
    const sha256 = hash.digest('hex')
    await validateWorkspace()
    await checkStorageDirectories()
    const namedStage = await lstat(staging, { bigint: true })
    if (!sameInode(stagedIdentity, namedStage) || !namedStage.isFile()) {
      throw new KnowledgeUploadError('knowledge/workspace-unavailable', '工作区的上传暂存文件已变化，请重试。')
    }
    signal.throwIfAborted()
    const nestedDirectories: Array<{ readonly path: string; readonly identity: BigIntStats }> = []
    if (segments.length > 1) {
      let currentDir = directory
      for (const seg of segments.slice(0, -1)) {
        currentDir = join(currentDir, seg)
        await validateWorkspace()
        nestedDirectories.push({ path: currentDir, identity: await ensureDirectory(currentDir) })
      }
      await validateWorkspace()
      await checkStorageDirectories(nestedDirectories)
    }
    const created = await linkOrExclusiveCopy(staging, destination, signal, reportIncomplete)
    if (!created) {
      if (!await sameOriginal(destination, size, sha256, signal)) {
        throw new KnowledgeUploadError('knowledge/name-conflict', '工作区已有同名文件，请改名后重试。')
      }
      await validateWorkspace()
      await checkStorageDirectories(nestedDirectories)
    }
    return { path: `${KNOWLEDGE_ORIGINAL_DIRECTORY}/${relativeTarget}`, size, sha256, created }
  } finally {
    try {
      await checkStorageDirectories()
      const namedStage = await lstat(staging, { bigint: true })
      if (namedStage.isFile() && (stagedIdentity === undefined || sameInode(stagedIdentity, namedStage))) {
        await rm(staging, { force: true })
      }
    } catch (error) {
      reportIncomplete(error)
    }
  }
}

/**
 * Parse an authenticated streaming request before reading its bytes.
 * @param request - Request from the owner-only Connection Fetch registry.
 * @param upload - Operation resolving the registered workspace and saving its original.
 * @returns Uncached business result or a request validation error.
 */
export async function handleKnowledgeUpload(
  request: Request,
  upload: (
    workspaceId: string | undefined, libraryId: string | undefined, name: string,
    body: ReadableStream<Uint8Array> | null, signal: AbortSignal,
    expectedSha256?: string, expectedRevisionId?: string,
  ) => Promise<KnowledgeUploadResult>,
): Promise<Response> {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/octet-stream') return new Response('content type must be application/octet-stream', { status: 415 })
  const { searchParams } = new URL(request.url)
  const workspaceIds = searchParams.getAll('workspaceId')
  const libraryIds = searchParams.getAll('libraryId')
  const names = searchParams.getAll('name')
  const revisions = searchParams.getAll('expectedSha256')
  const publication = searchParams.getAll('expectedRevisionId')
  const workspaceId = workspaceIds[0] || undefined
  const libraryId = libraryIds[0] || undefined
  const name = names[0]
  if (workspaceIds.length > 1 || libraryIds.length > 1 || (!workspaceId && !libraryId)
    || names.length !== 1 || name === undefined) {
    return new Response('workspaceId or libraryId, and name are required', { status: 400 })
  }
  if (libraryId !== undefined && !KNOWLEDGE_REVISION_ID.test(libraryId)) {
    return new Response('invalid libraryId', { status: 400 })
  }
  if (revisions.length > 1 || publication.length !== revisions.length
    || (revisions[0] !== undefined && !/^[a-f0-9]{64}$/u.test(revisions[0]))
    || (publication[0] !== undefined && !KNOWLEDGE_REVISION_ID.test(publication[0]))) {
    return new Response('invalid original revision', { status: 400 })
  }
  return Response.json(await upload(workspaceId, libraryId, name, request.body, request.signal, revisions[0], publication[0]), {
    headers: { 'cache-control': 'no-store' },
  })
}

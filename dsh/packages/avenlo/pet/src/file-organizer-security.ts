/**
 * Path canonicalization, UNC/device rejection, directory-symlink/junction escape prevention,
 * and atomic non-overwriting file movement primitives for `PetFileOrganizer`.
 */
import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { link, lstat, mkdir, open, realpath, stat, unlink } from 'node:fs/promises'
import path, { basename, dirname, extname, isAbsolute, join, normalize, parse, relative, sep, win32 } from 'node:path'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import { errnoCode, hasAsciiControl, isSensitiveCredentialPath } from './shared.ts'

const SAFE_MOVE_FALLBACK_CODES = new Set(['EXDEV', 'ENOTSUP', 'EPERM', 'EACCES', 'EMLINK', 'ENOSYS'])
const DATASYNC_FALLBACK_CODES = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM', 'EACCES'])
const UNLINK_ENOENT_CODES = new Set(['ENOENT'])
const LSTAT_OPTIONAL_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])
const COPY_CHUNK_BYTES = 262_144
const EXCLUSIVE_COPY_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR
const TRANSIENT_FILE_EXTS = new Set(['.crdownload', '.part', '.tmp', '.opdownload', '.download'])
const SYSTEM_SKIP_BASENAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store'])

/**
 * Select Windows path operations for drive and network paths even on a non-Windows host.
 * @param filePath - Path to interpret.
 * @returns Windows path operations for Windows paths, or the host's operations for other paths.
 */
export function organizerPathApi(filePath: string): typeof win32 {
  return /^[a-z]:[\\/]/iu.test(filePath) || filePath.startsWith('\\\\') || filePath.startsWith('//') ? win32 : path
}

/**
 * Classify system and sensitive paths separately from transient downloads and lock files.
 * @param filePath - Path to evaluate.
 * @returns Skip reason for protected and transient paths, or `undefined` otherwise.
 */
export function classifyRestrictedPath(filePath: string): 'restricted' | 'transient' | undefined {
  const pathApi = organizerPathApi(filePath)
  const normalized = pathApi.normalize(filePath)
  const lower = pathApi.basename(normalized).toLowerCase()
  if (SYSTEM_SKIP_BASENAMES.has(lower) || lower.startsWith('.env') || isSensitiveCredentialPath(normalized)) {
    return 'restricted'
  }
  const ext = extname(lower)
  if (pathApi === win32) {
    const winLower = normalized.toLowerCase()
    const afterDrive = /^[a-z]:/.test(winLower) ? winLower.slice(2) : winLower
    if (afterDrive.includes(':')) {
      return 'restricted'
    }
    if (/^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)(?:\\|$)/.test(winLower)) {
      return 'restricted'
    }
  }
  if (lower.startsWith('~$') || TRANSIENT_FILE_EXTS.has(ext)) return 'transient'
  return undefined
}

/**
 * Probe a path with `lstat`, returning `undefined` on expected missing/inaccessible filesystem
 * errors (`ENOENT`, `ENOTDIR`, `EACCES`, `EPERM`) and warning via `console.warn` on unexpected failures.
 * @param targetPath - Filesystem path to inspect without following symlinks.
 * @param scope - Diagnostic scope label reported when an unexpected `lstat` error occurs.
 * @returns The `Stats` object if the path exists and is readable, otherwise `undefined`.
 */
export async function lstatOptional(
  targetPath: string,
  scope: string,
): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath)
  } catch (error: unknown) {
    reportPetUnexpectedFallback(scope, error, LSTAT_OPTIONAL_CODES)
    return undefined
  }
}

const targetDirMutexTails = new Map<string, Promise<void>>()

/** Normalize a filesystem path into a deduplication key (case-insensitive on Windows). */
export function pathDedupKey(filePath: string): string {
  const norm = normalize(filePath)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

/** Split a filename into its stem and extension (including leading dot when present). */
export function splitNameAndExt(fileName: string): { readonly stem: string; readonly ext: string } {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  return { stem, ext }
}

const NT_OR_UNC_PREFIX_RE = /^(?:\\\\|\/\/|[\\/]\?\?(?:[\\/]|$))/u
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(?:\.|$)/iu

function hasAdsOrReservedSegment(rawPath: string): boolean {
  const afterDrive = /^[a-zA-Z]:/u.test(rawPath) ? rawPath.slice(2) : rawPath
  if (afterDrive.includes(':')) return true
  for (const segment of afterDrive.split(/[\\/]+/u)) {
    if (segment.length > 0 && WINDOWS_RESERVED_NAME_RE.test(segment)) return true
  }
  return false
}

/**
 * Reject Windows UNC (`\\server\share`), forward-slash UNC (`//server/share`),
 * Win32 device namespace (`\\?\...`, `\\.\...`), and NT Object Manager (`\??\...`) prefixes BEFORE normalization.
 */
export function isUncOrDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) return false
  if (NT_OR_UNC_PREFIX_RE.test(trimmed)) return true
  const normalized = normalize(trimmed)
  return NT_OR_UNC_PREFIX_RE.test(normalized)
}

function validateTargetDirectoryPath(
  rawDir: string,
  isRestricted: (candidatePath: string) => boolean,
  allowBareRoot: boolean,
): string {
  const trimmed = rawDir.trim()
  if (trimmed.length === 0) {
    throw new Error('pet: warehouseDir must not be empty')
  }
  if (hasAsciiControl(trimmed) || isUncOrDevicePath(trimmed) || !isAbsolute(trimmed)) {
    throw new Error('pet: invalid warehouseDir path (UNC, device, or relative paths are forbidden)')
  }
  const normalized = normalize(trimmed)
  if (hasAdsOrReservedSegment(trimmed) || hasAdsOrReservedSegment(normalized)) {
    throw new Error('pet: invalid warehouseDir path (NTFS ADS or Windows reserved device name is forbidden)')
  }
  const parsedRoot = normalize(parse(normalized).root)
  if (!allowBareRoot && pathDedupKey(normalized) === pathDedupKey(parsedRoot)) {
    throw new Error('pet: bare drive root warehouseDir is forbidden')
  }
  if (isRestricted(normalized)) {
    throw new Error('pet: restricted or sensitive warehouseDir is forbidden')
  }
  return normalized
}

/**
 * Validate an explicitly supplied custom `warehouseDir`: throws immediately instead of falling back
 * whenever empty, relative, containing control chars, UNC/device-prefixed, or targeting a restricted folder.
 */
export function validateExplicitWarehouseDir(
  rawDir: string,
  isRestricted: (candidatePath: string) => boolean,
): string {
  return validateTargetDirectoryPath(rawDir, isRestricted, false)
}

async function resolveSafeTargetRealPath(
  validated: string,
  isRestricted: (candidatePath: string) => boolean,
): Promise<string> {
  const parsedRoot = normalize(parse(validated).root)
  const remainingSegments: string[] = []
  let probe = validated

  while (true) {
    let existingStat: Awaited<ReturnType<typeof lstat>> | undefined
    try {
      existingStat = await lstat(probe)
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
    }
    if (existingStat !== undefined) {
      if (!existingStat.isDirectory() && !existingStat.isSymbolicLink()) {
        throw new Error('pet: warehouseDir ancestor is not a directory')
      }
      const realAncestor = await realpath(probe)
      if (isUncOrDevicePath(realAncestor)) {
        throw new Error('pet: warehouseDir resolves to forbidden UNC or device target')
      }
      const realStat = await stat(realAncestor)
      if (!realStat.isDirectory()) {
        throw new Error('pet: warehouseDir symlink target is not a directory')
      }
      const resolvedTarget = remainingSegments.length === 0
        ? normalize(realAncestor)
        : normalize(join(realAncestor, ...remainingSegments))
      if (isUncOrDevicePath(resolvedTarget) || isRestricted(resolvedTarget)) {
        throw new Error('pet: warehouseDir resolves into a restricted or sensitive directory')
      }
      return resolvedTarget
    }

    const parent = dirname(probe)
    if (parent === probe || pathDedupKey(probe) === pathDedupKey(parsedRoot)) {
      break
    }
    const base = probe.slice(parent.endsWith('\\') || parent.endsWith('/') ? parent.length : parent.length + 1)
    if (base.length > 0) remainingSegments.unshift(base)
    probe = parent
  }

  return validated
}

/**
 * Walk upward to the nearest existing ancestor of `targetDir`, resolve its canonical `realpath`
 * (closing directory-level Symlink & Windows Junction escapes), reconstruct uncreated child segments,
 * and reject UNC/device, non-directory ancestor conflicts, or restricted/credential targets.
 */
export async function assertSafeWarehouseRealPath(
  targetDir: string,
  isRestricted: (candidatePath: string) => boolean,
): Promise<string> {
  return resolveSafeTargetRealPath(validateExplicitWarehouseDir(targetDir, isRestricted), isRestricted)
}

/**
 * Validate and canonicalize an undo/rollback restore directory, enforcing all symlink/junction,
 * UNC/device, directory-type, and restricted-folder checks while permitting bare local drive roots.
 */
export async function assertSafeRestoreDirRealPath(
  targetDir: string,
  isRestricted: (candidatePath: string) => boolean,
): Promise<string> {
  return resolveSafeTargetRealPath(validateTargetDirectoryPath(targetDir, isRestricted, true), isRestricted)
}

/**
 * Return whether a canonical `realpath`-resolved directory lies strictly inside `rootRealPath`.
 */
export function isRealPathInsideRoot(childRealPath: string, rootRealPath: string): boolean {
  const normRoot = normalize(rootRealPath)
  const normChild = normalize(childRealPath)
  const rootCmp = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot
  const childCmp = process.platform === 'win32' ? normChild.toLowerCase() : normChild
  const rel = relative(rootCmp, childCmp)
  return rel !== ''
    && rel !== '..'
    && !rel.startsWith(`..${sep}`)
    && !rel.startsWith('../')
    && !isAbsolute(rel)
}

/**
 * Validate a category destination subdirectory under `realWarehouseRoot`, resolving any
 * directory symlink/Windows junction and rejecting targets that escape outside `realWarehouseRoot`
 * or resolve into restricted/sensitive directories.
 */
export async function assertSafeCategoryDestDir(
  categoryDir: string,
  realWarehouseRoot: string,
  isRestricted: (candidatePath: string) => boolean,
): Promise<string> {
  const resolvedDestDir = await assertSafeWarehouseRealPath(categoryDir, isRestricted)
  if (!isRealPathInsideRoot(resolvedDestDir, realWarehouseRoot)) {
    throw new Error('pet: category destination resolves outside warehouseDir')
  }
  return resolvedDestDir
}

/**
 * Verify a candidate file's parent directory canonical `realpath` without opening a handle to the file itself
 * (prevents hydrating `FILE_ATTRIBUTE_RECALL_ON_OPEN` Windows cloud placeholders while still blocking
 * directory-level symlinks and Windows junctions pointing into restricted directories).
 */
export async function resolveSafeParentBackedSourcePath(
  candidate: string,
  classifyRestricted: (filePath: string) => 'restricted' | 'transient' | undefined,
): Promise<
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly reason: 'restricted' | 'transient' | 'missing'; readonly detail: string }
> {
  let realParent: string
  try {
    realParent = await realpath(dirname(candidate))
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return { ok: false, reason: 'missing', detail: '文件不存在或无法读取' }
    }
    return { ok: false, reason: 'restricted', detail: '无法解析目标文件所在目录真实路径，已安全跳过' }
  }
  const reconstructed = normalize(join(realParent, basename(candidate)))
  if (isUncOrDevicePath(realParent) || isUncOrDevicePath(reconstructed)) {
    return { ok: false, reason: 'restricted', detail: '安全策略拦截 UNC 或设备路径' }
  }
  const kind = classifyRestricted(reconstructed)
  if (kind === 'restricted') {
    return { ok: false, reason: 'restricted', detail: '安全策略拦截敏感凭据、密钥或系统文件' }
  }
  if (kind === 'transient') {
    return { ok: false, reason: 'transient', detail: '下载中或临时锁文件，跳过整理' }
  }
  return { ok: true, canonicalPath: reconstructed }
}

/**
 * Resolve canonical `realpath` for a candidate regular source file and re-check UNC/device
 * and restricted/transient credential rules against the resolved path (blocks directory Symlinks/Junctions).
 */
export async function resolveSafeSourceRealPath(
  candidate: string,
  classifyRestricted: (filePath: string) => 'restricted' | 'transient' | undefined,
): Promise<
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: 'restricted' | 'transient' | 'missing' | 'not-a-file'; readonly detail: string }
> {
  let resolved: string
  try {
    resolved = await realpath(candidate)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      return { ok: false, reason: 'missing', detail: '文件不存在或无法读取' }
    }
    return { ok: false, reason: 'restricted', detail: '无法解析目标文件真实路径，已安全跳过' }
  }
  if (isUncOrDevicePath(resolved)) {
    return { ok: false, reason: 'restricted', detail: '安全策略拦截 UNC 或设备路径' }
  }
  const kind = classifyRestricted(resolved)
  if (kind === 'restricted') {
    return { ok: false, reason: 'restricted', detail: '安全策略拦截敏感凭据、密钥或系统文件' }
  }
  if (kind === 'transient') {
    return { ok: false, reason: 'transient', detail: '下载中或临时锁文件，跳过整理' }
  }
  const realStat = await lstatOptional(resolved, 'organizer-source-real-stat')
  if (realStat === undefined || !realStat.isFile() || realStat.isSymbolicLink()) {
    return { ok: false, reason: 'not-a-file', detail: '仅支持普通本地文件，不直接移动文件夹或符号链接' }
  }
  return { ok: true, realPath: normalize(resolved) }
}

async function withTargetDirMutex<T>(destDir: string, action: () => Promise<T>): Promise<T> {
  const key = pathDedupKey(destDir)
  const previous = targetDirMutexTails.get(key) ?? Promise.resolve()
  let releaseCurrent!: () => void
  const currentGate = new Promise<void>((resolve) => { releaseCurrent = resolve })
  const nextTail = previous.then(() => currentGate, () => currentGate)
  targetDirMutexTails.set(key, nextTail)
  await Promise.allSettled([previous])
  try {
    return await action()
  } finally {
    releaseCurrent()
    if (targetDirMutexTails.get(key) === nextTail) {
      targetDirMutexTails.delete(key)
    }
  }
}

function candidateDestName(stem: string, ext: string, preferredName: string, idx: number): string {
  if (idx === 1) return preferredName
  if (idx <= 999) return `${stem} (${idx})${ext}`
  return `${stem}-${randomUUID().slice(0, 6)}${ext}`
}

async function copyIntoExclusiveHandle(
  srcPath: string,
  destHandle: Awaited<ReturnType<typeof open>>,
  setHandleTimes?: AtomicSafeMoveFsOps['setHandleTimes'],
  sourceTimes?: { readonly atime?: Date | undefined; readonly mtime?: Date },
): Promise<Pick<Stats, 'atime' | 'mtime'>> {
  const srcHandle = await open(srcPath, 'r')
  try {
    const srcInfo = await srcHandle.stat()
    const atime = sourceTimes?.atime ?? srcInfo.atime
    const mtime = sourceTimes?.mtime ?? srcInfo.mtime
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
    let offset = 0
    while (true) {
      const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, offset)
      if (bytesRead === 0) break
      let written = 0
      while (written < bytesRead) {
        const res = await destHandle.write(chunk, written, bytesRead - written, offset + written)
        if (res.bytesWritten <= 0) {
          throw new Error('File write made zero progress')
        }
        written += res.bytesWritten
      }
      offset += bytesRead
    }
    const destInfo = await destHandle.stat()
    if (srcInfo.size !== destInfo.size) {
      throw new Error('organizer: cross-volume copy size mismatch')
    }
    try {
      await destHandle.datasync()
    } catch (syncError: unknown) {
      reportPetUnexpectedFallback('organizer-cross-volume-datasync', syncError, DATASYNC_FALLBACK_CODES)
    }
    try {
      if (setHandleTimes !== undefined) {
        await setHandleTimes(destHandle, atime, mtime)
      } else {
        await destHandle.utimes(atime, mtime)
      }
    } catch (utimesError: unknown) {
      reportPetUnexpectedFallback('organizer-cross-volume-utimes', utimesError)
    }
    return { atime, mtime }
  } finally {
    await srcHandle.close().catch((error: unknown) => {
      if (!UNLINK_ENOENT_CODES.has(errnoCode(error) ?? '')) {
        throw error
      }
    })
  }
}

async function unlinkBestEffort(filePath: string): Promise<void> {
  try {
    await unlink(filePath)
  } catch (error) {
    if (!UNLINK_ENOENT_CODES.has(errnoCode(error) ?? '')) {
      throw error
    }
  }
}

/**
 * Optional filesystem link primitive override for deterministic cross-volume fallback tests.
 */
export interface AtomicSafeMoveFsOps {
  readonly link?: typeof link
  readonly open?: typeof open
  readonly setHandleTimes?: (handle: Awaited<ReturnType<typeof open>>, atime: Date, mtime: Date) => Promise<void>
}

/**
 * Atomically move `srcPath` into `destDir` without overwriting any existing or concurrently moved file:
 * - Serializes same-directory targets via an in-process mutex.
 * - Uses same-volume `link(src, dest)` + `unlink(src)` retrying with incremented suffix on `EEXIST`.
 * - Falls back cross-volume (`EXDEV` / `ENOTSUP` / etc.) by streaming into an exclusive temporary file
 *   inside `destDir`, verifying copied size, then publishing via non-overwriting `link` or an exclusive file handle
 *   so concurrent writers never clobber an existing target file.
 * @param srcPath - Source file to move.
 * @param destDir - Destination directory.
 * @param preferredName - Desired name before collision handling.
 * @param ops - Optional filesystem overrides for tests.
 * @param sourceAtime - Source access time before reading the file to classify it, if available.
 * @returns Path of the published file.
 */
export async function atomicSafeMoveFile(
  srcPath: string,
  destDir: string,
  preferredName: string,
  ops?: AtomicSafeMoveFsOps,
  sourceAtime?: Date,
): Promise<string> {
  const linkFn = ops?.link ?? link
  const openFn = ops?.open ?? open
  return withTargetDirMutex(destDir, async () => {
    await mkdir(destDir, { recursive: true })
    const { stem, ext } = splitNameAndExt(preferredName)
    let idx = 1
    let crossVolume = false

    while (idx <= 1016) {
      const destPath = join(destDir, candidateDestName(stem, ext, preferredName, idx))
      try {
        await linkFn(srcPath, destPath)
      } catch (error) {
        const code = errnoCode(error) ?? ''
        if (code === 'EEXIST') {
          idx += 1
          continue
        }
        if (SAFE_MOVE_FALLBACK_CODES.has(code)) {
          crossVolume = true
          break
        }
        throw error
      }
      try {
        await unlink(srcPath)
        return destPath
      } catch (unlinkErr) {
        await unlinkBestEffort(destPath)
        throw unlinkErr
      }
    }

    if (!crossVolume) {
      throw new Error('organizer: exhausted non-overwriting destination candidates')
    }

    const tempPath = join(destDir, `.avenlo-tmp-${randomUUID()}.tmp`)
    let tempHandle: Awaited<ReturnType<typeof open>> | undefined
    let tempClosed = false

    try {
      tempHandle = await openFn(tempPath, EXCLUSIVE_COPY_FLAGS)
      const sourceTimes = await copyIntoExclusiveHandle(srcPath, tempHandle, ops?.setHandleTimes, { atime: sourceAtime })
      await tempHandle.close()
      tempClosed = true

      while (idx <= 1032) {
        const destPath = join(destDir, candidateDestName(stem, ext, preferredName, idx))
        try {
          await linkFn(tempPath, destPath)
        } catch (placeErr) {
          const code = errnoCode(placeErr) ?? ''
          if (code === 'EEXIST') {
            idx += 1
            continue
          }
          if (SAFE_MOVE_FALLBACK_CODES.has(code)) {
            let destHandle: Awaited<ReturnType<typeof open>>
            try {
              destHandle = await openFn(destPath, EXCLUSIVE_COPY_FLAGS)
            } catch (openPlaceErr) {
              if (errnoCode(openPlaceErr) === 'EEXIST') {
                idx += 1
                continue
              }
              throw openPlaceErr
            }
            try {
              try {
                await copyIntoExclusiveHandle(tempPath, destHandle, ops?.setHandleTimes, sourceTimes)
              } finally {
                await destHandle.close()
              }
            } catch (copyPlaceErr) {
              await unlinkBestEffort(destPath)
              throw copyPlaceErr
            }
          } else {
            throw placeErr
          }
        }

        await unlinkBestEffort(tempPath)
        try {
          await unlink(srcPath)
          return destPath
        } catch (unlinkErr) {
          await unlinkBestEffort(destPath)
          throw unlinkErr
        }
      }

      throw new Error('organizer: exhausted cross-volume destination candidates')
    } catch (copyErr) {
      if (tempHandle !== undefined && !tempClosed) {
        await tempHandle.close().catch((closeErr: unknown) => {
          if (errnoCode(closeErr) !== 'EBADF') {
            throw closeErr
          }
        })
      }
      await unlinkBestEffort(tempPath)
      throw copyErr
    }
  })
}

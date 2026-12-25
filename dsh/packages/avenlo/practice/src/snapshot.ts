/**
 * Protected workspace snapshotting, 64-bit BigInt inode/hardlink identity capture,
 * cycle-safe baseline symlink/junction scanning, and content-addressed disk spill backup
 * for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/snapshot
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, type BigIntStats, type Dirent } from 'node:fs'
import {
  chmod, lstat, mkdtemp, readdir, readFile, readlink, realpath, rename, rm,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import { canGlobListMatchInsideDir } from './glob-engine.ts'
import {
  cachedLstatSync,
  evaluatePathProtection,
  findMatchingGlob,
  invalidateProtectedInodeCache,
  withPracticeFsProbeCache,
} from './matcher.ts'
import {
  debugPracticeFallback,
  HARD_SKIP_SCAN_DIRS,
  isErrno,
  mapWithConcurrency,
  MAX_PRACTICE_SYNC_READ_BYTES,
  pickDefined,
  TOP_LEVEL_BUILD_OUTPUT_DIRS,
} from './shared.ts'
import { verifyAndRestoreProtectedFiles } from './snapshot-restore.ts'
import {
  collectVerifiedSlotSummaries,
  type CollectVerifiedSlotsOptions,
  type VerifiedSlotSummaryCollection,
} from './snapshot-slots.ts'
import type { PracticeSnapshotDiagnostics } from './types.ts'

export { collectVerifiedSlotSummaries, debugPracticeFallback, verifyAndRestoreProtectedFiles }
export type { CollectVerifiedSlotsOptions, PracticeSnapshotDiagnostics, VerifiedSlotSummaryCollection }

const DEFAULT_MAX_PROTECTED_SNAPSHOT_FILES = 2000
const MAX_KNOWN_PROTECTED_PATHS = 20_000
const DEFAULT_MAX_SNAPSHOT_FILE_BYTES = MAX_PRACTICE_SYNC_READ_BYTES
const DEFAULT_MAX_SNAPSHOT_TOTAL_BYTES = 33_554_432
const SNAPSHOT_IO_CONCURRENCY = 16

/** Baseline metadata, 64-bit inode/link identity, and in-memory or disk-spilled backup for one protected file. */
export interface ProtectedFileSnapshotEntry {
  readonly absPath: string
  readonly bytes: Buffer | undefined
  readonly backupPath?: string
  readonly sha256: string
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly atimeMs: number
  readonly mode: number
  readonly size: number
  readonly dev: bigint
  readonly ino: bigint
  readonly nlink: bigint
}

/** Recorded metadata for a symbolic link or Windows junction inside or spanning a protected path. */
export interface ProtectedSymlinkSnapshotEntry {
  readonly absPath: string
  readonly target: string
  readonly canonicalTarget?: string
  readonly targetInsideRoot?: boolean
  readonly targetIsDirectory?: boolean
}

/** Complete baseline snapshot returned by {@link snapshotProtectedFiles}. */
export interface ProtectedSnapshotResult {
  readonly entries: Map<string, ProtectedFileSnapshotEntry>
  readonly symlinks: Map<string, ProtectedSymlinkSnapshotEntry>
  readonly knownPaths?: ReadonlySet<string>
  readonly knownPathsComplete?: boolean
  readonly maxFiles?: number
  readonly truncated: boolean
  readonly backupDir?: string
  readonly diagnostics: PracticeSnapshotDiagnostics
}

/** Optional budget and cache parameters for {@link snapshotProtectedFiles}. */
export interface SnapshotProtectedFilesOptions {
  readonly captureBytes?: boolean
  readonly previousEntries?: ReadonlyMap<string, ProtectedFileSnapshotEntry>
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
  readonly maxFiles?: number
  readonly ctx?: Context
}

/** Verification and rollback outcome returned by {@link verifyAndRestoreProtectedFiles}. */
export interface ProtectedRestoreVerdict {
  readonly error?: string
  readonly tamperedPaths: readonly string[]
  readonly truncated: boolean
  readonly diagnostics: PracticeSnapshotDiagnostics
}

/**
 * Check whether a directory entry is a workspace top-level (depth 0) build-output directory.
 * @param entryName - Directory basename.
 * @param relDirPosix - Workspace-relative POSIX path of the directory.
 * @returns `true` only at depth 0 for names in {@link TOP_LEVEL_BUILD_OUTPUT_DIRS}.
 */
export function isTopLevelBuildOutputDir(entryName: string, relDirPosix: string): boolean {
  return !relDirPosix.includes('/') && TOP_LEVEL_BUILD_OUTPUT_DIRS.has(entryName.toLowerCase())
}

/**
 * Determine whether a workspace directory should be skipped during practice boundary scanning.
 * `.git` and `node_modules` are always skipped at any depth; build-output directories are only
 * skipped at workspace top-level (depth 0) when no `protectedGlobs` rule can match inside them.
 * Nested source directories such as `src/target` or `src/build` are never skipped as build outputs.
 * @param entryName - Directory basename.
 * @param relDirPosix - Workspace-relative POSIX path of the directory.
 * @param protectedGlobs - Active protected glob patterns.
 * @returns `true` when the directory cannot contain protected files and should not be descended.
 */
export function shouldSkipPracticeScanDir(
  entryName: string,
  relDirPosix: string,
  protectedGlobs: readonly string[],
): boolean {
  if (HARD_SKIP_SCAN_DIRS.has(entryName.toLowerCase())) return true
  return !canGlobListMatchInsideDir(relDirPosix, protectedGlobs)
}

async function readdirOrUndefined(absDir: string, ctx?: Context): Promise<Dirent[] | undefined> {
  try {
    return await readdir(absDir, { withFileTypes: true })
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) {
      debugPracticeFallback(ctx, 'practice: snapshot readdir skipped (%s)', error)
    }
    return undefined
  }
}

export async function lstatBigIntOrUndefined(absPath: string, ctx?: Context): Promise<BigIntStats | undefined> {
  try {
    return await lstat(absPath, { bigint: true })
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ENOTDIR')) {
      debugPracticeFallback(ctx, 'practice: snapshot bigint lstat skipped (%s)', error)
    }
    return undefined
  }
}

export async function readlinkOrUndefined(absPath: string, ctx?: Context): Promise<string | undefined> {
  try {
    return await readlink(absPath)
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) {
      debugPracticeFallback(ctx, 'practice: snapshot readlink skipped (%s)', error)
    }
    return undefined
  }
}

function toSubMs(ms: bigint, ns: bigint): number {
  return Number(ms) + Number(ns % 1_000_000n) / 1_000_000
}

function bigintInodeKey(st: BigIntStats): string {
  return `${String(st.dev)}:${String(st.ino)}`
}

export function isCanonicalInsideRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  const normTarget = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
  if (normTarget === normRoot) return true
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normTarget.startsWith(prefix)
}

export function resolveRelativeInsideRoot(targetAbsPath: string, workspaceRoot: string, canonicalRoot: string): string {
  const resolvedTarget = resolve(targetAbsPath)
  const fromCanonical = relative(canonicalRoot, resolvedTarget)
  if (
    fromCanonical.length > 0
    && !isAbsolute(fromCanonical)
    && fromCanonical !== '..'
    && !fromCanonical.startsWith(`..${sep}`)
  ) {
    return fromCanonical
  }
  const fromLexical = relative(resolve(workspaceRoot), resolvedTarget)
  if (
    fromLexical.length > 0
    && !isAbsolute(fromLexical)
    && fromLexical !== '..'
    && !fromLexical.startsWith(`..${sep}`)
  ) {
    return fromLexical
  }
  throw new Error(`practice: target outside workspace root (${targetAbsPath})`)
}

function sha256File(absPath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(absPath)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('error', rejectHash)
    stream.on('end', () => { resolveHash(hash.digest('hex')) })
  })
}

async function spillToContentAddressedBackup(
  absPath: string,
  ensureBackupDir: () => Promise<string>,
  inFlightBackups: Map<string, Promise<void>>,
  ctx?: Context,
): Promise<{ readonly sha256: string; readonly backupPath: string }> {
  const dir = await ensureBackupDir()
  const stagePath = join(dir, `stage-${randomUUID()}.tmp`)
  const hash = createHash('sha256')
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  try {
    await pipeline(createReadStream(absPath), hasher, createWriteStream(stagePath, { mode: 0o600 }))
    const sha256 = hash.digest('hex')
    const backupPath = join(dir, `${sha256}.bak`)
    const existing = inFlightBackups.get(sha256)
    if (existing !== undefined) {
      await existing
      await rm(stagePath, { force: true })
    } else {
      const commitPromise = rename(stagePath, backupPath)
      inFlightBackups.set(sha256, commitPromise)
      try {
        await commitPromise
      } catch (error: unknown) {
        inFlightBackups.delete(sha256)
        throw error
      }
    }
    return { sha256, backupPath }
  } catch (error: unknown) {
    try {
      await rm(stagePath, { force: true })
    } catch (cleanupErr: unknown) {
      if (!isErrno(cleanupErr, 'ENOENT')) {
        debugPracticeFallback(ctx, 'practice: stage backup cleanup skipped (%s)', cleanupErr)
      }
    }
    throw error
  }
}

/**
 * Snapshot all protected workspace files matching `protectedGlobs` (and not `allowGlobs`),
 * descending safely into in-workspace baseline symlinks/junctions with cycle protection and
 * spilling oversized or >32 MiB budget-overflow files into an isolated `0o700` temp backup directory.
 * @param workspaceRoot - Canonical or resolved workspace root directory.
 * @param protectedGlobs - Active protected glob patterns.
 * @param allowGlobs - Active allowed glob patterns taking precedence over `protectedGlobs`.
 * @param options - Optional capture/cache flags and byte/file budgets.
 * @returns Map of snapshotted file entries, symlinks, truncation flag, and optional temp backup path.
 */
export async function snapshotProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  options: SnapshotProtectedFilesOptions = {},
): Promise<ProtectedSnapshotResult> {
  const captureBytes = options.captureBytes ?? true
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_SNAPSHOT_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_SNAPSHOT_TOTAL_BYTES
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_PROTECTED_SNAPSHOT_FILES
  if (captureBytes) invalidateProtectedInodeCache(workspaceRoot)

  let canonicalRoot: string | undefined
  try {
    canonicalRoot = await realpath(workspaceRoot)
  } catch (error: unknown) {
    if (!isErrno(error, 'ENOENT')) {
      debugPracticeFallback(options.ctx, 'practice: snapshot root realpath skipped (%s)', error)
    }
  }

  const result = new Map<string, ProtectedFileSnapshotEntry>()
  const symlinks = new Map<string, ProtectedSymlinkSnapshotEntry>()
  const resolvedSymlinkMeta = new Map<string, ProtectedSymlinkSnapshotEntry>()
  const candidates: Array<{ readonly relPosix: string; readonly absPath: string }> = []
  const candidateSeen = new Set<string>()
  const symlinkCandidates: Array<{ readonly relPosix: string; readonly absPath: string }> = []
  const knownPaths = new Set<string>()
  const pathScan: { complete: boolean } = { complete: true }
  const recordKnownFilePath = (relPosix: string): void => {
    if (knownPaths.size < MAX_KNOWN_PROTECTED_PATHS) knownPaths.add(relPosix)
    else pathScan.complete = false
  }
  const dirInodeByPath = new Map<string, string>()
  const visitedSymlinkTargets = new Set<string>()
  let dirsVisited = 0
  let lstatCount = 0
  let hashedFiles = 0
  let mtimeCacheHits = 0
  let truncated = false
  let currentLevelDirs: Array<{
    readonly abs: string
    readonly relPrefix: string
    readonly ancestorPaths: readonly string[]
  }> = [{ abs: workspaceRoot, relPrefix: '', ancestorPaths: [canonicalRoot ?? workspaceRoot] }]

  while (currentLevelDirs.length > 0 && pathScan.complete) {
    currentLevelDirs.sort((a, b) => {
      const aBuild = Number(isTopLevelBuildOutputDir(basename(a.abs), a.relPrefix))
      const bBuild = Number(isTopLevelBuildOutputDir(basename(b.abs), b.relPrefix))
      return aBuild - bBuild || a.relPrefix.localeCompare(b.relPrefix)
    })
    dirsVisited += currentLevelDirs.length
    const listedDirs = await mapWithConcurrency(currentLevelDirs, SNAPSHOT_IO_CONCURRENCY, async dirInfo => ({
      dirInfo,
      entries: await readdirOrUndefined(dirInfo.abs, options.ctx),
    }))
    const nextLevelDirs: typeof currentLevelDirs = []
    const pendingSymlinks: Array<{
      readonly absPath: string
      readonly relPosix: string
      readonly ancestorPaths: readonly string[]
      readonly canMatchInside: boolean
      readonly capturedInBudget: boolean
    }> = []

    withPracticeFsProbeCache(() => {
      for (const { dirInfo, entries } of listedDirs) {
        if (entries === undefined) continue
        entries.sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of entries) {
          const fullPath = join(dirInfo.abs, entry.name)
          const relPosix = dirInfo.relPrefix === '' ? entry.name : `${dirInfo.relPrefix}/${entry.name}`
          let isSymlink = entry.isSymbolicLink()
          let isDir = entry.isDirectory()
          let isFile = entry.isFile()
          if (!isSymlink && !isDir && !isFile) {
            lstatCount += 1
            let stats: ReturnType<typeof cachedLstatSync> | undefined
            try {
              stats = cachedLstatSync(fullPath)
            } catch (error: unknown) {
              if (!isErrno(error, 'ENOENT')) {
                debugPracticeFallback(options.ctx, 'practice: snapshot sync lstat skipped (%s)', error)
              }
              stats = undefined
            }
            if (stats === undefined) continue
            isSymlink = stats.isSymbolicLink()
            isDir = stats.isDirectory()
            isFile = stats.isFile()
          }
          if (isSymlink) {
            if (HARD_SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue
            if (findMatchingGlob(relPosix, allowGlobs) !== undefined) continue
            const canMatchInside = canGlobListMatchInsideDir(relPosix, protectedGlobs)
            const inProtectedScope = findMatchingGlob(relPosix, protectedGlobs) !== undefined
              || canMatchInside
              || (/[*?]/u.test(relPosix) && evaluatePathProtection(relPosix, workspaceRoot, protectedGlobs, allowGlobs).protected)
            if (!inProtectedScope) continue
            const withinBudget = !truncated && candidates.length + symlinkCandidates.length < maxFiles
            if (!withinBudget) {
              truncated = true
            } else {
              symlinkCandidates.push({ relPosix, absPath: fullPath })
            }
            if (canonicalRoot !== undefined) {
              pendingSymlinks.push({
                absPath: fullPath,
                relPosix,
                ancestorPaths: dirInfo.ancestorPaths,
                canMatchInside,
                capturedInBudget: withinBudget,
              })
            }
            continue
          }
          if (isDir) {
            if (!shouldSkipPracticeScanDir(entry.name, relPosix, protectedGlobs)) {
              nextLevelDirs.push({
                abs: fullPath,
                relPrefix: relPosix,
                ancestorPaths: [...dirInfo.ancestorPaths, fullPath],
              })
            }
            continue
          }
          if (!isFile || findMatchingGlob(relPosix, allowGlobs) !== undefined) continue
          if (findMatchingGlob(relPosix, protectedGlobs) === undefined && !/[*?]/u.test(relPosix)) continue
          if (!evaluatePathProtection(relPosix, workspaceRoot, protectedGlobs, allowGlobs).protected) continue
          recordKnownFilePath(relPosix)
          if (truncated || candidates.length + symlinkCandidates.length >= maxFiles) {
            truncated = true
            continue
          }
          if (!candidateSeen.has(relPosix)) {
            candidateSeen.add(relPosix)
            candidates.push({ relPosix, absPath: fullPath })
          }
        }
      }
    })

    if (pendingSymlinks.length > 0 && canonicalRoot !== undefined) {
      const verifiedRoot = canonicalRoot
      const inspectedSymlinks = await mapWithConcurrency(pendingSymlinks, SNAPSHOT_IO_CONCURRENCY, async (sym) => {
        const target = await readlinkOrUndefined(sym.absPath, options.ctx)
        if (target === undefined) return undefined
        let realTarget: string | undefined
        try {
          realTarget = await realpath(sym.absPath)
        } catch (error: unknown) {
          if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ELOOP')) {
            debugPracticeFallback(options.ctx, 'practice: symlink target realpath skipped (%s)', error)
          }
        }
        const insideRoot = realTarget !== undefined && isCanonicalInsideRoot(realTarget, verifiedRoot)
        const targetStat = insideRoot && realTarget !== undefined
          ? await lstatBigIntOrUndefined(realTarget, options.ctx)
          : undefined
        return { sym, target, realTarget, insideRoot, targetStat }
      })

      for (const item of inspectedSymlinks) {
        if (item === undefined) continue
        const { sym, target, realTarget, insideRoot, targetStat } = item
        const targetIsDirectory = targetStat?.isDirectory() === true
        if (sym.capturedInBudget) {
          resolvedSymlinkMeta.set(sym.relPosix, {
            absPath: sym.absPath,
            target,
            ...pickDefined({
              canonicalTarget: realTarget,
              targetInsideRoot: insideRoot,
              targetIsDirectory: targetStat === undefined ? undefined : targetIsDirectory,
            }),
          })
        }
        if (!insideRoot || realTarget === undefined || targetStat === undefined) continue
        if (targetIsDirectory && sym.canMatchInside) {
          const targetKey = bigintInodeKey(targetStat)
          let hasCycle = visitedSymlinkTargets.has(targetKey)
          if (!hasCycle) {
            for (const ancPath of sym.ancestorPaths) {
              let ancKey = dirInodeByPath.get(ancPath)
              if (ancKey === undefined) {
                const ancStat = await lstatBigIntOrUndefined(ancPath, options.ctx)
                if (ancStat !== undefined) {
                  ancKey = bigintInodeKey(ancStat)
                  dirInodeByPath.set(ancPath, ancKey)
                }
              }
              if (ancKey === targetKey) {
                hasCycle = true
                break
              }
            }
          }
          if (!hasCycle) {
            visitedSymlinkTargets.add(targetKey)
            nextLevelDirs.push({
              abs: realTarget,
              relPrefix: sym.relPosix,
              ancestorPaths: [...sym.ancestorPaths, realTarget],
            })
          }
        } else if (
          targetStat.isFile()
          && findMatchingGlob(sym.relPosix, protectedGlobs) !== undefined
          && evaluatePathProtection(sym.relPosix, workspaceRoot, protectedGlobs, allowGlobs).protected
        ) {
          recordKnownFilePath(sym.relPosix)
          if (sym.capturedInBudget && !candidateSeen.has(sym.relPosix)) {
            candidateSeen.add(sym.relPosix)
            candidates.push({ relPosix: sym.relPosix, absPath: realTarget })
          }
        }
      }
    }

    currentLevelDirs = nextLevelDirs
  }

  const snapshottedLinks = await mapWithConcurrency(symlinkCandidates, SNAPSHOT_IO_CONCURRENCY, async (candidate) => {
    const preResolved = resolvedSymlinkMeta.get(candidate.relPosix)
    if (preResolved !== undefined) return { relPosix: candidate.relPosix, entry: preResolved }
    const target = await readlinkOrUndefined(candidate.absPath, options.ctx)
    if (target === undefined) return undefined
    return { relPosix: candidate.relPosix, entry: { absPath: candidate.absPath, target } }
  })
  for (const item of snapshottedLinks) {
    if (item !== undefined) symlinks.set(item.relPosix, item.entry)
  }

  let totalBufferedBytes = 0
  let backupDirPath: string | undefined
  let backupDirPromise: Promise<string> | undefined
  const inFlightBackups = new Map<string, Promise<void>>()
  const ensureBackupDir = (): Promise<string> => {
    if (backupDirPromise === undefined) {
      backupDirPromise = (async () => {
        const dir = await mkdtemp(join(tmpdir(), 'avenlo-practice-snap-'))
        backupDirPath = dir
        await chmod(dir, 0o700)
        return dir
      })()
    }
    return backupDirPromise
  }

  const snapshotted = await mapWithConcurrency(candidates, SNAPSHOT_IO_CONCURRENCY, async (candidate) => {
    lstatCount += 1
    const stats = await lstatBigIntOrUndefined(candidate.absPath, options.ctx)
    if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) return undefined
    const mtimeMs = toSubMs(stats.mtimeMs, stats.mtimeNs)
    const ctimeMs = toSubMs(stats.ctimeMs, stats.ctimeNs)
    const atimeMs = toSubMs(stats.atimeMs, stats.atimeNs)
    const mode = Number(stats.mode)
    const size = Number(stats.size)
    const prev = !captureBytes ? options.previousEntries?.get(candidate.relPosix) : undefined
    if (
      prev !== undefined
      && mtimeMs === prev.mtimeMs
      && ctimeMs === prev.ctimeMs
      && size === prev.size
      && mode === prev.mode
      && stats.dev === prev.dev
      && stats.ino === prev.ino
      && stats.nlink === prev.nlink
    ) {
      mtimeCacheHits += 1
      return {
        relPosix: candidate.relPosix,
        entry: {
          absPath: candidate.absPath,
          bytes: undefined,
          sha256: prev.sha256,
          mtimeMs,
          ctimeMs,
          atimeMs,
          mode,
          size,
          dev: stats.dev,
          ino: stats.ino,
          nlink: stats.nlink,
        },
      }
    }
    let reservedBytes = 0
    try {
      let bytes: Buffer | undefined
      let backupPath: string | undefined
      let sha256: string
      if (captureBytes && size <= maxFileBytes && totalBufferedBytes + size <= maxTotalBytes) {
        reservedBytes = size
        totalBufferedBytes += reservedBytes
        hashedFiles += 1
        bytes = await readFile(candidate.absPath)
        sha256 = createHash('sha256').update(bytes).digest('hex')
      } else if (captureBytes) {
        hashedFiles += 1
        const spilled = await spillToContentAddressedBackup(candidate.absPath, ensureBackupDir, inFlightBackups, options.ctx)
        sha256 = spilled.sha256
        backupPath = spilled.backupPath
      } else {
        hashedFiles += 1
        sha256 = await sha256File(candidate.absPath)
      }
      return {
        relPosix: candidate.relPosix,
        entry: {
          absPath: candidate.absPath,
          bytes,
          ...pickDefined({ backupPath }),
          sha256,
          mtimeMs,
          ctimeMs,
          atimeMs,
          mode,
          size,
          dev: stats.dev,
          ino: stats.ino,
          nlink: stats.nlink,
        },
      }
    } catch (error: unknown) {
      if (reservedBytes > 0) totalBufferedBytes = Math.max(0, totalBufferedBytes - reservedBytes)
      debugPracticeFallback(options.ctx, 'practice: file snapshot failed (%s)', error)
      return undefined
    }
  })

  if (backupDirPromise !== undefined) {
    try {
      backupDirPath = await backupDirPromise
    } catch (error: unknown) {
      debugPracticeFallback(options.ctx, 'practice: temp backup dir creation failed (%s)', error)
      if (backupDirPath !== undefined) {
        const failedDir = backupDirPath
        backupDirPath = undefined
        try {
          await rm(failedDir, { recursive: true, force: true })
        } catch (cleanupErr: unknown) {
          debugPracticeFallback(options.ctx, 'practice: failed temp backup dir cleanup skipped (%s)', cleanupErr)
        }
      }
    }
  }

  for (const item of snapshotted) {
    if (item !== undefined) result.set(item.relPosix, item.entry)
  }
  const diagnostics: PracticeSnapshotDiagnostics = { dirsVisited, lstatCount, hashedFiles, mtimeCacheHits }
  return {
    entries: result,
    symlinks,
    knownPaths,
    knownPathsComplete: pathScan.complete,
    maxFiles,
    truncated,
    diagnostics,
    ...pickDefined({ backupDir: backupDirPath }),
  }
}

/**
 * Remove the temporary content-addressed backup directory created for a {@link ProtectedSnapshotResult}.
 * @param snapshot - Baseline snapshot whose temporary backup directory should be cleaned up.
 * @param ctx - Optional owning Cordis context for debug fallback logging.
 */
export async function disposeProtectedSnapshot(snapshot: ProtectedSnapshotResult, ctx?: Context): Promise<void> {
  if (snapshot.backupDir === undefined) return
  try {
    await rm(snapshot.backupDir, { recursive: true, force: true })
  } catch (error: unknown) {
    debugPracticeFallback(ctx, 'practice: snapshot temp backup cleanup failed (%s)', error)
  }
}

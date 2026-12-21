/**
 * Post-test protected workspace tamper verification, 64-bit BigInt inode/hardlink rollback,
 * safe hardlink-aware unlink (never mutating shared `0o444` outside inodes), and honest baseline
 * in-workspace symlink/junction restoration for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/snapshot-restore
 */

import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  chmod, mkdir, readdir, realpath, rename, rm, rmdir, symlink, unlink, utimes, writeFile,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { Context } from '@deepseek-ai/cordis'
import { canGlobListMatchInsideDir } from './glob-engine.ts'
import { findMatchingGlob, invalidateProtectedInodeCache } from './matcher.ts'
import { debugPracticeFallback, isErrno, pickDefined } from './shared.ts'
import {
  isCanonicalInsideRoot,
  lstatBigIntOrUndefined,
  readlinkOrUndefined,
  resolveRelativeInsideRoot,
  snapshotProtectedFiles,
  type ProtectedFileSnapshotEntry,
  type ProtectedRestoreVerdict,
  type ProtectedSnapshotResult,
  type ProtectedSymlinkSnapshotEntry,
} from './snapshot.ts'

function pathDepth(relPosix: string): number {
  let depth = 0
  for (let i = 0; i < relPosix.length; i += 1) {
    if (relPosix.charCodeAt(i) === 47) depth += 1
  }
  return depth
}

async function removeSymbolicLinkOnly(absPath: string): Promise<void> {
  try {
    await unlink(absPath)
  } catch (unlinkErr: unknown) {
    if (isErrno(unlinkErr, 'ENOENT')) return
    if (isErrno(unlinkErr, 'EPERM') || isErrno(unlinkErr, 'EISDIR') || isErrno(unlinkErr, 'EACCES')) {
      try {
        await rmdir(absPath)
      } catch (rmdirErr: unknown) {
        if (isErrno(rmdirErr, 'ENOENT')) return
        throw rmdirErr
      }
      return
    }
    throw unlinkErr
  }
}

async function removePathSafely(absPath: string, ctx?: Context): Promise<void> {
  const st = await lstatBigIntOrUndefined(absPath, ctx)
  if (st === undefined) return
  if (st.isSymbolicLink()) {
    await removeSymbolicLinkOnly(absPath)
    return
  }
  if (st.isDirectory()) {
    try {
      const children = await readdir(absPath, { withFileTypes: true })
      for (const child of children) {
        await removePathSafely(join(absPath, child.name), ctx)
      }
    } catch (error: unknown) {
      if (!isErrno(error, 'ENOENT')) {
        debugPracticeFallback(ctx, 'practice: removePathSafely readdir skipped (%s)', error)
      }
    }
    await rmdir(absPath)
    return
  }
  if (st.nlink <= 1n) {
    try {
      await chmod(absPath, 0o666)
    } catch (chmodErr: unknown) {
      debugPracticeFallback(ctx, 'practice: pre-unlink chmod skipped (%s)', chmodErr)
    }
  }
  await unlink(absPath)
}

async function removeUnauthorizedAddition(
  canonicalRoot: string,
  workspaceRoot: string,
  relPosix: string,
  knownAbsPath: string | undefined,
  ctx?: Context,
): Promise<void> {
  const rawSegments = knownAbsPath !== undefined
    ? resolveRelativeInsideRoot(knownAbsPath, workspaceRoot, canonicalRoot).split(sep)
    : relPosix.split('/')
  const segments = rawSegments.filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
  const leafName = segments.at(-1)
  if (leafName === undefined) return
  let currentDir = canonicalRoot
  for (const seg of segments.slice(0, -1)) {
    currentDir = join(currentDir, seg)
    const segStat = await lstatBigIntOrUndefined(currentDir, ctx)
    if (segStat === undefined || segStat.isSymbolicLink() || !segStat.isDirectory()) return
  }
  const canonicalParent = await realpath(currentDir)
  if (!isCanonicalInsideRoot(canonicalParent, canonicalRoot)) {
    throw new Error(`practice: addition parent escaped workspace root (${currentDir})`)
  }
  const targetPath = join(canonicalParent, leafName)
  const leafStat = await lstatBigIntOrUndefined(targetPath, ctx)
  if (leafStat === undefined) return
  if (leafStat.isSymbolicLink()) {
    await removeSymbolicLinkOnly(targetPath)
    return
  }
  if (!leafStat.isDirectory()) {
    if (leafStat.nlink <= 1n) {
      try {
        await chmod(targetPath, 0o666)
      } catch (chmodErr: unknown) {
        debugPracticeFallback(ctx, 'practice: pre-unlink chmod skipped (%s)', chmodErr)
      }
    }
    await unlink(targetPath)
  }
}

async function ensureCanonicalRealDir(
  canonicalRoot: string,
  relSegments: readonly string[],
  tamperedSet?: Set<string>,
  ctx?: Context,
): Promise<string> {
  let currentDir = canonicalRoot
  const walked: string[] = []
  for (const seg of relSegments) {
    walked.push(seg)
    currentDir = join(currentDir, seg)
    const segStat = await lstatBigIntOrUndefined(currentDir, ctx)
    if (segStat === undefined) {
      await mkdir(currentDir)
    } else if (segStat.isSymbolicLink()) {
      tamperedSet?.add(walked.join('/'))
      await removeSymbolicLinkOnly(currentDir)
      await mkdir(currentDir)
    } else if (!segStat.isDirectory()) {
      tamperedSet?.add(walked.join('/'))
      await removePathSafely(currentDir, ctx)
      await mkdir(currentDir)
    }
  }
  const canonicalDir = await realpath(currentDir)
  if (!isCanonicalInsideRoot(canonicalDir, canonicalRoot)) {
    throw new Error(`practice: directory escaped workspace root (${currentDir})`)
  }
  return canonicalDir
}

async function restoreProtectedSymlink(
  baseLink: ProtectedSymlinkSnapshotEntry,
  workspaceRoot: string,
  canonicalRoot: string,
  tamperedSet: Set<string>,
  ctx?: Context,
): Promise<boolean> {
  if (
    baseLink.targetInsideRoot !== true
    || baseLink.canonicalTarget === undefined
    || !isCanonicalInsideRoot(baseLink.canonicalTarget, canonicalRoot)
  ) {
    return false
  }
  const linkRelNative = resolveRelativeInsideRoot(baseLink.absPath, workspaceRoot, canonicalRoot)
  const linkSegs = linkRelNative.split(sep).filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
  const leafName = linkSegs.at(-1)
  if (leafName === undefined) return false

  if (baseLink.targetIsDirectory === true) {
    const targetRelNative = relative(canonicalRoot, resolve(baseLink.canonicalTarget))
    if (isAbsolute(targetRelNative) || targetRelNative === '..' || targetRelNative.startsWith(`..${sep}`)) {
      return false
    }
    const targetSegs = targetRelNative.split(sep).filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
    await ensureCanonicalRealDir(canonicalRoot, targetSegs, tamperedSet, ctx)
  } else {
    const liveTargetStat = await lstatBigIntOrUndefined(baseLink.canonicalTarget, ctx)
    if (liveTargetStat === undefined || liveTargetStat.isSymbolicLink()) return false
    const liveTargetReal = await realpath(baseLink.canonicalTarget)
    if (!isCanonicalInsideRoot(liveTargetReal, canonicalRoot)) return false
  }

  const canonicalParent = await ensureCanonicalRealDir(canonicalRoot, linkSegs.slice(0, -1), tamperedSet, ctx)
  const linkAbsPath = join(canonicalParent, leafName)
  const existing = await lstatBigIntOrUndefined(linkAbsPath, ctx)
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      const existingTarget = await readlinkOrUndefined(linkAbsPath, ctx)
      if (existingTarget === baseLink.target) return true
      await removeSymbolicLinkOnly(linkAbsPath)
    } else {
      await removePathSafely(linkAbsPath, ctx)
    }
  }

  const winLinkType = process.platform === 'win32'
    ? (baseLink.targetIsDirectory === true ? 'junction' : 'file')
    : undefined
  await symlink(baseLink.target, linkAbsPath, winLinkType)
  const verifyReal = await realpath(linkAbsPath)
  if (!isCanonicalInsideRoot(verifyReal, canonicalRoot)) {
    await removeSymbolicLinkOnly(linkAbsPath)
    return false
  }
  return true
}

async function atomicRestoreProtectedFile(
  baseline: ProtectedFileSnapshotEntry,
  workspaceRoot: string,
  canonicalRoot: string,
  ctx?: Context,
): Promise<boolean> {
  if (baseline.bytes === undefined && baseline.backupPath === undefined) return false
  const relNative = resolveRelativeInsideRoot(baseline.absPath, workspaceRoot, canonicalRoot)
  const segments = relNative.split(sep).filter(seg => seg.length > 0 && seg !== '.' && seg !== '..')
  const leafName = segments.at(-1)
  if (leafName === undefined) return false

  const canonicalParent = await ensureCanonicalRealDir(canonicalRoot, segments.slice(0, -1), undefined, ctx)
  const targetPath = join(canonicalParent, leafName)
  const tmpRestorePath = join(canonicalParent, `.avenlo-practice-restore-${randomUUID()}.tmp`)

  try {
    if (baseline.bytes !== undefined) {
      await writeFile(tmpRestorePath, baseline.bytes, { mode: 0o600 })
    } else if (baseline.backupPath !== undefined) {
      await pipeline(createReadStream(baseline.backupPath), createWriteStream(tmpRestorePath, { mode: 0o600 }))
    }
    try {
      await utimes(tmpRestorePath, baseline.atimeMs / 1000, baseline.mtimeMs / 1000)
    } catch (utimesErr: unknown) {
      debugPracticeFallback(ctx, 'practice: restore utimes skipped (%s)', utimesErr)
    }
    try {
      await chmod(tmpRestorePath, baseline.mode & 0o777)
    } catch (modeErr: unknown) {
      debugPracticeFallback(ctx, 'practice: restore chmod skipped (%s)', modeErr)
    }

    const existing = await lstatBigIntOrUndefined(targetPath, ctx)
    if (existing?.isSymbolicLink() === true) {
      await removeSymbolicLinkOnly(targetPath)
    } else if (existing?.isDirectory() === true) {
      await removePathSafely(targetPath, ctx)
    } else if (existing !== undefined) {
      if (existing.nlink > 1n) {
        await unlink(targetPath)
      } else if (existing.dev !== baseline.dev || existing.ino !== baseline.ino) {
        try {
          await chmod(targetPath, 0o666)
        } catch (chmodErr: unknown) {
          debugPracticeFallback(ctx, 'practice: pre-unlink chmod skipped (%s)', chmodErr)
        }
        await unlink(targetPath)
      } else {
        try {
          await chmod(targetPath, 0o666)
        } catch (chmodErr: unknown) {
          debugPracticeFallback(ctx, 'practice: pre-restore chmod skipped (%s)', chmodErr)
        }
      }
    }

    await rename(tmpRestorePath, targetPath)
    return true
  } catch (error: unknown) {
    try {
      await rm(tmpRestorePath, { force: true })
    } catch (cleanupErr: unknown) {
      if (!isErrno(cleanupErr, 'ENOENT')) {
        debugPracticeFallback(ctx, 'practice: temp restore cleanup skipped (%s)', cleanupErr)
      }
    }
    throw error
  }
}

/**
 * Re-scan protected files after test execution, checking 64-bit `(dev, ino, nlink)`, SHA-256, mode,
 * and baseline symlinks/junctions; safely removes unauthorized additions and atomically restores
 * baseline files without mutating shared hardlink permissions.
 * @param workspaceRoot - Workspace root directory.
 * @param protectedGlobs - Active protected glob patterns.
 * @param allowGlobs - Active allowed glob patterns.
 * @param before - Pre-test baseline snapshot.
 * @param ctx - Optional owning Cordis context.
 * @returns Structured restore verdict naming any tampered paths, diagnostics, and honest restore status.
 */
export async function verifyAndRestoreProtectedFiles(
  workspaceRoot: string,
  protectedGlobs: readonly string[],
  allowGlobs: readonly string[],
  before: ProtectedSnapshotResult,
  ctx?: Context,
): Promise<ProtectedRestoreVerdict> {
  const tamperedSet = new Set<string>()
  let hasUnrestoredTamper = false
  let canonicalRoot: string | undefined
  try {
    canonicalRoot = await realpath(workspaceRoot)
  } catch (error: unknown) {
    hasUnrestoredTamper = true
    debugPracticeFallback(ctx, 'practice: workspace realpath failed during restore (%s)', error)
  }

  const deferredSymlinkRestores: Array<readonly [string, ProtectedSymlinkSnapshotEntry]> = []
  for (const [relPath, baseLink] of before.symlinks) {
    if (findMatchingGlob(relPath, protectedGlobs) === undefined && !canGlobListMatchInsideDir(relPath, protectedGlobs)) {
      continue
    }
    const curStat = await lstatBigIntOrUndefined(baseLink.absPath, ctx)
    const curTarget = curStat?.isSymbolicLink() === true ? await readlinkOrUndefined(baseLink.absPath, ctx) : undefined
    if (curTarget === baseLink.target) continue
    tamperedSet.add(relPath)
    if (canonicalRoot !== undefined && baseLink.targetInsideRoot === true && baseLink.targetIsDirectory === true) {
      try {
        const restored = await restoreProtectedSymlink(baseLink, workspaceRoot, canonicalRoot, tamperedSet, ctx)
        if (!restored) hasUnrestoredTamper = true
      } catch (error: unknown) {
        hasUnrestoredTamper = true
        debugPracticeFallback(ctx, 'practice: baseline directory symlink restore failed (%s)', error)
      }
    } else {
      deferredSymlinkRestores.push([relPath, baseLink])
    }
  }

  const after = await snapshotProtectedFiles(workspaceRoot, protectedGlobs, allowGlobs, {
    captureBytes: false,
    previousEntries: before.entries,
    ...pickDefined({ ctx, maxFiles: before.maxFiles }),
  })

  const baselineKnownFiles = before.knownPaths ?? new Set(before.entries.keys())
  const afterKnownFiles = after.knownPaths ?? new Set(after.entries.keys())
  const unauthorizedAdditions = new Map<string, string | undefined>()
  for (const relPath of afterKnownFiles) {
    if (baselineKnownFiles.has(relPath) || before.entries.has(relPath)) continue
    tamperedSet.add(relPath)
    unauthorizedAdditions.set(relPath, after.entries.get(relPath)?.absPath)
  }
  for (const [relPath, linkEntry] of after.symlinks) {
    if (before.symlinks.get(relPath)?.target === linkEntry.target) continue
    tamperedSet.add(relPath)
    unauthorizedAdditions.set(relPath, linkEntry.absPath)
  }

  const canCleanAdditions = (before.knownPathsComplete ?? !before.truncated) && canonicalRoot !== undefined
  if (canCleanAdditions && canonicalRoot !== undefined && unauthorizedAdditions.size > 0) {
    const orderedAdditions = [...unauthorizedAdditions.keys()].sort(
      (a, b) => pathDepth(b) - pathDepth(a) || b.localeCompare(a),
    )
    for (const relPath of orderedAdditions) {
      try {
        await removeUnauthorizedAddition(canonicalRoot, workspaceRoot, relPath, unauthorizedAdditions.get(relPath), ctx)
      } catch (error: unknown) {
        hasUnrestoredTamper = true
        debugPracticeFallback(ctx, 'practice: unauthorized protected addition cleanup failed (%s)', error)
      }
    }
  } else if (!canCleanAdditions && unauthorizedAdditions.size > 0) {
    hasUnrestoredTamper = true
  }

  const protectedLinkCountByInode = new Map<string, number>()
  for (const entry of before.entries.values()) {
    const inodeKey = `${String(entry.dev)}:${String(entry.ino)}`
    protectedLinkCountByInode.set(inodeKey, (protectedLinkCountByInode.get(inodeKey) ?? 0) + 1)
  }
  const restoredRealTargets = new Set<string>()
  for (const [relPath, baseline] of before.entries) {
    const current = after.entries.get(relPath)
    const expectedProtectedLinks = BigInt(protectedLinkCountByInode.get(`${String(baseline.dev)}:${String(baseline.ino)}`) ?? 1)
    if (
      current !== undefined
      && current.sha256 === baseline.sha256
      && current.dev === baseline.dev
      && current.ino === baseline.ino
      && current.nlink === baseline.nlink
      && current.nlink <= expectedProtectedLinks
      && (current.mode & 0o777) === (baseline.mode & 0o777)
    ) {
      continue
    }
    tamperedSet.add(relPath)
    if (canonicalRoot === undefined) {
      hasUnrestoredTamper = true
      continue
    }
    const targetKey = process.platform === 'win32'
      ? resolve(baseline.absPath).toLowerCase()
      : resolve(baseline.absPath)
    if (restoredRealTargets.has(targetKey)) continue
    try {
      const restored = await atomicRestoreProtectedFile(baseline, workspaceRoot, canonicalRoot, ctx)
      if (restored) restoredRealTargets.add(targetKey)
      else hasUnrestoredTamper = true
    } catch (error: unknown) {
      hasUnrestoredTamper = true
      debugPracticeFallback(ctx, 'practice: protected file restore failed (%s)', error)
    }
  }

  for (const [_relPath, baseLink] of deferredSymlinkRestores) {
    if (canonicalRoot === undefined) {
      hasUnrestoredTamper = true
      continue
    }
    try {
      const restored = await restoreProtectedSymlink(baseLink, workspaceRoot, canonicalRoot, tamperedSet, ctx)
      if (!restored) hasUnrestoredTamper = true
    } catch (error: unknown) {
      hasUnrestoredTamper = true
      debugPracticeFallback(ctx, 'practice: deferred baseline symlink restore failed (%s)', error)
    }
  }

  invalidateProtectedInodeCache(workspaceRoot)

  const tampered = [...tamperedSet]
  if (tampered.length === 0 && !after.truncated) {
    return { tamperedPaths: [], truncated: false, diagnostics: after.diagnostics }
  }
  if (tampered.length === 0) {
    return {
      error: 'practice: 受保护文件数超过快照上限，已拒绝信任本次测试执行状态。',
      tamperedPaths: [],
      truncated: true,
      diagnostics: after.diagnostics,
    }
  }
  return {
    error: hasUnrestoredTamper
      ? `practice: 测试命令执行期间检测到受保护核心文件被篡改（部分文件未能自动覆盖还原：${tampered.join(', ')}）。`
      : `practice: 测试命令执行期间检测到受保护核心文件被篡改并已自动还原（${tampered.join(', ')}）。`,
    tamperedPaths: tampered,
    truncated: after.truncated,
    diagnostics: after.diagnostics,
  }
}

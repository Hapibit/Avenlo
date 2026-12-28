/**
 * Safe local NapCat package (.zip) and extracted directory import pipeline.
 * Blocks Windows NT/Win32 device prefixes, UNC paths, NTFS ADS (`:`), trailing dots/spaces,
 * reserved device names, symlinks (pre- and post-extraction), ZIP bombs, invalid ZIP magic/CD,
 * and zip-slip traversal before writing into a unique staging folder inside `managedRoot`.
 *
 * @module packages/avenlo/qq/src/napcat-local-import.ts
 */

import { randomBytes } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { extractZip, listZipEntries, type RunExecFn } from './napcat-installer.ts'
import {
  assertInside,
  chmodBestEffort,
  ensureNapcatTokens,
  locateNapcatDir,
  NapCatInstallError,
  safeVersionDirName,
  versionFromDirName,
  writeJsonAtomic,
} from './napcat-provisioner-helpers.ts'
import {
  assertNoUnsafePathSegments,
  assertSafeZipEntriesStrict,
  inspectZipCentralDirectory,
  MAX_LOCAL_COPY_DEPTH,
  MAX_LOCAL_COPY_FILES,
  MAX_LOCAL_UNCOMPRESSED_BYTES,
  verifyExtractedTreeSafe,
} from './napcat-zip-guard.ts'
import {
  isSameOrParentPath,
  removeDirBestEffort,
  stripOuterQuotes,
  WINDOWS_RESERVED_DEVICE_RE,
} from './qq-shared-utils.ts'

export { inspectZipCentralDirectory, verifyExtractedTreeSafe } from './napcat-zip-guard.ts'

const WINDOWS_DEVICE_OR_UNC_PREFIX_RE = /^(?:[\\/]{2}|[\\/][?]{2}[\\/]|[\\/][?][\\/])/u
const MAX_LOCAL_ZIP_BYTES = 512 * 1024 * 1024
const LOCAL_COPY_CONCURRENCY = 8

/** Input options for `runNapcatLocalImport`. */
export interface NapCatLocalImportInput {
  readonly sourcePath: string
  readonly managedRoot: string
  readonly manifestPath: string
  readonly platform: string
  readonly runExec: RunExecFn
  readonly now: () => number
  readonly webuiPortStart?: number | undefined
  readonly onebotPortStart?: number | undefined
  readonly signal?: AbortSignal | undefined
}

/** Result metadata emitted after a local NapCat package or directory import succeeds. */
export interface NapCatLocalImportResult {
  readonly sourceKind: 'zip' | 'directory'
  readonly version: string
  readonly installDir: string
  readonly versionDir: string
  readonly asset: string
}

/**
 * Validate and normalize a user-supplied local NapCat `.zip` or directory path.
 * Rejects empty input, control bytes, Windows NT/Win32 device prefixes (`\\?\`, `\\.\`, `\??\`, `/??/`),
 * UNC network paths, NTFS ADS (`:`), trailing dots/spaces, relative paths, `..` traversal, and reserved device names.
 * @param rawPath - Raw local file or directory path entered by the owner.
 * @returns Normalized resolved local filesystem path.
 */
export function validateLocalNapCatSourcePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new NapCatInstallError('请输入本地 NapCat 安装包（.zip）或解压目录路径', {
      stage: 'prepare',
      code: 'LOCAL_PATH_EMPTY',
    })
  }
  if (/[\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new NapCatInstallError('本地路径包含非法控制字符', {
      stage: 'prepare',
      code: 'LOCAL_PATH_UNSAFE',
    })
  }
  const unquoted = stripOuterQuotes(trimmed, 'shell')
  if (!unquoted) {
    throw new NapCatInstallError('请输入本地 NapCat 安装包（.zip）或解压目录路径', {
      stage: 'prepare',
      code: 'LOCAL_PATH_EMPTY',
    })
  }
  if (WINDOWS_DEVICE_OR_UNC_PREFIX_RE.test(trimmed) || WINDOWS_DEVICE_OR_UNC_PREFIX_RE.test(unquoted)) {
    throw new NapCatInstallError('不允许使用 Windows 设备路径（如 \\\\?\\、\\\\.\\、\\??\\、/??/）或网络共享路径', {
      stage: 'prepare',
      code: 'LOCAL_PATH_UNSAFE',
    })
  }
  assertNoUnsafePathSegments(unquoted)
  const isWinDriveAbs = /^[A-Za-z]:[\\/]/u.test(unquoted)
  if (!isAbsolute(unquoted) && !isWinDriveAbs) {
    throw new NapCatInstallError('请输入本地绝对路径（如 D:\\NapCat\\NapCat.Shell.zip）', {
      stage: 'prepare',
      code: 'LOCAL_PATH_UNSAFE',
    })
  }
  return resolvePath(unquoted)
}

/**
 * Strictly verify that `filePath` is a non-empty ZIP archive with local file header magic `50 4B 03 04`.
 * @param filePath - Validated local file path.
 */
export function validateLocalZipMagicStrict(filePath: string): void {
  const st = statSync(filePath)
  if (st.size < 4 || st.size > MAX_LOCAL_ZIP_BYTES) {
    throw new NapCatInstallError('本地压缩包体积不合法（需为非空且不超过 512 MB 的 ZIP 文件）', {
      stage: 'prepare',
      code: 'INVALID_ZIP_MAGIC',
      targetDir: filePath,
    })
  }
  let fd = 0
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(4)
    const bytesRead = readSync(fd, head, 0, 4, 0)
    const ok = bytesRead === 4
      && head[0] === 0x50
      && head[1] === 0x4b
      && head[2] === 0x03
      && head[3] === 0x04
    if (!ok) {
      throw new NapCatInstallError('所选文件不是有效的 ZIP 压缩包（文件头校验失败）', {
        stage: 'prepare',
        code: 'INVALID_ZIP_MAGIC',
        targetDir: filePath,
      })
    }
  } finally {
    if (fd) closeSync(fd)
  }
}

function assertNotAborted(signal?: AbortSignal, targetDir?: string): void {
  if (signal?.aborted) {
    throw new NapCatInstallError('用户取消了安装', {
      stage: 'extract',
      code: 'INSTALL_CANCELLED',
      targetDir,
      cause: signal.reason,
    })
  }
}

function assertSafeLocalEntryName(name: string, curSrc: string): void {
  if (
    !name || name === '.' || name === '..'
    || name.includes(':') || /[. ]$/u.test(name)
    || WINDOWS_RESERVED_DEVICE_RE.test(name)
  ) {
    throw new NapCatInstallError(`本地目录包含非法文件名：${name}`, {
      stage: 'extract',
      code: 'LOCAL_PATH_UNSAFE',
      targetDir: curSrc,
    })
  }
}

async function copyDirectorySafely(
  srcDir: string,
  destDir: string,
  destRoot: string,
  signal?: AbortSignal,
): Promise<void> {
  let copiedFiles = 0
  let copiedBytes = 0
  const filesToCopy: Array<{ readonly src: string; readonly dest: string }> = []
  const dirQueue: Array<{ readonly src: string; readonly dest: string; readonly depth: number }> = [
    { src: srcDir, dest: destDir, depth: 0 },
  ]

  while (dirQueue.length > 0) {
    const cur = dirQueue.shift()
    if (!cur) break
    assertNotAborted(signal, cur.src)
    if (cur.depth > MAX_LOCAL_COPY_DEPTH) {
      throw new NapCatInstallError('本地目录层级过深，拒绝导入', {
        stage: 'extract',
        code: 'ZIP_BOMB_LIMIT',
        targetDir: cur.src,
      })
    }
    assertInside(destRoot, cur.dest)
    await mkdir(cur.dest, { recursive: true })
    const entries = await readdir(cur.src, { withFileTypes: true })
    for (let i = 0; i < entries.length; i += LOCAL_COPY_CONCURRENCY) {
      assertNotAborted(signal, cur.src)
      const chunk = entries.slice(i, i + LOCAL_COPY_CONCURRENCY)
      const prepared = chunk.map((entry) => {
        const name = entry.name
        assertSafeLocalEntryName(name, cur.src)
        const nextSrc = join(cur.src, name)
        const nextDest = join(cur.dest, name)
        assertInside(destRoot, nextDest)
        return { name, nextSrc, nextDest }
      })
      const stats = await Promise.all(prepared.map(item => lstat(item.nextSrc)))
      for (let j = 0; j < prepared.length; j += 1) {
        const item = prepared[j]
        const lst = stats[j]
        if (!item || !lst) continue
        if (lst.isSymbolicLink()) {
          throw new NapCatInstallError(`本地目录包含符号链接，出于安全原因拒绝导入：${item.name}`, {
            stage: 'extract',
            code: 'UNSAFE_SYMLINK',
            targetDir: item.nextSrc,
          })
        }
        if (lst.isDirectory()) {
          dirQueue.push({ src: item.nextSrc, dest: item.nextDest, depth: cur.depth + 1 })
        } else if (lst.isFile()) {
          copiedFiles += 1
          copiedBytes += lst.size
          if (copiedFiles > MAX_LOCAL_COPY_FILES || copiedBytes > MAX_LOCAL_UNCOMPRESSED_BYTES) {
            throw new NapCatInstallError('本地目录文件数量或体积超出安全上限，拒绝导入', {
              stage: 'extract',
              code: 'ZIP_BOMB_LIMIT',
              targetDir: cur.src,
            })
          }
          filesToCopy.push({ src: item.nextSrc, dest: item.nextDest })
        }
      }
    }
  }

  if (filesToCopy.length === 0) return
  let nextIdx = 0
  const copyState: { firstError: Error | null } = { firstError: null }
  const recordError = (err: unknown): void => {
    if (copyState.firstError === null) {
      copyState.firstError = err instanceof Error ? err : new Error(String(err))
    }
  }
  const worker = async (): Promise<void> => {
    while (copyState.firstError === null) {
      if (signal?.aborted) {
        recordError(new NapCatInstallError('用户取消了安装', {
          stage: 'extract',
          code: 'INSTALL_CANCELLED',
          targetDir: destDir,
          cause: signal.reason,
        }))
        return
      }
      const idx = nextIdx
      if (idx >= filesToCopy.length) return
      nextIdx += 1
      const file = filesToCopy[idx]
      if (!file) return
      try {
        await copyFile(file.src, file.dest)
      } catch (err) {
        recordError(err)
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LOCAL_COPY_CONCURRENCY, filesToCopy.length) }, () => worker()))
  if (copyState.firstError !== null) throw copyState.firstError
}

/**
 * Import a local NapCat `.zip` package or already-extracted NapCat directory into a unique
 * staging folder inside `managedRoot`, verifying pre- & post-extraction security invariants
 * and writing loopback-only WebUI / OneBot tokens and manifest atomically.
 * @param input - Local source path, managed install locations, platform, and exec runner.
 * @returns Imported installation metadata.
 */
export async function runNapcatLocalImport(input: NapCatLocalImportInput): Promise<NapCatLocalImportResult> {
  assertNotAborted(input.signal, input.sourcePath)
  const resolvedSource = validateLocalNapCatSourcePath(input.sourcePath)
  let sourceStat
  try {
    sourceStat = await lstat(resolvedSource)
  } catch (err) {
    throw new NapCatInstallError(`未找到指定的本地文件或目录：${resolvedSource}`, {
      stage: 'prepare',
      code: 'LOCAL_PATH_NOT_FOUND',
      targetDir: resolvedSource,
      cause: err,
    })
  }
  if (sourceStat.isSymbolicLink()) {
    throw new NapCatInstallError('不支持导入符号链接，请提供真实本地文件或目录路径', {
      stage: 'prepare',
      code: 'UNSAFE_SYMLINK',
      targetDir: resolvedSource,
    })
  }
  if (!sourceStat.isFile() && !sourceStat.isDirectory()) {
    throw new NapCatInstallError('仅支持导入本地 .zip 压缩包或已解压的 NapCat 目录', {
      stage: 'prepare',
      code: 'INVALID_NAPCAT_LAYOUT',
      targetDir: resolvedSource,
    })
  }

  const sourceKind: 'zip' | 'directory' = sourceStat.isFile() ? 'zip' : 'directory'
  const sourceBase = basename(resolvedSource)
  const inferredVersion = versionFromDirName(sourceBase)
  const version = inferredVersion || `local-${input.now()}`
  const uniqueSuffix = randomBytes(4).toString('hex')
  const versionDir = join(input.managedRoot, safeVersionDirName(`local-${input.now()}-${uniqueSuffix}`))
  assertInside(input.managedRoot, versionDir)

  let preLocatedSourceDir = ''
  if (sourceKind === 'zip') {
    validateLocalZipMagicStrict(resolvedSource)
    inspectZipCentralDirectory(resolvedSource, versionDir)
  } else {
    if (
      isSameOrParentPath(resolvedSource, input.managedRoot, input.platform)
      || isSameOrParentPath(input.managedRoot, resolvedSource, input.platform)
    ) {
      throw new NapCatInstallError('不能导入当前托管目录本身或其父级目录', {
        stage: 'prepare',
        code: 'LOCAL_PATH_UNSAFE',
        targetDir: resolvedSource,
      })
    }
    preLocatedSourceDir = locateNapcatDir(resolvedSource)
    if (!preLocatedSourceDir) {
      throw new NapCatInstallError('所选目录内未找到有效的 NapCat 启动文件（如 launcher-user.bat / napcat.mjs）', {
        stage: 'prepare',
        code: 'INVALID_NAPCAT_LAYOUT',
        targetDir: resolvedSource,
      })
    }
  }

  await mkdir(input.managedRoot, { recursive: true })
  await mkdir(versionDir, { recursive: true })

  try {
    assertNotAborted(input.signal, versionDir)
    if (sourceKind === 'zip') {
      const entries = await listZipEntries(input.runExec, input.platform, resolvedSource)
      if (entries === null) {
        throw new NapCatInstallError('无法枚举压缩包条目，拒绝解压未校验的压缩包', {
          stage: 'extract',
          code: 'EXTRACT_FAILED',
          targetDir: versionDir,
        })
      }
      assertSafeZipEntriesStrict(entries, versionDir)
      assertNotAborted(input.signal, versionDir)
      await extractZip(input.runExec, input.platform, resolvedSource, versionDir)
      verifyExtractedTreeSafe(versionDir)
    } else {
      await copyDirectorySafely(preLocatedSourceDir, versionDir, versionDir, input.signal)
    }

    assertNotAborted(input.signal, versionDir)
    const installDir = locateNapcatDir(versionDir)
    if (!installDir) {
      throw new NapCatInstallError('导入内容中未找到有效的 NapCat 启动文件（如 launcher-user.bat / napcat.mjs）', {
        stage: 'extract',
        code: 'INVALID_NAPCAT_LAYOUT',
        targetDir: versionDir,
      })
    }
    assertInside(await realpath(versionDir), await realpath(installDir))

    const tokens = await ensureNapcatTokens(installDir, {
      webuiPortStart: input.webuiPortStart,
      onebotPortStart: input.onebotPortStart,
    })
    const installedAt = input.now()
    writeJsonAtomic(input.manifestPath, {
      version,
      tag: '',
      dir: installDir,
      versionDir,
      asset: sourceBase || 'local-napcat',
      sourceKind,
      installedAt,
      webui: { host: tokens.webui.host, port: tokens.webui.port, token: tokens.webui.token },
      onebot: { host: tokens.onebot.host, port: tokens.onebot.port, token: tokens.onebot.token },
    })
    chmodBestEffort(input.manifestPath, 0o600)
    writeJsonAtomic(join(versionDir, '.dsh-napcat.json'), {
      version,
      dir: installDir,
      asset: sourceBase || 'local-napcat',
      sourceKind,
      installedAt,
    })

    return {
      sourceKind,
      version,
      installDir,
      versionDir,
      asset: sourceBase || 'local-napcat',
    }
  } catch (err) {
    removeDirBestEffort(versionDir, '[avenlo-qq/napcat] failed to clean failed local import dir')
    throw err
  }
}

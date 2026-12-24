/**
 * Safe local NapCat package (.zip) and extracted directory import pipeline.
 * Blocks Windows NT/Win32 device prefixes, UNC paths, NTFS ADS (`:`), trailing dots/spaces,
 * reserved device names, symlinks (pre- and post-extraction), ZIP bombs, invalid ZIP magic/CD,
 * and zip-slip traversal before writing into a unique staging folder inside `managedRoot`.
 *
 * @module packages/avenlo/qq/src/napcat-local-import.ts
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { extractZip, listZipEntries, type RunExecFn } from './napcat-installer.ts'
import {
  assertInside,
  chmodBestEffort,
  ensureNapcatTokens,
  errorMessageOf,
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
  WINDOWS_RESERVED_DEVICE_RE,
} from './napcat-zip-guard.ts'

export { inspectZipCentralDirectory, verifyExtractedTreeSafe } from './napcat-zip-guard.ts'

const WINDOWS_DEVICE_OR_UNC_PREFIX_RE = /^(?:[\\/]{2}|[\\/][?]{2}[\\/]|[\\/][?][\\/])/u
const MAX_LOCAL_ZIP_BYTES = 512 * 1024 * 1024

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
}

/** Result metadata emitted after a local NapCat package or directory import succeeds. */
export interface NapCatLocalImportResult {
  readonly sourceKind: 'zip' | 'directory'
  readonly version: string
  readonly installDir: string
  readonly versionDir: string
  readonly asset: string
}

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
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
  const unquoted = stripMatchingQuotes(trimmed)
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

function isSameOrParentPath(parent: string, child: string, platform: string): boolean {
  const a = resolvePath(parent)
  const b = resolvePath(child)
  const normA = platform === 'win32' ? a.toLowerCase() : a
  const normB = platform === 'win32' ? b.toLowerCase() : b
  if (normA === normB) return true
  const rel = relative(normA, normB)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function copyDirectorySafely(srcDir: string, destDir: string, destRoot: string): void {
  let copiedFiles = 0
  let copiedBytes = 0
  const walk = (curSrc: string, curDest: string, depth: number): void => {
    if (depth > MAX_LOCAL_COPY_DEPTH) {
      throw new NapCatInstallError('本地目录层级过深，拒绝导入', {
        stage: 'extract',
        code: 'ZIP_BOMB_LIMIT',
        targetDir: curSrc,
      })
    }
    assertInside(destRoot, curDest)
    mkdirSync(curDest, { recursive: true })
    const entries = readdirSync(curSrc, { withFileTypes: true })
    for (const entry of entries) {
      const name = entry.name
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
      const nextSrc = join(curSrc, name)
      const nextDest = join(curDest, name)
      assertInside(destRoot, nextDest)
      const lst = lstatSync(nextSrc)
      if (lst.isSymbolicLink()) {
        throw new NapCatInstallError(`本地目录包含符号链接，出于安全原因拒绝导入：${name}`, {
          stage: 'extract',
          code: 'UNSAFE_SYMLINK',
          targetDir: nextSrc,
        })
      }
      if (lst.isDirectory()) {
        walk(nextSrc, nextDest, depth + 1)
      } else if (lst.isFile()) {
        copiedFiles += 1
        copiedBytes += lst.size
        if (copiedFiles > MAX_LOCAL_COPY_FILES || copiedBytes > MAX_LOCAL_UNCOMPRESSED_BYTES) {
          throw new NapCatInstallError('本地目录文件数量或体积超出安全上限，拒绝导入', {
            stage: 'extract',
            code: 'ZIP_BOMB_LIMIT',
            targetDir: curSrc,
          })
        }
        copyFileSync(nextSrc, nextDest)
      }
    }
  }
  walk(srcDir, destDir, 0)
}

function cleanupDirBestEffort(dir: string): void {
  try {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    console.warn(`[avenlo-qq/napcat] failed to clean failed local import dir: ${errorMessageOf(err)}`)
  }
}

/**
 * Import a local NapCat `.zip` package or already-extracted NapCat directory into a unique
 * staging folder inside `managedRoot`, verifying pre- & post-extraction security invariants
 * and writing loopback-only WebUI / OneBot tokens and manifest atomically.
 * @param input - Local source path, managed install locations, platform, and exec runner.
 * @returns Imported installation metadata.
 */
export async function runNapcatLocalImport(input: NapCatLocalImportInput): Promise<NapCatLocalImportResult> {
  const resolvedSource = validateLocalNapCatSourcePath(input.sourcePath)
  let sourceStat
  try {
    sourceStat = lstatSync(resolvedSource)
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

  mkdirSync(input.managedRoot, { recursive: true })
  mkdirSync(versionDir, { recursive: true })

  try {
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
      await extractZip(input.runExec, input.platform, resolvedSource, versionDir)
      verifyExtractedTreeSafe(versionDir)
    } else {
      copyDirectorySafely(preLocatedSourceDir, versionDir, versionDir)
    }

    const installDir = locateNapcatDir(versionDir)
    if (!installDir) {
      throw new NapCatInstallError('导入内容中未找到有效的 NapCat 启动文件（如 launcher-user.bat / napcat.mjs）', {
        stage: 'extract',
        code: 'INVALID_NAPCAT_LAYOUT',
        targetDir: versionDir,
      })
    }
    assertInside(realpathSync(versionDir), realpathSync(installDir))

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
    cleanupDirBestEffort(versionDir)
    throw err
  }
}

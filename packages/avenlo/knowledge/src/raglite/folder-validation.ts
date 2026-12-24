/**
 * Validation and path resolution helpers for arbitrary local folders linked to RAGLite libraries.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/raglite/folder-validation
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep, win32 } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { debugKnowledgeOptionalError } from '../events.ts'
import { KNOWLEDGE_ORIGINAL_DIRECTORY } from '../upload.ts'
import { assertRealpathInsideWorkspace, resolveInsideWorkspace } from '../workspace.ts'
import { isMissing } from './originals.ts'

const LINKED_FOLDER_STATE_FILE = 'linked-folders-state.json'

const linkedEntryStateSchema = z.object({
  folderPath: z.string(),
  relativePath: z.string(),
  mtimeMs: z.number(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})

const linkedFolderStateSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), linkedEntryStateSchema),
})

/** Persisted file stat/hash record used for `mtimeMs + size` fast-path skip and disk path mapping. */
export type LinkedFolderEntryState = z.infer<typeof linkedEntryStateSchema>
export type LinkedFolderStateDoc = z.infer<typeof linkedFolderStateSchema>

/** Options for validating a user-selected local folder path. */
export interface ValidateLinkedFolderOptions {
  readonly allowedRoot?: string
}

const POSIX_EXACT_BLOCKED = new Set([
  '/library',
  '/applications',
  '/var',
  '/private/var',
  '/home',
  '/users',
])

const POSIX_TREE_BLOCKED = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/usr',
  '/system',
  '/private/etc',
] as const

const WIN_EXACT_BLOCKED = new Set([
  'c:\\users',
])

function emptyState(): LinkedFolderStateDoc {
  return { version: 1, entries: {} }
}

const NT_OBJECT_MANAGER_PREFIX_RE = /^[\\/]{1,2}\?\?(?:[\\/]|$)/u

function stripWindowsExtendedPrefix(raw: string): string {
  const trimmed = raw.trim()
  const backslash = trimmed.replaceAll('/', '\\')
  const uncMatch = /^(?:\\\\\?\\|\\{1,2}\?\?\\)unc\\/iu.exec(backslash)
  if (uncMatch !== null) return `\\\\${backslash.slice(uncMatch[0].length)}`
  const driveMatch = /^(?:\\\\\?\\|\\{1,2}\?\?\\)(?=[a-zA-Z]:(?:\\|$))/u.exec(backslash)
  if (driveMatch !== null) return backslash.slice(driveMatch[0].length)
  return trimmed
}

function isUncOrDevicePath(raw: string): boolean {
  const trimmed = raw.trim()
  if (NT_OBJECT_MANAGER_PREFIX_RE.test(trimmed)) return true
  const rawBackslash = trimmed.replaceAll('/', '\\')
  if (/^\\\\[.?](?:\\|$)/u.test(rawBackslash) && !/^\\\\\?\\[a-zA-Z]:(?:\\|$)/u.test(rawBackslash)) {
    return true
  }
  const stripped = stripWindowsExtendedPrefix(trimmed).replaceAll('/', '\\')
  return /^\\\\[^?\\]/u.test(stripped) || /^\\\\[.?](?:\\|$)/u.test(stripped)
}

function hasWindowsAdsStream(raw: string): boolean {
  const stripped = stripWindowsExtendedPrefix(raw)
  if (/^[a-zA-Z]:/u.test(stripped)) {
    return stripped.slice(2).includes(':')
  }
  return process.platform === 'win32' && stripped.includes(':')
}

function resolveWithWindowsAwareness(raw: string): { readonly resolved: string; readonly root: string; readonly isWinDrive: boolean } {
  const stripped = stripWindowsExtendedPrefix(raw)
  const isWinDrive = /^[a-zA-Z]:(?:[\\/]|$)/u.test(stripped)
  if (isWinDrive && process.platform !== 'win32') {
    const resolved = win32.resolve(stripped.replaceAll('/', '\\'))
    return { resolved, root: win32.parse(resolved).root, isWinDrive: true }
  }
  const resolved = resolve(stripped)
  return { resolved, root: parse(resolved).root, isWinDrive: process.platform === 'win32' || isWinDrive }
}

/** Normalize a filesystem path for cross-platform equality and prefix comparisons. */
export function normalizePathKey(raw: string): string {
  const { resolved, root, isWinDrive } = resolveWithWindowsAwareness(raw)
  const normalized = resolved.replace(/[\\/]+$/u, '')
  const base = normalized === '' ? root : normalized
  return isWinDrive ? base.toLowerCase() : base
}

function isSameOrChildPath(parent: string, candidate: string): boolean {
  const p = normalizePathKey(parent)
  const c = normalizePathKey(candidate)
  if (p === c) return true
  const prefix = p.endsWith(sep) || p.endsWith('/') || p.endsWith('\\') ? p : `${p}${p.includes('\\') && !p.includes('/') ? '\\' : sep}`
  return c.startsWith(prefix) || c.startsWith(prefix.replaceAll('\\', '/')) || c.startsWith(prefix.replaceAll('/', '\\'))
}

function isDriveRoot(target: string): boolean {
  const { resolved, root } = resolveWithWindowsAwareness(target)
  return normalizePathKey(resolved) === normalizePathKey(root)
}

function isInsideTmpdir(candidate: string): boolean {
  return isSameOrChildPath(tmpdir(), candidate)
}

function checkForbiddenFolder(candidate: string): void {
  if (isUncOrDevicePath(candidate) || hasWindowsAdsStream(candidate)) {
    throw new Error('knowledge: 不支持关联网络共享路径（UNC）或设备路径。')
  }
  if (isDriveRoot(candidate)) {
    throw new Error('knowledge: 不能直接关联磁盘根目录。')
  }
  const key = normalizePathKey(candidate)
  const posixKey = key.replaceAll('\\', '/')

  if (POSIX_EXACT_BLOCKED.has(posixKey) && !isInsideTmpdir(candidate)) {
    throw new Error('knowledge: 不能关联系统或用户根级敏感目录，请选择具体资料文件夹。')
  }
  for (const prefix of POSIX_TREE_BLOCKED) {
    if (posixKey === prefix || posixKey.startsWith(`${prefix}/`)) {
      throw new Error('knowledge: 不能关联系统目录，请选择具体资料文件夹。')
    }
  }
  if (WIN_EXACT_BLOCKED.has(key)) {
    throw new Error('knowledge: 不能直接关联用户总目录，请选择具体资料文件夹。')
  }
  const winRoots = [
    process.env['SystemRoot'] ?? 'C:\\Windows',
    process.env['WINDIR'] ?? 'C:\\Windows',
    process.env['ProgramFiles'] ?? 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    process.env['ProgramData'] ?? 'C:\\ProgramData',
  ]
  for (const sysRoot of winRoots) {
    if (sysRoot.trim().length > 0 && isSameOrChildPath(sysRoot, candidate)) {
      throw new Error('knowledge: 不能关联系统目录，请选择具体资料文件夹。')
    }
  }
  const home = homedir()
  if (home.trim().length > 0 && normalizePathKey(home) === key) {
    throw new Error('knowledge: 不能直接关联整个用户主目录，请选择子目录。')
  }
  const dshHome = dshHomePath()
  if (dshHome.trim().length > 0 && isSameOrChildPath(dshHome, candidate)) {
    throw new Error('knowledge: 不能关联 Avenlo 内部数据目录。')
  }
}

/**
 * Validate and canonicalize an arbitrary local folder path for standalone library linking.
 * Rejects empty/relative/non-directory paths, symlinks escaping optional root or pointing to
 * root drives or sensitive system directories.
 */
export async function validateLinkedFolderPath(
  rawPath: string,
  options: ValidateLinkedFolderOptions = {},
): Promise<string> {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || /\p{Cc}/u.test(trimmed)) {
    throw new Error('knowledge: 请填写有效的本机绝对文件夹路径。')
  }
  checkForbiddenFolder(trimmed)
  if (!isAbsolute(stripWindowsExtendedPrefix(trimmed))) {
    throw new Error('knowledge: 请填写有效的本机绝对文件夹路径。')
  }
  const inspectTarget = stripWindowsExtendedPrefix(trimmed)
  let rawStat
  try {
    rawStat = await lstat(inspectTarget)
  } catch (error) {
    if (isMissing(error)) throw new Error('knowledge: 所选目录不存在或无法访问。')
    throw error
  }
  if (!rawStat.isDirectory() && !rawStat.isSymbolicLink()) {
    throw new Error('knowledge: 仅支持关联文件夹目录，不支持单个文件。')
  }
  let canonical: string
  try {
    canonical = await realpath(inspectTarget)
  } catch (error) {
    if (isMissing(error)) throw new Error('knowledge: 符号链接目标不可达或不存在。')
    throw error
  }
  const targetStat = await lstat(canonical)
  if (!targetStat.isDirectory()) {
    throw new Error('knowledge: 仅支持关联文件夹目录，不支持单个文件。')
  }
  checkForbiddenFolder(canonical)
  if (options.allowedRoot !== undefined) {
    await assertRealpathInsideWorkspace(options.allowedRoot, canonical)
  }
  return canonical
}

/** Deterministic 12-hex-character tag uniquely identifying one canonical linked folder path. */
export function linkedFolderTag(canonicalFolder: string): string {
  return createHash('sha256').update(normalizePathKey(canonicalFolder), 'utf8').digest('hex').slice(0, 12)
}

/** Logical `.avenlo/knowledge/` prefix isolating all indexed documents sourced from `canonicalFolder`. */
export function linkedLogicalPrefix(canonicalFolder: string): string {
  return `${KNOWLEDGE_ORIGINAL_DIRECTORY}/linked/${linkedFolderTag(canonicalFolder)}/`
}

/** Read persisted linked-folder sync state from `libraryDir/linked-folders-state.json`. */
export async function readLinkedFolderState(libraryDir: string): Promise<LinkedFolderStateDoc> {
  const filePath = join(libraryDir, LINKED_FOLDER_STATE_FILE)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = linkedFolderStateSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : emptyState()
  } catch (error) {
    if (!isMissing(error)) debugKnowledgeOptionalError(undefined, 'linked-folder-state-read', error)
    return emptyState()
  }
}

/** Atomically persist linked-folder sync state into `libraryDir/linked-folders-state.json`. */
export async function writeLinkedFolderState(libraryDir: string, state: LinkedFolderStateDoc): Promise<void> {
  await mkdir(libraryDir, { recursive: true, mode: 0o700 })
  await writeFileAtomic(join(libraryDir, LINKED_FOLDER_STATE_FILE), JSON.stringify(state), {
    mode: 0o600,
    dirMode: 0o700,
  })
}

/**
 * Resolve a logical linked-folder path back to its safe canonical disk path inside `linkedFolders`.
 * Rejects symlinks or relative paths escaping the owning linked folder root.
 */
export async function resolveLinkedDiskFile(
  libraryDir: string,
  linkedFolders: readonly string[],
  logicalPath: string,
): Promise<{ readonly folderPath: string; readonly diskPath: string } | undefined> {
  const state = await readLinkedFolderState(libraryDir)
  const recorded = Object.hasOwn(state.entries, logicalPath) ? state.entries[logicalPath] : undefined
  if (recorded !== undefined) {
    const matchedFolder = linkedFolders.find(folder => normalizePathKey(folder) === normalizePathKey(recorded.folderPath))
    if (matchedFolder !== undefined) {
      const { absolutePath: candidate } = resolveInsideWorkspace(matchedFolder, recorded.relativePath)
      await assertRealpathInsideWorkspace(matchedFolder, candidate)
      return { folderPath: matchedFolder, diskPath: await realpath(candidate) }
    }
  }
  const linkedPrefix = `${KNOWLEDGE_ORIGINAL_DIRECTORY}/linked/`
  if (!logicalPath.startsWith(linkedPrefix)) return undefined
  const rest = logicalPath.slice(linkedPrefix.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return undefined
  const tag = rest.slice(0, slash)
  const relPath = rest.slice(slash + 1)
  if (relPath.length === 0) return undefined
  const ownerFolder = linkedFolders.find(folder => linkedFolderTag(folder) === tag)
  if (ownerFolder === undefined) return undefined
  const { absolutePath: candidate } = resolveInsideWorkspace(ownerFolder, relPath)
  await assertRealpathInsideWorkspace(ownerFolder, candidate)
  return { folderPath: ownerFolder, diskPath: await realpath(candidate) }
}

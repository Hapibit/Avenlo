/**
 * Pure TypeScript, zero-Python reversible file organizer and `node:sqlite` undo ledger
 * for desktop pet file drops and opt-in desktop file discovery.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'
import type { StatementSync } from 'node:sqlite'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { z } from 'zod'
import { openPetCoreDb, PetCoreDb } from './core-db-client.ts'
import { isAbortFailure, reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import {
  assertSafeCategoryDestDir,
  assertSafeRestoreDirRealPath,
  assertSafeWarehouseRealPath,
  atomicSafeMoveFile,
  isUncOrDevicePath,
  resolveSafeParentBackedSourcePath,
  resolveSafeSourceRealPath,
  validateExplicitWarehouseDir,
  type AtomicSafeMoveFsOps,
} from './file-organizer-security.ts'
import {
  PET_ORGANIZE_CATEGORIES,
  classifySniffedFile,
  resolveOrganizeTarget,
  sniffFilenameOnly,
  sniffLocalFile,
} from './file-organizer-sniff.ts'
import { hasAsciiControl, isRecord, isSensitiveCredentialPath } from './shared.ts'
import type {
  PetFileSniffResult,
  PetListOrganizedEntriesRequest,
  PetOrganizeBatchResult,
  PetOrganizedEntry,
} from './types.ts'
import {
  findMatchingOrganizeExclusion,
  normalizeOrganizeUserRules,
  sanitizeCategoryName,
  type NormalizedOrganizeUserRules,
  type PetOrganizePreviewItem,
  type PetOrganizeSkipReason,
  type PetOrganizeUserRules,
} from './file-organizer-rules.ts'
import {
  DEFAULT_PET_WAREHOUSE_FOLDER_NAME,
  WindowsDesktopEnvironment,
  isWindowsCloudPlaceholder,
  resolveDefaultWarehouseDir,
  resolveDefaultWarehouseDirSync,
  type CloudPlaceholderDetector,
  type WindowsKnownFolderResolverOptions,
} from './windows-known-folders.ts'

export {
  PET_ORGANIZE_CATEGORIES,
  classifySniffedFile,
  resolveDefaultWarehouseDir,
  resolveOrganizeTarget,
  sniffFilenameOnly,
  sniffLocalFile,
}

export type {
  NormalizedOrganizeUserRules,
  OrganizeKeywordRule,
  OrganizeUserRuleMatch,
  PetOrganizePreviewItem,
  PetOrganizePreviewMoveItem,
  PetOrganizePreviewSkipItem,
  PetOrganizeSkipReason,
  PetOrganizeUserRules,
} from './file-organizer-rules.ts'

/** Default warehouse folder name created inside the owner's UTF-8 resolved Windows MyDocuments or Documents directory. */
export const DEFAULT_PET_WAREHOUSE_DIR_NAME = DEFAULT_PET_WAREHOUSE_FOLDER_NAME

const MAX_ORGANIZE_FILE_BYTES = 512 * 1024 * 1024
const DEFAULT_ORGANIZED_ENTRIES_LIMIT = 50
const MAX_ORGANIZED_ENTRIES_LIMIT = 200

function clampOrganizedEntriesLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return DEFAULT_ORGANIZED_ENTRIES_LIMIT
  if (limit === Number.POSITIVE_INFINITY) return MAX_ORGANIZED_ENTRIES_LIMIT
  if (limit === Number.NEGATIVE_INFINITY) return 1
  return Math.max(1, Math.min(MAX_ORGANIZED_ENTRIES_LIMIT, Math.trunc(limit)))
}

const TRANSIENT_FILE_EXTS = new Set(['.crdownload', '.part', '.tmp', '.opdownload', '.download'])
const SYSTEM_SKIP_BASENAMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store'])

interface FileIdentity {
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeMs: number
}

function captureIdentity(fileStat: Awaited<ReturnType<typeof lstat>>): FileIdentity {
  return {
    dev: String(fileStat.dev),
    ino: String(fileStat.ino),
    size: Number(fileStat.size),
    mtimeMs: Number(fileStat.mtimeMs),
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && Math.abs(left.mtimeMs - right.mtimeMs) < 1
}

/**
 * Resolve the default warehouse root directory under the owner's Documents folder.
 * Uses an explicit `homeDirectory` override when supplied, or the resolved Windows `MyDocuments`
 * folder when cached, falling back to `join(homedir(), 'Documents', 'Avenlo大肥鱼仓库')`.
 * @param homeDirectory - Optional user home directory override.
 * @returns Absolute path to the default pet warehouse folder.
 */
export function defaultPetWarehouseDir(homeDirectory?: string, env?: WindowsDesktopEnvironment): string {
  return resolveDefaultWarehouseDirSync(homeDirectory, isRestrictedOrganizerPath, env)
}

/**
 * Asynchronously resolve the default warehouse root under the owner's real `MyDocuments` folder
 * (honoring Windows OneDrive / UTF-8 KnownFolder redirection with restricted-path validation).
 */
export function resolvePetDefaultWarehouseDir(
  options?: AbortSignal | WindowsKnownFolderResolverOptions,
  env?: WindowsDesktopEnvironment,
): Promise<string> {
  return resolveDefaultWarehouseDir(options, isRestrictedOrganizerPath, env)
}

/**
 * Batch-warm an instance's Windows cloud-placeholder attribute cache across candidate paths in a
 * single non-hydrating PowerShell probe so dry-run previews and batch moves avoid per-file cold starts.
 */
export async function warmWindowsCloudPlaceholderCache(
  rawPaths: readonly string[],
  signal?: AbortSignal,
  env?: WindowsDesktopEnvironment,
): Promise<void> {
  signal?.throwIfAborted()
  const platform = env?.platform ?? process.platform
  if (platform !== 'win32' || rawPaths.length === 0 || env === undefined) return
  const validPaths: string[] = []
  const seen = new Set<string>()
  for (const rawPath of rawPaths) {
    const candidate = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!candidate || hasAsciiControl(candidate) || isUncOrDevicePath(candidate) || !isAbsolute(candidate)) {
      continue
    }
    const key = pathDedupKey(candidate)
    if (seen.has(key) || classifyRestrictedPath(candidate) !== undefined) continue
    seen.add(key)
    validPaths.push(candidate)
  }
  if (validPaths.length === 0) return
  const statEntries = await Promise.all(
    validPaths.map(async (filePath) => {
      try {
        const st = await lstat(filePath)
        return st.isFile() && !st.isSymbolicLink()
          ? { filePath, hint: { size: st.size, mtimeMs: st.mtimeMs } }
          : undefined
      } catch {
        return undefined
      }
    }),
  )
  signal?.throwIfAborted()
  const regularFiles = statEntries.filter(
    (entry): entry is { readonly filePath: string; readonly hint: { readonly size: number; readonly mtimeMs: number } } =>
      entry !== undefined,
  )
  if (regularFiles.length === 0) return
  await Promise.all(regularFiles.map(entry => env.isCloudPlaceholder(entry.filePath, entry.hint, signal)))
}

export function classifyRestrictedPath(filePath: string): 'restricted' | 'transient' | undefined {
  const normalized = normalize(filePath)
  const lower = basename(normalized).toLowerCase()
  if (SYSTEM_SKIP_BASENAMES.has(lower) || lower.startsWith('.env') || isSensitiveCredentialPath(normalized)) {
    return 'restricted'
  }
  const ext = extname(lower)
  if (process.platform === 'win32') {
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
 * Return whether `filePath` is a sensitive credential/key path or OS internal metadata file.
 * @param filePath - Local file path to evaluate.
 * @returns `true` if the organizer must refuse to inspect or move `filePath`.
 */
export function isRestrictedOrganizerPath(filePath: string): boolean {
  return classifyRestrictedPath(filePath) !== undefined
}

export function pathDedupKey(filePath: string): string {
  const norm = normalize(filePath)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function splitNameAndExt(fileName: string): { readonly stem: string; readonly ext: string } {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  return { stem, ext }
}

export async function resolveNonOverwritingDest(
  destDir: string,
  fileName: string,
  reservedKeys?: Set<string>,
): Promise<string> {
  const { stem, ext } = splitNameAndExt(fileName)
  for (let idx = 1; idx <= 999; idx += 1) {
    const candidateName = idx === 1 ? fileName : `${stem} (${idx})${ext}`
    const candidatePath = join(destDir, candidateName)
    const key = pathDedupKey(candidatePath)
    if (reservedKeys?.has(key) === true) continue
    try {
      await lstat(candidatePath)
    } catch {
      reservedKeys?.add(key)
      return candidatePath
    }
  }
  const fallbackPath = join(destDir, `${stem}-${randomUUID().slice(0, 6)}${ext}`)
  reservedKeys?.add(pathDedupKey(fallbackPath))
  return fallbackPath
}

async function safeMoveFile(
  srcPath: string,
  destDir: string,
  preferredName: string,
  moveOps?: AtomicSafeMoveFsOps,
): Promise<string> {
  if (isUncOrDevicePath(srcPath) || isUncOrDevicePath(destDir)) {
    throw new Error('pet: invalid UNC or device path')
  }
  return atomicSafeMoveFile(srcPath, destDir, preferredName, moveOps)
}

const ORGANIZER_CLEANUP_CODES = new Set(['ENOENT'])

async function revertOrganizedMoveBestEffort(
  sourcePath: string,
  targetDir: string,
  targetName: string,
  moveOps?: AtomicSafeMoveFsOps,
): Promise<void> {
  await assertSafeRestoreDirRealPath(targetDir, isRestrictedOrganizerPath)
    .then(safeDir => safeMoveFile(sourcePath, safeDir, targetName, moveOps))
    .catch((error: unknown) => {
      reportPetUnexpectedFallback('organizer-rollback-move', error, ORGANIZER_CLEANUP_CODES)
    })
}

export function sameDirectory(leftDir: string, rightDir: string): boolean {
  const left = normalize(leftDir).replace(/[\\/]+$/u, '')
  const right = normalize(rightDir).replace(/[\\/]+$/u, '')
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

/**
 * Format OS-specific file-reveal command arguments without invoking a shell.
 * @param filePath - Absolute file path to reveal in the OS file manager.
 * @param platform - Target OS platform (defaults to `process.platform`).
 * @returns Executable name, argv list, and optional Windows verbatim-arguments flag.
 */
export function buildOpenInExplorerCommand(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { readonly cmd: string; readonly args: readonly string[]; readonly windowsVerbatimArguments?: boolean } {
  if (platform === 'win32') {
    const safePath = filePath.replaceAll('"', '')
    return {
      cmd: 'explorer.exe',
      args: [`/select,"${safePath}"`],
      windowsVerbatimArguments: true,
    }
  }
  if (platform === 'darwin') {
    return { cmd: 'open', args: ['-R', filePath] }
  }
  return { cmd: 'xdg-open', args: [dirname(filePath)] }
}

function defaultOpenInExplorer(filePath: string): void {
  const { cmd, args, windowsVerbatimArguments } = buildOpenInExplorerCommand(filePath)
  const child = spawn(cmd, [...args], {
    detached: true,
    stdio: 'ignore',
    ...(windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
  })
  child.on('error', () => {})
  child.unref()
}

export type CandidateEvaluation =
  | { readonly kind: 'duplicate' }
  | {
    readonly kind: 'skip'
    readonly sourcePath: string
    readonly reason: PetOrganizeSkipReason
    readonly previewDetail: string
    readonly batchFailureReason: string
  }
  | {
    readonly kind: 'ready'
    readonly sourcePath: string
    readonly destDir: string
    readonly targetCategory: string
    readonly reason: string
    readonly matchedCustomRule: boolean
    readonly latestStat: Awaited<ReturnType<typeof lstat>>
  }

function skipCandidate(
  sourcePath: string,
  reason: PetOrganizeSkipReason,
  previewDetail: string,
  batchFailureReason = previewDetail,
): CandidateEvaluation {
  return { kind: 'skip', sourcePath, reason, previewDetail, batchFailureReason }
}

export interface EvaluateOrganizeCandidateExtraOptions {
  readonly isCloudPlaceholder?: CloudPlaceholderDetector | undefined
  readonly signal?: AbortSignal | undefined
  readonly env?: WindowsDesktopEnvironment | undefined
}

export async function evaluateOrganizeCandidate(
  rawPath: string,
  warehouseRoot: string,
  normalizedRules: NormalizedOrganizeUserRules,
  seenBatchPaths: Set<string>,
  realWarehouseRoot?: string,
  extraOptions?: EvaluateOrganizeCandidateExtraOptions,
  env?: WindowsDesktopEnvironment,
): Promise<CandidateEvaluation> {
  extraOptions?.signal?.throwIfAborted()
  const effectiveEnv = env ?? extraOptions?.env
  const candidate = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!candidate || hasAsciiControl(candidate) || isUncOrDevicePath(candidate) || !isAbsolute(candidate)) {
    return skipCandidate(candidate || '(empty)', 'invalid-path', '仅支持本地有效绝对路径文件')
  }
  const dedupKey = pathDedupKey(candidate)
  if (seenBatchPaths.has(dedupKey)) return { kind: 'duplicate' }
  seenBatchPaths.add(dedupKey)

  // Security invariant: restricted & transient path checks ALWAYS precede exclusions and custom rules.
  const restrictedKind = classifyRestrictedPath(candidate)
  if (restrictedKind === 'restricted') {
    return skipCandidate(candidate, 'restricted', '安全策略拦截敏感凭据、密钥或系统文件', '安全策略拦截敏感凭据、密钥或系统/临时文件')
  }
  if (restrictedKind === 'transient') {
    return skipCandidate(candidate, 'transient', '下载中或临时锁文件，跳过整理', '安全策略拦截敏感凭据、密钥或系统/临时文件')
  }

  const matchedExclusion = findMatchingOrganizeExclusion(candidate, normalizedRules.excludePatterns)
  if (matchedExclusion !== undefined) {
    return skipCandidate(candidate, 'excluded-by-rule', `已匹配排除白名单规则「${matchedExclusion}」`, `已匹配排除白名单规则「${matchedExclusion}」，跳过整理`)
  }

  let initialStat: Awaited<ReturnType<typeof lstat>>
  try {
    initialStat = await lstat(candidate)
  } catch {
    return skipCandidate(candidate, 'missing', '文件不存在或无法读取')
  }
  if (!initialStat.isFile() || initialStat.isSymbolicLink()) {
    return skipCandidate(candidate, 'not-a-file', '仅支持普通本地文件，不直接移动文件夹或符号链接')
  }
  const parentCheck = await resolveSafeParentBackedSourcePath(candidate, classifyRestrictedPath)
  if (!parentCheck.ok) {
    const batchReason = parentCheck.reason === 'restricted' || parentCheck.reason === 'transient'
      ? '安全策略拦截敏感凭据、密钥或系统/临时文件' : parentCheck.detail
    return skipCandidate(candidate, parentCheck.reason, parentCheck.detail, batchReason)
  }
  if (initialStat.size > MAX_ORGANIZE_FILE_BYTES) {
    return skipCandidate(candidate, 'too-large', '文件超过 512 MiB 整理上限')
  }
  const initialId = captureIdentity(initialStat)

  const detector: CloudPlaceholderDetector = extraOptions?.isCloudPlaceholder
    ?? ((fp, hint, sig) => isWindowsCloudPlaceholder(fp, hint, sig, effectiveEnv))
  let cloudPlaceholder = false
  try {
    cloudPlaceholder = await detector(
      candidate,
      { size: initialId.size, mtimeMs: initialId.mtimeMs },
      extraOptions?.signal,
    )
  } catch (detectorErr: unknown) {
    extraOptions?.signal?.throwIfAborted()
    if (
      (extraOptions?.signal !== undefined && isAbortFailure(detectorErr, extraOptions.signal))
      || (detectorErr instanceof Error && detectorErr.name === 'AbortError')
    ) {
      throw detectorErr
    }
    reportPetUnexpectedFallback('organizer-cloud-placeholder-detect', detectorErr)
    if ((effectiveEnv?.platform ?? process.platform) === 'win32') cloudPlaceholder = true
  }
  extraOptions?.signal?.throwIfAborted()
  if (cloudPlaceholder) {
    const metadataSniff = sniffFilenameOnly(candidate, initialId.size)
    const predicted = resolveOrganizeTarget(metadataSniff, normalizedRules)
    return skipCandidate(
      candidate,
      'transient',
      `云端仅在线占位文件（cloud-placeholder，按文件名识别为「${predicted.category}」），未触发下载，已跳过整理`,
      `cloud-placeholder: 云端仅在线占位文件（按文件名识别为「${predicted.category}」），为避免触发下载或云端误删已跳过移动`,
    )
  }

  const safeReal = await resolveSafeSourceRealPath(candidate, classifyRestrictedPath)
  if (!safeReal.ok) {
    const batchReason = safeReal.reason === 'restricted' || safeReal.reason === 'transient'
      ? '安全策略拦截敏感凭据、密钥或系统/临时文件' : safeReal.detail
    return skipCandidate(candidate, safeReal.reason, safeReal.detail, batchReason)
  }

  let sniff: PetFileSniffResult
  try {
    sniff = await sniffLocalFile(candidate, initialId.size)
  } catch {
    return skipCandidate(candidate, 'missing', '读取文件摘要失败')
  }

  const latestStat = await lstat(candidate).catch(() => undefined)
  if (latestStat === undefined || !latestStat.isFile() || latestStat.isSymbolicLink()) {
    return skipCandidate(candidate, 'transient', '文件在识别过程中已消失或类型变更')
  }
  if (!sameIdentity(initialId, captureIdentity(latestStat))) {
    return skipCandidate(candidate, 'transient', '文件仍在写入或已变更，已跳过本次移动')
  }

  const target = resolveOrganizeTarget(sniff, normalizedRules)
  const effectiveWarehouseRoot = realWarehouseRoot
    ?? await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
  const candidateDestDir = join(effectiveWarehouseRoot, target.category)
  let destDir: string
  try {
    destDir = await assertSafeCategoryDestDir(
      candidateDestDir,
      effectiveWarehouseRoot,
      isRestrictedOrganizerPath,
    )
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : '目标分类目录校验失败，已阻止越界写入'
    return skipCandidate(candidate, 'restricted', detail, detail)
  }
  if (
    sameDirectory(dirname(candidate), join(warehouseRoot, target.category))
    || sameDirectory(dirname(safeReal.realPath), destDir)
  ) {
    return skipCandidate(candidate, 'already-in-warehouse', `文件已在「${target.category}」目录中，无需重复归档`)
  }

  return {
    kind: 'ready',
    sourcePath: candidate,
    destDir,
    targetCategory: target.category,
    reason: target.reason,
    matchedCustomRule: target.matchedCustomRule,
    latestStat,
  }
}

/** Configuration options for {@link PetFileOrganizer}. */
export interface PetFileOrganizerOptions {
  readonly dbPath?: string
  readonly coreDb?: PetCoreDb | AvenloCoreDbPort
  readonly defaultWarehouseDir?: string
  readonly resolveDefaultWarehouseDir?: (signal?: AbortSignal) => Promise<string>
  readonly isCloudPlaceholder?: CloudPlaceholderDetector
  readonly env?: WindowsDesktopEnvironment
  readonly moveOps?: AtomicSafeMoveFsOps
  readonly openInExplorer?: (filePath: string) => void
}

const StoredRowSchema = z.object({
  id: z.string(),
  batch_id: z.string(),
  source_path: z.string(),
  dest_path: z.string(),
  category: z.string(),
  file_name: z.string(),
  size_bytes: z.number(),
  sha256: z.string().nullable(),
  organized_at: z.number(),
  status: z.string(),
  undone_at: z.number().nullable(),
  error: z.string().nullable(),
})

type StoredRow = z.infer<typeof StoredRowSchema>

interface OrganizedEntryMeta {
  readonly petId?: string
  readonly reason?: string
  readonly createdAt?: number
  readonly updatedAt?: number
  readonly dev?: string
  readonly ino?: string
  readonly mtimeMs?: number
}

function parseEntryMeta(raw: string | null): OrganizedEntryMeta {
  if (raw === null || !raw.startsWith('{')) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return {}
    return {
      ...(typeof parsed['petId'] === 'string' ? { petId: parsed['petId'] } : {}),
      ...(typeof parsed['reason'] === 'string' ? { reason: parsed['reason'] } : {}),
      ...(typeof parsed['createdAt'] === 'number' && Number.isFinite(parsed['createdAt']) ? { createdAt: parsed['createdAt'] } : {}),
      ...(typeof parsed['updatedAt'] === 'number' && Number.isFinite(parsed['updatedAt']) ? { updatedAt: parsed['updatedAt'] } : {}),
      ...(typeof parsed['dev'] === 'string' ? { dev: parsed['dev'] } : {}),
      ...(typeof parsed['ino'] === 'string' ? { ino: parsed['ino'] } : {}),
      ...(typeof parsed['mtimeMs'] === 'number' && Number.isFinite(parsed['mtimeMs']) ? { mtimeMs: parsed['mtimeMs'] } : {}),
    }
  } catch {
    return {}
  }
}

function serializeEntryMeta(meta: OrganizedEntryMeta): string {
  return JSON.stringify(meta)
}

function parseStoredRow(raw: unknown): StoredRow {
  if (typeof raw !== 'object' || raw === null) throw new Error('pet: invalid pet_organized_entries row')
  const parsed = StoredRowSchema.safeParse(raw)
  if (!parsed.success) throw new Error('pet: corrupted pet_organized_entries row')
  return parsed.data
}

function parseOptionalStoredRow(raw: unknown): StoredRow | undefined {
  return raw === undefined ? undefined : parseStoredRow(raw)
}

function rowToEntry(row: StoredRow): PetOrganizedEntry {
  const status: PetOrganizedEntry['status'] = row.status === 'refiled' || row.status === 'undone' ? row.status : 'moved'
  const meta = parseEntryMeta(row.sha256)
  return {
    entryId: row.id,
    petId: meta.petId ?? row.batch_id,
    sourcePath: row.source_path,
    targetPath: row.dest_path,
    fileName: row.file_name,
    category: row.category,
    reason: meta.reason ?? '',
    status,
    createdAt: meta.createdAt ?? row.organized_at,
    updatedAt: meta.updatedAt ?? row.undone_at ?? row.organized_at,
  }
}

/**
 * Owns reversible local file organization into categorized warehouse folders backed by `avenlo-core.sqlite`.
 */
export class PetFileOrganizer {
  private readonly coreDb: PetCoreDb
  private readonly ownsDb: boolean
  private closed = false
  private opQueue: Promise<unknown> = Promise.resolve()
  private readonly explicitDefaultWarehouseDir: string | undefined
  private resolvedFallbackWarehouseDir: string | undefined
  private readonly desktopEnv: WindowsDesktopEnvironment
  private readonly openExplorer: (filePath: string) => void

  constructor(private readonly options: PetFileOrganizerOptions = {}) {
    this.ownsDb = options.coreDb === undefined
    this.coreDb = options.coreDb !== undefined
      ? openPetCoreDb(options.coreDb)
      : openPetCoreDb(options.dbPath ?? dshHomePath('avenlo', 'avenlo-core.sqlite'))
    this.explicitDefaultWarehouseDir = options.defaultWarehouseDir
    this.resolvedFallbackWarehouseDir = options.defaultWarehouseDir
    this.desktopEnv = options.env ?? new WindowsDesktopEnvironment()
    this.openExplorer = options.openInExplorer ?? defaultOpenInExplorer
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('pet: file organizer is closed')
    }
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('pet: file organizer is closed'))
    }
    const guarded = (): Promise<T> => {
      if (this.closed) {
        return Promise.reject(new Error('pet: file organizer is closed'))
      }
      return task()
    }
    const run = this.opQueue.then(guarded, guarded)
    this.opQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Resolve effective warehouse root path synchronously for a given pet setting.
   * @param overrideDir - Optional custom absolute warehouse directory configured by the owner.
   * @returns Validated normalized warehouse root path.
   */
  resolveWarehouseRoot(overrideDir?: string): string {
    if (overrideDir !== undefined) {
      return validateExplicitWarehouseDir(overrideDir, isRestrictedOrganizerPath)
    }
    return normalize(this.resolvedFallbackWarehouseDir ?? defaultPetWarehouseDir(undefined, this.desktopEnv))
  }

  /**
   * Resolve effective warehouse root path asynchronously, querying Windows KnownFolder (`MyDocuments`)
   * with UTF-8 output when no explicit warehouse override or constructor default was configured.
   */
  async resolveWarehouseRootAsync(overrideDir?: string, signal?: AbortSignal): Promise<string> {
    if (overrideDir !== undefined) {
      return validateExplicitWarehouseDir(overrideDir, isRestrictedOrganizerPath)
    }
    if (this.explicitDefaultWarehouseDir !== undefined) {
      return normalize(this.explicitDefaultWarehouseDir)
    }
    if (this.resolvedFallbackWarehouseDir !== undefined) {
      return normalize(this.resolvedFallbackWarehouseDir)
    }
    const customResolver = this.options.resolveDefaultWarehouseDir
    const resolved = customResolver !== undefined
      ? await customResolver(signal)
      : await resolvePetDefaultWarehouseDir(signal, this.desktopEnv)
    if (signal?.aborted !== true) {
      this.resolvedFallbackWarehouseDir = resolved
    }
    return normalize(resolved)
  }

  /**
   * List supported built-in organization categories.
   * @returns Read-only list of built-in semantic folder names.
   */
  listCategories(): readonly string[] {
    return PET_ORGANIZE_CATEGORIES
  }

  /**
   * Preview planned moves and skip reasons for candidate paths without creating folders,
   * opening the SQLite ledger, or mutating any files on disk.
   * @param rawPaths - Candidate absolute local file paths to evaluate.
   * @param options - Optional custom warehouse root, user rules, and cancellation signal.
   * @returns Read-only list of discriminated dry-run preview outcomes.
   */
  async previewOrganizeFiles(
    rawPaths: readonly string[],
    options: {
      readonly warehouseDir?: string
      readonly rules?: PetOrganizeUserRules
      readonly isCloudPlaceholder?: CloudPlaceholderDetector
      readonly signal?: AbortSignal
    } = {},
  ): Promise<readonly PetOrganizePreviewItem[]> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      const warehouseRoot = await this.resolveWarehouseRootAsync(options.warehouseDir, options.signal)
      const realWarehouseRoot = await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
      const normalizedRules = normalizeOrganizeUserRules(options.rules)
      const cloudDetector = options.isCloudPlaceholder ?? this.options.isCloudPlaceholder
      if (cloudDetector === undefined) {
        await warmWindowsCloudPlaceholderCache(rawPaths, options.signal, this.desktopEnv)
      }

      const items: PetOrganizePreviewItem[] = []
      const seenBatchPaths = new Set<string>()
      const plannedDestKeys = new Set<string>()

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        const evaluated = await evaluateOrganizeCandidate(
          rawPath,
          warehouseRoot,
          normalizedRules,
          seenBatchPaths,
          realWarehouseRoot,
          { isCloudPlaceholder: cloudDetector, signal: options.signal, env: this.desktopEnv },
        )
        if (evaluated.kind === 'duplicate') continue
        if (evaluated.kind === 'skip') {
          items.push({
            action: 'skip',
            sourcePath: evaluated.sourcePath,
            reason: evaluated.reason,
            detail: evaluated.previewDetail,
          })
          continue
        }
        const plannedDestPath = await resolveNonOverwritingDest(
          evaluated.destDir,
          basename(evaluated.sourcePath),
          plannedDestKeys,
        )
        items.push({
          action: 'move',
          sourcePath: evaluated.sourcePath,
          targetCategory: evaluated.targetCategory,
          plannedDestPath,
          reason: evaluated.reason,
          matchedCustomRule: evaluated.matchedCustomRule,
        })
      }

      return items
    })
  }

  /**
   * Organize one or more regular local files into semantic folders without ever deleting originals.
   * @param rawPaths - Candidate absolute local file paths to move into the warehouse.
   * @param options - Optional pet identifier, custom warehouse root, user rules, and cancellation signal.
   * @returns Batch organization summary with moved entries and per-file failure reasons.
   */
  async organizeFiles(
    rawPaths: readonly string[],
    options: {
      readonly petId?: string
      readonly warehouseDir?: string
      readonly signal?: AbortSignal
      readonly rules?: PetOrganizeUserRules
      readonly isCloudPlaceholder?: CloudPlaceholderDetector
    } = {},
  ): Promise<PetOrganizeBatchResult> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      this.assertOpen()
      const warehouseRoot = await this.resolveWarehouseRootAsync(options.warehouseDir, options.signal)
      const realWarehouseRoot = await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
      await mkdir(realWarehouseRoot, { recursive: true })
      const normalizedRules = normalizeOrganizeUserRules(options.rules)
      const cloudDetector = options.isCloudPlaceholder ?? this.options.isCloudPlaceholder
      if (cloudDetector === undefined) {
        await warmWindowsCloudPlaceholderCache(rawPaths, options.signal, this.desktopEnv)
      }

      const entries: PetOrganizedEntry[] = []
      const failed: Array<{ readonly path: string; readonly reason: string }> = []
      const seenBatchPaths = new Set<string>()
      const petId = options.petId?.trim() || 'avenlo-pet'

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        this.assertOpen()
        const evaluated = await evaluateOrganizeCandidate(
          rawPath,
          warehouseRoot,
          normalizedRules,
          seenBatchPaths,
          realWarehouseRoot,
          { isCloudPlaceholder: cloudDetector, signal: options.signal, env: this.desktopEnv },
        )
        if (evaluated.kind === 'duplicate') continue
        if (evaluated.kind === 'skip') {
          failed.push({ path: evaluated.sourcePath, reason: evaluated.batchFailureReason })
          continue
        }
        const candidate = evaluated.sourcePath
        let destPath: string
        try {
          const safeDestDir = await assertSafeCategoryDestDir(
            evaluated.destDir,
            realWarehouseRoot,
            isRestrictedOrganizerPath,
          )
          options.signal?.throwIfAborted()
          this.assertOpen()
          destPath = await safeMoveFile(candidate, safeDestDir, basename(candidate), this.options.moveOps)
        } catch (err) {
          if (options.signal?.aborted === true || this.closed) throw err
          failed.push({ path: candidate, reason: err instanceof Error ? err.message : '移动文件失败' })
          continue
        }

        const finalStat = await lstat(destPath).catch(() => evaluated.latestStat)
        const finalId = captureIdentity(finalStat)
        const now = Date.now()
        const entry: PetOrganizedEntry = {
          entryId: `org-${randomUUID()}`,
          petId,
          sourcePath: candidate,
          targetPath: destPath,
          fileName: basename(destPath),
          category: evaluated.targetCategory,
          reason: evaluated.reason,
          status: 'moved',
          createdAt: now,
          updatedAt: now,
        }
        const metaJson = serializeEntryMeta({
          petId: entry.petId,
          reason: entry.reason,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          dev: finalId.dev,
          ino: finalId.ino,
          mtimeMs: finalId.mtimeMs,
        })
        try {
          this.coreDb.withImmediateTx((_db, prepare) => {
            prepare(`
              INSERT INTO pet_organized_entries
                (id, batch_id, source_path, dest_path, category, file_name, size_bytes, sha256, organized_at, status, undone_at, error)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
            `).run(
              entry.entryId, entry.petId, entry.sourcePath, entry.targetPath, entry.category,
              entry.fileName, finalId.size, metaJson, entry.createdAt, entry.status,
            )
          })
          entries.push(entry)
        } catch (dbErr) {
          await revertOrganizedMoveBestEffort(destPath, dirname(candidate), basename(candidate), this.options.moveOps)
          if (this.closed) throw dbErr
          failed.push({ path: candidate, reason: dbErr instanceof Error ? dbErr.message : '写入归档账本失败' })
        }
      }

      const primaryEntry = entries[0]
      return {
        ok: entries.length > 0,
        entries,
        failed,
        ...(primaryEntry === undefined ? {} : {
          primaryEntry,
          primaryCategory: primaryEntry.category,
          reason: primaryEntry.reason,
        }),
      }
    })
  }

  /**
   * Move an already-organized entry into a different semantic folder under the warehouse root.
   * @param entryId - Ledger entry identifier to move.
   * @param newCategory - Target semantic category folder name.
   * @param options - Optional custom warehouse root and cancellation signal.
   * @returns Updated organized entry record after refiling.
   */
  private async relocateEntry(
    entryId: string,
    options: {
      readonly signal?: AbortSignal
      readonly missingFileError: string
      readonly onUndone: (row: StoredRow) => PetOrganizedEntry
      readonly resolveTarget: (row: StoredRow) => {
        readonly moved: boolean
        readonly destDir: string
        readonly warehouseRoot?: string
        readonly preferredName: string
      }
      readonly updateRow: (prepare: (sql: string) => StatementSync, row: StoredRow, nextTarget: string, now: number) => void
    },
  ): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      this.assertOpen()
      const row = this.coreDb.withRead(
        (_db, prepare) => parseOptionalStoredRow(prepare('SELECT * FROM pet_organized_entries WHERE id = ?').get(entryId)),
        undefined,
      )
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      if (row.status === 'undone') return options.onUndone(row)
      const currentStat = await lstat(row.dest_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile() || currentStat.isSymbolicLink()) {
        throw new Error(options.missingFileError)
      }
      const safeSource = await resolveSafeSourceRealPath(row.dest_path, classifyRestrictedPath)
      if (!safeSource.ok) throw new Error(safeSource.detail)
      const { moved, destDir, warehouseRoot, preferredName } = options.resolveTarget(row)
      let safeDestDir = destDir
      if (moved) {
        if (warehouseRoot !== undefined) {
          const realRoot = await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
          safeDestDir = await assertSafeCategoryDestDir(
            join(realRoot, basename(destDir)),
            realRoot,
            isRestrictedOrganizerPath,
          )
        } else {
          safeDestDir = await assertSafeRestoreDirRealPath(destDir, isRestrictedOrganizerPath)
        }
      }
      const nextTarget = moved
        ? await safeMoveFile(row.dest_path, safeDestDir, preferredName, this.options.moveOps)
        : row.dest_path
      try {
        return this.coreDb.withImmediateTx((_db, prepare) => {
          options.updateRow(prepare, row, nextTarget, Date.now())
          return rowToEntry(parseStoredRow(prepare('SELECT * FROM pet_organized_entries WHERE id = ?').get(entryId)))
        })
      } catch (dbErr) {
        if (moved) {
          await revertOrganizedMoveBestEffort(
            nextTarget,
            dirname(row.dest_path),
            basename(row.dest_path),
            this.options.moveOps,
          )
        }
        throw dbErr
      }
    })
  }

  /**
   * Re-file an already organized entry into a user-selected category folder and update the ledger.
   * @param entryId - Ledger entry identifier to move.
   * @param newCategory - Target category folder name.
   * @param options - Optional warehouse root override and abort signal.
   * @returns Updated organized entry record.
   */
  async refileEntry(
    entryId: string,
    newCategory: string,
    options: { readonly warehouseDir?: string; readonly signal?: AbortSignal } = {},
  ): Promise<PetOrganizedEntry> {
    const cleanCategory = sanitizeCategoryName(newCategory)
    return this.relocateEntry(entryId, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      missingFileError: 'pet: 原归档文件已不在仓库目标位置',
      onUndone: () => { throw new Error('pet: 该文件已撤回原位，无法改放') },
      resolveTarget: (row) => {
        const root = options.warehouseDir ? this.resolveWarehouseRoot(options.warehouseDir) : dirname(dirname(row.dest_path))
        const destDir = join(root, cleanCategory)
        return {
          moved: !sameDirectory(dirname(row.dest_path), destDir),
          destDir,
          warehouseRoot: root,
          preferredName: row.file_name,
        }
      },
      updateRow: (prepare, row, nextTarget, now) => {
        const meta = parseEntryMeta(row.sha256)
        const nextMeta = serializeEntryMeta({ ...meta, createdAt: meta.createdAt ?? row.organized_at, updatedAt: now })
        prepare(`
          UPDATE pet_organized_entries
          SET dest_path = ?, file_name = ?, category = ?, status = 'refiled', organized_at = ?, sha256 = ?
          WHERE id = ?
        `).run(nextTarget, basename(nextTarget), cleanCategory, now, nextMeta, entryId)
      },
    })
  }

  /**
   * Restore a previously organized file safely back to its original folder without overwriting.
   * @param entryId - Ledger entry identifier to revert.
   * @param signal - Optional cancellation signal.
   * @returns Updated organized entry marked as `undone`.
   */
  async undoEntry(entryId: string, signal?: AbortSignal): Promise<PetOrganizedEntry> {
    return this.relocateEntry(entryId, {
      ...(signal === undefined ? {} : { signal }),
      missingFileError: 'pet: 待撤回文件已不在当前仓库位置',
      onUndone: rowToEntry,
      resolveTarget: row => ({ moved: true, destDir: dirname(row.source_path), preferredName: basename(row.source_path) }),
      updateRow: (prepare, row, restoredPath, now) => {
        const meta = parseEntryMeta(row.sha256)
        const nextMeta = serializeEntryMeta({ ...meta, createdAt: meta.createdAt ?? row.organized_at, updatedAt: now })
        prepare(`
          UPDATE pet_organized_entries
          SET dest_path = ?, file_name = ?, status = 'undone', organized_at = ?, undone_at = ?, sha256 = ?
          WHERE id = ?
        `).run(restoredPath, basename(restoredPath), now, now, nextMeta, entryId)
      },
    })
  }

  /**
   * Reveal the organized entry's current file inside OS Explorer / Finder without spawning a shell.
   * @param entryId - Ledger entry identifier to locate.
   * @param signal - Optional cancellation signal.
   * @returns Matched organized entry record.
   */
  async openEntryInExplorer(entryId: string, signal?: AbortSignal): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      signal?.throwIfAborted()
      this.assertOpen()
      const row = this.coreDb.withRead(
        (_db, prepare) => parseOptionalStoredRow(prepare('SELECT * FROM pet_organized_entries WHERE id = ?').get(entryId)),
        undefined,
      )
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      const currentStat = await lstat(row.dest_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile()) {
        throw new Error('pet: 目标文件已不存在，无法打开定位')
      }
      this.openExplorer(row.dest_path)
      return rowToEntry(row)
    })
  }

  /**
   * Return bounded recent organized entries ordered newest-first.
   * @param limit - Maximum number of ledger entries to return (clamped to `1..50`).
   * @returns Newest-first list of organized entries.
   */
  listRecentEntries(limit = 20): readonly PetOrganizedEntry[] {
    this.assertOpen()
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
    return this.coreDb.withRead((_db, prepare) => (
      prepare('SELECT * FROM pet_organized_entries ORDER BY organized_at DESC, rowid DESC LIMIT ?')
        .all(safeLimit)
        .map(parseStoredRow)
        .map(rowToEntry)
    ), [])
  }

  /**
   * Query organized ledger entries newest-first with optional status, category, and limit filters
   * without creating or mutating SQLite files or directories on disk.
   * @param options - Optional limit (`1..200`, default `50`), status filter (`moved` | `undone` | `all`), and category filter.
   * @returns Newest-first list of matching organized entries.
   */
  listEntries(options?: PetListOrganizedEntriesRequest): readonly PetOrganizedEntry[] {
    this.assertOpen()
    const safeLimit = clampOrganizedEntriesLimit(options?.limit)
    const rawStatus: unknown = options?.status ?? 'all'
    if (rawStatus !== 'all' && rawStatus !== 'moved' && rawStatus !== 'undone') {
      throw new Error('pet: invalid organize entry status filter')
    }
    const category = options?.category?.trim()
    if (category !== undefined && category.length > 0 && hasAsciiControl(category)) {
      return []
    }

    return this.coreDb.withRead((_db, prepare) => {
      const conditions: string[] = []
      const params: Array<string | number> = []
      if (rawStatus === 'moved') {
        conditions.push("status IN ('moved', 'refiled')")
      } else if (rawStatus === 'undone') {
        conditions.push("status = 'undone'")
      }
      if (category !== undefined && category.length > 0) {
        conditions.push('category = ?')
        params.push(category)
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
      params.push(safeLimit)
      const sql = `SELECT * FROM pet_organized_entries ${whereClause} ORDER BY organized_at DESC, rowid DESC LIMIT ?`
      return prepare(sql).all(...params).map(parseStoredRow).map(rowToEntry)
    }, [])
  }

  /** Close underlying SQLite database handle cleanly on plugin unload. */
  close(): void {
    this.closed = true
    if (this.ownsDb) this.coreDb.close()
  }
}

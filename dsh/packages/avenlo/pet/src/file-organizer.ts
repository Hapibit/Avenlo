/**
 * Pure TypeScript, zero-Python reversible file organizer and `node:sqlite` undo ledger
 * for desktop pet file drops and opt-in desktop file discovery.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { reportPetUnexpectedFallback } from './ephemeral-chat.ts'
import {
  assertSafeCategoryDestDir,
  assertSafeRestoreDirRealPath,
  assertSafeWarehouseRealPath,
  atomicSafeMoveFile,
  isUncOrDevicePath,
  resolveSafeSourceRealPath,
  validateExplicitWarehouseDir,
} from './file-organizer-security.ts'
import {
  PET_ORGANIZE_CATEGORIES,
  classifySniffedFile,
  resolveOrganizeTarget,
  sniffLocalFile,
} from './file-organizer-sniff.ts'
import { hasAsciiControl, isSensitiveCredentialPath } from './shared.ts'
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

export {
  PET_ORGANIZE_CATEGORIES,
  classifySniffedFile,
  resolveOrganizeTarget,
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

/** Default repository directory created under the user's Documents folder. */
export const DEFAULT_PET_WAREHOUSE_DIR_NAME = 'Avenlo大肥鱼仓库'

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
 * @param homeDirectory - Optional user home directory override (defaults to `os.homedir()`).
 * @returns Absolute path to the default pet warehouse folder.
 */
export function defaultPetWarehouseDir(homeDirectory = homedir()): string {
  return join(homeDirectory, 'Documents', DEFAULT_PET_WAREHOUSE_DIR_NAME)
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

async function safeMoveFile(srcPath: string, destDir: string, preferredName: string): Promise<string> {
  if (isUncOrDevicePath(srcPath) || isUncOrDevicePath(destDir)) {
    throw new Error('pet: invalid UNC or device path')
  }
  return atomicSafeMoveFile(srcPath, destDir, preferredName)
}

const ORGANIZER_CLEANUP_CODES = new Set(['ENOENT'])

function closeOrganizerDbBestEffort(db: DatabaseSync): void {
  try {
    db.close()
  } catch (error: unknown) {
    if (error instanceof Error && /not open|closed/iu.test(error.message)) return
    reportPetUnexpectedFallback('organizer-db-close', error)
  }
}

async function revertOrganizedMoveBestEffort(sourcePath: string, targetDir: string, targetName: string): Promise<void> {
  await assertSafeRestoreDirRealPath(targetDir, isRestrictedOrganizerPath)
    .then(safeDir => safeMoveFile(sourcePath, safeDir, targetName))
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

export async function evaluateOrganizeCandidate(
  rawPath: string,
  warehouseRoot: string,
  normalizedRules: NormalizedOrganizeUserRules,
  seenBatchPaths: Set<string>,
  realWarehouseRoot?: string,
): Promise<CandidateEvaluation> {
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
  const safeReal = await resolveSafeSourceRealPath(candidate, classifyRestrictedPath)
  if (!safeReal.ok) {
    const batchReason = safeReal.reason === 'restricted' || safeReal.reason === 'transient'
      ? '安全策略拦截敏感凭据、密钥或系统/临时文件' : safeReal.detail
    return skipCandidate(candidate, safeReal.reason, safeReal.detail, batchReason)
  }
  if (initialStat.size > MAX_ORGANIZE_FILE_BYTES) {
    return skipCandidate(candidate, 'too-large', '文件超过 512 MiB 整理上限')
  }
  const initialId = captureIdentity(initialStat)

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
  readonly dbPath: string
  readonly defaultWarehouseDir?: string
  readonly openInExplorer?: (filePath: string) => void
}

const StoredRowSchema = z.object({
  entry_id: z.string(),
  pet_id: z.string(),
  source_path: z.string(),
  target_path: z.string(),
  file_name: z.string(),
  category: z.string(),
  reason: z.string(),
  dev: z.string(),
  ino: z.string(),
  size: z.number(),
  mtime_ms: z.number(),
  status: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
})

type StoredRow = z.infer<typeof StoredRowSchema>

function parseStoredRow(raw: unknown): StoredRow {
  if (typeof raw !== 'object' || raw === null) throw new Error('pet: invalid organized_entries row')
  const parsed = StoredRowSchema.safeParse(raw)
  if (!parsed.success) throw new Error('pet: corrupted organized_entries row')
  return parsed.data
}

function parseOptionalStoredRow(raw: unknown): StoredRow | undefined {
  return raw === undefined ? undefined : parseStoredRow(raw)
}

function rowToEntry(row: StoredRow): PetOrganizedEntry {
  const status: PetOrganizedEntry['status'] = row.status === 'refiled' || row.status === 'undone' ? row.status : 'moved'
  return {
    entryId: row.entry_id,
    petId: row.pet_id,
    sourcePath: row.source_path,
    targetPath: row.target_path,
    fileName: row.file_name,
    category: row.category,
    reason: row.reason,
    status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Owns reversible local file organization into categorized warehouse folders backed by `node:sqlite`.
 */
export class PetFileOrganizer {
  private db: DatabaseSync | undefined
  private closed = false
  private readonly stmtCache = new Map<string, StatementSync>()
  private opQueue: Promise<unknown> = Promise.resolve()
  private readonly fallbackWarehouseDir: string
  private readonly openExplorer: (filePath: string) => void

  constructor(private readonly options: PetFileOrganizerOptions) {
    this.fallbackWarehouseDir = options.defaultWarehouseDir ?? defaultPetWarehouseDir()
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

  private prepareCached(db: DatabaseSync, sql: string): StatementSync {
    this.assertOpen()
    if (db !== this.db) {
      return db.prepare(sql)
    }
    let stmt = this.stmtCache.get(sql)
    if (stmt === undefined) {
      stmt = db.prepare(sql)
      this.stmtCache.set(sql, stmt)
    }
    return stmt
  }

  private ensureDb(): DatabaseSync {
    this.assertOpen()
    if (this.db !== undefined) return this.db
    if (this.options.dbPath !== ':memory:') {
      mkdirSync(dirname(this.options.dbPath), { recursive: true })
    }
    const db = new DatabaseSync(this.options.dbPath)
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS organized_entries (
          entry_id TEXT PRIMARY KEY,
          pet_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          target_path TEXT NOT NULL,
          file_name TEXT NOT NULL,
          category TEXT NOT NULL,
          reason TEXT NOT NULL,
          dev TEXT NOT NULL,
          ino TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_organized_updated ON organized_entries(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_updated_order ON organized_entries(updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_status_updated ON organized_entries(status, updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_organized_pet_status_updated ON organized_entries(pet_id, status, updated_at DESC, created_at DESC);
      `)
    } catch (err) {
      closeOrganizerDbBestEffort(db)
      throw err
    }
    this.db = db
    return db
  }

  /**
   * Resolve effective warehouse root path for a given pet setting.
   * @param overrideDir - Optional custom absolute warehouse directory configured by the owner.
   * @returns Validated normalized warehouse root path.
   */
  resolveWarehouseRoot(overrideDir?: string): string {
    if (overrideDir !== undefined) {
      return validateExplicitWarehouseDir(overrideDir, isRestrictedOrganizerPath)
    }
    return normalize(this.fallbackWarehouseDir)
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
      readonly signal?: AbortSignal
    } = {},
  ): Promise<readonly PetOrganizePreviewItem[]> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      const warehouseRoot = this.resolveWarehouseRoot(options.warehouseDir)
      const realWarehouseRoot = await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
      const normalizedRules = normalizeOrganizeUserRules(options.rules)

      const items: PetOrganizePreviewItem[] = []
      const seenBatchPaths = new Set<string>()
      const plannedDestKeys = new Set<string>()

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        const evaluated = await evaluateOrganizeCandidate(rawPath, warehouseRoot, normalizedRules, seenBatchPaths, realWarehouseRoot)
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
    } = {},
  ): Promise<PetOrganizeBatchResult> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      if (this.options.dbPath !== ':memory:') {
        await mkdir(dirname(this.options.dbPath), { recursive: true })
      }
      const db = this.ensureDb()
      const warehouseRoot = this.resolveWarehouseRoot(options.warehouseDir)
      const realWarehouseRoot = await assertSafeWarehouseRealPath(warehouseRoot, isRestrictedOrganizerPath)
      await mkdir(realWarehouseRoot, { recursive: true })
      const normalizedRules = normalizeOrganizeUserRules(options.rules)

      const entries: PetOrganizedEntry[] = []
      const failed: Array<{ readonly path: string; readonly reason: string }> = []
      const seenBatchPaths = new Set<string>()
      const pendingInserts: Array<{
        readonly entry: PetOrganizedEntry
        readonly finalId: ReturnType<typeof captureIdentity>
        readonly candidate: string
        readonly destPath: string
      }> = []
      const petId = options.petId?.trim() || 'avenlo-pet'

      for (const rawPath of rawPaths) {
        options.signal?.throwIfAborted()
        const evaluated = await evaluateOrganizeCandidate(rawPath, warehouseRoot, normalizedRules, seenBatchPaths, realWarehouseRoot)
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
          destPath = await safeMoveFile(candidate, safeDestDir, basename(candidate))
        } catch (err) {
          failed.push({ path: candidate, reason: err instanceof Error ? err.message : '移动文件失败' })
          continue
        }

        const finalStat = await lstat(destPath).catch(() => evaluated.latestStat)
        const finalId = captureIdentity(finalStat)
        const now = Date.now()
        const entryId = `org-${randomUUID()}`
        const entry: PetOrganizedEntry = {
          entryId,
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
        pendingInserts.push({ entry, finalId, candidate, destPath })
      }

      if (pendingInserts.length > 0) {
        const insertStmt = this.prepareCached(db, `
          INSERT INTO organized_entries
            (entry_id, pet_id, source_path, target_path, file_name, category, reason, dev, ino, size, mtime_ms, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        let batchCommitted = false
        try {
          db.exec('BEGIN IMMEDIATE')
          for (const item of pendingInserts) {
            const { entry, finalId } = item
            insertStmt.run(
              entry.entryId, entry.petId, entry.sourcePath, entry.targetPath, entry.fileName,
              entry.category, entry.reason, finalId.dev, finalId.ino, finalId.size, finalId.mtimeMs,
              entry.status, entry.createdAt, entry.updatedAt,
            )
          }
          db.exec('COMMIT')
          batchCommitted = true
          for (const item of pendingInserts) {
            entries.push(item.entry)
          }
        } catch {
          try {
            db.exec('ROLLBACK')
          } catch (rollbackErr: unknown) {
            if (!(rollbackErr instanceof Error && /no transaction/iu.test(rollbackErr.message))) {
              reportPetUnexpectedFallback('organizer-sqlite-rollback', rollbackErr)
            }
          }
        }

        if (!batchCommitted) {
          for (const item of pendingInserts) {
            const { entry, finalId, candidate, destPath } = item
            try {
              insertStmt.run(
                entry.entryId, entry.petId, entry.sourcePath, entry.targetPath, entry.fileName,
                entry.category, entry.reason, finalId.dev, finalId.ino, finalId.size, finalId.mtimeMs,
                entry.status, entry.createdAt, entry.updatedAt,
              )
              entries.push(entry)
            } catch (dbErr) {
              await revertOrganizedMoveBestEffort(destPath, dirname(candidate), basename(candidate))
              failed.push({ path: candidate, reason: dbErr instanceof Error ? dbErr.message : '写入归档账本失败' })
            }
          }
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
      readonly updateRow: (db: DatabaseSync, row: StoredRow, nextTarget: string, now: number) => void
    },
  ): Promise<PetOrganizedEntry> {
    return this.withLock(async () => {
      options.signal?.throwIfAborted()
      const db = this.ensureDb()
      const row = parseOptionalStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      if (row.status === 'undone') return options.onUndone(row)
      const currentStat = await lstat(row.target_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile() || currentStat.isSymbolicLink()) {
        throw new Error(options.missingFileError)
      }
      const safeSource = await resolveSafeSourceRealPath(row.target_path, classifyRestrictedPath)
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
      const nextTarget = moved ? await safeMoveFile(row.target_path, safeDestDir, preferredName) : row.target_path
      try {
        options.updateRow(db, row, nextTarget, Date.now())
      } catch (dbErr) {
        if (moved) await revertOrganizedMoveBestEffort(nextTarget, dirname(row.target_path), basename(row.target_path))
        throw dbErr
      }
      return rowToEntry(parseStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId)))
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
        const root = options.warehouseDir ? this.resolveWarehouseRoot(options.warehouseDir) : dirname(dirname(row.target_path))
        const destDir = join(root, cleanCategory)
        return {
          moved: !sameDirectory(dirname(row.target_path), destDir),
          destDir,
          warehouseRoot: root,
          preferredName: row.file_name,
        }
      },
      updateRow: (db, _row, nextTarget, now) => {
        this.prepareCached(db, `
          UPDATE organized_entries SET target_path = ?, file_name = ?, category = ?, status = 'refiled', updated_at = ?
          WHERE entry_id = ?
        `).run(nextTarget, basename(nextTarget), cleanCategory, now, entryId)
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
      updateRow: (db, _row, restoredPath, now) => {
        this.prepareCached(db, `
          UPDATE organized_entries SET target_path = ?, file_name = ?, status = 'undone', updated_at = ? WHERE entry_id = ?
        `).run(restoredPath, basename(restoredPath), now, entryId)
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
      const db = this.ensureDb()
      const row = parseOptionalStoredRow(this.prepareCached(db, 'SELECT * FROM organized_entries WHERE entry_id = ?').get(entryId))
      if (row === undefined) throw new Error('pet: 未找到该归档记录')
      const currentStat = await lstat(row.target_path).catch(() => undefined)
      if (currentStat === undefined || !currentStat.isFile()) {
        throw new Error('pet: 目标文件已不存在，无法打开定位')
      }
      this.openExplorer(row.target_path)
      return rowToEntry(row)
    })
  }

  /**
   * Return bounded recent organized entries ordered newest-first.
   * @param limit - Maximum number of ledger entries to return (clamped to `1..50`).
   * @returns Newest-first list of organized entries.
   */
  listRecentEntries(limit = 20): readonly PetOrganizedEntry[] {
    const db = this.ensureDb()
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)))
    const rows = this.prepareCached(db, 'SELECT * FROM organized_entries ORDER BY updated_at DESC LIMIT ?').all(safeLimit).map(parseStoredRow)
    return rows.map(rowToEntry)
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

    let db: DatabaseSync
    let temporaryReadOnly = false
    if (this.db !== undefined) {
      db = this.db
    } else {
      if (this.options.dbPath === ':memory:' || !existsSync(this.options.dbPath)) {
        return []
      }
      db = new DatabaseSync(this.options.dbPath, { readOnly: true })
      temporaryReadOnly = true
    }

    try {
      if (temporaryReadOnly) {
        const table = db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'organized_entries'",
        ).get()
        if (table === undefined) return []
      }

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
      const sql = `SELECT * FROM organized_entries ${whereClause} ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`
      return db.prepare(sql).all(...params).map(parseStoredRow).map(rowToEntry)
    } finally {
      if (temporaryReadOnly) closeOrganizerDbBestEffort(db)
    }
  }

  /** Close underlying SQLite database handle cleanly on plugin unload. */
  close(): void {
    this.closed = true
    this.stmtCache.clear()
    if (this.db !== undefined) {
      closeOrganizerDbBestEffort(this.db)
      this.db = undefined
    }
  }
}

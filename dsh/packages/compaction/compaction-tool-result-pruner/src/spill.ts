/** Reversible disk-spill offloading, spill-locator re-exports, and ephemeral spill lifecycle. */

import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync, type Stats,
} from 'node:fs'
import { chmod, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  assertSafeSpillPath,
  AUTO_SPILL_DIR_PREFIX,
  DEFAULT_AUTO_SPILL_TTL_MS,
  DEFAULT_SPILL_MIN_CHARS,
  isNoSpillToolName,
  isUnsafeSpillPath,
} from './config.ts'
import {
  collectTextPayload,
  extractSpillLocators,
  formatSpillCapExceededNotice,
  formatSpillFileNames,
  formatSpillLocatorLine,
  sanitizeSpillSegment,
} from './spill-locators.ts'

export {
  cleanMatchedSpillLocator,
  compactSpillLocator,
  extractSpillLocators,
  MAX_SPILL_LOCATOR_CHARS,
  sanitizeSpillSegment,
  SPILL_LOCATOR_RE,
} from './spill-locators.ts'

const MAX_SPILL_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_SESSION_SPILL_BYTES = 64 * 1024 * 1024
const DEFAULT_ASYNC_SPILL_CONCURRENCY = 8
const MAX_ASYNC_SPILL_CONCURRENCY = 8
const AUTO_SPILL_ROOT_RE = /^dsh-tool-spill-[A-Za-z0-9]{6}$/u
const RM_RETRY_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 20 } as const
const DEFAULT_AUTO_SPILL_BASE_DIR = resolve(tmpdir())

/** Diagnostic emitted when a spill write or cleanup operation fails. */
export interface SpillDiagnostic {
  /** Lifecycle stage where the filesystem operation failed. */
  readonly operation: 'spill-write' | 'spill-cleanup' | 'sweep' | 'chmod'
  /** Target path involved in the failing filesystem call. */
  readonly path: string
  /** Human-readable error summary extracted from the caught failure. */
  readonly message: string
  /** Raw thrown error value for caller inspection. */
  readonly error: unknown
}

/** Persistence mode for {@link AutoSpillManager.maybeSpillOriginalContent}. */
export type AutoSpillWriteMode = 'async' | 'sync'

/** Configuration options for {@link AutoSpillManager}. */
export interface AutoSpillManagerOptions {
  /** Optional diagnostic callback for filesystem failures. */
  readonly onError?: (diagnostic: SpillDiagnostic) => void
  /** Spill persistence strategy: `'async'` (default, flush-barriered) or `'sync'` (immediate atomic write). */
  readonly writeMode?: AutoSpillWriteMode
  /** Maximum concurrent async spill writes (default `8`, clamped to `1..8`). */
  readonly maxConcurrency?: number
  /** Maximum cumulative spilled bytes tracked per session before cap notices are emitted (default `64 MiB`). */
  readonly maxSessionSpillBytes?: number
  /** Parent directory where ephemeral `'auto'` spill roots are created (defaults to `os.tmpdir()`). */
  readonly autoSpillBaseDir?: string
}

/** Metadata describing one spilled payload or cap-exceeded notice. */
export interface SpilledOutputInfo {
  /** Absolute path to the spilled file when written to disk. */
  readonly path?: string
  /** Human- and model-readable locator line injected into pruned output. */
  readonly locatorLine: string
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function emitSpillDiagnostic(diagnostic: SpillDiagnostic, onError?: (diagnostic: SpillDiagnostic) => void): void {
  if (onError !== undefined) {
    onError(diagnostic)
    return
  }
  console.warn(
    `[compaction-tool-result-pruner] ${diagnostic.operation} failed for "${diagnostic.path}": ${diagnostic.message}`,
  )
}

/**
 * Non-blocking async TTL sweep for orphaned `dsh-tool-spill-*` temp directories left behind by dead processes.
 * Skips symlinks, non-directories, `activeRoot`, and directories not owned by the current user on POSIX.
 * @param baseDir - parent directory to scan (defaults to `os.tmpdir()`).
 * @param maxAgeMs - maximum age in milliseconds before a stale auto-spill dir is removed.
 * @param activeRoot - optional live auto-spill root owned by the caller to preserve.
 * @param onError - optional diagnostic callback for filesystem failures.
 * @returns count of removed stale directories.
 */
export async function sweepStaleAutoSpillDirsAsync(
  baseDir: string = tmpdir(),
  maxAgeMs: number = DEFAULT_AUTO_SPILL_TTL_MS,
  activeRoot?: string,
  onError?: (diagnostic: SpillDiagnostic) => void,
): Promise<number> {
  if (isUnsafeSpillPath(baseDir)) {
    const error = /* plain-error: reject unsafe sweep base directory before fs calls. */ new Error(
      `sweep: unsafe spill base directory rejected: ${baseDir.replaceAll('\0', '\\0')}`,
    )
    emitSpillDiagnostic({ operation: 'sweep', path: baseDir, message: error.message, error }, onError)
    return 0
  }
  let entries: string[]
  try {
    entries = await readdir(baseDir)
  } catch (error: unknown) {
    if (!isEnoent(error)) {
      emitSpillDiagnostic({ operation: 'sweep', path: baseDir, message: formatErrorMessage(error), error }, onError)
    }
    return 0
  }
  const resolvedActive = activeRoot === undefined ? undefined : resolve(activeRoot)
  const cutoffMs = Date.now() - Math.max(0, maxAgeMs)
  let removed = 0
  for (const name of entries) {
    if (!AUTO_SPILL_ROOT_RE.test(name)) continue
    const candidate = resolve(baseDir, name)
    if (resolvedActive !== undefined && candidate === resolvedActive) continue
    try {
      const stats = await lstat(candidate)
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue
      if (process.platform !== 'win32' && process.geteuid !== undefined) {
        if (stats.uid !== process.geteuid() || (stats.mode & 0o022) !== 0) continue
      }
      if (stats.mtimeMs >= cutoffMs) continue
      await rm(candidate, RM_RETRY_OPTIONS)
      removed += 1
    } catch (error: unknown) {
      if (!isEnoent(error)) {
        emitSpillDiagnostic({ operation: 'sweep', path: candidate, message: formatErrorMessage(error), error }, onError)
      }
    }
  }
  return removed
}

function assertDirectoryStats(stats: Stats, targetPath: string): void {
  if (stats.isSymbolicLink()) {
    throw /* plain-error: refuse to spill into a symbolic link directory. */ new Error(
      `spill directory must not be a symbolic link: ${targetPath}`,
    )
  }
  if (!stats.isDirectory()) {
    throw /* plain-error: refuse to spill into a non-directory path. */ new Error(
      `spill directory is not a directory: ${targetPath}`,
    )
  }
}

function nextParentDir(current: string, stopRoot: string, checkStop: boolean): string | undefined {
  const parent = dirname(current)
  if (parent === current || (checkStop && current === stopRoot)) return undefined
  return parent
}

function assertNonSymlinkDirectory(dirPath: string, allowMissing: boolean): void {
  assertSafeSpillPath(dirPath, 'spill directory')
  const stopRoot = DEFAULT_AUTO_SPILL_BASE_DIR
  let current: string | undefined = resolve(dirPath)
  let checkedTarget = false
  while (current !== undefined) {
    try {
      assertDirectoryStats(lstatSync(current), current)
      checkedTarget = true
    } catch (error: unknown) {
      if (!checkedTarget && allowMissing && isEnoent(error)) {
        current = nextParentDir(current, stopRoot, false)
        continue
      }
      throw error
    }
    current = nextParentDir(current, stopRoot, true)
  }
}

async function assertNonSymlinkDirectoryAsync(dirPath: string, allowMissing: boolean): Promise<void> {
  assertSafeSpillPath(dirPath, 'spill directory')
  const stopRoot = DEFAULT_AUTO_SPILL_BASE_DIR
  let current: string | undefined = resolve(dirPath)
  let checkedTarget = false
  while (current !== undefined) {
    try {
      assertDirectoryStats(await lstat(current), current)
      checkedTarget = true
    } catch (error: unknown) {
      if (!checkedTarget && allowMissing && isEnoent(error)) {
        current = nextParentDir(current, stopRoot, false)
        continue
      }
      throw error
    }
    current = nextParentDir(current, stopRoot, true)
  }
}

function ensureSecureDirectorySync(rootDir: string, sessionFolder: string, allowMissingRoot: boolean): void {
  assertNonSymlinkDirectory(rootDir, allowMissingRoot)
  assertNonSymlinkDirectory(sessionFolder, true)
  mkdirSync(sessionFolder, { recursive: true, mode: 0o700 })
  assertNonSymlinkDirectory(sessionFolder, false)
  if (process.platform !== 'win32') chmodSync(sessionFolder, 0o700)
}

function atomicWriteSpillFileSync(params: {
  readonly sessionFolder: string
  readonly finalPath: string
  readonly tmpPath: string
  readonly fullText: string
  readonly ensureRoot?: { readonly rootDir: string; readonly allowMissingRoot: boolean }
  readonly verifyFolder: boolean
  readonly onDiagnostic: (diagnostic: SpillDiagnostic) => void
  readonly onFailure?: () => void
}): boolean {
  let wroteTemp = false
  try {
    if (params.ensureRoot !== undefined) {
      ensureSecureDirectorySync(params.ensureRoot.rootDir, params.sessionFolder, params.ensureRoot.allowMissingRoot)
    } else if (params.verifyFolder) {
      assertNonSymlinkDirectory(params.sessionFolder, false)
    }
    writeFileSync(params.tmpPath, params.fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    wroteTemp = true
    if (process.platform !== 'win32') chmodSync(params.tmpPath, 0o600)
    renameSync(params.tmpPath, params.finalPath)
    wroteTemp = false
    return true
  } catch (error: unknown) {
    params.onFailure?.()
    params.onDiagnostic({ operation: 'spill-write', path: params.finalPath, message: formatErrorMessage(error), error })
    if (wroteTemp) {
      try {
        rmSync(params.tmpPath, { force: true })
      } catch (err: unknown) {
        if (!isEnoent(err)) {
          params.onDiagnostic({ operation: 'spill-cleanup', path: params.tmpPath, message: formatErrorMessage(err), error: err })
        }
      }
    }
    return false
  }
}

/**
 * Atomically write text blocks of an oversized tool result to `spillDir` when under {@link MAX_SPILL_BYTES}.
 * @param spillDir - root directory hosting per-session spill folders.
 * @param sessionId - owning session identifier.
 * @param seq - original `tool/result` sequence number.
 * @param blocks - original tool-result content blocks.
 * @param onError - optional diagnostic callback for write or temp-cleanup failures.
 * @returns spill metadata and session folder path, or `undefined` if empty or write failed.
 */
export function spillToolOutputToDisk(
  spillDir: string,
  sessionId: string,
  seq: SessionSeq,
  blocks: readonly ContentBlock[],
  onError?: (diagnostic: SpillDiagnostic) => void,
): { readonly info: SpilledOutputInfo; readonly sessionFolder?: string } | undefined {
  assertSafeSpillPath(spillDir, 'spillDir')
  const { finalName, tmpName } = formatSpillFileNames(seq)
  const payload = collectTextPayload(blocks)
  if (payload === undefined) return undefined
  const { fullText, byteLength } = payload
  if (byteLength > MAX_SPILL_BYTES) {
    return { info: { locatorLine: formatSpillCapExceededNotice(byteLength, MAX_SPILL_BYTES) } }
  }
  const sessionFolder = join(spillDir, sanitizeSpillSegment(sessionId))
  const finalPath = join(sessionFolder, finalName)
  const ok = atomicWriteSpillFileSync({
    sessionFolder,
    finalPath,
    tmpPath: join(sessionFolder, tmpName),
    fullText,
    ensureRoot: { rootDir: spillDir, allowMissingRoot: true },
    verifyFolder: true,
    onDiagnostic: (d) => { emitSpillDiagnostic(d, onError) },
  })
  if (!ok) return undefined
  return { sessionFolder, info: { path: finalPath, locatorLine: formatSpillLocatorLine(finalPath, fullText, byteLength) } }
}

interface SessionSpillState {
  readonly sessionId: string
  readonly segment: string
  autoSessionFolder: string | undefined
  spilledBytes: number
  readonly fileBytes: Map<string, number>
  readonly committedFileBytes: Map<string, number>
  readonly fileVersions: Map<string, number>
  readonly fileTails: Map<string, Promise<void>>
  cancelled: boolean
}

interface SpillWriteContext {
  readonly state: SessionSpillState
  readonly sessionFolder: string
  readonly finalPath: string
  readonly tmpPath: string
  readonly fullText: string
  readonly byteLength: number
  readonly isAuto: boolean
  readonly version: number
}

interface QueuedSpillWrite extends SpillWriteContext {
  readonly waitForDir: Promise<void> | undefined
  readonly waitForPriorPath: Promise<void> | undefined
  readonly resolveDone: () => void
}

function clampConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_ASYNC_SPILL_CONCURRENCY
  return Math.min(MAX_ASYNC_SPILL_CONCURRENCY, Math.max(1, Math.floor(value)))
}

function resolveMaxSessionSpillBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_MAX_SESSION_SPILL_BYTES
  return Math.floor(value)
}

function trackKeyedPromise(
  map: Map<string, Set<Promise<void>>>,
  key: string,
  promise: Promise<void>,
  onRelease?: () => void,
): void {
  let set = map.get(key)
  if (set === undefined) {
    set = new Set()
    map.set(key, set)
  }
  set.add(promise)
  const release = (): void => {
    const active = map.get(key)
    if (active !== undefined) {
      active.delete(promise)
      if (active.size === 0) map.delete(key)
    }
    onRelease?.()
  }
  promise.then(release, release)
}

interface PendingDirCreation {
  readonly promise: Promise<void>
  readonly state: SessionSpillState
  readonly waitForCleanup: Promise<void>
}

/**
 * Owns ephemeral `'auto'` spill root creation, verified auto-session directory caching,
 * flush-barriered bounded-concurrency async spill writes, per-session cleanup, and instance disposal.
 */
export class AutoSpillManager {
  private autoSpillRoot: string | undefined
  private readonly ownedAutoSessionDirs = new Set<string>()
  private readonly sessionStates = new Map<string, SessionSpillState>()
  private readonly pendingWrites = new Map<string, Set<Promise<void>>>()
  private readonly pendingDirCreations = new Map<string, PendingDirCreation>()
  private readonly pendingSessionCleanups = new Map<string, Promise<void>>()
  private readonly pendingCleanupsBySession = new Map<string, Set<Promise<void>>>()
  private readonly pendingRootCleanups = new Set<Promise<void>>()
  private readonly writeQueue: QueuedSpillWrite[] = []
  private activeWriteCount = 0
  private hasSweptStaleAutoDirs = false
  private readonly onDiagnostic: ((diagnostic: SpillDiagnostic) => void) | undefined
  private readonly writeMode: AutoSpillWriteMode
  private readonly maxConcurrency: number
  private readonly maxSessionSpillBytes: number
  private readonly autoSpillBaseDir: string

  /**
   * Create an ephemeral auto-spill manager.
   * @param options - optional diagnostic callback, write mode, concurrency, and session cap configuration.
   */
  constructor(options?: AutoSpillManagerOptions) {
    this.onDiagnostic = options?.onError
    this.writeMode = options?.writeMode ?? 'async'
    this.maxConcurrency = clampConcurrency(options?.maxConcurrency)
    this.maxSessionSpillBytes = resolveMaxSessionSpillBytes(options?.maxSessionSpillBytes)
    if (options?.autoSpillBaseDir !== undefined) {
      const trimmedBase = options.autoSpillBaseDir.trim()
      if (trimmedBase.length === 0) {
        throw /* plain-error: invalid AutoSpillManager base directory option. */ new Error(
          'AutoSpillManager: autoSpillBaseDir must be a non-empty path',
        )
      }
      assertSafeSpillPath(trimmedBase, 'AutoSpillManager: autoSpillBaseDir')
      this.autoSpillBaseDir = resolve(trimmedBase)
    } else {
      this.autoSpillBaseDir = DEFAULT_AUTO_SPILL_BASE_DIR
    }
  }

  private readonly reportDiagnostic = (diagnostic: SpillDiagnostic): void => {
    emitSpillDiagnostic(diagnostic, this.onDiagnostic)
  }

  private reportError(operation: SpillDiagnostic['operation'], path: string, error: unknown, ignoreEnoent = false): void {
    if (ignoreEnoent && isEnoent(error)) return
    this.reportDiagnostic({ operation, path, message: formatErrorMessage(error), error })
  }

  private needsAutoFolderReverify(): boolean {
    return this.autoSpillBaseDir !== DEFAULT_AUTO_SPILL_BASE_DIR || process.platform === 'win32'
  }

  private canPruneAutoRoot(root: string): boolean {
    return this.autoSpillRoot === root
      && this.ownedAutoSessionDirs.size === 0
      && this.pendingWrites.size === 0
      && this.pendingDirCreations.size === 0
  }

  private collectPendingPromises(sessionId?: string): Promise<void>[] {
    const batch: Promise<void>[] = []
    if (sessionId !== undefined) {
      for (const entry of this.pendingWrites.get(sessionId) ?? []) batch.push(entry)
      for (const entry of this.pendingCleanupsBySession.get(sessionId) ?? []) batch.push(entry)
      const folder = this.sessionStates.get(sessionId)?.autoSessionFolder
      const creation = folder === undefined ? undefined : this.pendingDirCreations.get(folder)
      if (creation !== undefined) batch.push(creation.promise)
      return batch
    }
    for (const set of this.pendingWrites.values()) batch.push(...set)
    for (const set of this.pendingCleanupsBySession.values()) batch.push(...set)
    for (const entry of this.pendingDirCreations.values()) batch.push(entry.promise)
    batch.push(...this.pendingRootCleanups)
    return batch
  }

  /**
   * Wait until all queued and in-flight async spill writes (and any deferred cleanups)
   * complete for `sessionId`, or across all sessions when `sessionId` is omitted.
   * @param sessionId - optional session identifier to barrier; omit to flush all sessions.
   * @returns promise resolving once all targeted spill writes are durably renamed on disk.
   */
  async flush(sessionId?: string): Promise<void> {
    for (;;) {
      const batch = this.collectPendingPromises(sessionId)
      if (batch.length === 0) return
      await Promise.allSettled(batch)
    }
  }

  /**
   * Release any lazily-created ephemeral auto-spill directory owned by this pruner instance,
   * cancelling queued writes and safely draining any in-flight async writes before removal.
   */
  dispose(): void {
    for (const state of this.sessionStates.values()) state.cancelled = true
    this.sessionStates.clear()
    while (this.writeQueue.length > 0) this.writeQueue.pop()?.resolveDone()

    const root = this.autoSpillRoot
    this.autoSpillRoot = undefined
    this.ownedAutoSessionDirs.clear()
    if (root === undefined) return

    const pending = this.collectPendingPromises()
    this.pendingDirCreations.clear()
    if (pending.length === 0) {
      try {
        assertNonSymlinkDirectory(root, false)
        rmSync(root, RM_RETRY_OPTIONS)
      } catch (error: unknown) {
        this.reportError('spill-cleanup', root, error, true)
      }
      return
    }
    const rootCleanup = (async () => {
      await Promise.allSettled(pending)
      await this.removeAutoRootAsync(root)
    })()
    this.trackRootCleanup(rootCleanup)
  }

  /**
   * Remove ephemeral spill artifacts belonging to a disposed session and prune the auto root if empty,
   * cancelling queued writes and safely draining any in-flight async writes before removal.
   * @param sessionId - disposed session identifier string.
   */
  cleanupSessionSpill(sessionId: string): void {
    const state = this.sessionStates.get(sessionId)
    if (state !== undefined) {
      state.cancelled = true
      this.sessionStates.delete(sessionId)
      this.dropQueuedTasksForState(state)
    }
    if (this.autoSpillRoot === undefined) return
    const root = this.autoSpillRoot
    const sessionDir = state?.autoSessionFolder ?? join(root, state?.segment ?? sanitizeSpillSegment(sessionId))
    this.ownedAutoSessionDirs.delete(sessionDir)

    const inFlight = [...(this.pendingWrites.get(sessionId) ?? [])]
    const pendingCreation = this.pendingDirCreations.get(sessionDir)
    if (pendingCreation !== undefined) {
      inFlight.push(pendingCreation.promise)
      this.pendingDirCreations.delete(sessionDir)
    }
    const priorCleanup = this.pendingSessionCleanups.get(sessionDir)
    if (priorCleanup !== undefined) inFlight.push(priorCleanup)
    if (inFlight.length === 0) {
      this.cleanupSessionDirSync(root, sessionDir)
      return
    }

    const cleanupPromise = this.drainAndRemoveSessionDirAsync(sessionDir, root, inFlight)
    this.pendingSessionCleanups.set(sessionDir, cleanupPromise)
    trackKeyedPromise(this.pendingCleanupsBySession, sessionId, cleanupPromise, () => {
      if (this.pendingSessionCleanups.get(sessionDir) === cleanupPromise) {
        this.pendingSessionCleanups.delete(sessionDir)
      }
    })
  }

  private getOrCreateSessionState(sessionId: string): SessionSpillState {
    const existing = this.sessionStates.get(sessionId)
    if (existing !== undefined) return existing
    const created: SessionSpillState = {
      sessionId,
      segment: sanitizeSpillSegment(sessionId),
      autoSessionFolder: undefined,
      spilledBytes: 0,
      fileBytes: new Map(),
      committedFileBytes: new Map(),
      fileVersions: new Map(),
      fileTails: new Map(),
      cancelled: false,
    }
    this.sessionStates.set(sessionId, created)
    return created
  }

  private dropQueuedTasksForState(state: SessionSpillState): void {
    let writeIdx = 0
    for (let i = 0; i < this.writeQueue.length; i += 1) {
      const task = this.writeQueue[i]
      if (task === undefined) continue
      if (task.state === state) {
        task.resolveDone()
      } else {
        this.writeQueue[writeIdx] = task
        writeIdx += 1
      }
    }
    this.writeQueue.length = writeIdx
  }

  private trackRootCleanup(rootCleanup: Promise<void>): void {
    this.pendingRootCleanups.add(rootCleanup)
    const release = (): void => {
      this.pendingRootCleanups.delete(rootCleanup)
    }
    rootCleanup.then(release, release)
  }

  private async removeAutoRootAsync(root: string): Promise<void> {
    try {
      await assertNonSymlinkDirectoryAsync(root, false)
      await rm(root, RM_RETRY_OPTIONS)
    } catch (error: unknown) {
      this.reportError('spill-cleanup', root, error, true)
    }
  }

  private cleanupSessionDirSync(root: string, sessionDir: string): void {
    try {
      assertNonSymlinkDirectory(root, false)
      rmSync(sessionDir, RM_RETRY_OPTIONS)
    } catch (error: unknown) {
      this.reportError('spill-cleanup', sessionDir, error, true)
    }
    if (!this.canPruneAutoRoot(root)) return
    try {
      assertNonSymlinkDirectory(root, false)
      if (readdirSync(root).length === 0) {
        this.autoSpillRoot = undefined
        rmSync(root, RM_RETRY_OPTIONS)
      }
    } catch (error: unknown) {
      this.reportError('spill-cleanup', root, error, true)
    }
  }

  private async drainAndRemoveSessionDirAsync(
    sessionDir: string,
    root: string,
    inFlight: readonly Promise<void>[],
  ): Promise<void> {
    await Promise.allSettled(inFlight)
    try {
      await assertNonSymlinkDirectoryAsync(root, false)
      await rm(sessionDir, RM_RETRY_OPTIONS)
    } catch (error: unknown) {
      this.reportError('spill-cleanup', sessionDir, error, true)
    }
    if (!this.canPruneAutoRoot(root)) return
    try {
      await assertNonSymlinkDirectoryAsync(root, false)
      const remaining = await readdir(root)
      if (remaining.length !== 0 || !this.canPruneAutoRoot(root)) return
      this.autoSpillRoot = undefined
      const rootCleanup = this.removeAutoRootAsync(root)
      this.trackRootCleanup(rootCleanup)
      await rootCleanup
    } catch (error: unknown) {
      this.reportError('spill-cleanup', root, error, true)
    }
  }

  private resolveSpillTarget(targetDir: string | undefined): { readonly root: string; readonly isAuto: boolean } | undefined {
    if (targetDir === undefined) return undefined
    if (targetDir !== 'auto') {
      try {
        assertSafeSpillPath(targetDir, 'spillDir')
        assertNonSymlinkDirectory(targetDir, true)
      } catch (error: unknown) {
        this.reportError('spill-write', targetDir, error)
        return undefined
      }
      return { root: targetDir, isAuto: false }
    }
    if (this.autoSpillRoot === undefined) {
      let created: string
      try {
        assertNonSymlinkDirectory(this.autoSpillBaseDir, false)
        created = mkdtempSync(join(this.autoSpillBaseDir, AUTO_SPILL_DIR_PREFIX))
        assertNonSymlinkDirectory(created, false)
      } catch (error: unknown) {
        this.reportError('spill-write', this.autoSpillBaseDir, error)
        return undefined
      }
      if (process.platform !== 'win32') {
        try {
          chmodSync(created, 0o700)
        } catch (error: unknown) {
          this.reportError('chmod', created, error)
        }
      }
      this.autoSpillRoot = created
    }
    if (!this.hasSweptStaleAutoDirs) {
      this.hasSweptStaleAutoDirs = true
      void sweepStaleAutoSpillDirsAsync(this.autoSpillBaseDir, DEFAULT_AUTO_SPILL_TTL_MS, this.autoSpillRoot, this.reportDiagnostic)
    }
    return { root: this.autoSpillRoot, isAuto: true }
  }

  private async createAutoSessionDirAfterCleanupAsync(
    root: string,
    sessionFolder: string,
    waitForCleanup: Promise<void>,
    state: SessionSpillState,
  ): Promise<void> {
    await waitForCleanup
    if (this.isStateCancelled(state)) return
    await assertNonSymlinkDirectoryAsync(root, false)
    await assertNonSymlinkDirectoryAsync(sessionFolder, true)
    await mkdir(sessionFolder, { recursive: true, mode: 0o700 })
    await assertNonSymlinkDirectoryAsync(sessionFolder, false)
    if (process.platform !== 'win32') await chmod(sessionFolder, 0o700)
    if (!this.isStateCancelled(state) && this.autoSpillRoot === root) {
      this.ownedAutoSessionDirs.add(sessionFolder)
    }
  }

  private ensureSessionFolder(
    root: string,
    isAuto: boolean,
    state: SessionSpillState,
  ): { readonly sessionFolder: string; readonly waitForDir: Promise<void> | undefined } | undefined {
    const sessionFolder = join(root, state.segment)
    if (isAuto) {
      if (state.autoSessionFolder !== undefined && this.ownedAutoSessionDirs.has(state.autoSessionFolder)) {
        return { sessionFolder: state.autoSessionFolder, waitForDir: undefined }
      }
      const waitForCleanup = this.pendingSessionCleanups.get(sessionFolder)
      const existingCreation = this.pendingDirCreations.get(sessionFolder)
      if (
        existingCreation !== undefined
        && !existingCreation.state.cancelled
        && existingCreation.waitForCleanup === waitForCleanup
      ) {
        state.autoSessionFolder = sessionFolder
        return { sessionFolder, waitForDir: existingCreation.promise }
      }
      if (waitForCleanup !== undefined && this.writeMode === 'async') {
        const dirCreation = this.createAutoSessionDirAfterCleanupAsync(root, sessionFolder, waitForCleanup, state)
        const entry: PendingDirCreation = { promise: dirCreation, state, waitForCleanup }
        this.pendingDirCreations.set(sessionFolder, entry)
        const release = (): void => {
          if (this.pendingDirCreations.get(sessionFolder) === entry) this.pendingDirCreations.delete(sessionFolder)
        }
        dirCreation.then(release, release)
        state.autoSessionFolder = sessionFolder
        return { sessionFolder, waitForDir: dirCreation }
      }
      try {
        ensureSecureDirectorySync(root, sessionFolder, false)
      } catch (error: unknown) {
        this.reportError('spill-write', sessionFolder, error)
        return undefined
      }
      this.ownedAutoSessionDirs.add(sessionFolder)
      state.autoSessionFolder = sessionFolder
      return { sessionFolder, waitForDir: undefined }
    }

    // Security boundary: NEVER cache symlink verification for user-configured external spillDir paths.
    try {
      ensureSecureDirectorySync(root, sessionFolder, true)
    } catch (error: unknown) {
      this.reportError('spill-write', sessionFolder, error)
      return undefined
    }
    return { sessionFolder, waitForDir: undefined }
  }

  private commitSessionBytes(state: SessionSpillState, finalPath: string, version: number, byteLength: number): void {
    state.committedFileBytes.set(finalPath, byteLength)
    if (state.fileVersions.get(finalPath) !== version) return
    const reserved = state.fileBytes.get(finalPath) ?? 0
    state.fileBytes.set(finalPath, byteLength)
    state.spilledBytes = Math.max(0, state.spilledBytes - reserved + byteLength)
  }

  private rollbackSessionBytes(state: SessionSpillState, finalPath: string, version: number): void {
    if (state.fileVersions.get(finalPath) !== version) return
    const reserved = state.fileBytes.get(finalPath) ?? 0
    const committed = state.committedFileBytes.get(finalPath) ?? 0
    if (committed > 0) state.fileBytes.set(finalPath, committed)
    else state.fileBytes.delete(finalPath)
    state.spilledBytes = Math.max(0, state.spilledBytes - reserved + committed)
  }

  private writeSpillSync(ctx: SpillWriteContext): boolean {
    const ok = atomicWriteSpillFileSync({
      sessionFolder: ctx.sessionFolder,
      finalPath: ctx.finalPath,
      tmpPath: ctx.tmpPath,
      fullText: ctx.fullText,
      verifyFolder: !ctx.isAuto || this.needsAutoFolderReverify(),
      onDiagnostic: this.reportDiagnostic,
      onFailure: () => { this.rollbackSessionBytes(ctx.state, ctx.finalPath, ctx.version) },
    })
    if (ok) this.commitSessionBytes(ctx.state, ctx.finalPath, ctx.version, ctx.byteLength)
    return ok
  }

  private enqueueAsyncSpill(ctx: SpillWriteContext, waitForDir: Promise<void> | undefined): void {
    const waitForPriorPath = ctx.state.fileTails.get(ctx.finalPath)
    let resolveDone: () => void = () => undefined
    const donePromise = new Promise<void>((r) => { resolveDone = r })
    ctx.state.fileTails.set(ctx.finalPath, donePromise)
    trackKeyedPromise(this.pendingWrites, ctx.state.sessionId, donePromise, () => {
      if (ctx.state.fileTails.get(ctx.finalPath) === donePromise) ctx.state.fileTails.delete(ctx.finalPath)
    })
    this.writeQueue.push({ ...ctx, waitForDir, waitForPriorPath, resolveDone })
    this.pumpWriteQueue()
  }

  private isTaskObsolete(task: QueuedSpillWrite): boolean {
    return task.state.cancelled || task.state.fileVersions.get(task.finalPath) !== task.version
  }

  private isStateCancelled(state: SessionSpillState): boolean {
    return state.cancelled
  }

  private pumpWriteQueue(): void {
    while (this.activeWriteCount < this.maxConcurrency && this.writeQueue.length > 0) {
      const task = this.writeQueue.shift()
      if (task === undefined) break
      if (this.isTaskObsolete(task)) {
        task.resolveDone()
        continue
      }
      this.activeWriteCount += 1
      void this.executeAsyncSpillTask(task).finally(() => {
        this.activeWriteCount -= 1
        task.resolveDone()
        this.pumpWriteQueue()
      })
    }
  }

  private async cleanupTempFileAsync(tmpPath: string, suppressDiagnostics: boolean): Promise<void> {
    try {
      await rm(tmpPath, { force: true })
    } catch (cleanupError: unknown) {
      if (!suppressDiagnostics) this.reportError('spill-cleanup', tmpPath, cleanupError, true)
    }
  }

  private async abortIfObsoleteWithTemp(task: QueuedSpillWrite): Promise<boolean> {
    if (!this.isTaskObsolete(task)) return false
    await this.cleanupTempFileAsync(task.tmpPath, true)
    return true
  }

  private async executeAsyncSpillTask(task: QueuedSpillWrite): Promise<void> {
    if (task.waitForPriorPath !== undefined) await task.waitForPriorPath
    if (this.isTaskObsolete(task)) return
    let wroteTemp = false
    try {
      if (task.waitForDir !== undefined) {
        await task.waitForDir
        if (this.isTaskObsolete(task)) return
      }
      if (!task.isAuto || this.needsAutoFolderReverify()) {
        await assertNonSymlinkDirectoryAsync(task.sessionFolder, false)
        if (this.isTaskObsolete(task)) return
      }
      await writeFile(task.tmpPath, task.fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      wroteTemp = true
      if (await this.abortIfObsoleteWithTemp(task)) return
      if (process.platform !== 'win32') await chmod(task.tmpPath, 0o600)
      if (await this.abortIfObsoleteWithTemp(task)) return
      if (!task.isAuto || this.needsAutoFolderReverify()) {
        await assertNonSymlinkDirectoryAsync(task.sessionFolder, false)
        if (await this.abortIfObsoleteWithTemp(task)) return
      }
      await rename(task.tmpPath, task.finalPath)
      wroteTemp = false
      this.commitSessionBytes(task.state, task.finalPath, task.version, task.byteLength)
    } catch (error: unknown) {
      const cancelled = this.isStateCancelled(task.state)
      if (!cancelled) {
        this.rollbackSessionBytes(task.state, task.finalPath, task.version)
        this.reportError('spill-write', task.finalPath, error)
      }
      if (wroteTemp) await this.cleanupTempFileAsync(task.tmpPath, cancelled)
    }
  }

  /**
   * Spill original oversized text blocks to disk when configured, above threshold, and safe for the tool.
   * In `'async'` mode, pre-computes deterministic spill metadata synchronously and enqueues a bounded-concurrency
   * atomic write settled via {@link flush}; in `'sync'` mode, completes the atomic write before returning.
   * @param params - spill context including session ID, seq, content, size, spill config, and tool name.
   * @returns spill info when offloaded or cap-noticed, otherwise `undefined`.
   */
  maybeSpillOriginalContent(params: {
    readonly sessionId: string
    readonly seq: SessionSeq
    readonly blocks: readonly ContentBlock[]
    readonly totalChars: number
    readonly spillDir: string | undefined
    readonly spillMinChars: number | undefined
    readonly toolName: string | undefined
  }): SpilledOutputInfo | undefined {
    if (isNoSpillToolName(params.toolName)) return undefined
    const resolvedTarget = this.resolveSpillTarget(params.spillDir)
    if (resolvedTarget === undefined) return undefined
    if (params.totalChars < (params.spillMinChars ?? DEFAULT_SPILL_MIN_CHARS)) return undefined
    if (extractSpillLocators(params.blocks).length > 0) return undefined

    const { finalName, tmpName } = formatSpillFileNames(params.seq)
    const payload = collectTextPayload(params.blocks)
    if (payload === undefined) return undefined
    const { fullText, byteLength } = payload
    if (byteLength > MAX_SPILL_BYTES) {
      return { locatorLine: formatSpillCapExceededNotice(byteLength, MAX_SPILL_BYTES) }
    }

    const state = this.getOrCreateSessionState(params.sessionId)
    const ensured = this.ensureSessionFolder(resolvedTarget.root, resolvedTarget.isAuto, state)
    if (ensured === undefined) return undefined

    const finalPath = join(ensured.sessionFolder, finalName)
    const previousBytes = state.fileBytes.get(finalPath) ?? 0
    const committedBytes = state.committedFileBytes.get(finalPath) ?? 0
    const reservedForPath = Math.max(committedBytes, byteLength)
    const nextSessionBytes = state.spilledBytes - previousBytes + reservedForPath
    if (nextSessionBytes > this.maxSessionSpillBytes) {
      return { locatorLine: formatSpillCapExceededNotice(byteLength, this.maxSessionSpillBytes) }
    }

    const version = (state.fileVersions.get(finalPath) ?? 0) + 1
    state.fileVersions.set(finalPath, version)
    state.fileBytes.set(finalPath, reservedForPath)
    state.spilledBytes = nextSessionBytes

    const writeCtx: SpillWriteContext = {
      state,
      sessionFolder: ensured.sessionFolder,
      finalPath,
      tmpPath: join(ensured.sessionFolder, tmpName),
      fullText,
      byteLength,
      isAuto: resolvedTarget.isAuto,
      version,
    }
    const locatorLine = formatSpillLocatorLine(finalPath, fullText, byteLength)

    if (this.writeMode === 'sync') {
      return this.writeSpillSync(writeCtx) ? { path: finalPath, locatorLine } : undefined
    }
    this.enqueueAsyncSpill(writeCtx, ensured.waitForDir)
    return { path: finalPath, locatorLine }
  }
}

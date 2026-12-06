/**
 * Atomic per-session boundary persistence at `$DSH_HOME/avenlo/practice/<sessionId>.json`
 * with corrupt-file backup and fail-closed recovery.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/store
 */

import {
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { normalizeGlobList } from './matcher.ts'
import { PRACTICE_CORRUPT_NOTE } from './types.ts'
import type { PracticeBoundaryState } from './types.ts'

const FILE_MODE = 0o600
const DIR_MODE = 0o700
const SCHEMA_VERSION = 1
const RETRYABLE_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_DELAYS_MS = [5, 15, 30, 60, 100] as const

interface PersistedBoundaryRecord {
  readonly version: number
  readonly sessionId: string
  readonly mode: 'free' | 'protected-core'
  readonly protectedGlobs: readonly string[]
  readonly allowGlobs: readonly string[]
  readonly updatedAt?: string
  readonly note?: string
}

/** Result of synchronously loading one root Session's persisted boundary from disk. */
export interface LoadedBoundaryRecord {
  /** Effective boundary state restored from disk (fail-closed `'protected-core'` on corruption). */
  readonly state: PracticeBoundaryState
  /** True when the on-disk file was corrupt and moved aside to a backup file. */
  readonly corrupt: boolean
  /** Backup path written when corruption was detected, if any. */
  readonly backupPath?: string
}

let tempCounter = 0
let corruptSeq = 0

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms))
}

function freeBoundary(sessionId: SessionId): PracticeBoundaryState {
  return {
    sessionId,
    mode: 'free',
    protectedGlobs: [],
    allowGlobs: [],
  }
}

function failClosedBoundary(sessionId: SessionId): PracticeBoundaryState {
  return {
    sessionId,
    mode: 'protected-core',
    protectedGlobs: ['**'],
    allowGlobs: [],
    updatedAt: new Date().toISOString(),
    note: PRACTICE_CORRUPT_NOTE,
  }
}

function serializeBoundary(state: PracticeBoundaryState): string {
  const payload: PersistedBoundaryRecord = {
    version: SCHEMA_VERSION,
    sessionId: state.sessionId,
    mode: state.mode,
    protectedGlobs: [...state.protectedGlobs],
    allowGlobs: [...state.allowGlobs],
    ...state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt },
    ...state.note === undefined ? {} : { note: state.note },
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

function safeFileStem(sessionId: SessionId): string {
  if (sessionId.length > 0 && !/[\\/\0]/u.test(sessionId) && sessionId !== '.' && sessionId !== '..' && !sessionId.includes('..')) {
    return sessionId
  }
  return encodeURIComponent(sessionId)
}

/**
 * Resolve the `$DSH_HOME/avenlo/practice` directory storing persisted session boundaries.
 * @param configuredHome - Optional explicit `$DSH_HOME` override from plugin configuration.
 * @returns Absolute path to the practice persistence directory.
 */
export function resolvePracticeStoreDir(configuredHome?: string): string {
  const trimmedConfigured = configuredHome?.trim()
  const trimmedEnv = process.env.DSH_HOME?.trim()
  const baseHome = trimmedConfigured !== undefined && trimmedConfigured.length > 0
    ? resolve(trimmedConfigured)
    : trimmedEnv !== undefined && trimmedEnv.length > 0
      ? resolve(trimmedEnv)
      : join(homedir(), '.dsh')
  return join(baseHome, 'avenlo', 'practice')
}

/**
 * Resolve the per-session JSON file path inside `storeDir`.
 * @param storeDir - Practice persistence directory from {@link resolvePracticeStoreDir}.
 * @param sessionId - Owning root Session identifier.
 * @returns Absolute path to `<sessionId>.json`.
 */
export function resolvePracticeSessionFilePath(storeDir: string, sessionId: SessionId): string {
  return join(storeDir, `${safeFileStem(sessionId)}.json`)
}

function writeAtomicSync(targetPath: string, content: string): void {
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  tempCounter += 1
  const tempPath = join(dir, `.practice.${String(process.pid)}.${String(Date.now())}.${String(tempCounter)}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, 'wx', FILE_MODE)
    writeSync(fd, content, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, targetPath)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* best-effort cleanup */ }
    }
    try { unlinkSync(tempPath) } catch { /* already renamed or absent */ }
  }
}

async function writeAtomicAsync(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  tempCounter += 1
  const tempPath = join(dir, `.practice.${String(process.pid)}.${String(Date.now())}.${String(tempCounter)}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tempPath, 'wx', FILE_MODE)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined

    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tempPath, targetPath)
        return
      } catch (error: unknown) {
        const code = errnoCode(error)
        const delay = RENAME_DELAYS_MS[attempt]
        if (process.platform !== 'win32' || code === undefined || !RETRYABLE_RENAME_ERRORS.has(code) || delay === undefined) {
          throw error
        }
        await delayMs(delay)
      }
    }
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* best-effort cleanup */ }
    }
    try { await unlink(tempPath) } catch { /* already renamed or absent */ }
  }
}

function parsePersistedBoundary(sessionId: SessionId, rawText: string): PracticeBoundaryState | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed)) return undefined
  if (parsed.version !== undefined && parsed.version !== SCHEMA_VERSION) return undefined
  if (parsed.sessionId !== sessionId) return undefined
  if (parsed.mode !== 'free' && parsed.mode !== 'protected-core') return undefined
  if (!isStringArray(parsed.protectedGlobs) || !isStringArray(parsed.allowGlobs)) return undefined
  if (parsed.updatedAt !== undefined && typeof parsed.updatedAt !== 'string') return undefined
  if (parsed.note !== undefined && typeof parsed.note !== 'string') return undefined

  try {
    if (parsed.mode === 'free') {
      return freeBoundary(sessionId)
    }
    const protectedGlobs = normalizeGlobList(parsed.protectedGlobs, { requiredNonEmpty: true })
    const allowGlobs = normalizeGlobList(parsed.allowGlobs)
    return {
      sessionId,
      mode: 'protected-core',
      protectedGlobs,
      allowGlobs,
      ...parsed.updatedAt === undefined ? {} : { updatedAt: parsed.updatedAt },
      ...parsed.note === undefined ? {} : { note: parsed.note },
    }
  } catch {
    return undefined
  }
}

function backupCorruptFileSync(filePath: string, sessionId: SessionId): string | undefined {
  corruptSeq += 1
  const backupPath = join(
    dirname(filePath),
    `${safeFileStem(sessionId)}.corrupt.${String(Date.now())}-${String(corruptSeq)}.json`,
  )
  try {
    renameSync(filePath, backupPath)
    return backupPath
  } catch {
    try {
      copyFileSync(filePath, backupPath)
      return backupPath
    } catch {
      return undefined
    }
  }
}

/**
 * Per-session atomic JSON boundary store rooted at `$DSH_HOME/avenlo/practice/<sessionId>.json`.
 */
export class PracticeBoundaryStore {
  private readonly writeQueues = new Map<string, Promise<void>>()

  /**
   * Construct a persistent boundary store.
   * @param configuredHome - Optional `$DSH_HOME` root override (defaults to `process.env.DSH_HOME` or `~/.dsh`).
   */
  constructor(private readonly configuredHome?: string) {}

  /**
   * Compute the on-disk file path for `sessionId`.
   * @param sessionId - Root Session identifier.
   * @returns Absolute JSON path inside `$DSH_HOME/avenlo/practice`.
   */
  filePathFor(sessionId: SessionId): string {
    return resolvePracticeSessionFilePath(resolvePracticeStoreDir(this.configuredHome), sessionId)
  }

  /**
   * Synchronously load `sessionId`'s persisted boundary state.
   * Missing files yield `'free'`. Corrupt JSON or schema mismatches are backed up to a
   * `.corrupt.` file and fail closed as full-workspace `'protected-core'` (`['**']`).
   * @param sessionId - Root Session identifier.
   * @returns Restored boundary state and corruption diagnostics, if any.
   */
  loadSync(sessionId: SessionId): LoadedBoundaryRecord {
    const filePath = this.filePathFor(sessionId)
    let rawText: string
    try {
      rawText = readFileSync(filePath, 'utf8')
    } catch (error: unknown) {
      if (errnoCode(error) === 'ENOENT') {
        return { state: freeBoundary(sessionId), corrupt: false }
      }
      const failClosed = failClosedBoundary(sessionId)
      return { state: failClosed, corrupt: true }
    }

    const parsed = parsePersistedBoundary(sessionId, rawText)
    if (parsed !== undefined) {
      return { state: parsed, corrupt: false }
    }

    const backupPath = backupCorruptFileSync(filePath, sessionId)
    const failClosed = failClosedBoundary(sessionId)
    try {
      writeAtomicSync(filePath, serializeBoundary(failClosed))
    } catch {
      // Fail closed in memory even if the fallback disk rewrite cannot write.
    }
    return {
      state: failClosed,
      corrupt: true,
      ...backupPath === undefined ? {} : { backupPath },
    }
  }

  /**
   * Atomically persist `state` to `$DSH_HOME/avenlo/practice/<sessionId>.json`.
   * @param state - Boundary snapshot to serialize and write atomically.
   * @returns Completion once the atomic rename finishes.
   */
  write(state: PracticeBoundaryState): Promise<void> {
    const filePath = this.filePathFor(state.sessionId)
    const serialized = serializeBoundary(state)
    const previous = this.writeQueues.get(filePath) ?? Promise.resolve()
    const next = previous.then(
      () => writeAtomicAsync(filePath, serialized),
      () => writeAtomicAsync(filePath, serialized),
    )
    const settled = next.then(() => undefined, () => undefined)
    this.writeQueues.set(filePath, settled)
    return next.finally(() => {
      if (this.writeQueues.get(filePath) === settled) {
        this.writeQueues.delete(filePath)
      }
    })
  }
}

/**
 * Atomic per-session boundary persistence at `$DSH_HOME/avenlo/practice/<sessionId>.json`
 * with corrupt-file backup and fail-closed recovery.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/store
 */

import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { normalizeGlobList, reportPracticeUnexpectedFallback } from './matcher.ts'
import { errnoCode, isPlainRecord, pickDefined } from './shared.ts'
import { PRACTICE_CORRUPT_NOTE } from './types.ts'
import type { PracticeBoundaryState } from './types.ts'

const FILE_MODE = 0o600
const DIR_MODE = 0o700
const SCHEMA_VERSION = 1
const RETRYABLE_WINDOWS_IO_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY'])
const WINDOWS_RETRY_DELAYS_MS = [5, 15, 30, 60, 100] as const
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const CLEANUP_CLOSE_CODES = new Set(['EBADF'])
const CLEANUP_UNLINK_CODES = new Set(['ENOENT'])
const FALLBACK_REWRITE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'EBUSY'])

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) return
  Atomics.wait(SLEEP_BUFFER, 0, 0, delayMs)
}

function retryWindowsSyncIo<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return operation()
    } catch (error: unknown) {
      const code = errnoCode(error)
      const delay = WINDOWS_RETRY_DELAYS_MS[attempt]
      if (process.platform !== 'win32' || code === undefined || !RETRYABLE_WINDOWS_IO_ERRORS.has(code) || delay === undefined) {
        throw error
      }
      sleepSync(delay)
    }
  }
}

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
  readonly state: PracticeBoundaryState
  readonly corrupt: boolean
  readonly backupPath?: string
}

let tempCounter = 0
let corruptSeq = 0

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function nextTempPath(targetPath: string): string {
  tempCounter += 1
  return join(dirname(targetPath), `.practice.${String(process.pid)}.${String(Date.now())}.${String(tempCounter)}.tmp`)
}

function freeBoundary(sessionId: SessionId): PracticeBoundaryState {
  return { sessionId, mode: 'free', protectedGlobs: [], allowGlobs: [] }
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
    ...pickDefined({ updatedAt: state.updatedAt, note: state.note }),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

const SAFE_FILE_STEM_WHITELIST = /^[a-z0-9_-]{1,180}$/u
const WINDOWS_RESERVED_DEVICE_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)/iu
const ENCODED_STEM_PREFIX = 'enc_'
const MAX_REVERSIBLE_HEX_LEN = 180

function safeFileStem(sessionId: SessionId): string {
  const raw: string = sessionId
  if (
    SAFE_FILE_STEM_WHITELIST.test(raw)
    && !WINDOWS_RESERVED_DEVICE_STEM.test(raw)
    && !raw.toLowerCase().startsWith(ENCODED_STEM_PREFIX)
  ) {
    return raw
  }
  const hex = Buffer.from(raw, 'utf8').toString('hex')
  if (hex.length <= MAX_REVERSIBLE_HEX_LEN) {
    return `${ENCODED_STEM_PREFIX}${hex}`
  }
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex')
  return `${ENCODED_STEM_PREFIX}h_${digest}`
}

let cachedStoreConfigured: string | undefined
let cachedStoreEnv: string | undefined
let cachedStoreDirResult: string | undefined

/** Resolve the `$DSH_HOME/avenlo/practice` directory storing persisted session boundaries. */
export function resolvePracticeStoreDir(configuredHome?: string): string {
  const trimmedConfigured = configuredHome?.trim()
  const trimmedEnv = process.env.DSH_HOME?.trim()
  if (
    cachedStoreDirResult !== undefined
    && cachedStoreConfigured === trimmedConfigured
    && cachedStoreEnv === trimmedEnv
  ) {
    return cachedStoreDirResult
  }
  const baseHome = trimmedConfigured !== undefined && trimmedConfigured.length > 0
    ? resolve(trimmedConfigured)
    : trimmedEnv !== undefined && trimmedEnv.length > 0
      ? resolve(trimmedEnv)
      : join(homedir(), '.dsh')
  const resolved = join(baseHome, 'avenlo', 'practice')
  cachedStoreConfigured = trimmedConfigured
  cachedStoreEnv = trimmedEnv
  cachedStoreDirResult = resolved
  return resolved
}

/** Resolve the per-session JSON file path inside `storeDir`. */
export function resolvePracticeSessionFilePath(storeDir: string, sessionId: SessionId): string {
  return join(storeDir, `${safeFileStem(sessionId)}.json`)
}

function writeAtomicSync(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: DIR_MODE })
  const tempPath = nextTempPath(targetPath)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, 'wx', FILE_MODE)
    writeSync(fd, content, 0, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    retryWindowsSyncIo(() => { renameSync(tempPath, targetPath) })
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch (error: unknown) {
        reportPracticeUnexpectedFallback('boundary-close-sync', error, CLEANUP_CLOSE_CODES)
      }
    }
    try { unlinkSync(tempPath) } catch (error: unknown) {
      reportPracticeUnexpectedFallback('boundary-unlink-sync', error, CLEANUP_UNLINK_CODES)
    }
  }
}

async function writeAtomicAsync(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: DIR_MODE })
  const tempPath = nextTempPath(targetPath)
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
        const delay = WINDOWS_RETRY_DELAYS_MS[attempt]
        if (process.platform !== 'win32' || code === undefined || !RETRYABLE_WINDOWS_IO_ERRORS.has(code) || delay === undefined) {
          throw error
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
      }
    }
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch (error: unknown) {
        reportPracticeUnexpectedFallback('boundary-handle-close', error, CLEANUP_CLOSE_CODES)
      }
    }
    try { await unlink(tempPath) } catch (error: unknown) {
      reportPracticeUnexpectedFallback('boundary-unlink', error, CLEANUP_UNLINK_CODES)
    }
  }
}

function parsePersistedBoundary(sessionId: SessionId, rawText: string): PracticeBoundaryState | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(rawText) } catch { return undefined }
  if (!isPlainRecord(parsed)) return undefined
  if ((parsed.version !== undefined && parsed.version !== SCHEMA_VERSION)
    || parsed.sessionId !== sessionId
    || (parsed.mode !== 'free' && parsed.mode !== 'protected-core')
    || !isStringArray(parsed.protectedGlobs)
    || !isStringArray(parsed.allowGlobs)
    || (parsed.updatedAt !== undefined && typeof parsed.updatedAt !== 'string')
    || (parsed.note !== undefined && typeof parsed.note !== 'string')) {
    return undefined
  }
  try {
    if (parsed.mode === 'free') return freeBoundary(sessionId)
    return {
      sessionId,
      mode: 'protected-core',
      protectedGlobs: normalizeGlobList(parsed.protectedGlobs, { requiredNonEmpty: true }),
      allowGlobs: normalizeGlobList(parsed.allowGlobs),
      ...pickDefined({ updatedAt: parsed.updatedAt, note: parsed.note }),
    }
  } catch {
    return undefined
  }
}

function backupCorruptFileSync(filePath: string, sessionId: SessionId): string | undefined {
  corruptSeq += 1
  const backupPath = join(dirname(filePath), `${safeFileStem(sessionId)}.corrupt.${String(Date.now())}-${String(corruptSeq)}.json`)
  try {
    retryWindowsSyncIo(() => { renameSync(filePath, backupPath) })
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

/** Per-session atomic JSON boundary store rooted at `$DSH_HOME/avenlo/practice/<sessionId>.json`. */
export class PracticeBoundaryStore {
  private readonly writeQueues = new Map<string, Promise<void>>()

  /** @param configuredHome - Optional `$DSH_HOME` root override (defaults to `process.env.DSH_HOME` or `~/.dsh`). */
  constructor(private readonly configuredHome?: string) {}

  /** Compute the on-disk file path for `sessionId`. */
  filePathFor(sessionId: SessionId): string {
    return resolvePracticeSessionFilePath(resolvePracticeStoreDir(this.configuredHome), sessionId)
  }

  /** Synchronously load `sessionId`'s persisted boundary state (fail-closed on corruption). */
  loadSync(sessionId: SessionId): LoadedBoundaryRecord {
    const filePath = this.filePathFor(sessionId)
    let rawText: string
    try {
      rawText = retryWindowsSyncIo(() => readFileSync(filePath, 'utf8'))
    } catch (error: unknown) {
      return errnoCode(error) === 'ENOENT'
        ? { state: freeBoundary(sessionId), corrupt: false }
        : { state: failClosedBoundary(sessionId), corrupt: true }
    }
    const parsed = parsePersistedBoundary(sessionId, rawText)
    if (parsed !== undefined) return { state: parsed, corrupt: false }

    const backupPath = backupCorruptFileSync(filePath, sessionId)
    const failClosed = failClosedBoundary(sessionId)
    try {
      writeAtomicSync(filePath, serializeBoundary(failClosed))
    } catch (error: unknown) {
      // Fail closed in memory even if the fallback disk rewrite cannot write.
      reportPracticeUnexpectedFallback('corrupt-fail-closed-rewrite', error, FALLBACK_REWRITE_CODES)
    }
    return { state: failClosed, corrupt: true, ...pickDefined({ backupPath }) }
  }

  /** Atomically persist `state` to `$DSH_HOME/avenlo/practice/<sessionId>.json`. */
  write(state: PracticeBoundaryState): Promise<void> {
    const filePath = this.filePathFor(state.sessionId)
    const serialized = serializeBoundary(state)
    const previous = this.writeQueues.get(filePath) ?? Promise.resolve()
    const next = previous.then(() => writeAtomicAsync(filePath, serialized), () => writeAtomicAsync(filePath, serialized))
    const settled = next.then(() => undefined, () => undefined)
    this.writeQueues.set(filePath, settled)
    return next.finally(() => {
      if (this.writeQueues.get(filePath) === settled) this.writeQueues.delete(filePath)
    })
  }
}

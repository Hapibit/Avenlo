/**
 * Resident Node worker pool serializing `node:sqlite` RAGLite reads and writes off the Host event loop.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/shared/sqlite-worker
 */

import { existsSync } from 'node:fs'
import { sep as nativeSep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { canonicalDbPathKey } from '../raglite/doc-block-cache.ts'
import {
  RagliteSchemaError,
  type RagliteCheckRevisionResult,
  type RagliteCheckRevisionWorkerRequest,
  type RagliteNeighborsWorkerRequest,
  type RagliteReadChunksWorkerRequest,
  type RagliteReadSliceResult,
  type RagliteReadSliceWorkerRequest,
  type RagliteRemoveWorkerRequest,
  type RagliteReplaceWorkerRequest,
  type RagliteSearchWorkerRequest,
  type RagliteWorkerSearchResult,
} from '../raglite/sqlite-index.ts'
import { reportKnowledgeUnexpectedFallback } from '../events.ts'
import type { KnowledgeChunk, KnowledgeSearchHit } from '../types.ts'
import { ABORT_FLAG_BYTES, WorkerTaskAbortedError } from './abort.ts'
import { isPlainRecord } from './utils.ts'

export const SQLITE_WORKER_PURPOSE = 'avenlo-raglite-sqlite-worker'

const MAX_RESIDENT_WORKERS = 4
const WORKER_IDLE_TIMEOUT_MS = 15_000
const WORKER_DISPOSE_QUEUE_TIMEOUT_MS = 2_000
const WORKER_ENV_KEYS = ['TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'WINDIR'] as const
const RAGLITE_TASK_KINDS = new Set([
  'raglite-replace',
  'raglite-search',
  'raglite-neighbors',
  'raglite-remove',
  'raglite-check-revision',
  'raglite-read-chunks',
  'raglite-read-slice',
])

/** Discriminated task payloads accepted by the resident RAGLite SQLite worker. */
export type SqliteWorkerTaskPayload =
  | { readonly kind: 'raglite-replace'; readonly request: RagliteReplaceWorkerRequest }
  | { readonly kind: 'raglite-search'; readonly request: RagliteSearchWorkerRequest }
  | { readonly kind: 'raglite-neighbors'; readonly request: RagliteNeighborsWorkerRequest }
  | { readonly kind: 'raglite-remove'; readonly request: RagliteRemoveWorkerRequest }
  | { readonly kind: 'raglite-check-revision'; readonly request: RagliteCheckRevisionWorkerRequest }
  | { readonly kind: 'raglite-read-chunks'; readonly request: RagliteReadChunksWorkerRequest }
  | { readonly kind: 'raglite-read-slice'; readonly request: RagliteReadSliceWorkerRequest }

/** Envelope sent from Host to resident worker thread. */
type SqliteWorkerRequestMessage =
  | ({ readonly id: number } & SqliteWorkerTaskPayload)
  | { readonly type: 'close' }

/** Envelope sent from resident worker thread back to Host. */
export type SqliteWorkerReplyMessage =
  | { readonly type: 'result'; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
    readonly type: 'result'
    readonly id: number
    readonly ok: false
    readonly error: Error
    readonly aborted?: boolean
    readonly schema?: boolean
    readonly errcode?: number
    readonly causeErrcode?: number
    readonly code?: string
  }

/** Return types indexed by discriminated worker payload kind. */
export interface SqliteWorkerTaskResultMap {
  'raglite-replace': { readonly committedVectors: boolean }
  'raglite-search': RagliteWorkerSearchResult
  'raglite-neighbors': readonly KnowledgeSearchHit[]
  'raglite-remove': null
  'raglite-check-revision': RagliteCheckRevisionResult
  'raglite-read-chunks': readonly KnowledgeChunk[] | null
  'raglite-read-slice': RagliteReadSliceResult
}

/** Validate an incoming close message inside the worker thread. */
export function isSqliteWorkerCloseMessage(value: unknown): value is { readonly type: 'close' } {
  return isPlainRecord(value) && value['type'] === 'close'
}

/** Validate an incoming task envelope inside the worker thread. */
export function isSqliteWorkerTaskEnvelope(value: unknown): value is { readonly id: number } & SqliteWorkerTaskPayload {
  return isPlainRecord(value)
    && typeof value['id'] === 'number'
    && typeof value['kind'] === 'string'
    && RAGLITE_TASK_KINDS.has(value['kind'])
    && 'request' in value
}

function workerEntryUrl(): URL {
  if (!import.meta.url.endsWith('.ts')) {
    const bundledUrl = new URL('./lib/index-worker.js', import.meta.resolve('@deepseek-ai/dsh-avenlo-knowledge/package.json'))
    const bundledPath = fileURLToPath(bundledUrl)
    const marker = `${nativeSep}app.asar${nativeSep}`
    const markerIndex = bundledPath.indexOf(marker)
    if (markerIndex !== -1) {
      const unpackedPath = `${bundledPath.slice(0, markerIndex)}${nativeSep}app.asar.unpacked${bundledPath.slice(markerIndex + marker.length - 1)}`
      if (existsSync(unpackedPath)) return pathToFileURL(unpackedPath)
    }
    return bundledUrl
  }
  const bootstrap = [
    `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))}`,
    'register()',
    `await import(${JSON.stringify(new URL('./index-worker.ts', import.meta.url).href)})`,
  ].join('\n')
  return new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`)
}

function isOptionalFlag(record: Record<string, unknown>, key: string, typeName: 'boolean' | 'number' | 'string'): boolean {
  return !(key in record) || record[key] === undefined || typeof record[key] === typeName
}

function isWorkerReply(value: unknown): value is SqliteWorkerReplyMessage {
  if (!isPlainRecord(value) || value['type'] !== 'result' || typeof value['id'] !== 'number' || typeof value['ok'] !== 'boolean') {
    return false
  }
  if (value['ok']) return 'value' in value
  return value['error'] instanceof Error
    && isOptionalFlag(value, 'aborted', 'boolean')
    && isOptionalFlag(value, 'schema', 'boolean')
    && isOptionalFlag(value, 'errcode', 'number')
    && isOptionalFlag(value, 'causeErrcode', 'number')
    && isOptionalFlag(value, 'code', 'string')
}

function reconstructWorkerError(
  raw: Extract<SqliteWorkerReplyMessage, { readonly type: 'result'; readonly ok: false }>,
): Error {
  if (raw.aborted === true) return new WorkerTaskAbortedError(raw.error.message)
  if (raw.schema === true) return new RagliteSchemaError(raw.error.message)
  if (raw.errcode !== undefined) Object.assign(raw.error, { errcode: raw.errcode })
  if (raw.causeErrcode !== undefined && isPlainRecord(raw.error.cause)) {
    Object.assign(raw.error.cause, { errcode: raw.causeErrcode })
  }
  if (raw.code !== undefined) Object.assign(raw.error, { code: raw.code })
  return raw.error
}

function withCancelBuffer(
  payload: SqliteWorkerTaskPayload,
  cancelBuffer: SharedArrayBuffer | undefined,
): SqliteWorkerTaskPayload {
  if (cancelBuffer === undefined) return payload
  if (payload.kind === 'raglite-search') {
    return { kind: 'raglite-search', request: { ...payload.request, cancelBuffer } }
  }
  if (payload.kind === 'raglite-neighbors') {
    return { kind: 'raglite-neighbors', request: { ...payload.request, cancelBuffer } }
  }
  return payload
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason))
}

interface InflightTask {
  readonly id: number
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
}

class ResidentSqliteWorker {
  private thread: Worker | null = null
  private queue: Promise<void> = Promise.resolve()
  private activeCount = 0
  private nextId = 1
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private inflight: InflightTask | null = null
  private disposed = false
  private terminating: Promise<void> | null = null

  constructor(
    private readonly key: string,
    private readonly onDisposed: (key: string, instance: ResidentSqliteWorker) => void,
    private readonly onIdleRecycle: (key: string, instance: ResidentSqliteWorker) => void,
  ) {}

  get isDisposed(): boolean { return this.disposed }
  get isIdle(): boolean { return this.activeCount === 0 }
  get hasThread(): boolean { return this.thread !== null }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer()
    this.thread?.unref()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.disposed || !this.isIdle) return
      this.onIdleRecycle(this.key, this)
    }, WORKER_IDLE_TIMEOUT_MS)
    this.idleTimer.unref()
  }

  private failInflight(worker: Worker, error: Error): void {
    if (this.thread === worker) this.thread = null
    const current = this.inflight
    if (current !== null) {
      this.inflight = null
      current.reject(error)
    }
  }

  private ensureThread(): Worker {
    if (this.thread !== null) return this.thread
    const env: Record<string, string> = {}
    for (const key of WORKER_ENV_KEYS) {
      const value = process.env[key]
      if (typeof value === 'string' && value.length > 0) env[key] = value
    }
    const worker = new Worker(workerEntryUrl(), {
      workerData: { purpose: SQLITE_WORKER_PURPOSE },
      execArgv: [],
      env,
    })
    worker.on('message', (raw: unknown) => {
      if (!isWorkerReply(raw)) {
        if (this.inflight !== null) {
          this.failInflight(worker, new Error('knowledge: SQLite 工作线程返回无法识别的响应。'))
          void worker.terminate().then(undefined, () => 0)
        }
        return
      }
      const current = this.inflight
      if (current === null) return
      if (current.id !== raw.id) {
        this.failInflight(
          worker,
          new Error(`knowledge: SQLite 工作线程响应序号不匹配（期望 ${String(current.id)}，收到 ${String(raw.id)}）。`),
        )
        void worker.terminate().then(undefined, () => 0)
        return
      }
      this.inflight = null
      if (raw.ok) current.resolve(raw.value)
      else current.reject(reconstructWorkerError(raw))
    })
    worker.once('error', (error) => { this.failInflight(worker, toError(error)) })
    worker.once('exit', (code) => { this.failInflight(worker, new Error(`knowledge: SQLite 索引工作进程退出（${code}）。`)) })
    this.thread = worker
    return worker
  }

  enqueue<K extends SqliteWorkerTaskPayload['kind']>(
    payload: Extract<SqliteWorkerTaskPayload, { readonly kind: K }>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SqliteWorkerTaskResultMap[K]> {
    options?.signal?.throwIfAborted()
    if (this.disposed) return Promise.reject(new Error('knowledge: SQLite 工作线程已释放。'))
    this.clearIdleTimer()
    this.activeCount += 1
    return new Promise<SqliteWorkerTaskResultMap[K]>((resolveCaller, rejectCaller) => {
      let callerSettled = false
      let onAbort: (() => void) | undefined
      const cleanupAbort = (): void => {
        if (onAbort !== undefined && options?.signal !== undefined) {
          options.signal.removeEventListener('abort', onAbort)
          onAbort = undefined
        }
      }
      const settleResolve = (value: SqliteWorkerTaskResultMap[K]): void => {
        cleanupAbort()
        if (callerSettled) return
        callerSettled = true
        resolveCaller(value)
      }
      const settleReject = (error: unknown): void => {
        cleanupAbort()
        if (callerSettled) return
        callerSettled = true
        rejectCaller(toError(error))
      }
      let cancelBuffer: SharedArrayBuffer | undefined
      if (options?.signal !== undefined) {
        const { signal } = options
        let cancelView: Int32Array | undefined
        if (payload.kind === 'raglite-search' || payload.kind === 'raglite-neighbors') {
          cancelBuffer = new SharedArrayBuffer(ABORT_FLAG_BYTES)
          cancelView = new Int32Array(cancelBuffer)
          if (signal.aborted) Atomics.store(cancelView, 0, 1)
        }
        onAbort = () => {
          if (cancelView !== undefined) Atomics.store(cancelView, 0, 1)
          const reason: unknown = signal.reason
          settleReject(reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const dispatched = withCancelBuffer(payload, cancelBuffer)
      const workerTask = this.queue.then(async () => {
        if (this.disposed) throw new Error('knowledge: SQLite 工作线程已释放。')
        options?.signal?.throwIfAborted()
        const id = this.nextId++
        const worker = this.ensureThread()
        worker.ref()
        return await new Promise<SqliteWorkerTaskResultMap[K]>((resolve, reject) => {
          const entry: InflightTask = {
            id,
            resolve: (value) => { resolve(value as SqliteWorkerTaskResultMap[K]) },
            reject,
          }
          this.inflight = entry
          try {
            worker.postMessage({ id, ...dispatched } satisfies SqliteWorkerRequestMessage)
          } catch (postError) {
            if (this.inflight === entry) this.inflight = null
            reject(toError(postError))
          }
        })
      }).then(settleResolve, settleReject).finally(() => {
        this.activeCount -= 1
        if (this.activeCount === 0) {
          if (this.disposed) void this.terminateThread()
          else {
            evictOverflowIdleWorkers()
            this.scheduleIdleRecycle()
          }
        }
      })
      this.queue = workerTask.then(() => undefined, () => undefined)
    })
  }

  private terminateThread(forceImmediate = false): Promise<void> {
    this.clearIdleTimer()
    if (this.terminating !== null) return this.terminating
    const worker = this.thread
    this.thread = null
    if (worker === null) return Promise.resolve()
    this.terminating = new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        worker.off('exit', done)
        resolve()
      }
      const terminate = (): void => { void worker.terminate().then(undefined, () => 0).finally(done) }
      const timer = setTimeout(terminate, 1_000)
      timer.unref()
      worker.once('exit', done)
      if (forceImmediate) {
        terminate()
        return
      }
      try {
        worker.postMessage({ type: 'close' } satisfies SqliteWorkerRequestMessage)
      } catch (postError: unknown) {
        reportKnowledgeUnexpectedFallback('sqlite-worker-close-post', postError, new Set(['ERR_WORKER_NOT_RUNNING']))
        terminate()
      }
    }).finally(() => {
      this.terminating = null
    })
    return this.terminating
  }

  async dispose(queueTimeoutMs = WORKER_DISPOSE_QUEUE_TIMEOUT_MS): Promise<void> {
    if (!this.disposed) {
      this.disposed = true
      this.clearIdleTimer()
      this.onDisposed(this.key, this)
    }
    const timeoutMs = Math.max(0, Math.trunc(queueTimeoutMs))
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      timedOut = await Promise.race([
        this.queue.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => { resolve(true) }, timeoutMs)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    if (timedOut) {
      const current = this.inflight
      if (current !== null) {
        this.inflight = null
        current.reject(new Error('knowledge: SQLite 工作线程释放等待超时，已强制终止。'))
      }
    }
    await this.terminateThread(timedOut)
  }
}

const residentWorkers = new Map<string, ResidentSqliteWorker>()
const disposingWorkers = new Map<string, Promise<void>>()

function trackDispose(key: string, worker: ResidentSqliteWorker): Promise<void> {
  const existing = disposingWorkers.get(key)
  const run = (existing ?? Promise.resolve()).then(() => worker.dispose()).finally(() => {
    if (disposingWorkers.get(key) === run) disposingWorkers.delete(key)
  })
  disposingWorkers.set(key, run)
  return run
}

function evictOverflowIdleWorkers(protectedKey?: string): void {
  if (residentWorkers.size <= MAX_RESIDENT_WORKERS) return
  for (const [key, worker] of residentWorkers.entries()) {
    if (residentWorkers.size <= MAX_RESIDENT_WORKERS) break
    if (key === protectedKey || !worker.isIdle) continue
    residentWorkers.delete(key)
    void trackDispose(key, worker)
  }
}

async function waitForPendingDispose(key: string, signal?: AbortSignal): Promise<void> {
  while (true) {
    const pendingDispose = disposingWorkers.get(key)
    if (pendingDispose === undefined) return
    if (signal === undefined) {
      await pendingDispose
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const reason: unknown = signal.reason
          reject(reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError'))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        void pendingDispose.finally(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    }
    signal?.throwIfAborted()
  }
}

/**
 * Execute one serialized SQLite worker task on the resident worker assigned to `dbPath`.
 * @param dbPath - Target workspace SQLite database path.
 * @param payload - Discriminated task request sent to the resident worker.
 * @param options - Optional cooperative cancellation signal.
 * @returns Task result produced by the worker thread.
 */
export async function runSqliteWorkerTask<K extends SqliteWorkerTaskPayload['kind']>(
  dbPath: string,
  payload: Extract<SqliteWorkerTaskPayload, { readonly kind: K }>,
  options?: { readonly signal?: AbortSignal },
): Promise<SqliteWorkerTaskResultMap[K]> {
  options?.signal?.throwIfAborted()
  const key = canonicalDbPathKey(dbPath)
  await waitForPendingDispose(key, options?.signal)
  let worker = residentWorkers.get(key)
  if (worker === undefined || worker.isDisposed) {
    worker = new ResidentSqliteWorker(
      key,
      (closedKey, instance) => {
        if (residentWorkers.get(closedKey) === instance) residentWorkers.delete(closedKey)
      },
      (idleKey, instance) => {
        if (residentWorkers.get(idleKey) !== instance) return
        residentWorkers.delete(idleKey)
        void trackDispose(idleKey, instance)
      },
    )
    residentWorkers.set(key, worker)
    evictOverflowIdleWorkers(key)
  } else {
    residentWorkers.delete(key)
    residentWorkers.set(key, worker)
  }
  return await worker.enqueue(payload, options)
}

/**
 * Dispose and terminate the resident SQLite worker associated with `dbPath`, if present.
 * @param dbPath - Target workspace SQLite database path.
 */
export async function disposeKnowledgeWorker(dbPath: string): Promise<void> {
  const key = canonicalDbPathKey(dbPath)
  const worker = residentWorkers.get(key)
  if (worker !== undefined) {
    residentWorkers.delete(key)
    await trackDispose(key, worker)
    return
  }
  await disposingWorkers.get(key)
}

/** Dispose and terminate every resident SQLite worker in the current Host process. */
export async function disposeAllKnowledgeWorkers(): Promise<void> {
  const active = [...residentWorkers.entries()]
  residentWorkers.clear()
  await Promise.allSettled([...disposingWorkers.values(), ...active.map(([key, worker]) => trackDispose(key, worker))])
}

/**
 * Count live resident worker threads currently retained in the pool.
 * @returns Number of active worker threads.
 */
export function activeKnowledgeWorkerCount(): number {
  let count = 0
  for (const worker of residentWorkers.values()) {
    if (worker.hasThread) count += 1
  }
  return count
}

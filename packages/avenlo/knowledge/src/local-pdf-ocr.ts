/** Runs opt-in PDF recognition and pre-save environment diagnostics in a disposable local Node subprocess. */
import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_PDF_INDEX_PAGES, MAX_PDF_PAGE_CHARS, MAX_PDF_TEXT_BYTES } from './parsers.ts'
import type {
  KnowledgeLocalPdfOcrStatus,
  KnowledgeOcrCheckItem,
  KnowledgeOcrInspectionResult,
  KnowledgeOcrPage,
  KnowledgePdfOcr,
} from './types.ts'

const MAX_OCR_PAGES = 100
const MAX_OCR_PDF_BYTES = 100 * 1024 * 1024
const MAX_WAITING_OCR_REQUESTS = 4
const OCR_TIMEOUT_MS = 120_000
const OCR_IDLE_TIMEOUT_MS = 60_000
const OCR_GRACEFUL_SHUTDOWN_MS = 1_500
const OCR_DIAGNOSE_TIMEOUT_MS = 5_000

const OCR_ENV_ALLOWLIST = [
  'TEMP',
  'TMP',
  'TMPDIR',
  'LOCALAPPDATA',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
] as const

const WHITELISTED_CHECK_SPEC: ReadonlyArray<{
  readonly name: string
  readonly kind: KnowledgeOcrCheckItem['kind']
  readonly expected: string
}> = [
  { name: 'mupdf', kind: 'package', expected: '1.28.0' },
  { name: 'ppu-paddle-ocr', kind: 'package', expected: '6.4.0' },
  { name: 'onnxruntime-node', kind: 'package', expected: '1.31.1' },
  { name: 'onnxruntime-common', kind: 'package', expected: '1.31.1' },
  { name: 'ppu-ocv', kind: 'package', expected: '4.0.0' },
  { name: '@napi-rs/canvas', kind: 'package', expected: '1.0.6' },
  { name: '@techstark/opencv-js', kind: 'package', expected: '5.0.0-release.1' },
  { name: 'ppocrv5_det.onnx', kind: 'model', expected: '4826518 bytes' },
  { name: 'ppocrv5_rec.onnx', kind: 'model', expected: '16534782 bytes' },
  { name: 'ppocrv5_dict.txt', kind: 'model', expected: '74013 bytes' },
  { name: 'PaddleOcrService', kind: 'engine', expected: 'cpu' },
]

const VALID_CHECK_STATUSES = new Set<KnowledgeOcrCheckItem['status']>([
  'ok',
  'missing',
  'version_mismatch',
  'corrupt',
  'failed',
  'skipped',
])

const VALID_FAILURE_REASONS = new Set<NonNullable<KnowledgeOcrInspectionResult['failureReason']>>([
  'invalid_paths',
  'runtime_missing',
  'model_dir_missing',
  'timeout',
  'subprocess_crashed',
  'engine_init_failed',
])

/** Absolute runtime and PP-OCRv5 model directories used by the local PDF OCR runner. */
export interface LocalPdfOcrConfig {
  /** Absolute path to the directory containing `node_modules`. */
  readonly runtimeDirectory: string
  /** Absolute path to the directory containing verified PP-OCRv5 model files. */
  readonly modelDirectory: string
}

/** Resolved effective OCR directory pair paired with its configuration origin. */
export interface EffectiveLocalPdfOcrResolution extends KnowledgeLocalPdfOcrStatus {
  /** Effective runtime and model directories when `source !== 'none'`. */
  readonly paths?: LocalPdfOcrConfig
}

/**
 * Resolve built-in desktop PP-OCRv5 directories only when `AVENLO_BUNDLED_OCR_DIR` is set to an
 * existing directory containing both `runtime/` and `models/` subdirectories on disk.
 * @param sourceEnv - Environment variables to inspect (defaults to `process.env`).
 * @returns Normalized `{ runtimeDirectory, modelDirectory }`, or `undefined` when unavailable.
 */
export function resolveBundledLocalPdfOcrPaths(sourceEnv: NodeJS.ProcessEnv = process.env): LocalPdfOcrConfig | undefined {
  const rawRoot = sourceEnv.AVENLO_BUNDLED_OCR_DIR
  if (typeof rawRoot !== 'string' || /[\r\n\t\0]/u.test(rawRoot)) return undefined
  const root = rawRoot.trim()
  if (root.length === 0 || !isAbsolute(root)) return undefined
  const runtimeDirectory = resolve(root, 'runtime')
  const modelDirectory = resolve(root, 'models')
  if (!existsSync(runtimeDirectory) || !existsSync(modelDirectory)) return undefined
  return { runtimeDirectory, modelDirectory }
}

/**
 * Resolve the active PDF OCR source (`custom` override, `bundled` desktop payload, or `none`) along with
 * whether the built-in desktop PP-OCRv5 payload is available.
 * @param configured - Explicitly configured user runtime and model directories, if any.
 * @param sourceEnv - Environment variables to inspect for `AVENLO_BUNDLED_OCR_DIR`.
 * @returns Active OCR source status and resolved path pair when available.
 */
export function resolveEffectiveLocalPdfOcr(
  configured?: LocalPdfOcrConfig,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): EffectiveLocalPdfOcrResolution {
  const bundled = resolveBundledLocalPdfOcrPaths(sourceEnv)
  const bundledAvailable = bundled !== undefined
  if (configured !== undefined) {
    return { source: 'custom', bundledAvailable, paths: configured }
  }
  if (bundled !== undefined) {
    return { source: 'bundled', bundledAvailable: true, paths: bundled }
  }
  return { source: 'none', bundledAvailable: false }
}

/**
 * Build a minimal credential-free subprocess environment carrying only valid OS temp/system directory paths.
 * Prevents undefined path interpolation (`undefined/temp/tsx-*`) while stripping all API keys and tokens.
 * @param sourceEnv - Parent process environment map (defaults to `process.env`).
 * @returns Sanitized environment dictionary for disposable OCR subprocesses.
 */
export function buildCleanOcrSubprocessEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1' }
  for (const key of OCR_ENV_ALLOWLIST) {
    const value = sourceEnv[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      env[key] = value
    }
  }
  return env
}

function defaultSkippedChecklist(): readonly KnowledgeOcrCheckItem[] {
  return WHITELISTED_CHECK_SPEC.map(({ name, kind, expected }) => ({
    name,
    kind,
    expected,
    status: 'skipped',
  }))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeInspectionReport(raw: unknown): KnowledgeOcrInspectionResult | undefined {
  if (!isRecord(raw) || typeof raw.ready !== 'boolean' || !Array.isArray(raw.items)) {
    return undefined
  }
  const rawItems: readonly unknown[] = raw.items
  const byName = new Map<string, Record<string, unknown>>()
  for (const entry of rawItems) {
    if (isRecord(entry) && typeof entry.name === 'string') {
      byName.set(entry.name, entry)
    }
  }
  const items: KnowledgeOcrCheckItem[] = WHITELISTED_CHECK_SPEC.map(({ name, kind, expected }) => {
    const candidate = byName.get(name)
    const rawStatus = candidate?.status
    const status = typeof rawStatus === 'string' && VALID_CHECK_STATUSES.has(rawStatus as KnowledgeOcrCheckItem['status'])
      ? (rawStatus as KnowledgeOcrCheckItem['status'])
      : 'skipped'
    const actual = typeof candidate?.actual === 'string' && /^[A-Za-z0-9._+-]{1,64}$/u.test(candidate.actual)
      ? candidate.actual
      : undefined
    return {
      name,
      kind,
      expected,
      status,
      ...(actual === undefined ? {} : { actual }),
    }
  })
  const allOk = items.every(item => item.status === 'ok')
  const rawReason = 'failureReason' in raw && typeof raw.failureReason === 'string'
    && VALID_FAILURE_REASONS.has(raw.failureReason as NonNullable<KnowledgeOcrInspectionResult['failureReason']>)
    ? (raw.failureReason as NonNullable<KnowledgeOcrInspectionResult['failureReason']>)
    : undefined
  return {
    ready: raw.ready && allOk,
    items,
    ...(rawReason === undefined ? {} : { failureReason: rawReason }),
  }
}

function readRecognizedPages(value: unknown, requested: readonly number[]): KnowledgeOcrPage[] {
  const invalid = () => new Error('Local PDF OCR returned invalid page results.')
  if (typeof value === 'object' && value !== null && 'failure' in value && typeof value.failure === 'string') {
    throw new Error(`Local PDF OCR failed: ${value.failure}`)
  }
  if (!Array.isArray(value) || value.length > requested.length) throw invalid()
  const pending = new Set(requested)
  const recognized = new Map<number, KnowledgeOcrPage>()
  let total = 0
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || !('page' in item) || !('text' in item)) throw invalid()
    const { page, text } = item
    if (typeof page !== 'number' || !pending.delete(page)
      || typeof text !== 'string' || text.length > MAX_PDF_PAGE_CHARS || text.trim().length === 0) throw invalid()
    total += Buffer.byteLength(text)
    if (total > MAX_PDF_TEXT_BYTES) throw invalid()
    recognized.set(page, { page, text })
  }
  return requested.flatMap(page => recognized.get(page) ?? [])
}

function resolveOcrWorkerPath(): string {
  const bundled = fileURLToPath(new URL('../assets/local-pdf-ocr.mjs', import.meta.url))
  const marker = `${sep}app.asar${sep}`
  const index = bundled.indexOf(marker)
  if (index !== -1) {
    const unpacked = `${bundled.slice(0, index)}${sep}app.asar.unpacked${bundled.slice(index + marker.length - 1)}`
    if (existsSync(unpacked)) return unpacked
  }
  return bundled
}

function createOnceSettler(cleanup: () => void): (action: () => void) => void {
  let settled = false
  return (action: () => void): void => {
    if (settled) return
    settled = true
    cleanup()
    action()
  }
}

/** IPC request sent from {@link PersistentLocalPdfOcrHost} to the persistent OCR worker subprocess. */
export type LocalPdfOcrWorkerRequest =
  | {
    readonly id: number
    readonly op: 'recognize'
    readonly runtimeDirectory: string
    readonly modelDirectory: string
    readonly bytes: Uint8Array
    readonly pages: readonly number[]
    readonly maxPageChars: number
    readonly maxTextBytes: number
  }
  | {
    readonly op: 'shutdown'
  }

/** Minimal IPC child-process surface required by {@link PersistentLocalPdfOcrHost}. */
export interface LocalPdfOcrWorkerProcess {
  /** Subscribe to IPC messages emitted by the worker subprocess. */
  on(event: 'message', listener: (message: unknown) => void): unknown
  /** Subscribe to spawn or IPC transport errors emitted by the worker subprocess. */
  on(event: 'error', listener: (error: Error) => void): unknown
  /** Subscribe once to subprocess exit and IPC channel closure. */
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  /** Detach a previously registered listener when available. */
  off?(event: 'message', listener: (message: unknown) => void): unknown
  /** Detach an error listener when available. */
  off?(event: 'error', listener: (error: Error) => void): unknown
  /** Detach a close listener when available. */
  off?(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  /** Legacy EventEmitter listener removal fallback when `off` is unavailable. */
  removeListener?(event: 'message', listener: (message: unknown) => void): unknown
  /** Legacy EventEmitter error listener removal fallback when `off` is unavailable. */
  removeListener?(event: 'error', listener: (error: Error) => void): unknown
  /** Legacy EventEmitter close listener removal fallback when `off` is unavailable. */
  removeListener?(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  /** Send one IPC message to the worker subprocess. */
  send(message: LocalPdfOcrWorkerRequest, callback?: (error: Error | null) => void): boolean
  /** Terminate the worker subprocess with the given signal. */
  kill(signal?: NodeJS.Signals | number): boolean
  /** Exit status code once exited, or `null` while running. */
  readonly exitCode?: number | null
  /** Termination signal once killed, or `null` while running. */
  readonly signalCode?: NodeJS.Signals | null
  /** Whether `kill()` has already been called on the subprocess. */
  readonly killed?: boolean
  /** Release event-loop ref while the persistent worker is idle. */
  unref?(): void
  /** Re-acquire event-loop ref while a recognition request is active. */
  ref?(): void
}

/** Options configuring {@link PersistentLocalPdfOcrHost} lifecycle, queue depth, and test worker spawning. */
export interface PersistentLocalPdfOcrHostOptions {
  /** Idle recycle timeout in milliseconds before shutting down a warm worker (defaults to `60_000`). */
  readonly idleTimeoutMs?: number
  /** Per-request recognition timeout in milliseconds (defaults to `120_000`). */
  readonly requestTimeoutMs?: number
  /** Maximum queued requests waiting behind the active job (defaults to `4`). */
  readonly maxWaitingRequests?: number
  /** Injectable worker factory for deterministic offline unit tests. */
  readonly spawnWorker?: (
    workerPath: string,
    args: readonly string[],
    env: Record<string, string>,
  ) => LocalPdfOcrWorkerProcess
}

interface WorkerSlot {
  readonly process: LocalPdfOcrWorkerProcess
  readonly configKey: string
  closed: boolean
  readonly closePromise: Promise<void>
  resolveClose: () => void
  readonly onMessage: (message: unknown) => void
  readonly onError: (error: Error) => void
  readonly onClose: () => void
}

interface ActiveOcrRequest {
  readonly id: number
  readonly requestedPages: readonly number[]
  readonly worker: WorkerSlot
  settled: boolean
  pendingError?: { readonly value: unknown }
  readonly timeout: ReturnType<typeof setTimeout>
  abort: Disposable | undefined
  readonly resolve: (pages: readonly KnowledgeOcrPage[]) => void
  readonly reject: (reason: unknown) => void
}

interface QueuedOcrRequest {
  readonly config: LocalPdfOcrConfig
  readonly bytes: Uint8Array
  readonly pages: readonly number[]
  readonly signal: AbortSignal | undefined
  readonly resolve: (pages: readonly KnowledgeOcrPage[]) => void
  readonly reject: (reason: unknown) => void
  abort: Disposable | undefined
}

function defaultSpawnPersistentWorker(
  workerPath: string,
  args: readonly string[],
  env: Record<string, string>,
): LocalPdfOcrWorkerProcess {
  return spawn(process.execPath, [workerPath, ...args], {
    env,
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  })
}

function normalizeOcrConfig(config: LocalPdfOcrConfig): LocalPdfOcrConfig {
  const rawRuntime = config.runtimeDirectory
  const rawModel = config.modelDirectory
  if (typeof rawRuntime !== 'string' || typeof rawModel !== 'string'
    || /[\r\n\t\0]/u.test(rawRuntime) || /[\r\n\t\0]/u.test(rawModel)) {
    throw new Error('Local PDF OCR requires absolute runtime and model directories.')
  }
  const runtimeDirectory = rawRuntime.trim()
  const modelDirectory = rawModel.trim()
  if (!isAbsolute(runtimeDirectory) || !isAbsolute(modelDirectory)) {
    throw new Error('Local PDF OCR requires absolute runtime and model directories.')
  }
  return { runtimeDirectory, modelDirectory }
}

function isPersistentReply(
  value: unknown,
): value is {
  readonly id: number
  readonly ok: boolean
  readonly pages?: unknown
  readonly failure?: unknown
  readonly engineUninitialized?: unknown
} {
  return isRecord(value) && typeof value.id === 'number' && typeof value.ok === 'boolean'
}

/**
 * Manages a single lazily spawned, FIFO-serialized, idle-recycled persistent PDF OCR worker subprocess.
 * Keeps MuPDF and `PaddleOcrService` warm across sequential jobs and recycles immediately on config
 * changes, timeouts, caller aborts, crashes, idle expiry, or explicit disposal.
 */
export class PersistentLocalPdfOcrHost {
  private readonly idleTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly maxWaitingRequests: number
  private readonly spawnWorker: (
    workerPath: string,
    args: readonly string[],
    env: Record<string, string>,
  ) => LocalPdfOcrWorkerProcess

  private worker: WorkerSlot | undefined
  private activeRequest: ActiveOcrRequest | undefined
  private readonly waiting: QueuedOcrRequest[] = []
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private nextRequestId = 1
  private readonly pendingShutdowns = new Set<Promise<void>>()
  private readonly liveSlots = new Set<WorkerSlot>()
  private runningLoop = false
  private loopPromise: Promise<void> | undefined
  private disposed = false
  private disposePromise: Promise<void> | undefined
  private preparingReject: ((reason: unknown) => void) | undefined

  constructor(options: PersistentLocalPdfOcrHostOptions = {}) {
    this.idleTimeoutMs = Math.max(1, Math.trunc(options.idleTimeoutMs ?? OCR_IDLE_TIMEOUT_MS))
    this.requestTimeoutMs = Math.max(1, Math.trunc(options.requestTimeoutMs ?? OCR_TIMEOUT_MS))
    this.maxWaitingRequests = Math.max(0, Math.trunc(options.maxWaitingRequests ?? MAX_WAITING_OCR_REQUESTS))
    this.spawnWorker = options.spawnWorker ?? defaultSpawnPersistentWorker
  }

  /** Whether a warm persistent OCR worker subprocess is currently alive. */
  get hasWarmWorker(): boolean {
    return this.worker !== undefined && !this.worker.closed
  }

  /**
   * Recognize requested 1-based PDF pages on the warm persistent OCR worker.
   * @param config - Absolute runtime and model directories.
   * @param bytes - Raw PDF document bytes.
   * @param pages - Validated unique 1-based page numbers to recognize.
   * @param signal - Optional cancellation signal.
   * @returns Recognized pages preserved in the caller's original page order.
   */
  async recognize(
    config: LocalPdfOcrConfig,
    bytes: Uint8Array,
    pages: readonly number[],
    signal?: AbortSignal,
  ): Promise<readonly KnowledgeOcrPage[]> {
    if (this.disposed) {
      throw new Error('Local PDF OCR host disposed.')
    }
    signal?.throwIfAborted()
    const normalizedConfig = normalizeOcrConfig(config)
    if (pages.length === 0) return []
    if (pages.length > MAX_OCR_PAGES || new Set(pages).size !== pages.length
      || pages.some(page => !Number.isSafeInteger(page) || page < 1 || page > MAX_PDF_INDEX_PAGES)) {
      throw new Error('Local PDF OCR page request is invalid or exceeds its limit.')
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_OCR_PDF_BYTES) {
      throw new Error('Local PDF OCR input is empty or exceeds its byte limit.')
    }
    if ((this.runningLoop || this.activeRequest !== undefined) && this.waiting.length >= this.maxWaitingRequests) {
      throw new Error('Local PDF OCR queue is full.')
    }
    const requested = [...pages]
    return await new Promise<readonly KnowledgeOcrPage[]>((resolve, reject) => {
      const queued: QueuedOcrRequest = {
        config: normalizedConfig,
        bytes,
        pages: requested,
        signal,
        resolve,
        reject,
        abort: undefined,
      }
      if (signal !== undefined) {
        queued.abort = addAbortListener(signal, () => {
          const index = this.waiting.indexOf(queued)
          if (index === -1) return
          this.waiting.splice(index, 1)
          queued.abort?.[Symbol.dispose]()
          queued.abort = undefined
          const reason: unknown = signal.reason
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
          reject(reason)
        })
      }
      this.waiting.push(queued)
      this.pumpQueue()
    })
  }

  /**
   * Terminate any active or idle persistent OCR worker and reject queued requests cleanly.
   * @returns Promise resolving after the worker subprocess has closed.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    if (this.disposePromise !== undefined) {
      await this.disposePromise
      return
    }
    const run = (async () => {
      this.clearIdleTimer()
      const disposedError = new Error('Local PDF OCR host disposed.')
      while (this.waiting.length > 0) {
        const item = this.waiting.shift()
        if (item === undefined) continue
        item.abort?.[Symbol.dispose]()
        item.abort = undefined
        item.reject(disposedError)
      }
      if (this.preparingReject !== undefined) {
        const cancelPreparing = this.preparingReject
        this.preparingReject = undefined
        cancelPreparing(disposedError)
      }
      const active = this.activeRequest
      if (active !== undefined) {
        this.failAndKillActive(active, disposedError)
        await active.worker.closePromise
      }
      const current = this.worker
      if (current !== undefined) {
        this.worker = undefined
        await this.trackShutdown(this.shutdownWorker(current, 'graceful'))
      }
      if (this.loopPromise !== undefined) {
        await this.loopPromise
      }
      while (this.pendingShutdowns.size > 0) {
        await Promise.allSettled([...this.pendingShutdowns])
      }
    })()
    this.disposePromise = run
    await run
  }

  /**
   * Synchronously force-kill any lingering worker during parent process exit so no orphan subprocess survives.
   */
  killSyncOnExit(): void {
    this.disposed = true
    this.clearIdleTimer()
    this.worker = undefined
    for (const slot of this.liveSlots) {
      if (!slot.closed) {
        try {
          slot.process.kill('SIGKILL')
        } catch {
          // Ignore kill failures while the parent process is exiting.
        }
      }
    }
    this.liveSlots.clear()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer()
    if (this.disposed || this.runningLoop || this.activeRequest !== undefined || this.waiting.length > 0) return
    const current = this.worker
    if (current === undefined || current.closed) return
    current.process.unref?.()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.disposed || this.runningLoop || this.activeRequest !== undefined || this.waiting.length > 0) return
      const idleWorker = this.worker
      if (idleWorker === undefined || idleWorker.closed) return
      this.worker = undefined
      void this.trackShutdown(this.shutdownWorker(idleWorker, 'graceful'))
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private trackShutdown(promise: Promise<void>): Promise<void> {
    this.pendingShutdowns.add(promise)
    void promise.finally(() => {
      this.pendingShutdowns.delete(promise)
    })
    return promise
  }

  private shutdownWorker(slot: WorkerSlot, mode: 'graceful' | 'kill'): Promise<void> {
    if (slot.closed) return slot.closePromise
    if (mode === 'kill') {
      try {
        slot.process.kill('SIGKILL')
      } catch {
        slot.closed = true
        this.liveSlots.delete(slot)
        slot.resolveClose()
      }
      return slot.closePromise
    }
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    const armFallback = (): void => {
      fallbackTimer = setTimeout(() => {
        if (!slot.closed) {
          try {
            slot.process.kill('SIGKILL')
          } catch {
            slot.closed = true
            this.liveSlots.delete(slot)
            slot.resolveClose()
          }
        }
      }, OCR_GRACEFUL_SHUTDOWN_MS)
      fallbackTimer.unref()
    }
    try {
      slot.process.send({ op: 'shutdown' }, (error) => {
        if (error && !slot.closed) {
          try {
            slot.process.kill('SIGKILL')
          } catch {
            slot.closed = true
            this.liveSlots.delete(slot)
            slot.resolveClose()
          }
        }
      })
      armFallback()
    } catch {
      try {
        slot.process.kill('SIGKILL')
      } catch {
        slot.closed = true
        this.liveSlots.delete(slot)
        slot.resolveClose()
      }
    }
    return slot.closePromise.finally(() => {
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
    })
  }

  private detachWorkerListeners(slot: WorkerSlot): void {
    const proc = slot.process
    if (proc.off !== undefined) {
      proc.off('message', slot.onMessage)
      proc.off('error', slot.onError)
      proc.off('close', slot.onClose)
    } else if (proc.removeListener !== undefined) {
      proc.removeListener('message', slot.onMessage)
      proc.removeListener('error', slot.onError)
      proc.removeListener('close', slot.onClose)
    }
  }

  private spawnSlot(configKey: string): WorkerSlot {
    const proc = this.spawnWorker(resolveOcrWorkerPath(), ['--persistent'], buildCleanOcrSubprocessEnv())
    let resolveClose!: () => void
    const closePromise = new Promise<void>((resolve) => { resolveClose = resolve })

    const slot: WorkerSlot = {
      process: proc,
      configKey,
      closed: false,
      closePromise,
      resolveClose,
      onMessage: (message: unknown) => {
        this.handleWorkerMessage(slot, message)
      },
      onError: () => {
        this.handleWorkerError(slot)
      },
      onClose: () => {
        this.handleWorkerClose(slot)
      },
    }

    proc.on('message', slot.onMessage)
    proc.on('error', slot.onError)
    proc.once('close', slot.onClose)
    this.liveSlots.add(slot)
    return slot
  }

  private settleActive(
    active: ActiveOcrRequest,
    outcome: { readonly ok: true; readonly pages: readonly KnowledgeOcrPage[] } | { readonly ok: false; readonly error: unknown },
  ): void {
    if (active.settled) return
    active.settled = true
    clearTimeout(active.timeout)
    active.abort?.[Symbol.dispose]()
    if (this.activeRequest === active) {
      this.activeRequest = undefined
    }
    if (outcome.ok) {
      active.resolve(outcome.pages)
    } else {
      active.reject(outcome.error)
    }
  }

  private failAndKillActive(active: ActiveOcrRequest, error: unknown): void {
    if (active.pendingError === undefined) {
      active.pendingError = { value: error }
    }
    if (this.worker === active.worker) {
      this.worker = undefined
    }
    if (active.worker.closed) {
      this.settleActive(active, { ok: false, error: active.pendingError.value })
      return
    }
    try {
      active.worker.process.kill('SIGKILL')
    } catch {
      active.worker.closed = true
      this.liveSlots.delete(active.worker)
      active.worker.resolveClose()
      this.settleActive(active, { ok: false, error: active.pendingError.value })
    }
  }

  private handleWorkerMessage(slot: WorkerSlot, message: unknown): void {
    const active = this.activeRequest
    if (active === undefined || active.worker !== slot || active.settled || active.pendingError !== undefined) {
      if (this.worker === slot) this.worker = undefined
      void this.trackShutdown(this.shutdownWorker(slot, 'kill'))
      return
    }
    if (!isPersistentReply(message) || message.id !== active.id) {
      this.failAndKillActive(active, new Error('Local PDF OCR failed.'))
      return
    }
    if (!message.ok) {
      const failureText = typeof message.failure === 'string' && message.failure.length > 0
        ? `Local PDF OCR failed: ${message.failure}`
        : 'Local PDF OCR failed.'
      if (message.engineUninitialized === true) {
        // Recycle uninitialized worker immediately so failed provisioning leaves zero idle children.
        if (this.worker === slot) this.worker = undefined
        void this.trackShutdown(this.shutdownWorker(slot, 'graceful'))
      }
      this.settleActive(active, { ok: false, error: new Error(failureText) })
      return
    }
    try {
      const pages = readRecognizedPages(message.pages, active.requestedPages)
      this.settleActive(active, { ok: true, pages })
    } catch (error) {
      this.failAndKillActive(active, error)
    }
  }

  private handleWorkerError(slot: WorkerSlot): void {
    slot.closed = true
    this.liveSlots.delete(slot)
    if (this.worker === slot) this.worker = undefined
    this.detachWorkerListeners(slot)
    try {
      slot.process.kill('SIGKILL')
    } catch {
      // Ignore secondary kill failure when spawn itself errored.
    }
    slot.resolveClose()
    const active = this.activeRequest
    if (active !== undefined && active.worker === slot) {
      const err = active.pendingError !== undefined ? active.pendingError.value : new Error('Local PDF OCR failed.')
      this.settleActive(active, { ok: false, error: err })
    }
  }

  private handleWorkerClose(slot: WorkerSlot): void {
    slot.closed = true
    this.liveSlots.delete(slot)
    if (this.worker === slot) this.worker = undefined
    this.detachWorkerListeners(slot)
    slot.resolveClose()
    const active = this.activeRequest
    if (active !== undefined && active.worker === slot) {
      const err = active.pendingError !== undefined ? active.pendingError.value : new Error('Local PDF OCR failed.')
      this.settleActive(active, { ok: false, error: err })
    }
  }

  private pumpQueue(): void {
    if (this.runningLoop || this.disposed) return
    this.runningLoop = true
    const loop = this.drainQueue().finally(() => {
      this.runningLoop = false
      if (this.loopPromise === loop) {
        this.loopPromise = undefined
      }
      if (this.disposed) return
      if (this.waiting.length > 0) {
        this.pumpQueue()
      } else {
        this.scheduleIdleRecycle()
      }
    })
    this.loopPromise = loop
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async drainQueue(): Promise<void> {
    while (!this.isDisposed() && this.waiting.length > 0) {
      this.clearIdleTimer()
      const item = this.waiting.shift()
      if (item === undefined) continue
      item.abort?.[Symbol.dispose]()
      item.abort = undefined
      if (item.signal?.aborted) {
        const reason: unknown = item.signal.reason
        item.reject(reason)
        continue
      }
      await this.executeQueued(item)
    }
  }

  private async executeQueued(item: QueuedOcrRequest): Promise<void> {
    const configKey = `${item.config.runtimeDirectory}\0${item.config.modelDirectory}`
    const itemState = { settled: false }
    const rejectItem = (reason: unknown): void => {
      if (itemState.settled) return
      itemState.settled = true
      item.reject(reason)
    }

    if (this.worker !== undefined && (this.worker.closed || this.worker.configKey !== configKey)) {
      const previous = this.worker
      this.worker = undefined
      const shutdownPromise = this.trackShutdown(this.shutdownWorker(previous, 'graceful'))
      const abortDuringShutdown = item.signal === undefined
        ? undefined
        : addAbortListener(item.signal, () => {
          rejectItem(item.signal?.reason)
        })
      this.preparingReject = rejectItem
      try {
        await shutdownPromise
      } finally {
        abortDuringShutdown?.[Symbol.dispose]()
        if (this.preparingReject === rejectItem) {
          this.preparingReject = undefined
        }
      }
    }

    if (itemState.settled) return
    if (this.isDisposed()) {
      rejectItem(new Error('Local PDF OCR host disposed.'))
      return
    }
    if (item.signal?.aborted) {
      const reason: unknown = item.signal.reason
      rejectItem(reason)
      return
    }

    let slot = this.worker
    if (slot === undefined || slot.closed) {
      try {
        slot = this.spawnSlot(configKey)
        if (this.isDisposed()) {
          void this.trackShutdown(this.shutdownWorker(slot, 'kill'))
          rejectItem(new Error('Local PDF OCR host disposed.'))
          return
        }
        this.worker = slot
      } catch {
        rejectItem(new Error('Local PDF OCR failed.'))
        return
      }
    }

    if (item.signal?.aborted) {
      const reason: unknown = item.signal.reason
      rejectItem(reason)
      return
    }

    slot.process.ref?.()
    const id = this.nextRequestId++
    await new Promise<void>((done) => {
      const fail = () => new Error('Local PDF OCR failed.')
      const timeout = setTimeout(() => {
        this.failAndKillActive(active, new Error('Local PDF OCR timed out.'))
      }, this.requestTimeoutMs)
      const active: ActiveOcrRequest = {
        id,
        requestedPages: item.pages,
        worker: slot,
        settled: false,
        timeout,
        abort: undefined,
        resolve: (pages) => {
          itemState.settled = true
          item.resolve(pages)
          done()
        },
        reject: (reason) => {
          rejectItem(reason)
          done()
        },
      }
      this.activeRequest = active
      if (item.signal !== undefined) {
        active.abort = addAbortListener(item.signal, () => {
          this.failAndKillActive(active, item.signal?.reason)
        })
      }
      if (active.settled) return
      try {
        slot.process.send(
          {
            id,
            op: 'recognize',
            runtimeDirectory: item.config.runtimeDirectory,
            modelDirectory: item.config.modelDirectory,
            bytes: item.bytes,
            pages: item.pages,
            maxPageChars: MAX_PDF_PAGE_CHARS,
            maxTextBytes: MAX_PDF_TEXT_BYTES,
          },
          (error) => {
            if (error) this.failAndKillActive(active, fail())
          },
        )
      } catch {
        this.failAndKillActive(active, fail())
      }
    })
  }
}

let exitHookRegistered = false
let defaultLocalPdfOcrHost: PersistentLocalPdfOcrHost | undefined
const activeDefaultHosts = new Set<PersistentLocalPdfOcrHost>()
const disposingDefaultHosts = new Set<Promise<void>>()

function ensureExitCleanupHook(): void {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const host of activeDefaultHosts) {
      host.killSyncOnExit()
    }
    activeDefaultHosts.clear()
    defaultLocalPdfOcrHost = undefined
  })
}

function getDefaultLocalPdfOcrHost(): PersistentLocalPdfOcrHost {
  ensureExitCleanupHook()
  if (defaultLocalPdfOcrHost === undefined) {
    defaultLocalPdfOcrHost = new PersistentLocalPdfOcrHost()
    activeDefaultHosts.add(defaultLocalPdfOcrHost)
  }
  return defaultLocalPdfOcrHost
}

/**
 * Dispose the default process-level persistent PDF OCR host and terminate any warm worker subprocess.
 * @returns Promise resolving after the warm OCR worker has shut down cleanly.
 */
export async function disposeLocalPdfOcrHost(): Promise<void> {
  const current = defaultLocalPdfOcrHost
  defaultLocalPdfOcrHost = undefined
  if (current !== undefined) {
    const pending = current.dispose().finally(() => {
      activeDefaultHosts.delete(current)
    })
    disposingDefaultHosts.add(pending)
    try {
      await pending
    } finally {
      disposingDefaultHosts.delete(pending)
    }
  }
  while (disposingDefaultHosts.size > 0) {
    await Promise.allSettled([...disposingDefaultHosts])
  }
}

/**
 * Inspect candidate local OCR runtime and PP-OCRv5 model directories in a 5-second disposable subprocess.
 * Verifies the 7 pinned runtime packages, 3 model file SHA-256 hashes, and `PaddleOcrService` CPU initialization
 * without exposing non-whitelisted directory entries or crashing the Host process.
 * @param config - Candidate absolute runtime and model directories.
 * @param signal - Optional request cancellation signal.
 * @returns Whitelisted diagnostic checklist and overall readiness status.
 */
export async function inspectLocalPdfOcr(
  config: LocalPdfOcrConfig,
  signal?: AbortSignal,
): Promise<KnowledgeOcrInspectionResult> {
  signal?.throwIfAborted()
  const rawRuntime = config.runtimeDirectory
  const rawModel = config.modelDirectory
  if (
    typeof rawRuntime !== 'string'
    || typeof rawModel !== 'string'
    || /[\r\n\t\0]/u.test(rawRuntime)
    || /[\r\n\t\0]/u.test(rawModel)
  ) {
    return { ready: false, items: defaultSkippedChecklist(), failureReason: 'invalid_paths' }
  }
  const runtimeDirectory = rawRuntime.trim()
  const modelDirectory = rawModel.trim()
  if (
    runtimeDirectory.length === 0
    || modelDirectory.length === 0
    || !isAbsolute(runtimeDirectory)
    || !isAbsolute(modelDirectory)
  ) {
    return { ready: false, items: defaultSkippedChecklist(), failureReason: 'invalid_paths' }
  }

  return new Promise<KnowledgeOcrInspectionResult>((resolve, reject) => {
    const worker = resolveOcrWorkerPath()
    const child = spawn(process.execPath, [worker], {
      env: buildCleanOcrSubprocessEnv(),
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
    let rawReply: unknown
    let timedOut = false
    let callerAborted = false

    const timeout = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, OCR_DIAGNOSE_TIMEOUT_MS)

    const abort = signal === undefined
      ? undefined
      : addAbortListener(signal, () => {
        callerAborted = true
        child.kill('SIGKILL')
      })

    const finish = createOnceSettler(() => {
      clearTimeout(timeout)
      abort?.[Symbol.dispose]()
    })

    child.on('error', () => {
      child.kill('SIGKILL')
      finish(() => {
        if (callerAborted) {
          const reason: unknown = signal?.reason
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
          reject(reason)
          return
        }
        resolve({ ready: false, items: defaultSkippedChecklist(), failureReason: 'subprocess_crashed' })
      })
    })

    child.on('message', (message: unknown) => {
      if (rawReply === undefined) rawReply = message
      else child.kill('SIGKILL')
    })

    child.once('close', (code) => {
      finish(() => {
        if (callerAborted) {
          const reason: unknown = signal?.reason
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
          reject(reason)
          return
        }
        const normalized = code === 0 ? normalizeInspectionReport(rawReply) : undefined
        if (normalized !== undefined) {
          resolve(normalized)
          return
        }
        if (timedOut) {
          resolve({ ready: false, items: defaultSkippedChecklist(), failureReason: 'timeout' })
          return
        }
        resolve({ ready: false, items: defaultSkippedChecklist(), failureReason: 'subprocess_crashed' })
      })
    })

    try {
      child.send({ mode: 'diagnose', runtimeDirectory, modelDirectory }, (error) => {
        if (error) child.kill('SIGKILL')
      })
    } catch {
      child.kill('SIGKILL')
    }
  })
}

/**
 * Create the CPU-only PP-OCRv5 provider backed by the warm idle-recycled persistent OCR host.
 * Returns recognized text in the caller's original page order while bounding queued jobs to four waiters.
 * @param config - Absolute paths to the installed runtime and three local model files' directory.
 * @param host - Optional persistent OCR host instance (defaults to the shared process singleton).
 * @returns The provider for PDF pages without a usable text layer.
 */
export function createLocalPdfOcr(
  config: LocalPdfOcrConfig,
  host?: PersistentLocalPdfOcrHost,
): KnowledgePdfOcr {
  const normalized = normalizeOcrConfig(config)
  if (host === undefined) ensureExitCleanupHook()
  return {
    key: 'avenlo-local-pdf-ocr/ppocrv5-cpu-v1',
    recognizePages(bytes, pages, signal) {
      return (host ?? getDefaultLocalPdfOcrHost()).recognize(normalized, bytes, pages, signal)
    },
  }
}

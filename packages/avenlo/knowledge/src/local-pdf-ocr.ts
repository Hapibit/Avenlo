/** Runs opt-in PDF recognition and pre-save environment diagnostics in a disposable local Node subprocess. */
import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { toAbortError } from './abort-error.ts'
import { reportKnowledgeUnexpectedFallback } from './events.ts'
import {
  OCR_KILL_CODES,
  buildCleanOcrSubprocessEnv,
  createOnceSettler,
  defaultSkippedChecklist,
  isPersistentReply,
  normalizeInspectionReport,
  normalizeOcrConfig,
  readRecognizedPages,
  resolveBundledLocalPdfOcrPaths,
  resolveEffectiveLocalPdfOcr,
  resolveOcrWorkerPath,
  safeKillInspectChild,
  tryNormalizeOcrConfig,
  type EffectiveLocalPdfOcrResolution,
  type LocalPdfOcrConfig,
} from './local-pdf-ocr-helpers.ts'
import { MAX_PDF_INDEX_PAGES, MAX_PDF_PAGE_CHARS, MAX_PDF_TEXT_BYTES } from './parsers.ts'
import type {
  KnowledgeOcrInspectionResult,
  KnowledgeOcrPage,
  KnowledgePdfOcr,
} from './types.ts'

export {
  buildCleanOcrSubprocessEnv,
  resolveBundledLocalPdfOcrPaths,
  resolveEffectiveLocalPdfOcr,
  type EffectiveLocalPdfOcrResolution,
  type LocalPdfOcrConfig,
}

const MAX_OCR_PAGES = 100
const MAX_OCR_PDF_BYTES = 100 * 1024 * 1024
const MAX_WAITING_OCR_REQUESTS = 4
const OCR_TIMEOUT_MS = 120_000
const OCR_IDLE_TIMEOUT_MS = 60_000
const OCR_GRACEFUL_SHUTDOWN_MS = 1_500
const OCR_ERROR_CLOSE_FALLBACK_MS = 2_000
const OCR_DIAGNOSE_TIMEOUT_MS = 5_000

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
  /** Detach a previously registered message listener. */
  off(event: 'message', listener: (message: unknown) => void): unknown
  /** Detach a previously registered error listener. */
  off(event: 'error', listener: (error: Error) => void): unknown
  /** Detach a previously registered close listener. */
  off(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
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
  errored: boolean
  errorCloseFallbackTimer: ReturnType<typeof setTimeout> | undefined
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
  pendingError?: { readonly value: Error }
  readonly timeout: ReturnType<typeof setTimeout>
  abort: Disposable | undefined
  readonly resolve: (pages: readonly KnowledgeOcrPage[]) => void
  readonly reject: (reason: Error) => void
}

interface QueuedOcrRequest {
  readonly config: LocalPdfOcrConfig
  readonly bytes: Uint8Array
  readonly pages: readonly number[]
  readonly signal: AbortSignal | undefined
  readonly resolve: (pages: readonly KnowledgeOcrPage[]) => void
  readonly reject: (reason: Error) => void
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
  private preparingReject: ((reason: Error) => void) | undefined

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
          reject(toAbortError(signal))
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
      const refErrorCloseFallbackTimers = (): void => {
        for (const slot of this.liveSlots) {
          slot.errorCloseFallbackTimer?.ref()
        }
      }
      refErrorCloseFallbackTimers()
      const active = this.activeRequest
      if (active !== undefined) {
        this.failAndKillActive(active, disposedError)
        refErrorCloseFallbackTimers()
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
        refErrorCloseFallbackTimers()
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
        } catch (error: unknown) {
          // Ignore kill failures while the parent process is exiting.
          reportKnowledgeUnexpectedFallback('ocr-exit-kill', error, OCR_KILL_CODES)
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
      if (!this.disposed) fallbackTimer.unref()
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
    proc.off('message', slot.onMessage)
    proc.off('error', slot.onError)
    proc.off('close', slot.onClose)
  }

  private spawnSlot(configKey: string): WorkerSlot {
    const proc = this.spawnWorker(resolveOcrWorkerPath(), ['--persistent'], buildCleanOcrSubprocessEnv())
    let resolveClose!: () => void
    const closePromise = new Promise<void>((resolve) => { resolveClose = resolve })

    const slot: WorkerSlot = {
      process: proc,
      configKey,
      closed: false,
      errored: false,
      errorCloseFallbackTimer: undefined,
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
    outcome: { readonly ok: true; readonly pages: readonly KnowledgeOcrPage[] } | { readonly ok: false; readonly error: Error },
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

  private failAndKillActive(active: ActiveOcrRequest, error: Error): void {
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
      this.failAndKillActive(active, error instanceof Error ? error : new Error(String(error)))
    }
  }

  private finalizeSlotClose(slot: WorkerSlot, fromClose: boolean): void {
    if (slot.errorCloseFallbackTimer !== undefined) {
      clearTimeout(slot.errorCloseFallbackTimer)
      slot.errorCloseFallbackTimer = undefined
    }
    if (slot.closed) {
      if (fromClose) {
        this.detachWorkerListeners(slot)
      }
      return
    }
    slot.closed = true
    this.liveSlots.delete(slot)
    if (this.worker === slot) this.worker = undefined
    if (fromClose) {
      this.detachWorkerListeners(slot)
    } else {
      const proc = slot.process
      proc.off('message', slot.onMessage)
      proc.off('close', slot.onClose)
      proc.once('close', () => { proc.off('error', slot.onError) })
    }
    slot.resolveClose()
  }

  private isSlotOpen(slot: WorkerSlot): boolean {
    return !slot.closed
  }

  private handleWorkerError(slot: WorkerSlot): void {
    if (slot.closed || slot.errored) return
    slot.errored = true
    if (this.worker === slot) this.worker = undefined
    const proc = slot.process
    proc.off('message', slot.onMessage)
    void this.trackShutdown(slot.closePromise)

    let processAlreadyGone = false
    try {
      proc.kill('SIGKILL')
    } catch (error: unknown) {
      // Ignore secondary kill failure when spawn itself errored.
      reportKnowledgeUnexpectedFallback('ocr-error-kill', error, OCR_KILL_CODES)
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
      if (code === 'ESRCH') {
        processAlreadyGone = true
      }
    }

    if (processAlreadyGone) {
      this.finalizeSlotClose(slot, false)
    } else if (this.isSlotOpen(slot)) {
      slot.errorCloseFallbackTimer = setTimeout(() => {
        slot.errorCloseFallbackTimer = undefined
        this.finalizeSlotClose(slot, false)
      }, OCR_ERROR_CLOSE_FALLBACK_MS)
      if (!this.disposed) slot.errorCloseFallbackTimer.unref()
    }

    const active = this.activeRequest
    if (active !== undefined && active.worker === slot) {
      const err = active.pendingError !== undefined ? active.pendingError.value : new Error('Local PDF OCR failed.')
      this.settleActive(active, { ok: false, error: err })
    }
  }

  private handleWorkerClose(slot: WorkerSlot): void {
    this.finalizeSlotClose(slot, true)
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
        item.reject(toAbortError(item.signal))
        continue
      }
      await this.executeQueued(item)
    }
  }

  private async executeQueued(item: QueuedOcrRequest): Promise<void> {
    const configKey = `${item.config.runtimeDirectory}\0${item.config.modelDirectory}`
    const itemState = { settled: false }
    const rejectItem = (reason: Error): void => {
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
          rejectItem(toAbortError(item.signal))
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
      rejectItem(toAbortError(item.signal))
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
      rejectItem(toAbortError(item.signal))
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
          this.failAndKillActive(active, toAbortError(item.signal))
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
  const normalized = tryNormalizeOcrConfig(config)
  if (normalized === undefined) {
    return { ready: false, items: defaultSkippedChecklist(), failureReason: 'invalid_paths' }
  }
  const { runtimeDirectory, modelDirectory } = normalized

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
      safeKillInspectChild(child, 'ocr-diagnose-timeout-kill')
    }, OCR_DIAGNOSE_TIMEOUT_MS)

    const abort = signal === undefined
      ? undefined
      : addAbortListener(signal, () => {
        callerAborted = true
        safeKillInspectChild(child, 'ocr-diagnose-abort-kill')
      })

    const finish = createOnceSettler(() => {
      clearTimeout(timeout)
      abort?.[Symbol.dispose]()
    })

    child.on('error', () => {
      safeKillInspectChild(child, 'ocr-diagnose-error-kill')
      finish(() => {
        if (callerAborted) {
          reject(toAbortError(signal))
          return
        }
        resolve({ ready: false, items: defaultSkippedChecklist(), failureReason: 'subprocess_crashed' })
      })
    })

    child.on('message', (message: unknown) => {
      if (rawReply === undefined) rawReply = message
      else safeKillInspectChild(child, 'ocr-diagnose-extra-message-kill')
    })

    child.once('close', (code) => {
      finish(() => {
        if (callerAborted) {
          reject(toAbortError(signal))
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
        if (error) safeKillInspectChild(child, 'ocr-diagnose-send-cb-kill')
      })
    } catch {
      safeKillInspectChild(child, 'ocr-diagnose-send-kill')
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

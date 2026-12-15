/**
 * Host-side persistent `@trycua/cua-driver` worker supervisor (`ELECTRON_RUN_AS_NODE=1` / Node child process).
 * Communicates via framed NDJSON over stdin/stdout (strictly RAM-only), supports `< 10 ms` per-call
 * `AbortSignal` cancellation without killing the worker, and respawns cleanly on fatal worker crashes.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  createCuaWorkerDispatcher,
  type CuaWorkerDispatcher,
  type CuaWorkerOp,
  type CuaWorkerRequest,
  type SerializedCuaWindow,
  type SerializedCuaWindowState,
} from './cua-worker-entry.ts'
import { ObservationError, toAbortedObservationError, type ObservationErrorCode } from './types.ts'
import type { CuaDriverModule } from './types.ts'
import { DEFAULT_PERSISTENT_IDLE_MS, isPlainObject } from './ui-tree-utils.ts'

export type {
  CuaWorkerOp,
  CuaWorkerRequest,
  CuaWorkerResponse,
  SerializedCuaElement,
  SerializedCuaWindow,
  SerializedCuaWindowState,
} from './cua-worker-entry.ts'

/** Result returned by the worker `health` operation. */
export interface CuaWorkerHealth {
  readonly ok: boolean
  readonly workerPid: number
  readonly driverLoaded: boolean
  readonly available: boolean
  readonly driverVersion?: string
  readonly contractVersion?: string
}

/** Result returned by the worker `verify_state` operation. */
export interface CuaWorkerVerifyStateResult {
  readonly ok: boolean
  readonly status: number
  readonly stable: boolean
  readonly elapsedMs?: number
  readonly samples?: number
  readonly reason?: string
  readonly rawText?: string
}

/** Result returned by the worker `zoom` operation. */
export interface CuaWorkerZoomResult {
  readonly zoomId: string
  readonly pid: number
  readonly windowId: string
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
  readonly text: string
  readonly rawJson: string
  readonly isError: boolean
  readonly parsed?: unknown
}

/** Launch specification returned by {@link resolveCuaWorkerLaunchSpec}. */
export interface CuaWorkerLaunchSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly scriptPath: string
}

/** Options configuring {@link CuaWorkerClient}. */
export interface CuaWorkerClientOptions {
  /** Optional mock/test `CuaDriverModule` loader (runs in-process through the same dispatcher). */
  readonly loadCuaDriver?: () => Promise<CuaDriverModule>
  /** Idle recycle timeout in milliseconds (0 disables idle recycle, default 60s). */
  readonly idleTimeoutMs?: number
  /** Optional custom executable path override (for tests). */
  readonly execPath?: string
  /** Optional custom worker script path override (for tests). */
  readonly workerScriptPath?: string
  /** Optional custom spawn implementation (for tests). */
  readonly spawnProcess?: (
    command: string,
    args: readonly string[],
    options: { readonly env: NodeJS.ProcessEnv; readonly stdio: ['pipe', 'pipe', 'pipe']; readonly windowsHide: boolean },
  ) => ChildProcess
}

const VALID_ERROR_CODES = new Set<ObservationErrorCode>([
  'CALLER_NOT_LIVE',
  'SUBAGENT_DENIED',
  'CONSENT_UNAVAILABLE',
  'OBSERVE_DENIED',
  'CONTROL_DENIED',
  'INVALID_ACTION',
  'INVALID_TARGET',
  'ACTION_DRIVER_UNAVAILABLE',
  'BACKEND_FAILED',
  'ABORTED',
])

function normalizeErrorCode(raw: string | undefined): ObservationErrorCode {
  if (raw !== undefined && VALID_ERROR_CODES.has(raw as ObservationErrorCode)) {
    return raw as ObservationErrorCode
  }
  return 'BACKEND_FAILED'
}

/**
 * Resolve the subprocess command, arguments, and environment for spawning `cua-worker-entry`.
 * In compiled builds (`import.meta.url` ending in `.js`), executes `./cua-worker-entry.js` directly
 * with `ELECTRON_RUN_AS_NODE=1`. In TypeScript source/Vitest runs, executes `./cua-worker-entry.ts`
 * via `--import tsx/esm` (falling back to `./cua-worker-entry.js` if `tsx` is unavailable).
 * @param options - Optional executable/script overrides.
 * @returns Subprocess launch specification.
 */
export function resolveCuaWorkerLaunchSpec(options: {
  readonly execPath?: string
  readonly workerScriptPath?: string
} = {}): CuaWorkerLaunchSpec {
  const command = options.execPath ?? process.execPath
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
  }
  if (options.workerScriptPath !== undefined) {
    const isTs = options.workerScriptPath.endsWith('.ts')
    const args = isTs
      ? ['--import', import.meta.resolve('tsx/esm'), options.workerScriptPath, '--cua-worker']
      : [options.workerScriptPath, '--cua-worker']
    return { command, args, env, scriptPath: options.workerScriptPath }
  }

  const selfUrl = import.meta.url
  const isSourceTs = selfUrl.endsWith('.ts')
  if (!isSourceTs) {
    const primaryJsPath = fileURLToPath(new URL('./cua-worker-entry.js', selfUrl))
    const typesJsPath = fileURLToPath(new URL('./types/cua-worker-entry.js', selfUrl))
    const jsPath = [primaryJsPath, typesJsPath].find(candidate => existsSync(candidate)) ?? primaryJsPath
    return {
      command,
      args: [jsPath, '--cua-worker'],
      env,
      scriptPath: jsPath,
    }
  }

  const tsPath = fileURLToPath(new URL('./cua-worker-entry.ts', selfUrl))
  try {
    const tsxUrl = import.meta.resolve('tsx/esm')
    return {
      command,
      args: ['--import', tsxUrl, tsPath, '--cua-worker'],
      env,
      scriptPath: tsPath,
    }
  } catch {
    const fallbackJsPath = fileURLToPath(new URL('../lib/types/cua-worker-entry.js', selfUrl))
    if (existsSync(fallbackJsPath)) {
      return {
        command,
        args: [fallbackJsPath, '--cua-worker'],
        env,
        scriptPath: fallbackJsPath,
      }
    }
    return {
      command,
      args: [tsPath, '--cua-worker'],
      env,
      scriptPath: tsPath,
    }
  }
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly cleanup: () => void
}

interface ActiveChildWorker {
  readonly process: ChildProcess
  readonly pending: Map<string, PendingRpc>
  readonly stderrTail: string[]
  readonly readyPromise: Promise<void>
  readonly resolveReady: () => void
  readonly rejectReady: (err: unknown) => void
  readonly detachParentExit: () => void
  ready: boolean
  exited: boolean
}

/**
 * Persistent client managing the isolated `@trycua/cua-driver` worker subprocess (or in-process mock dispatcher).
 */
export class CuaWorkerClient {
  private readonly idleTimeoutMs: number
  private readonly inProcessDispatcher: CuaWorkerDispatcher | undefined
  private activeWorker: ActiveChildWorker | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private seq = 0
  private disposed = false

  /**
   * @param options - Subprocess launch and test injection options.
   */
  constructor(private readonly options: CuaWorkerClientOptions = {}) {
    this.idleTimeoutMs = Math.max(0, Math.trunc(options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS))
    this.inProcessDispatcher = options.loadCuaDriver !== undefined
      ? createCuaWorkerDispatcher({ loadCuaDriver: options.loadCuaDriver })
      : undefined
  }

  /**
   * Return the current live worker OS PID when running as a subprocess, or `undefined` when idle/in-process.
   * @returns Live worker OS PID, or `undefined` when idle or in-process.
   */
  workerPid(): number | undefined {
    if (this.activeWorker === undefined || this.activeWorker.exited) return undefined
    return this.activeWorker.process.pid
  }

  /**
   * Invoke a worker operation with `< 10 ms` per-call `AbortSignal` isolation.
   * Aborting a single call sends `cancel` and rejects the caller immediately WITHOUT killing the worker.
   * @param op - Worker operation name.
   * @param params - JSON-serializable operation payload.
   * @param signal - Per-call cancellation signal.
   * @returns Typed operation result.
   */
  async call<T = unknown>(
    op: CuaWorkerOp,
    params: Readonly<Record<string, unknown>> = {},
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.disposed) {
      throw new ObservationError('BACKEND_FAILED', 'observation: CuaWorkerClient 已释放')
    }
    if (signal?.aborted) {
      throw toAbortedObservationError(signal.reason)
    }

    const reqId = `cua-${String(++this.seq)}`
    if (this.inProcessDispatcher !== undefined) {
      return (await this.inProcessDispatcher.dispatch({ id: reqId, op, params }, signal)) as T
    }

    const worker = this.ensureSubprocess()
    this.clearIdleTimer()
    if (this.options.spawnProcess === undefined && !worker.ready) {
      await worker.readyPromise
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false

      const onAbort = (): void => {
        if (settled) return
        settled = true
        worker.pending.delete(reqId)
        this.sendCancelBestEffort(worker, reqId)
        this.scheduleIdleTimer()
        reject(toAbortedObservationError(signal?.reason))
      }

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
      }

      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      worker.pending.set(reqId, {
        resolve: (value: unknown) => {
          if (settled) return
          settled = true
          cleanup()
          this.scheduleIdleTimer()
          resolve(value as T)
        },
        reject: (reason: unknown) => {
          if (settled) return
          settled = true
          cleanup()
          this.scheduleIdleTimer()
          reject(reason instanceof Error ? reason : new ObservationError('BACKEND_FAILED', String(reason)))
        },
        cleanup,
      })

      const requestLine = `${JSON.stringify({ id: reqId, op, params } satisfies CuaWorkerRequest)}\n`
      const stdin = worker.process.stdin
      if (stdin === null || stdin.destroyed || !stdin.writable) {
        worker.pending.delete(reqId)
        cleanup()
        settled = true
        this.teardownBrokenWorker(worker, 'worker stdin unavailable')
        reject(new ObservationError('BACKEND_FAILED', 'observation: CuaDriver 子进程写入通道不可用'))
        return
      }
      try {
        stdin.write(requestLine, 'utf8')
      } catch (err: unknown) {
        worker.pending.delete(reqId)
        cleanup()
        settled = true
        const msg = err instanceof Error ? err.message : String(err)
        this.teardownBrokenWorker(worker, msg)
        reject(new ObservationError('BACKEND_FAILED', `observation: 写入 CuaDriver 子进程失败：${msg}`, { cause: err }))
      }
    })
  }

  /**
   * Probe worker health and optional driver readiness.
   * @param probeDriver - Whether to probe `@trycua/cua-driver` availability inside the worker.
   * @param signal - Optional cancellation signal.
   * @returns Worker health and driver readiness snapshot.
   */
  health(probeDriver = false, signal?: AbortSignal): Promise<CuaWorkerHealth> {
    return this.call<CuaWorkerHealth>('health', { probeDriver }, signal)
  }

  /**
   * Enumerate visible windows via the persistent worker.
   * @param input - Optional PID filter, on-screen filter, and executable-path inclusion flags.
   * @param signal - Optional cancellation signal.
   * @returns Visible window descriptors serialized from the worker.
   */
  listWindows(
    input: { readonly pid?: number; readonly onScreenOnly?: boolean; readonly includeExePath?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ readonly windows: readonly SerializedCuaWindow[] }> {
    return this.call('list_windows', input, signal)
  }

  /**
   * Execute an ordered batch of control actions inside a single worker IPC hop.
   * @param params - Serialized batch action payload forwarded to the worker.
   * @param signal - Optional cancellation signal.
   * @returns Raw worker batch execution result record.
   */
  batchAct(
    params: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    return this.call('batch_act', params, signal)
  }

  /**
   * Fetch bounded UIA tree (`maxDepth: 32`, `maxElements: 300`) + RAM PNG screenshot via the persistent worker.
   * @param input - Target window coordinates, optional query, and capture bounds.
   * @param signal - Optional cancellation signal.
   * @returns Serialized window UIA tree and optional RAM screenshot bytes.
   */
  getWindowState(
    input: {
      readonly pid: number
      readonly windowId: string
      readonly query?: string
      readonly includeAccessibilityTree?: boolean
      readonly includeScreenshot?: boolean
      readonly maxElements?: number
      readonly maxDepth?: number
      readonly maxDimension?: number
    },
    signal?: AbortSignal,
  ): Promise<SerializedCuaWindowState> {
    return this.call('get_window_state', input, signal)
  }

  /**
   * Zoom into a rectangular region of a window screenshot at native resolution.
   * @param input - Target window identity and physical/image crop rectangle.
   * @param signal - Optional cancellation signal.
   * @returns Cropped native-resolution zoom result and geometry.
   */
  zoom(
    input: {
      readonly pid: number
      readonly windowId: string
      readonly x1: number
      readonly y1: number
      readonly x2: number
      readonly y2: number
    },
    signal?: AbortSignal,
  ): Promise<CuaWorkerZoomResult> {
    return this.call('zoom', input, signal)
  }

  /**
   * Verify window/element state via `verify_state` without killing the worker on timeout.
   * @param input - Target window identity, predicate expectations, and sampling options.
   * @param signal - Optional cancellation signal.
   * @returns Verification outcome and optional post-action screenshot.
   */
  verifyState(
    input: {
      readonly pid: number
      readonly windowId: string
      readonly expect: readonly Readonly<Record<string, unknown>>[]
      readonly timeoutMs?: number
      readonly stableSamples?: number
      readonly includeScreenshot?: boolean
    },
    signal?: AbortSignal,
  ): Promise<CuaWorkerVerifyStateResult> {
    return this.call('verify_state', input, signal)
  }

  /**
   * Execute a single control action in the worker (defaulting to `deliveryMode: 'background'`).
   * @param params - Single control action parameters.
   * @param signal - Optional cancellation signal.
   * @returns Raw worker action result record.
   */
  act(params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
    return this.call('act', params, signal)
  }

  /**
   * Dispatch a CDP browser tool call in the worker.
   * @param toolName - CDP browser tool name (`page`, `browser_*`, etc.).
   * @param args - Tool-specific arguments object.
   * @param signal - Optional cancellation signal.
   * @returns Tool text, raw JSON, error flag, and optional parsed payload.
   */
  browserTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly rawJson: string; readonly isError: boolean; readonly parsed?: unknown }> {
    return this.call('browser_tool', { toolName, args }, signal)
  }

  /**
   * Immediately cancel active calls and release held modifiers (`< 10 ms` CoDrive interrupt).
   * @param signal - Optional cancellation signal.
   * @returns Modifier release acknowledgement and timestamp.
   */
  releaseModifiers(signal?: AbortSignal): Promise<{ readonly released: boolean; readonly releasedAt: number }> {
    if (this.inProcessDispatcher === undefined && (this.activeWorker === undefined || this.activeWorker.exited)) {
      return Promise.resolve({ released: true, releasedAt: Date.now() })
    }
    return this.call('release_modifiers', {}, signal)
  }

  /**
   * Release any idle worker subprocess to reclaim RAM during hibernation without marking the client permanently disposed.
   */
  hibernate(): void {
    this.clearIdleTimer()
    if (this.inProcessDispatcher !== undefined) {
      void this.inProcessDispatcher.dispose().catch(() => undefined)
      return
    }
    const worker = this.activeWorker
    if (worker === undefined || worker.pending.size > 0) return
    this.activeWorker = undefined
    this.terminateWorkerProcess(worker, new ObservationError('BACKEND_FAILED', 'observation worker hibernated'))
  }

  /** Terminate the persistent worker cleanly and prevent any orphaned child process. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    if (this.inProcessDispatcher !== undefined) {
      void this.inProcessDispatcher.dispose().catch(() => undefined)
      return
    }
    const worker = this.activeWorker
    this.activeWorker = undefined
    if (worker === undefined) return
    this.terminateWorkerProcess(worker, toAbortedObservationError(new Error('observation worker disposed')))
  }

  private ensureSubprocess(): ActiveChildWorker {
    if (this.activeWorker !== undefined && !this.activeWorker.exited) {
      return this.activeWorker
    }
    const spec = resolveCuaWorkerLaunchSpec({
      ...(this.options.execPath === undefined ? {} : { execPath: this.options.execPath }),
      ...(this.options.workerScriptPath === undefined ? {} : { workerScriptPath: this.options.workerScriptPath }),
    })
    const child = this.options.spawnProcess !== undefined
      ? this.options.spawnProcess(spec.command, spec.args, {
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      : spawn(spec.command, spec.args, {
        env: spec.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })

    let resolveReady = (): void => {}
    let rejectReady = (_err: unknown): void => {}
    const readyPromise = new Promise<void>((res, rej) => {
      resolveReady = res
      rejectReady = rej
    })
    readyPromise.catch(() => undefined)

    const syncKillOnParentExit = (): void => {
      this.forceKillIfAlive(child)
    }
    process.once('exit', syncKillOnParentExit)

    const worker: ActiveChildWorker = {
      process: child,
      pending: new Map(),
      stderrTail: [],
      readyPromise,
      resolveReady,
      rejectReady,
      detachParentExit: () => {
        process.off('exit', syncKillOnParentExit)
      },
      ready: this.options.spawnProcess !== undefined,
      exited: false,
    }
    this.activeWorker = worker

    child.stdin?.on('error', (err: Error) => {
      this.teardownBrokenWorker(worker, `CuaDriver worker stdin error: ${err.message}`)
    })

    if (child.stdout !== null) {
      const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
      rl.on('line', (line) => {
        this.handleStdoutLine(worker, line)
      })
    }

    if (child.stderr !== null) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (text.trim().length > 0) {
          worker.stderrTail.push(text.trim().slice(0, 300))
          if (worker.stderrTail.length > 10) worker.stderrTail.shift()
        }
      })
    }

    child.once('error', (err) => {
      this.teardownBrokenWorker(worker, `CuaDriver worker spawn error: ${err.message}`)
    })

    child.once('exit', (code, sig) => {
      worker.exited = true
      worker.detachParentExit()
      const detail = worker.stderrTail.length > 0
        ? ` (${worker.stderrTail.join(' | ')})`
        : ''
      this.teardownBrokenWorker(
        worker,
        `CuaDriver worker exited unexpectedly (code=${String(code)}, signal=${String(sig)})${detail}`,
      )
    })

    return worker
  }

  private handleStdoutLine(worker: ActiveChildWorker, line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!isPlainObject(parsed)) return
    if (parsed.type === 'ready') {
      worker.ready = true
      worker.resolveReady()
      return
    }
    const id = typeof parsed.id === 'string' ? parsed.id : undefined
    if (id === undefined || id.length === 0) return
    const entry = worker.pending.get(id)
    if (entry === undefined) return
    worker.pending.delete(id)
    if (parsed.ok === true) {
      entry.resolve(parsed.result)
      return
    }
    const errorMsg = typeof parsed.error === 'string' && parsed.error.length > 0
      ? parsed.error
      : 'CuaDriver worker operation failed'
    const errorCode = normalizeErrorCode(typeof parsed.errorCode === 'string' ? parsed.errorCode : undefined)
    entry.reject(new ObservationError(errorCode, errorMsg))
  }

  private sendCancelBestEffort(worker: ActiveChildWorker, targetId: string): void {
    if (worker.exited) return
    const stdin = worker.process.stdin
    if (stdin === null || stdin.destroyed || !stdin.writable) return
    const cancelReq: CuaWorkerRequest = {
      id: `cancel-${String(++this.seq)}`,
      op: 'cancel',
      params: { targetId },
    }
    try {
      stdin.write(`${JSON.stringify(cancelReq)}\n`, 'utf8')
    } catch {
      // Best-effort cancellation packet; caller already rejected synchronously.
    }
  }

  private teardownBrokenWorker(worker: ActiveChildWorker, message: string): void {
    worker.exited = true
    worker.detachParentExit()
    if (this.activeWorker === worker) {
      this.activeWorker = undefined
    }
    this.clearIdleTimer()
    const error = new ObservationError('BACKEND_FAILED', `observation: ${message}`)
    if (!worker.ready) {
      worker.rejectReady(error)
    }
    const entries = [...worker.pending.values()]
    worker.pending.clear()
    for (const entry of entries) {
      entry.reject(error)
    }
    this.forceKillIfAlive(worker.process)
  }

  private terminateWorkerProcess(worker: ActiveChildWorker, pendingError: ObservationError): void {
    worker.exited = true
    worker.detachParentExit()
    if (!worker.ready) {
      worker.rejectReady(pendingError)
    }
    const entries = [...worker.pending.values()]
    worker.pending.clear()
    for (const entry of entries) {
      entry.reject(pendingError)
    }
    try {
      const stdin = worker.process.stdin
      if (stdin !== null && !stdin.destroyed && stdin.writable) {
        const endReq: CuaWorkerRequest = {
          id: `end-${String(++this.seq)}`,
          op: 'end_session',
          params: { shutdownDriver: true },
        }
        stdin.write(`${JSON.stringify(endReq)}\n`, 'utf8')
        stdin.end()
      }
    } catch {
      // Ignore write errors during shutdown.
    }
    const killTimer = setTimeout(() => {
      this.forceKillIfAlive(worker.process)
    }, 250)
    killTimer.unref()
  }

  private forceKillIfAlive(child: ChildProcess): void {
    try {
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        child.kill('SIGKILL')
      }
    } catch {
      // Process already terminated.
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleTimer(): void {
    if (this.disposed || this.idleTimeoutMs <= 0 || this.activeWorker === undefined) return
    if (this.activeWorker.pending.size > 0) return
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      const current = this.activeWorker
      if (current === undefined || current.pending.size > 0) return
      this.activeWorker = undefined
      this.terminateWorkerProcess(current, new ObservationError('BACKEND_FAILED', 'observation worker idle recycled'))
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }
}

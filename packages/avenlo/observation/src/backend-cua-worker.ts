/**
 * Host-side persistent `@trycua/cua-driver` worker supervisor (`ELECTRON_RUN_AS_NODE=1` / Node child process).
 * Communicates via framed NDJSON over stdin/stdout (strictly RAM-only), supports per-call
 * `AbortSignal` cancellation without killing the worker, and respawns cleanly on fatal worker crashes.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  type CuaWorkerDispatcher,
  type CuaWorkerOp,
  type CuaWorkerRequest,
  type CuaWorkerRoiCaptureResult,
  type SerializedCuaWindow,
  type SerializedCuaWindowState,
  type SerializedDesktopState,
} from './cua-worker-protocol.ts'
import { createCuaWorkerDispatcher } from './cua-worker-entry.ts'
import { ObservationError, toAbortedObservationError, type ObservationErrorCode } from './types.ts'
import type { CuaDriverModule } from './types.ts'
import type { FastMouseBatchResult, FastMouseStep, MouseSpeedProfile } from './types-fast-control.ts'
import { errorMessage, pickDefined, runWithAbortSignal } from './internal-utils.ts'
import { DEFAULT_PERSISTENT_IDLE_MS, isPlainObject, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export type {
  CuaWorkerOp,
  CuaWorkerRequest,
  CuaWorkerResponse,
  CuaWorkerRoiCaptureResult,
  SerializedCuaElement,
  SerializedCuaWindow,
  SerializedCuaWindowState,
  SerializedDesktopState,
} from './cua-worker-protocol.ts'

/** Distinguish a verified OS release from a missing acknowledgement or a never-started driver. */
export interface ModifierReleaseReceipt {
  readonly released: boolean
  readonly releasedAt: number
  readonly status?: 'not_needed' | 'confirmed' | 'unconfirmed'
}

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
  /** Maximum wait for subprocess `ready` handshake in milliseconds (0 disables timeout, default 15s). */
  readonly readyTimeoutMs?: number
  /** Maximum wait per worker RPC call in milliseconds (0 disables timeout, default 30s). */
  readonly callTimeoutMs?: number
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

function resolveUnpackedWorkerPath(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    const unpacked = candidate.replace(/app\.asar([\\/])/iu, 'app.asar.unpacked$1')
    if (unpacked !== candidate && existsSync(unpacked)) return unpacked
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? ''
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
    const scriptPath = resolveUnpackedWorkerPath([options.workerScriptPath])
    const isTs = scriptPath.endsWith('.ts')
    const args = isTs
      ? ['--import', import.meta.resolve('tsx/esm'), scriptPath, '--cua-worker']
      : [scriptPath, '--cua-worker']
    return { command, args, env, scriptPath }
  }

  const selfUrl = import.meta.url
  const isSourceTs = selfUrl.endsWith('.ts')
  if (!isSourceTs) {
    const primaryJsPath = fileURLToPath(new URL('./cua-worker-entry.js', selfUrl))
    const typesJsPath = fileURLToPath(new URL('./types/cua-worker-entry.js', selfUrl))
    const jsPath = resolveUnpackedWorkerPath([primaryJsPath, typesJsPath])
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
  } catch (error) {
    reportObservationUnexpectedFallback('tsx/esm resolve fallback to built worker', error, 'module')
    const fallbackJsPath = resolveUnpackedWorkerPath([
      fileURLToPath(new URL('../lib/types/cua-worker-entry.js', selfUrl)),
    ])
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
  readyWaiters: number
  exited: boolean
}

const DEFAULT_WORKER_READY_TIMEOUT_MS = 15_000
const DEFAULT_WORKER_CALL_TIMEOUT_MS = 30_000

/**
 * Persistent client managing the isolated `@trycua/cua-driver` worker subprocess (or in-process mock dispatcher).
 */
export class CuaWorkerClient {
  private readonly idleTimeoutMs: number
  private readonly readyTimeoutMs: number
  private readonly callTimeoutMs: number
  private readonly inProcessDispatcher: CuaWorkerDispatcher | undefined
  private activeWorker: ActiveChildWorker | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private seq = 0
  private inputRevision = 0
  private releasedRevision = 0
  private disposed = false

  /**
   * @param options - Subprocess launch and test injection options.
   */
  constructor(private readonly options: CuaWorkerClientOptions = {}) {
    this.idleTimeoutMs = Math.max(0, Math.trunc(options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS))
    this.readyTimeoutMs = Math.max(0, Math.trunc(options.readyTimeoutMs ?? DEFAULT_WORKER_READY_TIMEOUT_MS))
    this.callTimeoutMs = Math.max(0, Math.trunc(options.callTimeoutMs ?? DEFAULT_WORKER_CALL_TIMEOUT_MS))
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

  /** Start the worker subprocess and asynchronously preload the native driver to eliminate Turn-1 cold starts. */
  warm(): void {
    if (this.disposed || this.inProcessDispatcher || this.idleTimeoutMs <= 0) return
    const alreadyRunning = this.activeWorker !== undefined && !this.activeWorker.exited
    this.ensureSubprocess()
    this.scheduleIdleTimer()
    if (!alreadyRunning) {
      void this.health(true).catch((error: unknown) => {
        if (this.disposed) return
        console.warn('[avenlo-observation] cua worker warmup health failed:', error)
      })
    }
  }

  private isWorkerReady(worker: ActiveChildWorker): boolean {
    return worker.ready
  }

  private assertDispatchable(worker: ActiveChildWorker, signal?: AbortSignal): void {
    if (signal?.aborted) {
      this.scheduleIdleTimer()
      throw toAbortedObservationError(signal.reason)
    }
    if (this.disposed || worker.exited || this.activeWorker !== worker) {
      throw new ObservationError('BACKEND_FAILED', 'observation: 执行器已切换，拒绝向旧进程派发操作')
    }
  }

  /**
   * Invoke a worker operation with per-call `AbortSignal` isolation.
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
    const sendsInput = op === 'act' || op === 'batch_act' || op === 'fast_mouse_batch'
    if (this.inProcessDispatcher !== undefined) {
      if (sendsInput) this.inputRevision++
      return (await this.inProcessDispatcher.dispatch({ id: reqId, op, params }, signal)) as T
    }

    const worker = this.ensureSubprocess()
    this.clearIdleTimer()
    if (!worker.ready) {
      worker.readyWaiters += 1
      const readyTimeoutSignal = this.readyTimeoutMs > 0 ? AbortSignal.timeout(this.readyTimeoutMs) : undefined
      const waitSignal = signal && readyTimeoutSignal
        ? AbortSignal.any([signal, readyTimeoutSignal])
        : (signal ?? readyTimeoutSignal)
      try {
        if (waitSignal) await runWithAbortSignal(waitSignal, () => worker.readyPromise)
        else await worker.readyPromise
      } catch (error) {
        worker.readyWaiters = Math.max(0, worker.readyWaiters - 1)
        const readyTimedOut = readyTimeoutSignal?.aborted === true && signal?.aborted !== true
        if (worker === this.activeWorker) {
          if (readyTimedOut) {
            this.teardownBrokenWorker(worker, `ready timed out after ${String(this.readyTimeoutMs)}ms`)
          } else if (!this.isWorkerReady(worker) && signal?.aborted && worker.readyWaiters === 0 && worker.pending.size === 0) {
            this.activeWorker = undefined
            this.clearIdleTimer()
            this.failWorkerPending(worker, toAbortedObservationError(signal.reason))
            this.forceKillIfAlive(worker.process)
          } else {
            this.scheduleIdleTimer()
          }
        }
        if (readyTimedOut) {
          throw new ObservationError(
            'BACKEND_FAILED',
            `observation: CuaDriver 子进程启动超时（${String(this.readyTimeoutMs)}ms），已自动重置`,
          )
        }
        throw error
      }
      worker.readyWaiters = Math.max(0, worker.readyWaiters - 1)
    }

    // The worker may have been replaced, or consent revoked, while waiting for ready.
    const requestLine = `${JSON.stringify({ id: reqId, op, params } satisfies CuaWorkerRequest)}\n`
    this.assertDispatchable(worker, signal)
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let callTimer: ReturnType<typeof setTimeout> | undefined

      const onAbort = (): void => {
        if (settled) return
        settled = true
        worker.pending.delete(reqId)
        cleanup()
        this.sendCancelBestEffort(worker, reqId)
        this.scheduleIdleTimer()
        reject(toAbortedObservationError(signal?.reason))
      }

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort)
        if (callTimer !== undefined) {
          clearTimeout(callTimer)
          callTimer = undefined
        }
      }

      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const effectiveTimeoutMs = this.callTimeoutMs <= 0
        ? 0
        : (op === 'release_modifiers' || op === 'end_session' ? Math.min(this.callTimeoutMs, 5_000) : this.callTimeoutMs)
      if (effectiveTimeoutMs > 0) {
        callTimer = setTimeout(() => {
          if (settled) return
          settled = true
          worker.pending.delete(reqId)
          cleanup()
          this.teardownBrokenWorker(worker, `rpc ${op} timed out after ${String(effectiveTimeoutMs)}ms`)
          reject(new ObservationError(
            'BACKEND_FAILED',
            `observation: 桌面操作（${op}）响应超时（${String(effectiveTimeoutMs)}ms），已自动中止`,
          ))
        }, effectiveTimeoutMs)
        if (typeof callTimer.unref === 'function') callTimer.unref()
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
        if (sendsInput) this.inputRevision++
        stdin.write(requestLine, 'utf8')
      } catch (err: unknown) {
        worker.pending.delete(reqId)
        cleanup()
        settled = true
        const msg = errorMessage(err)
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
   * Execute a contiguous foreground pointer macro via Win32 `SendInput` inside the worker.
   * @param input - Fast mouse steps, speed profile, corner fail-safe, dry-run flag, and optional PID.
   * @param signal - Optional cancellation signal.
   * @returns Detailed {@link FastMouseBatchResult}.
   */
  fastMouseBatch(
    input: {
      readonly steps: readonly FastMouseStep[]
      readonly speedProfile?: MouseSpeedProfile
      readonly cornerFailSafe?: boolean
      readonly dryRun?: boolean
      readonly pid?: number
    },
    signal?: AbortSignal,
  ): Promise<FastMouseBatchResult> {
    return this.call('fast_mouse_batch', input, signal)
  }

  /**
   * Capture a local `128x128` grayscale ROI around `(x, y)` inside the worker without full-screen scaling.
   * @param input - Center coordinates and optional ROI half-extent (`radius`, default `64`).
   * @param signal - Optional cancellation signal.
   * @returns Base64-encoded grayscale ROI capture result or `{ available: false, fallbackUsed: true }`.
   */
  sampleRoiGrayscale(
    input: { readonly x: number; readonly y: number; readonly radius?: number },
    signal?: AbortSignal,
  ): Promise<CuaWorkerRoiCaptureResult> {
    return this.call('roi_diff_capture', input, signal)
  }

  /**
   * Capture full-desktop screenshot state (`'primary'` or `'all'` multi-monitor virtual desktop) via the worker.
   * @param input - Desktop scope and maximum output dimension.
   * @param signal - Optional cancellation signal.
   * @returns Serialized full-desktop PNG and physical desktop coordinate bounds.
   */
  getDesktopState(
    input: {
      readonly scope?: 'primary' | 'all'
      readonly monitorIndex?: number
      readonly maxDimension?: number
      readonly focusWindowId?: string
      readonly fitBudget?: boolean
    } = {},
    signal?: AbortSignal,
  ): Promise<SerializedDesktopState> {
    return this.call('get_desktop_state', input, signal)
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
   * Cancel active calls and report whether the OS confirmed modifier release.
   * @param signal - Optional cancellation signal.
   * @returns Modifier release acknowledgement and timestamp.
   */
  async releaseModifiers(signal?: AbortSignal): Promise<ModifierReleaseReceipt> {
    if (this.inProcessDispatcher === undefined && (this.activeWorker === undefined || this.activeWorker.exited)) {
      return { released: false, status: this.inputRevision === this.releasedRevision ? 'not_needed' : 'unconfirmed', releasedAt: Date.now() }
    }
    const input = this.inputRevision
    const result = await this.call<ModifierReleaseReceipt & { osReleased?: boolean }>('release_modifiers', {}, signal)
    const released = result.osReleased === true && result.released && input === this.inputRevision
    if (released) this.releasedRevision = input
    return { released, status: released ? 'confirmed' : 'unconfirmed', releasedAt: result.releasedAt }
  }

  private releaseWorker(error: ObservationError, onlyIfIdle: boolean, label: string): void {
    this.clearIdleTimer()
    if (this.inProcessDispatcher !== undefined) {
      void this.inProcessDispatcher.dispose().catch((err: unknown) => {
        reportObservationUnexpectedFallback(`inProcessDispatcher dispose on ${label}`, err, 'policy')
      })
      return
    }
    const worker = this.activeWorker
    if (worker === undefined || (onlyIfIdle && (worker.pending.size > 0 || worker.readyWaiters > 0))) return
    this.activeWorker = undefined
    this.terminateWorkerProcess(worker, error)
  }

  /**
   * Release any idle worker subprocess to reclaim RAM during hibernation without marking the client permanently disposed.
   */
  hibernate(): void {
    this.releaseWorker(new ObservationError('BACKEND_FAILED', 'observation worker hibernated'), true, 'hibernate')
  }

  /** Terminate the persistent worker cleanly and prevent any orphaned child process. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.releaseWorker(toAbortedObservationError(new Error('observation worker disposed')), false, 'teardown')
  }

  private ensureSubprocess(): ActiveChildWorker {
    if (this.activeWorker !== undefined && !this.activeWorker.exited) {
      return this.activeWorker
    }
    const spec = resolveCuaWorkerLaunchSpec(pickDefined({
      execPath: this.options.execPath,
      workerScriptPath: this.options.workerScriptPath,
    }))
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
    readyPromise.catch((error: unknown) => {
      reportObservationUnexpectedFallback('cua worker readyPromise rejected early', error, 'policy')
    })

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
      readyWaiters: 0,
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
    } catch (error) {
      // Best-effort cancellation packet; caller already rejected synchronously.
      reportObservationUnexpectedFallback('cua worker cancel stdin write', error, 'child-stream')
    }
  }

  private failWorkerPending(worker: ActiveChildWorker, error: ObservationError): void {
    worker.exited = true
    worker.detachParentExit()
    if (!worker.ready) {
      worker.rejectReady(error)
    }
    const entries = [...worker.pending.values()]
    worker.pending.clear()
    for (const entry of entries) {
      entry.reject(error)
    }
  }

  private teardownBrokenWorker(worker: ActiveChildWorker, message: string): void {
    if (this.activeWorker === worker) {
      this.activeWorker = undefined
    }
    this.clearIdleTimer()
    this.failWorkerPending(worker, new ObservationError('BACKEND_FAILED', `observation: ${message}`))
    this.forceKillIfAlive(worker.process)
  }

  private terminateWorkerProcess(worker: ActiveChildWorker, pendingError: ObservationError): void {
    this.failWorkerPending(worker, pendingError)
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
    } catch (error) {
      // Ignore write errors during shutdown.
      reportObservationUnexpectedFallback('cua worker shutdown stdin write', error, 'child-stream')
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
    } catch (error) {
      // Process already terminated.
      reportObservationUnexpectedFallback('cua worker SIGKILL cleanup', error, 'process')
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
    if (this.activeWorker.pending.size > 0 || this.activeWorker.readyWaiters > 0) return
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      const current = this.activeWorker
      if (current === undefined || current.pending.size > 0 || current.readyWaiters > 0) return
      this.activeWorker = undefined
      this.terminateWorkerProcess(current, new ObservationError('BACKEND_FAILED', 'observation worker idle recycled'))
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }
}

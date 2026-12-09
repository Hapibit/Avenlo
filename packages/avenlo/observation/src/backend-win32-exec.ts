/** Persistent and one-shot Win32 PowerShell child-process execution, bounds checks, and timeout isolation. */
import { execFile, spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import {
  assertWindowScopedHotkeyAllowed,
  buildPersistentPowerShellBootstrapScript,
  isPlainObject,
  MAX_SCREENSHOT_DIMENSION,
  normalizeHotkeyVirtualKeys,
  normalizeSinglePressKey,
  parsePowerShellUiTreeJson,
} from './backend-win32-scripts.ts'
import { parseScreenScope } from './screen-target.ts'
import type { ScreenScope } from './screen-target.ts'
import { ObservationError, toAbortedObservationError } from './types.ts'
import type {
  ObservationAction,
  ObservationActionScalar,
  ObservedWindow,
} from './types.ts'

/** Default idle recycle timeout in milliseconds for the persistent PowerShell host. */
export const DEFAULT_PERSISTENT_IDLE_MS = 60_000

const MAX_STDOUT_BYTES = 16 * 1024 * 1024

/**
 * Throw a classified `ABORTED` {@link ObservationError} if `signal` has been aborted.
 * @param signal - Per-request cancellation signal.
 */
export function assertSignalNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw toAbortedObservationError(signal.reason)
  }
}

/** Child process handle consumed by {@link PersistentPowerShellHost}. */
export interface PersistentPowerShellChild extends EventEmitter {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr?: Readable | null
  readonly killed?: boolean
  kill(signal?: NodeJS.Signals | number): boolean
  ref?(): void
  unref?(): void
}

/** Newline-delimited JSON commands accepted by {@link PersistentPowerShellHost}. */
export type PersistentPowerShellCommand =
  | {
    readonly op: 'windows'
    readonly limit: number
    readonly scope?: ScreenScope
  }
  | {
    readonly op: 'screen'
    readonly targetPid?: number
    readonly maxDimension: number
    readonly scope: ScreenScope
    readonly window?: Pick<ObservedWindow, 'title' | 'processName'>
  }
  | {
    readonly op: 'uia'
    readonly targetPid?: number
    readonly scope: ScreenScope
    readonly window?: Pick<ObservedWindow, 'title' | 'processName'>
  }
  | {
    readonly op: 'act'
    readonly action: ObservationAction
    readonly targetPid?: number
    readonly window?: ObservedWindow
  }
  | {
    readonly op: 'sense'
  }
  | {
    readonly op: 'watch_thumb'
    readonly target?: string
    readonly includeFrame?: boolean
    readonly scopeKind?: ScreenScope['kind']
    readonly monitorNumber?: number
    readonly targetPid?: number
    readonly window?: ObservedWindow
  }
  | {
    readonly op: 'focus_probe'
    readonly target?: string
  }

/** Validated response envelope returned by {@link PersistentPowerShellHost.execute}. */
export interface PersistentPowerShellResponse {
  readonly stdout?: string
  readonly receipt?: Readonly<Record<string, ObservationActionScalar>>
}

/** Options configuring {@link PersistentPowerShellHost}. */
export interface PersistentPowerShellHostOptions {
  /** Idle recycle timeout in milliseconds before terminating the resident PowerShell process (default 60000). */
  readonly idleTimeoutMs?: number
  /** Maximum buffered stdout bytes per JSON line (default 16 MiB). */
  readonly maxLineBytes?: number
  /** Optional custom child-process spawner used for deterministic unit testing. */
  readonly spawnProcess?: (script: string) => PersistentPowerShellChild
}

interface PendingHostRequest {
  readonly id: string
  readonly op: PersistentPowerShellCommand['op']
  readonly wireLine: string
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly resolve: (value: PersistentPowerShellResponse) => void
  readonly reject: (reason: Error) => void
  abortListener?: (() => void) | undefined
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined
}

function serializeCommandPayload(id: string, command: PersistentPowerShellCommand): string {
  switch (command.op) {
    case 'windows':
      return JSON.stringify({
        id,
        op: 'windows',
        limit: Math.min(100, Math.max(1, Math.trunc(command.limit))),
        scopeKind: command.scope?.kind ?? '',
        ...(command.scope?.kind === 'monitor' ? { monitorNumber: command.scope.number } : {}),
      })
    case 'screen':
      if (
        command.targetPid !== undefined
        && (!Number.isSafeInteger(command.targetPid) || command.targetPid < 1 || command.targetPid > 0xffffffff)
      ) {
        throw new ObservationError('INVALID_TARGET', 'observation: 窗口进程 ID 无效')
      }
      return JSON.stringify({
        id,
        op: 'screen',
        ...(command.targetPid === undefined ? {} : { targetPid: command.targetPid }),
        maxDimension: Math.min(MAX_SCREENSHOT_DIMENSION, Math.max(64, Math.trunc(command.maxDimension))),
        scopeKind: command.scope.kind,
        ...(command.scope.kind === 'monitor' ? { monitorNumber: command.scope.number } : {}),
        ...(command.window === undefined ? {} : {
          window: {
            title: command.window.title,
            processName: command.window.processName,
          },
        }),
      })
    case 'uia':
      if (
        command.targetPid !== undefined
        && (!Number.isSafeInteger(command.targetPid) || command.targetPid < 1 || command.targetPid > 0xffffffff)
      ) {
        throw new ObservationError('INVALID_TARGET', 'observation: 窗口进程 ID 无效')
      }
      return JSON.stringify({
        id,
        op: 'uia',
        ...(command.targetPid === undefined ? {} : { targetPid: command.targetPid }),
        scopeKind: command.scope.kind,
        ...(command.scope.kind === 'monitor' ? { monitorNumber: command.scope.number } : {}),
        ...(command.window === undefined ? {} : {
          window: {
            title: command.window.title,
            processName: command.window.processName,
          },
        }),
      })
    case 'act': {
      let serializedAction: unknown = command.action
      if (command.action.kind === 'press_key') {
        serializedAction = {
          ...command.action,
          sendKey: normalizeSinglePressKey(command.action.key),
        }
      } else if (command.action.kind === 'hotkey') {
        const hotkeyVks = normalizeHotkeyVirtualKeys(command.action.keys)
        if (command.targetPid !== undefined || parseScreenScope(command.action.target) === undefined) {
          assertWindowScopedHotkeyAllowed(hotkeyVks)
        }
        serializedAction = {
          ...command.action,
          hotkeyVks,
        }
      }
      return JSON.stringify({
        id,
        op: 'act',
        ...(command.targetPid === undefined ? {} : { targetPid: command.targetPid }),
        ...(command.window === undefined ? {} : {
          window: { title: command.window.title, processName: command.window.processName },
        }),
        action: serializedAction,
      })
    }
    case 'sense':
      return JSON.stringify({ id, op: 'sense' })
    case 'watch_thumb':
      return JSON.stringify({
        id,
        op: 'watch_thumb',
        ...(command.target === undefined ? {} : { target: command.target }),
        includeFrame: command.includeFrame === true,
        ...(command.scopeKind === undefined ? {} : { scopeKind: command.scopeKind }),
        ...(command.monitorNumber === undefined ? {} : { monitorNumber: command.monitorNumber }),
        ...(command.targetPid === undefined ? {} : { targetPid: command.targetPid }),
        ...(command.window === undefined ? {} : { window: command.window }),
      })
    case 'focus_probe':
      return JSON.stringify({
        id,
        op: 'focus_probe',
        ...(command.target === undefined ? {} : { target: command.target }),
      })
  }
}

function parseReceiptRecord(raw: unknown): Readonly<Record<string, ObservationActionScalar>> {
  if (!isPlainObject(raw)) return { performed: true }
  const out: Record<string, ObservationActionScalar> = {}
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val
    }
  }
  return out
}

function defaultSpawnPowerShell(script: string): PersistentPowerShellChild {
  return spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
}

/**
 * Lazily spawned resident `powershell.exe` host that compiles Win32 P/Invoke helpers once,
 * processes serialized JSON-line requests with per-request `AbortSignal` and timeout isolation,
 * auto-recovers from crashes, and recycles after `idleTimeoutMs` (default 60s).
 */
export class PersistentPowerShellHost {
  private readonly idleTimeoutMs: number
  private readonly maxLineBytes: number
  private readonly spawnProcess: (script: string) => PersistentPowerShellChild
  private child: PersistentPowerShellChild | undefined
  private stdoutRemainder = ''
  private active: PendingHostRequest | undefined
  private readonly queue: PendingHostRequest[] = []
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private nextSeq = 0
  private disposed = false

  /**
   * Create a lazy persistent PowerShell host.
   * @param options - Optional idle timeout, line limit, and test spawner seam.
   */
  constructor(options: PersistentPowerShellHostOptions = {}) {
    this.idleTimeoutMs = Math.max(10, Math.trunc(options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS))
    this.maxLineBytes = Math.max(4096, Math.trunc(options.maxLineBytes ?? MAX_STDOUT_BYTES))
    this.spawnProcess = options.spawnProcess ?? defaultSpawnPowerShell
  }

  /**
   * Return whether a live child process is currently attached.
   * @returns `true` while a resident PowerShell process is running.
   */
  isRunning(): boolean {
    return this.child !== undefined
  }

  /**
   * Enqueue and execute one JSON-line request on the resident PowerShell host.
   * @param command - Structured `windows`, `screen`, or `act` command.
   * @param timeoutMs - Per-request timeout in milliseconds.
   * @param signal - Per-request cancellation signal.
   * @returns Validated response from the resident PowerShell process.
   */
  execute(
    command: PersistentPowerShellCommand,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<PersistentPowerShellResponse> {
    if (this.disposed) {
      return Promise.reject(toAbortedObservationError(new Error('PersistentPowerShellHost disposed')))
    }
    if (signal.aborted) {
      return Promise.reject(toAbortedObservationError(signal.reason))
    }
    this.nextSeq += 1
    const id = `ps-${String(this.nextSeq)}`
    let wireLine: string
    try {
      wireLine = `${serializeCommandPayload(id, command)}\n`
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)))
    }

    return new Promise<PersistentPowerShellResponse>((resolve, reject) => {
      const entry: PendingHostRequest = {
        id,
        op: command.op,
        wireLine,
        timeoutMs: Math.max(1, Math.trunc(timeoutMs)),
        signal,
        resolve,
        reject,
      }
      const onQueuedAbort = (): void => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) {
          this.queue.splice(idx, 1)
          this.detachRequestGuards(entry)
          entry.reject(toAbortedObservationError(signal.reason))
          this.scheduleIdleIfEmpty()
          return
        }
        if (this.active === entry) {
          this.failActiveAndKillProcess(toAbortedObservationError(signal.reason))
        }
      }
      entry.abortListener = onQueuedAbort
      signal.addEventListener('abort', onQueuedAbort, { once: true })
      this.queue.push(entry)
      this.pumpQueue()
    })
  }

  /**
   * Terminate an idle resident PowerShell process so future requests start in a clean host without
   * leaked COM STA threads. No-op while a request is active so in-flight calls are not interrupted.
   */
  recycle(): void {
    if (this.disposed || this.active !== undefined) return
    this.clearIdleTimer()
    this.terminateChild()
  }

  /**
   * Terminate any running PowerShell child process, clear idle/request timers, and reject pending requests.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    const abortErr = toAbortedObservationError(new Error('PersistentPowerShellHost disposed'))
    const active = this.active
    this.active = undefined
    if (active !== undefined) {
      this.detachRequestGuards(active)
      active.reject(abortErr)
    }
    for (const queued of this.queue.splice(0)) {
      this.detachRequestGuards(queued)
      queued.reject(abortErr)
    }
    this.terminateChild()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleIfEmpty(): void {
    this.clearIdleTimer()
    if (this.disposed || this.child === undefined || this.active !== undefined || this.queue.length > 0) {
      return
    }
    this.child.unref?.()
    const timer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.active === undefined && this.queue.length === 0) {
        this.terminateChild()
      }
    }, this.idleTimeoutMs)
    timer.unref()
    this.idleTimer = timer
  }

  private detachRequestGuards(entry: PendingHostRequest): void {
    if (entry.timeoutTimer !== undefined) {
      clearTimeout(entry.timeoutTimer)
      entry.timeoutTimer = undefined
    }
    if (entry.abortListener !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener)
      entry.abortListener = undefined
    }
  }

  private ensureChild(): PersistentPowerShellChild {
    if (this.child !== undefined) return this.child
    this.stdoutRemainder = ''
    const spawned = this.spawnProcess(buildPersistentPowerShellBootstrapScript())
    this.child = spawned
    spawned.stdout.setEncoding('utf8')
    spawned.stdout.on('data', (chunk: Buffer | string) => {
      if (this.child !== spawned) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      this.handleStdoutChunk(text)
    })
    spawned.stderr?.on('data', () => {
      // Drain stderr so pipe backpressure never stalls PowerShell error handling.
    })
    const onDisconnect = (cause?: unknown): void => {
      if (this.child !== spawned) return
      this.child = undefined
      this.stdoutRemainder = ''
      this.clearIdleTimer()
      const current = this.active
      this.active = undefined
      if (current !== undefined) {
        this.detachRequestGuards(current)
        if (current.signal.aborted) {
          current.reject(toAbortedObservationError(current.signal.reason))
        } else {
          const detail = cause instanceof Error ? cause.message : '常驻 PowerShell 子进程异常退出'
          current.reject(
            new ObservationError(
              'BACKEND_FAILED',
              `observation: 本地常驻宿主中断：${detail}`,
              cause instanceof Error ? { cause } : undefined,
            ),
          )
        }
      }
      if (!this.disposed && this.queue.length > 0) {
        this.pumpQueue()
      }
    }
    spawned.once('error', (err: unknown) => { onDisconnect(err) })
    spawned.once('close', (code: number | null, sig: string | null) => {
      onDisconnect(new Error(`exit code=${String(code)} signal=${String(sig)}`))
    })
    spawned.once('exit', (code: number | null, sig: string | null) => {
      onDisconnect(new Error(`exit code=${String(code)} signal=${String(sig)}`))
    })
    spawned.stdin.on('error', () => {
      // Broken pipe errors are surfaced through child close/exit handlers.
    })
    return spawned
  }

  private terminateChild(): void {
    const proc = this.child
    this.child = undefined
    this.stdoutRemainder = ''
    if (proc === undefined) return
    try { proc.stdin.end() } catch (_error) { /* Ignore broken pipe when closing stdin during teardown. */ }
    try { proc.kill() } catch (_error) { /* Ignore kill failure if child already exited. */ }
  }

  private failActiveAndKillProcess(error: Error): void {
    const current = this.active
    this.active = undefined
    this.clearIdleTimer()
    this.terminateChild()
    if (current !== undefined) {
      this.detachRequestGuards(current)
      current.reject(error)
    }
    if (!this.disposed && this.queue.length > 0) {
      this.pumpQueue()
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutRemainder += chunk
    if (Buffer.byteLength(this.stdoutRemainder, 'utf8') > this.maxLineBytes) {
      this.failActiveAndKillProcess(
        new ObservationError('BACKEND_FAILED', 'observation: 常驻 PowerShell 单行响应超过上限'),
      )
      return
    }
    let newlineIdx = this.stdoutRemainder.indexOf('\n')
    while (newlineIdx >= 0) {
      const rawLine = this.stdoutRemainder.slice(0, newlineIdx).trim()
      this.stdoutRemainder = this.stdoutRemainder.slice(newlineIdx + 1)
      if (rawLine.length > 0) {
        this.handleResponseLine(rawLine)
      }
      newlineIdx = this.stdoutRemainder.indexOf('\n')
    }
  }

  private handleResponseLine(line: string): void {
    const current = this.active
    if (current === undefined) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error: unknown) {
      this.failActiveAndKillProcess(
        new ObservationError('BACKEND_FAILED', 'observation: 常驻 PowerShell 输出不是合法 JSON', { cause: error }),
      )
      return
    }
    if (!isPlainObject(parsed) || parsed.id !== current.id) {
      return
    }
    this.active = undefined
    this.detachRequestGuards(current)
    if (current.signal.aborted) {
      current.reject(toAbortedObservationError(current.signal.reason))
    } else if (parsed.ok === true) {
      const response: PersistentPowerShellResponse = {
        ...(typeof parsed.stdout === 'string' ? { stdout: parsed.stdout } : {}),
        ...(parsed.receipt === undefined ? {} : { receipt: parseReceiptRecord(parsed.receipt) }),
      }
      if (
        current.op === 'uia'
        && typeof response.stdout === 'string'
        && parsePowerShellUiTreeJson(response.stdout).omittedReason === 'uia_timeout'
      ) {
        this.clearIdleTimer()
        this.terminateChild()
      }
      current.resolve(response)
    } else {
      const message = typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error.trim()
        : '本地常驻查询失败'
      current.reject(new ObservationError('BACKEND_FAILED', `observation: 本地窗口只读查询失败：${message}`))
    }
    if (!this.disposed) {
      if (this.queue.length > 0) this.pumpQueue()
      else this.scheduleIdleIfEmpty()
    }
  }

  private pumpQueue(): void {
    if (this.disposed || this.active !== undefined) return
    while (this.queue.length > 0) {
      const next = this.queue.shift()
      if (next === undefined) break
      if (next.signal.aborted) {
        this.detachRequestGuards(next)
        next.reject(toAbortedObservationError(next.signal.reason))
        continue
      }
      this.clearIdleTimer()
      let proc: PersistentPowerShellChild
      try {
        proc = this.ensureChild()
      } catch (error: unknown) {
        this.detachRequestGuards(next)
        next.reject(
          new ObservationError(
            'BACKEND_FAILED',
            `observation: 无法启动常驻 PowerShell 宿主：${error instanceof Error ? error.message : String(error)}`,
            error instanceof Error ? { cause: error } : undefined,
          ),
        )
        continue
      }
      proc.ref?.()
      this.active = next
      const timer = setTimeout(() => {
        if (this.active !== next) return
        this.failActiveAndKillProcess(
          new ObservationError('BACKEND_FAILED', `observation: 常驻 PowerShell 请求超时 (${String(next.timeoutMs)}ms)`),
        )
      }, next.timeoutMs)
      timer.unref()
      next.timeoutTimer = timer
      try {
        proc.stdin.write(next.wireLine, 'utf8')
      } catch (error: unknown) {
        this.failActiveAndKillProcess(
          new ObservationError(
            'BACKEND_FAILED',
            `observation: 写入常驻 PowerShell 管道失败：${error instanceof Error ? error.message : String(error)}`,
            error instanceof Error ? { cause: error } : undefined,
          ),
        )
      }
      return
    }
    this.scheduleIdleIfEmpty()
  }
}

/**
 * Execute one stateless read-only PowerShell command with timeout, buffer ceiling, and `AbortSignal` enforcement.
 * @param command - PowerShell script text passed to `-Command`.
 * @param timeoutMs - Maximum execution time in milliseconds.
 * @param signal - Per-request cancellation signal.
 * @returns UTF-8 stdout emitted by `powershell.exe`.
 */
export function runPowerShellQuery(command: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(toAbortedObservationError(signal.reason))
  }
  return new Promise<string>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toAbortedObservationError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        timeout: timeoutMs,
        signal,
        windowsHide: true,
        maxBuffer: MAX_STDOUT_BYTES,
        encoding: 'utf8',
      },
      (error, stdout) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        if (error !== null) {
          if (signal.aborted) {
            reject(toAbortedObservationError(signal.reason ?? error))
            return
          }
          reject(new ObservationError('BACKEND_FAILED', `observation: 本地窗口只读查询失败：${error.message}`, { cause: error }))
          return
        }
        resolve(stdout)
      },
    )
  })
}

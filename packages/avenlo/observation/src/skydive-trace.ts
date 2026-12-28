/**
 * Structured JSONL trace writer and shared trace types for Skydive end-to-end latency
 * and focus/verification diagnostics. Owned solely by `avenlo-observation`.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Ordered lifecycle stages recorded for every Skydive utterance and action. */
export type SkydiveTraceStage =
  | 'speech_stopped'
  | 'asr_final'
  | 'route'
  | 'model_request'
  | 'model_first_token'
  | 'tool_call'
  | 'input_dispatch'
  | 'input_ack'
  | 'fg_before'
  | 'fg_after'
  | 'verify_result'
  | 'turn_end'

/** Single structured JSONL record persisted to `$DSH_HOME/logs/skydive-trace/`. */
export interface SkydiveTraceEvent {
  readonly traceId: string
  readonly sessionId?: string
  readonly callId?: string
  readonly turn?: number
  readonly stage: SkydiveTraceStage
  readonly ts: number
  readonly route?: 'local_reflex' | 'agent'
  readonly reason?: string
  readonly action?: string
  readonly durationMs?: number
  readonly captureMs?: number
  readonly pid?: number
  readonly hwnd?: string
  readonly exe?: string
  readonly fgChanged?: boolean
  readonly outcome?: 'succeeded' | 'interrupted' | 'failed' | 'focus_lost' | 'paused'
  readonly verifyStatus?: 'changed' | 'unchanged' | 'unknown'
  readonly detail?: string
}

/**
 * Resolve the daily Skydive JSONL trace log path under `$DSH_HOME/logs/skydive-trace/`.
 * @param now - Timestamp whose UTC date (`YYYY-MM-DD`) selects the daily log file.
 * @returns Absolute path to the daily JSONL trace file.
 */
export function resolveSkydiveTraceLogPath(now: Date = new Date()): string {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const day = now.toISOString().slice(0, 10)
  return join(home, 'logs', 'skydive-trace', `skydive-trace-${day}.jsonl`)
}

/** Optional sink configuration for {@link SkydiveTraceWriter}. */
export interface SkydiveTraceWriterOptions {
  /** Override JSONL file path (primarily for deterministic unit tests). */
  readonly filePath?: (now: Date) => string
  /** Optional Cordis logger for structured debug mirroring (never stdout `console.log`). */
  readonly onDebug?: (event: SkydiveTraceEvent) => void
  /** Optional stderr warning hook invoked once per failure message. */
  readonly onError?: (message: string) => void
}

/**
 * Serialized best-effort JSONL writer tracking active `traceId` per session.
 * Never throws into hot audio or desktop control paths.
 */
export class SkydiveTraceWriter {
  private readonly activeTraceBySession = new Map<string, string>()
  private readonly modelAttemptStarts = new Map<string, { readonly startTs: number; readonly turn: number; readonly traceId: string }>()
  private readonly ensuredDirs = new Set<string>()
  private writeChain: Promise<void> = Promise.resolve()
  private lastWarnMessage: string | undefined
  private readonly resolvePath: (now: Date) => string

  constructor(private readonly options: SkydiveTraceWriterOptions = {}) {
    this.resolvePath = options.filePath ?? resolveSkydiveTraceLogPath
  }

  /**
   * Bind the latest full `traceId` claimed by a root session.
   * @param sessionId - Root session identifier.
   * @param traceId - Full trace identifier to associate with the session.
   */
  setActiveTraceId(sessionId: string, traceId: string): void {
    const trimmed = traceId.trim()
    if (!trimmed) return
    this.activeTraceBySession.set(sessionId, trimmed)
  }

  /**
   * Read the active full `traceId` bound to a session, if any.
   * @param sessionId - Root session identifier.
   * @returns Bound trace identifier or `undefined`.
   */
  getActiveTraceId(sessionId: string): string | undefined {
    return this.activeTraceBySession.get(sessionId)
  }

  /**
   * Clear the active `traceId` binding for a session.
   * @param sessionId - Root session identifier.
   */
  clearActiveTraceId(sessionId: string): void {
    this.activeTraceBySession.delete(sessionId)
  }

  /**
   * Queue one desensitized trace event for async JSONL persistence.
   * @param event - Structured trace record to append.
   */
  write(event: SkydiveTraceEvent): void {
    this.options.onDebug?.(event)
    const line = `${JSON.stringify(event)}\n`
    const target = this.resolvePath(new Date(event.ts))
    this.writeChain = this.writeChain
      .then(async () => {
        const dir = dirname(target)
        if (!this.ensuredDirs.has(dir)) {
          await mkdir(dir, { recursive: true })
          this.ensuredDirs.add(dir)
        }
        await appendFile(target, line, 'utf8')
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        if (this.lastWarnMessage !== message) {
          this.lastWarnMessage = message
          if (this.options.onError) {
            this.options.onError(message)
          } else {
            console.warn('[avenlo-observation] skydive trace write failed:', message)
          }
        }
      })
  }

  /**
   * Record per-step `model_request` and first non-empty `model_first_token` from `agent/assistant-stream`.
   * @param sessionId - Root session identifier.
   * @param frame - Assistant stream lifecycle or delta frame emitted by the agent loop.
   */
  recordAssistantStream(sessionId: string, frame: {
    readonly type: string
    readonly attemptId: string
    readonly turn?: number
    readonly time?: number
    readonly chunk?: { readonly type: string; readonly text?: string; readonly name?: string; readonly argumentsDelta?: string }
  }): void {
    const traceId = this.activeTraceBySession.get(sessionId)
    if (!traceId) return
    const ts = typeof frame.time === 'number' ? frame.time : Date.now()
    if (frame.type === 'start') {
      const turn = frame.turn ?? 0
      this.modelAttemptStarts.set(frame.attemptId, { startTs: ts, turn, traceId })
      this.write({ traceId, sessionId, turn, stage: 'model_request', ts })
      return
    }
    if (frame.type === 'end') {
      this.modelAttemptStarts.delete(frame.attemptId)
      return
    }
    if (frame.type !== 'chunk' || !frame.chunk) return
    const pending = this.modelAttemptStarts.get(frame.attemptId)
    if (!pending) return
    const { chunk } = frame
    const nonEmpty = chunk.type === 'tool-call-delta'
      ? Boolean(chunk.name || chunk.argumentsDelta)
      : (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && Boolean(chunk.text)
    if (!nonEmpty) return
    this.modelAttemptStarts.delete(frame.attemptId)
    this.write({ traceId: pending.traceId, sessionId, turn: pending.turn, stage: 'model_first_token', ts, durationMs: Math.max(0, ts - pending.startTs) })
  }

  /** Wait for all queued JSONL writes to finish (for tests and graceful shutdown). */
  async flush(): Promise<void> {
    await this.writeChain
  }
}

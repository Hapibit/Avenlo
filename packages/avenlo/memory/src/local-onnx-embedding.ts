/**
 * Single shared local ONNX embedding service (`ctx.avenloLocalEmbedding`) reused by both
 * `dsh-avenlo-memory` and `dsh-avenlo-knowledge`.
 * Spawns a dedicated lightweight `ELECTRON_RUN_AS_NODE=1` worker process loading only
 * `onnxruntime-node` from `AVENLO_BUNDLED_OCR_DIR/runtime/node_modules`, avoiding Win32
 * DLL basename collisions with `sherpa-onnx-win-x64/onnxruntime.dll`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { hasBlockedWindowsDevicePrefix } from '@deepseek-ai/dsh-avenlo-contracts'
import { errorMessage, isPlainRecord } from './internal-helpers.ts'
import { DEFAULT_WORDPIECE_MAX_LENGTH, WordPieceTokenizer } from './wordpiece-tokenizer.ts'

/** Pinned filename for the quantized `BAAI/bge-small-zh-v1.5` INT8 ONNX model. */
export const LOCAL_ONNX_MODEL_FILENAME = 'bge-small-zh-v1.5-int8.onnx'
/** Pinned filename for the BERT/BGE WordPiece vocabulary file. */
export const LOCAL_ONNX_VOCAB_FILENAME = 'bge-small-zh-v1.5-vocab.txt'
/** Stable identifier for the built-in offline embedding model. */
export const LOCAL_ONNX_MODEL_ID = 'bge-small-zh-v1.5-int8'
/** Stable vector cache fingerprint shared by Memory and Knowledge indexes. */
export const LOCAL_ONNX_FINGERPRINT = `builtin-local|${LOCAL_ONNX_MODEL_ID}`
/** Maximum texts sent per JSONL IPC inference batch. */
export const LOCAL_ONNX_BATCH_LIMIT = 16
/** Default idle worker lifetime in milliseconds before automatic memory reclamation. */
export const LOCAL_ONNX_DEFAULT_IDLE_MS = 60_000
/** Default per-batch inference timeout in milliseconds. */
export const LOCAL_ONNX_DEFAULT_TIMEOUT_MS = 5_000

const ONNX_ENV_ALLOWLIST = [
  'TEMP',
  'TMP',
  'TMPDIR',
  'LOCALAPPDATA',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'PATH',
  'Path',
] as const

/** Resolved filesystem layout for the bundled ONNX embedding runtime and model pair. */
export interface LocalOnnxEmbeddingPaths {
  /** Directory containing `node_modules/onnxruntime-node`. */
  readonly runtimeDirectory: string
  /** Directory containing the pinned ONNX model and vocabulary files. */
  readonly modelDirectory: string
  /** Absolute path to `bge-small-zh-v1.5-int8.onnx`. */
  readonly modelPath: string
  /** Absolute path to `bge-small-zh-v1.5-vocab.txt`. */
  readonly vocabPath: string
}

/** Result returned by {@link LocalOnnxEmbeddingService.embedTexts}. */
export interface LocalOnnxEmbedResult {
  /** Normalized embedding vectors aligned with input order, or `null` on graceful degradation. */
  readonly vectors: number[][] | null
  /** Static non-sensitive degradation reason when `vectors === null`. */
  readonly reason: string | null
}

/** Cordis service contract exposed at `ctx.avenloLocalEmbedding`. */
export interface LocalOnnxEmbeddingService {
  /** Stable cache fingerprint identifying the built-in ONNX model space. */
  readonly fingerprint: string
  /**
   * Check whether the isolated worker script, runtime directory, model, and vocab are all present on disk.
   * @returns `true` when local ONNX inference can run without errors.
   */
  isAvailable(): boolean
  /**
   * Compute L2-normalized local embeddings in batches of up to 16 texts without falling back to cloud APIs.
   * @param texts - Non-empty texts to embed.
   * @param signal - Optional cancellation signal; aborts propagate cleanly.
   * @returns Vectors aligned with `texts`, or `{ vectors: null, reason }` when unavailable or timed out.
   */
  embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<LocalOnnxEmbedResult>
}

/** Construction options for {@link LocalOnnxEmbeddingClient}. */
export interface LocalOnnxEmbeddingClientOptions {
  /** Environment map inspected for `AVENLO_BUNDLED_EMBEDDING_DIR` and `AVENLO_BUNDLED_OCR_DIR`. */
  readonly env?: NodeJS.ProcessEnv
  /** Override path to the JSONL worker script (defaults to `assets/local-onnx-embed-worker.mjs`). */
  readonly workerScriptPath?: string
  /** Override executable used to launch the worker (defaults to `process.execPath`). */
  readonly executablePath?: string
  /** Explicit runtime/model path override bypassing environment lookup. */
  readonly paths?: LocalOnnxEmbeddingPaths
  /** Idle duration in milliseconds before the worker exits automatically (defaults to `60_000`). */
  readonly idleTimeoutMs?: number
  /** Per-batch inference timeout in milliseconds (defaults to `5_000`). */
  readonly requestTimeoutMs?: number
  /** Maximum WordPiece sequence length including special tokens (defaults to `512`). */
  readonly maxSeqLength?: number
  /** Maximum texts per IPC batch (clamped to `1..16`, defaults to `16`). */
  readonly maxBatchSize?: number
  /** Skip checking `node_modules/onnxruntime-node` existence (intended only for mock-worker tests). */
  readonly allowUnverifiedRuntime?: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Built-in offline ONNX embedding worker service shared across Memory and Knowledge. */
    avenloLocalEmbedding: LocalOnnxEmbeddingService
  }
}

function normalizeSafeAbsDir(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || /[\r\n\t\0]/u.test(raw)) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || hasBlockedWindowsDevicePrefix(trimmed) || !isAbsolute(trimmed)) return undefined
  return resolve(trimmed)
}

function resolveDefaultWorkerScriptPath(): string {
  const candidates = [
    fileURLToPath(new URL('../assets/local-onnx-embed-worker.mjs', import.meta.url)),
    fileURLToPath(new URL('../../assets/local-onnx-embed-worker.mjs', import.meta.url)),
  ]
  for (const candidate of candidates) {
    const unpacked = candidate.replace(/app\.asar([\\/])/iu, 'app.asar.unpacked$1')
    if (unpacked !== candidate && existsSync(unpacked)) return unpacked
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? ''
}

/**
 * Resolve bundled local ONNX embedding paths in precedence order:
 * `AVENLO_BUNDLED_EMBEDDING_DIR` -> `<OCR_DIR>/models/bge-small-zh-v1.5` -> `<OCR_DIR>/models`.
 * Returns `undefined` when runtime or model files are absent or invalid.
 * @param sourceEnv - Environment variables to inspect (defaults to `process.env`).
 * @param allowUnverifiedRuntime - When `true`, skip verifying `node_modules/onnxruntime-node` presence.
 * @returns Validated {@link LocalOnnxEmbeddingPaths}, or `undefined` when unavailable.
 */
export function resolveLocalOnnxEmbeddingPaths(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  allowUnverifiedRuntime = false,
): LocalOnnxEmbeddingPaths | undefined {
  const embedDir = normalizeSafeAbsDir(sourceEnv.AVENLO_BUNDLED_EMBEDDING_DIR)
  const ocrDir = normalizeSafeAbsDir(sourceEnv.AVENLO_BUNDLED_OCR_DIR)
  const runtimeCandidates: string[] = []
  if (ocrDir !== undefined) runtimeCandidates.push(join(ocrDir, 'runtime'))
  if (embedDir !== undefined) runtimeCandidates.push(join(embedDir, 'runtime'))
  const runtimeDirectory = runtimeCandidates.find(dir =>
    existsSync(dir) && (allowUnverifiedRuntime || existsSync(join(dir, 'node_modules', 'onnxruntime-node'))),
  )
  if (runtimeDirectory === undefined) return undefined
  const modelCandidates: string[] = []
  if (embedDir !== undefined) modelCandidates.push(embedDir)
  if (ocrDir !== undefined) {
    modelCandidates.push(join(ocrDir, 'models', 'bge-small-zh-v1.5'))
    modelCandidates.push(join(ocrDir, 'models'))
  }
  for (const modelDirectory of modelCandidates) {
    const modelPath = join(modelDirectory, LOCAL_ONNX_MODEL_FILENAME)
    const vocabPath = join(modelDirectory, LOCAL_ONNX_VOCAB_FILENAME)
    if (existsSync(modelPath) && existsSync(vocabPath)) {
      return { runtimeDirectory, modelDirectory, modelPath, vocabPath }
    }
  }
  return undefined
}

/**
 * Construct a minimal credential-free environment for the isolated ONNX worker child process.
 * Forces `ELECTRON_RUN_AS_NODE=1` and strips all API keys, cookies, tokens, and `NODE_OPTIONS`.
 * @param sourceEnv - Parent environment variables (defaults to `process.env`).
 * @param extra - Worker-specific runtime configuration values.
 * @returns Sanitized environment dictionary passed to `child_process.spawn`.
 */
export function buildCleanOnnxSubprocessEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1' }
  for (const key of ONNX_ENV_ALLOWLIST) {
    const value = sourceEnv[key]
    if (typeof value === 'string' && value.trim().length > 0) env[key] = value
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'local-onnx-aborted')
  err.name = 'AbortError'
  return err
}

function validateReturnedVectors(raw: unknown, expectedCount: number): number[][] | undefined {
  if (!Array.isArray(raw) || raw.length !== expectedCount) return undefined
  let dims: number | undefined
  const out: number[][] = []
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length === 0) return undefined
    if (dims === undefined) dims = entry.length
    else if (entry.length !== dims) return undefined
    const vec: number[] = []
    for (const num of entry) {
      if (typeof num !== 'number' || !Number.isFinite(num)) return undefined
      vec.push(num)
    }
    out.push(vec)
  }
  return out
}

interface PendingReply {
  readonly resolve: (msg: Record<string, unknown>) => void
  readonly reject: (err: Error) => void
}

/**
 * Lazy, serialized, idle-reclaiming client managing a single isolated ONNX embedding worker process.
 * Degrades cleanly without throwing or calling cloud APIs whenever the runtime or model is absent.
 */
export class LocalOnnxEmbeddingClient implements LocalOnnxEmbeddingService {
  /** Stable fingerprint identifying the built-in `bge-small-zh-v1.5` INT8 embedding space. */
  readonly fingerprint = LOCAL_ONNX_FINGERPRINT

  private readonly env: NodeJS.ProcessEnv
  private readonly workerScriptPath: string
  private readonly executablePath: string
  private readonly explicitPaths: LocalOnnxEmbeddingPaths | undefined
  private readonly idleTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly maxSeqLength: number
  private readonly maxBatchSize: number
  private readonly allowUnverifiedRuntime: boolean

  private child: ChildProcessWithoutNullStreams | undefined
  private rl: Interface | undefined
  private childExitPromise: Promise<void> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private tokenizerCache: { readonly vocabPath: string; readonly tokenizer: WordPieceTokenizer } | undefined
  private nextRequestId = 1
  private readonly pendingReplies = new Map<number, PendingReply>()
  private queue: Promise<void> = Promise.resolve()
  private queuedCount = 0
  private disposed = false

  /**
   * Create a new lazy local ONNX embedding worker client.
   * @param options - Optional environment, script, path, batch, timeout, and idle settings.
   */
  constructor(options: LocalOnnxEmbeddingClientOptions = {}) {
    this.env = options.env ?? process.env
    this.workerScriptPath = options.workerScriptPath ?? resolveDefaultWorkerScriptPath()
    this.executablePath = options.executablePath ?? process.execPath
    this.explicitPaths = options.paths
    this.idleTimeoutMs = Math.max(100, options.idleTimeoutMs ?? LOCAL_ONNX_DEFAULT_IDLE_MS)
    this.requestTimeoutMs = Math.max(50, options.requestTimeoutMs ?? LOCAL_ONNX_DEFAULT_TIMEOUT_MS)
    this.maxSeqLength = options.maxSeqLength ?? DEFAULT_WORDPIECE_MAX_LENGTH
    const requestedBatch = options.maxBatchSize ?? LOCAL_ONNX_BATCH_LIMIT
    this.maxBatchSize = Math.max(1, Math.min(LOCAL_ONNX_BATCH_LIMIT, Math.trunc(requestedBatch)))
    this.allowUnverifiedRuntime = options.allowUnverifiedRuntime ?? false
  }

  private resolvePaths(): LocalOnnxEmbeddingPaths | undefined {
    if (this.disposed || !existsSync(this.workerScriptPath)) return undefined
    if (this.explicitPaths !== undefined) {
      const { modelPath, vocabPath, runtimeDirectory } = this.explicitPaths
      if (
        hasBlockedWindowsDevicePrefix(runtimeDirectory)
        || hasBlockedWindowsDevicePrefix(modelPath)
        || hasBlockedWindowsDevicePrefix(vocabPath)
      ) {
        return undefined
      }
      if (!existsSync(modelPath) || !existsSync(vocabPath)) return undefined
      if (!this.allowUnverifiedRuntime && !existsSync(join(runtimeDirectory, 'node_modules', 'onnxruntime-node'))) {
        return undefined
      }
      return this.explicitPaths
    }
    return resolveLocalOnnxEmbeddingPaths(this.env, this.allowUnverifiedRuntime)
  }

  /**
   * Check whether the isolated worker script, runtime directory, model, and vocab are currently available.
   * @returns `true` if inference can be dispatched; `false` when unavailable or disposed.
   */
  isAvailable(): boolean {
    return this.resolvePaths() !== undefined
  }

  private loadTokenizer(vocabPath: string): WordPieceTokenizer {
    if (this.tokenizerCache !== undefined && this.tokenizerCache.vocabPath === vocabPath) {
      return this.tokenizerCache.tokenizer
    }
    const tokenizer = WordPieceTokenizer.fromVocabFile(vocabPath, { maxSeqLength: this.maxSeqLength })
    this.tokenizerCache = { vocabPath, tokenizer }
    return tokenizer
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed || this.child === undefined || this.queuedCount > 0 || this.pendingReplies.size > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.disposed && this.queuedCount === 0 && this.pendingReplies.size === 0 && this.child !== undefined) {
        void this.stopChildGracefully(250)
      }
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private rejectAllPending(err: Error): void {
    for (const waiter of this.pendingReplies.values()) waiter.reject(err)
    this.pendingReplies.clear()
  }

  private resetChildState(expectedChild: ChildProcessWithoutNullStreams | undefined, reason: Error): void {
    if (expectedChild !== undefined && this.child !== expectedChild) return
    this.clearIdleTimer()
    this.rl?.close()
    this.rl = undefined
    this.child = undefined
    this.childExitPromise = undefined
    this.rejectAllPending(reason)
  }

  private ensureWorker(paths: LocalOnnxEmbeddingPaths): ChildProcessWithoutNullStreams {
    if (this.child !== undefined && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    const childEnv = buildCleanOnnxSubprocessEnv(this.env, {
      AVENLO_ONNX_RUNTIME_DIR: paths.runtimeDirectory,
      AVENLO_ONNX_MODEL_PATH: paths.modelPath,
      AVENLO_ONNX_IDLE_MS: String(this.idleTimeoutMs),
    })
    const spawned = spawn(this.executablePath, [this.workerScriptPath], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const rl = createInterface({ input: spawned.stdout, crlfDelay: Infinity })
    this.child = spawned
    this.rl = rl
    this.childExitPromise = new Promise<void>((resolveExit) => {
      const finish = (reason: Error): void => {
        this.resetChildState(spawned, reason)
        resolveExit()
      }
      spawned.once('error', (error) => { finish(new Error(`local-onnx-spawn-failed:${errorMessage(error)}`)) })
      spawned.once('close', (code) => { finish(new Error(`local-onnx-worker-exited:${String(code ?? -1)}`)) })
    })
    spawned.stdin.on('error', () => {
      // Child exit handler reports broken pipe cleanly via pending reply rejection.
    })
    spawned.stderr.resume()
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed.length === 0) return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        this.resetChildState(spawned, new Error('local-onnx-invalid-jsonl'))
        spawned.kill('SIGKILL')
        return
      }
      if (!isPlainRecord(parsed) || typeof parsed['id'] !== 'number') return
      const waiter = this.pendingReplies.get(parsed['id'])
      if (waiter === undefined) return
      this.pendingReplies.delete(parsed['id'])
      waiter.resolve(parsed)
    })
    return spawned
  }

  private async stopChildGracefully(graceMs: number): Promise<void> {
    const target = this.child
    const exitPromise = this.childExitPromise
    if (target === undefined) return
    this.clearIdleTimer()
    this.rl?.close()
    this.rl = undefined
    this.child = undefined
    this.childExitPromise = undefined
    const id = this.nextRequestId
    this.nextRequestId += 1
    try {
      if (!target.stdin.destroyed) {
        target.stdin.write(`${JSON.stringify({ id, op: 'shutdown' })}\n`)
        target.stdin.end()
      }
    } catch {
      target.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      if (target.exitCode === null && target.signalCode === null) target.kill('SIGKILL')
    }, graceMs)
    timer.unref()
    try {
      await exitPromise
    } finally {
      clearTimeout(timer)
    }
  }

  private async sendBatchOnWorker(
    paths: LocalOnnxEmbeddingPaths,
    inputIds: number[][],
    attentionMask: number[][],
    expectedCount: number,
    signal?: AbortSignal,
  ): Promise<LocalOnnxEmbedResult> {
    signal?.throwIfAborted()
    if (this.disposed) return { vectors: null, reason: 'local-onnx-disposed' }
    this.clearIdleTimer()
    const child = this.ensureWorker(paths)
    const id = this.nextRequestId
    this.nextRequestId += 1

    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const outcome: { kind: 'pending' | 'timeout' | 'aborted' } = { kind: 'pending' }
    const responsePromise = new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
      this.pendingReplies.set(id, { resolve: resolveMsg, reject: rejectMsg })
      timer = setTimeout(() => {
        outcome.kind = 'timeout'
        this.pendingReplies.delete(id)
        if (this.child === child && child.exitCode === null) child.kill('SIGKILL')
        this.resetChildState(child, new Error('local-onnx-timeout'))
        rejectMsg(new Error('local-onnx-timeout'))
      }, this.requestTimeoutMs)
      timer.unref()
      if (signal !== undefined) {
        onAbort = () => {
          outcome.kind = 'aborted'
          this.pendingReplies.delete(id)
          if (this.child === child && child.exitCode === null) child.kill('SIGKILL')
          this.resetChildState(child, makeAbortError(signal.reason))
          rejectMsg(makeAbortError(signal.reason))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        child.stdin.write(`${JSON.stringify({ id, op: 'embed', inputIds, attentionMask })}\n`)
      } catch (error) {
        this.pendingReplies.delete(id)
        rejectMsg(error instanceof Error ? error : new Error(errorMessage(error)))
      }
    })

    try {
      const reply = await responsePromise
      if (reply['ok'] !== true) {
        return { vectors: null, reason: typeof reply['error'] === 'string' ? reply['error'] : 'local-onnx-worker-error' }
      }
      const vectors = validateReturnedVectors(reply['vectors'], expectedCount)
      return vectors === undefined
        ? { vectors: null, reason: 'local-onnx-invalid-response' }
        : { vectors, reason: null }
    } catch (error) {
      if (outcome.kind === 'aborted' || signal?.aborted) throw makeAbortError(signal?.reason ?? error)
      if (outcome.kind === 'timeout') return { vectors: null, reason: 'local-onnx-timeout' }
      return { vectors: null, reason: errorMessage(error) }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined && signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  private runSerialized<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    this.queuedCount += 1
    const run = this.queue.then(async () => {
      try {
        signal?.throwIfAborted()
        return await task()
      } finally {
        this.queuedCount -= 1
        if (this.queuedCount === 0) this.scheduleIdleTimer()
      }
    })
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Compute L2-normalized local embeddings in serialized batches of up to 16 texts.
   * Returns `{ vectors: null, reason: 'local-onnx-unavailable' }` cleanly when unprovisioned.
   * @param texts - Input texts to embed.
   * @param signal - Optional cancellation signal; cancellation rejects instead of degrading.
   * @returns Aligned embedding matrix or a non-sensitive degradation reason.
   */
  async embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<LocalOnnxEmbedResult> {
    signal?.throwIfAborted()
    if (texts.length === 0) return { vectors: [], reason: null }
    const paths = this.resolvePaths()
    if (paths === undefined) return { vectors: null, reason: 'local-onnx-unavailable' }
    for (const item of texts) {
      if (!item.trim()) return { vectors: null, reason: 'empty-text' }
    }
    let tokenizer: WordPieceTokenizer
    try {
      tokenizer = this.loadTokenizer(paths.vocabPath)
    } catch {
      return { vectors: null, reason: 'local-onnx-vocab-invalid' }
    }

    return this.runSerialized(signal, async () => {
      const livePaths = this.resolvePaths()
      if (livePaths === undefined) return { vectors: null, reason: 'local-onnx-unavailable' }
      const merged: number[][] = []
      for (let offset = 0; offset < texts.length; offset += this.maxBatchSize) {
        signal?.throwIfAborted()
        const chunk = texts.slice(offset, offset + this.maxBatchSize)
        const encoded = tokenizer.encodeBatch(chunk, this.maxSeqLength)
        const result = await this.sendBatchOnWorker(
          livePaths,
          encoded.inputIds,
          encoded.attentionMask,
          chunk.length,
          signal,
        )
        if (result.vectors === null) return result
        merged.push(...result.vectors)
      }
      return { vectors: merged, reason: null }
    })
  }

  /**
   * Gracefully shut down the idle or active worker process and reject pending callers.
   * Safe to call multiple times.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    this.rejectAllPending(makeAbortError('local-onnx-disposed'))
    await this.stopChildGracefully(500)
  }
}

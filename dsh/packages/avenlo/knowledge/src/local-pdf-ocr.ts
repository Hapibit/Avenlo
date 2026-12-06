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

function runOcr(config: LocalPdfOcrConfig, bytes: Uint8Array, pages: readonly number[], signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = resolveOcrWorkerPath()
    const child = spawn(process.execPath, [worker], {
      env: buildCleanOcrSubprocessEnv(),
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    })
    let outcome: { readonly response: unknown } | { readonly error: unknown } | undefined
    const stop = (error: unknown) => {
      if (outcome !== undefined && 'error' in outcome) return
      outcome = { error }
      child.kill('SIGKILL')
    }
    const fail = () => new Error('Local PDF OCR failed.')
    const timeout = setTimeout(() => { stop(new Error('Local PDF OCR timed out.')) }, OCR_TIMEOUT_MS)
    const abort = signal === undefined ? undefined : addAbortListener(signal, () => { stop(signal.reason) })
    const finish = createOnceSettler(() => {
      clearTimeout(timeout)
      abort?.[Symbol.dispose]()
    })
    child.on('error', () => {
      stop(fail())
      finish(() => {
        const err = outcome !== undefined && 'error' in outcome ? outcome.error : fail()
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
        reject(err)
      })
    })
    child.on('message', (response: unknown) => {
      if (outcome === undefined) outcome = { response }
      else stop(fail())
    })
    child.once('close', (code) => {
      finish(() => {
        if (outcome !== undefined && 'error' in outcome) {
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
          reject(outcome.error)
        } else if (code === 0 && outcome !== undefined) resolve(outcome.response)
        else reject(fail())
      })
    })
    try {
      child.send({ ...config, bytes, pages, maxPageChars: MAX_PDF_PAGE_CHARS, maxTextBytes: MAX_PDF_TEXT_BYTES }, (error) => {
        if (error) stop(fail())
      })
    } catch {
      stop(fail())
    }
  })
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
 * Create the CPU-only PP-OCRv5 provider. Each call runs a single disposable
 * subprocess and returns recognized text in the caller's original page order.
 * At most one subprocess runs per provider; four waiting calls may be queued.
 * @param config - Absolute paths to the installed runtime and three local model files' directory.
 * @returns The provider for PDF pages without a usable text layer.
 */
export function createLocalPdfOcr(config: LocalPdfOcrConfig): KnowledgePdfOcr {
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
  let active = false
  const waiting: Array<() => void> = []

  function schedule(recognize: () => Promise<readonly KnowledgeOcrPage[]>, signal?: AbortSignal): Promise<readonly KnowledgeOcrPage[]> {
    if (waiting.length >= MAX_WAITING_OCR_REQUESTS) return Promise.reject(new Error('Local PDF OCR queue is full.'))
    return new Promise((resolve, reject) => {
      const start = (queuedAbort?: Disposable) => {
        queuedAbort?.[Symbol.dispose]()
        active = true
        void recognize().then(resolve, reject).finally(() => {
          active = false
          waiting.shift()?.()
        })
      }
      if (!active) {
        start()
        return
      }
      const resume = () => { start(queuedAbort) }
      const queuedAbort = signal === undefined ? undefined : addAbortListener(signal, () => {
        const index = waiting.indexOf(resume)
        if (index === -1) return
        waiting.splice(index, 1)
        queuedAbort?.[Symbol.dispose]()
        const reason: unknown = signal.reason
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the exact cancellation reason.
        reject(reason)
      })
      waiting.push(resume)
    })
  }

  return {
    key: 'avenlo-local-pdf-ocr/ppocrv5-cpu-v1',
    async recognizePages(bytes, pages, signal) {
      signal?.throwIfAborted()
      if (pages.length === 0) return []
      if (pages.length > MAX_OCR_PAGES || new Set(pages).size !== pages.length
        || pages.some(page => !Number.isSafeInteger(page) || page < 1 || page > MAX_PDF_INDEX_PAGES)) {
        throw new Error('Local PDF OCR page request is invalid or exceeds its limit.')
      }
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_OCR_PDF_BYTES) {
        throw new Error('Local PDF OCR input is empty or exceeds its byte limit.')
      }
      const requested = [...pages]
      return schedule(async () => {
        signal?.throwIfAborted()
        const response = await runOcr({ runtimeDirectory, modelDirectory }, bytes, requested, signal)
        signal?.throwIfAborted()
        return readRecognizedPages(response, requested)
      }, signal)
    },
  }
}

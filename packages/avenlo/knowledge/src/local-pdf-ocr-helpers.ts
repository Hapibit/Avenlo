/** Pure path/config validation, subprocess protocol parsing, and child-termination helpers for local PDF OCR. */
import { existsSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportKnowledgeUnexpectedFallback } from './events.ts'
import { MAX_PDF_PAGE_CHARS, MAX_PDF_TEXT_BYTES } from './parsers.ts'
import { isPlainRecord } from './shared/utils.ts'
import type {
  KnowledgeLocalPdfOcrStatus,
  KnowledgeOcrCheckItem,
  KnowledgeOcrInspectionResult,
  KnowledgeOcrPage,
} from './types.ts'

/** Expected OS errno codes when forcefully terminating an already-exited OCR worker subprocess. */
export const OCR_KILL_CODES: ReadonlySet<string> = new Set(['ESRCH', 'EPERM'])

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

/**
 * Validate and trim runtime/model directory paths, returning `undefined` when invalid.
 * @param config - Candidate local PDF OCR runtime and model directory paths.
 * @returns Normalized absolute `{ runtimeDirectory, modelDirectory }`, or `undefined` if invalid.
 */
export function tryNormalizeOcrConfig(config: LocalPdfOcrConfig): LocalPdfOcrConfig | undefined {
  const rawRuntime = config.runtimeDirectory
  const rawModel = config.modelDirectory
  if (
    typeof rawRuntime !== 'string'
    || typeof rawModel !== 'string'
    || /[\r\n\t\0]/u.test(rawRuntime)
    || /[\r\n\t\0]/u.test(rawModel)
  ) {
    return undefined
  }
  const runtimeDirectory = rawRuntime.trim()
  const modelDirectory = rawModel.trim()
  if (
    runtimeDirectory.length === 0
    || modelDirectory.length === 0
    || !isAbsolute(runtimeDirectory)
    || !isAbsolute(modelDirectory)
  ) {
    return undefined
  }
  return { runtimeDirectory, modelDirectory }
}

/**
 * Validate and trim runtime/model directory paths, throwing when either path is not absolute.
 * @param config - Candidate local PDF OCR runtime and model directory paths.
 * @returns Normalized absolute `{ runtimeDirectory, modelDirectory }`.
 */
export function normalizeOcrConfig(config: LocalPdfOcrConfig): LocalPdfOcrConfig {
  const normalized = tryNormalizeOcrConfig(config)
  if (normalized === undefined) {
    throw new Error('Local PDF OCR requires absolute runtime and model directories.')
  }
  return normalized
}

/**
 * Build the default all-skipped diagnostic checklist for pre-save OCR inspection failures.
 * @returns Whitelisted checklist items with every entry marked `'skipped'`.
 */
export function defaultSkippedChecklist(): readonly KnowledgeOcrCheckItem[] {
  return WHITELISTED_CHECK_SPEC.map(({ name, kind, expected }) => ({
    name,
    kind,
    expected,
    status: 'skipped',
  }))
}

/**
 * Validate and whitelist a raw diagnostic report received over IPC from the OCR worker subprocess.
 * @param raw - Untrusted IPC payload emitted by the diagnostic subprocess.
 * @returns Sanitized inspection report, or `undefined` when malformed.
 */
export function normalizeInspectionReport(raw: unknown): KnowledgeOcrInspectionResult | undefined {
  if (!isPlainRecord(raw) || typeof raw.ready !== 'boolean' || !Array.isArray(raw.items)) {
    return undefined
  }
  const rawItems: readonly unknown[] = raw.items
  const byName = new Map<string, Record<string, unknown>>()
  for (const entry of rawItems) {
    if (isPlainRecord(entry) && typeof entry.name === 'string') {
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

/**
 * Parse and bounds-check OCR page outputs returned by the worker, preserving caller page order.
 * @param value - Untrusted IPC page result payload.
 * @param requested - Requested unique 1-based PDF page numbers in caller order.
 * @returns Validated recognized pages ordered to match `requested`.
 */
export function readRecognizedPages(value: unknown, requested: readonly number[]): KnowledgeOcrPage[] {
  const invalid = () => new Error('Local PDF OCR returned invalid page results.')
  if (typeof value === 'object' && value !== null && 'failure' in value && typeof value.failure === 'string') {
    throw new Error(`Local PDF OCR failed: ${value.failure}`)
  }
  if (!Array.isArray(value) || value.length > requested.length) throw invalid()
  const pending = new Set(requested)
  const recognized = new Map<number, KnowledgeOcrPage>()
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || !('page' in item) || !('text' in item)) throw invalid()
    const { page, text } = item
    if (typeof page !== 'number' || !pending.delete(page)
      || typeof text !== 'string' || text.length > MAX_PDF_PAGE_CHARS || text.trim().length === 0) throw invalid()
    recognized.set(page, { page, text })
  }
  const accepted: KnowledgeOcrPage[] = []
  let total = 0
  for (const page of requested) {
    const entry = recognized.get(page)
    if (entry === undefined) continue
    const pageBytes = Buffer.byteLength(entry.text)
    if (total + pageBytes > MAX_PDF_TEXT_BYTES) break
    total += pageBytes
    accepted.push(entry)
  }
  return accepted
}

/**
 * Resolve the unpacked filesystem path of `assets/local-pdf-ocr.mjs` for Node subprocess execution.
 * @returns Absolute filesystem path to the OCR worker script.
 */
export function resolveOcrWorkerPath(): string {
  const bundled = fileURLToPath(new URL('../assets/local-pdf-ocr.mjs', import.meta.url))
  const marker = `${sep}app.asar${sep}`
  const index = bundled.indexOf(marker)
  if (index !== -1) {
    const unpacked = `${bundled.slice(0, index)}${sep}app.asar.unpacked${bundled.slice(index + marker.length - 1)}`
    if (existsSync(unpacked)) return unpacked
  }
  return bundled
}

/**
 * Create an idempotent settlement wrapper that runs `cleanup` at most once before invoking `action`.
 * @param cleanup - Resource teardown callback executed on first settlement.
 * @returns Once-only settlement runner.
 */
export function createOnceSettler(cleanup: () => void): (action: () => void) => void {
  let settled = false
  return (action: () => void): void => {
    if (settled) return
    settled = true
    cleanup()
    action()
  }
}

/**
 * Structural type guard for IPC replies emitted by the persistent local PDF OCR worker.
 * @param value - Untrusted IPC message payload.
 * @returns `true` when `value` contains numeric `id` and boolean `ok` fields.
 */
export function isPersistentReply(
  value: unknown,
): value is {
  readonly id: number
  readonly ok: boolean
  readonly pages?: unknown
  readonly failure?: unknown
  readonly engineUninitialized?: unknown
} {
  return isPlainRecord(value) && typeof value.id === 'number' && typeof value.ok === 'boolean'
}

/**
 * Terminate a disposable inspection subprocess with `SIGKILL`, reporting unexpected kill errors.
 * @param child - Child process handle exposing `kill(signal)`.
 * @param scope - Diagnostic label used when reporting unexpected termination errors.
 */
export function safeKillInspectChild(child: { kill(signal?: NodeJS.Signals | number): boolean }, scope: string): void {
  try {
    child.kill('SIGKILL')
  } catch (error: unknown) {
    reportKnowledgeUnexpectedFallback(scope, error, OCR_KILL_CODES)
  }
}

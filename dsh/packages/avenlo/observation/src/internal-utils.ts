/**
 * Shared internal helpers for `@deepseek-ai/dsh-avenlo-observation`:
 * scalar/type narrowing, clamping, bounded LRU maps, error formatting,
 * secret-scrubbed action receipts, and atomic worker parameter serialization.
 */
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { toAbortedObservationError } from './types.ts'
import type { ObservationActionScalar, ObservationAtomicAction } from './types.ts'
import { scrubUiSecretValue } from './ui-tree-utils.ts'

/** Extract a trimmed non-empty error message with an explicit fallback. */
export function nonEmptyErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim()
  }
  return fallback
}

/** Format an unknown thrown value into a concise message string. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Return `true` when an error represents an explicit cancellation (`AbortError`) or timeout (`TimeoutError`). */
export function isAbortOrTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException || error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TimeoutError'
  }
  return false
}

/** Format an error as a safe, secret-free diagnostic tag (`<name>` or `<name>:<code>`). */
export function sanitizeSecurityError(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `:${error.code}` : ''
    return `${error.name}${code}`
  }
  return typeof error
}

/** Execute an asynchronous task while racing against `signal` abort notifications. */
export async function runWithAbortSignal<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw toAbortedObservationError(signal.reason)
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(toAbortedObservationError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(task)
      .then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) reject(toAbortedObservationError(signal.reason))
          else resolvePromise(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          if (settled) return
          settled = true
          if (signal.aborted) reject(toAbortedObservationError(signal.reason))
          else reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
  })
}

/** Clamp a finite number (or truncated integer) into `[min, max]`, returning `min` for non-finite values. */
export function clampInt(value: number, min: number, max: number): number {
  const safeMin = Number.isFinite(min) ? Math.trunc(min) : 0
  const safeMax = Number.isFinite(max) ? Math.trunc(max) : safeMin
  if (!Number.isFinite(value)) return safeMin
  return Math.min(safeMax, Math.max(safeMin, Math.trunc(value)))
}

/** Read a finite integer clamped to `[min, max]`, returning `fallback` when invalid. */
export function clampFiniteInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? clampInt(value, min, max)
    : fallback
}

/** Return trimmed string if non-empty, otherwise `undefined`. */
export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Return `value` when it is a finite number, otherwise `undefined`. */
export function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Maintain a bounded LRU map by refreshing insertion order and evicting oldest entries. */
export function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Standard 8-byte PNG signature bytes. */
export const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

function pngCrc32(typeBytes: Uint8Array, data: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < typeBytes.byteLength; i += 1) {
    c = (CRC32_TABLE[(c ^ (typeBytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  for (let i = 0; i < data.byteLength; i += 1) {
    c = (CRC32_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Assemble a length-prefixed, CRC32-checksummed PNG chunk in memory. */
export function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const out = Buffer.allocUnsafe(12 + data.byteLength)
  out.writeUInt32BE(data.byteLength, 0)
  typeBytes.copy(out, 4)
  if (data.byteLength > 0) {
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8)
  }
  out.writeUInt32BE(pngCrc32(typeBytes, data), 8 + data.byteLength)
  return out
}

/** Assemble complete PNG bytes from raw IHDR payload and zlib-compressed IDAT bytes. */
export function assemblePngBytes(ihdr: Uint8Array, compressedIdat: Uint8Array): Uint8Array {
  return new Uint8Array(
    Buffer.concat([
      PNG_SIGNATURE,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressedIdat),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]),
  )
}

/** Strip keys whose values are `undefined`. */
export function pickDefined<T extends Record<string, unknown>>(obj: T): {
  [K in keyof T]?: Exclude<T[K], undefined>
} {
  const out: { [K in keyof T]?: Exclude<T[K], undefined> } = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      const k = key as keyof T
      out[k] = value as Exclude<T[keyof T], undefined>
    }
  }
  return out
}

/** Flatten scalar fields of an arbitrary worker receipt and scrub any secret-like strings. */
export function scrubScalarReceipt(
  receipt: Readonly<Record<string, unknown>>,
  base: Readonly<Record<string, ObservationActionScalar>> = {},
): Record<string, ObservationActionScalar> {
  const out: Record<string, ObservationActionScalar> = {}
  for (const [key, value] of Object.entries(base)) {
    out[key] = typeof value === 'string' ? scrubUiSecretValue(value) : value
  }
  for (const [key, value] of Object.entries(receipt)) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = typeof value === 'string' ? scrubUiSecretValue(value) : value
    }
  }
  return out
}

/** Serialize an {@link ObservationAtomicAction} into worker `act` / `batch_act` payload parameters. */
export function serializeAtomicActionParams(
  step: ObservationAtomicAction,
  baseParams: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  switch (step.kind) {
    case 'click':
    case 'double_click':
    case 'triple_click':
      return { ...baseParams, kind: step.kind, x: step.x, y: step.y, button: step.button ?? 'left' }
    case 'hover':
      return { ...baseParams, kind: 'hover', x: step.x, y: step.y }
    case 'drag':
      return { ...baseParams, kind: 'drag', x: step.x, y: step.y, toX: step.toX, toY: step.toY, button: step.button }
    case 'scroll':
      return {
        ...baseParams,
        kind: 'scroll',
        ...pickDefined({ x: step.x, y: step.y }),
        deltaX: step.deltaX ?? 0,
        deltaY: step.deltaY ?? 0,
      }
    case 'type_text':
      return { ...baseParams, kind: 'type_text', text: step.text }
    case 'press_key':
      return { ...baseParams, kind: 'press_key', key: step.key }
    case 'hotkey':
      return { ...baseParams, kind: 'hotkey', keys: [...step.keys] }
    case 'invoke_element':
      return {
        ...baseParams,
        kind: 'invoke_element',
        ...pickDefined({
          automationId: step.automationId,
          name: step.name,
          controlType: step.controlType,
          pattern: step.pattern,
        }),
      }
    case 'set_value':
      return {
        ...baseParams,
        kind: 'set_value',
        ...pickDefined({
          automationId: step.automationId,
          name: step.name,
          controlType: step.controlType,
        }),
        text: step.text,
      }
    case 'wait':
      return { kind: 'wait', durationMs: step.durationMs }
    case 'open_url':
      return { kind: 'open_url', url: step.url }
  }
}

const WINDOWS_TRANSIENT_RENAME_ERRORS: ReadonlySet<string> = new Set(['EACCES', 'EBUSY', 'EPERM'])

/** Expand leading `~/` or `~\` to the current user's home directory. */
export function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return homedir()
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

/** Resolve an `avenlo/observation/<leaf>` path with `explicitPath > dshHome > $DSH_HOME > ~/.dsh` precedence. */
export function resolveObservationDataSubpath(
  explicitPath: string | undefined,
  leaf: string,
  options: { readonly dshHome?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined } = {},
): string {
  const trimmedExplicit = explicitPath?.trim()
  if (trimmedExplicit !== undefined && trimmedExplicit.length > 0) {
    return resolve(expandHomePrefix(trimmedExplicit))
  }
  const env = options.env ?? process.env
  const configuredHome = options.dshHome?.trim()
  const envHome = env.DSH_HOME?.trim()
  const rootRaw = (configuredHome !== undefined && configuredHome.length > 0 ? configuredHome : undefined)
    ?? (envHome !== undefined && envHome.length > 0 ? envHome : join(homedir(), '.dsh'))
  return join(resolve(expandHomePrefix(rootRaw)), 'avenlo', 'observation', leaf)
}

/** Atomically write UTF-8 content to `targetPath` (`0o600` file, `0o700` dir, Windows rename backoff). */
export async function writeSecureFileAtomic(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tempPath = `${targetPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (process.platform !== 'win32') await chmod(tempPath, 0o600)
    let delayMs = 20
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(tempPath, targetPath)
        return
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
        if (process.platform !== 'win32' || !WINDOWS_TRANSIENT_RENAME_ERRORS.has(code) || attempt >= 8) {
          throw error
        }
      }
      await new Promise<void>((done) => { setTimeout(done, delayMs) })
      delayMs = Math.min(delayMs * 2, 200)
    }
  } catch (error: unknown) {
    await rm(tempPath, { force: true })
    throw error
  }
}

import { randomBytes, randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, rename, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Shared internal helpers for `@deepseek-ai/dsh-avenlo-voice` Host services:
 * object/string narrowing, bounded LRU maps, optional-key pruning, and error formatting.
 */

/** Narrow an unknown value to a plain key-value record. */
export function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Extract a trimmed non-empty string field from an unknown object, or `undefined`. */
export function nonEmptyStringField(value: unknown, key: string): string | undefined {
  const rec = asPlainRecord(value)
  const field = rec?.[key]
  return typeof field === 'string' && field.trim().length > 0 ? field : undefined
}

/** Return a shallow copy omitting keys whose value is `undefined`. */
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

/** Maintain a bounded LRU map by refreshing insertion order and evicting oldest keys. */
export function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/** Maintain a bounded LRU set by refreshing insertion order and evicting oldest values. */
export function addBoundedSetEntry<V>(set: Set<V>, value: V, maxEntries: number): void {
  set.delete(value)
  set.add(value)
  while (set.size > maxEntries) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/** Format an unknown thrown value into a concise message string. */
export function briefErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const BEARER_SECRET_RE = /Bearer\s+\S+/giu
const SK_SECRET_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/gu

/** Scrub exact API keys, Bearer tokens, and `sk-*` keys from provider diagnostics before surfacing errors. */
export function redactSecrets(text: string, apiKey?: string): string {
  let scrubbed = text
  const trimmedKey = apiKey?.trim()
  if (trimmedKey !== undefined && trimmedKey.length > 0) {
    scrubbed = scrubbed.replaceAll(trimmedKey, '[REDACTED]')
  }
  return scrubbed
    .replaceAll(BEARER_SECRET_RE, 'Bearer [REDACTED]')
    .replaceAll(SK_SECRET_RE, '[REDACTED]')
}

/**
 * Wrap mono signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 * @param pcm16 - Even-length mono s16le PCM buffer.
 * @param sampleRate - Sample rate in Hz (`1..192000`, defaults to `16000`).
 * @returns Complete RIFF/WAVE buffer containing the 44-byte header and PCM payload.
 */
export function encodePcm16ToWav(pcm16: Buffer, sampleRate = 16_000): Buffer {
  if (!Buffer.isBuffer(pcm16) || pcm16.length % 2 !== 0) {
    throw new Error('PCM16 audio must be an even-length Buffer')
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 192_000) {
    throw new Error('Invalid WAV sample rate')
  }
  const dataLength = pcm16.length
  const wav = Buffer.allocUnsafe(44 + dataLength)
  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(36 + dataLength, 4)
  wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii')
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36, 'ascii')
  wav.writeUInt32LE(dataLength, 40)
  pcm16.copy(wav, 44)
  return wav
}

/** Bounded FIFO async queue draining one item at a time without blocking enqueue callers. */
export class BoundedAsyncQueue<T> {
  private readonly items: T[] = []
  private head = 0
  private drainPromise: Promise<void> | undefined

  constructor(
    private readonly options: {
      readonly maxSize?: number
      readonly isClosed: () => boolean
      readonly send: (item: T) => Promise<void>
      readonly onError: (error: unknown) => void
    },
  ) {}

  enqueue(item: T): void {
    if (this.options.isClosed()) return
    if (this.options.maxSize !== undefined && this.items.length - this.head >= this.options.maxSize) {
      this.head += 1
    }
    this.items.push(item)
    if (this.drainPromise !== undefined) return
    const run = async (): Promise<void> => {
      try {
        while (this.head < this.items.length) {
          const item = this.items[this.head]
          this.head += 1
          if (this.head > 64 && this.head * 2 >= this.items.length) {
            this.items.splice(0, this.head)
            this.head = 0
          }
          if (item !== undefined && !this.options.isClosed()) {
            await this.options.send(item)
          }
        }
      } catch (error: unknown) {
        this.options.onError(error)
      } finally {
        this.clear()
        if (this.drainPromise === drain) this.drainPromise = undefined
      }
    }
    const drain = run()
    this.drainPromise = drain
  }

  clear(): void {
    this.items.length = 0
    this.head = 0
  }

  pending(): Promise<void> {
    return this.drainPromise ?? Promise.resolve()
  }
}

/** Silence benign stream cancellation errors while logging unexpected cleanup exceptions. */
export function handleStreamCleanupError(scope: string, error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted === true || (error instanceof DOMException && error.name === 'AbortError')) return
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TypeError')) return
  console.warn(`[avenlo-voice] ${scope}:`, error)
}

/** Read a streaming HTTP response body while strictly enforcing a maximum byte limit. */
export async function readBoundedStreamBytes(
  response: {
    readonly headers?: Pick<Headers, 'get'> | null
    readonly body?: ReadableStream<Uint8Array> | null
    readonly arrayBuffer?: () => Promise<ArrayBuffer>
  },
  maxBytes: number,
  signal: AbortSignal,
  scopePrefix: string,
  createTooLargeError: () => Error,
): Promise<Buffer | undefined> {
  const contentLengthHeader = response.headers?.get('content-length')
  if (contentLengthHeader !== undefined && contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch((error: unknown) => {
        handleStreamCleanupError(`${scopePrefix} oversized body cancel`, error, signal)
      })
      throw createTooLargeError()
    }
  }
  if (response.body !== undefined && response.body !== null && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      for (;;) {
        signal.throwIfAborted()
        const step = await reader.read()
        if (step.done) break
        if (step.value.byteLength === 0) continue
        total += step.value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch((error: unknown) => {
            handleStreamCleanupError(`${scopePrefix} reader overflow cancel`, error, signal)
          })
          throw createTooLargeError()
        }
        chunks.push(Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength))
      }
    } finally {
      try {
        reader.releaseLock()
      } catch (error) {
        // Lock may already be released after cancellation.
        handleStreamCleanupError(`${scopePrefix} reader releaseLock`, error, signal)
      }
    }
    return Buffer.concat(chunks, total)
  }
  if (typeof response.arrayBuffer === 'function') {
    const raw = Buffer.from(await response.arrayBuffer())
    if (raw.length > maxBytes) throw createTooLargeError()
    return raw
  }
  return undefined
}

const HMAC_CACHE_KEY_BYTES = 32
const HARDLINK_UNSUPPORTED_CODES: ReadonlySet<string> = new Set(['EPERM', 'EXDEV', 'ENOSYS', 'ENOTSUP'])
const TRANSIENT_READ_RETRY_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EACCES', 'EPERM'])
const KEY_READ_ATTEMPTS = 4

/** Extract a string `.code` field from an error or errno-like object, if present. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

/** Delay asynchronously for `ms` milliseconds. */
export function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Check whether a filesystem error indicates a missing file (`ENOENT`). */
export function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Delete a file when present, ignoring `ENOENT`. */
export async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (!isMissingFileError(error)) throw error
  }
}

async function readHmacCacheKey(file: string, scopeLabel: string): Promise<Buffer> {
  for (let attempt = 0; attempt < KEY_READ_ATTEMPTS; attempt += 1) {
    let handle: FileHandle | undefined
    try {
      handle = await open(file, 'r')
      const key = Buffer.alloc(HMAC_CACHE_KEY_BYTES + 1)
      const { bytesRead } = await handle.read(key)
      if (bytesRead === HMAC_CACHE_KEY_BYTES) return key.subarray(0, bytesRead)
      if (bytesRead > HMAC_CACHE_KEY_BYTES || attempt + 1 >= KEY_READ_ATTEMPTS) {
        throw new Error(`Invalid ${scopeLabel} key length`)
      }
    } catch (error) {
      const code = errorCode(error)
      if (code === undefined || !TRANSIENT_READ_RETRY_CODES.has(code) || attempt + 1 >= KEY_READ_ATTEMPTS) {
        throw error
      }
    } finally {
      if (handle !== undefined) await handle.close()
    }
    await delayMs(15 + attempt * 5)
  }
  throw new Error(`Invalid ${scopeLabel} key length`)
}

/** Load or atomically initialize a 32-byte per-host HMAC cache key inside `dir`. */
export async function ensureHmacCacheKey(dir: string, scopeLabel: string): Promise<Buffer> {
  const file = join(dir, '.cache-key-v1')
  try {
    return await readHmacCacheKey(file, scopeLabel)
  } catch (error) {
    if (!isMissingFileError(error)) throw error
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const key = randomBytes(HMAC_CACHE_KEY_BYTES)
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, key, { flag: 'wx', mode: 0o600 })
    try {
      await link(temp, file)
    } catch (error) {
      const code = errorCode(error)
      if (code !== 'EEXIST') {
        if (code === undefined || !HARDLINK_UNSUPPORTED_CODES.has(code)) throw error
        let handle: FileHandle | undefined
        try {
          handle = await open(file, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600)
        } catch (openError) {
          if (errorCode(openError) !== 'EEXIST') throw openError
        }
        if (handle !== undefined) {
          try {
            await handle.writeFile(key)
            await handle.sync()
            await handle.close()
            handle = undefined
          } catch (writeError) {
            if (handle !== undefined) {
              try { await handle.close() } catch {
                console.warn(`[avenlo-voice] unable to close partial ${scopeLabel} key handle`)
              }
            }
            try {
              const partial = await lstat(file)
              if (!partial.isSymbolicLink() && partial.isFile()) await unlinkIfPresent(file)
            } catch (cleanupError) {
              if (!isMissingFileError(cleanupError)) {
                console.warn(`[avenlo-voice] unable to remove partial ${scopeLabel} key`)
              }
            }
            throw writeError
          }
        }
      }
    }
    return await readHmacCacheKey(file, scopeLabel)
  } finally {
    await unlinkIfPresent(temp).catch(() => { console.warn(`[avenlo-voice] unable to remove temporary ${scopeLabel} key`) })
  }
}

/** Atomically write a cached binary file while enforcing per-directory file count and byte quotas. */
export async function writeBoundedCacheFile(options: {
  readonly file: string
  readonly data: Buffer
  readonly extension: string
  readonly maxFiles: number
  readonly maxBytes: number
  readonly scopeLabel: string
}): Promise<void> {
  const dir = dirname(options.file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const names = await readdir(dir)
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  let totalBytes = options.data.length
  for (const name of names) {
    if (!name.endsWith(options.extension)) continue
    const candidate = join(dir, name)
    if (candidate === options.file) continue
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      entries.push({ path: candidate, size: info.size, mtimeMs: info.mtimeMs })
      totalBytes += info.size
    } catch (error) {
      if (!isMissingFileError(error)) throw error
    }
  }
  if (entries.length + 1 > options.maxFiles || totalBytes > options.maxBytes) {
    entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
    let remainingCount = entries.length + 1
    for (const entry of entries) {
      if (remainingCount <= options.maxFiles && totalBytes <= options.maxBytes) break
      await unlinkIfPresent(entry.path)
      remainingCount -= 1
      totalBytes -= entry.size
    }
  }
  const temp = `${options.file}.${String(process.pid)}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, options.data, { mode: 0o600 })
    await rename(temp, options.file)
  } catch (error) {
    await unlinkIfPresent(temp).catch(() => { console.warn(`[avenlo-voice] unable to remove temporary ${options.scopeLabel} file`) })
    throw error
  }
}

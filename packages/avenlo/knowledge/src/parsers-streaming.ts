/**
 * Streaming plain-text line slicer and byte-budget semaphore for bounded-memory large-file reads and syncs.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/parsers-streaming
 */

import type { FileHandle } from 'node:fs/promises'
import { toAbortError } from './abort-error.ts'

/** Chunk size (64 KiB) used for incremental UTF-8 line slicing from file handles. */
export const STREAMING_CHUNK_BYTES = 64 * 1024
/** Maximum buffered characters retained for any single streamed line before truncation (256 KiB). */
export const MAX_STREAMING_LINE_CHARS = 256 * 1024
/** Default concurrent byte budget (128 MiB) enforced by {@link ByteBudgetSemaphore}. */
export const DEFAULT_BYTE_BUDGET_BYTES = 128 * 1024 * 1024
/** Default concurrent permit ceiling enforced by {@link ByteBudgetSemaphore}. */
export const DEFAULT_BYTE_BUDGET_PERMITS = 4

const STREAMING_LINE_TRUNCATED_SUFFIX = '[...truncated]'

/** Magic byte prefixes for binary formats (PDF, ZIP/OOXML, PNG, OLE, ELF) that must bypass plain-text streaming. */
export const BINARY_SIGNATURES = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // PDF
  [0x50, 0x4b, 0x03, 0x04], // ZIP and OOXML
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xd0, 0xcf, 0x11, 0xe0], // OLE
  [0x7f, 0x45, 0x4c, 0x46], // ELF
] as const

/** Resolved 1-based line coordinates and joined text content produced by streaming line slicing. */
export interface PlainTextSliceResult {
  readonly startLine: number
  readonly endLine: number
  readonly content: string
}

/** Structural contract accepted by {@link trySliceVerifiedPlainText} for verified file handles. */
export interface VerifiedSliceHandle {
  readonly handle: FileHandle
  readonly identityMatched: boolean
  readonly verifyAfterRead: () => Promise<void>
}

/**
 * Check whether decoded text contains disallowed ASCII/C1 control characters outside tab, LF, and CR.
 * @param text - Decoded text chunk to inspect.
 * @returns `true` when any disallowed control character is present.
 */
export function hasDisallowedControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/**
 * Check whether a leading byte slice begins with a UTF-16 BOM or a known binary file signature.
 * @param bytes - Leading bytes of a file buffer.
 * @returns `true` when the header indicates non-UTF-8 text or binary content.
 */
export function hasNonUtf8OrBinaryHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return true
  }
  return BINARY_SIGNATURES.some(sig => bytes.byteLength >= sig.length && sig.every((byte, idx) => bytes[idx] === byte))
}

/**
 * Truncate a UTF-16 string to at most `maxChars` code units without leaving an unpaired trailing high surrogate.
 * @param text - UTF-16 string to truncate.
 * @param maxChars - Maximum number of UTF-16 code units to retain.
 * @returns Prefix of `text` up to `maxChars` code units with any dangling trailing high surrogate removed.
 */
export function truncateUtf16Safe(text: string, maxChars: number): string {
  if (!(maxChars > 0) || text.length === 0) return ''
  let safeEnd = Math.min(text.length, Math.floor(maxChars))
  while (safeEnd > 0) {
    const lastCode = text.charCodeAt(safeEnd - 1)
    if (lastCode < 0xd800 || lastCode > 0xdbff) break
    safeEnd -= 1
  }
  return safeEnd === text.length ? text : text.slice(0, safeEnd)
}

function resolveSliceBounds(startLine?: number, endLine?: number): { readonly startLine: number; readonly endLine: number } {
  const resolvedStart = startLine === undefined ? 1 : Math.max(1, startLine)
  if (endLine !== undefined) return { startLine: resolvedStart, endLine: Math.max(resolvedStart, endLine) }
  const defaultSpan = startLine === undefined ? 199 : 49
  return { startLine: resolvedStart, endLine: resolvedStart + defaultSpan }
}

interface PlainTextStreamState {
  readonly resolvedStart: number
  readonly resolvedEnd: number
  readonly selected: string[]
  lineNumber: number
  carry: string
  lineTruncated: boolean
  pendingCr: boolean
  strippedLeadingBom: boolean
}

function appendBoundedLineText(state: PlainTextStreamState, text: string): boolean {
  if (state.lineTruncated) return true
  if (text.length === 0) return false
  const remaining = MAX_STREAMING_LINE_CHARS - state.carry.length
  if (text.length <= remaining) {
    state.carry += text
    return false
  }
  if (remaining > 0) {
    state.carry += truncateUtf16Safe(text, remaining)
  }
  state.lineTruncated = true
  return true
}

function finalizePlainTextLine(state: PlainTextStreamState, piece: string, start: number, end: number): void {
  state.lineNumber += 1
  if (state.lineNumber >= state.resolvedStart && state.lineNumber <= state.resolvedEnd) {
    if (!state.lineTruncated) {
      if (end === start) {
        state.pendingCr = false
      } else {
        if (state.pendingCr) {
          appendBoundedLineText(state, '\r')
          state.pendingCr = false
        }
        const contentEnd = piece.charCodeAt(end - 1) === 0x0d ? end - 1 : end
        if (contentEnd > start) {
          appendBoundedLineText(state, piece.slice(start, contentEnd))
        }
      }
    }
    state.selected.push(state.lineTruncated ? `${state.carry}${STREAMING_LINE_TRUNCATED_SUFFIX}` : state.carry)
  }
  state.carry = ''
  state.lineTruncated = false
  state.pendingCr = false
}

function consumePlainTextPiece(state: PlainTextStreamState, rawPiece: string): 'continue' | 'done' | 'fallback' {
  let piece = rawPiece
  if (!state.strippedLeadingBom && piece.length > 0) {
    state.strippedLeadingBom = true
    if (piece.startsWith('\uFEFF')) piece = piece.slice(1)
  }
  if (hasDisallowedControlChar(piece)) return 'fallback'

  let pos = 0
  while (pos < piece.length) {
    const lf = piece.indexOf('\n', pos)
    if (lf === -1) break
    finalizePlainTextLine(state, piece, pos, lf)
    pos = lf + 1
    if (state.lineNumber >= state.resolvedEnd) return 'done'
  }

  const nextLine = state.lineNumber + 1
  if (pos < piece.length && nextLine >= state.resolvedStart && nextLine <= state.resolvedEnd && !state.lineTruncated) {
    if (state.pendingCr) {
      appendBoundedLineText(state, '\r')
      state.pendingCr = false
    }
    if (piece.charCodeAt(piece.length - 1) === 0x0d) {
      const truncated = appendBoundedLineText(state, piece.slice(pos, piece.length - 1))
      if (!truncated) state.pendingCr = true
    } else {
      appendBoundedLineText(state, piece.slice(pos))
    }
  }
  return 'continue'
}

async function readHandleChunk(
  handle: FileHandle,
  buffer: Uint8Array,
  offset: number,
  totalSize: number,
  minNeeded: number,
  signal?: AbortSignal,
): Promise<number | null> {
  let filled = 0
  const targetRead = Math.min(buffer.byteLength, totalSize - offset)
  while (filled < minNeeded) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, filled, targetRead - filled, offset + filled)
    if (bytesRead === 0) return null
    filled += bytesRead
  }
  return filled
}

function flushPlainTextTail(state: PlainTextStreamState, decoder: TextDecoder, signal?: AbortSignal): boolean {
  signal?.throwIfAborted()
  let tail: string
  try {
    tail = decoder.decode()
  } catch {
    return false
  }
  if (tail.length > 0) {
    const tailStatus = consumePlainTextPiece(state, tail)
    if (tailStatus === 'fallback') return false
    if (tailStatus === 'done') return true
  }
  state.lineNumber += 1
  if (state.lineNumber >= state.resolvedStart && state.lineNumber <= state.resolvedEnd) {
    state.selected.push(state.lineTruncated ? `${state.carry}${STREAMING_LINE_TRUNCATED_SUFFIX}` : state.carry)
  }
  return true
}

/**
 * Stream-slice a 1-based inclusive line range directly from an open UTF-8 file handle in 64 KiB chunks.
 * Stops reading immediately after `endLine` completes, skips non-requested lines in O(1) memory, and caps
 * any single streamed line at {@link MAX_STREAMING_LINE_CHARS}. Returns `null` for non-UTF-8/UTF-16/binary files
 * so callers can fall back cleanly to full-file decoding.
 * @param handle - Open read-only file handle positioned independently via explicit offsets.
 * @param totalSize - Expected file byte length from verified stat metadata.
 * @param startLine - Optional 1-based start line (defaults to `1`).
 * @param endLine - Optional 1-based inclusive end line (defaults to `startLine + 199` or `startLine + 49`).
 * @param signal - Optional cancellation signal checked before every chunk read.
 * @returns Resolved slice matching `readDocumentSlice`, or `null` when full-file fallback is required.
 */
export async function slicePlainTextHandle(
  handle: FileHandle,
  totalSize: number,
  startLine?: number,
  endLine?: number,
  signal?: AbortSignal,
): Promise<PlainTextSliceResult | null> {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) return null
  const { startLine: resolvedStart, endLine: resolvedEnd } = resolveSliceBounds(startLine, endLine)
  if (totalSize === 0) {
    return { startLine: resolvedStart, endLine: Math.min(resolvedEnd, 1), content: '' }
  }

  const buffer = new Uint8Array(Math.min(STREAMING_CHUNK_BYTES, totalSize))
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const state: PlainTextStreamState = {
    resolvedStart,
    resolvedEnd,
    selected: [],
    lineNumber: 0,
    carry: '',
    lineTruncated: false,
    pendingCr: false,
    strippedLeadingBom: false,
  }
  let offset = 0
  let done = false
  let checkedHeader = false

  while (offset < totalSize && !done) {
    signal?.throwIfAborted()
    const targetRead = Math.min(buffer.byteLength, totalSize - offset)
    const filled = await readHandleChunk(handle, buffer, offset, totalSize, checkedHeader ? 1 : Math.min(5, targetRead), signal)
    if (filled === null) return null
    const chunk = buffer.subarray(0, filled)
    offset += filled

    if (!checkedHeader) {
      checkedHeader = true
      if (hasNonUtf8OrBinaryHeader(chunk)) return null
    }
    let decoded: string
    try {
      decoded = decoder.decode(chunk, { stream: true })
    } catch {
      return null
    }
    const status = consumePlainTextPiece(state, decoded)
    if (status === 'fallback') return null
    if (status === 'done') done = true
  }

  if (!done && !flushPlainTextTail(state, decoder, signal)) return null
  return { startLine: resolvedStart, endLine: Math.min(resolvedEnd, state.lineNumber), content: state.selected.join('\n') }
}

/**
 * Attempt to read a plain-text line slice from a verified original handle when inode identity matches,
 * always closing the file handle before returning or throwing.
 * @param openHandle - Factory opening a verified original handle.
 * @param totalSize - Expected byte size of the stored original.
 * @param startLine - Optional 1-based start line.
 * @param endLine - Optional 1-based inclusive end line.
 * @param signal - Optional cancellation signal.
 * @returns Sliced text result, or `null` when full-file fallback is required.
 */
export async function trySliceVerifiedPlainText(
  openHandle: () => Promise<VerifiedSliceHandle>,
  totalSize: number,
  startLine?: number,
  endLine?: number,
  signal?: AbortSignal,
): Promise<PlainTextSliceResult | null> {
  const opened = await openHandle()
  try {
    if (!opened.identityMatched) return null
    const sliced = await slicePlainTextHandle(opened.handle, totalSize, startLine, endLine, signal)
    if (sliced === null) return null
    await opened.verifyAfterRead()
    return sliced
  } finally {
    await opened.handle.close()
  }
}

interface BudgetWaiter {
  readonly bytes: number
  readonly resolve: (release: () => void) => void
  readonly reject: (reason: unknown) => void
  readonly cleanupAbort?: () => void
}

/**
 * Byte-budgeted concurrency semaphore bounding both active task count and cumulative in-flight byte weight.
 * Always grants a single task when idle (`inFlight === 0`) so files exceeding `maxBytes` never deadlock.
 */
export class ByteBudgetSemaphore {
  readonly maxBytes: number
  readonly maxPermits: number
  private usedBytes = 0
  private inFlight = 0
  private readonly queue: BudgetWaiter[] = []

  /**
   * @param maxBytes - Maximum cumulative concurrent byte budget (defaults to 128 MiB).
   * @param maxPermits - Maximum concurrent permits (defaults to 4).
   */
  constructor(maxBytes = DEFAULT_BYTE_BUDGET_BYTES, maxPermits = DEFAULT_BYTE_BUDGET_PERMITS) {
    this.maxBytes = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : DEFAULT_BYTE_BUDGET_BYTES
    this.maxPermits = Number.isFinite(maxPermits) ? Math.max(1, Math.floor(maxPermits)) : DEFAULT_BYTE_BUDGET_PERMITS
  }

  /** @returns Currently reserved bytes across all in-flight tasks. */
  get allocatedBytes(): number { return this.usedBytes }

  /** @returns Number of currently active permits. */
  get inFlightCount(): number { return this.inFlight }

  private canGrant(requestedBytes: number): boolean {
    if (this.inFlight >= this.maxPermits) return false
    if (this.inFlight === 0) return true
    return this.usedBytes + requestedBytes <= this.maxBytes
  }

  private createRelease(requestedBytes: number): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.inFlight -= 1
      this.usedBytes -= requestedBytes
      this.drainQueue()
    }
  }

  private drainQueue(): void {
    while (this.queue.length > 0) {
      const next = this.queue[0]
      if (next === undefined || !this.canGrant(next.bytes)) return
      this.queue.shift()
      next.cleanupAbort?.()
      this.inFlight += 1
      this.usedBytes += next.bytes
      next.resolve(this.createRelease(next.bytes))
    }
  }

  /**
   * Acquire a byte-budgeted permit, waiting in FIFO order until capacity is available.
   * @param bytes - Estimated byte weight of the work item.
   * @param signal - Optional cancellation signal aborting a queued wait cleanly.
   * @returns Idempotent release callback that must be invoked in a `finally` block.
   */
  acquire(bytes: number, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isFinite(bytes) || bytes < 0) {
      return Promise.reject(
        /* plain-error: invalid byte budget */ new RangeError(`ByteBudgetSemaphore.acquire requires a finite non-negative byte count, got ${String(bytes)}`),
      )
    }
    if (signal?.aborted === true) {
      return Promise.reject(toAbortError(signal))
    }
    const requested = Math.floor(bytes)
    if (this.queue.length === 0 && this.canGrant(requested)) {
      this.inFlight += 1
      this.usedBytes += requested
      return Promise.resolve(this.createRelease(requested))
    }

    return new Promise<() => void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.queue.indexOf(waiter)
        if (idx !== -1) this.queue.splice(idx, 1)
        this.drainQueue()
        reject(toAbortError(signal))
      }
      const cleanupAbort = signal === undefined
        ? undefined
        : (): void => { signal.removeEventListener('abort', onAbort) }
      const waiter: BudgetWaiter = {
        bytes: requested,
        resolve,
        reject,
        ...(cleanupAbort === undefined ? {} : { cleanupAbort }),
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(waiter)
    })
  }

  /**
   * Execute an async task while holding a byte-budgeted permit, always releasing on completion or error.
   * @param bytes - Estimated byte weight of the task.
   * @param task - Async operation to run under the acquired permit.
   * @param signal - Optional cancellation signal checked before acquisition.
   * @returns Result resolved by `task`.
   */
  async run<T>(bytes: number, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(bytes, signal)
    try {
      return await task()
    } finally {
      release()
    }
  }
}

/**
 * Run an async worker across `items` constrained by a {@link ByteBudgetSemaphore}, preserving deterministic
 * input order and settling all in-flight tasks before rethrowing the lowest-index failure.
 * @param items - Ordered work items.
 * @param semaphore - Byte-budget semaphore governing concurrent memory weight and permit count.
 * @param getBytes - Estimator returning the byte weight for each work item.
 * @param signal - Optional cancellation signal checked before each task start.
 * @param worker - Async worker transforming one item.
 * @returns Results matching the exact order of `items`.
 */
export async function mapWithByteBudget<T, R>(
  items: readonly T[],
  semaphore: ByteBudgetSemaphore,
  getBytes: (item: T) => number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const failures = new Array<unknown>(items.length)
  const failed = new Uint8Array(items.length)
  const failureState = { hasFailure: false }
  let nextIndex = 0
  const workerCount = Math.min(semaphore.maxPermits, items.length)

  await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (!failureState.hasFailure) {
      const idx = nextIndex
      if (idx >= items.length) return
      nextIndex += 1
      const item = items[idx]
      if (item === undefined) continue
      try {
        signal?.throwIfAborted()
        results[idx] = await semaphore.run(getBytes(item), () => worker(item), signal)
      } catch (error) {
        failureState.hasFailure = true
        failed[idx] = 1
        failures[idx] = error
        return
      }
    }
  }))

  for (let idx = 0; idx < failed.length; idx += 1) {
    if (failed[idx] === 1) throw failures[idx]
  }
  signal?.throwIfAborted()
  return results
}

/**
 * Shared cooperative worker-task cancellation primitives using a 4-byte `SharedArrayBuffer` slot.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/shared/abort
 */

/** Byte size of the cooperative cancellation `Int32Array` backing buffer. */
export const ABORT_FLAG_BYTES = Int32Array.BYTES_PER_ELEMENT

/** Raised inside a SQLite worker task when its caller signals cooperative cancellation via `SharedArrayBuffer`. */
export class WorkerTaskAbortedError extends Error {
  constructor(message = 'knowledge: SQLite 工作线程任务已取消。', options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkerTaskAbortedError'
  }
}

/**
 * Throw {@link WorkerTaskAbortedError} when the shared 4-byte cancellation slot is non-zero.
 * @param cancelBuffer - Optional `SharedArrayBuffer` shared between Host and worker thread.
 */
export function throwIfWorkerAborted(cancelBuffer?: SharedArrayBuffer): void {
  if (cancelBuffer !== undefined && Atomics.load(new Int32Array(cancelBuffer), 0) !== 0) {
    throw new WorkerTaskAbortedError()
  }
}

/**
 * Throw {@link WorkerTaskAbortedError} when an already-constructed cancellation view is non-zero.
 * @param cancelView - Optional `Int32Array` backing view over the shared 4-byte cancellation slot.
 */
export function throwIfCancelledView(cancelView?: Int32Array): void {
  if (cancelView !== undefined && Atomics.load(cancelView, 0) !== 0) {
    throw new WorkerTaskAbortedError()
  }
}

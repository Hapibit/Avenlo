/** Per-scope turn execution context carrying monotonic generation and cancellation signals. */
export interface ScopeTurnContext {
  readonly scopeKey: string
  readonly generation: number
  readonly signal: AbortSignal
  readonly isSuperseded: () => boolean
}

interface PendingTurn {
  readonly gen: number
  readonly run: (ctx: ScopeTurnContext) => Promise<unknown>
  readonly onSupersededBeforeStart: () => unknown
  readonly onCancelledBeforeStart: (() => unknown) | undefined
  readonly resolve: (value: unknown) => void
  readonly reject: (reason?: unknown) => void
}

interface ScopeLaneState {
  generation: number
  cancelledBeforeGen: number
  active: boolean
  activeController: AbortController | null
  activeSuperseded: boolean
  pending: PendingTurn | null
}

/**
 * Per-`scopeKey` serial execution queue with superseded-turn and scope-wide cancellation.
 * Guarantees rapid follow-up batches in the same DM/group execute strictly in order while
 * cancelling stale in-flight work before outbound send and draining cancelled queued turns,
 * without blocking or cancelling unrelated scopes.
 */
export class ScopeTurnQueue {
  readonly #lanes = new Map<string, ScopeLaneState>()
  #disposed = false

  /** Number of currently tracked scope lanes with queued or active work. */
  get activeScopeCount(): number {
    return this.#lanes.size
  }

  /** Enqueue work on `scopeKey`, superseding any stale in-flight work for that same scope.
   * @param scopeKey - Partition key (`owner_main`, `social_dm:*`, or `social_group:*`).
   * @param run - Async turn handler executed serially once prior work in this scope unwinds.
   * @param onSupersededBeforeStart - Handler invoked if an even newer turn arrives before `run` begins.
   * @param onCancelledBeforeStart - Optional handler invoked if `cancelScope`/`cancelAll` fired before `run` began.
   * @returns Outcome from `run`, `onSupersededBeforeStart`, or `onCancelledBeforeStart`.
   */
  enqueue<T>(
    scopeKey: string,
    run: (ctx: ScopeTurnContext) => Promise<T>,
    onSupersededBeforeStart: () => T | Promise<T>,
    onCancelledBeforeStart?: () => T | Promise<T>,
  ): Promise<T> {
    if (this.#disposed) {
      const disposedController = new AbortController()
      disposedController.abort(new Error('ScopeTurnQueue disposed'))
      return run({
        scopeKey,
        generation: 0,
        signal: disposedController.signal,
        isSuperseded: () => false,
      })
    }

    let lane = this.#lanes.get(scopeKey)
    if (!lane) {
      lane = {
        generation: 0,
        cancelledBeforeGen: 0,
        active: false,
        activeController: null,
        activeSuperseded: false,
        pending: null,
      }
      this.#lanes.set(scopeKey, lane)
    }

    lane.generation += 1
    const myGen = lane.generation
    const displaced = lane.pending
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    lane.pending = {
      gen: myGen,
      run,
      onSupersededBeforeStart,
      onCancelledBeforeStart,
      resolve: (value: unknown) => {
        resolve(value as T | PromiseLike<T>)
      },
      reject,
    }
    if (displaced !== null) {
      this.#settleSuperseded(displaced)
    }
    if (lane.activeController && !lane.activeController.signal.aborted) {
      lane.activeSuperseded = true
      lane.activeController.abort(new Error('TURN_SUPERSEDED'))
    }
    if (!lane.active) {
      void this.#pumpLane(scopeKey, lane)
    }
    return promise
  }

  #settleSuperseded(turn: PendingTurn): void {
    Promise.resolve()
      .then(() => turn.onSupersededBeforeStart())
      .then(turn.resolve, turn.reject)
  }

  #settleCancelled(scopeKey: string, turn: PendingTurn, reason: Error): void {
    if (turn.onCancelledBeforeStart) {
      const onCancelled = turn.onCancelledBeforeStart
      Promise.resolve()
        .then(() => onCancelled())
        .then(turn.resolve, turn.reject)
      return
    }
    const cancelledController = new AbortController()
    cancelledController.abort(reason)
    Promise.resolve()
      .then(() => turn.run({
        scopeKey,
        generation: turn.gen,
        signal: cancelledController.signal,
        isSuperseded: () => false,
      }))
      .then(turn.resolve, turn.reject)
  }

  #cancelLane(scopeKey: string, lane: ScopeLaneState, reason: Error): void {
    lane.cancelledBeforeGen = Math.max(lane.cancelledBeforeGen, lane.generation)
    const cancelled = lane.pending
    lane.pending = null
    if (lane.activeController && !lane.activeController.signal.aborted) {
      lane.activeController.abort(reason)
    }
    if (cancelled !== null) {
      this.#settleCancelled(scopeKey, cancelled, reason)
    }
  }

  async #pumpLane(scopeKey: string, lane: ScopeLaneState): Promise<void> {
    lane.active = true
    try {
      while (lane.pending !== null) {
        const next = lane.pending
        lane.pending = null
        if (this.#disposed) {
          this.#settleCancelled(scopeKey, next, new Error('ScopeTurnQueue disposed'))
          continue
        }
        if (next.gen <= lane.cancelledBeforeGen) {
          this.#settleCancelled(scopeKey, next, new Error('SCOPE_TURN_CANCELLED'))
          continue
        }
        if (lane.generation !== next.gen) {
          this.#settleSuperseded(next)
          continue
        }
        const controller = new AbortController()
        lane.activeController = controller
        lane.activeSuperseded = false
        try {
          const value = await next.run({
            scopeKey,
            generation: next.gen,
            signal: controller.signal,
            isSuperseded: () => lane.generation !== next.gen || lane.activeSuperseded,
          })
          next.resolve(value)
        } catch (err) {
          next.reject(err)
        } finally {
          if (lane.activeController === controller) {
            lane.activeController = null
            lane.activeSuperseded = false
          }
        }
      }
    } finally {
      lane.active = false
      if (this.#lanes.get(scopeKey) === lane && lane.pending === null && lane.activeController === null) {
        this.#lanes.delete(scopeKey)
      }
    }
  }

  /** Abort active and cancel all currently queued turns in one specific `scopeKey`.
   * @param scopeKey - Target scope key to cancel.
   * @param reason - Cancellation error reason.
   */
  cancelScope(scopeKey: string, reason = new Error('SCOPE_TURN_CANCELLED')): void {
    const lane = this.#lanes.get(scopeKey)
    if (!lane) return
    this.#cancelLane(scopeKey, lane, reason)
  }

  /** Abort all active and cancel all currently queued turns across every scope (e.g., Panic Silent).
   * @param reason - Cancellation error reason.
   */
  cancelAll(reason = new Error('PANIC_SILENT_ACTIVE')): void {
    for (const [scopeKey, lane] of Array.from(this.#lanes)) {
      this.#cancelLane(scopeKey, lane, reason)
    }
  }

  /** Dispose the queue and abort all active turns. */
  dispose(): void {
    this.#disposed = true
    this.cancelAll(new Error('ScopeTurnQueue disposed'))
    this.#lanes.clear()
  }
}

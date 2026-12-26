/** Per-scope turn execution context carrying monotonic generation and cancellation signals. */
export interface ScopeTurnContext {
  readonly scopeKey: string
  readonly generation: number
  readonly signal: AbortSignal
  readonly isSuperseded: () => boolean
}

interface ScopeLaneState {
  generation: number
  cancelledBeforeGen: number
  tail: Promise<void>
  activeController: AbortController | null
  activeSuperseded: boolean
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
        tail: Promise.resolve(),
        activeController: null,
        activeSuperseded: false,
      }
      this.#lanes.set(scopeKey, lane)
    }

    lane.generation += 1
    const myGen = lane.generation
    if (lane.activeController && !lane.activeController.signal.aborted) {
      lane.activeSuperseded = true
      lane.activeController.abort(new Error('TURN_SUPERSEDED'))
    }

    const activeLane = lane
    const prevTail = activeLane.tail
    const resultPromise = prevTail.then(async (): Promise<T> => {
      if (this.#disposed) {
        const disposedController = new AbortController()
        disposedController.abort(new Error('ScopeTurnQueue disposed'))
        return run({
          scopeKey,
          generation: myGen,
          signal: disposedController.signal,
          isSuperseded: () => false,
        })
      }
      if (myGen <= activeLane.cancelledBeforeGen) {
        if (onCancelledBeforeStart) return onCancelledBeforeStart()
        const cancelledController = new AbortController()
        cancelledController.abort(new Error('SCOPE_TURN_CANCELLED'))
        return run({
          scopeKey,
          generation: myGen,
          signal: cancelledController.signal,
          isSuperseded: () => false,
        })
      }
      if (activeLane.generation !== myGen) {
        return onSupersededBeforeStart()
      }
      const controller = new AbortController()
      activeLane.activeController = controller
      activeLane.activeSuperseded = false
      try {
        return await run({
          scopeKey,
          generation: myGen,
          signal: controller.signal,
          isSuperseded: () => activeLane.generation !== myGen || activeLane.activeSuperseded,
        })
      } finally {
        if (activeLane.activeController === controller) {
          activeLane.activeController = null
          activeLane.activeSuperseded = false
        }
      }
    })

    const nextTail = resultPromise.then(() => undefined, () => undefined)
    activeLane.tail = nextTail
    void nextTail.then(() => {
      if (this.#lanes.get(scopeKey) === activeLane && activeLane.tail === nextTail && activeLane.activeController === null) {
        this.#lanes.delete(scopeKey)
      }
    })
    return resultPromise
  }

  /** Abort active and cancel all currently queued turns in one specific `scopeKey`.
   * @param scopeKey - Target scope key to cancel.
   * @param reason - Cancellation error reason.
   */
  cancelScope(scopeKey: string, reason = new Error('SCOPE_TURN_CANCELLED')): void {
    const lane = this.#lanes.get(scopeKey)
    if (!lane) return
    lane.cancelledBeforeGen = Math.max(lane.cancelledBeforeGen, lane.generation)
    if (lane.activeController && !lane.activeController.signal.aborted) {
      lane.activeController.abort(reason)
    }
  }

  /** Abort all active and cancel all currently queued turns across every scope (e.g., Panic Silent).
   * @param reason - Cancellation error reason.
   */
  cancelAll(reason = new Error('PANIC_SILENT_ACTIVE')): void {
    for (const lane of this.#lanes.values()) {
      lane.cancelledBeforeGen = Math.max(lane.cancelledBeforeGen, lane.generation)
      if (lane.activeController && !lane.activeController.signal.aborted) {
        lane.activeController.abort(reason)
      }
    }
  }

  /** Dispose the queue and abort all active turns. */
  dispose(): void {
    this.#disposed = true
    this.cancelAll(new Error('ScopeTurnQueue disposed'))
    this.#lanes.clear()
  }
}

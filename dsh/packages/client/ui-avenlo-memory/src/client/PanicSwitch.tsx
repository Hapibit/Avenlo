/** Global silence coordinator for companion silence, voice teardown, observation revocation, and pet hiding. */

/** CustomEvent name dispatched by shortcuts or capsule controls to toggle global silence. */
export const PANIC_TOGGLE_EVENT = 'avenlo:panic-toggle'
/** Transient pet-visibility window event (does not mutate persistent `pet.json`). */
export const PANIC_HIDE_PET_EVENT = 'avenlo:panic-hide-pet'
/** Internal non-enumerable handshake symbol carrying the toggle result promise on `PANIC_TOGGLE_EVENT`. */
export const PANIC_TOGGLE_RESULT_SYMBOL = Symbol.for('avenlo.panicToggleResult')

/** Reactive state snapshot exposed by {@link PanicController}. */
export interface PanicState {
  readonly muted: boolean
  readonly pending: boolean
}

/** Global silence coordinator binding keyboard shortcut, capsule toggle, and backend Hosts. */
export interface PanicController {
  getState(): PanicState
  subscribe(listener: () => void): () => void
  syncMuted(muted: boolean, options?: { readonly syncPetHide?: boolean }): void
  toggle(nextMuted?: boolean): Promise<boolean>
  dispose(): void
}

/**
 * Dispatch an incoming `PANIC_TOGGLE_EVENT` to {@link PanicController} and attach its completion promise
 * on the event via {@link PANIC_TOGGLE_RESULT_SYMBOL} without mutating `event.detail`.
 * @param event - Window custom event carrying optional `{ muted?: boolean }` detail.
 * @param controller - Active panic silence coordinator.
 */
export function handlePanicToggleEvent(event: Event, controller: PanicController): void {
  const custom = event as CustomEvent<{ muted?: unknown } | null | undefined>
  const rawMuted = custom.detail !== null && typeof custom.detail === 'object' ? custom.detail.muted : undefined
  const muted = typeof rawMuted === 'boolean' ? rawMuted : undefined
  Reflect.set(event, PANIC_TOGGLE_RESULT_SYMBOL, controller.toggle(muted))
  event.preventDefault()
}

function dispatchPetHide(hidden: boolean): void {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(PANIC_HIDE_PET_EVENT, { detail: { hidden } }))
}

/**
 * Create the global silence controller with atomic rollback when muting downstream services fails.
 * @param deps - Downstream silence hooks (`setCompanionSilent`, `stopAllVoice`, `revokeAllObservation`).
 * @returns Stateful controller compatible with `useSyncExternalStore`.
 */
export function createPanicController(deps: {
  readonly initialMuted?: boolean | undefined
  readonly setCompanionSilent?: ((silent: boolean, signal: AbortSignal) => Promise<void>) | undefined
  readonly stopAllVoice?: ((signal: AbortSignal) => Promise<void>) | undefined
  readonly revokeAllObservation?: ((signal: AbortSignal) => Promise<void>) | undefined
}): PanicController {
  let state: PanicState = { muted: Boolean(deps.initialMuted), pending: false }
  const listeners = new Set<() => void>()
  let opController: AbortController | null = null
  let disposed = false

  const emit = (): void => {
    for (const listener of listeners) listener()
  }
  const update = (patch: Partial<PanicState>): void => {
    if (disposed) return
    state = { ...state, ...patch }
    emit()
  }
  const isCancelled = (signal: AbortSignal): boolean => signal.aborted || disposed

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    syncMuted: (muted, options) => {
      if (disposed) return
      if (state.muted !== muted) {
        state = { ...state, muted }
        emit()
      }
      if (options?.syncPetHide === true) dispatchPetHide(muted)
    },
    toggle: async (nextMuted) => {
      if (disposed) return false
      const target = nextMuted ?? !state.muted
      opController?.abort()
      const controller = new AbortController()
      opController = controller
      const prevMuted = state.muted
      update({ pending: true, muted: target })

      if (target) {
        dispatchPetHide(true)
        const settled = await Promise.allSettled([
          deps.setCompanionSilent?.(true, controller.signal) ?? Promise.resolve(),
          deps.stopAllVoice?.(controller.signal) ?? Promise.resolve(),
          deps.revokeAllObservation?.(controller.signal) ?? Promise.resolve(),
        ])
        if (isCancelled(controller.signal)) return false
        const failed = settled.some(item => item.status === 'rejected')
        if (failed) {
          let rollbackSucceeded = true
          if (settled[0].status === 'fulfilled' && !prevMuted) {
            try {
              await deps.setCompanionSilent?.(false, controller.signal)
            } catch {
              rollbackSucceeded = false
            }
          } else if (settled[0].status === 'rejected') {
            rollbackSucceeded = !prevMuted
          }
          if (isCancelled(controller.signal)) return false
          const restoredMuted = prevMuted || !rollbackSucceeded
          if (!restoredMuted) dispatchPetHide(false)
          update({ pending: false, muted: restoredMuted })
          return false
        }
        update({ pending: false, muted: true })
        return true
      }

      try {
        await deps.setCompanionSilent?.(false, controller.signal)
        if (isCancelled(controller.signal)) return false
        dispatchPetHide(false)
        update({ pending: false, muted: false })
        return true
      } catch {
        if (isCancelled(controller.signal)) return false
        update({ pending: false, muted: prevMuted })
        return false
      }
    },
    dispose: () => {
      disposed = true
      opController?.abort()
      opController = null
      listeners.clear()
    },
  }
}

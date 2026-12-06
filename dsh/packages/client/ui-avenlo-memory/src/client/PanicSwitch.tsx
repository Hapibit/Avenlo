/** Global silent / panic switch coordinator & footer control. */
import { useCallback, useSyncExternalStore } from 'react'
import type { MemoryKey } from './locales.ts'
import css from './PanicSwitch.module.css'

/** Browser event emitted to request toggling global silence from external surfaces (e.g. pet menu). */
export const PANIC_TOGGLE_EVENT = 'avenlo:panic-toggle'
/** Browser event instructing pet renderers to apply or lift transient hiding without writing `pet.json`. */
export const PANIC_HIDE_PET_EVENT = 'avenlo:panic-hide-pet'

/** Shared snapshot of global silence, transient status toast, and persistent failure alert. */
export interface PanicState {
  muted: boolean
  toast: MemoryKey | null
  alert?: {
    readonly key: MemoryKey
    readonly targetMuted: boolean
  } | null
}

/** Coordinator decoupling sidebar UI and global hotkeys/events from external domain dependencies. */
export interface PanicController {
  getState(): PanicState
  subscribe(listener: () => void): () => void
  syncMuted(muted: boolean, options?: { syncPetHide?: boolean }): void
  toggle(targetMuted?: boolean): Promise<boolean>
  dismissAlert?(): void
  retryAlert?(): Promise<boolean>
  dispose(): void
}

/**
 * Create one global panic controller coordinating companion silence, live voice teardown,
 * computer observation revocation, and transient pet hiding without mutating durable pet toggles.
 * @param deps - Optional initial state and cross-domain callbacks discovered from live client Context.
 * @returns Stateful controller with hydration sync, toggle, subscription, and timer cleanup.
 */
export function createPanicController(deps: {
  initialMuted?: boolean
  setCompanionSilent?: (silent: boolean, signal: AbortSignal) => Promise<void>
  stopAllVoice?: () => Promise<void>
  revokeAllObservation?: (signal: AbortSignal) => Promise<void>
  onPetHideChange?: (hidden: boolean) => void
}): PanicController {
  let state: PanicState = { muted: Boolean(deps.initialMuted), toast: null, alert: null }
  const listeners = new Set<() => void>()
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  let inflight: AbortController | undefined
  let disposed = false
  const isCancelled = (signal: AbortSignal): boolean => signal.aborted || disposed

  const emit = () => {
    for (const listener of [...listeners]) listener()
  }

  const clearToastTimer = () => {
    if (toastTimer !== undefined) {
      clearTimeout(toastTimer)
      toastTimer = undefined
    }
  }

  const showToast = (key: MemoryKey) => {
    clearToastTimer()
    state = { ...state, toast: key, alert: null }
    emit()
    toastTimer = setTimeout(() => {
      toastTimer = undefined
      if (disposed) return
      state = { ...state, toast: null }
      emit()
    }, 1500)
  }

  const showPersistentAlert = (key: MemoryKey, targetMuted: boolean) => {
    clearToastTimer()
    state = { ...state, toast: null, alert: { key, targetMuted } }
    emit()
  }

  const dispatchPetHide = (hidden: boolean) => {
    deps.onPetHideChange?.(hidden)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(PANIC_HIDE_PET_EVENT, { detail: { hidden } }))
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    syncMuted(muted, options) {
      if (disposed) return
      const nextMuted = muted
      if (state.muted !== nextMuted) {
        state = { ...state, muted: nextMuted }
        emit()
      }
      if (options?.syncPetHide === true) {
        dispatchPetHide(nextMuted)
      }
    },
    async toggle(targetMuted) {
      if (disposed) return state.muted
      const nextMuted = targetMuted ?? !state.muted
      inflight?.abort()
      const controller = new AbortController()
      inflight = controller
      state = { ...state, muted: nextMuted, alert: null }
      emit()

      if (nextMuted) {
        dispatchPetHide(true)
        const settled = await Promise.allSettled([
          deps.setCompanionSilent?.(true, controller.signal) ?? Promise.resolve(),
          deps.stopAllVoice?.() ?? Promise.resolve(),
          deps.revokeAllObservation?.(controller.signal) ?? Promise.resolve(),
        ])
        if (controller.signal.aborted) return state.muted
        if (settled.some(item => item.status === 'rejected')) {
          const companionOk = settled[0].status === 'fulfilled'
          let rollbackOk = !companionOk
          if (companionOk) {
            try {
              await deps.setCompanionSilent?.(false, controller.signal)
              rollbackOk = true
            } catch {
              rollbackOk = false
            }
          }
          if (isCancelled(controller.signal)) return state.muted
          if (rollbackOk) {
            dispatchPetHide(false)
            state = { ...state, muted: false }
            emit()
            showPersistentAlert('panicToastPartialFailed', true)
            return false
          }
          state = { ...state, muted: true }
          emit()
          showPersistentAlert('panicToastPartialFailed', true)
          return true
        }
        showToast('panicToastOn')
      } else {
        dispatchPetHide(false)
        const settled = await Promise.allSettled([
          deps.setCompanionSilent?.(false, controller.signal) ?? Promise.resolve(),
        ])
        if (controller.signal.aborted) return state.muted
        if (settled.some(item => item.status === 'rejected')) {
          dispatchPetHide(true)
          state = { ...state, muted: true }
          emit()
          showPersistentAlert('panicToastPartialFailed', false)
          return true
        }
        showToast('panicToastOff')
      }
      return nextMuted
    },
    dismissAlert() {
      if (disposed || state.alert == null) return
      state = { ...state, alert: null }
      emit()
    },
    async retryAlert() {
      const activeAlert = state.alert
      if (disposed || activeAlert == null) return state.muted
      return this.toggle(activeAlert.targetMuted)
    },
    dispose() {
      disposed = true
      clearToastTimer()
      inflight?.abort()
      listeners.clear()
    },
  }
}

/**
 * Sidebar footer action rendering the persistent mute state pill, transient toast, and persistent failure alert.
 * @param props - Footer width flag, localization lookup, and controller reference.
 * @returns Accessible global silence button, status toast, and actionable error alert.
 */
export function PanicSwitch({ wide, t, controller }: {
  wide?: boolean
  t: (key: MemoryKey) => string
  controller: PanicController
}) {
  const subscribe = useCallback((listener: () => void) => controller.subscribe(listener), [controller])
  const getSnapshot = useCallback(() => controller.getState(), [controller])
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const label = snap.muted ? t('panicMuted') : t('panicMute')
  const alert = snap.alert ?? null
  return <div className={css.wrap}>
    <button
      type="button"
      className={css.button}
      data-muted={snap.muted ? 'true' : 'false'}
      aria-pressed={snap.muted}
      aria-label={label}
      title={label}
      onClick={() => { void controller.toggle() }}
    >
      <span className={css.dot} aria-hidden="true" />
      {wide !== false && <span>{label}</span>}
    </button>
    {snap.toast !== null && <div className={css.toast} role="status">{t(snap.toast)}</div>}
    {alert !== null && (
      <div className={css.alertBar} role="alert">
        <span>{t(alert.key)}</span>
        <div className={css.alertActions}>
          <button
            type="button"
            className={css.alertAction}
            onClick={() => {
              if (controller.retryAlert !== undefined) {
                void controller.retryAlert()
              } else {
                void controller.toggle(alert.targetMuted)
              }
            }}
          >
            {t('retry')}
          </button>
          <button
            type="button"
            className={css.alertAction}
            onClick={() => { controller.dismissAlert?.() }}
          >
            {t('close')}
          </button>
        </div>
      </div>
    )}
  </div>
}

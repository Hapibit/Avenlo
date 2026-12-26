/**
 * Background low-memory hygiene controller for the primary Electron window.
 *
 * Ensures Chromium background throttling stays active when the window is hidden
 * or minimized and schedules a single `.unref()`ed non-destructive V8 code-cache
 * trim per background cycle, without ever touching auth state, cookies, or web storage.
 */

/** Default idle delay (ms) after hiding/minimizing before trimming code caches. */
export const DEFAULT_IDLE_TRIM_DELAY_MS = 45_000

/** Subset of Electron's `ClearCodeCachesOptions` passed to `session.clearCodeCaches`. */
export interface DesktopClearCodeCachesOptions {
  readonly urls?: string[]
}

/** Reason for requesting Host worker hibernation (`avenloObservation/hibernate`). */
export type DesktopHibernateReason = 'hidden-or-minimized' | 'idle' | 'lock-screen' | 'suspend'

/** Minimal typed Electron window/session hooks required by {@link DesktopMemoryHygieneController}. */
export interface DesktopMemoryHygieneHooks {
  /** Enable or disable Chromium background throttling on the primary `webContents`. */
  readonly setBackgroundThrottling: (allowed: boolean) => void
  /** Best-effort non-destructive V8 code-cache trim on the renderer session. */
  readonly clearCodeCaches: (options: DesktopClearCodeCachesOptions) => Promise<void> | void
  /** Optional best-effort Host worker hibernation signal (e.g. `avenloObservation/hibernate`). */
  readonly hibernateHost?: (reason: DesktopHibernateReason) => Promise<void> | void
  /** Optional predicate returning true while Skydive / realtime voice work requires full background speed. */
  readonly isBackgroundWorkActive?: () => boolean
  /** Whether the window is currently visible. */
  readonly isVisible: () => boolean
  /** Whether the window is currently minimized. */
  readonly isMinimized: () => boolean
  /** Whether the window has already been destroyed. */
  readonly isDestroyed: () => boolean
}

/** Optional tuning parameters for {@link DesktopMemoryHygieneController}. */
export interface DesktopMemoryHygieneOptions {
  /**
   * Idle wait (in milliseconds) after hiding or minimizing before issuing a
   * one-shot `clearCodeCaches({})` trim (default `45_000`).
   */
  readonly idleTrimDelayMs?: number | undefined
}

/**
 * Coordinates background throttling and one-shot idle code-cache trimming across
 * hide/minimize and restore/show transitions of a Desktop window.
 */
export class DesktopMemoryHygieneController {
  private readonly idleTrimDelayMs: number
  private timer: ReturnType<typeof setTimeout> | undefined
  private trimmedInCurrentCycle = false
  private hibernatedInCurrentCycle = false
  private disposed = false

  /**
   * Create a background memory hygiene controller bound to one window's hooks.
   *
   * @param hooks - Minimal window and session operations.
   * @param options - Optional idle trim delay configuration.
   */
  constructor(
    private readonly hooks: DesktopMemoryHygieneHooks,
    options: DesktopMemoryHygieneOptions = {},
  ) {
    const delay = options.idleTrimDelayMs ?? DEFAULT_IDLE_TRIM_DELAY_MS
    if (!Number.isFinite(delay) || delay < 0) {
      throw new RangeError('desktop memory hygiene: idleTrimDelayMs must be a non-negative finite number')
    }
    this.idleTrimDelayMs = delay
  }

  /** Whether {@link dispose} has permanently stopped this controller. */
  get isDisposed(): boolean {
    return this.disposed
  }

  /** Whether an idle code-cache trim timer is currently armed. */
  get hasPendingTrim(): boolean {
    return this.timer !== undefined
  }

  /** Whether this controller already ran its one-shot trim for the current hidden cycle. */
  get hasTrimmedCurrentCycle(): boolean {
    return this.trimmedInCurrentCycle
  }

  /**
   * Handle the window becoming hidden or minimized: immediately enforce
   * background throttling and arm at most one `.unref()`ed trim timer for this cycle.
   */
  onHiddenOrMinimized(): void {
    if (this.disposed || this.safeIsDestroyed()) {
      this.clearTimer()
      return
    }
    if (this.safeIsBackgroundWorkActive()) {
      this.clearTimer()
      this.safeSetBackgroundThrottling(false)
      return
    }
    this.safeSetBackgroundThrottling(true)
    if (!this.hibernatedInCurrentCycle) {
      this.hibernatedInCurrentCycle = true
      this.safeHibernateHost('hidden-or-minimized')
    }
    if (this.trimmedInCurrentCycle || this.timer !== undefined) return

    const scheduled = setTimeout(() => {
      if (this.timer !== scheduled) return
      this.timer = undefined
      this.runIdleTrim()
    }, this.idleTrimDelayMs)
    if (typeof scheduled.unref === 'function') scheduled.unref()
    this.timer = scheduled
  }

  /**
   * Handle OS screen lock or system suspend: immediately enforce background throttling
   * and notify the Host to hibernate idle observation/OCR workers.
   */
  onSystemPowerPause(reason: 'lock-screen' | 'suspend'): void {
    if (this.disposed || this.safeIsDestroyed()) return
    this.safeSetBackgroundThrottling(true)
    this.hibernatedInCurrentCycle = true
    this.safeHibernateHost(reason)
  }

  /**
   * Synchronize background throttling when active background work (such as Skydive) starts or ends.
   * Disables throttling immediately while active; resumes normal hidden hygiene once inactive.
   */
  onBackgroundWorkStateChanged(active: boolean): void {
    if (this.disposed || this.safeIsDestroyed()) {
      this.clearTimer()
      return
    }
    if (active) {
      this.clearTimer()
      this.safeSetBackgroundThrottling(false)
      return
    }
    if (this.isBackgrounded()) {
      this.onHiddenOrMinimized()
    }
  }

  /**
   * Handle the window becoming restored or shown: cancel any pending trim timer
   * immediately and reset the per-hide-cycle trim latch for active foreground scheduling.
   */
  onRestoredOrShown(): void {
    this.clearTimer()
    this.trimmedInCurrentCycle = false
    this.hibernatedInCurrentCycle = false
  }

  /** Permanently cancel any armed trim timer and turn subsequent callbacks into no-ops. */
  dispose(): void {
    this.disposed = true
    this.clearTimer()
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private safeIsDestroyed(): boolean {
    try {
      return this.hooks.isDestroyed()
    } catch (error: unknown) {
      this.warnUnexpectedHygieneFault('is-destroyed', error)
      return true
    }
  }

  private isBackgrounded(): boolean {
    try {
      return !this.hooks.isVisible() || this.hooks.isMinimized()
    } catch (error: unknown) {
      this.warnUnexpectedHygieneFault('is-backgrounded', error)
      return false
    }
  }

  private safeIsBackgroundWorkActive(): boolean {
    if (this.hooks.isBackgroundWorkActive === undefined) return false
    try {
      return this.hooks.isBackgroundWorkActive()
    } catch (error: unknown) {
      this.warnUnexpectedHygieneFault('is-background-work-active', error)
      return false
    }
  }

  private warnUnexpectedHygieneFault(scope: string, error: unknown): void {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
      console.warn(`desktop memory hygiene: unexpected ${scope} fault`, error.name)
    }
  }

  private safeSetBackgroundThrottling(allowed: boolean): void {
    try {
      this.hooks.setBackgroundThrottling(allowed)
    } catch (error: unknown) {
      // Never allow background-throttling hints to interrupt window lifecycle events.
      this.warnUnexpectedHygieneFault('background-throttling', error)
    }
  }

  private safeHibernateHost(reason: DesktopHibernateReason): void {
    if (this.hooks.hibernateHost === undefined) return
    try {
      const pending = this.hooks.hibernateHost(reason)
      if (pending !== undefined) {
        void Promise.resolve(pending).catch((error: unknown) => {
          this.warnUnexpectedHygieneFault('hibernate-host-async', error)
        })
      }
    } catch (error: unknown) {
      // Host hibernation is best-effort and must never surface fatal errors.
      this.warnUnexpectedHygieneFault('hibernate-host', error)
    }
  }

  private runIdleTrim(): void {
    if (this.disposed || this.trimmedInCurrentCycle || this.safeIsDestroyed()) return
    if (this.safeIsBackgroundWorkActive()) {
      this.safeSetBackgroundThrottling(false)
      return
    }
    if (!this.isBackgrounded()) return
    this.trimmedInCurrentCycle = true
    this.safeHibernateHost('idle')
    try {
      const pending = this.hooks.clearCodeCaches({})
      if (pending !== undefined) {
        void Promise.resolve(pending).catch((error: unknown) => {
          this.warnUnexpectedHygieneFault('clear-code-caches-async', error)
        })
      }
    } catch (error: unknown) {
      // Non-destructive code-cache trim is best-effort and must never surface fatal errors.
      this.warnUnexpectedHygieneFault('clear-code-caches', error)
    }
  }
}

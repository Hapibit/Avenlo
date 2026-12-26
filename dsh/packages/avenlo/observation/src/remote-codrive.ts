/**
 * CoDrive physical takeover lease, overlay state broadcast, and hardware interrupt controller
 * backing {@link ObservationUiRemote}.
 */

import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { runWithAbortSignal } from './internal-utils.ts'
import {
  CoDriveInterruptTracker,
  executeCoDriveInterrupt,
  sameCoDriveEventFrame,
  streamObservationChanges,
  type ObservationUiRemoteOptions,
} from './remote-helpers.ts'
import type { CoDriveEvent, CoDriveInterruptInput, CoDriveInterruptReceipt } from './types.ts'

/** Runtime hooks wired from {@link ObservationUiRemote} into {@link CoDriveTakeoverController}. */
export interface CoDriveTakeoverDeps {
  readonly lifetime: AbortSignal
  readonly initialDesktopTakeoverRequired: boolean
  readonly options: ObservationUiRemoteOptions
  readonly isTakeoverActivelyInFlight: (sessionId: SessionId) => boolean
  readonly revokeControlSession: (sessionId: SessionId) => void
  readonly revokeAllControlSessions: () => readonly SessionId[]
  readonly collectCandidateSessions: () => Set<SessionId>
  readonly logWarn: (message: string, error: unknown) => void
}

/**
 * Manages active CoDrive takeover leases, Ghost Spotlight / Pet HUD state broadcasts,
 * and idempotent hardware interruption receipts for {@link ObservationUiRemote}.
 */
export class CoDriveTakeoverController {
  private readonly coDriveListeners = new Set<() => void>()
  private readonly takeoverChangeListeners = new Set<(sessionId: SessionId) => void>()
  private readonly executingSessions = new Set<string>()
  private coDriveState: CoDriveEvent = { active: false, sessionId: '', phase: 'paused' }
  private desktopTakeoverRequired: boolean
  private takeover: {
    readonly id: string
    readonly sessionId: SessionId
    ready: ReturnType<typeof Promise.withResolvers<boolean>> | undefined
    armed: boolean
  } | undefined
  private readonly interruptTracker = new CoDriveInterruptTracker()
  private pendingLeaseEndTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly deps: CoDriveTakeoverDeps) {
    this.desktopTakeoverRequired = deps.initialDesktopTakeoverRequired
  }

  /** Return the session owning the currently active takeover lease, if any. */
  activeTakeoverSessionId(): SessionId | undefined {
    return this.takeover?.sessionId
  }

  /** Return whether `sessionId` currently has an active CoDrive state frame. */
  isActiveCoDriveSession(sessionId: SessionId): boolean {
    return this.coDriveState.active && this.coDriveState.sessionId === sessionId
  }

  /** Request a physical takeover listener for `sessionId`, superseding any stale/idle slot. */
  beginSession(sessionId: SessionId): void {
    if (this.deps.lifetime.aborted || this.takeover?.sessionId === sessionId) return
    if (this.takeover !== undefined) {
      if (this.desktopTakeoverRequired && this.deps.isTakeoverActivelyInFlight(this.takeover.sessionId)) {
        return
      }
      this.retireTakeover()
    }
    this.interruptTracker.clearRetryable()
    this.takeover = { sessionId, id: randomUUID(), ready: Promise.withResolvers<boolean>(), armed: false }
    this.publishState({ active: false, sessionId, phase: 'paused' })
    this.notifyTakeoverChanged(sessionId)
  }

  /** Synchronously read the active CoDrive takeover lease state for `sessionId` (zero I/O, zero wait). */
  getActiveLease(sessionId: SessionId): {
    readonly leaseId?: string
    readonly armed: boolean
    readonly required: boolean
    readonly listenersConnected: boolean
  } {
    const lease = this.takeover?.sessionId === sessionId ? this.takeover : undefined
    const listenersConnected = this.coDriveListeners.size > 0
    const armed = !this.desktopTakeoverRequired ? lease !== undefined : (lease?.armed === true && listenersConnected)
    return { ...(lease ? { leaseId: lease.id } : {}), armed, required: this.desktopTakeoverRequired, listenersConnected }
  }

  /** Subscribe to CoDrive takeover lease state changes. */
  subscribeTakeoverChanges(listener: (sessionId: SessionId) => void): () => void {
    this.takeoverChangeListeners.add(listener)
    return () => { this.takeoverChangeListeners.delete(listener) }
  }

  private notifyTakeoverChanged(sessionId: SessionId): void {
    for (const listener of [...this.takeoverChangeListeners]) listener(sessionId)
  }

  /** Wait for the desktop bridge to confirm that its input listener is active. */
  async waitReady(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); this.deps.lifetime.throwIfAborted()
    if (!this.desktopTakeoverRequired) return
    const lease = this.takeover
    if (!lease || lease.sessionId !== sessionId) throw new Error('桌面接管未就绪或已有其他会话在操作，已阻止输入。')
    if (!lease.armed) {
      const configured = this.deps.options.takeoverReadyTimeoutMs
      const readyTimeoutMs = configured !== undefined && Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : 1_500
      const timeout = AbortSignal.timeout(readyTimeoutMs)
      const combined = AbortSignal.any([this.deps.lifetime, signal, timeout])
      const isUnarmed = (): boolean => !lease.armed && this.takeover === lease
      try {
        while (isUnarmed()) {
          const waiter = (lease.ready ??= Promise.withResolvers<boolean>())
          await runWithAbortSignal(combined, () => waiter.promise)
        }
      } catch (error: unknown) {
        signal.throwIfAborted(); this.deps.lifetime.throwIfAborted()
        if (timeout.aborted) throw new Error('桌面接管确认超时，已阻止输入。')
        throw error
      }
      signal.throwIfAborted(); this.deps.lifetime.throwIfAborted()
    }
    if (!lease.armed || this.takeover !== lease || this.coDriveListeners.size === 0) throw new Error('桌面接管已失效，已阻止输入。')
  }

  /** Acknowledge installation of the desktop input listener for the current takeover lease. */
  confirmLease(input: { readonly sessionId: string; readonly takeoverId: string }): { armed: boolean } {
    const lease = this.takeover
    if (!lease || lease.id !== input.takeoverId || lease.sessionId !== input.sessionId || !this.coDriveListeners.size) {
      return { armed: false }
    }
    lease.armed = true
    const ready = lease.ready
    lease.ready = undefined
    ready?.resolve(true)
    this.notifyTakeoverChanged(lease.sessionId)
    return { armed: true }
  }

  /** Retire any active takeover lease and cancel pending disconnect timers. */
  retireTakeover(): void {
    if (this.pendingLeaseEndTimer !== undefined) {
      clearTimeout(this.pendingLeaseEndTimer)
      this.pendingLeaseEndTimer = undefined
    }
    const prev = this.takeover
    this.takeover = undefined
    if (prev !== undefined) {
      const ready = prev.ready
      prev.ready = undefined
      ready?.resolve(false)
      this.notifyTakeoverChanged(prev.sessionId)
    }
  }

  /** Publish a CoDrive overlay phase transition to Ghost Spotlight & Pet HUD subscribers. */
  publishState(event: CoDriveEvent): void {
    if (event.reason === 'panic' || event.reason === 'disabled') {
      this.retireTakeover()
      this.executingSessions.clear()
    } else if (event.controlState !== undefined && event.sessionId) {
      if (event.controlState === 'executing') this.executingSessions.add(event.sessionId)
      else this.executingSessions.delete(event.sessionId)
    }
    const effectiveControlState = this.executingSessions.size > 0 ? 'executing' : event.controlState
    if (this.takeover && event.sessionId !== this.takeover.sessionId) {
      if (effectiveControlState === undefined || this.coDriveState.controlState === effectiveControlState) return
      this.coDriveState = { ...this.coDriveState, controlState: effectiveControlState }
      for (const listener of [...this.coDriveListeners]) listener()
      return
    }
    const stamped = effectiveControlState !== undefined && effectiveControlState !== event.controlState
      ? { ...event, controlState: effectiveControlState }
      : event
    this.coDriveState = this.takeover ? { ...stamped, takeoverId: this.takeover.id } : stamped
    for (const listener of [...this.coDriveListeners]) listener()
  }

  /** Release any active or paused CoDrive overlay / `Esc` watch bound to `sessionId`. */
  endSession(sessionId: SessionId): void {
    const wasExecuting = this.executingSessions.delete(sessionId)
    if (this.takeover?.sessionId === sessionId) this.retireTakeover()
    if (this.coDriveState.sessionId !== sessionId || (!this.coDriveState.active && this.coDriveState.reason === 'turn_end')) {
      if (wasExecuting && this.executingSessions.size === 0 && this.coDriveState.controlState === 'executing') {
        this.coDriveState = { ...this.coDriveState, controlState: 'idle' }
        for (const listener of [...this.coDriveListeners]) listener()
      }
      return
    }
    this.publishState({
      active: false,
      sessionId,
      phase: 'paused',
      reason: 'turn_end',
      controlState: this.executingSessions.size > 0 ? 'executing' : 'idle',
    })
  }

  /** Stream distinct CoDrive overlay frames while tracking connected desktop subscribers. */
  watchStream(combined: AbortSignal): AsyncIterable<CoDriveEvent> {
    return streamObservationChanges(
      combined,
      () => this.coDriveState,
      sameCoDriveEventFrame,
      (wake) => {
        this.desktopTakeoverRequired = true
        const wasEmpty = this.coDriveListeners.size === 0
        if (this.pendingLeaseEndTimer !== undefined) {
          clearTimeout(this.pendingLeaseEndTimer)
          this.pendingLeaseEndTimer = undefined
        }
        this.coDriveListeners.add(wake)
        if (wasEmpty && !combined.aborted) {
          this.deps.options.onCoDriveSubscriberChange?.(this.coDriveListeners.size)
          if (this.takeover && !this.takeover.armed) this.publishState(this.coDriveState)
        }
        const disconnected = () => {
          combined.removeEventListener('abort', disconnected)
          if (!this.coDriveListeners.delete(wake) || this.coDriveListeners.size > 0) return
          const lease = this.takeover
          if (lease) {
            lease.armed = false
            lease.ready ??= Promise.withResolvers<boolean>()
            this.notifyTakeoverChanged(lease.sessionId)
            if (this.pendingLeaseEndTimer === undefined) {
              this.pendingLeaseEndTimer = setTimeout(() => {
                this.pendingLeaseEndTimer = undefined
                if (!this.coDriveListeners.size && this.takeover === lease) this.endSession(lease.sessionId)
              }, 1_500)
              this.pendingLeaseEndTimer.unref()
            }
          }
          this.deps.options.onCoDriveSubscriberChange?.(0)
        }
        combined.addEventListener('abort', disconnected, { once: true })
        if (combined.aborted) disconnected()
        return disconnected
      },
    )
  }

  /** Execute or reuse a lease-scoped hardware interruption receipt. */
  interrupt(input: CoDriveInterruptInput): Promise<CoDriveInterruptReceipt> {
    return this.interruptTracker.execute(input, this.takeover, () => this.applyInterrupt(input))
  }

  private applyInterrupt(input: CoDriveInterruptInput): Promise<CoDriveInterruptReceipt> {
    return executeCoDriveInterrupt({
      shouldSoftYieldCoDrive: this.deps.options.shouldSoftYieldCoDrive,
      onCoDriveSoftYield: this.deps.options.onCoDriveSoftYield,
      onCoDriveInterrupt: this.deps.options.onCoDriveInterrupt,
      currentTakeoverSessionId: () => this.takeover?.sessionId,
      currentCoDriveSessionId: () => this.coDriveState.sessionId,
      retireTakeover: () => { this.retireTakeover() },
      revokeControlSession: this.deps.revokeControlSession,
      revokeAllControlSessions: this.deps.revokeAllControlSessions,
      collectCandidateSessions: this.deps.collectCandidateSessions,
      publishCoDriveState: (event) => { this.publishState(event) },
      logWarn: this.deps.logWarn,
    }, input)
  }
}

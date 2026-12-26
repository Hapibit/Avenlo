/**
 * Single authoritative Skydive control state machine (no permission/auth dimension).
 * Owned solely by the host `avenlo-observation` process; voice and Electron subscribe read-only.
 */
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Discrete control lifecycle state for one Skydive session. */
export type SkydiveControlState = 'off' | 'idle' | 'executing' | 'paused' | 'revoked'

/** Events driving {@link transitionSkydiveState}. */
export type SkydiveControlEvent =
  | { readonly type: 'CALL_START' }
  | { readonly type: 'HANGUP' }
  | { readonly type: 'CONTROL_OFF' }
  | { readonly type: 'PANIC' }
  | { readonly type: 'ESC_DOUBLE' }
  | { readonly type: 'HW_TAKEOVER' }
  | { readonly type: 'ESC_SINGLE' }
  | { readonly type: 'USER_PAUSE' }
  | { readonly type: 'USER_RESUME' }
  | { readonly type: 'EXEC_BEGIN' }
  | { readonly type: 'EXEC_END' }
  | { readonly type: 'WS_LOST' }
  | { readonly type: 'WS_RESTORED' }

/** Speed gear retained per session inside the kernel. */
export type SkydiveControlGear = 'normal' | 'fast' | 'turbo'

/** Maximum elapsed time for an automatic `WS_LOST` -> `WS_RESTORED` recovery. */
export const WS_RESTORE_WINDOW_MS = 15_000

/** Immutable snapshot of one session's control state and speed gear in {@link SkydiveControlKernel}. */
export interface SkydiveKernelSnapshot {
  readonly state: SkydiveControlState
  readonly speedGear: SkydiveControlGear
  readonly wsLostAt?: number | undefined
  readonly prevActiveState?: 'idle' | 'executing' | undefined
}

interface MutableEntry {
  state: SkydiveControlState
  speedGear: SkydiveControlGear
  wsLostAt: number | undefined
  prevActiveState: 'idle' | 'executing' | undefined
  revokedBeforeOff: boolean
}

function assertNever(value: never): never {
  throw new Error(`Unhandled SkydiveControlEvent: ${JSON.stringify(value)}`)
}

/**
 * Pure transition table for {@link SkydiveControlKernel}.
 * @param current - Current session state and disconnect metadata.
 * @param event - Lifecycle event to apply.
 * @param now - Current epoch timestamp in milliseconds used for reconnect window tracking.
 * @returns Next control state and updated disconnect metadata.
 */
export function transitionSkydiveState(
  current: Pick<SkydiveKernelSnapshot, 'state' | 'wsLostAt' | 'prevActiveState'>,
  event: SkydiveControlEvent,
  now = Date.now(),
): Pick<SkydiveKernelSnapshot, 'state' | 'wsLostAt' | 'prevActiveState'> {
  const { state } = current
  switch (event.type) {
    case 'CONTROL_OFF':
      return { state: 'off', wsLostAt: undefined, prevActiveState: undefined }
    case 'HANGUP':
    case 'PANIC':
    case 'ESC_DOUBLE':
      return { state: state === 'off' ? 'off' : 'revoked', wsLostAt: undefined, prevActiveState: undefined }
    case 'CALL_START':
      return { state: state === 'off' ? 'off' : 'idle', wsLostAt: undefined, prevActiveState: undefined }
    case 'HW_TAKEOVER':
    case 'ESC_SINGLE':
    case 'USER_PAUSE':
      return (state === 'off' || state === 'revoked')
        ? { state, wsLostAt: undefined, prevActiveState: undefined }
        : { state: 'paused', wsLostAt: undefined, prevActiveState: undefined }
    case 'USER_RESUME':
      return state === 'paused'
        ? { state: 'idle', wsLostAt: undefined, prevActiveState: undefined }
        : { state, wsLostAt: current.wsLostAt, prevActiveState: current.prevActiveState }
    case 'EXEC_BEGIN':
      return state === 'idle'
        ? { state: 'executing', wsLostAt: undefined, prevActiveState: undefined }
        : { state, wsLostAt: current.wsLostAt, prevActiveState: current.prevActiveState }
    case 'EXEC_END':
      if (state === 'executing') return { state: 'idle', wsLostAt: undefined, prevActiveState: undefined }
      if (state === 'paused' && current.prevActiveState === 'executing') {
        return { state: 'paused', wsLostAt: current.wsLostAt, prevActiveState: 'idle' }
      }
      return { state, wsLostAt: current.wsLostAt, prevActiveState: current.prevActiveState }
    case 'WS_LOST':
      if (state === 'idle' || state === 'executing') {
        return { state: 'paused', wsLostAt: now, prevActiveState: state }
      }
      return { state, wsLostAt: current.wsLostAt, prevActiveState: current.prevActiveState }
    case 'WS_RESTORED':
      if (
        state === 'paused'
        && current.wsLostAt !== undefined
        && current.prevActiveState !== undefined
        && now - current.wsLostAt <= WS_RESTORE_WINDOW_MS
      ) {
        return { state: current.prevActiveState, wsLostAt: undefined, prevActiveState: undefined }
      }
      return { state, wsLostAt: undefined, prevActiveState: undefined }
    default:
      return assertNever(event)
  }
}

/** Single-owner host state kernel tracking Skydive control lifecycle and speed gear per session. */
export class SkydiveControlKernel {
  private readonly entries = new Map<SessionId, MutableEntry>()
  private readonly listeners = new Set<(sessionId: SessionId, snapshot: SkydiveKernelSnapshot) => void>()
  private globalOff = false

  private entry(sessionId: SessionId): MutableEntry {
    let e = this.entries.get(sessionId)
    if (e === undefined) {
      e = {
        state: this.globalOff ? 'off' : 'idle',
        speedGear: 'normal',
        wsLostAt: undefined,
        prevActiveState: undefined,
        revokedBeforeOff: false,
      }
      this.entries.set(sessionId, e)
    }
    return e
  }

  /**
   * Toggle global `enableControl` off/on across tracked sessions without resurrecting revoked ones.
   * @param enabled - Whether Skydive control is globally enabled.
   */
  setGlobalEnabled(enabled: boolean): void {
    this.globalOff = !enabled
    for (const [sid, e] of this.entries) {
      if (!enabled) {
        if (e.state === 'revoked') e.revokedBeforeOff = true
        this.send(sid, { type: 'CONTROL_OFF' })
      } else if (e.state === 'off') {
        e.state = e.revokedBeforeOff ? 'revoked' : 'idle'
        e.revokedBeforeOff = false
        this.notify(sid, e)
      }
    }
  }

  /**
   * Apply a control lifecycle event to one session and notify listeners if state changed.
   * @param sessionId - Target session identifier.
   * @param event - Lifecycle event to dispatch.
   * @param now - Current epoch timestamp in milliseconds.
   * @returns Resulting control state for the session.
   */
  send(sessionId: SessionId, event: SkydiveControlEvent, now = Date.now()): SkydiveControlState {
    const e = this.entry(sessionId)
    if (event.type === 'CALL_START' && !this.globalOff) e.revokedBeforeOff = false
    if (this.globalOff && (event.type === 'HANGUP' || event.type === 'PANIC' || event.type === 'ESC_DOUBLE')) {
      e.revokedBeforeOff = true
    }
    const next = transitionSkydiveState(e, event, now)
    const changed = next.state !== e.state || next.wsLostAt !== e.wsLostAt || next.prevActiveState !== e.prevActiveState
    e.state = next.state; e.wsLostAt = next.wsLostAt; e.prevActiveState = next.prevActiveState
    if (changed) this.notify(sessionId, e)
    return e.state
  }

  /**
   * Broadcast a control lifecycle event to every currently tracked session.
   * @param event - Lifecycle event to dispatch.
   * @param now - Current epoch timestamp in milliseconds.
   */
  sendAll(event: SkydiveControlEvent, now = Date.now()): void {
    for (const sid of [...this.entries.keys()]) {
      if (this.entries.has(sid)) this.send(sid, event, now)
    }
  }

  /**
   * Return the current control state for a session, defaulting to `'off'` or `'idle'`.
   * @param sessionId - Target session identifier.
   * @returns Current control state.
   */
  stateOf(sessionId: SessionId): SkydiveControlState {
    return this.entries.get(sessionId)?.state ?? (this.globalOff ? 'off' : 'idle')
  }

  /**
   * Return whether a session is currently allowed to execute Skydive actions.
   * @param sessionId - Target session identifier.
   * @returns `true` when the session state is `'idle'` or `'executing'`.
   */
  canExecute(sessionId: SessionId): boolean { const s = this.stateOf(sessionId); return s === 'idle' || s === 'executing' }

  /**
   * Return whether a session is currently paused.
   * @param sessionId - Target session identifier.
   * @returns `true` when the session state is `'paused'`.
   */
  isPaused(sessionId: SessionId): boolean { return this.stateOf(sessionId) === 'paused' }

  /**
   * Return the active speed gear for a session, defaulting to `'normal'`.
   * @param sessionId - Target session identifier.
   * @returns Current speed gear.
   */
  speedGearOf(sessionId: SessionId): SkydiveControlGear { return this.entries.get(sessionId)?.speedGear ?? 'normal' }

  /**
   * List all session identifiers currently tracked by the kernel.
   * @returns Array of tracked session identifiers.
   */
  sessionIds(): SessionId[] { return [...this.entries.keys()] }

  /**
   * Transition every active and supplied tracked session to `'revoked'` instead of deleting entries.
   * @param ids - Additional session identifiers to panic alongside tracked sessions.
   * @param now - Current epoch timestamp in milliseconds.
   */
  panicSessions(ids: Iterable<SessionId>, now = Date.now()): void {
    for (const sid of new Set([...this.entries.keys(), ...ids])) {
      this.send(sid, { type: 'PANIC' }, now)
    }
  }

  /**
   * Update a session's speed gear and notify listeners when it changes.
   * @param sessionId - Target session identifier.
   * @param gear - Desired speed gear.
   */
  setSpeedGear(sessionId: SessionId, gear: SkydiveControlGear): void {
    const e = this.entry(sessionId)
    if (e.speedGear === gear) return
    e.speedGear = gear
    this.notify(sessionId, e)
  }

  /**
   * Read an immutable snapshot of a session's control state and speed gear.
   * @param sessionId - Target session identifier.
   * @returns Current kernel snapshot for the session.
   */
  snapshot(sessionId: SessionId): SkydiveKernelSnapshot {
    const e = this.entries.get(sessionId)
    if (e === undefined) return { state: this.globalOff ? 'off' : 'idle', speedGear: 'normal' }
    return {
      state: e.state, speedGear: e.speedGear,
      ...(e.wsLostAt === undefined ? {} : { wsLostAt: e.wsLostAt }),
      ...(e.prevActiveState === undefined ? {} : { prevActiveState: e.prevActiveState }),
    }
  }

  /**
   * Subscribe to kernel snapshot changes across all sessions.
   * @param listener - Callback invoked whenever a session's state or speed gear changes.
   * @returns Unsubscribe function that removes the listener.
   */
  subscribe(listener: (sessionId: SessionId, snapshot: SkydiveKernelSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Remove tracked kernel state for one session.
   * @param sessionId - Session identifier to clear.
   */
  clearSession(sessionId: SessionId): void { this.entries.delete(sessionId) }

  /** Clear all tracked session entries from the kernel. */
  clearAll(): void { this.entries.clear() }

  private notify(sessionId: SessionId, e: MutableEntry): void {
    const snap: SkydiveKernelSnapshot = {
      state: e.state, speedGear: e.speedGear,
      ...(e.wsLostAt === undefined ? {} : { wsLostAt: e.wsLostAt }),
      ...(e.prevActiveState === undefined ? {} : { prevActiveState: e.prevActiveState }),
    }
    for (const listener of this.listeners) listener(sessionId, snap)
  }
}

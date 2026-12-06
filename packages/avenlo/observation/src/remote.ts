/**
 * Owner-only Typert Remote surface exposing per-session observation/control privacy status,
 * hot-toggled Tier-2 desktop control settings, L0 ambient sensing persistence, and one-click revocation.
 * @module @deepseek-ai/dsh-avenlo-observation/src/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { ObservationConsentManager } from './consent.ts'
import type { ObservationStateRegistry } from './state.ts'
import type { DesktopPulseService, DesktopPulseSnapshot, ObservationSettingsView, ObservationUiStatus } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner UI Remote service for computer observation privacy indicators and instant revocation. */
    avenloObservationUi: ObservationUiRemote
  }
}

/** Optional runtime state and persistence hooks wired into {@link ObservationUiRemote}. */
export interface ObservationUiRemoteOptions {
  /** Read the live `enableControl` flag. */
  readonly isControlEnabled?: () => boolean
  /** Synchronously apply `enableControl` in memory (and refresh root Agent tools) before persisting to disk. */
  readonly applyControlEnabledSync?: (enabled: boolean) => void
  /** Persist `enableControl` to `$DSH_HOME/avenlo/observation/settings.json`. */
  readonly persistControlEnabled?: (enabled: boolean) => Promise<void>
  /** Persist `ambientEnabled` to `$DSH_HOME/avenlo/observation/settings.json`. */
  readonly persistAmbientEnabled?: (enabled: boolean) => Promise<void>
  /** Enumerate tracked root session identifiers for active session counts and global revocation. */
  readonly trackedSessions?: () => Iterable<SessionId>
  /** Invoked on global emergency revocation to clear cached screenshot geometry. */
  readonly onGlobalRevoke?: () => void
}

function sameStatus(left: ObservationUiStatus, right: ObservationUiStatus): boolean {
  return (
    left.active === right.active
    && left.lastTarget === right.lastTarget
    && left.updatedAt === right.updatedAt
    && left.ambientEnabled === right.ambientEnabled
    && left.ambientCategory === right.ambientCategory
    && left.ambientPaused === right.ambientPaused
    && left.observeTargets.length === right.observeTargets.length
    && left.controlTargets.length === right.controlTargets.length
    && left.observeTargets.every((item, idx) => item === right.observeTargets[idx])
    && left.controlTargets.every((item, idx) => item === right.controlTargets[idx])
  )
}

function sameSettingsView(left: ObservationSettingsView, right: ObservationSettingsView): boolean {
  return (
    left.enableControl === right.enableControl
    && left.ambientEnabled === right.ambientEnabled
    && left.ambientCategory === right.ambientCategory
    && left.ambientPaused === right.ambientPaused
    && left.activeObserveSessions === right.activeObserveSessions
    && left.activeControlSessions === right.activeControlSessions
  )
}

async function* streamChanges<T>(
  signal: AbortSignal,
  readSnapshot: () => T,
  isEqual: (left: T, right: T) => boolean,
  subscribe: (wake: () => void) => () => void,
): AsyncIterable<T> {
  let pendingWake: (() => void) | null = null
  let dirty = false
  const wake = (): void => {
    dirty = true
    const fn = pendingWake
    pendingWake = null
    fn?.()
  }
  const onAbort = (): void => {
    const fn = pendingWake
    pendingWake = null
    fn?.()
  }
  const hasUpdate = (): boolean => dirty
  const aborted = (): boolean => signal.aborted
  signal.addEventListener('abort', onAbort, { once: true })
  const unsubscribe = subscribe(wake)
  try {
    let lastEmitted = readSnapshot()
    yield lastEmitted
    while (!aborted()) {
      if (!hasUpdate()) {
        await new Promise<void>((resolve) => {
          pendingWake = resolve
        })
      }
      if (aborted()) break
      dirty = false
      const next = readSnapshot()
      if (!isEqual(lastEmitted, next)) {
        lastEmitted = next
        yield next
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
  }
}

/**
 * Exposes live session consent status, change stream, global observation/control settings,
 * L0 ambient sense toggle, and immediate revocation to the owner's header capsule and settings page.
 */
export class ObservationUiRemote extends TypertRemoteService {
  private readonly seenSessions = new Set<SessionId>()
  private readonly settingsListeners = new Set<() => void>()
  private localControlEnabled = false
  private controlToggleSeq = 0
  private ambientToggleSeq = 0
  private controlPersistChain: Promise<void> = Promise.resolve()
  private ambientPersistChain: Promise<void> = Promise.resolve()

  private enqueueControlPersist<T>(task: () => Promise<T>): Promise<T> {
    const run = this.controlPersistChain.then(task, task)
    this.controlPersistChain = run.then(() => undefined, () => undefined)
    return run
  }

  private enqueueAmbientPersist<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ambientPersistChain.then(task, task)
    this.ambientPersistChain = run.then(() => undefined, () => undefined)
    return run
  }

  private notifySettingsChanged(): void {
    for (const listener of [...this.settingsListeners]) {
      listener()
    }
  }

  /**
   * @param ctx - Host plugin fiber context.
   * @param consent - Per-session two-tier consent manager.
   * @param states - Per-session `pluginState` registry.
   * @param lifetime - Host plugin lifetime abort signal.
   * @param ambient - Optional L0 zero-token ambient desktop pulse controller.
   * @param options - Optional runtime hot-toggle and persistence hooks.
   */
  constructor(
    ctx: Context,
    private readonly consent: ObservationConsentManager,
    private readonly states: ObservationStateRegistry,
    private readonly lifetime: AbortSignal,
    private readonly ambient?: DesktopPulseService,
    private readonly options: ObservationUiRemoteOptions = {},
  ) {
    super(ctx, 'avenloObservationUi', { namespace: 'avenloObservation' })
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('observation: 仅拥有者的用户界面可以查询或撤销电脑观察授权。')
    }
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private ambientFields(): Pick<ObservationUiStatus, 'ambientEnabled' | 'ambientCategory' | 'ambientPaused'> {
    if (this.ambient === undefined) return {}
    const pulse = this.ambient.current()
    return {
      ambientEnabled: pulse.enabled,
      ambientCategory: pulse.category,
      ambientPaused: pulse.paused,
    }
  }

  private collectCandidateSessions(): Set<SessionId> {
    const ids = new Set<SessionId>(this.seenSessions)
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      for (const root of agents.roots()) {
        ids.add(root.session.id)
      }
      for (const agent of agents.list()) {
        ids.add(agent.session.id)
      }
    }
    if (this.options.trackedSessions !== undefined) {
      for (const id of this.options.trackedSessions()) {
        ids.add(id)
      }
    }
    return ids
  }

  private buildSettingsView(): ObservationSettingsView {
    let activeObserveSessions = 0
    let activeControlSessions = 0
    for (const sessionId of this.collectCandidateSessions()) {
      if (this.consent.activeTargets(sessionId, 'observe').length > 0) {
        activeObserveSessions += 1
      }
      if (this.consent.activeTargets(sessionId, 'control').length > 0) {
        activeControlSessions += 1
      }
    }
    const enableControl = this.options.isControlEnabled !== undefined
      ? this.options.isControlEnabled()
      : this.localControlEnabled
    const pulse = this.ambient?.current()
    return {
      enableControl,
      ambientEnabled: pulse?.enabled ?? false,
      ambientCategory: pulse?.category ?? 'blind',
      ambientPaused: pulse?.paused ?? true,
      activeObserveSessions,
      activeControlSessions,
    }
  }

  private buildStatus(rawSessionId: string): ObservationUiStatus {
    const trimmed = rawSessionId.trim()
    if (trimmed.length === 0) {
      throw new Error('observation: sessionId 不能为空。')
    }
    const id = SessionId(trimmed)
    this.seenSessions.add(id)
    const observeTargets = this.consent.activeTargets(id, 'observe')
    const controlTargets = this.consent.activeTargets(id, 'control')
    const snapshot = this.states.current(id)
    const active = observeTargets.length > 0 || controlTargets.length > 0
    const lastTarget = active
      ? (snapshot?.target ?? controlTargets[0] ?? observeTargets[0] ?? null)
      : null
    return {
      active,
      observeTargets,
      controlTargets,
      lastTarget,
      updatedAt: active ? (snapshot?.observedAt ?? null) : null,
      ...this.ambientFields(),
    }
  }

  /**
   * Read the current `observe` and `control` privacy status for a Session.
   * @param sessionId - Target Session identifier.
   * @param signal - Request cancellation signal.
   * @returns Current privacy status snapshot.
   */
  @Remote
  status(sessionId: string, signal: AbortSignal): ObservationUiStatus {
    this.control(signal)
    return this.buildStatus(sessionId)
  }

  /**
   * Stream real-time `observe` and `control` privacy status updates for a Session.
   * Emits the current status immediately, then pushes each distinct state transition until cancelled.
   * @param sessionId - Target Session identifier.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable of session privacy status frames.
   */
  @Remote({ mode: 'stream' })
  watch(sessionId: string, signal: AbortSignal): AsyncIterable<ObservationUiStatus> {
    const combined = this.control(signal)
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) {
      throw new Error('observation: sessionId 不能为空。')
    }
    const id = SessionId(trimmed)
    this.seenSessions.add(id)

    return streamChanges(
      combined,
      () => this.buildStatus(trimmed),
      sameStatus,
      (wake) => {
        const unsubscribe = this.consent.subscribe(id, wake)
        const unsubscribeAmbient = this.ambient?.subscribe(wake)
        return () => {
          unsubscribeAmbient?.()
          unsubscribe()
        }
      },
    )
  }

  /**
   * Read the global computer observation/control settings and active session permission counts.
   * @param signal - Request cancellation signal.
   * @returns Current {@link ObservationSettingsView}.
   */
  @Remote
  getSettings(signal: AbortSignal): Promise<ObservationSettingsView> {
    return new Promise((resolve) => {
      this.control(signal)
      resolve(this.buildSettingsView())
    })
  }

  /**
   * Stream real-time global computer observation/control settings and active session counts.
   * Emits the current view immediately, then pushes distinct changes whenever settings, ambient pulse,
   * or any root session's permissions change.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable of {@link ObservationSettingsView} frames.
   */
  @Remote({ mode: 'stream' })
  watchSettings(signal: AbortSignal): AsyncIterable<ObservationSettingsView> {
    const combined = this.control(signal)
    return streamChanges(
      combined,
      () => this.buildSettingsView(),
      sameSettingsView,
      (wake) => {
        this.settingsListeners.add(wake)
        const unsubscribeConsent = this.consent.subscribeAny(wake)
        const unsubscribeAmbient = this.ambient?.subscribe(wake)
        return () => {
          unsubscribeAmbient?.()
          unsubscribeConsent()
          this.settingsListeners.delete(wake)
        }
      },
    )
  }

  /**
   * Hot-toggle global Tier-2 desktop mouse/keyboard control (`avenlo_observe_act`) without restarting
   * and persist the choice to `$DSH_HOME/avenlo/observation/settings.json`.
   * Turning `enabled` off (`false`) synchronously and immediately revokes all active Tier-2 `control` grants
   * across every session before awaiting disk persistence.
   * @param enabled - Desired global Tier-2 control master switch state.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link ObservationSettingsView}.
   */
  @Remote
  async setControlEnabled(enabled: boolean, signal: AbortSignal): Promise<ObservationSettingsView> {
    const combined = this.control(signal)
    const seq = ++this.controlToggleSeq
    if (!enabled) {
      this.localControlEnabled = false
      this.options.applyControlEnabledSync?.(false)
      this.consent.revokeAllControlSessions()
      for (const sessionId of this.collectCandidateSessions()) {
        this.consent.revokeControlSession(sessionId)
      }
      this.notifySettingsChanged()
      await this.enqueueControlPersist(async () => {
        if (seq !== this.controlToggleSeq) return
        await this.options.persistControlEnabled?.(false)
      })
      return this.buildSettingsView()
    }
    const persistedTrue = await this.enqueueControlPersist(async () => {
      if (seq !== this.controlToggleSeq || combined.aborted) return false
      await this.options.persistControlEnabled?.(true)
      return true
    })
    if (combined.aborted) {
      if (persistedTrue && seq === this.controlToggleSeq) {
        try {
          await this.enqueueControlPersist(async () => {
            if (seq !== this.controlToggleSeq) return
            await this.options.persistControlEnabled?.(false)
          })
        } catch {
          // Best-effort rollback before surfacing the caller's abort reason.
        }
      }
      combined.throwIfAborted()
    }
    if (seq !== this.controlToggleSeq) {
      return this.buildSettingsView()
    }
    this.localControlEnabled = true
    this.options.applyControlEnabledSync?.(true)
    this.notifySettingsChanged()
    return this.buildSettingsView()
  }

  /**
   * Synchronize a local `avenloDesktopPulse.setEnabled` toggle through the same sequence counter
   * and serialized persistence queue used by {@link setAmbientEnabled} so disk and memory cannot drift.
   * @param enabled - Desired L0 ambient sensing state.
   * @returns Updated pulse snapshot from the underlying ambient monitor, or `undefined` when unmounted.
   */
  setAmbientEnabledFromPulse(enabled: boolean): DesktopPulseSnapshot | undefined {
    const seq = ++this.ambientToggleSeq
    const next = this.ambient?.setEnabled(enabled)
    this.notifySettingsChanged()
    void this.enqueueAmbientPersist(async () => {
      if (seq !== this.ambientToggleSeq) return
      await this.options.persistAmbientEnabled?.(enabled)
    }).catch(() => {
      // Keep runtime pulse toggle responsive when disk persistence fails.
    })
    return next
  }

  /**
   * Enable or disable L0 zero-token ambient foreground rhythm sensing (`avenloDesktopPulse`)
   * and persist `ambientEnabled` to `$DSH_HOME/avenlo/observation/settings.json`.
   * @param enabled - Desired L0 ambient sensing state (`false` immediately halts polling and zeroes watch RAM).
   * @param signal - Request cancellation signal.
   * @returns Updated global/ambient privacy status summary.
   */
  @Remote
  async setAmbientEnabled(enabled: boolean, signal: AbortSignal): Promise<ObservationUiStatus> {
    const combined = this.control(signal)
    const seq = ++this.ambientToggleSeq
    if (!enabled) {
      this.ambient?.setEnabled(false)
      this.notifySettingsChanged()
      await this.enqueueAmbientPersist(async () => {
        if (seq !== this.ambientToggleSeq) return
        await this.options.persistAmbientEnabled?.(false)
      })
    } else {
      const persistedTrue = await this.enqueueAmbientPersist(async () => {
        if (seq !== this.ambientToggleSeq || combined.aborted) return false
        await this.options.persistAmbientEnabled?.(true)
        return true
      })
      if (combined.aborted) {
        if (persistedTrue && seq === this.ambientToggleSeq) {
          try {
            await this.enqueueAmbientPersist(async () => {
              if (seq !== this.ambientToggleSeq) return
              await this.options.persistAmbientEnabled?.(false)
            })
          } catch {
            // Best-effort rollback before surfacing the caller's abort reason.
          }
        }
        combined.throwIfAborted()
      }
      if (seq === this.ambientToggleSeq) {
        this.ambient?.setEnabled(true)
        this.notifySettingsChanged()
      }
    }
    const primaryRoot = this.ctx.get('agents')?.roots()[0]
    if (primaryRoot !== undefined) {
      return this.buildStatus(primaryRoot.session.id)
    }
    return {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
      ...this.ambientFields(),
    }
  }

  /**
   * Immediately revoke all `observe` and `control` grants for a Session, abort any pending prompts,
   * and clear its `avenlo-observation` `pluginState` domain.
   * @param sessionId - Target Session identifier whose permissions are revoked.
   * @param signal - Request cancellation signal.
   * @returns Cleared privacy status snapshot (`active: false`).
   */
  @Remote
  revoke(sessionId: string, signal: AbortSignal): Promise<ObservationUiStatus> {
    return new Promise((resolve) => {
      this.control(signal)
      const trimmed = sessionId.trim()
      if (trimmed.length === 0) {
        throw new Error('observation: sessionId 不能为空。')
      }
      const id = SessionId(trimmed)
      this.seenSessions.add(id)
      this.consent.revokeSession(id)
      this.states.clear(id)
      resolve(this.buildStatus(trimmed))
    })
  }

  /**
   * Owner-only global panic revocation: clear `observe` and `control` permissions across ALL
   * sessions (including background sessions), wipe all `avenlo-observation` `pluginState` domains,
   * zero volatile watch keyframes, and return the refreshed {@link ObservationSettingsView}.
   * @param signal - Request cancellation signal.
   * @returns Refreshed {@link ObservationSettingsView} with zero active observation/control sessions.
   */
  @Remote
  revokeAllGlobal(signal: AbortSignal): Promise<ObservationSettingsView> {
    return new Promise((resolve) => {
      this.control(signal)
      this.revokeAllSynchronously()
      resolve(this.buildSettingsView())
    })
  }

  /**
   * Owner-only global panic revocation: clear `observe` and `control` permissions across ALL
   * sessions (including background sessions) and wipe all `avenlo-observation` pluginState domains.
   * @param signal - Request cancellation signal.
   * @returns Completion once every tracked session's grants and states are cleared.
   */
  @Remote
  revokeAll(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      this.control(signal)
      this.revokeAllSynchronously()
      resolve()
    })
  }

  private revokeAllSynchronously(): void {
    this.options.onGlobalRevoke?.()
    this.ambient?.clearBufferedFrames?.()
    const candidates = this.collectCandidateSessions()
    const revoked = this.consent.revokeAllSessions()
    for (const sessionId of candidates) {
      this.consent.revokeSession(sessionId)
    }
    const cleared = new Set<SessionId>([...revoked, ...candidates, ...this.states.clearAll()])
    for (const id of cleared) {
      this.states.clear(id)
    }
    this.notifySettingsChanged()
  }
}

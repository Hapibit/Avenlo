/**
 * Owner-only Typert Remote surface exposing per-session observation/control privacy status,
 * hot-toggled Tier-2 desktop control settings, L0 ambient sensing persistence, and one-click revocation.
 * @module @deepseek-ai/dsh-avenlo-observation/src/remote
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { ObservationConsentManager } from './consent.ts'
import { pickDefined, runWithAbortSignal } from './internal-utils.ts'
import {
  sameCoDriveEventFrame,
  sameObservationSettingsView,
  sameObservationStatus,
  sanitizeFeatureSettingsPatch,
  streamObservationChanges,
  validateFastControlPatch,
  type ObservationUiRemoteOptions,
} from './remote-helpers.ts'
import {
  deleteDesktopSkillFromStore,
  getDesktopSkillFromStore,
  listDesktopSkillsFromStore,
} from './skills-remote-helpers.ts'
import type { ObservationStateRegistry } from './state.ts'
import type {
  CoDriveEvent,
  CoDriveInterruptInput,
  CoDriveInterruptReceipt,
  DesktopPulseService,
  DesktopPulseSnapshot,
  DesktopSkillRecipeView,
  DesktopSkillStoreLike,
  FastControlSettingsPatch,
  ObservationFeatureSettingsPatch,
  ObservationSettingsView,
  ObservationUiStatus,
  R2ConfirmationPreview,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner UI Remote service for computer observation privacy indicators and instant revocation. */
    avenloObservationUi: ObservationUiRemote
  }
}

export type { ObservationUiRemoteOptions } from './remote-helpers.ts'

/**
 * Exposes live session consent status, change stream, global observation/control settings,
 * L0 ambient sense toggle, and immediate revocation to the owner's header capsule and settings page.
 */
export class ObservationUiRemote extends TypertRemoteService {
  private readonly seenSessions = new Set<SessionId>()
  private readonly settingsListeners = new Set<() => void>()
  private readonly coDriveListeners = new Set<() => void>()
  private readonly sessionStatusListeners = new Map<SessionId, Set<() => void>>()
  private readonly takeoverChangeListeners = new Set<(sessionId: SessionId) => void>()
  private readonly executingSessions = new Set<string>()
  private coDriveState: CoDriveEvent = { active: false, sessionId: '', phase: 'paused' }
  private desktopTakeoverRequired: boolean
  private takeover: {
    readonly id: string
    readonly sessionId: SessionId
    ready: ReturnType<typeof Promise.withResolvers<boolean>>
    armed: boolean
  } | undefined
  private readonly interrupts = new Map<string, Promise<CoDriveInterruptReceipt>>()
  private pendingLeaseEndTimer: ReturnType<typeof setTimeout> | undefined
  private localControlEnabled = false
  private localFeatureSettings: ObservationFeatureSettingsPatch = {}
  private controlToggleSeq = 0
  private ambientToggleSeq = 0
  private featureUpdateSeq = 0
  private readonly persistChains: Record<'control' | 'ambient' | 'feature', Promise<void>> = {
    control: Promise.resolve(),
    ambient: Promise.resolve(),
    feature: Promise.resolve(),
  }

  private enqueuePersist<T>(channel: 'control' | 'ambient' | 'feature', task: () => Promise<T>): Promise<T> {
    const run = this.persistChains[channel].then(task, task)
    this.persistChains[channel] = run.then(() => undefined, () => undefined)
    return run
  }

  private syncRemote<T>(signal: AbortSignal, run: () => T): Promise<T> {
    return new Promise((resolve) => {
      this.control(signal)
      resolve(run())
    })
  }

  private requireSessionId(rawSessionId: string): SessionId {
    const trimmed = rawSessionId.trim()
    if (trimmed.length === 0) {
      throw new Error('observation: sessionId 不能为空。')
    }
    const id = SessionId(trimmed)
    this.seenSessions.add(id)
    return id
  }

  private async toggleBooleanSetting(options: {
    readonly enabled: boolean
    readonly combined: AbortSignal
    readonly channel: 'control' | 'ambient'
    readonly nextSeq: () => number
    readonly readSeq: () => number
    readonly persist?: ((enabled: boolean) => Promise<void>) | undefined
    readonly onDisableSync: () => void
    readonly onEnableSync: () => void
    readonly rollbackLogPrefix: string
  }): Promise<void> {
    const seq = options.nextSeq()
    if (!options.enabled) {
      options.onDisableSync()
      this.notifySettingsChanged()
      await this.enqueuePersist(options.channel, async () => {
        if (seq !== options.readSeq()) return
        await options.persist?.(false)
      })
      return
    }
    const persistedTrue = await this.enqueuePersist(options.channel, async () => {
      if (seq !== options.readSeq() || options.combined.aborted) return false
      await options.persist?.(true)
      return true
    })
    if (options.combined.aborted) {
      if (persistedTrue && seq === options.readSeq()) {
        try {
          await this.enqueuePersist(options.channel, async () => {
            if (seq !== options.readSeq()) return
            await options.persist?.(false)
          })
        } catch (rollbackError) {
          this.ctx.logger.debug(`${options.rollbackLogPrefix}: %s`, rollbackError)
        }
      }
      options.combined.throwIfAborted()
    }
    if (seq !== options.readSeq()) return
    options.onEnableSync()
    this.notifySettingsChanged()
  }

  private notifySettingsChanged(): void { for (const listener of [...this.settingsListeners]) listener() }

  /** Drop session tracking metadata once a root session tears down. */
  forgetSession(sessionId: SessionId): void {
    this.endCoDriveSession(sessionId)
    this.seenSessions.delete(sessionId)
    this.sessionStatusListeners.delete(sessionId)
  }

  /** Wake active `watch(sessionId)` subscribers after runtime-only status transitions. */
  notifySessionStatus(sessionId: SessionId): void {
    const listeners = this.sessionStatusListeners.get(sessionId)
    if (listeners !== undefined) for (const listener of [...listeners]) listener()
  }

  private isTakeoverActivelyInFlight(sessionId: SessionId): boolean {
    const agents = this.ctx.get('agents')
    if (agents !== undefined && !agents.roots().some(root => root.session.id === sessionId)) {
      return false
    }
    if (this.options.isInFlightControl !== undefined) {
      return this.options.isInFlightControl(sessionId)
    }
    return this.coDriveState.active && this.coDriveState.sessionId === sessionId
  }

  /**
   * Request a physical takeover listener for the whole task, cleanly superseding any stale/idle
   * takeover slot held by a previous or ended session instead of deadlocking `waitCoDriveReady`.
   * @param sessionId - Root session requesting desktop control.
   */
  beginCoDriveSession(sessionId: SessionId): void {
    if (this.lifetime.aborted || this.takeover?.sessionId === sessionId) return
    if (this.takeover !== undefined) {
      if (this.desktopTakeoverRequired && this.isTakeoverActivelyInFlight(this.takeover.sessionId)) {
        return
      }
      this.retireTakeover()
    }
    this.takeover = { sessionId, id: randomUUID(), ready: Promise.withResolvers<boolean>(), armed: false }
    this.publishCoDriveState({ active: false, sessionId, phase: 'paused' })
    this.notifyTakeoverChanged(sessionId)
  }

  /** Synchronously read the active CoDrive takeover lease state for `sessionId` (zero I/O, zero wait). */
  getActiveTakeoverLease(sessionId: SessionId): {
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

  subscribeTakeoverChanges(listener: (sessionId: SessionId) => void): () => void {
    this.takeoverChangeListeners.add(listener)
    return () => { this.takeoverChangeListeners.delete(listener) }
  }

  private notifyTakeoverChanged(sessionId: SessionId): void {
    for (const listener of [...this.takeoverChangeListeners]) listener(sessionId)
  }

  /**
   * Wait for the desktop to confirm that its input listener is active.
   * @param sessionId - Root session that owns the requested lease.
   * @param signal - Cancels the wait when the pending action is withdrawn.
   * @returns Resolves when the lease is ready or the host requires no desktop bridge.
   */
  async waitCoDriveReady(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted(); this.lifetime.throwIfAborted()
    if (!this.desktopTakeoverRequired) return
    const lease = this.takeover
    if (!lease || lease.sessionId !== sessionId) throw new Error('桌面接管未就绪或已有其他会话在操作，已阻止输入。')
    if (!lease.armed) {
      const configured = this.options.takeoverReadyTimeoutMs
      const readyTimeoutMs = configured !== undefined && Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : 1_500
      const timeout = AbortSignal.timeout(readyTimeoutMs)
      try {
        await runWithAbortSignal(AbortSignal.any([this.lifetime, signal, timeout]), () => lease.ready.promise)
      } catch (error: unknown) {
        signal.throwIfAborted(); this.lifetime.throwIfAborted()
        if (timeout.aborted) throw new Error('桌面接管确认超时，已阻止输入。')
        throw error
      }
      signal.throwIfAborted(); this.lifetime.throwIfAborted()
    }
    if (!lease.armed || this.takeover !== lease || this.coDriveListeners.size === 0) throw new Error('桌面接管已失效，已阻止输入。')
  }

  /**
   * Acknowledge installation of the desktop input listener for the current takeover lease.
   * @param input - Root session and takeover identifiers from the desktop bridge.
   * @param signal - Cancellation signal for the owner's acknowledgement.
   * @returns Whether the acknowledgement matches the active, connected lease.
   */
  @Remote
  confirmCoDriveLease(input: { readonly sessionId: string; readonly takeoverId: string }, signal: AbortSignal): { armed: boolean } {
    this.control(signal)
    const lease = this.takeover
    if (!lease || lease.id !== input.takeoverId || lease.sessionId !== input.sessionId || !this.coDriveListeners.size) {
      return { armed: false }
    }
    lease.armed = true
    lease.ready.resolve(true)
    this.notifyTakeoverChanged(lease.sessionId)
    return { armed: true }
  }

  private retireTakeover(): void {
    const prev = this.takeover
    prev?.ready.resolve(false)
    this.takeover = undefined
    if (prev !== undefined) this.notifyTakeoverChanged(prev.sessionId)
  }

  /**
   * Publish a CoDrive overlay phase transition (`background` / `spotlight` / `paused`) to Ghost Spotlight & Pet HUD subscribers.
   * @param event - Sanitized CoDrive state frame.
   */
  publishCoDriveState(event: CoDriveEvent): void {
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

  /** Release any active or paused CoDrive overlay / `Esc` watch bound to `sessionId` when its turn exits or closes. */
  endCoDriveSession(sessionId: SessionId): void {
    const wasExecuting = this.executingSessions.delete(sessionId)
    if (this.takeover?.sessionId === sessionId) this.retireTakeover()
    if (this.coDriveState.sessionId !== sessionId || (!this.coDriveState.active && this.coDriveState.reason === 'turn_end')) {
      if (wasExecuting && this.executingSessions.size === 0 && this.coDriveState.controlState === 'executing') {
        this.coDriveState = { ...this.coDriveState, controlState: 'idle' }
        for (const listener of [...this.coDriveListeners]) listener()
      }
      return
    }
    this.publishCoDriveState({
      active: false,
      sessionId,
      phase: 'paused',
      reason: 'turn_end',
      controlState: this.executingSessions.size > 0 ? 'executing' : 'idle',
    })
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
    const profile: unknown = ctx.get('profileContext')
    this.desktopTakeoverRequired = typeof profile === 'object' && profile !== null && 'name' in profile && profile.name === 'desktop'
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('observation: 仅拥有者的用户界面可以查询或撤销电脑观察授权。')
    }
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private resolveSkillStore(): DesktopSkillStoreLike | undefined {
    const raw = this.options.skillStore
    return typeof raw === 'function' ? raw() : raw
  }

  private ambientFields(): Pick<ObservationUiStatus, 'ambientEnabled' | 'ambientCategory' | 'ambientPaused'> {
    const pulse = this.ambient?.current()
    return pulse === undefined ? {} : { ambientEnabled: pulse.enabled, ambientCategory: pulse.category, ambientPaused: pulse.paused }
  }

  private collectCandidateSessions(): Set<SessionId> {
    const ids = new Set<SessionId>(this.seenSessions)
    const agents = this.ctx.get('agents')
    if (agents !== undefined) {
      for (const root of agents.roots()) ids.add(root.session.id)
      for (const agent of agents.list()) ids.add(agent.session.id)
    }
    if (this.options.trackedSessions !== undefined) {
      for (const id of this.options.trackedSessions()) ids.add(id)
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
    const features = this.options.getFeatureSettings?.() ?? this.localFeatureSettings
    return {
      enableControl,
      ambientEnabled: pulse?.enabled ?? false,
      ambientCategory: pulse?.category ?? 'blind',
      ambientPaused: pulse?.paused ?? true,
      activeObserveSessions,
      activeControlSessions,
      ...sanitizeFeatureSettingsPatch(features),
    }
  }

  private buildStatus(rawSessionId: string): ObservationUiStatus {
    const id = this.requireSessionId(rawSessionId)
    const observeTargets = this.consent.activeTargets(id, 'observe')
    const controlTargets = this.consent.activeTargets(id, 'control')
    const snapshot = this.states.current(id)
    const active = observeTargets.length > 0 || controlTargets.length > 0
    const lastTarget = active
      ? (snapshot?.target ?? controlTargets[0] ?? observeTargets[0] ?? null)
      : null
    const liveVisionActive = this.options.isLiveVisionActive?.(id)
    const inFlightControl = this.options.isInFlightControl?.(id)
    return {
      active,
      observeTargets,
      controlTargets,
      lastTarget,
      updatedAt: active ? (snapshot?.observedAt ?? null) : null,
      ...this.ambientFields(),
      ...pickDefined({ liveVisionActive, inFlightControl }),
    }
  }

  /** Read the current `observe` and `control` privacy status for a Session. */
  @Remote
  status(sessionId: string, signal: AbortSignal): ObservationUiStatus {
    this.control(signal)
    return this.buildStatus(sessionId)
  }

  /** Stream real-time `observe` and `control` privacy status updates for a Session. */
  @Remote({ mode: 'stream' })
  watch(sessionId: string, signal: AbortSignal): AsyncIterable<ObservationUiStatus> {
    const combined = this.control(signal)
    const id = this.requireSessionId(sessionId)

    return streamObservationChanges(
      combined,
      () => this.buildStatus(id),
      sameObservationStatus,
      (wake) => {
        let runtimeListeners = this.sessionStatusListeners.get(id)
        if (runtimeListeners === undefined) {
          runtimeListeners = new Set<() => void>()
          this.sessionStatusListeners.set(id, runtimeListeners)
        }
        runtimeListeners.add(wake)
        const unsubscribe = this.consent.subscribe(id, wake)
        const unsubscribeAmbient = this.ambient?.subscribe(wake)
        return () => {
          unsubscribeAmbient?.()
          unsubscribe()
          runtimeListeners.delete(wake)
          if (runtimeListeners.size === 0) {
            this.sessionStatusListeners.delete(id)
          }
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
    return this.syncRemote(signal, () => this.buildSettingsView())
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
    return streamObservationChanges(
      combined,
      () => this.buildSettingsView(),
      sameObservationSettingsView,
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
    await this.toggleBooleanSetting({
      enabled,
      combined,
      channel: 'control',
      nextSeq: () => ++this.controlToggleSeq,
      readSeq: () => this.controlToggleSeq,
      persist: this.options.persistControlEnabled,
      onDisableSync: () => {
        this.localControlEnabled = false
        this.options.applyControlEnabledSync?.(false)
        const revoked = new Set(this.consent.revokeAllControlSessions())
        for (const sessionId of this.collectCandidateSessions()) {
          if (!revoked.has(sessionId)) this.consent.revokeControlSession(sessionId)
        }
      },
      onEnableSync: () => {
        this.localControlEnabled = true
        this.options.applyControlEnabledSync?.(true)
      },
      rollbackLogPrefix: 'observation: control persist rollback skipped',
    })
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
    void this.enqueuePersist('ambient', async () => {
      if (seq !== this.ambientToggleSeq) return
      await this.options.persistAmbientEnabled?.(enabled)
    }).catch((error: unknown) => {
      // Keep runtime pulse toggle responsive when disk persistence fails.
      this.ctx.logger.warn('observation: ambient persist failed after pulse toggle: %s', error)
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
    await this.toggleBooleanSetting({
      enabled,
      combined,
      channel: 'ambient',
      nextSeq: () => ++this.ambientToggleSeq,
      readSeq: () => this.ambientToggleSeq,
      persist: this.options.persistAmbientEnabled,
      onDisableSync: () => {
        this.ambient?.setEnabled(false)
      },
      onEnableSync: () => {
        this.ambient?.setEnabled(true)
      },
      rollbackLogPrefix: 'observation: ambient persist rollback skipped',
    })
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

  private async applyFeatureOrFastControlPatch(
    sanitizedPatch: ObservationFeatureSettingsPatch,
    combined: AbortSignal,
    persistHook: ((patch: ObservationFeatureSettingsPatch) => Promise<ObservationFeatureSettingsPatch | void>) | undefined,
  ): Promise<ObservationSettingsView> {
    const seq = ++this.featureUpdateSeq
    const persisted = await this.enqueuePersist('feature', async () => {
      if (seq !== this.featureUpdateSeq || combined.aborted) return undefined
      return await persistHook?.(sanitizedPatch)
    })
    combined.throwIfAborted()
    if (seq !== this.featureUpdateSeq) return this.buildSettingsView()
    const merged: ObservationFeatureSettingsPatch = {
      ...this.localFeatureSettings,
      ...sanitizedPatch,
      ...(persisted ?? {}),
    }
    this.localFeatureSettings = sanitizeFeatureSettingsPatch(merged)
    this.notifySettingsChanged()
    return this.buildSettingsView()
  }

  /**
   * Owner-only update for Vision Grounder sidecar (`groundingEndpoint`, `groundingModel`) and
   * Co-Driving / Ghost Spotlight toggles (`coDriveEnabled`, `spotlightEnabled`), persisted atomically
   * to `$DSH_HOME/avenlo/observation/settings.json` before notifying `watchSettings` subscribers.
   * @param patch - Partial feature settings patch.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link ObservationSettingsView}.
   */
  @Remote
  async setFeatureSettings(
    patch: ObservationFeatureSettingsPatch,
    signal: AbortSignal,
  ): Promise<ObservationSettingsView> {
    const combined = this.control(signal)
    const fastFields = validateFastControlPatch(patch)
    const sanitizedPatch: ObservationFeatureSettingsPatch = pickDefined({
      groundingEndpoint: patch.groundingEndpoint?.trim(),
      groundingModel: patch.groundingModel?.trim(),
      coDriveEnabled: typeof patch.coDriveEnabled === 'boolean' ? patch.coDriveEnabled : undefined,
      spotlightEnabled: typeof patch.spotlightEnabled === 'boolean' ? patch.spotlightEnabled : undefined,
      ...fastFields,
    })
    return this.applyFeatureOrFastControlPatch(sanitizedPatch, combined, this.options.persistFeatureSettings)
  }

  /**
   * Owner-only update for Windows fast-mouse speed profile, default dry-run mode, and corner fail-safe
   * kill-switch settings, persisted atomically to `$DSH_HOME/avenlo/observation/settings.json` and
   * broadcast to `watchSettings` subscribers.
   * @param patch - Partial fast-control settings patch.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link ObservationSettingsView}.
   */
  @Remote
  async setFastControlSettings(
    patch: FastControlSettingsPatch,
    signal: AbortSignal,
  ): Promise<ObservationSettingsView> {
    const combined = this.control(signal)
    const sanitizedPatch = validateFastControlPatch(patch)
    const hook = this.options.persistFastControlSettings ?? this.options.persistFeatureSettings
    return this.applyFeatureOrFastControlPatch(sanitizedPatch, combined, hook)
  }

  /** Immediately revoke all `observe` and `control` grants for a Session and clear its `pluginState`. */
  @Remote
  revoke(sessionId: string, signal: AbortSignal): Promise<ObservationUiStatus> {
    return this.syncRemote(signal, () => {
      const id = this.requireSessionId(sessionId)
      this.consent.revokeSession(id)
      this.states.clear(id)
      return this.buildStatus(id)
    })
  }

  /** Owner-only global panic revocation clearing all permissions and states across every session. */
  @Remote
  revokeAllGlobal(signal: AbortSignal): Promise<ObservationSettingsView> {
    return this.syncRemote(signal, () => {
      this.revokeAllSynchronously()
      return this.buildSettingsView()
    })
  }

  /** Owner-only global panic revocation across all tracked sessions. */
  @Remote
  revokeAll(signal: AbortSignal): Promise<void> {
    return this.syncRemote(signal, () => {
      this.revokeAllSynchronously()
    })
  }

  /** Owner-only no-op stream retained for client/desktop RPC compatibility (R2 prompts removed). */
  @Remote({ mode: 'stream' })
  watchR2Prompt(sessionId: string, signal: AbortSignal): AsyncIterable<R2ConfirmationPreview | null> {
    const combined = this.control(signal)
    this.requireSessionId(sessionId)
    return streamObservationChanges(
      combined,
      () => null,
      () => true,
      () => () => {},
    )
  }

  /** Owner-only lookup retained for client/desktop RPC compatibility (always returns `null`). */
  @Remote
  getR2Preview(_sessionId: string, _token: string, signal: AbortSignal): R2ConfirmationPreview | null {
    this.control(signal)
    return null
  }

  /**
   * Owner-only stream broadcasting CoDrive Spotlight/Pet state transitions (`background` | `spotlight` | `paused`).
   * @param signal - Stream cancellation signal.
   * @returns Async iterable of {@link CoDriveEvent} frames.
   */
  @Remote({ mode: 'stream' })
  watchCoDrive(signal: AbortSignal): AsyncIterable<CoDriveEvent> {
    const combined = this.control(signal)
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
          this.options.onCoDriveSubscriberChange?.(this.coDriveListeners.size)
          if (this.takeover && !this.takeover.armed) this.publishCoDriveState(this.coDriveState)
        }
        const disconnected = () => {
          combined.removeEventListener('abort', disconnected)
          if (!this.coDriveListeners.delete(wake) || this.coDriveListeners.size > 0) return
          const lease = this.takeover
          if (lease) {
            lease.armed = false
            lease.ready = Promise.withResolvers<boolean>()
            this.notifyTakeoverChanged(lease.sessionId)
            if (this.pendingLeaseEndTimer === undefined) {
              this.pendingLeaseEndTimer = setTimeout(() => {
                this.pendingLeaseEndTimer = undefined
                if (!this.coDriveListeners.size && this.takeover === lease) this.endCoDriveSession(lease.sessionId)
              }, 1_500)
              this.pendingLeaseEndTimer.unref()
            }
          }
          this.options.onCoDriveSubscriberChange?.(0)
        }
        combined.addEventListener('abort', disconnected, { once: true })
        if (combined.aborted) disconnected()
        return disconnected
      },
    )
  }

  /**
   * Interrupt control and reuse a matching lease-scoped receipt on transport retries.
   * @param input - Target session, interruption reason, mode and optional lease and request IDs.
   * @param signal - Cancellation signal for the owner's request.
   * @returns Interruption status and the independently reported state of native modifier release.
   */
  @Remote
  async interruptCoDrive(input: CoDriveInterruptInput, signal: AbortSignal): Promise<CoDriveInterruptReceipt> {
    this.control(signal)
    const { requestId, takeoverId } = input
    if (!requestId && !takeoverId) return this.applyInterrupt(input)
    if (!requestId || !takeoverId || !input.sessionId || requestId.length > 80 || takeoverId.length > 80) {
      throw new Error('中断请求缺少有效的任务或请求标识。')
    }
    const key = JSON.stringify([input.sessionId, takeoverId, requestId, input.reason, input.mode])
    const prior = this.interrupts.get(key)
    if (prior) return prior
    const mismatchedActive = this.takeover !== undefined
      && (this.takeover.id !== takeoverId || this.takeover.sessionId !== input.sessionId)
    if (mismatchedActive || (this.takeover === undefined && input.reason !== 'panic')) {
      return { interrupted: false, elapsedMs: 0, releasedModifiers: false, modifierStatus: 'unconfirmed', requestId, takeoverId }
    }
    const result = this.applyInterrupt(input)
    if (this.interrupts.size >= 32) {
      const oldest = this.interrupts.keys().next().value
      if (oldest !== undefined) this.interrupts.delete(oldest)
    }
    this.interrupts.set(key, result)
    return result
  }

  private async applyInterrupt(input: CoDriveInterruptInput): Promise<CoDriveInterruptReceipt> {
    const startedAt = performance.now()
    const reason = input.reason ?? 'wm_input'
    const targetSession = input.sessionId?.trim()
    const targetSid = targetSession ? SessionId(targetSession) : undefined
    const softYield = (reason === 'wm_input' || reason === 'esc') && targetSid !== undefined && input.mode !== 'hard_revoke'
      && (input.mode === 'soft_yield' || this.options.shouldSoftYieldCoDrive?.(targetSid) === true)
    if (!softYield && (!targetSid || targetSid === this.takeover?.sessionId)) this.retireTakeover()
    let softYielded = false
    if (softYield) {
      try {
        softYielded = this.options.onCoDriveSoftYield?.(targetSid) === true
      } catch (error) {
        this.ctx.logger.warn('observation: soft yield failed, revoking control: %s', error)
      }
    }
    if (!softYielded) {
      if (targetSid) this.consent.revokeControlSession(targetSid)
      else {
        const revoked = new Set(this.consent.revokeAllControlSessions())
        for (const id of this.collectCandidateSessions()) {
          if (!revoked.has(id)) this.consent.revokeControlSession(id)
        }
      }
    }
    this.publishCoDriveState({ active: false, sessionId: targetSession ?? this.coDriveState.sessionId, phase: 'paused', reason })
    let modifierStatus: CoDriveInterruptReceipt['modifierStatus'] = 'unconfirmed'
    if (this.options.onCoDriveInterrupt) {
      try {
        const release = await this.options.onCoDriveInterrupt({
          ...pickDefined({ sessionId: targetSession }), reason, mode: softYielded ? 'soft_yield' : 'hard_revoke',
        })
        if (release === true) modifierStatus = 'confirmed'
        else if (release === 'not_needed') modifierStatus = 'not_needed'
      } catch (error) {
        this.ctx.logger.warn('observation: onCoDriveInterrupt modifier release failed: %s', error)
      }
    }
    return {
      interrupted: true,
      elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
      releasedModifiers: modifierStatus === 'confirmed',
      modifierStatus,
      ...pickDefined({ requestId: input.requestId, takeoverId: input.takeoverId, softYielded: softYielded || undefined }),
    }
  }

  /**
   * Deliver the same interruption receipt over the multiplexed desktop stream.
   * @param input - Interruption request with identifiers shared across transport retries.
   * @param signal - Cancellation signal for the owner's stream.
   * @returns A single receipt reporting interruption and native modifier release separately.
   */
  @Remote({ mode: 'stream' })
  async *coDriveInterruptStream(input: CoDriveInterruptInput, signal: AbortSignal): AsyncIterable<CoDriveInterruptReceipt> {
    yield await this.interruptCoDrive(input, signal)
  }

  /**
   * Owner-only idle worker hibernation hook disposing persistent OCR and CUA worker processes
   * when no requests are active.
   * @param signal - Request cancellation signal.
   * @returns Confirmation object `{ hibernated: true }` once idle workers are disposed.
   */
  @Remote
  async hibernate(signal: AbortSignal): Promise<{ readonly hibernated: true }> {
    const combined = this.control(signal)
    combined.throwIfAborted()
    await this.options.onHibernate?.()
    return { hibernated: true }
  }

  /**
   * Owner-only listing of user-confirmed desktop automation skill recipes persisted in {@link DesktopSkillStore}.
   * @param signal - Request cancellation signal.
   * @returns Sanitized saved desktop skill recipes sorted deterministically.
   */
  @Remote
  async listDesktopSkills(signal: AbortSignal): Promise<readonly DesktopSkillRecipeView[]> {
    const combined = this.control(signal)
    return listDesktopSkillsFromStore(this.resolveSkillStore(), combined)
  }

  /**
   * Owner-only inspection of one saved desktop automation skill recipe by identifier.
   * @param skillId - Target desktop skill recipe identifier.
   * @param signal - Request cancellation signal.
   * @returns Sanitized recipe when found, or `null` when absent.
   */
  @Remote
  async getDesktopSkill(skillId: string, signal: AbortSignal): Promise<DesktopSkillRecipeView | null> {
    const combined = this.control(signal)
    return getDesktopSkillFromStore(this.resolveSkillStore(), skillId, combined)
  }

  /**
   * Owner-only deletion of one saved desktop automation skill recipe by identifier.
   * @param skillId - Target desktop skill recipe identifier to delete.
   * @param signal - Request cancellation signal.
   * @returns Deletion confirmation `{ deleted, skillId }`.
   */
  @Remote
  async deleteDesktopSkill(skillId: string, signal: AbortSignal): Promise<{ readonly deleted: boolean; readonly skillId: string }> {
    return deleteDesktopSkillFromStore(this.resolveSkillStore(), skillId, this.control(signal))
  }

  private revokeAllSynchronously(): void {
    if (this.takeover) this.endCoDriveSession(this.takeover.sessionId)
    this.options.onGlobalRevoke?.()
    this.ambient?.clearBufferedFrames?.()
    const candidates = this.collectCandidateSessions()
    const revoked = this.consent.revokeAllSessions()
    for (const sessionId of candidates) this.consent.revokeSession(sessionId)
    for (const id of new Set<SessionId>([...revoked, ...candidates, ...this.states.clearAll()])) this.states.clear(id)
    this.notifySettingsChanged()
  }
}

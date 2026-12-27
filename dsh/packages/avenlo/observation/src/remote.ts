/**
 * Owner-only Typert Remote surface exposing per-session observation/control privacy status,
 * hot-toggled Tier-2 desktop control settings, L0 ambient sensing persistence, and one-click revocation.
 * @module @deepseek-ai/dsh-avenlo-observation/src/remote
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { ObservationConsentManager } from './consent.ts'
import { listRootAgents } from './agent-utils.ts'
import { pickDefined } from './internal-utils.ts'
import { CoDriveTakeoverController } from './remote-codrive.ts'
import {
  runBooleanSettingToggle,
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

/** Fresh frame age ceiling matching `packages/avenlo/voice/src/realtime-frame.ts` (`MAX_FRAME_AGE_MS`). */
const LIVE_VIDEO_MAX_FRAME_AGE_MS = 2_000
/** Degraded low-FPS frame age ceiling before reporting `video_unavailable`. */
const LOW_FPS_VIDEO_MAX_FRAME_AGE_MS = 6_000

type ObservationMediaState = 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
type ObservationUiStatusWithMedia = ObservationUiStatus & {
  readonly mediaState?: ObservationMediaState
}

/**
 * Exposes live session consent status, change stream, global observation/control settings,
 * L0 ambient sense toggle, and immediate revocation to the owner's header capsule and settings page.
 */
export class ObservationUiRemote extends TypertRemoteService {
  private readonly seenSessions = new Set<SessionId>()
  private readonly settingsListeners = new Set<() => void>()
  private readonly sessionStatusListeners = new Map<SessionId, Set<() => void>>()
  private readonly coDrive: CoDriveTakeoverController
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

  private requireSessionId(rawSessionId: string): SessionId {
    const trimmed = rawSessionId.trim()
    if (trimmed.length === 0) {
      throw new Error('observation: sessionId 不能为空。')
    }
    const id = SessionId(trimmed)
    this.seenSessions.add(id)
    return id
  }

  private toggleBooleanSetting(options: {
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
    return runBooleanSettingToggle({
      ...options,
      enqueuePersist: (channel, task) => this.enqueuePersist(channel, task),
      notifySettingsChanged: () => { this.notifySettingsChanged() },
      onRollbackError: (error) => { this.ctx.logger.debug(`${options.rollbackLogPrefix}: %s`, error) },
    })
  }

  private notifySettingsChanged(): void { for (const listener of [...this.settingsListeners]) listener() }

  /** Drop session tracking metadata once a root session tears down.
   * @param sessionId - Root session identifier to stop tracking.
   */
  forgetSession(sessionId: SessionId): void {
    this.endCoDriveSession(sessionId)
    this.seenSessions.delete(sessionId)
    this.sessionStatusListeners.delete(sessionId)
  }

  /** Wake active `watch(sessionId)` subscribers after runtime-only status transitions.
   * @param sessionId - Root session identifier whose status subscribers should wake.
   */
  notifySessionStatus(sessionId: SessionId): void {
    const listeners = this.sessionStatusListeners.get(sessionId)
    if (listeners !== undefined) for (const listener of [...listeners]) listener()
  }

  private isTakeoverActivelyInFlight(sessionId: SessionId): boolean {
    const agents = this.ctx.get('agents')
    if (agents !== undefined && !listRootAgents(agents).some(root => root.session.id === sessionId)) {
      return false
    }
    if (this.options.isInFlightControl !== undefined) {
      return this.options.isInFlightControl(sessionId)
    }
    return this.coDrive.isActiveCoDriveSession(sessionId)
  }

  /**
   * Request a physical takeover listener for the whole task, cleanly superseding any stale/idle
   * takeover slot held by a previous or ended session instead of deadlocking `waitCoDriveReady`.
   * @param sessionId - Root session requesting desktop control.
   */
  beginCoDriveSession(sessionId: SessionId): void {
    this.coDrive.beginSession(sessionId)
  }

  /** Synchronously read the active CoDrive takeover lease state for `sessionId` (zero I/O, zero wait).
   * @param sessionId - Root session identifier whose takeover lease state to inspect.
   * @returns Lease readiness state, requirement flag, and listener connectivity.
   */
  getActiveTakeoverLease(sessionId: SessionId): {
    readonly leaseId?: string
    readonly armed: boolean
    readonly required: boolean
    readonly listenersConnected: boolean
  } {
    return this.coDrive.getActiveLease(sessionId)
  }

  /** Subscribe to CoDrive takeover lease state changes.
   * @param listener - Callback receiving the affected root session identifier.
   * @returns Idempotent unsubscribe callback.
   */
  subscribeTakeoverChanges(listener: (sessionId: SessionId) => void): () => void {
    return this.coDrive.subscribeTakeoverChanges(listener)
  }

  /**
   * Wait for the desktop to confirm that its input listener is active.
   * @param sessionId - Root session that owns the requested lease.
   * @param signal - Cancels the wait when the pending action is withdrawn.
   * @returns Resolves when the lease is ready or the host requires no desktop bridge.
   */
  waitCoDriveReady(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    return this.coDrive.waitReady(sessionId, signal)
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
    return this.coDrive.confirmLease(input)
  }

  /**
   * Publish a CoDrive overlay phase transition (`background` / `spotlight` / `paused`) to Ghost Spotlight & Pet HUD subscribers.
   * @param event - Sanitized CoDrive state frame.
   */
  publishCoDriveState(event: CoDriveEvent): void {
    this.coDrive.publishState(event)
  }

  /** Release any active or paused CoDrive overlay / `Esc` watch bound to `sessionId` when its turn exits or closes.
   * @param sessionId - Root session identifier whose CoDrive session is ending.
   */
  endCoDriveSession(sessionId: SessionId): void {
    this.coDrive.endSession(sessionId)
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
    const initialDesktopTakeoverRequired = typeof profile === 'object' && profile !== null && 'name' in profile && profile.name === 'desktop'
    this.coDrive = new CoDriveTakeoverController({
      lifetime,
      initialDesktopTakeoverRequired,
      options,
      isTakeoverActivelyInFlight: sessionId => this.isTakeoverActivelyInFlight(sessionId),
      revokeControlSession: (id) => { this.consent.revokeControlSession(id) },
      revokeAllControlSessions: () => this.consent.revokeAllControlSessions(),
      collectCandidateSessions: () => this.collectCandidateSessions(),
      logWarn: (message, error) => { this.ctx.logger.warn(message, error) },
    })
  }

  private control(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('observation: 仅拥有者的用户界面可以查询或撤销电脑观察授权。')
    }
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private controlReady(signal: AbortSignal): Promise<AbortSignal> {
    const combined = this.control(signal)
    return Promise.resolve(combined)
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
      for (const root of listRootAgents(agents)) ids.add(root.session.id)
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

  private resolveMediaState(
    id: SessionId,
    active: boolean,
    liveVisionActive: boolean | undefined,
  ): ObservationMediaState {
    const pulse = this.ctx.get('avenloDesktopPulse') ?? this.ambient
    const liveActive = liveVisionActive ?? pulse?.isLiveVisionActive?.(id) ?? false
    if (!liveActive) {
      return active ? 'video_unavailable' : 'audio_only'
    }
    const frame = pulse?.peekLiveFrame?.(id, undefined, { allowScreenTarget: true })
    if (frame === undefined || frame.pngBytes.byteLength === 0) {
      return 'video_unavailable'
    }
    if (
      pulse?.isLiveFrameCurrent !== undefined
      && !pulse.isLiveFrameCurrent(id, frame.capturedAt, frame.target, { allowScreenTarget: true })
    ) {
      return 'video_unavailable'
    }
    const ageMs = Date.now() - frame.capturedAt
    if (ageMs >= 0 && ageMs < LIVE_VIDEO_MAX_FRAME_AGE_MS) {
      return 'live_video'
    }
    if (ageMs >= LIVE_VIDEO_MAX_FRAME_AGE_MS && ageMs < LOW_FPS_VIDEO_MAX_FRAME_AGE_MS) {
      return 'low_fps_video'
    }
    return 'video_unavailable'
  }

  private buildStatus(rawSessionId: string): ObservationUiStatusWithMedia {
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
    const mediaState = this.resolveMediaState(id, active, liveVisionActive)
    return {
      active,
      observeTargets,
      controlTargets,
      lastTarget,
      updatedAt: active ? (snapshot?.observedAt ?? null) : null,
      ...this.ambientFields(),
      ...pickDefined({ liveVisionActive, inFlightControl, mediaState }),
    }
  }

  /** Read the current `observe` and `control` privacy status for a Session.
   * @param sessionId - Target root session identifier.
   * @param signal - Request cancellation signal.
   * @returns Current {@link ObservationUiStatus} snapshot.
   */
  @Remote
  status(sessionId: string, signal: AbortSignal): ObservationUiStatus & {
    readonly mediaState?: 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
  } {
    this.control(signal)
    return this.buildStatus(sessionId)
  }

  /** Stream real-time `observe` and `control` privacy status updates for a Session.
   * @param sessionId - Target root session identifier.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable of distinct {@link ObservationUiStatus} snapshots.
   */
  @Remote({ mode: 'stream' })
  watch(sessionId: string, signal: AbortSignal): AsyncIterable<ObservationUiStatus & {
    readonly mediaState?: 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
  }> {
    const combined = this.control(signal)
    const id = this.requireSessionId(sessionId)

    return streamObservationChanges(
      combined,
      () => this.buildStatus(id),
      (left, right) => sameObservationStatus(left, right) && left.mediaState === right.mediaState,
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
  async getSettings(signal: AbortSignal): Promise<ObservationSettingsView> {
    await this.controlReady(signal)
    return this.buildSettingsView()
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
  async setAmbientEnabled(enabled: boolean, signal: AbortSignal): Promise<ObservationUiStatus & {
    readonly mediaState?: 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
  }> {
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
    const primaryRoot = listRootAgents(this.ctx.get('agents'))[0]
    if (primaryRoot !== undefined) {
      return this.buildStatus(primaryRoot.session.id)
    }
    return {
      active: false,
      observeTargets: [],
      controlTargets: [],
      lastTarget: null,
      updatedAt: null,
      mediaState: 'audio_only',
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

  /** Immediately revoke all `observe` and `control` grants for a Session and clear its `pluginState`.
   * @param sessionId - Target root session identifier.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link ObservationUiStatus} after revocation.
   */
  @Remote
  async revoke(sessionId: string, signal: AbortSignal): Promise<ObservationUiStatus & {
    readonly mediaState?: 'live_video' | 'low_fps_video' | 'audio_only' | 'video_unavailable'
  }> {
    await this.controlReady(signal)
    const id = this.requireSessionId(sessionId)
    this.consent.revokeSession(id)
    this.states.clear(id)
    return this.buildStatus(id)
  }

  /** Owner-only global panic revocation clearing all permissions and states across every session.
   * @param signal - Request cancellation signal.
   * @returns Updated {@link ObservationSettingsView} after global revocation.
   */
  @Remote
  async revokeAllGlobal(signal: AbortSignal): Promise<ObservationSettingsView> {
    await this.controlReady(signal)
    this.revokeAllSynchronously()
    return this.buildSettingsView()
  }

  /** Owner-only global panic revocation across all tracked sessions.
   * @param signal - Request cancellation signal.
   */
  @Remote
  async revokeAll(signal: AbortSignal): Promise<void> {
    await this.controlReady(signal)
    this.revokeAllSynchronously()
  }

  /** Owner-only no-op stream retained for client/desktop RPC compatibility (R2 prompts removed).
   * @param sessionId - Target session identifier.
   * @param signal - Stream cancellation signal.
   * @returns Async iterable yielding `null`.
   */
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

  /** Owner-only lookup retained for client/desktop RPC compatibility (always returns `null`).
   * @param _sessionId - Unused session identifier retained for RPC compatibility.
   * @param _token - Unused preview token retained for RPC compatibility.
   * @param signal - Request cancellation signal.
   * @returns Always `null`.
   */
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
    return this.coDrive.watchStream(combined)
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
    return this.coDrive.interrupt(input)
  }

  /**
   * Deliver the same interruption receipt over the multiplexed desktop stream.
   * @param input - Interruption request with identifiers shared across transport retries.
   * @param signal - Cancellation signal for the owner's stream.
   * @returns A single receipt reporting interruption and native modifier release separately.
   */
  @Remote({ mode: 'stream' })
  coDriveInterruptStream(input: CoDriveInterruptInput, signal: AbortSignal): AsyncIterable<CoDriveInterruptReceipt> {
    this.control(signal)
    const run = () => this.coDrive.interrupt(input)
    return (async function* () {
      yield await run()
    })()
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
    const combined = this.control(signal)
    return deleteDesktopSkillFromStore(this.resolveSkillStore(), skillId, combined)
  }

  private revokeAllSynchronously(): void {
    const activeTakeoverSession = this.coDrive.activeTakeoverSessionId()
    if (activeTakeoverSession !== undefined) this.endCoDriveSession(activeTakeoverSession)
    this.options.onGlobalRevoke?.()
    this.ambient?.clearBufferedFrames?.()
    const candidates = this.collectCandidateSessions()
    const revoked = this.consent.revokeAllSessions()
    for (const sessionId of candidates) this.consent.revokeSession(sessionId)
    for (const id of new Set<SessionId>([...revoked, ...candidates, ...this.states.clearAll()])) this.states.clear(id)
    this.notifySettingsChanged()
  }
}

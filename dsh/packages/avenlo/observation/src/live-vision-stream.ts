/**
 * Continuous active-session live screen vision streaming (`2.5–4 fps` volatile RAM ring)
 * running independently of L0 `ambientEnabled` strictly while a session holds active Tier-1 `observe`
 * or Tier-2 `control` consent. Zero timers when idle, zero disk writes, immediate zero-wipe on
 * privacy/sensitive windows, panic-silent, consent revocation, or disposal.
 * @module @deepseek-ai/dsh-avenlo-observation/src/live-vision-stream
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import { computeLumaMadScore, WATCH_THUMB_BYTES } from './ambient-sense.ts'
import { classifyForegroundSample } from './ambient-sense.ts'
import { runWithAbortSignal } from './internal-utils.ts'
import {
  arePngBytesEqual,
  computeLiveVisionIntervalMs,
  copyWatchFrame,
  hasSessionVisionConsent,
  isWindowTarget,
  LIVE_VISION_ACTIVE_INTERVAL_MS,
  LIVE_VISION_KEYFRAME_MAX_AGE_MS,
  LIVE_VISION_MAD_CHANGE_THRESHOLD,
  LIVE_VISION_RING_CAPACITY,
  LIVE_VISION_RING_MAX_BYTES,
  LIVE_VISION_STATIC_INTERVAL_MS,
  LIVE_VISION_STATIC_STEP_COUNT,
  LIVE_VISION_TICK_TIMEOUT_MS,
  pushWatchFrameToRing,
  resolveSessionVisionTarget,
  retainSessionLuma,
  targetsMatch,
  wipeLiveVisionStateBuffers,
  type LiveVisionSessionState,
} from './live-vision-helpers.ts'
import { createLiveVisionDesktopPulse } from './live-vision-pulse.ts'
import type {
  ObservationBackend,
  RawWatchThumbnailSample,
  ScreenInspectionResult,
  WatchBufferedFrame,
} from './types.ts'
import { DEFAULT_STANDARD_SCREENSHOT_DIMENSION, reportObservationUnexpectedFallback } from './ui-tree-utils.ts'

export {
  computeLiveVisionIntervalMs,
  createLiveVisionDesktopPulse,
  hasSessionVisionConsent,
  LIVE_VISION_ACTIVE_INTERVAL_MS,
  LIVE_VISION_KEYFRAME_MAX_AGE_MS,
  LIVE_VISION_MAD_CHANGE_THRESHOLD,
  LIVE_VISION_RING_CAPACITY,
  LIVE_VISION_RING_MAX_BYTES,
  LIVE_VISION_STATIC_INTERVAL_MS,
  LIVE_VISION_STATIC_STEP_COUNT,
  LIVE_VISION_TICK_TIMEOUT_MS,
  resolveSessionVisionTarget,
}

/** Options configuring {@link LiveVisionStreamManager}. */
export interface LiveVisionStreamOptions {
  /** Resolver returning the active {@link ObservationBackend}. */
  readonly resolveBackend: () => ObservationBackend
  /** Predicate verifying whether `sessionId` holds active `observe` or `control` consent for `target`. */
  readonly hasObserveConsent: (sessionId: SessionId, target?: string) => boolean
  /** Host checks the exact window grant separately from local screen/keyboard access. */
  readonly hasVoiceWindowGrant?: (sessionId: SessionId, target: string) => boolean
  /** Optional resolver selecting the primary active consented target for `sessionId`. */
  readonly resolvePrimaryTarget?: (sessionId: SessionId) => string | undefined
  /** Optional external panic-silent predicate (`true` halts and zero-wipes all sessions). */
  readonly isPanicSilent?: () => boolean
  /** Active polling interval in milliseconds when motion occurs (default `300`). */
  readonly activeIntervalMs?: number
  /** Static polling interval ceiling in milliseconds after consecutive static ticks (default `900`). */
  readonly staticIntervalMs?: number
  /** Normalized `64x36` luma MAD threshold triggering active refresh (default `0.035`). */
  readonly madChangeThreshold?: number
  /** Maximum volatile RAM keyframe age in milliseconds before refreshing on a static screen (default `1500`). */
  readonly keyframeMaxAgeMs?: number
  /** Per-tick capture timeout in milliseconds, clamped to `<= 3000ms` (default `3000`). */
  readonly tickTimeoutMs?: number
  /** Per-session volatile RAM ring buffer total byte ceiling (default `16 MiB`). */
  readonly maxRingBytes?: number
  /** Clock provider returning epoch milliseconds (default `Date.now`). */
  readonly now?: () => number
  /** When `false`, disables automatic background `setTimeout` scheduling while still supporting explicit ticks (default `true`). */
  readonly enableTimers?: boolean
  /** Optional hook mirroring verified window inspections (geometry, activeWindow, screenshot) into `ObservationCaptureStore`. */
  readonly onWindowInspected?: (sessionId: SessionId, inspected: ScreenInspectionResult) => void
}

/**
 * Manages per-session continuous live screen vision streaming (`2.5–4 fps` volatile RAM 2-frame ring)
 * strictly gated by active Tier-1 `observe` or Tier-2 `control` consent, independent of L0 `ambientEnabled`.
 */
export class LiveVisionStreamManager {
  private readonly resolveBackend: () => ObservationBackend
  private readonly hasObserveConsent: (sessionId: SessionId, target?: string) => boolean
  private readonly hasVoiceWindowGrant: (sessionId: SessionId, target: string) => boolean
  private readonly resolvePrimaryTarget: (sessionId: SessionId) => string | undefined
  private readonly externalPanicSilent: (() => boolean) | undefined
  private readonly activeIntervalMs: number
  private readonly staticIntervalMs: number
  private readonly madChangeThreshold: number
  private readonly keyframeMaxAgeMs: number
  private readonly tickTimeoutMs: number
  private readonly maxRingBytes: number
  private readonly now: () => number
  private readonly enableTimers: boolean
  private readonly onWindowInspected: ((sessionId: SessionId, inspected: ScreenInspectionResult) => void) | undefined

  private readonly sessions = new Map<SessionId, LiveVisionSessionState>()
  private readonly listeners = new Set<(sessionId: SessionId) => void>()
  private panicSilent = false
  private disposed = false

  constructor(options: LiveVisionStreamOptions) {
    this.resolveBackend = options.resolveBackend
    this.hasObserveConsent = options.hasObserveConsent
    this.hasVoiceWindowGrant = options.hasVoiceWindowGrant ?? options.hasObserveConsent
    this.resolvePrimaryTarget = options.resolvePrimaryTarget ?? (sid => (options.hasObserveConsent(sid) ? 'screen' : undefined))
    this.externalPanicSilent = options.isPanicSilent
    this.activeIntervalMs = options.activeIntervalMs === undefined
      ? LIVE_VISION_ACTIVE_INTERVAL_MS
      : Math.max(1, Math.trunc(options.activeIntervalMs))
    this.staticIntervalMs = options.staticIntervalMs === undefined
      ? LIVE_VISION_STATIC_INTERVAL_MS
      : Math.max(this.activeIntervalMs, Math.trunc(options.staticIntervalMs))
    this.madChangeThreshold = options.madChangeThreshold ?? LIVE_VISION_MAD_CHANGE_THRESHOLD
    this.keyframeMaxAgeMs = options.keyframeMaxAgeMs === undefined
      ? LIVE_VISION_KEYFRAME_MAX_AGE_MS
      : Math.max(1, Math.trunc(options.keyframeMaxAgeMs))
    this.tickTimeoutMs = options.tickTimeoutMs === undefined
      ? LIVE_VISION_TICK_TIMEOUT_MS
      : Math.min(LIVE_VISION_TICK_TIMEOUT_MS, Math.max(1, Math.trunc(options.tickTimeoutMs)))
    this.maxRingBytes = options.maxRingBytes === undefined
      ? LIVE_VISION_RING_MAX_BYTES
      : Math.max(1, Math.trunc(options.maxRingBytes))
    this.now = options.now ?? Date.now
    this.enableTimers = options.enableTimers !== false
    this.onWindowInspected = options.onWindowInspected
  }

  private isEffectivePanicSilent(): boolean {
    return this.panicSilent || this.externalPanicSilent?.() === true
  }

  private notify(sessionId: SessionId): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(sessionId)
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('live-vision listener failed', error, 'policy')
      }
    }
  }

  private clearSessionTimer(state: LiveVisionSessionState): void {
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  private wipeStateBuffers(state: LiveVisionSessionState): void {
    wipeLiveVisionStateBuffers(state)
  }

  private pushFrame(state: LiveVisionSessionState, frame: WatchBufferedFrame): boolean {
    return pushWatchFrameToRing(state, frame, this.maxRingBytes)
  }

  private enterPrivacyPause(state: LiveVisionSessionState): void {
    const wasActive = state.active && !state.privacyPaused
    const inFlight = state.inFlight
    state.inFlight = undefined
    this.wipeStateBuffers(state)
    inFlight?.abort(new Error('live vision paused by foreground privacy guard'))
    state.privacyPaused = true
    state.consecutiveStaticTicks = LIVE_VISION_STATIC_STEP_COUNT
    state.currentIntervalMs = this.staticIntervalMs
    if (wasActive) {
      this.notify(state.sessionId)
    }
  }

  private scheduleTimer(state: LiveVisionSessionState, delayOverrideMs?: number): void {
    this.clearSessionTimer(state)
    if (this.disposed || !this.enableTimers || !state.active || this.isEffectivePanicSilent()) {
      return
    }
    const delayMs = delayOverrideMs ?? (state.privacyPaused ? this.staticIntervalMs : state.currentIntervalMs)
    state.timer = setTimeout(() => {
      state.timer = undefined
      void this.runScheduledTick(state.sessionId)
    }, Math.max(0, delayMs))
    state.timer.unref()
  }

  private async runScheduledTick(sessionId: SessionId): Promise<void> {
    if (this.disposed || this.isEffectivePanicSilent()) return
    const state = this.sessions.get(sessionId)
    if (state === undefined || !state.active) return
    try {
      await this.tickSession(sessionId)
    } finally {
      this.rescheduleIfIdle(sessionId)
    }
  }

  private rescheduleIfIdle(sessionId: SessionId): void {
    const latest = this.sessions.get(sessionId)
    if (latest !== undefined && latest.active && latest.timer === undefined && !this.disposed && !this.isEffectivePanicSilent()) {
      this.scheduleTimer(latest)
    }
  }

  private isEpochAlive(
    state: LiveVisionSessionState,
    captureEpoch: number,
    signal: AbortSignal,
    expectedInFlight?: AbortController,
  ): boolean {
    if (this.disposed || signal.aborted || this.isEffectivePanicSilent()) return false
    if (!state.active || state.epoch !== captureEpoch) return false
    if (expectedInFlight !== undefined && state.inFlight !== expectedInFlight) return false
    return true
  }

  private isWriteStillValid(
    state: LiveVisionSessionState,
    captureEpoch: number,
    signal: AbortSignal,
    expectedInFlight?: AbortController,
  ): boolean {
    return this.isEpochAlive(state, captureEpoch, signal, expectedInFlight) && !state.privacyPaused
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private async checkForeground(state: LiveVisionSessionState, backend: ObservationBackend, signal: AbortSignal): Promise<boolean> {
    const epoch = state.epoch
    const sample = backend.senseForeground === undefined
      ? null
      : await runWithAbortSignal(signal, async () => await backend.senseForeground?.(signal) ?? null)
    if (!this.isEpochAlive(state, epoch, signal)) return false
    if (sample && classifyForegroundSample(sample).paused) {
      this.enterPrivacyPause(state)
      return false
    }
    if (sample && state.privacyPaused) {
      state.privacyPaused = false
      state.consecutiveStaticTicks = 0
      state.currentIntervalMs = this.activeIntervalMs
      this.notify(state.sessionId)
    }
    return this.isWriteStillValid(state, epoch, signal)
  }

  /** Keep a private luma buffer, with no per-tick allocation for a stable target. */
  private retainLuma(state: LiveVisionSessionState, sample: RawWatchThumbnailSample): void {
    retainSessionLuma(state, sample)
  }

  /** Coalesce only this session's matching target. Each caller separately checks foreground and consent. */
  private async captureFrame(
    state: LiveVisionSessionState,
    backend: ObservationBackend,
    target: string,
    signal: AbortSignal,
    madScore: number,
    thumb?: RawWatchThumbnailSample | null,
  ): Promise<WatchBufferedFrame | undefined> {
    if (signal.aborted || !this.hasObserveConsent(state.sessionId, target)) return
    let flight = state.captures.get(target)
    if (!flight) {
      const controller = new AbortController()
      const result = this.readFrame(state, backend, target, controller.signal, madScore, thumb)
      flight = { controller, result, waiters: 0 }
      state.captures.set(target, flight)
    }
    const { result } = flight
    flight.waiters++
    try {
      return await runWithAbortSignal(signal, () => result)
    } finally {
      if (--flight.waiters === 0 && state.captures.get(target) === flight) {
        state.captures.delete(target)
        flight.controller.abort()
      }
    }
  }

  private async readFrame(
    state: LiveVisionSessionState,
    backend: ObservationBackend,
    target: string,
    signal: AbortSignal,
    madScore: number,
    thumb?: RawWatchThumbnailSample | null,
  ): Promise<WatchBufferedFrame | undefined> {
    const epoch = state.epoch
    const sid = state.sessionId
    const primary = this.resolvePrimaryTarget(sid)
    const current = () => this.isWriteStillValid(state, epoch, signal)
      && this.resolvePrimaryTarget(sid) === primary && this.hasObserveConsent(sid, target)
    // A null light probe means that the sampler cannot serve this scope (e.g. a named Win32 window).
    const full = thumb === null || thumb?.pngBytes?.length || backend.sampleWatchThumbnail === undefined ? thumb
      : await runWithAbortSignal(signal, async () => (
        await backend.sampleWatchThumbnail?.({ target, includeFrame: true }, signal) ?? null
      ))
    if (!current()) return
    const previous = state.frames.at(-1)
    const now = this.now()
    let frame: WatchBufferedFrame
    if (full?.pngBytes?.length && targetsMatch(full.target, target)) {
      if (!this.hasObserveConsent(sid, full.target)) return
      if (full !== thumb) this.retainLuma(state, full)
      if (full.pngBytes.byteLength > this.maxRingBytes) return
      const byteIdentical = previous !== undefined && previous.target === full.target
        && arePngBytesEqual(previous.pngBytes, full.pngBytes)
      if (byteIdentical && now >= previous.capturedAt && now - previous.capturedAt < this.keyframeMaxAgeMs) {
        return previous
      }
      frame = {
        capturedAt: now, target: full.target, madScore,
        pngBytes: byteIdentical ? previous.pngBytes : full.pngBytes.slice(),
        width: full.width ?? 1280, height: full.height ?? 720,
      }
    } else {
      // Window streams have no GDI thumbnail. Reserve the high-resolution path for explicit detail/zoom requests.
      const inspected = await runWithAbortSignal(signal, () => backend.inspectScreen({
        target, includeScreenshot: true, includeUiTree: false, maxDimension: DEFAULT_STANDARD_SCREENSHOT_DIMENSION,
      }, signal))
      if (!current() || !inspected.screenshotPng?.length || !targetsMatch(inspected.target, target)
        || !this.hasObserveConsent(sid, inspected.target)) return
      try {
        this.onWindowInspected?.(sid, inspected)
      } catch (error: unknown) {
        reportObservationUnexpectedFallback('LiveVision onWindowInspected', error, 'policy')
      }
      if (inspected.screenshotPng.byteLength > this.maxRingBytes) return
      const byteIdentical = previous !== undefined && previous.target === inspected.target
        && arePngBytesEqual(previous.pngBytes, inspected.screenshotPng)
      if (byteIdentical && now >= previous.capturedAt && now - previous.capturedAt < this.keyframeMaxAgeMs) {
        return previous
      }
      frame = {
        capturedAt: now, target: inspected.target, madScore,
        pngBytes: byteIdentical ? previous.pngBytes : inspected.screenshotPng.slice(),
        width: inspected.screenshotWidth ?? 1280, height: inspected.screenshotHeight ?? 720,
      }
    }
    return this.pushFrame(state, frame) ? frame : undefined
  }

  /**
   * Synchronize streaming lifecycle for `sessionId` against its live consent state.
   * Starts the adaptive loop only when `observe` or `control` consent is active; stops and
   * zero-wipes RAM immediately when consent is absent or `panic-silent` is engaged.
   * @param sessionId - Root session identifier.
   */
  syncSession(sessionId: SessionId): void {
    if (this.disposed) return
    if (this.isEffectivePanicSilent()) {
      this.clearSession(sessionId)
      return
    }
    const target = this.resolvePrimaryTarget(sessionId)
    const consented = target !== undefined && this.hasObserveConsent(sessionId, target)
    if (!consented) {
      this.clearSession(sessionId)
      return
    }
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      if (!existing.active) {
        existing.active = true
        existing.privacyPaused = false
        existing.consecutiveStaticTicks = 0
        existing.currentIntervalMs = this.activeIntervalMs
        this.notify(sessionId)
      }
      if (existing.timer === undefined) {
        this.scheduleTimer(existing)
      }
      return
    }
    const created: LiveVisionSessionState = {
      sessionId,
      captures: new Map(),
      lifetime: new AbortController(),
      active: true,
      privacyPaused: false,
      consecutiveStaticTicks: 0,
      currentIntervalMs: this.activeIntervalMs,
      epoch: 0,
      frames: [],
      ringBytes: 0,
      previousThumb: undefined,
      timer: undefined,
      inFlight: undefined,
    }
    this.sessions.set(sessionId, created)
    this.notify(sessionId)
    this.scheduleTimer(created)
  }

  /**
   * Execute one live-vision tick for `sessionId` (privacy guard -> `64x36` luma MAD diff -> conditional PNG refresh).
   * @param sessionId - Root session identifier.
   * @returns `true` when a PNG keyframe was written into the volatile RAM ring buffer.
   */
  async tickSession(sessionId: SessionId): Promise<boolean> {
    if (this.disposed) return false
    const state = this.sessions.get(sessionId)
    if (state === undefined || !state.active) return false
    if (this.isEffectivePanicSilent()) {
      this.clearSession(sessionId)
      return false
    }
    const target = this.resolvePrimaryTarget(sessionId)
    if (target === undefined || !this.hasObserveConsent(sessionId, target)) {
      this.clearSession(sessionId)
      return false
    }
    if (state.inFlight !== undefined) return false

    const ctrl = new AbortController()
    state.inFlight = ctrl
    const captureEpoch = state.epoch
    const tickTimer = setTimeout(() => {
      ctrl.abort(new Error('live vision tick timed out'))
    }, this.tickTimeoutMs)
    tickTimer.unref()
    try {
      const backend = this.resolveBackend()
      if (!await this.checkForeground(state, backend, ctrl.signal)) return false
      if (this.resolvePrimaryTarget(sessionId) !== target) return false
      if (!this.hasObserveConsent(sessionId, target)) {
        this.clearSession(sessionId)
        return false
      }

      let madScore = 1
      let resolvedTarget = target
      let inlineSample: RawWatchThumbnailSample | null = null
      if (backend.sampleWatchThumbnail !== undefined) {
        const thumb = await runWithAbortSignal(ctrl.signal, async () => (
          await backend.sampleWatchThumbnail?.({ target, includeFrame: false }, ctrl.signal) ?? null
        ))
        if (!this.isWriteStillValid(state, captureEpoch, ctrl.signal, ctrl) || this.resolvePrimaryTarget(sessionId) !== target) return false
        if (!this.hasObserveConsent(sessionId, target)) {
          this.clearSession(sessionId)
          return false
        }
        if (thumb !== null && targetsMatch(thumb.target, target)) {
          if (!this.hasObserveConsent(sessionId, thumb.target)) return false
          resolvedTarget = thumb.target
          if (thumb.luma64x36.byteLength === WATCH_THUMB_BYTES) {
            const prev = state.previousThumb !== undefined && targetsMatch(state.previousThumb.target, thumb.target)
              ? state.previousThumb.luma
              : undefined
            madScore = prev === undefined ? 1 : computeLumaMadScore(prev, thumb.luma64x36)
            this.retainLuma(state, thumb)
          }
          inlineSample = thumb
        }
      } else {
        madScore = state.frames.length === 0 ? 1 : 0
      }

      const nowMs = this.now()
      const latest = state.frames.at(-1)
      const hasChange = !latest || !targetsMatch(latest.target, resolvedTarget) || madScore >= this.madChangeThreshold
      const keyframeStale = !latest || nowMs < latest.capturedAt || nowMs - latest.capturedAt >= this.keyframeMaxAgeMs

      const frame = hasChange || keyframeStale
        ? await this.captureFrame(state, backend, target, ctrl.signal, madScore, inlineSample)
        : undefined
      if (!this.isWriteStillValid(state, captureEpoch, ctrl.signal, ctrl)) return false
      const changed = hasChange && frame !== latest
      state.consecutiveStaticTicks = changed ? 0 : state.consecutiveStaticTicks + 1
      state.currentIntervalMs = computeLiveVisionIntervalMs(this.activeIntervalMs, this.staticIntervalMs, state.consecutiveStaticTicks)
      return frame !== undefined && frame !== latest
    } catch (error: unknown) {
      if (!ctrl.signal.aborted && !state.lifetime.signal.aborted && !this.isDisposed()) {
        reportObservationUnexpectedFallback('live-vision tick failed', error, 'policy')
      }
      return false
    } finally {
      clearTimeout(tickTimer)
      if (state.inFlight === ctrl) {
        state.inFlight = undefined
      }
    }
  }

  /**
   * Return whether continuous live screen vision streaming is currently active (consented and unpaused) for `sessionId`.
   * @param sessionId - Root session identifier.
   * @returns `true` when live vision is actively running for the session.
   */
  isActive(sessionId: string): boolean {
    const state = this.readableSession(sessionId)
    return state !== undefined && this.hasObserveConsent(state.sessionId)
  }

  private readableSession(sessionId: string): LiveVisionSessionState | undefined {
    if (this.disposed || this.isEffectivePanicSilent()) return undefined
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return undefined
    const state = this.sessions.get(SessionId(trimmed))
    return state?.active && !state.privacyPaused ? state : undefined
  }

  /** Borrow only inside this manager. Every external image reader receives an owned copy. */
  private authorizedVoiceFrame(
    sessionId: string,
    options?: { readonly allowScreenTarget?: boolean },
  ): WatchBufferedFrame | undefined {
    const state = this.readableSession(sessionId)
    if (!state) return undefined
    const frame = state.frames.at(-1)
    const target = this.resolvePrimaryTarget(state.sessionId)
    if (!frame || !target || !targetsMatch(frame.target, target)) return undefined
    const allowScreen = options?.allowScreenTarget === true
    if (!allowScreen && (!isWindowTarget(target) || !isWindowTarget(frame.target))) return undefined
    if (allowScreen && !isWindowTarget(target)) {
      if (!this.hasObserveConsent(state.sessionId, target)) return undefined
      return frame
    }
    if (!this.hasVoiceWindowGrant(state.sessionId, target)) return undefined
    return frame
  }

  /**
   * Return an owned copy of the latest authorized live frame newer than `after`, skipping unchanged frames.
   * @param sessionId - Root session identifier.
   * @param after - Optional timestamp threshold; frames captured at or before this epoch are skipped.
   * @param options - Optional target-scope override allowing screen targets alongside window targets.
   * @returns Defensive copy of the latest newer frame, or `undefined` when unavailable or unchanged.
   */
  peekLiveFrame(
    sessionId: string,
    after?: number,
    options?: { readonly allowScreenTarget?: boolean },
  ): WatchBufferedFrame | undefined {
    const frame = this.authorizedVoiceFrame(sessionId, options)
    return frame && (after === undefined || frame.capturedAt > after) ? copyWatchFrame(frame) : undefined
  }

  /**
   * Recheck the current window and its live sharing consent after asynchronous encoding.
   * @param sessionId - Root session identifier.
   * @param capturedAt - Capture timestamp of the previously peeked frame.
   * @param target - Target label of the previously peeked frame.
   * @param options - Optional target-scope override allowing screen targets alongside window targets.
   * @returns `true` when the latest authorized frame still matches `capturedAt` and `target`.
   */
  isLiveFrameCurrent(
    sessionId: string,
    capturedAt: number,
    target: string,
    options?: { readonly allowScreenTarget?: boolean },
  ): boolean {
    const latest = this.authorizedVoiceFrame(sessionId, options)
    return latest?.capturedAt === capturedAt && latest.target === target
  }

  /**
   * Return whether live vision for `sessionId` is currently suppressed by the foreground privacy guard.
   * @param sessionId - Root session identifier.
   * @returns `true` when a sensitive/blind/DND/meeting foreground window paused live vision.
   */
  isPrivacyPaused(sessionId: string): boolean {
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return false
    return this.sessions.get(SessionId(trimmed))?.privacyPaused === true
  }

  /**
   * Return the current adaptive polling interval in milliseconds for `sessionId` (`0` when inactive).
   * @param sessionId - Root session identifier.
   * @returns Current effective adaptive interval in milliseconds.
   */
  currentIntervalMs(sessionId: string): number {
    if (this.disposed || this.isEffectivePanicSilent()) return 0
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return 0
    const state = this.sessions.get(SessionId(trimmed))
    if (state === undefined || !state.active) return 0
    return state.privacyPaused ? this.staticIntervalMs : state.currentIntervalMs
  }

  /**
   * Synchronously peek defensive copies of buffered volatile RAM keyframes for a consented session.
   * @param sessionId - Root session identifier.
   * @param target - Optional target filter.
   * @returns Up to 2 volatile RAM keyframes visible to the consented session.
   */
  peekFrames(sessionId: string, target?: string): readonly WatchBufferedFrame[] {
    const state = this.readableSession(sessionId)
    if (!state) return []
    const sid = state.sessionId
    if (!this.hasObserveConsent(sid, target)) return []
    return state.frames
      .filter(frame => this.hasObserveConsent(sid, frame.target) && (target === undefined || targetsMatch(frame.target, target)))
      .map(copyWatchFrame)
  }

  /**
   * Return fresh buffered keyframes for a consented session, or capture one on-demand into the volatile RAM ring
   * after checking foreground privacy and active consent.
   * @param options - Session identifier, optional target selector, and optional abort signal.
   * @returns Fresh defensive copies of buffered or newly captured keyframes.
   */
  async captureNow(options: {
    readonly sessionId: string
    readonly target?: string
    readonly signal?: AbortSignal
  }): Promise<readonly WatchBufferedFrame[]> {
    if (this.disposed || this.isEffectivePanicSilent() || options.signal?.aborted) return []
    const trimmed = options.sessionId.trim()
    if (trimmed.length === 0) return []
    const sid = SessionId(trimmed)
    const effectiveTarget = options.target ?? this.resolvePrimaryTarget(sid)
    if (effectiveTarget === undefined || !this.hasObserveConsent(sid, effectiveTarget)) return []

    this.syncSession(sid)
    const state = this.sessions.get(sid)
    if (state === undefined || !state.active) return []

    const combined = options.signal === undefined ? state.lifetime.signal : AbortSignal.any([options.signal, state.lifetime.signal])
    const captureEpoch = state.epoch
    const current = () => this.isWriteStillValid(state, captureEpoch, combined)
      && (options.target !== undefined || this.resolvePrimaryTarget(sid) === effectiveTarget)
      && this.hasObserveConsent(sid, effectiveTarget)
    try {
      const backend = this.resolveBackend()
      if (!await this.checkForeground(state, backend, combined) || !current()) return []
      // Filter before copying. Never return another authorized window by accident.
      const now = this.now()
      const existing = state.frames.filter(frame => targetsMatch(frame.target, effectiveTarget)
        && now >= frame.capturedAt && now - frame.capturedAt < this.keyframeMaxAgeMs
        && this.hasObserveConsent(sid, frame.target))
      if (existing.length) {
        this.snapToActiveInterval(sid)
        return existing.map(copyWatchFrame)
      }
      const frame = await this.captureFrame(state, backend, effectiveTarget, combined, 1)
      if (!frame || !current() || !this.hasObserveConsent(sid, frame.target) || !state.frames.includes(frame)) return []
      this.snapToActiveInterval(sid)
      if (state.timer !== undefined) this.scheduleTimer(state)
      return [copyWatchFrame(frame)]
    } catch (error: unknown) {
      if (!combined.aborted && !this.isDisposed()) {
        reportObservationUnexpectedFallback('live-vision captureNow failed', error, 'policy')
      }
      return []
    }
  }

  /**
   * Snap an active session's adaptive cadence immediately back to `activeIntervalMs` (e.g. after a desktop action)
   * without forcing a synchronous extra capture.
   * @param sessionId - Root session identifier.
   */
  snapToActiveInterval(sessionId: SessionId): void {
    if (this.disposed || this.isEffectivePanicSilent()) return
    const state = this.sessions.get(sessionId)
    if (state === undefined || !state.active) return
    state.consecutiveStaticTicks = 0
    if (state.currentIntervalMs !== this.activeIntervalMs) {
      state.currentIntervalMs = this.activeIntervalMs
      if (!state.privacyPaused && state.timer !== undefined) {
        this.scheduleTimer(state)
      }
    }
  }

  /**
   * Snap `sessionId` back to `activeIntervalMs` and immediately schedule a fresh keyframe refresh
   * (used on mid-task redirection so the agent sees the latest screen state immediately).
   * @param sessionId - Root session identifier.
   */
  requestImmediateRefresh(sessionId: SessionId): void {
    if (this.disposed || this.isEffectivePanicSilent()) return
    if (!this.sessions.has(sessionId)) {
      this.syncSession(sessionId)
    }
    const state = this.sessions.get(sessionId)
    if (state === undefined || !state.active) return
    state.consecutiveStaticTicks = 0
    state.currentIntervalMs = this.activeIntervalMs
    this.wipeStateBuffers(state)
    state.inFlight?.abort()
    state.inFlight = undefined
    if (this.enableTimers) {
      this.scheduleTimer(state, 0)
    }
  }

  /**
   * Stop streaming for `sessionId`, abort any in-flight probes, and zero-wipe all volatile RAM buffers.
   * @param sessionId - Root session identifier.
   */
  clearSession(sessionId: SessionId): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    const wasActive = state.active && !state.privacyPaused
    this.clearSessionTimer(state)
    const inFlight = state.inFlight
    state.inFlight = undefined
    state.active = false
    state.privacyPaused = false
    this.wipeStateBuffers(state)
    inFlight?.abort(new Error('live vision session cleared'))
    this.sessions.delete(sessionId)
    if (wasActive) {
      this.notify(sessionId)
    }
  }

  /**
   * Stop streaming across all tracked sessions and zero-wipe every volatile RAM buffer.
   */
  clearAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.clearSession(sessionId)
    }
  }

  /**
   * Engage or lift emergency silence (`panic-silent`): synchronously stops all timers,
   * aborts in-flight probes, and zero-wipes every volatile RAM frame when `silent` is `true`.
   * @param silent - `true` when emergency silence engages.
   */
  onPanicSilent(silent: boolean): void {
    if (this.disposed) return
    this.panicSilent = silent
    if (silent) {
      this.clearAll()
    }
  }

  /**
   * Subscribe to per-session live-vision active/pause state transitions.
   * @param listener - Callback receiving the updated `SessionId`.
   * @returns Idempotent unsubscribe callback.
   */
  subscribe(listener: (sessionId: SessionId) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Dispose all timers, abort in-flight probes, zero-wipe volatile RAM frames, and clear listeners.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAll()
    this.listeners.clear()
  }
}

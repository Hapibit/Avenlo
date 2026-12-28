/**
 * Motion- and activity-aware Adaptive H.264 WebRTC Video QoS controller.
 * Keeps UI text crisp (`maintain-resolution`, 15–30 fps) during active speech or desktop control,
 * and seamlessly throttles static idle screens down to 3 fps / 280 kbps — eliminating the constant
 * bandwidth & visual token drain of static-screen streaming while snapping back in <50ms on activity.
 * @module @deepseek-ai/dsh-avenlo-voice/src/client/webrtc-qos
 */

/** Active adaptive H.264 video QoS tier for Skydive WebRTC streaming. */
export type WebRtcVideoQosProfile = 'idle_static' | 'reading' | 'active' | 'turbo'

/** Concrete RTCRtpSender encoding parameters for one {@link WebRtcVideoQosProfile}. */
export interface WebRtcVideoQosPreset {
  readonly profile: WebRtcVideoQosProfile
  readonly maxBitrateBps: number
  readonly maxFramerate: number
  readonly degradationPreference: 'maintain-resolution' | 'balanced'
}

/** Baseline active bitrate used to compute real-time static-frame bandwidth savings. */
export const WEBRTC_ACTIVE_BASELINE_BPS = 1_500_000

const QOS_PRESETS: Readonly<Record<WebRtcVideoQosProfile, WebRtcVideoQosPreset>> = {
  idle_static: {
    profile: 'idle_static',
    maxBitrateBps: 280_000,
    maxFramerate: 3,
    degradationPreference: 'maintain-resolution',
  },
  reading: {
    profile: 'reading',
    maxBitrateBps: 950_000,
    maxFramerate: 10,
    degradationPreference: 'maintain-resolution',
  },
  active: {
    profile: 'active',
    maxBitrateBps: WEBRTC_ACTIVE_BASELINE_BPS,
    maxFramerate: 15,
    degradationPreference: 'maintain-resolution',
  },
  turbo: {
    profile: 'turbo',
    maxBitrateBps: 2_200_000,
    maxFramerate: 30,
    degradationPreference: 'maintain-resolution',
  },
}

const STATIC_BITRATE_THRESHOLD_KBPS = 220
const HIGH_MOTION_BITRATE_THRESHOLD_KBPS = 780
const STATIC_TICKS_FOR_READING = 2
const STATIC_TICKS_FOR_IDLE = 4
const BOOST_HOLD_MS = 4_500
const TURBO_HOLD_MS = 6_000

/** Resolve concrete RTP encoding limits for a given {@link WebRtcVideoQosProfile}. */
export function resolveWebRtcVideoQosPreset(profile: WebRtcVideoQosProfile): WebRtcVideoQosPreset {
  return QOS_PRESETS[profile]
}

/** Compute estimated bandwidth/visual-token savings percentage relative to constant 1.5 Mbps streaming. */
export function estimateWebRtcSavingsPct(profile: WebRtcVideoQosProfile): number {
  const preset = QOS_PRESETS[profile]
  if (preset.maxBitrateBps >= WEBRTC_ACTIVE_BASELINE_BPS) return 0
  return Math.round(((WEBRTC_ACTIVE_BASELINE_BPS - preset.maxBitrateBps) / WEBRTC_ACTIVE_BASELINE_BPS) * 100)
}

/**
 * Stateful deterministic controller computing adaptive H.264 RTP encoding tier transitions
 * from speech/control activity pulses and `RTCStatsReport` outbound bitrate telemetry.
 */
export interface AdaptiveWebRtcVideoQosOptions {
  /** When `true`, locks video streaming at 30 FPS `turbo` for lowest visual latency without idle throttling. */
  readonly speedPriority?: boolean
}

export class AdaptiveWebRtcVideoQos {
  private profile: WebRtcVideoQosProfile
  private boostUntilMs = 0
  private turboUntilMs = 0
  private quietTicks = 0
  private readonly speedPriority: boolean

  constructor(
    private readonly now: () => number = () => Date.now(),
    options: AdaptiveWebRtcVideoQosOptions = {},
  ) {
    this.speedPriority = options.speedPriority === true
    this.profile = this.speedPriority ? 'turbo' : 'active'
  }

  /** Current active QoS profile. */
  get currentProfile(): WebRtcVideoQosProfile {
    return this.profile
  }

  /** Current preset parameters. */
  get currentPreset(): WebRtcVideoQosPreset {
    return QOS_PRESETS[this.profile]
  }

  /**
   * Immediately snap video cadence up on voice onset, desktop control action, or turbo burst.
   * @param mode - `'speech'` / `'action'` snaps to `active` (15 fps); `'turbo'` snaps to `turbo` (30 fps).
   * @returns Updated preset if the tier changed, or `undefined` if already at/above target tier.
   */
  boost(mode: 'speech' | 'action' | 'turbo'): WebRtcVideoQosPreset | undefined {
    const ts = this.now()
    this.quietTicks = 0
    if (this.speedPriority || mode === 'turbo') {
      this.turboUntilMs = Math.max(this.turboUntilMs, ts + TURBO_HOLD_MS)
      this.boostUntilMs = Math.max(this.boostUntilMs, this.turboUntilMs)
      return this.transitionTo('turbo')
    }
    this.boostUntilMs = Math.max(this.boostUntilMs, ts + BOOST_HOLD_MS)
    if (this.profile === 'turbo' && ts < this.turboUntilMs) return undefined
    return this.transitionTo('active')
  }

  /**
   * Evaluate one `RTCStatsReport` outbound video sample and return a new preset whenever
   * the encoding profile should ramp up (high screen motion) or step down (static screen savings).
   * @param sample - Observed outbound bitrate (kbps) and sent frame count.
   * @returns New {@link WebRtcVideoQosPreset} if profile changed, otherwise `undefined`.
   */
  observeStats(sample: { readonly bitrateKbps: number; readonly framesSent: number }): WebRtcVideoQosPreset | undefined {
    if (this.speedPriority) return this.transitionTo('turbo')
    const ts = this.now()
    if (ts < this.turboUntilMs) return this.transitionTo('turbo')
    if (ts < this.boostUntilMs) return this.transitionTo('active')
    if (sample.framesSent <= 0) return undefined

    if (sample.bitrateKbps >= HIGH_MOTION_BITRATE_THRESHOLD_KBPS) {
      this.quietTicks = 0
      return this.transitionTo('active')
    }
    if (sample.bitrateKbps <= STATIC_BITRATE_THRESHOLD_KBPS) {
      this.quietTicks += 1
      if (this.quietTicks >= STATIC_TICKS_FOR_IDLE) return this.transitionTo('idle_static')
      if (this.quietTicks >= STATIC_TICKS_FOR_READING) return this.transitionTo('reading')
      return undefined
    }
    this.quietTicks = Math.max(0, this.quietTicks - 1)
    return this.profile === 'idle_static' ? this.transitionTo('reading') : undefined
  }

  private transitionTo(next: WebRtcVideoQosProfile): WebRtcVideoQosPreset | undefined {
    if (next === this.profile) return undefined
    this.profile = next
    return QOS_PRESETS[next]
  }
}

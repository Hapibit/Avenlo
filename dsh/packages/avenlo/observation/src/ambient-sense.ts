/**
 * L0 privacy-first ambient desktop rhythm sensor and Tier-1 consented MAD 2-frame RAM buffer.
 * Never installs global OS input hooks, never writes disk, never retains raw private window titles,
 * and halts within <10ms when `avenlo/panic-silent` engages.
 * @module @deepseek-ai/dsh-avenlo-observation/src/ambient-sense
 */

import type { SessionId } from '@deepseek-ai/dsh-session'
import { normalizeProcessKey } from './screen-target.ts'
import type {
  AmbientActivityCategory,
  AmbientPauseReason,
  DesktopPulseService,
  DesktopPulseSnapshot,
  ObservationBackend,
  RawForegroundSenseSample,
  WatchBufferedFrame,
} from './types.ts'

/** Default L0 foreground rhythm poll interval (20 seconds). */
export const DEFAULT_AMBIENT_POLL_MS = 20_000
/** Poll interval for Tier-1 consented `64x36` MAD pixel-diff buffering (2 seconds). */
export const WATCH_DIFF_POLL_MS = 2_000
/** Expected byte length of a `64x36` 8-bit grayscale luma thumbnail. */
export const WATCH_THUMB_BYTES = 64 * 36
/** MAD score below 6% represents a static screen and triggers zero capture work. */
export const WATCH_MAD_STATIC_THRESHOLD = 0.06
/** MAD score at or above 12% triggers overwriting one slot in the 2-frame local RAM ring buffer. */
export const WATCH_MAD_CAPTURE_THRESHOLD = 0.12
/** Maximum buffered watch keyframes held in volatile RAM. */
export const WATCH_RING_CAPACITY = 2
/** Consecutive static watch ticks before adaptive backoff doubles the watch poll interval. */
export const WATCH_BACKOFF_STATIC_TICKS = 5
/** Consecutive static watch ticks before adaptive backoff quadruples the watch poll interval. */
export const WATCH_BACKOFF_DEEP_STATIC_TICKS = 10
/** Minimum upper bound (in milliseconds) for adaptive watch poll backoff. */
export const WATCH_BACKOFF_CAP_FLOOR_MS = 10_000

const ROLLING_WINDOW_MS = 5 * 60_000
const AFK_IDLE_THRESHOLD_MS = 5 * 60_000

const PRIVACY_VAULT_PROCESSES = new Set([
  '1password',
  'bitwarden',
  'keepass',
  'keepassxc',
  'enpass',
  'dashlane',
  'lastpass',
  'roboform',
  'mstsc',
  'vmconnect',
  'credentialuibroker',
  'consent',
])

const MEETING_PROCESSES = new Set([
  'zoom',
  'wemeet',
  'wemeetapp',
  'voovmeeting',
  'tencentmeeting',
  'webex',
  'ciscowebexstart',
])

const GAME_PROCESSES = new Set([
  'steam',
  'epicgameslauncher',
  'cs2',
  'dota2',
  'valorant',
  'valorant-win64-shipping',
  'leagueclient',
  'league of legends',
  'genshinimpact',
  'yuanshen',
  'starrail',
  'eldenring',
  'cyberpunk2077',
  'minecraft',
  'javaw',
])

const CODING_PROCESSES = new Set([
  'code',
  'code - insiders',
  'cursor',
  'windsurf',
  'devenv',
  'idea64',
  'webstorm64',
  'pycharm64',
  'goland64',
  'clion64',
  'rider64',
  'rustrover64',
  'zed',
  'nvim',
  'vim',
  'sublime_text',
  'antigravity',
  'dsh',
  'electron',
])

const TERMINAL_PROCESSES = new Set([
  'windowsterminal',
  'wt',
  'powershell',
  'pwsh',
  'cmd',
  'alacritty',
  'wezterm-gui',
  'warp',
  'mintty',
  'hyper',
  'git-bash',
])

const VIDEO_PROCESSES = new Set([
  'potplayer',
  'potplayermini64',
  'potplayermini',
  'vlc',
  'mpv',
  'bilibili',
  'cloudmusic',
  'qqmusic',
  'spotify',
])

const DOCS_PROCESSES = new Set([
  'winword',
  'excel',
  'powerpnt',
  'wps',
  'obsidian',
  'notion',
  'typora',
  'acrobat',
  'acrord32',
  'sumatrapdf',
])

const CHAT_PROCESSES = new Set([
  'weixin',
  'wechat',
  'qq',
  'tim',
  'telegram',
  'discord',
  'slack',
  'feishu',
  'lark',
  'dingtalk',
])

const BROWSER_PROCESSES = new Set([
  'chrome',
  'msedge',
  'firefox',
  'brave',
  'arc',
  'vivaldi',
  'opera',
])

const INCOGNITO_TITLE_RE =
  /\b(?:inprivate|incognito|private\s+browsing|tor\s+browser)\b|无痕|隐私浏览|隐私窗口|隐身模式/iu

const SENSITIVE_FINANCE_AUTH_TITLE_RE = new RegExp(
  [
    '\\b(?:1password|bitwarden|keepass|keepassxc|enpass|proton\\s*pass|lastpass|dashlane|passkey|password|passcode|2fa|mfa|totp|otp|authenticator',
    'checkout|billing|payment|paypal|stripe|alipay|seed\\s*phrase|mnemonic|private\\s*key|netbank)\\b',
    '网银|银行|支付宝|微信支付|收银台|密码|口令|登录验证|安全验证|验证码|动态码|助记词|私钥|病历|体检报告|医保|诊疗|工资单|薪资单',
  ].join('|'),
  'iu',
)

const MEETING_TITLE_RE =
  /\b(?:zoom\s+meeting|microsoft\s+teams\s+meeting|google\s+meet|screen\s*sharing|in\s+a\s+meeting)\b|会议中|通话中|正在共享屏幕|视频会议|语音通话/iu

const VIDEO_TITLE_RE =
  /\b(?:bilibili|youtube|netflix|twitch|iqiyi|youku|disney\+)\b|哔哩哔哩|爱奇艺|腾讯视频|优酷|抖音|番剧/iu

const DOCS_TITLE_RE =
  /\b(?:arxiv|stackoverflow|developer\.mozilla|mdn|github\.com|gitlab|readthedocs|docs|wiki|notion|feishu\s+docs)\b|飞书文档|腾讯文档|语雀|知识库|技术文档/iu

/**
 * Compute normalized Mean Absolute Difference `[0..1]` between two equal-length 8-bit luma buffers.
 * @param previous - Prior `64x36` grayscale sample.
 * @param next - Current `64x36` grayscale sample.
 * @returns Normalized mean absolute difference in `[0..1]`, or `1` when lengths differ or are empty.
 */
export function computeLumaMadScore(previous: Uint8Array, next: Uint8Array): number {
  if (previous.byteLength === 0 || previous.byteLength !== next.byteLength) {
    return 1
  }
  if (previous === next) return 0
  let diffSum = 0
  for (let i = 0; i < previous.byteLength; i += 1) {
    const left = previous[i] ?? 0
    const right = next[i] ?? 0
    diffSum += left >= right ? left - right : right - left
  }
  return diffSum / (previous.byteLength * 255)
}

/**
 * Compute the adaptive watch-tick poll delay in milliseconds based on pause state and consecutive static ticks.
 * - Returns `baseIntervalMs` immediately when active (`consecutiveStaticTicks === 0` and `!paused`).
 * - Backs off smoothly (`2x` after `>= 5` static frames, `4x` after `>= 10` static frames) and throttles
 *   while paused (`dnd` / `blind` / locked), capped at `Math.max(baseIntervalMs * 4, 10_000)` ms.
 * @param baseIntervalMs - Base watch-diff poll interval in milliseconds (`<= 0` disables polling).
 * @param consecutiveStaticTicks - Count of consecutive static / no-change watch ticks.
 * @param paused - Whether ambient sensing is currently paused (`dnd`, `blind`, meeting, or locked).
 * @returns Effective delay in milliseconds until the next watch tick (`0` when `baseIntervalMs <= 0`).
 */
export function computeAdaptiveWatchDelayMs(
  baseIntervalMs: number,
  consecutiveStaticTicks: number,
  paused: boolean,
): number {
  if (!Number.isFinite(baseIntervalMs) || baseIntervalMs <= 0) {
    return 0
  }
  const base = baseIntervalMs >= 1 ? Math.trunc(baseIntervalMs) : baseIntervalMs
  const cap = Math.max(base * 4, WATCH_BACKOFF_CAP_FLOOR_MS)
  if (paused) {
    return cap
  }
  const staticTicks = Number.isFinite(consecutiveStaticTicks) && consecutiveStaticTicks > 0
    ? Math.trunc(consecutiveStaticTicks)
    : 0
  if (staticTicks < WATCH_BACKOFF_STATIC_TICKS) {
    return base
  }
  if (staticTicks < WATCH_BACKOFF_DEEP_STATIC_TICKS) {
    return Math.min(base * 2, cap)
  }
  return Math.min(base * 4, cap)
}

/**
 * Classify a raw foreground sample into a coarse, privacy-safe category and immediately discard raw window titles.
 * @param sample - Ephemeral foreground process, title, affinity, notification state, and idle duration.
 * @returns Sanitized category, pause flag, optional pause reason, and safe process family tag.
 */
export function classifyForegroundSample(sample: RawForegroundSenseSample): {
  readonly category: AmbientActivityCategory
  readonly paused: boolean
  readonly pauseReason?: AmbientPauseReason
  readonly processTag?: string
  readonly idleMs: number
} {
  const idleMs = Number.isFinite(sample.idleMs) && sample.idleMs >= 0 ? Math.trunc(sample.idleMs) : 0
  const procKey = normalizeProcessKey(sample.processName)

  if (sample.displayAffinity !== 0) {
    return { category: 'blind', paused: true, pauseReason: 'display-affinity', idleMs }
  }
  if (procKey.length > 0 && PRIVACY_VAULT_PROCESSES.has(procKey)) {
    return { category: 'blind', paused: true, pauseReason: 'privacy-vault', idleMs }
  }
  const transientTitle = sample.title
  if (
    transientTitle.length > 0
    && (INCOGNITO_TITLE_RE.test(transientTitle) || SENSITIVE_FINANCE_AUTH_TITLE_RE.test(transientTitle))
  ) {
    return { category: 'blind', paused: true, pauseReason: 'privacy-title', idleMs }
  }
  // Win32 QUERY_USER_NOTIFICATION_STATE: 2=QUNS_BUSY, 3=QUNS_RUNNING_D3D_FULL_SCREEN, 4=QUNS_PRESENTATION_MODE
  if (sample.notificationState === 2 || sample.notificationState === 3 || sample.notificationState === 4) {
    return { category: 'dnd', paused: true, pauseReason: 'dnd-fullscreen', idleMs }
  }
  if (procKey.length > 0 && GAME_PROCESSES.has(procKey)) {
    return { category: 'dnd', paused: true, pauseReason: 'dnd-fullscreen', idleMs }
  }
  if ((procKey.length > 0 && MEETING_PROCESSES.has(procKey)) || (transientTitle.length > 0 && MEETING_TITLE_RE.test(transientTitle))) {
    return { category: 'meeting', paused: true, pauseReason: 'meeting', idleMs }
  }
  if (idleMs >= AFK_IDLE_THRESHOLD_MS) {
    return { category: 'idle', paused: false, idleMs }
  }
  if (procKey.length > 0 && CODING_PROCESSES.has(procKey)) {
    return { category: 'coding', paused: false, processTag: procKey, idleMs }
  }
  if (procKey.length > 0 && TERMINAL_PROCESSES.has(procKey)) {
    return { category: 'terminal', paused: false, processTag: procKey, idleMs }
  }
  if (procKey.length > 0 && VIDEO_PROCESSES.has(procKey)) {
    return { category: 'video', paused: false, processTag: procKey, idleMs }
  }
  if (procKey.length > 0 && DOCS_PROCESSES.has(procKey)) {
    return { category: 'docs', paused: false, processTag: procKey, idleMs }
  }
  if (procKey.length > 0 && BROWSER_PROCESSES.has(procKey)) {
    if (transientTitle.length > 0 && VIDEO_TITLE_RE.test(transientTitle)) {
      return { category: 'video', paused: false, processTag: procKey, idleMs }
    }
    if (transientTitle.length > 0 && DOCS_TITLE_RE.test(transientTitle)) {
      return { category: 'docs', paused: false, processTag: procKey, idleMs }
    }
    return { category: 'browser', paused: false, processTag: procKey, idleMs }
  }
  if (procKey.length > 0 && CHAT_PROCESSES.has(procKey)) {
    return { category: 'chat', paused: false, processTag: procKey, idleMs }
  }
  return {
    category: 'other',
    paused: false,
    ...(procKey.length > 0 ? { processTag: procKey.slice(0, 24) } : {}),
    idleMs,
  }
}

/** Options configuring {@link AmbientSenseMonitor}. */
export interface AmbientSenseMonitorOptions {
  /** Initial opt-in flag (`false` by default). */
  readonly initialEnabled?: boolean
  /** Poll interval in milliseconds for L0 foreground rhythm sensing (`15000`–`30000` recommended; default `20000`). */
  readonly pollIntervalMs?: number
  /** Poll interval in milliseconds for consented `64x36` MAD watch diffing (`<= 0` disables background timer; default `2000`). */
  readonly watchPollIntervalMs?: number
  /** Clock provider returning epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Resolver returning the active {@link ObservationBackend}. */
  readonly resolveBackend: () => ObservationBackend
  /** Predicate checking whether a root `SessionId` currently holds Tier-1 `observe` consent for `target`. */
  readonly hasObserveConsent: (sessionId: SessionId, target?: string) => boolean
  /** Resolver returning one consented `{ sessionId, target }` pair when any root session holds active Tier-1 `observe` consent. */
  readonly activeConsentedTarget?: () => { readonly sessionId: SessionId; readonly target: string } | undefined
}

interface CategoryTransition {
  readonly at: number
  readonly from: AmbientActivityCategory
  readonly to: AmbientActivityCategory
}

/**
 * Owns L0 zero-token foreground rhythm sensing (`avenloDesktopPulse`) and the Tier-1 consented
 * 2-frame RAM ring buffer (`64x36` MAD diffing).
 */
export class AmbientSenseMonitor implements DesktopPulseService {
  private readonly now: () => number
  private readonly pollIntervalMs: number
  private readonly watchPollIntervalMs: number
  private readonly resolveBackend: () => ObservationBackend
  private readonly hasObserveConsent: (sessionId: SessionId, target?: string) => boolean
  private readonly activeConsentedTarget: (() => { readonly sessionId: SessionId; readonly target: string } | undefined) | undefined
  private readonly listeners = new Set<(snapshot: DesktopPulseSnapshot) => void>()
  private readonly transitions: CategoryTransition[] = []
  private readonly watchFrames: WatchBufferedFrame[] = []

  private enabled: boolean
  private panicSilent = false
  private disposed = false
  private categoryStartedAt: number
  private lastActiveCategory: AmbientActivityCategory | undefined
  private lastForegroundPid: number | undefined
  private lastForegroundCategory: AmbientActivityCategory | undefined
  private lastForegroundProcessTag: string | undefined
  private consecutiveStaticWatchTicks = 0
  private scheduledWatchDelayMs = 0
  private previousThumb: { readonly target: string; readonly luma: Uint8Array } | undefined
  private snapshot: DesktopPulseSnapshot
  private senseTimer: ReturnType<typeof setInterval> | undefined
  private watchTimer: ReturnType<typeof setTimeout> | undefined
  private inFlightSense: AbortController | undefined
  private inFlightSenseTask: Promise<DesktopPulseSnapshot> | undefined
  private inFlightWatch: AbortController | undefined
  private watchEpoch = 0

  /**
   * Construct an ambient sense monitor (`enabled: false` by default).
   * @param options - Polling intervals, backend resolver, and Tier-1 consent predicates.
   */
  constructor(options: AmbientSenseMonitorOptions) {
    this.now = options.now ?? Date.now
    this.enabled = options.initialEnabled === true
    this.pollIntervalMs = options.pollIntervalMs === undefined
      ? DEFAULT_AMBIENT_POLL_MS
      : Math.max(0, Math.trunc(options.pollIntervalMs))
    this.watchPollIntervalMs = options.watchPollIntervalMs === undefined
      ? WATCH_DIFF_POLL_MS
      : Math.max(0, Math.trunc(options.watchPollIntervalMs))
    this.resolveBackend = options.resolveBackend
    this.hasObserveConsent = options.hasObserveConsent
    this.activeConsentedTarget = options.activeConsentedTarget
    const initialNow = this.now()
    this.categoryStartedAt = initialNow
    this.snapshot = this.buildDisabledSnapshot(initialNow, this.enabled ? undefined : 'disabled')
    if (this.enabled) {
      this.startTimers()
      void this.sampleOnce()
    }
  }

  private buildDisabledSnapshot(nowMs: number, reason: AmbientPauseReason = 'disabled'): DesktopPulseSnapshot {
    return {
      enabled: this.enabled,
      category: reason === 'dnd-fullscreen' || reason === 'meeting' ? 'dnd' : 'blind',
      paused: true,
      pauseReason: reason,
      idleMs: 0,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: nowMs,
    }
  }

  private clearWatchRamBuffer(): void {
    this.watchEpoch += 1
    const watchAbort = this.inFlightWatch
    this.inFlightWatch = undefined
    watchAbort?.abort(new Error('watch buffer cleared or paused'))
    for (const frame of this.watchFrames) {
      frame.pngBytes.fill(0)
    }
    this.watchFrames.length = 0
    if (this.previousThumb !== undefined) {
      this.previousThumb.luma.fill(0)
      this.previousThumb = undefined
    }
  }

  private clearWatchTimer(): void {
    if (this.watchTimer !== undefined) {
      clearTimeout(this.watchTimer)
      this.watchTimer = undefined
    }
    this.scheduledWatchDelayMs = 0
  }

  private scheduleWatchTimer(): void {
    this.clearWatchTimer()
    if (this.disposed || !this.enabled || this.panicSilent || this.watchPollIntervalMs <= 0) {
      return
    }
    const delayMs = computeAdaptiveWatchDelayMs(
      this.watchPollIntervalMs,
      this.consecutiveStaticWatchTicks,
      this.snapshot.paused,
    )
    if (delayMs <= 0) return
    this.scheduledWatchDelayMs = delayMs
    this.watchTimer = setTimeout(() => {
      this.watchTimer = undefined
      this.scheduledWatchDelayMs = 0
      void this.runScheduledWatchTick()
    }, delayMs)
    this.watchTimer.unref()
  }

  private async runScheduledWatchTick(): Promise<void> {
    if (!this.isSenseReady()) return
    try {
      await this.sampleWatchOnce()
    } finally {
      if (this.isSenseReady() && this.watchTimer === undefined) {
        this.scheduleWatchTimer()
      }
    }
  }

  private resetWatchBackoffAndSnapTimer(): void {
    this.consecutiveStaticWatchTicks = 0
    if (this.disposed || !this.enabled || this.panicSilent || this.watchPollIntervalMs <= 0) {
      return
    }
    const baseDelay = computeAdaptiveWatchDelayMs(this.watchPollIntervalMs, 0, this.snapshot.paused)
    if (this.watchTimer !== undefined && this.scheduledWatchDelayMs !== baseDelay) {
      this.scheduleWatchTimer()
    }
  }

  private stopTimersAndInFlight(reason: string): void {
    if (this.senseTimer !== undefined) {
      clearInterval(this.senseTimer)
      this.senseTimer = undefined
    }
    this.clearWatchTimer()
    this.consecutiveStaticWatchTicks = 0
    const senseAbort = this.inFlightSense
    this.inFlightSense = undefined
    senseAbort?.abort(new Error(reason))
    const watchAbort = this.inFlightWatch
    this.inFlightWatch = undefined
    watchAbort?.abort(new Error(reason))
  }

  private startTimers(): void {
    if (this.disposed || !this.enabled || this.panicSilent) return
    if (this.senseTimer === undefined && this.pollIntervalMs > 0) {
      this.senseTimer = setInterval(() => {
        void this.sampleOnce()
      }, this.pollIntervalMs)
      this.senseTimer.unref()
    }
    if (this.watchTimer === undefined && this.watchPollIntervalMs > 0) {
      this.scheduleWatchTimer()
    }
  }

  private emitIfChanged(next: DesktopPulseSnapshot): DesktopPulseSnapshot {
    const prev = this.snapshot
    this.snapshot = next
    const changed =
      prev.enabled !== next.enabled
      || prev.category !== next.category
      || prev.paused !== next.paused
      || prev.pauseReason !== next.pauseReason
      || prev.processTag !== next.processTag
      || Math.abs(prev.idleMs - next.idleMs) >= 5_000
      || Math.abs(prev.continuousCategoryMs - next.continuousCategoryMs) >= 15_000
      || prev.switchCount5m !== next.switchCount5m
      || prev.ideTerminalPingPong5m !== next.ideTerminalPingPong5m
    if (changed) {
      for (const listener of [...this.listeners]) {
        try {
          listener(next)
        } catch {
          // Subscriber failures must never break ambient privacy state transitions.
        }
      }
    }
    return next
  }

  /** @inheritdoc */
  subscribe(listener: (snapshot: DesktopPulseSnapshot) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** @inheritdoc */
  current(): DesktopPulseSnapshot {
    return this.snapshot
  }

  /** @inheritdoc */
  isEnabled(): boolean {
    return this.enabled
  }

  /**
   * Return the current effective adaptive watch-tick poll delay in milliseconds (`0` when watch polling is inactive).
   * @returns Effective adaptive watch delay in milliseconds.
   */
  currentWatchDelayMs(): number {
    if (this.disposed || !this.enabled || this.panicSilent || this.watchPollIntervalMs <= 0) {
      return 0
    }
    return computeAdaptiveWatchDelayMs(
      this.watchPollIntervalMs,
      this.consecutiveStaticWatchTicks,
      this.snapshot.paused,
    )
  }

  /** @inheritdoc */
  setEnabled(enabled: boolean): DesktopPulseSnapshot {
    if (this.disposed) return this.snapshot
    if (this.enabled === enabled) return this.snapshot
    this.enabled = enabled
    const nowMs = this.now()
    if (!enabled) {
      this.stopTimersAndInFlight('ambient sense disabled')
      this.transitions.length = 0
      this.lastActiveCategory = undefined
      this.lastForegroundPid = undefined
      this.lastForegroundCategory = undefined
      this.lastForegroundProcessTag = undefined
      this.clearWatchRamBuffer()
      return this.emitIfChanged(this.buildDisabledSnapshot(nowMs, 'disabled'))
    }
    if (this.panicSilent) {
      return this.emitIfChanged(this.buildDisabledSnapshot(nowMs, 'panic-silent'))
    }
    this.categoryStartedAt = nowMs
    this.consecutiveStaticWatchTicks = 0
    this.lastForegroundPid = undefined
    this.lastForegroundCategory = undefined
    this.lastForegroundProcessTag = undefined
    const standby: DesktopPulseSnapshot = {
      enabled: true,
      category: 'other',
      paused: false,
      idleMs: 0,
      continuousCategoryMs: 0,
      switchCount5m: 0,
      ideTerminalPingPong5m: 0,
      sampledAt: nowMs,
    }
    this.emitIfChanged(standby)
    this.startTimers()
    void this.sampleOnce()
    return this.snapshot
  }

  /**
   * Engage or lift emergency `panic-silent` within `<10ms`: synchronously aborts in-flight probes,
   * halts timers, zeroes the 2-frame RAM buffer, and publishes `category: 'blind'`.
   * @param silent - `true` when emergency silence engages.
   */
  onPanicSilent(silent: boolean): void {
    if (this.disposed) return
    this.panicSilent = silent
    const nowMs = this.now()
    if (silent) {
      this.stopTimersAndInFlight('panic-silent engaged')
      this.transitions.length = 0
      this.lastActiveCategory = undefined
      this.lastForegroundPid = undefined
      this.lastForegroundCategory = undefined
      this.lastForegroundProcessTag = undefined
      this.clearWatchRamBuffer()
      this.emitIfChanged(this.buildDisabledSnapshot(nowMs, 'panic-silent'))
      return
    }
    if (this.enabled) {
      this.categoryStartedAt = nowMs
      this.consecutiveStaticWatchTicks = 0
      this.lastForegroundPid = undefined
      this.lastForegroundCategory = undefined
      this.lastForegroundProcessTag = undefined
      this.startTimers()
      void this.sampleOnce()
    }
  }

  /**
   * Immediately zero and drop all buffered watch keyframes in RAM (e.g. when observation consent is revoked).
   */
  clearBufferedFrames(): void {
    this.clearWatchRamBuffer()
  }

  /**
   * Ingest one raw foreground sample (used by periodic polling and deterministic unit tests).
   * @param sample - Raw foreground probe sample; raw `title` is classified and discarded immediately.
   * @returns Resulting privacy-filtered {@link DesktopPulseSnapshot}.
   */
  ingestSample(sample: RawForegroundSenseSample): DesktopPulseSnapshot {
    const nowMs = this.now()
    if (this.disposed || !this.enabled) {
      return this.emitIfChanged(this.buildDisabledSnapshot(nowMs, 'disabled'))
    }
    if (this.panicSilent) {
      return this.emitIfChanged(this.buildDisabledSnapshot(nowMs, 'panic-silent'))
    }
    const wasPaused = this.snapshot.paused
    const classified = classifyForegroundSample(sample)
    if (classified.paused) {
      this.clearWatchRamBuffer()
      this.lastForegroundPid = undefined
      this.lastForegroundCategory = undefined
      this.lastForegroundProcessTag = undefined
      const pausedSnapshot: DesktopPulseSnapshot = {
        enabled: true,
        category: classified.category,
        paused: true,
        ...(classified.pauseReason === undefined ? {} : { pauseReason: classified.pauseReason }),
        idleMs: classified.idleMs,
        continuousCategoryMs: 0,
        switchCount5m: 0,
        ideTerminalPingPong5m: 0,
        sampledAt: nowMs,
      }
      const emitted = this.emitIfChanged(pausedSnapshot)
      if (this.watchTimer !== undefined) {
        const pausedDelay = computeAdaptiveWatchDelayMs(this.watchPollIntervalMs, this.consecutiveStaticWatchTicks, true)
        if (this.scheduledWatchDelayMs !== pausedDelay) {
          this.scheduleWatchTimer()
        }
      }
      return emitted
    }

    const foregroundChanged =
      this.lastForegroundPid !== sample.pid
      || this.lastForegroundCategory !== classified.category
      || this.lastForegroundProcessTag !== classified.processTag
    this.lastForegroundPid = sample.pid
    this.lastForegroundCategory = classified.category
    this.lastForegroundProcessTag = classified.processTag

    const cutoff = nowMs - ROLLING_WINDOW_MS
    while (this.transitions.length > 0 && (this.transitions[0]?.at ?? 0) < cutoff) {
      this.transitions.shift()
    }

    const prevCat = this.lastActiveCategory
    if (prevCat === undefined) {
      this.lastActiveCategory = classified.category
      this.categoryStartedAt = nowMs
    } else if (prevCat !== classified.category) {
      const isCodingTerminalPair =
        (prevCat === 'coding' && classified.category === 'terminal')
        || (prevCat === 'terminal' && classified.category === 'coding')
      this.transitions.push({ at: nowMs, from: prevCat, to: classified.category })
      while (this.transitions.length > 32) {
        this.transitions.shift()
      }
      this.lastActiveCategory = classified.category
      // Coding <-> terminal ping-pong counts as continuous engineering focus for break reminders!
      if (!isCodingTerminalPair) {
        this.categoryStartedAt = nowMs
      }
    }

    let pingPong = 0
    for (const item of this.transitions) {
      if (
        (item.from === 'coding' && item.to === 'terminal')
        || (item.from === 'terminal' && item.to === 'coding')
      ) {
        pingPong += 1
      }
    }

    const continuousCategoryMs = classified.category === 'idle'
      ? 0
      : Math.max(0, nowMs - this.categoryStartedAt)

    const next: DesktopPulseSnapshot = {
      enabled: true,
      category: classified.category,
      paused: false,
      ...(classified.processTag === undefined ? {} : { processTag: classified.processTag }),
      idleMs: classified.idleMs,
      continuousCategoryMs,
      switchCount5m: this.transitions.length,
      ideTerminalPingPong5m: pingPong,
      sampledAt: nowMs,
    }
    const emitted = this.emitIfChanged(next)
    if (wasPaused || foregroundChanged) {
      this.resetWatchBackoffAndSnapTimer()
    }
    return emitted
  }

  private isSenseReady(): boolean {
    return !this.disposed && this.enabled && !this.panicSilent
  }

  private isWatchReady(): boolean {
    return !this.disposed && this.enabled && !this.panicSilent && !this.snapshot.paused
  }

  private isCaptureReady(signal: AbortSignal): boolean {
    return !signal.aborted && !this.disposed && this.enabled && !this.panicSilent && !this.snapshot.paused && this.snapshot.category !== 'blind'
  }

  /**
   * Execute one L0 foreground rhythm poll via `ObservationBackend.senseForeground`.
   * @returns Updated {@link DesktopPulseSnapshot}.
   */
  async sampleOnce(): Promise<DesktopPulseSnapshot> {
    if (!this.isSenseReady()) {
      return this.snapshot
    }
    if (this.inFlightSenseTask !== undefined) {
      return this.inFlightSenseTask
    }
    const backend = this.resolveBackend()
    if (backend.senseForeground === undefined) {
      return this.snapshot
    }
    const ctrl = new AbortController()
    this.inFlightSense = ctrl
    const senseFn = backend.senseForeground.bind(backend)
    const run = async (): Promise<DesktopPulseSnapshot> => {
      try {
        const sample = await senseFn(ctrl.signal)
        if (ctrl.signal.aborted || !this.isSenseReady() || sample === null) {
          return this.snapshot
        }
        return this.ingestSample(sample)
      } catch {
        return this.snapshot
      } finally {
        if (this.inFlightSense === ctrl) {
          this.inFlightSense = undefined
        }
      }
    }
    const task = run().finally(() => {
      if (this.inFlightSenseTask === task) {
        this.inFlightSenseTask = undefined
      }
    })
    this.inFlightSenseTask = task
    return task
  }

  private pushBufferedFrame(frame: WatchBufferedFrame): void {
    if (this.watchFrames.length >= WATCH_RING_CAPACITY) {
      const evicted = this.watchFrames.shift()
      evicted?.pngBytes.fill(0)
    }
    this.watchFrames.push(frame)
  }

  /**
   * Execute one `64x36` luma MAD diff sample when Tier-1 `observe` consent is active and ambient sense is unpaused.
   * Zeroes buffer if consent was withdrawn or privacy blindness engaged.
   * @returns `true` when a new keyframe was written into the 2-slot RAM ring buffer.
   */
  async sampleWatchOnce(): Promise<boolean> {
    if (!this.isWatchReady() || this.inFlightWatch !== undefined) {
      return false
    }
    const consented = this.activeConsentedTarget?.()
    if (consented === undefined || !this.hasObserveConsent(consented.sessionId, consented.target)) {
      if (this.watchFrames.length > 0 || this.previousThumb !== undefined) {
        this.clearWatchRamBuffer()
      }
      this.consecutiveStaticWatchTicks += 1
      return false
    }
    const backend = this.resolveBackend()
    if (backend.sampleWatchThumbnail === undefined) {
      this.consecutiveStaticWatchTicks += 1
      return false
    }
    const ctrl = new AbortController()
    this.inFlightWatch = ctrl
    const captureEpoch = this.watchEpoch
    try {
      const thumbSample = await backend.sampleWatchThumbnail(
        { target: consented.target, includeFrame: false },
        ctrl.signal,
      )
      if (
        this.watchEpoch !== captureEpoch
        || this.inFlightWatch !== ctrl
        || !this.isWatchReady()
        || thumbSample === null
        || thumbSample.luma64x36.byteLength !== WATCH_THUMB_BYTES
        || !this.hasObserveConsent(consented.sessionId, consented.target)
        || !this.hasObserveConsent(consented.sessionId, thumbSample.target)
      ) {
        return false
      }
      const prev = this.previousThumb?.target === thumbSample.target ? this.previousThumb.luma : undefined
      const mad = prev === undefined ? 1 : computeLumaMadScore(prev, thumbSample.luma64x36)
      this.previousThumb = {
        target: thumbSample.target,
        luma: new Uint8Array(thumbSample.luma64x36),
      }
      if (mad < WATCH_MAD_STATIC_THRESHOLD) {
        this.consecutiveStaticWatchTicks += 1
        return false
      }
      this.resetWatchBackoffAndSnapTimer()
      if (prev !== undefined && mad < WATCH_MAD_CAPTURE_THRESHOLD) {
        return false
      }

      const hasInlinePng = thumbSample.pngBytes !== undefined && thumbSample.pngBytes.byteLength > 0
      const fullSample = hasInlinePng
        ? thumbSample
        : await backend.sampleWatchThumbnail({ target: consented.target, includeFrame: true }, ctrl.signal)
      if (
        this.watchEpoch !== captureEpoch
        || this.inFlightWatch !== ctrl
        || !this.isWatchReady()
        || fullSample?.pngBytes === undefined
        || fullSample.pngBytes.byteLength === 0
        || !this.hasObserveConsent(consented.sessionId, consented.target)
        || !this.hasObserveConsent(consented.sessionId, fullSample.target)
      ) {
        return false
      }
      this.pushBufferedFrame({
        capturedAt: this.now(),
        target: fullSample.target,
        madScore: mad,
        pngBytes: new Uint8Array(fullSample.pngBytes),
        width: fullSample.width ?? 1280,
        height: fullSample.height ?? 720,
      })
      return true
    } catch {
      return false
    } finally {
      if (this.inFlightWatch === ctrl) {
        this.inFlightWatch = undefined
      }
    }
  }

  /** @inheritdoc */
  peekWatchFrames(sessionId: string, target?: string): readonly WatchBufferedFrame[] {
    if (this.disposed || !this.enabled || this.panicSilent || this.snapshot.paused || this.snapshot.category === 'blind') return []
    const trimmed = sessionId.trim()
    if (trimmed.length === 0) return []
    const sid = trimmed as SessionId
    if (!this.hasObserveConsent(sid, target)) {
      return []
    }
    return this.watchFrames
      .filter(frame => this.hasObserveConsent(sid, frame.target) && (target === undefined || frame.target === target))
      .map(frame => ({
        ...frame,
        pngBytes: new Uint8Array(frame.pngBytes),
      }))
  }

  /** @inheritdoc */
  async captureWatchFrame(options: {
    readonly sessionId: string
    readonly target?: string
    readonly signal?: AbortSignal
  }): Promise<readonly WatchBufferedFrame[]> {
    if (this.disposed || !this.enabled || this.panicSilent || this.snapshot.paused || this.snapshot.category === 'blind') return []
    if (options.signal?.aborted) return []
    const trimmed = options.sessionId.trim()
    if (trimmed.length === 0) return []
    const sid = trimmed as SessionId
    if (!this.hasObserveConsent(sid, options.target)) {
      return []
    }
    this.resetWatchBackoffAndSnapTimer()
    const existing = this.peekWatchFrames(trimmed, options.target)
    if (existing.length > 0) {
      return existing
    }
    const backend = this.resolveBackend()
    const ctrl = new AbortController()
    const combined = options.signal === undefined ? ctrl.signal : AbortSignal.any([options.signal, ctrl.signal])
    const captureEpoch = this.watchEpoch
    try {
      if (backend.sampleWatchThumbnail !== undefined) {
        const sample = await backend.sampleWatchThumbnail(
          { ...(options.target === undefined ? {} : { target: options.target }), includeFrame: true },
          combined,
        )
        if (
          this.watchEpoch === captureEpoch
          && this.isCaptureReady(combined)
          && sample?.pngBytes !== undefined
          && sample.pngBytes.byteLength > 0
          && this.hasObserveConsent(sid, options.target)
          && this.hasObserveConsent(sid, sample.target)
        ) {
          const frame: WatchBufferedFrame = {
            capturedAt: this.now(),
            target: sample.target,
            madScore: 1,
            pngBytes: new Uint8Array(sample.pngBytes),
            width: sample.width ?? 1280,
            height: sample.height ?? 720,
          }
          this.pushBufferedFrame(frame)
          return [{ ...frame, pngBytes: new Uint8Array(frame.pngBytes) }]
        }
        if (this.watchEpoch !== captureEpoch || !this.isCaptureReady(combined)) {
          return []
        }
      }
      const inspected = await backend.inspectScreen(
        { ...(options.target === undefined ? {} : { target: options.target }), includeScreenshot: true },
        combined,
      )
      if (
        this.watchEpoch !== captureEpoch
        || !this.isCaptureReady(combined)
        || inspected.screenshotPng === undefined
        || inspected.screenshotPng.byteLength === 0
        || !this.hasObserveConsent(sid, options.target)
        || !this.hasObserveConsent(sid, inspected.target)
      ) {
        return []
      }
      const frame: WatchBufferedFrame = {
        capturedAt: this.now(),
        target: inspected.target,
        madScore: 1,
        pngBytes: new Uint8Array(inspected.screenshotPng),
        width: inspected.screenshotWidth ?? 1280,
        height: inspected.screenshotHeight ?? 720,
      }
      this.pushBufferedFrame(frame)
      return [{ ...frame, pngBytes: new Uint8Array(frame.pngBytes) }]
    } catch {
      return []
    } finally {
      ctrl.abort()
    }
  }

  /**
   * Release timers, abort in-flight probes, and wipe volatile RAM frames on plugin unload.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopTimersAndInFlight('ambient sense disposed')
    this.clearWatchRamBuffer()
    this.transitions.length = 0
    this.listeners.clear()
  }
}

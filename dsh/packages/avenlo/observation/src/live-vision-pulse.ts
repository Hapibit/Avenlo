/**
 * Host `avenloDesktopPulse` facade layering consented active-session live screen vision
 * and soft mid-task redirection over L0 ambient desktop sensing.
 * @module @deepseek-ai/dsh-avenlo-observation/src/live-vision-pulse
 */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { ControlRedirectReason } from './in-flight-redirect.ts'
import type { LiveVisionStreamManager } from './live-vision-stream.ts'
import type {
  DesktopPulseService,
  DesktopPulseSnapshot,
  SkydiveInitialFrameResult,
  SkydivePlayControlAction,
  SkydivePlayControlResult,
  SkydiveReflexKeyRequest,
  SkydiveReflexKeyResult,
  WebRtcStreamViewport,
} from './types.ts'

/**
 * 组合宿主 `avenloDesktopPulse` 服务：在 L0 环境感知之上叠加会话级活跃实时视觉流与软打断控制，
 * 并严格保证隐私暂停与紧急静默优先级。
 * @param deps - L0 环境监视器、实时视觉流管理器、授权/静默谓词与控制重定向回调。
 * @returns 组合后的 {@link DesktopPulseService} 实例。
 */
export function createLiveVisionDesktopPulse(deps: {
  readonly ambient: DesktopPulseService
  readonly liveVision: LiveVisionStreamManager
  readonly hasVisionConsent: (sessionId: SessionId, target?: string) => boolean
  readonly isPanicSilent: () => boolean
  readonly setAmbientEnabled: (enabled: boolean) => DesktopPulseSnapshot
  readonly redirectControl: (sessionId: SessionId, reason: ControlRedirectReason) => boolean
  readonly dispatchSkydiveReflexKey?: (
    sessionId: SessionId,
    request: SkydiveReflexKeyRequest,
    signal?: AbortSignal,
  ) => Promise<SkydiveReflexKeyResult>
  readonly handleSkydivePlayControl?: (sessionId: SessionId, action: SkydivePlayControlAction) => SkydivePlayControlResult
  readonly releaseSkydiveLease?: (sessionId: SessionId) => void
  readonly setWebRtcViewport?: (sessionId: SessionId, viewport: WebRtcStreamViewport | null) => void
  readonly currentSkydiveControlEpoch?: (sessionId: SessionId) => number
  readonly beginSkydiveCall?: (sessionId: SessionId, startedAtMs?: number, options?: { readonly shareScreen?: boolean }) => void
  readonly prewarmSkydivePerception?: (sessionId: SessionId) => void
  readonly isSkydiveTerseSpeechActive?: (sessionId: SessionId) => boolean
  readonly captureSkydiveInitialFrame?: (
    sessionId: SessionId,
    signal?: AbortSignal,
    traceId?: string,
  ) => Promise<SkydiveInitialFrameResult | undefined>
}): DesktopPulseService {
  const {
    dispatchSkydiveReflexKey,
    handleSkydivePlayControl,
    releaseSkydiveLease, setWebRtcViewport,
    currentSkydiveControlEpoch,
    beginSkydiveCall, prewarmSkydivePerception, isSkydiveTerseSpeechActive,
    captureSkydiveInitialFrame,
  } = deps
  return {
    current: () => deps.ambient.current(),
    subscribe: listener => deps.ambient.subscribe(listener),
    isEnabled: () => deps.ambient.isEnabled(),
    setEnabled: enabled => deps.setAmbientEnabled(enabled),
    clearBufferedFrames: () => {
      deps.ambient.clearBufferedFrames?.()
      deps.liveVision.clearAll()
    },
    isLiveVisionActive: sessionId => deps.liveVision.isActive(sessionId),
    peekLiveFrame: (sessionId, after, options) =>
      deps.isPanicSilent() ? undefined : deps.liveVision.peekLiveFrame(sessionId, after, options),
    isLiveFrameCurrent: (sessionId, capturedAt, target, options) =>
      !deps.isPanicSilent() && deps.liveVision.isLiveFrameCurrent(sessionId, capturedAt, target, options),
    peekWatchFrames: (sessionId, target) => {
      if (deps.isPanicSilent() || deps.liveVision.isPrivacyPaused(sessionId)) return []
      const live = deps.liveVision.peekFrames(sessionId, target)
      return live.length > 0 ? live : (deps.ambient.peekWatchFrames?.(sessionId, target) ?? [])
    },
    captureWatchFrame: async (options) => {
      if (deps.isPanicSilent() || options.signal?.aborted) return []
      const trimmed = options.sessionId.trim()
      if (trimmed.length > 0) {
        const sid = SessionId(trimmed)
        if (deps.hasVisionConsent(sid, options.target)) {
          // 实时流已尝试原生采样与窗口捕获；空结果表示目标变化或撤销，不再回退 L0 重采。
          return deps.liveVision.captureNow(options)
        }
      }
      return deps.ambient.captureWatchFrame(options)
    },
    interruptForRedirect: (id, reason) => Boolean(id.trim()) && deps.redirectControl(SessionId(id.trim()), reason),
    ...(dispatchSkydiveReflexKey && {
      dispatchSkydiveReflexKey: (id, req, signal) => id.trim()
        ? dispatchSkydiveReflexKey(SessionId(id.trim()), req, signal)
        : Promise.resolve({ handled: false }),
    }),
    ...(handleSkydivePlayControl && {
      handleSkydivePlayControl: (id, act) => id.trim()
        ? handleSkydivePlayControl(SessionId(id.trim()), act)
        : { handled: false, phase: 'idle', gear: 'normal' },
    }),
    ...(releaseSkydiveLease && {
      releaseSkydiveLease: (id) => {
        if (id.trim()) releaseSkydiveLease(SessionId(id.trim()))
      },
    }),
    ...(setWebRtcViewport && {
      setWebRtcViewport: (id, viewport) => {
        if (id.trim()) setWebRtcViewport(SessionId(id.trim()), viewport)
      },
    }),
    ...(currentSkydiveControlEpoch && {
      currentSkydiveControlEpoch: id => id.trim() ? currentSkydiveControlEpoch(SessionId(id.trim())) : 0,
    }),
    ...(beginSkydiveCall && {
      beginSkydiveCall: (id, startedAtMs, options) => {
        if (id.trim()) beginSkydiveCall(SessionId(id.trim()), startedAtMs, options)
      },
    }),
    ...(prewarmSkydivePerception && {
      prewarmSkydivePerception: (id) => {
        if (id.trim()) prewarmSkydivePerception(SessionId(id.trim()))
      },
    }),
    ...(isSkydiveTerseSpeechActive && {
      isSkydiveTerseSpeechActive: id => Boolean(id.trim()) && isSkydiveTerseSpeechActive(SessionId(id.trim())),
    }),
    ...(captureSkydiveInitialFrame && {
      captureSkydiveInitialFrame: (id, signal, traceId) => id.trim()
        ? captureSkydiveInitialFrame(SessionId(id.trim()), signal, traceId)
        : Promise.resolve(undefined),
    }),
  }
}

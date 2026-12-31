/**
 * Bottom-left sidebar rail Skydive launcher (`sidebar.footer.action`) modeled after
 * OpenAI Skydive's 8-petal cloud + pointer emblem, with global shortcuts
 * (`Ctrl/Cmd+Shift+Space` toggle, double-`Esc` instant stop) and portalled {@link SkydiveFloatingBar}.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS, ObservationUiKey } from './locales.ts'
import { createPortal } from 'react-dom'
import {
  quantizeVoiceLevel,
  useSkydiveDesktop,
  type DesktopState,
  type SkydiveMediaState,
  type SkydiveVoiceLevelChannel,
  type SkydiveVoicePhase,
} from './skydive-desktop.ts'
import type { ObservationSessionStatus, SkydiveLauncherInjected, SkydiveTarget } from './remote.ts'
import { SkydiveFloatingBar } from './SkydiveFloatingBar.tsx'
import { SkydiveCloudGlyph } from './SkydiveCloudGlyph.tsx'
import css from './SkydiveLauncher.module.css'

/** Props supplied to {@link SkydiveLauncher} by `sidebar.footer.action`. */
export type SkydiveLauncherProps =
  PropsLocale<typeof NS>
  & InjectFace<SkydiveLauncherInjected>
  & { readonly wide?: boolean }

const DOUBLE_ESC_WINDOW_MS = 900
const MICROPHONE_SETTINGS_ROUTE = 'plugins/avenlo-voice/microphone-settings'
const MICROPHONE_SETTINGS_ACTION_HEADER = 'x-avenlo-voice-action'
type DesktopOs = 'mac' | 'windows' | 'other'
type Operation = {
  kind: 'open' | 'exit' | 'stop'
  id: string
  ownerOnly?: boolean
  emergency?: boolean
  forceDismiss?: boolean
}
const failureKey = { open: 'skydiveToggleFailed', stop: 'skydiveStopFailed', exit: 'skydiveExitFailed' } as const

function detectDesktopOs(): DesktopOs {
  const platform = typeof navigator !== 'undefined' ? navigator.platform : ''
  const source = platform.length > 0
    ? platform
    : (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  if (/Mac|Darwin/i.test(source)) return 'mac'
  if (/Win/i.test(source)) return 'windows'
  return 'other'
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function voiceIssue(code?: string) {
  switch (code) {
    case 'CALL_BUSY': return 'skydiveCallBusy'
    case 'WORKSPACE_ID_REQUIRED': return 'skydiveNeedWorkspace'
    case 'API_KEY_REQUIRED': return 'skydiveNeedKey'
    case 'SKYDIVE_REALTIME_REQUIRED': return 'skydiveNeedRealtime'
    case 'REGION_MISMATCH':
    case 'INVALID_BASE_URL': return 'skydiveNeedRegion'
    case 'MICROPHONE_BLOCKED': return 'skydiveNeedMic'
    default: return 'skydiveVoiceUnavailable'
  }
}

function parseSkydiveMediaState(value: unknown): SkydiveMediaState | undefined {
  switch (value) {
    case 'live_video':
    case 'low_fps_video':
    case 'audio_only':
    case 'video_unavailable':
      return value
    default:
      return undefined
  }
}

function resolveLauncherMediaState(
  scopedMediaState: SkydiveMediaState | undefined,
  liveVisionActive: boolean | undefined,
  enabled: boolean,
  offlineVoice: boolean,
): SkydiveMediaState | undefined {
  if (scopedMediaState !== undefined) return scopedMediaState
  if (!enabled || offlineVoice) return undefined
  return liveVisionActive ? 'video_unavailable' : 'audio_only'
}

function readErrorFields(error: unknown): { readonly name: string; readonly code: string; readonly message: string } {
  if (typeof error !== 'object' || error === null) {
    return { name: '', code: '', message: typeof error === 'string' ? error : '' }
  }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  const code = 'code' in error && typeof error.code === 'string' ? error.code : ''
  const message = 'message' in error && typeof error.message === 'string' ? error.message : ''
  return { name, code, message }
}

function micCheckIssue(error: unknown): ObservationUiKey {
  const { name, code, message } = readErrorFields(error)
  const combined = `${name} ${code} ${message}`
  if (/api[_ -]?key|unauthoriz|401|forbidden|invalid[_ -]?token|credential|auth(?:entication)?\s*failed/iu.test(combined)) {
    return 'skydiveMicCheckAuthFailed'
  }
  if (
    name === 'NotAllowedError'
    || name === 'PermissionDeniedError'
    || name === 'SecurityError'
    || /notallowed|permission\s*denied|access\s*denied|not\s*permitted|blocked|secure\s*context|only\s*secure\s*origins/iu.test(combined)
  ) {
    return 'skydiveMicCheckPermissionDenied'
  }
  if (
    name === 'NotFoundError'
    || name === 'DevicesNotFoundError'
    || /notfound|device\s*not\s*found|requested\s*device|no\s*(?:audio|microphone|input)\s*device/iu.test(combined)
  ) {
    return 'skydiveMicCheckDeviceMissing'
  }
  if (
    name === 'NotReadableError'
    || name === 'TrackStartError'
    || name === 'OverconstrainedError'
    || /notreadable|could not start|device.*(?:in use|busy)|hardware\s*error|overconstrained/iu.test(combined)
  ) {
    return 'skydiveMicCheckDeviceUnavailable'
  }
  if (
    name === 'NetworkError'
    || name === 'TimeoutError'
    || /network|failed\s*to\s*fetch|fetch\s*failed|load\s*failed|offline|socket/iu.test(combined)
    || /econnrefused|enotfound|etimedout|err_connection|timeout|timed\s*out/iu.test(combined)
  ) {
    return 'skydiveMicCheckNetworkFailed'
  }
  return 'skydiveMicBrowserHint'
}

function isSkydiveToggleShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.altKey) return false
  if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return false
  return event.code === 'Space' || event.key === ' '
}

/**
 * Render the bottom-left sidebar Skydive cloud-pointer launcher (OpenAI Skydive placement next to Settings)
 * and drive the portalled {@link SkydiveFloatingBar} + global in-app shortcuts.
 * @param props - Localized helper and injected observation/session/voice callbacks.
 * @returns Sidebar rail Skydive emblem button plus portalled luminous sky-glass floating capsule when enabled.
 */
export function SkydiveLauncher({
  t,
  getSettings,
  watchSettings,
  setControlEnabled,
  prepareControl,
  releaseControl,
  detachControl,
  watchControlQuestion,
  watchTarget,
  watchPreview,
  watchAccess,
  stopTask,
  revokeAllGlobal,
  desktop,
  watchDarkTheme,
  voice,
  subscribeReset,
}: SkydiveLauncherProps): React.JSX.Element {
  const [darkTheme, setDarkTheme] = useState<boolean | undefined>(undefined)
  useEffect(() => {
    if (watchDarkTheme === undefined) {
      setDarkTheme(undefined)
      return
    }
    return watchDarkTheme(setDarkTheme)
  }, [watchDarkTheme])
  const [enabled, setEnabled] = useState(false)
  const [target, setTarget] = useState<SkydiveTarget>({ id: '', running: false })
  const [access, setAccess] = useState<{ id: string; status: ObservationSessionStatus } | null>(null)
  const [failure, setFailure] = useState<Operation | null>(null)
  const [pending, setPending] = useState<Operation['kind'] | null>(null)
  const visibleFailure = failure?.kind === 'stop' && failure.id !== target.id ? null : failure
  const [notice, setNotice] = useState<{ id: string; text: string; error?: true } | null>(null)
  const [ready, setReady] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const [caption, setCaption] = useState('')
  const [questionPending, setQuestionPending] = useState(false)
  const [micRecoveryNotice, setMicRecoveryNotice] = useState<{ text: string; error: boolean } | null>(null)
  const [openingMicSettings, setOpeningMicSettings] = useState(false)
  const [checkingMic, setCheckingMic] = useState(false)
  const enabledHere = useRef(false)
  const micRecoveryAbortRef = useRef<AbortController | null>(null)
  const openingMicSettingsRef = useRef(false)
  const checkingMicRef = useRef(false)
  const [voicePhase, setVoicePhase] = useState<SkydiveVoicePhase>(() => voice?.getPhase() ?? 'idle')
  const voicePhaseRef = useRef(voicePhase)
  voicePhaseRef.current = voicePhase
  const noticeRef = useRef(notice)
  noticeRef.current = notice
  const voiceLevelRef = useRef(0)
  const voiceLevelListenersRef = useRef<Set<(level: number) => void>>(new Set())
  const emitVoiceLevel = useCallback((nextLevel: number): void => {
    if (voiceLevelRef.current === nextLevel) return
    voiceLevelRef.current = nextLevel
    for (const listener of voiceLevelListenersRef.current) listener(nextLevel)
  }, [])
  const voiceLevelChannel = useMemo<SkydiveVoiceLevelChannel>(() => ({
    get: () => voiceLevelRef.current,
    subscribe: (listener) => {
      voiceLevelListenersRef.current.add(listener)
      return () => { voiceLevelListenersRef.current.delete(listener) }
    },
  }), [])

  const exiting = pending === 'exit' || failure?.kind === 'exit'
  const externalExit = useRef<(ownerOnly?: boolean) => void>(() => {})

  const lifetimeRef = useRef<AbortController | null>(null)
  const operation = useRef<Operation | null>(null)
  const revision = useRef(0)
  const ownerId = useRef<string | null>(null)
  const selected = useRef(target)
  const opening = useRef<AbortController | null>(null)
  const lastEscAtRef = useRef(0)
  const previewId = enabled && !exiting && pending !== 'stop' ? target.id : ''
  const detach = useRef(detachControl)
  detach.current = detachControl
  useEffect(() => () => {
    const id = ownerId.current
    if (id && detach.current) {
      void detach.current(id).catch(() => { console.warn('Skydive shutdown pending confirmation') })
    }
  }, [])

  useEffect(() => {
    setQuestionPending(false)
    if (previewId && watchControlQuestion) return watchControlQuestion(previewId, setQuestionPending)
  }, [previewId, watchControlQuestion, epoch])

  useEffect(() => {
    setCaption('')
    if (!previewId || !watchPreview) return
    return watchPreview(previewId, (text) => {
      if (ownerId.current === previewId) setCaption(text)
    })
  }, [previewId, watchPreview, epoch])

  useEffect(() => subscribeReset?.(() => {
    lifetimeRef.current?.abort()
    if (operation.current) setFailure(operation.current)
    operation.current = null
    lastEscAtRef.current = 0
    setReady(false)
    setPending(null)
    setEpoch(current => current + 1)
  }), [subscribeReset])

  useEffect(() => {
    setAccess(null)
    if (!enabled || !target.id || !watchAccess) return
    const controller = new AbortController()
    void (async () => {
      let stream: ReturnType<typeof watchAccess> | undefined
      try {
        stream = watchAccess(target.id, controller.signal)
        for await (const status of stream) {
          if (controller.signal.aborted) break
          setAccess({ id: target.id, status })
        }
      } catch {
        if (!controller.signal.aborted) setAccess(null)
      } finally {
        stream?.dispose()
      }
    })()
    return () => { controller.abort() }
  }, [watchAccess, enabled, target.id, epoch])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => { setNotice(null) }, 4300)
    return () => { clearTimeout(timer) }
  }, [notice])
  useEffect(() => {
    if (!enabled || exiting) {
      emitVoiceLevel(0)
      return
    }
    if (voice === undefined) {
      emitVoiceLevel(0)
      setVoicePhase('idle')
      return
    }
    const initialPhase = voice.getPhase()
    if (voicePhaseRef.current !== initialPhase) {
      voicePhaseRef.current = initialPhase
      setVoicePhase(initialPhase)
    }
    return voice.subscribe((phase, level = 0) => {
      emitVoiceLevel(quantizeVoiceLevel(phase, level))
      if (voicePhaseRef.current !== phase) {
        voicePhaseRef.current = phase
        setVoicePhase(phase)
      }
      if (
        (phase === 'listening' || phase === 'working' || phase === 'speaking')
        && noticeRef.current !== null
        && !noticeRef.current.error
      ) {
        noticeRef.current = null
        setNotice(null)
      }
    })
  }, [emitVoiceLevel, enabled, exiting, voice])

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller
    let sawStreamFrame = false
    let streamHandle: ReturnType<NonNullable<typeof watchSettings>> | undefined
    const initialSeq = revision.current

    const applySnapshot = (snapshot: {
      readonly enableControl: boolean
      readonly activeControlSessions: number
      readonly activeObserveSessions: number
    }): void => {
      if (operation.current && operation.current.kind !== 'stop') return
      // A persisted capability is not a request to start sharing this chat.
      if (!snapshot.enableControl && ownerId.current !== null) externalExit.current()
      setReady(true)
    }

    void getSettings(controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted || sawStreamFrame || revision.current !== initialSeq) return
        applySnapshot(snapshot)
      })
      .catch(() => {
        if (!controller.signal.aborted) setReady(true)
      })

    if (watchSettings !== undefined) {
      void (async () => {
        try {
          streamHandle = watchSettings(controller.signal)
          for await (const frame of streamHandle) {
            if (controller.signal.aborted) return
            sawStreamFrame = true
            applySnapshot(frame)
          }
        } catch {
          if (!controller.signal.aborted) setReady(true)
        } finally {
          streamHandle?.dispose()
          streamHandle = undefined
        }
      })()
    }

    return () => {
      controller.abort()
      if (lifetimeRef.current === controller) lifetimeRef.current = null
      streamHandle?.dispose()
      streamHandle = undefined
    }
  }, [epoch, getSettings, watchSettings])

  // Subscribe after installing the current connection lifetime. The first
  // synchronous snapshot can itself require a handoff after reconnecting.
  useEffect(() => watchTarget?.((next) => {
    selected.current = next
    if (operation.current?.kind === 'open' && operation.current.id !== next.id) {
      // Cancel admission even if the user switches back before the RPC resolves.
      operation.current = null
      opening.current?.abort()
      setPending(null)
    }
    if (ownerId.current !== null && ownerId.current !== next.id) {
      // Keep the active dedicated Skydive session alive across sidebar chat switches until explicit exit or double-Esc.
      return
    }
    setTarget(next)
    setFailure(last => last?.kind === 'open' && last.id !== next.id ? null : last)
  }), [watchTarget, epoch])

  const connect = useCallback((id: string) => {
    const issue = voice ? voice.connect(id) : 'unavailable'
    if (issue) {
      const key = issue === 'busy' ? 'skydiveCallBusy' : issue === 'no-session' ? 'skydiveNoActiveSession' : 'skydiveVoiceUnavailable'
      setNotice({ id, text: t(key), error: true })
    }
  }, [voice, t])

  // Bind a retry to the original control session. An emergency exit may supersede a pending stop.
  const perform = useCallback(async (op: Operation): Promise<void> => {
    const { kind, id } = op
    const lifetime = lifetimeRef.current
    if (!lifetime || lifetime.signal.aborted || (operation.current && (kind !== 'exit' || operation.current.kind === 'exit'))) return
    if (kind === 'open') {
      if (ownerId.current !== null || id !== selected.current.id) return
      if (watchTarget && !id) { setNotice({ id, text: t('skydiveNoActiveSession') }); return }
    } else if (ownerId.current !== id) return
    operation.current = op
    if (kind !== 'stop') revision.current++
    lastEscAtRef.current = 0
    setPending(kind)
    setFailure(null)
    setNotice(null)
    const attempt = kind === 'open' ? new AbortController() : null
    opening.current = attempt
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000), ...(attempt ? [attempt.signal] : [])])
    const superseded = () => signal.aborted || operation.current !== op
    const finish = (ok: boolean): void => {
      if (operation.current !== op || lifetime.signal.aborted) return
      operation.current = null
      setPending(null)
      if (!ok) setFailure(op)
      else if (kind === 'stop') setNotice({ id, text: t('skydiveStopped') })
    }
    let released = false
    const releaseOnce = (): void => {
      if (released) return
      released = true
      releaseControl?.(id)
    }
    const dismissOverlay = (): void => {
      ownerId.current = null
      releaseOnce()
      setTarget(selected.current)
      setEnabled(false)
    }
    const timedOut = (): void => {
      if (kind === 'exit' && (op.emergency || op.forceDismiss)) dismissOverlay()
      finish(false)
      if (kind === 'open' && ownerId.current !== id) releaseOnce()
    }
    signal.addEventListener('abort', timedOut, { once: true })
    try {
      if (kind === 'open') {
        const prior = prepareControl
          ? (await Promise.all([prepareControl(id, signal), getSettings(signal)]))[1]
          : undefined
        if (superseded()) return
        const updated = prior?.enableControl ? prior : await setControlEnabled(true, signal)
        if (superseded()) return
        enabledHere.current = updated.enableControl && prior?.enableControl === false
        ownerId.current = updated.enableControl ? id : null
        setEnabled(updated.enableControl)
        setReady(true)
        finish(updated.enableControl)
        if (!updated.enableControl) return
        connect(id)
        return
      }
      // Always dispatch cancellation and revocation, including when local audio teardown fails.
      const stopAudio = async () => {
        if (kind === 'stop') voice?.mute(id)
        else await voice?.stop(id)
      }
      const audio = stopAudio()
      const cancel = Promise.resolve().then(() => id ? stopTask?.(id, signal) : undefined)
      let confirmed: boolean
      if (kind === 'stop' || (!op.emergency && (op.ownerOnly || prepareControl))) {
        // stopTask revokes this chat's grants and cancels its work. A handoff
        // must not revoke another chat's access or stop its voice session.
        const outcomes = await Promise.allSettled([cancel, audio])
        confirmed = outcomes.every(item => item.status === 'fulfilled')
        if (confirmed && kind === 'exit' && enabledHere.current && !op.ownerOnly) {
          const snapshot = await getSettings(signal)
          if (snapshot.enableControl && snapshot.activeControlSessions === 0) {
            const updated = await setControlEnabled(false, signal)
            confirmed &&= !updated.enableControl
          }
        }
        if (!confirmed && kind === 'exit' && op.forceDismiss && !op.ownerOnly && !signal.aborted) {
          await Promise.allSettled([
            Promise.resolve().then(() => setControlEnabled(false, signal)),
            Promise.resolve().then(() => revokeAllGlobal(signal)),
          ])
        }
      } else {
        const [off, grants, stopped, hungUp] = await Promise.allSettled([
          Promise.resolve().then(() => setControlEnabled(false, signal)),
          Promise.resolve().then(() => revokeAllGlobal(signal)),
          cancel,
          audio,
        ])
        confirmed = hungUp.status === 'fulfilled' && off.status === 'fulfilled' && !off.value.enableControl
          && grants.status === 'fulfilled' && !grants.value.activeControlSessions && !grants.value.activeObserveSessions
          && stopped.status === 'fulfilled'
      }
      if (signal.aborted || operation.current !== op) return
      if (kind === 'exit' && (confirmed || op.emergency || op.forceDismiss)) {
        dismissOverlay()
      }
      finish(confirmed)
    } catch {
      if (kind === 'exit' && (op.emergency || op.forceDismiss)) dismissOverlay()
      finish(false)
    } finally {
      if (kind === 'open' && ownerId.current !== id) releaseOnce()
      if (opening.current === attempt) opening.current = null
      signal.removeEventListener('abort', timedOut)
    }
  }, [connect, prepareControl, releaseControl, getSettings, revokeAllGlobal, setControlEnabled, stopTask, t, voice, watchTarget])

  const run = useCallback((kind: Operation['kind'], ownerOnly = false, emergency = false): void => {
    if (failure?.kind === 'exit') {
      if (kind === 'exit') {
        void perform({
          ...failure,
          forceDismiss: true,
          ...(emergency ? { emergency: true, ownerOnly: false } : {}),
        })
      }
      return
    }
    void perform({ kind, id: ownerId.current ?? target.id, ownerOnly, emergency })
  }, [failure, perform, target.id])
  externalExit.current = (ownerOnly) => { if (!exiting) run('exit', ownerOnly) }
  const toggleSkydive = useCallback(() => { run(ownerId.current !== null ? 'exit' : 'open') }, [run])

  const scoped = access?.id === target.id ? access.status : undefined
  const toggleMicrophone = useCallback(() => {
    if (!voice || ownerId.current !== target.id || operation.current || exiting) return
    setNotice(null)
    const phase = voice.getPhase()
    if (phase === 'idle' || phase === 'error') connect(target.id)
    else voice.toggleMute(target.id)
  }, [connect, exiting, target.id, voice])
  const handleStopBar = useCallback(() => { run('stop') }, [run])
  const handleExitBar = useCallback(() => { run('exit') }, [run])
  const voiceErrorCode = voicePhase === 'error' ? voice?.errorCode?.() : undefined
  const microphoneBlocked = enabled && !exiting && voiceErrorCode === 'MICROPHONE_BLOCKED'
  const desktopHost = typeof window !== 'undefined' && window.location.protocol === 'dsh-app:'
  const desktopOs = detectDesktopOs()
  const canOpenSystemMicSettings = desktopHost && (desktopOs === 'mac' || desktopOs === 'windows')

  useEffect(() => {
    if (!microphoneBlocked) {
      micRecoveryAbortRef.current?.abort()
      micRecoveryAbortRef.current = null
      openingMicSettingsRef.current = false
      checkingMicRef.current = false
      setOpeningMicSettings(false)
      setCheckingMic(false)
      setMicRecoveryNotice(null)
      return
    }
    const controller = new AbortController()
    micRecoveryAbortRef.current = controller
    return () => {
      controller.abort()
      if (micRecoveryAbortRef.current === controller) micRecoveryAbortRef.current = null
      openingMicSettingsRef.current = false
      checkingMicRef.current = false
    }
  }, [microphoneBlocked])

  const handleOpenMicSettings = useCallback(() => {
    if (openingMicSettingsRef.current) return
    const signal = micRecoveryAbortRef.current?.signal
    if (signal?.aborted) return
    openingMicSettingsRef.current = true
    setOpeningMicSettings(true)
    void (async () => {
      try {
        const response = await fetch(MICROPHONE_SETTINGS_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { [MICROPHONE_SETTINGS_ACTION_HEADER]: 'microphone-settings' },
          ...(signal === undefined ? {} : { signal }),
        })
        if (signal?.aborted) return
        if (!response.ok) {
          setMicRecoveryNotice({
            text: t(desktopOs === 'windows' ? 'skydiveMicOpenSettingsFailedWin' : 'skydiveMicOpenSettingsFailedMac'),
            error: true,
          })
          return
        }
        setMicRecoveryNotice({ text: t('skydiveMicSettingsOpened'), error: false })
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return
        setMicRecoveryNotice({
          text: t(desktopOs === 'windows' ? 'skydiveMicOpenSettingsFailedWin' : 'skydiveMicOpenSettingsFailedMac'),
          error: true,
        })
      } finally {
        openingMicSettingsRef.current = false
        if (!signal?.aborted) setOpeningMicSettings(false)
      }
    })()
  }, [desktopOs, t])

  const handleCheckMicrophone = useCallback(() => {
    if (checkingMicRef.current) return
    const signal = micRecoveryAbortRef.current?.signal
    if (signal?.aborted) return
    const mediaDevices: unknown = typeof navigator === 'undefined' ? undefined : Reflect.get(navigator, 'mediaDevices')
    const getUserMedia: unknown = typeof mediaDevices === 'object' && mediaDevices !== null
      ? Reflect.get(mediaDevices, 'getUserMedia')
      : undefined
    if (typeof getUserMedia !== 'function') {
      setMicRecoveryNotice({ text: t('skydiveMicUnsupported'), error: true })
      return
    }
    checkingMicRef.current = true
    setCheckingMic(true)
    void (async () => {
      try {
        const stream = await (Reflect.apply(getUserMedia, mediaDevices, [{ audio: true }]) as Promise<MediaStream>)
        try {
          const hasLiveTrack = stream.getAudioTracks().some(track => track.readyState === 'live' && !track.muted)
          if (signal?.aborted) return
          if (!hasLiveTrack) {
            setMicRecoveryNotice({ text: t('skydiveMicNoLiveTrack'), error: true })
            return
          }
          setMicRecoveryNotice({ text: t('skydiveMicTestReady'), error: false })
        } finally {
          for (const track of stream.getTracks()) track.stop()
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return
        setMicRecoveryNotice({
          text: t(micCheckIssue(error)),
          error: true,
        })
      } finally {
        checkingMicRef.current = false
        if (!signal?.aborted) setCheckingMic(false)
      }
    })()
  }, [t])

  const feedback = exiting ? t(pending === 'exit' ? 'skydiveExiting' : 'skydiveExitFailed')
    : visibleFailure?.kind === 'stop' ? t('skydiveStopFailed')
      : notice?.id === target.id ? notice.text
        : !voice ? t('skydiveVoiceUnavailable')
          : voicePhase === 'error' ? t(voiceIssue(voiceErrorCode)) : undefined
  const feedbackKind: DesktopState['feedbackKind'] = feedback
    ? (visibleFailure || voicePhase === 'error' || !voice || notice?.error ? 'error' : 'success')
    : undefined
  const resolvedVoicePhase: SkydiveVoicePhase = exiting ? 'idle' : voicePhase
  const resolvedCaption = previewId ? caption : ''
  const controlling = Boolean(scoped?.inFlightControl)
  const offlineVoice = resolvedVoicePhase === 'idle' || resolvedVoicePhase === 'error'
  const scopedMediaState = parseSkydiveMediaState(scoped?.mediaState)
  const mediaState = resolveLauncherMediaState(scopedMediaState, scoped?.liveVisionActive, enabled, offlineVoice)
  const liveVision = mediaState === 'live_video' || mediaState === 'low_fps_video'
  const busy = exiting || pending !== null
  const state = useMemo<DesktopState>(() => ({
    enabled,
    sessionId: target.id,
    running: target.running,
    questionPending,
    voicePhase: resolvedVoicePhase,
    voiceLevel: 0,
    caption: resolvedCaption,
    controlling,
    liveVision,
    ...(mediaState !== undefined ? { mediaState } : {}),
    busy,
    ...(feedback && feedbackKind ? { feedback, feedbackKind } : {}),
  }), [
    busy, controlling, enabled, feedback, feedbackKind, liveVision, mediaState,
    questionPending, resolvedCaption, resolvedVoicePhase, target.id, target.running,
  ])
  const native = useSkydiveDesktop(desktop, state, (action) => {
    if (action.type === 'toggle') { toggleSkydive(); return }
    if (ownerId.current === null) return
    if (action.type === 'exit' || action.type === 'emergency') { run('exit', false, action.type === 'emergency'); return }
    if (!('sessionId' in action) || action.sessionId !== ownerId.current || action.sessionId !== target.id) return
    switch (action.type) {
      case 'stop': run('stop'); break
      case 'voice': toggleMicrophone(); break
    }
  }, darkTheme, voiceLevelChannel)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat || event.isComposing) return
      if (isSkydiveToggleShortcut(event) && !native.shortcut) {
        event.preventDefault()
        toggleSkydive()
        return
      }
      if (event.key === 'Escape' && ownerId.current !== null) {
        const now = Date.now()
        if (now - lastEscAtRef.current <= DOUBLE_ESC_WINDOW_MS) {
          lastEscAtRef.current = 0
          event.preventDefault()
          run('exit', false, true)
        } else {
          lastEscAtRef.current = now
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [run, toggleSkydive, native.shortcut])

  const ariaLabel = t(enabled ? 'skydiveLauncherDisable' : 'skydiveLauncherEnable')
  const tooltip = t(enabled ? 'skydiveLauncherTooltipOn' : 'skydiveLauncherTooltipOff')

  return (
    <>
      <Tooltip label={tooltip} side="right" portal>
        <button
          type="button"
          className={css.launcher}
          data-avenlo-skydive-launcher=""
          data-active={enabled ? '' : undefined}
          data-error={visibleFailure ? '' : undefined}
          aria-pressed={enabled}
          aria-label={ariaLabel}
          disabled={!enabled && (pending !== null || !ready)}
          onClick={toggleSkydive}
        >
          <SkydiveCloudGlyph active={enabled} />
        </button>
      </Tooltip>

      {!enabled && (visibleFailure || notice?.id === target.id) && createPortal(
        <div className={css.notice} role={visibleFailure ? 'alert' : 'status'}>
          {visibleFailure ? t(failureKey[visibleFailure.kind]) : notice?.text}
          {visibleFailure && (
            <button type="button" disabled={!ready} onClick={() => { void perform({ ...visibleFailure }) }}>
              {t('settingsRetryButton')}
            </button>
          )}
        </div>, document.body,
      )}
      {microphoneBlocked && createPortal(
        <div
          className={css.notice}
          role={micRecoveryNotice?.error === false ? 'status' : 'alert'}
          data-avenlo-skydive-mic-recovery=""
        >
          <span>
            {micRecoveryNotice?.text ?? (
              desktopHost
                ? t(desktopOs === 'windows' ? 'skydiveMicDesktopHintWin' : 'skydiveMicDesktopHintMac')
                : t('skydiveMicBrowserHint')
            )}
          </span>
          {canOpenSystemMicSettings
            ? (
              <button
                type="button"
                data-avenlo-skydive-mic-settings=""
                disabled={openingMicSettings}
                onClick={handleOpenMicSettings}
              >
                {t('skydiveMicOpenSettings')}
              </button>
            )
            : (
              <button
                type="button"
                data-avenlo-skydive-mic-check=""
                disabled={checkingMic}
                onClick={handleCheckMicrophone}
              >
                {t(checkingMic ? 'skydiveMicChecking' : 'skydiveMicCheck')}
              </button>
            )}
          <button
            type="button"
            data-avenlo-skydive-mic-retry=""
            disabled={busy}
            onClick={toggleMicrophone}
          >
            {t('skydiveMicRetry')}
          </button>
        </div>, document.body,
      )}
      <SkydiveFloatingBar
        t={t}
        state={state}
        voiceLevelChannel={voiceLevelChannel}
        enabled={enabled && !native.available}
        onMicrophone={toggleMicrophone}
        onStop={handleStopBar}
        onExit={handleExitBar}
      />
    </>
  )
}

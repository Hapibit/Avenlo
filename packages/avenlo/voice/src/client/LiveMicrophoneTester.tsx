import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_ROUTE } from '../ids.js'
import { rmsFromAnalyser, smoothLevel } from './levels.js'
import { formatMessage, type VoiceTranslateFn } from './LiveSettingsConnectionSection.js'
import css from './LiveSettings.module.css'

/** Duration in milliseconds of flat/silent mic input before showing the privacy/mute hint. */
export const MIC_SILENCE_WARNING_MS = 3_000

/** Minimum normalized RMS amplitude (0–1) considered audible microphone input. */
export const MIC_SILENCE_RMS_THRESHOLD = 0.012

/**
 * Convert a normalized RMS level (`0..1`) into a perceptually scaled meter percentage (`0..100`).
 * @param rms - Normalized RMS amplitude in `[0, 1]`.
 * @returns Integer percentage in `[0, 100]` suitable for `aria-valuenow` and visual meter width.
 */
export function rmsToMeterPercent(rms: number): number {
  const clamped = Number.isFinite(rms) ? Math.min(1, Math.max(0, rms)) : 0
  return Math.min(100, Math.max(0, Math.round(Math.sqrt(clamped) * 100)))
}

/** Props for {@link LiveMicrophoneTester}. */
export interface LiveMicrophoneTesterProps {
  /** Localized message lookup function for the `liveVoice` namespace. */
  readonly t: VoiceTranslateFn
}

interface ActiveMicResources {
  stream: MediaStream | null
  audioContext: AudioContext | null
  source: MediaStreamAudioSourceNode | null
  analyser: AnalyserNode | null
  rafId: number | null
  silenceTimer: ReturnType<typeof globalThis.setTimeout> | null
  primaryTrack: MediaStreamTrack | null
  onTrackEnded: (() => void) | null
}

function stopMediaStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop()
  }
}

function resolveCaptureErrorKey(error: unknown): 'settings.micTester.permissionDenied' | 'settings.micTester.noDevice' | 'settings.micTester.failed' {
  const name = error instanceof DOMException || error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'settings.micTester.permissionDenied'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'settings.micTester.noDevice'
  }
  return 'settings.micTester.failed'
}

function getMediaDevices(): Partial<MediaDevices> | undefined {
  if (typeof navigator === 'undefined') return undefined
  const raw: unknown = Reflect.get(navigator, 'mediaDevices')
  return typeof raw === 'object' && raw !== null ? raw : undefined
}

async function resolveDeviceLabel(stream: MediaStream): Promise<string> {
  const primaryTrack = stream.getAudioTracks().at(0)
  const directLabel = primaryTrack?.label.trim() ?? ''
  if (directLabel.length > 0) return directLabel
  const mediaDevices = getMediaDevices()
  if (mediaDevices === undefined || typeof mediaDevices.enumerateDevices !== 'function') {
    return ''
  }
  try {
    const devices = await mediaDevices.enumerateDevices()
    const audioInputs = devices.filter(device => device.kind === 'audioinput')
    const trackDeviceId = primaryTrack !== undefined && typeof primaryTrack.getSettings === 'function'
      ? primaryTrack.getSettings().deviceId
      : undefined
    if (trackDeviceId !== undefined && trackDeviceId.length > 0) {
      const matched = audioInputs.find(device => device.deviceId === trackDeviceId && device.label.trim().length > 0)
      if (matched !== undefined) return matched.label.trim()
    }
    const firstLabeled = audioInputs.find(device => device.label.trim().length > 0)
    return firstLabeled !== undefined ? firstLabeled.label.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Local microphone device & real-time RMS volume level self-tester mounted inside Voice Settings.
 * Captures audio locally via `navigator.mediaDevices.getUserMedia({ audio: true })`, displays the
 * active microphone label, animates an accessible RMS meter with peak hold, surfaces a silence
 * troubleshooting hint with a privacy-settings shortcut after 3 seconds of flat input, and guarantees
 * full track, animation frame, timer, and `AudioContext` teardown on stop or unmount.
 * @param props - Localized translation helper.
 * @returns Microphone self-test settings card.
 */
export function LiveMicrophoneTester(props: LiveMicrophoneTesterProps) {
  const [starting, setStarting] = useState(false)
  const [testing, setTesting] = useState(false)
  const [deviceName, setDeviceName] = useState('')
  const [levelPercent, setLevelPercent] = useState(0)
  const [peakPercent, setPeakPercent] = useState(0)
  const [silentWarning, setSilentWarning] = useState(false)
  const [errorMessage, setErrorMessage] = useState('')
  const [openingSettings, setOpeningSettings] = useState(false)
  const [settingsNotice, setSettingsNotice] = useState('')

  const runIdRef = useRef(0)
  const unmountedRef = useRef(false)
  const isUnmounted = (): boolean => unmountedRef.current
  const openingSettingsRef = useRef(false)
  const settingsAbortRef = useRef<AbortController | null>(null)
  const resourcesRef = useRef<ActiveMicResources>({
    stream: null,
    audioContext: null,
    source: null,
    analyser: null,
    rafId: null,
    silenceTimer: null,
    primaryTrack: null,
    onTrackEnded: null,
  })

  const releaseCaptureResources = (): void => {
    const res = resourcesRef.current
    if (res.rafId !== null) {
      if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(res.rafId)
      }
      res.rafId = null
    }
    if (res.silenceTimer !== null) {
      globalThis.clearTimeout(res.silenceTimer)
      res.silenceTimer = null
    }
    if (res.primaryTrack !== null && res.onTrackEnded !== null) {
      res.primaryTrack.removeEventListener('ended', res.onTrackEnded)
    }
    res.primaryTrack = null
    res.onTrackEnded = null
    if (res.source !== null) {
      try { res.source.disconnect() } catch { /* node may already be disconnected */ }
      res.source = null
    }
    if (res.analyser !== null) {
      try { res.analyser.disconnect() } catch { /* node may already be disconnected */ }
      res.analyser = null
    }
    if (res.audioContext !== null) {
      const ctx = res.audioContext
      res.audioContext = null
      if (ctx.state !== 'closed') {
        void Promise.resolve(ctx.close()).catch(() => {})
      }
    }
    if (res.stream !== null) {
      const activeStream = res.stream
      res.stream = null
      stopMediaStream(activeStream)
    }
  }

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      runIdRef.current += 1
      releaseCaptureResources()
      settingsAbortRef.current?.abort()
      settingsAbortRef.current = null
      openingSettingsRef.current = false
    }
  }, [])

  const stopTest = (): void => {
    runIdRef.current += 1
    releaseCaptureResources()
    setStarting(false)
    setTesting(false)
    setLevelPercent(0)
    setSilentWarning(false)
  }

  const startTest = async (): Promise<void> => {
    if (starting || testing) return
    const mediaDevices = getMediaDevices()
    if (mediaDevices === undefined || typeof mediaDevices.getUserMedia !== 'function') {
      setErrorMessage(props.t('settings.micTester.unsupported'))
      return
    }

    const runId = ++runIdRef.current
    releaseCaptureResources()
    setStarting(true)
    setTesting(false)
    setDeviceName('')
    setLevelPercent(0)
    setPeakPercent(0)
    setSilentWarning(false)
    setErrorMessage('')
    setSettingsNotice('')

    let stream: MediaStream
    try {
      stream = await mediaDevices.getUserMedia({ audio: true })
    } catch (error) {
      if (isUnmounted() || runId !== runIdRef.current) return
      setStarting(false)
      setErrorMessage(props.t(resolveCaptureErrorKey(error)))
      return
    }

    if (isUnmounted() || runId !== runIdRef.current) {
      stopMediaStream(stream)
      return
    }

    const resolvedName = await resolveDeviceLabel(stream)
    if (isUnmounted() || runId !== runIdRef.current) {
      stopMediaStream(stream)
      return
    }

    const res = resourcesRef.current
    res.stream = stream
    const primaryTrack = stream.getAudioTracks().at(0) ?? null
    const onTrackEnded = (): void => {
      if (isUnmounted() || runId !== runIdRef.current) return
      runIdRef.current += 1
      releaseCaptureResources()
      setStarting(false)
      setTesting(false)
      setLevelPercent(0)
      setSilentWarning(false)
      setErrorMessage(props.t('settings.micTester.ended'))
    }
    if (primaryTrack !== null) {
      res.primaryTrack = primaryTrack
      res.onTrackEnded = onTrackEnded
      primaryTrack.addEventListener('ended', onTrackEnded, { once: true })
    }

    let silentWarningActive = false
    const armSilenceTimer = (): void => {
      if (res.silenceTimer !== null) {
        globalThis.clearTimeout(res.silenceTimer)
      }
      res.silenceTimer = globalThis.setTimeout(() => {
        res.silenceTimer = null
        if (isUnmounted() || runId !== runIdRef.current) return
        silentWarningActive = true
        setSilentWarning(true)
      }, MIC_SILENCE_WARNING_MS)
    }

    if (typeof AudioContext === 'function') {
      try {
        const audioContext = new AudioContext()
        res.audioContext = audioContext
        const source = audioContext.createMediaStreamSource(stream)
        res.source = source
        const analyser = audioContext.createAnalyser()
        res.analyser = analyser
        analyser.fftSize = 256
        analyser.smoothingTimeConstant = 0.65
        source.connect(analyser)
        void Promise.resolve(audioContext.resume()).catch(() => {})

        const buffer = new Uint8Array(new ArrayBuffer(analyser.fftSize))
        let smoothed = 0
        let peakRms = 0
        let lastLevel = -1
        let lastPeak = -1

        const tick = (): void => {
          if (isUnmounted() || runId !== runIdRef.current) return
          const rawRms = rmsFromAnalyser(analyser, buffer)
          smoothed = smoothLevel(smoothed, rawRms, 0.45, 0.18)
          if (rawRms > peakRms) peakRms = rawRms
          if (rawRms >= MIC_SILENCE_RMS_THRESHOLD) {
            if (silentWarningActive) {
              silentWarningActive = false
              setSilentWarning(false)
            }
            armSilenceTimer()
          }
          const nextLevel = rmsToMeterPercent(smoothed)
          const nextPeak = rmsToMeterPercent(peakRms)
          if (nextLevel !== lastLevel) {
            lastLevel = nextLevel
            setLevelPercent(nextLevel)
          }
          if (nextPeak !== lastPeak) {
            lastPeak = nextPeak
            setPeakPercent(nextPeak)
          }
          if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            res.rafId = window.requestAnimationFrame(tick)
          }
        }

        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          res.rafId = window.requestAnimationFrame(tick)
        }
      } catch {
        releaseCaptureResources()
        setStarting(false)
        setTesting(false)
        setErrorMessage(props.t('settings.micTester.failed'))
        return
      }
    }

    armSilenceTimer()
    setDeviceName(resolvedName)
    setStarting(false)
    setTesting(true)
  }

  const onOpenPrivacySettings = async (): Promise<void> => {
    if (openingSettingsRef.current || isUnmounted()) return
    openingSettingsRef.current = true
    setOpeningSettings(true)
    setSettingsNotice('')
    settingsAbortRef.current?.abort()
    const abort = new AbortController()
    settingsAbortRef.current = abort
    try {
      const response = await fetch(LIVE_MICROPHONE_SETTINGS_ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { [LIVE_ACTION_HEADER]: 'microphone-settings' },
        signal: abort.signal,
      })
      if (isUnmounted() || abort.signal.aborted) return
      setSettingsNotice(props.t(response.ok ? 'settings.micTester.settingsOpened' : 'settings.micTester.openSettingsFailed'))
    } catch {
      if (isUnmounted() || abort.signal.aborted) return
      setSettingsNotice(props.t('settings.micTester.openSettingsFailed'))
    } finally {
      if (settingsAbortRef.current === abort) settingsAbortRef.current = null
      openingSettingsRef.current = false
      if (!isUnmounted()) setOpeningSettings(false)
    }
  }

  const activeDeviceDisplay = deviceName.length > 0 ? deviceName : props.t('settings.micTester.defaultDevice')

  return (
    <section className={css.section} data-voice-card="microphone-tester">
      <div className={css.sectionHead}>
        <div className={css.sectionHeading}>
          <div className={css.sectionTitle}>{props.t('settings.micTester.title')}</div>
          <div className={css.sectionHint}>{props.t('settings.micTester.hint')}</div>
        </div>
        <span
          className={css.badge}
          data-tone={testing ? 'success' : 'neutral'}
          role="status"
        >
          {props.t(testing ? 'settings.micTester.statusActive' : 'settings.micTester.statusIdle')}
        </span>
      </div>

      <div className={css.micTesterControls}>
        <Button
          variant={testing ? 'outline' : 'primary'}
          size="md"
          disabled={starting}
          onClick={() => {
            if (testing) stopTest()
            else void startTest()
          }}
        >
          {props.t(
            starting
              ? 'settings.micTester.starting'
              : testing
                ? 'settings.micTester.stop'
                : 'settings.micTester.start',
          )}
        </Button>

        {(testing || deviceName.length > 0) && (
          <div className={css.micDeviceMeta}>
            <span className={css.fieldLabel}>{props.t('settings.micTester.deviceLabel')}</span>
            <span className={css.micDeviceName} data-mic-device-label="true">{activeDeviceDisplay}</span>
          </div>
        )}
      </div>

      <div className={css.micMeterBlock}>
        <div
          className={css.micMeterTrack}
          role="meter"
          aria-label={props.t('settings.micTester.meterLabel')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={levelPercent}
          aria-valuetext={formatMessage(props.t, 'settings.micTester.meterValueText', { level: levelPercent })}
        >
          <div
            className={css.micMeterFill}
            style={{ width: `${String(levelPercent)}%` }}
            data-active={testing && levelPercent > 0 ? 'true' : undefined}
          />
          {peakPercent > 0 && (
            <div
              className={css.micMeterPeak}
              style={{ left: `${String(Math.min(99, peakPercent))}%` }}
              aria-hidden="true"
            />
          )}
        </div>
        <div className={css.micMeterReadout}>
          <span>{formatMessage(props.t, 'settings.micTester.currentLevel', { level: levelPercent })}</span>
          <span>{formatMessage(props.t, 'settings.micTester.peakLevel', { peak: peakPercent })}</span>
        </div>
      </div>

      {silentWarning && (
        <div className={css.micSilenceBanner} role="status">
          <span className={css.micSilenceText}>{props.t('settings.micTester.silenceWarning')}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={openingSettings}
            onClick={() => { void onOpenPrivacySettings() }}
          >
            {props.t(openingSettings ? 'settings.micTester.openingSettings' : 'settings.micTester.openPrivacySettings')}
          </Button>
        </div>
      )}

      {settingsNotice.length > 0 && (
        <div className={css.statusText} role="status">{settingsNotice}</div>
      )}

      {errorMessage.length > 0 && (
        <div className={css.formError} role="alert">{errorMessage}</div>
      )}
    </section>
  )
}

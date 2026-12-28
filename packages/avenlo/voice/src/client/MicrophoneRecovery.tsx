import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { linkAbortSignal, openMicrophonePrivacySettings, stopMediaStream } from './audio-utils.js'
import { zh, type LiveVoiceKey } from './locales.js'
import { captureMicrophone } from './microphone.js'
import css from './LivePanel.module.css'

/**
 * 仅请求本地麦克风权限并验证音轨可用后立即释放，不连接远端模型。
 * @param signal - 可选的取消信号。
 * @param noLiveTrackMessage - 无可用音轨时的本地化提示文案。
 */
export async function testMicrophone(
  signal?: AbortSignal,
  noLiveTrackMessage: string = zh['recovery.noLiveTrack'],
): Promise<void> {
  const stream = await captureMicrophone(signal)
  try {
    if (!stream.getAudioTracks().some(track => track.readyState === 'live' && !track.muted)) {
      throw new Error(noLiveTrackMessage)
    }
  } finally {
    stopMediaStream(stream)
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

type DesktopOs = 'mac' | 'windows' | 'other'

function detectDesktopOs(): DesktopOs {
  const platform = typeof navigator !== 'undefined' ? navigator.platform : ''
  const source = platform.length > 0
    ? platform
    : (typeof navigator !== 'undefined' ? navigator.userAgent : '')
  if (/Mac|Darwin/i.test(source)) return 'mac'
  if (/Win/i.test(source)) return 'windows'
  return 'other'
}

/**
 * 渲染麦克风权限被拒或缺失授权时的本地诊断与系统设置跳转引导。
 * @param props - 包含宿主权限异常标识与本地化翻译函数。
 * @returns 麦克风恢复提示组件。
 */
export function MicrophoneRecovery(props: { hostIssue?: string; t: (key: LiveVoiceKey) => string }) {
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [openingSettings, setOpeningSettings] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const checkingRef = useRef(false)
  const openingSettingsRef = useRef(false)
  const unmountAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const unmountAbort = new AbortController()
    unmountAbortRef.current = unmountAbort
    return () => {
      unmountAbort.abort()
      if (unmountAbortRef.current === unmountAbort) unmountAbortRef.current = null
      pending.current?.abort()
      pending.current = null
      checkingRef.current = false
      openingSettingsRef.current = false
    }
  }, [])
  const { t } = props
  const desktopOs = detectDesktopOs()
  const desktop = window.location.protocol === 'dsh-app:'
  const canOpenSystemSettings = desktop && (desktopOs === 'mac' || desktopOs === 'windows')
  const missing = desktop && props.hostIssue === 'missing-audio-entitlement'

  const handleOpenSettings = useCallback(() => {
    if (openingSettingsRef.current) return
    const signal = unmountAbortRef.current?.signal
    if (signal?.aborted) return
    openingSettingsRef.current = true
    setOpeningSettings(true)
    void (async () => {
      try {
        const opened = await openMicrophonePrivacySettings(signal)
        if (signal?.aborted) return
        if (!opened) {
          throw new Error(t(desktopOs === 'windows' ? 'recovery.openSettingsFailedWindows' : 'recovery.openSettingsFailed'))
        }
        setNotice(t('recovery.settingsOpened'))
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return
        setNotice(error instanceof Error ? error.message : String(error))
      } finally {
        openingSettingsRef.current = false
        if (!signal?.aborted) setOpeningSettings(false)
      }
    })()
  }, [desktopOs, t])

  const handleTestMicrophone = useCallback(() => {
    if (checkingRef.current || missing) return
    const unmountSignal = unmountAbortRef.current?.signal
    if (unmountSignal?.aborted) return
    pending.current?.abort()
    const abort = new AbortController()
    const detachUnmount = linkAbortSignal(unmountSignal, () => { abort.abort() })
    pending.current = abort
    checkingRef.current = true
    setBusy(true)
    void (async () => {
      try {
        await testMicrophone(abort.signal, t('recovery.noLiveTrack'))
        if (abort.signal.aborted || unmountSignal?.aborted) return
        setNotice(t('recovery.testReady'))
      } catch (error) {
        if (abort.signal.aborted || unmountSignal?.aborted || isAbortError(error)) return
        setNotice(error instanceof Error ? error.message : String(error))
      } finally {
        detachUnmount()
        if (pending.current === abort) {
          pending.current = null
          checkingRef.current = false
          if (!unmountSignal?.aborted) setBusy(false)
        }
      }
    })()
  }, [missing, t])

  return (
    <div className={css.recovery}>
      <div className={css.error} role="status">
        {missing
          ? props.t('recovery.missingEntitlement')
          : desktop
            ? props.t(desktopOs === 'windows' ? 'recovery.desktopHintWindows' : 'recovery.desktopHint')
            : props.t('recovery.browserHint')}
      </div>
      <div className={css.recoveryActions}>
        {canOpenSystemSettings
          ? (
            <Button
              size="sm"
              variant="outline"
              disabled={openingSettings}
              onClick={handleOpenSettings}
            >
              {props.t('recovery.openSettings')}
            </Button>
          )
          : null}
        <Button
          size="sm"
          variant="outline"
          disabled={busy || missing}
          onClick={handleTestMicrophone}
        >
          {props.t(busy ? 'recovery.checking' : 'recovery.check')}
        </Button>
      </div>
      {notice ? <div className={css.meta} role="status">{notice}</div> : null}
    </div>
  )
}

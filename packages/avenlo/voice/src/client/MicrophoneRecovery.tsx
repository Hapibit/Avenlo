import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { LIVE_ACTION_HEADER, LIVE_MICROPHONE_SETTINGS_ROUTE } from '../ids.js'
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
    stream.getTracks().forEach((track) => { track.stop() })
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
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
  const mac = /Mac/i.test(navigator.platform)
  const desktop = window.location.protocol === 'dsh-app:'
  const missing = desktop && props.hostIssue === 'missing-audio-entitlement'

  return (
    <div className={css.recovery}>
      <div className={css.error} role="status">
        {missing
          ? props.t('recovery.missingEntitlement')
          : desktop
            ? props.t('recovery.desktopHint')
            : props.t('recovery.browserHint')}
      </div>
      <div className={css.recoveryActions}>
        {desktop && mac
          ? (
            <Button
              size="sm"
              variant="outline"
              disabled={openingSettings}
              onClick={() => {
                if (openingSettingsRef.current) return
                const signal = unmountAbortRef.current?.signal
                if (signal?.aborted) return
                openingSettingsRef.current = true
                setOpeningSettings(true)
                void (async () => {
                  try {
                    const response = await fetch(LIVE_MICROPHONE_SETTINGS_ROUTE, {
                      method: 'POST',
                      headers: { [LIVE_ACTION_HEADER]: 'microphone-settings' },
                      signal,
                    })
                    if (signal?.aborted) return
                    if (!response.ok) throw new Error(props.t('recovery.openSettingsFailed'))
                    setNotice(props.t('recovery.settingsOpened'))
                  } catch (error) {
                    if (signal?.aborted || isAbortError(error)) return
                    setNotice(error instanceof Error ? error.message : String(error))
                  } finally {
                    openingSettingsRef.current = false
                    if (!signal?.aborted) setOpeningSettings(false)
                  }
                })()
              }}
            >
              {props.t('recovery.openSettings')}
            </Button>
          )
          : null}
        <Button
          size="sm"
          variant="outline"
          disabled={busy || missing}
          onClick={() => {
            if (checkingRef.current || missing) return
            const unmountSignal = unmountAbortRef.current?.signal
            if (unmountSignal?.aborted) return
            pending.current?.abort()
            const abort = new AbortController()
            const onUnmount = (): void => { abort.abort() }
            unmountSignal?.addEventListener('abort', onUnmount, { once: true })
            pending.current = abort
            checkingRef.current = true
            setBusy(true)
            void (async () => {
              try {
                await testMicrophone(abort.signal, props.t('recovery.noLiveTrack'))
                if (abort.signal.aborted || unmountSignal?.aborted) return
                setNotice(props.t('recovery.testReady'))
              } catch (error) {
                if (abort.signal.aborted || unmountSignal?.aborted || isAbortError(error)) return
                setNotice(error instanceof Error ? error.message : String(error))
              } finally {
                unmountSignal?.removeEventListener('abort', onUnmount)
                if (pending.current === abort) {
                  pending.current = null
                  checkingRef.current = false
                  if (!unmountSignal?.aborted) setBusy(false)
                }
              }
            })()
          }}
        >
          {props.t(busy ? 'recovery.checking' : 'recovery.check')}
        </Button>
      </div>
      {notice ? <div className={css.meta} role="status">{notice}</div> : null}
    </div>
  )
}

/** Unified system settings section for computer control and live session permission revocation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { AmbientActivityCategory, ObservationSettingsView } from '@deepseek-ai/dsh-avenlo-observation/types'
import { Button, StateDot, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS, ObservationUiKey } from './locales.ts'
import css from './ObservationSettingsPage.module.css'
import type { ObservationSettingsInjected } from './remote.ts'

const AMBIENT_SCENE_KEYS: Readonly<Record<AmbientActivityCategory, ObservationUiKey>> = {
  coding: 'settingsAmbientSceneCoding',
  terminal: 'settingsAmbientSceneTerminal',
  browser: 'settingsAmbientSceneBrowser',
  video: 'settingsAmbientSceneVideo',
  docs: 'settingsAmbientSceneDocs',
  chat: 'settingsAmbientSceneChat',
  meeting: 'settingsAmbientSceneMeeting',
  game: 'settingsAmbientSceneGame',
  idle: 'settingsAmbientSceneIdle',
  blind: 'settingsAmbientSceneBlind',
  dnd: 'settingsAmbientSceneDnd',
  other: 'settingsAmbientSceneOther',
}

function parseAmbientCategory(raw: string | undefined): AmbientActivityCategory | undefined {
  if (raw === undefined) return undefined
  return Object.prototype.hasOwnProperty.call(AMBIENT_SCENE_KEYS, raw)
    ? (raw as AmbientActivityCategory)
    : undefined
}

function resolveAmbientSceneKey(category: AmbientActivityCategory): ObservationUiKey {
  const parsed = parseAmbientCategory(category)
  return parsed === undefined ? 'settingsAmbientSceneOther' : AMBIENT_SCENE_KEYS[parsed]
}

/** Settings panel id registered under `settings.section`. */
export const OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'

/** Display order for {@link ObservationSettingsPage} in the system settings navigation. */
export const OBSERVATION_SETTINGS_SECTION_ORDER = 48

/** Optional shell callbacks supplied by the `settings.section` slot owner. */
export interface ObservationSettingsSectionOwnerProps {
  /** Close the settings modal/panel when triggered by the user. */
  readonly close?: () => void
  /** Navigate to another registered settings section by id. */
  readonly openSection?: (id: string) => void
}

/** Props supplied to {@link ObservationSettingsPage}. */
export type ObservationSettingsPageProps =
  ObservationSettingsSectionOwnerProps
  & PropsLocale<typeof NS>
  & InjectFace<ObservationSettingsInjected>

/**
 * Render native-styled system settings rows for computer control and one-click revocation
 * of active session permissions.
 * @param props - Localized `t` helper and injected `avenloObservation` Remote actions.
 * @returns Settings section JSX element.
 */
export function ObservationSettingsPage({
  t,
  getSettings,
  watchSettings,
  setControlEnabled,
  setAmbientEnabled,
  revokeAllGlobal,
  subscribeReset,
}: ObservationSettingsPageProps): React.JSX.Element {
  const [settings, setSettings] = useState<ObservationSettingsView | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [pendingOp, setPendingOp] = useState<'control' | 'ambient' | 'revoke' | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [revokeDone, setRevokeDone] = useState(false)
  const lifetimeRef = useRef<AbortController | null>(null)
  const settingsGenerationRef = useRef(0)
  const [streamEpoch, setStreamEpoch] = useState(0)

  const refreshSettings = useCallback(async (signal: AbortSignal): Promise<void> => {
    const requestGen = settingsGenerationRef.current
    setLoadFailed(false)
    try {
      const latest = await getSettings(signal)
      if (signal.aborted || requestGen !== settingsGenerationRef.current) return
      settingsGenerationRef.current += 1
      setSettings(latest)
      setLoading(false)
    } catch {
      if (signal.aborted || requestGen !== settingsGenerationRef.current) return
      setLoadFailed(true)
      setLoading(false)
    }
  }, [getSettings])

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller
    void refreshSettings(controller.signal)

    let streamHandle: ReturnType<NonNullable<typeof watchSettings>> | undefined
    if (watchSettings !== undefined) {
      void (async () => {
        try {
          streamHandle = watchSettings(controller.signal)
          for await (const next of streamHandle) {
            if (controller.signal.aborted) return
            settingsGenerationRef.current += 1
            setSettings(next)
            setLoadFailed(false)
            setLoading(false)
          }
        } catch {
          // Optional stream failures degrade gracefully to manual refresh and connection/reset reloads.
        }
      })()
    }

    return () => {
      controller.abort()
      streamHandle?.dispose()
      lifetimeRef.current = null
    }
  }, [refreshSettings, watchSettings, streamEpoch])

  useEffect(() => subscribeReset?.(() => {
    setStreamEpoch(value => value + 1)
  }), [subscribeReset])

  const handleToggleControl = async (nextEnabled: boolean): Promise<void> => {
    const controller = lifetimeRef.current
    if (pendingOp !== null || controller === null || controller.signal.aborted) return
    setPendingOp('control')
    setErrorMessage(null)
    setRevokeDone(false)
    try {
      const updated = await setControlEnabled(nextEnabled, controller.signal)
      if (lifetimeRef.current === controller) {
        settingsGenerationRef.current += 1
        setSettings(updated)
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setErrorMessage(t('settingsUpdateFailed'))
        const requestGen = settingsGenerationRef.current
        try {
          const authoritative = await getSettings(controller.signal)
          if (
            lifetimeRef.current === controller
            && requestGen === settingsGenerationRef.current
          ) {
            settingsGenerationRef.current += 1
            setSettings(authoritative)
          }
        } catch {
          // Retain the failure alert even when refreshing authoritative settings fails.
        }
      }
    } finally {
      if (lifetimeRef.current === controller) {
        setPendingOp(null)
      }
    }
  }

  const handleToggleAmbient = async (nextEnabled: boolean): Promise<void> => {
    const controller = lifetimeRef.current
    if (setAmbientEnabled === undefined || pendingOp !== null || controller === null || controller.signal.aborted) return
    setPendingOp('ambient')
    setErrorMessage(null)
    setRevokeDone(false)
    try {
      const updatedStatus = await setAmbientEnabled(nextEnabled, controller.signal)
      if (lifetimeRef.current === controller) {
        settingsGenerationRef.current += 1
        setSettings((current) => {
          if (current === null) return current
          const nextCategory = parseAmbientCategory(updatedStatus.ambientCategory) ?? current.ambientCategory
          return {
            ...current,
            ambientEnabled: updatedStatus.ambientEnabled ?? nextEnabled,
            ambientCategory: nextCategory,
            ambientPaused: updatedStatus.ambientPaused ?? !nextEnabled,
          }
        })
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setErrorMessage(t('settingsUpdateFailed'))
        const requestGen = settingsGenerationRef.current
        try {
          const authoritative = await getSettings(controller.signal)
          if (
            lifetimeRef.current === controller
            && requestGen === settingsGenerationRef.current
          ) {
            settingsGenerationRef.current += 1
            setSettings(authoritative)
          }
        } catch {
          // Retain the failure alert even when refreshing authoritative settings fails.
        }
      }
    } finally {
      if (lifetimeRef.current === controller) {
        setPendingOp(null)
      }
    }
  }

  const handleRevokeAll = async (): Promise<void> => {
    const controller = lifetimeRef.current
    if (pendingOp !== null || controller === null || controller.signal.aborted) return
    setPendingOp('revoke')
    setErrorMessage(null)
    setRevokeDone(false)
    try {
      const cleared = await revokeAllGlobal(controller.signal)
      if (lifetimeRef.current === controller) {
        settingsGenerationRef.current += 1
        setSettings(cleared)
        setRevokeDone(true)
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setErrorMessage(t('settingsRevokeAllFailed'))
      }
    } finally {
      if (lifetimeRef.current === controller) {
        setPendingOp(null)
      }
    }
  }

  const handleRetryLoad = (): void => {
    const controller = lifetimeRef.current
    if (controller === null || controller.signal.aborted) return
    setErrorMessage(null)
    setRevokeDone(false)
    setLoading(true)
    void refreshSettings(controller.signal)
  }

  const hasAnyActiveGrant = settings !== null && (settings.activeObserveSessions > 0 || settings.activeControlSessions > 0)

  return (
    <section className={css.page} aria-label={t('settingsPageTitle')} data-avenlo-observation-settings="">
      <header className={css.pageHeader}>
        <div className={css.headerText}>
          <h2>{t('settingsPageTitle')}</h2>
        </div>
        {loadFailed && (
          <Button variant="outline" size="sm" onClick={handleRetryLoad} disabled={loading || pendingOp !== null}>
            {t('settingsRetryButton')}
          </Button>
        )}
      </header>

      {loading && (
        <p role="status" className={css.notice}>{t('settingsLoading')}</p>
      )}
      {loadFailed && (
        <p role="alert" className={css.errorNotice}>{t('settingsLoadFailed')}</p>
      )}
      {errorMessage !== null && (
        <p role="alert" className={css.errorNotice}>{errorMessage}</p>
      )}

      {settings !== null && !loadFailed && (
        <div className={css.card}>
          <div className={css.settingRow} data-avenlo-settings-card="control">
            <div className={css.rowHeader}>
              <div className={css.rowMain}>
                <div className={css.titleGroup}>
                  <h3>{t('settingsControlTitle')}</h3>
                  <Tag tone={settings.enableControl ? 'warning' : 'neutral'}>
                    <span className={css.badgeInner}>
                      <StateDot state={settings.enableControl ? 'warning' : 'idle'} />
                      <span>{settings.enableControl ? t('settingsControlBadgeOn') : t('settingsControlBadgeOff')}</span>
                    </span>
                  </Tag>
                </div>
                <p className={css.description}>{t('settingsControlDesc')}</p>
              </div>
              <div className={css.rowAction}>
                <Switch
                  checked={settings.enableControl}
                  label={t('settingsControlSwitchLabel')}
                  disabled={loading || pendingOp !== null}
                  onChange={(next) => { void handleToggleControl(next) }}
                />
              </div>
            </div>
            <details className={css.safetyDetails}>
              <summary>{t('settingsSafetySummary')}</summary>
              <ul className={css.guardList}>
                <li>{t('settingsControlGuard1')}</li>
                <li>{t('settingsControlGuard2')}</li>
                <li>{t('settingsControlGuard3')}</li>
              </ul>
            </details>
          </div>

          <div className={css.settingRow} data-avenlo-settings-card="ambient">
            <div className={css.rowHeader}>
              <div className={css.rowMain}>
                <div className={css.titleGroup}>
                  <h3>{t('settingsAmbientTitle')}</h3>
                  <Tag tone={!settings.ambientEnabled ? 'neutral' : settings.ambientPaused ? 'warning' : 'success'}>
                    <span className={css.badgeInner}>
                      <StateDot state={!settings.ambientEnabled ? 'idle' : settings.ambientPaused ? 'warning' : 'done'} />
                      <span>
                        {!settings.ambientEnabled
                          ? t('settingsAmbientBadgeOff')
                          : settings.ambientPaused
                            ? t('settingsAmbientBadgePaused')
                            : t('settingsAmbientBadgeOn')}
                      </span>
                    </span>
                  </Tag>
                </div>
                <p className={css.description}>{t('settingsAmbientDesc')}</p>
                {settings.ambientEnabled && (
                  <p className={css.ambientStatusLine} data-avenlo-ambient-status="">
                    {settings.ambientPaused
                      ? t('settingsAmbientPausedHint')
                      : t('settingsAmbientCurrentScene', {
                        scene: t(resolveAmbientSceneKey(settings.ambientCategory)),
                      })}
                  </p>
                )}
              </div>
              <div className={css.rowAction}>
                <Switch
                  checked={settings.ambientEnabled}
                  label={t('settingsAmbientSwitchLabel')}
                  disabled={loading || pendingOp !== null || setAmbientEnabled === undefined}
                  onChange={(next) => { void handleToggleAmbient(next) }}
                />
              </div>
            </div>
          </div>

          <div className={css.settingRowInline} data-avenlo-settings-card="overview">
            <div className={css.rowMain}>
              <div className={css.titleGroup}>
                <h3>{t('settingsOverviewTitle')}</h3>
              </div>
              <p className={css.description}>
                {hasAnyActiveGrant ? (
                  <span className={css.grantSummary}>
                    <span data-avenlo-active-observe-count={String(settings.activeObserveSessions)}>
                      {t('settingsActiveObserveSummary', { count: settings.activeObserveSessions })}
                    </span>
                    <span aria-hidden="true"> · </span>
                    <span data-avenlo-active-control-count={String(settings.activeControlSessions)}>
                      {t('settingsActiveControlSummary', { count: settings.activeControlSessions })}
                    </span>
                  </span>
                ) : (
                  <>
                    <span className={css.grantSummary}>{t('settingsOverviewNone')}</span>
                    <span hidden data-avenlo-active-observe-count="0" />
                    <span hidden data-avenlo-active-control-count="0" />
                  </>
                )}
              </p>
              {revokeDone && (
                <p role="status" className={css.notice}>{t('settingsRevokeAllDone')}</p>
              )}
            </div>
            <div className={css.rowAction}>
              <Button
                variant="outline"
                size="sm"
                disabled={loading || pendingOp !== null || !hasAnyActiveGrant}
                data-avenlo-revoke-all-btn=""
                onClick={() => { void handleRevokeAll() }}
              >
                {pendingOp === 'revoke' ? t('settingsRevokeAllPending') : t('settingsRevokeAllButton')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

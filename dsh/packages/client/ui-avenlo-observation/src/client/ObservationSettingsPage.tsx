/** Unified system settings section for computer control, Vision Grounder, Co-Driving, R2 preview, and revocation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  AmbientActivityCategory,
  ObservationSettingsView,
  R2ConfirmationPreview,
} from '@deepseek-ai/dsh-avenlo-observation/types'
import { Button, Input, Modal, StateDot, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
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

/** Optional extended settings fields persisted by `ObservationSettingsStore` and wired in M4. */
export interface ObservationExtendedSettingsFields {
  readonly groundingEndpoint?: string
  readonly groundingModel?: string
  readonly coDriveEnabled?: boolean
  readonly spotlightEnabled?: boolean
}

/** Combined settings view supporting both base `ObservationSettingsView` and extended feature fields. */
export type ObservationSettingsViewWithFeatures = ObservationSettingsView & ObservationExtendedSettingsFields

/** Optional callbacks for extended feature settings and ephemeral R2 highlighted PNG modal previews. */
export interface ObservationSettingsExtendedCallbacks {
  /** Persist updates to `groundingEndpoint`, `groundingModel`, `coDriveEnabled`, or `spotlightEnabled`. */
  readonly setFeatureSettings?: (
    patch: ObservationExtendedSettingsFields,
    signal?: AbortSignal,
  ) => Promise<ObservationSettingsViewWithFeatures>
  /** Session ID monitored for active R2 highlighted screenshot confirmation prompts. */
  readonly r2SessionId?: string
  /** Optional explicit R2 preview token fetched via `getR2Preview` when stream is unavailable. */
  readonly r2PreviewToken?: string
  /** Stream live R2 confirmation prompts and highlighted PNG previews for `sessionId`. */
  readonly watchR2Prompt?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => AsyncIterable<R2ConfirmationPreview | null> & { dispose?(): void }
  /** Fetch an active ephemeral R2 confirmation preview by `sessionId` and `token`. */
  readonly getR2Preview?: (
    sessionId: string,
    token: string,
    signal?: AbortSignal,
  ) => Promise<R2ConfirmationPreview | null>
  /** Optional decision handler invoked when the user clicks Allow Once / Allow Session / Deny in the R2 preview modal. */
  readonly onR2Decision?: (
    decision: 'allow-once' | 'allow-session' | 'deny',
    preview: R2ConfirmationPreview,
  ) => void | Promise<void>
}

/** Props supplied to {@link ObservationSettingsPage}. */
export type ObservationSettingsPageProps =
  ObservationSettingsSectionOwnerProps
  & PropsLocale<typeof NS>
  & InjectFace<ObservationSettingsInjected>
  & ObservationSettingsExtendedCallbacks

/**
 * Render native-styled system settings rows for computer control, Vision Grounder sidecar,
 * Co-Driving / Ghost Spotlight toggles, live R2 highlighted PNG modal preview, and one-click revocation.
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
  setFeatureSettings,
  r2SessionId,
  r2PreviewToken,
  watchR2Prompt,
  getR2Preview,
  onR2Decision,
}: ObservationSettingsPageProps): React.JSX.Element {
  const [settings, setSettings] = useState<ObservationSettingsViewWithFeatures | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [pendingOp, setPendingOp] = useState<'control' | 'ambient' | 'revoke' | 'features' | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [revokeDone, setRevokeDone] = useState(false)
  const [groundingEndpointDraft, setGroundingEndpointDraft] = useState('')
  const [groundingModelDraft, setGroundingModelDraft] = useState('')
  const [groundingOpen, setGroundingOpen] = useState(false)
  const [featureSavedDone, setFeatureSavedDone] = useState(false)
  const [r2Preview, setR2Preview] = useState<R2ConfirmationPreview | null>(null)
  const lifetimeRef = useRef<AbortController | null>(null)
  const settingsGenerationRef = useRef(0)
  const [streamEpoch, setStreamEpoch] = useState(0)

  const syncDraftsFromSettings = useCallback((next: ObservationSettingsViewWithFeatures): void => {
    if (next.groundingEndpoint !== undefined) {
      setGroundingEndpointDraft(next.groundingEndpoint)
    }
    if (next.groundingModel !== undefined) {
      setGroundingModelDraft(next.groundingModel)
    }
    if ((next.groundingEndpoint?.trim().length ?? 0) > 0 || (next.groundingModel?.trim().length ?? 0) > 0) {
      setGroundingOpen(true)
    }
  }, [])

  const refreshSettings = useCallback(async (signal: AbortSignal): Promise<void> => {
    const requestGen = settingsGenerationRef.current
    setLoadFailed(false)
    try {
      const latest: ObservationSettingsViewWithFeatures = await getSettings(signal)
      if (signal.aborted || requestGen !== settingsGenerationRef.current) return
      settingsGenerationRef.current += 1
      setSettings(latest)
      syncDraftsFromSettings(latest)
      setLoading(false)
    } catch {
      if (signal.aborted || requestGen !== settingsGenerationRef.current) return
      setLoadFailed(true)
      setLoading(false)
    }
  }, [getSettings, syncDraftsFromSettings])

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
            const nextExtended: ObservationSettingsViewWithFeatures = next
            setSettings(nextExtended)
            syncDraftsFromSettings(nextExtended)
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
  }, [refreshSettings, watchSettings, syncDraftsFromSettings, streamEpoch])

  useEffect(() => {
    const trimmedSession = r2SessionId?.trim() ?? ''
    if (trimmedSession.length === 0) {
      setR2Preview(null)
      return
    }
    const controller = new AbortController()
    let r2Handle: ReturnType<NonNullable<typeof watchR2Prompt>> | undefined
    if (watchR2Prompt !== undefined) {
      void (async () => {
        try {
          r2Handle = watchR2Prompt(trimmedSession, controller.signal)
          for await (const frame of r2Handle) {
            if (controller.signal.aborted) return
            if (frame === null || frame.expiresAt <= Date.now()) {
              setR2Preview(null)
            } else {
              setR2Preview(frame)
            }
          }
        } catch {
          // Optional R2 stream errors degrade cleanly to explicit token lookup when supplied.
        }
      })()
    }
    const trimmedToken = r2PreviewToken?.trim() ?? ''
    if (getR2Preview !== undefined && trimmedToken.length > 0) {
      void getR2Preview(trimmedSession, trimmedToken, controller.signal)
        .then((fetched) => {
          if (controller.signal.aborted) return
          if (fetched === null || fetched.expiresAt <= Date.now()) {
            setR2Preview(prev => (prev?.token === trimmedToken ? null : prev))
          } else {
            setR2Preview(fetched)
          }
        })
        .catch(() => {
          // Keep current state when preview fetch fails or token already expired.
        })
    }
    return () => {
      controller.abort()
      r2Handle?.dispose?.()
    }
  }, [r2SessionId, r2PreviewToken, watchR2Prompt, getR2Preview, streamEpoch])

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

  const handleUpdateFeatures = async (patch: ObservationExtendedSettingsFields): Promise<void> => {
    const controller = lifetimeRef.current
    if (setFeatureSettings === undefined || pendingOp !== null || controller === null || controller.signal.aborted) return
    setPendingOp('features')
    setErrorMessage(null)
    setFeatureSavedDone(false)
    setRevokeDone(false)
    try {
      const updated = await setFeatureSettings(patch, controller.signal)
      if (lifetimeRef.current === controller) {
        settingsGenerationRef.current += 1
        setSettings(updated)
        syncDraftsFromSettings(updated)
        setFeatureSavedDone(true)
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setErrorMessage(t('settingsUpdateFailed'))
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
    setFeatureSavedDone(false)
    setLoading(true)
    void refreshSettings(controller.signal)
  }

  const hasAnyActiveGrant = settings !== null && (settings.activeObserveSessions > 0 || settings.activeControlSessions > 0)
  const showFeatureControls =
    settings !== null
    && (
      setFeatureSettings !== undefined
      || settings.coDriveEnabled !== undefined
      || settings.spotlightEnabled !== undefined
      || settings.groundingEndpoint !== undefined
      || settings.groundingModel !== undefined
    )
  const coDriveChecked = settings?.coDriveEnabled ?? true
  const spotlightChecked = settings?.spotlightEnabled ?? true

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
                  <span className={css.statusMeta} data-tone={settings.enableControl ? 'warning' : 'neutral'}>
                    <span className={css.statusDot} aria-hidden="true" />
                    <span>{settings.enableControl ? t('settingsControlBadgeOn') : t('settingsControlBadgeOff')}</span>
                  </span>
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
                  <span
                    className={css.statusMeta}
                    data-tone={!settings.ambientEnabled ? 'neutral' : settings.ambientPaused ? 'warning' : 'success'}
                  >
                    <span className={css.statusDot} aria-hidden="true" />
                    <span>
                      {!settings.ambientEnabled
                        ? t('settingsAmbientBadgeOff')
                        : settings.ambientPaused
                          ? t('settingsAmbientBadgePaused')
                          : t('settingsAmbientBadgeOn')}
                    </span>
                  </span>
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

          {showFeatureControls && (
            <>
              <div
                className={css.settingRow}
                data-avenlo-settings-card="codrive"
                data-control-inactive={settings.enableControl ? undefined : 'true'}
              >
                <div className={css.rowHeader}>
                  <div className={css.rowMain}>
                    <div className={css.titleGroup}>
                      <h3>{t('settingsCoDriveTitle')}</h3>
                    </div>
                    <p className={css.description}>{t('settingsCoDriveDesc')}</p>
                    {!settings.enableControl && (
                      <p className={css.inactiveHint} data-avenlo-codrive-inactive-hint="">
                        {t('settingsCoDriveRequiresControl')}
                      </p>
                    )}
                  </div>
                  <div className={css.rowAction}>
                    <Switch
                      checked={coDriveChecked}
                      label={t('settingsCoDriveSwitchLabel')}
                      disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                      data-avenlo-codrive-switch=""
                      onChange={(next) => { void handleUpdateFeatures({ coDriveEnabled: next }) }}
                    />
                  </div>
                </div>
                <div className={css.subRow}>
                  <div className={css.rowMain}>
                    <h4 className={css.subRowTitle}>{t('settingsSpotlightTitle')}</h4>
                    <p className={css.description}>{t('settingsSpotlightDesc')}</p>
                  </div>
                  <div className={css.rowAction}>
                    <Switch
                      checked={spotlightChecked}
                      label={t('settingsSpotlightSwitchLabel')}
                      disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                      data-avenlo-spotlight-switch=""
                      onChange={(next) => { void handleUpdateFeatures({ spotlightEnabled: next }) }}
                    />
                  </div>
                </div>
              </div>

              <div className={css.settingRow} data-avenlo-settings-card="grounding">
                <div className={css.rowMain}>
                  <div className={css.titleGroup}>
                    <h3>{t('settingsGroundingTitle')}</h3>
                    <span
                      className={css.statusMeta}
                      data-tone={groundingEndpointDraft.trim().length > 0 ? 'success' : 'neutral'}
                    >
                      <span className={css.statusDot} aria-hidden="true" />
                      <span>
                        {groundingEndpointDraft.trim().length > 0
                          ? t('settingsGroundingConfigured')
                          : t('settingsGroundingUnconfigured')}
                      </span>
                    </span>
                  </div>
                  <p className={css.description}>{t('settingsGroundingDesc')}</p>
                  <details
                    className={css.safetyDetails}
                    open={groundingOpen}
                    onToggle={(event) => { setGroundingOpen(event.currentTarget.open) }}
                  >
                    <summary>{t('settingsGroundingDisclosureSummary')}</summary>
                    <div className={css.fieldGrid}>
                      <label className={css.field}>
                        <span className={css.fieldLabel}>{t('settingsGroundingEndpointLabel')}</span>
                        <Input
                          type="url"
                          value={groundingEndpointDraft}
                          placeholder={t('settingsGroundingEndpointPlaceholder')}
                          disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                          data-avenlo-grounding-endpoint=""
                          onChange={(e) => { setGroundingEndpointDraft(e.target.value) }}
                        />
                      </label>
                      <label className={css.field}>
                        <span className={css.fieldLabel}>{t('settingsGroundingModelLabel')}</span>
                        <Input
                          type="text"
                          value={groundingModelDraft}
                          placeholder={t('settingsGroundingModelPlaceholder')}
                          disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                          data-avenlo-grounding-model=""
                          onChange={(e) => { setGroundingModelDraft(e.target.value) }}
                        />
                      </label>
                    </div>
                    <div className={css.fieldActions}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                        data-avenlo-grounding-save=""
                        onClick={() => {
                          void handleUpdateFeatures({
                            groundingEndpoint: groundingEndpointDraft.trim(),
                            groundingModel: groundingModelDraft.trim(),
                          })
                        }}
                      >
                        {t('settingsGroundingSaveButton')}
                      </Button>
                      {featureSavedDone && (
                        <span role="status" className={css.notice}>{t('settingsGroundingSavedNotice')}</span>
                      )}
                    </div>
                  </details>
                </div>
              </div>
            </>
          )}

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
                className={css.revokeBtn ?? ''}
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
      {r2Preview !== null && (
        <Modal
          open
          title={t('r2ConfirmTitle')}
          description={t('r2ConfirmDesc')}
          closeLabel={t('practiceClose')}
          onClose={() => {
            if (onR2Decision !== undefined) {
              void onR2Decision('deny', r2Preview)
            }
          }}
        >
          <div className={css.settingRow} data-avenlo-r2-modal="">
            <div className={css.titleGroup}>
              <Tag tone="warning">
                <span className={css.badgeInner}>
                  <StateDot state="warning" />
                  <span>{r2Preview.targetLabel}</span>
                </span>
              </Tag>
            </div>
            <p className={css.description} data-avenlo-r2-summary="">
              {r2Preview.actionSummary}
            </p>
            {(r2Preview.controlName !== undefined || r2Preview.windowId !== undefined || r2Preview.pid !== undefined) && (
              <details className={css.safetyDetails}>
                <summary>{t('r2DetailsSummary')}</summary>
                <p className={css.ambientStatusLine} data-avenlo-r2-identity="">
                  {[
                    r2Preview.controlName !== undefined ? t('r2TargetControl', { name: r2Preview.controlName }) : '',
                    r2Preview.windowId !== undefined ? `windowId=${r2Preview.windowId}` : '',
                    r2Preview.pid !== undefined ? `pid=${String(r2Preview.pid)}` : '',
                    r2Preview.exePath !== undefined ? `exe=${r2Preview.exePath}` : '',
                  ].filter(Boolean).join(' · ')}
                </p>
              </details>
            )}
            {r2Preview.ocrOrUiaSnippet !== undefined && r2Preview.ocrOrUiaSnippet.length > 0 && (
              <p className={css.ambientStatusLine}>{r2Preview.ocrOrUiaSnippet}</p>
            )}
            {r2Preview.pngBase64 !== undefined
              && r2Preview.pngBase64.length > 0
              && /^[A-Za-z0-9+/=]+$/u.test(r2Preview.pngBase64) && (
              <img
                src={`data:image/png;base64,${r2Preview.pngBase64}`}
                alt={r2Preview.actionSummary}
                data-avenlo-r2-preview-img=""
                className={css.r2PreviewImg}
              />
            )}
            {onR2Decision !== undefined && (
              <div className={css.r2Actions}>
                <Button
                  variant="outline"
                  size="sm"
                  data-avenlo-r2-deny=""
                  onClick={() => { void onR2Decision('deny', r2Preview) }}
                >
                  {t('r2Deny')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-avenlo-r2-allow-session=""
                  onClick={() => { void onR2Decision('allow-session', r2Preview) }}
                >
                  {t('r2AllowSession')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  data-avenlo-r2-allow-once=""
                  onClick={() => { void onR2Decision('allow-once', r2Preview) }}
                >
                  {t('r2AllowOnce')}
                </Button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </section>
  )
}

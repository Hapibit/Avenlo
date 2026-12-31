/** Unified system settings section for computer control, Vision Grounder, Co-Driving, and revocation. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  AmbientActivityCategory,
  ObservationSettingsView,
} from '@deepseek-ai/dsh-avenlo-observation/types'
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { pickDefined, useAbortableResource } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS, ObservationUiKey } from './locales.ts'
import css from './ObservationSettingsPage.module.css'
import { ObservationSkillsPanel } from './ObservationSkillsPanel.tsx'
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

function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined'
    && /Mac|iPhone|iPad/iu.test(navigator.platform || navigator.userAgent)
}

function isValidGroundingEndpoint(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === '') return true
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

function logOptionalSettingsFallback(signal: AbortSignal, scope: string, error: unknown): void {
  if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
  console.debug(`[ui-avenlo-observation] ${scope}:`, error)
}

/** Settings panel id registered under `settings.section`. */
export const OBSERVATION_SETTINGS_SECTION_ID = 'avenlo-observation'

/** Display order for {@link ObservationSettingsPage} in the system settings navigation. */
export const OBSERVATION_SETTINGS_SECTION_ORDER = 48

/** Clean monitor-pointer glyph for the computer-control settings section. */
export function ObservationNavIcon({ size = 16 }: { readonly size?: number }): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="3.5" width="19" height="13.5" rx="2.5" />
      <path d="M8.5 20.5h7" />
      <path d="M12 17v3.5" />
      <path d="M9.5 7.5l5.5 2.4-2.4.9-.9 2.4-2.2-5.7Z" />
    </svg>
  )
}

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

/** Optional callbacks for extended feature settings. */
export interface ObservationSettingsExtendedCallbacks {
  /** Persist updates to `groundingEndpoint`, `groundingModel`, `coDriveEnabled`, or `spotlightEnabled`. */
  readonly setFeatureSettings?: (
    patch: ObservationExtendedSettingsFields,
    signal?: AbortSignal,
  ) => Promise<ObservationSettingsViewWithFeatures>
}

/** Props supplied to {@link ObservationSettingsPage}. */
export type ObservationSettingsPageProps =
  ObservationSettingsSectionOwnerProps
  & PropsLocale<typeof NS>
  & InjectFace<ObservationSettingsInjected>
  & ObservationSettingsExtendedCallbacks

/**
 * Render native-styled system settings rows for computer control, Vision Grounder sidecar,
 * Co-Driving / Ghost Spotlight toggles, and one-click revocation.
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
  listDesktopSkills,
  getDesktopSkill,
  deleteDesktopSkill,
}: ObservationSettingsPageProps): React.JSX.Element {
  const [pendingOp, setPendingOp] = useState<'control' | 'ambient' | 'revoke' | 'features' | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [revokeDone, setRevokeDone] = useState(false)
  const [groundingDraft, setGroundingDraft] = useState<{ endpoint: string; model: string } | null>(null)
  const [featureSavedDone, setFeatureSavedDone] = useState(false)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const prevEnableControlRef = useRef<boolean | null>(null)
  const lifetimeRef = useRef<AbortController | null>(null)
  const settingsGenerationRef = useRef(0)
  const [streamEpoch, setStreamEpoch] = useState(0)

  const settingsResource = useAbortableResource<ObservationSettingsViewWithFeatures | null>(
    signal => getSettings(signal),
    [getSettings, streamEpoch],
    {
      initialData: null,
      onSuccess: (latest) => {
        if (latest === null) return
        settingsGenerationRef.current += 1
      },
    },
  )
  const settings = settingsResource.data
  const loading = settingsResource.loading
  const loadFailed = settingsResource.error !== null
  useEffect(() => {
    if (settings === null) return
    if (prevEnableControlRef.current !== settings.enableControl) {
      setPreferencesOpen(settings.enableControl)
      prevEnableControlRef.current = settings.enableControl
    }
  }, [settings])
  const {
    abort: abortSettingsResource,
    clearError: clearSettingsResourceError,
    setData: setSettings,
  } = settingsResource

  useEffect(() => {
    const controller = new AbortController()
    lifetimeRef.current = controller

    let streamHandle: ReturnType<NonNullable<typeof watchSettings>> | undefined
    if (watchSettings !== undefined) {
      void (async () => {
        try {
          streamHandle = watchSettings(controller.signal)
          for await (const next of streamHandle) {
            if (controller.signal.aborted) return
            settingsGenerationRef.current += 1
            const nextExtended: ObservationSettingsViewWithFeatures = next
            abortSettingsResource()
            clearSettingsResourceError()
            setSettings(nextExtended)
          }
        } catch (error) {
          logOptionalSettingsFallback(controller.signal, 'settings stream fallback to manual refresh', error)
        }
      })()
    }

    return () => {
      controller.abort()
      streamHandle?.dispose()
      lifetimeRef.current = null
      setPendingOp(null)
    }
  }, [abortSettingsResource, clearSettingsResourceError, setSettings, watchSettings, streamEpoch])

  useEffect(() => subscribeReset?.(() => {
    setPendingOp(null)
    setStreamEpoch(value => value + 1)
  }), [subscribeReset])

  const runSettingsMutation = useCallback(async <T,>(
    op: 'control' | 'ambient' | 'revoke' | 'features',
    run: (signal: AbortSignal) => Promise<T>,
    onSuccess: (value: T) => void,
    errorKey: ObservationUiKey,
    refreshScope?: string,
  ): Promise<void> => {
    const controller = lifetimeRef.current
    if (pendingOp !== null || controller === null || controller.signal.aborted) return
    setPendingOp(op)
    setErrorMessage(null)
    setRevokeDone(false)
    if (op === 'features') setFeatureSavedDone(false)
    try {
      const result = await run(controller.signal)
      if (lifetimeRef.current === controller) {
        settingsGenerationRef.current += 1
        onSuccess(result)
      }
    } catch {
      if (lifetimeRef.current === controller) {
        setErrorMessage(t(errorKey))
        if (refreshScope !== undefined) {
          const requestGen = settingsGenerationRef.current
          try {
            const authoritative = await getSettings(controller.signal)
            if (lifetimeRef.current === controller && requestGen === settingsGenerationRef.current) {
              settingsGenerationRef.current += 1
              setSettings(authoritative)
            }
          } catch (error) {
            logOptionalSettingsFallback(controller.signal, refreshScope, error)
          }
        }
      }
    } finally {
      if (lifetimeRef.current === controller) {
        setPendingOp(null)
      }
    }
  }, [getSettings, pendingOp, setSettings, t])

  const handleToggleControl = useCallback((nextEnabled: boolean): void => {
    void runSettingsMutation(
      'control',
      signal => setControlEnabled(nextEnabled, signal),
      (updated) => { setSettings(updated) },
      'settingsUpdateFailed',
      'authoritative settings refresh failed after toggleControl',
    )
  }, [runSettingsMutation, setControlEnabled, setSettings])

  const handleToggleAmbient = useCallback((nextEnabled: boolean): void => {
    if (setAmbientEnabled === undefined) return
    void runSettingsMutation(
      'ambient',
      signal => setAmbientEnabled(nextEnabled, signal),
      (updatedStatus) => {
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
      },
      'settingsUpdateFailed',
      'authoritative settings refresh failed after toggleAmbient',
    )
  }, [runSettingsMutation, setAmbientEnabled, setSettings])

  const handleRevokeAll = useCallback((): void => {
    void runSettingsMutation(
      'revoke',
      signal => revokeAllGlobal(signal),
      (cleared) => {
        setSettings(cleared)
        setRevokeDone(true)
      },
      'settingsRevokeAllFailed',
    )
  }, [revokeAllGlobal, runSettingsMutation, setSettings])

  const handleUpdateFeatures = useCallback((patch: ObservationExtendedSettingsFields): void => {
    if (setFeatureSettings === undefined) return
    void runSettingsMutation(
      'features',
      signal => setFeatureSettings(patch, signal),
      (updated) => {
        setSettings(updated)
        if (patch.groundingEndpoint !== undefined || patch.groundingModel !== undefined) {
          setGroundingDraft(null)
          setFeatureSavedDone(true)
        }
      },
      'settingsUpdateFailed',
    )
  }, [runSettingsMutation, setFeatureSettings, setSettings])

  const handleRetryLoad = useCallback((): void => {
    const controller = lifetimeRef.current
    if (controller === null || controller.signal.aborted) return
    setErrorMessage(null)
    setRevokeDone(false)
    setFeatureSavedDone(false)
    settingsResource.refresh()
  }, [settingsResource])

  const savedGroundingEndpoint = settings?.groundingEndpoint ?? ''
  const savedGroundingModel = settings?.groundingModel ?? ''
  const groundingEndpointDraft = groundingDraft?.endpoint ?? savedGroundingEndpoint
  const groundingModelDraft = groundingDraft?.model ?? savedGroundingModel
  const isGroundingDirty = groundingDraft !== null
    && (groundingDraft.endpoint !== savedGroundingEndpoint || groundingDraft.model !== savedGroundingModel)
  const isGroundingEndpointInvalid = !isValidGroundingEndpoint(groundingEndpointDraft)

  const handleToggleCoDrive = useCallback((next: boolean): void => {
    handleUpdateFeatures({ coDriveEnabled: next })
  }, [handleUpdateFeatures])

  const handleToggleSpotlight = useCallback((next: boolean): void => {
    handleUpdateFeatures({ spotlightEnabled: next })
  }, [handleUpdateFeatures])

  const handleEndpointChange = useCallback((e: React.ChangeEvent<HTMLInputElement>): void => {
    setFeatureSavedDone(false)
    setGroundingDraft({ endpoint: e.target.value, model: groundingModelDraft })
  }, [groundingModelDraft])

  const handleModelChange = useCallback((e: React.ChangeEvent<HTMLInputElement>): void => {
    setFeatureSavedDone(false)
    setGroundingDraft({ endpoint: groundingEndpointDraft, model: e.target.value })
  }, [groundingEndpointDraft])

  const handleDiscardGrounding = useCallback((): void => {
    setGroundingDraft(null)
    setFeatureSavedDone(false)
  }, [])

  const handleSaveGrounding = useCallback((): void => {
    if (!isGroundingDirty || !isValidGroundingEndpoint(groundingEndpointDraft)) return
    handleUpdateFeatures({
      groundingEndpoint: groundingEndpointDraft.trim(),
      groundingModel: groundingModelDraft.trim(),
    })
  }, [groundingEndpointDraft, groundingModelDraft, handleUpdateFeatures, isGroundingDirty])
  const hasGroundingService = Boolean(settings?.groundingEndpoint?.trim())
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
  const coDriveChecked = Boolean(settings?.enableControl) && (settings?.coDriveEnabled ?? true)
  const spotlightChecked = Boolean(settings?.enableControl) && (settings?.spotlightEnabled ?? true)

  return (
    <section className={css.page} aria-label={t('settingsPageTitle')} data-avenlo-observation-settings="">
      <header className={css.pageHeader}>
        <div className={css.headerText}>
          <h2>{t('settingsPageTitle')}</h2>
        </div>
        {!loadFailed && (
          <span className={css.shortcut}>
            {t('settingsShortcutLabel')} <kbd>{t(isApplePlatform() ? 'settingsShortcutKeysMac' : 'settingsShortcutKeysWin')}</kbd>
          </span>
        )}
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
                  onChange={handleToggleControl}
                />
              </div>
            </div>
            <details className={css.safetyDetails}>
              <summary>{t('settingsSafetySummary')}</summary>
              <ul className={css.guardList}>
                <li>{t('settingsControlGuard1')}</li>
                <li>{t('settingsControlGuard2')}</li>
                <li>{t('settingsControlGuard3')}</li>
                <li>{t('settingsControlShortcuts')}</li>
                <li>{t('settingsVoiceData')}</li>
              </ul>
            </details>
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
            <div className={css.rowAction} hidden={!hasAnyActiveGrant}>
              <Button
                variant="outline"
                size="sm"
                className={css.revokeBtn ?? ''}
                disabled={loading || pendingOp !== null || !hasAnyActiveGrant}
                data-avenlo-revoke-all-btn=""
                onClick={handleRevokeAll}
              >
                {pendingOp === 'revoke' ? t('settingsRevokeAllPending') : t('settingsRevokeAllButton')}
              </Button>
            </div>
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
                  onChange={handleToggleAmbient}
                />
              </div>
            </div>
          </div>

          {showFeatureControls && (
            <>
              <div className={css.settingRow} data-avenlo-settings-card="codrive" data-control-inactive={settings.enableControl ? undefined : 'true'}>
                <details
                  className={css.preferenceDetails}
                  open={preferencesOpen}
                  onToggle={(event) => { setPreferencesOpen(event.currentTarget.open) }}
                >
                  <summary>
                    <span>{t('settingsControlPreferences')}</span>
                    {!settings.enableControl && (
                      <span className={css.inactiveHint} data-avenlo-codrive-inactive-hint="">{t('settingsCoDriveRequiresControl')}</span>
                    )}
                  </summary>
                  <div className={css.rowHeader}>
                    <div className={css.rowMain}>
                      <div className={css.titleGroup}>
                        <h3>{t('settingsCoDriveTitle')}</h3>
                      </div>
                      <p className={css.description}>{t('settingsCoDriveDesc')}</p>
                    </div>
                    <div className={css.rowAction}>
                      <Switch
                        checked={coDriveChecked}
                        label={t('settingsCoDriveSwitchLabel')}
                        disabled={!settings.enableControl || loading || pendingOp !== null || setFeatureSettings === undefined}
                        data-avenlo-codrive-switch=""
                        onChange={handleToggleCoDrive}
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
                        disabled={!settings.enableControl || loading || pendingOp !== null || setFeatureSettings === undefined}
                        data-avenlo-spotlight-switch=""
                        onChange={handleToggleSpotlight}
                      />
                    </div>
                  </div>
                </details>
              </div>

              <div className={css.settingRow} data-avenlo-settings-card="grounding">
                <details className={css.preferenceDetails}>
                  <summary>
                    <span>{t('settingsGroundingTitle')}</span>
                    <span className={css.statusMeta} data-avenlo-grounding-status="">
                      {t(isGroundingDirty ? 'settingsGroundingDraft' : hasGroundingService ? 'settingsGroundingConfigured' : 'settingsGroundingUnconfigured')}
                    </span>
                  </summary>
                  <p className={css.description}>{t('settingsGroundingDesc')}</p>
                  <div className={css.fieldGrid}>
                    <label className={css.field}>
                      <span className={css.fieldLabel}>{t('settingsGroundingEndpointLabel')}</span>
                      <Input
                        type="url"
                        value={groundingEndpointDraft}
                        placeholder={t('settingsGroundingEndpointPlaceholder')}
                        disabled={loading || pendingOp !== null || setFeatureSettings === undefined}
                        aria-invalid={isGroundingEndpointInvalid || undefined}
                        data-avenlo-grounding-endpoint=""
                        onChange={handleEndpointChange}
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
                        onChange={handleModelChange}
                      />
                    </label>
                  </div>
                  {isGroundingEndpointInvalid && (
                    <p role="alert" className={css.errorNotice} data-avenlo-grounding-error="">
                      {t('settingsGroundingEndpointInvalid')}
                    </p>
                  )}
                  <div className={css.fieldActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={
                        loading
                        || pendingOp !== null
                        || setFeatureSettings === undefined
                        || !isGroundingDirty
                        || isGroundingEndpointInvalid
                      }
                      data-avenlo-grounding-save=""
                      onClick={handleSaveGrounding}
                    >
                      {t('settingsGroundingSaveButton')}
                    </Button>
                    {isGroundingDirty && (
                      <>
                        <span className={css.statusMeta} role="status" data-avenlo-grounding-draft="">
                          {t('settingsGroundingDraft')}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={loading || pendingOp !== null}
                          data-avenlo-grounding-discard=""
                          onClick={handleDiscardGrounding}
                        >
                          {t('settingsGroundingDiscardButton')}
                        </Button>
                      </>
                    )}
                    {featureSavedDone && (
                      <span role="status" className={css.notice}>{t('settingsGroundingSavedNotice')}</span>
                    )}
                  </div>
                </details>
              </div>
            </>
          )}
        </div>
      )}
      {settings !== null && !loadFailed && listDesktopSkills !== undefined && (
        <ObservationSkillsPanel
          t={t}
          listDesktopSkills={listDesktopSkills}
          {...pickDefined({
            getDesktopSkill,
            deleteDesktopSkill,
            subscribeReset,
          })}
        />
      )}
    </section>
  )
}

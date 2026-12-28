import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeCard } from '../HomeCard.tsx'
import { TextField } from '../LifestyleFields.tsx'
import lifeCss from '../LifestylePanels.module.css'
import { translateQqErrorCode, type QqLocale, type QqTranslator } from './locales.ts'
import type { QqLoginActionInput, QqLoginStateSnapshot } from './qq-contract.ts'
import qqCss from './QqCompanionPane.module.css'
import type { QqLoginSession } from './use-qq-login.ts'

function isSafeImageDataUrl(url: string): boolean {
  return /^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,/i.test(url.trim())
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

type StatusTone = 'neutral' | 'info' | 'warning' | 'success' | 'danger'

function statusMetaOf(
  snapshot: QqLoginStateSnapshot,
  t: QqTranslator,
): { readonly tone: StatusTone; readonly label: string } {
  if (snapshot.login.isLogin) return { tone: 'success', label: t.login.statusLoggedIn }
  switch (snapshot.login.phase) {
    case 'waiting_qrcode': return { tone: 'info', label: t.login.statusWaitingQr }
    case 'qrcode_scanned': return { tone: 'warning', label: t.login.statusScanned }
    case 'generating_qrcode': return { tone: 'info', label: t.login.statusGeneratingQr }
    case 'initializing': return { tone: 'info', label: t.login.statusInitializing }
    case 'reconnecting': return { tone: 'warning', label: t.login.statusReconnecting }
    case 'offline': return { tone: 'danger', label: t.login.statusOffline }
    case 'need_provision': return { tone: 'warning', label: t.login.statusNeedProvision }
    case 'idle':
    case 'ready':
      return { tone: 'neutral', label: t.login.statusIdle }
  }
}

/** Props accepted by `NapcatAdvancedControls`. */
export interface NapcatAdvancedControlsProps {
  readonly session: QqLoginSession
  readonly locale: QqLocale
  readonly t: QqTranslator
}

/**
 * Render external NapCat WebUI credentials and download mirror settings inside the unified Advanced disclosure.
 * Clears plaintext `webuiToken` from React state immediately upon save and supports resetting `mirrorBase`.
 * @param props - Shared login session, active locale, and copy dictionary.
 * @returns Advanced NapCat & mirror form block, or `null` while login state is still loading.
 */
export function NapcatAdvancedControls(props: NapcatAdvancedControlsProps): React.JSX.Element | null {
  const { session, locale, t } = props
  const { snapshot, qqBusyAction, importingLocal, advancedError, mirrorBaseInput, setMirrorBaseInput, runQqAction } = session
  const [webuiUrl, setWebuiUrl] = useState(snapshot?.napcat.webuiUrl ?? '')
  const [webuiToken, setWebuiToken] = useState('')
  const [clearWebuiToken, setClearWebuiToken] = useState(false)
  const prevUrlRef = useRef(snapshot?.napcat.webuiUrl ?? '')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const snapshotWebuiUrl = snapshot?.napcat.webuiUrl ?? ''
  useEffect(() => {
    if (prevUrlRef.current !== snapshotWebuiUrl) {
      prevUrlRef.current = snapshotWebuiUrl
      setWebuiUrl(snapshotWebuiUrl)
    }
  }, [snapshotWebuiUrl])

  const savedMirror = (snapshot?.napcat.mirrorBase ?? '').trim()

  const buildMirrorPatch = useCallback((): Pick<QqLoginActionInput, 'mirrorBase' | 'clearMirrorBase'> => {
    const trimmedMirror = mirrorBaseInput.trim()
    if (trimmedMirror) return { mirrorBase: trimmedMirror }
    if (savedMirror) return { clearMirrorBase: true }
    return {}
  }, [mirrorBaseInput, savedMirror])

  const submitExternal = useCallback((): void => {
    const trimmedUrl = webuiUrl.trim()
    const trimmedToken = webuiToken.trim()
    void runQqAction({
      action: 'qq_set_mode',
      mode: 'external',
      ...(trimmedUrl ? { webuiUrl: trimmedUrl } : {}),
      ...(clearWebuiToken
        ? { clearWebuiToken: true }
        : trimmedToken
          ? { webuiToken: trimmedToken }
          : {}),
      ...buildMirrorPatch(),
    }).then((ok) => {
      if (ok && mountedRef.current) {
        setWebuiToken('')
        setClearWebuiToken(false)
      }
    })
  }, [buildMirrorPatch, clearWebuiToken, runQqAction, webuiToken, webuiUrl])

  const submitManaged = useCallback((): void => {
    void runQqAction({
      action: 'qq_set_mode',
      mode: 'managed',
      ...buildMirrorPatch(),
    }).then((ok) => {
      if (ok && mountedRef.current) {
        setWebuiToken('')
        setClearWebuiToken(false)
      }
    })
  }, [buildMirrorPatch, runQqAction])

  const submitMirror = useCallback((): void => {
    const trimmedMirror = mirrorBaseInput.trim()
    void runQqAction({
      action: 'qq_set_mode',
      ...(trimmedMirror ? { mirrorBase: trimmedMirror } : { clearMirrorBase: true }),
    })
  }, [mirrorBaseInput, runQqAction])

  const resetMirror = useCallback((): void => {
    void runQqAction({
      action: 'qq_set_mode',
      clearMirrorBase: true,
    }).then((ok) => {
      if (ok && mountedRef.current) setMirrorBaseInput('')
    })
  }, [runQqAction, setMirrorBaseInput])

  const handleWebuiTokenChange = useCallback((value: string) => {
    setWebuiToken(value)
    setClearWebuiToken(false)
  }, [])

  const handleClearWebuiTokenChange = useCallback((checked: boolean) => {
    setClearWebuiToken(checked)
    if (checked) setWebuiToken('')
  }, [])

  if (!snapshot) return null
  const busy = qqBusyAction !== null || importingLocal

  return (
    <div className={qqCss.sectionDivider}>
      <div className={qqCss.subHeader}>
        <h4 className={qqCss.subHeading}>{t.login.externalSectionHeading}</h4>
        <p className={lifeCss.note}>{t.login.externalHint}</p>
      </div>
      {advancedError && (
        <p role="alert" className={qqCss.errorCallout}>
          {translateQqErrorCode(advancedError, locale)}
        </p>
      )}
      <div className={qqCss.formGrid}>
        <TextField
          label={t.login.externalWebuiUrlField}
          placeholder={t.login.externalWebuiUrlPlaceholder}
          value={webuiUrl}
          disabled={busy}
          onChange={setWebuiUrl}
        />
        <TextField
          label={t.login.externalWebuiTokenField}
          placeholder={snapshot.napcat.hasWebuiToken ? t.login.webuiTokenSavedPlaceholder : undefined}
          type="password"
          value={webuiToken}
          disabled={busy}
          onChange={handleWebuiTokenChange}
        />
        <TextField
          label={t.login.mirrorBaseField}
          placeholder={t.login.mirrorBasePlaceholder}
          value={mirrorBaseInput}
          disabled={busy}
          onChange={setMirrorBaseInput}
        />
      </div>
      {snapshot.napcat.hasWebuiToken && (
        <Checkbox
          label={t.login.clearWebuiTokenCheck}
          checked={clearWebuiToken}
          disabled={busy}
          onChange={handleClearWebuiTokenChange}
        />
      )}
      <div className={lifeCss.actions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={submitExternal}>
          {t.login.useExternalButton}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={submitManaged}>
          {t.login.switchToManagedButton}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={submitMirror}>
          {t.login.saveMirrorButton}
        </Button>
        {savedMirror.length > 0 && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={resetMirror}>
            {t.login.resetMirrorButton}
          </Button>
        )}
      </div>
    </div>
  )
}

/** Props accepted by `BiliLoginSection`. */
export interface BiliLoginSectionProps {
  readonly session: QqLoginSession
  readonly locale: QqLocale
  readonly t: QqTranslator
}

/**
 * Render the optional Bilibili QR login section cleanly scoped inside the Bilibili browsing card.
 * @param props - Shared login session, locale, and copy dictionary.
 * @returns Embedded Bilibili account & QR block.
 */
export function BiliLoginSection(props: BiliLoginSectionProps): React.JSX.Element | null {
  const { session, locale, t } = props
  const { snapshot, biliBusyAction, biliError, runBiliAction } = session
  const handleBiliLogout = useCallback(() => { void runBiliAction({ action: 'bili_logout' }) }, [runBiliAction])
  const handleBiliQrStart = useCallback(() => { void runBiliAction({ action: 'bili_qr_start' }) }, [runBiliAction])
  if (!snapshot) return null
  const { bili } = snapshot
  const busy = biliBusyAction !== null
  const hasBiliQr = isSafeImageDataUrl(bili.qrDataUrl)
  const errorText = biliError || bili.error

  return (
    <div className={qqCss.biliSection}>
      <div className={qqCss.biliHeader}>
        <span className={qqCss.stepsHeading}>{t.login.biliSectionTitle}</span>
        <span className={qqCss.statusReadout} data-tone={bili.loggedIn ? 'success' : 'neutral'}>
          {bili.loggedIn ? t.login.biliStatusLoggedIn : t.login.biliStatusGuest}
        </span>
      </div>

      {errorText && (
        <p role="alert" className={qqCss.errorCallout}>
          {translateQqErrorCode(errorText, locale)}
        </p>
      )}

      {bili.loggedIn ? (
        <div className={qqCss.loggedInBanner}>
          <div className={qqCss.itemBody}>
            <span className={qqCss.itemTitle}>{t.login.biliLoggedInSummary(bili.uname, bili.maskedUid)}</span>
            <span className={lifeCss.note}>{t.login.biliReadOnlyLockNote}</span>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={handleBiliLogout}
          >
            {t.login.biliLogoutButton}
          </Button>
        </div>
      ) : hasBiliQr ? (
        <div className={qqCss.qrLayout}>
          <div className={qqCss.biliQrFrame} data-has-qr="true">
            <img src={bili.qrDataUrl} alt={t.login.biliQrAlt} className={qqCss.qrImage} />
            {bili.phase === 'scanned' && (
              <div className={qqCss.qrScannedOverlay} aria-live="polite">
                {t.login.biliPhaseScanned}
              </div>
            )}
          </div>
          <div className={qqCss.qrInstructions}>
            <span className={qqCss.itemTitle}>{t.login.biliPhaseText(bili.phase)}</span>
            <p className={lifeCss.note}>{t.login.biliReadOnlyLockNote}</p>
            <div className={lifeCss.actions}>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={handleBiliQrStart}
              >
                {t.login.refreshQrButton}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <div className={qqCss.biliIdleRow}>
          <p className={lifeCss.note}>{t.login.biliReadOnlyLockNote}</p>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={handleBiliQrStart}
          >
            {t.login.biliStartQrButton}
          </Button>
        </div>
      )}
    </div>
  )
}

/** Optional advanced connection controls owned by the QQ connection card. */
export interface QqAdvancedConnectionProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly wsUrl: string
  readonly botQq: string
  readonly oneBotTokenInput: string
  readonly clearOneBotToken: boolean
  readonly hasOneBotToken: boolean
  readonly saving: boolean
  readonly fieldErrors: ReadonlyArray<readonly [string, string]>
  readonly onWsUrlChange: (value: string) => void
  readonly onBotQqChange: (value: string) => void
  readonly onOneBotTokenChange: (value: string) => void
  readonly onClearOneBotTokenChange: (checked: boolean) => void
}

/** Props accepted by `QqLoginCard`. */
export interface QqLoginCardProps {
  readonly session: QqLoginSession
  readonly locale: QqLocale
  readonly t: QqTranslator
  readonly advancedConnection?: QqAdvancedConnectionProps | undefined
}

/**
 * Render the primary QQ QR Code Login & Managed NapCat card without secondary card sprawl.
 * @param props - Shared login session, active locale, and localized translator.
 * @returns Primary QQ connection card.
 */
export function QqLoginCard(props: QqLoginCardProps): React.JSX.Element {
  const { session, locale, t, advancedConnection } = props
  const {
    snapshot,
    qqBusyAction,
    importingLocal,
    qqError,
    localImportError,
    mirrorBaseInput,
    clearLocalImportError,
    refreshLoginState,
    runQqAction,
    importLocalNapCat,
  } = session

  const [localImportPath, setLocalImportPath] = useState('')
  const [localImportOpen, setLocalImportOpen] = useState(false)
  const [prevInstallFailed, setPrevInstallFailed] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const installFailed = snapshot?.installJob.state === 'failed'
    || snapshot?.napcat.lastErrorCode === 'install-failed'
  if (installFailed !== prevInstallFailed) {
    setPrevInstallFailed(installFailed)
    if (installFailed) setLocalImportOpen(true)
  }

  const trimmedMirrorBase = mirrorBaseInput.trim()
  const buildConnectInput = useCallback((asset?: 'shell' | 'node'): QqLoginActionInput => ({
    action: 'qq_connect',
    ...(asset ? { asset } : {}),
    ...(trimmedMirrorBase ? { mirrorBase: trimmedMirrorBase } : {}),
  }), [trimmedMirrorBase])

  const hasQqQr = snapshot ? isSafeImageDataUrl(snapshot.login.qrDataUrl) : false
  const isLegacyManagedShell = snapshot !== null
    && snapshot.mode === 'managed'
    && snapshot.napcat.installed
    && snapshot.napcat.assetKind === 'shell'
    && !snapshot.login.isLogin

  const primaryCtaInput: QqLoginActionInput = hasQqQr
    ? { action: 'qq_qr_refresh' as const }
    : isLegacyManagedShell
      ? { ...buildConnectInput('node'), forceReinstall: true }
      : buildConnectInput()

  const handleRetryLoadLogin = useCallback(() => { void refreshLoginState() }, [refreshLoginState])
  const handleSafetyAckChange = useCallback((acknowledged: boolean) => {
    void runQqAction({ action: 'ack_safety', acknowledged })
  }, [runQqAction])
  const handleStopBridge = useCallback(() => { void runQqAction({ action: 'qq_stop' }) }, [runQqAction])
  const handleSwitchAccount = useCallback(() => { void runQqAction({ action: 'qq_switch_account' }) }, [runQqAction])
  const handleKillAndStart = useCallback(() => { void runQqAction({ action: 'qq_kill_and_start' }) }, [runQqAction])
  const handleCancelInstall = useCallback(() => { void runQqAction({ action: 'qq_install_cancel' }) }, [runQqAction])
  const handlePrimaryCtaClick = useCallback(() => { void runQqAction(primaryCtaInput) }, [primaryCtaInput, runQqAction])
  const handleDownloadBundledQq = useCallback(() => { void runQqAction(buildConnectInput('node')) }, [buildConnectInput, runQqAction])
  const handleSwitchToNode = useCallback(() => {
    void runQqAction({ ...buildConnectInput('node'), forceReinstall: true })
  }, [buildConnectInput, runQqAction])
  const handleQuickLoginClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const uin = event.currentTarget.dataset.quickUin
    if (uin !== undefined) void runQqAction({ action: 'qq_quick_login', uin })
  }, [runQqAction])
  const handleLocalImportPathChange = useCallback((value: string) => {
    setLocalImportPath(value)
    if (localImportError) clearLocalImportError()
  }, [clearLocalImportError, localImportError])

  const advancedDisclosureNode = advancedConnection === undefined ? null : (
    <details
      className={qqCss.disclosure}
      open={advancedConnection.open}
      onToggle={(e) => { advancedConnection.onOpenChange(e.currentTarget.open) }}
    >
      <summary>{t.advancedSettingsSummary(snapshot?.mode ?? 'managed')}</summary>
      <div className={qqCss.disclosureBody}>
        <div className={qqCss.subHeader}>
          <h4 className={qqCss.subHeading}>{t.manualOneBotHeading}</h4>
          <p className={lifeCss.note}>{t.advancedGatewayHint}</p>
        </div>
        <div className={qqCss.formGrid}>
          <TextField
            label={t.wsUrlField}
            value={advancedConnection.wsUrl}
            disabled={advancedConnection.saving}
            onChange={advancedConnection.onWsUrlChange}
          />
          <TextField
            label={t.botQqField}
            value={advancedConnection.botQq}
            disabled={advancedConnection.saving}
            onChange={advancedConnection.onBotQqChange}
          />
          <TextField
            label={t.oneBotTokenField}
            type="password"
            value={advancedConnection.oneBotTokenInput}
            disabled={advancedConnection.saving}
            onChange={advancedConnection.onOneBotTokenChange}
          />
        </div>
        {advancedConnection.hasOneBotToken && (
          <Checkbox
            label={t.clearOneBotTokenCheck}
            checked={advancedConnection.clearOneBotToken}
            disabled={advancedConnection.saving}
            onChange={advancedConnection.onClearOneBotTokenChange}
          />
        )}
        {advancedConnection.fieldErrors.map(([k, code]) => (
          <p key={k} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
        ))}
        <NapcatAdvancedControls session={session} locale={locale} t={t} />
      </div>
    </details>
  )

  if (!snapshot) {
    return (
      <HomeCard title={t.login.qqCardTitle} subtitle={t.login.qqCardSubtitle}>
        {qqError ? (
          <div className={qqCss.biliIdleRow}>
            <p role="alert" className={qqCss.errorCallout}>{translateQqErrorCode(qqError, locale)}</p>
            <Button size="sm" variant="outline" onClick={handleRetryLoadLogin}>
              {t.login.retryLoadLoginButton}
            </Button>
          </div>
        ) : (
          <p className={`${lifeCss.note} ${qqCss.loadingRow}`} role="status" aria-live="polite">
            <span className={qqCss.loadingSpinner} aria-hidden="true" />
            <span>{t.login.loadingLoginState}</span>
          </p>
        )}
        {advancedDisclosureNode}
      </HomeCard>
    )
  }

  const busy = qqBusyAction !== null || importingLocal
  const startingBridge = qqBusyAction === 'qq_connect' || qqBusyAction === 'qq_start'
  const stoppingBridge = qqBusyAction === 'qq_stop'
  const cancellingInstall = qqBusyAction === 'qq_install_cancel'
  const installRunning = snapshot.installJob.state === 'running'
  const statusMeta = statusMetaOf(snapshot, t)
  const bridgeReady = snapshot.login.isLogin || snapshot.napcat.running
  const stepStates: readonly ('done' | 'current' | 'todo')[] = [
    snapshot.safetyAcknowledged ? 'done' : 'current',
    bridgeReady ? 'done' : snapshot.safetyAcknowledged ? 'current' : 'todo',
    snapshot.login.isLogin ? 'done' : snapshot.safetyAcknowledged && bridgeReady ? 'current' : 'todo',
  ]
  const stepTexts = [t.login.stepRisk, t.login.stepBridge, t.login.stepScan] as const
  const installPercent = clampPercent(snapshot.installJob.percent)
  const showInstallBox = installRunning || snapshot.installJob.state === 'failed'
  const showQqRunningCallout = !snapshot.login.isLogin && snapshot.napcat.lastErrorCode === 'qq-running'
  const inlineError = qqError || (
    startingBridge
      ? ''
      : (snapshot.login.error
        || (snapshot.napcat.lastError && snapshot.napcat.lastErrorCode !== 'qq-running' ? snapshot.napcat.lastError : ''))
  )

  const primaryCtaLabel = hasQqQr
    ? t.login.refreshQrButton
    : isLegacyManagedShell
      ? t.login.switchToStandaloneNodeButton
      : snapshot.mode === 'managed' && !snapshot.napcat.installed
        ? t.login.installAndScanButton
        : snapshot.mode === 'managed' && !snapshot.napcat.running
          ? t.login.startAndScanButton
          : t.login.getQrButton

  const submitLocalImport = (): void => {
    void importLocalNapCat(localImportPath).then((ok) => {
      if (ok && mountedRef.current) {
        setLocalImportPath('')
        setLocalImportOpen(false)
      }
    })
  }

  const primaryDisabled = busy
    || installRunning
    || !snapshot.safetyAcknowledged
    || (snapshot.mode === 'managed'
      && !snapshot.platformSupported
      && (!snapshot.napcat.installed || (isLegacyManagedShell && !hasQqQr)))

  const qrPlaceholderHint = installRunning
    ? t.login.qrPlaceholderInstalling
    : !snapshot.safetyAcknowledged
      ? t.login.qrPlaceholderNeedAck
      : startingBridge || snapshot.login.phase === 'generating_qrcode'
        ? t.login.qrPlaceholderGenerating
        : snapshot.mode === 'managed' && !snapshot.napcat.installed
          ? t.login.qrPlaceholderNeedBridge
          : t.login.qrPlaceholderIdle

  return (
    <HomeCard
      title={t.login.qqCardTitle}
      subtitle={t.login.qqCardSubtitle}
      extra={(
        <span className={qqCss.statusReadout} data-tone={statusMeta.tone}>
          {statusMeta.label}
        </span>
      )}
    >
      {(!snapshot.login.isLogin || !snapshot.safetyAcknowledged) && (
        <div className={qqCss.safetyRow} data-acknowledged={snapshot.safetyAcknowledged ? 'true' : 'false'}>
          <Checkbox
            label={t.login.safetyAckLabel}
            checked={snapshot.safetyAcknowledged}
            disabled={busy}
            onChange={handleSafetyAckChange}
          />
          {!snapshot.safetyAcknowledged && <p className={lifeCss.note}>{t.login.safetyAckHint}</p>}
        </div>
      )}

      {!snapshot.login.isLogin && (
        <ol className={qqCss.stepStrip} aria-label={t.login.stepsAria}>
          {stepTexts.map((stepText, idx) => {
            const stepState = stepStates[idx] ?? 'todo'
            return (
              <li key={stepText} className={qqCss.stepItem} data-state={stepState}>
                <span className={qqCss.stepDot} aria-hidden="true">
                  {stepState === 'done' ? '✓' : String(idx + 1)}
                </span>
                <span>{stepText}</span>
              </li>
            )
          })}
        </ol>
      )}

      {inlineError && (
        <p role="alert" className={qqCss.errorCallout}>
          {translateQqErrorCode(inlineError, locale)}
        </p>
      )}

      {snapshot.login.isLogin ? (
        <div className={qqCss.loggedInBanner}>
          <div className={qqCss.itemBody}>
            <span className={qqCss.itemTitle}>
              {t.login.loggedInSummary(snapshot.login.nickname, snapshot.login.maskedUin)}
            </span>
            <span className={lifeCss.note}>
              {t.login.bridgeStatusSummary(
                snapshot.mode,
                snapshot.napcat.running,
                snapshot.napcat.version,
                snapshot.napcat.onebotPort,
              )}
            </span>
          </div>
          <div className={lifeCss.actions}>
            {snapshot.napcat.running && (
              <Button
                size="sm"
                variant="outline"
                disabled={stoppingBridge}
                onClick={handleStopBridge}
              >
                {t.login.stopBridgeButton}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={handleSwitchAccount}
            >
              {t.login.switchAccountButton}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {snapshot.mode === 'managed' && !snapshot.platformSupported && !snapshot.napcat.installed && (
            <p className={lifeCss.note}>{t.login.platformUnsupportedNote}</p>
          )}

          {snapshot.login.phase === 'offline' && (
            <p className={qqCss.errorCallout}>{t.login.offlineWarning}</p>
          )}

          {showQqRunningCallout && (
            <div className={qqCss.warnCallout}>
              <span className={qqCss.warnTitle}>{t.login.qqRunningTitle}</span>
              <p className={lifeCss.note}>
                {snapshot.napcat.lastError
                  ? translateQqErrorCode(snapshot.napcat.lastError, locale)
                  : t.login.qqRunningFallback}
              </p>
              <div className={lifeCss.actions}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={handleKillAndStart}
                >
                  {t.login.killQqAndContinueButton}
                </Button>
              </div>
            </div>
          )}

          {showInstallBox && (
            <div className={qqCss.installBox} data-failed={snapshot.installJob.state === 'failed' ? 'true' : 'false'}>
              <div className={qqCss.installHeader}>
                <span>{t.login.installStageLabel(snapshot.installJob.state, snapshot.installJob.stage)}</span>
                <div className={lifeCss.actions}>
                  <span className={qqCss.installPercent}>{t.login.installPercent(installPercent)}</span>
                  {installRunning && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={cancellingInstall}
                      onClick={handleCancelInstall}
                    >
                      {t.login.cancelInstallButton}
                    </Button>
                  )}
                </div>
              </div>
              <div
                role="progressbar"
                aria-label={t.login.installProgressAria}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={installPercent}
                className={qqCss.progressTrack}
              >
                <span className={qqCss.progressFill} style={{ transform: `scaleX(${installPercent / 100})` }} />
              </div>
              {snapshot.installJob.log.trim().length > 0 && (
                <details className={qqCss.disclosure}>
                  <summary>{t.login.installLogSummary}</summary>
                  <pre className={qqCss.logPre}>{snapshot.installJob.log}</pre>
                </details>
              )}
            </div>
          )}

          <div className={qqCss.qrLayout}>
            <div className={qqCss.qrFrame} data-has-qr={hasQqQr ? 'true' : 'false'}>
              {hasQqQr ? (
                <img src={snapshot.login.qrDataUrl} alt={t.login.qqQrAlt} className={qqCss.qrImage} />
              ) : (
                <div className={qqCss.qrPlaceholder}>
                  <span className={qqCss.qrPlaceholderBox} aria-hidden="true" />
                  <span className={qqCss.qrPlaceholderHint}>{qrPlaceholderHint}</span>
                </div>
              )}
              {snapshot.login.phase === 'qrcode_scanned' && (
                <div className={qqCss.qrScannedOverlay} aria-live="polite">
                  {t.login.qrScannedOverlay}
                </div>
              )}
            </div>

            <div className={qqCss.qrInstructions}>
              <p className={lifeCss.note}>{t.login.phoneStepsTitle}</p>
              <div className={qqCss.qrActionBar}>
                <div className={lifeCss.actions}>
                  <Button
                    variant={snapshot.safetyAcknowledged ? 'primary' : 'outline'}
                    disabled={primaryDisabled}
                    onClick={handlePrimaryCtaClick}
                  >
                    {primaryCtaLabel}
                  </Button>
                  {snapshot.mode === 'managed' && !snapshot.qq.installed && !snapshot.napcat.installed && (
                    <Button
                      variant="outline"
                      disabled={primaryDisabled}
                      onClick={handleDownloadBundledQq}
                    >
                      {t.login.downloadBundledQqButton}
                    </Button>
                  )}
                  {isLegacyManagedShell && hasQqQr && !installRunning && (
                    <Button
                      variant="outline"
                      disabled={primaryDisabled || !snapshot.platformSupported}
                      onClick={handleSwitchToNode}
                    >
                      {t.login.switchToStandaloneNodeButton}
                    </Button>
                  )}
                  {(startingBridge || snapshot.napcat.running) && (
                    <Button
                      variant="outline"
                      disabled={stoppingBridge}
                      onClick={handleStopBridge}
                    >
                      {startingBridge ? t.login.cancelStartButton : t.login.stopBridgeButton}
                    </Button>
                  )}
                </div>
                <p className={lifeCss.note}>
                  {t.login.bridgeMetaHint(
                    snapshot.mode,
                    snapshot.napcat.installed,
                    snapshot.napcat.running,
                    snapshot.napcat.version,
                    snapshot.napcat.webuiPort,
                    snapshot.napcat.onebotPort,
                    snapshot.qq.installed,
                  )}
                </p>
                {isLegacyManagedShell && (
                  <p className={lifeCss.note}>{t.login.switchToStandaloneNodeHint}</p>
                )}
              </div>
            </div>
          </div>

          {snapshot.login.quickList.length > 0 && (
            <div className={qqCss.quickSection}>
              <span className={qqCss.stepsHeading}>{t.login.quickLoginTitle}</span>
              {snapshot.login.quickList.map(item => (
                <div key={item.uin} className={qqCss.quickRow}>
                  <div className={qqCss.itemBody}>
                    <span className={qqCss.itemTitle}>
                      {item.nickname || item.maskedUin || t.login.quickAccountFallback}
                    </span>
                    {item.maskedUin && <span className={lifeCss.note}>{item.maskedUin}</span>}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-quick-uin={item.uin}
                    onClick={handleQuickLoginClick}
                  >
                    {t.login.quickLoginButton}
                  </Button>
                </div>
              ))}
            </div>
          )}

          <details
            className={qqCss.disclosure}
            open={localImportOpen}
            onToggle={(e) => { setLocalImportOpen(e.currentTarget.open) }}
          >
            <summary>{t.login.localImportSummary}</summary>
            <div className={qqCss.disclosureBody}>
              <p className={lifeCss.note}>{t.login.localImportHint}</p>
              {localImportError && (
                <p role="alert" className={qqCss.errorCallout}>
                  {translateQqErrorCode(localImportError, locale)}
                </p>
              )}
              <form
                className={qqCss.localImportRow}
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!busy && localImportPath.trim().length > 0) submitLocalImport()
                }}
              >
                <div className={qqCss.localImportInputWrap}>
                  <TextField
                    label={t.login.localImportPathLabel}
                    placeholder={t.login.localImportPathPlaceholder}
                    value={localImportPath}
                    disabled={busy}
                    onChange={handleLocalImportPathChange}
                  />
                </div>
                <Button
                  type="submit"
                  size="md"
                  variant={installFailed ? 'primary' : 'outline'}
                  disabled={busy || localImportPath.trim().length === 0}
                >
                  {importingLocal ? t.login.localImportingButton : t.login.localImportButton}
                </Button>
              </form>
            </div>
          </details>
        </>
      )}
      {advancedDisclosureNode}
    </HomeCard>
  )
}

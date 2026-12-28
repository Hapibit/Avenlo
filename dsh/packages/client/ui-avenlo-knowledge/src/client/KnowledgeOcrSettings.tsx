/** Profile configuration card for local scanned PDF OCR runtime and model directories with pre-save diagnostics. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type {
  KnowledgeLocalPdfOcrStatus,
  KnowledgeOcrCheckItem,
  KnowledgeOcrInspectionResult,
} from '@deepseek-ai/dsh-avenlo-knowledge/types'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import { useAbortableResource } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  Button,
  SettingsForm,
  SettingsValueField,
  StateDot,
  Tag,
  type SettingsFormActions,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './KnowledgeSettingsPage.module.css'
import { formatKnowledgeError, type KnowledgeUiKey, type NS } from './locales.ts'
import type { OcrSettingsState } from './ocr-settings.ts'
import { useDisabledSaveButtonHint } from './save-button-hint.ts'

const CHECK_STATUS_LABEL: Record<KnowledgeOcrCheckItem['status'], KnowledgeUiKey> = {
  ok: 'ocrCheckOk',
  missing: 'ocrCheckMissing',
  version_mismatch: 'ocrCheckVersionMismatch',
  corrupt: 'ocrCheckCorrupt',
  failed: 'ocrCheckFailed',
  skipped: 'ocrCheckSkipped',
}

const CHECK_STATUS_TONE: Record<KnowledgeOcrCheckItem['status'], TagTone> = {
  ok: 'success',
  missing: 'danger',
  version_mismatch: 'warning',
  corrupt: 'danger',
  failed: 'danger',
  skipped: 'neutral',
}

const FAILURE_REASON_LABEL: Record<NonNullable<KnowledgeOcrInspectionResult['failureReason']>, KnowledgeUiKey> = {
  invalid_paths: 'ocrFailureInvalidPaths',
  runtime_missing: 'ocrFailureRuntimeMissing',
  model_dir_missing: 'ocrFailureModelDirMissing',
  timeout: 'ocrFailureTimeout',
  subprocess_crashed: 'ocrFailureSubprocessCrashed',
  engine_init_failed: 'ocrFailureEngineInit',
}

type OcrRuntimeAvailability = 'custom' | 'bundled' | 'lite-unbundled' | 'probe-failed' | 'unknown'

function resolveOcrRuntimeAvailability(
  configured: boolean,
  ocrStatus: KnowledgeLocalPdfOcrStatus | null,
  ocrStatusError: Error | null,
): OcrRuntimeAvailability {
  if (configured) return 'custom'
  if (ocrStatusError !== null) return 'probe-failed'
  if (ocrStatus === null) return 'unknown'
  if (ocrStatus.bundledAvailable) return 'bundled'
  if (ocrStatus.source === 'none') return 'lite-unbundled'
  return 'unknown'
}

/** Injected OCR form actions, state selector hook, optional diagnostic RPC, and localized translator. */
export type KnowledgeOcrSettingsProps = PropsLocale<typeof NS> & {
  /** Staged form actions bound to `localPdfOcr`. */
  readonly ocr: SettingsFormActions
  /** Selector hook over the projected OCR form state. */
  readonly useOcrSettings: SnapshotSelectorHook<OcrSettingsState>
  /** Optional Owner-only pre-save environment diagnostic RPC. */
  readonly inspectOcr?: (
    runtimeDirectory: string,
    modelDirectory: string,
    signal: AbortSignal,
  ) => Promise<KnowledgeOcrInspectionResult>
  /** Optional Owner-only query checking whether built-in desktop PP-OCRv5 runtime is available. */
  readonly fetchOcrStatus?: (signal: AbortSignal) => Promise<KnowledgeLocalPdfOcrStatus>
}

/**
 * Configure external CPU runtime and PP-OCRv5 model directories and run pre-save sandbox diagnostics.
 * @param props - Staged OCR form actions, state selector hook, optional diagnostic RPC, and localized strings.
 * @returns Settings card for local scanned PDF OCR directories and diagnostics.
 */
export function KnowledgeOcrSettings({
  ocr,
  useOcrSettings,
  inspectOcr,
  fetchOcrStatus,
  t,
}: KnowledgeOcrSettingsProps): React.JSX.Element {
  const state = useOcrSettings(snapshot => snapshot)
  const disabled = !state.writable || state.saving
  const [diagnosing, setDiagnosing] = useState(false)
  const [report, setReport] = useState<KnowledgeOcrInspectionResult | null>(null)
  const [diagnoseError, setDiagnoseError] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const sectionRef = useRef<HTMLElement | null>(null)
  const activeInspect = useRef<AbortController | undefined>(undefined)

  useDisabledSaveButtonHint({
    sectionRef,
    saveText: t('ocrSave'),
    savingText: t('ocrSaving'),
    readOnlyHint: t('ocrReadOnly'),
    invalidHint: t('settingsSaveInvalidHint'),
    cleanHint: t('settingsSaveCleanHint'),
    writable: state.writable,
    saving: state.saving,
    invalid: state.invalid,
    dirty: state.dirty,
    available: state.available,
  })

  useEffect(() => () => {
    activeInspect.current?.abort()
    activeInspect.current = undefined
  }, [])

  const {
    data: ocrStatus,
    loading: ocrStatusLoading,
    error: ocrStatusError,
    refresh: retryOcrStatus,
  } = useAbortableResource<KnowledgeLocalPdfOcrStatus | null>(
    signal => (fetchOcrStatus === undefined ? Promise.resolve(null) : fetchOcrStatus(signal)),
    [fetchOcrStatus, state.configured],
    {
      enabled: fetchOcrStatus !== undefined,
      initialData: null,
    },
  )

  const resetDiagnostics = (): void => {
    activeInspect.current?.abort()
    activeInspect.current = undefined
    setDiagnosing(false)
    setReport(null)
    setDiagnoseError(null)
  }

  const runtimeTrimmed = state.runtimeDirectory.text.trim()
  const modelTrimmed = state.modelDirectory.text.trim()
  const availability = resolveOcrRuntimeAvailability(state.configured, ocrStatus, ocrStatusError)
  const bundledReady = availability === 'bundled'
  const probeFailed = availability === 'probe-failed'
  const allowBundledDiagnose = bundledReady
    && runtimeTrimmed === ''
    && modelTrimmed === ''
    && !state.runtimeDirectory.invalid
    && !state.modelDirectory.invalid
  const canDiagnose = inspectOcr !== undefined
    && !diagnosing
    && (
      allowBundledDiagnose
      || (
        runtimeTrimmed !== ''
        && modelTrimmed !== ''
        && !state.runtimeDirectory.invalid
        && !state.modelDirectory.invalid
      )
    )

  const runDiagnostics = async (): Promise<void> => {
    if (inspectOcr === undefined || activeInspect.current !== undefined || !canDiagnose) return
    const controller = new AbortController()
    activeInspect.current = controller
    setDiagnosing(true)
    setReport(null)
    setDiagnoseError(null)
    try {
      const result = await inspectOcr(runtimeTrimmed, modelTrimmed, controller.signal)
      if (!controller.signal.aborted) setReport(result)
    } catch (error) {
      if (!controller.signal.aborted) {
        setDiagnoseError(formatKnowledgeError(error, t))
      }
    } finally {
      if (activeInspect.current === controller) {
        activeInspect.current = undefined
        setDiagnosing(false)
      }
    }
  }

  const badgeTone: TagTone = state.configured || bundledReady ? 'success' : probeFailed ? 'warning' : 'neutral'
  const dotState = state.configured || bundledReady ? 'done' : probeFailed ? 'warning' : 'idle'
  const badgeLabelKey: KnowledgeUiKey = state.configured
    ? 'ocrSettingsConfigured'
    : bundledReady
      ? 'ocrSettingsBundled'
      : probeFailed
        ? 'ocrSettingsProbeFailed'
        : 'ocrSettingsUnconfigured'

  const handleRuntimeEdit = useCallback((text: string): void => {
    resetDiagnostics()
    ocr.edit('runtimeDirectory', text)
  }, [ocr, resetDiagnostics])
  const handleRuntimeReset = useCallback((): void => {
    resetDiagnostics()
    ocr.resetField('runtimeDirectory')
  }, [ocr, resetDiagnostics])
  const handleModelEdit = useCallback((text: string): void => {
    resetDiagnostics()
    ocr.edit('modelDirectory', text)
  }, [ocr, resetDiagnostics])
  const handleModelReset = useCallback((): void => {
    resetDiagnostics()
    ocr.resetField('modelDirectory')
  }, [ocr, resetDiagnostics])
  const handleDiagnoseClick = useCallback((): void => {
    void runDiagnostics()
  }, [runDiagnostics])
  const handleDiscard = useCallback((): void => {
    resetDiagnostics()
    setAdvancedOpen(false)
    ocr.discard()
  }, [ocr, resetDiagnostics])
  const handleToggleAdvanced = useCallback((): void => {
    setAdvancedOpen(current => !current)
  }, [])

  const fieldsNode = (
    <div className={css.localFields}>
      <SettingsValueField
        id="knowledge-ocr-runtime-directory"
        label={t('ocrRuntimeDirectory')}
        hint={t('ocrRuntimeDirectoryHint')}
        placeholder={t('ocrRuntimeDirectoryExample')}
        overriddenLabel={t('ocrOverridden')}
        resetLabel={t('ocrReset')}
        invalidLabel={t('ocrInvalidDirectory')}
        disabled={disabled}
        {...state.runtimeDirectory}
        onEdit={handleRuntimeEdit}
        onReset={handleRuntimeReset}
      />
      <SettingsValueField
        id="knowledge-ocr-model-directory"
        label={t('ocrModelDirectory')}
        hint={t('ocrModelDirectoryHint')}
        placeholder={t('ocrModelDirectoryExample')}
        overriddenLabel={t('ocrOverridden')}
        resetLabel={t('ocrReset')}
        invalidLabel={t('ocrInvalidDirectory')}
        disabled={disabled}
        {...state.modelDirectory}
        onEdit={handleModelEdit}
        onReset={handleModelReset}
      />
    </div>
  )

  const diagnosticsNode = (
    <>
      {inspectOcr !== undefined && (
        <div className={css.actions}>
          <Button
            variant="outline"
            size="sm"
            disabled={!canDiagnose}
            title={!canDiagnose && !diagnosing ? t('ocrDiagnoseDisabledHint') : undefined}
            onClick={handleDiagnoseClick}
          >
            {t(diagnosing ? 'ocrDiagnosingButton' : 'ocrDiagnoseButton')}
          </Button>
        </div>
      )}
      {diagnoseError !== null && (
        <p role="alert" className={css.error}>{diagnoseError}</p>
      )}
      {report !== null && (
        <div className={css.diagnosticBlock}>
          <p role="status" className={report.ready ? css.hint : css.error}>
            {t(report.ready ? 'ocrDiagnoseReady' : 'ocrDiagnoseNotReady')}
          </p>
          {report.failureReason !== undefined && (
            <p className={css.error}>{t(FAILURE_REASON_LABEL[report.failureReason])}</p>
          )}
          <ul className={css.fileList} aria-label={t('ocrDiagnoseResults')}>
            {report.items.map(item => (
              <li key={`${item.kind}:${item.name}`}>
                <div className={css.checkRow}>
                  <code>{item.name}</code>
                  <Tag tone={CHECK_STATUS_TONE[item.status]} className={css.statusTag}>
                    {t(CHECK_STATUS_LABEL[item.status])}
                  </Tag>
                </div>
                <p className={css.hint}>
                  {[
                    t('ocrDiagnoseExpected', { expected: item.expected }),
                    ...(item.actual !== undefined ? [t('ocrDiagnoseActual', { actual: item.actual })] : []),
                  ].join(' · ')}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )

  const showOverrideFields = advancedOpen || state.dirty

  return (
    <section ref={sectionRef} className={css.card} aria-label={t('ocrSettingsTitle')}>
      <div className={css.cardHeader}>
        <h3>{t('ocrSettingsTitle')}</h3>
        {state.available && (
          <div role="status">
            <Tag tone={badgeTone} className={css.statusTag}>
              <span className={css.statusInner}>
                <StateDot state={dotState} size={8} />
                <span>{t(badgeLabelKey)}</span>
              </span>
            </Tag>
          </div>
        )}
      </div>
      <SettingsForm
        labels={{
          unavailable: t('ocrUnavailable'),
          readOnly: t('ocrReadOnly'),
          saveFailed: t('ocrSaveFailed'),
          save: t('ocrSave'),
          saving: t('ocrSaving'),
        }}
        state={state}
        onSave={ocr.save}
        onDiscard={handleDiscard}
      >
        <div className={css.formStack}>
          {ocrStatusError !== null && (
            <div className={css.actions}>
              <p role="alert" className={css.error}>
                {`${t('ocrStatusProbeFailed')} ${formatKnowledgeError(ocrStatusError, t)}`}
              </p>
              <Button variant="outline" size="sm" disabled={ocrStatusLoading} onClick={retryOcrStatus}>
                {t('retryStatus')}
              </Button>
            </div>
          )}
          {bundledReady ? (
            <>
              <p className={css.callout}>{t('ocrBundledHint')}</p>
              {diagnosticsNode}
              <div className={css.actions}>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={showOverrideFields}
                  onClick={handleToggleAdvanced}
                >
                  {t('ocrAdvancedOverrideToggle')}
                </Button>
              </div>
              {showOverrideFields && (
                <>
                  {fieldsNode}
                  {state.incomplete && <p className={css.error} role="status">{t('ocrIncomplete')}</p>}
                  {state.failed && (
                    <div className={css.actions}>
                      <Button variant="outline" size="sm" onClick={ocr.discard}>{t('ocrDiscard')}</Button>
                    </div>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              {availability === 'lite-unbundled' && (
                <p role="note" className={css.callout}>{t('ocrLiteUnbundledHint')}</p>
              )}
              {fieldsNode}
              {diagnosticsNode}
              {state.incomplete && <p className={css.error} role="status">{t('ocrIncomplete')}</p>}
              {state.failed && (
                <div className={css.actions}>
                  <Button variant="outline" size="sm" onClick={ocr.discard}>{t('ocrDiscard')}</Button>
                </div>
              )}
              <p className={availability === 'lite-unbundled' ? css.hint : css.callout}>
                {t('ocrHelpHint')}
              </p>
            </>
          )}
        </div>
      </SettingsForm>
    </section>
  )
}

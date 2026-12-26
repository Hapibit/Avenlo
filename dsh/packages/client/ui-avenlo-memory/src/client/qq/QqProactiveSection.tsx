import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { NumberField } from '../LifestyleFields.tsx'
import lifeCss from '../LifestylePanels.module.css'
import { translateQqErrorCode, type QqLocale } from './locales.ts'
import { createQqGatewayTranslator } from './locales/gateway.ts'
import { createQqProactiveTranslator, translateProactiveReason } from './locales/proactive.ts'
import type { QqCompanionUiRemote, QqProactiveReachoutStatus } from './qq-contract.ts'
import {
  PROACTIVE_MIN_INTERVAL_MAX,
  PROACTIVE_MIN_INTERVAL_MIN,
  PROACTIVE_RATE_MAX,
  PROACTIVE_RATE_MIN,
  PROACTIVE_THRESHOLD_MAX,
  PROACTIVE_THRESHOLD_MIN,
  type QqSettingsDraft,
} from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'
import proCss from './QqProactiveAndMemories.module.css'

const HOURS_24: readonly number[] = Array.from({ length: 24 }, (_, idx) => idx)

function SelectChevron(): React.JSX.Element {
  return (
    <svg
      className={proCss.selectChevron}
      width={12}
      height={12}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 4.5 6 7.5 9 4.5" />
    </svg>
  )
}

function sliderPercent(value: number, min: number, max: number): number {
  if (max <= min) return 0
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
}

/** Props accepted by `QqProactiveSection`. */
export interface QqProactiveSectionProps {
  readonly locale: QqLocale
  readonly remote?: QqCompanionUiRemote | undefined
  readonly draft: QqSettingsDraft
  readonly status?: QqProactiveReachoutStatus | undefined
  readonly disabled: boolean
  readonly fieldErrors: readonly (readonly [string, string])[]
  readonly onPatch: (patch: Partial<QqSettingsDraft>) => void
  readonly onStatusUpdated: (status: QqProactiveReachoutStatus) => void
}

/**
 * Render the scheduled QQ proactive reachout section inside Connection & Settings with live tension progress,
 * threshold/rate/interval/quiet-hour controls, direct reachout trigger, and owner nickname sync note.
 * @param props - Active locale, optional Remote bridge, settings draft, live telemetry, and callbacks.
 * @returns Flush hairline proactive reachout section element.
 */
export function QqProactiveSection(props: QqProactiveSectionProps): React.JSX.Element {
  const {
    locale,
    remote,
    draft,
    status,
    disabled,
    fieldErrors,
    onPatch,
    onStatusUpdated,
  } = props

  const copy = createQqProactiveTranslator(locale)
  const gatewayCopy = createQqGatewayTranslator(locale)
  const headingId = useId()
  const thresholdId = useId()
  const rateId = useId()
  const quietStartId = useId()
  const quietEndId = useId()

  const [triggering, setTriggering] = useState(false)
  const [receiptFeedback, setReceiptFeedback] = useState<{
    readonly tone: 'success' | 'warning'
    readonly text: string
  } | null>(null)
  const [triggerError, setTriggerError] = useState<string | null>(null)

  const triggeringRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const liveTension = typeof status?.tension === 'number' && Number.isFinite(status.tension)
    ? Math.max(0, status.tension)
    : 0
  const effectiveThreshold = Math.max(1, draft.proactiveThreshold)
  const clampedProgressValue = Math.min(liveTension, effectiveThreshold)
  const inQuietHours = status?.inQuietHours === true
  const statusTone = !draft.proactiveReachoutEnabled
    ? 'neutral'
    : inQuietHours
      ? 'warning'
      : 'success'
  const statusLabel = !draft.proactiveReachoutEnabled
    ? copy.statusDisabled
    : inQuietHours
      ? copy.statusQuietHours
      : copy.statusEnabled

  const handleEnabledChange = useCallback((proactiveReachoutEnabled: boolean) => {
    onPatch({ proactiveReachoutEnabled })
  }, [onPatch])

  const handleMinIntervalChange = useCallback((proactiveMinIntervalMinutes: number) => {
    onPatch({ proactiveMinIntervalMinutes: Math.round(proactiveMinIntervalMinutes) })
  }, [onPatch])

  const handleTriggerNow = useCallback((): void => {
    if (!remote || triggeringRef.current) return
    triggeringRef.current = true
    setTriggering(true)
    setTriggerError(null)
    void remote.triggerProactiveReachoutNow()
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          onStatusUpdated(res.value.status)
          if (res.value.sent) {
            setReceiptFeedback({
              tone: 'success',
              text: copy.sentReceipt(res.value.text),
            })
          } else {
            setReceiptFeedback({
              tone: 'warning',
              text: copy.skippedReceipt(translateProactiveReason(res.value.reason, locale)),
            })
          }
        } else {
          setReceiptFeedback(null)
          setTriggerError(translateQqErrorCode(res.message || res.code, locale))
        }
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return
        setReceiptFeedback(null)
        setTriggerError(translateQqErrorCode(err instanceof Error ? err.message : 'qq.err.proactive_trigger_failed', locale))
      })
      .finally(() => {
        triggeringRef.current = false
        if (mountedRef.current) setTriggering(false)
      })
  }, [copy, locale, onStatusUpdated, remote])

  const thresholdPct = sliderPercent(draft.proactiveThreshold, PROACTIVE_THRESHOLD_MIN, PROACTIVE_THRESHOLD_MAX)
  const ratePct = sliderPercent(draft.proactiveRate, PROACTIVE_RATE_MIN, PROACTIVE_RATE_MAX)
  const quietEqual = draft.proactiveQuietStartHour === draft.proactiveQuietEndHour
  const tensionRatio = effectiveThreshold > 0 ? Math.min(1, clampedProgressValue / effectiveThreshold) : 0
  const hasFieldErrors = fieldErrors.length > 0
  const [detailsOpen, setDetailsOpen] = useState(hasFieldErrors)
  const prevHasFieldErrorsRef = useRef(hasFieldErrors)
  useEffect(() => {
    if (hasFieldErrors && !prevHasFieldErrorsRef.current) setDetailsOpen(true)
    prevHasFieldErrorsRef.current = hasFieldErrors
  }, [hasFieldErrors])

  return (
    <div className={qqCss.sectionDivider} role="group" aria-labelledby={headingId}>
      <div className={proCss.proactiveHeader}>
        <h3 id={headingId} className={proCss.sectionHeading}>{copy.sectionTitle}</h3>
        <span className={proCss.proactiveHeaderMeta}>
          <span className={qqCss.statusReadout} data-tone={statusTone}>{statusLabel}</span>
          <span className={proCss.tensionNumbersGroup}>
            <span className={proCss.tensionLabel}>{copy.tensionLabel}</span>
            <span className={proCss.tensionNumbers}>{copy.tensionReadout(liveTension, effectiveThreshold)}</span>
          </span>
          <Switch
            label={copy.enableCheck}
            checked={draft.proactiveReachoutEnabled}
            disabled={disabled}
            onChange={handleEnabledChange}
          />
        </span>
      </div>

      <div
        className={proCss.tensionTrack}
        data-quiet={inQuietHours ? 'true' : undefined}
        data-disabled={!draft.proactiveReachoutEnabled ? 'true' : undefined}
      >
        <span
          aria-hidden="true"
          className={proCss.tensionFill}
          style={{ transform: `scaleX(${tensionRatio})` }}
        />
        <progress
          className={proCss.tensionProgress}
          value={clampedProgressValue}
          max={effectiveThreshold}
          data-quiet={inQuietHours ? 'true' : undefined}
          data-disabled={!draft.proactiveReachoutEnabled ? 'true' : undefined}
          aria-label={copy.tensionProgressAria}
          aria-valuetext={copy.tensionProgressText(liveTension, effectiveThreshold)}
        />
      </div>

      {remote && (
        <div className={proCss.proactiveActionRow}>
          <Button size="sm" variant="outline" disabled={disabled || triggering} onClick={handleTriggerNow}>
            {triggering ? copy.triggeringNowButton : copy.triggerNowButton}
          </Button>
        </div>
      )}

      <details
        className={qqCss.fold}
        open={detailsOpen}
        onToggle={(event) => { setDetailsOpen(event.currentTarget.open) }}
      >
        <summary>
          <span>{gatewayCopy.proactiveDetailsSummary}</span>
        </summary>
        <div className={qqCss.foldBody}>
          <div className={proCss.proactiveGrid}>
            <div className={proCss.sliderField}>
              <div className={proCss.sliderLabelRow}>
                <label htmlFor={thresholdId} className={proCss.sliderLabel}>{copy.thresholdLabel}</label>
                <span className={proCss.sliderValue}>{draft.proactiveThreshold}</span>
              </div>
              <input
                id={thresholdId}
                type="range"
                className={proCss.rangeInput}
                min={PROACTIVE_THRESHOLD_MIN}
                max={PROACTIVE_THRESHOLD_MAX}
                step={1}
                value={draft.proactiveThreshold}
                aria-valuetext={String(draft.proactiveThreshold)}
                disabled={disabled}
                style={{ '--slider-progress': `${thresholdPct}%` } as React.CSSProperties}
                onChange={(event) => {
                  const parsed = Number(event.currentTarget.value)
                  if (Number.isFinite(parsed)) onPatch({ proactiveThreshold: Math.round(parsed) })
                }}
              />
              <p className={proCss.fieldHint}>{copy.thresholdHint}</p>
            </div>

            <div className={proCss.sliderField}>
              <div className={proCss.sliderLabelRow}>
                <label htmlFor={rateId} className={proCss.sliderLabel}>{copy.rateLabel}</label>
                <span className={proCss.sliderValue}>{copy.rateValueText(draft.proactiveRate)}</span>
              </div>
              <input
                id={rateId}
                type="range"
                className={proCss.rangeInput}
                min={PROACTIVE_RATE_MIN}
                max={PROACTIVE_RATE_MAX}
                step={0.05}
                value={draft.proactiveRate}
                aria-valuetext={copy.rateValueText(draft.proactiveRate)}
                disabled={disabled}
                style={{ '--slider-progress': `${ratePct}%` } as React.CSSProperties}
                onChange={(event) => {
                  const parsed = Number(event.currentTarget.value)
                  if (Number.isFinite(parsed)) onPatch({ proactiveRate: Math.round(parsed * 100) / 100 })
                }}
              />
              <p className={proCss.fieldHint}>{copy.rateHint}</p>
            </div>

            <div className={proCss.minIntervalField}>
              <NumberField
                label={copy.minIntervalLabel}
                hint={copy.minIntervalHint}
                min={PROACTIVE_MIN_INTERVAL_MIN}
                max={PROACTIVE_MIN_INTERVAL_MAX}
                step={1}
                value={draft.proactiveMinIntervalMinutes}
                disabled={disabled}
                onChange={handleMinIntervalChange}
              />
            </div>

            <div className={proCss.quietField}>
              <span className={proCss.sliderLabel}>{copy.quietHoursLabel}</span>
              <div className={proCss.quietSelectRow}>
                <span className={proCss.selectWrap}>
                  <select
                    id={quietStartId}
                    className={proCss.nativeSelect}
                    aria-label={copy.quietStartAria}
                    value={String(draft.proactiveQuietStartHour)}
                    disabled={disabled}
                    onChange={(event) => {
                      const parsed = Number(event.currentTarget.value)
                      if (Number.isInteger(parsed)) onPatch({ proactiveQuietStartHour: parsed })
                    }}
                  >
                    {HOURS_24.map(hour => (
                      <option key={hour} value={String(hour)}>{copy.hourOptionLabel(hour)}</option>
                    ))}
                  </select>
                  <SelectChevron />
                </span>
                <span className={proCss.quietSep} aria-hidden="true">{copy.quietSeparator}</span>
                <span className={proCss.selectWrap}>
                  <select
                    id={quietEndId}
                    className={proCss.nativeSelect}
                    aria-label={copy.quietEndAria}
                    value={String(draft.proactiveQuietEndHour)}
                    disabled={disabled}
                    onChange={(event) => {
                      const parsed = Number(event.currentTarget.value)
                      if (Number.isInteger(parsed)) onPatch({ proactiveQuietEndHour: parsed })
                    }}
                  >
                    {HOURS_24.map(hour => (
                      <option key={hour} value={String(hour)}>{copy.hourOptionLabel(hour)}</option>
                    ))}
                  </select>
                  <SelectChevron />
                </span>
              </div>
              <p className={proCss.fieldHint}>{quietEqual ? copy.quietEqualHint : copy.quietRangeHint}</p>
            </div>
          </div>
          <p className={lifeCss.note}>{copy.ownerAddressSyncNote}</p>
        </div>
      </details>

      {fieldErrors.map(([key, code]) => (
        <p key={key} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
      ))}

      {receiptFeedback && (
        <p role="status" className={proCss.inlineReceipt} data-tone={receiptFeedback.tone}>
          {receiptFeedback.text}
        </p>
      )}
      {triggerError && (
        <p role="alert" className={qqCss.errorCallout}>{triggerError}</p>
      )}
    </div>
  )
}

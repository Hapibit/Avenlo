import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeChoices } from '../HomeCard.tsx'
import lifeCss from '../LifestylePanels.module.css'
import { translateQqErrorCode, type QqLocale } from './locales.ts'
import { createQqAgentWorkTranslator } from './locales/agent-work.ts'
import type {
  QqAgentSessionOption,
  QqCompanionUiRemote,
  QqOwnerAgentMode,
  QqOwnerAgentTaskState,
  QqOwnerAgentTaskStatus,
} from './qq-contract.ts'
import type { QqSettingsDraft } from './qq-ui-controller.ts'
import qqCss from './QqCompanionPane.module.css'
import proCss from './QqProactiveAndMemories.module.css'

const OWNER_AGENT_MODES: readonly QqOwnerAgentMode[] = ['off', 'explicit', 'auto']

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

function taskStatusTone(status: QqOwnerAgentTaskState): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'running': return 'info'
    case 'completed': return 'success'
    case 'cancelled':
    case 'timeout': return 'warning'
    case 'failed': return 'danger'
    default: return 'neutral'
  }
}

/** Props accepted by `QqAgentWorkSection`. */
export interface QqAgentWorkSectionProps {
  readonly locale: QqLocale
  readonly remote?: QqCompanionUiRemote | undefined
  readonly draft: QqSettingsDraft
  readonly task?: QqOwnerAgentTaskStatus | undefined
  readonly availableSessions: readonly QqAgentSessionOption[]
  readonly disabled: boolean
  readonly fieldErrors: readonly (readonly [string, string])[]
  readonly onPatch: (patch: Partial<QqSettingsDraft>) => void
  readonly onTaskUpdated: (task: QqOwnerAgentTaskStatus) => void
}

/**
 * Render owner-only QQ-to-Desktop Agent remote task trigger settings, target desktop session selector,
 * live task status with direct cancellation button, and explicit safety boundary note.
 * @param props - Active locale, optional Remote bridge, settings draft, live task snapshot, and callbacks.
 * @returns Flush hairline remote task section element.
 */
export function QqAgentWorkSection(props: QqAgentWorkSectionProps): React.JSX.Element {
  const {
    locale,
    remote,
    draft,
    task,
    availableSessions,
    disabled,
    fieldErrors,
    onPatch,
    onTaskUpdated,
  } = props

  const copy = createQqAgentWorkTranslator(locale)
  const headingId = useId()
  const sessionSelectId = useId()
  const [cancelling, setCancelling] = useState(false)
  const [cancelFeedback, setCancelFeedback] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const cancellingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const currentTask: QqOwnerAgentTaskStatus = task ?? { status: 'idle' }
  const isRunning = currentTask.status === 'running'
  const shouldAutoOpen = draft.ownerAgentMode !== 'off'
    || currentTask.status === 'running'
    || currentTask.status === 'failed'
    || fieldErrors.length > 0
  const [detailsOpen, setDetailsOpen] = useState(shouldAutoOpen)

  useEffect(() => {
    if (shouldAutoOpen) setDetailsOpen(true)
  }, [shouldAutoOpen])

  const selectedSessionValue = draft.ownerAgentSessionId ?? ''
  const hasSavedMissingSession = Boolean(
    selectedSessionValue && !availableSessions.some(item => item.id === selectedSessionValue),
  )

  const handleModeChange = useCallback((ownerAgentMode: QqOwnerAgentMode) => {
    onPatch({ ownerAgentMode })
  }, [onPatch])

  const handleCancelTask = useCallback((): void => {
    if (!remote || cancellingRef.current) return
    cancellingRef.current = true
    setCancelling(true)
    setCancelFeedback(null)
    setCancelError(null)
    void remote.cancelOwnerAgentTask()
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          onTaskUpdated(res.value.task)
          setCancelFeedback(res.value.cancelled ? copy.cancelledFeedback : copy.alreadyIdleFeedback)
        } else {
          setCancelError(translateQqErrorCode(res.message || res.code, locale))
        }
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return
        setCancelError(
          translateQqErrorCode(err instanceof Error ? err.message : 'qq.err.owner_agent_cancel_failed', locale),
        )
      })
      .finally(() => {
        cancellingRef.current = false
        if (mountedRef.current) setCancelling(false)
      })
  }, [copy.alreadyIdleFeedback, copy.cancelledFeedback, locale, onTaskUpdated, remote])

  return (
    <div className={qqCss.sectionDivider} role="group" aria-labelledby={headingId}>
      <details
        className={qqCss.fold}
        open={detailsOpen}
        onToggle={(event) => { setDetailsOpen(event.currentTarget.open) }}
      >
        <summary>
          <span id={headingId} className={qqCss.foldTitleText}>{copy.sectionTitle}</span>
          <span className={qqCss.foldMetaRow}>
            <span>{copy.modeChoice(draft.ownerAgentMode)}</span>
            {!(draft.ownerAgentMode === 'off' && currentTask.status === 'idle') && (
              <span className={qqCss.statusReadout} data-tone={taskStatusTone(currentTask.status)}>
                {copy.taskStateLabel(currentTask.status)}
              </span>
            )}
          </span>
        </summary>
        <div className={qqCss.foldBody}>
          <p className={lifeCss.note}>{copy.sectionSubtitle}</p>

          <HomeChoices<QqOwnerAgentMode>
            label={copy.modeGroupLabel}
            hint={copy.modeGroupHint}
            value={draft.ownerAgentMode}
            items={OWNER_AGENT_MODES.map(value => ({ value, label: copy.modeChoice(value) }))}
            disabled={disabled}
            onChange={handleModeChange}
          />

          <div className={qqCss.agentWorkField}>
            <label htmlFor={sessionSelectId} className={proCss.sliderLabel}>{copy.targetSessionLabel}</label>
            <span className={proCss.selectWrap}>
              <select
                id={sessionSelectId}
                className={`${proCss.nativeSelect} ${qqCss.agentWorkSelect}`}
                aria-label={copy.targetSessionAria}
                value={selectedSessionValue}
                disabled={disabled}
                onChange={(event) => {
                  const raw = event.currentTarget.value.trim()
                  onPatch({ ownerAgentSessionId: raw ? raw : null })
                }}
              >
                <option value="">{copy.autoSelectSessionOption}</option>
                {availableSessions.map(item => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
                {hasSavedMissingSession && (
                  <option value={selectedSessionValue}>{copy.missingSavedSessionOption(selectedSessionValue)}</option>
                )}
              </select>
              <SelectChevron />
            </span>
          </div>

          <div className={qqCss.agentWorkStatusRow}>
            <div className={qqCss.agentWorkStatusMeta}>
              <span className={qqCss.statusReadout} data-tone={taskStatusTone(currentTask.status)}>
                {copy.taskStatusReadout(currentTask.status)}
              </span>
              {currentTask.summary && (
                <span className={lifeCss.note}>{copy.taskSummaryText(currentTask.summary)}</span>
              )}
            </div>
            {isRunning && remote && (
              <Button
                size="sm"
                variant="outline"
                disabled={cancelling}
                onClick={handleCancelTask}
              >
                {cancelling ? copy.cancellingButton : copy.cancelTaskButton}
              </Button>
            )}
          </div>

          <p className={lifeCss.note}>{copy.securityNote}</p>
        </div>
      </details>

      {fieldErrors.map(([key, code]) => (
        <p key={key} className={qqCss.fieldError}>{translateQqErrorCode(code, locale)}</p>
      ))}
      {cancelFeedback && (
        <p role="status" className={lifeCss.feedback}>{cancelFeedback}</p>
      )}
      {cancelError && (
        <p role="alert" className={qqCss.errorCallout}>{cancelError}</p>
      )}
    </div>
  )
}

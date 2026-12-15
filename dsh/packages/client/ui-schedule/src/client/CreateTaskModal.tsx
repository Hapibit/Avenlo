/** Visual creation modal for Host-wide automation tasks. */
import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import clsx from 'clsx'
import { Button, Modal, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type {
  ScheduleCatalogEntry, ScheduleRemoteCreateRequest, ScheduleRemoteCreateResult,
} from '@deepseek-ai/dsh-schedule/client'
import { parseCronExpression } from './task-cron.ts'
import type { TaskManagerKey } from './task-manager-locales.ts'
import css from './TaskManagerPage.module.css'

type FrequencyPreset = 'daily' | 'weekly' | 'cron'
type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7

const WEEKDAYS: readonly Weekday[] = [1, 2, 3, 4, 5, 6, 7]
const WEEKDAY_KEYS: Record<Weekday, TaskManagerKey> = {
  1: 'frequency.weekday.1',
  2: 'frequency.weekday.2',
  3: 'frequency.weekday.3',
  4: 'frequency.weekday.4',
  5: 'frequency.weekday.5',
  6: 'frequency.weekday.6',
  7: 'frequency.weekday.7',
}
const DEFAULT_TIME = '09:00'
const DEFAULT_CRON = '0 9 * * 1-5'
const MAX_TITLE_LENGTH = 120
const FALLBACK_ZONE = 'UTC'

function resolvedSystemZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (typeof zone === 'string' && zone.trim().length > 0) return zone
  } catch {
    // Fall back to UTC when host timezone lookup is unavailable.
  }
  return FALLBACK_ZONE
}

function normalizeTimeWithSeconds(value: string): string | undefined {
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return `${value}:00`
  if (/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)) return value
  return undefined
}

function mapCreateError(code: string): TaskManagerKey {
  switch (code) {
    case 'invalid_prompt': return 'rule.invalidPrompt'
    case 'invalid_rule': return 'rule.cronInvalid'
    case 'invalid_time_zone': return 'timing.invalidZone'
    case 'not_future': return 'timing.notFuture'
    case 'subagent_session': return 'timing.subagentSession'
    default: return 'create.failed'
  }
}

/** Props for the visual automation-task creation dialog. */
export interface CreateTaskModalProps {
  readonly open: boolean
  readonly workspaces: readonly WorkspaceView[]
  readonly onClose: () => void
  readonly onCreateTask: (request: ScheduleRemoteCreateRequest) => Promise<RemoteResult<ScheduleRemoteCreateResult>>
  readonly onCreated?: (entry: ScheduleCatalogEntry) => void
  readonly t: PropsLocale<'schedule.manager'>['t']
}

/**
 * Clean macOS-aligned modal form for creating a scheduled automation task
 * without leaving the Automation tasks page.
 * @param props - visibility, workspace options, submit handler, and locale translator.
 * @returns Modal dialog with title, prompt, frequency presets, and workspace selector.
 */
export function CreateTaskModal({
  open, workspaces, onClose, onCreateTask, onCreated, t,
}: CreateTaskModalProps): ReactNode {
  const formId = useId()
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [preset, setPreset] = useState<FrequencyPreset>('daily')
  const [time, setTime] = useState(DEFAULT_TIME)
  const [weekdays, setWeekdays] = useState<readonly Weekday[]>([1])
  const [cron, setCron] = useState(DEFAULT_CRON)
  const [workspaceId, setWorkspaceId] = useState<string>(() => workspaces[0]?.workspaceId ?? '')
  const [submitting, setSubmitting] = useState(false)
  const [errorKey, setErrorKey] = useState<TaskManagerKey | null>(null)
  const mounted = useRef(true)
  const wasOpen = useRef(false)
  const latestWorkspaces = useRef(workspaces)
  latestWorkspaces.current = workspaces

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const previouslyOpen = wasOpen.current
    wasOpen.current = open
    if (!open || previouslyOpen) return
    setTitle('')
    setPrompt('')
    setPreset('daily')
    setTime(DEFAULT_TIME)
    setWeekdays([1])
    setCron(DEFAULT_CRON)
    setWorkspaceId(latestWorkspaces.current[0]?.workspaceId ?? '')
    setSubmitting(false)
    setErrorKey(null)
  }, [open])

  const toggleWeekday = (day: Weekday): void => {
    setWeekdays((current) => {
      if (current.length === 1 && current.includes(day)) return current
      return current.includes(day)
        ? current.filter(item => item !== day)
        : WEEKDAYS.filter(item => item === day || current.includes(item))
    })
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (submitting) return
    const trimmedTitle = title.trim()
    if (trimmedTitle.length === 0 || trimmedTitle.length > MAX_TITLE_LENGTH) {
      setErrorKey('rule.invalidTitle')
      return
    }
    const trimmedPrompt = prompt.trim()
    if (trimmedPrompt.length === 0) {
      setErrorKey('rule.invalidPrompt')
      return
    }
    const timeZone = resolvedSystemZone()
    let request: ScheduleRemoteCreateRequest
    if (preset === 'daily') {
      const normalizedTime = normalizeTimeWithSeconds(time)
      if (normalizedTime === undefined) {
        setErrorKey('timing.invalid')
        return
      }
      request = {
        title: trimmedTitle,
        prompt: trimmedPrompt,
        daily: { time: normalizedTime, time_zone: timeZone },
      }
    } else if (preset === 'weekly') {
      const normalizedTime = normalizeTimeWithSeconds(time)
      if (normalizedTime === undefined || weekdays.length === 0) {
        setErrorKey('timing.invalid')
        return
      }
      request = {
        title: trimmedTitle,
        prompt: trimmedPrompt,
        weekly: { time: normalizedTime, time_zone: timeZone, weekdays: [...weekdays] },
      }
    } else {
      const trimmedCron = cron.trim()
      if (parseCronExpression(trimmedCron) === undefined) {
        setErrorKey('rule.cronInvalid')
        return
      }
      request = {
        title: trimmedTitle,
        prompt: trimmedPrompt,
        cron: { expression: trimmedCron, time_zone: timeZone },
      }
    }
    if (workspaceId !== '') {
      request = { ...request, workspaceId: workspaceId as WorkspaceView['workspaceId'] }
    }
    setSubmitting(true)
    setErrorKey(null)
    try {
      const result = await onCreateTask(request)
      if (!mounted.current) return
      setSubmitting(false)
      if (!result.ok) {
        setErrorKey('create.failed')
        return
      }
      if (!result.value.created) {
        setErrorKey(mapCreateError(result.value.code))
        return
      }
      onCreated?.(result.value.entry)
      onClose()
    } catch {
      if (!mounted.current) return
      setSubmitting(false)
      setErrorKey('create.failed')
    }
  }

  return (
    <Modal
      className={css.createDialog as string}
      contentClassName={css.createContent as string}
      open={open}
      title={t('create.title')}
      description={t('create.description')}
      closeLabel={t('create.close')}
      onClose={() => { if (!submitting) onClose() }}
      footer={(
        <div className={css.createActions}>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            {t('create.cancel')}
          </Button>
          <Button type="submit" form={formId} variant="primary" disabled={submitting}>
            {t(submitting ? 'create.submitting' : 'create.submit')}
          </Button>
        </div>
      )}
    >
      <form id={formId} className={css.createForm} onSubmit={(event) => { void handleSubmit(event) }}>
        <div className={css.createField}>
          <label className={css.createLabel} htmlFor={`${formId}-title`}>{t('create.name')}</label>
          <input
            id={`${formId}-title`}
            type="text"
            className={css.createInput}
            maxLength={MAX_TITLE_LENGTH}
            disabled={submitting}
            placeholder={t('create.namePlaceholder')}
            value={title}
            onChange={(event) => {
              setTitle(event.target.value)
              if (errorKey === 'rule.invalidTitle') setErrorKey(null)
            }}
          />
        </div>
        <div className={css.createField}>
          <label className={css.createLabel} htmlFor={`${formId}-prompt`}>{t('create.prompt')}</label>
          <textarea
            id={`${formId}-prompt`}
            className={css.createTextarea}
            rows={3}
            disabled={submitting}
            placeholder={t('create.promptPlaceholder')}
            value={prompt}
            onChange={(event) => {
              setPrompt(event.target.value)
              if (errorKey === 'rule.invalidPrompt') setErrorKey(null)
            }}
          />
        </div>
        <div className={css.createField}>
          <span className={css.createLabel} id={`${formId}-preset`}>{t('create.frequency')}</span>
          <div className={css.createPresetGroup} role="group" aria-labelledby={`${formId}-preset`}>
            {(['daily', 'weekly', 'cron'] as const).map(choice => (
              <button
                key={choice}
                type="button"
                className={clsx(css.createPresetButton, preset === choice && css.createPresetActive)}
                aria-pressed={preset === choice}
                disabled={submitting}
                onClick={() => {
                  setPreset(choice)
                  setErrorKey(null)
                }}
              >
                {t(`create.preset.${choice}`)}
              </button>
            ))}
          </div>
        </div>
        {(preset === 'daily' || preset === 'weekly') && (
          <div className={css.createField}>
            <label className={css.createLabel} htmlFor={`${formId}-time`}>{t('create.time')}</label>
            <input
              id={`${formId}-time`}
              type="time"
              className={css.createInput}
              disabled={submitting}
              value={time}
              onChange={(event) => {
                setTime(event.target.value)
                if (errorKey === 'timing.invalid') setErrorKey(null)
              }}
            />
          </div>
        )}
        {preset === 'weekly' && (
          <div className={css.createField}>
            <span className={css.createLabel} id={`${formId}-weekdays`}>{t('create.weekdays')}</span>
            <div className={css.createWeekdays} role="group" aria-labelledby={`${formId}-weekdays`}>
              {WEEKDAYS.map((day) => {
                const selected = weekdays.includes(day)
                return (
                  <Pill
                    key={day}
                    active={selected}
                    disabled={submitting}
                    aria-pressed={selected}
                    onClick={() => { toggleWeekday(day) }}
                  >
                    {t(WEEKDAY_KEYS[day])}
                  </Pill>
                )
              })}
            </div>
          </div>
        )}
        {preset === 'cron' && (
          <div className={css.createField}>
            <label className={css.createLabel} htmlFor={`${formId}-cron`}>{t('create.cron')}</label>
            <input
              id={`${formId}-cron`}
              type="text"
              className={css.createInput}
              spellCheck={false}
              autoComplete="off"
              disabled={submitting}
              placeholder={t('create.cronPlaceholder')}
              value={cron}
              onChange={(event) => {
                setCron(event.target.value)
                if (errorKey === 'rule.cronInvalid') setErrorKey(null)
              }}
            />
          </div>
        )}
        <div className={css.createField}>
          <label className={css.createLabel} htmlFor={`${formId}-workspace`}>{t('create.workspace')}</label>
          <select
            id={`${formId}-workspace`}
            className={css.createSelect}
            disabled={submitting}
            value={workspaceId}
            onChange={(event) => { setWorkspaceId(event.target.value) }}
          >
            {workspaces.length === 0 && (
              <option value="">{t('create.workspaceDefault')}</option>
            )}
            {workspaces.map(workspace => (
              <option key={workspace.workspaceId} value={workspace.workspaceId}>
                {workspaceDisplayTitle(workspace.title, t('create.workspaceDefault')) || workspace.path}
              </option>
            ))}
          </select>
        </div>
        {errorKey !== null && (
          <p className={css.createError} role="alert">{t(errorKey)}</p>
        )}
      </form>
    </Modal>
  )
}

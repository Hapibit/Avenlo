/** 搭子生活面板：管理日记/复盘、承诺、共同里程碑与生活/自动安排设置。 */
import { useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BodyOverview, LifeCommand, LifeOverview, LifeSettings } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard, HomeField } from './HomeCard.tsx'
import {
  deriveLifeMilestones,
  formatFriendlySessionLabel,
  localDay,
  reviewDay,
  reviewKeys,
  shortSessionTag,
  type Generation,
  type LifestylePanelsProps,
  type Run,
  type Translate,
} from './lifestyle-helpers.ts'
import { NumberField, TextArea, TextField } from './LifestyleFields.tsx'
import {
  buildCompanionJournalFilename,
  exportCompanionJournalToMarkdown,
  hasExportableCompanionJournal,
  type CompanionJournalExportLabels,
} from './companion-diary-export.ts'
import { downloadTextFile } from './ui-helpers.ts'
import type { CompanionRelationshipMilestone, CompanionRootSessionOption } from './types.ts'
import css from './LifestylePanels.module.css'
import heroCss from './CompanionLifeHero.module.css'
import homeCss from './MemoryEntry.module.css'

type DiaryDraft = {
  date: string
  text: string
  moodLabel: string
  original?: { id: string; text: string; date: string; moodLabel: string }
}
type ReviewDraft = { period: 'daily' | 'weekly' | 'monthly'; date: string; text: string }

/**
 * 渲染搭子日记与复盘、承诺管理、共同里程碑和生活及自动安排设置卡片。
 * @param props - 生活/身体快照、里程碑、会话候选、操作队列与宿主提交回调。
 * @returns 生活子页面容器；当 `life` 尚未就绪时返回 `null`。
 */
export function LifePane({
  life,
  body,
  milestones,
  t,
  disabled,
  canGenerate,
  active,
  run,
  onLife,
  onConfigureAutoSchedule,
  onGenerate,
  currentDay,
  removeLifeHistory,
  actionSessionId,
  sessionOptions,
}: {
  currentDay?: string | undefined
  actionSessionId?: string | undefined
  sessionOptions?: readonly CompanionRootSessionOption[] | undefined
  life: LifeOverview | undefined
  body?: BodyOverview | undefined
  milestones?: readonly CompanionRelationshipMilestone[] | undefined
  t: Translate
  disabled: boolean
  canGenerate: boolean
  active: boolean
  run: Run
  onLife: LifestylePanelsProps['onLife']
  onConfigureAutoSchedule: LifestylePanelsProps['onConfigureAutoSchedule']
  onGenerate: LifestylePanelsProps['onGenerate']
  removeLifeHistory: LifestylePanelsProps['removeLifeHistory']
}) {
  const [settingsDraft, setSettingsDraft] = useState<Partial<LifeSettings>>({})
  const [autoDraft, setAutoDraft] = useState<{ enabled?: boolean; sessionId?: string }>({})
  const autoControlId = useId()
  const [date, setDate] = useState(() => currentDay ?? localDay())
  const [diary, setDiary] = useState<DiaryDraft | null>(null)
  const [review, setReview] = useState<ReviewDraft | null>(null)
  const [promiseText, setPromiseText] = useState(''), [promiseDue, setPromiseDue] = useState('')
  const [remove, setRemove] = useState<{ id: string; text: string } | null>(null)
  const [removeHistory, setRemoveHistory] = useState<Parameters<NonNullable<LifestylePanelsProps['removeLifeHistory']>>[0] | null>(null)
  const [exportNotice, setExportNotice] = useState<{ kind: 'done' | 'error'; text: string } | null>(null)
  const previousDay = useRef(currentDay ?? localDay())
  useEffect(() => {
    if (currentDay && previousDay.current !== currentDay) {
      const previous = previousDay.current
      setDate(selected => selected === previous ? currentDay : selected)
      previousDay.current = currentDay
    }
  }, [currentDay])
  if (!life) return null
  const settings = { ...life.settings, ...settingsDraft }
  const edit = <K extends keyof LifeSettings>(key: K, value: LifeSettings[K]) => {
    setSettingsDraft(previous => ({ ...previous, [key]: value }))
  }
  const generationDisabled = disabled || !canGenerate || !date
  const generate = (kind: Generation) => { const request = onGenerate; if (request) run(signal => request(kind, date, signal), true) }
  const hasScheduler = onConfigureAutoSchedule !== undefined
  const committedAutoEnabled = hasScheduler
    ? life.settings.autoScheduleEnabled !== false
    : life.settings.autoScheduleEnabled === true
  const resolvedMilestones = milestones ?? deriveLifeMilestones(life, body, t)
  const achievedMilestoneCount = resolvedMilestones.filter(item => item.achieved).length
  const hasExportableJournal = hasExportableCompanionJournal(life, milestones)
  const exportJournal = (): void => {
    if (!hasExportableJournal) return
    setExportNotice(null)
    try {
      const labels: CompanionJournalExportLabels = {
        title: t('lifeJournalTitle'),
        exportedAt: t('lifeJournalExportedAt'),
        empty: t('lifeJournalEmpty'),
        diariesSection: t('lifeJournalDiariesSection'),
        reviewsSection: t('lifeJournalReviewsSection'),
        promisesSection: t('lifeJournalPromisesSection'),
        milestonesSection: t('lifeJournalMilestonesSection'),
        manual: t('lifeManual'),
        due: t('lifeJournalDue'),
        reviewPeriods: {
          daily: t('lifeDaily'),
          weekly: t('lifeWeekly'),
          monthly: t('lifeMonthly'),
        },
        promiseStatuses: {
          pending: t('lifePending'),
          done: t('lifeDone'),
          missed: t('lifeMissed'),
        },
      }
      const markdown = exportCompanionJournalToMarkdown(life, {
        milestones: resolvedMilestones,
        labels,
      })
      downloadTextFile(buildCompanionJournalFilename(), markdown, 'text/markdown;charset=utf-8')
      setExportNotice({ kind: 'done', text: t('lifeExportJournalDone') })
    } catch {
      setExportNotice({ kind: 'error', text: t('lifeExportJournalFailed') })
    }
  }
  const committedEnabled = committedAutoEnabled
  const rawCommittedSession = life.settings.autoScheduleSessionId
  const committedSessionId = typeof rawCommittedSession === 'string' && rawCommittedSession.trim().length > 0
    ? rawCommittedSession.trim()
    : ''
  const autoEnabled = autoDraft.enabled ?? committedEnabled
  const selectedSessionId = autoDraft.sessionId ?? committedSessionId
  const autoDirty = autoEnabled !== committedEnabled
    || (autoEnabled && selectedSessionId !== committedSessionId)
  const toggleId = `${autoControlId}-auto-schedule-enabled`
  const selectId = `${autoControlId}-auto-schedule-session`
  const seenIds = new Set<string>()
  const rawCandidates: { id: string; label: string }[] = []
  const shortTemplate = t('lifeAutoScheduleShortSession')
  const addCandidate = (id: string | undefined, label: string): void => {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (trimmed.length === 0 || seenIds.has(trimmed)) return
    seenIds.add(trimmed)
    rawCandidates.push({ id: trimmed, label })
  }
  for (const item of sessionOptions ?? []) {
    if (item.live !== false) {
      addCandidate(item.id, formatFriendlySessionLabel(item.id, item.label, shortTemplate))
    }
  }
  const trimmedAction = typeof actionSessionId === 'string' ? actionSessionId.trim() : ''
  const actionIsLive = trimmedAction.length > 0
    && sessionOptions?.find(opt => opt.id.trim() === trimmedAction)?.live !== false
  if (actionIsLive) {
    addCandidate(trimmedAction, t('lifeAutoScheduleCurrentSession').replace('{id}', () => shortSessionTag(trimmedAction)))
  }
  if (committedSessionId.length > 0) {
    addCandidate(committedSessionId, t('lifeAutoScheduleBoundSession').replace('{id}', () => shortSessionTag(committedSessionId)))
  }
  const labelCounts = new Map<string, number>()
  for (const item of rawCandidates) {
    labelCounts.set(item.label, (labelCounts.get(item.label) ?? 0) + 1)
  }
  const candidateSessions: CompanionRootSessionOption[] = rawCandidates.map(item => (
    (labelCounts.get(item.label) ?? 0) > 1
      ? { id: item.id, label: `${item.label} · #${shortSessionTag(item.id)}` }
      : item
  ))
  return <div className={css.pane}>
    <HomeCard
      title={t('lifeDiaryReview')}
      extra={<>
        <Tag tone="info">
          {t('lifeDiaryReviewCount')
            .replace('{diary}', () => String(life.diary.length))
            .replace('{reviews}', () => String(life.reviews.length))}
        </Tag>
        <Button
          size="sm"
          variant="outline"
          className={css.compactAction}
          title={t('lifeExportJournalHint')}
          disabled={!hasExportableJournal}
          onClick={exportJournal}
        >
          {t('lifeExportJournal')}
        </Button>
      </>}
    >
      {exportNotice !== null && (
        <p
          className={exportNotice.kind === 'error' ? css.alertText : css.feedback}
          role={exportNotice.kind === 'error' ? 'alert' : 'status'}
        >
          {exportNotice.text}
        </p>
      )}
      <div className={css.diaryToolbar}>
        <div className={css.diaryDate}><TextField label={t('lifeDate')} type="date" value={date} disabled={disabled} onChange={setDate} /></div>
        <div className={css.toolbarActions}>
          {onGenerate && <Button variant="primary" disabled={generationDisabled || !settings.diaryEnabled} onClick={() => { generate('diary') }}>{t('lifeGenerateDiary')}</Button>}
          {onGenerate && ([['daily', 'lifeDaily'], ['weekly', 'lifeWeekly'], ['monthly', 'lifeMonthly']] as const).map(([kind, label]) =>
            <Button key={kind} variant="outline" disabled={generationDisabled || !settings.reviewEnabled} onClick={() => { generate(kind) }}>{t(label)}</Button>)}
        </div>
      </div>
      <div className={css.manualRow}>
        <div className={css.quietActions}>
          <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled || !date} onClick={() => { setDiary({ date, text: '', moodLabel: '' }) }}>{t('lifeManualDiary')}</Button>
          <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled || !date} onClick={() => { setReview({ period: 'daily', date, text: '' }) }}>{t('lifeManualReview')}</Button>
        </div>
      </div>
      {onGenerate && !canGenerate && <p className={css.inlineHint}>{t('lifeChooseSession')}</p>}
      {diary && <div className={css.editor}>
        <div className={css.editorGrid}>
          <TextField label={t('lifeDiaryDate')} type="date" value={diary.date} disabled={disabled} onChange={(value) => { setDiary({ ...diary, date: value }) }} />
          <TextField label={t('lifeDiaryMood')} value={diary.moodLabel} disabled={disabled} onChange={(value) => { setDiary({ ...diary, moodLabel: value }) }} />
        </div>
        <TextArea label={t('lifeDiaryText')} value={diary.text} disabled={disabled} onChange={(value) => { setDiary({ ...diary, text: value }) }} />
        <div className={css.editorActions}>
          <Button variant="primary" disabled={disabled || !diary.date || !diary.text.trim()} onClick={() => {
            const command: LifeCommand = diary.original
              ? { kind: 'diary-edit', id: diary.original.id, expectedText: diary.original.text, expectedDate: diary.original.date, expectedMoodLabel: diary.original.moodLabel, date: diary.date, text: diary.text.trim(), moodLabel: diary.moodLabel }
              : { kind: 'diary', date: diary.date, text: diary.text.trim(), moodLabel: diary.moodLabel }
            run(signal => onLife(command, signal), false, () => { setDiary(null) })
          }}>{t('lifeSaveDiary')}</Button>
          <Button variant="outline" disabled={disabled} onClick={() => { setDiary(null) }}>{t('lifeCancel')}</Button>
        </div>
      </div>}
      {life.diary.length === 0
        ? <div className={css.emptyState}><p className={css.emptyTitle}>{t('lifeDiaryEmpty')}</p></div>
        : <ol className={`${css.timeline} ${heroCss.timelineCardList}`}>{life.diary.map(entry => <li key={entry.id} className={`${css.timelineItem} ${heroCss.timelineCardNode}`}>
          <article className={heroCss.timelineCard}>
            <div className={`${css.timelineMeta} ${heroCss.timelineCardHeader}`}>
              <small className={heroCss.timelineCardStamp}>{entry.date}{entry.moodLabel && ` · ${entry.moodLabel}`}{(entry.source === 'manual' || entry.source === 'owner-ui') && ` · ${t('lifeManual')}`}</small>
              <div className={heroCss.timelineCardActions}>
                <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={() => { setDiary({ date: entry.date, text: entry.text, moodLabel: entry.moodLabel, original: { id: entry.id, text: entry.text, date: entry.date, moodLabel: entry.moodLabel } }) }}>{t('lifeEditDiary')}</Button>
                {removeLifeHistory !== undefined && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
                  const { id, date, text, moodLabel, createdAt } = entry
                  setRemoveHistory({ kind: 'diary', entry: { id, date, text, moodLabel, createdAt } })
                }}>{t('lifeRemoveDiary')}</Button>}
              </div>
            </div>
            <p className={`${css.entryText} ${heroCss.timelineCardBody}`}>{entry.text}</p>
          </article>
        </li>)}</ol>}
      <div className={css.sectionHead}><h3>{t('lifeRecentReviews')}</h3></div>
      {review && <div className={css.editor}>
        <div className={css.editorGrid}>
          <HomeField label={t('lifeReviewKind')}><select className={homeCss.selectInput} aria-label={t('lifeReviewKind')} value={review.period} disabled={disabled}
            onChange={(event) => { setReview({ ...review, period: event.currentTarget.value as ReviewDraft['period'] }) }}>
            {(Object.keys(reviewKeys) as ReviewDraft['period'][]).map(period => <option key={period} value={period}>{t(reviewKeys[period])}</option>)}</select></HomeField>
          <TextField label={t('lifeReviewDate')} type="date" value={review.date} disabled={disabled} onChange={(value) => { setReview({ ...review, date: value }) }} />
        </div>
        <TextArea label={t('lifeReviewText')} value={review.text} disabled={disabled} onChange={(value) => { setReview({ ...review, text: value }) }} />
        <div className={css.editorActions}>
          <Button variant="primary" disabled={disabled || !review.date || !review.text.trim()} onClick={() => { run(signal => onLife({ kind: 'review', period: review.period, date: review.date, text: review.text.trim() }, signal), false, () => { setReview(null) }) }}>{t('lifeSaveReview')}</Button>
          <Button variant="outline" disabled={disabled} onClick={() => { setReview(null) }}>{t('lifeCancel')}</Button>
        </div>
      </div>}
      {life.reviews.length === 0
        ? <p className={css.emptyLine}>{t('lifeReviewEmpty')}</p>
        : <ol className={css.reviewList}>{life.reviews.map(item => <li key={`${item.kind}-${item.key}`}>
          <article>
            <div className={css.reviewMeta}>
              <Tag tone="neutral">{t(reviewKeys[item.kind])}</Tag><small className={css.reviewKey}>{item.key}</small>
              <div className={css.reviewActions}>
                <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={() => { setReview({ period: item.kind, date: reviewDay(item.kind, item.key, date), text: item.text }) }}>{t('lifeEditReview')}</Button>
                {removeLifeHistory !== undefined && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
                  const { kind, key, text, createdAt } = item
                  setRemoveHistory({ kind: 'review', entry: { kind, key, text, createdAt } })
                }}>{t('lifeRemoveReview')}</Button>}
              </div>
            </div>
            <p className={css.entryText}>{item.text}</p>
          </article>
        </li>)}</ol>}
      <Modal open={removeHistory !== null && active} title={t(removeHistory?.kind === 'diary' ? 'lifeRemoveDiary' : 'lifeRemoveReview')}
        closeLabel={t('lifeClose')} onClose={() => { if (!disabled) setRemoveHistory(null) }}
        footer={<><Button disabled={disabled} onClick={() => { setRemoveHistory(null) }}>{t('lifeCancel')}</Button>
          <Button variant="outline" className={css.dangerConfirmBtn} disabled={disabled} onClick={() => {
            if (removeHistory !== null && removeLifeHistory !== undefined) {
              const target = removeHistory
              run(signal => removeLifeHistory(target, signal), false, () => { setRemoveHistory(null) })
            }
          }}>{t('lifeConfirmRemove')}</Button></>}>
        <p>{removeHistory?.entry.text}</p>
      </Modal>
    </HomeCard>
    <HomeCard title={t('lifePromises')} extra={<Tag tone="neutral">{life.promises.filter(item => item.status === 'pending').length} {t('lifePending')}</Tag>}>
      <div className={css.composeRow}>
        <div className={css.composeText}><TextField label={t('lifePromiseText')} value={promiseText} disabled={disabled} onChange={setPromiseText} /></div>
        <div className={css.composeDue}><TextField label={t('lifePromiseDue')} type="datetime-local" value={promiseDue} disabled={disabled} onChange={setPromiseDue} /></div>
        <Button variant="outline" disabled={disabled || !promiseText.trim() || (promiseDue !== '' && !Number.isFinite(new Date(promiseDue).getTime()))}
          title={!promiseText.trim() ? t('lifePromiseInputRequiredHint') : undefined}
          onClick={() => { const dueAt = promiseDue ? new Date(promiseDue).getTime() : undefined
            run(signal => onLife({ kind: 'promise', text: promiseText.trim(), ...(dueAt === undefined ? {} : { dueAt }) }, signal), false, () => { setPromiseText(''); setPromiseDue('') }) }}>{t('lifePromiseAdd')}</Button>
      </div>
      {life.promises.length === 0
        ? <p className={css.emptyLine}>{t('lifePromiseEmpty')}</p>
        : <ol className={css.promiseList}>{life.promises.map(item => <li key={item.id} className={css.promiseRow} data-status={item.status}>
          <div className={css.promiseMain}><Tag tone={item.status === 'done' ? 'success' : item.status === 'missed' ? 'warning' : 'neutral'}>{t(item.status === 'pending' ? 'lifePending' : item.status === 'done' ? 'lifeDone' : 'lifeMissed')}</Tag><span>{item.text}</span>
            {item.dueAt > 0 && <span className={css.note}>{t('lifePromiseDueAt').replace('{time}', () => new Date(item.dueAt).toLocaleString())}</span>}
          </div>
          <div className={css.rowActions}>{item.status === 'pending' && <><Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={() => { run(signal => onLife({ kind: 'promise-status', id: item.id, status: 'done' }, signal)) }}>{t('lifeMarkDone')}</Button>
            <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={() => { run(signal => onLife({ kind: 'promise-status', id: item.id, status: 'missed' }, signal)) }}>{t('lifeMarkMissed')}</Button></>}
          <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={disabled} onClick={() => { setRemove({ id: item.id, text: item.text }) }}>{t('lifeRemove')}</Button></div>
        </li>)}</ol>}
      <Modal open={remove !== null && active} title={t('lifeRemovePromise')} closeLabel={t('lifeClose')} onClose={() => { if (!disabled) setRemove(null) }}
        footer={<><Button disabled={disabled} onClick={() => { setRemove(null) }}>{t('lifeCancel')}</Button><Button variant="outline" className={css.dangerConfirmBtn} disabled={disabled}
          onClick={() => { if (remove) run(signal => onLife({ kind: 'promise-remove', id: remove.id }, signal), false, () => { setRemove(null) }) }}>{t('lifeConfirmRemove')}</Button></>}>
        <p>{remove?.text}</p></Modal>
    </HomeCard>
    <HomeCard
      title={t('lifeMilestonesTitle')}
      extra={<Tag tone="info">{achievedMilestoneCount} / {resolvedMilestones.length}</Tag>}
    >
      <ol className={`${css.timeline} ${heroCss.timelineCardList}`}>
        {resolvedMilestones.map(milestone => (
          <li
            key={milestone.id}
            className={`${css.timelineItem} ${heroCss.timelineCardNode}`}
            data-achieved={milestone.achieved ? 'true' : 'false'}
          >
            <article className={heroCss.timelineCard}>
              <div className={heroCss.timelineCardHeader}>
                <div className={heroCss.timelineCardTitleRow}>
                  <Tag tone={milestone.achieved ? 'success' : 'neutral'}>
                    {t(milestone.achieved ? 'lifeMilestoneAchieved' : 'lifeMilestonePending')}
                  </Tag>
                  <strong>{milestone.title}</strong>
                </div>
                {milestone.achievedAt !== undefined && Number.isFinite(milestone.achievedAt) && milestone.achievedAt > 0 && (
                  <small className={heroCss.timelineCardStamp}>
                    {localDay(new Date(milestone.achievedAt))}
                  </small>
                )}
              </div>
              <p className={heroCss.timelineCardBody}>{milestone.detail}</p>
            </article>
          </li>
        ))}
      </ol>
    </HomeCard>
    <HomeCard
      title={t('lifeSettingsTitle')}
      extra={
        <Tag tone={committedAutoEnabled ? 'info' : 'neutral'}>
          {t(committedAutoEnabled ? 'lifeAutoScheduleActiveBadge' : 'lifeManualOnly')}
        </Tag>
      }
    >
      <div className={css.toggleGrid}>
        <Checkbox
          label={t('lifeMoodEnabled')}
          checked={settings.moodEnabled}
          disabled={disabled}
          onChange={(value) => { edit('moodEnabled', value) }}
        />
        <Checkbox
          label={t('lifeDiaryEnabled')}
          checked={settings.diaryEnabled}
          disabled={disabled}
          onChange={(value) => { edit('diaryEnabled', value) }}
        />
        <Checkbox
          label={t('lifeReviewEnabled')}
          checked={settings.reviewEnabled}
          disabled={disabled}
          onChange={(value) => { edit('reviewEnabled', value) }}
        />
        <Checkbox
          label={t('lifePromiseEnabled')}
          checked={settings.promiseEnabled}
          disabled={disabled}
          onChange={(value) => { edit('promiseEnabled', value) }}
        />
      </div>
      <div className={`${css.fields} ${css.fieldsThree}`}>
        <NumberField
          label={t('lifeDiaryHour')}
          min={0}
          max={23}
          value={settings.diaryHour}
          disabled={disabled}
          onChange={(value) => { edit('diaryHour', value) }}
        />
        <HomeField label={t('lifeReviewWeeklyDay')}>
          <select
            className={`${homeCss.selectInput} ${css.weekSelect}`}
            aria-label={t('lifeReviewWeeklyDay')}
            value={settings.reviewWeeklyDay}
            disabled={disabled}
            onChange={(event) => { edit('reviewWeeklyDay', Number(event.currentTarget.value)) }}
          >
            {(['lifeWeekSunday', 'lifeWeekMonday', 'lifeWeekTuesday', 'lifeWeekWednesday', 'lifeWeekThursday', 'lifeWeekFriday', 'lifeWeekSaturday'] as const).map((key, dayIndex) => (
              <option key={key} value={dayIndex}>{t(key)}</option>
            ))}
          </select>
        </HomeField>
        <NumberField
          label={t('lifeReviewMonthlyDay')}
          min={1}
          max={28}
          value={settings.reviewMonthlyDay}
          disabled={disabled}
          onChange={(value) => { edit('reviewMonthlyDay', value) }}
        />
      </div>
      {!committedAutoEnabled && (
        <p className={css.inlineHint}>{t('lifeNoSchedulerHint')}</p>
      )}
      <div className={css.saveRow}>
        <Button
          variant="primary"
          disabled={disabled || Object.keys(settingsDraft).length === 0}
          title={Object.keys(settingsDraft).length === 0 ? t('lifeModifyToSaveHint') : undefined}
          onClick={() => {
            run(signal => onLife({ kind: 'settings', settings: settingsDraft }, signal), false, () => {
              setSettingsDraft({})
            })
          }}
        >
          {t('lifeSaveSettings')}
        </Button>
      </div>
      <section className={css.editor} aria-label={t('lifeAutoScheduleTitle')}>
        <div className={css.sectionHead}>
          <h3>{t('lifeAutoScheduleTitle')}</h3>
        </div>
        <p className={css.paneHint}>{t(hasScheduler ? 'lifeAutoScheduleDefaultOnHint' : 'lifeAutoScheduleHint')}</p>
        <div className={css.toggleRow}>
          <input
            id={toggleId}
            type="checkbox"
            checked={autoEnabled}
            disabled={disabled}
            onChange={(event) => {
              const nextEnabled = event.currentTarget.checked
              setAutoDraft((previous) => {
                const currentSession = previous.sessionId ?? committedSessionId
                const autoFill = nextEnabled && currentSession === '' && actionIsLive
                  ? trimmedAction
                  : currentSession
                return { enabled: nextEnabled, sessionId: autoFill }
              })
            }}
          />
          <label htmlFor={toggleId}>{t('lifeAutoScheduleEnabled')}</label>
        </div>
        <div className={css.fields}>
          <div className={homeCss.homeField}>
            <label htmlFor={selectId}>{t('lifeAutoScheduleSession')}</label>
            <select
              id={selectId}
              className={homeCss.selectInput}
              value={selectedSessionId}
              disabled={disabled || !autoEnabled}
              onChange={(event) => {
                const nextSession = event.currentTarget.value
                setAutoDraft(previous => ({ ...previous, sessionId: nextSession }))
              }}
            >
              <option value="">{t('lifeAutoScheduleNoSession')}</option>
              {candidateSessions.map(option => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </div>
        </div>
        <div className={css.saveRow}>
          <Button
            variant="outline"
            disabled={disabled || !autoDirty}
            title={!autoDirty ? t('lifeModifyToSaveHint') : undefined}
            onClick={() => {
              const targetSession = autoEnabled && selectedSessionId !== '' ? selectedSessionId : null
              run(
                signal => (
                  onConfigureAutoSchedule === undefined
                    ? Promise.reject(new Error(t('lifeActionFailed')))
                    : onConfigureAutoSchedule(autoEnabled, targetSession, signal)
                ),
                false,
                () => { setAutoDraft({}) },
              )
            }}
          >
            {t('lifeAutoScheduleSave')}
          </Button>
        </div>
      </section>
    </HomeCard>
  </div>
}

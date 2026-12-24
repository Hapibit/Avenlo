/** 搭子生活面板：管理日记/复盘、承诺、共同里程碑与生活/自动安排设置。 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ActionMenu, Button, Checkbox, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { BodyOverview, LifeCommand, LifeOverview, LifeSettings } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard, HomeField } from './HomeCard.tsx'
import { detectDiaryLocale, translateDiary } from './companion-diary-locales.ts'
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
  const [diaryFilter, setDiaryFilter] = useState('')
  const diaryLocale = detectDiaryLocale(t('lifeCancel'))
  // Backdated entries belong to their diary date. Keep the owner's snapshot and export order intact.
  const diaryEntries = useMemo(() => life?.diary.slice().sort((a, b) =>
    b.date.localeCompare(a.date) || b.createdAt - a.createdAt,
  ) ?? [], [life?.diary])
  const normalizedDiaryFilter = diaryFilter.trim().toLowerCase()
  const visibleDiaryEntries = useMemo(() => {
    if (normalizedDiaryFilter.length === 0) return diaryEntries
    return diaryEntries.filter(entry => (
      entry.date.toLowerCase().includes(normalizedDiaryFilter)
      || entry.text.toLowerCase().includes(normalizedDiaryFilter)
      || entry.moodLabel.toLowerCase().includes(normalizedDiaryFilter)
    ))
  }, [diaryEntries, normalizedDiaryFilter])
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
  const lifeSettingsDirty = Object.keys(settingsDraft).length > 0
  const anySettingsDirty = lifeSettingsDirty || autoDirty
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
        <small className={css.diaryCount}>
          {t('lifeDiaryReviewCount')
            .replace('{diary}', () => String(life.diary.length))
            .replace('{reviews}', () => String(life.reviews.length))}
        </small>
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
          {onGenerate && <Button variant="outline" className={css.writeDiary} disabled={generationDisabled || !settings.diaryEnabled} onClick={() => { generate('diary') }}>{t('lifeGenerateDiary')}</Button>}
          <Button variant="outline" disabled={disabled || !date} onClick={() => { setDiary({ date, text: '', moodLabel: '' }) }}>{t('lifeManualDiary')}</Button>
          <ActionMenu
            label={t('lifeMore')}
            disabled={disabled || !date}
            triggerClassName={homeCss.menuTrigger}
            actions={[
              { id: 'manual', label: t('lifeManualReview'), run: () => { setReview({ period: 'daily', date, text: '' }) } },
              ...onGenerate ? (['daily', 'weekly', 'monthly'] as const).map(kind => ({
                id: kind,
                label: t(reviewKeys[kind]),
                disabled: generationDisabled || !settings.reviewEnabled,
                run: () => { generate(kind) },
              })) : [],
            ]}
          />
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
      {diaryEntries.length === 0
        ? <p className={css.emptyLine}>{t('lifeDiaryEmpty')}</p>
        : <>
          <div className={css.diaryFilterRow}>
            <div className={css.diaryFilterInput}>
              <Input
                className={homeCss.homeInput ?? ''}
                type="search"
                aria-label={translateDiary(diaryLocale, 'diaryFilterLabel')}
                placeholder={translateDiary(diaryLocale, 'diaryFilterPlaceholder')}
                value={diaryFilter}
                disabled={disabled}
                onChange={(event) => { setDiaryFilter(event.currentTarget.value) }}
              />
            </div>
            {normalizedDiaryFilter.length > 0 && (
              <>
                <span className={css.diaryCount}>
                  {translateDiary(diaryLocale, 'diaryFilterCount', {
                    shown: visibleDiaryEntries.length,
                    total: diaryEntries.length,
                  })}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className={css.compactAction}
                  disabled={disabled}
                  onClick={() => { setDiaryFilter('') }}
                >
                  {translateDiary(diaryLocale, 'diaryFilterClear')}
                </Button>
              </>
            )}
          </div>
          {visibleDiaryEntries.length === 0
            ? <p className={css.emptyLine}>{translateDiary(diaryLocale, 'diaryFilterEmpty')}</p>
            : <ol className={`${css.timeline} ${css.diaryList}`} aria-label={t('lifeJournalDiariesSection')}>
              {visibleDiaryEntries.map(entry => <li key={entry.id} className={css.timelineItem}>
                <article>
                  <header className={css.timelineMeta}>
                    <small>
                      {entry.date}{entry.moodLabel && ` · ${entry.moodLabel}`}
                      {(entry.source === 'manual' || entry.source === 'owner-ui') && ` · ${t('lifeManual')}`}
                    </small>
                    <div className={css.reviewActions}>
                      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
                        const { id, date, text, moodLabel } = entry
                        setDiary({ date, text, moodLabel, original: { id, date, text, moodLabel } })
                      }}>{t('lifeEditDiary')}</Button>
                      {removeLifeHistory !== undefined && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
                        const { id, date, text, moodLabel, createdAt } = entry
                        setRemoveHistory({ kind: 'diary', entry: { id, date, text, moodLabel, createdAt } })
                      }}>{t('lifeRemoveDiary')}</Button>}
                    </div>
                  </header>
                  <p className={css.diaryText}>{entry.text}</p>
                </article>
              </li>)}
            </ol>}
        </>}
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
            <div className={css.reviewMeta} data-period={item.kind}>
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
        <div className={css.composeText}><TextField label={t('lifePromiseText')} placeholder={t('lifePromisePlaceholder')} value={promiseText} disabled={disabled} onChange={setPromiseText} /></div>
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
      extra={<Tag tone="neutral">{achievedMilestoneCount} / {resolvedMilestones.length}</Tag>}
    >
      <ol className={css.timeline}>
        {resolvedMilestones.map(milestone => (
          <li
            key={milestone.id}
            className={css.timelineItem}
            data-achieved={milestone.achieved ? 'true' : 'false'}
          >
            <article>
              <div className={css.timelineMeta}>
                <div className={css.milestoneTitle}>
                  <Tag tone={milestone.achieved ? 'success' : 'neutral'}>
                    {t(milestone.achieved ? 'lifeMilestoneAchieved' : 'lifeMilestonePending')}
                  </Tag>
                  <strong>{milestone.title}</strong>
                </div>
                {milestone.achievedAt !== undefined && Number.isFinite(milestone.achievedAt) && milestone.achievedAt > 0 && (
                  <small>
                    {localDay(new Date(milestone.achievedAt))}
                  </small>
                )}
              </div>
              <p className={css.milestoneDetail}>{milestone.detail}</p>
            </article>
          </li>
        ))}
      </ol>
    </HomeCard>
    <HomeCard
      title={t('lifeSettingsTitle')}
      extra={
        <Tag tone={committedAutoEnabled ? 'success' : 'neutral'}>
          {t(committedAutoEnabled ? 'lifeAutoScheduleActiveBadge' : 'lifeManualOnly')}
        </Tag>
      }
    >
      <div className={css.toggleGrid}>
        {([
          { key: 'moodEnabled', labelKey: 'lifeMoodEnabled', checked: settings.moodEnabled },
          { key: 'diaryEnabled', labelKey: 'lifeDiaryEnabled', checked: settings.diaryEnabled },
          { key: 'reviewEnabled', labelKey: 'lifeReviewEnabled', checked: settings.reviewEnabled },
          { key: 'promiseEnabled', labelKey: 'lifePromiseEnabled', checked: settings.promiseEnabled },
        ] as const).map(item => (
          <Checkbox
            key={item.key}
            label={t(item.labelKey)}
            checked={item.checked}
            disabled={disabled}
            onChange={(value) => { edit(item.key, value) }}
          />
        ))}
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
        <p className={css.inlineHint}>
          {t(hasScheduler ? 'lifeAutoSchedulePausedHint' : 'lifeNoSchedulerHint')}
        </p>
      )}
      <section className={css.editor} aria-label={t('lifeAutoScheduleTitle')}>
        <div className={css.sectionHead}>
          <h3>{t('lifeAutoScheduleTitle')}</h3>
        </div>
        <p className={css.paneHint}>{t(hasScheduler ? 'lifeAutoScheduleDefaultOnHint' : 'lifeAutoScheduleHint')}</p>
        <div className={css.toggleRow}>
          <Checkbox
            label={t('lifeAutoScheduleEnabled')}
            checked={autoEnabled}
            disabled={disabled}
            onChange={(nextEnabled) => {
              setAutoDraft((previous) => {
                const currentSession = previous.sessionId ?? committedSessionId
                const autoFill = nextEnabled && currentSession === '' && actionIsLive
                  ? trimmedAction
                  : currentSession
                return { enabled: nextEnabled, sessionId: autoFill }
              })
            }}
          />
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
      </section>
      <div className={css.saveRow}>
        {anySettingsDirty && (
          <>
            <span className={css.dirtyStatus}>{t('lifeUnsavedChanges')}</span>
            <Button
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                setSettingsDraft({})
                setAutoDraft({})
              }}
            >
              {t('lifeDiscardChanges')}
            </Button>
          </>
        )}
        <Button
          variant="primary"
          disabled={disabled || !anySettingsDirty}
          title={!anySettingsDirty ? t('lifeModifyToSaveHint') : undefined}
          onClick={() => {
            const targetSession = autoEnabled && selectedSessionId !== '' ? selectedSessionId : null
            const pendingSettings = lifeSettingsDirty ? { ...settingsDraft } : null
            const pendingAuto = autoDirty
            run(async (signal) => {
              if (pendingSettings !== null) {
                await onLife({ kind: 'settings', settings: pendingSettings }, signal)
                if (!signal.aborted) setSettingsDraft({})
              }
              if (pendingAuto) {
                if (onConfigureAutoSchedule === undefined) {
                  throw new Error(t('lifeActionFailed'))
                }
                await onConfigureAutoSchedule(autoEnabled, targetSession, signal)
                if (!signal.aborted) setAutoDraft({})
              }
            })
          }}
        >
          {t('lifeSaveSettings')}
        </Button>
      </div>
    </HomeCard>
  </div>
}

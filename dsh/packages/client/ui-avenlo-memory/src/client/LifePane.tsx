/** 搭子生活面板：管理日记/复盘、承诺、共同里程碑与生活/自动安排设置。 */
import type React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  Checkbox,
  IconDownloadOutlineRegular,
  IconEditOutlineRegular,
  IconEllipsisOutlineMedium,
  IconListPenOutlineRegular,
  IconPlusOutlineRegular,
  IconSearchOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  Modal,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ActionMenu } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { BodyOverview, LifeCommand, LifeOverview, LifeSettings } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard, HomeField } from './HomeCard.tsx'
import { resolveDiaryLocale, translateDiary } from './companion-diary-locales.ts'
import {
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
const DIARIES_PER_PAGE = 5

function focusSearch(input: HTMLInputElement | null) {
  input?.focus()
}

function focusEditor(editor: HTMLDivElement | null) {
  editor?.querySelector('textarea')?.focus()
}

function JournalActions({ label, editLabel, removeLabel, onEdit, onRemove, disabled }: {
  label: string
  editLabel: string
  removeLabel: string
  onEdit: () => void
  onRemove: (() => void) | undefined
  disabled: boolean
}) {
  return <ActionMenu
    size="sm"
    compact
    chevron={false}
    disabled={disabled}
    triggerClassName={css.journalIcon}
    ariaLabel={label}
    label={<Tooltip label={label} side="top" portal>
      <span className={css.moreGlyph}><IconEllipsisOutlineMedium size={16} /></span>
    </Tooltip>}
    actions={[
      { id: 'edit', label: editLabel, icon: <IconEditOutlineRegular />, run: onEdit },
      ...onRemove ? [{ id: 'remove', label: removeLabel, icon: <IconTrashOutlineRegular />, danger: true, run: onRemove }] : [],
    ]}
  />
}

function DiaryJournalActions({
  entry,
  disabled,
  canRemove,
  label,
  editLabel,
  removeLabel,
  onEditDiary,
  onRemoveDiary,
}: {
  readonly entry: LifeOverview['diary'][number]
  readonly disabled: boolean
  readonly canRemove: boolean
  readonly label: string
  readonly editLabel: string
  readonly removeLabel: string
  readonly onEditDiary: (entry: LifeOverview['diary'][number]) => void
  readonly onRemoveDiary: (entry: LifeOverview['diary'][number]) => void
}) {
  const handleEdit = useCallback(() => { onEditDiary(entry) }, [entry, onEditDiary])
  const handleRemove = useCallback(() => { onRemoveDiary(entry) }, [entry, onRemoveDiary])
  return (
    <JournalActions
      disabled={disabled}
      label={label}
      editLabel={editLabel}
      removeLabel={removeLabel}
      onEdit={handleEdit}
      onRemove={canRemove ? handleRemove : undefined}
    />
  )
}

function ReviewJournalActions({
  entry,
  disabled,
  canRemove,
  label,
  editLabel,
  removeLabel,
  onEditReview,
  onRemoveReview,
}: {
  readonly entry: LifeOverview['reviews'][number]
  readonly disabled: boolean
  readonly canRemove: boolean
  readonly label: string
  readonly editLabel: string
  readonly removeLabel: string
  readonly onEditReview: (entry: LifeOverview['reviews'][number]) => void
  readonly onRemoveReview: (entry: LifeOverview['reviews'][number]) => void
}) {
  const handleEdit = useCallback(() => { onEditReview(entry) }, [entry, onEditReview])
  const handleRemove = useCallback(() => { onRemoveReview(entry) }, [entry, onRemoveReview])
  return (
    <JournalActions
      disabled={disabled}
      label={label}
      editLabel={editLabel}
      removeLabel={removeLabel}
      onEdit={handleEdit}
      onRemove={canRemove ? handleRemove : undefined}
    />
  )
}

type LifeBooleanSettingKey = 'moodEnabled' | 'diaryEnabled' | 'reviewEnabled' | 'promiseEnabled'

function LifeSettingCheckbox({
  settingKey,
  label,
  checked,
  disabled,
  onEdit,
}: {
  readonly settingKey: LifeBooleanSettingKey
  readonly label: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onEdit: (key: LifeBooleanSettingKey, value: boolean) => void
}) {
  const handleChange = useCallback((value: boolean) => { onEdit(settingKey, value) }, [onEdit, settingKey])
  return (
    <Checkbox
      label={label}
      checked={checked}
      disabled={disabled}
      onChange={handleChange}
    />
  )
}

/**
 * 渲染搭子日记与复盘、承诺管理、共同里程碑和生活及自动安排设置卡片。
 * @param props - 生活/身体快照、里程碑、会话候选、操作队列与宿主提交回调。
 * @returns 生活子页面容器；当 `life` 尚未就绪时返回 `null`。
 */
export function LifePane({
  life,
  milestones,
  t,
  locale = 'zh',
  disabled,
  canGenerate,
  active,
  run,
  onLife,
  onConfigureAutoSchedule,
  onGenerate,
  onRefresh,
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
  locale?: string | undefined
  disabled: boolean
  canGenerate: boolean
  active: boolean
  run: Run
  onLife: LifestylePanelsProps['onLife']
  onConfigureAutoSchedule: LifestylePanelsProps['onConfigureAutoSchedule']
  onGenerate: LifestylePanelsProps['onGenerate']
  onRefresh?: (() => void) | undefined
  removeLifeHistory: LifestylePanelsProps['removeLifeHistory']
}) {
  const [settingsDraft, setSettingsDraft] = useState<Partial<LifeSettings>>({})
  const [autoDraft, setAutoDraft] = useState<{ enabled?: boolean; sessionId?: string }>({})
  const autoControlId = useId()
  const [date, setDate] = useState(() => currentDay ?? localDay())
  const [diary, setDiary] = useState<DiaryDraft | null>(null)
  const [review, setReview] = useState<ReviewDraft | null>(null)
  const [addingPromise, setAddingPromise] = useState(false)
  const [promiseText, setPromiseText] = useState(''), [promiseDue, setPromiseDue] = useState('')
  const [remove, setRemove] = useState<{ id: string; text: string } | null>(null)
  const [removeHistory, setRemoveHistory] = useState<Parameters<NonNullable<LifestylePanelsProps['removeLifeHistory']>>[0] | null>(null)
  const [exportNotice, setExportNotice] = useState<{ kind: 'done' | 'error'; text: string } | null>(null)
  const [diaryFilter, setDiaryFilter] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [writerOpen, setWriterOpen] = useState(false)
  const [diaryLimit, setDiaryLimit] = useState(DIARIES_PER_PAGE)
  const diaryLocale = resolveDiaryLocale(locale)
  const dateLocale = locale.trim() || diaryLocale
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(dateLocale, { dateStyle: 'long', timeZone: 'UTC' }), [dateLocale])
  const readableDate = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return value
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? dateFormat.format(parsed) : value
  }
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
  const shownDiaries = visibleDiaryEntries.slice(0, diaryLimit)
  const filterDiary = useCallback((value: string) => {
    setDiaryFilter(value)
    setDiaryLimit(DIARIES_PER_PAGE)
  }, [])
  const previousDay = useRef(currentDay ?? localDay())
  useEffect(() => {
    if (currentDay && previousDay.current !== currentDay) {
      const previous = previousDay.current
      setDate(selected => selected === previous ? currentDay : selected)
      previousDay.current = currentDay
    }
  }, [currentDay])
  const edit = useCallback(<K extends keyof LifeSettings>(key: K, value: LifeSettings[K]) => {
    setSettingsDraft(previous => ({ ...previous, [key]: value }))
  }, [])
  const generate = useCallback((kind: Generation) => {
    if (onGenerate) run(signal => onGenerate(kind, date, signal), true, () => { setWriterOpen(false) })
  }, [date, onGenerate, run])
  const hasScheduler = onConfigureAutoSchedule !== undefined
  const committedAutoEnabled = life
    ? (hasScheduler ? life.settings.autoScheduleEnabled !== false : life.settings.autoScheduleEnabled === true)
    : false
  const resolvedMilestones = useMemo(() => (milestones ?? []).slice().sort((a, b) => Number(b.achieved) - Number(a.achieved)), [milestones])
  const hasExportableJournal = life ? hasExportableCompanionJournal(life, milestones) : false
  const exportJournal = useCallback((): void => {
    if (!life || !hasExportableJournal) return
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
  }, [hasExportableJournal, life, resolvedMilestones, t])
  const committedEnabled = committedAutoEnabled
  const rawCommittedSession = life?.settings.autoScheduleSessionId
  const committedSessionId = typeof rawCommittedSession === 'string' && rawCommittedSession.trim().length > 0
    ? rawCommittedSession.trim()
    : ''
  const autoEnabled = autoDraft.enabled ?? committedEnabled
  const selectedSessionId = autoDraft.sessionId ?? committedSessionId
  const autoDirty = autoEnabled !== committedEnabled
    || (autoEnabled && selectedSessionId !== committedSessionId)
  const lifeSettingsDirty = Object.keys(settingsDraft).length > 0
  const anySettingsDirty = lifeSettingsDirty || autoDirty
  const trimmedAction = typeof actionSessionId === 'string' ? actionSessionId.trim() : ''
  const actionIsLive = trimmedAction.length > 0
    && sessionOptions?.find(opt => opt.id.trim() === trimmedAction)?.live !== false
  const handleToggleSearch = useCallback(() => {
    setSearchOpen((prev) => {
      if (prev) filterDiary('')
      return !prev
    })
  }, [filterDiary])
  const handleToggleWriter = useCallback(() => { setWriterOpen(prev => !prev) }, [])
  const handleDiaryFilterInputChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    filterDiary(event.currentTarget.value)
  }, [filterDiary])
  const handleClearDiaryFilter = useCallback(() => { filterDiary('') }, [filterDiary])
  const handleGenerateDiary = useCallback(() => { generate('diary') }, [generate])
  const handleManualDiary = useCallback(() => {
    setDiary({ date, text: '', moodLabel: '' })
    setWriterOpen(false)
  }, [date])
  const handleReviewDateChange = useCallback((value: string) => {
    setReview(prev => prev && ({ ...prev, date: value }))
  }, [])
  const handleReviewTextChange = useCallback((value: string) => {
    setReview(prev => prev && ({ ...prev, text: value }))
  }, [])
  const handleSaveReview = useCallback(() => {
    if (!review) return
    run(signal => onLife({ kind: 'review', period: review.period, date: review.date, text: review.text.trim() }, signal), false, () => { setReview(null) })
  }, [onLife, review, run])
  const handleCancelReview = useCallback(() => { setReview(null) }, [])
  const handleDiaryDateChange = useCallback((value: string) => {
    setDiary(prev => prev && ({ ...prev, date: value }))
  }, [])
  const handleDiaryMoodChange = useCallback((value: string) => {
    setDiary(prev => prev && ({ ...prev, moodLabel: value }))
  }, [])
  const handleDiaryTextChange = useCallback((value: string) => {
    setDiary(prev => prev && ({ ...prev, text: value }))
  }, [])
  const handleSaveDiary = useCallback(() => {
    if (!diary) return
    const command: LifeCommand = diary.original
      ? { kind: 'diary-edit', id: diary.original.id, expectedText: diary.original.text, expectedDate: diary.original.date, expectedMoodLabel: diary.original.moodLabel, date: diary.date, text: diary.text.trim(), moodLabel: diary.moodLabel }
      : { kind: 'diary', date: diary.date, text: diary.text.trim(), moodLabel: diary.moodLabel }
    run(signal => onLife(command, signal), false, () => { setDiary(null) })
  }, [diary, onLife, run])
  const handleCancelDiary = useCallback(() => { setDiary(null) }, [])
  const handleEditDiaryEntry = useCallback((entry: LifeOverview['diary'][number]) => {
    setWriterOpen(false)
    setDiary({
      date: entry.date,
      text: entry.text,
      moodLabel: entry.moodLabel,
      original: { id: entry.id, date: entry.date, text: entry.text, moodLabel: entry.moodLabel },
    })
  }, [])
  const handleRemoveDiaryEntry = useCallback((entry: LifeOverview['diary'][number]) => {
    setRemoveHistory({
      kind: 'diary',
      entry: { id: entry.id, date: entry.date, text: entry.text, moodLabel: entry.moodLabel, createdAt: entry.createdAt },
    })
  }, [])
  const handleLoadMoreDiaries = useCallback(() => { setDiaryLimit(limit => limit + DIARIES_PER_PAGE) }, [])
  const handleEditReviewEntry = useCallback((entry: LifeOverview['reviews'][number]) => {
    setWriterOpen(false)
    setReview({ period: entry.kind, date: reviewDay(entry.kind, entry.key, date), text: entry.text })
  }, [date])
  const handleRemoveReviewEntry = useCallback((entry: LifeOverview['reviews'][number]) => {
    setRemoveHistory({
      kind: 'review',
      entry: { kind: entry.kind, key: entry.key, text: entry.text, createdAt: entry.createdAt },
    })
  }, [])
  const handleCloseRemoveHistory = useCallback(() => { if (!disabled) setRemoveHistory(null) }, [disabled])
  const handleCancelRemoveHistory = useCallback(() => { setRemoveHistory(null) }, [])
  const handleConfirmRemoveHistory = useCallback(() => {
    if (removeHistory !== null && removeLifeHistory !== undefined) {
      const target = removeHistory
      run(signal => removeLifeHistory(target, signal), false, () => { setRemoveHistory(null) })
    }
  }, [removeHistory, removeLifeHistory, run])
  const handleToggleAddingPromise = useCallback(() => { setAddingPromise(prev => !prev) }, [])
  const handleSubmitPromise = useCallback(() => {
    const dueAt = promiseDue ? new Date(promiseDue).getTime() : undefined
    run(
      signal => onLife({ kind: 'promise', text: promiseText.trim(), ...(dueAt === undefined ? {} : { dueAt }) }, signal),
      false,
      () => { setPromiseText(''); setPromiseDue(''); setAddingPromise(false) },
    )
  }, [onLife, promiseDue, promiseText, run])
  const handlePromiseStatusClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    const status = event.currentTarget.dataset.status
    if (id !== undefined && (status === 'pending' || status === 'done' || status === 'missed')) {
      run(signal => onLife({ kind: 'promise-status', id, status }, signal))
    }
  }, [onLife, run])
  const handleRequestRemovePromiseClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.dataset.promiseId
    const item = life?.promises.find(entry => entry.id === id)
    if (item !== undefined) setRemove({ id: item.id, text: item.text })
  }, [life?.promises])
  const handleCloseRemovePromise = useCallback(() => { if (!disabled) setRemove(null) }, [disabled])
  const handleCancelRemovePromise = useCallback(() => { setRemove(null) }, [])
  const handleConfirmRemovePromise = useCallback(() => {
    if (remove) run(signal => onLife({ kind: 'promise-remove', id: remove.id }, signal), false, () => { setRemove(null) })
  }, [onLife, remove, run])
  const handleDiaryHourChange = useCallback((value: number) => { edit('diaryHour', value) }, [edit])
  const handleReviewMonthlyDayChange = useCallback((value: number) => { edit('reviewMonthlyDay', value) }, [edit])
  const handleAutoEnabledChange = useCallback((nextEnabled: boolean) => {
    setAutoDraft((previous) => {
      const currentSession = previous.sessionId ?? committedSessionId
      const autoFill = nextEnabled && currentSession === '' && actionIsLive
        ? trimmedAction
        : currentSession
      return { enabled: nextEnabled, sessionId: autoFill }
    })
  }, [actionIsLive, committedSessionId, trimmedAction])
  const handleDiscardSettings = useCallback(() => {
    setSettingsDraft({})
    setAutoDraft({})
  }, [])
  const handleSaveSettings = useCallback(() => {
    const targetSession = autoEnabled && selectedSessionId !== '' ? selectedSessionId : null
    const pendingSettings = lifeSettingsDirty ? { ...settingsDraft } : null
    const pendingAuto = autoDirty
    run(async (signal) => {
      let settingsSaved = false
      try {
        if (pendingSettings !== null) {
          await onLife({ kind: 'settings', settings: pendingSettings }, signal)
          settingsSaved = true
          if (!signal.aborted) setSettingsDraft({})
        }
        if (pendingAuto) {
          if (onConfigureAutoSchedule === undefined) {
            throw new Error(t('lifeActionFailed'))
          }
          await onConfigureAutoSchedule(autoEnabled, targetSession, signal)
          if (!signal.aborted) setAutoDraft({})
        }
      } catch (cause) {
        if (settingsSaved && !signal.aborted) onRefresh?.()
        throw cause
      }
    })
  }, [autoDirty, autoEnabled, lifeSettingsDirty, onConfigureAutoSchedule, onLife, onRefresh, run, selectedSessionId, settingsDraft, t])
  const achievedMilestoneCount = useMemo(
    () => resolvedMilestones.filter(item => item.achieved).length,
    [resolvedMilestones],
  )
  const candidateSessions = useMemo<readonly CompanionRootSessionOption[]>(() => {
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
    return rawCandidates.map(item => (
      (labelCounts.get(item.label) ?? 0) > 1
        ? { id: item.id, label: `${item.label} · #${shortSessionTag(item.id)}` }
        : item
    ))
  }, [actionIsLive, committedSessionId, sessionOptions, t, trimmedAction])
  if (!life) return null
  const settings = { ...life.settings, ...settingsDraft }
  const generationDisabled = disabled || !canGenerate || !date
  const selectId = `${autoControlId}-auto-schedule-session`
  const editing = Boolean(diary || review)
  const filterLabel = translateDiary(diaryLocale, 'diaryFilterLabel')
  const searchVisible = searchOpen && diaryEntries.length > 0
  const diaryCount = diaryEntries.length
  const reviewCount = life.reviews.length
  const count = diaryCount && reviewCount
    ? t('lifeDiaryReviewCount', { diary: diaryCount, reviews: reviewCount })
    : t(diaryCount ? 'lifeDiaryCount' : 'lifeReviewCount', { count: diaryCount || reviewCount })
  const inlineTools = diaryCount === 1 && !reviewCount && !editing && !writerOpen && !searchVisible
  const journalTools = <div className={css.journalTools}>
    {diaryCount > 0 && <Tooltip label={filterLabel} side="top" portal>
      <Button size="sm" variant="ghost" className={css.journalIcon} aria-label={filterLabel} aria-expanded={searchVisible}
        disabled={disabled} onClick={handleToggleSearch}>
        <IconSearchOutlineRegular size={16} />
      </Button>
    </Tooltip>}
    {diaryCount > 0 && hasExportableJournal && <Tooltip label={t('lifeExportJournalHint')} side="top" portal>
      <Button size="sm" variant="ghost" className={css.journalIcon} aria-label={t('lifeExportJournal')}
        onClick={exportJournal}>
        <IconDownloadOutlineRegular size={16} />
      </Button>
    </Tooltip>}
    {!editing && <Button size="sm" variant="outline" icon={<IconListPenOutlineRegular size={16} />}
      disabled={disabled} aria-expanded={writerOpen} onClick={handleToggleWriter}>
      {t('lifeOpenWriter')}
    </Button>}
  </div>
  return <div className={css.pane}>
    <section className={`${homeCss.homeCard} ${css.journalSheet}`} data-empty={diaryCount === 0 && reviewCount === 0 && !editing ? 'true' : undefined} aria-label={t('lifeDiaryReview')}>
      <div className={css.journalBar}>
        <div className={css.journalTitleGroup}><h2>{t('lifeDiaryReview')}</h2>{(diaryCount > 1 || reviewCount > 0) && <small className={css.diaryCount}>{count}</small>}</div>
        {!inlineTools && journalTools}
      </div>
      {exportNotice !== null && (
        <p
          className={exportNotice.kind === 'error' ? css.alertText : css.feedback}
          role={exportNotice.kind === 'error' ? 'alert' : 'status'}
        >
          {exportNotice.text}
        </p>
      )}
      {searchVisible && <div className={css.diaryFilterRow}>
        <div className={css.diaryFilterInput}>
          <Input
            ref={focusSearch}
            className={homeCss.homeInput ?? ''}
            type="search"
            aria-label={filterLabel}
            placeholder={translateDiary(diaryLocale, 'diaryFilterPlaceholder')}
            value={diaryFilter}
            disabled={disabled}
            onChange={handleDiaryFilterInputChange}
          />
        </div>
        {normalizedDiaryFilter.length > 0 && <>
          <span className={css.diaryCount}>
            {translateDiary(diaryLocale, 'diaryFilterCount', { shown: shownDiaries.length, total: diaryEntries.length })}
          </span>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={handleClearDiaryFilter}>
            {translateDiary(diaryLocale, 'diaryFilterClear')}
          </Button>
        </>}
      </div>}
      {writerOpen && !editing && <>
        <div className={css.diaryToolbar}>
          <div className={css.diaryDate}><TextField label={t('lifeDate')} type="date" value={date} disabled={disabled} onChange={setDate} /></div>
          <div className={css.writerActions}>
            {onGenerate && <Button variant="primary" disabled={generationDisabled || !settings.diaryEnabled} onClick={handleGenerateDiary}>{t('lifeGenerateDiary')}</Button>}
            <Button variant="outline" disabled={disabled || !date} onClick={handleManualDiary}>{t('lifeManualDiary')}</Button>
            <ActionMenu
              label={t('lifeMore')}
              disabled={disabled || !date}
              actions={[
                { id: 'manual', label: t('lifeManualReview'), run: () => { setReview({ period: 'daily', date, text: '' }); setWriterOpen(false) } },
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
      </>}
      {review && <div className={css.editor} ref={focusEditor}>
        <div className={css.editorGrid}>
          <HomeField label={t('lifeReviewKind')}><select className={homeCss.selectInput} aria-label={t('lifeReviewKind')} value={review.period} disabled={disabled}
            onChange={(event) => { setReview({ ...review, period: event.currentTarget.value as ReviewDraft['period'] }) }}>
            {(Object.keys(reviewKeys) as ReviewDraft['period'][]).map(period => <option key={period} value={period}>{t(reviewKeys[period])}</option>)}</select></HomeField>
          <TextField label={t('lifeReviewDate')} type="date" value={review.date} disabled={disabled} onChange={handleReviewDateChange} />
        </div>
        <TextArea label={t('lifeReviewText')} value={review.text} disabled={disabled} onChange={handleReviewTextChange} />
        <div className={css.editorActions}>
          <Button variant="primary" disabled={disabled || !review.date || !review.text.trim()} onClick={handleSaveReview}>{t('lifeSaveReview')}</Button>
          <Button variant="outline" disabled={disabled} onClick={handleCancelReview}>{t('lifeCancel')}</Button>
        </div>
      </div>}
      {diary && <div className={css.editor} ref={focusEditor}>
        <div className={css.editorGrid}>
          <TextField label={t('lifeDiaryDate')} type="date" value={diary.date} disabled={disabled} onChange={handleDiaryDateChange} />
          <TextField label={t('lifeDiaryMood')} value={diary.moodLabel} disabled={disabled} onChange={handleDiaryMoodChange} />
        </div>
        <TextArea label={t('lifeDiaryText')} value={diary.text} disabled={disabled} onChange={handleDiaryTextChange} />
        <div className={css.editorActions}>
          <Button variant="primary" disabled={disabled || !diary.date || !diary.text.trim()} onClick={handleSaveDiary}>{t('lifeSaveDiary')}</Button>
          <Button variant="outline" disabled={disabled} onClick={handleCancelDiary}>{t('lifeCancel')}</Button>
        </div>
      </div>}
      {diaryCount === 0 && reviewCount === 0 && !editing && <p className={css.emptyLine}>{t('lifeDiaryEmpty')}</p>}
      {diaryCount > 0 && visibleDiaryEntries.length === 0 && <p className={css.emptyLine}>{translateDiary(diaryLocale, 'diaryFilterEmpty')}</p>}
      {shownDiaries.length > 0 && <ol className={css.journalList} aria-label={t('lifeJournalDiariesSection')}>
        {shownDiaries.map(entry => <li key={entry.id}>
          <article>
            <header className={css.journalHead} data-has-tools={inlineTools ? 'true' : undefined}>
              <div className={css.entryTitle}>
                <time dateTime={entry.date}>{readableDate(entry.date)}</time>
                {entry.moodLabel && <h3>{entry.moodLabel}</h3>}
                {(entry.source === 'manual' || entry.source === 'owner-ui') && <small>{t('lifeManual')}</small>}
              </div>
              {inlineTools && journalTools}
              <DiaryJournalActions
                entry={entry}
                disabled={disabled || editing}
                canRemove={removeLifeHistory !== undefined}
                label={t('lifeEntryActions')}
                editLabel={t('lifeEditDiary')}
                removeLabel={t('lifeRemoveDiary')}
                onEditDiary={handleEditDiaryEntry}
                onRemoveDiary={handleRemoveDiaryEntry}
              />
            </header>
            <p className={css.diaryText}>{entry.text}</p>
          </article>
        </li>)}
      </ol>}
      {visibleDiaryEntries.length > diaryLimit && <Button variant="ghost" className={css.jumpLink} onClick={handleLoadMoreDiaries}>
        {t('lifeMoreDiaries').replace('{count}', String(visibleDiaryEntries.length - diaryLimit))}
      </Button>}
      {reviewCount > 0 && <ol className={css.journalList} aria-label={t('lifeJournalReviewsSection')}>
        {life.reviews.map(entry => <li key={`${entry.kind}-${entry.key}`}>
          <article>
            <header className={css.journalHead}>
              <div className={css.entryTitle}>
                <span>{readableDate(entry.key)}</span>
                <h3>{t(reviewKeys[entry.kind])}</h3>
              </div>
              <ReviewJournalActions
                entry={entry}
                disabled={disabled || editing}
                canRemove={removeLifeHistory !== undefined}
                label={t('lifeReviewActions')}
                editLabel={t('lifeEditReview')}
                removeLabel={t('lifeRemoveReview')}
                onEditReview={handleEditReviewEntry}
                onRemoveReview={handleRemoveReviewEntry}
              />
            </header>
            <p className={css.diaryText}>{entry.text}</p>
          </article>
        </li>)}
      </ol>}
      <Modal open={removeHistory !== null && active} title={t(removeHistory?.kind === 'diary' ? 'lifeRemoveDiary' : 'lifeRemoveReview')}
        closeLabel={t('lifeClose')} onClose={handleCloseRemoveHistory}
        footer={<><Button disabled={disabled} onClick={handleCancelRemoveHistory}>{t('lifeCancel')}</Button>
          <Button variant="outline" className={css.dangerConfirmBtn} disabled={disabled} onClick={handleConfirmRemoveHistory}>{t('lifeConfirmRemove')}</Button></>}>
        <p>{removeHistory?.entry.text}</p>
      </Modal>
    </section>
    <HomeCard
      title={t('lifePromises')}
      {...(life.promises.length === 0 && !addingPromise && css.compactEmptyCard !== undefined
        ? { className: css.compactEmptyCard }
        : {})}
      extra={(
        <Button size="sm" variant="ghost" aria-expanded={addingPromise} disabled={disabled}
          icon={addingPromise ? undefined : <IconPlusOutlineRegular size={16} />}
          onClick={handleToggleAddingPromise}>
          {t(addingPromise ? 'lifeClose' : 'lifePromiseAdd')}
        </Button>
      )}>
      {addingPromise && <div className={css.composeRow}>
        <div className={css.composeText}><TextField label={t('lifePromiseText')} placeholder={t('lifePromisePlaceholder')} value={promiseText} disabled={disabled} onChange={setPromiseText} /></div>
        <div className={css.composeDue}><TextField label={t('lifePromiseDue')} type="datetime-local" value={promiseDue} disabled={disabled} onChange={setPromiseDue} /></div>
        <Button variant="outline" disabled={disabled || !promiseText.trim() || (promiseDue !== '' && !Number.isFinite(new Date(promiseDue).getTime()))}
          title={!promiseText.trim() ? t('lifePromiseInputRequiredHint') : undefined}
          onClick={handleSubmitPromise}>{t('lifePromiseAdd')}</Button>
      </div>}
      {life.promises.length === 0 && !addingPromise && (
        <p className={css.emptyLine}>{t('lifePromiseEmpty')}</p>
      )}
      {life.promises.length > 0 && (() => {
        const pendingPromises = life.promises.filter(item => item.status === 'pending')
        const settledPromises = life.promises.filter(item => item.status !== 'pending')
        const renderPromiseItem = (item: LifeOverview['promises'][number]) => (
          <li key={item.id} className={css.promiseRow} data-status={item.status}>
            <div className={css.promiseMain}>
              <span className={css.promiseStatusReadout} data-status={item.status}>
                {t(item.status === 'pending' ? 'lifePending' : item.status === 'done' ? 'lifeDone' : 'lifeMissed')}
              </span>
              <span>{item.text}</span>
              {item.dueAt > 0 && (
                <span className={css.note}>{t('lifePromiseDueAt').replace('{time}', () => new Date(item.dueAt).toLocaleString())}</span>
              )}
            </div>
            <div className={css.rowActions}>
              {item.status === 'pending' ? (['done', 'missed'] as const).map(status => (
                <Button key={status} size="sm" variant="outline" className={css.compactAction} disabled={disabled}
                  data-promise-id={item.id} data-status={status} onClick={handlePromiseStatusClick}>
                  {t(status === 'done' ? 'lifeMarkDone' : 'lifeMarkMissed')}
                </Button>
              )) : (
                <Button size="sm" variant="ghost" className={css.compactAction} disabled={disabled}
                  data-promise-id={item.id} data-status="pending" onClick={handlePromiseStatusClick}>
                  {t('lifeUndoPromiseDone')}
                </Button>
              )}
              <Button size="sm" variant="ghost" className={`${css.compactAction} ${css.dangerAction}`} disabled={disabled}
                data-promise-id={item.id} onClick={handleRequestRemovePromiseClick}>
                {t('lifeRemove')}
              </Button>
            </div>
          </li>
        )
        const groups = [
          { key: 'pending', label: 'lifePromisesPendingGroup' as const, items: pendingPromises },
          { key: 'settled', label: 'lifePromisesSettledGroup' as const, items: settledPromises },
        ].filter(group => group.items.length > 0)
        return (
          <div className={css.promiseGroups}>
            {groups.map(group => (
              <div key={group.key} className={css.promiseGroup} data-promise-group={group.key}>
                <div className={css.promiseGroupHeader}>
                  <span className={css.promiseGroupLabel}>{t(group.label)}</span>
                  <span className={css.promiseGroupCount}>{group.items.length}</span>
                </div>
                <ol className={css.promiseList}>{group.items.map(renderPromiseItem)}</ol>
              </div>
            ))}
          </div>
        )
      })()}
      <Modal open={remove !== null && active} title={t('lifeRemovePromise')} closeLabel={t('lifeClose')} onClose={handleCloseRemovePromise}
        footer={<><Button disabled={disabled} onClick={handleCancelRemovePromise}>{t('lifeCancel')}</Button><Button variant="outline" className={css.dangerConfirmBtn} disabled={disabled}
          onClick={handleConfirmRemovePromise}>{t('lifeConfirmRemove')}</Button></>}>
        <p>{remove?.text}</p></Modal>
    </HomeCard>
    {resolvedMilestones.length > 0 && <HomeCard title={t('lifeMilestonesTitle')}
      extra={<span className={css.inlineStatusReadout}>{achievedMilestoneCount} / {resolvedMilestones.length}</span>}>
      <ol className={css.milestoneGrid}>
        {resolvedMilestones.map(milestone => (
          <li key={milestone.id} className={css.milestoneItem} data-achieved={milestone.achieved ? 'true' : 'false'}>
            <article>
              <div className={css.timelineMeta}>
                <div className={css.milestoneTitle}>
                  <small className={css.milestoneStatus}>
                    {t(milestone.achieved ? 'lifeMilestoneAchieved' : 'lifeMilestonePending')}
                  </small>
                  <strong>{milestone.title}</strong>
                </div>
                {milestone.achievedAt !== undefined && Number.isFinite(milestone.achievedAt) && milestone.achievedAt > 0 && (
                  <small>{localDay(new Date(milestone.achievedAt))}</small>
                )}
              </div>
              <p className={css.milestoneDetail}>{milestone.detail}</p>
            </article>
          </li>
        ))}
      </ol>
    </HomeCard>}
    <HomeCard
      title={t('lifeSettingsTitle')}
      extra={
        <>
          {anySettingsDirty && <span className={homeCss.unsavedMark} role="img" aria-label={t('lifeUnsavedChanges')} />}
          <span className={css.inlineStatusReadout} data-status={committedAutoEnabled ? 'active' : 'manual'}>
            {t(committedAutoEnabled ? 'lifeAutoScheduleActiveBadge' : 'lifeManualOnly')}
          </span>
        </>
      }
    >
      <div className={css.toggleGrid}>
        {([
          { key: 'moodEnabled', labelKey: 'lifeMoodEnabled', checked: settings.moodEnabled },
          { key: 'diaryEnabled', labelKey: 'lifeDiaryEnabled', checked: settings.diaryEnabled },
          { key: 'reviewEnabled', labelKey: 'lifeReviewEnabled', checked: settings.reviewEnabled },
          { key: 'promiseEnabled', labelKey: 'lifePromiseEnabled', checked: settings.promiseEnabled },
        ] as const).map(item => (
          <LifeSettingCheckbox
            key={item.key}
            settingKey={item.key}
            label={t(item.labelKey)}
            checked={item.checked}
            disabled={disabled}
            onEdit={edit}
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
          onChange={handleDiaryHourChange}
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
          onChange={handleReviewMonthlyDayChange}
        />
      </div>
      {!committedAutoEnabled && (
        <p className={css.inlineHint}>
          {t(hasScheduler ? 'lifeAutoSchedulePausedHint' : 'lifeNoSchedulerHint')}
        </p>
      )}
      <section className={css.settingsSubSection} aria-label={t('lifeAutoScheduleTitle')}>
        <div className={css.sectionHead}>
          <h3>{t('lifeAutoScheduleTitle')}</h3>
        </div>
        <p className={css.paneHint}>{t(hasScheduler ? 'lifeAutoScheduleDefaultOnHint' : 'lifeAutoScheduleHint')}</p>
        <div className={css.toggleRow}>
          <Checkbox
            label={t('lifeAutoScheduleEnabled')}
            checked={autoEnabled}
            disabled={disabled || !hasScheduler}
            onChange={handleAutoEnabledChange}
          />
        </div>
        <div className={css.fields}>
          <div className={homeCss.homeField}>
            <label htmlFor={selectId}>{t('lifeAutoScheduleSession')}</label>
            <select
              id={selectId}
              className={homeCss.selectInput}
              value={selectedSessionId}
              disabled={disabled || !hasScheduler || !autoEnabled}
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
          <Button variant="ghost" disabled={disabled} onClick={handleDiscardSettings}>
            {t('lifeDiscardChanges')}
          </Button>
        )}
        <Button variant="primary" disabled={disabled || !anySettingsDirty}
          title={!anySettingsDirty ? t('lifeModifyToSaveHint') : undefined} onClick={handleSaveSettings}>
          {t('lifeSaveSettings')}
        </Button>
      </div>
    </HomeCard>
  </div>
}

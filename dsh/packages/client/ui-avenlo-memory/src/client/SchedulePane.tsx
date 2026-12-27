/** 搭子日程面板：展示今日/明日日程、作息与时段编辑、最近七天历史日程及手动日程编辑。 */
import type React from 'react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DayPlan, DayPlanItem, LifeOverview, LifeSettings } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard } from './HomeCard.tsx'
import {
  emotionTone,
  formatScheduleHour,
  localDay,
  parseScheduleHour,
  planMinute,
  shiftDay,
  validPlanItem,
  type LifestylePanelsProps,
  type Run,
  type Translate,
} from './lifestyle-helpers.ts'
import { NumberField, TextArea, TextField } from './LifestyleFields.tsx'
import css from './LifestylePanels.module.css'
import homeCss from './MemoryEntry.module.css'

type PlanItemDraft = { id: string; item: DayPlanItem }
type PlanDraft = { expected: DayPlan | null; date: string; title: string; mood: string; items: PlanItemDraft[] }
type BlockRowDraft = { id: string; startText: string; endText: string; text: string }
const PLAN_PREVIEW_SIZE = 4
const BUILTIN_TEMPLATE_HINT_RE = /^内置.+作息模板/u

function normalizePlanHint(raw: string, t: Translate): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  return BUILTIN_TEMPLATE_HINT_RE.test(trimmed) ? t('lifeDefaultPlanHint') : trimmed
}

function ScheduleBlockRow({
  index,
  row,
  rowInvalid,
  validText,
  disabled,
  t,
  onPatch,
  onRemove,
}: {
  readonly index: number
  readonly row: BlockRowDraft
  readonly rowInvalid: boolean
  readonly validText: boolean
  readonly disabled: boolean
  readonly t: Translate
  readonly onPatch: (id: string, patch: Partial<Omit<BlockRowDraft, 'id'>>) => void
  readonly onRemove: (id: string) => void
}) {
  const handleStartChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    onPatch(row.id, { startText: event.currentTarget.value })
  }, [onPatch, row.id])
  const handleEndChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    onPatch(row.id, { endText: event.currentTarget.value })
  }, [onPatch, row.id])
  const handleTextChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    onPatch(row.id, { text: event.currentTarget.value })
  }, [onPatch, row.id])
  const handleRemoveClick = useCallback(() => { onRemove(row.id) }, [onRemove, row.id])
  return (
    <div className={css.blockRow} data-invalid={rowInvalid ? 'true' : undefined}>
      <Input
        className={`${homeCss.homeInput ?? ''} ${homeCss.numberInput ?? ''} ${css.blockTimeInput ?? ''}`}
        type="text"
        inputMode="numeric"
        maxLength={5}
        placeholder={formatScheduleHour(8)}
        aria-label={`${t('lifePlanStart')} ${index + 1}`}
        aria-invalid={rowInvalid || undefined}
        value={row.startText}
        disabled={disabled}
        onChange={handleStartChange}
      />
      <Input
        className={`${homeCss.homeInput ?? ''} ${homeCss.numberInput ?? ''} ${css.blockTimeInput ?? ''}`}
        type="text"
        inputMode="numeric"
        maxLength={5}
        placeholder={formatScheduleHour(9)}
        aria-label={`${t('lifePlanEnd')} ${index + 1}`}
        aria-invalid={rowInvalid || undefined}
        value={row.endText}
        disabled={disabled}
        onChange={handleEndChange}
      />
      <Input
        className={`${homeCss.homeInput ?? ''} ${css.blockActivityInput ?? ''}`}
        type="text"
        maxLength={200}
        placeholder={t('lifePlanActivity')}
        aria-label={`${t('lifePlanActivity')} ${index + 1}`}
        aria-invalid={(row.text.length > 0 && !validText) || undefined}
        value={row.text}
        disabled={disabled}
        onChange={handleTextChange}
      />
      <Button
        size="sm"
        variant="ghost"
        className={`${css.compactAction} ${css.dangerAction}`}
        disabled={disabled}
        onClick={handleRemoveClick}
      >
        {t('lifeRemove')}
      </Button>
    </div>
  )
}

function PlanSegmentRow({
  entry,
  index,
  disabled,
  t,
  onSetItem,
  onRemove,
}: {
  readonly entry: PlanItemDraft
  readonly index: number
  readonly disabled: boolean
  readonly t: Translate
  readonly onSetItem: (id: string, key: keyof DayPlanItem, value: string) => void
  readonly onRemove: (id: string) => void
}) {
  const handleStart = useCallback((value: string) => { onSetItem(entry.id, 'start', value) }, [entry.id, onSetItem])
  const handleEnd = useCallback((value: string) => { onSetItem(entry.id, 'end', value) }, [entry.id, onSetItem])
  const handleActivity = useCallback((value: string) => { onSetItem(entry.id, 'activity', value) }, [entry.id, onSetItem])
  const handleLocation = useCallback((value: string) => { onSetItem(entry.id, 'location', value) }, [entry.id, onSetItem])
  const handleDetail = useCallback((value: string) => { onSetItem(entry.id, 'detail', value) }, [entry.id, onSetItem])
  const handleWith = useCallback((value: string) => { onSetItem(entry.id, 'with', value) }, [entry.id, onSetItem])
  const handleRemoveClick = useCallback(() => { onRemove(entry.id) }, [entry.id, onRemove])
  return (
    <div className={css.segment}>
      <div className={css.segmentFields}>
        <TextField label={`${t('lifePlanStart')} ${index + 1}`} value={entry.item.start} disabled={disabled} onChange={handleStart} />
        <TextField label={`${t('lifePlanEnd')} ${index + 1}`} value={entry.item.end} disabled={disabled} onChange={handleEnd} />
        <TextField label={`${t('lifePlanActivity')} ${index + 1}`} value={entry.item.activity} disabled={disabled} onChange={handleActivity} />
        <TextField label={`${t('lifePlanLocation')} ${index + 1}`} value={entry.item.location} disabled={disabled} onChange={handleLocation} />
        <TextField label={`${t('lifePlanDetail')} ${index + 1}`} value={entry.item.detail} disabled={disabled} onChange={handleDetail} />
        <TextField label={`${t('lifePlanWith')} ${index + 1}`} value={entry.item.with} disabled={disabled} onChange={handleWith} />
      </div>
      {!validPlanItem(entry.item) && <p className={css.paneHint} role="alert">{t('lifePlanSegmentInvalid')}</p>}
      <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={handleRemoveClick}>{t('lifeRemoveSegment')} {index + 1}</Button>
    </div>
  )
}

function PlanCard({ minute, title, day, date, kind, t, disabled, canGenerate, run, onGenerate, hint }: {
  hint: string
  minute?: number | undefined
  title: string
  day: DayPlan | null
  date: string
  kind: 'dayplan' | 'tomorrow'
  t: Translate
  disabled: boolean
  canGenerate: boolean
  run: Run
  onGenerate: LifestylePanelsProps['onGenerate']
}) {
  const timelineId = useId()
  const [expanded, setExpanded] = useState(false)
  const handleToggleExpand = useCallback(() => { setExpanded(prev => !prev) }, [])
  const handleGenerateClick = useCallback(() => {
    if (onGenerate !== undefined) run(signal => onGenerate(kind, date, signal), true)
  }, [date, kind, onGenerate, run])
  const items = day?.items ?? []
  const firstLocation = items[0]?.location.trim()
  const sharedLocation = items.length > 1 && firstLocation && items.every(item => item.location.trim() === firstLocation)
    ? firstLocation
    : ''
  const currentIndex = minute === undefined ? -1 : items.findIndex((item) => {
    const start = planMinute(item.start, false)
    const end = planMinute(item.end, true)
    return start !== null && end !== null && start <= minute && minute < end
  })
  // Keep the current activity and adjacent plans on screen, including late at night.
  const canExpand = items.length > PLAN_PREVIEW_SIZE
  const anchor = currentIndex >= 0 || minute === undefined
    ? currentIndex
    : items.findIndex(item => (planMinute(item.start, false) ?? -1) > minute)
  const start = expanded || !canExpand ? 0 : Math.max(0, Math.min(
    anchor < 0 && minute !== undefined ? items.length : anchor - 1,
    items.length - PLAN_PREVIEW_SIZE,
  ))
  const visibleItems = expanded ? items : items.slice(start, start + PLAN_PREVIEW_SIZE)
  const showDetails = expanded || !canExpand
  const badge = day
    ? (day.dayType ? <span className={css.inlineStatusReadout}>{day.dayType}</span> : undefined)
    : <span className={css.inlineStatusReadout}>{t('lifeNotSet')}</span>
  return <HomeCard title={title} {...(badge === undefined ? {} : { extra: badge })}>
    {day ? <>
      <div className={css.planHead}>
        <p className={css.planTitle}>
          {day.title}
          {day.mood && <span className={`${css.planMood} ${css[emotionTone(day.mood).mood]}`}>（{day.mood}）</span>}
        </p>
        <p className={css.planMeta}>
          {day.date}　{day.items.length} {t('lifeSegments')}
          {sharedLocation && <>　{t('lifeNowLocation').replace('{location}', () => sharedLocation)}</>}
        </p>
        {hint && <p className={css.planHint}>{hint}</p>}
      </div>
      <ol id={timelineId} className={css.planTimeline}>{visibleItems.map((item, index) => {
        const current = currentIndex === start + index
        const detail = [!sharedLocation && item.location, showDetails && item.detail, item.with].filter(Boolean).join('　')
        return (
          <li key={`${item.start}-${item.end}-${start + index}`} className={css.planItem} aria-current={current ? 'time' : undefined}>
            <time className={css.planTime}>{item.start.padStart(5, '0')}–{item.end.padStart(5, '0')}</time>
            <span className={css.planActivity}>
              <strong>{item.activity}</strong>
              {current && <span className={css.currentLabel}>{t('lifeNowMarker')}</span>}
              {detail && <span className={css.planDetail}>{detail}</span>}
            </span>
          </li>
        )
      })}</ol>
    </> : <div className={css.planEmpty}><p className={css.emptyTitle}>{t('lifeDayplanEmpty')}</p></div>}
    {(canExpand || (kind === 'tomorrow' && onGenerate !== undefined)) && <div className={css.planFooter}>
      {canExpand && <Button variant="ghost" className={css.jumpLink} aria-controls={timelineId} aria-expanded={expanded} onClick={handleToggleExpand}>
        {expanded ? t('lifeCollapsePlan') : t('lifeExpandPlan').replace('{count}', String(items.length))}
      </Button>}
      {kind === 'tomorrow' && onGenerate !== undefined && <Button variant={day ? 'outline' : 'primary'} disabled={disabled || !canGenerate || !date} onClick={handleGenerateClick}>
        {t(day ? 'lifeReplanTomorrow' : 'lifeGenerateTomorrow')}
      </Button>}
    </div>}
  </HomeCard>
}

function nextFreeScheduleSlot(
  blocks: readonly LifeOverview['schedule']['blocks'][number][],
  wakeHour: number,
): { start: number; end: number; text: string } {
  const sorted = [...blocks]
    .filter(item => item.start >= 0 && item.end > item.start && item.end <= 24)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const startFrom = Number.isFinite(wakeHour) && wakeHour >= 0 && wakeHour < 23 ? wakeHour : 8
  let cursor = startFrom
  for (const block of sorted) {
    if (block.start - cursor >= 1) {
      return { start: cursor, end: Math.min(24, cursor + 1), text: '' }
    }
    if (block.end > cursor) cursor = block.end
  }
  if (cursor < 23.5) {
    return { start: cursor, end: Math.min(24, cursor + 1), text: '' }
  }
  const tail = sorted.at(-1)
  const fallbackStart = tail !== undefined && tail.end < 24 ? tail.end : Math.max(0, Math.min(23, startFrom))
  return { start: fallbackStart, end: Math.min(24, fallbackStart + 1), text: '' }
}

/**
 * 渲染今日/明日日程卡、作息与时段配置、最近七天历史以及指定日手动编辑区。
 * @param props - 生活快照、日期基线读取、生成能力开关、操作队列及提交回调。
 * @returns 日程子页面容器；当 `life` 尚未就绪时返回 `null`。
 */
export function SchedulePane({
  active, life, t, disabled, canGenerate, hasScheduler = false, run, onLife, onGenerate, onRefresh, readDayPlan, currentDay,
}: {
  active: boolean
  readDayPlan: LifestylePanelsProps['readDayPlan']
  currentDay?: string | undefined
  life: LifeOverview | undefined
  t: Translate
  disabled: boolean
  canGenerate: boolean
  hasScheduler?: boolean | undefined
  run: Run
  onLife: LifestylePanelsProps['onLife']
  onGenerate: LifestylePanelsProps['onGenerate']
  onRefresh?: (() => void) | undefined
}) {
  const [date, setDate] = useState(() => currentDay ?? localDay())
  const [scheduleDraft, setScheduleDraft] = useState<Partial<Pick<LifeOverview['schedule'], 'wakeHour' | 'sleepHour' | 'note'>>>({})
  type Blocks = LifeOverview['schedule']['blocks']
  const nextDraftIdRef = useRef(0)
  const nextDraftId = useCallback((prefix: string): string => {
    nextDraftIdRef.current += 1
    return `${prefix}-${nextDraftIdRef.current}`
  }, [])
  const [blockDraft, setBlockDraft] = useState<{ previous: Blocks; rows: BlockRowDraft[] } | null>(null)
  const [showAllBlocks, setShowAllBlocks] = useState(false)
  const blocksId = useId()
  const [settingsDraft, setSettingsDraft] = useState<Partial<LifeSettings>>({})
  const [plan, setPlan] = useState<PlanDraft | null>(null)
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (!active) return
    let timer: number
    const tick = () => {
      window.clearTimeout(timer)
      const time = new Date()
      setNow(time)
      timer = window.setTimeout(tick, 60_000 - time.getTime() % 60_000)
    }
    tick()
    window.addEventListener('focus', tick)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', tick)
    }
  }, [active])
  const previousDay = useRef(currentDay ?? localDay())
  useEffect(() => {
    if (currentDay && previousDay.current !== currentDay) {
      const previous = previousDay.current
      setDate(selected => selected === previous ? currentDay : selected)
      previousDay.current = currentDay
    }
  }, [currentDay])
  const toSavedBlockRows = useCallback((list: Blocks): BlockRowDraft[] => {
    const counts = new Map<string, number>()
    return list.map((block) => {
      const base = `${block.start}|${block.end}|${block.text}`
      const occurrence = (counts.get(base) ?? 0) + 1
      counts.set(base, occurrence)
      return {
        id: `saved:${base}:${occurrence}`,
        startText: formatScheduleHour(block.start),
        endText: formatScheduleHour(block.end),
        text: block.text,
      }
    })
  }, [])
  const today = currentDay ?? life?.today?.date ?? localDay()
  const schedule = life ? { ...life.schedule, ...scheduleDraft } : undefined
  const blockRows = blockDraft?.rows ?? (schedule ? toSavedBlockRows(schedule.blocks) : [])
  const parsedRows = blockRows.map((row, index) => {
    const start = parseScheduleHour(row.startText, false)
    const end = parseScheduleHour(row.endText, true)
    const validTimeRange = start !== null && end !== null && start < end
    const validText = row.text.trim().length > 0 && Array.from(row.text).length <= 200
    return { index, row, start, end, validTimeRange, validText }
  })
  type ValidTimeEntry = {
    index: number
    row: BlockRowDraft
    start: number
    end: number
    validTimeRange: true
    validText: boolean
  }
  const validTimeEntries = parsedRows.filter((item): item is ValidTimeEntry => item.validTimeRange)
  const scheduledRanges: Blocks = validTimeEntries.map(item => ({ start: item.start, end: item.end, text: item.row.text }))
  const validBlocks: Blocks = validTimeEntries
    .filter(item => item.validText)
    .map(item => ({ start: item.start, end: item.end, text: item.row.text }))
  const settingsDirty = Object.keys(settingsDraft).length > 0
  const scheduleDirty = Object.keys(scheduleDraft).length > 0 || blockDraft !== null
  const scheduleBlocks = schedule?.blocks
  const editBlockRows = useCallback((edit: (list: BlockRowDraft[]) => BlockRowDraft[]) => {
    const baseBlocks = scheduleBlocks ?? []
    setBlockDraft(draft => ({
      previous: draft?.previous ?? baseBlocks,
      rows: edit(draft?.rows ?? toSavedBlockRows(baseBlocks)),
    }))
  }, [scheduleBlocks, toSavedBlockRows])
  const patchBlockRow = useCallback((id: string, patch: Partial<Omit<BlockRowDraft, 'id'>>) => {
    editBlockRows(list => list.map(row => row.id === id ? { ...row, ...patch } : row))
  }, [editBlockRows])
  const removeBlockRow = useCallback((id: string) => {
    editBlockRows(list => list.filter(current => current.id !== id))
  }, [editBlockRows])
  const setSetting = useCallback(<K extends keyof LifeSettings>(key: K, value: LifeSettings[K]) => {
    setSettingsDraft(previous => ({ ...previous, [key]: value }))
  }, [])
  const setItem = useCallback((id: string, key: keyof DayPlanItem, value: string) => {
    setPlan(previous => previous && ({
      ...previous,
      items: previous.items.map(entry => entry.id === id ? { ...entry, item: { ...entry.item, [key]: value } } : entry),
    }))
  }, [])
  const removePlanItem = useCallback((id: string) => {
    setPlan(previous => previous && ({ ...previous, items: previous.items.filter(current => current.id !== id) }))
  }, [])
  const handleScheduleEnabledChange = useCallback((value: boolean) => { setSetting('scheduleEnabled', value) }, [setSetting])
  const handleDayplanEnabledChange = useCallback((value: boolean) => { setSetting('dayplanEnabled', value) }, [setSetting])
  const handleScheduleIntervalChange = useCallback((value: number) => { setSetting('scheduleEvolveHours', value) }, [setSetting])
  const handleDayplanHourChange = useCallback((value: number) => { setSetting('dayplanHour', value) }, [setSetting])
  const handleWakeHourChange = useCallback((value: number) => { setScheduleDraft(previous => ({ ...previous, wakeHour: value })) }, [])
  const handleSleepHourChange = useCallback((value: number) => { setScheduleDraft(previous => ({ ...previous, sleepHour: value })) }, [])
  const handleScheduleNoteChange = useCallback((value: string) => { setScheduleDraft(previous => ({ ...previous, note: value })) }, [])
  const handleAddScheduleBlock = useCallback(() => {
    const nextSlot = nextFreeScheduleSlot(scheduledRanges, schedule?.wakeHour ?? 8)
    setShowAllBlocks(true)
    editBlockRows(list => [...list, {
      id: nextDraftId('block'),
      startText: formatScheduleHour(nextSlot.start),
      endText: formatScheduleHour(nextSlot.end),
      text: nextSlot.text,
    }])
  }, [editBlockRows, nextDraftId, schedule?.wakeHour, scheduledRanges])
  const handleToggleShowAllBlocks = useCallback(() => { setShowAllBlocks(prev => !prev) }, [])
  const handleDiscardRoutine = useCallback(() => {
    setSettingsDraft({})
    setScheduleDraft({})
    setBlockDraft(null)
  }, [])
  const handleSaveRoutine = useCallback(() => {
    if (!schedule) return
    const pendingSettings = settingsDirty ? { ...settingsDraft } : null
    const pendingSchedule = scheduleDirty
      ? {
        wakeHour: schedule.wakeHour,
        sleepHour: schedule.sleepHour,
        note: schedule.note,
        ...(blockDraft === null ? {} : { blocks: validBlocks, expectedBlocks: blockDraft.previous }),
      }
      : null
    run(async (signal) => {
      let settingsSaved = false
      try {
        if (pendingSettings !== null) {
          await onLife({ kind: 'settings', settings: pendingSettings }, signal)
          settingsSaved = true
          if (!signal.aborted) setSettingsDraft({})
        }
        if (pendingSchedule !== null) {
          await onLife({ kind: 'schedule', ...pendingSchedule }, signal)
          if (!signal.aborted) {
            setScheduleDraft({})
            setBlockDraft(null)
          }
        }
      } catch (cause) {
        if (settingsSaved && !signal.aborted) onRefresh?.()
        throw cause
      }
    })
  }, [blockDraft, onLife, onRefresh, run, schedule, scheduleDirty, settingsDirty, settingsDraft, validBlocks])
  const handleThinkSchedule = useCallback(() => {
    if (onGenerate !== undefined) run(signal => onGenerate('schedule', today, signal), true)
  }, [onGenerate, run, today])
  const handleEditSelectedPlan = useCallback(() => {
    const targetDate = date
    run(async (signal) => {
      if (!readDayPlan) throw new Error(t('lifeReadFailed'))
      const baseline = structuredClone(await readDayPlan(targetDate, signal))
      if (!signal.aborted) setPlan({
        date: targetDate,
        expected: baseline,
        title: baseline?.title ?? '',
        mood: baseline?.mood ?? '',
        items: baseline?.items.map(item => ({ id: nextDraftId('plan'), item: { ...item } })) ?? [],
      })
    }, false, undefined, true)
  }, [date, nextDraftId, readDayPlan, run, t])
  const handleGenerateSelectedPlan = useCallback(() => {
    if (onGenerate !== undefined) run(signal => onGenerate('dayplan', date, signal), true)
  }, [date, onGenerate, run])
  const handlePlanTitleChange = useCallback((value: string) => {
    setPlan(previous => previous && ({ ...previous, title: value }))
  }, [])
  const handlePlanMoodChange = useCallback((value: string) => {
    setPlan(previous => previous && ({ ...previous, mood: value }))
  }, [])
  const handleAddPlanSegment = useCallback(() => {
    setPlan(previous => previous && ({
      ...previous,
      items: [...previous.items, { id: nextDraftId('plan'), item: { start: '', end: '', activity: '', location: '', detail: '', with: '' } }],
    }))
  }, [nextDraftId])
  const handleSavePlan = useCallback(() => {
    if (!plan) return
    const clearStaleHint = plan.expected !== null
      && plan.expected.hint.trim().length > 0
      && plan.expected.source !== 'owner-ui'
    run(signal => onLife({
      kind: 'dayplan', expected: plan.expected, date: plan.date, title: plan.title.trim(), mood: plan.mood, items: plan.items.map(entry => entry.item),
      ...(clearStaleHint ? { hint: '' } : {}),
    }, signal), false, () => { setPlan(null) })
  }, [onLife, plan, run])
  const handleCancelPlan = useCallback(() => { setPlan(null) }, [])
  if (!life || !schedule) return null
  const tomorrow = shiftDay(today, 1)
  const todayPlan = life.today?.date === today ? life.today : null
  const tomorrowPlan = life.tomorrow?.date === tomorrow ? life.tomorrow : null
  const todayHint = normalizePlanHint(todayPlan?.hint ?? '', t)
  const tomorrowHint = normalizePlanHint(tomorrowPlan?.hint ?? '', t)
  const commonHint = todayHint === tomorrowHint ? todayHint : ''
  const settings = { ...life.settings, ...settingsDraft }
  const sortedTimeEntries = [...validTimeEntries].sort((a, b) => a.start - b.start || a.end - b.end)
  const overlappingRows = new Set<number>()
  let maxEndEntry = sortedTimeEntries[0]
  for (let i = 1; i < sortedTimeEntries.length; i += 1) {
    const curr = sortedTimeEntries[i]
    if (maxEndEntry === undefined || curr === undefined) continue
    if (maxEndEntry.end > curr.start) {
      overlappingRows.add(maxEndEntry.index)
      overlappingRows.add(curr.index)
    }
    if (curr.end > maxEndEntry.end) {
      maxEndEntry = curr
    }
  }
  const hasOverlap = overlappingRows.size > 0
  const invalidTimeBlocks = parsedRows.some(item => !item.validTimeRange) || hasOverlap
  const hasIncompleteText = parsedRows.some(item => !item.validText)
  const canFoldBlocks = parsedRows.length > PLAN_PREVIEW_SIZE && !invalidTimeBlocks && !hasIncompleteText
  const displayedRows = canFoldBlocks && !showAllBlocks ? parsedRows.slice(0, PLAN_PREVIEW_SIZE) : parsedRows
  const autoActive = hasScheduler
    ? life.settings.autoScheduleEnabled !== false
    : life.settings.autoScheduleEnabled === true
  const anyRoutineDirty = settingsDirty || scheduleDirty
  const saveRoutineDisabled = disabled
    || !anyRoutineDirty
    || (scheduleDirty && (invalidTimeBlocks || hasIncompleteText))
  const rawRoutineTitle = t('lifeRoutine')
  const routineCardTitle = rawRoutineTitle === '作息'
    ? '作息时间'
    : rawRoutineTitle === 'Routine'
      ? 'Routine schedule'
      : rawRoutineTitle
  return <div className={css.pane}>
    {onGenerate && !canGenerate && <p className={css.inlineHint}>{t('lifeChooseSession')}</p>}
    <div className={css.planOverview}>
      <PlanCard minute={today === localDay(now) ? now.getHours() * 60 + now.getMinutes() : undefined} title={t('lifeToday')} day={todayPlan} hint={commonHint ? '' : todayHint} date={today} kind="dayplan" t={t} disabled={disabled} canGenerate={false} run={run} onGenerate={undefined} />
      <PlanCard title={t('lifeTomorrow')} day={tomorrowPlan} hint={commonHint ? '' : tomorrowHint} date={tomorrow} kind="tomorrow" t={t} disabled={disabled} canGenerate={canGenerate && settings.dayplanEnabled} run={run} onGenerate={onGenerate} />
    </div>
    {commonHint && <p className={css.planHint}>{commonHint}</p>}
    <HomeCard
      title={routineCardTitle}
      extra={
        <>
          {anyRoutineDirty && <span className={homeCss.unsavedMark} role="img" aria-label={t('lifeUnsavedChanges')} />}
          <span className={css.inlineStatusReadout} data-status={autoActive ? 'active' : 'manual'}>
            {t(autoActive ? 'lifeAutoScheduleActiveBadge' : 'lifeManualOnly')}
          </span>
        </>
      }
    >
      <div className={css.toggleRow}>
        <Checkbox label={t('lifeScheduleEnabled')} checked={settings.scheduleEnabled} disabled={disabled} onChange={handleScheduleEnabledChange} />
        <Checkbox label={t('lifeDayplanEnabled')} checked={settings.dayplanEnabled} disabled={disabled} onChange={handleDayplanEnabledChange} />
      </div>
      <div className={css.fieldGrid}>
        <NumberField
          label={t('lifeScheduleInterval')}
          min={4}
          max={168}
          value={settings.scheduleEvolveHours}
          disabled={disabled}
          onChange={handleScheduleIntervalChange}
        />
        <NumberField
          label={t('lifeDayplanHour')}
          min={0}
          max={23}
          value={settings.dayplanHour}
          disabled={disabled}
          onChange={handleDayplanHourChange}
        />
        <NumberField label={t('lifeWakeHour')} min={0} max={23} value={schedule.wakeHour} disabled={disabled} onChange={handleWakeHourChange} />
        <NumberField label={t('lifeSleepHour')} min={0} max={23} value={schedule.sleepHour} disabled={disabled} onChange={handleSleepHourChange} />
      </div>
      {!autoActive && <p className={css.inlineHint}>{t(hasScheduler ? 'lifeAutoSchedulePausedHint' : 'lifeNoSchedulerHint')}</p>}
      <TextArea label={t('lifeScheduleNote')} value={schedule.note} disabled={disabled} maxLength={200} rows={2} onChange={handleScheduleNoteChange} />
      <div className={css.groupDivider} aria-hidden="true" />
      <div className={css.subSection}>
        <div className={css.subSectionHead}>
          <h3 className={css.subHeading}>{t('lifeScheduleBlocks')}</h3>
          <Button
            size="sm"
            variant="outline"
            className={css.compactAction}
            disabled={disabled}
            onClick={handleAddScheduleBlock}
          >
            {t('lifeAddScheduleBlock')}
          </Button>
        </div>
        <p className={css.paneHint}>{t('lifePlanTimeHint')}</p>
        {blockRows.length > 0 && (
          <div className={css.blockTable} id={blocksId}>
            <div className={css.blockTableHead} aria-hidden="true">
              <span>{t('lifePlanStart')}</span>
              <span>{t('lifePlanEnd')}</span>
              <span>{t('lifePlanActivity')}</span>
              <span />
            </div>
            {displayedRows.map(({ index, row, validTimeRange, validText }) => (
              <ScheduleBlockRow
                key={row.id}
                index={index}
                row={row}
                rowInvalid={!validTimeRange || overlappingRows.has(index)}
                validText={validText}
                disabled={disabled}
                t={t}
                onPatch={patchBlockRow}
                onRemove={removeBlockRow}
              />
            ))}
          </div>
        )}
        {canFoldBlocks && <Button variant="ghost" className={css.jumpLink} aria-controls={blocksId} aria-expanded={showAllBlocks} onClick={handleToggleShowAllBlocks}>
          {showAllBlocks ? t('lifeCollapsePlan') : t('lifeExpandPlan').replace('{count}', String(parsedRows.length))}
        </Button>}
        {invalidTimeBlocks && <p role="alert" className={css.alertText}>{t('lifeInvalidScheduleBlock')}</p>}
      </div>
      <div className={css.footerRow}>
        {anyRoutineDirty && (
          <>
            <span className={css.dirtyStatus}>{t('lifeUnsavedChanges')}</span>
            <Button
              variant="ghost"
              disabled={disabled}
              onClick={handleDiscardRoutine}
            >
              {t('lifeDiscardChanges')}
            </Button>
          </>
        )}
        <Button
          variant="primary"
          disabled={saveRoutineDisabled}
          title={scheduleDirty && invalidTimeBlocks
            ? t('lifeInvalidScheduleBlock')
            : !anyRoutineDirty
              ? t('lifeScheduleModifyToSaveHint')
              : undefined}
          onClick={handleSaveRoutine}
        >
          {t('lifeSaveSchedule')}
        </Button>
        {onGenerate && <Button variant="outline" disabled={disabled || !canGenerate || !settings.scheduleEnabled} onClick={handleThinkSchedule}>{t('lifeThink')}</Button>}
      </div>
    </HomeCard>
    <HomeCard
      title={t('lifeRecentDays')}
      {...(life.history.length === 0 && css.compactEmptyCard !== undefined
        ? { className: css.compactEmptyCard }
        : {})}
    >
      {life.history.length === 0
        ? <p className={css.emptyLine}>{t('lifeHistoryEmpty')}</p>
        : <ol className={css.historyList}>{[...life.history].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 7).map(day => <li
          className={css.historyRow} key={day.date}>
          <time className={css.historyDate}>{day.date}</time><span className={css.historyTitle}>{day.title}{day.mood && `（${day.mood}）`}</span><small className={css.historyCount}>{day.items.length} {t('lifeSegments')}</small>
        </li>)}</ol>}
    </HomeCard>
    <HomeCard
      title={t('lifeManualPlan')}
      extra={plan ? <span className={homeCss.unsavedMark} role="img" aria-label={t('lifeUnsavedChanges')} /> : undefined}
    >
      <div className={css.toolbarRow}>
        <div className={css.planDate}><TextField label={t('lifePlanDate')} type="date" value={date} disabled={disabled} onChange={setDate} /></div>
        <div className={css.toolbarActions}>
          <Button variant="outline" disabled={disabled || !date} onClick={handleEditSelectedPlan}>{t('lifeEditSelectedPlan')}</Button>
          {onGenerate && <Button variant="outline" disabled={disabled || !canGenerate || !date || !settings.dayplanEnabled} onClick={handleGenerateSelectedPlan}>{t('lifeGenerateSelected')}</Button>}
        </div>
      </div>
      {plan && <div className={css.editor}>
        <p className={css.paneHint}>{plan.date}</p>
        <div className={css.editorGrid}>
          <TextField label={t('lifePlanTitle')} value={plan.title} disabled={disabled} onChange={handlePlanTitleChange} />
          <TextField label={t('lifePlanMood')} value={plan.mood} disabled={disabled} onChange={handlePlanMoodChange} />
        </div>
        <div className={css.sectionHead}><h3>{t('lifePlanItems')}</h3></div>
        <p className={css.paneHint}>{t('lifePlanTimeHint')}</p>
        {plan.items.map((entry, index) => (
          <PlanSegmentRow
            key={entry.id}
            entry={entry}
            index={index}
            disabled={disabled}
            t={t}
            onSetItem={setItem}
            onRemove={removePlanItem}
          />
        ))}
        <div className={css.editorActions}>
          <Button variant="outline" disabled={disabled} onClick={handleAddPlanSegment}>{t('lifeAddSegment')}</Button>
          <Button variant="primary" disabled={disabled || !plan.date || plan.items.length === 0 || plan.items.some(entry => !validPlanItem(entry.item))}
            onClick={handleSavePlan}>{t('lifeSavePlan')}</Button>
          <Button variant="outline" disabled={disabled} onClick={handleCancelPlan}>{t('lifeCancel')}</Button>
        </div>
      </div>}
    </HomeCard>
  </div>
}

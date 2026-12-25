/** 搭子日程面板：展示今日/明日日程、作息与时段编辑、最近七天历史日程及手动日程编辑。 */
import { useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { DayPlan, DayPlanItem, LifeOverview, LifeSettings } from '@deepseek-ai/dsh-avenlo-companion/types'
import { HomeCard, SettingsSection } from './HomeCard.tsx'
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
const PLAN_PREVIEW_SIZE = 4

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
    ? (day.dayType ? <Tag className={css.dayType} tone="info">{day.dayType}</Tag> : undefined)
    : <Tag tone="neutral">{t('lifeNotSet')}</Tag>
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
    {(canExpand || onGenerate) && <div className={css.planFooter}>
      {canExpand && <Button variant="ghost" className={css.jumpLink} aria-controls={timelineId} aria-expanded={expanded} onClick={() => { setExpanded(!expanded) }}>
        {expanded ? t('lifeCollapsePlan') : t('lifeExpandPlan').replace('{count}', String(items.length))}
      </Button>}
      {onGenerate && <Button variant={day ? 'outline' : 'primary'} disabled={disabled || !canGenerate || !date} onClick={() => { run(signal => onGenerate(kind, date, signal), true) }}>
        {t(day ? (kind === 'tomorrow' ? 'lifeReplanTomorrow' : 'lifeReplanToday') : kind === 'tomorrow' ? 'lifeGenerateTomorrow' : 'lifeGenerateToday')}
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
  type BlockRowDraft = { id: string; startText: string; endText: string; text: string }
  const nextDraftIdRef = useRef(0)
  const nextDraftId = (prefix: string): string => {
    nextDraftIdRef.current += 1
    return `${prefix}-${nextDraftIdRef.current}`
  }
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
  if (!life) return null
  const today = currentDay ?? life.today?.date ?? localDay(), tomorrow = shiftDay(today, 1)
  const todayPlan = life.today?.date === today ? life.today : null
  const tomorrowPlan = life.tomorrow?.date === tomorrow ? life.tomorrow : null
  const todayHint = todayPlan?.hint.trim() ?? ''
  const tomorrowHint = tomorrowPlan?.hint.trim() ?? ''
  const commonHint = todayHint === tomorrowHint ? todayHint : ''
  const schedule = { ...life.schedule, ...scheduleDraft }, settings = { ...life.settings, ...settingsDraft }
  const toSavedBlockRows = (list: Blocks): BlockRowDraft[] => {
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
  }
  const blockRows = blockDraft?.rows ?? toSavedBlockRows(schedule.blocks)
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
  const editBlockRows = (edit: (list: BlockRowDraft[]) => BlockRowDraft[]) => {
    setBlockDraft(draft => ({
      previous: draft?.previous ?? schedule.blocks,
      rows: edit(draft?.rows ?? toSavedBlockRows(schedule.blocks)),
    }))
  }
  const patchBlockRow = (id: string, patch: Partial<Omit<BlockRowDraft, 'id'>>) => {
    editBlockRows(list => list.map(row => row.id === id ? { ...row, ...patch } : row))
  }
  const setSetting = <K extends keyof LifeSettings>(key: K, value: LifeSettings[K]) => {
    setSettingsDraft(previous => ({ ...previous, [key]: value }))
  }
  const setItem = (id: string, key: keyof DayPlanItem, value: string) => {
    setPlan(previous => previous && ({
      ...previous,
      items: previous.items.map(entry => entry.id === id ? { ...entry, item: { ...entry.item, [key]: value } } : entry),
    }))
  }
  const autoActive = hasScheduler
    ? life.settings.autoScheduleEnabled !== false
    : life.settings.autoScheduleEnabled === true
  const settingsDirty = Object.keys(settingsDraft).length > 0
  const scheduleDirty = Object.keys(scheduleDraft).length > 0 || blockDraft !== null
  const anyRoutineDirty = settingsDirty || scheduleDirty
  const saveRoutineDisabled = disabled
    || !anyRoutineDirty
    || (scheduleDirty && (invalidTimeBlocks || hasIncompleteText))
  return <div className={css.pane}>
    {onGenerate && !canGenerate && <p className={css.inlineHint}>{t('lifeChooseSession')}</p>}
    <div className={css.planOverview}>
      <PlanCard minute={today === localDay(now) ? now.getHours() * 60 + now.getMinutes() : undefined} title={t('lifeToday')} day={todayPlan} hint={commonHint ? '' : todayHint} date={today} kind="dayplan" t={t} disabled={disabled} canGenerate={canGenerate && settings.dayplanEnabled} run={run} onGenerate={onGenerate} />
      <PlanCard title={t('lifeTomorrow')} day={tomorrowPlan} hint={commonHint ? '' : tomorrowHint} date={tomorrow} kind="tomorrow" t={t} disabled={disabled} canGenerate={canGenerate && settings.dayplanEnabled} run={run} onGenerate={onGenerate} />
    </div>
    {commonHint && <p className={css.planHint}>{commonHint}</p>}
    <SettingsSection
      title={t('lifeRoutine')}
      unsaved={anyRoutineDirty ? t('lifeUnsavedChanges') : undefined}
      status={<Tag tone={autoActive ? 'success' : 'neutral'}>{t(autoActive ? 'lifeAutoScheduleActiveBadge' : 'lifeManualOnly')}</Tag>}
    >
      <div className={css.toggleRow}>
        <Checkbox label={t('lifeScheduleEnabled')} checked={settings.scheduleEnabled} disabled={disabled} onChange={(value) => { setSetting('scheduleEnabled', value) }} />
        <Checkbox label={t('lifeDayplanEnabled')} checked={settings.dayplanEnabled} disabled={disabled} onChange={(value) => { setSetting('dayplanEnabled', value) }} />
      </div>
      <div className={css.fieldGrid}>
        <NumberField
          label={t('lifeScheduleInterval')}
          min={4}
          max={168}
          value={settings.scheduleEvolveHours}
          disabled={disabled}
          onChange={(value) => { setSetting('scheduleEvolveHours', value) }}
        />
        <NumberField
          label={t('lifeDayplanHour')}
          min={0}
          max={23}
          value={settings.dayplanHour}
          disabled={disabled}
          onChange={(value) => { setSetting('dayplanHour', value) }}
        />
        <NumberField label={t('lifeWakeHour')} min={0} max={23} value={schedule.wakeHour} disabled={disabled} onChange={(value) => { setScheduleDraft(previous => ({ ...previous, wakeHour: value })) }} />
        <NumberField label={t('lifeSleepHour')} min={0} max={23} value={schedule.sleepHour} disabled={disabled} onChange={(value) => { setScheduleDraft(previous => ({ ...previous, sleepHour: value })) }} />
      </div>
      {!autoActive && <p className={css.inlineHint}>{t(hasScheduler ? 'lifeAutoSchedulePausedHint' : 'lifeNoSchedulerHint')}</p>}
      <TextArea label={t('lifeScheduleNote')} value={schedule.note} disabled={disabled} maxLength={200} rows={2} onChange={(value) => { setScheduleDraft(previous => ({ ...previous, note: value })) }} />
      <div className={css.groupDivider} aria-hidden="true" />
      <div className={css.subSection}>
        <div className={css.subSectionHead}>
          <h3 className={css.subHeading}>{t('lifeScheduleBlocks')}</h3>
          <Button
            size="sm"
            variant="outline"
            className={css.compactAction}
            disabled={disabled}
            onClick={() => {
              const nextSlot = nextFreeScheduleSlot(scheduledRanges, schedule.wakeHour)
              setShowAllBlocks(true)
              editBlockRows(list => [...list, {
                id: nextDraftId('block'),
                startText: formatScheduleHour(nextSlot.start),
                endText: formatScheduleHour(nextSlot.end),
                text: nextSlot.text,
              }])
            }}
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
            {displayedRows.map(({ index, row, validTimeRange, validText }) => {
              const rowInvalid = !validTimeRange || overlappingRows.has(index)
              return (
                <div className={css.blockRow} key={row.id} data-invalid={rowInvalid ? 'true' : undefined}>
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
                    onChange={(event) => { patchBlockRow(row.id, { startText: event.currentTarget.value }) }}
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
                    onChange={(event) => { patchBlockRow(row.id, { endText: event.currentTarget.value }) }}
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
                    onChange={(event) => { patchBlockRow(row.id, { text: event.currentTarget.value }) }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    className={`${css.compactAction} ${css.dangerAction}`}
                    disabled={disabled}
                    onClick={() => { editBlockRows(list => list.filter(current => current.id !== row.id)) }}
                  >
                    {t('lifeRemove')}
                  </Button>
                </div>
              )
            })}
          </div>
        )}
        {canFoldBlocks && <Button variant="ghost" className={css.jumpLink} aria-controls={blocksId} aria-expanded={showAllBlocks} onClick={() => { setShowAllBlocks(!showAllBlocks) }}>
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
              onClick={() => {
                setSettingsDraft({})
                setScheduleDraft({})
                setBlockDraft(null)
              }}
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
          onClick={() => {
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
          }}
        >
          {t('lifeSaveSchedule')}
        </Button>
        {onGenerate && <Button variant="outline" disabled={disabled || !canGenerate || !settings.scheduleEnabled} onClick={() => { run(signal => onGenerate('schedule', today, signal), true) }}>{t('lifeThink')}</Button>}
      </div>
    </SettingsSection>
    <HomeCard title={t('lifeRecentDays')}>
      {life.history.length === 0
        ? <p className={css.emptyLine}>{t('lifeHistoryEmpty')}</p>
        : <ol className={css.historyList}>{[...life.history].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 7).map(day => <li
          className={css.historyRow} key={day.date}>
          <time className={css.historyDate}>{day.date}</time><span className={css.historyTitle}>{day.title}{day.mood && `（${day.mood}）`}</span><small className={css.historyCount}>{day.items.length} {t('lifeSegments')}</small>
        </li>)}</ol>}
    </HomeCard>
    <HomeCard title={t('lifeManualPlan')}>
      <div className={css.toolbarRow}>
        <div className={css.planDate}><TextField label={t('lifePlanDate')} type="date" value={date} disabled={disabled} onChange={setDate} /></div>
        <div className={css.toolbarActions}>
          <Button variant="outline" disabled={disabled || !date} onClick={() => { const targetDate = date; run(async (signal) => {
            if (!readDayPlan) throw new Error(t('lifeReadFailed'))
            const baseline = structuredClone(await readDayPlan(targetDate, signal))
            if (!signal.aborted) setPlan({
              date: targetDate,
              expected: baseline,
              title: baseline?.title ?? '',
              mood: baseline?.mood ?? '',
              items: baseline?.items.map(item => ({ id: nextDraftId('plan'), item: { ...item } })) ?? [],
            })
          }, false, undefined, true) }}>{t('lifeEditSelectedPlan')}</Button>
          {onGenerate && <Button variant="outline" disabled={disabled || !canGenerate || !date || !settings.dayplanEnabled} onClick={() => { run(signal => onGenerate('dayplan', date, signal), true) }}>{t('lifeGenerateSelected')}</Button>}
        </div>
      </div>
      {plan && <div className={css.editor}>
        <p className={css.paneHint}>{plan.date}</p>
        <div className={css.editorGrid}>
          <TextField label={t('lifePlanTitle')} value={plan.title} disabled={disabled} onChange={(value) => { setPlan({ ...plan, title: value }) }} />
          <TextField label={t('lifePlanMood')} value={plan.mood} disabled={disabled} onChange={(value) => { setPlan({ ...plan, mood: value }) }} />
        </div>
        <div className={css.sectionHead}><h3>{t('lifePlanItems')}</h3></div>
        <p className={css.paneHint}>{t('lifePlanTimeHint')}</p>
        {plan.items.map((entry, index) => <div className={css.segment} key={entry.id}>
          <div className={css.segmentFields}>
            {([['start', 'lifePlanStart'], ['end', 'lifePlanEnd'], ['activity', 'lifePlanActivity'], ['location', 'lifePlanLocation'], ['detail', 'lifePlanDetail'], ['with', 'lifePlanWith']] as const).map(([field, label]) =>
              <TextField key={field} label={`${t(label)} ${index + 1}`} value={entry.item[field]} disabled={disabled} onChange={(value) => { setItem(entry.id, field, value) }} />)}
          </div>
          {!validPlanItem(entry.item) && <p className={css.paneHint} role="alert">{t('lifePlanSegmentInvalid')}</p>}
          <Button size="sm" variant="outline" className={css.compactAction} disabled={disabled} onClick={() => { setPlan({ ...plan, items: plan.items.filter(current => current.id !== entry.id) }) }}>{t('lifeRemoveSegment')} {index + 1}</Button>
        </div>)}
        <div className={css.editorActions}>
          <Button variant="outline" disabled={disabled} onClick={() => { setPlan({ ...plan, items: [...plan.items, { id: nextDraftId('plan'), item: { start: '', end: '', activity: '', location: '', detail: '', with: '' } }] }) }}>{t('lifeAddSegment')}</Button>
          <Button variant="primary" disabled={disabled || !plan.date || plan.items.length === 0 || plan.items.some(entry => !validPlanItem(entry.item))}
            onClick={() => {
              const clearStaleHint = plan.expected !== null
                && plan.expected.hint.trim().length > 0
                && plan.expected.source !== 'owner-ui'
              run(signal => onLife({
                kind: 'dayplan', expected: plan.expected, date: plan.date, title: plan.title.trim(), mood: plan.mood, items: plan.items.map(entry => entry.item),
                ...(clearStaleHint ? { hint: '' } : {}),
              }, signal), false, () => { setPlan(null) })
            }}>{t('lifeSavePlan')}</Button>
          <Button variant="outline" disabled={disabled} onClick={() => { setPlan(null) }}>{t('lifeCancel')}</Button>
        </div>
      </div>}
    </HomeCard>
  </div>
}
